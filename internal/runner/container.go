// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

func (c *client) create(ctx context.Context, s Spec, attempt string) (string, error) {
	memory := strconv.Itoa(s.MemoryMB) + "m"
	args := []string{
		"container", "create", "--name", name(s.ID),
		"--label", jobLabel + "=" + s.ID, "--label", attemptLabel + "=" + attempt,
		"--pull=never", "--restart=no", "--log-driver=none",
		"--init", "--no-healthcheck", "--stop-signal=SIGTERM",
		"--user", user(), "--cap-drop=ALL", "--security-opt=no-new-privileges=true",
		"--network=none", "--ipc=private", "--cgroupns=private", "--read-only",
		"--cpus", strconv.Itoa(s.CPUs), "--memory", memory, "--memory-swap", memory,
		"--pids-limit", strconv.Itoa(s.Pids), "--ulimit=nofile=1024:1024", "--ulimit=core=0:0",
	}
	if s.template == nil {
		args = append(args, "--tmpfs", "/tmp:"+tmpOptions,
			"--mount", "type=bind,source="+s.Workspace+",target="+workdir+",bind-recursive=disabled")
	} else {
		args = append(args, s.template.mountArgs(s.Workspace)...)
	}
	args = append(args, "--workdir", workdir, "--env", "HOME=/tmp", "--entrypoint="+s.Command[0], "--", s.Image)
	out, err := c.call(ctx, append(args, s.Command[1:]...)...)
	if err != nil {
		return "", fmt.Errorf("create job with preloaded image: %w", err)
	}
	id := strings.TrimSpace(out)
	if !containerID.MatchString(id) {
		return "", errors.New("invalid Docker container ID")
	}
	out, err = c.call(ctx, "container", "inspect", "--format", "{{json .}}", id)
	if err != nil {
		return "", fmt.Errorf("inspect created job: %w", err)
	}
	if err = verifyContainer(out, id, s, attempt); err != nil {
		return "", err
	}
	return id, nil
}

// Check the actual configuration before starting any user process. In
// particular, Docker can silently discard unsupported limits, and an image's
// VOLUME directives could otherwise introduce additional writable mounts.
func verifyContainer(out, id string, s Spec, attempt string) error {
	var container struct {
		ID, Name, Path, Image string
		Args                  []string
		State                 struct{ Status string }
		Config                struct {
			Labels           map[string]string
			User, WorkingDir string
			Volumes          map[string]json.RawMessage
		}
		HostConfig struct {
			Memory, MemorySwap, NanoCPUs, PidsLimit     int64
			NetworkMode, IpcMode, CgroupnsMode, PidMode string
			ReadonlyRootfs, Privileged                  bool
			CapDrop, CapAdd, SecurityOpt                []string
			LogConfig                                   struct{ Type string }
			Tmpfs                                       map[string]string
			Binds, VolumesFrom                          []string
			Mounts                                      []struct {
				Type, Source, Target string
				ReadOnly             bool
				BindOptions          struct{ NonRecursive bool }
			}
		}
		Mounts []struct {
			Type, Source, Destination string
			RW                        bool
		}
	}
	if json.Unmarshal([]byte(out), &container) != nil {
		return errors.New("invalid created container information")
	}
	cfg, host := container.Config, container.HostConfig
	if container.ID != id || container.Name != "/"+name(s.ID) || container.State.Status != "created" ||
		cfg.Labels[jobLabel] != s.ID || cfg.Labels[attemptLabel] != attempt {
		return errors.New("unexpected Docker container identity or state")
	}
	if container.Path != s.Command[0] || !slices.Equal(container.Args, s.Command[1:]) ||
		cfg.User != user() || cfg.WorkingDir != workdir {
		return errors.New("Docker did not apply the job command, user or working directory")
	}
	if host.Memory != int64(s.MemoryMB)<<20 || host.MemorySwap != host.Memory ||
		host.NanoCPUs != int64(s.CPUs)*1_000_000_000 || host.PidsLimit != int64(s.Pids) ||
		host.LogConfig.Type != "none" {
		return errors.New("Docker did not enforce job resource limits")
	}
	if host.NetworkMode != "none" || host.IpcMode != "private" || host.CgroupnsMode != "private" ||
		(host.PidMode != "" && host.PidMode != "private") || !host.ReadonlyRootfs || host.Privileged ||
		len(host.CapAdd) != 0 || !slices.Contains(host.CapDrop, "ALL") ||
		!(slices.Contains(host.SecurityOpt, "no-new-privileges=true") || slices.Contains(host.SecurityOpt, "no-new-privileges")) {
		return errors.New("Docker did not enforce job isolation")
	}
	if len(cfg.Volumes) != 0 || len(host.Binds) != 0 || len(host.VolumesFrom) != 0 {
		return errors.New("unexpected additional Docker mounts")
	}
	type bind struct {
		source   string
		readOnly bool
	}
	expected := map[string]bind{workdir: {s.Workspace, false}}
	if s.template != nil {
		if container.Image != s.template.profile.Image || !maps.Equal(host.Tmpfs, s.template.tmpfs()) {
			return errors.New("Docker did not enforce the approved template image or temporary mounts")
		}
		expected = map[string]bind{"/source": {s.Workspace, true}, "/output": {s.template.output, false}}
	}
	if len(host.Mounts) != len(expected) || len(container.Mounts) != len(expected) {
		return errors.New("unexpected workspace mounts")
	}
	requested := maps.Clone(expected)
	for _, mount := range host.Mounts {
		want, ok := requested[mount.Target]
		if !ok || mount.Type != "bind" || !workspaceSource(mount.Source, want.source) ||
			!mount.BindOptions.NonRecursive || mount.ReadOnly != want.readOnly {
			return errors.New("Docker did not apply the non-recursive workspace bind")
		}
		delete(requested, mount.Target)
	}
	for _, mount := range container.Mounts {
		want, ok := expected[mount.Destination]
		if !ok || mount.Type != "bind" || !workspaceSource(mount.Source, want.source) || mount.RW == want.readOnly {
			return errors.New("unexpected workspace mount")
		}
		delete(expected, mount.Destination)
	}
	return nil
}

func workspaceSource(source, workspace string) bool {
	// Docker Desktop may translate the source into its Linux VM namespace.
	return source == workspace || (runtime.GOOS == "darwin" &&
		(source == "/host_mnt"+workspace || source == "/run/desktop/mnt/host"+workspace))
}

func (c *client) exitCode(ctx context.Context, id string) (int, error) {
	out, err := c.call(ctx, "container", "inspect", "--format", "{{json .State}}", id)
	if err != nil {
		return -1, fmt.Errorf("inspect job exit: %w", err)
	}
	var state struct {
		Status, Error string
		ExitCode      *int
	}
	if json.Unmarshal([]byte(out), &state) != nil || state.Status != "exited" || state.Error != "" ||
		state.ExitCode == nil || *state.ExitCode < 0 || *state.ExitCode > 255 {
		return -1, errors.New("Docker did not confirm a process exit")
	}
	return *state.ExitCode, nil
}

type managed struct{ id, attempt, state string }

// An exact name filter includes foreign containers. A successful empty list
// distinguishes absence from daemon failure without parsing CLI error prose.
func (c *client) find(ctx context.Context, id string) (managed, error) {
	const format = `{{.ID}}|{{.Names}}|{{.Label "` + jobLabel + `"}}|{{.Label "` + attemptLabel + `"}}|{{.State}}`
	out, err := c.call(ctx, "container", "ls", "--all", "--no-trunc", "--filter", "name=^/"+name(id)+"$", "--format", format)
	if err != nil {
		return managed{}, fmt.Errorf("look up job: %w", err)
	}
	if out == "" {
		return managed{}, nil
	}
	fields := strings.Split(strings.TrimSuffix(out, "\n"), "|")
	if len(fields) != 5 || !containerID.MatchString(fields[0]) || fields[1] != name(id) ||
		fields[2] != id || !attemptID.MatchString(fields[3]) || fields[4] == "" {
		return managed{}, errors.New("refusing to operate on an unmanaged container")
	}
	return managed{fields[0], fields[3], fields[4]}, nil
}

func (c *client) cleanup(ctx context.Context, id, attempt string) error {
	job, err := c.find(ctx, id)
	if err != nil || job.id == "" {
		return err
	}
	if attempt != "" && attempt != job.attempt {
		return errors.New("container belongs to another job attempt")
	}
	return c.remove(ctx, job.id, job.state == "running" || job.state == "restarting")
}

func (c *client) remove(ctx context.Context, id string, graceful bool) error {
	if graceful {
		// Let init forward TERM briefly. A stuck process or failed stop must
		// still reach the force-removal path.
		grace := 3 * time.Second
		if deadline, ok := ctx.Deadline(); ok {
			grace = min(grace, time.Until(deadline)/2)
		}
		stopCtx, cancel := context.WithTimeout(ctx, grace)
		_, _ = c.call(stopCtx, "container", "stop", "--timeout=1", id)
		cancel()
	}
	for tries := 0; ; tries++ {
		_, err := c.call(ctx, "container", "rm", "--force", "--volumes", id)
		if err == nil {
			return nil
		}
		// A concurrent removal or lost response can also mean success.
		// Retry once by the same verified ID on a transient failure.
		out, checkErr := c.call(ctx, "container", "ls", "--all", "--quiet", "--no-trunc", "--filter", "id="+id)
		if checkErr == nil && out == "" {
			return nil
		}
		if tries == 1 {
			return fmt.Errorf("remove managed container: %w", errors.Join(err, checkErr))
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
