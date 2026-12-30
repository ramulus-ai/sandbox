// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox/internal/server"
)

// Register before reporting readiness. The caller stops the watcher before
// releasing the writer lock, even when a listener fails during a copy.
func watchCheckpoints(parent context.Context, srv *server.Server) func() {
	ctx, cancel := context.WithCancel(parent)
	requests := make(chan os.Signal, 1)
	signal.Notify(requests, syscall.SIGUSR1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		var active chan string
		for {
			select {
			case <-ctx.Done():
				if active != nil {
					log.Print(<-active)
				}
				return
			case <-requests:
				if active != nil {
					log.Print("Checkpoint already in progress, request ignored")
					continue
				}
				active = make(chan string)
				go func(finished chan string) {
					finished <- takeCheckpoint(ctx, srv)
				}(active)
			case message := <-active:
				active = nil
				log.Print(message)
			}
		}
	}()
	return func() {
		signal.Stop(requests)
		cancel()
		<-done
	}
}

func takeCheckpoint(parent context.Context, srv *server.Server) string {
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	var nonce [16]byte
	rand.Read(nonce[:])
	name := "checkpoint-" + hex.EncodeToString(nonce[:])
	log.Printf("Checkpoint requested %s", name)
	report, err := srv.LiveCheckpoint(ctx, name)
	if err != nil {
		// Raw filesystem errors may contain private paths and identifiers.
		return fmt.Sprintf("Checkpoint failed %s (%s)", name, server.CheckpointFailure(err))
	}
	record, err := json.Marshal(struct {
		Generation string `json:"generation"`
		server.RecoveryReport
	}{name, report})
	if err != nil {
		return "Checkpoint report unavailable " + name
	}
	return "Checkpoint complete " + string(record)
}
