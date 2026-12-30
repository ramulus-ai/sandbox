<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Persistent workspaces on a dedicated team node

Use this opt-in adapter for **one trusted project, one storage location and one dedicated Linux node**. The scheduler owns each volume head and generation. The node receives a verified copy of an immutable object and can propose a new digest. The workload has no access to the object directory, scheduler credentials, node journal or Docker socket.

Keep storage disabled for general pools, hardware-isolated runtimes and untrusted multi-tenant hosts. The host administrator, service account and Docker management plane are trusted. A checksum cannot protect against a compromised administrator. Local storage provides no replication or remote fencing. A lease timeout alone cannot establish removal.

## Provision a new location

Build both commands from the same reviewed source. The `sandbox_storage` build tag opts the dedicated node into storage support. Keep the default binary and configuration on other nodes.

```bash
CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go build -mod=readonly -trimpath \
  -buildvcs=false -tags sandbox_storage -o sandbox-node ./cmd/sandbox-node
CGO_ENABLED=0 GOPROXY=off GOTOOLCHAIN=local go build -mod=readonly -trimpath \
  -buildvcs=false -o sandbox-store ./cmd/sandbox-store
```

1. Independently confirm the dedicated pool, node ID, project, storage location, pinned image and trust domain. Use one execution slot. Require the approved network, quota, storage and isolation gates.
2. Use a local filesystem supporting advisory directory locks, hard links, atomic rename and directory sync. Apply a hard host storage quota. Monitor available bytes and inodes. Reserve space for retained objects and one in-progress write. Each changed tree can consume another complete object. Keep encrypted backups with a matching scheduler recovery point.
3. As the service account, choose two new, separate absolute paths under protected parents. Set `store` and `journal` to these paths. Neither may contain symlinks or overlap the other, a shared mount, the checkout or single-host data. Set `node`, `project` and `location` to the registered values. Initialize once.

```bash
set -eu
umask 077
mkdir -m 700 "$store" "$journal"
binding=(-root "$store" -node-id "$node" -project-id "$project" -location "$location")
./sandbox-store init "${binding[@]}"
```

4. Add `-store-root "$store" -store-project "$project" -store-location "$location"` together to the node's startup arguments. Keep `-runtime dedicated`, `-node-id "$node"`, `-state-dir "$journal"` and the enrolled scheduler, image and mTLS settings. Confirm the storage capability before assigning work. A partial grant, different project or unavailable store must block the persistent run. Never retry it as an ephemeral job.

Initialization refuses a nonempty directory. Opening the store never creates a missing root, repairs a binding or cleans old staging. A fresh identity is unique even if the same identifiers are reused. Preserve `identity.json`, generation records, objects and the node journal together.

## Transfer and publication

- Each grant identifies a node, project, volume, positive decimal generation, run, attempt, job and expected head. The first empty workspace has a null scheduler head. A later checkout must match the independently confirmed head and use a higher generation. The generation is consumed durably before streaming. A partial transfer cannot authorize another start.
- Each `sha256:` digest covers the exact stored bytes, including the format, store identity, node, project, location, volume and normalized tar. Before emitting a nonempty checkout the store verifies the opened inode, ownership, permissions, single link, filesystem, binding, archive structure and full digest. It never resolves an archive path on the host.
- Only the workload and its trusted staging helper use the attempt's temporary workspace. The store accepts a single uncompressed tar of regular files and explicit parent-first directories. It preserves contents and the executable bit. Directories and executable files become mode 0700, other files 0600, with UID and GID 65534. Links, devices, traversal, special permissions and extended attributes are rejected.
- The limits are 64 MiB total file data including any single file, 8,191 entries including directories, 128 MiB of framed input and 16 MiB of names. Relative UTF-8 paths have at most 64 components, 4,095 bytes total and 255 bytes per component. Backslashes, colons, control characters and dot components are forbidden. End the stream immediately after the two tar end blocks. The tmpfs can fill sooner because of filesystem allocation.
- After workload removal a snapshot can be submitted once for the exact checkout. The store writes privately, syncs the file and publishes under a new digest without replacing any existing object. It verifies an existing object before reuse. Only the control plane can advance the pointer by comparing prior head, generation, attempt and live authorization. Never retry an uncertain publication or treat the newest object as authoritative.

## Verify removal and review the manual fence

An independent operator must reconcile every persistent attempt, including failed and interrupted attempts that consumed authorization. Keep admission stopped for the volume. Wait for the node to remove the workload, helper and scratch volume and persist its terminal receipt. For an uncertain publication, compare scheduler history, current volume revision, generation, attempt and journal. Establish the actual committed head and rule out an in-flight update before proceeding. Keep the volume in recovery if the outcome is unclear.

Upgrade `sandbox-store` before enabling execution timing on the node. A current verifier reads both historical receipts and receipts with `executionStartedAt`. When present, the start is a UTC timestamp with millisecond precision and is bound to a measured duration, a container ID and a stop deadline. A zero duration is valid. If an older verifier rejects the record, keep the volume blocked and rerun verification with the matching tool. Never remove fields or recompute the journal checksum.

Use a trusted verifier with access to the private store and journal as their owning account. Set `socket` to the same protected local Docker socket. Obtain `attempt`, `volume`, `generation` and `head` independently from the control plane. Supply the literal `empty` only for a confirmed null pointer. A digest includes the `sha256:` prefix. Choose a new private `evidence` filename outside both directories.

```bash
set -eu
umask 077
binding=(-root "$store" -node-id "$node" -project-id "$project" -location "$location")
(
  set -C
  ./sandbox-store verify "${binding[@]}" -state-dir "$journal" \
    -attempt-id "$attempt" -volume-id "$volume" -generation "$generation" \
    -head "$head" -docker-socket "$socket" > "$evidence"
)
```

Accept only complete JSON from a successful command. The verifier checks the terminal version-1 journal checksum and binding, rechecks the selected object and compares the Docker daemon ID before and after positive inventories of **all** containers and volumes. It checks stopped containers, recorded IDs, names, labels and scratch mounts. It rereads the journal before recording local removal under the generation lock. A verified interrupted attempt that never reached checkout also consumes its generation. A missing API route, changed daemon, inventory warning, stale generation or remaining resource blocks the proof. The verifier issues only local Docker GET requests.

1. Review the reported node, location, project, volume, run, attempt, job, generation, engine, absent resources, cleanup receipt, journal checksum, observation time, previous head, candidate, publication revision and confirmed head. A candidate without a publication revision leaves the outcome uncertain until independently reconciled. Preserve the evidence. Its SHA-256 receipt binds the local observations to this store. It supplies neither a digital signature nor proof of remote power loss.
2. Independently reconfirm that the scheduler still has the same attempt, generation and committed head. Submit the reviewed `manualFence` object through the privileged scheduler `fence` operation. Its method is `storage_revoked`. The CLI and node never submit a fence. Recording local removal leaves the scheduler generation and reservation unchanged.
3. Reconcile completion or use the authorized recovery procedure if the lease expired. Verify that the old generation cannot publish. Resume admission only when the scheduler and host agree. Verify the next higher generation against known file hashes.

## Restart and quarantine

Restart with the original journal, store and binding. An issued, partially streamed, saving or stored generation remains spent. Lost authorization or publication responses never authorize replay. Quarantine on a missing or changed root, damaged object, leftover `.pending` file, conflicting journal, missing mount or unexplained scratch. Preserve the original filesystem and evidence. Never adopt or delete another node's scratch, edit generation files or initialize over a lost mount.

If the original host is unavailable, the local verifier cannot establish removal. Keep the volume blocked until an independent management authority proves that storage access was revoked or that the old node stopped and storage was unmounted. Restore the matching objects, identity, journal and scheduler recovery point under a reviewed recovery plan. Reconcile subsequent writes and revocations and verify exact object and file hashes before enabling a replacement. No automatic garbage collection or cross-node migration is provided.
