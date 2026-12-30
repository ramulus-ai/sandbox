// SPDX-License-Identifier: AGPL-3.0-only

// Package node runs one dedicated execution slot for a provisioned
// scheduler identity. It shares neither state nor credentials with sandboxd.
package node

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

type Config struct {
	Scheduler, NodeID, CA, Cert, Key string
	StateDir, Socket, Image          string
	MaxCPUs, MaxMemoryMB, MaxTimeout int
	Runtime                          string
	volumeProject                    string // set only by RunWithStorage
}

var (
	identifier      = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
	digest          = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	errConfig       = errors.New("invalid node configuration or identity files")
	errControl      = errors.New("scheduler response unavailable or invalid")
	errStale        = errors.New("scheduler rejected attempt")
	errFencePending = errors.New("awaiting independent storage proof")
)

func (c Config) valid() bool {
	return (c.Runtime == "dedicated" || c.Runtime == "hardware") && identifier.MatchString(c.NodeID) && digest.MatchString(c.Image) &&
		c.MaxCPUs >= 1 && c.MaxCPUs <= 256 && c.MaxMemoryMB >= 32 && c.MaxMemoryMB <= 1048576 &&
		c.MaxTimeout >= 1 && c.MaxTimeout <= 86400
}

type inventory struct {
	BootID      string   `json:"bootId"`
	Attempts    []active `json:"attempts"`
	Images      []string `json:"images"`
	Runtime     string   `json:"runtime"`
	HardQuota   bool     `json:"hardQuota"`
	DefaultDeny bool     `json:"defaultDeny"`
	Storage     bool     `json:"storage,omitempty"`
}
type active struct {
	AttemptID  string `json:"attemptId"`
	Generation string `json:"volumeGeneration,omitempty"`
}

type order struct {
	AttemptID  string    `json:"attemptId"`
	RunID      string    `json:"runId"`
	Action     string    `json:"action"`
	LeaseUntil time.Time `json:"leaseUntil"`
}

type Offer struct {
	RunID       string    `json:"runId"`
	ProjectID   string    `json:"projectId"`
	AttemptID   string    `json:"attemptId"`
	NodeID      string    `json:"nodeId"`
	LeaseUntil  time.Time `json:"leaseUntil"`
	ImageDigest string    `json:"imageDigest"`
	Isolation   string    `json:"isolation"`
	CPUs        int       `json:"cpus"`
	MemoryMB    int       `json:"memoryMB"`
	Timeout     int       `json:"timeoutSeconds"`
	// Raw fields distinguish absent references from explicit nulls.
	VolumeID   json.RawMessage `json:"volumeId,omitempty"`
	Generation json.RawMessage `json:"volumeGeneration,omitempty"`
	Head       json.RawMessage `json:"head,omitempty"`
}

type Grant struct {
	Offer
	Command []string  `json:"command"`
	Network string    `json:"network"`
	StopAt  time.Time `json:"stopAt"`
}

const leaseSpan = 30 * time.Second
const clockMargin = 250 * time.Millisecond

func validLease(until, now time.Time) bool {
	return until.After(now.Add(clockMargin)) && !until.After(now.Add(leaseSpan+clockMargin))
}

func (o Offer) eligible(c Config, now time.Time) bool {
	return o.NodeID == c.NodeID && identifier.MatchString(o.AttemptID) && identifier.MatchString(o.RunID) &&
		identifier.MatchString(o.ProjectID) && o.Isolation == c.Runtime && o.ImageDigest == c.Image &&
		o.volumeEligible(c) && validLease(o.LeaseUntil, now) &&
		o.CPUs >= 1 && o.CPUs <= c.MaxCPUs && o.MemoryMB >= 32 && o.MemoryMB <= c.MaxMemoryMB &&
		o.Timeout >= 1 && o.Timeout <= c.MaxTimeout
}

func (g Grant) matches(c Config, o Offer, now time.Time) bool {
	if !g.eligible(c, now) || !g.sameVolume(o) || g.AttemptID != o.AttemptID || g.RunID != o.RunID || g.ProjectID != o.ProjectID ||
		g.CPUs != o.CPUs || g.MemoryMB != o.MemoryMB || g.Timeout != o.Timeout ||
		g.Network != "none" || g.StopAt.Before(g.LeaseUntil) ||
		g.StopAt.After(now.Add(time.Duration(o.Timeout)*time.Second+clockMargin)) ||
		len(g.Command) == 0 || len(g.Command) > 256 || g.Command[0] == "" {
		return false
	}
	size := 0
	for _, arg := range g.Command {
		size += len(arg)
		if strings.ContainsRune(arg, 0) || !utf8.ValidString(arg) || size > 65536 {
			return false
		}
	}
	return true
}

// Fixed precision keeps whole seconds and sub-millisecond observations in
// the same UTC wire format. A missing field preserves the original receipt.
const executionStartLayout = "2006-01-02T15:04:05.000Z"

type executionStart string

func (s executionStart) valid() bool {
	t, err := time.Parse(executionStartLayout, string(s))
	return err == nil && !t.IsZero() && t.Format(executionStartLayout) == string(s)
}

func (s *executionStart) UnmarshalJSON(data []byte) error {
	// Explicit null and empty strings must not decode as an absent field.
	var value string
	if json.Unmarshal(data, &value) != nil || !executionStart(value).valid() {
		return errControl
	}
	*s = executionStart(value)
	return nil
}

type completion struct {
	DestructionReceipt string         `json:"destructionReceipt,omitempty"`
	Outcome            string         `json:"outcome"`
	DurationMS         *int64         `json:"durationMs"`
	CleanupMS          int64          `json:"cleanupMs"`
	Receipt            string         `json:"cleanupReceipt"`
	ExecutionStartedAt executionStart `json:"executionStartedAt,omitempty"`
}
type message struct {
	Action     string          `json:"action"`
	Inventory  *inventory      `json:"inventory,omitempty"`
	AttemptID  string          `json:"attemptId,omitempty"`
	JobID      string          `json:"jobId,omitempty"`
	Completion *completion     `json:"completion,omitempty"`
	Generation string          `json:"generation,omitempty"`
	Expected   json.RawMessage `json:"expected,omitempty"`
	Head       string          `json:"head,omitempty"`
}
type report struct {
	Accepted bool            `json:"accepted"`
	Value    json.RawMessage `json:"value"`
	Reason   string          `json:"reason"`
}
type runView struct {
	RunID     string `json:"runId"`
	ProjectID string `json:"projectId"`
	NodeID    string `json:"nodeId"`
	JobID     string `json:"jobId"`
	State     string `json:"state"`
	Cleanup   bool   `json:"cleanup"`
}

type scheduler struct {
	endpoint  string
	transport *http.Transport
}

func connect(c Config) (*scheduler, error) {
	u, err := url.Parse(c.Scheduler)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		c.Scheduler != "https://"+u.Host || strings.ContainsAny(u.Host, "%\\") {
		return nil, errConfig
	}
	ca, err := os.ReadFile(c.CA)
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(ca) {
		return nil, errConfig
	}
	info, err := os.Lstat(c.Key)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Nlink != 1 || int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return nil, errConfig
	}
	identity, err := tls.LoadX509KeyPair(c.Cert, c.Key)
	if err != nil {
		return nil, errConfig
	}
	return &scheduler{endpoint: c.Scheduler + "/node/v1", transport: &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS13, RootCAs: roots, ServerName: u.Hostname(),
			Certificates: []tls.Certificate{identity}, NextProtos: []string{"http/1.1"},
		},
		DisableCompression: true, MaxResponseHeaderBytes: 8192, IdleConnTimeout: 15 * time.Second,
	}}, nil
}

func strict(data []byte, dst any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if !utf8.Valid(data) || d.Decode(dst) != nil || d.Decode(new(any)) != io.EOF {
		return errControl
	}
	return nil
}

// A single non-replayable POST. Never use proxy settings, redirects, cookies,
// public roots or any HTTP retry mechanism for one-shot authorizations.
func (s *scheduler) call(ctx context.Context, m message, dst any) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	b, err := json.Marshal(m)
	if err != nil {
		return errControl
	}
	req, err := http.NewRequestWithContext(ctx, "POST", s.endpoint, bytes.NewReader(b))
	if err != nil {
		return errControl
	}
	req.GetBody = nil
	req.Header.Set("Content-Type", "application/json")
	res, err := s.transport.RoundTrip(req)
	if err != nil {
		return errControl
	}
	defer res.Body.Close()
	// Reused TLS connections must not outlive the authenticated chain.
	if res.TLS == nil || len(res.TLS.VerifiedChains) == 0 {
		return errControl
	}
	now := time.Now()
	for _, cert := range res.TLS.VerifiedChains[0] {
		if now.Before(cert.NotBefore) || !now.Before(cert.NotAfter) {
			return errControl
		}
	}
	typ, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || typ != "application/json" || res.Header.Get("Content-Encoding") != "" {
		return errControl
	}
	if res.StatusCode == http.StatusConflict && m.Action == "finish" {
		var failure struct{ Error struct{ Code string } }
		data, readErr := io.ReadAll(io.LimitReader(res.Body, 1025))
		if readErr == nil && len(data) <= 1024 && strict(data, &failure) == nil && failure.Error.Code == "storage_proof_required" {
			return errFencePending
		}
	}
	if res.StatusCode != http.StatusOK {
		return errControl
	}
	const maxBody = 1 << 20
	b, err = io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	var envelope struct {
		Result json.RawMessage `json:"result"`
	}
	if err != nil || len(b) > maxBody || strict(b, &envelope) != nil || len(envelope.Result) == 0 {
		return errControl
	}
	return strict(envelope.Result, dst)
}

func (s *scheduler) report(ctx context.Context, m message, dst any) error {
	var r report
	if err := s.call(ctx, m, &r); err != nil {
		return err
	}
	if !r.Accepted {
		if r.Reason == "stale_attempt" {
			return errStale
		}
		return errControl
	}
	if r.Reason != "" || json.Unmarshal(r.Value, dst) != nil {
		return errControl
	}
	return nil
}
