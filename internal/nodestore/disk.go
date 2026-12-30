// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

const (
	identityFile = "identity.json"
	pending      = ".pending"
)

type directory struct {
	*os.Root
	dir  *os.File
	info fs.FileInfo
}

// The operator controls the parents. Reject path aliases, foreign owners,
// replacement roots and links even under the same account.
func openDirectory(name string) (*directory, error) {
	if !filepath.IsAbs(name) || name == "/" || filepath.Clean(name) != name {
		return nil, ErrStorage
	}
	resolved, err := filepath.EvalSymlinks(name)
	if err != nil || resolved != name {
		return nil, ErrStorage
	}
	before, err := os.Lstat(name)
	if err != nil || before.Mode() != os.ModeDir|0700 || before.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil, ErrStorage
	}
	root, err := os.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	dir, err := root.Open(".")
	if err != nil {
		root.Close()
		return nil, err
	}
	info, err := dir.Stat()
	if err != nil || !os.SameFile(info, before) {
		dir.Close()
		root.Close()
		return nil, ErrStorage
	}
	return &directory{root, dir, info}, nil
}

func (d *directory) close() { d.dir.Close(); d.Root.Close() }

func locked(name string) (*directory, error) {
	d, err := openDirectory(name)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(d.dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		d.close()
		return nil, ErrBusy
	}
	// A prior interrupted writer requires operator inspection. Never unlink
	// unknown staging data on open or assume it is a committed object.
	if _, err = d.Lstat(pending); !errors.Is(err, fs.ErrNotExist) {
		d.close()
		return nil, ErrStorage
	}
	return d, nil
}

func (d *directory) regular(info fs.FileInfo, mode fs.FileMode, limit int64) bool {
	st := info.Sys().(*syscall.Stat_t)
	return info.Mode() == mode && info.Size() > 0 && info.Size() <= limit &&
		st.Uid == uint32(os.Geteuid()) && st.Nlink == 1 && st.Dev == d.info.Sys().(*syscall.Stat_t).Dev
}

func (d *directory) file(name string, mode fs.FileMode, limit int64) (*os.File, error) {
	before, err := d.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !d.regular(before, mode, limit) {
		return nil, ErrStorage
	}
	f, err := d.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, ErrStorage
	}
	after, err := f.Stat()
	if err != nil || !d.regular(after, mode, limit) || !os.SameFile(before, after) || before.Size() != after.Size() {
		f.Close()
		return nil, ErrStorage
	}
	return f, nil
}

func (d *directory) read(name string, mode fs.FileMode, limit int64) ([]byte, error) {
	f, err := d.file(name, mode, limit)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil, ErrStorage
	}
	return b, nil
}

func (d *directory) stage(write func(*os.File) error) error {
	f, err := d.OpenFile(pending, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if err = write(f); err == nil {
		err = f.Chmod(0400)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return errors.Join(err, d.Remove(pending), d.dir.Sync())
	}
	return nil
}

func (d *directory) publish(name string, replace bool) error {
	var err error
	if replace {
		err = d.Rename(pending, name)
	} else {
		// link is atomic and refuses an existing name. A crash before unlink
		// leaves .pending and blocks admission until inspected.
		err = d.Link(pending, name)
	}
	if err != nil || !replace {
		if e := d.Remove(pending); e != nil {
			return e
		}
	}
	if e := d.dir.Sync(); e != nil {
		return e
	}
	return err
}

type record struct {
	Data     json.RawMessage `json:"data"`
	Checksum string          `json:"checksum"`
}

func sum(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func (d *directory) put(name string, v any, replace bool) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	data, err := json.Marshal(record{b, sum(b)})
	if err != nil {
		return err
	}
	if err = d.stage(func(f *os.File) error { _, err := f.Write(data); return err }); err != nil {
		return err
	}
	return d.publish(name, replace)
}

func (d *directory) get(name string, v any) error {
	b, err := d.read(name, 0400, 16384)
	if err != nil {
		return err
	}
	var r record
	if json.Unmarshal(b, &r) != nil || sum(r.Data) != r.Checksum || json.Unmarshal(r.Data, v) != nil {
		return ErrStorage
	}
	canonical, err := json.Marshal(v)
	if err != nil || string(canonical) != string(r.Data) {
		return ErrStorage
	}
	return nil
}
