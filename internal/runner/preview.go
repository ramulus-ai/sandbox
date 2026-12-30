// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"bufio"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	previewLimit = 1 << 20
	headerLimit  = 16 << 10
)

var errPreview = errors.New("guest preview unavailable")

// Preview fetches exactly GET / via the *guest's* loopback. Never dial a
// guest-selected address on the host, publish a port, or follow a redirect.
// The server authorizes the port and lifetime before calling the runner.
func (d Docker) Preview(ctx context.Context, id string, port int) (string, []byte, error) {
	if port < 1024 || port > 65535 {
		return "", nil, errPreview
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	number := strconv.Itoa(port)
	// A CLI disconnect alone cannot guarantee an exec has exited. Also
	// enforce a wall-clock limit inside the container.
	cmd := []string{"/bin/busybox", "timeout", "-s", "KILL", "5", "/bin/busybox", "nc", "-w", "5", "127.0.0.1", number}
	req := "GET / HTTP/1.0\r\nHost: 127.0.0.1:" + number + "\r\nConnection: close\r\n\r\n"
	output := capture{remaining: previewLimit + headerLimit}
	stdout, stderr := output.writers()
	if err := d.Exec(ctx, id, cmd, strings.NewReader(req), stdout, stderr); err != nil || output.truncated {
		return "", nil, errPreview
	}
	return parsePreview(output.stdout.String())
}

// Treat the complete wire response as untrusted. Only the validated media
// type and bounded UTF-8 body may cross the preview boundary.
func parsePreview(raw string) (string, []byte, error) {
	if end := strings.Index(raw, "\r\n\r\n"); end < 0 || end+4 > headerLimit {
		return "", nil, errPreview
	}
	res, err := http.ReadResponse(bufio.NewReader(strings.NewReader(raw)), nil)
	if err != nil {
		return "", nil, errPreview
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Encoding") != "" ||
		len(res.Header.Values("Content-Type")) != 1 || res.ContentLength > previewLimit {
		return "", nil, errPreview
	}
	media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || (params["charset"] != "" && !strings.EqualFold(params["charset"], "utf-8")) {
		return "", nil, errPreview
	}
	switch media {
	case "text/html", "text/plain", "application/json":
	default:
		return "", nil, errPreview
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, previewLimit+1))
	if err != nil || len(body) > previewLimit || !utf8.Valid(body) {
		return "", nil, errPreview
	}
	return media, body, nil
}
