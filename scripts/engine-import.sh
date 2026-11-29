#!/bin/sh
# Prints the merge that last imported maestro-d into engine/: the merge whose
# second parent is the maestro-d commit recorded in engine/.maestro-d-import.
# Each git subtree pull writes the pulled commit there (README, "The
# engine"). The lookup reads only that record and the merges' parents, so it
# does not depend on first-parent order, trailers, go.mod or tree contents.
# Fails, naming the record, when the record is missing, empty or not a full
# commit, or when no merge in HEAD's history has the recorded commit as its
# second parent.
set -eu

record=engine/.maestro-d-import
cd "$(git rev-parse --show-toplevel)"

if [ ! -f "$record" ]; then
  echo "engine-import: $record is missing; write the maestro-d commit of the last subtree pull there" >&2
  exit 1
fi
upstream=$(tr -d '[:space:]' <"$record")
if [ -z "$upstream" ]; then
  echo "engine-import: $record is empty; write the maestro-d commit of the last subtree pull there" >&2
  exit 1
fi
if ! printf '%s\n' "$upstream" | grep -Eqx '[0-9a-f]{40}'; then
  echo "engine-import: $record holds '$upstream', not a full 40-character commit" >&2
  exit 1
fi

import=$(git rev-list --merges --parents HEAD | awk -v s="$upstream" '$3 == s { print $1; exit }')
if [ -z "$import" ]; then
  echo "engine-import: no merge in HEAD's history has $upstream, from $record, as its second parent" >&2
  exit 1
fi
echo "$import"
