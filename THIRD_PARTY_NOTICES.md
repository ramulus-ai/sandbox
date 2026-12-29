# Third-party materials

The standalone application is written against the Go standard library. Its executables include the Go runtime and standard-library code. See the [Go license](LICENSES/Go-BSD-3-Clause.txt). Retain toolchain attribution and check the applicable notices for the actual compiler used for distribution.

The Docker CLI, Docker Engine, Linux, browser, systemd, Bash, Node.js, container images and other host tools are installed separately by the operator. Their respective licenses apply. The build contains no Docker daemon, base image, hosted service code or third-party sandbox runtime. The default Alpine image is obtained separately from a registry or installed from an operator-controlled archive. Record its digest and review its package notices before redistributing an image.

The full [GNU AGPL version 3](LICENSES/AGPL-3.0-only.txt) and [Apache License version 2.0](LICENSES/Apache-2.0.txt) texts are included for their respective modules.
