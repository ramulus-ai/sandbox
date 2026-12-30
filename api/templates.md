<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managed template jobs

Use this [HTTP v1](README.md) extension only when `GET /v1/info` advertises `templates`. It requires an operator catalog, a backend that enforces managed execution and an approval visible to the active Bearer credential. A missing feature leaves ordinary preloaded-image jobs available as a separate user choice. Never retry a template request as an ordinary job.

## List and run

`GET /v1/templates` takes no parameters. Its `items` array contains the approved `id`, `version`, `name`, `volumeIds`, `image`, `architecture`, `packageManager`, `workdir`, `lockFile`, `lockSHA256`, `tempMB`, `artifacts` and `excluded` fields. A single-volume credential sees only its own volume ID and the applicable templates. The operator command and private policy stay on the server. A listed image may still be unavailable at execution time.

Send `POST /v1/template-runs` with a new `Idempotency-Key` and the exact identifiers from one listing. The request requires `templateId`, `version` and `volumeId`. The [normal job limits](README.md#tasks-and-interactive-access) are optional. For a template with a [verified input](#verified-input), also send the advertised `inputSHA256`. Omit this field for offline templates.

```json
{
  "templateId": "web",
  "version": "1",
  "volumeId": "vol_11111111111111111111111111111111",
  "cpus": 1,
  "memoryMB": 512,
  "timeoutSeconds": 120
}
```

A `202` response is a standard job with `templateId`, `templateVersion`, the approved local image ID and `network` set to `none`. Check `GET /v1/jobs/{id}` for the result. Use the normal job cancellation and [operation recovery](README.md#recover-a-mutation) routes. The action is `template.run`. A duplicate request may return 409 `pending` during admission. An admitted request replays the same job under the same credential and key while the approval remains available. A changed request under the same key gives 409 `key_conflict`. If an approval is withdrawn, the existing operation and job remain available subject to normal authorization.

| Failure | Meaning |
| --- | --- |
| 400 `invalid_request` | Missing identifiers, duplicate or unsupported inputs, or invalid resource limits. Clients cannot override command, environment, image, mounts or networking. |
| 404 `not_found` | The feature, version, volume or approval is unavailable in this scope. |
| 409 `busy` | The volume is in use or awaiting cleanup. |
| 409 `template_mismatch` | Check source safety, volume quota, excluded paths and the lockfile digest. |
| 429 `concurrency_limit` | All job slots are reserved. |
| 503 `template_unavailable` | Verify the local Docker engine, image ID, architecture and approval labels. |
| Job failed during installation | Check the pinned pnpm version, manifest, lockfile and preheated packages. Installation failure stops the build without enabling network access. |
| Job failed with `artifact_check_failed` | Inspect the declared outputs and volume limits. A successful guest exit alone does not confirm publication. |

## Operator approval

Pass `-templates FILE` to `sandboxd` and restart to change approvals. Omit it to withdraw the feature. Use a regular, private JSON file owned by root or the service user, with a single link and no group or public write access. Keep it outside all volumes in a directory controlled by the operator. The file limit is 1 MiB and the catalog accepts 1–128 entries. The following example uses illustrative IDs and digests. Replace them with values from the actual installation.

```json
{
  "trustDomain": "example",
  "items": [{
    "id": "web",
    "version": "1",
    "name": "Offline web build",
    "projectId": "site",
    "volumeIds": ["vol_11111111111111111111111111111111"],
    "image": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
    "architecture": "arm64",
    "packageManager": "pnpm@10.28.1",
    "workdir": ".",
    "lockSHA256": "3333333333333333333333333333333333333333333333333333333333333333",
    "tempMB": 128,
    "command": ["node", "build.cjs"],
    "artifacts": ["dist/report.txt"]
  }]
}
```

Use short identifiers made of letters, digits, dots, underscores and hyphens beginning with a letter or digit. Versions are fixed strings of one to three dot-separated numeric components. Each volume must be approved by exact ID for a single project. Keep independent trust domains on separate installations. A changed executable environment, project, dependency digest, limit or output policy requires a new template version. The service persists these version bindings. Display names and volume allowlists can change independently.

`workdir` is `.` or a safe relative directory in the volume containing `pnpm-lock.yaml` and its project. The job receives only this subtree. The command is an operator-selected argument vector. Provide up to 32 relative, non-overlapping regular files in `artifacts`, or omit the field for a report-only job. Reserve these names for generated files. Any previous copies are removed from the disposable build tree before installation. Work and output paths use ASCII letters, digits, underscores, dots, hyphens and slash separators. Directory traversal, absolute paths, caches and replacing the project manifest or lockfile are forbidden.

## Prepare the immutable dependency layer

1. Use a trusted Linux build environment for the target architecture (`arm64` or `amd64`). Pin Node and an exact pnpm version in the image. Include `/bin/sh`, `cp`, `rm`, `mkdir` and `dirname`. Ensure the binaries and seed store are readable by the service UID. The image must have no declared Docker volumes and must run with a read-only root, no network and no privileges.
2. Use a clean, reviewed project copy. Record the lowercase SHA-256 of the exact `pnpm-lock.yaml` bytes. In a separate provisioning environment with approved dependency access, populate a fresh store using the command below. Verify package integrity, licenses and the absence of credentials. Include only the verified store at `/opt/ramulus/pnpm-store` in the final image. Exclude build credentials, registry configuration, source, working directories and host caches.
3. Set the four image labels below for this environment. Preload the image on the runner. Record the exact local `docker image inspect --format '{{.Id}}'` value, including `sha256:`, in the catalog. Mutable tags are rejected. Each trust domain, project, architecture, pnpm version and lock digest must use its own matching image. The image ID covers the dependency layer.
4. Run `sandboxd -check -templates FILE` with the same data and default-image options as the service. This checks the engine, local images, labels and catalog. Start the service and run a real offline build to verify that all required packages are present. Use new approvals for environment changes. Never give a job credentials or access to a shared writable store.

Provision the store on the build machine from the chosen project directory with

```sh
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
  --verify-store-integrity --store-dir /opt/ramulus/pnpm-store
```

| Required image label | Exact catalog value |
| --- | --- |
| `dev.ramulus.sandbox.trust-domain` | `trustDomain` |
| `dev.ramulus.sandbox.project` | `projectId` |
| `dev.ramulus.sandbox.package-manager` | `packageManager`, including `pnpm@` |
| `dev.ramulus.sandbox.lock-sha256` | `lockSHA256` |

## Verified input

For a build that needs one public data file, approve a fixed download before the guest starts. Keep the dependency store preheated. The container still uses `--network=none` and pnpm stays offline. This feature provides no general guest egress, upload, private registry access or network proxy.

1. Select an independent public HTTPS mirror outside every management and tenant network. Require a verified route and restrict the host firewall to this service's approved destination. The service cannot infer the identity of networks behind public addresses, tunnels or address translation. Leave the feature off if isolation is uncertain. The mirror observes timing and the service address.
2. Choose a new template version. Add the following `fetch` field alongside the existing project, image and volume approval. Replace all example values with the reviewed host, dedicated public IPv4 address, fixed file path, independently checked SHA-256, exact byte length (1–4,194,304) and UTC expiry. The documentation address below is deliberately rejected. Keep the private catalog on a local filesystem. Never put credentials in the path.

```json
{
  "fetch": {
    "host": "mirror.example.org",
    "ipv4": "192.0.2.10",
    "path": "/builds/fixtures-v1.bin",
    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "bytes": 4096,
    "expiresAt": "2030-01-01T00:00:00Z"
  }
}
```

3. Set `-template-fetch-ip` to the exact approved public IPv4 address alongside `-templates`. Run the same configuration with `-check` before starting the daemon. Preflight checks the local catalog and image without contacting a mirror. An absent flag, a different pin or an expired grant hides the associated templates. Changed fetch settings require a new version.
4. Check that both `templates` and `template-fetch` appear in the current scope. The listing adds `inputSHA256` and `inputBytes`. Show the user the download before selection. Include the exact digest in the run request. No URL, header or destination is accepted. Old clients without the digest cannot start such a build. A successful admission returns the requested digest. A failed transfer ends the job with `input_unavailable`, without starting the guest or retrying the GET.
5. Read the verified file at `/tmp/ramulus-input` during the approved command. The service uses a separately charged scratch volume and the guest moves the input to temporary memory. The file is public to the build. Code can copy it to outputs. Do not use secrets. Reserve `.sandbox-input` at the root of the staging area.

The service issues one direct HTTPS GET to the pinned IPv4 address on port 443 with certificate validation against the configured host. It ignores proxy settings, performs no mirror DNS lookup and follows no redirects. Paths have no query or fragments. Private, loopback, link-local, shared, reserved, directly attached and special platform addresses are excluded. Only an unencoded 200 response with the exact Content-Length and digest is accepted. Transfer time is bounded by 15 seconds, approval expiry, device expiry and the job deadline.

To withdraw a grant, atomically replace the catalog with one omitting the approval or the authorized volume, or remove it entirely. Active transfers recheck authorization every 200 ms and before handoff. A credential revocation or job cancellation also stops the request. The listing reflects the startup catalog until restart. A stale selection is checked again before execution. Revocation cannot recall bytes already delivered. Cancel a running job if it must stop. Drain and restart without the flag to remove the capability. Keep the offline template under its own version for rollback.

## Storage, backup and restore

The job reads `/source` through a read-only, non-recursive bind. It copies source into an empty `/workspace` and the image seed into an empty `.pnpm-store`. The workspace, `node_modules`, `.pnpm-store` and `.cache` each have an independent temporary filesystem capped by `tempMB` (8–1024 MiB each). The job memory limit still applies. Size both limits for installation and the build. Preexisting excluded names anywhere in the source subtree prevent admission. Move those files deliberately before retrying.

The runner checks the pnpm version, installs from the private store with `--offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile --verify-store-integrity --package-import-method=copy`, then runs the approved command. Project code runs inside the job's isolation boundary. Only declared files from a validated private `/output` tree can be copied back after successful execution and confirmed container removal. Publication is atomic per file. If storage fails partway through a multi-file publication, inspect the volume before retrying. Apply a host filesystem quota to the service data directory to bound staging space during a run.

Temporary filesystems disappear with the container. Unconfirmed cleanup keeps the volume fenced. Recovery never repeats the build or publishes from uncertain scratch data. Snapshots and exports revalidate the persistent tree under the existing [archive rules](archive.md). They contain source, lockfiles and published artifacts. No managed dependency mounts, build caches, preheated image layers or template approvals are archived. The archive format and ordinary file handling are unchanged.

To verify recovery, save source and output digests, restore a snapshot into a new volume, explicitly approve the new ID for the same project and restart with the updated catalog. Run the same version with fresh temporary filesystems. Compare source, lockfile and deterministic output bytes, and verify the volume contains no dependency tree. If the required seed is missing, preheat and approve the corrected image under a new version.
