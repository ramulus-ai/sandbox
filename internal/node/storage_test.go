// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func volumeOffer(f *fixture) {
	f.offer.VolumeID = json.RawMessage(`"volume"`)
	f.offer.Generation = json.RawMessage(`"5"`)
	f.offer.Head = json.RawMessage(`"` + testImage + `"`)
}

func TestVolumeRequiresExactGrant(t *testing.T) {
	f := newFixture(t)
	volumeOffer(f)
	now := time.Now()
	if f.offer.eligible(f.cfg, now) {
		t.Fatal("storage enabled by default")
	}
	c := f.cfg
	c.volumeProject = f.offer.ProjectID
	grant := Grant{Offer: f.offer, Network: "none", StopAt: now.Add(60 * time.Second), Command: []string{"true"}}
	if !grant.matches(c, f.offer, now) {
		t.Fatal("exact dedicated grant refused")
	}
	hardware := c
	hardware.Runtime = "hardware"
	o := f.offer
	o.Isolation = "hardware"
	if o.eligible(hardware, now) {
		t.Fatal("hardware accepted persistent grant")
	}
	for _, change := range []func(*Offer){
		func(o *Offer) { o.ProjectID = "other" },
		func(o *Offer) { o.VolumeID = json.RawMessage(`"other"`) },
		func(o *Offer) { o.VolumeID = json.RawMessage(`".."`) },
		func(o *Offer) { o.VolumeID = json.RawMessage("null") },
		func(o *Offer) { o.Generation = nil },
		func(o *Offer) { o.Generation = json.RawMessage(`"05"`) },
		func(o *Offer) { o.Generation = json.RawMessage(`"6"`) },
		func(o *Offer) { o.Generation = json.RawMessage(`"0"`) },
		func(o *Offer) { o.Generation = json.RawMessage(`"9223372036854775808"`) },
		func(o *Offer) { o.Generation = json.RawMessage("5") },
		func(o *Offer) { o.Head = json.RawMessage("null") },
		func(o *Offer) { o.Head = json.RawMessage(`"sha256:1234"`) },
		func(o *Offer) { o.Head = nil },
		func(o *Offer) { o.Head = nil; o.Generation = nil; o.VolumeID = nil },
	} {
		g := grant
		change(&g.Offer)
		if g.matches(c, f.offer, now) {
			t.Fatal("accepted missing or changed volume scope")
		}
	}
}

func volumeJob(t *testing.T, f *fixture, a *agent) Job {
	t.Helper()
	e := Job{NodeID: f.cfg.NodeID, EngineID: "engine", Runtime: "dedicated", AttemptID: f.offer.AttemptID,
		RunID: f.offer.RunID, ProjectID: f.offer.ProjectID, JobID: unique("job_"), LeaseUntil: f.offer.LeaseUntil, Phase: requesting}
	e.VolumeID, e.VolumeGeneration, e.Head, _ = f.offer.volume()
	f.volumeHead = e.Head
	f.jobID = e.JobID
	f.claimed, f.consumed = true, true
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	e.StopAt = time.Now().UTC().Add(time.Minute)
	e.ContainerID, e.StageID = strings.Repeat("c", 64), strings.Repeat("e", 64)
	e.Phase = launched
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	return e
}

func TestVolumePublicationUnknownNeverReplayed(t *testing.T) {
	f := newFixture(t)
	volumeOffer(f)
	f.cfg.volumeProject = f.offer.ProjectID
	f.drop = "publishVolume"
	a := f.agent(t, &guest{})
	e := volumeJob(t, f, a)
	changed := e
	changed.VolumeGeneration = "7"
	if a.journal.save(changed) == nil {
		t.Fatal("changed generation persisted")
	}
	head := "sha256:" + strings.Repeat("a", 64)
	if err := a.publish(t.Context(), &e, head); !errors.Is(err, errStorage) {
		t.Fatal("lost response reported as success")
	}
	a.journal.dir.Close()
	a = f.agent(t, &guest{})
	e = *a.journal.pending
	if e.Phase != publishing || e.CandidateHead != head || e.PublishedRevision != "" || e.Head != testImage {
		t.Fatal("lost the publication intent")
	}
	if a.publish(t.Context(), &e, head) == nil || f.count("publishVolume") != 1 {
		t.Fatal("replayed an uncertain publication")
	}
	e.Phase = cleaned
	e.Completion = &completion{Receipt: "receipt", Outcome: "succeeded"}
	if a.journal.save(e) == nil {
		t.Fatal("accepted unconfirmed success")
	}
	e.Completion.Outcome = "interrupted"
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"observe", "stop"} {
		if !errors.Is(a.waitFence(t.Context(), e, &order{Action: action, LeaseUntil: e.LeaseUntil}), errStorage) {
			t.Fatal("unknown CAS accepted")
		}
	}
	if f.count("finish") != 0 || a.journal.pending == nil {
		t.Fatal("released an uncertain volume")
	}
}

func TestStopIsNotStorageProof(t *testing.T) {
	f := newFixture(t)
	volumeOffer(f)
	f.cfg.volumeProject = f.offer.ProjectID
	a := f.agent(t, &guest{})
	e := volumeJob(t, f, a)
	e.Phase = cleaned
	e.Completion = &completion{Receipt: "receipt", Outcome: "canceled"}
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	o := &order{e.AttemptID, e.RunID, "observe", e.LeaseUntil}
	if err := a.waitFence(t.Context(), e, o); err != nil || f.count("finish") != 0 {
		t.Fatal("finished without order")
	}
	o.Action = "stop"
	if err := a.waitFence(t.Context(), e, o); err != nil || a.journal.pending == nil || a.journal.pending.Phase != cleaned {
		t.Fatal("cancellation bypassed storage fence")
	}
	f.mu.Lock()
	f.fenced = true
	f.mu.Unlock()
	if err := a.waitFence(t.Context(), e, o); err != nil || a.journal.pending != nil {
		t.Fatal("accepted fence failed to settle")
	}
}

func TestSnapshotNormalization(t *testing.T) {
	pack := func(headers ...tar.Header) []byte {
		t.Helper()
		var buf bytes.Buffer
		w := tar.NewWriter(&buf)
		for _, h := range headers {
			if err := w.WriteHeader(&h); err != nil {
				t.Fatal(err)
			}
			if h.Size > 0 {
				if _, err := io.WriteString(w, strings.Repeat("a", int(h.Size))); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	root := tar.Header{Name: "workspace/", Typeflag: tar.TypeDir, Mode: 0700}
	dir := tar.Header{Name: "workspace/dir/", Typeflag: tar.TypeDir, Mode: 0777}
	file := tar.Header{Name: "workspace/dir/data", Typeflag: tar.TypeReg, Size: 3, Mode: 0644}
	good := pack(root, dir, file)
	var out bytes.Buffer
	if err := normalizeArchive(t.Context(), bytes.NewReader(good), &out); err != nil {
		t.Fatal(err)
	}
	reader := tar.NewReader(&out)
	for _, want := range []struct {
		name string
		mode int64
	}{{"dir/", 0700}, {"dir/data", 0600}} {
		h, err := reader.Next()
		if err != nil || h.Name != want.name || h.Mode != want.mode || h.Uid != 65534 || h.Gid != 65534 || h.Linkname != "" {
			t.Fatal("guest metadata leaked")
		}
	}
	if body, err := io.ReadAll(reader); err != nil || string(body) != "aaa" {
		t.Fatal("file changed")
	}
	if _, err := reader.Next(); err != io.EOF {
		t.Fatal("extra record")
	}
	bad := [][]byte{
		pack(), pack(dir), pack(root, file), pack(root, dir, file, file), pack(root, dir, dir),
		good[:len(good)-512], good[:len(good)-1], append(good, 0),
	}
	for _, name := range []string{"elsewhere", "workspace/../up", "workspace//abs", "workspace/./file", "workspace/dir/data/child",
		"workspace/dir/back\\slash", "workspace/dir/name:stream", "workspace/dir/control\n", "workspace/" + strings.Repeat("x", 256)} {
		h := file
		h.Name = name
		bad = append(bad, pack(root, dir, file, h))
	}
	for _, typ := range []byte{tar.TypeSymlink, tar.TypeLink, tar.TypeFifo, tar.TypeChar, tar.TypeBlock} {
		h := tar.Header{Name: "workspace/item", Typeflag: typ}
		if typ == tar.TypeLink || typ == tar.TypeSymlink {
			h.Linkname = "stuff"
		}
		bad = append(bad, pack(root, h))
	}
	unsafe := file
	unsafe.Mode = 04755
	bad = append(bad, pack(root, dir, unsafe))
	unsafe = file
	unsafe.Xattrs = map[string]string{"user.note": "test"}
	bad = append(bad, pack(root, dir, unsafe))
	for i, raw := range bad {
		if normalizeArchive(t.Context(), bytes.NewReader(raw), io.Discard) == nil {
			t.Errorf("unsafe or incomplete archive %d accepted", i)
		}
	}
}
