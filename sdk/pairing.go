// SPDX-License-Identifier: Apache-2.0

package sdk

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"time"
)

// Pairing represents a pending device login. Only Code and ExpiresAt can be
// displayed or serialized. Keep the original value in memory until approval.
type Pairing struct {
	Code             string    `json:"code"`
	ExpiresAt        time.Time `json:"expiresAt"`
	verifier, server string
}

func (p Pairing) String() string   { return p.Code }
func (p Pairing) GoString() string { return p.Code }

var codePattern = regexp.MustCompile("^[0-9A-F]{8}$")

// pairingRequest sends no bearer token or idempotency key. In particular,
// never replay a poll that might have delivered a one-time token.
func (c *Client) pairingRequest(ctx context.Context, action string, input, output any) error {
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	req, err := c.request(ctx, http.MethodPost, "/v1/pairing/"+action, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	_, err = c.send(req, output)
	if err != nil && action == "poll" {
		// Keep the verifier and any token out of diagnostics, even if the
		// remote endpoint echoes the request or sends malformed credentials.
		var api *APIError
		if errors.As(err, &api) {
			return &APIError{StatusCode: api.StatusCode, Code: "pairing_failed", Message: http.StatusText(api.StatusCode)}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("pairing poll failed, restart device login")
	}
	return err
}

// StartPairing obtains a short code for an administrator to approve.
func (c *Client) StartPairing(ctx context.Context) (Pairing, error) {
	var wire struct {
		Code, Verifier string
		ExpiresAt      time.Time
	}
	if err := c.pairingRequest(ctx, "start", struct{}{}, &wire); err != nil {
		return Pairing{}, err
	}
	if !codePattern.MatchString(wire.Code) || wire.Verifier == "" || wire.ExpiresAt.IsZero() {
		return Pairing{}, errors.New("invalid pairing challenge")
	}
	return Pairing{Code: wire.Code, ExpiresAt: wire.ExpiresAt, verifier: wire.Verifier, server: c.base}, nil
}

// ApprovePairing grants a device access. Only the polling device receives
// the token. Check the code with the intended device owner before approving.
func (c *Client) ApprovePairing(ctx context.Context, key, code string, req CredentialRequest) (Result[Credential], error) {
	if !codePattern.MatchString(code) {
		return Result[Credential]{}, errors.New("expected an eight-character uppercase hexadecimal pairing code")
	}
	if err := req.validate(); err != nil {
		return Result[Credential]{}, err
	}
	return post[Credential](ctx, c, key, "pairing/approve", struct {
		Code string `json:"code"`
		CredentialRequest
	}{code, req})
}

// PollPairing returns nil, nil while pending. Poll no more often than every
// two seconds or use WaitPairing. An expired code produces HTTP 410.
func (c *Client) PollPairing(ctx context.Context, p Pairing) (*IssuedCredential, error) {
	if p.verifier == "" || p.server != c.base {
		return nil, errors.New("pairing requires the original challenge and server")
	}
	var result struct {
		Credential
		Pending bool
		Token   string
	}
	if err := c.pairingRequest(ctx, "poll", map[string]string{"verifier": p.verifier}, &result); err != nil {
		return nil, err
	}
	if result.Pending {
		return nil, nil
	}
	if result.Token == "" {
		return nil, ErrTokenUnavailable
	}
	return &IssuedCredential{Credential: result.Credential, Token: result.Token}, nil
}

// WaitPairing polls every two seconds until approval, expiry or cancellation.
func (c *Client) WaitPairing(ctx context.Context, p Pairing) (*IssuedCredential, error) {
	ctx, cancel := context.WithDeadline(ctx, p.ExpiresAt)
	defer cancel()
	for {
		if err := pause(ctx, 2*time.Second); err != nil {
			return nil, err
		}
		issued, err := c.PollPairing(ctx, p)
		if err != nil || issued != nil {
			return issued, err
		}
	}
}
