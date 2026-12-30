// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"unicode"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

const (
	MaxBytes        = 64 << 20
	MaxEntries      = 8191
	MaxArchiveBytes = 128 << 20
	maxNames        = 16 << 20
)

type reader struct {
	ctx context.Context
	r   io.Reader
}

func (r reader) Read(p []byte) (int, error) {
	for range 100 {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
		n, err := r.r.Read(p)
		if n != 0 || len(p) == 0 || err != nil {
			return n, err
		}
	}
	return 0, io.ErrNoProgress
}

// Match the single-host volume path contract. Names never become host paths.
func validPath(name string) bool {
	if len(name) > 4095 || name == "." || !fs.ValidPath(name) ||
		strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 ||
		strings.Count(name, "/") >= 64 {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if len(part) > 255 {
			return false
		}
	}
	return true
}

// A workspace is a single terminated, uncompressed tar. Do not preserve
// ownership, timestamps, ACLs, xattrs, privileged modes or opaque extensions.
func normalize(ctx context.Context, source io.Reader, dst io.Writer) error {
	in := &io.LimitedReader{R: reader{ctx, source}, N: MaxArchiveBytes + 1}
	tr := tar.NewReader(in)
	tw := tar.NewWriter(dst)
	dirs := make(map[string]bool)
	var size int64
	names := 0
	for {
		before := in.N
		h, err := tr.Next()
		if err == io.EOF {
			// archive/tar also accepts EOF without either end block.
			if before-in.N < 1024 || in.N == 0 {
				return volume.ErrUnsafe
			}
			var extra [1]byte
			if n, end := in.Read(extra[:]); n != 0 || end != io.EOF {
				return volume.ErrUnsafe
			}
			return tw.Close()
		}
		if err != nil {
			return errors.Join(volume.ErrUnsafe, err)
		}
		isDir := h.Typeflag == tar.TypeDir
		name := h.Name
		if isDir {
			name = strings.TrimSuffix(name, "/")
		}
		for k := range h.PAXRecords {
			if k != "path" {
				return volume.ErrUnsafe
			}
		}
		_, duplicate := dirs[name]
		parent := path.Dir(name)
		if !validPath(name) || duplicate || parent != "." && !dirs[parent] ||
			(!isDir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || h.Mode & ^int64(0777) != 0 ||
			h.Devmajor != 0 || h.Devminor != 0 || len(h.Xattrs) != 0 || isDir && h.Size != 0 {
			return volume.ErrUnsafe
		}
		if len(dirs) >= MaxEntries || len(name) > maxNames-names || h.Size < 0 || h.Size > MaxBytes-size {
			return volume.ErrLimit
		}
		dirs[name] = isDir
		size += h.Size
		names += len(name)
		clean := &tar.Header{Name: name, Typeflag: tar.TypeReg, Size: h.Size, Mode: 0600, Uid: 65534, Gid: 65534, Format: tar.FormatPAX}
		if isDir {
			clean.Name += "/"
			clean.Typeflag = tar.TypeDir
		}
		if isDir || h.Mode&0111 != 0 {
			clean.Mode = 0700
		}
		if err = tw.WriteHeader(clean); err != nil {
			return err
		}
		if _, err = io.CopyN(tw, tr, h.Size); err != nil {
			return err
		}
	}
}

func (s *Store) prefix(volumeID string) string {
	// IDs cannot contain newlines. The same tar in two volumes is not an
	// interchangeable object. New generations of the same volume can reuse it.
	return "SBNODE01\n" + s.id.StoreID + "\n" + s.id.NodeID + "\n" + s.id.ProjectID + "\n" + s.id.Location + "\n" + volumeID + "\n"
}

func objectName(head string) string { return "object-" + strings.TrimPrefix(head, "sha256:") }

func (s *Store) object(ctx context.Context, d *directory, volumeID, head string, dst io.Writer) error {
	if head == "" {
		if err := ctx.Err(); err != nil {
			return err
		}
		return tar.NewWriter(dst).Close()
	}
	if !digest.MatchString(head) {
		return ErrBinding
	}
	prefix := s.prefix(volumeID)
	f, err := d.file(objectName(head), 0400, MaxArchiveBytes+int64(len(prefix)))
	if err != nil {
		return err
	}
	defer f.Close()
	raw := sha256.New()
	r := io.TeeReader(f, raw)
	p := make([]byte, len(prefix))
	if _, err = io.ReadFull(r, p); err != nil || string(p) != prefix {
		return ErrBinding
	}
	canonical := sha256.New()
	canonical.Write(p)
	if err = normalize(ctx, r, canonical); err != nil {
		return err
	}
	if "sha256:"+hex.EncodeToString(raw.Sum(nil)) != head || "sha256:"+hex.EncodeToString(canonical.Sum(nil)) != head {
		return ErrBinding
	}
	// Authenticate the complete immutable inode before emitting even a header.
	if _, err = f.Seek(int64(len(prefix)), io.SeekStart); err != nil {
		return err
	}
	_, err = io.Copy(dst, reader{ctx, f})
	return err
}

func (s *Store) saveObject(ctx context.Context, d *directory, volumeID string, src io.Reader) (string, error) {
	h := sha256.New()
	err := d.stage(func(f *os.File) error {
		w := io.MultiWriter(f, h)
		if _, err := io.WriteString(w, s.prefix(volumeID)); err != nil {
			return err
		}
		if err := normalize(ctx, src, w); err != nil {
			return err
		}
		info, err := f.Stat()
		if err != nil {
			return err
		}
		if info.Size() > MaxArchiveBytes+int64(len(s.prefix(volumeID))) {
			return volume.ErrLimit
		}
		return ctx.Err()
	})
	if err != nil {
		return "", err
	}
	head := "sha256:" + hex.EncodeToString(h.Sum(nil))
	err = d.publish(objectName(head), false)
	if errors.Is(err, fs.ErrExist) {
		// A previous identical snapshot may already exist. Verify it exactly
		// instead of replacing damaged or foreign bytes.
		err = s.object(ctx, d, volumeID, head, io.Discard)
	}
	if err != nil {
		return "", err
	}
	return head, nil
}
