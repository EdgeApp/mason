#!/usr/bin/env bash
# The engine's checks that run no test.
source "$(dirname "$0")/lib.sh"

need make cc
use node 22
use go 1.25.6
# The Go, TypeScript and Markdown command tables must match the flow parser.
step make engine-gen-check
step make engine-build
step make engine-vet

# golangci-lint ends itself after a minute, and on a machine that never linted
# the whole engine takes longer. So it first lints the packages in groups, each
# with that same limit, which fills its cache. A finding in a group fails the
# check, and the full run decides. Packages come after those they import, so that
# no group has to read much that is new.
version=$(sed -n 's/^LINT_VERSION := //p' Makefile)
toolchain=$(sed -n 's/^LINT_TOOLCHAIN := //p' Makefile)
linter=$PWD/dist/tools/golangci-lint-$version-$toolchain/golangci-lint
step make "$linter"
(
  cd engine
  module=$(go list -m)
  go list -deps ./... | awk -v module="$module" '$0 == module { print "."; next }
    index($0, module "/") == 1 { print "." substr($0, length(module) + 1) }' >"$linter.packages"
  # Every package, once.
  diff <(go list ./... | sort) <(sed "s#^\.#$module#" "$linter.packages" | sort)
  echo "$(wc -l <"$linter.packages") packages, in groups of 8"
  export GOTOOLCHAIN=$toolchain
  # xargs goes on after a group with findings, then fails.
  time xargs -n 8 -t "$linter" run <"$linter.packages"
)
step make engine-lint
