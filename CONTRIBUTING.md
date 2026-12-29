# Contributing

Keep protocol changes compatible within v1. Describe the user impact, upgrade and recovery behavior, and add a test using public interfaces. Keep the client, examples and conformance tests independent of server internals. Use `./scripts/verify.sh` and the console tests before review. Run live conformance on an isolated Linux machine when changing execution, storage or authorization.

The [licensing map](LICENSE) defines the community license per module. Core contributions require a documented grant from the rights holder covering both AGPL-3.0-only and separate commercial licensing before inclusion in a commercial release. Confirm employer rights, authorship, patents and any third-party materials. A sign-off alone does not supply commercial relicensing rights. Track author, agreement or permission record, file scope, license and revision in the release inventory. Keep private agreements outside published source.

Independent clients, examples, protocol specifications and conformance tests accept contributions under Apache-2.0. Preserve applicable notices and provenance. Changes to licensing, maintainer roles and public interfaces should have a recorded proposal and maintainer review. Brand permissions are separate from code licensing.

Before distributing a modified build, fetch `/source.tar.gz` from that exact binary and verify it rebuilds offline. Include all necessary source, installation tools, license texts and notices. Review the source manifest for accidental omissions and secrets. Document supported images, dependencies, security reporting, build identifiers, checksums and any untested assumptions. Use the private process in [Security](SECURITY.md) for vulnerabilities.
