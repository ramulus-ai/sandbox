// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"path"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"
)

// One immutable public input per approved project, version and volume.
// The guest has no route, socket, proxy credentials or control over this GET.
type templateFetch struct {
	Host      string    `json:"host"`
	IPv4      string    `json:"ipv4"`
	Path      string    `json:"path"`
	SHA256    string    `json:"sha256"`
	Bytes     int64     `json:"bytes"`
	ExpiresAt time.Time `json:"expiresAt"`
}

var (
	errTemplateInput = errors.New("approved template input unavailable")
	inputHost        = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	inputPath        = regexp.MustCompile(`^/[a-zA-Z0-9._/-]+$`)
	inputHash        = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// Exclude even globally routed special allocations, cloud platform addresses
// and all directly attached networks. Operators independently pin a dedicated
// mirror IP outside all management and tenant networks.
var reservedInputNetworks = func() []netip.Prefix {
	var prefixes []netip.Prefix
	for _, cidr := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "168.63.129.16/32", "192.0.0.0/24",
		"192.0.2.0/24", "192.31.196.0/24", "192.52.193.0/24", "192.88.99.0/24",
		"192.175.48.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
		"240.0.0.0/4",
	} {
		prefixes = append(prefixes, netip.MustParsePrefix(cidr))
	}
	return prefixes
}()

func publicMirror(ip string) bool {
	addr, err := netip.ParseAddr(ip)
	return err == nil && addr.Is4() && addr.IsGlobalUnicast() && !addr.IsPrivate() &&
		!slices.ContainsFunc(reservedInputNetworks, func(p netip.Prefix) bool { return p.Contains(addr) })
}

func (f templateFetch) valid() bool {
	return publicMirror(f.IPv4) && len(f.Host) <= 253 && inputHost.MatchString(f.Host) &&
		!strings.HasSuffix(f.Host, ".localhost") && !strings.HasSuffix(f.Host, ".local") &&
		!strings.HasSuffix(f.Host, ".internal") && len(f.Path) <= 512 && inputPath.MatchString(f.Path) &&
		path.Clean(f.Path) == f.Path && inputHash.MatchString(f.SHA256) &&
		f.Bytes > 0 && f.Bytes <= 4<<20 && !f.ExpiresAt.IsZero()
}

func (a approval) available(cfg Config) bool {
	return a.Fetch == nil || cfg.TemplateFetchIP == a.Fetch.IPv4 && now().Before(a.Fetch.ExpiresAt)
}

func (a approval) pin() string {
	parts := []any{a.TrustDomain, a.Template}
	if a.Fetch != nil {
		parts = append(parts, a.Fetch)
	}
	return hash(encode(parts))
}

// Re-open the operator catalog with the same ownership, path and scope
// checks as startup. An edited or missing approval stops the transfer.
// New approvals always require a restart, even after withdrawal.
func (s *Server) inputApproved(a *approval) bool {
	if a.Fetch == nil || !a.available(s.cfg) {
		return false
	}
	items, err := loadTemplates(s.cfg)
	return err == nil && slices.ContainsFunc(items, func(item approval) bool {
		return item.key() == a.key() && reflect.DeepEqual(item, *a)
	})
}

type inputOrigin struct {
	// Only local TLS fixtures inject a private CA and loopback dialer.
	roots *x509.CertPool
	dial  func(context.Context, string, string) (net.Conn, error)
}

func (o inputOrigin) get(ctx context.Context, f templateFetch) ([]byte, error) {
	if !f.valid() || !now().Before(f.ExpiresAt) {
		return nil, errTemplateInput
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, errTemplateInput
	}
	for _, local := range addrs {
		if subnet, ok := local.(*net.IPNet); ok && subnet.Contains(net.ParseIP(f.IPv4)) {
			return nil, errTemplateInput
		}
	}

	dial := o.dial
	if dial == nil {
		dial = (&net.Dialer{Timeout: 4 * time.Second}).DialContext
	}
	transport := &http.Transport{
		DisableCompression: true, DisableKeepAlives: true,
		MaxResponseHeaderBytes: 8 << 10, ResponseHeaderTimeout: 5 * time.Second,
		TLSHandshakeTimeout: 4 * time.Second,
		TLSClientConfig:     &tls.Config{RootCAs: o.roots, ServerName: f.Host, MinVersion: tls.VersionTLS12},
		DialContext: func(_ context.Context, _, address string) (net.Conn, error) {
			if address != net.JoinHostPort(f.Host, "443") {
				return nil, errTemplateInput
			}
			// Transport may detach its dial context. Keep both TCP and TLS
			// under the actual authorization lifetime.
			c, err := dial(ctx, "tcp4", net.JoinHostPort(f.IPv4, "443"))
			if err != nil {
				return nil, err
			}
			context.AfterFunc(ctx, func() { c.Close() })
			return c, nil
		},
	}
	defer transport.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+f.Host+f.Path, nil)
	if err != nil {
		return nil, errTemplateInput
	}
	// One fresh request, with no proxy, cookies, credentials or redirects.
	res, err := transport.RoundTrip(req)
	if err != nil {
		return nil, errTemplateInput
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength != f.Bytes || res.Header.Get("Content-Encoding") != "" {
		return nil, errTemplateInput
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, f.Bytes+1))
	if err != nil || int64(len(body)) != f.Bytes || hash(body) != f.SHA256 || ctx.Err() != nil {
		return nil, errTemplateInput
	}
	return body, nil
}

type inputGrant struct {
	actor string
	stop  context.CancelFunc
}

func (s *Server) inputContext(ctx context.Context, j Job, expires time.Time) (context.Context, context.CancelFunc, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	op, job := s.db.Receipts[j.OperationID], s.jobs[j.ID]
	if op == nil || job == nil || job.input != nil || s.fault != nil || ctx.Err() != nil {
		return nil, nil, errTemplateInput
	}
	if op.Actor != "admin" {
		device := s.db.Credentials[op.Actor]
		if device == nil || device.Revoked || (device.VolumeID != "" && device.VolumeID != j.VolumeID) {
			return nil, nil, errTemplateInput
		}
		if device.ExpiresAt.Before(expires) {
			expires = device.ExpiresAt
		}
	}
	if maxEnd := now().Add(15 * time.Second); maxEnd.Before(expires) {
		expires = maxEnd
	}
	ctx, cancel := context.WithDeadline(ctx, expires)
	job.input = &inputGrant{op.Actor, cancel}
	return ctx, func() {
		cancel()
		s.mu.Lock()
		job.input = nil
		s.mu.Unlock()
	}, nil
}

func (s *Server) stageInput(ctx context.Context, j Job, a *approval) error {
	if !s.inputApproved(a) || j.InputSHA256 != a.Fetch.SHA256 {
		return errTemplateInput
	}
	ctx, release, err := s.inputContext(ctx, j, a.Fetch.ExpiresAt)
	if err != nil {
		return err
	}
	done := make(chan struct{})
	transfer, stop := context.WithCancel(ctx)
	defer func() { stop(); <-done; release() }()
	go func() {
		defer close(done)
		tick := time.NewTicker(200 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-transfer.Done():
				return
			case <-tick.C:
				if !s.inputApproved(a) {
					stop()
					return
				}
			}
		}
	}()
	data, err := s.origin.get(transfer, *a.Fetch)
	if err != nil || !s.inputApproved(a) || transfer.Err() != nil {
		return errTemplateInput
	}
	// A fresh, separately charged scratch volume is the only host write.
	// The guest moves this input to tmpfs before running any project code.
	if s.store.Put(jobScratch(j), ".sandbox-input", bytes.NewReader(data)) != nil ||
		!s.inputApproved(a) || transfer.Err() != nil {
		return errTemplateInput
	}
	return nil
}
