# Mason's engine: maestro-d, imported at engine/ with git subtree. These
# targets drive engine/ from the root and pin the tools they use.

.PHONY: engine-build engine-gen-check engine-vet engine-lint engine-test engine-cover engine-snapshot engine-check

# The binaries report the engine's own version, not Mason's tags.
ENGINE_VERSION := $(shell sed -n 's/^[[:space:]]*Version[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' engine/pkg/version/version.go)
export ENGINE_VERSION

# golangci-lint v1 built with a newer Go reports false typecheck errors, so
# it is built and run with this toolchain.
LINT_VERSION := v1.64.8
LINT_TOOLCHAIN := go1.25.6
# The pins name the directory, so changing either builds a fresh binary.
LINT_DIR := $(CURDIR)/dist/tools/golangci-lint-$(LINT_VERSION)-$(LINT_TOOLCHAIN)
LINT_BIN := $(LINT_DIR)/golangci-lint
# Lint another platform's build (LINT_GOOS=linux, as CI does).
LINT_GOOS ?=

GORELEASER ?= go run github.com/goreleaser/goreleaser/v2@v2.20.3

# Both binaries in dist/engine/bin and the drivers in dist/engine/drivers.
# Nothing is installed in ~/.maestro-d.
engine-build:
	$(MAKE) -C engine build INSTALL_DIR=$(CURDIR)/dist/engine VERSION=$(ENGINE_VERSION)

engine-gen-check:
	$(MAKE) -C engine gen-check

engine-vet:
	cd engine && go vet ./...

$(LINT_BIN):
	GOBIN=$(LINT_DIR) GOTOOLCHAIN=$(LINT_TOOLCHAIN) go install github.com/golangci/golangci-lint/cmd/golangci-lint@$(LINT_VERSION)

engine-lint: $(LINT_BIN)
	cd engine && GOTOOLCHAIN=$(LINT_TOOLCHAIN) $(if $(LINT_GOOS),GOOS=$(LINT_GOOS)) $(LINT_BIN) run ./...

engine-test:
	cd engine && go test -race -timeout 30m ./...

# Coverage of the lines changed since the last maestro-d import. Fails below
# 90%. An import (git subtree add or pull) is a merge whose first parent is a
# Mason commit (no go.mod at its root) and whose second parent is a maestro-d
# commit (go.mod at its root and no engine/). The walk follows every parent,
# not only the first: once this branch lands through a pull request's merge,
# the imports sit on that merge's second parent. maestro-d's own merges have
# go.mod in their first parent, and Mason's pull request merges have none in
# their second, so neither matches. --topo-order lists a later import before
# the one it pulled on top of. A pull's resolved engine/ tree may differ from
# the tag's, so the trees are not compared.
ENGINE_IMPORT = $$(git rev-list --merges --topo-order HEAD | while read -r c; do \
	if ! git cat-file -e $$c^1:go.mod 2>/dev/null && git cat-file -e $$c^2:go.mod 2>/dev/null && ! git cat-file -e $$c^2:engine 2>/dev/null; then echo $$c; break; fi; done)

engine-cover:
	@base=$(ENGINE_IMPORT); if [ -z "$$base" ]; then echo "engine-cover: no maestro-d import in the history" >&2; exit 1; fi; \
	echo "engine-cover: changes since import $$base"; \
	$(MAKE) -C engine cover-changed COVER_BASE=$$base

# The release pipeline (binaries, archives, checksums) into dist/goreleaser.
# --snapshot skips announcing, publishing and validation, and the release is
# disabled, so nothing is published.
engine-snapshot:
	$(GORELEASER) release --snapshot --clean

engine-check: engine-gen-check engine-vet engine-lint engine-test
