// SPDX-License-Identifier: AGPL-3.0-only

// Command sandbox-node pulls work from one dedicated scheduler pool. It has
// no management listener and never opens a single-host Sandbox data directory.
package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/ramulus-ai/sandbox/internal/node"
)

func main() {
	var c node.Config
	var hardwareConfig string
	var store storeFlags
	flag.StringVar(&store.root, "store-root", "", "existing dedicated node store directory")
	flag.StringVar(&store.project, "store-project", "", "single storage project ID")
	flag.StringVar(&store.location, "store-location", "", "dedicated storage location ID")
	flag.StringVar(&c.Runtime, "runtime", "dedicated", "execution runtime (dedicated or hardware)")
	flag.StringVar(&hardwareConfig, "hardware-config", "", "absolute allowlist path for hardware isolation")
	flag.StringVar(&c.Scheduler, "scheduler", "", "HTTPS origin of the scheduler node service")
	flag.StringVar(&c.NodeID, "node-id", "", "provisioned node identifier")
	flag.StringVar(&c.CA, "ca", "", "scheduler CA bundle (PEM)")
	flag.StringVar(&c.Cert, "cert", "", "node certificate chain (PEM)")
	flag.StringVar(&c.Key, "key", "", "private node key file (PEM)")
	flag.StringVar(&c.StateDir, "state-dir", "", "existing private, persistent journal directory")
	flag.StringVar(&c.Socket, "docker-socket", "/var/run/docker.sock", "local Docker Engine Unix socket")
	flag.StringVar(&c.Image, "image", "", "preloaded native Linux image ID (sha256 digest)")
	flag.IntVar(&c.MaxCPUs, "max-cpus", 1, "maximum vCPUs")
	flag.IntVar(&c.MaxMemoryMB, "max-memory-mb", 512, "maximum memory in MiB")
	flag.IntVar(&c.MaxTimeout, "max-timeout-seconds", 300, "maximum execution time in seconds")
	flag.Parse()
	flag.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "store-root", "store-project", "store-location":
			store.requested = true
		}
	})
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := configure(ctx, c, hardwareConfig, store); err != nil {
		log.Fatal(err)
	}
}

type storeFlags struct {
	root, project, location string
	requested               bool
}

func separatePaths(store, journal string) bool {
	if !filepath.IsAbs(store) || !filepath.IsAbs(journal) || filepath.Clean(store) != store || filepath.Clean(journal) != journal {
		return false
	}
	toJournal, errJ := filepath.Rel(store, journal)
	toStore, errS := filepath.Rel(journal, store)
	return errJ == nil && errS == nil && !filepath.IsLocal(toJournal) && !filepath.IsLocal(toStore)
}

func configure(ctx context.Context, c node.Config, hardwareConfig string, store storeFlags) error {
	if store != (storeFlags{}) {
		if c.Runtime != "dedicated" || hardwareConfig != "" || !separatePaths(store.root, c.StateDir) || store.project == "" || store.location == "" {
			return errors.New("storage requires a dedicated runtime and complete store configuration")
		}
		return runStorage(ctx, c, store)
	}
	return launch(ctx, c, hardwareConfig)
}

func launch(ctx context.Context, c node.Config, hardwareConfig string) error {
	switch c.Runtime {
	case "dedicated":
		if hardwareConfig == "" {
			return node.Run(ctx, c)
		}
	case "hardware":
		if filepath.IsAbs(hardwareConfig) {
			return runHardware(ctx, c, hardwareConfig)
		}
	}
	return errors.New("invalid runtime or hardware configuration")
}
