// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"context"
	"encoding/json"
	"maps"
	"runtime"
	"slices"
	"strings"

	"github.com/ramulus-ai/sandbox/internal/node"
)

const (
	gate       = "/sandbox-guest"
	guestUser  = "65534:65534"
	workspace  = "/workspace"
	ownerKey   = "dev.ramulus.node.owner"
	jobKey     = "dev.ramulus.node.job"
	attemptKey = "dev.ramulus.node.attempt"
	projectKey = "dev.ramulus.hardware.project"
	runKey     = "dev.ramulus.hardware.run"
)

type runtimeInfo struct {
	Path, RuntimeType string
	RuntimeArgs       []string
	Options           map[string]json.RawMessage
}

type engineInfo struct {
	OSType, Architecture, CgroupVersion, CgroupDriver            string
	MemoryLimit, SwapLimit, CpuCfsPeriod, CpuCfsQuota, PidsLimit bool
	SecurityOptions                                              []string
	Runtimes                                                     map[string]*runtimeInfo
	NCPU                                                         int
	MemTotal                                                     int64
}

type imageConfig struct {
	Volumes, ExposedPorts map[string]json.RawMessage
	Labels                map[string]string
	Env, OnBuild          []string
}

type imageInfo struct {
	ID, OS, Architecture string
	RepoDigests          []string
	Config               *imageConfig
}

const guestPath = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

func (b *Backend) checkEngine(ctx context.Context, c node.Config) error {
	var info engineInfo
	if b.call(ctx, "GET", "/info", nil, 200, &info) != nil || info.OSType != "linux" ||
		info.CgroupVersion != "2" || (info.CgroupDriver != "systemd" && info.CgroupDriver != "cgroupfs") ||
		!info.MemoryLimit || !info.SwapLimit || !info.CpuCfsPeriod || !info.CpuCfsQuota || !info.PidsLimit ||
		info.NCPU < c.MaxCPUs || info.MemTotal < int64(c.MaxMemoryMB)<<20 {
		return errHost
	}
	if err := node.CheckEngineArchitecture(info.Architecture); err != nil {
		return err
	}
	// The Engine reports a path for runc replacements. A v2 shim has
	// runtimeType in the pinned daemon config and no runc path or arguments.
	shim := info.Runtimes[kata]
	if shim == nil || shim.Path != "" || len(shim.RuntimeArgs) != 0 || len(shim.Options) != 0 || (shim.RuntimeType != "" && shim.RuntimeType != b.policy.Shim.Path) {
		return errHost
	}
	seccomp := false
	for _, opt := range info.SecurityOptions {
		switch strings.SplitN(opt, ",", 2)[0] {
		case "name=seccomp":
			if strings.Contains(opt, "unconfined") {
				return errHost
			}
			seccomp = true
		case "name=rootless", "name=userns":
			return errHost
		}
	}
	var image imageInfo
	if !seccomp || b.call(ctx, "GET", "/images/"+b.policy.Image+"/json", nil, 200, &image) != nil ||
		image.ID != b.policy.Image || image.OS != "linux" || image.Architecture != runtime.GOARCH ||
		!slices.Contains(image.RepoDigests, b.policy.RepoDigest) || image.Config == nil {
		return errHost
	}
	cfg := image.Config
	if len(cfg.Volumes)+len(cfg.ExposedPorts)+len(cfg.OnBuild)+len(cfg.Labels) != 0 ||
		(len(cfg.Env) != 0 && !slices.Equal(cfg.Env, []string{guestPath})) {
		return errHost
	}
	return nil
}

type limit struct {
	Name       string
	Soft, Hard int
}

type hostConfig struct {
	Runtime, NetworkMode, IpcMode, CgroupnsMode, PidMode, UTSMode, UsernsMode                        string
	CpuPeriod, CpuQuota, Memory, MemorySwap, PidsLimit, ShmSize                                      int64
	Privileged, ReadonlyRootfs, Init, PublishAllPorts, AutoRemove, OomKillDisable                    bool
	CapAdd, CapDrop, SecurityOpt, Binds, GroupAdd, DeviceCgroupRules, VolumesFrom, Links, ExtraHosts []string
	Mounts, Devices, DeviceRequests                                                                  []json.RawMessage
	PortBindings                                                                                     map[string]json.RawMessage
	Sysctls, Annotations, Tmpfs                                                                      map[string]string
	Ulimits                                                                                          []limit
	LogConfig                                                                                        struct{ Type string }
	RestartPolicy                                                                                    struct{ Name string }
}

func resources(g node.Grant) hostConfig {
	memory := int64(g.MemoryMB) << 20
	h := hostConfig{
		Runtime: kata, NetworkMode: "none", IpcMode: "private", CgroupnsMode: "private",
		ReadonlyRootfs: true, CapDrop: []string{"ALL"}, SecurityOpt: []string{"no-new-privileges=true"},
		CpuPeriod: 100000, CpuQuota: int64(g.CPUs) * 100000,
		Memory: memory, MemorySwap: memory, PidsLimit: 128, ShmSize: 4 << 20,
		Tmpfs: map[string]string{
			workspace: "rw,nosuid,nodev,noexec,size=64m,nr_inodes=8192,mode=0700,uid=65534,gid=65534",
			"/tmp":    "rw,nosuid,nodev,noexec,size=16m,nr_inodes=2048,mode=1777",
		},
		Ulimits: []limit{{"core", 0, 0}, {"nofile", 1024, 1024}},
	}
	h.LogConfig.Type = "none"
	h.RestartPolicy.Name = "no"
	return h
}

func (h hostConfig) matches(w hostConfig) bool {
	if h.Runtime != kata || h.NetworkMode != "none" || h.IpcMode != "private" || h.CgroupnsMode != "private" ||
		h.PidMode != "" || h.UTSMode != "" || h.UsernsMode != "" || h.Privileged || !h.ReadonlyRootfs ||
		h.Init || h.PublishAllPorts || h.AutoRemove || h.OomKillDisable ||
		h.CpuQuota != w.CpuQuota || h.CpuPeriod != w.CpuPeriod || h.Memory != w.Memory || h.MemorySwap != w.MemorySwap ||
		h.ShmSize != w.ShmSize || h.PidsLimit != w.PidsLimit || h.LogConfig.Type != "none" || h.RestartPolicy.Name != "no" ||
		len(h.CapAdd)+len(h.GroupAdd)+len(h.Binds)+len(h.DeviceCgroupRules)+len(h.VolumesFrom)+len(h.Links)+
			len(h.ExtraHosts)+len(h.Mounts)+len(h.Devices)+len(h.DeviceRequests)+len(h.PortBindings)+
			len(h.Sysctls)+len(h.Annotations) != 0 ||
		!slices.Equal(h.CapDrop, w.CapDrop) || !slices.Equal(h.SecurityOpt, w.SecurityOpt) ||
		!maps.Equal(h.Tmpfs, w.Tmpfs) || len(h.Ulimits) != len(w.Ulimits) {
		return false
	}
	for _, l := range w.Ulimits {
		if !slices.Contains(h.Ulimits, l) {
			return false
		}
	}
	return true
}

func name(j node.Job) string { return "sandbox-kata-" + j.JobID }
func labels(j node.Job) map[string]string {
	return map[string]string{ownerKey: j.NodeID, jobKey: j.JobID, attemptKey: j.AttemptID, projectKey: j.ProjectID, runKey: j.RunID}
}

type gateConfig struct {
	imageConfig
	Image, User, WorkingDir                              string
	Entrypoint, Cmd                                      []string
	OpenStdin, StdinOnce, AttachStdin, AttachStdout, Tty bool
	Healthcheck                                          struct{ Test []string }
}

type createRequest struct {
	gateConfig
	HostConfig hostConfig
}

func spec(j node.Job, g node.Grant) createRequest {
	c := gateConfig{
		Image: g.ImageDigest, User: guestUser, WorkingDir: workspace, Entrypoint: []string{gate},
		Cmd: []string{"receive"}, OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true,
		imageConfig: imageConfig{Labels: labels(j), Env: []string{guestPath, "HOME=/tmp"}},
	}
	c.Healthcheck.Test = []string{"NONE"}
	return createRequest{c, resources(g)}
}

type container struct {
	ID, Name, Image, Path string
	Args                  []string
	State                 node.ProcessState
	Config                gateConfig
	HostConfig            hostConfig
	Mounts                []struct{ Type, Destination string }
	NetworkSettings       struct {
		Networks map[string]json.RawMessage
		Ports    map[string]json.RawMessage
	}
}

func (x container) matches(j node.Job, g node.Grant) bool {
	want := spec(j, g)
	c := x.Config
	if x.Image != g.ImageDigest || x.Path != gate || !slices.Equal(x.Args, want.Cmd) ||
		c.Image != g.ImageDigest || c.User != guestUser || c.WorkingDir != workspace ||
		!slices.Equal(c.Entrypoint, want.Entrypoint) || !slices.Equal(c.Cmd, want.Cmd) ||
		!slices.Equal(c.Env, want.Env) || len(c.Volumes)+len(c.ExposedPorts) != 0 ||
		!c.OpenStdin || !c.StdinOnce || !c.AttachStdin || !c.AttachStdout || c.Tty ||
		!slices.Equal(c.Healthcheck.Test, want.Healthcheck.Test) || !x.HostConfig.matches(want.HostConfig) ||
		len(x.NetworkSettings.Ports) != 0 || x.State.Error != "" {
		return false
	}
	for k := range x.NetworkSettings.Networks {
		if k != "none" {
			return false
		}
	}
	for _, m := range x.Mounts {
		if m.Type != "tmpfs" || want.HostConfig.Tmpfs[m.Destination] == "" {
			return false
		}
	}
	return true
}

// A mutable name is a recovery lookup only. Every start, attach and delete
// targets the inspected immutable ID and requires the complete journal tuple.
func (b *Backend) inspect(ctx context.Context, j node.Job) (container, error) {
	target := j.ContainerID
	if target == "" {
		target = name(j)
	}
	var x container
	if err := b.call(ctx, "GET", "/containers/"+target+"/json", nil, 200, &x); err != nil {
		return container{}, err
	}
	if !engineID.MatchString(x.ID) || (j.ContainerID != "" && x.ID != j.ContainerID) ||
		x.Name != "/"+name(j) || !maps.Equal(x.Config.Labels, labels(j)) {
		return container{}, errEngine
	}
	return x, nil
}

// The engine is dedicated to this one node. Even a stopped, foreign or
// malformed container prevents reuse, including after a lost Create response.
func (b *Backend) Inventory(ctx context.Context, nodeID string) ([]string, error) {
	var entries []struct {
		ID     string
		Labels map[string]string
		Names  []string
	}
	if nodeID != b.policy.Node || b.call(ctx, "GET", "/containers/json?all=1", nil, 200, &entries) != nil || entries == nil {
		return nil, errEngine
	}
	ids := make([]string, 0, len(entries))
	for _, e := range entries {
		j := node.Job{NodeID: nodeID, Runtime: "hardware", ContainerID: e.ID, JobID: e.Labels[jobKey],
			ProjectID: e.Labels[projectKey], RunID: e.Labels[runKey], AttemptID: e.Labels[attemptKey]}
		if !b.policy.owns(j) || e.ID == "" || !maps.Equal(e.Labels, labels(j)) ||
			!slices.Equal(e.Names, []string{"/" + name(j)}) {
			return nil, errEngine
		}
		ids = append(ids, e.ID)
	}
	return ids, nil
}
