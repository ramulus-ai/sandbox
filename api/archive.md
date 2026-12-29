<!-- SPDX-License-Identifier: Apache-2.0 -->

# Portable workspace format

`RSVOL001` stores a frozen directory tree. The operator supplies a 32-byte recovery key, represented on disk by 64 hexadecimal characters. Copies of the archive alone cannot restore access. Keep the key separate and never mount it into a job.

All integers use big-endian order. Write the eight ASCII bytes `RSVOL001` followed by 32 fresh random salt bytes. Derive 32 bytes with HKDF-SHA256 using the recovery key, salt and UTF-8 information string `ramulus/sandbox/RSVOL001/<scope>`. Portable exports use `export` as scope. A stored snapshot uses its original `snap_...` identifier. Preserve that filename during transport.

Records use AES-256-GCM with a fresh 12-byte nonce, ciphertext and a 16-byte authentication tag. Associated data contains the uint32 sequence number starting at zero, one byte for kind (1 metadata, 0 data), and the uint32 plaintext length. Increment the sequence for every record, including the end marker.

1. Each entry begins with a plaintext uint16 metadata length and one authenticated metadata record. Its plaintext contains an ASCII `f` or `d`, uint16 ordinary permissions, int64 byte length, int64 modification time in Unix seconds, uint32 nanoseconds and the remaining bytes as a relative UTF-8 path. Directories precede children.
2. File content follows as authenticated data records of 65,536 bytes or the remaining file bytes, whichever is smaller. Empty files have no data records.
3. A zero metadata length, authenticated empty metadata record and immediate EOF are required. Restore into a private staging directory. Publish only after verifying all records, resource limits, names and EOF.

The format excludes device credentials, control-plane records, special files, owners and privileged mode bits. It preserves empty directories and executable bits. Use application-consistent exports for databases. Keep related files together and quiesce writers. Test a replacement deployment before changing routes.
