#!/bin/sh
# Tests scripts/engine-import.sh, the lookup behind make engine-cover, on
# small fixture histories built in a temporary directory: a subtree add, a
# subtree pull whose conflict is resolved by hand, that branch landed on
# master through a --no-ff pull request merge, and a branch cut from master
# with one more commit. Each case checks the merge the lookup resolves to.
set -eu

lookup=$(cd "$(dirname "$0")" && pwd)/engine-import.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.com
export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

failures=0
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# expect <case> <commit>: the lookup, run in mason/, prints <commit>.
expect() {
  if got=$(cd "$work/mason" && "$lookup" 2>"$work/err"); then
    if [ "$got" = "$2" ]; then
      echo "ok: $1"
    else
      fail "$1: resolved to $got, want $2"
    fi
  else
    fail "$1: lookup failed: $(cat "$work/err")"
  fi
}

# expect_failure <case>: the lookup, run in mason/, fails and names the record.
expect_failure() {
  if got=$(cd "$work/mason" && "$lookup" 2>"$work/err"); then
    fail "$1: resolved to $got, want a failure"
  elif grep -q 'engine/.maestro-d-import' "$work/err"; then
    echo "ok: $1"
  else
    fail "$1: the failure does not name the record: $(cat "$work/err")"
  fi
}

record() {
  printf '%s\n' "$1" >"$work/mason/engine/.maestro-d-import"
}

# g <repo> <args>: git <args> in $work/<repo>, exiting on failure.
g() {
  repo=$1
  shift
  git -C "$work/$repo" "$@" >"$work/git.log" 2>&1 || {
    cat "$work/git.log" >&2
    echo "git $* failed in $repo" >&2
    exit 1
  }
}

# The upstream engine: go.mod at its root.
mkdir "$work/upstream"
g upstream init -q -b master
printf 'module example.com/engine\n' >"$work/upstream/go.mod"
printf 'package engine\n\nconst Version = "1.0.0"\n' >"$work/upstream/version.go"
g upstream add .
g upstream commit -q -m 'Engine 1.0.0'
v1=$(git -C "$work/upstream" rev-parse HEAD)

# Mason: no go.mod at its root.
mkdir "$work/mason"
g mason init -q -b master
printf 'mason\n' >"$work/mason/README.md"
g mason add .
g mason commit -q -m 'Mason'

expect_failure 'no engine/ and no record'

# A subtree add on a branch, the record written in the commit after it.
g mason checkout -q -b import
g mason subtree add --prefix=engine "$work/upstream" master
add=$(git -C "$work/mason" rev-parse HEAD)
expect_failure 'subtree add, record not yet written'
record "$v1"
g mason add engine/.maestro-d-import
g mason commit -q -m 'Record the engine import'
expect 'subtree add' "$add"

# Mason edits the engine, upstream edits the same line, and the pull's
# conflict is resolved by hand to a third version. The record is written in
# the merge commit itself.
printf 'package engine\n\nconst Version = "1.0.0-mason"\n' >"$work/mason/engine/version.go"
g mason commit -q -am 'Mason engine change'
printf 'package engine\n\nconst Version = "1.0.1"\n' >"$work/upstream/version.go"
g upstream commit -q -am 'Engine 1.0.1'
v2=$(git -C "$work/upstream" rev-parse HEAD)
if git -C "$work/mason" subtree pull --prefix=engine "$work/upstream" master >"$work/git.log" 2>&1; then
  fail 'subtree pull: expected a conflict'
fi
printf 'package engine\n\nconst Version = "1.0.1-mason"\n' >"$work/mason/engine/version.go"
record "$v2"
g mason add engine/version.go engine/.maestro-d-import
g mason commit -q --no-edit
pull=$(git -C "$work/mason" rev-parse HEAD)
[ "$(git -C "$work/mason" rev-parse "$pull^2")" = "$v2" ] || fail 'subtree pull: second parent is not upstream'
[ "$(git -C "$work/mason" rev-parse "$pull:engine")" != "$(git -C "$work/upstream" rev-parse "$v2^{tree}")" ] ||
  fail 'subtree pull: the resolved tree should differ from upstream'
expect 'subtree pull resolved by hand' "$pull"

# A record that matches no merge fails rather than falling back.
record "$v1$v1"
expect_failure 'record is not a full commit'
record 0000000000000000000000000000000000000000
expect_failure 'record matches no merge'
g mason checkout -q engine/.maestro-d-import

# The branch lands on master through a --no-ff pull request merge, which
# puts both imports on that merge's second parent.
printf 'mason 2\n' >"$work/mason/README.md"
g mason checkout -q master
g mason commit -q -am 'Mason on master'
g mason merge -q --no-ff -m 'Merge pull request #1 from import' import
expect 'landed on master through a pull request merge' "$pull"

# A branch cut from that master, with one more commit.
g mason checkout -q -b next
printf 'package engine\n\nconst Extra = 1\n' >"$work/mason/engine/extra.go"
g mason add engine/extra.go
g mason commit -q -m 'Next engine change'
expect 'branch cut from master, one more commit' "$pull"

rm "$work/mason/engine/.maestro-d-import"
expect_failure 'record deleted'

if [ "$failures" -ne 0 ]; then
  echo "engine-import.test: $failures failed" >&2
  exit 1
fi
echo 'engine-import.test: all passed'
