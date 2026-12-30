<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Run a dedicated Sandbox node

`sandbox-node` is the optional Linux execution worker for the [team control plane](../apps/control-plane/README.md). It polls the [scheduler's private node listener](../packages/control/README.md#node-transport) over mutual TLS. It opens no inbound port and uses a separate identity, journal and engine from `sandboxd`. Installing the standalone server leaves this service disabled.

For a prebuilt worker, use the [node packet and independent verifier](provenance.md#node-and-team-releases). Check the reviewed target and source digest before unpacking. Use the dedicated binary for ephemeral work and the storage binary only for the [storage profile](node-storage.md).

Each process runs one job at a time. Jobs are ephemeral by default. Assign a dedicated VM and Docker daemon to one approved trust domain. Reserve the daemon for the node and treat access to its Unix socket as host administrator access. Run only trusted workloads on this profile. A Docker container shares the host kernel. Keep public and mutually untrusted workloads off this pool.

## Prepare the host

1. Use Linux amd64 or arm64 with a non-root service UID and primary GID. Provide access to a root-owned local Docker Engine socket, API v1.44, `runc`, cgroup v2, seccomp, CPU quotas and enforced memory, swap and PID limits. Rootless Docker and user namespace remapping are unsupported. Restrict the socket group and keep parent directories root-controlled.
2. Preload and verify a native image with `/bin/busybox`, including `sh`, `read -d`, `read -t` and `timeout`, without declared volumes or credentials. Verify its provenance independently. Record the local image ID from `docker image inspect --format '{{.Id}}' IMAGE`. Use that exact lowercase `sha256:` ID in the project, node profile and worker. The worker never pulls an image. Compare `docker info --format '{{.Architecture}}'` with the worker binary and the image before enrollment. Docker may report `x86_64` for `amd64` or `aarch64` for `arm64`. An absent or incompatible host architecture prevents a ready heartbeat. If the host changes after that heartbeat, the worker returns the offer before requesting authorization to start. Drain and reconcile existing work before replacing the worker or image. The control plane can run on a different architecture.
3. Use a durable local filesystem supporting exclusive directory locks, atomic rename and file and directory sync. Allocate a new, empty, canonical absolute directory on first enrollment. Give the service account ownership and mode `0700`. Reserve it exclusively for the journal. Keep other files, including identity material, outside this directory. Monitor free space and inodes as receipts accumulate.
4. Use an internal TLS 1.3 endpoint, a trusted server CA bundle and a per-node client certificate with its own private key. Install the key as a regular, single-link file owned by the service account with mode `0600`. Protect certificate and CA files and their parent directories. Verify the scheduler certificate's name against its HTTPS origin. Synchronize clocks with the database and scheduler and monitor skew well below 250 ms.
5. Configure the control plane's `SANDBOX_NODE_*` listener settings on a restricted address. Provision a dedicated project policy, then use `node apps/control-plane/src/main.ts provision-node` with the [provisioning document](../apps/control-plane/README.md#node-endpoint) on standard input. Set `capacity` to `1`. Match the node ID, project pool, architecture, image and limits. Enroll the SHA-256 of the client leaf's DER bytes as lowercase hexadecimal without separators. Give each node a unique identity. The worker needs no database, user or service-account credentials.

## Build and start

From the reviewed source root, build for the intended Linux architecture with Go 1.25 or newer. The dedicated binary uses only the Go standard library.

```sh
CGO_ENABLED=0 GOWORK=off GOPROXY=off GOOS=linux GOARCH=arm64 \
  go build -trimpath -mod=readonly -o sandbox-node ./cmd/sandbox-node
```

Use `GOARCH=amd64` for x86-64. Supply the verified image ID as `SANDBOX_IMAGE_ID`. The origin contains only the scheme, host and optional port. The following example uses the default resource ceilings. Set them no higher than the actual reserved host capacity and match the scheduler policy.

```sh
./sandbox-node \
  -node-id dedicated-01 \
  -scheduler https://scheduler.internal.example:8443 \
  -ca /etc/sandbox-node/server-ca.pem \
  -cert /etc/sandbox-node/client.pem \
  -key /etc/sandbox-node/client.key \
  -state-dir /var/lib/sandbox-node/journal \
  -docker-socket /run/docker.sock \
  -image "$SANDBOX_IMAGE_ID" \
  -runtime dedicated \
  -max-cpus 1 -max-memory-mb 512 -max-timeout-seconds 300
```

The default socket is `/var/run/docker.sock`. The worker contacts only the configured scheduler origin and local socket. HTTP redirects and environment proxy settings are ignored. The private protocol uses `POST /node/v1` over HTTP/1.1. A process that is running can still be offline, draining or quarantined. Verify `ready` on the project's `GET /nodes` endpoint with operator access before assigning work.

The [optional hardware build](hardware.md) requires `-tags=sandbox_hardware`, explicit `-runtime hardware` and `-hardware-config`, a verified platform, signed operator policy and independent destruction evidence. A dedicated-only build rejects hardware selection. Unsupported hardware, a mismatched grant, or missing evidence cannot trigger a fallback to ordinary containers. Keep this path disabled until its separate acceptance gates pass.

## Opt in to persistent runs

The default binary and configuration advertise ephemeral execution only. They reject any volume, generation or head in a grant. Persistent execution requires **one trusted project, one dedicated node, one exclusive location and one slot**. Assign that location only to the enrolled node. The scheduler matches locations from provisioned profiles. The worker checks its operator-provisioned store binding locally. Never assign a second writer to this location or clone an active identity.

1. Follow [dedicated node storage](node-storage.md) to provision a new store and build both binaries from the same source. Use `-tags=sandbox_storage` for `sandbox-node`. Keep the root private to the trusted node account and its independent verifier. Provide a hard host storage quota and reserve space for immutable objects, the journal and temporary writes. Use a separate, empty, owner-only directory on a protected filesystem. Keep it disjoint from the journal, other nodes and `sandboxd`.
2. Match the store's node, project and location to the scheduler profile. Register the volume for that project and location with the privileged scheduler provisioning operation `registerVolume`. The calling identity also needs explicit access to that volume. Configure the approved node with all three additional arguments in the example below. A partial configuration, hardware runtime, unavailable store or binding mismatch prevents storage admission.
3. Preload a trusted image that also supplies BusyBox `sleep`. Require Docker's local volume driver with tmpfs support. Reserve additional host capacity for the holder (32 MiB memory limit and 0.1 CPU), the workspace, Docker and archive processing outside the advertised workload budget. Keep the engine exclusive to this trust domain.
4. Confirm the node reports `storage: true` in its authenticated inventory. During a leased persistent attempt the inventory carries its exact `volumeGeneration`. Ensure the independent verifier and [operator procedure](team-operator.md) are available before enabling volume submissions.

```sh
-store-root /var/lib/sandbox-node/store -store-project project-01 -store-location local-01
```

### Checkout and publication

- An authorized attempt consumes the exact generation once. A missing head denotes the initial empty tree. A subsequent checkout requires the independently confirmed digest. Mismatches, malformed grants and unavailable objects cannot fall back to an empty workspace.
- The node creates a named local tmpfs per attempt with a 64 MiB limit and 8,192 inodes. A fixed, networkless holder keeps it mounted. Only the holder and workload receive this scratch mount. No guest receives an authoritative path. The node streams verified tar data to the holder through the local Engine API, checks the holder's start time and mount before releasing the command, then verifies a successful exit and removes the workload before snapshotting.
- The snapshot preserves regular files, directories, contents and executable bits subject to the [archive limits](node-storage.md#transfer-and-publication). The persistent scratch mount requests `nosuid,nodev,noexec`. Links, special files, unsafe paths, incomplete streams or an interrupted holder block publication. Failure, cancellation and process loss discard uncommitted scratch. A cancellation that arrives after a committed publication cannot roll it back.
- The journal records `publishing` with the candidate digest before the single `publishVolume` request. The scheduler checks the live attempt, exact generation and previous digest (JSON null for the first write). The node records `published` only on an acknowledged revision. A lost reply leaves the candidate for operator reconciliation. Restart can remove resources, never publish or replay a command.

### Require an independent fence

After removing and checking the workload, holder and scratch volume on the original engine, the node records `cleaned` and keeps the slot occupied. The job can still appear running or canceling. A stop order alone cannot release it. The scheduler rejects an unfenced finish. No node credential can issue a fence.

1. Obtain the current attempt, generation and authoritative head independently from the scheduler. Check the journal and commit history. For an uncertain publication, establish whether the pointer advanced before proceeding. Keep the volume blocked while any effect is unknown.
2. Run [`sandbox-store verify`](node-storage.md#verify-removal-and-review-the-manual-fence) independently on the trusted host, including after failures and interrupted starts. Verify the full result, exact generation, volume, head and cleanup receipt. Preserve the evidence. A local removal record alone does not authorize reuse.
3. Follow the separate [operator plan and review](team-operator.md#verify-and-apply-one-change) for `fence`. Include the run and node IDs with the verifier's matching proof. Only a reviewed scheduler fence can advance the generation. While the attempt is still live the scheduler can accept the node's subsequent finish. Check cleanup and usage before another write.
4. Allow time for human review. Renewal cannot pass `stopAt` and cancellation can prevent renewal. Expired or uncertain attempts can require operator `resolve` in recovery followed by reconciliation and `rejoin`. Lease expiry, process death and missing inventory are insufficient evidence of revocation. If the original host or store is unavailable, freeze admission until the old writer is independently fenced and the exact recovery point has been verified.

## Execution and recovery

- The node checks the local daemon, image and inventory before advertising capacity and again before consuming an offer. It polls orders every second and sends heartbeats and renewal requests every ten seconds. A grant lasts at most 30 seconds and cannot extend past `stopAt`. A missing or inconsistent order, rejected renewal or loss of control interrupts execution. Poll failures back off up to eight seconds.
- The timeout covers admission of the guest, execution, teardown and reporting. The node reserves 250 ms for uncertainty plus 20 percent of the timeout, capped at an additional 1.5 seconds, for final cleanup and reporting. Size timeouts to include startup and this reserve. The guest also has an independent BusyBox timeout and a watchdog on the private control stream. A stuck host, unexpectedly slow cleanup or lost reply may still need recovery.
- The worker writes the attempt and job identities before asking once for a command. It syncs the grant metadata and immutable container ID before starting the inert guest. A fixed BusyBox program reads arguments once from a private stream and executes the argument vector. The worker never evaluates user commands on the host. Arguments, keys, tokens and guest output stay out of the journal and Docker job configuration. Commands can be visible to privileged process observers. Keep secrets out of job arguments.
- Jobs use UID and GID 65534, a read-only root, no capabilities, no new privileges, private IPC and cgroup namespaces, no host mounts, no external network, no published ports, no restart and no Docker logs. Each has a limit of 128 processes, a 64 MiB workspace with 8,192 inodes, 16 MiB of temporary space with 2,048 inodes and 4 MiB of private shared memory. The project gets status and usage. The worker exposes no job output stream. Workspace data survives only on the explicit persistent path above.
- On an ephemeral dedicated worker's final lease, a delayed response to the single launch report can arrive during teardown. The worker allows the report until 350 ms before expiry at most, subject to the original connection timeout and shutdown. While acknowledgment is outstanding it reserves up to one second for exit verification before that deadline, capped at half the remaining reply window when the report begins. A prompt acknowledgment keeps the usual execution cutoff. A delayed reply cannot extend the lease or restart a stopped job. The worker checks the job, node, run, project and status before recording measured usage. Persistent volumes and hardware workers keep their original start protocol.
- Cleanup verifies the original engine, job identity and empty node inventory, including stopped containers. The journal records a unique cleanup receipt before reporting completion. A live worker that failed before calling the backend start method can prove zero execution time after verified cleanup. A start error, a lost acknowledgement or a recovered inert journal entry alone cannot prove zero. For confirmed starts, duration comes from guest runtime timestamps. On cancellation or timeout the dedicated worker waits for exit while checking engine identity. It checks ownership and matches the exit code against the inspected state before recording a duration. A missing measurement still requires verified removal and an empty inventory. Unknown durations remain uncharged with a budget hold until the operator reconciles them using independent evidence.

### Slow or missing Docker replies

Creating an inert Docker resource and starting it are separate operations. Before sending a create request, the worker saves `allocating` for a scratch volume, `staging` for its holder or `creating` for the workload. The worker lets that one request finish for up to ten seconds, even if the execution cutoff passes while Docker registers the object. The combined attach and start operation has a ten-second ceiling shortened by the execution deadline and current lease. The node never retries a start or releases the command after the cutoff.

After a lost create reply or restart, an empty listing can precede registration. The worker waits for the exact owned object on the original daemon and records its identity before removal. If the request never reached Docker, the attempt can stay pending. Keep the node isolated and follow scheduler recovery with independent evidence. Before a downgrade drain the node and settle these new transient phases with the current worker. Older workers reject an unfamiliar phase. Existing settled receipts and the completion format are unchanged.

During cleanup a lost transport reply can trigger one additional read of the daemon identity, guest or final inventory within the original cleanup deadline. If a workload deletion reply is lost, the worker checks the same daemon and exact container ID for absence. It still requires an empty inventory, including stopped containers. Conflicting identity, a remaining container or unavailable proof keeps the journal pending. Inspect the reported stage and restore access to the original engine. Do not delete the journal or issue a replacement job to resolve an uncertain attempt.

An exit reply already in flight can arrive during identity checks, inspection or removal. The original cutoff still triggers forced removal. A delayed reply contributes a duration only with a matching launch acknowledgment, exit code and valid runtime timestamps from the owned, exited container. A missing or conflicting reply leaves the duration unknown. Use the [duration review procedure](team-operator.md#reconcile-held-execution-time) for the hold.

### Upgrade the measurement protocol

Deploy all control replicas first. The node checks for the optional capability on a matching startup acknowledgment. When available, it writes the observed runtime start beside the measured duration in the durable completion. Older control planes receive the original fields. Older nodes can still report their existing receipts. Check [the protocol and clock bounds](../packages/control/README.md#node-transport) before reconciling an unknown measurement.

Drain and reconcile new receipts before rolling back either side. Earlier binaries can reject a journal or completion containing the new field. Preserve the journal, use a compatible worker and listener to settle pending attempts, and retire the node identity before switching to an older journal reader. Never strip a timestamp or move an old charge to another period without original evidence and a reviewed adjustment.

### Drain, stop and recover

1. Request `POST /v2/projects/{projectId}/nodes/{nodeId}/drain` through the management API with operator authorization, a fresh idempotency key and the quoted node revision in `If-Match`. Verify `draining`. Existing work can finish or be explicitly canceled. Wait for zero active assignments and confirmed cleanup. For a multi-project pool use the privileged pool drain procedure described in the scheduler guide.
2. Send `SIGTERM` and allow at least 45 seconds for shutdown. Stopping an occupied node interrupts the job. The node uses a fresh bounded context for removal even when the scheduler is unavailable. Keep its journal and original engine together across restarts. Drain before key rotation or daemon upgrades, then re-enroll the new certificate fingerprint and restart the node.
3. On restart the worker takes the journal lock and verifies checksums, ownership, permissions and the pending attempt before new admission. It removes any journaled guest that may have started and checks orders against the journal. It returns unconsumed offers and never restarts a consumed command. An unconfirmed finish remains `cleaned` while reconciliation is possible. A missing order can leave an `unresolved` receipt and trigger quarantine.
4. On a quarantine, a stale report, a missing journal, an engine identity change or a database restore, freeze affected scheduling and follow [scheduler recovery](../packages/control/README.md#storage-and-failure-recovery). Compare attempt IDs, cleanup receipts and independently verified resource inventory. Resolve outstanding attempts, verify the node has no active grants, and obtain operator approval for rejoin. Do not delete or edit receipts to regain capacity. Retain them as replay protection for the lifetime of the identity and protect backups against rollback.

## Verify in isolation

Run these commands from the source root on a dedicated non-root Linux test host. Preload a reviewed `alpine:3.22` in the local Docker daemon. Use a new, private test directory for `out` and `TMPDIR`. The Linux tests use a temporary mTLS scheduler to exercise loss of replies, duplicate offers, process death, lease refusal, cancellation and cleanup. The process-loss test kills only a child it launches. The delayed-response test withholds the launch reply until a separate engine inventory observes removal, then tests a matching reply and a lost reply under the same three-second grant.

```sh
export CGO_ENABLED=0 GOMAXPROCS=2 GOWORK=off GOPROXY=off
out=$(mktemp -d)
export TMPDIR="$out"
export SANDBOX_NODE_BIN="$out/sandbox-node"
go build -mod=readonly -p=1 -o "$SANDBOX_NODE_BIN" ./cmd/sandbox-node
SANDBOX_TEST_NODE=1 go test -mod=readonly -count=1 -p=1 -parallel=1 \
  -timeout=2m -v ./internal/node ./cmd/sandbox-node
```

For the full chain, install the locked workspace dependencies. Use Node 24, OpenSSL 3 and a disposable loopback PostgreSQL instance. Supply `SANDBOX_TEST_DATABASE_URL` through the protected test environment, with a username, `127.0.0.1`, database name and no query parameters. The login needs permission to create and drop its own schema. Run the following in the same shell, setting `SANDBOX_TEST_ARCH` to `amd64` on x86-64.

```sh
SANDBOX_TEST_NODE=1 SANDBOX_TEST_ARCH=arm64 \
  SANDBOX_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' alpine:3.22)" \
  node apps/control-plane/test/node-linux.ts
```

The [fixture](../apps/control-plane/test/node-linux.ts) migrates a random private schema and starts the production Hono app and scheduler on separate loopback listeners. It uses a signed synthetic OIDC issuer, disposable TLS identities and a short-lived service account. It exercises HTTP admission and replay, status, success, failure, timeout, renewal, active cancellation, drain and queued cancellation. It compares ledger entries, released reservations, node journal receipts and PostgreSQL records. The exercise has a 90-second deadline plus bounded shutdown. Shutdown removes the credentials and private schema. If the test host is forcibly stopped, reconcile only the printed test node and schema before removing any residue.

For the opt-in storage rehearsal, use the same isolated host and test database. Build the dedicated worker with storage and the independent verifier together. These commands also exercise the earlier ephemeral HTTP cases on the storage-enabled node.

```sh
export SANDBOX_STORE_BIN="$out/sandbox-store"
go build -mod=readonly -p=1 -tags=sandbox_storage -o "$SANDBOX_NODE_BIN" ./cmd/sandbox-node
go build -mod=readonly -p=1 -o "$SANDBOX_STORE_BIN" ./cmd/sandbox-store
SANDBOX_TEST_NODE=1 go test -mod=readonly -tags=sandbox_storage -count=1 -p=1 \
  -parallel=1 -timeout=100s -run '^TestLinuxDockerNodeStorage$' -v ./internal/node
SANDBOX_TEST_NODE=1 SANDBOX_TEST_STORAGE=1 SANDBOX_TEST_ARCH=arm64 \
  SANDBOX_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' alpine:3.22)" \
  node apps/control-plane/test/node-linux.ts
```

The Linux test covers a parked restart, two generations of file data, rejected links, nonzero exit, abrupt process loss and a stale generation. The HTTP storage run allows 120 seconds plus shutdown. It checks two publications and cancellation with an unchanged head, competing-writer refusal before fencing, a separate verifier process, the actual operator CLI and seven settled Docker receipts. The fixture generates a synthetic reviewer identity scoped to the disposable test schema. It exercises the signing protocol only. Production approval always requires independent human review.

### Interrupt a running node

Use the same disposable host, database, image and environment as the full-chain run. In a **separate invocation**, set `SANDBOX_TEST_PARTITION=1` to select one unresolved attempt instead of the normal settlement cases. Leave the flag unset for the original four or seven settled jobs. The following example assumes the ephemeral worker and an arm64 host.

```sh
SANDBOX_TEST_NODE=1 SANDBOX_TEST_PARTITION=1 SANDBOX_TEST_ARCH=arm64 \
  SANDBOX_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' alpine:3.22)" \
  node apps/control-plane/test/node-linux.ts
```

For the volume case, build both storage binaries as above, keep `SANDBOX_STORE_BIN` exported and add `SANDBOX_TEST_STORAGE=1` to this invocation. The split occurs during a long command with an unpublished workspace. After reconnection the test replays a publication using the expired writer's actual generation and expects HTTP 409 `fenced`, an unchanged head and generation, and HTTP 409 `volume_busy` for a second writer.

The fixture routes only the worker's private TLS connection through a test-owned loopback TCP relay. Once the API reports a running job and the journal records its Docker ID, it closes existing connections and refuses retries. It keeps the public API and the normal expiry sweep running. It waits through a full lease, checks local removal and requires `lease_lost`, `recovery`, quarantine, an occupied slot and the original budget hold. It never changes a database clock, lease, host route or firewall.

After restoring traffic, the test waits for the worker's authenticated inventory before replaying stale reports with the disposable certificate. Expect a stop order, denial of a second grant, audited stale start, renewal and finish, a single admission and start intent, one unchanged Docker ID and no usage charges. HTTP retries during and after the cut must return the original operation. No operator resolution is issued. The local journal stays `cleaned` and the scheduler retains the hold until the private schema is dropped. Allow 120 seconds plus shutdown.

This exercise covers loss of the node's control channel and its return to quarantine. It does not prove physical network isolation, safe reassignment to a second writer, operator readmission, database failover or recovery of the final charge. Follow the separate recovery procedure before releasing a real slot.

### Operator recovery and reentry drill

Use `SANDBOX_TEST_REENTRY=1` in place of `SANDBOX_TEST_PARTITION=1` above. This includes the partition and extends the deadline to 210 seconds. Repeat with `SANDBOX_TEST_STORAGE=1` and the storage binaries for a volume. Use an exclusive disposable Linux daemon on `/var/run/docker.sock` with the Docker CLI and recent events available. Missing or ambiguous lifecycle events fail the drill.

The fixture uses a temporary synthetic reviewer to exercise operator plans, signed approvals and receipts. It rejects an early rejoin and checks a single start, exit and removal on the original engine. The volume case also rejects resolution before independent storage verification and fencing. The hold stays at 135 micros through fencing. Resolution uses the recorded duration or, only for this drill, the observed Docker start-to-exit interval. The test checks the interrupted charge and zero remaining hold. Never infer runtime from lease expiry or use these synthetic approvals for production recovery.

A fresh empty inventory from the same boot must precede approved rejoin. A distinct command must then complete on that worker with no occupied slots or outstanding reservations. The storage variant checks generations 1 through 4 across the two allocations and fences, rejects the retired writer and verifies that the interrupted workspace was discarded. The partition-only run still stops with the hold outstanding.

### Separate acceptance gates

This rehearsal covers a single dedicated node and a single database. Before enabling a production pool, verify a real enterprise identity provider, two organizations, multiple control-plane instances, three independent nodes, database failover, partition and rejoin, an isolated restore with independent storage fencing, and the 48-hour workload and recovery objectives. Verify hardware isolation, destruction attestations, separate failure domains, cost reconciliation and independent security review before any shared hosting. The worker makes no live-provider, high-availability or billing guarantee.

Retain the [core license](../LICENSE), notices and matching source for the worker, scheduler and active backend when distributing or operating the service.
