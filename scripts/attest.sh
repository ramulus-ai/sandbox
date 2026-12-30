#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run a separately trusted copy. No code from the candidate is executed.
set -euo pipefail
umask 077
unset CDPATH GOOS GOARCH
usage='Usage: scripts/attest.sh ACTION DIR CANDIDATE REVISION linux/{amd64,arm64} IMAGE_SHA256 [ARGS]
   or: scripts/attest.sh node-ACTION DIR CANDIDATE REVISION linux/{amd64,arm64} SOURCE_SHA256 [ARGS]
   or: scripts/attest.sh team-ACTION DIR CANDIDATE REVISION {linux,darwin}/{amd64,arm64} SOURCE_SHA256 [ARGS]
  prepare
  sign    PUBLIC_PEM PRIVATE_PEM APPROVED_PROVENANCE_SHA256
  verify  PUBLIC_PEM
  unpack  PUBLIC_PEM NEW_DIRECTORY'
action=${1:-}
case "$action" in node-*|team-*) action=${action#*-} ;; esac
case "$action:$#" in
    prepare:6|sign:9|verify:7|unpack:8) ;;
    *) printf '%s\n' "$usage" >&2; exit 2 ;;
esac
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/sandbox-attest.XXXXXXXX")
trap 'rm -r -- "$work"' EXIT
trap 'exit 130' INT TERM HUP
# Use the local Go standard library for bounded archive inspection, Go build
# information and JSON. This script also works outside a Sandbox checkout.
export GOENV=off GOWORK=off GOTOOLCHAIN=local GOFLAGS= CGO_ENABLED=0
export GOPROXY=off GOSUMDB=off GOVCS='*:off' GO111MODULE=off
cat >"$work/main.go" <<'GO'
package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"debug/buildinfo"
	"debug/elf"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const (
	module     = "github.com/ramulus-ai/sandbox"
	statement  = "provenance.json"
	signature  = "provenance.sig"
	inventory  = "sbom.json"
	source     = "source.tar.gz"
	bundle     = "bundle.tar.gz"
	nodeBundle = "node.tar.gz"
	teamBundle = "team.tar.gz"
	offline    = "offline.tar.gz"
	leaf       = "apps/web/public/leaf.svg"
)

type hashes = map[string]string
type object = map[string]any
type identity struct {
	Candidate string `json:"candidate"`
	Revision  string `json:"revision"`
	Platform  string `json:"platform"`
	Image     string `json:"imageSha256,omitempty"`
	Source    string `json:"sourceSha256,omitempty"`
}

type provenance struct {
	identity
	Format       string `json:"format"`
	Toolchain    string `json:"toolchain"`
	Files        hashes `json:"files"`
	Dependencies hashes `json:"dependencies"`
}

func check(ok bool, message string, args ...any) {
	if !ok {
		panic(fmt.Errorf(message, args...))
	}
}
func must[T any](result T, err error) T {
	if err != nil {
		panic(err)
	}
	return result
}
func done(err error) {
	if err != nil {
		panic(err)
	}
}
func digest(b []byte) string          { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func encode(v any) []byte             { return append(must(json.MarshalIndent(v, "", "  ")), '\n') }
func match(pattern, text string) bool { return must(regexp.MatchString(pattern, text)) }

func main() {
	defer func() {
		if err := recover(); err != nil {
			fmt.Fprintln(os.Stderr, "Sandbox release check failed:", err)
			os.Exit(1)
		}
	}()
	run()
}

func regular(file string, maxBytes int64) *os.File {
	info := must(os.Lstat(file))
	check(info.Mode().IsRegular() && info.Size() > 0 && info.Size() <= maxBytes, "invalid file %s", filepath.Base(file))
	f := must(os.Open(file))
	check(os.SameFile(info, must(f.Stat())), "input changed while opening")
	return f
}

func read(file string, limit int64) []byte {
	f := regular(file, limit)
	defer f.Close()
	b := must(io.ReadAll(io.LimitReader(f, limit+1)))
	check(int64(len(b)) <= limit, "input too large")
	return b
}

func writeNew(name string, data []byte) {
	f := must(os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600))
	must(f.Write(data))
	done(f.Close())
}

// Hash a private copy. All subsequent reads use those same bytes, including
// extraction. Replacing a package after authentication cannot swap its contents.
func snapshot(file, copyTo string) string {
	const limit = 1 << 30
	f := regular(file, limit)
	defer f.Close()
	out := must(os.OpenFile(copyTo, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600))
	h := sha256.New()
	n := must(io.Copy(io.MultiWriter(h, out), io.LimitReader(f, limit+1)))
	done(out.Close())
	check(n > 0 && n <= limit, "invalid archive size")
	return hex.EncodeToString(h.Sum(nil))
}

func keyPath(name, packet, repo string) string {
	full := must(filepath.Abs(name))
	check(must(os.Lstat(full)).Mode().IsRegular(), "expected external regular key file")
	full = must(filepath.EvalSymlinks(full))
	for _, dir := range []string{packet, repo} {
		check(!filepath.IsLocal(must(filepath.Rel(dir, full))), "keep keys outside the release and source tree")
	}
	return full
}

// The private key stays with the system OpenSSL tool. Never copy it into the
// work area or accept it as part of the packet. Pin the verification key too.
func authenticate(work, public string, data, sig []byte) {
	pub := read(public, 64<<10)
	block, rest := pem.Decode(pub)
	check(block != nil && block.Type == "PUBLIC KEY" && len(bytes.TrimSpace(rest)) == 0, "expected PKIX public key")
	key, ok := must(x509.ParsePKIXPublicKey(block.Bytes)).(*rsa.PublicKey)
	check(ok && key.N.BitLen() >= 3072 && len(sig) == key.Size(), "expected RSA-3072 or stronger and exact signature length")
	pubFile, sigFile := filepath.Join(work, "public.pem"), filepath.Join(work, signature)
	writeNew(pubFile, pub)
	writeNew(sigFile, sig)
	cmd := exec.Command("openssl", "dgst", "-sha256", "-verify", pubFile, "-signature", sigFile)
	cmd.Stdin = bytes.NewReader(data)
	check(cmd.Run() == nil, "signature rejected")
}

func run() {
	args := os.Args[1:]
	repo, action, dir := args[0], args[1], args[2]
	action, node := strings.CutPrefix(action, "node-")
	action, team := strings.CutPrefix(action, "team-")
	id := identity{Candidate: args[3], Revision: args[4], Platform: args[5]}
	artifacts := []string{bundle, source, offline}
	inspectPacket := inspect
	if node {
		id.Source = args[6]
		artifacts = []string{nodeBundle}
		inspectPacket = inspectNode
	} else if team {
		id.Source = args[6]
		artifacts = []string{teamBundle, offline}
	} else {
		id.Image = args[6]
	}
	check(match(`^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,95}$`, id.Candidate) &&
		match(`^([a-f0-9]{40}|[a-f0-9]{64})$`, id.Revision) &&
		(id.Platform == "linux/amd64" || id.Platform == "linux/arm64" || team && (id.Platform == "darwin/amd64" || id.Platform == "darwin/arm64")) &&
		match(`^[a-f0-9]{64}$`, args[6]), "invalid candidate, revision, target or digest")
	check(must(os.Lstat(dir)).IsDir(), "expected a packet directory")
	dir = must(filepath.EvalSymlinks(must(filepath.Abs(dir))))
	work := filepath.Dir(must(os.Executable()))
	input := func(name string) string { return filepath.Join(dir, name) }
	local := func(name string) string { return filepath.Join(work, name) }
	expected := slices.Clone(artifacts)
	verifying := action == "verify" || action == "unpack"
	if action != "prepare" {
		expected = append(expected, statement, inventory)
	}
	if verifying {
		expected = append(expected, signature)
	}
	entries := must(os.ReadDir(dir))
	check(len(entries) == len(expected), "missing or extra packet entries")
	for _, entry := range entries {
		check(entry.Type().IsRegular() && slices.Contains(expected, entry.Name()), "unexpected packet entry")
	}
	var data, sbom, sig []byte
	var signed provenance
	var public string
	if action != "prepare" {
		public = keyPath(args[7], dir, repo)
		data = read(input(statement), 64<<10)
		if verifying {
			sig = read(input(signature), 8192)
			authenticate(work, public, data, sig)
		} else {
			check(digest(data) == args[9], "provenance does not match independent approval")
		}
		done(json.Unmarshal(data, &signed))
		check(signed.identity == id, "candidate, revision, target or expected digest mismatch")
		sbom = read(input(inventory), 16<<20)
		check(digest(sbom) == signed.Files[inventory], "wrong digest for %s", inventory)
	}
	files := hashes{}
	for _, name := range artifacts {
		files[name] = snapshot(input(name), local(name))
		if action != "prepare" {
			check(files[name] == signed.Files[name], "wrong digest for %s", name)
		}
	}
	// Only now inspect archive members. Never run bundled scripts or tools.
	computed, report := inspectPacket(work, id, files)
	if action == "prepare" {
		writeNew(input(inventory), report)
		writeNew(input(statement), computed)
		fmt.Printf("Prepared %s %s. Review %s SHA-256 %s\n", id.Candidate, id.Platform, statement, digest(computed))
		return
	}
	check(bytes.Equal(sbom, report), "SBOM disagrees with artifacts")
	check(bytes.Equal(data, computed), "incomplete or inconsistent provenance")
	if action == "sign" {
		private := keyPath(args[8], dir, repo)
		cmd := exec.Command("openssl", "dgst", "-sha256", "-sign", private)
		cmd.Stdin, cmd.Stderr = bytes.NewReader(data), os.Stderr
		sig = must(cmd.Output())
		authenticate(work, public, data, sig)
		writeNew(input(signature), sig)
	}
	if action == "unpack" {
		out := must(filepath.Abs(args[8]))
		parent := must(filepath.EvalSymlinks(filepath.Dir(out)))
		check(!filepath.IsLocal(must(filepath.Rel(dir, parent))), "choose a destination outside the packet")
		unpack(work, filepath.Join(parent, filepath.Base(out)), artifacts[0], files[offline])
	}
	if node || team {
		fmt.Printf("Verified %s %s %s source %s %s %s\n", id.Candidate, id.Revision, id.Platform, id.Source, artifacts[0], files[artifacts[0]])
		return
	}
	fmt.Printf("Verified %s %s %s image %s bundle %s\n", id.Candidate, id.Revision, id.Platform, id.Image, files[bundle])
}

// One gzip stream, one tar and one named root. Only team packages may
// declare links. Check those as data against the complete pnpm graph.
func walk(file, top string, links hashes, visit func(string, bool, io.Reader)) {
	f := must(os.Open(file))
	defer f.Close()
	buf := bufio.NewReader(f)
	gz := must(gzip.NewReader(buf))
	defer gz.Close()
	gz.Multistream(false)
	limited := &io.LimitedReader{R: gz, N: 2 << 30}
	tr := tar.NewReader(limited)
	seen := map[string]bool{}
	var expanded int64
	sensitive := regexp.MustCompile(`(?i)(^|/)(\.git|\.npmrc|\.env(\.[^/]*)?|id_rsa|[^/]+\.(key|pem|token))(/|$)`)
	safe := regexp.MustCompile(`^[A-Za-z0-9._+@/-]+$`)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		done(err)
		dir := h.Typeflag == tar.TypeDir
		name := h.Name
		if dir {
			name = strings.TrimSuffix(name, "/")
		}
		link := top == "team" && h.Typeflag == tar.TypeSymlink
		expanded += h.Size
		check(h.Size >= 0 && expanded <= 2<<30 && !sensitive.MatchString(name) &&
			(top == "team" || !strings.Contains("/"+name+"/", "/node_modules/")) &&
			len(seen) < 50000 && len(name) <= 512 && !seen[name] && safe.MatchString(name) &&
			fs.ValidPath(name) && (dir && name == top || strings.HasPrefix(name, top+"/")) &&
			((dir || h.Typeflag == tar.TypeReg) && h.Linkname == "" || link && h.Size == 0 && len(h.Linkname) <= 512 && safe.MatchString(h.Linkname)) &&
			h.Mode&07000 == 0 && h.Size <= 512<<20, "unsafe or duplicate archive entry in %s", filepath.Base(file))
		seen[name] = true
		if link {
			links[strings.TrimPrefix(name, top+"/")] = h.Linkname
			continue
		}
		if dir {
			check(top != "node" || slices.Contains([]string{"node", "node/LICENSES", "node/dedicated", "node/storage"}, name), "unexpected node directory")
			continue
		}
		visit(strings.TrimPrefix(name, top+"/"), h.Mode&0111 != 0, tr)
	}
	padding := must(io.ReadAll(io.LimitReader(limited, (1<<20)+1)))
	check(limited.N > 0 && len(padding) <= 1<<20 && len(bytes.Trim(padding, "\x00")) == 0, "invalid archive padding or size")
	_, err := buf.ReadByte()
	check(err == io.EOF, "unexpected data after gzip stream")
}

type archive struct {
	sums       hashes
	executable map[string]bool
	contents   map[string][]byte
	links      hashes
}

func scan(work, file, top string, retain ...string) archive {
	a := archive{hashes{}, map[string]bool{}, map[string][]byte{}, hashes{}}
	total := 0
	walk(filepath.Join(work, file), top, a.links, func(name string, x bool, r io.Reader) {
		if top == "team" && name == "node" {
			header := make([]byte, 20)
			must(io.ReadFull(r, header))
			a.contents[name] = header
			r = io.MultiReader(bytes.NewReader(header), r)
		}
		if slices.Contains(retain, name) || file == offline && strings.HasPrefix(name, "store/v10/index/") {
			b := must(io.ReadAll(io.LimitReader(r, 64<<20+1)))
			total += len(b)
			check(len(b) > 0 && len(b) <= 64<<20 && total <= 192<<20, "invalid size for %s", name)
			a.contents[name] = b
			a.sums[name] = digest(b)
		} else {
			h := sha256.New()
			must(io.Copy(h, r))
			a.sums[name] = hex.EncodeToString(h.Sum(nil))
		}
		a.executable[name] = x
	})
	for _, name := range retain {
		check(a.contents[name] != nil, "missing %s in %s", name, file)
	}
	return a
}

func unpack(work, out, filename, sum string) {
	done(os.Mkdir(out, 0700))
	complete := false
	defer func() {
		if !complete {
			os.RemoveAll(out)
		}
	}()
	root := must(os.OpenRoot(out))
	defer root.Close()
	top := "sandbox"
	if filename == nodeBundle {
		top = "node"
	} else if filename == teamBundle {
		top = "team"
	}
	links := hashes{}
	walk(filepath.Join(work, filename), top, links, func(name string, x bool, r io.Reader) {
		name = path.Join(top, name)
		done(root.MkdirAll(path.Dir(name), 0700))
		mode := fs.FileMode(0600)
		if x {
			mode = 0700
		}
		f := must(root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode))
		must(io.Copy(f, r))
		done(f.Close())
	})
	// All links were checked against the signed graph. Create them last so
	// that file extraction never traverses a link.
	for name, target := range links {
		name = path.Join(top, name)
		done(root.MkdirAll(path.Dir(name), 0700))
		done(root.Symlink(target, name))
	}
	if filename == nodeBundle {
		complete = true
		return
	}
	writeNew(filepath.Join(out, offline+".sha256"), []byte(sum+"  "+offline+"\n"))
	for _, name := range []string{source, offline} {
		f := must(os.Open(filepath.Join(work, name)))
		dst := must(root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600))
		must(io.Copy(dst, f))
		done(dst.Close())
		done(f.Close())
	}
	complete = true
}

func inspectProgram(bin archive, file, command, tags, target, version string) string {
	info := must(buildinfo.Read(bytes.NewReader(bin.contents[file])))
	settings := hashes{}
	for _, s := range info.Settings {
		settings[s.Key] = s.Value
	}
	check(bin.executable[file] && info.Path == module+"/cmd/"+command &&
		info.Main.Path == module && len(info.Deps) == 0 && settings["CGO_ENABLED"] == "0" &&
		settings["-trimpath"] == "true" && settings["-tags"] == tags && settings["-buildmode"] == "exe" &&
		settings["GOOS"]+"/"+settings["GOARCH"] == target &&
		match(`^go1\.[0-9]+\.[0-9]+$`, info.GoVersion) && (version == "" || version == info.GoVersion),
		"unrecognized command, tags, platform, dependency or toolchain for %s", file)
	exe := must(elf.NewFile(bytes.NewReader(bin.contents[file])))
	defer exe.Close()
	check(exe.Class == elf.ELFCLASS64 && exe.Data == elf.ELFDATA2LSB &&
		(target == "linux/amd64" && exe.Machine == elf.EM_X86_64 || target == "linux/arm64" && exe.Machine == elf.EM_AARCH64),
		"unexpected executable architecture for %s", file)
	return info.GoVersion
}

func binaries(bin, src archive, id identity, files hashes) string {
	var version, sums string
	for _, name := range []string{"sandbox", "sandboxd"} {
		file := "bin/" + name
		version = inspectProgram(bin, file, name, "", id.Platform, version)
		files[name] = bin.sums[file]
		sums += files[name] + "  " + name + "\n"
	}
	check(string(bin.contents["bin/SHA256SUMS"]) == sums, "binary checksums disagree")
	for _, f := range []string{"bin/sandbox", "bin/sandboxd", "bin/SHA256SUMS"} {
		delete(bin.sums, f)
		delete(bin.executable, f)
	}
	check(maps.Equal(src.sums, bin.sums) && maps.Equal(src.executable, bin.executable), "bundle and source trees differ")
	return version
}

// Node packets are independent of the standalone bundle and the web developer
// kit. The operator pins the digest of the exact embedded source distribution.
func inspectNode(work string, id identity, files hashes) ([]byte, []byte) {
	roles := []struct{ file, tags string }{
		{"dedicated/sandbox-node", ""},
		{"storage/sandbox-node", "sandbox_storage"},
		{"storage/sandbox-store", ""},
	}
	keep := []string{source, "SHA256SUMS"}
	for _, role := range roles {
		keep = append(keep, role.file)
	}
	node := scan(work, nodeBundle, "node", keep...)
	check(node.sums[source] == id.Source && !node.executable[source] && !node.executable["SHA256SUMS"],
		"wrong node source or metadata permissions")
	writeNew(filepath.Join(work, source), node.contents[source])
	src := inspectSource(work)
	for _, name := range []string{"scripts/build-node.sh", "scripts/lib.sh", "cmd/sandbox-node/main.go",
		"cmd/sandbox-node/dedicated.go", "cmd/sandbox-node/no_storage.go", "cmd/sandbox-node/storage.go",
		"cmd/sandbox-store/main.go", "internal/node/agent.go", "internal/nodestore/store.go"} {
		check(src.sums[name] != "" && src.sums[name] != digest(nil), "incomplete node source at %s", name)
	}

	deps := hashes{"goModSha256": src.sums["go.mod"], "buildNodeSha256": src.sums["scripts/build-node.sh"],
		"buildLibrarySha256": src.sums["scripts/lib.sh"]}
	expected := len(keep)
	for name, sum := range src.sums {
		if name == "LICENSE" || name == "THIRD_PARTY_NOTICES.md" || strings.HasPrefix(name, "LICENSES/") {
			check(node.sums[name] == sum && !node.executable[name], "missing or inconsistent node notice %s", name)
			deps[name] = sum
			expected++
		}
	}
	check(len(node.sums) == expected, "unexpected node payload")

	var toolchain, sums string
	hash := func(value string) []hashes { return []hashes{{"alg": "SHA-256", "content": value}} }
	var programs []string
	var components, links []object
	for _, role := range roles {
		name := role.file
		toolchain = inspectProgram(node, name, path.Base(name), role.tags, id.Platform, toolchain)
		files[name] = node.sums[name]
		sums += files[name] + "  " + name + "\n"
		programs = append(programs, name)
		components = append(components, object{
			"type": "application", "bom-ref": name, "name": name, "scope": "required",
			"version": id.Candidate, "hashes": hash(files[name]),
			"licenses": []hashes{{"expression": "AGPL-3.0-only"}},
			"properties": []hashes{{"name": "sandbox:command", "value": module + "/cmd/" + path.Base(name)},
				{"name": "sandbox:build-tags", "value": role.tags}},
		})
		links = append(links, object{"ref": name, "dependsOn": []string{"go-runtime"}})
	}
	sums += id.Source + "  " + source + "\n"
	check(string(node.contents["SHA256SUMS"]) == sums, "node checksums disagree")
	files[source] = id.Source
	files["SHA256SUMS"] = node.sums["SHA256SUMS"]
	components = append(components, object{
		"type": "library", "bom-ref": "go-runtime", "name": "Go runtime and standard library",
		"scope": "required", "version": toolchain, "licenses": []hashes{{"expression": "BSD-3-Clause"}},
	})
	links = append(links, object{"ref": "go-runtime", "dependsOn": []string{}},
		object{"ref": "node-bundle", "dependsOn": programs})
	report := encode(object{
		"bomFormat": "CycloneDX", "specVersion": "1.6", "version": 1,
		"metadata": object{
			"component": object{"type": "application", "bom-ref": "node-bundle", "name": "Ramulus Sandbox Node",
				"version": id.Candidate, "hashes": hash(files[nodeBundle])},
			"properties": []hashes{{"name": "sandbox:target", "value": id.Platform},
				{"name": "sandbox:revision", "value": id.Revision}, {"name": "sandbox:source-sha256", "value": id.Source}},
		},
		"components": components, "dependencies": links,
	})
	files[inventory] = digest(report)
	return encode(provenance{id, "ramulus-sandbox-node-v1", toolchain, files, deps}), report
}

// A team release includes a prebuilt runtime and its matching developer kit.
// Inspect the host executable header as data. Never invoke the packaged Node.
func checkTeam(team, src, kit archive, products hashes, id identity, m webKit, files hashes) {
	header := team.contents["node"]
	check(len(header) == 20, "missing Node executable")
	order := binary.LittleEndian
	host := ""
	switch {
	case string(header[:6]) == "\x7fELF\x02\x01":
		host = map[uint16]string{62: "linux/amd64", 183: "linux/arm64"}[order.Uint16(header[18:])]
	case order.Uint32(header) == 0xfeedfacf:
		host = map[uint32]string{0x1000007: "darwin/amd64", 0x100000c: "darwin/arm64"}[order.Uint32(header[4:])]
	}
	check(host == id.Platform && strings.NewReplacer("/", "-", "amd64", "x64").Replace(host) == m.Platform,
		"Node executable and developer kit must both match the requested platform")

	const lock = "node_modules/.pnpm/lock.yaml"
	_, body, found := strings.Cut(string(src.contents["scripts/offline-web.sh"]), "cat >control <<'LAUNCHER'\n")
	launcher, _, end := strings.Cut(body, "\nLAUNCHER\n")
	check(found && end && launcher != "" && team.sums[lock] != "" && team.sums[lock] != digest(nil), "missing team launcher or installation lock")
	expected := hashes{source: id.Source, "control": digest([]byte(launcher + "\n")), lock: team.sums[lock]}
	for _, name := range []string{"node", "node-LICENSE", "sbom.cdx.json"} {
		expected[name] = m.Files[name]
	}
	for _, name := range []string{"LICENSE", "THIRD_PARTY_NOTICES.md", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
		"apps/control-plane/package.json", "packages/control/package.json"} {
		expected[name] = src.sums[name]
	}
	for name, sum := range src.sums {
		if strings.HasPrefix(name, "LICENSES/") || strings.HasPrefix(name, "apps/control-plane/migrations/") ||
			strings.HasPrefix(name, "packages/control/src/") {
			expected[name] = sum
		}
	}
	for name, sum := range products {
		if strings.HasPrefix(name, "internal/web/ui/") {
			expected[strings.TrimPrefix(name, "internal/web/")] = sum
		} else if strings.HasPrefix(name, "apps/control-plane/dist/") {
			expected[name] = sum
		}
	}
	const main = "apps/control-plane/dist/main.js"
	for _, name := range []string{main, "apps/control-plane/dist/operator.js", "apps/control-plane/dist/index.js", "ui/index.html"} {
		check(expected[name] != "" && expected[name] != digest(nil), "missing team output %s", name)
	}
	checkInstallation(team, src, kit, expected)
	for name, sum := range expected {
		check(sum != "" && team.sums[name] == sum && team.executable[name] == (name == "node" || name == "control"), "missing or mismatched team file %s", name)
	}
	check(len(team.sums) == len(expected), "unexpected team payload")
	for _, name := range []string{"node", "node-LICENSE", "control", main, lock} {
		files[name] = expected[name]
	}
	files["runtimeFilesSha256"] = digest(encode(team.sums))
	files["runtimeLinksSha256"] = digest(encode(team.links))
}

// The kit covers every workspace. Use the same labels to select installed
// control-plane packages and to assign a scope in each release inventory.
func packageUsage(name string, properties []struct{ Name, Value string }) []string {
	var uses []string
	for _, p := range properties {
		if p.Name == "sandbox:usage" {
			check(uses == nil, "duplicate package usage for %s", name)
			uses = strings.Split(p.Value, ", ")
		}
	}
	check(len(uses) > 0, "missing package usage for %s", name)
	for i, use := range uses {
		check(!slices.Contains(uses[:i], use), "duplicate usage label for %s", name)
		switch use {
		case "browser", "browser helper", "control-plane", "SDK and examples":
		case "build and test":
			check(len(uses) == 1, "mixed development and runtime usage for %s", name)
		default:
			check(false, "unknown package usage for %s", name)
		}
	}
	return uses
}

// Regenerate the production package tree from the kit inventory, its content
// store and the two workspace manifests. Only exact package links are allowed.
func checkInstallation(team, src, kit archive, expected hashes) {
	var bom struct {
		Components []struct {
			Ref           string `json:"bom-ref"`
			Name, Version string
			Properties    []struct{ Name, Value string }
			Hashes        []struct{ Alg, Content string }
		}
		Dependencies []struct {
			Ref       string
			DependsOn []string
		}
	}
	done(json.Unmarshal(kit.contents["sbom.cdx.json"], &bom))
	const store = "node_modules/.pnpm/"
	dirs := hashes{"@sandbox/control": "packages/control", "@sandbox/control-plane": "apps/control-plane"}
	refs, roots, links := hashes{}, hashes{}, hashes{}
	// Match the exact pinned package before an optional peer suffix.
	for _, c := range bom.Components {
		if c.Name == leaf || c.Name == "Node.js" || c.Name == "pnpm" {
			continue
		}
		if !slices.Contains(packageUsage(c.Name, c.Properties), "control-plane") {
			continue
		}
		check(len(refs) < 512, "unexpected team dependency count")
		check(match(`^(@[a-z0-9_-]+/)?[a-z0-9][a-z0-9._-]*$`, c.Name) && match(`^[0-9A-Za-z.+-]+$`, c.Version) &&
			c.Ref != "" && refs[c.Ref] == "" && dirs[c.Name] == "" && len(c.Hashes) == 1 &&
			c.Hashes[0].Alg == "SHA-512" && match(`^[0-9a-f]{128}$`, c.Hashes[0].Content), "invalid control package identity")
		key := strings.ReplaceAll(c.Name, "/", "+") + "@" + c.Version
		for name := range team.sums {
			if !strings.HasPrefix(name, store+key) {
				continue
			}
			folder, nameInPackage, _ := strings.Cut(strings.TrimPrefix(name, store), "/")
			if (folder == key || strings.HasPrefix(folder, key+"_")) && nameInPackage == "node_modules/"+c.Name+"/package.json" {
				check(dirs[c.Name] == "", "duplicate control package")
				roots[c.Name] = store + folder + "/node_modules/"
				dirs[c.Name] = roots[c.Name] + c.Name
			}
		}
		check(dirs[c.Name] != "", "missing control package %s", c.Name)
		refs[c.Ref] = c.Name
		d := c.Hashes[0].Content
		index := "store/v10/index/" + d[:2] + "/" + d[2:64] + "-" + key + ".json"
		var pkg struct {
			Name, Version string
			Files         map[string]struct {
				Integrity string
				Mode      int
			}
		}
		done(json.Unmarshal(kit.contents[index], &pkg))
		check(pkg.Name == c.Name && pkg.Version == c.Version && pkg.Files["package.json"].Integrity != "", "mismatched package index")
		for name, item := range pkg.Files {
			check(fs.ValidPath(name) && name != "." && strings.HasPrefix(item.Integrity, "sha512-"), "invalid store path or digest")
			sum := hex.EncodeToString(must(base64.StdEncoding.DecodeString(strings.TrimPrefix(item.Integrity, "sha512-"))))
			check(len(sum) == 128, "invalid file hash in package index")
			blob := "store/v10/files/" + sum[:2] + "/" + sum[2:]
			if item.Mode&0111 != 0 {
				blob += "-exec"
			}
			expected[dirs[c.Name]+"/"+name] = kit.sums[blob]
		}
	}
	check(len(refs) > 0, "unexpected team dependency count")
	link := func(parent, name string) {
		check(dirs[name] != "", "unknown production dependency")
		at := parent + name
		links[at] = must(filepath.Rel(path.Dir(at), dirs[name]))
	}
	for name := range dirs {
		link(store+"node_modules/", name)
	}
	for _, workspace := range []string{"apps/control-plane", "packages/control"} {
		var pkg struct{ Dependencies hashes }
		done(json.Unmarshal(src.contents[workspace+"/package.json"], &pkg))
		for name := range pkg.Dependencies {
			link(workspace+"/node_modules/", name)
		}
	}
	for _, edge := range bom.Dependencies {
		if name := refs[edge.Ref]; name != "" {
			for _, to := range edge.DependsOn {
				link(roots[name], refs[to])
			}
		}
	}
	check(maps.Equal(team.links, links), "missing or unsafe production dependency link")
}

type webKit struct {
	Format                     int
	Platform, Node, Pnpm, Libc string
	Inputs, Files              hashes
}

func inspectSource(work string) archive {
	src := scan(work, source, "sandbox", "go.mod", "pnpm-lock.yaml", "package.json", "apps/control-plane/package.json", "packages/control/package.json", "scripts/offline-web.sh")
	for _, name := range []string{"source.go", "cmd/sandbox/main.go", "cmd/sandboxd/main.go", "scripts/build.sh",
		"scripts/install.sh", "scripts/offline-web.sh", "scripts/third-party.mjs", "LICENSE", "CONTRIBUTING.md",
		"LICENSES/AGPL-3.0-only.txt", "LICENSES/Apache-2.0.txt", "LICENSES/Go-BSD-3-Clause.txt",
		"LICENSES/web-notices.txt", "THIRD_PARTY_NOTICES.md", "pnpm-workspace.yaml", leaf, "internal/web/ui/index.html"} {
		check(src.sums[name] != "" && src.sums[name] != digest(nil), "missing required source or license %s", name)
	}
	check(match(`^module github\.com/ramulus-ai/sandbox\n+go 1\.[0-9]+\.[0-9]+\n$`, string(src.contents["go.mod"])),
		"review changed Go module or dependencies")
	return src
}

func inspect(work string, id identity, files hashes) ([]byte, []byte) {
	var team archive
	version, format := "", "ramulus-sandbox-release-v1"
	if id.Source != "" {
		team = scan(work, teamBundle, "team", source)
		check(team.sums[source] == id.Source, "team source mismatch")
		files[source] = id.Source
		writeNew(filepath.Join(work, source), team.contents[source])
		format = "ramulus-sandbox-team-v1"
	}
	src := inspectSource(work)
	if id.Source == "" {
		bin := scan(work, bundle, "sandbox", "bin/sandbox", "bin/sandboxd", "bin/SHA256SUMS")
		version = binaries(bin, src, id, files)
	}
	kit := scan(work, offline, "offline-web", "manifest.json", "sbom.cdx.json", "outputs.json")
	var m webKit
	var pkg struct{ PackageManager string }
	done(json.Unmarshal(kit.contents["manifest.json"], &m))
	done(json.Unmarshal(src.contents["package.json"], &pkg))
	manifest := kit.sums["manifest.json"]
	delete(kit.sums, "manifest.json")
	check(m.Format == 1 && match(`^(darwin|linux)-(arm64|x64)$`, m.Platform) &&
		match(`^24\.[0-9]+\.[0-9]+$`, m.Node) && m.Pnpm == "pnpm@10.28.1" && pkg.PackageManager == m.Pnpm &&
		kit.executable["node"] && m.Files["pnpm.tgz"] == "52128de921542b1faa91c4c7dec5e88c5736ccb6006b879401e90db275ee4719" &&
		maps.Equal(kit.sums, m.Files), "incompatible or incomplete offline kit")
	for _, name := range []string{"node", "node-LICENSE", "pnpm.tgz", "pnpm-LICENSE", "tool-notices.txt", "web-notices.txt"} {
		check(m.Files[name] != "" && m.Files[name] != digest(nil), "missing kit component %s", name)
	}
	check(m.Files["web-notices.txt"] == src.sums["LICENSES/web-notices.txt"], "notice mismatch")
	for name := range m.Files {
		switch name {
		case "node", "node-LICENSE", "pnpm.tgz", "pnpm-LICENSE", "tool-notices.txt", "web-notices.txt", "sbom.cdx.json", "outputs.json":
		default:
			check(strings.HasPrefix(name, "store/v10/index/") || strings.HasPrefix(name, "store/v10/files/"), "unexpected offline kit payload")
		}
	}
	for _, name := range []string{"pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml", "scripts/offline-web.sh",
		"scripts/third-party.mjs", "THIRD_PARTY_NOTICES.md", "LICENSES/web-notices.txt", "apps/web/vite.config.ts", leaf} {
		check(m.Inputs[name] != "", "missing build input %s", name)
	}
	for name, sum := range m.Inputs {
		check(sum != "" && src.sums[name] == sum, "mismatched source input %s", name)
	}
	var products hashes
	done(json.Unmarshal(kit.contents["outputs.json"], &products))
	for name, sum := range src.sums {
		if strings.HasPrefix(name, "internal/web/ui/") {
			check(products[name] == sum, "stale asset %s", name)
		}
	}
	for name, sum := range products {
		if strings.HasPrefix(name, "internal/web/ui/") {
			check(sum != "" && src.sums[name] == sum, "missing asset %s", name)
		}
	}
	if id.Source != "" {
		checkTeam(team, src, kit, products, id, m, files)
		version = "node@" + m.Node + " " + m.Pnpm
	}
	report := releaseSBOM(kit.contents["sbom.cdx.json"], src, m, id, files, version)
	files[inventory] = digest(report)
	deps := hashes{"goModSha256": src.sums["go.mod"], "pnpmLockSha256": src.sums["pnpm-lock.yaml"],
		"manifestSha256": manifest, "kitSbomSha256": m.Files["sbom.cdx.json"], "outputsSha256": m.Files["outputs.json"],
		"developerPlatform": m.Platform, "node": m.Node, "pnpm": m.Pnpm, "noticesSha256": src.sums["THIRD_PARTY_NOTICES.md"],
		"webLicensesSha256": m.Files["web-notices.txt"], "licenseMapSha256": src.sums["LICENSE"]}
	if m.Libc != "" {
		deps["libc"] = m.Libc
	}
	return encode(provenance{id, format, version, files, deps}), report
}

func scope(required bool) string {
	if required {
		return "required"
	}
	return "excluded"
}

// Preserve the kit's CycloneDX components, attribution and dependency edges.
// Bind each registry entry to both the source lock and the selected store.
func releaseSBOM(raw []byte, src archive, kit webKit, id identity, files hashes, goVersion string) []byte {
	var bom struct {
		BomFormat, SpecVersion string
		Version                int
		Metadata               struct {
			Properties []struct{ Name, Value string }
		}
		Components []struct {
			Name, Version, Type, Scope string
			Properties                 []struct{ Name, Value string }
			Licenses                   []struct {
				Expression string
				License    struct{ ID string }
			}
			Hashes []struct{ Alg, Content string }
		}
	}
	done(json.Unmarshal(raw, &bom))
	check(bom.BomFormat == "CycloneDX" && bom.SpecVersion == "1.6" && bom.Version == 1, "invalid developer SBOM")
	properties := hashes{}
	for _, p := range bom.Metadata.Properties {
		properties[p.Name] = p.Value
	}
	check(properties["sandbox:platform"] == kit.Platform && properties["sandbox:lock-sha256"] == src.sums["pnpm-lock.yaml"], "wrong kit platform or lock")
	indexes := map[string]bool{}
	for k := range kit.Files {
		if strings.HasPrefix(k, "store/v10/index/") {
			indexes[k] = true
		}
	}
	check(len(indexes) > 0, "missing package indexes")
	pins := hashes{}
	lock := src.contents["pnpm-lock.yaml"]
	re := regexp.MustCompile(`(?m)^  '?([^' \n]+)'?:\n    resolution: \{integrity: sha512-([A-Za-z0-9+/]{86}==)\}$`)
	for _, m := range re.FindAllSubmatch(lock, -1) {
		pins[string(m[1])] = hex.EncodeToString(must(base64.StdEncoding.DecodeString(string(m[2]))))
	}
	var doc object
	done(json.Unmarshal(raw, &doc))
	components := doc["components"].([]any)
	special := hashes{"Node.js": kit.Files["node"], "pnpm": kit.Files["pnpm.tgz"], leaf: src.sums[leaf]}
	team := id.Source != ""
	for i, c := range bom.Components {
		check(c.Name != "" && len(c.Licenses) == 1 && (c.Licenses[0].Expression != "" || c.Licenses[0].License.ID != "") &&
			len(c.Hashes) == 1, "incomplete SBOM component")
		component := components[i].(object)
		h := c.Hashes[0]
		switch c.Name {
		case leaf, "Node.js", "pnpm":
			check(c.Scope == scope(c.Name == leaf), "wrong kit scope for %s", c.Name)
			check(h.Alg == "SHA-256" && h.Content != "" && h.Content == special[c.Name], "wrong tool or asset digest")
			delete(special, c.Name)
			if c.Name == leaf {
				component["version"] = id.Revision
			} else {
				check(c.Name == "Node.js" && c.Version == kit.Node || c.Name == "pnpm" && "pnpm@"+c.Version == kit.Pnpm, "wrong tool version")
				component["scope"] = scope(team && c.Name == "Node.js")
			}
		default:
			key := c.Name + "@" + c.Version
			uses := packageUsage(key, c.Properties)
			check(c.Scope == scope(uses[0] != "build and test"), "wrong kit scope for %s", key)
			component["scope"] = scope(slices.Contains(uses, "browser") || slices.Contains(uses, "browser helper") ||
				team && slices.Contains(uses, "control-plane"))
			d := h.Content
			check(c.Type == "library" && c.Version != "" && h.Alg == "SHA-512" && len(d) == 128 && d == pins[key], "unlocked SBOM component %s", key)
			index := "store/v10/index/" + d[:2] + "/" + d[2:64] + "-" + strings.ReplaceAll(key, "/", "+") + ".json"
			check(indexes[index], "SBOM and package store disagree at %s", key)
			delete(indexes, index)
		}
	}
	check(len(special) == 0 && len(indexes) == 0, "incomplete SBOM inventory")
	hash := func(d string) []hashes { return []hashes{{"alg": "SHA-256", "content": d}} }
	metadata := doc["metadata"].(object)
	if team {
		metadata["component"] = object{"name": "Ramulus Sandbox Control Plane", "type": "application", "version": id.Candidate,
			"hashes": hash(files[teamBundle]), "licenses": []hashes{{"expression": "AGPL-3.0-only"}}}
		metadata["properties"] = append(metadata["properties"].([]any),
			hashes{"name": "sandbox:target", "value": id.Platform}, hashes{"name": "sandbox:revision", "value": id.Revision},
			hashes{"name": "sandbox:source-sha256", "value": id.Source}, hashes{"name": "sandbox:offline-sha256", "value": files[offline]})
		return encode(doc)
	}
	metadata["component"] = object{"name": "Ramulus Sandbox", "type": "application", "version": id.Candidate, "hashes": hash(files[bundle])}
	metadata["properties"] = append(metadata["properties"].([]any),
		hashes{"name": "sandbox:target", "value": id.Platform},
		hashes{"name": "sandbox:revision", "value": id.Revision},
		hashes{"name": "sandbox:image-sha256", "value": id.Image},
		hashes{"name": "sandbox:source-sha256", "value": files[source]},
		hashes{"name": "sandbox:offline-sha256", "value": files[offline]})
	for _, name := range []string{"sandbox", "sandboxd", "Go runtime and standard library"} {
		component := object{"name": name, "type": "application", "scope": "required", "version": id.Candidate}
		license := "BSD-3-Clause"
		if name == "sandbox" || name == "sandboxd" {
			license = hashes{"sandbox": "Apache-2.0", "sandboxd": "AGPL-3.0-only"}[name]
			component["hashes"] = hash(files[name])
		} else {
			component["type"], component["version"] = "library", goVersion
		}
		component["licenses"] = []hashes{{"expression": license}}
		components = append(components, component)
	}
	doc["components"] = components
	return encode(doc)
}
GO
go build -trimpath -buildvcs=false -o "$work/attest" "$work/main.go"
"$work/attest" "$root" "$@"
