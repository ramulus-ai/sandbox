// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

// An executor must opt in to both the preloaded image checks and the
// managed mount policy. Never implement templates by calling Backend.Run.
type templateBackend interface {
	CheckTemplate(context.Context, runner.Template) error
	RunTemplate(context.Context, runner.Spec, runner.Template, string) (runner.Result, error)
}

type approval struct {
	Fetch     *templateFetch `json:"fetch,omitempty"`
	ID        string         `json:"id"`
	Version   string         `json:"version"`
	Name      string         `json:"name"`
	VolumeIDs []string       `json:"volumeIds"`
	runner.Template
}

var (
	templateID      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	templateVersion = regexp.MustCompile(`^[0-9]+(\.[0-9]+){0,2}$`)
	approvedVolume  = regexp.MustCompile(`^vol_[0-9a-f]{32}$`)
	invalidCatalog  = errors.New("invalid template catalog, check approvals, image IDs, scopes and fixed versions")
)

func loadTemplates(cfg Config) ([]approval, error) {
	file := cfg.TemplatesFile
	if cfg.TemplateFetchIP != "" && (file == "" || !publicMirror(cfg.TemplateFetchIP)) {
		return nil, invalidCatalog
	}
	if file == "" {
		return nil, nil
	}
	// Tasks run as the service UID. Mode checks alone cannot distinguish
	// an operator catalog from a file in a task-writable volume.
	resolved, err := filepath.EvalSymlinks(file)
	if err != nil {
		return nil, err
	}
	resolved, err = filepath.Abs(resolved)
	if err != nil {
		return nil, err
	}
	volumes, err := filepath.EvalSymlinks(filepath.Join(cfg.DataDir, "volumes"))
	if err == nil {
		volumes, err = filepath.Abs(volumes)
		if err != nil {
			return nil, err
		}
		rel, err := filepath.Rel(volumes, resolved)
		if err != nil || filepath.IsLocal(rel) {
			return nil, invalidCatalog
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 {
		return nil, errors.New("templates require a regular operator-controlled catalog without group or public write access")
	}
	stat := info.Sys().(*syscall.Stat_t)
	if stat.Nlink != 1 || stat.Uid != 0 && int(stat.Uid) != os.Geteuid() {
		return nil, invalidCatalog
	}
	const maxCatalog = 1 << 20
	data, err := io.ReadAll(io.LimitReader(f, maxCatalog+1))
	if err != nil {
		return nil, err
	}
	var catalog struct {
		TrustDomain string     `json:"trustDomain"`
		Items       []approval `json:"items"`
	}
	if len(data) > maxCatalog || !decode(data, &catalog) || len(catalog.Items) == 0 || len(catalog.Items) > 128 {
		return nil, invalidCatalog
	}
	seen := make(map[string]bool)
	projects := make(map[string]string)
	for i := range catalog.Items {
		a := &catalog.Items[i]
		a.TrustDomain = catalog.TrustDomain
		if a.Fetch != nil && (!a.Fetch.valid() || slices.ContainsFunc(a.Artifacts, func(name string) bool { return name == ".sandbox-input" || strings.HasPrefix(name, ".sandbox-input/") })) {
			return nil, invalidCatalog
		}
		if !templateID.MatchString(a.ID) || len(a.Version) > 64 || !templateVersion.MatchString(a.Version) ||
			seen[a.key()] || !validName(a.Name) || len(a.VolumeIDs) == 0 || a.Validate() != nil {
			return nil, invalidCatalog
		}
		seen[a.key()] = true
		allowed := make(map[string]bool)
		for _, id := range a.VolumeIDs {
			if allowed[id] || !approvedVolume.MatchString(id) || projects[id] != "" && projects[id] != a.ProjectID {
				return nil, invalidCatalog
			}
			allowed[id] = true
			projects[id] = a.ProjectID
		}
	}
	return catalog.Items, nil
}

func (a approval) key() string { return a.ID + "@" + a.Version }

// An operator may change the volume allowlist independently, but a changed
// executable, lock, image, project or trust domain needs a new version.
func (s *Server) pinTemplates() error {
	for _, a := range s.templates {
		if s.db.TemplatePins == nil {
			s.db.TemplatePins = make(map[string]string)
		}
		digest := a.pin()
		if old, ok := s.db.TemplatePins[a.key()]; ok && old != digest {
			return errors.New("template environment changed, approve it under a new version")
		}
		s.db.TemplatePins[a.key()] = digest
	}
	return nil
}

// CheckTemplates is the read-only catalog and image portion of -check.
func CheckTemplates(ctx context.Context, cfg Config, backend Backend) error {
	items, err := loadTemplates(cfg)
	if err != nil {
		return err
	}
	b, ok := backend.(templateBackend)
	if !ok && len(items) > 0 {
		return errors.New("managed templates unavailable on this backend")
	}
	for _, a := range items {
		if !a.available(cfg) {
			continue
		}
		if err := b.CheckTemplate(ctx, a.Template); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) featuresFor(p principal) []string {
	features := s.features()
	if !p.admin() {
		features = append(features, "device-check")
	}
	if !s.cfg.DisableFileRevisions {
		features = append(features, "file-revisions")
	}
	visible := false
	for _, a := range s.templates {
		if a.available(s.cfg) && (p.scope == "" || slices.Contains(a.VolumeIDs, p.scope)) {
			visible = true
			if a.Fetch != nil {
				return append(features, "templates", "template-fetch")
			}
		}
	}
	if visible {
		features = append(features, "templates")
	}
	return features
}

func (s *Server) listTemplates(p principal) reply {
	var items []map[string]any
	for _, a := range s.templates {
		if !a.available(s.cfg) {
			continue
		}
		ids := a.VolumeIDs
		if p.scope != "" {
			if !slices.Contains(ids, p.scope) {
				continue
			}
			ids = []string{p.scope}
		}
		item := map[string]any{
			"id": a.ID, "name": a.Name, "version": a.Version, "volumeIds": ids,
			"workdir": a.Workdir, "lockFile": runner.LockFile, "lockSHA256": a.LockSHA256,
			"image": a.Image, "architecture": a.Architecture, "packageManager": a.PackageManager,
			"excluded": runner.Excluded(), "tempMB": a.TempMB, "artifacts": append([]string{}, a.Artifacts...),
		}
		if a.Fetch != nil {
			item["inputSHA256"], item["inputBytes"] = a.Fetch.SHA256, a.Fetch.Bytes
		}
		items = append(items, item)
	}
	if len(items) == 0 {
		return missing
	}
	return success(map[string]any{"items": items})
}

type templateIntent struct {
	approval *approval
	launch   launch
}

// Decode only a closed list of scalar fields. Disallow duplicate fields,
// alternate spellings and nulls so fingerprinting and execution cannot
// disagree on the effective request.
func (s *Server) templateIntent(body []byte) (*templateIntent, reply) {
	if len(s.templates) == 0 {
		return nil, missing
	}
	run := &templateIntent{launch: s.defaultLaunch()}
	var id, version, digest string
	fields := map[string]any{
		"inputSHA256": &digest, "templateId": &id, "version": &version, "volumeId": &run.launch.VolumeID,
		"cpus": &run.launch.CPUs, "memoryMB": &run.launch.Memory, "timeoutSeconds": &run.launch.Timeout,
	}
	d := json.NewDecoder(bytes.NewReader(body))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return nil, invalid
	}
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return nil, invalid
		}
		name, ok := key.(string)
		var value json.RawMessage
		if !ok || fields[name] == nil || d.Decode(&value) != nil || string(value) == "null" || json.Unmarshal(value, fields[name]) != nil {
			return nil, invalid
		}
		delete(fields, name)
	}
	if _, err := d.Token(); err != nil || id == "" || version == "" || run.launch.VolumeID == "" {
		return nil, invalid
	}
	for i := range s.templates {
		a := &s.templates[i]
		if a.ID == id && a.Version == version && slices.Contains(a.VolumeIDs, run.launch.VolumeID) {
			if !a.available(s.cfg) {
				return nil, missing
			}
			if a.Fetch == nil && fields["inputSHA256"] == nil || a.Fetch != nil && digest != a.Fetch.SHA256 {
				return nil, invalid
			}
			run.approval = a
			return run, reply{}
		}
	}
	return nil, missing
}

// Called before admission. mutate checks authority and the receipt again
// after this slow probe, before granting access to the source volume.
func (s *Server) probeTemplate(q *request) {
	s.mu.Unlock()
	defer s.mu.Lock()
	ctx, cancel := context.WithTimeout(s.ctx, 3*time.Second)
	defer cancel()
	a := q.template.approval
	q.runnerReady = (a.Fetch == nil || s.inputApproved(a)) && s.backend.(templateBackend).CheckTemplate(ctx, q.template.approval.Template) == nil
}

// Check the source only after recording the pending intent. A simultaneous
// retry sees the same operation, never a separate rejection for a busy volume.
// effect returns with mu held through the transition from idle to busy.
func (s *Server) checkTemplateSource(q request) reply {
	if !q.runnerReady {
		return fail(503, "template_unavailable", "Verify the approved local image and preheated dependencies")
	}
	a := q.template.approval
	id := q.template.launch.VolumeID
	err := s.effect([]string{id}, func() error {
		return s.store.CheckSource(s.ctx, id, a.Workdir, runner.LockFile, a.LockSHA256, runner.Excluded())
	})
	if s.fault != nil || s.ctx.Err() != nil {
		return storageFault
	}
	if !q.admin() {
		d := s.db.Credentials[q.id]
		if d == nil || d.Revoked || d.VolumeID != q.scope || !now().Before(d.ExpiresAt) {
			return unauthorized
		}
	}
	if err != nil {
		return fail(409, "template_mismatch", "Check the approved lockfile, volume limits and excluded directories")
	}
	return reply{}
}

func (s *Server) approvedJob(j Job) *approval {
	for i := range s.templates {
		a := &s.templates[i]
		if j.TemplateID == a.ID && j.TemplateVersion == a.Version && j.Image == a.Image && slices.Contains(a.VolumeIDs, j.VolumeID) {
			return a
		}
	}
	return nil
}

func (s *Server) runTemplate(ctx context.Context, j Job, spec runner.Spec) (runner.Result, error) {
	t := s.approvedJob(j)
	if t == nil {
		return runner.Result{ExitCode: -1}, invalidCatalog
	}
	scratch := jobScratch(j)
	if err := s.store.Create(scratch); err != nil {
		return runner.Result{ExitCode: -1}, err
	}
	if t.Fetch != nil {
		if err := s.stageInput(ctx, j, t); err != nil {
			return runner.Result{ExitCode: -1}, err
		}
	}
	spec.Workspace = filepath.Join(spec.Workspace, t.Workdir)
	return s.backend.(templateBackend).RunTemplate(ctx, spec, t.Template, s.store.Path(scratch))
}
