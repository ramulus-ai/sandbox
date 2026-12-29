// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

// Read complete lines without changing terminal modes. Stdin can block, so
// polling and cancellation must not wait for the next line.
func shellInput(ctx context.Context, in io.Reader, lines chan<- string, done chan<- error) {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, sdk.MaxTerminalInput), sdk.MaxTerminalInput)
	for scanner.Scan() {
		select {
		case lines <- scanner.Text() + "\n":
		case <-ctx.Done():
			return
		}
	}
	done <- scanner.Err()
}

func (a *app) sendLine(ctx context.Context, id, line string) error {
	result, err := a.client.SendTerminal(ctx, sdk.NewKey(), id, line)
	if err != nil {
		return err
	}
	if !result.Value.Accepted {
		return errors.New("shell input was not accepted")
	}
	return nil
}

func (a *app) shell(ctx context.Context, id string) error {
	info, err := a.client.Info(ctx)
	if err != nil {
		return err
	}
	if !slices.Contains(info.Features, "terminal") {
		return errors.New("this server does not offer a job shell")
	}
	if err := a.sendLine(ctx, id, ""); err != nil {
		return err
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	lines := make(chan string)
	done := make(chan error, 1)
	go shellInput(ctx, a.in, lines, done)
	fmt.Fprintln(a.errOut, "Connected to", id, " ·  Ctrl-C disconnects")
	cursor := a.cursor
	closed := false
	defer func() {
		if !closed {
			fmt.Fprintf(a.errOut, "Resume with sandbox shell %s --cursor %d\n", id, cursor)
		}
	}()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	// A pipe that reaches EOF gets two quiet polls to drain the response.
	idle := 0
	for {
		chunk, err := a.client.ReadTerminal(ctx, id, cursor)
		if err != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return nil
			}
			return err
		}
		if chunk.Truncated {
			fmt.Fprintln(a.errOut, "Older shell output was truncated")
		}
		if len(chunk.Data) > 0 {
			idle = 0
			// Render a plain log. Do not interpret terminal escape sequences.
			for i, b := range chunk.Data {
				if b < 32 && b != '\n' && b != '\t' || b == 127 {
					chunk.Data[i] = '?'
				}
			}
			if _, err := a.out.Write(chunk.Data); err != nil {
				return err
			}
		} else if done == nil {
			idle++
		}
		cursor, closed = chunk.Cursor, chunk.Closed
		if closed || idle >= 2 {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case line := <-lines:
			if err := a.sendLine(ctx, id, line); err != nil {
				return err
			}
		case err := <-done:
			if err != nil {
				return fmt.Errorf("input must fit in 4096 bytes including newline: %w", err)
			}
			done = nil
		case <-tick.C:
		}
	}
}
