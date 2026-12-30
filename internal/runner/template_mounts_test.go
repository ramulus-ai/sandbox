// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the actual mount flags and daemon inspection separately from the
// preheated image tests. Any local Linux image with a POSIX shell and basic
// file utilities suffices. The test never pulls or modifies an image.
func TestTemplateMountsDocker(t *testing.T) {
	image := os.Getenv("SANDBOX_TEST_TEMPLATE_MOUNTS_IMAGE")
	if image == "" {
		t.Skip("set SANDBOX_TEST_TEMPLATE_MOUNTS_IMAGE to a local test image")
	}
	if !imageRef.MatchString(image) {
		t.Fatal("invalid image reference")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	c, err := (Docker{}).connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.close()
	profile := testTemplate()
	profile.Image, err = c.checkImage(ctx, image)
	if err != nil {
		t.Fatal(err)
	}
	source, output := workspacePath(t.TempDir()), workspacePath(t.TempDir())
	if err := os.WriteFile(filepath.Join(source, "input"), []byte("example"), 0600); err != nil {
		t.Fatal(err)
	}
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	job, attempt := "job_"+hex.EncodeToString(nonce[:16]), hex.EncodeToString(nonce[16:])
	s := Spec{
		ID: job, Image: profile.Image, Workspace: source, Network: "none",
		CPUs: 1, MemoryMB: 128, Pids: 64, OutputBytes: 1024, template: &templateRun{profile, output},
		Command: []string{"/bin/sh", "-ec", `
			test "$(id -u)" != 0
			if touch /source/probe 2>/dev/null; then exit 1; fi
			cp -R /source/. .
			for dir in /tmp /workspace /workspace/node_modules /workspace/.pnpm-store /workspace/.cache; do
				grep -q " $dir tmpfs " /proc/mounts
				echo test > "$dir/probe"
			done
			cp ./input /output/report
		`},
	}
	if err := validate(ctx, s); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), cleanupTimeout)
		defer stop()
		if err := c.cleanup(cleanup, job, attempt); err != nil {
			t.Errorf("clean up %s: %v", job, err)
		}
	}()
	id, err := c.create(ctx, s, attempt)
	if err != nil {
		t.Fatal(err)
	}
	if out, err := c.command(ctx, "container", "start", "--attach", id).CombinedOutput(); err != nil {
		t.Fatalf("start: %v, %s", err, out)
	}
	if code, err := c.exitCode(ctx, id); err != nil || code != 0 {
		t.Fatalf("guest exit %d: %v", code, err)
	}
	if got, err := os.ReadFile(filepath.Join(output, "report")); err != nil || string(got) != "example" {
		t.Fatalf("unexpected staged artifact %q: %v", got, err)
	}
}
