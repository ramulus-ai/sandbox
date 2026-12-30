// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"archive/tar"
	"context"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode"
)

// Docker's archive endpoint runs against the inert helper. Never extract
// guest data to the host. The trusted store checks the source object before
// emitting it and validates the normalized snapshot independently.
func (d *engine) transferIn(ctx context.Context, e Job) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	r, w := io.Pipe()
	req, err := http.NewRequestWithContext(ctx, "PUT", "http://localhost/v1.44/containers/"+e.StageID+"/archive?path=/workspace&copyUIDGID=true&noOverwriteDirNonDir=true", r)
	if err != nil {
		return errStorage
	}
	req.Header.Set("Content-Type", "application/x-tar")
	done := make(chan error, 1)
	go func() {
		err := d.store.Checkout(ctx, e, e.Head, w)
		w.CloseWithError(err)
		done <- err
	}()
	res, err := d.tr.RoundTrip(req)
	r.Close()
	if res != nil {
		res.Body.Close()
	}
	if <-done != nil || err != nil || res.StatusCode != 200 {
		return errStorage
	}
	return nil
}

func (d *engine) transferOut(ctx context.Context, e Job) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "http://localhost/v1.44/containers/"+e.StageID+"/archive?path=/workspace", nil)
	if err != nil {
		return "", errStorage
	}
	res, err := d.tr.RoundTrip(req)
	if err != nil {
		return "", errStorage
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Content-Encoding") != "" {
		return "", errStorage
	}
	r, w := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := normalizeArchive(ctx, res.Body, w)
		w.CloseWithError(err)
		done <- err
	}()
	head, err := d.store.Snapshot(ctx, e, r)
	r.Close()
	cancel()
	if <-done != nil || err != nil || !digest.MatchString(head) {
		return "", errStorage
	}
	return head, nil
}

func normalizeArchive(ctx context.Context, src io.Reader, dst io.Writer) error {
	in := &io.LimitedReader{R: src, N: (128 << 20) + 1}
	tr, tw := tar.NewReader(in), tar.NewWriter(dst)
	root, err := tr.Next()
	if err != nil || root.Typeflag != tar.TypeDir || strings.TrimSuffix(root.Name, "/") != "workspace" ||
		root.Size != 0 || root.Linkname != "" {
		return errStorage
	}
	seen := map[string]bool{}
	var bytes int64
	var names int
	for {
		if ctx.Err() != nil {
			return errStorage
		}
		before := in.N
		h, err := tr.Next()
		if err == io.EOF {
			// Require both end blocks. Never accept truncated transfers.
			if before-in.N < 1024 || in.N == 0 {
				return errStorage
			}
			var tail [1]byte
			if n, end := in.Read(tail[:]); n != 0 || end != io.EOF {
				return errStorage
			}
			return tw.Close()
		}
		if err != nil || !strings.HasPrefix(h.Name, "workspace/") ||
			(h.Typeflag != tar.TypeDir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || h.Mode&^0777 != 0 ||
			h.Devmajor != 0 || h.Devminor != 0 || len(h.Xattrs) != 0 {
			return errStorage
		}
		for k := range h.PAXRecords {
			switch k {
			case "path", "mtime", "atime", "ctime":
			default:
				return errStorage
			}
		}
		isDir := h.Typeflag == tar.TypeDir
		name := strings.TrimPrefix(h.Name, "workspace/")
		if isDir {
			name = strings.TrimSuffix(name, "/")
		}
		_, exists := seen[name]
		if exists || !fs.ValidPath(name) || name == "." || len(name) > 4095 ||
			strings.ContainsAny(name, "\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 || strings.Count(name, "/") >= 64 ||
			(path.Dir(name) != "." && !seen[path.Dir(name)]) || isDir && h.Size != 0 ||
			len(seen) >= 8191 || len(name) > (16<<20)-names || h.Size < 0 || h.Size > (64<<20)-bytes {
			return errStorage
		}
		for part := range strings.SplitSeq(name, "/") {
			if len(part) > 255 {
				return errStorage
			}
		}
		seen[name] = isDir
		bytes += h.Size
		names += len(name)
		clean := &tar.Header{Name: name, Typeflag: h.Typeflag, Size: h.Size, Mode: 0600, Uid: 65534, Gid: 65534, Format: tar.FormatPAX}
		if isDir {
			clean.Name += "/"
		}
		if isDir || h.Mode&0111 != 0 {
			clean.Mode = 0700
		}
		if tw.WriteHeader(clean) != nil {
			return errStorage
		}
		if _, err = io.CopyN(tw, tr, h.Size); err != nil {
			return errStorage
		}
	}
}
