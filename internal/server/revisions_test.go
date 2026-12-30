// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

func (f *fixture) revision(path, key, body, match string, want int) *httptest.ResponseRecorder {
	f.t.Helper()
	method := http.MethodGet
	if key != "" {
		method = http.MethodPut
	}
	r := httptest.NewRequest(method, "/v1/volumes/"+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+f.token)
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	if match == "*" {
		r.Header.Set("If-None-Match", match)
	} else if match != "" {
		r.Header.Set("If-Match", match)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if want != 0 && w.Code != want {
		f.t.Fatalf("%s returned %d, expected %d", method, w.Code, want)
	}
	return w
}

func TestFileRevisionNegotiation(t *testing.T) {
	cfg := config(t)
	cfg.DisableFileRevisions = true
	f := setup(t, cfg, new(testEngine))
	id := f.volume()
	path := id + "/file-revision?path=x"
	if strings.Contains(f.get("info", 200), "file-revisions") {
		t.Fatal("disabled feature advertised")
	}
	f.revision(path, "", "", "", 404)
	f.revision(path, "disabled", "create", "*", 404)
	f.request("PUT", "volumes/"+id+"/file?path=x", "legacy-put", "old", 200)
	if f.get("volumes/"+id+"/file?path=x", 200) != "old" {
		t.Fatal("legacy transfer failed")
	}
	f.Close()
	cfg.DisableFileRevisions = false
	f = setup(t, cfg, new(testEngine))
	if !strings.Contains(f.get("info", 200), "file-revisions") {
		t.Fatal("missing capability")
	}
	if f.revision(path, "", "", "", 200).Body.String() != "old" {
		t.Fatal("legacy bytes not readable")
	}
	f.revision(path, "no-condition", "replace", "", 428)
	f.revision(path, "only-create", "replace", "*", 412)
	f.revision(path+"&path=y", "duplicate", "no", "*", 400)
	f.revision(path+"&extra=1", "", "", "", 400)
	f.revision(id+"/file-revision?path=..%2Fa", "unsafe-path", "no", "*", 400)
	f.revision(id+"/file-revision?path=y", "missing-file", "no", "\"missing\"", 412)
	for _, h := range []http.Header{
		{"If-Match": {"*"}}, {"If-Match": {""}}, {"If-None-Match": {"\"tag\""}},
		{"If-Match": {"W/\"tag\""}}, {"If-Match": {"\"a\", \"b\""}},
		{"If-Match": {"\"a\"", "\"b\""}}, {"If-None-Match": {"*", "*"}},
		{"If-Match": {"\"tag\""}, "If-None-Match": {"*"}},
	} {
		if _, e := revisionHeader(h); e.status != 400 {
			t.Errorf("malformed headers %v returned %d", h, e.status)
		}
	}
}

func TestFileRevisionIntentAndRecovery(t *testing.T) {
	cfg := config(t)
	f := setup(t, cfg, new(testEngine))
	id := f.volume()
	path := id + "/file-revision?path=src%2F%E6%96%87"
	const body = "text\x00\xff"
	first := f.revision(path, "create-new", body, "*", 200)
	tag := first.Header().Get("ETag")
	op := first.Header().Get("X-Operation-Id")
	if !strongTag.MatchString(tag) || field(first.Body.String(), "etag") != tag || op == "" {
		t.Fatal("missing strong etag or receipt")
	}
	var entry struct {
		Path string
		Size int64
	}
	if err := json.Unmarshal(first.Body.Bytes(), &entry); err != nil || entry.Path != "src/文" || entry.Size != int64(len(body)) {
		t.Fatalf("wrong upload response %+v", entry)
	}
	got := f.revision(path, "", "", "", 200)
	if got.Body.String() != body || got.Header().Get("ETag") != tag || got.Header().Get("Content-Type") != "application/octet-stream" || got.Header().Get("Content-Length") != "6" {
		t.Fatal("GET representation differs from PUT")
	}
	if field(f.get("operations/by-key/create-new", 200), "id") != op {
		t.Fatal("receipt mismatch")
	}
	f.revision(path, "create-new", body, tag, 409)
	f.revision(path, "create-new", "different", "*", 409)
	f.revision(path+"2", "create-new", body, "*", 409)
	next := f.revision(path, "replace-ok", "", tag, 200).Header().Get("ETag")
	if next == tag || next == "" {
		t.Fatal("save did not change revision")
	}
	f.revision(path, "replace-ok", "", next, 409)
	f.post("volumes/"+id+"/snapshots", "protect-now", "{}", 201)
	stale := f.revision(path, "edit-stale", "obsolete", tag, 412)
	if !strings.Contains(stale.Body.String(), "precondition_failed") || strings.Contains(f.get("volumes/"+id, 200), "dirtySince") {
		t.Fatal("failed save changed backup status or omitted conflict")
	}
	f.Close()
	f = setup(t, cfg, new(testEngine))
	replay := f.revision(path, "create-new", body, "*", 200)
	if replay.Body.String() != first.Body.String() || replay.Header().Get("ETag") != tag || replay.Header().Get("X-Operation-Id") != op {
		t.Fatal("receipt lost original admission")
	}
	if r := f.revision(path, "", "", "", 200); r.Body.Len() != 0 || r.Header().Get("ETag") != next {
		t.Fatal("replay mutated current bytes")
	}
	f.revision(path, "edit-stale", "obsolete", tag, 412)
}

func TestFileRevisionJobsAndMigration(t *testing.T) {
	f := setup(t, config(t), new(testEngine))
	id := f.volume()
	const file = "/file-revision?path=report"
	path := id + file
	write := f.revision(path, "before-run", "ok", "*", 200)
	old := write.Header().Get("ETag")
	job := f.post("jobs", "start-hold", fmt.Sprintf(`{"volumeId":%q,"command":["hold"]}`, id), 202)
	f.revision(path, "", "", "", 409)
	f.revision(path, "busy-save", "mine", old, 409)
	f.post("jobs/"+field(job, "id")+"/cancel", "stop-hold", "{}", 200)
	f.wait(field(job, "id"), "canceled")
	tag := f.revision(path, "", "", "", 200).Header().Get("ETag")
	if old == tag {
		t.Fatal("admitted writer did not fence earlier revision")
	}
	job = f.post("jobs", "start-build", fmt.Sprintf(`{"volumeId":%q,"command":["build"]}`, id), 202)
	f.wait(field(job, "id"), "succeeded")
	f.revision(path, "after-run", "mine", tag, 412)
	tag = f.revision(path, "", "", "", 200).Header().Get("ETag")
	f.request("PUT", "volumes/"+id+"/file?path=report", "other-writer", "ok", 200)
	f.revision(path, "after-old", "mine", tag, 412)
	tag = f.revision(path, "", "", "", 200).Header().Get("ETag")
	archive := f.get("volumes/"+id+"/export", 200)
	snap := field(f.post("volumes/"+id+"/snapshots", "snap-copy", "{}", 201), "id")
	for i, other := range []string{
		field(f.post("snapshots/"+snap+"/restore", "restore-id", `{"name":"restore"}`, 201), "id"),
		field(f.post("volumes/import?name=copy", "import-id", archive, 201), "id"),
	} {
		f.revision(other+file, fmt.Sprintf("copy-edit-%d", i), "mine", tag, 412)
		r := f.revision(other+file, "", "", "", 200)
		if r.Body.String() != "ok" || r.Header().Get("ETag") == tag {
			t.Fatal("new volume reused source version")
		}
	}
}

func TestFileRevisionCompetingDevices(t *testing.T) {
	f := setup(t, config(t), new(testEngine))
	id := f.volume()
	path := id + "/file-revision?path=data"
	tag := f.revision(path, "seed-file", "initial", "*", 200).Header().Get("ETag")
	devices := []fixture{*f, *f}
	ids := make([]string, 2)
	for i := range devices {
		c := f.post("credentials", fmt.Sprintf("issue-device-%d", i), fmt.Sprintf(`{"volumeId":%q,"ttlSeconds":600,"name":"device"}`, id), 201)
		devices[i].token = field(c, "token")
		ids[i] = field(c, "id")
		if devices[i].revision(path, "", "", "", 200).Header().Get("ETag") != tag {
			t.Fatal("inconsistent base version")
		}
	}
	other := field(f.post("volumes", "new-volume", `{"name":"other"}`, 201), "id")
	devices[0].revision(other+"/file-revision?path=data", "outsider", "no", "*", 404)
	devices[0].revision(other+"/file-revision?path=data", "", "", "", 404)
	start := make(chan struct{})
	replies := make(chan int, 2)
	for i := range devices {
		go func() {
			<-start
			replies <- devices[i].revision(path, "device-edit", fmt.Sprint(i), tag, 0).Code
		}()
	}
	close(start)
	a, b := <-replies, <-replies
	if a != 200 {
		a, b = b, a
	}
	if a != 200 || (b != 412 && b != 409) {
		t.Fatalf("competing writes returned %d and %d", a, b)
	}
	final := f.revision(path, "", "", "", 200).Body.String()
	if final != "0" && final != "1" {
		t.Fatal("neither edit committed")
	}
	for i := range devices {
		f.post("credentials/"+ids[i]+"/revoke", fmt.Sprintf("revoke-device-%d", i), "{}", 200)
		devices[i].revision(path, "device-edit", fmt.Sprint(i), tag, 401)
	}
}

func TestFileRevisionTransferLimit(t *testing.T) {
	f := setup(t, config(t), new(testEngine))
	path := f.volume() + "/file-revision?path=data"
	bytes := strings.Repeat("x", 16<<20)
	tag := f.revision(path, "at-limit", bytes, "*", 200).Header().Get("ETag")
	f.revision(path, "too-large", bytes+"y", tag, 413)
	if f.revision(path, "", "", "", 200).Header().Get("ETag") != tag {
		t.Fatal("oversized upload replaced file")
	}
}

func TestFileRevisionDockerWriter(t *testing.T) {
	image := os.Getenv("SANDBOX_TEST_REVISION_IMAGE")
	if image == "" {
		t.Skip("set SANDBOX_TEST_REVISION_IMAGE to a preloaded Linux image with sh")
	}
	cfg := config(t)
	cfg.Image = image
	f := setup(t, cfg, runner.Docker{})
	id := f.volume()
	path := id + "/file-revision?path=report"
	before := f.revision(path, "create-report", "initial", "*", 200).Header().Get("ETag")
	job := f.post("jobs", "write-report", fmt.Sprintf(`{"volumeId":%q,"command":["sh","-ec","printf built > report"]}`, id), 202)
	until := time.Now().Add(45 * time.Second)
	for {
		report := f.get("jobs/"+field(job, "id"), 200)
		if field(report, "state") == "succeeded" && strings.Contains(report, `"cleanup":true`) {
			break
		}
		if field(report, "state") != "running" || time.Now().After(until) {
			t.Fatalf("Docker writer state %q, error %q", field(report, "state"), field(report, "error"))
		}
		time.Sleep(100 * time.Millisecond)
	}
	f.revision(path, "stale-replace", "stale", before, 412)
	current := f.revision(path, "", "", "", 200)
	if current.Body.String() != "built" || current.Header().Get("ETag") == before {
		t.Fatal("job output or new revision missing")
	}
	f.revision(path, "fresh-replace", "updated", current.Header().Get("ETag"), 200)
	if f.get("volumes/"+id+"/file?path=report", 200) != "updated" {
		t.Fatal("legacy read missed the conditional write")
	}
}
