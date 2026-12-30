// SPDX-License-Identifier: AGPL-3.0-only

package volume

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
)

// VerifySnapshot authenticates the published object through the restore path,
// including its identity, final record and EOF. The digest identifies exactly
// the ciphertext read, without writing another copy of the plaintext.
func (s Store) VerifySnapshot(ctx context.Context, snapshot string) (string, error) {
	root, err := s.backups(snapshot, false)
	if err != nil {
		return "", err
	}
	defer root.Close()
	info, err := root.Lstat(snapshot)
	if err != nil {
		return "", err
	}
	f, err := openFile(root, snapshot, info)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if err := s.unpack(ctx, snapshot, io.TeeReader(f, h), nil); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
