// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	ownerLabel   = "dev.ramulus.node.owner"
	jobLabel     = "dev.ramulus.node.job"
	attemptLabel = "dev.ramulus.node.attempt"
	guestUser    = "65534:65534"
	workspace    = "/workspace"
	// Creation and startup must never be replayed. Allow a single slow
	// response inside the existing lease and execution deadlines.
	launchTimeout = 10 * time.Second
)

var (
	errEngine           = errors.New("local Docker engine, image or job isolation unavailable")
	errCleanup          = errors.New("node cleanup unconfirmed")
	errAbsent           = errors.New("container absent")
	errCleanupIdentity  = fmt.Errorf("%w (engine identity)", errCleanup)
	errCleanupGuest     = fmt.Errorf("%w (guest inspection or removal)", errCleanup)
	errCleanupInventory = fmt.Errorf("%w (final inventory)", errCleanup)
	errCleanupScratch   = fmt.Errorf("%w (scratch)", errCleanup)
	errCleanupCreate    = fmt.Errorf("%w (awaiting Docker creation evidence)", errCleanup)
	errLostReply        = fmt.Errorf("%w (no complete Docker reply)", errEngine)
	errCreateRejected   = fmt.Errorf("%w (Docker create rejected)", errEngine)
)

// The dedicated node has no bind-mount or host workspace API. A quota on
// tmpfs is enforced even while a process is writing. No Docker CLI config,
// registry login, management socket or scheduler key reaches the workload.
type engine struct {
	store      VolumeStore
	stageStart time.Time
	stageImage string
	tr         *http.Transport
	id         string
	prepared   string
	command    []string
	input      io.WriteCloser
}

func localEngine(socket string) (*engine, error) {
	resolved, err := filepath.EvalSymlinks(socket)
	if err != nil || !filepath.IsAbs(socket) {
		return nil, errEngine
	}
	info, err := os.Stat(resolved)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm()&0002 != 0 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		return nil, errEngine
	}
	for dir := filepath.Dir(resolved); dir != "/"; dir = filepath.Dir(dir) {
		parent, err := os.Stat(dir)
		if err != nil || parent.Sys().(*syscall.Stat_t).Uid != 0 || parent.Mode().Perm()&0022 != 0 {
			return nil, errEngine
		}
	}
	return &engine{tr: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			current, err := os.Stat(resolved)
			if err != nil || !os.SameFile(info, current) {
				return nil, errEngine
			}
			return (&net.Dialer{}).DialContext(ctx, "unix", resolved)
		},
		MaxResponseHeaderBytes: 8192, DisableCompression: true, IdleConnTimeout: 15 * time.Second,
	}}, nil
}

func (d *engine) request(ctx context.Context, method, path string, body any, code int, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return d.exchange(ctx, method, path, body, code, out)
}

func (d *engine) launch(ctx context.Context, path string, body any, code int, out any) error {
	ctx, cancel := context.WithTimeout(ctx, launchTimeout)
	defer cancel()
	return d.exchange(ctx, "POST", path, body, code, out)
}

// A create only registers an inert object. Let the single request finish
// even if execution is canceled, so cleanup cannot overtake registration.
// Start, checkout and the command stream always use the original context.
func (d *engine) register(ctx context.Context, path string, body, out any) error {
	if ctx.Err() != nil {
		return errEngine
	}
	err := d.launch(context.WithoutCancel(ctx), path, body, http.StatusCreated, out)
	// A truncated success response or server failure can follow a commit.
	if err != nil && err != errCreateRejected && err != errAbsent {
		return errLostReply
	}
	return err
}

func engineFailure(ctx context.Context, err error) error {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, context.DeadlineExceeded) ||
		ctx.Err() == context.DeadlineExceeded {
		return errLostReply
	}
	return errEngine
}

func (d *engine) exchange(ctx context.Context, method, path string, body any, code int, out any) error {
	var payload io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return errEngine
		}
		payload = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://localhost/v1.44"+path, payload)
	if err != nil {
		return errEngine
	}
	req.GetBody = nil
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := d.tr.RoundTrip(req)
	if err != nil {
		return engineFailure(ctx, err)
	}
	defer res.Body.Close()
	if res.StatusCode == 404 {
		return errAbsent
	}
	if res.StatusCode != code {
		if code == http.StatusCreated && res.StatusCode >= 400 && res.StatusCode < 500 && res.StatusCode != http.StatusRequestTimeout {
			return errCreateRejected
		}
		return errEngine
	}
	if out == nil {
		return nil
	}
	const limit = 2 << 20
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return engineFailure(ctx, err)
	}
	if len(b) > limit || json.Unmarshal(b, out) != nil {
		return errEngine
	}
	return nil
}

// Only retry a read whose transport failed before decoding any JSON.
// The original deadline bounds both attempts. An explicit error, malformed
// document or conflicting observation is never replaced with a later answer.
func (d *engine) readProof(ctx context.Context, path string, out any) error {
	err := d.request(ctx, "GET", path, nil, 200, out)
	if err == errLostReply && ctx.Err() == nil {
		log.Print("Docker verification reply lost, repeating read once")
		return d.request(ctx, "GET", path, nil, 200, out)
	}
	return err
}

var errArchitecture = errors.New("Docker host architecture missing or incompatible with this node binary")

// CheckEngineArchitecture checks the daemon separately from the image. A
// translated binary reports the image architecture even on a different host.
func CheckEngineArchitecture(host string) error {
	if runtime.GOARCH == "amd64" && (host == "x86_64" || host == "amd64") ||
		runtime.GOARCH == "arm64" && (host == "aarch64" || host == "arm64") {
		return nil
	}
	return errArchitecture
}

// Never infer eligibility from a profile alone. Verify limits and the exact
// immutable image ID, including architecture, without a registry fallback.
func (d *engine) Check(ctx context.Context, c Config) error {
	var info struct {
		ID, OSType, Architecture, CgroupVersion                      string
		SecurityOptions                                              []string
		CPUCfsQuota, CPUCfsPeriod, MemoryLimit, SwapLimit, PidsLimit bool
		NCPU                                                         int
		MemTotal                                                     int64
	}
	if d.request(ctx, "GET", "/info", nil, 200, &info) != nil || !identifier.MatchString(info.ID) || d.id != "" && info.ID != d.id || info.OSType != "linux" || info.CgroupVersion != "2" ||
		!info.CPUCfsQuota || !info.CPUCfsPeriod || !info.MemoryLimit || !info.SwapLimit || !info.PidsLimit ||
		info.NCPU < c.MaxCPUs || info.MemTotal < int64(c.MaxMemoryMB)<<20 {
		return errEngine
	}
	if err := CheckEngineArchitecture(info.Architecture); err != nil {
		return err
	}
	d.id = info.ID
	seccomp := false
	for _, option := range info.SecurityOptions {
		switch strings.SplitN(option, ",", 2)[0] {
		case "name=seccomp":
			seccomp = !strings.Contains(option, "unconfined")
		case "name=rootless", "name=userns":
			return errEngine
		}
	}
	var image struct {
		ID, OS, Architecture string
		Config               *struct{ Volumes map[string]json.RawMessage }
	}
	if !seccomp || d.request(ctx, "GET", "/images/"+c.Image+"/json", nil, 200, &image) != nil ||
		image.ID != c.Image || image.OS != "linux" || image.Architecture != runtime.GOARCH ||
		image.Config == nil || len(image.Config.Volumes) != 0 {
		return errEngine
	}
	return nil
}

func name(e Job) string { return "ramulus-node-" + e.JobID }

type limits struct {
	Memory, MemorySwap, NanoCPUs, PidsLimit, ShmSize     int64
	Runtime, NetworkMode, IpcMode, CgroupnsMode, PidMode string
	ReadonlyRootfs, Privileged, Init                     bool
	CapAdd, CapDrop, SecurityOpt, Binds                  []string
	Mounts, Devices, DeviceRequests, VolumesFrom         []json.RawMessage
	Tmpfs                                                map[string]string
	PortBindings                                         map[string]json.RawMessage
	PublishAllPorts                                      bool
	LogConfig                                            struct{ Type string }
	RestartPolicy                                        struct{ Name string }
	Ulimits                                              []ulimit
}

type ulimit struct {
	Name       string
	Soft, Hard int
}

func profile(g Grant) limits {
	l := limits{
		Memory: int64(g.MemoryMB) << 20, MemorySwap: int64(g.MemoryMB) << 20,
		NanoCPUs: int64(g.CPUs) * 1_000_000_000, PidsLimit: 128, ShmSize: 4 << 20,
		Runtime: "runc", NetworkMode: "none", IpcMode: "private", CgroupnsMode: "private",
		ReadonlyRootfs: true, Init: true, CapDrop: []string{"ALL"}, SecurityOpt: []string{"no-new-privileges=true"},
		Tmpfs: map[string]string{
			workspace: "rw,nosuid,nodev,size=64m,nr_inodes=8192,mode=0700,uid=65534,gid=65534",
			"/tmp":    "rw,noexec,nosuid,nodev,size=16m,nr_inodes=2048,mode=1777",
		},
		Ulimits: []ulimit{{"nofile", 1024, 1024}, {"core", 0, 0}},
	}
	l.LogConfig.Type = "none"
	l.RestartPolicy.Name = "no"
	return l
}

type ProcessState struct {
	Status, Error         string
	ExitCode              *int
	StartedAt, FinishedAt time.Time
}

type container struct {
	ID, Name, Image, Path string
	Args                  []string
	State                 ProcessState
	Config                struct {
		Labels                            map[string]string
		WorkingDir, User                  string
		OpenStdin, StdinOnce, AttachStdin bool
		Volumes                           map[string]json.RawMessage
		Healthcheck                       struct{ Test []string }
	}
	Mounts []struct {
		Type, Destination, Name, Driver string
		RW                              bool
	}
	HostConfig limits
}

func (x container) owned(e Job) bool {
	return x.belongs(e, name(e), e.ContainerID)
}

func (x container) belongs(e Job, n, id string) bool {
	labels := x.Config.Labels
	return containerPattern.MatchString(x.ID) && (id == "" || id == x.ID) &&
		x.Name == "/"+n && labels[ownerLabel] == e.NodeID && labels[jobLabel] == e.JobID &&
		labels[attemptLabel] == e.AttemptID
}

func (x container) safe(e Job, g Grant, args []string, helper bool) bool {
	l, want := x.HostConfig, guestProfile(e, g, helper)
	n, id := name(e), e.ContainerID
	if helper {
		n, id = stageName(e), e.StageID
	}
	if !x.belongs(e, n, id) || x.Image != g.ImageDigest || x.Path != "/bin/busybox" || !slices.Equal(x.Args, args) ||
		x.Config.OpenStdin == helper || x.Config.StdinOnce == helper || x.Config.AttachStdin == helper || x.Config.WorkingDir != workspace || x.Config.User != guestUser ||
		len(x.Config.Volumes) != 0 || !slices.Equal(x.Config.Healthcheck.Test, []string{"NONE"}) ||
		l.Memory != want.Memory || l.MemorySwap != want.Memory || l.NanoCPUs != want.NanoCPUs ||
		l.PidsLimit != want.PidsLimit || l.ShmSize != want.ShmSize || l.Runtime != "runc" || l.NetworkMode != "none" ||
		l.IpcMode != "private" || l.CgroupnsMode != "private" || (l.PidMode != "" && l.PidMode != "private") ||
		!l.ReadonlyRootfs || l.Privileged || !l.Init || len(l.CapAdd) != 0 || !slices.Contains(l.CapDrop, "ALL") ||
		len(l.SecurityOpt) != 1 || !(slices.Contains(l.SecurityOpt, "no-new-privileges=true") || slices.Contains(l.SecurityOpt, "no-new-privileges")) ||
		l.LogConfig.Type != "none" || l.RestartPolicy.Name != "no" || l.PublishAllPorts || len(l.PortBindings) != 0 ||
		len(l.Binds)+len(l.Devices)+len(l.DeviceRequests)+len(l.VolumesFrom) != 0 || !x.validMounts(e, want) ||
		len(l.Tmpfs) != len(want.Tmpfs) {
		return false
	}
	for path, opt := range want.Tmpfs {
		if l.Tmpfs[path] != opt {
			return false
		}
	}
	for _, u := range want.Ulimits {
		if !slices.Contains(l.Ulimits, u) {
			return false
		}
	}
	return true
}

func (d *engine) inspect(ctx context.Context, e Job) (container, error) {
	var x container
	target := e.ContainerID
	if target == "" {
		target = name(e)
	}
	err := d.request(ctx, "GET", "/containers/"+target+"/json", nil, 200, &x)
	if err == nil && !x.owned(e) {
		err = errEngine
	}
	return x, err
}

func (d *engine) Create(ctx context.Context, e Job, g Grant) (string, error) {
	if e.EngineID == "" || e.EngineID != d.id || e.Runtime != "dedicated" || g.Isolation != "dedicated" || g.Network != "none" || !d.matchesVolume(e, g) || d.prepared != "" || d.input != nil {
		return "", errEngine
	}
	if e.VolumeID != "" && (d.stageImage != g.ImageDigest || d.requireStage(ctx, e) != nil) {
		return "", errStorage
	}
	id, err := d.createGuest(ctx, e, g, false)
	if err != nil {
		return "", err
	}
	d.prepared, d.command = id, g.Command
	return id, nil
}

func (d *engine) createGuest(ctx context.Context, e Job, g Grant, helper bool) (string, error) {
	n, args := name(e), []string{"sh", "-c", guestGate}
	if helper {
		n, args = stageName(e), stageArgs()
	}
	spec := map[string]any{
		"Image": g.ImageDigest, "WorkingDir": workspace, "User": guestUser, "Env": []string{"HOME=/tmp"},
		"Entrypoint": []string{"/bin/busybox"}, "Cmd": args, "Healthcheck": map[string]any{"Test": []string{"NONE"}},
		"Labels":     map[string]string{ownerLabel: e.NodeID, jobLabel: e.JobID, attemptLabel: e.AttemptID},
		"HostConfig": guestProfile(e, g, helper),
		"OpenStdin":  !helper, "StdinOnce": !helper, "AttachStdin": !helper,
	}
	var reply struct {
		ID       string
		Warnings []string
	}
	if err := d.register(ctx, "/containers/create?name="+n, spec, &reply); err != nil {
		return "", err
	}
	if !containerPattern.MatchString(reply.ID) || len(reply.Warnings) > 0 {
		return "", errLostReply
	}
	if helper {
		e.StageID = reply.ID
	} else {
		e.ContainerID = reply.ID
	}
	var x container
	if d.request(ctx, "GET", "/containers/"+reply.ID+"/json", nil, 200, &x) != nil || x.State.Status != "created" || !x.safe(e, g, args, helper) {
		return "", errLostReply
	}
	return reply.ID, nil
}

func (d *engine) State(ctx context.Context, e Job) (ProcessState, error) {
	x, err := d.inspect(ctx, e)
	if err == nil && x.State.Status == "running" {
		if d.input == nil || d.feed(ctx, []byte("ok\n")) != nil {
			// The process may have exited between inspect and the write.
			x, err = d.inspect(ctx, e)
			if err == nil && x.State.Status != "exited" {
				err = errEngine
			}
		}
	}
	return x.State, err
}

// Inventory uses a positive daemon response, including stopped containers.
// A missing API route, Docker restart or a foreign name cannot prove cleanup.
func (d *engine) Inventory(ctx context.Context, nodeID string) ([]string, error) {
	filters, _ := json.Marshal(map[string][]string{"label": {ownerLabel + "=" + nodeID}})
	var rows []struct{ ID string }
	if d.readProof(ctx, "/containers/json?all=1&filters="+url.QueryEscape(string(filters)), &rows) != nil ||
		rows == nil {
		return nil, errCleanup
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if !containerPattern.MatchString(row.ID) {
			return nil, errCleanup
		}
		ids = append(ids, row.ID)
	}
	return ids, nil
}

// waitExit is only a source of timing evidence. A failed measurement must
// never consume the time set aside for forced removal or imply zero usage.
func (d *engine) waitExit(ctx context.Context, id string) *int {
	var wait struct {
		StatusCode *int
		Error      *json.RawMessage
	}
	if d.request(ctx, "POST", "/containers/"+id+"/wait?condition=not-running", nil, 200, &wait) != nil ||
		wait.Error != nil || wait.StatusCode == nil || *wait.StatusCode < 0 || *wait.StatusCode > 255 {
		return nil
	}
	return wait.StatusCode
}

func (d *engine) sameEngine(ctx context.Context, e Job) bool {
	var info struct{ ID string }
	return d.readProof(ctx, "/info", &info) == nil && e.EngineID == info.ID
}

// Close the gate first. The budget limits how long to defer inspection
// and forced removal, not how long to receive an already in-flight reply
// while verifying identity. Never start a second wait or delay removal
// to collect an optional measurement.
func (d *engine) removeGuest(ctx context.Context, e Job, measureLimit int) (*executionMeasurement, error) {
	d.prepared, d.command = "", nil
	attached := d.input != nil
	if attached {
		d.input.Close()
		d.input = nil
	}
	if e.Runtime != "dedicated" || e.EngineID == "" || (d.id != "" && e.EngineID != d.id) ||
		(e.ContainerID != "" && !containerPattern.MatchString(e.ContainerID)) {
		return nil, errCleanup
	}
	budget := min(exitWaitLimit, time.Until(e.LeaseUntil)-clockMargin-finalReportMargin)
	if measureLimit <= 0 || !attached || d.id != e.EngineID || e.ContainerID == "" || budget <= 0 {
		_, err := d.removeOwned(ctx, e, nil, nil)
		return nil, err
	}

	wait, cancel := context.WithCancel(ctx)
	var status *int
	done := make(chan struct{})
	go func() {
		defer close(done)
		status = d.waitExit(wait, e.ContainerID)
	}()
	state, err := d.removeOwned(ctx, e, done, time.After(budget))
	cancel()
	<-done
	if err != nil {
		return nil, err
	}
	if status != nil && state.ExitCode != nil && *status == *state.ExitCode {
		if measured := measureExecution(state, measureLimit); measured != nil {
			return measured, nil
		}
	}
	log.Print("Docker exit evidence missing or inconsistent, duration remains unknown")
	return nil, nil
}

func (d *engine) removeOwned(ctx context.Context, e Job, exited <-chan struct{}, cutoff <-chan time.Time) (ProcessState, error) {
	if !d.sameEngine(ctx, e) {
		return ProcessState{}, errCleanupIdentity
	}
	if exited != nil {
		select {
		case <-exited:
		case <-ctx.Done():
			return ProcessState{}, errCleanup
		case <-cutoff:
		}
	}
	x, err := d.inspect(ctx, e)
	if err == errLostReply && ctx.Err() == nil && d.sameEngine(ctx, e) {
		x, err = d.inspect(ctx, e)
	}
	if err == nil {
		err = d.request(ctx, "DELETE", "/containers/"+x.ID+"?force=true&v=true", nil, 204, nil)
		if err == errLostReply && ctx.Err() == nil && d.sameEngine(ctx, e) {
			// The daemon may have committed the deletion. Never replay it.
			// Pin even a by-name recovery to the exact ID we inspected.
			e.ContainerID = x.ID
			if _, proof := d.inspect(ctx, e); errors.Is(proof, errAbsent) {
				err = nil
				log.Print("Docker removal reply lost, confirmed absence by ID")
			}
		}
	}
	if err != nil && !errors.Is(err, errAbsent) {
		return ProcessState{}, errCleanupGuest
	}
	if e.VolumeID != "" {
		// The trusted helper still owns scratch. Require workload absence
		// before the separate inventory check and snapshot.
		if _, err = d.inspect(ctx, e); !errors.Is(err, errAbsent) {
			return ProcessState{}, errCleanupGuest
		}
	}
	return x.State, nil
}

func (d *engine) Remove(ctx context.Context, e Job) (string, error) {
	if _, err := d.removeGuest(ctx, e, 0); err != nil {
		return "", err
	}
	if e.VolumeID == "" {
		if ids, err := d.Inventory(ctx, e.NodeID); err != nil || len(ids) != 0 {
			return "", errCleanup
		}
	}
	return "", nil
}
