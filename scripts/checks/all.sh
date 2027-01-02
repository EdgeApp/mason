#!/usr/bin/env bash
# Every Linux check, one after another, without Mason: for when Mason itself is
# down or cannot be trusted to check its own fix (docs/checks.md). It goes on
# past a failure, and fails when any check did. macos.sh has the Mac's checks.
here=$(cd "$(dirname "$0")" && pwd)
failed=()
for check in commits static udm-conditioner engine-static packages client \
  engine-js release-snapshot unit-tests engine-tests 'browser-tests 0' 'browser-tests 1'; do
  printf '\n==== %s\n' "$check"
  read -r script half <<<"$check"
  "$here/$script.sh" $half || failed+=("$check")
done
if [[ ${#failed[@]} -gt 0 ]]; then
  printf '\n==== Failed:\n'
  printf '%s\n' "${failed[@]}"
  exit 1
fi
printf '\n==== Every check passed\n'
