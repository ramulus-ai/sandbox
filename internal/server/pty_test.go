// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type guestPTY struct {
	net.Conn
	size chan ptySize
}

func (p *guestPTY) Resize(ctx context.Context, cols, rows int) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case p.size <- ptySize{cols, rows}:
		return nil
	}
}

type ptyEngine struct {
	*testEngine
	shell  *guestPTY
	starts atomic.Int32
}

func (e *ptyEngine) OpenPTY(ctx context.Context, key string, cols, rows int) (runner.PTY, error) {
	e.starts.Add(1)
	if e.shell == nil || !jobID.MatchString(key) {
		return nil, errors.New("guest unavailable")
	}
	return e.shell, e.shell.Resize(ctx, cols, rows)
}

type channelFixture struct {
	*fixture
	server *httptest.Server
}

func newChannels(t *testing.T, cfg Config, backend Backend) *channelFixture {
	t.Helper()
	s, err := Open(cfg, backend)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	admin, err := os.ReadFile(filepath.Join(cfg.DataDir, "admin.token"))
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler(http.NotFoundHandler(), http.NotFoundHandler())
	srv := httptest.NewServer(h)
	t.Cleanup(func() {
		srv.CloseClientConnections()
		srv.Close()
	})
	return &channelFixture{&fixture{s, h, strings.TrimSpace(string(admin)), t}, srv}
}

func newPTYFixture(t *testing.T) (*channelFixture, *ptyEngine, net.Conn, string) {
	t.Helper()
	conn, guest := net.Pipe()
	t.Cleanup(func() { conn.Close(); guest.Close() })
	guest.SetDeadline(time.Now().Add(10 * time.Second))
	e := &ptyEngine{testEngine: new(testEngine), shell: &guestPTY{conn, make(chan ptySize, 8)}}
	cfg := config(t)
	cfg.PTY = true
	cfg.Limits.OutputBytes = 32
	f := newChannels(t, cfg, e)
	job := field(f.post("jobs", "start-pty", `{"command":["hold"]}`, 202), "id")
	return f, e, guest, "jobs/" + job + "/pty-sessions"
}

func (f *channelFixture) send(token, path, key, body string, status int) *http.Response {
	f.t.Helper()
	req, err := http.NewRequestWithContext(f.t.Context(), "POST", f.server.URL+"/v1/"+path, strings.NewReader(body))
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", f.server.URL)
	req.Header.Set("Authorization", "Bearer "+token)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	client := *f.server.Client()
	client.Timeout = 8 * time.Second
	if strings.HasSuffix(path, "/stream") {
		client.Timeout = 25 * time.Second
	}
	res, err := client.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { res.Body.Close() })
	if res.StatusCode != status {
		f.t.Fatalf("POST %s returned %d, want %d", path, res.StatusCode, status)
	}
	return res
}

func (f *channelFixture) call(token, path, key, body string, status int) string {
	f.t.Helper()
	res := f.send(token, path, key, body, status)
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		f.t.Fatal(err)
	}
	return string(b)
}

const initialSize = `{"cols":80,"rows":24}`

type frame struct {
	Type, Control, Reason string
	Data                  []byte
	Cursor                uint64
	Truncated             bool
}

func readPTY(t *testing.T, d *json.Decoder, want string) frame {
	t.Helper()
	var out frame
	if err := d.Decode(&out); err != nil || out.Type != want {
		t.Fatalf("expected %s, got %s: %v", want, out.Type, err)
	}
	return out
}

func (f *channelFixture) attach(token, path, ticket string, cursor uint64) (string, *json.Decoder, io.ReadCloser) {
	f.t.Helper()
	res := f.send(token, path+"/"+field(ticket, "sessionId")+"/stream", "", fmt.Sprintf(`{"ticket":%q,"cursor":%d}`, field(ticket, "ticket"), cursor), 200)
	if res.Header.Get("Content-Type") != "application/x-ndjson" || res.Header.Get("Cache-Control") != "no-store" {
		f.t.Fatal("invalid PTY response headers")
	}
	d := json.NewDecoder(res.Body)
	ready := readPTY(f.t, d, "ready")
	if ready.Cursor != cursor || ready.Control == "" {
		f.t.Fatal("missing PTY authorization or cursor")
	}
	return ready.Control, d, res.Body
}

func expectSize(t *testing.T, e *ptyEngine, want ptySize) {
	t.Helper()
	select {
	case got := <-e.shell.size:
		if got != want {
			t.Fatalf("size=%v, want %v", got, want)
		}
	case <-time.After(time.Second):
		t.Fatal("no guest resize")
	}
}

func TestPTYInteractive(t *testing.T) {
	f, e, guest, path := newPTYFixture(t)
	if !strings.Contains(f.get("info", 200), `"pty"`) {
		t.Fatal("capability missing")
	}
	first := f.call(f.token, path, "attach-01", initialSize, 201)
	if e.starts.Load() != 0 || field(first, "ticket") == "" {
		t.Fatal("ticket issuance started guest or omitted ticket")
	}
	if replay := f.call(f.token, path, "attach-01", initialSize, 409); strings.Contains(replay, field(first, "ticket")) {
		t.Fatal("ticket replayed")
	}
	sid := field(first, "sessionId")
	stream := path + "/" + sid + "/stream"
	control := path + "/" + sid + "/control"
	exchange := fmt.Sprintf(`{"ticket":%q}`, field(first, "ticket"))
	f.call(f.token, stream, "", `{"ticket":"wrong"}`, 410)
	token, d, _ := f.attach(f.token, path, first, 0)
	expectSize(t, e, ptySize{80, 24})
	f.call(f.token, stream, "", exchange, 410)
	f.call(f.token, path, "attach-02", initialSize, 409)
	input := func(seq int, data string) string {
		return fmt.Sprintf(`{"type":"input","seq":%d,"control":%q,"data":%q}`, seq, token, base64.StdEncoding.EncodeToString([]byte(data)))
	}
	f.call(f.token, control, "", input(1, strings.Repeat("x", 4097)), 400)
	f.call(f.token, control, "", input(1, ""), 400)
	f.call(f.token, control, "", input(2, "skip"), 409)
	msg := "猫\r\x03\x00"
	f.call(f.token, control, "", input(1, msg), 200)
	f.call(f.token, control, "", input(1, msg), 409)
	buf := make([]byte, len(msg))
	if _, err := io.ReadFull(guest, buf); err != nil || string(buf) != msg {
		t.Fatalf("input: %v", err)
	}
	f.call(f.token, control, "", fmt.Sprintf(`{"type":"resize","seq":2,"control":%q,"cols":104,"rows":36}`, token), 200)
	expectSize(t, e, ptySize{104, 36})
	if _, err := io.WriteString(guest, "hello"); err != nil {
		t.Fatal(err)
	}
	out := readPTY(t, d, "data")
	if string(out.Data) != "hello" || out.Cursor != 5 || out.Truncated {
		t.Fatal("bad initial output")
	}
	f.call(f.token, control, "", fmt.Sprintf(`{"type":"detach","seq":3,"control":%q}`, token), 200)
	if err := d.Decode(&frame{}); err != io.EOF {
		t.Fatalf("detach: %v", err)
	}
	f.call(f.token, control, "", input(4, "stale"), 410)
	if _, err := io.WriteString(guest, strings.Repeat("x", 40)+"tail"); err != nil {
		t.Fatal(err)
	}
	second := f.call(f.token, path, "attach-03", initialSize, 201)
	_, d, _ = f.attach(f.token, path, second, out.Cursor)
	expectSize(t, e, ptySize{80, 24})
	out = readPTY(t, d, "data")
	if out.Cursor != 49 || !out.Truncated || string(out.Data) != strings.Repeat("x", 28)+"tail" || e.starts.Load() != 1 {
		t.Fatal("incorrect bounded replay or duplicate shell")
	}
	guest.Close()
	if end := readPTY(t, d, "closed"); end.Cursor != 49 || end.Reason != "exit" {
		t.Fatal("missing terminal status")
	}
	state, err := os.ReadFile(filepath.Join(f.cfg.DataDir, "state.json"))
	if err != nil || strings.Contains(string(state), field(first, "ticket")) || strings.Contains(string(state), token) || strings.Contains(string(state), "hello") {
		t.Fatal("PTY data in durable state")
	}
}

func TestPTYAuthorizationAndExpiry(t *testing.T) {
	f, e, _, path := newPTYFixture(t)
	for _, origin := range []string{"", "null", "http://example.org", f.server.URL + "/", "https://" + strings.TrimPrefix(f.server.URL, "http://")} {
		r := httptest.NewRequest("POST", f.server.URL+"/v1/"+path, strings.NewReader(initialSize))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", origin)
		r.Header.Set("Authorization", "Bearer "+f.token)
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Errorf("accepted invalid origin, status %d", w.Code)
		}
	}
	f.call("", path, "bad-token", initialSize, 401)
	f.call(f.token, path+"?ticket=bad", "query-001", initialSize, 400)
	f.call(f.token, path, "bad-size1", `{"cols":-1,"rows":4}`, 400)
	f.call(f.token, path, "bad-size2", `{"cols":2,"rows":501}`, 400)
	f.call(f.token, path, "bad-field", `{"cols":2,"rows":10,"command":"sh"}`, 400)
	device := f.post("credentials", "device-01", `{"name":"other","ttlSeconds":60}`, 201)
	f.call(field(device, "token"), path, "other-001", initialSize, 404)
	token := f.call(f.token, path, "ticket-01", initialSize, 201)
	sid := field(token, "sessionId")
	stream := path + "/" + sid + "/stream"
	job := strings.Split(path, "/")[1]
	f.mu.Lock()
	f.jobs[job].tickets[sid].expires = now().Add(-time.Second)
	f.mu.Unlock()
	f.call(f.token, stream, "", fmt.Sprintf(`{"ticket":%q}`, field(token, "ticket")), 410)
	for i := 0; i < 4; i++ {
		f.call(f.token, path, fmt.Sprintf("new-ticket-%d", i), initialSize, 201)
	}
	f.call(f.token, path, "one-extra", initialSize, 429)
	if e.starts.Load() != 0 {
		t.Fatal("opened shell without valid grant")
	}
}

func TestPTYDeviceRevokeAndJobCancel(t *testing.T) {
	f, e, guest, _ := newPTYFixture(t)
	v := f.volume()
	j := field(f.post("jobs", "scoped-job", fmt.Sprintf(`{"command":["hold"],"volumeId":%q}`, v), 202), "id")
	path := "jobs/" + j + "/pty-sessions"
	device := f.post("credentials", "device-01", fmt.Sprintf(`{"name":"tablet","ttlSeconds":60,"volumeId":%q}`, v), 201)
	token := field(device, "token")
	ticket := f.call(token, path, "connect-1", initialSize, 201)
	stream := path + "/" + field(ticket, "sessionId") + "/stream"
	f.call(f.token, stream, "", fmt.Sprintf(`{"ticket":%q}`, field(ticket, "ticket")), 410)
	ctl, d, _ := f.attach(token, path, ticket, 0)
	expectSize(t, e, ptySize{80, 24})
	input := fmt.Sprintf(`{"control":%q,"seq":1,"type":"input","data":"eA=="}`, ctl)
	control := path + "/" + field(ticket, "sessionId") + "/control"
	f.call(f.token, control, "", input, 410)
	f.post("credentials/"+field(device, "id")+"/revoke", "revoke-001", "{}", 200)
	if err := d.Decode(&frame{}); err != io.EOF {
		t.Fatalf("revoked device still connected: %v", err)
	}
	f.call(token, control, "", input, 401)
	next := f.call(f.token, path, "admin-001", initialSize, 201)
	_, d, _ = f.attach(f.token, path, next, 0)
	expectSize(t, e, ptySize{80, 24})
	f.post("jobs/"+j+"/cancel", "cancel-01", "{}", 200)
	if err := d.Decode(&frame{}); err != io.EOF {
		t.Fatalf("stream alive after cancel: %v", err)
	}
	f.wait(j, "canceled")
	f.call(f.token, path, "cancel-02", initialSize, 409)
	if _, err := guest.Read(make([]byte, 1)); err != io.EOF {
		t.Fatal("guest socket left open")
	}
}

func TestPTYBoundedInputAndInterruptedStream(t *testing.T) {
	f, e, guest, path := newPTYFixture(t)
	ticket := f.call(f.token, path, "ticket-01", initialSize, 201)
	ctl, _, body := f.attach(f.token, path, ticket, 0)
	expectSize(t, e, ptySize{80, 24})
	control := path + "/" + field(ticket, "sessionId") + "/control"
	input := func(seq int) string {
		return fmt.Sprintf(`{"control":%q,"seq":%d,"type":"input","data":"ZQ=="}`, ctl, seq)
	}
	// The guest never reads stdin. One command may be in flight and the
	// queue has room for eight more.
	f.call(f.token, control, "", input(1), 200)
	j := strings.Split(path, "/")[1]
	f.mu.Lock()
	job := f.jobs[j]
	f.mu.Unlock()
	until := time.Now().Add(time.Second)
	for len(job.pty.commands) != 0 && time.Now().Before(until) {
		time.Sleep(time.Millisecond)
	}
	for seq := 2; seq <= 9; seq++ {
		f.call(f.token, control, "", input(seq), 200)
	}
	f.call(f.token, control, "", input(10), 429)
	body.Close()
	waitDetached(t, f, j)
	f.call(f.token, control, "", input(10), 410)
	if _, err := guest.Read(make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	next := f.call(f.token, path, "ticket-02", initialSize, 201)
	_, _, body = f.attach(f.token, path, next, 0)
	expectSize(t, e, ptySize{80, 24}) // stale queued commands were discarded
	body.Close()
}

func waitDetached(t *testing.T, f *channelFixture, j string) {
	t.Helper()
	for end := time.Now().Add(2 * time.Second); time.Now().Before(end); {
		f.mu.Lock()
		detached := f.jobs[j].owner == nil
		f.mu.Unlock()
		if detached {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal("PTY input owner was not released")
}

func TestPTYOptIn(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		cfg := config(t)
		cfg.PTY = enabled
		var e Backend = new(testEngine)
		if !enabled {
			e = &ptyEngine{testEngine: new(testEngine)}
		}
		f := newChannels(t, cfg, e)
		if strings.Contains(f.get("info", 200), `"pty"`) {
			t.Fatal("advertised unavailable feature")
		}
		f.call(f.token, "jobs/disabled/pty-sessions", "disabled-1", initialSize, 405)
	}
}

func (e *ptyEngine) RunShell(_ context.Context, _ *runner.ShellTarget, in io.Reader, out io.Writer) error {
	_, err := io.Copy(out, in)
	return err
}

func TestPTYStartFailureLeavesLineTerminalUsable(t *testing.T) {
	cfg := config(t)
	cfg.PTY = true
	e := &ptyEngine{testEngine: new(testEngine)}
	f := newChannels(t, cfg, e)
	job := field(f.post("jobs", "start-pty", `{"command":["hold"]}`, 202), "id")
	path := "jobs/" + job + "/pty-sessions"
	for i := 0; i < 2; i++ {
		out := f.call(f.token, path, fmt.Sprintf("fail-open-%d", i), initialSize, 201)
		got := f.call(f.token, path+"/"+field(out, "sessionId")+"/stream", "", fmt.Sprintf(`{"ticket":%q}`, field(out, "ticket")), 503)
		if !strings.Contains(got, "pty_unavailable") {
			t.Fatal("startup failure was not reported")
		}
	}
	if e.starts.Load() != 1 {
		t.Fatal("retried ambiguous shell launch")
	}
	line := "jobs/" + job + "/terminal"
	f.post(line, "legacy-01", `{"input":"line\n"}`, 200)
	f.post(line, "legacy-01", `{"input":"line\n"}`, 200)
	for until := time.Now().Add(time.Second); time.Now().Before(until); {
		var out frame
		if json.Unmarshal([]byte(f.get(line+"?cursor=0", 200)), &out) == nil && string(out.Data) == "line\n" && out.Cursor == 5 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("legacy terminal fallback failed")
}

func TestPTYGrantBoundToOriginAndCursor(t *testing.T) {
	f, e, _, path := newPTYFixture(t)
	out := f.call(f.token, path, "grant-001", initialSize, 201)
	stream := path + "/" + field(out, "sessionId") + "/stream"
	body := fmt.Sprintf(`{"ticket":%q,"cursor":1}`, field(out, "ticket"))
	r := httptest.NewRequest("POST", "https://another.example/v1/"+stream, strings.NewReader(body))
	r.Header.Set("Origin", "https://another.example")
	r.Header.Set("Authorization", "Bearer "+f.token)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != 410 {
		t.Fatal("ticket valid on a different origin")
	}
	f.call(f.token, stream, "", body, 400)
	f.call(f.token, stream, "", body, 410)
	if e.starts.Load() != 0 {
		t.Fatal("future cursor started a shell")
	}
}

func TestPTYRingFrames(t *testing.T) {
	const n = 20 << 10
	term := newJobPTY(n)
	in := strings.Repeat("猫", 12000)
	for i := 0; i < len(in); i += 193 {
		io.WriteString(term, in[i:min(len(in), i+193)])
	}
	first, cursor, gap, _ := term.read(0)
	if !gap || len(first) != 16<<10 {
		t.Fatal("missing gap or frame limit")
	}
	second, end, gap, _ := term.read(cursor)
	if gap || end != uint64(len(in)) || string(append(first, second...)) != in[len(in)-n:] {
		t.Fatal("ring wrap or UTF-8 boundary changed guest bytes")
	}
}
