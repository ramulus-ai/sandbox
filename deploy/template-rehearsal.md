<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Rehearse a managed template restore

Run `TestLinuxDockerTemplateRestore` on an isolated Linux Docker Engine as a non-root service user with access to a local Unix socket. Allow one CPU, 512 MiB of container memory and space for temporary Go test files. Run one rehearsal at a time. The test uses the production v1 handler in process, a private data directory and the real Docker runner. It uses a test-only HTTPS mirror on host loopback for the final approved input. The rehearsal never contacts an external mirror.

## Prepare a local toolchain

Choose a trusted, credential-free native Linux image already on this engine. It needs Node.js, a working offline `pnpm` 10.28.1 executable, `tar` with gzip support and the shell utilities in the [template guide](../api/templates.md). It must have no declared Docker volumes, project files or preheated store at `/opt/ramulus/pnpm-store`. An Alpine 3.22 image with Node.js 22 and the standalone pnpm JavaScript distribution works. Verify the distribution before staging it and avoid copying home directories or registry settings into the image.

From the repository root, set `LOCAL_TOOLCHAIN` to the local image name or ID and run the following commands.

```sh
image=$(docker image inspect --format '{{.Id}}' "${LOCAL_TOOLCHAIN:?choose a preloaded image}") || exit 1
SANDBOX_TEST_TEMPLATE_NODE_IMAGE="$image" GOMAXPROCS=1 \
  go test -count=1 -p 1 -timeout=5m -tags sandbox_template_live \
  -run '^TestLinuxDockerTemplateRestore$' -v ./internal/server
```

Check for a named `PASS` and three distinct job IDs with matching lock and artifact digests. A skipped test or an empty selection provides no evidence of a Docker run.

## What the test proves

1. A network-disabled setup container serves one synthetic package on its own loopback. Real pnpm generates the lock and fills a new store. The fixture, package tarball and installation use temporary memory. Docker saves the store in a private, untagged derivative with the [required approval labels](../api/templates.md). No image pull, external registry or host package cache is involved.
2. The server accepts a project containing only a manifest, lockfile and build script. Each offline job runs unprivileged, checks the read-only source mount and separate temporary filesystems, creates exclusive markers, imports the installed dependency and produces a deterministic report.
3. The test snapshots the project, restores it to a new volume and independently exports and imports a portable copy. It checks the source and report bytes, file count and absence of dependency and cache directories in each volume.
4. The server rejects the unapproved restore. The test replaces its report with stale bytes, adds only the new volume ID to the catalog, reopens the server and runs the same template version. The rebuild must start without the old report or any prior markers. Both jobs must confirm cleanup.

The last run adds a versioned input approval. A loopback TLS fixture substitutes only the pinned IP dial and the test CA. The guest checks the downloaded bytes on tmpfs, confirms the absence of an external network interface and produces the same report. The temporary input must be absent from the persistent volume.

The test removes its setup container and derived image by ID, keeping the input image intact. If interrupted externally, inspect the job IDs and the derivative's `dev.ramulus.sandbox.rehearsal` label, which records the setup container ID. Confirm ownership before removing individual resources. Avoid daemon-wide cleanup.
