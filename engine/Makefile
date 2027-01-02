.PHONY: gen gen-check cover-changed test-cdp-half test-but-cdp build usb-reenumerate install-home size clean test test-race test-coverage test-coverage-check test-fuzz bench install check ci fmt imports fumpt staticcheck revive vet errcheck nilaway gosec ineffassign deadcode govulncheck

# Build variables
# maestro-d is maestro-runner plus the daemon commands. mason-engine is
# Mason's engine (serve, which masond runs), and mason Mason's command line,
# for macOS and Linux only.
BINARY_NAME=maestro-d
COMMANDS=maestro-d maestro-d-hub mason-engine mason
VERSION?=$(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")
COMMIT?=$(shell git rev-parse --short HEAD 2>/dev/null || echo "none")
BUILD_DATE?=$(shell date -u +"%Y-%m-%dT%H:%M:%SZ")
# Mason's version for mason --version (the root Makefile passes package.json's);
# empty, mason reports 0.0.0-dev.
MASON_VERSION?=
LDFLAGS=-ldflags "-X github.com/devicelab-dev/maestro-runner/pkg/version.Version=${VERSION} -X github.com/devicelab-dev/maestro-runner/pkg/version.Commit=${COMMIT} -X github.com/devicelab-dev/maestro-runner/pkg/version.BuildDate=${BUILD_DATE} -X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=${MASON_VERSION}"

# Install directory, read only by install-home, which copies the commands into
# $(INSTALL_DIR)/bin and the drivers into $(INSTALL_DIR)/drivers. make and
# make build only compile into this directory and write nothing outside it.
# maestro-d keeps its own home rather than sharing maestro-runner's, so the two
# can be installed side by side; the binary resolves <home> as the parent of
# its bin/ directory.
INSTALL_DIR?=$(if $(MAESTRO_D_HOME),$(MAESTRO_D_HOME),$(HOME)/.maestro-d)

# Go commands
GOCMD=go
# -trimpath keeps the build machine's absolute paths out of the binary, so a
# panic reported by a user does not carry the builder's home directory through
# every stack frame (#149).
GOBUILD=$(GOCMD) build -trimpath
GOCLEAN=$(GOCMD) clean
GOTEST=$(GOCMD) test
GOVET=$(GOCMD) vet
GOMOD=$(GOCMD) mod

# Build targets
all: build

# Regenerate the command tables (Go, TypeScript, docs) from the flow parser.
gen:
	$(GOCMD) run ./pkg/daemon/gen

gen-check:
	$(GOCMD) run ./pkg/daemon/gen -check

build: usb-reenumerate
	$(GOBUILD) $(LDFLAGS) -o ./ ./cmd/...

# mason-usb-reenumerate, the macOS helper mason-engine runs beside itself to
# re-enumerate a USB iPhone (pkg/usbreenum). It needs IOKit,
# so on any other OS there is nothing to build. kIOMainPortDefault makes
# macOS 12 the minimum.
usb-reenumerate:
ifeq ($(shell uname -s),Darwin)
	xcrun clang -O2 -Wall -Werror -mmacosx-version-min=12.0 -framework IOKit -framework CoreFoundation -o mason-usb-reenumerate native/usbReenumerate/usbReenumerate.c
else
	@echo "mason-usb-reenumerate is macOS only: not built"
endif

# Copy the built commands, mason-usb-reenumerate when it was built, and the
# drivers into a maestro-d home. Nothing else reaches this target; name it to
# install.
install-home: build
	@mkdir -p "$(INSTALL_DIR)/bin"
	@set -e; for cmd in $(COMMANDS); do \
		cp "$$cmd" "$(INSTALL_DIR)/bin/.$$cmd.new"; \
		mv -f "$(INSTALL_DIR)/bin/.$$cmd.new" "$(INSTALL_DIR)/bin/$$cmd"; \
	done
	@if [ -f mason-usb-reenumerate ]; then \
		cp mason-usb-reenumerate "$(INSTALL_DIR)/bin/.mason-usb-reenumerate.new"; \
		mv -f "$(INSTALL_DIR)/bin/.mason-usb-reenumerate.new" "$(INSTALL_DIR)/bin/mason-usb-reenumerate"; \
	fi
	@if [ -d drivers ]; then cp -r drivers "$(INSTALL_DIR)/"; fi

size: build
	@ls -lh $(COMMANDS)

# build-target GOOS,GOARCH[,suffix[,commands]]: commands defaults to COMMANDS.
define build-target
	@set -e; for cmd in $(or $(4),$(COMMANDS)); do \
		GOOS=$(1) GOARCH=$(2) $(GOBUILD) $(LDFLAGS) -o "$$cmd-$(1)-$(2)$(3)" "./cmd/$$cmd"; \
	done
endef

build-linux:
	$(call build-target,linux,amd64)

build-darwin:
	$(call build-target,darwin,amd64)
	$(call build-target,darwin,arm64)

build-windows:
	$(call build-target,windows,amd64,.exe,$(filter-out mason-engine mason,$(COMMANDS)))

build-all: build-linux build-darwin build-windows

install:
	$(GOCMD) install -trimpath $(LDFLAGS) ./cmd/...

clean:
	$(GOCLEAN)
	rm -f $(BINARY_NAME)
	rm -f $(BINARY_NAME)-*

test:
	$(GOTEST) -v ./...

test-race:
	$(GOTEST) -v -race ./...

test-coverage:
	$(GOTEST) -v -race -coverprofile=coverage.out -covermode=atomic ./...
	$(GOCMD) tool cover -html=coverage.out -o coverage.html
	@echo "Coverage report: coverage.html"

test-coverage-check:
	$(GOTEST) -v -race -coverprofile=coverage.out -covermode=atomic ./...
	@go tool cover -func=coverage.out | grep total | awk '{print $$3}' | sed 's/%//' | \
		awk '{if ($$1 < 80) {print "Coverage " $$1 "% is below 80% threshold"; exit 1} else {print "Coverage " $$1 "% meets 80% threshold"}}'

# maestro-d: statement coverage of the lines this branch adds or changes
# since COVER_BASE, counting both the unit run and the binaries the e2e
# tests start (built with -cover through MAESTRO_D_E2E_COVERDIR). Fails
# below 90%. Only the packages in COVER_PKGS are instrumented, so a changed
# file outside them is not measured.
COVER_BASE?=origin/master
# The server and command tests drive one another through the package boundary.
# Instrument this group together so those calls count in the package they exercise.
COVER_SHARED_PKGS=./cmd/... ./pkg/daemon/... ./pkg/hubd/... ./pkg/browsers/... ./pkg/cli/... ./pkg/hub/... ./pkg/fsage/... ./pkg/version/... ./pkg/mason/... ./pkg/masonengine/... ./pkg/audit/... ./pkg/holder/...
COVER_PKGS=$(COVER_SHARED_PKGS) ./pkg/netguard/... ./pkg/forward/... ./pkg/adbsock/... ./pkg/aicheck/... ./pkg/core/... ./pkg/rfb/... ./pkg/driver/computer/... ./pkg/cloudprov/... ./pkg/devicefarm/... ./pkg/execbound/... ./pkg/simulator/... ./pkg/usbreenum/... ./pkg/emulator/... ./pkg/executor/... ./pkg/driver/wda/... ./pkg/driver/devicelab_ios/... ./pkg/driver/xcodecache/... ./pkg/driver/browser/... ./pkg/uiautomator2/... ./pkg/maestro/... ./pkg/tracelog/... ./pkg/report/... ./pkg/capture/... ./pkg/driver/mock/... ./pkg/driver/uiautomator2/... ./pkg/driver/devicelab/... ./pkg/device/... ./pkg/netshape/... ./pkg/procmem/... ./pkg/flow/... ./tools/covchanged/... ./internal/testhome/... ./internal/launchjob/... ./tools/testisolation/... ./pkg/logger/...
# pkg/driver/browser/cdp takes longer than any other package, so it runs by
# itself in two halves, here one after the other and in CI side by side
# (test-cdp-half): its tests in turn go to one half or the other. COVER_CDP_TESTS lists them and COVER_CDP_RUN, called with 0 or
# 1, is that half's -run pattern. The target fails when a listed test has no
# result, or has two.
COVER_CDP=./pkg/driver/browser/cdp
COVER_TIMEOUT=45m
COVER_CDP_TESTS=.cover/cdp.tests
COVER_CDP_RUN=^($$(awk 'NR % 2 == $(1)' $(COVER_CDP_TESTS) | paste -sd '|' -))$$
define list-cdp-tests
	$(GOTEST) -race $(1) -list '.*' $(COVER_CDP) > .cover/cdp.list
	@grep -E '^(Test|Example|Fuzz)' .cover/cdp.list | LC_ALL=C sort > $(COVER_CDP_TESTS)
	@test -s $(COVER_CDP_TESTS) || { echo "$(COVER_CDP) lists no tests"; exit 1; }
endef
CDP_RESULTS=sed -nE 's/^--- (PASS|FAIL|SKIP): ([^ ]+) .*/\2/p' | LC_ALL=C sort
define cover-cdp-half
	@echo "$(COVER_CDP), half $(1)"
	@$(GOTEST) -race -timeout $(COVER_TIMEOUT) -count=1 -v -coverprofile=.cover/cdp$(1).out -covermode=atomic -run "$(call COVER_CDP_RUN,$(1))" $(COVER_CDP) > .cover/cdp$(1).log 2>&1 || { cat .cover/cdp$(1).log; exit 1; }
	@grep -E '^ *--- SKIP|^ok' .cover/cdp$(1).log
	@tail -n +2 .cover/cdp$(1).out >> coverage.out
endef
cover-changed:
	@rm -rf .cover && mkdir -p .cover/bin
	$(GOCMD) list $(filter-out $(COVER_SHARED_PKGS),$(COVER_PKGS)) > .cover/packages
	@grep -q '/pkg/driver/browser/cdp$$' .cover/packages || { echo "$(COVER_CDP) is not in COVER_PKGS"; exit 1; }
	$(GOTEST) -race -timeout $(COVER_TIMEOUT) -coverprofile=coverage.out -covermode=atomic $$(grep -v '/pkg/driver/browser/cdp$$' .cover/packages)
	$(call list-cdp-tests,-covermode=atomic)
	$(call cover-cdp-half,0)
	$(call cover-cdp-half,1)
	@cat .cover/cdp0.log .cover/cdp1.log | $(CDP_RESULTS) | diff $(COVER_CDP_TESTS) - || { echo "$(COVER_CDP): these tests ran in no half, or in both"; exit 1; }
	MAESTRO_D_E2E_COVERDIR=$(CURDIR)/.cover/bin $(GOTEST) -race -timeout $(COVER_TIMEOUT) -count=1 -coverprofile=.cover/shared.out -covermode=atomic -coverpkg=$(shell echo $(COVER_SHARED_PKGS) | tr ' ' ',') $(COVER_SHARED_PKGS)
	@tail -n +2 .cover/shared.out >> coverage.out
	@if [ -n "$$(ls .cover/bin)" ]; then $(GOCMD) tool covdata textfmt -i=.cover/bin -o=e2e.out; else rm -f e2e.out; fi
	$(GOCMD) run ./tools/covchanged -base $(COVER_BASE) coverage.out e2e.out

# One half of pkg/driver/browser/cdp, HALF=0 or 1, without coverage. It prints
# each test's result, and fails unless every test of that half has exactly
# one and no other test ran: the two halves are the odd and the even lines of
# one list, so together they run each test once.
test-cdp-half:
	@case "$(HALF)" in 0|1) ;; *) echo "HALF is 0 or 1"; exit 1;; esac
	@mkdir -p .cover
	$(call list-cdp-tests)
	@echo "$(COVER_CDP), half $(HALF)"
	@$(GOTEST) -race -timeout $(COVER_TIMEOUT) -count=1 -v -run "$(call COVER_CDP_RUN,$(HALF))" $(COVER_CDP) > .cover/cdp$(HALF).log 2>&1 || { cat .cover/cdp$(HALF).log; exit 1; }
	@grep -E '^--- |^ *--- SKIP|^ok' .cover/cdp$(HALF).log
	@awk 'NR % 2 == $(HALF)' $(COVER_CDP_TESTS) > .cover/cdp$(HALF).tests
	@cat .cover/cdp$(HALF).log | $(CDP_RESULTS) | diff .cover/cdp$(HALF).tests - || { echo "$(COVER_CDP), half $(HALF): these tests have no result, two, or belong to the other half"; exit 1; }
	@echo "$$(wc -l < .cover/cdp$(HALF).tests) of $$(wc -l < $(COVER_CDP_TESTS)) tests of $(COVER_CDP) ran in half $(HALF)"

# Every other package.
test-but-cdp:
	@mkdir -p .cover
	$(GOCMD) list ./... > .cover/all
	@grep -q '/pkg/driver/browser/cdp$$' .cover/all || { echo "$(COVER_CDP) is not among the packages"; exit 1; }
	$(GOTEST) -race -timeout $(COVER_TIMEOUT) $$(grep -v '/pkg/driver/browser/cdp$$' .cover/all)

test-fuzz:
	$(GOTEST) -v -fuzz=. -fuzztime=30s ./...

bench:
	$(GOTEST) -v -bench=. -benchmem ./...

# Code quality tools
fmt:
	gofmt -s -w .

imports:
	goimports -w .

fumpt:
	gofumpt -w .

vet:
	$(GOVET) ./...

staticcheck:
	staticcheck ./...

revive:
	revive ./...

errcheck:
	errcheck ./...

nilaway:
	nilaway ./...

gosec:
	gosec ./...

ineffassign:
	ineffassign ./...

deadcode:
	deadcode ./...

govulncheck:
	govulncheck ./...

# Quality check - run all checks (use test-race for race detection)
check: fmt imports fumpt vet staticcheck revive errcheck nilaway gosec ineffassign deadcode govulncheck test-race
	@echo "All checks passed!"

# Full CI check (includes coverage threshold)
ci: fmt imports fumpt vet staticcheck revive errcheck nilaway gosec ineffassign deadcode govulncheck test-coverage-check
	@echo "CI checks passed!"

deps:
	$(GOMOD) download
	$(GOMOD) tidy

# Install dev tools
dev-setup:
	go install golang.org/x/tools/cmd/goimports@latest
	go install mvdan.cc/gofumpt@latest
	go install honnef.co/go/tools/cmd/staticcheck@latest
	go install github.com/mgechev/revive@latest
	go install github.com/kisielk/errcheck@latest
	go install go.uber.org/nilaway/cmd/nilaway@latest
	go install github.com/securego/gosec/v2/cmd/gosec@latest
	go install github.com/gordonklaus/ineffassign@latest
	go install golang.org/x/tools/cmd/deadcode@latest
	go install golang.org/x/vuln/cmd/govulncheck@latest

# Run targets
run:
	$(GOBUILD) $(LDFLAGS) -o $(BINARY_NAME) ./cmd/maestro-d
	./$(BINARY_NAME) $(ARGS)

validate:
	./$(BINARY_NAME) validate $(FLOW)

# Release
release: clean build-all
	@echo "Release builds created:"
	@ls -la $(BINARY_NAME)-*
