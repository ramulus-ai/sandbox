// SPDX-License-Identifier: AGPL-3.0-only

// Package hardware implements the explicit Kata-only node backend. Local policy
// authorizes a deployment. An independent authority must also authorize each VM.
package hardware

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ramulus-ai/sandbox/internal/node"
)

var (
	errPolicy  = errors.New("hardware disabled or operator allowlist invalid")
	errHost    = errors.New("hardware host, image or isolation check failed")
	errGrant   = errors.New("hardware grant or job identity invalid")
	errProof   = errors.New("hardware verification missing, invalid or expired")
	errEngine  = errors.New("hardware engine operation unconfirmed")
	errCleanup = errors.New("hardware cleanup unconfirmed")
	identifier = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
	digest     = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	repository = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*(:[0-9]+)?/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$`)
	jobID      = regexp.MustCompile(`^job_[0-9a-f]{32}$`)
	engineID   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

const (
	kata      = "sandbox-kata"
	maxPolicy = 64 << 10
	margin    = 250 * time.Millisecond
)

type artifact struct {
	Path   string `json:"path"`
	Digest string `json:"digest"`
}

type project struct {
	ID        string `json:"id"`
	SecretRef string `json:"secretRef,omitempty"`
}

type policy struct {
	Version    int       `json:"version"`
	Node       string    `json:"nodeId"`
	Socket     string    `json:"socket"`
	Verifier   string    `json:"verifierSocket"`
	Key        []byte    `json:"verifierKey"`
	ValidUntil time.Time `json:"validUntil"`
	Daemon     artifact  `json:"daemon"`
	Shim       artifact  `json:"shim"`
	KataConfig artifact  `json:"kataConfig"`
	Image      string    `json:"image"`
	RepoDigest string    `json:"repoDigest"`
	Provenance string    `json:"provenance"`
	Projects   []project `json:"projects"`
	CPUs       int       `json:"maxCPUs"`
	MemoryMB   int       `json:"maxMemoryMB"`
	Timeout    int       `json:"maxTimeoutSeconds"`
}

func cleanPath(s string) bool {
	return filepath.IsAbs(s) && s != "/" && filepath.Clean(s) == s && !strings.ContainsRune(s, 0)
}

func (p policy) valid() bool {
	if p.Version != 1 || !identifier.MatchString(p.Node) || !cleanPath(p.Socket) ||
		!cleanPath(p.Verifier) || p.Socket == p.Verifier || len(p.Key) != ed25519.PublicKeySize ||
		bytes.Equal(p.Key, make([]byte, ed25519.PublicKeySize)) || p.ValidUntil.IsZero() ||
		!digest.MatchString(p.Image) || !repository.MatchString(p.RepoDigest) ||
		!identifier.MatchString(p.Provenance) || len(p.Projects) == 0 ||
		filepath.Base(p.Shim.Path) != "containerd-shim-kata-v2" ||
		p.CPUs < 1 || p.CPUs > 256 || p.MemoryMB < 32 || p.MemoryMB > 1048576 ||
		p.Timeout < 1 || p.Timeout > 86400 {
		return false
	}
	seen := map[string]bool{}
	for _, a := range []artifact{p.Shim, p.Daemon, p.KataConfig} {
		if !cleanPath(a.Path) || !digest.MatchString(a.Digest) || seen[a.Path] {
			return false
		}
		seen[a.Path] = true
	}
	for _, entry := range p.Projects {
		if !identifier.MatchString(entry.ID) || seen[entry.ID] ||
			(entry.SecretRef != "" && !identifier.MatchString(entry.SecretRef)) {
			return false
		}
		seen[entry.ID] = true
	}
	return true
}

func (p policy) accepts(c node.Config, now time.Time) bool {
	return c.Runtime == "hardware" && c.NodeID == p.Node && c.Socket == p.Socket && c.Image == p.Image &&
		c.MaxCPUs >= 1 && c.MaxCPUs <= p.CPUs && c.MaxMemoryMB >= 32 && c.MaxMemoryMB <= p.MemoryMB &&
		c.MaxTimeout >= 1 && c.MaxTimeout <= p.Timeout && now.Before(p.ValidUntil)
}

func (p policy) owns(j node.Job) bool {
	return j.Runtime == "hardware" && j.NodeID == p.Node && identifier.MatchString(j.ProjectID) &&
		identifier.MatchString(j.RunID) && identifier.MatchString(j.AttemptID) && jobID.MatchString(j.JobID) &&
		(j.ContainerID == "" || engineID.MatchString(j.ContainerID))
}

func (p policy) authorize(c node.Config, j node.Job, g node.Grant, now time.Time) (project, error) {
	if !p.accepts(c, now) || !p.owns(j) || j.ContainerID != "" || j.ProjectID != g.ProjectID ||
		j.NodeID != g.NodeID || j.RunID != g.RunID || j.AttemptID != g.AttemptID ||
		g.Isolation != "hardware" || g.Network != "none" || g.ImageDigest != p.Image ||
		g.VolumeID != nil || g.Generation != nil || g.Head != nil ||
		g.CPUs < 1 || g.CPUs > c.MaxCPUs || g.MemoryMB < 32 || g.MemoryMB > c.MaxMemoryMB ||
		g.Timeout < 1 || g.Timeout > c.MaxTimeout || !j.StopAt.Equal(g.StopAt) || !j.LeaseUntil.Equal(g.LeaseUntil) ||
		!g.LeaseUntil.After(now.Add(margin)) || g.LeaseUntil.After(now.Add(30*time.Second+margin)) ||
		g.StopAt.Before(g.LeaseUntil) || g.StopAt.After(now.Add(time.Duration(g.Timeout)*time.Second+margin)) ||
		g.StopAt.After(p.ValidUntil) || len(g.Command) == 0 || len(g.Command) > 256 || g.Command[0] == "" {
		return project{}, errGrant
	}
	size := 0
	for _, arg := range g.Command {
		size += len(arg)
		if size > 65536 || !utf8.ValidString(arg) || strings.ContainsRune(arg, 0) {
			return project{}, errGrant
		}
	}
	for _, entry := range p.Projects {
		if entry.ID == j.ProjectID {
			return entry, nil
		}
	}
	return project{}, errGrant
}

func sum(data []byte) string {
	hash := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(hash[:])
}

// Reject ambiguous signed documents. Two JSON implementations can otherwise
// interpret a repeated key differently, even if both verify the same bytes.
func uniqueFields(dec *json.Decoder, depth int) bool {
	token, err := dec.Token()
	if err != nil || depth > 16 {
		return false
	}
	delim, isGroup := token.(json.Delim)
	if !isGroup {
		return true
	}
	seen := map[string]bool{}
	for dec.More() {
		if delim == '{' {
			token, err := dec.Token()
			key, ok := token.(string)
			key = strings.ToLower(key)
			if err != nil || !ok || seen[key] {
				return false
			}
			seen[key] = true
		}
		if !uniqueFields(dec, depth+1) {
			return false
		}
	}
	_, err = dec.Token()
	return err == nil
}

func (p policy) acceptsDaemon(data []byte) bool {
	var config struct{ Runtimes map[string]json.RawMessage }
	var entry struct {
		RuntimeType string `json:"runtimeType"`
	}
	return sum(data) == p.Daemon.Digest && uniqueFields(json.NewDecoder(bytes.NewReader(data)), 0) &&
		json.Unmarshal(data, &config) == nil && decode(config.Runtimes[kata], &entry) == nil &&
		entry.RuntimeType == p.Shim.Path
}

func decode(data []byte, out any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if !utf8.Valid(data) || !uniqueFields(json.NewDecoder(bytes.NewReader(data)), 0) || dec.Decode(out) != nil || dec.Decode(new(any)) != io.EOF {
		return errPolicy
	}
	return nil
}

func verifyPolicy(data, pub, sig []byte) (policy, error) {
	var p policy
	key, err := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(string(pub)))
	signature, e := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(string(sig)))
	if err != nil || e != nil || len(key) != ed25519.PublicKeySize || len(data) > maxPolicy ||
		!ed25519.Verify(key, data, signature) || decode(data, &p) != nil || !p.valid() || bytes.Equal(p.Key, key) {
		return policy{}, errPolicy
	}
	return p, nil
}

// Open loads a root-owned, detached-signed allowlist. An expired review never
// permits launch. Removal and proof recovery must remain possible after expiry.
func Open(configPath string) (*Backend, error) {
	if runtime.GOOS != "linux" || (runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64") || !cleanPath(configPath) {
		return nil, errPolicy
	}
	p, id, err := readPolicy(configPath)
	if err != nil {
		return nil, err
	}
	return &Backend{
		policy: p, policyID: id, host: localHost{configPath},
		engine: localHTTP(p.Socket), verifier: localHTTP(p.Verifier),
	}, nil
}

func readPolicy(path string) (policy, string, error) {
	data, err := trustedFile(path, maxPolicy)
	if err != nil {
		return policy{}, "", errPolicy
	}
	key, err := trustedFile(path+".pub", 256)
	if err != nil {
		return policy{}, "", errPolicy
	}
	sig, err := trustedFile(path+".sig", 256)
	if err != nil {
		return policy{}, "", errPolicy
	}
	p, err := verifyPolicy(data, key, sig)
	return p, sum(data), err
}
