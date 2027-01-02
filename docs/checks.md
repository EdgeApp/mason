# Mason's own checks

A push to any branch of this repository that the master builds automatically
starts one run of the workflow `checks` of [`Masonfile.ts`](../Masonfile.ts). Each of its
stages runs one script of [`scripts/checks/`](../scripts/checks), which does
the same on any computer with the tools. The stage only chooses the machine,
the tools and the limits.

## The stages

Each stage's result shows on the commit and its pull request in GitHub as
`mason/<stage>`, with a link to the run
([Results on GitHub](masonfile.md#results-on-github)). `mason/setup` is there
only for a run that ended before it had stages.

Every stage starts on its own: none waits for another, and one that fails ends
no other. None reads a secret, and none is tried again.

| Stage | Where | Script | What it runs | Limit |
| --- | --- | --- | --- | --- |
| `static` | Linux | `static.sh` | `npm run typecheck`, `typecheck:masonfiles` and `lint`, Prettier, `npm run check:doc-examples` | 60 min |
| `unit-tests` | Linux | `unit-tests.sh` | `npm run test:lib`, in four parts side by side | 60 min |
| `macos-coverage` | Mac | `macos-coverage.sh` | `npm run coverage`, which fails a file under 90% | 60 min |
| `udm-conditioner` | Linux | `udm-conditioner.sh` | `make udm-cover` on Python 3.13 | 15 min |
| `engine-static` | Linux | `engine-static.sh` | `make engine-gen-check`, `engine-build`, `engine-vet`, `engine-lint-groups` and `engine-lint` | 60 min |
| `engine-tests` | Linux | `engine-tests.sh` | `make engine-test-but-cdp` | 60 min |
| `browser-tests-0`, `browser-tests-1` | Linux | `browser-tests.sh 0`, `1` | `make engine-test-cdp-half` for each half | 60 min |
| `engine-js` | Linux | `engine-js.sh` | `npm test` in `engine/npm/maestro-d` | 60 min |
| `client-linux`, `client-macos` | Linux, Mac | `client.sh` | `npm run test:coverage` in `npm/mason` | 60 min |
| `packages` | Linux | `packages.sh` | packs the npm packages, installs them offline and runs them | 60 min |
| `release-snapshot` | Linux | `release-snapshot.sh` | `make engine-snapshot` with goreleaser v2.20.3 | 60 min |
| `commits` | Linux, on every branch but master | `commits.sh` | `.github/scripts/check-pr-commits.sh` from GitHub's master to the run's commit | 10 min |

- A limit counts from the stage's own start. The run may take 24 hours, which
  covers the wait for a machine.
- `commits` needs no pull request. On a branch that is stacked on another one
  it also reads the other's commits.
- Each script prints how many tests passed and were skipped. The engine's Go
  tests run with `-v` for that, and the log shows all of their output only when
  one fails.
- **Lint runs twice over, as on GitHub.** golangci-lint ends itself after one
  minute, and a 4-core machine that never linted the engine needs longer for
  all of it. So `make engine-lint-groups` lints every package in groups first,
  which fills the linter's cache, and `make engine-lint` then decides.
- **The unit tests run in parts.** One process would take most of its hour and
  leave three of four cores idle. So `unit-tests.sh` runs the web app's tests
  and the others, in three parts by file, side by side on the one machine. Each
  part ignores only the files that another part has, so none is left out. The
  log shows the parts one after another, and the sum of their tests at the end.
- `src/pipeline/selfMasonfile.test.ts` compares the scripts with GitHub's
  workflows, and fails when a step is in those alone.

## Pushes

- A newer push to a branch replaces the branch's older run. Every commit of
  master has a concurrency group of its own, so each keeps its result.
- The checks have priority -50, below the 0 of releases and app builds, so
  they are placed last.
- Without the project's webhook, the master finds pushes by its poll, every
  five minutes, and sees only a branch's newest commit. Of two merges to
  master within one poll, only the second is then checked. The same goes for a
  merge whose delivery never came.
- **Forks are not checked.** The master lists only the branches of this
  repository, where a fork's branches and GitHub's `refs/pull/*` are absent. It
  refuses a webhook delivery that names another repository, and a
  `pull_request` event starts nothing. Someone with the right to request a run
  can ask for one by commit, after reading it.
- **A branch whose Masonfile has no workflow `checks`**, such as one begun
  before it was added, gets no run at all. Rebase it on master and push.
  Missing results are not a pass.

## Machines

The Linux stages ask for nodes of the type `mason-checks`, Linux x86_64. Two
cloud pools have this type, one on a free host and one that costs money, and
Mason starts a machine in the cheaper first. Give no other node or pool the
type, or its work and the checks take each other's places. Without such a pool
the checks wait, and releases build as before.

A stage runs as the worker's own user, without root. Its tools come through the
stage's `tools`, and its packages through `tools.apt`, named as Ubuntu 24.04 and
later name them:

| Stage | Tools and packages |
| --- | --- |
| `static` | Node 24, `build-essential` |
| `unit-tests` | Node 24, `build-essential`, `zip`, `unzip`, `expect`, `git-lfs`, `openssl`, `openssh-client`, `python3` |
| `packages`, `client-linux` | Node 24, Go 1.25.6, `build-essential` |
| `udm-conditioner` | Python 3.13, `make` |
| `engine-static`, `engine-js`, `release-snapshot` | Node 22, Go 1.25.6, `build-essential`, `zip`, `unzip` |
| `engine-tests`, `browser-tests-0`, `browser-tests-1` | the same, with the libraries and fonts that Chromium needs |
| `commits` | git |
| `macos-coverage`, `client-macos` | Node 24, Go 1.25.6 for the client, and `git-lfs`, which must be on the Mac |

Some suites skip tests in silence without a program they drive. So a script
looks for those programs first, and fails naming the missing ones.

The two Mac stages run on any of our ARM64 Macs, in every slot that no build
wants, and have `givesWay: true`
([stage options](masonfile.md)). When an app build finds no free slot, a check
is stopped, the build takes its slot, and the check runs again from its start
once a slot is free. Its result on GitHub stays pending meanwhile. The coverage
run has a home folder of its own, so its tests leave the keychain list that app
builds sign with alone.

FFmpeg 9.1, goreleaser and the tools a computer lacks are downloaded once to
`~/.cache/mason-checks`. All but FFmpeg are checked against their published
checksums. To take a newer FFmpeg 9.1 build, delete its directory there.

## Without Mason

A Mason that is broken cannot be trusted to check its own fix, and while the
master is down nothing is checked. The same scripts run by hand:

```sh
scripts/checks/all.sh     # on a Linux x86_64 machine, every Linux check
scripts/checks/macos.sh   # on an ARM64 Mac, the two Mac checks
scripts/checks/static.sh  # or any one of them
```

Use a clean checkout and a user other than root. The machine needs `curl`, git
and the packages above; on Ubuntu:

```sh
sudo apt-get install -y curl git build-essential zip unzip expect git-lfs openssl openssh-client python3 \
  libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libgbm1 libgtk-3-0t64 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 \
  libasound2t64 fonts-liberation fonts-noto-color-emoji
```

Node, Go and Python are used from `PATH` when they are the right version, and
downloaded when they are not. Both scripts go on past a failure, name the
checks that failed at the end, and then exit with 1. One after another the
Linux checks take close to two hours.

When the master is back, its poll finds each branch's newest commit and checks
it. To put a broken master right, install a release with the fix. An older
release does not open a database that a newer one has migrated, so going back
also means restoring the backup made before the update.
