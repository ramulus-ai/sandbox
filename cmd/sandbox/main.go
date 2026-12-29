// SPDX-License-Identifier: Apache-2.0

// Command sandbox runs and manages jobs on a self-hosted Sandbox server.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

type command struct {
	name, args, flags, description string
}

var commands = []command{
	{"health", "", "", "Check server health anonymously"},
	{"usage", "", "", "Show job allocation, backup lag and cleanup status (admin)"},
	{"info", "", "", "Show runner, limits, backups and current access"},
	{"login", "", "token-stdin pair", "Pair a device or save a token from file, stdin or environment"},
	{"pair", "CODE NAME", "ttl volume key", "Approve a device login (admin)"},
	{"logout", "", "", "Forget the local login"},
	{"demo", "", "key out wait-timeout", "Build a sample page and save build-report.txt"},
	{"run", "", "key volume timeout cpus memory-mb detach wait-timeout out", "Run argv after -- in a disposable workspace or volume"},
	{"shell", "JOB_ID", "cursor", "Attach to a running job. Ctrl-C disconnects"},
	{"job list", "", "", "Show the latest 100 jobs"},
	{"job get", "ID", "", "Show status, output and exit code"},
	{"job wait", "ID", "wait-timeout out", "Reconnect to a job and wait for its result"},
	{"job cancel", "ID", "key", "Request cancellation"},
	{"volume list", "", "", "Show volumes and backup status"},
	{"volume get", "ID", "", "Inspect a volume"},
	{"volume create", "NAME", "key", "Create a stopped volume"},
	{"volume wake", "ID", "key", "Wake a volume"},
	{"volume stop", "ID", "key", "Stop compute and keep files"},
	{"volume delete", "ID", "key confirm", "Permanently delete files with --confirm ID (admin)"},
	{"volume export", "ID", "out", "Write an encrypted backup to --out FILE"},
	{"volume import", "NAME FILE", "key", "Import a backup into a new volume"},
	{"file list", "VOLUME", "", "List paths and byte sizes"},
	{"file put", "VOLUME PATH FILE", "key", "Upload a local file (or - for stdin)"},
	{"file get", "VOLUME PATH", "out", "Download to --out FILE"},
	{"snapshot list", "", "", "Show saved snapshots"},
	{"snapshot create", "VOLUME", "key", "Snapshot a volume"},
	{"snapshot restore", "ID NAME", "key", "Restore to a new stopped volume"},
	{"snapshot delete", "ID", "key confirm", "Permanently delete with --confirm ID (admin)"},
	{"operation list", "", "", "Show recent operations"},
	{"operation get", "ID", "", "Look up an operation"},
	{"operation by-key", "KEY", "", "Recover an operation after losing a response"},
	{"credential list", "", "", "Show device access and expiration (admin)"},
	{"credential create", "NAME", "key ttl out volume", "Save a device token to --out FILE, optionally scoped by --volume ID (admin)"},
	{"credential revoke", "ID", "key", "Revoke a device token (admin)"},
}

type app struct {
	in                                 io.Reader
	out, errOut                        io.Writer
	client                             *sdk.Client
	action                             string
	args, argv                         []string
	url, tokenFile, key, path, confirm string
	json, stdinToken, detach, pair     bool
	cursor                             int64
	ttl, wait                          time.Duration
	job                                sdk.JobRequest
}

func (a *app) flags() *flag.FlagSet {
	f := flag.NewFlagSet("sandbox", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	f.StringVar(&a.url, "url", "", "Server URL (default "+sdk.DefaultURL+")")
	f.StringVar(&a.tokenFile, "token-file", "", "Read a bearer token from a private file")
	f.BoolVar(&a.json, "json", false, "Write machine-readable results")
	f.BoolVar(&a.stdinToken, "token-stdin", false, "Read a login token from stdin")
	f.BoolVar(&a.pair, "pair", false, "Use device-code login even if a token is set")
	f.Int64Var(&a.cursor, "cursor", 0, "Resume the shell log at this byte cursor")
	f.StringVar(&a.key, "key", "", "Reuse this idempotency key for the same mutation")
	f.StringVar(&a.path, "out", "", "Write to a new local file")
	f.StringVar(&a.confirm, "confirm", "", "Repeat the exact ID for deletion")
	f.DurationVar(&a.ttl, "ttl", 24*time.Hour, "Device lifetime (1m to 720h)")
	f.BoolVar(&a.detach, "detach", false, "Return as soon as the job is accepted")
	f.DurationVar(&a.wait, "wait-timeout", 0, "Stop waiting locally after this duration, e.g. 2m")
	f.StringVar(&a.job.VolumeID, "volume", "", "Use this volume for a job or limit a credential to it")
	f.IntVar(&a.job.CPUs, "cpus", 0, "CPU count")
	f.IntVar(&a.job.TimeoutSeconds, "timeout", 0, "Job time limit in seconds")
	f.IntVar(&a.job.MemoryMB, "memory-mb", 0, "Job memory limit in MB")
	return f
}

func (a *app) help(f *flag.FlagSet) {
	fmt.Fprint(a.out, "Usage  sandbox COMMAND [OPTIONS] [-- PROGRAM ARG...]\n\n  sandbox demo --out build-report.txt\n  sandbox run -- sh -c 'echo hello'\n  sandbox job wait JOB_ID\n\n")
	w := tabwriter.NewWriter(a.out, 0, 0, 2, ' ', 0)
	for _, cmd := range commands {
		fmt.Fprintf(w, "  %s %s\t%s\n", cmd.name, cmd.args, cmd.description)
	}
	w.Flush()
	fmt.Fprintln(a.out, "\nOptions")
	f.SetOutput(a.out)
	f.PrintDefaults()
	fmt.Fprintln(a.out, "\nEnvironment  SANDBOX_URL, SANDBOX_TOKEN, SANDBOX_TOKEN_FILE")
}

func (a *app) parse(f *flag.FlagSet, args []string) error {
	if len(args) == 0 || args[0] == "help" {
		return flag.ErrHelp
	}
	// Keep every argument after -- opaque, including flags for the guest.
	if i := slices.Index(args, "--"); i >= 0 {
		args, a.argv = args[:i], args[i+1:]
	}
	var words []string
	for len(args) > 0 {
		if err := f.Parse(args); err != nil {
			return err
		}
		args = f.Args()
		if len(args) > 0 {
			words = append(words, args[0])
			args = args[1:]
		}
	}
	for _, cmd := range commands {
		prefix := strings.Fields(cmd.name)
		if len(words) < len(prefix) || !slices.Equal(words[:len(prefix)], prefix) {
			continue
		}
		a.action, a.args = cmd.name, words[len(prefix):]
		if len(a.args) != len(strings.Fields(cmd.args)) || (a.action == "run") != (len(a.argv) > 0) {
			if a.action == "run" {
				return errors.New("usage: sandbox run [options] -- PROGRAM [ARG...]")
			}
			return fmt.Errorf("usage: sandbox %s %s", cmd.name, cmd.args)
		}
		allowed := strings.Fields("json url token-file " + cmd.flags)
		var invalid error
		f.Visit(func(opt *flag.Flag) {
			switch opt.Name {
			case "volume", "key", "token-file", "out":
				if strings.TrimSpace(opt.Value.String()) == "" {
					invalid = fmt.Errorf("--%s cannot be empty", opt.Name)
				}
			}
			if !slices.Contains(allowed, opt.Name) {
				invalid = fmt.Errorf("--%s is unavailable for %s", opt.Name, cmd.name)
			}
		})
		if invalid != nil {
			return invalid
		}
		if a.pair && (a.stdinToken || a.tokenFile != "") {
			return errors.New("choose device pairing or token login")
		}
		if a.action == "shell" && (a.json || a.cursor < 0) {
			return errors.New("shell uses plain text and a nonnegative cursor")
		}
		if a.wait < 0 || a.detach && (a.path != "" || a.wait > 0) {
			return errors.New("use a positive wait duration and omit --out and --wait-timeout with --detach")
		}
		if a.action == "demo" && a.path == "" {
			a.path = "build-report.txt"
		}
		if (a.action == "credential create" || a.action == "volume export" || a.action == "file get") && a.path == "" {
			return errors.New("specify --out FILE")
		}
		if slices.Contains(allowed, "key") && a.key == "" {
			a.key = sdk.NewKey()
		}
		return nil
	}
	return errors.New("unknown command, see sandbox --help")
}

func (a *app) fail(err error, r reply) {
	code := "client_error"
	var api *sdk.APIError
	var unknown *sdk.UnknownOutcomeError
	hint := ""
	switch {
	case errors.As(err, &unknown):
		code = "unknown_outcome"
		if r.OperationID == "" {
			r.OperationID = unknown.OperationID
		}
		hint = "sandbox operation by-key " + unknown.Key
	case errors.As(err, &api):
		code = api.Code
		if r.OperationID == "" {
			r.OperationID = api.OperationID
		}
		if api.StatusCode == http.StatusUnauthorized {
			hint = "Check the token or use sandbox login with a valid credential"
		}
	case errors.Is(err, sdk.ErrTokenUnavailable):
		code = "token_unavailable"
	}
	if r.jobID != "" {
		hint = "sandbox job wait " + r.jobID
	}
	if a.json {
		data := map[string]any{"error": map[string]string{"code": code, "message": err.Error()}}
		if a.key != "" {
			data["key"] = a.key
		}
		if r.OperationID != "" {
			data["operationId"] = r.OperationID
		}
		if r.jobID != "" {
			data["jobId"] = r.jobID
		}
		if hint != "" {
			data["hint"] = hint
		}
		json.NewEncoder(a.errOut).Encode(data)
		return
	}
	fmt.Fprintln(a.errOut, "sandbox:", err)
	if r.OperationID != "" {
		fmt.Fprintln(a.errOut, "Operation", r.OperationID)
	}
	if hint != "" {
		fmt.Fprintln(a.errOut, hint)
	}
}

func (a *app) execute(ctx context.Context, args []string) int {
	f := a.flags()
	if err := a.parse(f, args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			a.help(f)
			return 0
		}
		a.fail(err, reply{})
		return 2
	}
	r, err := a.dispatch(ctx)
	if err != nil {
		a.fail(err, r)
		return 1
	}
	if err := a.print(r); err != nil {
		a.fail(err, r)
		return 1
	}
	if r.failed {
		return 1
	}
	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	a := app{in: os.Stdin, out: os.Stdout, errOut: os.Stderr}
	status := a.execute(ctx, os.Args[1:])
	stop()
	os.Exit(status)
}
