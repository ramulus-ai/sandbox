// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const api = "/v1.44"

var errAbsent = errors.New("hardware container absent")

// Each call revalidates the local socket and peer. RoundTrip does not follow
// redirects. No environment proxies, registry calls or automatic POST retries.
func localHTTP(path string) *http.Transport {
	return &http.Transport{
		DialContext:       func(ctx context.Context, _, _ string) (net.Conn, error) { return dialLocal(ctx, path) },
		DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 8192,
	}
}

func request(ctx context.Context, method, path string, data []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://localhost"+path, bytes.NewReader(data))
	if err != nil {
		return nil, errEngine
	}
	req.GetBody = nil
	if len(data) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	return req, nil
}

func bounded(body io.Reader, n int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, n+1))
	if err != nil || int64(len(data)) > n {
		clear(data)
		return nil, errEngine
	}
	return data, nil
}

func (b *Backend) call(ctx context.Context, method, path string, body any, status int, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	var data []byte
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			return errEngine
		}
	}
	req, err := request(ctx, method, api+path, data)
	if err != nil {
		return errEngine
	}
	res, err := b.engine.RoundTrip(req)
	if err != nil {
		return errEngine
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound && method == "GET" && strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/json") {
		id := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/json")
		data, err := bounded(res.Body, 1024)
		var failure struct{ Message string }
		if err == nil && json.Unmarshal(data, &failure) == nil && failure.Message == "No such container: "+id {
			return errAbsent
		}
	}
	if res.StatusCode != status {
		return errEngine
	}
	if out != nil {
		data, err := bounded(res.Body, 2<<20)
		if err != nil || bytes.Equal(bytes.TrimSpace(data), []byte("null")) || json.Unmarshal(data, out) != nil {
			return errEngine
		}
	}
	return nil
}
