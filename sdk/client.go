// SPDX-License-Identifier: Apache-2.0

package sdk

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

const DefaultURL = "http://127.0.0.1:7460"

// Client is safe for concurrent use. Requests never follow redirects.
type Client struct {
	base, token string
	http        *http.Client
}

func (c Client) String() string   { return c.base }
func (c Client) GoString() string { return c.base }

// New accepts a server root (without /v1) and a bearer token. Health and
// device pairing work without a token. An empty root selects DefaultURL.
func New(root, token string) (*Client, error) {
	if root == "" {
		root = DefaultURL
	}
	u, err := url.Parse(root)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.User != nil || strings.ContainsAny(root, "?#") {
		return nil, errors.New("expected an HTTP(S) server URL without credentials, query or fragment")
	}
	token = strings.TrimSpace(token)
	if token != "" && !safeForSecrets(u) {
		return nil, errHTTPS
	}
	if strings.IndexFunc(token, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return nil, errors.New("invalid bearer token")
	}
	return &Client{base: strings.TrimRight(u.String(), "/"), token: token, http: &http.Client{
		Timeout:       2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

var errHTTPS = errors.New("credentials and pairing require HTTPS outside loopback")

func safeForSecrets(u *url.URL) bool {
	host := u.Hostname()
	return u.Scheme == "https" || strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

// TokenFromEnv prefers SANDBOX_TOKEN over SANDBOX_TOKEN_FILE.
func TokenFromEnv() (string, error) {
	if token := os.Getenv("SANDBOX_TOKEN"); token != "" {
		return token, nil
	}
	if path := os.Getenv("SANDBOX_TOKEN_FILE"); path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(b)), nil
	}
	return "", nil
}

// NewFromEnv reads SANDBOX_URL, SANDBOX_TOKEN and SANDBOX_TOKEN_FILE.
// It does not read the CLI login store.
func NewFromEnv() (*Client, error) {
	token, err := TokenFromEnv()
	if err != nil {
		return nil, err
	}
	return New(os.Getenv("SANDBOX_URL"), token)
}

// NewKey returns an opaque idempotency key. Save it before submitting work.
func NewKey() string { return rand.Text() }

var keyPattern = regexp.MustCompile("^[a-zA-Z0-9_.:-]{8,128}$")

func checkKey(key string) error {
	if !keyPattern.MatchString(key) {
		return errors.New("expected an idempotency key of 8–128 letters, digits or _.:-")
	}
	return nil
}

// APIError is a rejection from the server. A failed operation can have an ID.
type APIError struct {
	StatusCode  int
	Code        string
	Message     string
	OperationID string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("HTTP %d (%s) %s", e.StatusCode, e.Code, e.Message)
}

// UnknownOutcomeError means a mutation may have reached the server. Look up
// Key before retrying. Keep the same key and input for the same intent.
type UnknownOutcomeError struct {
	Key, OperationID string
	Cause            error
}

func (e *UnknownOutcomeError) Error() string {
	return fmt.Sprintf("outcome unknown for key %s: %v", e.Key, e.Cause)
}
func (e *UnknownOutcomeError) Unwrap() error { return e.Cause }

func transient(err error) bool {
	var api *APIError
	if errors.As(err, &api) {
		return api.StatusCode == 502 || api.StatusCode == 503 || api.StatusCode == 504
	}
	var netErr net.Error
	return errors.As(err, &netErr) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func pause(ctx context.Context, delay time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(delay):
		return nil
	}
}

func (c *Client) request(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	for _, part := range strings.Split(strings.SplitN(path, "?", 2)[0], "/")[1:] {
		if part == "." || part == ".." || part == "" {
			return nil, errors.New("invalid resource ID")
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, err
	}
	switch path {
	case "/healthz":
	case "/v1/pairing/start", "/v1/pairing/poll":
		if !safeForSecrets(req.URL) {
			return nil, errHTTPS
		}
	default:
		if c.token == "" {
			return nil, errors.New("set SANDBOX_TOKEN or SANDBOX_TOKEN_FILE, or log in with sandbox login")
		}
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	return req, nil
}

func (c *Client) send(req *http.Request, dst any) (string, error) {
	resp, err := c.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	id := resp.Header.Get("X-Operation-Id")
	if resp.StatusCode != 200 && resp.StatusCode != 201 && resp.StatusCode != 202 {
		var body struct {
			Error       struct{ Code, Message string }
			OperationID string
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&body) != nil {
			body.Error.Code = "http_error"
			body.Error.Message = http.StatusText(resp.StatusCode)
		}
		if id == "" {
			id = body.OperationID
		}
		redact := func(s string) string {
			if c.token == "" {
				return s
			}
			return strings.ReplaceAll(s, c.token, "[redacted]")
		}
		id = redact(id)
		return id, &APIError{resp.StatusCode, redact(body.Error.Code), redact(body.Error.Message), id}
	}
	switch writer := dst.(type) {
	case nil:
		_, err = io.Copy(io.Discard, resp.Body)
	case io.Writer:
		_, err = io.Copy(writer, resp.Body)
	default:
		decoder := json.NewDecoder(resp.Body)
		if err = decoder.Decode(dst); err == nil {
			if end := decoder.Decode(new(any)); end != io.EOF {
				return id, errors.New("unexpected data after JSON response")
			}
		}
	}
	return id, err
}

// read retries short outages. Never append a second response to a stream.
func (c *Client) read(ctx context.Context, path string, dst any) error {
	req, err := c.request(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	_, stream := dst.(io.Writer)
	for attempt := 0; ; attempt++ {
		_, err := c.send(req, dst)
		if stream || attempt == 2 || !transient(err) {
			return err
		}
		if err := pause(ctx, (100*time.Millisecond)<<attempt); err != nil {
			return err
		}
	}
}

func get[T any](ctx context.Context, c *Client, path string) (T, error) {
	var out T
	err := c.read(ctx, "/v1/"+path, &out)
	return out, err
}

func list[T any](ctx context.Context, c *Client, path string) ([]T, error) {
	page, err := get[struct{ Items []T }](ctx, c, path)
	return page.Items, err
}

func post[T any](ctx context.Context, c *Client, key, path string, body any) (Result[T], error) {
	data, err := json.Marshal(body)
	if err != nil {
		return Result[T]{}, err
	}
	return mutate[T](ctx, c, key, http.MethodPost, path, "application/json", bytes.NewReader(data))
}

// Replay only byte-for-byte reproducible bodies, once, after checking the
// operation. Reusing the key also lets the server reject a payload conflict.
func mutate[T any](ctx context.Context, c *Client, key, method, path, kind string, body io.Reader) (Result[T], error) {
	result := Result[T]{Key: key}
	if err := checkKey(key); err != nil {
		return result, err
	}
	req, err := c.request(ctx, method, "/v1/"+path, body)
	if err != nil {
		return result, err
	}
	req.Header.Set("Content-Type", kind)
	req.Header.Set("Idempotency-Key", key)
	for attempt := 0; ; attempt++ {
		var value T
		id, err := c.send(req, &value)
		if id != "" {
			result.OperationID = id
		}
		if err == nil {
			result.Value = value
			return result, nil
		}
		var api *APIError
		if errors.As(err, &api) && !transient(err) {
			return result, err
		}
		unknown := &UnknownOutcomeError{key, result.OperationID, err}
		if attempt > 0 || ctx.Err() != nil {
			return result, unknown
		}
		op, lookupErr := c.GetOperationByKey(ctx, key)
		if lookupErr == nil {
			result.OperationID = op.ID
			unknown.OperationID = op.ID
		} else if !errors.As(lookupErr, &api) || api.StatusCode != http.StatusNotFound {
			return result, unknown
		}
		if req.GetBody == nil {
			return result, unknown
		}
		next := req.Clone(ctx)
		next.Body, err = req.GetBody()
		if err != nil {
			return result, unknown
		}
		req = next
	}
}
