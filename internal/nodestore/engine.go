// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Connect only to a protected local socket. No Docker environment, proxy,
// credentials, redirects, registry or management operations are used.
func checkEngine(ctx context.Context, socket string, j job) error {
	if !filepath.IsAbs(socket) {
		return ErrEvidence
	}
	resolved, err := filepath.EvalSymlinks(socket)
	if err != nil {
		return ErrEvidence
	}
	info, err := os.Lstat(resolved)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm()&0002 != 0 ||
		info.Sys().(*syscall.Stat_t).Uid != 0 {
		return ErrEvidence
	}
	for p := filepath.Dir(resolved); ; p = filepath.Dir(p) {
		parent, err := os.Lstat(p)
		if err != nil || !parent.IsDir() || parent.Mode().Perm()&0022 != 0 ||
			parent.Sys().(*syscall.Stat_t).Uid != 0 {
			return ErrEvidence
		}
		if p == "/" {
			break
		}
	}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			cur, err := os.Lstat(resolved)
			if err != nil || !os.SameFile(cur, info) {
				return nil, ErrEvidence
			}
			return (&net.Dialer{}).DialContext(ctx, "unix", resolved)
		},
		DisableCompression: true, MaxResponseHeaderBytes: 16384,
	}
	defer tr.CloseIdleConnections()
	bounded, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return inventory(bounded, tr, j)
}

func get(ctx context.Context, tr http.RoundTripper, route string, dst any) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://localhost/v1.44"+route, nil)
	if err != nil {
		return false
	}
	res, err := tr.RoundTrip(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Encoding") != "" {
		return false
	}
	const limit = 8 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	return err == nil && len(body) <= limit && json.Unmarshal(body, dst) == nil
}

func (j job) owned(labels map[string]string) bool {
	return labels["dev.ramulus.node.owner"] == j.NodeID ||
		labels["dev.ramulus.node.job"] == j.JobID || labels["dev.ramulus.node.attempt"] == j.AttemptID
}

// Absence is meaningful only after successful full inventories on the
// recorded daemon, including exited containers and unattached volumes.
func inventory(ctx context.Context, tr http.RoundTripper, j job) error {
	sameEngine := func() bool {
		var info struct{ ID, OSType string }
		return get(ctx, tr, "/info", &info) && info.ID == j.EngineID && info.OSType == "linux"
	}
	var containers []struct {
		ID     string
		Names  []string
		Labels map[string]string
		Mounts []struct{ Type, Name, Source string }
	}
	var volumes struct {
		Volumes []struct {
			Name   string
			Labels map[string]string
		}
		Warnings []string
	}
	if !sameEngine() || !get(ctx, tr, "/containers/json?all=1", &containers) || containers == nil ||
		!get(ctx, tr, "/volumes", &volumes) || volumes.Volumes == nil || len(volumes.Warnings) > 0 {
		return ErrEvidence
	}
	for _, c := range containers {
		if !containerID.MatchString(c.ID) || len(c.Names) == 0 || c.ID == j.ContainerID || c.ID == j.StageID || j.owned(c.Labels) {
			return ErrEvidence
		}
		for _, n := range c.Names {
			n = strings.TrimPrefix(n, "/")
			if n == "" || n == j.workload() || n == j.helper() {
				return ErrEvidence
			}
		}
		for _, m := range c.Mounts {
			if m.Name == j.scratch() || strings.Contains(m.Source, "/"+j.scratch()+"/") {
				return ErrEvidence
			}
		}
	}
	for _, v := range volumes.Volumes {
		if v.Name == "" || v.Name == j.scratch() || j.owned(v.Labels) {
			return ErrEvidence
		}
	}
	if !sameEngine() {
		return ErrEvidence
	}
	return nil
}
