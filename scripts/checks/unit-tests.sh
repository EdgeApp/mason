#!/usr/bin/env bash
# The compiled suite on Linux without the coverage gate: the darwin-only tests
# skip here, so the files they cover would fall under 90% per file.
#
# It is `npm run test:lib` in parts side by side, as one process leaves most of
# a machine idle: the web app's tests, and the others in three. Each part runs
# the whole command and ignores the files the other parts have, so a file that
# no part was given runs in all of them, and never in none.
source "$(dirname "$0")/lib.sh"

# terminalPrompt.test.ts drives the prompts through expect; the others are what
# the archive, LFS, SSH, certificate and conditioner tests run.
need expect git-lfs zip unzip openssl ssh-keygen python3 make cc
use node 24
step npm ci
step npm run build

# The tests flush thousands of small files and databases. In memory they do not
# wait for a disk that the machine shares with others.
if [[ -d /dev/shm && -w /dev/shm ]]; then export TMPDIR=/dev/shm; fi

parts=3
logs=$(mktemp -d)
pids=()
trap 'rm -rf "$logs"' EXIT
# The largest files first, each to the part that has the least so far.
find lib -path lib/web -prune -o -name '*.test.js' -printf '%s %p\n' | sort -k1,1nr -k2 |
  awk -v parts=$parts '{
    least = 1
    for (part = 2; part <= parts; part++) if (size[part] < size[least]) least = part
    size[least] += $1
    print least, $2
  }' >"$logs/files"

part() {
  printf '== part %s: npm run %s\n' "$1" "$2"
  npm run "$2" -- "${@:3}" >"$logs/$1" 2>&1 &
  pids+=($!)
}
echo
part web test:lib:web
for ((number = 1; number <= parts; number++)); do
  mapfile -t ignored < <(awk -v part=$number '$1 != part { print "--ignore=" $2 }' "$logs/files")
  part $number test:lib:node "${ignored[@]}"
done

failed=()
for index in "${!pids[@]}"; do
  name=$([[ $index == 0 ]] && echo web || echo "$index")
  wait "${pids[$index]}" || failed+=("$name")
  printf '\n==== part %s\n' "$name"
  cat "$logs/$name"
done
printf '\n==== in all\n'
cat "$logs/web" "$logs"/[0-9] | awk '/^  [0-9]+ (passing|pending|failing)/ { n[$2] += $1 }
  END { printf "%d passing, %d pending, %d failing\n", n["passing"], n["pending"], n["failing"] }'
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "Failed parts: ${failed[*]}"
  exit 1
fi
