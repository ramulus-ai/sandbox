// SPDX-License-Identifier: AGPL-3.0-only

package evidence

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"regexp"
	"strings"
)

// CheckGrants checks the source digest and file coverage of an authenticated
// review. Only a human reviewer can reconcile authors and private agreements.
func (r Review) CheckGrants(source io.Reader) error {
	if len(r.Grants) == 0 {
		return errors.New("missing core contribution grants")
	}
	matched := make(map[string]bool)
	for i, g := range r.Grants {
		if !sourcePath(strings.TrimSuffix(g.Scope, "/")) {
			return fmt.Errorf("invalid scope in grants[%d]", i)
		}
		if !hexDigest.MatchString(g.RecordSHA256) || !g.AGPL || !g.Commercial {
			return fmt.Errorf("incomplete dual-license evidence in grants[%d]", i)
		}
		matched[g.Scope] = false
	}

	files, err := sourceFiles(source, r.Files["source.tar.gz"])
	if err != nil {
		return err
	}
	// Mark every applicable scope, including overlapping contributions.
	// Look up ancestors instead of scanning every grant for every file.
	for _, name := range files {
		if !coreSource(name) {
			continue
		}
		covered := false
		for i := range name {
			if name[i] != '/' && i != len(name)-1 {
				continue
			}
			scope := name[:i+1]
			if _, ok := matched[scope]; ok {
				matched[scope], covered = true, true
			}
		}
		if !covered {
			return fmt.Errorf("missing core grant for %s", name)
		}
	}
	for i, g := range r.Grants {
		if !matched[g.Scope] {
			return fmt.Errorf("grants[%d] scope %q matches no core source file", i, g.Scope)
		}
	}
	return nil
}

// Follow LICENSE. The license texts, dependency notices and generated web
// outputs are checked separately by scripts/attest.sh. Their first-party
// inputs (including apps/web/public and internal/web/static) remain in scope.
func coreSource(name string) bool {
	if name == "LICENSE" || name == "THIRD_PARTY_NOTICES.md" {
		return false
	}
	for _, dir := range []string{"api/", "sdk/", "cmd/sandbox/", "examples/", "conformance/", "LICENSES/", "internal/web/ui/"} {
		if strings.HasPrefix(name, dir) {
			return false
		}
	}
	return true
}

const (
	maxSourceBytes    = 1 << 30
	maxExpandedSource = 2 << 30
)

var sourceName = regexp.MustCompile(`^[A-Za-z0-9._+@/-]+$`)

func sourcePath(name string) bool {
	return len(name) <= 512-len("sandbox/") && name != "." && fs.ValidPath(name) && sourceName.MatchString(name)
}

// Hash exactly the compressed stream we inspect, without reopening a packet
// path or extracting members. Use the release verifier's archive limits and
// the regular-file layout emitted by WriteSource.
func sourceFiles(source io.Reader, expected string) ([]string, error) {
	invalid := errors.New("invalid or unreadable source.tar.gz")
	h := sha256.New()
	raw := &io.LimitedReader{R: source, N: maxSourceBytes + 1}
	buf := bufio.NewReader(io.TeeReader(raw, h))
	z, err := gzip.NewReader(buf)
	if err != nil {
		return nil, invalid
	}
	defer z.Close()
	z.Multistream(false)
	expanded := &io.LimitedReader{R: z, N: maxExpandedSource + 1}
	tr := tar.NewReader(expanded)
	var files []string
	var total int64
	seen := make(map[string]bool)
	for {
		before := expanded.N
		header, err := tr.Next()
		if err == io.EOF {
			// tar.Reader also accepts EOF without the two end blocks.
			if before-expanded.N < 1024 {
				return nil, invalid
			}
			break
		}
		if err != nil || header.Typeflag != tar.TypeReg || header.Linkname != "" ||
			header.Size < 0 || header.Size > 512<<20 || header.Mode&07000 != 0 || len(files) >= 50_000 {
			return nil, invalid
		}
		// Sparse members can expose more logical bytes than gzip expands.
		total += header.Size
		if total > maxExpandedSource {
			return nil, invalid
		}
		name, ok := strings.CutPrefix(header.Name, "sandbox/")
		if !ok || !sourcePath(name) || strings.Contains("/"+name+"/", "/node_modules/") {
			return nil, errors.New("invalid path in source.tar.gz")
		}
		key := strings.ToLower(name)
		if seen[key] {
			return nil, errors.New("duplicate path in source.tar.gz")
		}
		seen[key] = true
		files = append(files, name)
		if _, err := io.Copy(io.Discard, tr); err != nil {
			return nil, invalid
		}
	}
	// Read through the gzip checksum. Reject a hidden second tar or gzip.
	padding, err := io.ReadAll(io.LimitReader(expanded, 1<<20+1))
	if err != nil || expanded.N == 0 || len(padding) > 1<<20 || len(bytes.Trim(padding, "\x00")) != 0 {
		return nil, invalid
	}
	if _, err := buf.ReadByte(); err != io.EOF || raw.N == 0 {
		return nil, invalid
	}
	if hex.EncodeToString(h.Sum(nil)) != expected {
		return nil, errors.New("wrong digest for source.tar.gz")
	}
	// A regular file cannot also be an ancestor, in either archive order.
	for name := range seen {
		for i := range name {
			if name[i] == '/' && seen[name[:i]] {
				return nil, errors.New("conflicting paths in source.tar.gz")
			}
		}
	}
	return files, nil
}
