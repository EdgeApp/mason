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
LINT_BIN := $(CURDIR)/dist/tools/golangci-lint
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
	GOBIN=$(CURDIR)/dist/tools GOTOOLCHAIN=$(LINT_TOOLCHAIN) go install github.com/golangci/golangci-lint/cmd/golangci-lint@$(LINT_VERSION)

engine-lint: $(LINT_BIN)
	cd engine && GOTOOLCHAIN=$(LINT_TOOLCHAIN) $(if $(LINT_GOOS),GOOS=$(LINT_GOOS)) $(LINT_BIN) run ./...

engine-test:
	cd engine && go test -race -timeout 30m ./...

# Coverage of the lines changed since the last maestro-d import, the latest
# merge on the first-parent line. Fails below 90%.
engine-cover:
	$(MAKE) -C engine cover-changed COVER_BASE=$$(git log -1 --first-parent --merges --format=%H)

# The release pipeline (binaries, archives, checksums) into dist/goreleaser.
# --snapshot skips announcing, publishing and validation, and the release is
# disabled, so nothing is published.
engine-snapshot:
	$(GORELEASER) release --snapshot --clean

engine-check: engine-gen-check engine-vet engine-lint engine-test
