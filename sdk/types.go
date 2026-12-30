// SPDX-License-Identifier: Apache-2.0

// Package sdk is an HTTP client for the self-hosted Sandbox v1 API.
// Use a fresh key per mutation and keep it for retries and operation lookup.
package sdk

import "time"

// OperatorUsage describes the current daemon process. LastCheckpointPoint
// refers to a verified live whole-service generation, never a volume snapshot.
type OperatorUsage struct {
	Production           bool       `json:"production"`
	StateRevision        uint64     `json:"stateRevision"`
	CheckpointPhase      string     `json:"checkpointPhase,omitempty"`
	LastCheckpointPoint  *time.Time `json:"lastCheckpointPoint,omitempty"`
	LastCheckpointFailed bool       `json:"lastCheckpointFailed,omitempty"`
}

// Usage is an administrator's overview of this installation. Allocated
// capacity and actual processor usage are distinct measures.
type Usage struct {
	Operator *OperatorUsage `json:"operator,omitempty"`
	Jobs     struct {
		Completed      int64 `json:"completed"`
		Succeeded      int64 `json:"succeeded"`
		Interrupted    int64 `json:"interrupted"`
		WallMS         int64 `json:"wallMs"`
		AllocatedCPUms int64 `json:"allocatedCpuMs"`
	} `json:"jobs"`
	Running          int  `json:"running"`
	CleanupPending   int  `json:"cleanupPending"`
	Volumes          int  `json:"volumes"`
	Snapshots        int  `json:"snapshots"`
	ChangedVolumes   int  `json:"changedVolumes"`
	BackupWarnings   int  `json:"backupWarnings"`
	BackupErrors     int  `json:"backupErrors"`
	BackupConfigured bool `json:"backupConfigured"`
	BackupOnline     bool `json:"backupOnline"`
	AdmissionPaused  bool `json:"admissionPaused"`
}

type Info struct {
	BackupOnline     bool     `json:"backupOnline"`
	Version          string   `json:"version"`
	Image            string   `json:"image"`
	RunnerReady      bool     `json:"runnerReady"`
	BackupConfigured bool     `json:"backupConfigured"`
	Admin            bool     `json:"admin"`
	CredentialID     string   `json:"credentialId"`
	VolumeID         string   `json:"volumeId,omitempty"`
	Isolation        string   `json:"isolation"`
	Network          string   `json:"network"`
	Features         []string `json:"features"`
	Limits           Limits   `json:"limits"`
	SourceURL        string   `json:"sourceUrl"`
}

type Limits struct {
	CPUs           int   `json:"cpus"`
	MemoryMB       int   `json:"memoryMB"`
	TimeoutSeconds int   `json:"timeoutSeconds"`
	OutputBytes    int64 `json:"outputBytes"`
	VolumeBytes    int64 `json:"volumeBytes"`
	Concurrent     int   `json:"concurrent"`
	Volumes        int   `json:"volumes"`
}

type Volume struct {
	DeletePending bool       `json:"deletePending,omitempty"`
	DirtySince    *time.Time `json:"dirtySince,omitempty"`
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	CreatedAt     time.Time  `json:"createdAt"`
	State         string     `json:"state"`
	LastBackupAt  *time.Time `json:"lastBackupAt,omitempty"`
	BackupError   string     `json:"backupError,omitempty"`
}

type File struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

type Deletion struct {
	ID      string `json:"id"`
	Deleted bool   `json:"deleted"`
}

// Snapshot includes optional readback evidence. A nil VerifiedAt means
// the server supplied no verification time. Invalid takes precedence.
type Snapshot struct {
	ID            string     `json:"id"`
	VolumeID      string     `json:"volumeId"`
	CreatedAt     time.Time  `json:"createdAt"`
	Automatic     bool       `json:"automatic"`
	Generation    uint64     `json:"generation,omitempty"`
	StateRevision uint64     `json:"stateRevision,omitempty"`
	VerifiedAt    *time.Time `json:"verifiedAt,omitempty"`
	Digest        string     `json:"sha256,omitempty"`
	Invalid       bool       `json:"invalid,omitempty"`
}

// JobRequest runs Command as argv inside the runner. An empty VolumeID
// selects a disposable workspace. Zero limits use the server defaults.
type JobRequest struct {
	VolumeID       string   `json:"volumeId,omitempty"`
	Command        []string `json:"command"`
	TimeoutSeconds int      `json:"timeoutSeconds,omitempty"`
	CPUs           int      `json:"cpus,omitempty"`
	MemoryMB       int      `json:"memoryMB,omitempty"`
}

type Job struct {
	Image          string     `json:"image"`
	CPUs           int        `json:"cpus"`
	MemoryMB       int        `json:"memoryMB"`
	TimeoutSeconds int        `json:"timeoutSeconds"`
	Network        string     `json:"network"`
	ID             string     `json:"id"`
	VolumeID       string     `json:"volumeId,omitempty"`
	State          string     `json:"state"`
	CreatedAt      time.Time  `json:"createdAt"`
	FinishedAt     *time.Time `json:"finishedAt,omitempty"`
	Stdout         string     `json:"stdout"`
	Stderr         string     `json:"stderr"`
	ExitCode       int        `json:"exitCode"`
	Truncated      bool       `json:"truncated"`
	Error          string     `json:"error,omitempty"`
	OperationID    string     `json:"operationId"`
	Cleanup        bool       `json:"cleanup"`
}

type Operation struct {
	ID         string     `json:"id"`
	Action     string     `json:"action"`
	ResourceID string     `json:"resourceId"`
	State      string     `json:"state"`
	CreatedAt  time.Time  `json:"createdAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Error      string     `json:"error,omitempty"`
}

// CredentialRequest optionally restricts a device credential to one existing
// volume. Leaving VolumeID empty grants normal access across the trust domain.
type CredentialRequest struct {
	Name       string `json:"name"`
	TTLSeconds int    `json:"ttlSeconds"`
	VolumeID   string `json:"volumeId,omitempty"`
}

type Credential struct {
	VolumeID  string    `json:"volumeId,omitempty"`
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	Revoked   bool      `json:"revoked"`
}

// IssuedCredential carries a one-time secret. Store Token separately.
// Ordinary JSON and formatted output omit it.
type IssuedCredential struct {
	Credential
	Token string `json:"-"`
}

func (c IssuedCredential) String() string   { return c.ID }
func (c IssuedCredential) GoString() string { return c.ID }

// Result identifies a single mutation. OperationID comes from X-Operation-Id.
// For example, canceling a job has a separate operation from starting it.
type Result[T any] struct {
	Key         string `json:"key"`
	OperationID string `json:"operationId"`
	Value       T      `json:"value"`
}
