#!/usr/bin/env bash
# Fails when a pull request still holds work-in-progress commits, or merges its
# base branch in. Usage: check-pr-commits.sh <base sha> <head sha>
#
# Blocked:
# - commits whose subject starts with fixup!, squash!, amend! or future!
#   (autosquash them first), or with WIP, [WIP], DNM or "do not merge";
# - a merge commit that brings the base branch in (rebase onto it instead).
# Other merge commits are allowed: they import another repository's history,
# as engine/ carries maestro-d's.
set -euo pipefail

base=$1
head=$2
status=0

wip=$(git log --no-merges --format='%h %s' "$base..$head" |
  grep -iE '^[0-9a-f]+ (fixup!|squash!|amend!|future!|wip([^a-z]|$)|\[wip\]|dnm([^a-z]|$)|do not merge)' || true)
if [[ -n $wip ]]; then
  echo "Work-in-progress commits; autosquash or reword them before merging:"
  echo "$wip"
  status=1
fi

for merge in $(git rev-list --merges "$base..$head"); do
  for parent in $(git rev-list --parents -n 1 "$merge" | cut -d ' ' -f 3-); do
    if git merge-base --is-ancestor "$parent" "$base"; then
      echo "$(git log -1 --format='%h %s' "$merge") merges the base branch in; rebase onto it instead."
      status=1
    fi
  done
done

if [[ $status == 0 ]]; then
  echo "$(git rev-list --count "$base..$head") commits checked: none is work in progress, and none merges the base in."
fi
exit $status
