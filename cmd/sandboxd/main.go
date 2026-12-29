// SPDX-License-Identifier: AGPL-3.0-only

// Command sandboxd runs one self-hosted trust domain.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox"
	"github.com/ramulus-ai/sandbox/internal/runner"
	"github.com/ramulus-ai/sandbox/internal/server"
	"github.com/ramulus-ai/sandbox/internal/web"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cfg := server.Defaults()
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	flags := flag.CommandLine
	flags.StringVar(&cfg.DataDir, "data", filepath.Join(home, ".local", "share", "ramulus-sandbox"), "private state directory")
	flags.StringVar(&cfg.Image, "image", cfg.Image, "trusted, preloaded Linux image (prefer a digest)")
	flags.StringVar(&cfg.KeyFile, "key-file", "", "existing 32-byte hex recovery key file")
	flags.StringVar(&cfg.BackupDir, "backup-dir", "", "existing independent backup directory (enables periodic snapshots)")
	flags.DurationVar(&cfg.BackupInterval, "backup-interval", cfg.BackupInterval, "interval between automatic snapshots per volume")
	flags.IntVar(&cfg.Retain, "retain", cfg.Retain, "automatic snapshots to retain per volume")
	flags.IntVar(&cfg.Limits.CPUs, "cpus", cfg.Limits.CPUs, "maximum CPUs per job")
	flags.IntVar(&cfg.Limits.MemoryMB, "memory", cfg.Limits.MemoryMB, "maximum MiB per job")
	flags.IntVar(&cfg.Limits.TimeoutSeconds, "timeout", cfg.Limits.TimeoutSeconds, "maximum job seconds")
	flags.IntVar(&cfg.Limits.Concurrent, "concurrent", cfg.Limits.Concurrent, "maximum concurrent jobs")
	flags.IntVar(&cfg.Limits.Volumes, "volumes", cfg.Limits.Volumes, "maximum persistent volume count")
	flags.Int64Var(&cfg.Limits.VolumeBytes, "volume-bytes", cfg.Limits.VolumeBytes, "logical quota per volume at file and job boundaries")
	listen := flags.String("listen", "127.0.0.1:7460", "listen address, TLS required off loopback")
	cert := flags.String("tls-cert", "", "server certificate file")
	key := flags.String("tls-key", "", "server TLS private key file")
	source := flags.Bool("source", false, "write the corresponding source tar.gz to stdout and exit")
	doctor := flags.Bool("check", false, "check prerequisites and exit without starting the service")
	flag.Parse()
	if flag.NArg() != 0 {
		return errors.New("unexpected arguments, try -help")
	}
	if *source {
		return sandbox.WriteSource(os.Stdout)
	}
	if (*cert == "") != (*key == "") {
		return errors.New("supply both TLS files")
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil {
		return err
	}
	if !net.ParseIP(host).IsLoopback() && *cert == "" {
		return errors.New("non-loopback listeners require TLS")
	}
	docker := runner.Docker{}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if *doctor {
		c, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := check(c, docker, cfg.Image); err != nil {
			return fmt.Errorf("check local Docker, cgroups, seccomp and preloaded image %s: %w", cfg.Image, err)
		}
		fmt.Println("Docker and image ready")
		return nil
	}
	srv, err := server.Open(cfg, docker)
	if err != nil {
		return err
	}
	defer srv.Close()
	httpd := &http.Server{Addr: *listen, Handler: srv.Handler(web.Handler(), http.HandlerFunc(sandbox.Source)),
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second, ReadTimeout: 10 * time.Minute, WriteTimeout: 15 * time.Minute, MaxHeaderBytes: 16384}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	scheme := "http"
	if *cert != "" {
		scheme = "https"
	}
	log.Printf("Open %s://%s · token file %s", scheme, listener.Addr(), filepath.Join(cfg.DataDir, "admin.token"))
	done := make(chan error, 1)
	go func() {
		if *cert != "" {
			done <- httpd.ServeTLS(listener, *cert, *key)
		} else {
			done <- httpd.Serve(listener)
		}
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		grace, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if e := httpd.Shutdown(grace); e != nil {
			httpd.Close()
			return e
		}
		return nil
	}
}

func check(ctx context.Context, d server.Backend, image string) error {
	if b, ok := d.(interface {
		CheckImage(context.Context, string) error
	}); ok {
		return b.CheckImage(ctx, image)
	}
	return d.Check(ctx)
}
