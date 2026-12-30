// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type liveDocker struct {
	runner.Docker
	t *testing.T
}

func (d liveDocker) OpenPTY(ctx context.Context, id string, cols, rows int) (runner.PTY, error) {
	p, err := d.Docker.OpenPTY(ctx, id, cols, rows)
	if err != nil {
		d.t.Logf("Docker PTY setup: %v", err)
	}
	return p, err
}

// Run explicitly on an isolated Linux Docker host with alpine:3.22 preloaded.
// Uses the production runner and HTTP handler. No system Sandbox data or
// listener is reused. The ordinary offline suite does not access Docker.
func TestLinuxDockerInteractive(t *testing.T) {
	if os.Getenv("SANDBOX_TEST_INTERACTIVE") != "1" {
		t.Skip("requires explicit SANDBOX_TEST_INTERACTIVE=1 on a dedicated Linux Docker host")
	}
	cfg := config(t)
	cfg.PTY = true
	cfg.PreviewListen = previewAddress
	cfg.PreviewPorts = []int{3000}
	f := newChannels(t, cfg, liveDocker{t: t})
	// Bind only inside the network-isolated guest. Keep the main process
	// alive after the single response to test cancellation and cleanup.
	launch := string(encode(map[string]any{"command": []string{"/bin/sh", "-c",
		`printf 'HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\npreview-ok' | /bin/busybox nc -l -p 3000 >/dev/null; sleep 45`}}))
	job := field(f.post("jobs", "linux-run", launch, 202), "id")
	path := "jobs/" + job + "/pty-sessions"
	ticket := f.call(f.token, path, "linux-open", initialSize, 201)
	control, d, body := f.attach(f.token, path, ticket, 0)
	defer body.Close()
	endpoint := path + "/" + field(ticket, "sessionId") + "/control"
	send := func(seq int, data string) {
		t.Helper()
		f.call(f.token, endpoint, "", fmt.Sprintf(`{"seq":%d,"type":"input","control":%q,"data":%q}`, seq, control,
			base64.StdEncoding.EncodeToString([]byte(data))), 200)
	}
	expect := func(text string) {
		t.Helper()
		var output strings.Builder
		for output.Len() < 64<<10 {
			data := readPTY(t, d, "data").Data
			output.Write(data)
			if strings.Contains(output.String(), text) {
				return
			}
		}
		t.Fatal("guest did not report expected terminal state")
	}
	send(1, "test -t 0 && test -t 1 && stty size\r")
	expect("\r\n24 80\r\n")
	f.call(f.token, endpoint, "", fmt.Sprintf(`{"seq":2,"type":"resize","control":%q,"cols":100,"rows":32}`, control), 200)
	send(3, "stty size\r")
	expect("\r\n32 100\r\n")
	out := f.call(f.token, "jobs/"+job+"/previews", "linux-view", `{"port":3000}`, 201)
	w := view(f.PreviewHandler(), "POST", field(out, "url"), "http://"+previewAddress, "ticket="+field(out, "ticket"))
	if w.Code != 200 || w.Body.String() != "preview-ok" {
		t.Fatalf("guest loopback preview failed, status %d", w.Code)
	}
	f.post("jobs/"+job+"/cancel", "linux-stop", "{}", 200)
	if !strings.Contains(f.wait(job, "canceled"), `"cleanup":true`) {
		t.Fatal("job cleanup not confirmed")
	}
}
