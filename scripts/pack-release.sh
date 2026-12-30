#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Internal helpers for bundle-node.sh and bundle-team.sh. Source lib.sh first.

prepare_release() {
    local parent dir
    require_source
    parent=$(cd -P -- "$(dirname -- "$1")" && pwd -P)
    out="$parent/${1##*/}"
    [[ ! -e "$out" && ! -L "$out" ]] || fail 'Choose a new bundle name.'
    if [[ $# == 2 ]]; then
        # Compare physical ancestors before creating the private staging directory.
        dir=$parent
        while :; do
            [[ ! $dir -ef $2 ]] || fail 'Place the bundle outside the runtime directory.'
            [[ $dir != / ]] || break
            dir=${dir%/*}
            dir=${dir:-/}
        done
    fi
    private_run "$parent"
    export TMPDIR="$work" GOTMPDIR="$work"
    unset GOOS GOARCH GOAMD64 GOARM64 TAR_OPTIONS
}

pack_release() {
    cat >"$work/pack.go" <<'GO'
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func copyFile(dst io.Writer, path string) {
	f, err := os.Open(path)
	check(err)
	_, err = io.Copy(dst, f)
	check(err)
	check(f.Close())
}

type member struct {
	file, link string
	executable bool
}

func nodeEntries() map[string]member {
	entries := map[string]member{
		"node/":                       {},
		"node/LICENSE":                {file: "sandbox/LICENSE"},
		"node/LICENSES/":              {},
		"node/SHA256SUMS":             {file: "SHA256SUMS"},
		"node/THIRD_PARTY_NOTICES.md": {file: "sandbox/THIRD_PARTY_NOTICES.md"},
		"node/dedicated/":             {},
		"node/storage/":               {},
	}
	licenses, err := os.ReadDir("sandbox/LICENSES")
	check(err)
	for _, file := range licenses {
		name := "LICENSES/" + file.Name()
		entries["node/"+name] = member{file: "sandbox/" + name}
	}

	// The checksum list has its own fixed order, independent of tar ordering.
	var sums strings.Builder
	for _, name := range []string{"dedicated/sandbox-node", "storage/sandbox-node", "storage/sandbox-store", "source.tar.gz"} {
		h := sha256.New()
		copyFile(h, name)
		fmt.Fprintf(&sums, "%x  %s\n", h.Sum(nil), name)
		entries["node/"+name] = member{file: name, executable: name != "source.tar.gz"}
	}
	check(os.WriteFile("SHA256SUMS", []byte(sums.String()), 0600))
	return entries
}

var portable = regexp.MustCompile(`^[A-Za-z0-9_+@-][A-Za-z0-9_+@.-]*$`)
var localMetadata = regexp.MustCompile(`(?i)^(__MACOSX|Thumbs\.db|desktop\.ini|id_(rsa|dsa|ecdsa|ed25519)|.*\.(key|pem|token|p12|pfx|log|tmp|bak))$`)

func safePath(path string, d fs.DirEntry) bool {
	// Only the virtual store, Vite manifest directory and shipped dependency
	// dotfiles belong here. Exclude pnpm's machine-specific installation state.
	switch path {
	case "node_modules/.pnpm", "ui/.vite":
		return d.IsDir()
	}
	if strings.HasPrefix(path, "node_modules/.pnpm/") && (d.Name() == ".jshintrc" || d.Name() == ".travis.yml") {
		return d.Type().IsRegular()
	}
	return portable.MatchString(d.Name()) && !localMetadata.MatchString(d.Name())
}

var dependency = regexp.MustCompile(`^team/(?:apps/control-plane|packages/control|node_modules/\.pnpm(?:/[^/]+)?)/node_modules/((?:@[^/]+/)?[^/]+)$`)

func validLink(entries map[string]member, name, link string) bool {
	match := dependency.FindStringSubmatch(name)
	if match == nil || filepath.IsAbs(link) {
		return false
	}
	base := filepath.Dir(name)
	target := filepath.Join(base, link)
	relative, err := filepath.Rel(base, target)
	// A real manifest in the walk proves the directory and all its parents
	// exist inside the runtime without traversing any symlink.
	if err != nil || relative != link || entries[target+"/package.json"].file == "" {
		return false
	}
	if target == "team/apps/control-plane" || target == "team/packages/control" {
		return match[1] == "@sandbox/"+filepath.Base(target)
	}
	store, ok := strings.CutPrefix(target, "team/node_modules/.pnpm/")
	_, pkg, found := strings.Cut(store, "/")
	return ok && found && pkg == "node_modules/"+match[1]
}

func teamEntries(root string) map[string]member {
	// Match each top-level entry by name and type. Regular files have type zero.
	required := map[string]fs.FileMode{
		"LICENSE": 0, "LICENSES": fs.ModeDir, "THIRD_PARTY_NOTICES.md": 0,
		"apps": fs.ModeDir, "control": 0, "node": 0, "node-LICENSE": 0,
		"node_modules": fs.ModeDir, "package.json": 0, "packages": fs.ModeDir,
		"pnpm-lock.yaml": 0, "pnpm-workspace.yaml": 0, "sbom.cdx.json": 0,
		"source.tar.gz": 0, "ui": fs.ModeDir,
	}
	entries := map[string]member{"team/": {}}
	check(fs.WalkDir(os.DirFS(root), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || path == "." {
			return err
		}
		if !strings.Contains(path, "/") {
			kind, ok := required[path]
			if !ok || d.Type() != kind {
				return fmt.Errorf("unexpected runtime entry %q", path)
			}
			delete(required, path)
		}
		if !safePath(path, d) {
			return fmt.Errorf("unsafe runtime path %q", path)
		}
		file := filepath.Join(root, path)
		name := "team/" + path
		switch {
		case d.IsDir():
			entries[name+"/"] = member{}
		case d.Type().IsRegular():
			entries[name] = member{file: file, executable: path == "control" || path == "node"}
		case d.Type() == fs.ModeSymlink:
			link, err := os.Readlink(file)
			if err != nil {
				return err
			}
			entries[name] = member{link: link}
		default:
			return fmt.Errorf("unsupported runtime entry %q", path)
		}
		return nil
	}))
	if len(required) != 0 {
		log.Fatalf("Missing runtime entries %v", slices.Sorted(maps.Keys(required)))
	}
	for name, m := range entries {
		if m.link != "" && !validLink(entries, name, m.link) {
			log.Fatalf("Invalid runtime link at %q", name)
		}
	}
	return entries
}

func main() {
	log.SetFlags(0)
	var entries map[string]member
	switch os.Args[2] {
	case "node":
		entries = nodeEntries()
	case "team":
		entries = teamEntries(os.Args[3])
	default:
		log.Fatal("Unknown archive type")
	}

	out, err := os.Create("bundle")
	check(err)
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)
	for _, name := range slices.Sorted(maps.Keys(entries)) {
		m := entries[name]
		h := &tar.Header{
			Name: name, Format: tar.FormatUSTAR, ModTime: time.Unix(0, 0),
			Uname: "root", Gname: "root", Typeflag: tar.TypeReg, Mode: 0600,
		}
		switch {
		case m.link != "":
			h.Typeflag, h.Linkname = tar.TypeSymlink, m.link
		case m.file == "":
			h.Typeflag, h.Mode = tar.TypeDir, 0700
		default:
			info, err := os.Lstat(m.file)
			check(err)
			if !info.Mode().IsRegular() {
				log.Fatalf("Expected a regular file at %s", m.file)
			}
			h.Size = info.Size()
			if m.executable {
				h.Mode = 0700
			}
		}
		check(tw.WriteHeader(h))
		if m.file != "" {
			copyFile(tw, m.file)
		}
	}
	check(tw.Close())
	check(gz.Close())
	check(out.Close())
	// Link the complete file atomically, even if the destination appeared mid-build.
	check(os.Link("bundle", os.Args[1]))
}
GO
    GO111MODULE=off go -C "$work" run -buildvcs=false pack.go "$out" "$@"
    printf 'Created %s\n' "$out"
}
