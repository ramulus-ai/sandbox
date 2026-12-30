// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/ramulus-ai/sandbox/internal/node"
)

// The verifier is a separate operator trust domain. The application cannot
// issue leases, self-attest teardown, or choose an arbitrary secret name.
type challenge struct {
	Action     string `json:"action"`
	Nonce      string `json:"nonce"`
	Node       string `json:"nodeId"`
	Boot       string `json:"bootId"`
	Policy     string `json:"policyDigest"`
	Image      string `json:"image"`
	RepoDigest string `json:"repoDigest"`
	Provenance string `json:"provenance"`
	Attempt    string `json:"attemptId,omitempty"`
	Project    string `json:"projectId,omitempty"`
	Run        string `json:"runId,omitempty"`
	Job        string `json:"jobId,omitempty"`
	Container  string `json:"containerId,omitempty"`
	VM         string `json:"vmId,omitempty"`
	Lease      string `json:"leaseId,omitempty"`
	LeaseUntil string `json:"leaseUntil,omitempty"`
	StopAt     string `json:"stopAt,omitempty"`
	CPUs       int    `json:"cpus,omitempty"`
	MemoryMB   int    `json:"memoryMB,omitempty"`
	SecretRef  string `json:"secretRef,omitempty"`
}

type evidence struct {
	Approved   bool      `json:"approved"`
	ValidUntil time.Time `json:"validUntil"`
	HostReview string    `json:"hostReview"`
	VM         string    `json:"vmId,omitempty"`
	Lease      string    `json:"leaseId,omitempty"`
	WatchUntil time.Time `json:"watchUntil,omitempty"`
	Secret     []byte    `json:"secret,omitempty"`
	Receipt    string    `json:"destructionReceipt,omitempty"`
	Erased     bool      `json:"erased,omitempty"`
	Revoked    bool      `json:"revoked,omitempty"`
	Recorded   bool      `json:"recorded,omitempty"`
}

// Bind exact raw JSON bytes in both directions. Random challenges and a
// short validity interval prevent reusing approvals after a boot or a retry.
func signedBytes(req, reply []byte) []byte {
	buf := make([]byte, 0, len(req)+len(reply)+32)
	buf = append(buf, "sandbox-hardware/v1\x00"...)
	buf = append(buf, req...)
	buf = append(buf, 0)
	return append(buf, reply...)
}

func (b *Backend) verify(ctx context.Context, q challenge) (evidence, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	boot, err := b.host.bootID()
	if err != nil {
		return evidence{}, errProof
	}
	var nonce [32]byte
	rand.Read(nonce[:])
	q.Nonce = hex.EncodeToString(nonce[:])
	q.Boot, q.Node, q.Policy = boot, b.policy.Node, b.policyID
	q.Image, q.RepoDigest, q.Provenance = b.policy.Image, b.policy.RepoDigest, b.policy.Provenance
	data, err := json.Marshal(q)
	if err != nil {
		return evidence{}, errProof
	}
	req, err := request(ctx, "POST", "/hardware/v1", data)
	if err != nil {
		return evidence{}, errProof
	}
	res, err := b.verifier.RoundTrip(req)
	if err != nil {
		return evidence{}, errProof
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || len(res.Header.Values("X-Sandbox-Signature")) != 1 {
		return evidence{}, errProof
	}
	sig, err := base64.StdEncoding.Strict().DecodeString(res.Header.Get("X-Sandbox-Signature"))
	if err != nil {
		return evidence{}, errProof
	}
	body, err := bounded(res.Body, 16<<10)
	if err != nil {
		return evidence{}, errProof
	}
	defer clear(body)
	message := signedBytes(data, body)
	defer clear(message)
	if !ed25519.Verify(b.policy.Key, message, sig) {
		return evidence{}, errProof
	}
	var e evidence
	now := time.Now()
	if decode(body, &e) != nil || !e.Approved || !identifier.MatchString(e.HostReview) ||
		!e.ValidUntil.After(now) || e.ValidUntil.After(now.Add(30*time.Second)) ||
		!e.matches(q) || ctx.Err() != nil {
		clear(e.Secret)
		return evidence{}, errProof
	}
	return e, nil
}

func (e evidence) matches(q challenge) bool {
	if q.Action == "destroy" {
		return e.Erased && e.Revoked && e.Recorded && identifier.MatchString(e.Receipt) &&
			len(e.Secret) == 0 && e.VM == "" && e.Lease == "" && e.WatchUntil.IsZero()
	}
	if e.Erased || e.Revoked || e.Recorded || e.Receipt != "" {
		return false
	}
	switch q.Action {
	case "ready":
		return len(e.Secret) == 0 && e.VM == "" && e.Lease == "" && e.WatchUntil.IsZero()
	case "lease", "renew":
		if !identifier.MatchString(e.VM) || !identifier.MatchString(e.Lease) ||
			e.WatchUntil.UTC().Format(time.RFC3339Nano) != q.LeaseUntil ||
			!e.WatchUntil.After(time.Now().Add(margin)) {
			return false
		}
		if q.Action == "renew" {
			return e.VM == q.VM && e.Lease == q.Lease && len(e.Secret) == 0
		}
		return (q.SecretRef == "") == (len(e.Secret) == 0) && len(e.Secret) <= 4096
	}
	return false
}

func forJob(action string, j node.Job) challenge {
	q := challenge{Action: action, Attempt: j.AttemptID, Project: j.ProjectID, Run: j.RunID,
		Job: j.JobID, Container: j.ContainerID}
	if action != "destroy" {
		q.LeaseUntil = j.LeaseUntil.UTC().Format(time.RFC3339Nano)
		q.StopAt = j.StopAt.UTC().Format(time.RFC3339Nano)
	}
	return q
}
