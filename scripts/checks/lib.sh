# Shared by the scripts of this directory, which source it: strict mode, the
# repository's root as the working directory, and a clean environment, so that
# a check does the same on a Mason node, on a test machine and by hand.
# docs/checks.md lists the scripts.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

export CI=true
# Mason's own settings switch tests on and off and move their directories, and
# forced colour changes what some tests read. A check has none of them.
unset FORCE_COLOR CLICOLOR_FORCE
for name in $(compgen -e | grep -E '^(MASON|MAESTRO_D)_' || true); do
  unset "$name"
done

# Downloads stay here between runs, one directory for each version.
CHECKS_CACHE=$HOME/.cache/mason-checks

step() {
  printf '\n== %s\n' "$*"
  "$@"
}

# need <command>…: some suites skip tests in silence without one of these.
need() {
  local missing=()
  for name in "$@"; do
    command -v "$name" >/dev/null || missing+=("$name")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    echo "Missing: ${missing[*]}. docs/checks.md lists each check's packages." >&2
    exit 1
  fi
}

# fetch <directory> <url> [<sha256> [<levels>]]: unpacks an archive into a
# directory of the cache, once, without its own top directory (or that many
# levels of them).
fetch() (
  target=$CHECKS_CACHE/$1 url=$2 sum=${3-none}
  [[ ! -d $target ]] || exit 0
  mkdir -p "$CHECKS_CACHE"
  work=$(mktemp -d "$CHECKS_CACHE/.new.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  echo "Downloading $url"
  curl -fsSL --retry 3 -o "$work/archive" "$url"
  if [[ $sum != none ]] && ! shasum -a 256 -c - >/dev/null <<<"$sum  $work/archive"; then
    echo "The checksum of $url is not the published one." >&2
    exit 1
  fi
  mkdir "$work/files"
  tar -xf "$work/archive" -C "$work/files" --strip-components="${4:-1}"
  [[ -d $target ]] || mv "$work/files" "$target"
)

# published <url> <file>: the SHA-256 a list of checksums gives for a file.
published() {
  curl -fsSL --retry 3 "$1" | awk -v file="$2" '$2 == file || $2 == "*" file { print $1 }' | grep .
}

# use <tool> <version>: the tool on PATH when it is that version, as on a Mason
# node, which installs it for the stage; else a download of it.
use() {
  local tool=$1 version=$2 os arch name base found
  case $(uname -s)-$(uname -m) in
    Linux-x86_64) os=linux arch=x64 ;;
    Darwin-arm64) os=darwin arch=arm64 ;;
    *) echo "The checks run on Linux x86_64 and macOS ARM64." >&2; exit 1 ;;
  esac
  case $tool in
    node)
      found=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
      if [[ $found != "$version" ]]; then
        base=https://nodejs.org/dist/latest-v$version.x
        name=$(curl -fsSL --retry 3 "$base/SHASUMS256.txt" |
          grep -oE "node-v[0-9.]+-$os-$arch\.tar\.gz$")
        fetch "${name%.tar.gz}" "$base/$name" "$(published "$base/SHASUMS256.txt" "$name")"
        export PATH="$CHECKS_CACHE/${name%.tar.gz}/bin:$PATH"
      fi
      echo "node $(node --version)"
      ;;
    go)
      found=$(cd / && GOTOOLCHAIN=local go env GOVERSION 2>/dev/null || true)
      if [[ $found != "go$version" ]]; then
        name=go$version.$os-${arch/x64/amd64}.tar.gz
        base=https://dl.google.com/go
        fetch "go$version" "$base/$name" "$(curl -fsSL --retry 3 "$base/$name.sha256")"
        export PATH="$CHECKS_CACHE/go$version/bin:$PATH"
      fi
      go version
      ;;
    python)
      found=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)
      if [[ $found != "$version" ]]; then
        base=$(curl -fsSL --retry 3 https://raw.githubusercontent.com/astral-sh/python-build-standalone/latest-release/latest-release.json |
          sed -nE 's/.*"asset_url_prefix": *"([^"]+)".*/\1/p')
        name=$(curl -fsSL --retry 3 "$base/SHA256SUMS" |
          grep -oE "cpython-${version//./\\.}\.[0-9]+\+[0-9]+-$([[ $os == linux ]] && echo x86_64-unknown-linux-gnu || echo aarch64-apple-darwin)-install_only\.tar\.gz$")
        fetch "${name%.tar.gz}" "$base/$name" "$(published "$base/SHA256SUMS" "$name")"
        export PATH="$CHECKS_CACHE/${name%.tar.gz}/bin:$PATH"
      fi
      python3 --version
      ;;
  esac
}

# The capture tests check every muxed file with ffprobe. Ubuntu's own FFmpeg is
# older than the 7.1 that the ipcm/pcmC checks need. BtbN's static builds keep
# only the newest release branches, so this is 9.1.
use_ffmpeg() {
  fetch ffmpeg-n9.1 https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz
  export PATH="$CHECKS_CACHE/ffmpeg-n9.1/bin:$PATH"
  # ffprobe-backed tests fail rather than skip.
  export MAESTRO_D_REQUIRE_FFPROBE=1
  ffprobe -version | head -1
}

# go_counts <log of go test -v>: how many tests passed and were skipped.
go_counts() {
  awk '/^ *--- (PASS|SKIP|FAIL):/ { n[$2]++ }
    END { printf "Go tests and subtests: %d passed, %d skipped, %d failed\n", n["PASS:"], n["SKIP:"], n["FAIL:"] }' "$1"
}
