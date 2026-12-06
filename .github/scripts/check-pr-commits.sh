#!/usr/bin/env bash
# Fails when a pull request still holds work-in-progress commits, credits a
# coding tool, or merges its base branch in.
# Usage: check-pr-commits.sh <base sha> <head sha>
#
# Blocked:
# - commits whose subject starts with fixup!, squash!, amend! or future!
#   (autosquash them first), or with WIP, [WIP], DNM or "do not merge";
# - a message line crediting a coding tool or its model: a Co-authored-by,
#   Generated-by, Assisted-by or Made-with trailer that names one, or a
#   "Generated with …" footer. A person as co-author is fine;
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

tools='anthropic|claude|openai|codex|chatgpt|gpt-[0-9]|cursor|copilot|gemini|devin|aider|windsurf|codeium|tabnine|codewhisperer|amazon q'
credits=$(git log --format='%h%x09%B%x00' "$base..$head" | perl -0 -ne '
  my ($hash, $message) = split /\t/, $_, 2;
  $hash =~ s/^\s+//;
  for my $line (split /\n/, $message // "") {
    next unless $line =~ /^\s*(co-authored-by|generated-by|assisted-by|made-with|ai-assisted-by)\s*:.*(?:'"$tools"')/i
      || $line =~ /^\W*(generated|created|written|made) (with|by|using)\b.*(?:'"$tools"')/i;
    print "$hash $line\n";
  }')
if [[ -n $credits ]]; then
  echo "Commits crediting a coding tool; remove the line:"
  echo "$credits"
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
  echo "$(git rev-list --count "$base..$head") commits checked: none is work in progress, credits a coding tool, or merges the base in."
fi
exit $status
