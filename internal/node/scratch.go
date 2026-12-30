// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/url"
	"time"
)

// Only a per-attempt, bounded tmpfs is shared between a trusted holder and
// the workload. The authoritative store is never mounted into either guest.
func scratchName(e Job) string { return "ramulus-scratch-" + e.JobID }
func stageName(e Job) string   { return "ramulus-stage-" + e.JobID }
func stageArgs() []string      { return []string{"sleep", "86430"} }

type volumeMount struct {
	Type, Source, Target string
	ReadOnly             bool
	VolumeOptions        struct {
		NoCopy       bool
		Subpath      string
		DriverConfig any
	}
}

func guestProfile(e Job, g Grant, helper bool) limits {
	l := profile(g)
	if e.VolumeID == "" {
		return l
	}
	if helper {
		l.Memory, l.MemorySwap, l.NanoCPUs = 32<<20, 32<<20, 100_000_000
	}
	delete(l.Tmpfs, workspace)
	m := volumeMount{Type: "volume", Source: scratchName(e), Target: workspace}
	m.VolumeOptions.NoCopy = true
	raw, _ := json.Marshal(m)
	l.Mounts = []json.RawMessage{raw}
	return l
}

func (x container) validMounts(e Job, want limits) bool {
	if len(x.HostConfig.Mounts) != len(want.Mounts) {
		return false
	}
	if e.VolumeID != "" {
		var m volumeMount
		if len(x.HostConfig.Mounts) != 1 || json.Unmarshal(x.HostConfig.Mounts[0], &m) != nil ||
			m.Type != "volume" || m.Source != scratchName(e) || m.Target != workspace || m.ReadOnly ||
			!m.VolumeOptions.NoCopy || m.VolumeOptions.Subpath != "" || m.VolumeOptions.DriverConfig != nil {
			return false
		}
	}
	found := false
	for _, m := range x.Mounts {
		if m.Type == "tmpfs" && want.Tmpfs[m.Destination] != "" {
			continue
		}
		if found || e.VolumeID == "" || m.Type != "volume" || m.Name != scratchName(e) || m.Driver != "local" || m.Destination != workspace || !m.RW {
			return false
		}
		found = true
	}
	return found == (e.VolumeID != "")
}

func (d *engine) matchesVolume(e Job, g Grant) bool {
	id, generation, head, ok := g.volume()
	return ok && e.VolumeID == id && e.VolumeGeneration == generation && e.Head == head && e.validVolume() &&
		(id == "" || d.store != nil && d.store.ProjectID() == e.ProjectID && e.ProjectID == g.ProjectID &&
			e.NodeID == g.NodeID && e.AttemptID == g.AttemptID && e.RunID == g.RunID)
}

type scratchVolume struct {
	Name, Driver, Scope string
	Options, Labels     map[string]string
}

func scratchOptions() map[string]string {
	return map[string]string{"device": "tmpfs", "type": "tmpfs", "o": "size=64m,nr_inodes=8192,mode=0700,uid=65534,gid=65534,nosuid,nodev,noexec"}
}

func scratchLabels(e Job) map[string]string {
	return map[string]string{ownerLabel: e.NodeID, jobLabel: e.JobID, attemptLabel: e.AttemptID}
}

func (v scratchVolume) matches(e Job) bool {
	return v.Name == scratchName(e) && v.Driver == "local" && v.Scope == "local" &&
		maps.Equal(v.Labels, scratchLabels(e)) && maps.Equal(v.Options, scratchOptions())
}

func (d *engine) scratch(ctx context.Context, e Job) error {
	var v scratchVolume
	if err := d.request(ctx, "GET", "/volumes/"+scratchName(e), nil, 200, &v); err != nil {
		return err
	}
	if !v.matches(e) {
		return errCleanup
	}
	return nil
}

func (d *engine) checkScratch(ctx context.Context, node string, active *Job) error {
	filters, _ := json.Marshal(map[string][]string{"label": {ownerLabel + "=" + node}})
	var list struct {
		Volumes  []scratchVolume
		Warnings []string
	}
	if d.request(ctx, "GET", "/volumes?filters="+url.QueryEscape(string(filters)), nil, 200, &list) != nil ||
		list.Volumes == nil || len(list.Warnings) != 0 {
		return errCleanup
	}
	if active != nil && active.VolumeID != "" && active.Phase == launched {
		if len(list.Volumes) != 1 || !list.Volumes[0].matches(*active) {
			return errCleanup
		}
	} else if len(list.Volumes) != 0 {
		return errCleanup
	}
	return nil
}

func (a *agent) createScratch(ctx context.Context, d *engine, e *Job, g Grant) (string, error) {
	if d.store == nil || e.VolumeID == "" || e.Phase != authorized || e.StageID != "" || !d.matchesVolume(*e, g) ||
		d.id == "" || d.id != e.EngineID || e.Runtime != "dedicated" || g.Isolation != "dedicated" || g.Network != "none" ||
		d.checkScratch(ctx, e.NodeID, nil) != nil || !errors.Is(d.scratch(ctx, *e), errAbsent) {
		return "", errStorage
	}
	spec := map[string]any{"Name": scratchName(*e), "Driver": "local", "DriverOpts": scratchOptions(), "Labels": scratchLabels(*e)}
	var v scratchVolume
	if err := a.beginCreate(e, allocating); err != nil {
		return "", err
	}
	if err := d.register(ctx, "/volumes/create", spec, &v); err != nil {
		return "", err
	}
	if !v.matches(*e) || d.scratch(ctx, *e) != nil {
		return "", errStorage
	}
	if err := a.beginCreate(e, staging); err != nil {
		return "", err
	}
	return d.createGuest(ctx, *e, g, true)
}

func (d *engine) stage(ctx context.Context, e Job) (container, error) {
	var x container
	id := e.StageID
	if id == "" {
		id = stageName(e)
	}
	err := d.request(ctx, "GET", "/containers/"+id+"/json", nil, 200, &x)
	if err == nil && !x.belongs(e, stageName(e), e.StageID) {
		return x, errCleanup
	}
	return x, err
}

// Losing the sole mount between checkout and workload startup would
// discard tmpfs. Require the same uninterrupted holder before releasing
// the command and on both sides of the immutable snapshot.
func (d *engine) requireStage(ctx context.Context, e Job) error {
	g := Grant{Offer: Offer{ImageDigest: d.stageImage}}
	x, err := d.stage(ctx, e)
	if err != nil || e.StageID == "" || x.State.Status != "running" || d.stageStart.IsZero() || !d.stageStart.Equal(x.State.StartedAt) ||
		!digest.MatchString(d.stageImage) || !x.safe(e, g, stageArgs(), true) ||
		d.scratch(ctx, e) != nil {
		return errStorage
	}
	return nil
}

func (d *engine) removeScratch(ctx context.Context, e Job) error {
	if e.VolumeID == "" || e.Runtime != "dedicated" || !jobPattern.MatchString(e.JobID) {
		return errCleanup
	}
	x, err := d.stage(ctx, e)
	if err == nil {
		if d.request(ctx, "DELETE", "/containers/"+x.ID+"?force=true&v=false", nil, 204, nil) != nil {
			return errCleanup
		}
	} else if !errors.Is(err, errAbsent) {
		return errCleanup
	}
	if _, err = d.stage(ctx, e); !errors.Is(err, errAbsent) {
		return errCleanup
	}
	err = d.scratch(ctx, e)
	if err == nil {
		if d.request(ctx, "DELETE", "/volumes/"+scratchName(e), nil, 204, nil) != nil {
			return errCleanup
		}
	} else if !errors.Is(err, errAbsent) {
		return errCleanup
	}
	if !errors.Is(d.scratch(ctx, e), errAbsent) {
		return errCleanup
	}
	d.stageStart, d.stageImage = time.Time{}, ""
	return d.checkScratch(ctx, e.NodeID, nil)
}

func (d *engine) checkout(ctx context.Context, e Job, g Grant) error {
	if !d.stageStart.IsZero() || !containerPattern.MatchString(e.StageID) ||
		d.launch(ctx, "/containers/"+e.StageID+"/start", nil, 204, nil) != nil {
		return errStorage
	}
	x, err := d.stage(ctx, e)
	if err != nil || x.State.StartedAt.IsZero() || x.State.Status != "running" ||
		!x.safe(e, g, stageArgs(), true) || d.scratch(ctx, e) != nil {
		return errStorage
	}
	d.stageStart, d.stageImage = x.State.StartedAt, g.ImageDigest
	return d.transferIn(ctx, e)
}

func (d *engine) snapshot(ctx context.Context, e Job) (string, error) {
	ids, err := d.Inventory(ctx, e.NodeID)
	if err != nil || len(ids) != 1 || ids[0] != e.StageID || !validLease(e.LeaseUntil, time.Now()) {
		return "", errStorage
	}
	if d.requireStage(ctx, e) != nil {
		return "", errStorage
	}
	head, err := d.transferOut(ctx, e)
	if err != nil || d.requireStage(ctx, e) != nil {
		return "", errStorage
	}
	return head, nil
}
