<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Run a dedicated Kata node

Hardware execution is disabled by default. Keep shared hosting disabled until the operator has independently reviewed the host, image supply chain, tenant boundaries, lease issuer and VM destruction procedure, and tested them together on the target platform. A successful build or a Docker runtime name cannot establish those properties.

## Build and provision

Use a dedicated Linux amd64 or arm64 machine and an Engine used exclusively by this one node. Reserve capacity for one disposable VM and its overhead. The Docker host, node executable and guest image must agree on the [native architecture](node.md#prepare-the-host). A missing or incompatible host architecture blocks admission even when the executable can run under translation. The tagged node uses a local Docker Engine API v1.44 socket, cgroup v2, a Kata v2 shim and KVM. It has no Docker CLI, registry, ordinary-container or remote-engine fallback.

Build the two executables from the same reviewed source for the target architecture. For example, for Linux arm64 run

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -tags=sandbox_hardware -o sandbox-node ./cmd/sandbox-node
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -o sandbox-guest ./internal/hardware/cmd/sandbox-guest
```

1. Register exactly one dedicated runtime entry under `runtimes` in the daemon's actual configuration. Use `"sandbox-kata": {"runtimeType": "/opt/kata/bin/containerd-shim-kata-v2"}` with the absolute path to the approved shim. The entry permits no override options. Pin the file the shim actually loads. Verify its hypervisor, kernel, guest image, agent, isolation, lifecycle and measurement settings. Disable VM pooling, host shares, debug channels, passthrough devices, custom annotations and guest network interfaces. Enable guest seccomp and cgroup v2 controllers. Require a fresh VM for every attempt, including attempts using the same image.
2. Give the node service access to the required Unix sockets and `/dev/kvm` on that host. Access to the Engine is privileged. Keep signing keys and management credentials out of the service, require authenticated peer access at the verifier, restrict socket groups to the necessary services and prohibit other Engine clients. The backend requires a root peer, root-owned sockets without world write, canonical paths and root-owned directories without group or world write. Specify `/run/docker.sock` directly when `/var/run` is a symlink.
3. Place the static `sandbox-guest` binary at `/sandbox-guest` in the reviewed workload image, executable by `65534:65534`. Provide `/tmp` and `/workspace` directories. Use a minimal image with no volumes, ports, on-build actions, labels or environment overrides. The only optional image variable is `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`. The node supplies the gate entry point, arguments, working directory, `HOME=/tmp` and disabled health check. Do not embed credentials. Verify the release signature, build provenance, guest binary, image ID and repository manifest digest separately. Preload that exact platform image with its repository digest association before admission.
4. Configure the independent management verifier described below. This package implements the node client and guest gate. The operator supplies the independent trust service, its durable lease and proof store, actual platform measurements and its authorized control-plane transaction path. A missing verifier, unsupported platform or absent review blocks admission. No built-in test issuer or development bypass is available.
5. Provision the node and project policies with hardware isolation, capacity one, the correct architecture, the exact local image ID and current host and shared-hosting approvals. Follow [the node guide](node.md) for TLS, journal, identity and scheduler settings. Select `-runtime hardware -hardware-config /etc/sandbox/allowlist.json -docker-socket /run/docker.sock` and supply the approved `-image` and limits. Keep storage disabled. Hardware grants require `network=none` and reject every volume field, including partial references.

## Signed operator allowlist

Install three regular files together in a root-controlled directory. No path component may be a symlink. Use a separate offline Ed25519 policy signer. The local public key is a provisioned trust anchor. Protect its installation and rotation through independent configuration management.

| File | Contents |
| --- | --- |
| `allowlist.json` | UTF-8 JSON object, at most 64 KiB. Sign the exact file bytes including any final newline. |
| `allowlist.json.pub` | Standard padded Base64 of the 32-byte operator public key. |
| `allowlist.json.sig` | Standard padded Base64 of the detached 64-byte Ed25519 signature. |

The allowlist contains the following fields. Unknown fields are rejected. Use unique field names and UTC RFC 3339 timestamps. IDs and receipt references use 1 to 128 ASCII letters, digits, dots, underscores, colons or hyphens.

| Field | Required value |
| --- | --- |
| `version`, `nodeId`, `validUntil` | Integer `1`, exact scheduler node ID and review expiration. Approval must cover the whole attempt. |
| `socket`, `verifierSocket` | Distinct absolute local socket paths. The first must match `-docker-socket`. |
| `verifierKey` | Standard padded Base64 of the independent verifier's 32-byte Ed25519 public key, distinct from the operator policy key. |
| `daemon`, `shim`, `kataConfig` | Each is an object with `path` and `digest`. Use canonical root-owned regular files. The digest is `sha256:` followed by 64 lowercase hex digits of the file hash. The shim basename must be `containerd-shim-kata-v2`. |
| `image`, `repoDigest`, `provenance` | Exact Docker image ID in SHA-256 form, fully qualified `registry/repository@sha256:…` manifest reference and operator verification record ID. Tags cannot select images. |
| `projects` | Nonempty array of objects with unique `id` values. Optional `secretRef` identifies the one project-scoped lease the operator may issue. Omit it to prohibit secret delivery. The scheduler command cannot choose a reference. |
| `maxCPUs`, `maxMemoryMB`, `maxTimeoutSeconds` | Integer ceilings for the node flags. Ranges are 1–256 CPUs, 32–1048576 MiB and 1–86400 seconds. Pick limits consistent with measured capacity and the scheduler policy. |

The backend checks the signed bytes again before admission and launch. Drain and reconcile the node before rotating the policy, key, runtime, boot image, verifier or workload image. Restart with the new signed configuration. Expiry blocks new work and leaves cleanup possible.

## Execution boundary

Create reserves one slot, checks every container on the dedicated Engine and prepares an inert gate. The node journals its immutable ID before the only start attempt. Docker metadata contains identity labels and gate settings. Commands and credentials stay out of the journal, container config, logs and verifier requests. On launch the backend reinspects runtime, identifiers, image, process, privileges, limits, mounts and networking before and after starting the gate.

The workload runs as UID and GID 65534 with a read-only root, dropped capabilities, no new privileges, private IPC and cgroup namespaces, no restart or logging and no published ports. The guest checks effective seccomp, privilege, namespace, filesystem and cgroup controls. It adds a synchronized seccomp filter denying socket creation across address families, including VM sockets, and asynchronous socket submission. Unsupported guest controls abort execution.

CPU quota is the granted CPU count times a 100000 µs period. Memory equals the grant in MiB, with no extra swap. The profile caps process count at 128, file descriptors at 1024 and core size at zero. Writable scratch consists of bounded tmpfs at `/workspace` (64 MiB, 8192 inodes) and `/tmp` (16 MiB, 2048 inodes) with `noexec,nosuid,nodev`, plus 4 MiB private shared memory. Host binds, persistent volumes, custom devices and shared caches are prohibited. The guest enforces the absolute stop time. The external watchdog must also enforce the shorter renewable lease, even on node failure.

Only an independently approved, running VM can receive one length-prefixed frame over the Engine's upgraded stdin stream. The gate validates the frame, starts the exact argument vector without a shell wrapper and acknowledges startup. The workload inherits a read-only pipe as fd 3 containing up to 4096 bytes of short-lived material or immediate EOF. Standard input is empty and output is discarded. A workload can copy bytes it receives. Issue only a revocable, narrowly scoped credential whose validity ends with the authorized lease. Invalidate it on exit, failure, cancellation or expiry. Keep raw frames, credentials, command arguments and verifier response bodies out of logs and traces.

## Independent verifier protocol

Implement `POST /hardware/v1` over HTTP/1.1 on the configured Unix socket. A local root-owned relay may connect to an independent management service. Keep the signing key outside the node's trust domain. Verify the caller, current policy digest, boot and deployment independently. Match execution requests against the scheduler's authorized attempt and current lease. Never accept a node assertion as evidence of isolation or destruction.

The JSON request always binds `action`, `nonce` (32 random bytes in lowercase hex), `nodeId`, `bootId` (Linux boot UUID), `policyDigest` (SHA-256 of exact allowlist bytes), `image`, `repoDigest` and `provenance`. Job operations also bind `attemptId`, `projectId`, `runId`, `jobId` and the immutable `containerId` when known. Additional fields below are omitted when inapplicable. Use UTC RFC 3339 timestamps with up to nanosecond precision.

Return HTTP 200 with a JSON object of at most 16 KiB for approval. Set one `X-Sandbox-Signature` header containing standard padded Base64 of the Ed25519 signature over the following concatenation. Use the received JSON bytes directly, without parsing and reserializing them for signature generation.

```text
ASCII("sandbox-hardware/v1") || 0x00 || request_body || 0x00 || response_body
```

Each approval requires `approved=true`, a nonempty `hostReview` evidence ID and `validUntil` strictly in the future and at most 30 seconds ahead. Allow clock margin and return within five seconds. Deny with a non-200 status. Unknown fields, replayed signatures, unrecognized IDs and inconsistent approvals fail closed.

| Action | Independent checks and response |
| --- | --- |
| `ready` | Verify measured boot, patch status, exact running daemon, shim, effective Kata config, VMM, guest kernel and filesystem, image provenance, quotas, network denial, lease and cleanup controls. Confirm that the node has no unresolved prior guest. Return only common approval fields. |
| `lease` | Request includes `cpus`, `memoryMB`, `leaseUntil`, `stopAt` and optional `secretRef`. Confirm this exact freshly measured, isolated VM and effective limits before arming an independent kill and revocation deadline. Atomically consume the unique attempt authorization once. Return unique `vmId`, `leaseId` and `watchUntil` equal to `leaseUntil`. Include standard Base64 `secret` only for an approved reference. Never reissue after a lost reply. |
| `renew` | Request includes `vmId`, `leaseId`, `leaseUntil` and the unchanged `stopAt`. Match the durable scheduler renewal before the prior lease expires. Extend only this VM's watchdog. Return the same IDs and the new `watchUntil`, without secret bytes. An expired attempt cannot be revived. |
| `destroy` | Request includes `vmId` and `leaseId` when known. Resolve any unknown IDs through durable attempt records across restarts. Verify VM, VMM, writable storage and per-attempt key destruction, lease revocation and absence of pending launches. For a lost grant or create reply, independently prove absence for the same identity. Persist a stable receipt and commit `tx.attestDestruction(attemptId, receipt)` through the authorized management path before returning `erased=true`, `revoked=true`, `recorded=true` and `destructionReceipt`. Retry with the same receipt. |

## Recovery and acceptance

The backend removes only a matching journal identity by immutable ID. A missing ID permits a lookup by generated job name and exact labels. A local delete requires confirmed absence and empty inventory. A failed or interrupted create, launch, attach or proof request never permits a command replay. Keep the node quarantined and retain its journal until the independent authority confirms teardown and the control plane accepts the matching receipt. Reconcile a lost proof using the original attempt identity. Do not clear the journal, reassign the slot, substitute a Docker deletion result or downgrade isolation.

Run `go test ./internal/hardware/...` for contract, fault injection and guest-process checks. On Linux these include an unprivileged subprocess test of the additional socket filter. In an authorized, isolated hardware lab, verify distinct VM identities for mutually untrusted jobs, absence of network and host access, image replacement refusal, resource enforcement, lease expiry after worker loss, one-shot delivery and revocation, daemon interruption, stale or missing evidence, recovery across host reboot and independent destruction receipts. Record the platform review and evidence separately before enabling a pool.
