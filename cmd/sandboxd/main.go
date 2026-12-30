// SPDX-License-Identifier: AGPL-3.0-only

// Command sandboxd runs one self-hosted trust domain.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox"
	"github.com/ramulus-ai/sandbox/internal/evidence"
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
	flags.BoolVar(&cfg.PTY, "pty", false, "enable interactive guest terminals for running jobs")
	flags.StringVar(&cfg.PreviewListen, "preview-listen", "", "separate local preview listener (127.0.0.2:port, requires -preview-ports)")
	flags.Func("preview-ports", "comma-separated guest preview port allowlist", cfg.SetPreviewPorts)
	flags.StringVar(&cfg.TemplatesFile, "templates", "", "operator-approved template catalog (JSON)")
	flags.StringVar(&cfg.TemplateFetchIP, "template-fetch-ip", "", "allow approved template inputs from one pinned public HTTPS mirror IPv4 address")
	flags.BoolVar(&cfg.DisableFileRevisions, "disable-file-revisions", false, "disable conditional file access")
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
	flags.BoolVar(&cfg.Production, "production", false, "require verified Linux workspace quotas, backup identity and admission reserves")
	flags.StringVar(&cfg.BackupSource, "backup-source", "", "expected NFSv4 source of the production backup mount")
	packet := flags.String("verify-evidence", "", "verify a signed per-platform production review packet and exit")
	trust := flags.String("trust-key", "", "independently supplied PEM Ed25519 public key for -verify-evidence")
	summary := flags.Bool("diagnostics", false, "write aggregate local state and archive counters to stdout and exit")
	live := flags.Bool("checkpoint-on-signal", false, "accept SIGUSR1 to drain writers and checkpoint beneath -backup-dir without stopping the service")
	checkpoint := flags.String("checkpoint", "", "back up stopped service to a new encrypted generation directory and exit")
	restore := flags.String("restore-state", "", "recover a generation into fresh state using an independent -key-file and exit")
	expected := flags.String("expect-sha256", "", "required catalog digest for -restore-state")
	only := flags.String("restore-volume", "", "restore only this volume into fresh state with a new ID")
	listen := flags.String("listen", "127.0.0.1:7460", "listen address, TLS required off loopback")
	cert := flags.String("tls-cert", "", "server certificate file")
	key := flags.String("tls-key", "", "server TLS private key file")
	source := flags.Bool("source", false, "write the corresponding source tar.gz to stdout and exit")
	doctor := flags.Bool("check", false, "check prerequisites and exit without starting the service")
	flag.Parse()
	if flag.NArg() != 0 {
		return errors.New("unexpected arguments, try -help")
	}
	// An explicitly empty selector must never widen a single-volume restore
	// to the whole service or select normal startup instead of offline mode.
	flags.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "checkpoint", "restore-state", "restore-volume", "expect-sha256":
			if strings.TrimSpace(f.Value.String()) == "" {
				err = fmt.Errorf("-%s requires a non-empty value", f.Name)
			}
		}
	})
	if err != nil {
		return err
	}
	modes := 0
	for _, enabled := range []bool{*source, *doctor, *summary, *packet != "", *checkpoint != "", *restore != ""} {
		if enabled {
			modes++
		}
	}
	if modes > 1 || *restore == "" && (*expected != "" || *only != "") {
		return errors.New("choose one mode, -expect-sha256 and -restore-volume require -restore-state")
	}
	if *live && (modes != 0 || cfg.BackupDir == "") {
		return errors.New("-checkpoint-on-signal requires server mode with -backup-dir")
	}
	if (*packet == "") != (*trust == "") {
		return errors.New("supply -verify-evidence and -trust-key together")
	}
	if *packet != "" {
		result, err := evidence.Verify(*packet, *trust)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	}
	if *source {
		return sandbox.WriteSource(os.Stdout)
	}
	if *summary {
		out, err := server.Diagnostics(cfg.DataDir)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(out)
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
	if cfg.PreviewListen != "" && (host != "127.0.0.1" || *cert != "") {
		return errors.New("local preview requires plain loopback management on 127.0.0.1")
	}
	docker := runner.Docker{}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if *checkpoint != "" || *restore != "" {
		var report server.RecoveryReport
		if *checkpoint != "" {
			report, err = server.Checkpoint(ctx, cfg, *checkpoint)
		} else {
			report, err = server.RestoreCheckpoint(ctx, cfg, *restore, *expected, *only)
		}
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(report)
	}
	if *doctor {
		if err := server.Preflight(cfg); err != nil {
			return fmt.Errorf("check storage and admission: %w", err)
		}
		c, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := check(c, docker, cfg.Image); err != nil {
			return fmt.Errorf("check local Docker, cgroups, seccomp and preloaded image %s: %w", cfg.Image, err)
		}
		if cfg.Production {
			fmt.Println("Production storage, recovery key, mount and capacity checks passed")
		}
		if err := server.CheckTemplates(c, cfg, docker); err != nil {
			return fmt.Errorf("check template approvals and preloaded images: %w", err)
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
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second, ReadTimeout: 10 * time.Minute, WriteTimeout: 15 * time.Minute, MaxHeaderBytes: 16384}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	defer httpd.Close()
	done := make(chan error, 2)
	if cfg.PreviewListen != "" {
		local, err := net.Listen("tcp4", cfg.PreviewListen)
		if err != nil {
			return err
		}
		preview := &http.Server{Handler: srv.PreviewHandler(), BaseContext: httpd.BaseContext,
			ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second,
			IdleTimeout: 10 * time.Second, MaxHeaderBytes: 8192}
		defer preview.Close()
		go func() { done <- preview.Serve(local) }()
	}
	if *live {
		stopCheckpoints := watchCheckpoints(ctx, srv)
		defer stopCheckpoints()
	}
	scheme := "http"
	if *cert != "" {
		scheme = "https"
	}
	if cfg.Production {
		log.Printf("Open %s://%s", scheme, listener.Addr())
	} else {
		log.Printf("Open %s://%s · token file %s", scheme, listener.Addr(), filepath.Join(cfg.DataDir, "admin.token"))
	}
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
