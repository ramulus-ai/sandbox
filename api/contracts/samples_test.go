// SPDX-License-Identifier: Apache-2.0

package contracts_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"

	"github.com/ramulus-ai/sandbox/sdk"
)

// Exercise the same baseline wire values as the TypeScript client without
// importing, building or starting the server implementation.
func TestPublicVectors(t *testing.T) {
	data, err := os.ReadFile("samples/v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples struct {
		Info, Job, FutureVolume, Terminal, Problem, Operation json.RawMessage
		Request                                               sdk.JobRequest
		Uploads                                               []struct {
			Size    int
			Allowed bool
		}
	}
	if err := json.Unmarshal(data, &samples); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/info":
			w.Write(samples.Info)
		case "GET /v1/volumes/v":
			w.Write(samples.FutureVolume)
		case "GET /v1/jobs/job_example/terminal":
			w.Write(samples.Terminal)
		case "GET /v1/operations/by-key/fixture-key":
			w.Write(samples.Operation)
		case "POST /v1/volumes/v/stop":
			w.WriteHeader(409)
			w.Write(samples.Problem)
		case "POST /v1/jobs":
			var request sdk.JobRequest
			decoder := json.NewDecoder(r.Body)
			decoder.DisallowUnknownFields()
			if decoder.Decode(&request) != nil || !reflect.DeepEqual(request, samples.Request) {
				t.Error("unexpected job intent")
			}
			w.Header().Set("X-Operation-Id", "op_example")
			w.WriteHeader(202)
			w.Write(samples.Job)
		case "PUT /v1/volumes/v/file":
			n, err := io.Copy(io.Discard, r.Body)
			if err != nil || n > sdk.MaxUploadBytes {
				t.Error("invalid upload")
			}
			w.Header().Set("X-Operation-Id", "op_upload")
			json.NewEncoder(w).Encode(sdk.File{Path: "draft.txt", Size: n})
		default:
			t.Errorf("unexpected method or route")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	client, err := sdk.New(server.URL, "fixture")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	info, err := client.Info(ctx)
	if err != nil || info.CredentialID != "admin" || info.VolumeID != "" {
		t.Fatal("info", err)
	}
	job, err := client.StartJob(ctx, "fixture-key", samples.Request)
	if err != nil || job.Value.ID != "job_example" || job.Value.OperationID != job.OperationID {
		t.Fatal("admission", err)
	}
	op, err := client.GetOperationByKey(ctx, job.Key)
	if err != nil || op.ID != job.OperationID || op.ResourceID != job.Value.ID {
		t.Fatal("receipt", err)
	}
	term, err := client.ReadTerminal(ctx, job.Value.ID, 0)
	if err != nil || term.Cursor != 3 || !bytes.Equal(term.Data, []byte{0, 255, 128}) {
		t.Fatal("binary", err)
	}
	v, err := client.GetVolume(ctx, "v")
	if err != nil || v.State != "future" {
		t.Fatal("future state", err)
	}
	_, err = client.StopVolume(ctx, "fixture-stop", "v")
	var problem *sdk.APIError
	if !errors.As(err, &problem) || problem.StatusCode != 409 || problem.Code != "busy" || problem.OperationID != "op_busy" {
		t.Fatal("error envelope", err)
	}
	for i, sample := range samples.Uploads {
		result, err := client.UploadFile(ctx, "fixture-upload-"+string(rune('a'+i)), "v", "draft.txt", bytes.NewReader(make([]byte, sample.Size)))
		if (err == nil) != sample.Allowed || (err == nil && result.Value.Size != int64(sample.Size)) {
			t.Fatalf("size %d: %v", sample.Size, err)
		}
	}
}
