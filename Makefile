# Mason's engine: maestro-d, imported at engine/ with git subtree. These
# targets drive engine/ from the root and pin the tools they use.

.PHONY: engine-build engine-make-test engine-gen-check engine-vet engine-lint-groups engine-lint engine-test engine-test-but-cdp engine-test-cdp-half engine-cover engine-import-test engine-snapshot engine-check udm-test udm-cover

# The binaries report the engine's own version, not Mason's tags.
ENGINE_VERSION := $(shell sed -n 's/^[[:space:]]*Version[[:space:]]*=[[:space:]]*"\(.*\)"/\1/p' engine/pkg/version/version.go)
export ENGINE_VERSION
# mason reports Mason's version, from package.json.
MASON_VERSION := $(shell node -p "require('./package.json').version")
export MASON_VERSION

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

# engine/Makefile's COMMANDS, read from it so the two never drift.
ENGINE_COMMANDS := $(shell sed -n 's/^COMMANDS=//p' engine/Makefile)

# The binaries (maestro-d, maestro-d-hub, mason-engine, mason, and on a Mac
# mason-usb-reenumerate, which mason-engine runs from beside itself) in
# dist/engine/bin and the drivers in dist/engine/drivers. engine/'s build
# only compiles into engine/, and this target stages dist/engine itself, so
# nothing is installed in ~/.maestro-d.
engine-build:
	$(MAKE) -C engine build VERSION=$(ENGINE_VERSION) MASON_VERSION=$(MASON_VERSION)
	@mkdir -p "$(CURDIR)/dist/engine/bin"
	@set -e; for cmd in $(ENGINE_COMMANDS); do \
		cp "engine/$$cmd" "$(CURDIR)/dist/engine/bin/.$$cmd.new"; \
		mv -f "$(CURDIR)/dist/engine/bin/.$$cmd.new" "$(CURDIR)/dist/engine/bin/$$cmd"; \
	done
	@if [ -f engine/mason-usb-reenumerate ]; then \
		cp engine/mason-usb-reenumerate "$(CURDIR)/dist/engine/bin/.mason-usb-reenumerate.new"; \
		mv -f "$(CURDIR)/dist/engine/bin/.mason-usb-reenumerate.new" "$(CURDIR)/dist/engine/bin/mason-usb-reenumerate"; \
	fi
	@if [ -d engine/drivers ]; then cp -r engine/drivers "$(CURDIR)/dist/engine/"; fi

engine-gen-check:
	$(MAKE) -C engine gen-check

engine-vet:
	cd engine && go vet ./...

$(LINT_BIN):
	GOBIN=$(LINT_DIR) GOTOOLCHAIN=$(LINT_TOOLCHAIN) go install github.com/golangci/golangci-lint/cmd/golangci-lint@$(LINT_VERSION)

# golangci-lint ends itself after a minute, and on a machine that never linted
# the whole engine takes longer. This lints the packages in groups, each with
# that same limit, which fills the linter's cache for engine-lint after it. A
# finding in a group fails the target, once every group ran. Packages come
# after those they import, so that no group has to read much that is new.
engine-lint-groups: export GOTOOLCHAIN = $(LINT_TOOLCHAIN)
engine-lint-groups: $(LINT_BIN)
	@set -e; cd engine; $(if $(LINT_GOOS),export GOOS=$(LINT_GOOS);) \
	module=$$(go list -m); all="$(LINT_DIR)/packages.all"; list="$(LINT_DIR)/packages"; \
	go list ./... >"$$all"; go list -deps ./... >"$$list.deps"; \
	awk -v module="$$module" '$$0 == module { print "."; next } \
		index($$0, module "/") == 1 { print "." substr($$0, length(module) + 1) }' "$$list.deps" >"$$list"; \
	sort "$$all" >"$$all.sorted"; sed "s#^\.#$$module#" "$$list" | sort | diff "$$all.sorted" -; \
	echo "$$(wc -l <"$$list") packages, in groups of 8"; \
	xargs -n 8 -t $(LINT_BIN) run <"$$list"

engine-lint: $(LINT_BIN)
	cd engine && GOTOOLCHAIN=$(LINT_TOOLCHAIN) $(if $(LINT_GOOS),GOOS=$(LINT_GOOS)) $(LINT_BIN) run ./...

# The Go suite. engine/pkg/driver/browser/cdp takes longer than any other
# package, so its tests run in two halves (engine/Makefile): one after the
# other here, and each in a job of its own in CI.
engine-test:
	$(MAKE) engine-test-but-cdp
	$(MAKE) engine-test-cdp-half HALF=0
	$(MAKE) engine-test-cdp-half HALF=1

engine-test-but-cdp:
	$(MAKE) -C engine test-but-cdp

engine-test-cdp-half:
	$(MAKE) -C engine test-cdp-half HALF=$(HALF)

# Coverage of the lines changed since the last maestro-d import. Fails below
# 90%. engine/.maestro-d-import records the maestro-d commit of the last
# import (git subtree add or pull), and scripts/engine-import.sh finds the
# merge whose second parent is that commit. It fails, naming the record, when
# the record is missing or no merge matches, so the gate never passes
# silently. engine-import-test checks that lookup on fixture histories.
engine-cover:
	@base=$$(scripts/engine-import.sh) || exit 1; \
	echo "engine-cover: changes since import $$base"; \
	$(MAKE) -C engine cover-changed COVER_BASE=$$base

engine-import-test:
	scripts/engine-import.test.sh

# make and make build in engine/ write nothing outside the checkout, and
# install-home is the one copy into a maestro-d home (dry runs only).
engine-make-test:
	scripts/engine-make.test.sh

# The release pipeline (binaries, archives, checksums) into dist/goreleaser.
# --snapshot skips announcing, publishing and validation, and the release is
# disabled, so nothing is published.
engine-snapshot:
	$(GORELEASER) release --snapshot --clean

engine-check: engine-gen-check engine-vet engine-lint-groups engine-lint engine-test engine-import-test engine-make-test

# The UDM conditioner (udm-conditioner/): a stdlib-only Python package. Both
# targets put its src/ on the path, and -t makes the tests importable as
# tests.*, so no test edits sys.path.
UDM_TESTS := -m unittest discover -s udm-conditioner/tests -t udm-conditioner
UDM_VENV := .venv-udm

udm-test:
	PYTHONPATH=udm-conditioner/src python3 $(UDM_TESTS)

$(UDM_VENV)/bin/coverage:
	python3 -m venv $(UDM_VENV)
	$(UDM_VENV)/bin/pip install --quiet coverage

# Branch coverage of udm-conditioner/src, failing under 90%.
udm-cover: $(UDM_VENV)/bin/coverage
	PYTHONPATH=udm-conditioner/src $(UDM_VENV)/bin/coverage run --branch --source udm-conditioner/src $(UDM_TESTS)
	$(UDM_VENV)/bin/coverage report --fail-under=90
