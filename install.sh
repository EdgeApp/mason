#!/bin/bash
# Installs Mason from a release: no Node.js or npm needed.
#
#   curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash
#   curl -fsSL …/install.sh | bash -s -- master           # and start a master
#   curl -fsSL …/install.sh | bash -s -- worker           # or a worker, or a host
#   curl -fsSL …/install.sh | bash -s -- uninstall worker # stop it and remove Mason
#   curl -fsSL …/install.sh | bash -s -- --cli --user     # only the mason command line
#   curl -fsSL …/install.sh | bash -s -- --cli --user uninstall
#   curl -fsSL …/install.sh | bash -s -- udm-conditioner --ifaces br5:test1,br6:test2
#
# A release installs two programs: mason, the command line (Go), and masond,
# the service (master, worker, host), linked side by side. master, worker
# or host installs that role as a service after the programs, running as
# the account that ran this (with or without sudo in front); as root with no
# other account, Linux uses a mason system user. Words after the role go to
# `masond <role> --install` (`master --worker`, `host --port 8443`).
# uninstall <role> removes the service and the programs and keeps the data;
# --cli uninstall removes a CLI install.
#
# udm-conditioner, run as root on a UniFi Dream Machine, installs Mason's UDM
# conditioner from the release's mason-udm-conditioner-<v>-any tarball
# (checked against SHA256SUMS.udm; no Python inside, the gateway's python3
# runs it) under /persistent/mason-udm-conditioner/releases/<v>, then passes
# the words after it to `mason-udm-conditioner setup` (--ifaces is needed on
# a first install), which points current at it, starts the service and
# prints the pairing key. uninstall udm-conditioner removes the service and
# its boot hook and keeps /persistent/mason-udm-conditioner.
#
# Options: --version <x.y.z>   a release other than the latest
#          --user              install under ~/.mason/app and ~/.local/bin, without sudo
#          --cli               only mason, from the release's CLI archive (checked
#                              against SHA256SUMS.cli), under /opt/mason-cli, or
#                              ~/.mason/cli with --user; no service, so no role
#          --print-version     print the version of the release it would install,
#                              and install nothing (mason update asks first)
#
# Releases come from MASON_REPO (public: no token). A private repository
# needs a token: GITHUB_TOKEN, or `gh auth token` when the GitHub CLI is signed in.
set -euo pipefail

repo=${MASON_REPO:-EdgeApp/mason}
api=${MASON_GITHUB_API:-https://api.github.com}
version=''
user=0
cli=0
print_version=0
role=''
uninstall=0
role_args=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --version) version=${2:?--version needs a version}; shift 2 ;;
    --user) user=1; shift ;;
    --cli) cli=1; shift ;;
    --print-version) print_version=1; shift ;;
    uninstall) [[ -z $role && $uninstall == 0 ]] || { echo "install.sh: uninstall comes before the role" >&2; exit 2; }; uninstall=1; shift ;;
    master | worker | host | udm-conditioner)
      if [[ -n $role ]]; then role_args+=("$1"); else role=$1; fi
      shift ;;
    *)
      if [[ -n $role ]]; then role_args+=("$1"); shift
      else echo "install.sh: unknown option $1" >&2; exit 2; fi ;;
  esac
done

fail() { echo "install.sh: $*" >&2; exit 1; }
[[ $uninstall == 0 || -n $role || $cli == 1 ]] || fail "uninstall needs the role: uninstall master, worker, host or udm-conditioner (or --cli uninstall)"
[[ -z $role || $cli == 0 ]] || fail "--cli installs only the command line: a $role service needs the full release, so leave out --cli"
[[ -z $role || $user == 0 ]] || fail "a $role service needs root: leave out --user"
[[ $print_version == 0 || ( -z $role && $uninstall == 0 ) ]] || fail "--print-version installs and uninstalls nothing: leave out the role and uninstall"

# The role's service is installed as root; sudo keeps who ran this in SUDO_USER.
as_admin() {
  if [[ $(id -u) == 0 ]]; then "$@"; else ${MASON_SUDO:-sudo} "$@"; fi
}

udm=0
[[ $role != udm-conditioner ]] || udm=1
if [[ $udm == 1 ]]; then
  # Python run by the gateway's own python3: one tarball for every platform.
  platform=any
else
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "Mason runs on macOS and Linux, not $(uname -s)" ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "unsupported CPU $(uname -m)" ;;
  esac
  platform=$os-$arch
fi

if [[ $udm == 1 ]]; then
  # The UDM conditioner: the Python package and its unit and boot hook.
  kind=mason-udm-conditioner
  what='UDM conditioner tarball'
  sums=SHA256SUMS.udm
  programs=()
  launcher=bin/mason-udm-conditioner
  user_prefix=''
  system_prefix=/persistent/mason-udm-conditioner
elif [[ $cli == 1 ]]; then
  # The CLI archive: bin/mason and its drivers.
  kind=mason-cli
  what='CLI archive'
  sums=SHA256SUMS.cli
  programs=(mason)
  launcher=bin/mason
  user_prefix=.mason/cli
  system_prefix=/opt/mason-cli
else
  kind=mason
  what=tarball
  sums=SHA256SUMS
  programs=(mason masond)
  launcher=bin/mason
  user_prefix=.mason/app
  system_prefix=/opt/mason
fi

# Only --user reads HOME: cloud-init runs a droplet's first boot without it.
if [[ $user == 1 ]]; then
  prefix=${MASON_PREFIX:-$HOME/$user_prefix}
  bindir=${MASON_BIN:-$HOME/.local/bin}
  as_root=()
  # ~/.mason is also the node's data directory, which must be private.
  if [[ -z ${MASON_PREFIX:-} ]]; then
    mkdir -p "$HOME/.mason"
    chmod 700 "$HOME/.mason"
  fi
else
  prefix=${MASON_PREFIX:-$system_prefix}
  bindir=${MASON_BIN:-/usr/local/bin}
  # One sudo prompt, like Homebrew, unless already root or the prefix is writable.
  if [[ $(id -u) == 0 ]] || { mkdir -p "$prefix" 2>/dev/null && [[ -w $prefix ]]; }; then
    as_root=()
  else
    as_root=(sudo)
  fi
fi

if [[ $uninstall == 1 && $udm == 1 ]]; then
  # setup's own uninstall: the service and the boot hook go; the certificate,
  # the pairing, env and the releases stay in the prefix.
  [[ -x $prefix/current/$launcher ]] || fail "$prefix is not a Mason UDM conditioner install"
  as_admin "$prefix/current/$launcher" uninstall
  exit 0
fi

if [[ $uninstall == 1 ]]; then
  [[ -L $prefix/current ]] || fail "$prefix is not a Mason install"
  if [[ -n $role ]]; then
    # masond runs the service; a 1.x install has only mason, which did.
    if [[ -x $prefix/current/bin/masond ]]; then as_admin "$prefix/current/bin/masond" "$role" --uninstall
    elif [[ -x $prefix/current/mason ]]; then as_admin "$prefix/current/mason" "$role" --uninstall; fi
  fi
  # Only the links into this install: a separate --cli install keeps its mason.
  removed=()
  for program in "${programs[@]}"; do
    case $(readlink "$bindir/$program" 2>/dev/null || true) in
      "$prefix"/*)
        ${as_root[@]+"${as_root[@]}"} rm -f "$bindir/$program"
        removed+=("$bindir/$program") ;;
    esac
  done
  ${as_root[@]+"${as_root[@]}"} rm -rf "$prefix"
  case ${#removed[@]} in
    0) from=$prefix ;;
    1) from="$prefix and ${removed[0]}" ;;
    *) from="$prefix, ${removed[0]} and ${removed[1]}" ;;
  esac
  if [[ -n $role ]]; then echo "Removed Mason from $from; the $role's data directory is kept."
  else echo "Removed the Mason CLI from $from."; fi
  exit 0
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/mason-install.XXXXXX")
trap 'rm -rf "$work"' EXIT

fetch() { # fetch <url> <file> [curl options…]
  local url=$1 file=$2
  shift 2
  curl -fsSL --retry 3 "$@" -o "$file" "$url" || fail "could not download $url"
}

token=${GITHUB_TOKEN:-}
if [[ -z $token ]] && command -v gh >/dev/null 2>&1; then token=$(gh auth token 2>/dev/null || true); fi
auth=(-H "X-GitHub-Api-Version: 2022-11-28")
[[ -z $token ]] || auth+=(-H "Authorization: Bearer $token")
if [[ -n $version ]]; then route="releases/tags/v$version"; else route=releases/latest; fi
if ! curl -fsSL --retry 3 "${auth[@]}" -H 'Accept: application/vnd.github+json' -o "$work/release.json" "$api/repos/$repo/$route"; then
  if [[ -n $token ]]; then fail "$repo has no ${version:-latest} release this token can read"; fi
  fail "$repo has no ${version:-latest} release (a private repository needs GITHUB_TOKEN, or 'gh auth login')"
fi

# Each asset object holds its API URL and then its name.
asset() {
  local url
  url=$(tr -d '\n\r' < "$work/release.json" | sed -E 's/"[[:space:]]*:[[:space:]]*/":/g' | tr '{' '\n' | grep "\"name\":\"$1\"" | grep -o '"url":"[^"]*/releases/assets/[0-9]*"' | head -1 | sed 's/"url":"\(.*\)"/\1/' || true)
  [[ -n $url ]] || fail "the release has no $1"
  echo "$url"
}
sums_url=$(asset "$sums")
fetch "$sums_url" "$work/$sums" "${auth[@]}" -H 'Accept: application/octet-stream'
tarball=$(awk '{print $2}' "$work/$sums" | grep -E "^$kind-[0-9][^ ]*-$platform\\.tar\\.gz$" | head -1 || true)
[[ -n $tarball ]] || fail "the release has no $platform $what"
release=${tarball#"$kind"-}
release=${release%-$platform.tar.gz}
[[ -z $version || $version == "$release" ]] || fail "asked for $version but the release is $release"
if [[ $print_version == 1 ]]; then
  echo "$release"
  exit 0
fi
fetch "$(asset "$tarball")" "$work/$tarball" "${auth[@]}" -H 'Accept: application/octet-stream'
fetch "$(asset install.sh)" "$work/install.sh" "${auth[@]}" -H 'Accept: application/octet-stream'

# The tarball must match the release's $sums.
expected=$(awk -v f="$tarball" '$2 == f {print $1}' "$work/$sums")
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
actual=$(sha256_of "$work/$tarball")
[[ -n $expected && $expected == "$actual" ]] || fail "checksum mismatch for $tarball: refusing to install it"

# The conditioner keeps its releases beside its certificate, state and env.
if [[ $udm == 1 ]]; then dest=$prefix/releases/$release; else dest=$prefix/$release; fi
# A 1.x release (an older master installing its own version) has only the
# root mason launcher, which also runs the service.
if [[ ( -x $dest/$launcher || -x $dest/mason ) && -f $dest/.sha256 && $(cat "$dest/.sha256") == "$actual" ]]; then
  if [[ $udm == 1 ]]; then echo "The Mason UDM conditioner $release is already installed in $dest"
  else echo "Mason $release is already installed in $dest"; fi
else
  ${as_root[@]+"${as_root[@]}"} mkdir -p "$prefix"
  ${as_root[@]+"${as_root[@]}"} rm -rf "$dest.partial"
  ${as_root[@]+"${as_root[@]}"} mkdir -p "$dest.partial"
  ${as_root[@]+"${as_root[@]}"} tar -xzf "$work/$tarball" -C "$dest.partial" --strip-components=1
  # The release stays beside the install, so a master here can serve and push it.
  ${as_root[@]+"${as_root[@]}"} mkdir -p "$dest.partial/release"
  ${as_root[@]+"${as_root[@]}"} cp "$work/$sums" "$work/$tarball" "$work/install.sh" "$dest.partial/release/"
  # Releases that ship the same Node.js share $prefix/node/<its version>, so
  # its path, and a macOS Local Network grant to it, outlasts updates. A
  # different runtime of that version stays where it is, and the release
  # keeps and runs its own node/.
  node_version=$(cat "$dest.partial/node-version" 2>/dev/null || true)
  if [[ $node_version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && -e $dest.partial/node/bin/node && ! -L $dest.partial/node ]]; then
    shared=$prefix/node/$node_version
    if [[ ! -e $shared/bin/node ]]; then
      ${as_root[@]+"${as_root[@]}"} rm -rf "$shared"
      ${as_root[@]+"${as_root[@]}"} mkdir -p "$prefix/node"
      # 755 whatever the umask: the service's user must reach the runtime.
      ${as_root[@]+"${as_root[@]}"} chmod 755 "$prefix/node"
      ${as_root[@]+"${as_root[@]}"} mv "$dest.partial/node" "$shared"
      ${as_root[@]+"${as_root[@]}"} ln -s "../node/$node_version" "$dest.partial/node"
    elif [[ $(sha256_of "$shared/bin/node") == "$(sha256_of "$dest.partial/node/bin/node")" ]]; then
      ${as_root[@]+"${as_root[@]}"} rm -rf "$dest.partial/node"
      ${as_root[@]+"${as_root[@]}"} ln -s "../node/$node_version" "$dest.partial/node"
    else
      echo "Node $node_version in $prefix/node differs from this release's: the release runs its own"
    fi
  fi
  echo "$actual" | ${as_root[@]+"${as_root[@]}"} tee "$dest.partial/.sha256" >/dev/null
  ${as_root[@]+"${as_root[@]}"} rm -rf "$dest"
  ${as_root[@]+"${as_root[@]}"} mv "$dest.partial" "$dest"
  if [[ $udm == 1 ]]; then echo "Installed the Mason UDM conditioner $release in $dest"
  elif [[ $cli == 1 ]]; then echo "Installed the Mason CLI $release in $dest"
  else echo "Installed Mason $release in $dest"; fi
fi
if [[ $udm == 1 ]]; then
  # setup points current at the release only once it compiles, so a failed
  # setup leaves the running release in place; no links in $bindir.
  echo
  as_admin "$dest/$launcher" setup ${role_args[@]+"${role_args[@]}"}
  exit 0
fi
# Services run $prefix/current/bin/masond (1.x ones $prefix/current/mason,
# a link to bin/mason), so an update only repoints these links.
${as_root[@]+"${as_root[@]}"} ln -sfn "$release" "$prefix/current"
${as_root[@]+"${as_root[@]}"} mkdir -p "$bindir"
for program in "${programs[@]}"; do
  if [[ -e $dest/bin/$program ]]; then target=$prefix/current/bin/$program
  elif [[ $program == mason && -e $dest/mason ]]; then target=$prefix/current/mason
  else
    # A 1.x release has no masond: drop the link a newer one left.
    if [[ $(readlink "$bindir/$program" 2>/dev/null || true) == "$prefix/current/bin/$program" ]]; then
      ${as_root[@]+"${as_root[@]}"} rm -f "$bindir/$program"
    fi
    continue
  fi
  ${as_root[@]+"${as_root[@]}"} ln -sfn "$target" "$bindir/$program"
  echo "Linked $bindir/$program"
done
# masond runs the service; in a 1.x release, mason did.
service=masond
[[ -e $dest/bin/masond || $cli == 1 ]] || service=mason
if [[ -n $role ]]; then
  echo
  as_admin "$bindir/$service" "$role" --install ${role_args[@]+"${role_args[@]}"}
  exit 0
fi
echo
echo "Next:"
if [[ $cli == 1 ]]; then
  echo "  mason login <master URL>      sign in to a Mason master"
  echo "  mason test <flow.yaml>        run Maestro flows on a device here"
  echo "  mason update                  update this install"
elif [[ $service == mason ]]; then
  echo "  mason help                    this 1.x release's commands, services included"
elif [[ $user == 1 ]]; then
  echo "  masond                        run a master (prints a setup code)"
  echo "  masond worker --install       install a worker service for this user"
else
  echo "  masond                        run a master (prints a setup code)"
  echo "  sudo masond master --install  install the master service"
  echo "  sudo masond worker --install  install a worker service"
  echo "  sudo masond host --install    install the host"
  echo "  or run this installer again with master, worker or host"
fi
