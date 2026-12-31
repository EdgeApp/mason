#!/bin/sh
# Tests that make and make build in engine/ write nothing outside the
# checkout, and that install-home is the one copy into a maestro-d home. Every
# make here is a dry run (make -n), so nothing is built or written. The
# commands run twice: with HOME, MAESTRO_D_HOME and INSTALL_DIR unset, and
# with each set to a fresh temporary directory. cover-changed runs too, in a
# temporary directory with a stand-in for go: each browser/cdp test must be in
# one half, and both halves' coverage must reach the gate. So do test-cdp-half
# and test-but-cdp, CI's jobs.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
# make prints the checkout's physical path (CURDIR) when it is reached
# through a symlink; both name the checkout.
physical=$(cd "$root" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

# The commands install-home copies, read from the Makefile (never make -p,
# which runs the default goal).
commands=$(sed -n 's/^COMMANDS=//p' "$root/engine/Makefile")
if [ "$(echo "$commands" | wc -w)" -ne 4 ]; then
  fail "engine/Makefile's COMMANDS is '$commands', want four commands"
fi

# dry <out> <make args…>: make -n's output into <out>.
dry() {
  out=$1
  shift
  if ! make -n "$@" >"$out" 2>&1; then
    fail "make -n $*: $(cat "$out")"
  fi
}

# no_copies <case> <out>: the dry run prints no cp, mv or mkdir.
no_copies() {
  if grep -nE '(^|[^[:alnum:]_-])(cp|mv|mkdir)([[:space:]]|$)' "$2" >"$work/hits"; then
    fail "$1 copies or makes a directory: $(cat "$work/hits")"
  else
    echo "ok: $1 copies nothing"
  fi
}

# inside <case> <out> [names…]: every absolute path the dry run prints is
# inside the checkout, and none of the given names (a home, a maestro-d
# home) appears.
inside() {
  label=$1
  out=$2
  shift 2
  ok=1
  for path in $(grep -oE "(^|[[:space:]\"'=\`])/[^[:space:]\"';]+" "$out" | sed -E "s/^[[:space:]\"'=\`]//"); do
    case "$path" in
      "$root" | "$root"/* | "$physical" | "$physical"/*) ;;
      # $(MAKE): the make binary running the recursion, not a written path.
      */make | */gmake) ;;
      *)
        fail "$label names $path, outside the checkout"
        ok=0
        ;;
    esac
  done
  for name in .maestro-d/ .maestro-d\" "$@"; do
    if [ -n "$name" ] && grep -vE '^[^ ]*/g?make ' "$out" | grep -qF -- "$name"; then
      fail "$label names $name"
      ok=0
    fi
  done
  if [ "$ok" -eq 1 ]; then
    echo "ok: $label names only paths in the checkout"
  fi
}

# check <env case>: the default goal, build and engine-build in one environment.
check() {
  dry "$work/default" -C "$root/engine"
  no_copies "make -n -C engine ($1)" "$work/default"
  inside "make -n -C engine ($1)" "$work/default" ${HOME:+"$HOME"} ${MAESTRO_D_HOME:+"$MAESTRO_D_HOME"} /usr/
  dry "$work/build" -C "$root/engine" build
  no_copies "make -n -C engine build ($1)" "$work/build"
  inside "make -n -C engine build ($1)" "$work/build" ${HOME:+"$HOME"} ${MAESTRO_D_HOME:+"$MAESTRO_D_HOME"} /usr/
  dry "$work/engine-build" -C "$root" engine-build
  inside "make -n engine-build ($1)" "$work/engine-build" ${HOME:+"$HOME"} ${MAESTRO_D_HOME:+"$MAESTRO_D_HOME"} /usr/
}

(
  unset HOME MAESTRO_D_HOME INSTALL_DIR
  check unset
  [ "$failures" -eq 0 ]
) || failures=$((failures + 1))

mkdir "$work/home" "$work/maestro-d" "$work/install"
(
  HOME="$work/home" MAESTRO_D_HOME="$work/maestro-d" INSTALL_DIR="$work/install"
  export HOME MAESTRO_D_HOME INSTALL_DIR
  check set
  [ "$failures" -eq 0 ]
) || failures=$((failures + 1))

# install-home copies every command into <dir>/bin and the drivers into <dir>/,
# the layout the e2e headers' scripts read.
dir="$work/home-install"
dry "$work/install-home" -C "$root/engine" install-home INSTALL_DIR="$dir"
if grep -qF "for cmd in $commands; do" "$work/install-home" &&
  grep -qF "cp \"\$cmd\" \"$dir/bin/.\$cmd.new\"" "$work/install-home" &&
  grep -qF "mv -f \"$dir/bin/.\$cmd.new\" \"$dir/bin/\$cmd\"" "$work/install-home" &&
  grep -qF "mkdir -p \"$dir/bin\"" "$work/install-home" &&
  grep -qF "cp -r drivers \"$dir/\"" "$work/install-home"; then
  echo "ok: make -n -C engine install-home copies $commands into $dir/bin and drivers into $dir/"
else
  fail "make -n -C engine install-home INSTALL_DIR=$dir does not print the copy: $(cat "$work/install-home")"
fi

# engine-build stages the same commands engine/Makefile builds.
dry "$work/engine-build-copy" -C "$root" engine-build
if grep -qF "for cmd in $commands; do" "$work/engine-build-copy"; then
  echo "ok: make -n engine-build stages $commands into dist/engine/bin"
else
  fail "make -n engine-build does not stage engine/Makefile's COMMANDS ($commands): $(cat "$work/engine-build-copy")"
fi

# engine-build stages mason-usb-reenumerate into dist/engine/bin when engine/
# built it, by the same copy and rename as the commands.
if grep -qF 'if [ -f engine/mason-usb-reenumerate ]; then' "$work/engine-build-copy" &&
  grep -qE 'cp engine/mason-usb-reenumerate "[^"]+/dist/engine/bin/\.mason-usb-reenumerate\.new"' "$work/engine-build-copy" &&
  grep -qE 'mv -f "[^"]+/dist/engine/bin/\.mason-usb-reenumerate\.new" "[^"]+/dist/engine/bin/mason-usb-reenumerate"' "$work/engine-build-copy"; then
  echo "ok: make -n engine-build stages engine/mason-usb-reenumerate into dist/engine/bin"
else
  fail "make -n engine-build does not stage engine/mason-usb-reenumerate: $(cat "$work/engine-build-copy")"
fi

# make build compiles mason-usb-reenumerate into engine/ on a Mac, and only
# says it is macOS only elsewhere; install-home copies it when it was built.
dry "$work/helper" -C "$root/engine" build
case "$(uname -s)" in
  Darwin) want='xcrun clang -O2 -Wall -Werror -mmacosx-version-min=12.0 -framework IOKit -framework CoreFoundation -o mason-usb-reenumerate native/usbReenumerate/usbReenumerate.c' ;;
  *) want='mason-usb-reenumerate is macOS only' ;;
esac
if grep -qF -- "$want" "$work/helper"; then
  echo "ok: make -n -C engine build prints: $want"
else
  fail "make -n -C engine build does not print '$want': $(cat "$work/helper")"
fi
if grep -qF "cp mason-usb-reenumerate \"$dir/bin/.mason-usb-reenumerate.new\"" "$work/install-home" &&
  grep -qF "mv -f \"$dir/bin/.mason-usb-reenumerate.new\" \"$dir/bin/mason-usb-reenumerate\"" "$work/install-home"; then
  echo "ok: make -n -C engine install-home copies mason-usb-reenumerate into $dir/bin"
else
  fail "make -n -C engine install-home does not copy mason-usb-reenumerate: $(cat "$work/install-home")"
fi

# Nothing names install-home but the target itself.
if grep -nE 'install-home' "$root/engine/Makefile" "$root/Makefile" |
  grep -vE '^[^:]+:[0-9]+:(\.PHONY:|install-home:|#)' >"$work/refs"; then
  fail "install-home is reached from: $(cat "$work/refs")"
else
  echo "ok: no target reaches install-home"
fi

# cover-changed: a stand-in go with five browser/cdp tests, which logs its calls
# and gives no result for the test DROP names.
cover="$work/cover"
mkdir "$cover"
cp "$root/engine/Makefile" "$cover/Makefile"
cat >"$cover/go" <<'STUB'
#!/bin/sh
echo "$*" >>calls
case "$1" in
  list) printf 'm/pkg/core\nm/pkg/driver/browser/cdp\n'; exit ;;
  test) ;;
  *) exit ;;
esac
for word in "$@"; do
  case "$last" in
    -run) run=$word ;;
    -list) printf 'TestA\nTestAB\nTestC\nExampleD\nFuzzE\nok  \tm/cdp\t0.1s\n'; exit ;;
  esac
  case "$word" in -coverprofile=*) profile=${word#*=} ;; esac
  last=$word
done
printf 'mode: atomic\n%s\n' "$profile" >"$profile"
[ -n "${run:-}" ] || exit 0
for test in TestA TestAB TestC ExampleD FuzzE; do
  if [ "$test" != "${DROP:-}" ] && echo "$test" | grep -qE "$run"; then
    echo "--- PASS: $test (0.00s)"
  fi
done
echo 'ok  	m/cdp	0.1s'
STUB
chmod +x "$cover/go"
if (cd "$cover" && make cover-changed GOCMD=./go) >"$work/cover.out" 2>&1 &&
  [ "$(cat "$cover/coverage.out")" = "$(printf 'mode: atomic\ncoverage.out\n.cover/cdp0.out\n.cover/cdp1.out\n.cover/shared.out')" ] &&
  [ "$(sed -n 's/^--- PASS: \([^ ]*\) .*/\1/p' "$cover/.cover/cdp0.log" "$cover/.cover/cdp1.log" | sort | tr '\n' ' ')" = 'ExampleD FuzzE TestA TestAB TestC ' ] &&
  grep -q '^test .* m/pkg/core$' "$cover/calls" &&
  grep -q '^run ./tools/covchanged .* coverage.out e2e.out$' "$cover/calls"; then
  echo "ok: make cover-changed runs each browser/cdp test in one half and gates both"
else
  fail "make cover-changed: $(cat "$work/cover.out" "$cover/calls")"
fi
if (cd "$cover" && DROP=TestC make cover-changed GOCMD=./go) >"$work/cover.out" 2>&1; then
  fail "make cover-changed passes when a browser/cdp test has no result"
elif grep -q 'TestC' "$work/cover.out" && grep -q 'ran in no half, or in both' "$work/cover.out"; then
  echo "ok: make cover-changed fails when a browser/cdp test has no result"
else
  fail "make cover-changed with a dropped test: $(cat "$work/cover.out")"
fi

# test-cdp-half: the halves run each test once between them, and one with a
# test missing fails. test-but-cdp runs the other packages.
halves="$work/halves"
mkdir "$halves"
cp "$root/engine/Makefile" "$halves/Makefile"
cp "$cover/go" "$halves/go"
if (cd "$halves" && make test-cdp-half HALF=0 GOCMD=./go && make test-cdp-half HALF=1 GOCMD=./go && make test-but-cdp GOCMD=./go) >"$work/halves.out" 2>&1 &&
  [ "$(sed -n 's/^--- PASS: \([^ ]*\) .*/\1/p' "$work/halves.out" | sort | tr '\n' ' ')" = 'ExampleD FuzzE TestA TestAB TestC ' ] &&
  grep -q '^test -race -timeout 45m m/pkg/core$' "$halves/calls"; then
  echo "ok: make test-cdp-half's halves run each browser/cdp test once, test-but-cdp the rest"
else
  fail "make test-cdp-half: $(cat "$work/halves.out" "$halves/calls")"
fi
failed=0
for half in 0 1; do
  if ! (cd "$halves" && DROP=TestC make test-cdp-half HALF=$half GOCMD=./go) >"$work/half.out" 2>&1; then
    grep -q 'TestC' "$work/half.out" && grep -q 'have no result, two' "$work/half.out" && failed=$((failed + 1))
  fi
done
if [ "$failed" -eq 1 ]; then
  echo "ok: make test-cdp-half fails when a browser/cdp test has no result"
else
  fail "make test-cdp-half with a dropped test failed for it in $failed halves, want 1"
fi
if (cd "$halves" && make test-cdp-half GOCMD=./go) >"$work/half.out" 2>&1; then
  fail "make test-cdp-half passes without HALF"
else
  echo "ok: make test-cdp-half needs HALF"
fi

if [ "$failures" -ne 0 ]; then
  echo "$failures failure(s)" >&2
  exit 1
fi
