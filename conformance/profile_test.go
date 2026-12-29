// SPDX-License-Identifier: Apache-2.0

package conformance

import (
	"context"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

// This opt-in local profile counts SDK polling and cleanup time. It is not a
// measure of real user WAN latency, image installation time or uptime.
func TestConnectionProfile(t *testing.T) {
	if os.Getenv("SANDBOX_PROFILE") != "1" || os.Getenv("SANDBOXD_TEST_BIN") == "" {
		t.Skip("set SANDBOX_PROFILE=1 and SANDBOXD_TEST_BIN on a dedicated test VM")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	s := launch(t, t.TempDir()+"/data", t.TempDir(), "")
	vol, err := s.CreateVolume(ctx, sdk.NewKey(), "profile")
	require(t, err)
	v := vol.Value.ID
	_, err = s.WakeVolume(ctx, sdk.NewKey(), v)
	require(t, err)
	for _, state := range []string{"ready", "stopped"} {
		var times []int64
		for range 20 {
			if state == "stopped" {
				_, err := s.StopVolume(ctx, sdk.NewKey(), v)
				require(t, err)
			}
			start := time.Now()
			admitted, err := s.StartJob(ctx, sdk.NewKey(), sdk.JobRequest{VolumeID: v, Command: []string{"echo", "ready"}})
			require(t, err)
			j, err := s.WaitJob(ctx, admitted.Value.ID)
			require(t, err)
			if j.State != "succeeded" || j.Stdout != "ready\n" || !j.Cleanup {
				t.Fatalf("incomplete job %s", admitted.Value.ID)
			}
			times = append(times, time.Since(start).Milliseconds())
		}
		slices.Sort(times)
		t.Logf("start state %s, 20 SDK calls through cleanup (ms) %v, p50=%d p95=%d", state, times, times[9], times[18])
	}
	usage, err := s.Usage(ctx)
	require(t, err)
	if usage.Jobs.Completed != 40 || usage.Jobs.Succeeded != 40 || usage.CleanupPending != 0 {
		t.Fatal("inconsistent job accounting")
	}
	t.Logf("job counters %+v", usage.Jobs)
}
