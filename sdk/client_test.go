// SPDX-License-Identifier: Apache-2.0

package sdk_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ramulus-ai/sandbox/sdk"
)

const (
	key   = "request:01.a-b_c"
	token = "fake-device-token"
	raw   = "data\x00\xfe\xff"
)

func server(t *testing.T, h http.HandlerFunc) *sdk.Client {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := "Bearer " + token
		if r.URL.Path == "/healthz" {
			auth = ""
		}
		if r.Header.Get("Authorization") != auth || strings.Contains(r.RequestURI, token) {
			t.Error("wrong credential handling")
		}
		if r.Method == "GET" {
			if r.Header.Get("Idempotency-Key") != "" {
				t.Error("unexpected key on GET")
			}
		} else if r.Header.Get("Idempotency-Key") != key {
			t.Error("wrong mutation key")
		}
		h(w, r)
	}))
	t.Cleanup(s.Close)
	c, err := sdk.New(s.URL+"/", token+"\n")
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func reply(w http.ResponseWriter, body string) { io.WriteString(w, body) }

func TestSnapshotReadback(t *testing.T) {
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		reply(w, `{"items":[{"id":"old"},{"id":"latest","verifiedAt":"2026-12-29T02:04:09Z","generation":13,"stateRevision":27,"sha256":"example","invalid":true}]}`)
	})
	items, err := c.ListSnapshots(t.Context())
	if err != nil || len(items) != 2 {
		t.Fatalf("snapshot list: %v", err)
	}
	if items[0] != (sdk.Snapshot{ID: "old"}) {
		t.Fatal("fabricated evidence on older response")
	}
	s := items[1]
	if s.VerifiedAt == nil || s.VerifiedAt.Second() != 9 || s.Generation != 13 || s.StateRevision != 27 || s.Digest != "example" || !s.Invalid {
		t.Fatal("lost readback fields")
	}
}

func TestReads(t *testing.T) {
	ctx := t.Context()
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("unexpected method %s", r.Method)
		}
		switch r.RequestURI {
		case "/healthz":
			reply(w, "healthy")
		case "/v1/info":
			reply(w, `{"version":"v1","runnerReady":true,"credentialId":"device","volumeId":"vol","isolation":"container","network":"none","features":["snapshot"],"limits":{"volumes":10,"cpus":2,"volumeBytes":4294967296},"sourceUrl":"/source.tar.gz"}`)
		case "/v1/volumes":
			reply(w, `{"items":[{"id":"vol","name":"code","state":"stopped","createdAt":"2026-12-29T02:00:00Z"}]}`)
		case "/v1/volumes/vol":
			reply(w, `{"id":"vol","state":"ready","lastBackupAt":"2026-12-29T02:00:00Z","backupError":"full"}`)
		case "/v1/volumes/vol/files":
			reply(w, `{"items":[{"path":"a","size":999}]}`)
		case "/v1/volumes/vol/file?path=a+b%2F%2B%26%23%3F", "/v1/volumes/vol/export":
			reply(w, raw)
		case "/v1/jobs":
			reply(w, `{"items":[{"id":"j","state":"running","operationId":"start"}]}`)
		case "/v1/jobs/j":
			reply(w, `{"id":"j","state":"failed","image":"build","cpus":2,"memoryMB":64,"timeoutSeconds":30,"network":"none","exitCode":2,"stderr":"error","truncated":true,"cleanup":true,"finishedAt":"2026-12-29T02:00:01Z"}`)
		case "/v1/snapshots":
			reply(w, `{"items":[{"id":"s","automatic":true,"volumeId":"vol"}]}`)
		case "/v1/operations":
			reply(w, `{"items":[{"id":"op","resourceId":"j","action":"run"}]}`)
		case "/v1/operations/op", "/v1/operations/by-key/" + key:
			reply(w, `{"id":"op","state":"interrupted","error":"restart"}`)
		case "/v1/credentials":
			reply(w, `{"items":[{"id":"c","expiresAt":"2026-12-29T03:00:00Z","revoked":true}]}`)
		default:
			t.Errorf("unexpected URI %q", r.RequestURI)
			http.NotFound(w, r)
		}
	})
	if err := c.Health(ctx); err != nil {
		t.Fatal(err)
	}
	if info, err := c.Info(ctx); err != nil || info.Limits.VolumeBytes != 1<<32 || !info.RunnerReady || info.SourceURL != "/source.tar.gz" || info.Limits.Volumes != 10 || info.VolumeID != "vol" || info.Isolation != "container" || info.Network != "none" || len(info.Features) != 1 {
		t.Fatal(info, err)
	}
	if v, err := c.ListVolumes(ctx); err != nil || len(v) != 1 || v[0].CreatedAt.Year() != 2026 {
		t.Fatal(v, err)
	}
	if v, err := c.GetVolume(ctx, "vol"); err != nil || v.LastBackupAt == nil || v.BackupError != "full" {
		t.Fatal(v, err)
	}
	if files, err := c.ListFiles(ctx, "vol"); err != nil || len(files) != 1 || files[0].Size != 999 {
		t.Fatal(files, err)
	}
	var dst bytes.Buffer
	if err := c.DownloadFile(ctx, "vol", "a b/+&#?", &dst); err != nil || dst.String() != raw {
		t.Fatal(dst.String(), err)
	}
	dst.Reset()
	if err := c.ExportVolume(ctx, "vol", &dst); err != nil || dst.String() != raw {
		t.Fatal(dst.String(), err)
	}
	if jobs, err := c.ListJobs(ctx); err != nil || len(jobs) != 1 || jobs[0].OperationID != "start" {
		t.Fatal(jobs, err)
	}
	if j, err := c.GetJob(ctx, "j"); err != nil || j.ExitCode != 2 || !j.Truncated || j.FinishedAt == nil || j.CPUs != 2 || j.MemoryMB != 64 || j.TimeoutSeconds != 30 || j.Image != "build" || j.Network != "none" {
		t.Fatal(j, err)
	}
	if s, err := c.ListSnapshots(ctx); err != nil || len(s) != 1 || !s[0].Automatic {
		t.Fatal(s, err)
	}
	if ops, err := c.ListOperations(ctx); err != nil || len(ops) != 1 || ops[0].ResourceID != "j" {
		t.Fatal(ops, err)
	}
	if op, err := c.GetOperation(ctx, "op"); err != nil || op.Error != "restart" {
		t.Fatal(op, err)
	}
	if op, err := c.GetOperationByKey(ctx, key); err != nil || op.State != "interrupted" {
		t.Fatal(op, err)
	}
	if creds, err := c.ListCredentials(ctx); err != nil || len(creds) != 1 || !creds[0].Revoked || creds[0].ExpiresAt.Hour() != 3 {
		t.Fatal(creds, err)
	}
}

func receipt[T any](result sdk.Result[T], err error) error {
	if err != nil {
		return err
	}
	if result.OperationID != "mutation" || result.Key != key {
		return errors.New("operation receipt lost")
	}
	return nil
}

func TestMutationContract(t *testing.T) {
	ctx := t.Context()
	const vol = `{"id":"v","state":"stopped"}`
	const deleted = `{"deleted":true,"id":"v"}`
	tests := []struct {
		request, body, response string
		run                     func(*sdk.Client) error
	}{
		{"POST /v1/volumes", `{"name":"code"}`, vol, func(c *sdk.Client) error { return receipt(c.CreateVolume(ctx, key, "code")) }},
		{"POST /v1/volumes/v/wake", "{}", vol, func(c *sdk.Client) error { return receipt(c.WakeVolume(ctx, key, "v")) }},
		{"POST /v1/volumes/v/stop", "{}", vol, func(c *sdk.Client) error { return receipt(c.StopVolume(ctx, key, "v")) }},
		{"POST /v1/volumes/v/delete", `{"confirm":"v"}`, deleted, func(c *sdk.Client) error { return receipt(c.DeleteVolume(ctx, key, "v", "v")) }},
		{"PUT /v1/volumes/v/file?path=dir%2Fa+%2B%26", raw, `{"path":"dir/a +&","size":7}`, func(c *sdk.Client) error {
			return receipt(c.UploadFile(ctx, key, "v", "dir/a +&", strings.NewReader(raw)))
		}},
		{"POST /v1/volumes/import?name=new+%2B+%26", raw, vol, func(c *sdk.Client) error { return receipt(c.ImportVolume(ctx, key, "new + &", strings.NewReader(raw))) }},
		{"POST /v1/volumes/v/snapshots", "{}", `{"id":"s","volumeId":"v"}`, func(c *sdk.Client) error { return receipt(c.CreateSnapshot(ctx, key, "v")) }},
		{"POST /v1/snapshots/s/restore", `{"name":"restored"}`, vol, func(c *sdk.Client) error { return receipt(c.RestoreSnapshot(ctx, key, "s", "restored")) }},
		{"POST /v1/snapshots/s/delete", `{"confirm":"s"}`, `{"deleted":true,"id":"s"}`, func(c *sdk.Client) error { return receipt(c.DeleteSnapshot(ctx, key, "s", "s")) }},
		{"POST /v1/jobs", `{"volumeId":"v","command":["echo","a b"],"timeoutSeconds":30,"cpus":1,"memoryMB":64}`, `{"id":"j","state":"running","operationId":"mutation"}`, func(c *sdk.Client) error {
			return receipt(c.StartJob(ctx, key, sdk.JobRequest{VolumeID: "v", Command: []string{"echo", "a b"}, TimeoutSeconds: 30, CPUs: 1, MemoryMB: 64}))
		}},
		{"POST /v1/jobs/j/cancel", "{}", `{"id":"j","state":"canceled","operationId":"start"}`, func(c *sdk.Client) error {
			r, err := c.CancelJob(ctx, key, "j")
			if r.Value.OperationID != "start" {
				return errors.New("lost job's own operation")
			}
			return receipt(r, err)
		}},
		{"POST /v1/credentials", `{"name":"device","ttlSeconds":60}`, `{"id":"c","token":"issued-once"}`, func(c *sdk.Client) error {
			r, err := c.CreateCredential(ctx, key, sdk.CredentialRequest{Name: "device", TTLSeconds: 60})
			data, _ := json.Marshal(r)
			if r.Value.Token != "issued-once" || strings.Contains(string(data)+fmt.Sprintf("%+v %#v", r, r), "issued-once") {
				return errors.New("one-time secret handling")
			}
			return receipt(r, err)
		}},
		{"POST /v1/credentials", `{"name":"ide","ttlSeconds":3600,"volumeId":"v"}`, `{"id":"c","volumeId":"v","token":"once"}`, func(c *sdk.Client) error {
			r, err := c.CreateCredential(ctx, key, sdk.CredentialRequest{Name: "ide", TTLSeconds: 3600, VolumeID: "v"})
			if r.Value.VolumeID != "v" {
				return errors.New("credential scope missing")
			}
			return receipt(r, err)
		}},
		{"POST /v1/credentials/c/revoke", "{}", `{"id":"c","revoked":true}`, func(c *sdk.Client) error { return receipt(c.RevokeCredential(ctx, key, "c")) }},
	}
	for _, test := range tests {
		t.Run(test.request, func(t *testing.T) {
			c := server(t, func(w http.ResponseWriter, r *http.Request) {
				if test.request == "POST /v1/volumes/v/delete" && r.Method == "GET" && r.RequestURI == "/v1/volumes/v" {
					reply(w, vol)
					return
				}
				if r.Method+" "+r.RequestURI != test.request {
					t.Error(r.Method, r.RequestURI)
				}
				data, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				if test.body == raw {
					if r.Header.Get("Content-Type") != "application/octet-stream" || string(data) != raw {
						t.Error("binary transfer changed")
					}
				} else {
					var got, want any
					if r.Header.Get("Content-Type") != "application/json" || json.Unmarshal(data, &got) != nil || json.Unmarshal([]byte(test.body), &want) != nil || !reflect.DeepEqual(got, want) {
						t.Errorf("body %s, expected %s", data, test.body)
					}
				}
				w.Header().Set("X-Operation-Id", "mutation")
				w.WriteHeader(http.StatusCreated)
				reply(w, test.response)
			})
			if err := test.run(c); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestLocalValidation(t *testing.T) {
	ctx := t.Context()
	c := server(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected request", r.RequestURI) })
	for _, bad := range []string{"", "short", "abcdefgh?", "key/other", strings.Repeat("a", 129)} {
		if _, err := c.CreateVolume(ctx, bad, "v"); err == nil {
			t.Error("accepted invalid key")
		}
		if _, err := c.GetOperationByKey(ctx, bad); err == nil {
			t.Error("accepted invalid lookup key")
		}
	}
	if _, err := c.GetVolume(ctx, ".."); err == nil {
		t.Error("accepted dot segment")
	}
	if _, err := c.DeleteVolume(ctx, key, "v", "other"); err == nil {
		t.Error("accepted wrong confirmation")
	}
	if _, err := c.DeleteSnapshot(ctx, key, "s", ""); err == nil {
		t.Error("accepted missing confirmation")
	}
	if _, err := c.CreateCredential(ctx, key, sdk.CredentialRequest{Name: "c", TTLSeconds: 59}); err == nil {
		t.Error("accepted short expiration")
	}
	if _, err := c.CreateCredential(ctx, key, sdk.CredentialRequest{Name: "c", TTLSeconds: 2592001}); err == nil {
		t.Error("accepted long expiration")
	}
	if _, err := c.StartJob(ctx, key, sdk.JobRequest{}); err == nil {
		t.Error("accepted empty command")
	}
	if _, err := c.UploadFile(ctx, key, "v", "x", io.LimitReader(zeros{}, sdk.MaxUploadBytes+1)); err == nil {
		t.Error("accepted file over 16 MiB")
	}
}

type zeros struct{}

func (zeros) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func TestAuthAndRedirects(t *testing.T) {
	for _, root := range []string{"ftp://127.0.0.1", "http://x:secret@localhost", "http://localhost?token=secret", "https://localhost/#secret", "://"} {
		if _, err := sdk.New(root, token); err == nil || strings.Contains(err.Error(), "secret") {
			t.Error("invalid server URL handling")
		}
	}
	var count atomic.Int32
	c := server(t, func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		http.Redirect(w, r, "/forbidden", http.StatusTemporaryRedirect)
	})
	path := filepath.Join(t.TempDir(), "device.token")
	if err := os.WriteFile(path, []byte(token+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SANDBOX_URL", c.String())
	t.Setenv("SANDBOX_TOKEN", "")
	t.Setenv("SANDBOX_TOKEN_FILE", path)
	env, err := sdk.NewFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Info(t.Context()); err == nil || count.Load() != 1 {
		t.Fatal("redirect followed or not reported")
	}
	if strings.Contains(fmt.Sprintf("%v %#v", env, env), token) {
		t.Fatal("credential in client formatting")
	}
	t.Setenv("SANDBOX_TOKEN", "override")
	if got, _ := sdk.TokenFromEnv(); got != "override" {
		t.Fatal("token did not override file")
	}
}
