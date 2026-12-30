// SPDX-License-Identifier: AGPL-3.0-only

// Package runner runs jobs on a trusted local Linux Docker Engine in a single
// trust domain. The service selects a trusted image, protects the workspace
// path from concurrent modification and sets the job deadline. A bind mount
// does not impose a disk quota.
package runner

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"time"
)

// Spec describes one job. Command is an argv, including the executable.
// Workspace must be an absolute, dedicated directory with an exclusive writer.
// OutputBytes is shared by stdout and stderr. MemoryMB is measured in MiB.
type Spec struct {
	template                          *templateRun
	Shell                             *ShellTarget
	ID, Image, Workspace, Network     string
	Command                           []string
	CPUs, MemoryMB, Pids, OutputBytes int
}

// Result contains the captured byte prefixes even on cancellation. A negative
// ExitCode means that the container's exit status could not be confirmed.
type Result struct {
	Stdout, Stderr string
	ExitCode       int
	Truncated      bool
}

// Docker uses the service's trusted CLI executable, defaulting to docker on PATH.
type Docker struct{ Binary string }

const (
	jobLabel       = "dev.ramulus.sandbox.job"
	attemptLabel   = "dev.ramulus.sandbox.attempt"
	workdir        = "/workspace"
	cleanupTimeout = 10 * time.Second
)

var (
	jobID       = regexp.MustCompile("^job_[0-9a-f]{32}$")
	containerID = regexp.MustCompile("^[0-9a-f]{64}$")
	imageID     = regexp.MustCompile("^sha256:[0-9a-f]{64}$")
	attemptID   = regexp.MustCompile("^[0-9a-f]{32}$")
)

func name(id string) string { return "ramulus-sandbox-" + id }
func user() string          { return fmt.Sprintf("%d:%d", os.Geteuid(), os.Getegid()) }

// Check checks the service identity, local daemon and available Linux controls.
// Run repeats the check on the same endpoint it will use to create the job.
func (d Docker) Check(ctx context.Context) error {
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	return c.check(ctx)
}

// CheckImage verifies the same daemon controls as Check and the availability
// of a compatible local image. It never pulls an image or creates a container.
func (d Docker) CheckImage(ctx context.Context, image string) error {
	if !imageRef.MatchString(image) {
		return errors.New("invalid local image reference")
	}
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	_, err = c.checkImage(ctx, image)
	return err
}

// Run never invokes a host shell. Nonzero job exits are results. Infrastructure
// errors, cancellation and unconfirmed removal are returned as errors.
func (d Docker) Run(ctx context.Context, s Spec) (result Result, err error) {
	result.ExitCode = -1
	s.Workspace = workspacePath(s.Workspace)
	if err = validate(ctx, s); err != nil {
		return result, err
	}
	c, err := d.connect(ctx)
	if err != nil {
		return result, err
	}
	defer c.close()
	// Pin the checked local image so a retag cannot change what we launch.
	var profile *Template
	if s.template != nil {
		profile = &s.template.profile
	}
	if s.Image, err = c.checkLocalImage(ctx, s.Image, profile); err != nil {
		return result, err
	}

	// A failed or interrupted create can still have reached the daemon.
	// A unique attempt prevents a competing create for the same job ID from
	// removing the winner. Never start or remove a container by mutable name.
	var nonce [16]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return result, err
	}
	attempt := hex.EncodeToString(nonce[:])
	if err = ctx.Err(); err != nil {
		return result, err
	}
	var id string
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
		defer cancel()
		var cleanupErr error
		if id != "" {
			// The immutable ID and labels have already been verified. Cleanup
			// remains possible even if a later name lookup would fail.
			cleanupErr = c.remove(cleanCtx, id, result.ExitCode < 0)
		} else {
			cleanupErr = c.cleanup(cleanCtx, s.ID, attempt)
		}
		if cleanupErr != nil {
			err = errors.Join(err, fmt.Errorf("clean up %s: %w", s.ID, cleanupErr))
		}
	}()

	id, err = c.create(ctx, s, attempt)
	if err != nil {
		return result, err
	}
	if s.Shell != nil {
		s.Shell.publish(c.host, s.ID, id, attempt)
	}
	output := capture{remaining: s.OutputBytes}
	start := c.command(ctx, "container", "start", "--attach", id)
	start.Stdout, start.Stderr = output.writers()
	runErr := start.Run()
	result.Stdout, result.Stderr, result.Truncated = output.stdout.String(), output.stderr.String(), output.truncated
	if err = ctx.Err(); err != nil {
		return result, err
	}
	var exit *exec.ExitError
	if runErr != nil && !errors.As(runErr, &exit) {
		return result, fmt.Errorf("docker start: %w", runErr)
	}
	// Docker and the process can both return e.g. 125. Only accept the
	// daemon's confirmed exit and never infer it from the CLI alone.
	code, err := c.exitCode(ctx, id)
	if err != nil {
		return result, err
	}
	if code != start.ProcessState.ExitCode() {
		return result, errors.New("docker attach lost the job's exit status")
	}
	result.ExitCode = code
	return result, nil
}

// Cleanup is also usable after a service restart. Absence is success, but
// a name collision with an unmanaged container is an error.
func (d Docker) Cleanup(ctx context.Context, id string) error {
	if !jobID.MatchString(id) {
		return errors.New("invalid job ID")
	}
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	return c.cleanup(ctx, id, "")
}

// Exec streams a new process in a running job over separate non-TTY pipes.
// The caller authorizes the connection, bounds the streams and must unblock
// any blocking readers/writers on disconnect. Exec closes non-file ReadClosers
// when the attached process ends. Disconnecting does not stop the job or
// guarantee that the exec process exits before the job's own deadline.
func (d Docker) Exec(ctx context.Context, id string, command []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if !jobID.MatchString(id) {
		return errors.New("invalid job ID")
	}
	if err := validateCommand(command); err != nil {
		return err
	}
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	job, err := c.running(ctx, id, 5*time.Second)
	if err != nil {
		return err
	}
	return c.exec(ctx, job.id, command, stdin, stdout, stderr)
}

func (c *client) exec(ctx context.Context, container string, command []string, stdin io.Reader, stdout, stderr io.Writer) error {
	args := []string{"container", "exec", "--interactive", "--user", user(), "--workdir", workdir, "--", container}
	cmd := c.command(ctx, append(args, command...)...)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := streamInput(cmd, stdin)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func (c *client) running(ctx context.Context, id string, wait time.Duration) (managed, error) {
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	return c.waitRunning(ctx, id, nil)
}

// Only the lookup is retried. An admitted job may not have a container yet.
// A shell bound to a verified creation must never follow a replacement.
func (c *client) waitRunning(ctx context.Context, id string, expected *managed) (managed, error) {
	delay := 100 * time.Millisecond
	for {
		job, err := c.find(ctx, id)
		if err != nil {
			return managed{}, err
		}
		if expected != nil && (job.id != expected.id || job.attempt != expected.attempt) {
			return managed{}, errors.New("job container changed")
		}
		switch job.state {
		case "running":
			return job, nil
		case "", "created":
		default:
			return managed{}, errors.New("job is not running")
		}
		select {
		case <-ctx.Done():
			return managed{}, ctx.Err()
		case <-time.After(delay):
		}
		if expected != nil {
			delay = min(delay*2, time.Second)
		}
	}
}

// os/exec.Wait can otherwise block on a network or pipe read even after the
// process exits. Files can be passed directly without transferring ownership.
func streamInput(cmd *exec.Cmd, stdin io.Reader) error {
	r, closable := stdin.(io.ReadCloser)
	_, file := stdin.(*os.File)
	if !closable || file {
		cmd.Stdin = stdin
		return cmd.Run()
	}
	w, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		w.Close()
		return err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer w.Close()
		io.Copy(w, r)
	}()
	err = cmd.Wait()
	r.Close()
	<-done
	return err
}
