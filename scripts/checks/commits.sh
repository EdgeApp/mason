#!/usr/bin/env bash
# No work-in-progress commit, tool credit or merge of master between GitHub's
# master and this commit. A stage's checkout has no branches, so master is
# fetched from the public repository, without credentials.
source "$(dirname "$0")/lib.sh"

need git perl
step env GIT_TERMINAL_PROMPT=0 git -c credential.helper= fetch --no-tags \
  https://github.com/EdgeApp/mason.git refs/heads/master
step .github/scripts/check-pr-commits.sh "$(git rev-parse FETCH_HEAD)" "$(git rev-parse HEAD)"
