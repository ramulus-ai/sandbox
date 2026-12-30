// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// PTY is a running job's guest terminal. Close must interrupt concurrent I/O.
// Container teardown, not disconnecting an exec, terminates guest processes.
type PTY interface {
	io.ReadWriteCloser
	Resize(context.Context, int, int) error
}

type dockerPTY struct {
	io.ReadWriteCloser
	transport *http.Transport
	execPath  string
}

func ValidSize(cols, rows int) bool {
	return 1 <= cols && cols <= 500 && 1 <= rows && rows <= 500
}

// OpenPTY uses the same local daemon, ownership checks and immutable ID as
// Exec. Only Docker allocates a TTY. There is no host terminal or host shell.
func (d Docker) OpenPTY(ctx context.Context, id string, cols, rows int) (PTY, error) {
	if !jobID.MatchString(id) || !ValidSize(cols, rows) {
		return nil, errors.New("invalid PTY request")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	c, err := d.connect(ctx)
	if err != nil {
		return nil, err
	}
	defer c.close()
	// A cold Docker start can take several seconds after HTTP admission.
	// Leave time for the upgrade within the overall setup deadline.
	job, err := c.running(ctx, id, 12*time.Second)
	if err != nil {
		return nil, err
	}
	return c.startPTY(ctx, job.id, cols, rows)
}

func (c *client) startPTY(ctx context.Context, container string, cols, rows int) (PTY, error) {
	socket := strings.TrimPrefix(c.host, "unix://")
	transport := &http.Transport{
		DisableCompression:     true,
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 8192,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}
	// Docker upgrades before starting the process. Require the guest's fixed
	// greeting before forwarding any bytes, including startup diagnostics.
	const greeting = "sandbox-pty-v1"
	size := [2]int{rows, cols}
	resp, err := enginePost(ctx, transport, "/containers/"+container+"/exec", map[string]any{
		"AttachStdin": true, "AttachStdout": true, "AttachStderr": true,
		"Tty": true, "ConsoleSize": size, "User": user(), "WorkingDir": workdir,
		"Env": []string{"TERM=xterm-256color", "HISTFILE=/dev/null"},
		"Cmd": []string{"/bin/sh", "-c", "printf %s " + greeting + "; exec /bin/sh -i"},
	}, http.StatusCreated)
	if err != nil {
		return nil, err
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	resp.Body.Close()
	var instance struct{ ID string }
	if err != nil || len(body) > 4096 || json.Unmarshal(body, &instance) != nil || !containerID.MatchString(instance.ID) {
		return nil, errors.New("invalid Docker exec response")
	}
	path := "/exec/" + instance.ID
	resp, err = enginePost(ctx, transport, path+"/start", map[string]any{
		"Tty": true, "ConsoleSize": size,
	}, http.StatusSwitchingProtocols)
	if err != nil {
		return nil, err
	}
	conn, ok := resp.Body.(io.ReadWriteCloser)
	if !ok || !strings.EqualFold(resp.Header.Get("Upgrade"), "tcp") || resp.Header.Get("Content-Type") != "application/vnd.docker.raw-stream" {
		resp.Body.Close()
		return nil, errors.New("invalid Docker TTY upgrade")
	}
	// The upgraded connection has left the transport's ownership.
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	var hello [len(greeting)]byte
	_, err = io.ReadFull(conn, hello[:])
	if !stop() || err != nil || string(hello[:]) != greeting {
		conn.Close()
		return nil, errors.New("guest shell unavailable")
	}
	return &dockerPTY{conn, transport, path}, nil
}

// RoundTrip does not follow redirects. Only the verified Unix socket is
// reachable, regardless of proxy environment or daemon response headers.
func enginePost(ctx context.Context, transport *http.Transport, path string, data any, status int) (*http.Response, error) {
	body, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/v1.44"+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if status == http.StatusSwitchingProtocols {
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "tcp")
	}
	resp, err := transport.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != status {
		resp.Body.Close()
		return nil, fmt.Errorf("unexpected Docker exec status %d", resp.StatusCode)
	}
	return resp, nil
}

func (t *dockerPTY) Resize(ctx context.Context, cols, rows int) error {
	if !ValidSize(cols, rows) {
		return errors.New("invalid terminal size")
	}
	path := fmt.Sprintf("%s/resize?h=%d&w=%d", t.execPath, rows, cols)
	resp, err := enginePost(ctx, t.transport, path, struct{}{}, http.StatusOK)
	if err != nil {
		return err
	}
	return resp.Body.Close()
}
