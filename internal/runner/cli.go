// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Resolve the active context once. Subsequent invocations use the same local
// socket and an empty CLI configuration, so neither context changes nor Docker
// client proxy credentials can silently change the job.
type client struct {
	binary, host, config string
}

func (d Docker) connect(ctx context.Context) (*client, error) {
	if os.Geteuid() <= 0 || os.Getegid() <= 0 {
		return nil, errors.New("run the service with a non-root UID and GID")
	}
	if d.Binary == "" {
		d.Binary = "docker"
	}
	path, err := exec.LookPath(d.Binary)
	if err != nil {
		return nil, fmt.Errorf("find Docker CLI: %w", err)
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("Docker CLI must resolve to an absolute path")
	}
	c := &client{binary: path}
	out, err := c.call(ctx, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
	if err != nil {
		return nil, err
	}
	host := strings.TrimSpace(out)
	socket, unix := strings.CutPrefix(host, "unix://")
	if !unix || !filepath.IsAbs(socket) || strings.ContainsAny(socket, "\n\r?#\x00") {
		return nil, errors.New("a local Docker Unix socket is required for workspace mounts")
	}
	c.host = host
	c.config, err = os.MkdirTemp("", "sandbox-docker-")
	if err != nil {
		return nil, fmt.Errorf("create private Docker configuration: %w", err)
	}
	return c, nil
}

func (c *client) close() { os.RemoveAll(c.config) }

func (c *client) command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, c.binary, args...)
	cmd.WaitDelay = time.Second
	if c.host != "" {
		cmd.Env = []string{
			"DOCKER_HOST=" + c.host, "DOCKER_CONFIG=" + c.config,
			"HOME=" + c.config, "PATH=" + os.Getenv("PATH"), "TMPDIR=" + os.TempDir(),
		}
	}
	return cmd
}

// call handles only control messages. Never return raw daemon diagnostics,
// image metadata, environment variables or command arguments to a job.
func (c *client) call(ctx context.Context, args ...string) (string, error) {
	cmd := c.command(ctx, args...)
	// A create is inert. Give its in-flight response up to WaitDelay to
	// arrive on cancellation so cleanup does not race daemon registration.
	if args[0] == "container" && args[1] == "create" {
		cmd.Cancel = nil
	}
	output := capture{remaining: 1 << 20}
	cmd.Stdout, _ = output.writers()
	err := cmd.Run()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		op := args[0]
		if op != "info" {
			op += " " + args[1]
		}
		return "", fmt.Errorf("docker %s: %w", op, err)
	}
	if output.truncated {
		return "", errors.New("Docker control message too large")
	}
	return output.stdout.String(), nil
}

func (c *client) check(ctx context.Context) error {
	out, err := c.call(ctx, "info", "--format", "{{json .}}")
	if err != nil {
		return fmt.Errorf("check local Docker Engine: %w", err)
	}
	var info struct {
		OSType                                                       string
		MemoryLimit, SwapLimit, CPUCfsQuota, CPUCfsPeriod, PidsLimit bool
		SecurityOptions                                              []string
	}
	if err = json.Unmarshal([]byte(out), &info); err != nil {
		return errors.New("invalid Docker Engine information")
	}
	if info.OSType != "linux" || !info.MemoryLimit || !info.SwapLimit || !info.CPUCfsQuota || !info.CPUCfsPeriod || !info.PidsLimit {
		return errors.New("Linux Docker Engine with CPU, memory, swap and PID limits is required")
	}
	seccomp := false
	for _, option := range info.SecurityOptions {
		switch strings.SplitN(option, ",", 2)[0] {
		case "name=seccomp":
			seccomp = !strings.Contains(option, "unconfined")
		case "name=rootless", "name=userns":
			return errors.New("Docker UID remapping cannot guarantee workspace ownership")
		}
	}
	if !seccomp {
		return errors.New("Docker seccomp protection is required")
	}
	return nil
}

func (c *client) checkImage(ctx context.Context, image string) (string, error) {
	return c.checkLocalImage(ctx, image, nil)
}

func (c *client) checkLocalImage(ctx context.Context, image string, t *Template) (string, error) {
	if err := c.check(ctx); err != nil {
		return "", err
	}
	out, err := c.call(ctx, "image", "inspect", "--format", "{{json .}}", "--", image)
	if err != nil {
		return "", fmt.Errorf("inspect local image (preload it before running jobs): %w", err)
	}
	var metadata struct {
		ID, OS, Architecture string
		Config               *struct {
			Volumes map[string]json.RawMessage
			Labels  map[string]string
		}
	}
	if json.Unmarshal([]byte(out), &metadata) != nil || metadata.OS != "linux" ||
		metadata.Config == nil || !imageID.MatchString(metadata.ID) {
		return "", errors.New("a valid local Linux image is required")
	}
	if len(metadata.Config.Volumes) != 0 {
		return "", errors.New("image-declared volumes are not allowed")
	}
	if t != nil && !t.matchesImage(metadata.ID, metadata.Architecture, metadata.Config.Labels) {
		return "", errors.New("preloaded image does not match the approved dependency environment")
	}
	return metadata.ID, nil
}

// Continue draining both pipes after exhausting their combined budget so an
// output-heavy process cannot block the attach stream or grow memory unbounded.
type capture struct {
	mu             sync.Mutex
	stdout, stderr strings.Builder
	remaining      int
	truncated      bool
}

type stream struct {
	*capture
	dst *strings.Builder
}

func (b *capture) writers() (io.Writer, io.Writer) {
	return stream{b, &b.stdout}, stream{b, &b.stderr}
}

func (w stream) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := min(len(p), w.remaining)
	w.dst.Write(p[:n])
	w.remaining -= n
	if n < len(p) {
		w.truncated = true
	}
	return len(p), nil
}
