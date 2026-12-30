// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"syscall"
)

// Epoch changes before a job gets write access, even if it later restores
// identical contents and timestamps. A new volume ID separates imports and
// restores. File identity distinguishes consecutive saves of identical bytes.
type Condition struct {
	Epoch  string
	Match  string            // "*" creates only. Otherwise require this exact strong ETag.
	SHA256 [sha256.Size]byte // Bytes received for this intent, before staging.
}

var ErrPrecondition = errors.New("file revision changed")

// ReadRevision hashes exactly the bytes copied to dst under the server's
// volume lease. The caller may release the lease before serving the copy.
func (s Store) ReadRevision(ctx context.Context, id, name, epoch string, dst io.Writer) (string, error) {
	f, err := s.Open(id, name)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	sum, err := copyDigest(ctx, dst, f, info.Size())
	if err != nil {
		return "", err
	}
	return revisionTag(id, name, epoch, info, sum), nil
}

func copyDigest(ctx context.Context, dst io.Writer, f *os.File, size int64) ([sha256.Size]byte, error) {
	h := sha256.New()
	src := input{ctx, f}
	if _, err := io.CopyN(io.MultiWriter(h, dst), src, size); err != nil {
		return [sha256.Size]byte{}, err
	}
	if err := requireEOF(src, ErrUnsafe); err != nil {
		return [sha256.Size]byte{}, err
	}
	return [sha256.Size]byte(h.Sum(nil)), nil
}

func revisionTag(id, name, epoch string, info fs.FileInfo, sum [sha256.Size]byte) string {
	h := sha256.New()
	fmt.Fprintf(h, "file-v1\x00%s\x00%s\x00%s\x00%d\x00%d\x00%d\x00", id, name, epoch,
		info.Sys().(*syscall.Stat_t).Ino, info.ModTime().UnixNano(), info.Mode().Perm())
	h.Write(sum[:])
	return fmt.Sprintf("\"%x\"", h.Sum(nil))
}

type revisionWrite struct {
	Condition
	tag string
}

// PutRevision has no unconditional mode. Validate both the staged content
// and the current target under the same writer fence as publication.
func (s Store) PutRevision(ctx context.Context, id, name string, r io.Reader, c Condition) (string, error) {
	if !supportsRevisions || c.Match == "" {
		return "", ErrPrecondition
	}
	rev := &revisionWrite{Condition: c}
	if err := s.put(ctx, id, name, r, rev); err != nil {
		return "", err
	}
	return rev.tag, nil
}

func (rev *revisionWrite) verify(ctx context.Context, tmp *os.Root, target, id, name string) error {
	info, err := tmp.Lstat(target)
	if err != nil {
		return err
	}
	f, err := openFile(tmp, target, info)
	if err != nil {
		return err
	}
	defer f.Close()
	sum, err := copyDigest(ctx, io.Discard, f, info.Size())
	if err != nil {
		return err
	}
	if sum != rev.SHA256 {
		return errors.New("staged upload digest mismatch")
	}
	rev.tag = revisionTag(id, name, rev.Epoch, info, sum)
	return nil
}
