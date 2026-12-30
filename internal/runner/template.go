// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"errors"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Template is an operator approval. Neither a host path nor arbitrary
// Docker options are part of the on-disk catalog or the HTTP request.
type Template struct {
	TrustDomain    string   `json:"-"`
	ProjectID      string   `json:"projectId"`
	Image          string   `json:"image"`
	Architecture   string   `json:"architecture"`
	PackageManager string   `json:"packageManager"`
	LockSHA256     string   `json:"lockSHA256"`
	Workdir        string   `json:"workdir"`
	TempMB         int      `json:"tempMB"`
	Command        []string `json:"command"`
	Artifacts      []string `json:"artifacts"`
}

const LockFile = "pnpm-lock.yaml"

var (
	scopeName    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	templatePath = regexp.MustCompile(`^[a-zA-Z0-9_./-]+$`)
	pnpmVersion  = regexp.MustCompile(`^pnpm@[0-9]+\.[0-9]+\.[0-9]+$`)
	lockDigest   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// These directories have separate mounts even inside the disposable build.
// A workspace or an artifact path may never overlap them.
func Excluded() []string { return []string{"node_modules", ".pnpm-store", ".cache"} }

func validTemplatePath(name string) bool {
	if name == "." || !fs.ValidPath(name) || len(name) > 1024 || !templatePath.MatchString(name) || strings.Count(name, "/") >= 32 {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if len(part) > 255 || slices.Contains(Excluded(), part) {
			return false
		}
	}
	return true
}

func (t Template) Validate() error {
	if !scopeName.MatchString(t.TrustDomain) || !scopeName.MatchString(t.ProjectID) ||
		!imageID.MatchString(t.Image) || t.Architecture != "amd64" && t.Architecture != "arm64" ||
		!pnpmVersion.MatchString(t.PackageManager) || !lockDigest.MatchString(t.LockSHA256) ||
		t.Workdir != "." && !validTemplatePath(t.Workdir) || t.TempMB < 8 || t.TempMB > 1024 ||
		len(t.Command) > 256 || len(t.Artifacts) > 32 {
		return errors.New("invalid managed template environment or limits")
	}
	if err := validateCommand(t.Command); err != nil {
		return err
	}
	for i, name := range t.Artifacts {
		if !validTemplatePath(name) || path.Base(name) == LockFile || path.Base(name) == "package.json" || len(path.Join(t.Workdir, name)) > 4095 {
			return errors.New("invalid template artifact path")
		}
		for _, prior := range t.Artifacts[:i] {
			if name == prior || strings.HasPrefix(name, prior+"/") || strings.HasPrefix(prior, name+"/") {
				return errors.New("overlapping template artifacts")
			}
		}
	}
	return nil
}

// The image ID covers all image bytes, including the preheated store. Never
// let a mutable tag, a different project, or an unverified architecture serve
// as a source for this job. Writable caches are never shared between runs.
func (t Template) matchesImage(id, arch string, labels map[string]string) bool {
	const prefix = "dev.ramulus.sandbox."
	return id == t.Image && arch == t.Architecture &&
		labels[prefix+"trust-domain"] == t.TrustDomain && labels[prefix+"project"] == t.ProjectID &&
		labels[prefix+"package-manager"] == t.PackageManager && labels[prefix+"lock-sha256"] == t.LockSHA256
}

func (d Docker) CheckTemplate(ctx context.Context, t Template) error {
	if err := t.Validate(); err != nil {
		return err
	}
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	_, err = c.checkLocalImage(ctx, t.Image, &t)
	return err
}

type templateRun struct {
	profile Template
	output  string
}

// Keep the guest program constant. All approved arguments are passed as
// positional parameters, never evaluated as shell source. Each artifact
// is copied only after a successful build. The server validates the entire
// private output tree after the container has been removed.
const offlineBuild = `set -efu
sourceDir=$1
seed=$2
out=$3
version=$4
artifacts=$5
shift 5
if [ -f "$out/.sandbox-input" ]; then
    mv "$out/.sandbox-input" /tmp/ramulus-input
fi
cp -R "$sourceDir"/. .
[ "$(pnpm --version)" = "$version" ] || { echo 'Preload the approved pnpm version' >&2; exit 78; }
for file in $artifacts; do rm -f "./$file"; done
cp -R "$seed"/. .pnpm-store/ || { echo 'Preload the approved offline store' >&2; exit 78; }
pnpm install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --verify-store-integrity --package-import-method=copy --store-dir .pnpm-store --modules-dir node_modules --virtual-store-dir node_modules/.pnpm || {
    echo 'Check the lockfile and preheat the offline store for this image' >&2
    exit 78
}
"$@"
for file in $artifacts; do
    [ -f "./$file" ] && [ ! -L "./$file" ] || { echo 'Expected a regular build artifact' >&2; exit 74; }
    mkdir -p "$out/$(dirname "./$file")"
    cp -P "./$file" "$out/$file"
done`

func (r *templateRun) argv() []string {
	args := []string{"/bin/sh", "-c", offlineBuild, "sandbox-template", "/source", "/opt/ramulus/pnpm-store", "/output",
		strings.TrimPrefix(r.profile.PackageManager, "pnpm@"), strings.Join(r.profile.Artifacts, " ")}
	return append(args, r.profile.Command...)
}

// RunTemplate is separate from Run so a backend cannot silently ignore
// isolation requirements and start a plain workspace job.
func (d Docker) RunTemplate(ctx context.Context, s Spec, t Template, output string) (Result, error) {
	failure := Result{ExitCode: -1}
	if err := t.Validate(); err != nil {
		return failure, err
	}
	if t.Image != s.Image || len(s.Command) != 0 || s.Network != "none" {
		return failure, errors.New("template spec does not match approval")
	}
	output = workspacePath(output)
	if err := validateWorkspace(ctx, output); err != nil {
		return failure, err
	}
	source := workspacePath(s.Workspace)
	for _, pair := range [][2]string{{source, output}, {output, source}} {
		if rel, err := filepath.Rel(pair[0], pair[1]); err != nil || filepath.IsLocal(rel) {
			return failure, errors.New("template source and output must be disjoint")
		}
	}
	s.template = &templateRun{profile: t, output: output}
	s.Command = s.template.argv()
	return d.Run(ctx, s)
}

const tmpOptions = "rw,noexec,nosuid,nodev,size=16m,mode=1777"

func (r *templateRun) tmpfs() map[string]string {
	opts := "rw,nosuid,nodev,size=" + strconv.Itoa(r.profile.TempMB) + "m,mode=1777"
	return map[string]string{
		"/tmp": tmpOptions, workdir: opts, workdir + "/node_modules": opts,
		workdir + "/.pnpm-store": opts + ",noexec", workdir + "/.cache": opts + ",noexec",
	}
}

func (r *templateRun) mountArgs(source string) []string {
	args := []string{
		"--mount", "type=bind,source=" + source + ",target=/source,readonly,bind-recursive=disabled",
		"--mount", "type=bind,source=" + r.output + ",target=/output,bind-recursive=disabled",
		"--env", "CI=true", "--env", "COREPACK_ENABLE_NETWORK=0", "--env", "COREPACK_ENABLE_PROJECT_SPEC=0",
		"--env", "npm_config_manage_package_manager_versions=false",
		"--env", "npm_config_offline=true", "--env", "XDG_CACHE_HOME=" + workdir + "/.cache",
	}
	mounts := r.tmpfs()
	for _, dest := range []string{"/tmp", workdir, workdir + "/node_modules", workdir + "/.pnpm-store", workdir + "/.cache"} {
		args = append(args, "--tmpfs", dest+":"+mounts[dest])
	}
	return args
}
