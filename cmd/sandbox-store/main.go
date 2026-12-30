// SPDX-License-Identifier: AGPL-3.0-only

// Command sandbox-store provisions one private dedicated store and supplies
// local removal evidence to an independent operator. It has no scheduler API.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/ramulus-ai/sandbox/internal/nodestore"
)

var usage = errors.New("usage: sandbox-store init|verify -root DIR -node-id ID -project-id ID -location ID [verification flags]")

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, out, log io.Writer) error {
	if len(args) == 0 || args[0] != "init" && args[0] != "verify" {
		return usage
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(log)
	var root string
	var q nodestore.Verification
	flags.StringVar(&root, "root", "", "absolute, private store directory")
	flags.StringVar(&q.NodeID, "node-id", "", "dedicated node ID")
	flags.StringVar(&q.ProjectID, "project-id", "", "single project ID")
	flags.StringVar(&q.Location, "location", "", "provisioned storage location")
	if args[0] == "verify" {
		flags.StringVar(&q.StateDir, "state-dir", "", "private sandbox-node journal directory")
		flags.StringVar(&q.AttemptID, "attempt-id", "", "expected scheduler attempt ID")
		flags.StringVar(&q.VolumeID, "volume-id", "", "expected project volume ID")
		flags.StringVar(&q.Generation, "generation", "", "expected decimal generation")
		flags.StringVar(&q.Head, "head", "", "confirmed scheduler head, sha256 digest or empty")
		flags.StringVar(&q.Socket, "docker-socket", "/var/run/docker.sock", "protected local engine socket")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 || root == "" || q.ProjectID == "" || q.Location == "" || q.NodeID == "" {
		return usage
	}
	if args[0] == "init" {
		if err := nodestore.Init(root, q.NodeID, q.ProjectID, q.Location); err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(map[string]string{"nodeId": q.NodeID, "projectId": q.ProjectID, "location": q.Location})
	}
	if q.Head == "" || q.VolumeID == "" || q.AttemptID == "" || q.StateDir == "" || q.Generation == "" {
		return errors.New("verify requires -state-dir -volume-id -attempt-id -generation and -head (empty or sha256 digest)")
	}
	if q.Head == "empty" {
		q.Head = ""
	}
	s, err := nodestore.Open(root)
	if err != nil {
		return err
	}
	evidence, err := s.VerifyRemoval(ctx, q)
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(evidence)
}
