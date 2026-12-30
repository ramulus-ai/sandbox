// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// No component can be replaced by a less privileged owner. In particular a
// socket in a writable directory cannot be used to redirect a request.
func trustedPath(path string, kind os.FileMode) bool {
	if !cleanPath(path) {
		return false
	}
	for path != "/" {
		info, err := os.Lstat(path)
		if err != nil || info.Mode().Type() != kind {
			return false
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if !ok || st.Uid != 0 || info.Mode()&0002 != 0 || (kind != os.ModeSocket && info.Mode()&0020 != 0) {
			return false
		}
		path, kind = filepath.Dir(path), os.ModeDir
	}
	return true
}

func trustedFile(path string, max int64) ([]byte, error) {
	if !trustedPath(path, 0) {
		return nil, errHost
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, errHost
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(data)) > max {
		return nil, errHost
	}
	return data, nil
}

func dialLocal(ctx context.Context, path string) (net.Conn, error) {
	if !trustedPath(path, os.ModeSocket) {
		return nil, errHost
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", path)
	if err != nil {
		return nil, errHost
	}
	raw, err := conn.(*net.UnixConn).SyscallConn()
	var peer *syscall.Ucred
	if err == nil {
		err = raw.Control(func(fd uintptr) {
			peer, _ = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
		})
	}
	if err != nil || peer == nil || peer.Uid != 0 {
		conn.Close()
		return nil, errHost
	}
	return conn, nil
}

func checkKVM() bool {
	info, err := os.Lstat("/dev/kvm")
	if err != nil || info.Mode().Type() != os.ModeDevice|os.ModeCharDevice {
		return false
	}
	f, err := os.OpenFile("/dev/kvm", os.O_RDWR, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	// KVM_GET_API_VERSION, the stable Linux KVM userspace ABI.
	version, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), 0xae00, 0)
	return errno == 0 && version == 12
}

func checkShim(ctx context.Context, shim artifact) bool {
	if !trustedPath(shim.Path, 0) {
		return false
	}
	f, err := os.Open(shim.Path)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Mode()&0111 == 0 || info.Size() == 0 || info.Size() > 256<<20 {
		return false
	}
	h := sha256.New()
	buf := make([]byte, 64<<10)
	for ctx.Err() == nil {
		n, err := f.Read(buf)
		h.Write(buf[:n])
		if err == io.EOF {
			return "sha256:"+hex.EncodeToString(h.Sum(nil)) == shim.Digest
		}
		if err != nil {
			break
		}
	}
	return false
}

func (h localHost) verify(ctx context.Context, p policy, policyID string) error {
	_, current, err := readPolicy(h.path)
	if err != nil || current != policyID || !checkKVM() || !checkShim(ctx, p.Shim) {
		return errHost
	}
	daemon, err := trustedFile(p.Daemon.Path, 1<<20)
	if err != nil || !p.acceptsDaemon(daemon) {
		return errHost
	}
	configData, err := trustedFile(p.KataConfig.Path, 1<<20)
	if err != nil || sum(configData) != p.KataConfig.Digest || len(configData) == 0 {
		return errHost
	}
	return nil
}

func (localHost) bootID() (string, error) {
	data, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	id := strings.TrimSpace(string(data))
	if err != nil || len(id) != 36 || !identifier.MatchString(id) {
		return "", errHost
	}
	return id, nil
}
