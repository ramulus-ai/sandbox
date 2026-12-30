// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"time"
)

// RSVOL001 is an uncompressed, streaming format. All integers are big endian.
// The magic and a fresh 32-byte salt precede a sequence of records. HKDF-SHA256
// derives a per-archive AES-256 key from Store.Key, the salt and the exact
// format/scope string below. A scope is "export" or the expected snapshot ID.
//
// Metadata: u16 plaintext length, then an authenticated record containing the
// fields of header in order followed by the UTF-8 path. A directory precedes
// its children. File data follows in records of min(64 KiB, remaining bytes).
// An authenticated empty metadata record followed by EOF is mandatory.
//
// Each record is a random 12-byte GCM nonce, ciphertext and 16-byte tag.
// AAD = u32 sequence (starting at zero), u8 kind (1 metadata, 0 data), u32
// plaintext length. No compression, link targets, owners or privileged modes
// can be represented. Only the framing and lengths are public.
const (
	magic      = "RSVOL001"
	saltSize   = 32
	blockSize  = 64 << 10
	headerSize = 23
)

var ErrArchive = errors.New("invalid or unauthenticated volume archive")

type header struct {
	Kind    byte // 'f' or 'd'
	Mode    uint16
	Size    int64
	Seconds int64
	Nanos   uint32
}

func (h header) mtime() time.Time { return time.Unix(h.Seconds, int64(h.Nanos)) }

type records struct {
	aead cipher.AEAD
	buf  []byte
	seq  uint64
}

func (s Store) records(scope string, salt []byte) (*records, error) {
	if len(s.Key) != 32 {
		return nil, errors.New("volume key must be 32 bytes")
	}
	key, err := hkdf.Key(sha256.New, s.Key, salt, "ramulus/sandbox/"+magic+"/"+scope, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	return &records{aead: aead, buf: make([]byte, blockSize+aead.Overhead())}, nil
}

func (c *records) aad(n int, metadata bool) ([]byte, error) {
	// NewGCMWithRandomNonce permits at most 2^32 messages under one key.
	if c.seq >= 1<<32 {
		return nil, ErrLimit
	}
	var a [9]byte
	binary.BigEndian.PutUint32(a[:4], uint32(c.seq))
	c.seq++
	if metadata {
		a[4] = 1
	}
	binary.BigEndian.PutUint32(a[5:], uint32(n))
	return a[:], nil
}

func writeAll(w io.Writer, p []byte) error {
	n, err := w.Write(p)
	if err == nil && n != len(p) {
		return io.ErrShortWrite
	}
	return err
}

func (c *records) seal(w io.Writer, n int, metadata bool) error {
	aad, err := c.aad(n, metadata)
	if err != nil {
		return err
	}
	if metadata {
		var size [2]byte
		binary.BigEndian.PutUint16(size[:], uint16(n))
		if err := writeAll(w, size[:]); err != nil {
			return err
		}
	}
	return writeAll(w, c.aead.Seal(c.buf[:0], nil, c.buf[:n], aad))
}

func (c *records) open(r io.Reader, n int, metadata bool) ([]byte, error) {
	aad, err := c.aad(n, metadata)
	if err != nil {
		return nil, err
	}
	block := c.buf[:n+c.aead.Overhead()]
	if err := readRecord(r, block); err != nil {
		return nil, err
	}
	plain, err := c.aead.Open(block[:0], nil, block, aad)
	if err != nil {
		return nil, ErrArchive
	}
	return plain, nil
}

// EOF is only valid after the authenticated end record.
func readRecord(r io.Reader, buf []byte) error {
	_, err := io.ReadFull(r, buf)
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		return errors.Join(ErrArchive, io.ErrUnexpectedEOF)
	}
	return err
}

// Export streams an encrypted archive to an operator-selected destination.
// Discard the output on any error, including a short write.
func (s Store) Export(ctx context.Context, id string, w io.Writer) error {
	return s.pack(ctx, id, "export", w, nil)
}

func (s Store) pack(ctx context.Context, id, scope string, w io.Writer, view *PinnedWorkspace) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var root *os.Root
	if view == nil {
		var err error
		root, err = s.data(id)
		if err != nil {
			return err
		}
		defer root.Close()
	}
	var prefix [len(magic) + saltSize]byte
	copy(prefix[:], magic)
	salt := prefix[len(magic):]
	rand.Read(salt)
	c, err := s.records(scope, salt)
	if err != nil {
		return err
	}
	if err := writeAll(w, prefix[:]); err != nil {
		return err
	}
	emit := func(name string, info fs.FileInfo, f *os.File) error {
		h := header{
			Kind: 'f', Mode: uint16(info.Mode().Perm()), Size: info.Size(),
			Seconds: info.ModTime().Unix(), Nanos: uint32(info.ModTime().Nanosecond()),
		}
		if info.IsDir() {
			h.Kind, h.Size = 'd', 0
		}
		n, err := binary.Encode(c.buf, binary.BigEndian, h)
		if err != nil {
			return err
		}
		n += copy(c.buf[n:], name)
		if err := c.seal(w, n, true); err != nil || info.IsDir() {
			return err
		}
		if view == nil {
			f, err = openFile(root, name, info)
			if err != nil {
				return err
			}
			defer f.Close()
		}
		for left := h.Size; left > 0; {
			if err := ctx.Err(); err != nil {
				return err
			}
			n := int(min(left, blockSize))
			if _, err := io.ReadFull(f, c.buf[:n]); err != nil {
				return err
			}
			if err := c.seal(w, n, false); err != nil {
				return err
			}
			left -= int64(n)
		}
		after, err := f.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(info, after) || after.Mode() != info.Mode() ||
			(!regular(after) && !(view != nil && unlinkedRegular(after))) ||
			after.Size() != h.Size || !after.ModTime().Equal(info.ModTime()) {
			return errors.New("file changed during volume export")
		}
		return nil
	}
	if view != nil {
		for _, entry := range view.entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := emit(entry.name, entry.info, entry.file); err != nil {
				return err
			}
		}
	} else if _, err := scan(ctx, root, s.limit(), func(name string, info fs.FileInfo) error {
		return emit(name, info, nil)
	}); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return c.seal(w, 0, true)
}

// Import authenticates an export with the same operator key. The destination
// must be new. Nothing is published until the final record and EOF check.
func (s Store) Import(ctx context.Context, newID string, r io.Reader) error {
	return s.create(ctx, newID, func(root *os.Root) error {
		return s.unpack(ctx, "export", r, root)
	})
}

func (c *records) next(r io.Reader) (header, string, error) {
	var size [2]byte
	if err := readRecord(r, size[:]); err != nil {
		return header{}, "", err
	}
	n := int(binary.BigEndian.Uint16(size[:]))
	if n != 0 && (n <= headerSize || n > headerSize+maxPath) {
		return header{}, "", ErrArchive
	}
	buf, err := c.open(r, n, true)
	if err != nil || n == 0 {
		return header{}, "", err
	}
	var h header
	offset, err := binary.Decode(buf, binary.BigEndian, &h)
	if err != nil || h.Mode > 0777 || h.Nanos >= 1e9 || h.Size < 0 ||
		(h.Kind != 'f' && h.Kind != 'd') || (h.Kind == 'd' && h.Size != 0) {
		return header{}, "", ErrArchive
	}
	name := string(buf[offset:])
	if !validPath(name) {
		return header{}, "", ErrUnsafe
	}
	return h, name, nil
}

func (c *records) copyData(ctx context.Context, r io.Reader, w io.Writer, left int64) error {
	for left > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		n := int(min(left, blockSize))
		plain, err := c.open(r, n, false)
		if err != nil {
			return err
		}
		if err := writeAll(w, plain); err != nil {
			return err
		}
		left -= int64(n)
	}
	return nil
}

type directory struct {
	name string
	header
}

// With no destination this performs the same verification as restore without
// creating a second plaintext copy. Snapshot uses it to check the saved bytes.
func (s Store) unpack(ctx context.Context, scope string, r io.Reader, dest *os.Root) error {
	r = input{ctx, r}
	var prefix [len(magic) + saltSize]byte
	if err := readRecord(r, prefix[:]); err != nil {
		return err
	}
	if string(prefix[:len(magic)]) != magic {
		return ErrArchive
	}
	c, err := s.records(scope, prefix[len(magic):])
	if err != nil {
		return err
	}
	var used usage
	var dirs []directory
	seen := map[string]bool{".": true} // true only for explicit directories
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		h, name, err := c.next(r)
		if err != nil {
			return err
		}
		if name == "" {
			break
		}
		if _, duplicate := seen[name]; duplicate || !seen[path.Dir(name)] {
			return ErrArchive
		}
		if err := used.add(name, h.Size, s.limit()); err != nil {
			return err
		}
		seen[name] = h.Kind == 'd'
		if dest == nil {
			if err := c.copyData(ctx, r, io.Discard, h.Size); err != nil {
				return err
			}
		} else if h.Kind == 'd' {
			if err := mkdir(dest, name); err != nil {
				return err
			}
			dirs = append(dirs, directory{name, h})
		} else {
			err := writeFile(dest, name, fs.FileMode(h.Mode), func(f *os.File) error {
				if err := c.copyData(ctx, r, f, h.Size); err != nil {
					return err
				}
				return dest.Chtimes(name, h.mtime(), h.mtime())
			})
			if err != nil {
				return err
			}
		}
	}
	if err := requireEOF(r, ErrArchive); err != nil {
		return err
	}
	// Finalize child directories first, before revoking any parent access.
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := dirs[i].finish(dest); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func (d directory) finish(root *os.Root) error {
	f, err := root.Open(d.name)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := root.Chtimes(d.name, d.mtime(), d.mtime()); err != nil {
		return err
	}
	if err := f.Chmod(fs.FileMode(d.Mode)); err != nil {
		return err
	}
	return f.Sync()
}
