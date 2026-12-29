# SPDX-License-Identifier: AGPL-3.0-only

.PHONY: build verify conformance verify-web install quickstart rehearse

build:
	@./scripts/build.sh

verify:
	@./scripts/verify.sh

conformance:
	@./scripts/verify.sh --linux

verify-web:
	node --test internal/web/*.test.mjs

install:
	@./scripts/install.sh

quickstart:
	@./scripts/quickstart.sh

rehearse: build
	@./scripts/rehearse.sh ./bin
