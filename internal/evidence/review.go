// SPDX-License-Identifier: AGPL-3.0-only

// Package evidence checks an operator-supplied review packet offline.
// Verification never executes a supplied binary, signs or publishes anything.
package evidence

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var hexDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)
var revision = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

// The detached signature covers the exact review.json bytes, binding source,
// executables, platform, evidence, toolchain, dependency and rights records.
type Review struct {
	Revision    string            `json:"revision"`
	Platform    string            `json:"platform"`
	ImageSHA256 string            `json:"imageSha256"`
	Toolchain   string            `json:"toolchain"`
	Files       map[string]string `json:"files"`
	Grants      []Grant           `json:"grants"`
}

type Grant struct {
	Scope        string `json:"scope"`
	RecordSHA256 string `json:"recordSha256"`
	AGPL         bool   `json:"agpl3Only"`
	Commercial   bool   `json:"commercial"`
}

var required = []string{"sandbox", "sandboxd", "bundle.tar.gz", "source.tar.gz", "offline.tar.gz", "sbom.json", "operations.json", "samples.jsonl", "rollback.log", "rebuild.log"}

func Verify(dir, keyFile string) (Result, error) {
	var result Result
	public, err := os.ReadFile(keyFile)
	if err != nil {
		return result, errors.New("supply a trusted Ed25519 public key separately")
	}
	block, rest := pem.Decode(public)
	if block == nil || block.Type != "PUBLIC KEY" || len(bytes.TrimSpace(rest)) != 0 {
		return result, errors.New("expected one PKIX public key")
	}
	v, err := x509.ParsePKIXPublicKey(block.Bytes)
	key, ok := v.(ed25519.PublicKey)
	if err != nil || !ok {
		return result, errors.New("expected Ed25519 public key")
	}
	b, err := small(dir, "review.json")
	if err != nil {
		return result, err
	}
	sig, err := small(dir, "review.sig")
	if err != nil || !ed25519.Verify(key, b, sig) {
		return result, errors.New("review signature rejected")
	}
	var review Review
	if !strict(b, &review) || !revision.MatchString(review.Revision) || !hexDigest.MatchString(review.ImageSHA256) ||
		(review.Platform != "linux/amd64" && review.Platform != "linux/arm64") || strings.TrimSpace(review.Toolchain) == "" {
		return result, errors.New("incomplete signed provenance")
	}
	var ops Operations
	for _, name := range required {
		expected := review.Files[name]
		if !hexDigest.MatchString(expected) {
			return result, fmt.Errorf("missing digest for %s", name)
		}
		if name == "sbom.json" || name == "operations.json" {
			data, err := small(dir, name)
			if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != expected {
				return result, fmt.Errorf("wrong digest for %s", name)
			}
			if name == "sbom.json" {
				if !inventory(data, review.Files["bundle.tar.gz"]) {
					return result, errors.New("incomplete CycloneDX inventory or wrong bundle")
				}
			} else if !strict(data, &ops) {
				return result, errors.New("invalid operations report")
			}
			continue
		}
		if err := review.checkFile(dir, name); err != nil {
			return result, err
		}
	}
	result, err = ops.Check()
	result.Platform, result.Revision = review.Platform, review.Revision
	return result, err
}

func strict(data []byte, out any) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	return d.Decode(out) == nil && d.Decode(&struct{}{}) == io.EOF
}

func small(dir, name string) ([]byte, error) {
	path := filepath.Join(dir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 16<<20 {
		return nil, fmt.Errorf("missing or invalid %s", name)
	}
	return os.ReadFile(path)
}

func (r Review) checkFile(dir, name string) error {
	path := filepath.Join(dir, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return fmt.Errorf("missing regular file %s", name)
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if name == "source.tar.gz" {
		opened, err := f.Stat()
		if err != nil || !os.SameFile(info, opened) || opened.Size() > maxSourceBytes {
			return errors.New("changed or oversized source.tar.gz")
		}
		return r.CheckGrants(f)
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil || hex.EncodeToString(h.Sum(nil)) != r.Files[name] {
		return fmt.Errorf("wrong digest for %s", name)
	}
	return nil
}

func inventory(b []byte, digest string) bool {
	var bom struct {
		BOMFormat   string
		SpecVersion string
		Metadata    struct {
			Component struct {
				Hashes []struct{ Alg, Content string }
			}
		}
		Components []struct {
			Name, Version string
			Licenses      []struct {
				Expression string
				License    struct{ ID, Name string }
			}
		}
	}
	if json.Unmarshal(b, &bom) != nil || bom.BOMFormat != "CycloneDX" || bom.SpecVersion == "" || len(bom.Components) == 0 {
		return false
	}
	for _, c := range bom.Components {
		hasLicense := false
		for _, l := range c.Licenses {
			if l.Expression != "" || l.License.ID != "" || l.License.Name != "" {
				hasLicense = true
			}
		}
		if c.Name == "" || c.Version == "" || !hasLicense {
			return false
		}
	}
	for _, h := range bom.Metadata.Component.Hashes {
		if h.Alg == "SHA-256" && h.Content == digest {
			return true
		}
	}
	return false
}
