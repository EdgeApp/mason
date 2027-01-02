#!/usr/bin/env bash
# The Mac's checks, one after another, without Mason; see all.sh.
here=$(cd "$(dirname "$0")" && pwd)
failed=()
for check in macos-coverage client; do
  printf '\n==== %s\n' "$check"
  "$here/$check.sh" || failed+=("$check")
done
if [[ ${#failed[@]} -gt 0 ]]; then
  printf '\n==== Failed:\n'
  printf '%s\n' "${failed[@]}"
  exit 1
fi
printf '\n==== Every check passed\n'
