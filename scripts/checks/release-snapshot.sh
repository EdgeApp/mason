#!/usr/bin/env bash
# The engine's binaries, archives and checksums for every platform, into
# dist/goreleaser. The release is disabled and --snapshot skips publishing, so
# nothing leaves the machine.
source "$(dirname "$0")/lib.sh"

need make
use node 22
use go 1.25.6
version=v2.20.3
base=https://github.com/goreleaser/goreleaser/releases/download/$version
name=goreleaser_Linux_x86_64.tar.gz
# The archive has no top directory.
fetch "goreleaser-$version" "$base/$name" "$(published "$base/checksums.txt" "$name")" 0
step make engine-snapshot GORELEASER="$CHECKS_CACHE/goreleaser-$version/goreleaser"
