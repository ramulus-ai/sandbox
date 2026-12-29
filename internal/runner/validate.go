// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"unicode/utf8"
)

// Docker validates the full image grammar. Restrict the CLI argument to a
// single reference, never an option or a value that will be re-encoded.
var imageRef = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$")

func validate(ctx context.Context, s Spec) error {
	if !jobID.MatchString(s.ID) {
		return errors.New("invalid job ID")
	}
	if !imageRef.MatchString(s.Image) {
		return errors.New("invalid local image reference")
	}
	if err := validateCommand(s.Command); err != nil {
		return err
	}
	switch s.Network {
	case "none":
	case "egress":
		return errors.New("egress is unsupported without a network policy backend")
	default:
		return errors.New("network must be none")
	}
	if s.CPUs < 1 || int64(s.CPUs) > math.MaxInt64/1_000_000_000 ||
		s.MemoryMB < 6 || int64(s.MemoryMB) > math.MaxInt64/(1<<20) ||
		s.Pids < 1 || s.Pids > math.MaxInt32 || s.OutputBytes < 1 {
		return errors.New("invalid CPU, memory, PID or output limit")
	}
	return validateWorkspace(ctx, s.Workspace)
}

func validateCommand(argv []string) error {
	if len(argv) == 0 || argv[0] == "" {
		return errors.New("missing executable")
	}
	for _, arg := range argv {
		if strings.ContainsRune(arg, 0) || !utf8.ValidString(arg) {
			return errors.New("invalid command argument")
		}
	}
	return nil
}

// macOS temp directories commonly use the system /var and /tmp aliases.
// Only expand those fixed prefixes. No caller-controlled links are resolved
// into bind sources.
func workspacePath(path string) string {
	if runtime.GOOS == "darwin" && (strings.HasPrefix(path, "/tmp/") || strings.HasPrefix(path, "/var/")) {
		return "/private" + path
	}
	return path
}

func validateWorkspace(ctx context.Context, root string) error {
	// --mount uses CSV syntax. Do not allow a path to inject more fields.
	if !filepath.IsAbs(root) || root == "/" || filepath.Clean(root) != root ||
		strings.ContainsAny(root, ",\"\x00\r\n") || !utf8.ValidString(root) {
		return errors.New("workspace must be an absolute, clean, mount-safe directory")
	}
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil || resolved != root {
		return errors.New("workspace must exist without symlink components")
	}
	// Do not expose e.g. Unix sockets, linked host files or device nodes.
	// The service must prevent concurrent writers from changing this tree
	// between validation and the daemon's bind mount.
	var device uint64
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return fmt.Errorf("read workspace: %w", err)
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return fmt.Errorf("inspect workspace: %w", err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(stat.Uid) != os.Geteuid() {
			return errors.New("workspace and its files must belong to the service UID")
		}
		if path == root {
			if !entry.IsDir() {
				return errors.New("workspace must be a directory")
			}
			device = uint64(stat.Dev)
		}
		if uint64(stat.Dev) != device || !(entry.IsDir() || (info.Mode().IsRegular() && stat.Nlink == 1)) {
			return errors.New("workspace requires directories and regular files without hard links on one filesystem")
		}
		return nil
	})
}
