# Masonfile reference

A project's `Masonfile.ts` tells Mason how to build it. This document is the
reference for the Masonfile API and for the parts of Mason it relies on: nodes,
workflows, stages, the stage context, build numbers and Apple signing. The
TypeScript types are in [`types/mason/index.d.ts`](../types/mason/index.d.ts),
the types-only package `@edge.app/mason-types`.

## 1. Model in one page

- A **project** is one repository, configured on the master: its app IDs,
  branch rules, secrets and settings. People see projects according to their
  role (admin, manager, developer, tester).
- A project's `Masonfile.ts` defines one or more **workflows** (`build`,
  `nightly`, `release`, …). A workflow is a graph of **stages**.
- A **run** is one execution of one workflow at one pinned commit. Runs are
  numbered per project and workflow (Run 412). Pages call this the run
  number, so it is never taken for the app's build number, which a run
  page leads with when the run reserved one (Build 26110201).
- A **stage** is one exported TypeScript function executed on one **worker
  node** chosen by the stage's node selector. Stages run in declaration order
  unless grouped as **parallel**, expanded as a **matrix**, or wired
  explicitly with `needs`.
- Stages pass **files** to each other with stash/unstash, and pass small
  **values** by returning them. Runs pass files to later runs, including runs
  of other workflows, through saved **artifacts**.
- **Published builds** are the installable packages (IPA, APK, DMG, EXE, MSI,
  and iPhone Simulator apps, zipped) that appear on the host under the project's home, for testers whose groups
  include the app. **Artifacts**
  are everything else a run saves: reports, test results, logs, binaries.
- Every byte a stage prints — its own `console.log` and everything it runs —
  is streamed live to the master and the host and kept with the run.
- **Only the master holds repository credentials.** Workers fetch source code
  from the master over its WebSocket link and never talk to GitHub.
- **Configuration lives in the Masonfile.** Anything about how a project
  builds — workflows, triggers, stages, node selection, tools, build-number
  schemes, retention, artifact visibility — is code in `Masonfile.ts`, versioned
  with the branch it builds. The master holds only state (counters, runs,
  devices), secrets and credentials, and the few settings that guard against
  a branch granting itself something: which branches may build at all, which
  app IDs a project owns, which nodes may sign, and cloud budgets.

### Two kinds of code in one file

A Masonfile exports:

1. **`setup(m)`** — declares workflows and stages. Mason runs it on a worker
   labelled `setup` (below), **with no secrets**: no secret environment variables, no injected files, no
   upload tokens. It must be deterministic for a given commit, branch, trigger
   and parameters, and must not have side effects. It returns nothing; it
   records the graph by calling `m`. The master caches the validated graph by
   commit, workflow, branch, trigger and parameters, so setup runs only when
   that combination is new.
2. **Stage functions** — the work. Each is an exported `async function` that
   receives a `Stage` context. It runs on the worker the stage was assigned to,
   receives only the secrets that stage declared, and talks to Mason only
   through the context.

```ts
import type { Setup, Stage } from '@edge.app/mason-types'

export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber('app.edge.eddy', { format: 'YYMMDDCC', check: 'apple' })
  m.stage('test', { on: 'linux', tools: { node: '24' }, run: unitTests })
  m.stage('mac', { on: 'mac-xcode', publishes: ['app.edge.eddy'], run: buildMac })
}

export async function unitTests(ctx: Stage) {
  await ctx.sh('npm ci && npm test')
}

export async function buildMac(ctx: Stage) {
  const build = ctx.getBuildNumber('app.edge.eddy')
  await ctx.sh(`scripts/make-dmg.sh ${build}`)
  await ctx.publish({ app: 'app.edge.eddy', platform: 'macos',
                      path: `build/Eddy-${build}.dmg`, version: '0.3.3', buildNumber: build })
}
```

`import type` is erased by Node's type stripping, so the file needs nothing at
run time: every capability comes through `m` and `ctx`. The types are only for
editors and type-checking: the package `@edge.app/mason-types` provides them
(in the Mason repository under `types/mason/`, published to npm at Mason's
version: `npm install -D @edge.app/mason-types`). The older name
`@mason/types` still type-checks the same. A repository without it still
builds; only the editor loses the types. The `mason` command and its
JavaScript client are `@edge.app/mason` on npm; Mason itself, the service,
installs from its GitHub release (section 2 shows how).

Stage functions are referenced **by value** (`run: buildMac`); setup maps each
reference to its export name. A function that is not exported is an error,
because the stage run imports the module and calls the export by name. Ordinary
non-exported helpers (like `archiveIos` in section 13) can be called from
stage functions freely.

Module top-level code runs in both kinds of run. Keep it to imports and
constants.

## 2. Nodes and node types

A worker **node** is a computer running `mason worker`. It needs no
configuration file. One command installs Mason (with its own Node runtime;
no Node or npm needed beforehand), starts the worker and its helper as
services, and prints the pairing key:

```sh
curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- worker
# Pairing key: mason1:mldsa65:…
```

It asks for your password once (or put `sudo` before `bash`); the worker runs
as the account that ran it, and as a `mason` system user when that is root on
Linux. Every computer installs this way, cloud machines included: a node never
downloads Mason from the master or the host. `master` and `host` work the
same way, and `uninstall <role>` removes the service and the program and keeps
the data.
An administrator enters the pairing key and the node's address (URL, IP
address or DNS name) in **Add node** on the master, or through the API. The
master pairs, then sets the node's name, type and labels and manages its
software (below). macOS and Linux work this way; Windows uses a PowerShell
equivalent when Windows workers are supported.

The node reports its OS (`macos`, `linux`, `windows`), architecture (`arm64`,
`x64`), installed Xcodes, free disk and installed tools. The master keeps the
list of nodes and their types; types are free-form names an administrator
chooses (`mac-xcode`, `linux`, `mac-simulators`).

**The `setup` label.** A run's setup executes its branch's Masonfile before
any stage selector applies, so it runs only on nodes labelled `setup`. Every
node, permanent cloud node and pool carries the label unless an
administrator removes it, as from a signing node that should run only the
stages that ask for it. A Masonfile cannot ask for `setup` in a selector.

A stage's **node selector** says where it may run:

```ts fragment
on: 'mac-xcode'                                   // a node of this type
on: { os: 'linux' }                               // any Linux node
on: { type: 'mac-xcode', labels: ['apple-signing'] }
on: { os: 'macos', arch: 'arm64', labels: ['simulators'] }
on: 'master'                                      // the master's own worker, if it has one
on: [{ os: 'linux' }, { os: 'macos' }]            // any of these: Linux or macOS
```

All given fields of a selector must match. A list means any of its
selectors (up to 8), tried in order, entry by entry:

- The stage takes the free node of the earliest entry that has one: among
  that entry's free nodes, the least loaded, then the first by name.
- Otherwise it takes a pool matching that entry, which starts one machine
  (or is already starting or waiting for one), and only then the next
  entry. The entry's pools are those of its type whose machines have its
  `os`, `arch` and every one of its `labels`, tried from the lowest price per
  hour: a VM host's pools cost nothing, so they come before paid ones, and
  equal prices go to the smaller machine. A pool that cannot start one now (its account gone, backing
  off after errors, the budget spent) passes to the entry's next pool, then
  to the next entry. A pool full of machines passes to a later pool of the
  entry that can start one, and the stage waits on the full pool only when
  none can. A NoMac pool held back by its account's limit alone, with no Mac
  of its own, passes to the next entry too.
- A pool (of this entry or a later one) already starting a machine for
  this stage serves it before an earlier pool starts another, so a stage
  never starts machines in two pools. A machine another stage is starting
  holds no earlier pool back.
- So list the cheaper or faster choice first.

A list asks for Xcode only when every entry asks for macOS, and a stage that
needs Xcode never asks a pool for an entry that is not macOS. `tools`
(section 7) also constrain placement: a node qualifies only if it has the
tools or can install them, and within an entry a free node that already
has them comes before one that must install them.

### Node types carry their software

A node type is defined on the master with the software every node of that
type keeps installed, and the master keeps each node at that state:

```json
{
  "type": "mac-xcode",
  "os": "macos",
  "software": {
    "xcode": ["26.1", "26.0.1"],
    "simulators": ["iOS 26.1", "watchOS 26.1"],
    "commandLineTools": true,
    "rosetta": true,
    "brew": ["cocoapods", "xcodegen", "swiftlint"],
    "node": ["24"],
    "java": ["21"]
  },
  "settings": { "neverSleep": true, "developerMode": true, "uiAutomation": true }
}
```

A Linux type lists `apt` (or `dnf`) packages and `docker: true` instead of
Xcode and Homebrew. Anything a stage's `tools` asks for beyond its type is
installed on demand. When a node needs something only a person can do, the
master shows it on the node's page as a checklist item with instructions, and
does not assign stages that depend on it until it is done. The sign-in of the
Apple ID for Xcode downloads holds stages back the same way, but is on no
node's page: administrators see it on Projects & apps and in Settings.

A stage waits in `queued` until a matching node is free. If no paired node or
cloud pool could ever match, the run fails at setup validation with the unmet
selector.

### Cloud node types

A node type can also be backed by a **cloud pool** an administrator configures
on the master. Each pool names a **cloud account** added on the master's Cloud
page. When a stage needs that type and no node of it is free, the master starts
a cloud machine in that account, which then behaves like an in-house computer
until it has been idle for an hour:

```json
{
  "type": "linux-cloud",
  "account": "digitalocean",
  "provider": "digitalocean",
  "region": "sfo3",
  "size": "s-4vcpu-8gb",
  "image": "ubuntu-24-04-x64",
  "labels": ["setup", "docker"],
  "maxNodes": 2,
  "slots": 2,
  "ttlMinutes": 60,
  "maxHoursPerNode": 12
}
```

- **Reused like your own computer.** A running cloud machine takes any number
  of stages of its type, `slots` at a time, and keeps its checkouts, installed
  tools and caches between them, so later stages start fast.
- **Snapshot instead of starting from scratch.** When a machine has run no
  stage for `ttlMinutes` (default 60), the master retires it: it stops Mason,
  removes the node's identity and any stage leftovers, powers the machine off,
  saves a provider **snapshot**, destroys the machine, and replaces the pool's
  previous snapshot with the new one. The snapshot and the machine are recorded
  in the master's database.
- **Restore from the snapshot.** The next time the pool needs a machine, the
  master creates it from that snapshot. It boots with the tools and caches it
  had, generates a fresh identity, pairs with a new one-time secret, and is
  ready in the time it takes to boot plus any software the node type gained
  since. Several machines can start from the same snapshot; each gets its own
  identity.
- **Fallback.** If the snapshot is gone (deleted by hand, or the provider
  cannot use it), the master starts from the plain `image` instead, installs
  Mason and the node type's software, and snapshots that machine when it
  retires, so the following start is fast again.
- A new machine installs the master's own release from GitHub, as the
  public install command does, so it needs to trust no certificate but
  GitHub's. A master that runs no GitHub release (one built from source), or
  whose release has no tarball for the machine's platform, starts no
  machine and says why. Pools are added and edited on the Cloud page, where the region, size and image lists come from the
  provider. A master with no node labelled `setup` connected starts a machine
  to run a run's setup from a pool whose machines carry the label: the
  lowest-priced first and the Macs' last, and past one that is full or cannot
  start a machine to the next. So a cluster can be cloud machines alone.
- The machine's first-boot data carries the one-time pairing secret; the
  master dials it, checks the secret, pins its key, and assigns stages. The
  provider's firewall admits the link port only from the master's public
  address; the master checks that address every minute and updates the rule
  when it changes.
- **Kept on the master's release.** A machine that runs an older Mason than
  the master (the master was updated since it started) takes no new stage:
  it finishes the one it is running, then retires, and the next machine
  installs the master's release. The master does not push updates to pool
  machines.
- `maxNodes` caps concurrent machines; stages wait rather than exceed it. It
  is any whole number of at least 1, but two at most for macOS VMs on a Mac,
  and for a NoMac pool what NoMac runs at once for its account (below).
  `maxHoursPerNode` retires a machine after its current stage even if it never
  goes idle. On startup the master lists the provider's machines and snapshots
  tagged with its pools and deletes any it has no record of, so a crash cannot
  leak machines or snapshots.
- **Monthly budget.** Cloud spend is capped at **$200 per calendar month**
  across pools, test machines and test storage (an administrator can change
  the cap). The master counts pool machine running time at each size's price
  plus snapshot storage, test machines' hours at theirs, and test Spaces'
  stored bytes, since the provider account also pays for other machines. At
  80% and 95% it warns managers and administrators on the master, with the
  day the budget runs out at this rate, and at 50% when that is reached in
  the month's first ten days (UTC). Each warning also goes once a month to
  the browsers subscribed to [pop-ups](api.md#pop-ups). At the cap pools create no new
  machines: running stages finish, idle machines retire, and stages that need
  a cloud type wait until the next month or a raised cap, with a reason that
  says so: "The monthly cloud budget of $200 is spent. It resets on
  2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under
  Cloud budget". Test machine and test Space creates are then
  refused (409), or refused 503 while part of the spend cannot be read.
- A pool can also run on **NoMac** (Apple silicon Macs with Xcode, by the
  minute): the master starts a NoMac Mac, installs Mason on it for the user,
  runs the worker as a NoMac service, and reaches it through NoMac's SSH
  gateway, so the Mac accepts no inbound connection. Mason keeps a Mac for up
  to eight hours, and has NoMac end it once it has cost a tenth more than the
  pool's hours do at NoMac's price (5 dollars, NoMac's own cap, while NoMac
  has given no price). Its Macs are never snapshotted, and a
  retired one is stopped.
- **How many Macs at once** is the NoMac account's own limit, which its owner
  raises at NoMac. Mason asks NoMac for it every five minutes, so a raised
  limit needs no restart; a pool keeps its `maxNodes` until someone raises
  that too. All of an account's pools share the limit: with it reached, a
  stage waits, or goes to a later pool with room. A limit that falls ends no
  Mac that runs, and a pool set higher keeps its number. While NoMac does not
  answer, or gives no number, the last one holds. A Mac the account runs
  outside Mason (a person's, another master's) counts at NoMac but not in
  Mason's own count: NoMac then refuses the start, and the pool asks again
  five minutes later. The first Mac has the account's default drive and NoMac
  gives each further one its own, or Mason asks for none when NoMac has no
  drive left.
- DigitalOcean (Linux) is the first provider. A provider's API key is a cloud
  account on the master: an administrator or manager adds it on the Cloud page
  (or with `mason cloud accounts add --key-stdin`), where Mason checks it and
  shows the account's state. The key is kept only in the master's database and
  its encrypted backups, and is never shown again; an account a pool uses
  cannot be removed.

## 3. Workflows

Stages declared directly on `m` belong to the default workflow `build`, which
runs on pushes to automatic branches and on requests. Additional workflows:

```ts fragment
m.workflow('nightly', {
  triggers: [{ schedule: '0 3 * * *', branches: ['master'] }],
}, (w) => {
  w.stage('soak', { on: 'mac-simulators', timeout: '4h', run: soakTests })
})

m.workflow('release', {
  triggers: [{ request: true }],
  params: {
    track: { type: 'choice', choices: ['testflight', 'store'], default: 'testflight' },
    notes: { type: 'text' },
  },
  concurrency: { group: 'project', cancelPrevious: false },
}, (w) => { /* … */ })
```

### Workflow options

| Option | Meaning |
| --- | --- |
| `triggers` | When runs start (below). Default for `build`: `[{ push: true }, { request: true }]`. |
| `params` | Typed parameters shown on the request form and accepted by the API. |
| `env` | Non-secret environment for every stage. |
| `timeout` | Whole-run limit. Default 4 h. |
| `concurrency` | `{ group: 'branch' \| 'workflow' \| 'project' \| string, cancelPrevious?: boolean }`. One run per group at a time; `cancelPrevious` cancels the older run instead of queueing (below). Default `{ group: 'branch' }`. |
| `keep` | Retention: `{ runs?: number, days?: number, artifactDays?: number, stashes?: number }`. `stashes` (default 3) is how many recent runs keep their stashes for restarts. |
| `failFast` | Cancel running stages when any stage fails. Default `true`. |
| `commitStatus` | `true` shows each stage's result on the run's commit on GitHub (below). Default `false`. |

### Results on GitHub

With `commitStatus: true` each stage of the workflow is one commit status on
the run's commit, so it shows on the commit and on its pull request, with a
link to the run:

```ts fragment
m.workflow('checks', {
  triggers: [{ push: true }],
  commitStatus: true,
}, (w) => {
  w.stage('lint', { on: 'linux', run: lint }) // mason/lint
})
```

- The status is named `mason/<stage>`. It is `pending` from the run's start,
  then `success`; `failure` for a stage that failed, timed out or is
  unstable; or `error` for one that was cancelled, interrupted or skipped.
  Post stages have none.
- A run that ends before it has stages, such as one whose setup fails, is the
  one status `mason/setup`.
- When several runs have the same commit, the newest one that has or awaits a
  result shows. A run that is replaced or cancelled leaves the status to the
  older one.
- The description is a fixed phrase with the duration. No log text, error or
  reason goes to GitHub.

The master sends them with its own GitHub connection, so no stage needs a
token. The connection is a token or a GitHub App that may write commit
statuses; an SSH key cannot, and the master then says so in its notices. The
link needs the host's address in Settings. The master keeps to GitHub's
limits, so a status can come later than the result when many runs end at once
or GitHub does not answer; it is tried for 24 hours.

### Triggers

| Trigger | Starts a run when |
| --- | --- |
| `{ push: true, branches?: [...] }` | A new commit appears on a branch whose master branch rule is `automatic` — reported by a GitHub webhook within seconds, or found by the master's poll — and, with `branches`, that one of its globs matches (`*` within a path segment, `**` across). Without `branches`, every automatic branch. |
| `{ request: true }` | A developer, manager or admin, or a `build` API key, requests it. |
| `{ schedule: '<cron>', branches: [...] }` | The cron time passes (master's time zone). |
| `{ after: { workflow, status?: 'success' \| 'completed' } }` | Another workflow of the same project finishes a run of the same commit. Runs of other projects cannot be started or awaited. |
| `{ deviceRegistered: true }` | A new iOS device is provisioned (rebuild ad hoc builds): on the default branch, and on `build` of each automatic branch whose last push setup recorded it. |

The master's **branch rules decide which branches may build at all**. A
Masonfile trigger can narrow that, never widen it: a schedule on a branch with
no rule does nothing, and a push trigger fires only on `automatic` branches.
So, as in Jenkins, the Masonfile says which branches build on push and the
master's rule is the ceiling: with the rule `**` → automatic (not `*`, which
matches within one path segment and so misses branches like `paul/x`),

```ts fragment
m.workflow('build', {
  triggers: [{ push: true, branches: ['master', 'develop', 'staging', 'beta'] }, { request: true }],
}, (w) => { /* … */ })
```

builds pushes to those four branches, and any other branch only on request.

**A push while a run is active.** On a branch where every workflow with a push
trigger has `cancelPrevious: true`, each push starts its runs at once and they
replace the older ones of their group:

```ts fragment
m.workflow('checks', {
  triggers: [{ push: true }],
  concurrency: { group: 'branch', cancelPrevious: true },
}, (w) => { /* … */ })
```

- Runs are ordered by their push. An older one that is ready last does not
  cancel the newer one: it ends as replaced.
- A late or repeated report of an older commit changes nothing. When a branch
  is put back to an earlier commit, the next poll after its run ends checks it
  again, unless its checks had passed.
- The branch's newest Masonfile that was read decides, or the default
  branch's for a new branch.

On every other branch a push waits until the branch has no run, a requested
one included, and only the newest waiting commit is then built.

A push also makes a run of `build`, which reads the Masonfile. When `build` has
no push trigger that run ends as cancelled after its setup, is removed a day
later, and never counts for `keep`.

**Deciding a push.** The master decides each push itself and starts no node
for one it will not build, cheapest first:

1. A commit with no Masonfile builds nothing — unless a node might still
   find one: a name that matches ignoring case, or a path through a
   symlinked directory or a submodule, is left to setup.
2. When every `m.workflow(…)` is a statement of `setup`'s own body with a
   literal name, and its `triggers` and their `branches` are written out as
   literals (or left out), the master reads them from the Masonfile's source
   without running it or anything it imports. `setup` must take that one
   parameter, used only as `m.<name>` and never handed to other code; the
   options must be plain properties (no `__proto__`, getters or methods);
   and nothing else in the file may name `setup` (no other declaration,
   assignment, loop head or export alias). Nor may code that runs while
   the module loads or setup runs — top-level statements, setup with what
   it defines, and the functions they call or pass on (a stage's `run:`
   function does not count) — use `arguments`, `eval`, `Function`,
   `globalThis`, `Object`, `Reflect` or `Proxy`, reach a `prototype`,
   `__proto__` or `constructor`, delete, or write to any member or to a
   name it does not declare.
3. Otherwise (a computed list, a workflow declared by a helper or only on
   some branches) the master uses the push triggers the branch's last push
   setup of `build` recorded, while the Masonfile and the files it imports
   are the same as then. **Cached push triggers may depend only on the
   Masonfile and its relative imports** (`./…`, `../…`, and theirs; JSON
   files too): a Masonfile is never decided this way when any of those
   files imports anything else (a package, `#…`, any `node:` module), uses
   `import()`, `import.meta`, `process`, `require`, `globalThis`, `fetch`
   or `eval`, reaches a `constructor` or `prototype` or a member by a
   computed key, is a symlink or reaches one, is missing, is over 256 KB,
   or there are more than 200 of them.
4. Only when neither tells — a new branch, a changed Masonfile, or a mirror
   that does not answer within 20 seconds — does the push run setup, which
   records the triggers for the next push. A run its push trigger does not
   cover ends cancelled: "Not built: `<branch>` is not in the push trigger's
   branches", and its commit is recorded as not built, like one the master
   skipped.

A push that is not built is recorded on its branch (`skippedReason` in the
build settings API) and decided once per commit, again only if the
project's Masonfile path changes. A push trigger's triggers may depend on
`m.branch`.

**Webhooks.** The host exposes `POST /api/webhooks/github/<project>`. GitHub
calls it on every push; the host checks the size and rate, and passes the raw
body and signature header to the master over the master's link. The master
verifies the signature with the project's webhook secret (which never leaves
the master) and schedules the push. While the master is unreachable the host
keeps the latest delivery per project and branch and passes it on when the
link returns. The master still polls every 5 minutes, so a missed webhook
only delays a build.

**Polling.** Each poll lists every branch head of the repository at once
and compares each automatic branch's head with what the master already
decided for it: a head whose commit built, failed three times, was not
built (by the master's decision, or by a setup whose push trigger left the
branch out), or is the one the branch's run holds needs nothing; a commit
that failed fewer than three times is tried again. The changed ones,
and ones never seen, are decided, at most 20 per project and poll, in this
order: branches an exact `automatic` rule names, in rule order; then
branches the Masonfile's push triggers name literally (no `*`), as the
default branch's last push setup recorded them (else the latest setup of
any branch); then the rest, the one that has
waited longest first. The others wait for the next poll (`waitingCommit` and
`waitingSince` in the build settings API), so a repository with hundreds of
branches still builds a push to any of them within a few polls. Deleted
branches stop appearing, and pull requests from forks are not branches of
the repository.

### Parameters

```ts fragment
params: {
  track:  { type: 'choice', choices: ['testflight', 'store'], default: 'testflight' },
  dryRun: { type: 'boolean', default: true },
  shards: { type: 'number', default: 4, min: 1, max: 16 },
  notes:  { type: 'text' },          // multi-line
  tag:    { type: 'string', pattern: '^v\\d+\\.\\d+\\.\\d+$' },
}
```

Values are validated by the master before the run starts and are visible in
setup (`m.params`) and stages (`ctx.run.params`). Parameters are not secrets.

### The run's app ID

A run requested for one of the project's app IDs (Request run's App ID, or
`appId` on [`POST /api/v2/runs`](api.md#post-apiv2runs)) carries it to setup
as `m.app` and to each stage as `ctx.run.app`. A push, a schedule, and a
request with no app ID (Request run's "Masonfile decides") leave both
undefined. A run that an `after` trigger starts, or that a push's `build`
starts on the same commit, carries the app ID of the run it follows, so a
chain begun for one app ID stays on it. An `after` run whose workflow lists
other app IDs, and not that one, in its stages' `publishes` or
`buildNumbers` starts with none instead, and its Masonfile decides. A
Masonfile may read it; none has to.
A setup with an app ID records its own graph, which stands for the branch
only where no run without one has recorded a graph: schedules and
`deviceRegistered` read a branch's newest graph recorded without an app ID
first, and a request's parameters are checked against a graph recorded with
the same app ID, or none.

```ts fragment
const app = m.app ?? (m.branch === 'develop' ? 'app.edge.develop' : 'co.edgesecure.app')
```

After setup, the master checks the requested app ID against the workflow it
recorded:

- If no stage of the workflow (in `stages` or `post`) lists any app ID in
  `publishes` or `buildNumbers` (a release, a script or deploy workflow), the
  run goes on: the app ID was only passed to the Masonfile.
- Otherwise some stage must list the requested app ID in `publishes` or
  `buildNumbers`. If none does, the run fails at setup with
  "`<workflow>` on `<branch>` does not build `<app ID>`", and no stage runs.

The app ID filters nothing in a run that passes: every stage the Masonfile
declares runs. Requests for two app IDs on one commit each run their own
setup and check.

To suggest, in Request run, only the branches that build an app ID, a
workflow's first run and each new default-branch commit's run also evaluate
`setup` once for each branch the project's rules allow, with that branch as
`m.branch`, no app ID, `m.trigger` `'request'` and default parameters. Where
`setup` reads `m.app`, the branch is evaluated again with each app ID. A
branch builds the app IDs the workflow then lists in a stage's `publishes`
or `buildNumbers`, and, where it lists none, every app ID, as the check
after setup lets such a run go on. These evaluations print nothing to the setup log (one
line says how many branches were checked), have 20 seconds in all, and never
fail the run: one starts only while more of that time, and of the setup's
own timeout, is left than the longest evaluation so far took, the run's own
`setup` included. A branch whose `setup` throws is left unchecked. So `setup`
should stay quick and change nothing outside the graph it records. The map,
its limits and how the list reads it are in the
[branches route](api.md#project-routes).

## 4. Stages and ordering

```ts fragment
const test = m.stage('test', { on: 'linux', run: unitTests })

const builds = m.parallel('build', {
  ios:     { on: 'mac-xcode', run: buildIos,     publishes: ['com.example.app'] },
  android: { on: 'linux',     run: buildAndroid, publishes: ['com.example.app'] },
  cli:     { on: 'linux',     run: buildCli },
})

m.stage('e2e', { on: 'mac-simulators', run: endToEnd })
```

- **Sequential by default.** A stage with no `needs` runs after the stage or
  group declared before it. The first stage starts immediately.
- **`m.parallel(name, stages, options?)`** runs its members at the same time on
  their own nodes. The group finishes when every member finishes. With
  `failFast` (the workflow default) one failure cancels the others.
- **`needs`** overrides the default with explicit dependencies:
  `needs: [test]` starts right after `test`, even if other stages were
  declared in between. `needs: []` starts at once. Dependencies form a graph;
  cycles are rejected at setup.
- A stage runs only if everything it needs **succeeded** (or was `unstable`,
  unless `requireSuccess: true`). Otherwise it is `skipped`.

### Sequences inside a parallel group

A member of `m.parallel` may be a **sequence** of stages instead of one stage.
The sequence's stages run one after another; the sequences run side by side:

```ts fragment
m.parallel('build', {
  ios: [
    { name: 'compile', on: 'mac-xcode', run: compileIos },
    { name: 'sign',    on: { type: 'mac-xcode', labels: ['apple-signing'] }, secrets: ['MATCH_PASSWORD'], run: signIos },
    { name: 'upload',  on: 'mac-xcode', publishes: ['com.example.app'], run: publishIos },
  ],
  android: [
    { name: 'compile', on: 'linux', run: compileAndroid },
    { name: 'sign',    on: 'linux', secrets: ['ANDROID_KEYSTORE'], publishes: ['com.example.app'], run: signAndroid },
  ],
  web: { on: 'linux', run: buildWeb },
})
```

Stages in a sequence are named `build/ios/compile`, `build/ios/sign`, and so
on. With `failFast`, a failure in one sequence cancels the others. Within a
sequence, a failure skips the rest of that sequence.

### Matrix

```ts fragment
m.matrix('platforms', {
  axes: { target: ['ios', 'android', 'cli'], config: ['debug', 'release'] },
  exclude: [{ target: 'cli', config: 'debug' }],
  on: ({ target }) => (target === 'ios' ? 'mac-xcode' : 'linux'),
  run: buildTarget,
})

export async function buildTarget(ctx: Stage) {
  const { target, config } = ctx.stage.matrix   // { target: 'ios', config: 'release' }
}
```

A matrix expands into one stage per combination, named
`platforms[target=ios,config=release]`, run as a parallel group. Any stage
option may be a function of the combination. Axes may come from parameters,
so a run can choose its own width:

```ts fragment
const shards = Array.from({ length: m.params.shards as number }, (_, i) => i + 1)
m.matrix('tests', { axes: { shard: shards }, on: 'linux', run: testShard })
```

All fan-out is declared in setup. A running stage cannot start stages on
other nodes; this keeps every stage able to finish without the master.

### Stage options

| Option | Meaning |
| --- | --- |
| `on` | Node selector, or a list of them (any one will do; section 2). Required except for `approval`. |
| `run` | The exported stage function. |
| `needs` | Explicit dependencies (stage or group references). |
| `when` | Condition evaluated before a node is chosen (below). False → `skipped`. |
| `tools` | Tool versions the stage needs (section 7). |
| `secrets` | Names of project secrets the stage may read. Nothing else is delivered. |
| `configs` | Build configs, in order (`['develop', 'maestro']`), at most 20, each letters, digits, dashes and underscores: which variant of each declared secret the stage gets (below). Default none. |
| `env` | Non-secret environment for this stage. |
| `timeout` | Stage limit, enforced by the worker. Default 2 h. |
| `activityTimeout` | Fail the stage as `timed_out` when it prints nothing for this long (`'20m'`), catching hung simulators and prompts waiting for input. Default none. |
| `retry` | `number` or `{ attempts, on?: ('failed' \| 'interrupted' \| 'timed_out')[] }`. Each attempt is a fresh run of the function, possibly on another node. |
| `lock` | Named resource(s) held while running, across all runs of the project (`'ios-signing'`, `'device-farm'`). |
| `apple` | Apple signing for this stage (section 12): `{ distribution, app?, bundleIds?, platform? }`. |
| `publishes` | App IDs this stage may publish. Build numbers are reserved for them before the stage starts (section 8). |
| `buildNumbers` | Other build-number sequences this stage needs (section 8). |
| `checkout` | `true` (default), `false`, or `{ submodules?: boolean, depth?: number, lfs?: boolean }`. The source comes from the master (below); with `false`, only the Masonfile does. |
| `workspace` | `'clean'` (default: reset to the pinned commit), `'reuse'` (keep untracked files from the node's last run of this stage), or `{ path, mode? }` (below). |
| `cache` | `[{ key: string, paths: string[] }]` restored before and saved after, per node. |
| `continueOnError` | A failure marks the stage and run `unstable` instead of failed. |
| `requireSuccess` | Skip this stage if a dependency was `unstable`. |
| `priority` | An integer from -100 to 100, default 0. When several of a run's stages are ready at once, the highest priority is placed first, then the earliest in the Masonfile. Runs are placed oldest first, but a run whose waiting stages are all below 0 comes after every other run, so checks at `-50` leave the next free machine to a build requested later. No running stage is stopped for another, but one with `givesWay`. Placement happens before a stage's function runs, so a `sleep` in `run` cannot reserve a machine; `priority` does. A node picked for a stage whose Apple signing is still being prepared keeps one of its slots for it, up to 10 minutes from the first pick. |
| `givesWay` | `true` lets the master stop this stage for one that waits; default `false`. It needs a `priority` below 0. When a stage of priority 0 or more, or a run's setup, finds no free node, the stage that gives way and started last is stopped on a node that could run it, and its slot goes to the one that waits. A stage whose tools are still being installed is not stopped; it is queued again when that ends. The stopped stage is queued again and runs from its start, as its next attempt, when a slot is free; the run goes on meanwhile. One that had already passed or failed keeps its result. A push's setup stops no stage of its own project. |

### Custom workspace paths

```ts fragment
workspace: { path: 'app-ios', mode: 'reuse' }
```

`path` names a directory under the node's workspace root that the checkout
uses instead of Mason's per-branch directory. Every stage and run that names
the same path on a node shares it, so build products such as DerivedData or
Gradle caches survive between runs and branches. Mason holds an implicit lock
on the path while a stage uses it. `mode` is `reuse` (default for a custom
path: the checkout is moved to the pinned commit without deleting untracked
files) or `clean`. An absolute path is accepted only when the node's
`workspaceRoots` setting on the master lists it, so a Masonfile cannot reach
arbitrary directories.

### Source code

Workers have no GitHub credentials, deploy keys or tokens. Every checkout comes
from the master:

- The master keeps a bare mirror of each project repository, fetched from
  GitHub with its own credentials. Before a run's setup or a stage is assigned,
  the master makes sure its mirror contains the pinned commit (and the
  submodule commits and LFS objects the stage asks for).
- The worker runs ordinary `git fetch` against a remote that is a Mason link
  stream: git's built-in `ext::` transport starts Mason's proxy, which carries
  git's own protocol (v2) over the master's link to `git upload-pack` running on
  the master's mirror. Git's negotiation is unchanged, so a worker fetches only
  objects it lacks, and shallow fetches (`depth`) work.
- The master serves **only `git-upload-pack`** (fetch) on these streams, only
  for repositories the run's project may use, and only while a stage of that
  project is assigned to that worker. Pushes and other repositories are
  refused.
- Submodules are fetched the same way: the master rewrites each submodule URL
  to its own stream, for submodule repositories the project lists. LFS objects
  come through a git-lfs custom transfer agent that asks the master for each
  object.
- When git refuses a checkout and its own state in the workspace is damaged, as a
  power cut can leave it, the log says so and that `.git` is fetched afresh from
  the master, once, in the same run; a submodule's likewise. Untracked files
  stay in mode `reuse`. An unknown commit, a full disk, a cancelled stage or a
  master that does not answer never cost a checkout its `.git`.
- `ctx.checkout({ repository, ref, path })` fetches an additional repository
  the project lists, the same way.
- Because the checkout finishes before the stage starts, a stage never needs
  the master for source code, even if the link drops.
- A stage with `checkout: false` gets an empty workspace and none of the
  repository: the master sends the Masonfile alone, read from its mirror at the
  pinned commit, and the stage function runs from it. A Masonfile that imports
  other files of the repository at run time (`import { x } from './x.ts'`;
  type-only imports do not count) gets a shallow copy of the pinned commit
  instead, without its history. A signing stage that only takes stashed files
  needs nothing more.
- A stage's `timeout` covers its checkout as well as its function; a checkout
  that outlasts it ends the stage `timed_out`. When a git command fails, what
  git said is in the stage's log.
- `ctx.git.tag(name, { message?, push?: boolean })` creates a tag on the pinned
  commit. With `push: true` the **master** pushes it to GitHub with its own
  credentials, if the project's settings allow tag pushes; the worker never
  pushes.

### Conditions

Setup already knows the branch, trigger and parameters, so most conditions
are plain TypeScript:

```ts fragment
if (m.branch === 'master') m.stage('deploy', { … })
```

`when` exists for conditions that should show the stage as **skipped** in the
run view, and for path changes:

```ts fragment
when: {
  branch: ['master', 'release/**'],     // globs; * within a segment, ** across
  notBranch: ['wip/**'],
  trigger: ['push', 'schedule'],
  params: { dryRun: false },
  changed: ['ios/**', 'shared/**'],      // files changed since the last successful run of this workflow on this branch
}
```

### Approvals

```ts fragment
const ship = m.approval('ship', {
  needs: [e2e],
  roles: ['admin', 'manager'],            // roles that may approve (default: admin and manager)
  message: 'Upload this build to the store?',
  timeout: '24h',                          // then the run is cancelled
  params: { notes: { type: 'text' } },     // collected from the approver
})
m.stage('upload', { needs: [ship], on: 'mac-xcode', secrets: ['ASC_KEY'], run: uploadToStore })
```

The run pauses at `awaiting approval`. The master and the host show Approve
and Reject to people with an allowed role. The approver and their parameters
are recorded and available as `await ctx.output('ship')`. An approval holds no node.

### Post stages

```ts fragment
m.post({
  always:  { on: 'linux', run: collectReports },
  failure: { on: 'linux', secrets: ['SLACK_WEBHOOK'], run: notifyFailure },
  fixed:   { on: 'linux', secrets: ['SLACK_WEBHOOK'], run: notifyFixed },
})
```

Mason has no built-in notifications; post stages send them, with the
webhook or credentials as declared secrets.

Conditions: `always`, `success`, `unstable`, `failure`, `aborted`, `fixed`
(this run succeeded after the previous one did not), `regression` (the
reverse). Post stages run after every other stage has finished, in that order.
A failing post stage marks the run failed.

## 5. The stage context

```ts
import type { Stage } from '@edge.app/mason-types'

export async function buildIos(ctx: Stage) {
  ctx.log.info(`building ${ctx.run.branch} on ${ctx.node.name}`)
  await ctx.unstash('web-bundle')
  const build = ctx.getBuildNumber('com.example.app')
  await ctx.sh('scripts/build-ios.sh', {
    env: { BUILD_NUMBER: build, MATCH_PASSWORD: ctx.secret('MATCH_PASSWORD') },
  })
  await ctx.tests('junit', 'fastlane/test_output/*.xml')
  await ctx.publish({ app: 'com.example.app', platform: 'ios',
                      path: 'build/App.ipa', buildNumber: build })
  return { ipaSize: (await ctx.fs.stat('build/App.ipa')).size }
}
```

### Running commands

- `ctx.sh(command, options?)` runs through `/bin/sh -c`, and through
  PowerShell on Windows workers when those are supported. `ctx.exec(file, args, options?)` runs without a
  shell. Both stream stdout and stderr into the log, reject on a nonzero exit
  unless `allowFailure: true`, and resolve with `{ code, stdout, stderr }`
  (captured output is capped; the full output is in the log).
- Options: `cwd` (relative to the workspace), `env` (added for that command
  only, over the stage's declared values), `timeout`, `input` (stdin), `quiet`
  (log the command line only, and its last 40 lines of output when it fails).
- Every process a stage starts belongs to the stage. Cancel, timeout and
  failure stop the whole process tree (the existing guardian).

### Secrets

A project's secrets are on its **Secrets** tab: values and files, each with
build configs. A secret with no configs is the default variant, for every
config; the same name can have other variants for other configs, with other
values. No config is in two variants of one name. A file is named by its file
name alone (`google-services.json`, not `android/app/google-services.json`):
the Masonfile says which directory it is written to.

- A stage lists `configs` in order. For each secret it declares, it gets the
  variant holding the latest of those configs that some variant holds, else
  the default variant. A declared secret with neither for the stage refuses
  the graph before the run starts, and a stage whose variant was deleted
  after its graph was made fails with the same reason.
- `ctx.secret(name)` returns a declared value; anything else throws. Declared
  values are also the environment of the stage's `ctx.sh` and `ctx.exec`
  commands, under their names, so a build tool reads `$API_TOKEN` directly; a
  command's own `env` wins. A name the build environment sets (PATH, HOME,
  GIT_*, SSH_*, …) is left out of it and read only with `ctx.secret`. The
  stage function's own `process.env` holds none.
- `await ctx.writeSecretFile(name, directory)` writes a declared file to
  `<directory>/<name>` inside the checkout (`'.'` is its root), owner-only
  unless `{ mode }` says otherwise (a resource the build ships into an app
  needs a readable 0o644), creating the directory, and returns the path. The
  directory may be reached through a symlink that stays in the checkout, but
  never one that leads out; a file or symlink already at the target is set
  aside, not written through. When the stage ends, however it ends, the
  secret file is removed and what it replaced is put back. If the worker
  itself dies mid-stage, that happens before the next checkout in that
  workspace.
- Token-like string values inside a declared JSON file (16 characters or
  more, no spaces, letters and digits, not a URL: a token in a keys.json,
  say) are masked like the file itself, so a script that prints one field
  does not reveal it, while a config file's URLs and names stay readable.
  A path with letters and digits is masked too: a base64 token may start
  with a slash.
- `ctx.secretFile(name)` returns the path of a declared file written
  owner-only into the stage's private directory instead, for a tool that
  takes a path.
- Secret values, and their base64 and URL-encoded forms, are masked in the log
  and in returned values.

```ts
import type { Setup, Stage } from '@edge.app/mason-types'

const CONFIGS = ['develop', 'beta']

export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('android', {
    on: 'linux',
    // develop and beta get their own google-services.json; any other branch the default.
    configs: CONFIGS.includes(m.branch) ? [m.branch] : [],
    secrets: ['API_KEY', 'google-services.json', 'release.jks'],
    run: android,
  })
}

export async function android(ctx: Stage) {
  await ctx.writeSecretFile('google-services.json', 'android/app')
  await ctx.writeSecretFile('release.jks', 'keystores')
  // API_KEY is in the command's environment already.
  await ctx.sh('./gradlew assembleRelease', { cwd: 'android' })
}
```

### Values between stages

- A stage function may **return** a JSON value up to 64 KiB. Later stages read
  it with `await ctx.output(name)`, typed by the caller:
  `await ctx.output<{ version: string }>('test')`.
- `ctx.run` — `{ id, number, workflow, branch, commit, trigger, params, url,
  changes, app? }`, where `changes` lists the commits (`{ sha, subject, author }`)
  since the workflow's last successful run on this branch, and `app` is
  [the run's app ID](#the-runs-app-id), when it was requested for one.
- `ctx.stage` — `{ name, attempt, matrix }`. `ctx.node` — `{ name, type, os, xcode?,
  arch, labels }`. `ctx.workspace` — the checkout directory.

### Files between stages: stash

- `ctx.stash(name, paths, options?)` packs files (globs, relative to the
  workspace) for later stages of the same run. `ctx.unstash(name, options?)`
  unpacks them (`into`: a directory). A stash is gone when the run ends.
- Mason delivers a stage's stashes to its node **before** the stage starts,
  so a running stage never waits on the master for them.
- A stash that is still arriving when the node's link to the master drops
  continues from where it got to once the master is back, and the whole file
  is checked against the master's digest. The stage fails only if the master
  does not come back within two minutes.

### Artifacts

```ts fragment
await ctx.artifacts.save('coverage', 'coverage/**', { kind: 'report', entry: 'coverage/index.html' })
await ctx.artifacts.save('cli', 'dist/mason-cli.tgz')
await ctx.tests('junit', 'reports/**/*.xml')
```

- `ctx.artifacts.save(name, paths, options?)` saves files with the run.
  Paths and `ctx.publish`'s `path` are relative to the checkout, or absolute
  inside it, as `ctx.apple.archive` resolves with.
  `kind`: `file` (default), `report` (an HTML tree browsable on the host,
  opened at `entry`), `log`, `data`. Artifacts are listed on the run page and
  downloadable by developers, managers and admins. `visibleTo: 'testers'` also shows an
  artifact, beside the run's published builds, to testers who can see that
  app, for release notes or screenshots; otherwise testers see only published
  builds.
- `ctx.tests(format, paths)` parses `junit`, `xunit` or `tap` results, saves
  them, shows passes, failures and trends on the run page, and marks the stage
  `unstable` when tests failed (`failOn: 'failure'` makes it fail instead).
- `ctx.artifacts.fetch(query, into)` downloads artifacts of **another run**,
  including another workflow's:
  `{ workflow: 'build', branch?: string, commit?: string, status?: 'success', name: 'cli' }`.
  Without `commit` it takes the latest matching run.
- Artifacts are stored by the host, on its disk or in S3-compatible object
  storage (DigitalOcean Spaces, AWS S3) configured on the host. Retention
  follows the workflow's `keep`.

### Published builds

`ctx.publish` is how a build's output reaches testers on the host, and the
only way: the cluster has no Zealot-compatible upload API. The stage needs no
API token, no channel key and no upload configuration.

```ts fragment
await ctx.publish({
  app: 'app.edge.eddy',            // must be an app ID of this project and listed in `publishes`
  platform: 'macos',
  path: 'build/Eddy-412.dmg',
  variant?: string,                // one of several files of this build (see Variants)
  version: '0.3.3',                // required for DMG/EXE/MSI; read from IPA/APK/zip and checked
  buildNumber: '412',              // DMG/EXE/MSI: defaults to getBuildNumber's; IPA/APK/zip: read from it
  changelog?: string,
  metadata?: Record<string, unknown>,
})
```

The file goes over the node's link to the master, which grants it and relays
it to the host over its own link: a node never reaches the host. The host
verifies it (bundle identity, format, digest), and it becomes installable once
the master confirms it. `publish` resolves when the host has the file with
`{ buildId, url, installUrl, visible, variant }`; the run's Artifacts page
lists what it published. `ctx.artifacts.save` and `ctx.artifacts.fetch` go
through the master the same way.

**Which number.** An IPA's, APK's or simulator zip's number is its own
(`CFBundleVersion`, `versionCode`); `buildNumber`, if given, must match it. A desktop file's is
`buildNumber`, defaulting to `getBuildNumber`'s. Either way it is one of the
run's: N itself, or with a sequence `block` (section 8) any of N to
N+block−1. Anything else is refused before the upload.

**Variants.** A build can be several files of one app and platform: Edge's
master builds publish the universal APK and one APK per CPU architecture.
`variant` names a file (`arm64-v8a`, `linux-x64`: 1 to 32 letters, digits,
`.`, `_` or `-`, starting with a letter or digit); the file published without
one is the default variant. A run publishes each variant once, from any of
its stages (parallel ones included) and attempts: the same file under the
build's own number returns that build, while another file, or the same file
under another number, is refused. So a publishing stage with `retry` succeeds
on a later attempt only if its files come out byte for byte the same (a
reproducible build), or if it published nothing before it failed. Variants
may share a number (a CLI built for several systems) or use the block's
others (split APKs, whose version codes must differ):

```ts fragment
m.buildNumber('co.edgesecure.app', { format: 'YYMMDDCC', block: m.branch === 'master' ? 3 : 1 })
// … in the Android stage, after `./gradlew assembleRelease -PabiSplits`:
const apks = 'android/app/build/outputs/apk/release'
await ctx.publish({ app: 'co.edgesecure.app', platform: 'android', path: `${apks}/app-universal-release.apk` })                         // N
await ctx.publish({ app: 'co.edgesecure.app', platform: 'android', path: `${apks}/app-armeabi-v7a-release.apk`, variant: 'armeabi-v7a' }) // N+1
await ctx.publish({ app: 'co.edgesecure.app', platform: 'android', path: `${apks}/app-arm64-v8a-release.apk`, variant: 'arm64-v8a' })     // N+2
```

The host shows a run's variants as one build: the default first, then each
variant with its size and its own install button. A variant never replaces
its build as a branch's latest, and a build's variants expire together.

**iPhone Simulator builds.** An iOS app can also be published as an iPhone
Simulator build, for tests that run in the simulator (Maestro, for
example): a `.zip` holding exactly one `.app` at its root, built with
`-sdk iphonesimulator`. Its app ID, version and number come from the
`.app`'s `Info.plist` (binary or XML), which must say it was built for the
simulator and nothing else (`DTPlatformName` `iphonesimulator`, or without
one `iPhoneSimulator` among `CFBundleSupportedPlatforms`, and no `iPhoneOS`
there); an app built for devices, a zip of anything
else, another app ID or another number is refused. Publish it as a variant
of the run's iOS build, under the same number:

```ts fragment
await ctx.publish({ app: 'co.edgesecure.app', platform: 'ios', path: ipa })
await ctx.exec('ditto', ['-c', '-k', '--keepParent', 'build/Build/Products/Release-iphonesimulator/Edge.app', 'Edge.app.zip'])
await ctx.publish({ app: 'co.edgesecure.app', platform: 'ios', variant: 'maestro', path: 'Edge.app.zip' })
```

The host lists it with its variants as an *iPhone Simulator* download, with
its size, for anyone who may see the app: no install link, no install
manifest and no device check, since it cannot run on a phone. The format is
`zip`, the file's extension, as every format is. A zip is refused while the
host runs an older Mason than the master, which might not take it.

| Zealot upload API (gone from the cluster) | `ctx.publish` |
| --- | --- |
| API token and channel key in the build's private config | Nothing: the stage's upload token is issued by the master with the stage |
| Channel chosen by `channel_key` | Channel chosen by `app` and `platform`; the master creates it for the project's app ID |
| Desktop identity sent in `custom_fields.mason` | `version`, `buildNumber` arguments |
| `version_exist` to avoid duplicate uploads | Unnecessary: build numbers are reserved per run, and publishing the same file again (a retry) returns the existing build; a different file in the same variant is refused |
| A channel per split APK | One build with `variant`s |
| `branch`, `git_commit`, `ci_url` fields | Filled in from the run |
| `changelog` field | `changelog` argument; defaults to the commit subjects since the last published build of that app and branch |

A script Masonfile cannot publish: move the project to a pipeline Masonfile
and call `ctx.publish`. A build made outside Mason is published by a pipeline
stage that runs it.

### Build numbers

`ctx.getBuildNumber(key)` returns the build number reserved for this stage,
rendered by the scheme `setup` declared (section 8). Calling it again returns
the same value.

### Logging

- `console.log`, `console.error` and all command output go to the stage log.
- Colour is kept: commands run with `FORCE_COLOR=1`, `CLICOLOR_FORCE=1` and
  `TERM=xterm-256color` (turn off per command with `color: false`), and the
  master and host render ANSI colours, bold and underline in the log view.
  Downloaded logs keep the escape codes; a plain-text download strips them.
- `ctx.log.info|warn|error(message)` add levelled lines.
- `ctx.log.section(title, fn)` groups output into a collapsible section.
- `ctx.describe(text)` sets the run's one-line description
  (`TestFlight 1.4.2 (412)`).

### Results and control

- Returning normally → `succeeded`. Throwing → `failed`, with the error in the
  log. `ctx.unstable(reason)` → `unstable`.
- `ctx.signal` is an `AbortSignal` fired on cancel or timeout; long waits
  should honour it.
- Helpers: `ctx.retry(attempts, fn)`, `ctx.timeout(duration, fn)`,
  `ctx.sleep(duration)`, `ctx.waitUntil(fn, { timeout, interval })`.
- `ctx.cache.restore(key, paths)` / `ctx.cache.save(key, paths)` for
  node-local caches beyond the declarative `cache` option.
- `ctx.checkout({ repository, ref, path })` checks out an additional
  repository that the project's settings allow.
- `ctx.fs` — small promise wrappers (`stat`, `read`, `write`, `glob`) scoped to
  the workspace.

## 6. Logs

- The stage's stdout and stderr, and those of every process it starts, are
  captured by the worker, masked, timestamped, attributed to the stage, and
  streamed to the master over its link. The master forwards them to the host.
  Both show them live and keep them with the run.
- Setup output is logged the same way, as the run's first section.
- Each `ctx.sh` and `ctx.exec` command, `ctx.log.section`, `ctx.publish`,
  `ctx.stash` and `ctx.artifacts.save` call is recorded as a **step** of its
  stage, with its status, duration and the log lines it produced. The run
  view lists a stage's steps when the stage is selected, the way Jenkins lists
  a stage's steps.
- Visibility: **developers**, **managers** and **admins**
  see logs on the master and the host; **testers** do not.
- If the master is unreachable, the worker keeps the log locally and sends it
  when the link returns; nothing is lost.
- ANSI colour and formatting are rendered in both log views.

## 7. Tools

```ts fragment
tools: {
  node: '24',              // a version, or 'project' for the repository's pin (below)
  java: '21',
  rust: '1.90.0',
  python: '3.12',
  ruby: 'project',
  go: '1.23',
  android: ['platforms;android-35', 'build-tools;35.0.0'],
  androidLicenses: 'accept', // accept the Android SDK licences for this stage
  xcode: '>=26 <27',       // installed from the master's Xcode downloads when missing
  simulators: ['iOS 26.1'],
  cocoapods: '1.16.2',     // exact version; macOS
  brew: ['swiftlint'],     // macOS
  apt: ['libssl-dev'],     // Linux
}
```

Missing tools are installed before the stage starts (stage status
`preparing`). Every version lives side by side, so stages, branches and
projects on one node use different versions at the same time; nothing is
switched system-wide. A stage gets exactly its versions first on `PATH`, with
their variables, for everything it runs: `ctx.sh`, `ctx.exec`, and the build
phases `ctx.apple.archive`, `testflight` and `notarize` run in Xcode.

| Tool | Versions | `'project'` reads (first found at the checkout's root) | Installed from | Stage environment |
| --- | --- | --- | --- | --- |
| `node` | `24`, `24.11.1` | `.nvmrc`, `.node-version`, `.tool-versions`, `package.json` `engines.node` | nodejs.org, checked against `SHASUMS256.txt` | `bin` on `PATH`, `NODE_BINARY` |
| `rust` | `1.82.0`, `stable` | `rust-toolchain.toml`, `rust-toolchain`, `.tool-versions` | rustup, checked against its SHA-256 | `CARGO_HOME`, `RUSTUP_HOME`, cargo `bin` on `PATH` |
| `java` | `21`, `21.0.5` | `.java-version`, `.sdkmanrc`, `.tool-versions` | Temurin (Adoptium), checked against the published checksum | `JAVA_HOME`, `bin` on `PATH` |
| `python` | `3.12`, `3.12.7` | `.python-version`, `.tool-versions`, `pyproject.toml` `requires-python` | python-build-standalone's current release, checked against its `SHA256SUMS` | `bin` on `PATH`, `PYTHONNOUSERSITE=1` |
| `ruby` | `3.3`, `3.3.5` | `.ruby-version`, `.tool-versions`, the `Gemfile`'s `ruby` line | built once per node with a pinned ruby-build, which checks each tarball | `bin` on `PATH`; gems install into that Ruby's own directory |
| `go` | `1.23`, `1.23.4` | `go.mod` (`toolchain`, else `go`), `.tool-versions` | go.dev, checked against the published sha256 | `GOROOT`, `bin` on `PATH`, `GOTOOLCHAIN=local` |
| `cocoapods` | `1.16.2` (exact) | — | RubyGems, run by Homebrew's portable Ruby (its SHA-256 pinned) | `pod` and that Ruby on `PATH`, `GEM_HOME` |
| `xcode` | see below | `.xcode-version`, `.tool-versions` | Apple, through the node's helper | `DEVELOPER_DIR` |

- A minor or major (`3.12`, `22`) takes the newest installed version that
  matches, or installs the newest release that does; an exact version is
  exact.
- `'project'` is read at setup. A range gives its first version
  (`>=3.11` → `3.11`, `engines.node: ">=20"` → `20`); Node's `lts/*` and
  `lts/<codename>` give that LTS line's newest major; `.tool-versions` uses
  asdf's names (`nodejs`, `golang`, …). A run whose workflow has a stage with
  `'project'` and no usable pin fails at setup naming the tool and the files
  looked for. A stage that needs Xcode and names none still uses
  `.xcode-version` when the repository has one.
- Ruby is compiled, so its first install on a node takes several minutes and
  needs a C compiler and libyaml (the Command Line Tools and Homebrew's
  `libyaml` on macOS, `build-essential` and `libyaml-dev` on Linux, which a
  node type can list). Each Ruby keeps its own gems, so `bundle exec pod
  install` and Fastlane run with the stage's Ruby, never the system's.
- **Android SDK licences** must be accepted before `sdkmanager` installs a
  package. `androidLicenses: 'accept'` accepts them for the stage; without it,
  only a node type whose administrator accepted them installs Android
  packages.
- **CocoaPods** installs into the node's tools directory with a private Ruby
  (Homebrew's portable Ruby, checksum verified), so it needs neither Homebrew
  nor the privileged helper. The version is exact and `pod` runs with the
  stage's Xcode. Only CocoaPods itself is pinned: its dependencies resolve
  from RubyGems when it installs, and the tool's marker lists them. A stage
  that asks for it runs only on macOS nodes; setup refuses one whose every
  `on` entry names another `os`.
- **Xcode** is downloaded by each node itself, directly from Apple, when the
  master tells it to (section 12 explains the sign-in). The node checks
  Apple's signature, installs it side by side as
  `/Applications/Xcode-<version>.app`, accepts the license and runs first
  launch. A stage selects one with `DEVELOPER_DIR`; nodes never change the
  system-wide Xcode for a stage.
- **Simulator runtimes** are downloaded by each node with `xcodebuild
  -downloadPlatform`, which needs no Apple ID.
- Xcode, simulators, Homebrew and its packages, apt/dnf packages, Command
  Line Tools and Rosetta are installed by the node's privileged helper
  (`sudo mason worker --install`). A NoMac Mac has no helper: it installs the
  tools in the table except Xcode, and uses the Xcodes NoMac provides.
  When a macOS node's type lists `brew` packages and the node has no
  Homebrew, the helper installs it first in its default prefix,
  `/opt/homebrew`, owned by the worker's user, with no password asked (see
  the README). A formula may name its tap (`owner/tap/formula`); its
  dependencies from that same tap are trusted one formula at a time, never
  the whole tap. CocoaPods needs no root, on macOS.

Stages share installed tools; an administrator can keep versions installed
per node type (Node, Java, Rust, Python, Go, Ruby, Xcode), and unused Xcodes
are removed when disk space runs low.

### Node.js for React Native

React Native's "Bundle React Native code and images" phase and its other
Xcode build scripts run `$NODE_BINARY` (the default `ios/.xcode.env` sets it
from `command -v node`, which finds the same Node), so with
`tools: { node: 'project', ruby: 'project' }` the JavaScript bundle is built
with the `.nvmrc` Node and CocoaPods runs on the `.ruby-version` Ruby. Mason
installs these itself, the way nvm or rbenv would but checked and side by
side; neither is needed on the node, nor a shell profile.

### Several Xcodes on one node

A node keeps as many Xcode versions as its type and its stages need, side by
side as `/Applications/Xcode-<version>.app`. Each stage chooses its own, so
different branches, releases and apps can build with different Xcodes on the
same Mac:

```ts fragment
tools: { xcode: '26.0.1' }          // exact version
tools: { xcode: '>=26 <27' }        // newest installed match
tools: { xcode: '17A400' }          // exact Xcode build number
tools: { xcode: 'latest' }          // newest release the node type allows
tools: { xcode: 'latest-beta' }     // newest beta, when the node type allows betas
```

- **Per branch, automatically.** The Masonfile lives in the repository, so a
  release branch that still declares `xcode: '26.0.1'` keeps building with it
  while `master` moves to `'26.1'`. When a stage that needs Xcode (an `apple`
  option or `os: 'macos'`) gives no `xcode`, Mason reads the repository's
  `.xcode-version` file, the convention `xcodes` and hosted CI services use; if
  there is none, the node type's default applies.
- **Everything in the stage uses that Xcode.** Mason sets `DEVELOPER_DIR` for
  the stage's whole process tree, so `xcodebuild`, `xcrun`, `clang`, `swift`,
  `simctl`, `stapler`, `ld`, `git` from the Xcode
  toolchain and tools such as CocoaPods that call them all resolve inside the
  chosen Xcode. `ctx.apple.archive`, `testflight` and `notarize` use it too.
  Mason never runs `xcode-select -s` for a stage, so concurrent work and later
  stages are unaffected; `xcode-select -p` keeps showing the node's default.
  Tools that hard-code `/Applications/Xcode.app` are not redirected; avoid them
  or pass the path from `ctx.node.xcode.path`.
- **The stage log starts with the Xcode it used** (`xcodebuild -version`, path,
  SDKs), and `ctx.node.xcode` gives `{ version, build, path, sdks }`.
- **First launch and simulators per version.** Before a stage, Mason checks
  `xcodebuild -checkFirstLaunchStatus` for the chosen Xcode and runs first
  launch if needed (installing a newer Xcode's system components can leave an
  older one needing it). The simulator runtimes the stage lists are installed
  for that Xcode with its own `xcodebuild -downloadPlatform`, and a stage that
  lists `simulators` gets a device set private to the stage (`simctl
  --set`, at `ctx.node.simulatorSet` and in `MASON_SIMULATOR_SET`), removed
  when the stage ends, so runtimes from different Xcodes do not collide.
- **macOS compatibility.** Not every Xcode runs on every macOS (an older Xcode
  may refuse to launch on a newer macOS, and a new Xcode needs a minimum
  macOS). Each node reports which installed Xcodes actually launch, and a
  stage is placed only on a node where its Xcode can run; a version that can
  never run on any node fails at setup with the reason.
- **Testing across Xcodes** is a matrix:

```ts fragment
m.matrix('xcode-compat', {
  axes: { xcode: ['26.0.1', '26.1'] },
  on: 'mac-xcode',
  tools: ({ xcode }) => ({ xcode }),
  run: unitTestsIos,
})
```

## 8. Build numbers

Build-number schemes are configured in `setup`; no master setting is
involved. A stage asks for its number with `ctx.getBuildNumber()` and passes it
to its own build script however it likes.

### Declaring a scheme

```ts
import type { Setup, Stage } from '@edge.app/mason-types'

export function setup(m: Setup) {
  m.buildNumber('com.example.app')                                   // 1, 2, 3, … for the app
  m.buildNumber('app.edge.eddy', { scope: 'branch' })                    // separate count per branch
  m.buildNumber('com.example.camera', { format: 'YYMMDDCC' })     // 26101701, 26101702, …
  m.buildNumber('android-version-code', { start: 4000 })                 // any named sequence, not only app IDs
  m.buildNumber('nightly', { format: 'YYYY.MM.DD.CCC', scope: 'branch', timeZone: 'America/Los_Angeles' })
  // Master runs hold three numbers (split APKs use N+1 and N+2); other branches one.
  m.buildNumber('co.edgesecure.app', { format: 'YYMMDDCC', block: m.branch === 'master' ? 3 : 1 })
}
```

`m.buildNumber(key, options?)` declares a sequence. The key is an app ID or any
name. Options:

| Option | Meaning |
| --- | --- |
| `scope` | `'app'` (default): one sequence for the key across all branches. `'branch'`: an independent sequence per branch. |
| `format` | How the number is rendered. Default `'N'`: a plain integer. Tokens below. |
| `start` | The lowest number to hand out. Raising it later skips ahead; lowering it never goes backwards. |
| `timeZone` | Time zone for date tokens. Default UTC. |
| `check` | `'apple'` (at most three dot-separated integers, as `CFBundleVersion` requires), `'android'` (an integer up to 2,100,000,000, as `versionCode` requires), or none. Setup fails if the format could ever break the rule. |
| `apps` | App IDs that take their numbers from this sequence instead of their own, so every app of a run publishes with the same number (`m.buildNumber('app', { format: 'YYMMDDCC', apps: ['com.example.app', 'com.example.camera'] })`). An app ID belongs to one sequence at most. |
| `block` | How many numbers each run holds, 1 (default) to 100. A run gets N, keeps N to N+block−1 for its own use (an Android split APK's version codes, say), and the next run's number comes after the block (N+block, or the next day's first number for a dated format). `getBuildNumber` returns N. Set it in `setup`, so it can depend on `m.branch`; the sequence stays increasing whatever each run's block. A block above 1 needs a format of digits that ends in its count (`YYMMDDCC`, `N`; no `.`, `-` or letters), so the numbers are consecutive integers; a count that would overflow its width fails the stage. |

Format tokens:

| Token | Renders |
| --- | --- |
| `YYYY`, `YY` | Year, four or two digits |
| `MM`, `DD`, `HH` | Month, day, hour, two digits |
| `C`, `CC`, `CCC`, … | The count within the current date part, starting at 1, zero-padded to the number of `C`s; it restarts when the rendered date part changes |
| `N` | The count, never restarting and not padded |
| anything else | Kept as written (`.`, `-`, digits) |

So `YYMMDDCC` gives `26101701` for the first build on 17 October 2026, then
`26101702`, and `26101801` the next day. A count that outgrows its digits (a
100th build in one day with `CC`) fails the stage with a message to widen the
format, rather than producing a number that sorts lower.

### Getting a number in a stage

```ts fragment
m.stage('mac', { on: 'mac-xcode', buildNumbers: ['app.edge.eddy'], run: buildMac })

export async function buildMac(ctx: Stage) {
  const build = ctx.getBuildNumber('app.edge.eddy')          // '26101702'
  await ctx.sh(`scripts/make-dmg.sh --build-number ${build}`)
}
```

- `ctx.getBuildNumber(key)` returns the rendered number as a string. Calling
  it again in the same stage returns the same value.
- A stage gets numbers for the keys it lists in `buildNumbers`, plus the app
  ID of everything in `publishes`. The master reserves them when it assigns the
  stage and sends them with it, so a stage has its numbers even while the
  master is unreachable.
- The stages of one run share a number per sequence: two stages publishing
  one app, or apps of one sequence, get the same number.
- A retried attempt of a stage reuses its numbers; a new run, or a restart of
  that stage, gets new ones. A number is never handed out to two runs, even if a
  run fails.
- An undeclared key uses the default scheme (`scope: 'app'`, `format: 'N'`).

### Where the state lives

- The counters live in the master database, keyed by project, sequence key,
  branch (for `scope: 'branch'`) and date part, and are included in the
  master's encrypted git backups. Only the scheme is in the Masonfile.
- Because each branch carries its own Masonfile, a branch can change its scheme.
  Mason keeps every sequence **strictly increasing** when compared as
  numbers: if a new format would render a value lower than one already handed
  out for that key and scope, setup fails and names the conflict (raise
  `start`, or change the format).
- `scope: 'branch'` gives two branches the same numbers. App Store Connect
  rejects a second upload with the same version and build number, so a
  per-branch scheme for an app that more than one branch sends to TestFlight
  should include a date (`YYMMDDCC`) or use `scope: 'app'`. Setup warns when a
  workflow that calls `ctx.apple.testflight` uses a per-branch scheme without a
  date.
- A manager sets where a sequence stands, so numbers continue rather than
  restart when a project moves to Mason: on the project's page, or with
  `POST /api/v2/build-numbers/seed` and `{ project, key, branch, last }`. The
  next number follows `last`; nothing is lowered. Two Mason instances building
  the same apps keep apart with the `countBase` setting, which offsets every
  count one instance renders.

## 9. Running while the master is away

When a stage starts, its node already has everything it needs: the stage
definition, the checked-out source, its secrets, its stashes and its reserved
build numbers. If the master's link drops:

- the stage keeps running to completion and enforces its own timeout;
- the log, result, return value, stashes it creates and artifacts are kept on
  the node and delivered when the link returns;
- `publish` and `artifacts.save` wait for the link and send their file once
  it is back, since files reach the host only through the master; they wait
  the same way while the master has no host to relay to;
- the master shows the stage as `running (disconnected)` until it hears back
  or the stage's timeout passes with no word, when it marks it `interrupted`;
- calls that need the master during a stage — `artifacts.fetch` from another
  run, `ctx.output` of a stage that finished elsewhere after this one started
  — wait for the link (they normally resolve before the stage starts).

### When the master restarts

Run state — stages, assignments, reservations, approvals, stash locations —
is in the master database, written before each step takes effect. After a
master restart (an upgrade, a crash, a power cut):

- workers that were running stages keep running them and report when the
  master redials, as in a link drop;
- queued and waiting stages are scheduled again; approvals still wait;
- cloud machines are reconciled with the provider: the master's own machines
  that are still in use are kept, unknown ones are deleted;
- nothing is rerun that already finished, and nothing is assigned twice.

### Restarting a run from a stage

A developer, manager or admin can restart a finished run **from a chosen
stage**, from the run page or `POST /api/v2/runs/:id/restart {"from": "e2e"}`.
The new run uses the same commit and parameters, keeps the results, outputs,
stashes and artifacts of every stage that does not depend on the chosen one,
and runs the chosen stage and everything after it. Stages that publish get new
build-number reservations. The restart uses the original run's recorded
graph. Approval gates among the restarted stages ask again; an earlier
approval is never carried over.

To make this possible, Mason keeps the stashes of a workflow's most recent
runs: `keep.stashes` (default 3 runs) in the workflow options.

## 10. Script Masonfiles

Existing Masonfiles keep working. A project whose format is `script` runs
`Masonfile.ts` (or `.js`) as one stage named `build` on a node matching the
project's script selector, with every project secret and file injected into
the environment and the `MASON_*` variables of today, exactly as now. It
cannot publish builds: the cluster has no upload API, so a project that
publishes moves to a pipeline Masonfile and `ctx.publish`.

## 11. Versions

- `m.apiVersion(1)` declares the Masonfile API version. Workers support the
  API versions of their Mason major version; setup fails clearly otherwise.
- Mason follows semver. All nodes must share the master's major version. The
  master pushes its minor and patch updates to workers, which install them
  when idle and restart, and asks hosts to install them. A node on another
  minor version goes on working until then.

## 12. Apple signing and distribution

Mason does what Fastlane's `match`, `cert`, `sigh`, `produce`, `gym`,
`resign`, `pilot` and `notarize` do, natively. Nothing on any node needs
Fastlane, Ruby or Bundler. The master only makes HTTPS calls to Apple's APIs,
so it can run on Linux or macOS. Mac workers build and sign with Xcode, and
need no setup for it: everything they need comes from the master with each
stage.

### Setup on the master

The quickest way is to sign the master in with an Apple ID that is the
team's Account Holder or an Admin (Settings → Apple, `mason apple sign-in`
or `POST /api/v2/apple/session`; see [Apple ID for Xcode
downloads](#apple-id-for-xcode-downloads)). Once it is signed in, the master
sets up the Apple ID's team by itself, in the background (of several teams,
only those it already uses, with a stored key or an app ID assigned to them;
another is set up with its button on Settings → Apple): it makes
the team's App Store Connect API key (`Mason` and the start of the master's
fingerprint, Admin role) and stores it, then makes the distribution
certificate with it, then the profiles of the app IDs that were waiting for
them. A team that already has a stored key is left alone. When Apple
refuses (the certificate limit, a missing role, a team without API access),
the master's notices and Settings → Apple say which team and what to do;
**Check signing again** on Settings → Apple runs the setup once more.

Otherwise an administrator gives the master, per Apple team:

- an **App Store Connect API key** (issuer ID, key ID and the `.p8` private
  key, with the App Manager role). It stays on the master; workers never
  receive it.
- the **signing certificates** Mason may use, per kind (Apple Development,
  Apple Distribution, Developer ID Application, Developer ID Installer). Each is
  either **imported** — from a `.p12`, or from an existing Fastlane Match
  repository and its passphrase, so current certificates keep working and
  nothing is revoked — or **created** by Mason: it generates the private key,
  sends a certificate signing request through the API, and stores the result.
  Private keys live only in the master database (and its encrypted backups).
- per project app ID: its Apple team, the **bundle IDs** it signs (the app and
  each extension, for example `com.example.app` and
  `com.example.app.widgets`), and its platforms (iOS, macOS, tvOS, or several).
  App Store Connect has no tvOS bundle ID platform: a tvOS app's bundle ID is
  an `IOS` one (`UNIVERSAL` with macOS), so one bundle ID can carry an app's
  iOS and tvOS apps, as universal purchase needs, each with its own
  profiles.

### Profiles are automatic

Whenever a stage with an `apple` option is assigned, the master makes sure a
valid provisioning profile exists for each of its bundle IDs and the stage's
distribution, and creates or regenerates one when:

- none exists, or it has expired or expires within 14 days;
- its certificate changed, expired or was revoked;
- for development and ad hoc profiles, the set of enabled devices changed
  (devices registered on the host are added to Apple's device list
  automatically, as today).

A development or ad hoc profile carries the enabled devices of its
platform's device classes only: for iOS iPhones, iPads, iPods, Apple Watches
(a watch app is signed with its iPhone app's profile) and Apple Vision Pros;
for macOS Macs. Apple lists Apple TVs under its `IOS` platform too but
refuses them on an iOS profile, so they are left out. A device of a class
no platform's profiles carry is logged by the master, once each time that
set changes.

Bundle IDs missing from the Apple account are created (Fastlane `produce`);
their capabilities (push, App Groups, iCloud, …) follow the targets'
entitlements and are kept in sync, so a new capability needs only an
entitlements change and one build. Before the archive, `ctx.apple.archive`
runs `xcodebuild -showBuildSettings` with the archive's workspace or
project, scheme, configuration, destination, SDK and `xcargs`, and its
DerivedData in the stage's scratch directory, without the signing settings.
When the scheme's targets leave out a bundle ID the stage signs (an
extension or watch app the scheme builds only as a dependency), each of
their projects is read again with `-alltargets`, the same configuration,
SDK, `xcargs` and DerivedData. For every target whose `PRODUCT_BUNDLE_IDENTIFIER` the
stage signs, the file its evaluated `CODE_SIGN_ENTITLEMENTS` names (relative
to its `SRCROOT`, and only inside the workspace) is read, and the build
settings its values name, `$(NAME)` or `${NAME}`, are replaced by that
target's; a key whose value still names a setting the read did not print
(`$(TeamIdentifierPrefix)`, or a setting with an operator) waits for the
build. Only the keys the stage's installed profile does not grant go to the
master, and what it cannot enable then is a warning: the archive goes ahead
with the profiles it has, as it does when the read or the master fails. A
failed build's generated entitlements and a successful archive are read
too. Every capability
App Store Connect can enable is mapped from its entitlement keys, with the
settings Apple needs for it (iCloud with CloudKit, the data protection level
the entitlement names, Sign in with Apple as the primary App ID), and only on
the platforms and distributions it applies to. The App Store Connect API
enables the capability types its specification lists; the others (Declared
Age Range, App Attest, Time Sensitive Notifications, …) go through the
developer site with the Apple ID the master is signed in with, as Xcode
enables them, and without one the stage says to enable it in the Apple
Developer portal or sign the Apple ID in on the master. A capability Apple
grants only on request must be granted to the team first; Apple's refusal
names it. When signing failed for a missing capability, an entitlement key
Mason does not know fails the stage, naming the key; before the archive and
after a build that signed, it and any capability Apple would not enable are
warnings in the log, and only keys the stage's profile does not grant are
checked. A
changed capability set makes each of the bundle ID's profiles (development,
ad hoc, App Store) again the next time a stage or the app's setup asks for
it. Profiles are
cached on the master and delivered with the stage; a stage never waits on
Apple to start unless a profile must be regenerated.

Apple's API can create, read, download and delete profiles but cannot change
one, so a profile's device list is fixed when it is created. Mason
"updates" a profile by creating its replacement first and then deleting the
old one, so a valid profile always exists. Mason names its profiles
predictably (`Mason AdHoc com.example.app`) and only ever deletes profiles
it created, recognised by their IDs; profiles made by hand are left alone.
Every bundle ID — the app and each extension — has its own profile.

**When a device is registered** on the host:

1. The master registers the UDID with Apple, in each team that signs an app
   for its device class, unless Apple already has it, and shows the device as
   processing until Apple enables it.
2. It immediately replaces the **development** and **ad hoc** profiles of
   every bundle ID of every iOS app ID, with the full list of enabled devices.
   App Store and Developer ID profiles contain no devices and are untouched.
3. It queues builds, because existing builds cannot install on the new
   device: of the automatic branches of each project with an app for the
   device's class whose `build` workflow has a
   `deviceRegistered` trigger, as the branch's last push setup recorded it,
   at its last seen commit and at most 20 per project (the default branch,
   then branches exact rules name, then the most recently set up), and of
   the default branch's workflows that declare it. A branch whose triggers the master
   does not know is not queued; its next run makes its profiles with the
   device anyway. *Prepare for this device* rebuilds one specific build.
4. The next stage signs with the new profiles, and the host checks each
   uploaded IPA's embedded profile before offering it to that device.

**When an app ID is added** on the master:

1. The master creates any of its bundle IDs missing from the Apple account and
   the profiles each distribution needs, at once, so problems show on the
   settings page rather than at the first build.
2. Capabilities come from entitlements, which a brand-new app does not have
   yet: the first build archives, the master syncs the missing capabilities
   (which invalidates the profiles it just made), regenerates them, and retries
   that stage once.
3. TestFlight also needs an App Store Connect app record for the bundle ID,
   which Apple's API cannot create; the master checks for it and lists it on
   the app's checklist until it exists.

**Limits.** Apple allows 100 registered devices of each kind (iPhone, iPad,
Mac, …) per membership year, and disabling a device does not free its slot
until the membership renews. The master shows the slots used and refuses new
registrations with a clear message when they run out. Certificates warn 30
days before they expire.

### Apple ID for Xcode downloads

Signing and TestFlight need only the API key. Downloading an Xcode `.xip`
from Apple needs a signed-in Apple ID (an unauthenticated request is
redirected to `developer.apple.com/unauthorized`). Hosted CI services avoid
signing in per build by installing Xcode into machine images ahead of time;
Mason does the equivalent with one sign-in, on the master:

- An administrator stores the Apple ID and password in the master's settings
  and signs in from the master UI, typing the two-factor code there when Apple
  asks. Apple then trusts that session for roughly two to four weeks; the
  master asks an administrator for a new code only when Apple ends it, or
  when App Store Connect stops accepting it (a 401), which the master shows
  as an expired session.
- When a node must install an Xcode version, the master uses its session to
  obtain Apple's **download-only** authorization for that file (the
  `ADCDownloadAuth` cookie Apple's own download flow issues) and sends just
  that to the node over the link. The node downloads the `.xip` straight from
  Apple. The Apple ID, password and session never leave the master, and no
  node ever signs in to Apple.
- If the session has lapsed and no administrator has entered a new code, nodes
  can install from Mason's mirror instead: the first `.xip` of each version a
  node downloads is also copied to the host's storage, and later installs of
  that version fetch it from there.
- No node needs Xcode's own Accounts sign-in: Mason signs manually with
  profiles from the master, which also works for projects set to automatic
  signing because the build settings are overridden for the build.

### Signing on the worker

```ts fragment
m.stage('ios', {
  on: { type: 'mac-xcode', labels: ['apple-signing'] },
  apple: { distribution: 'appStore', app: 'com.example.app' },
  publishes: ['com.example.app'],
  run: buildIos,
})
```

`distribution` is one of `development`, `adHoc`, `appStore` (App Store and
TestFlight), `developerId` (macOS outside the App Store), `macAppStore`.
`bundleIds` defaults to every bundle ID configured for `app`. `platform`
(`ios`, `macos` or `tvos`, one of the app's platforms) is the platform the
stage signs for; it is needed only for the tvOS app of an app ID that is
also iOS, since iOS is the default then. Developer ID and Mac App Store are
macOS; an app ID that is only tvOS signs for tvOS, and one that is only
macOS for macOS.

**tvOS.** A tvOS stage's profiles are `TVOS_APP_DEVELOPMENT`,
`TVOS_APP_ADHOC` and `TVOS_APP_STORE`, its development and ad hoc profiles
carrying the team's enabled Apple TVs only. `ctx.apple.archive` builds for
`generic/platform=tvOS` with `-sdk appletvos` (a stage that gives its own
`destination` gives its own `sdk`, if it needs one),
`ctx.apple.resign` signs a tvOS `.ipa`, `.xcarchive` or `.app` as it does
an iOS one, and `ctx.apple.testflight` uploads it as a `TV_OS` build. A
tvOS `.ipa` is published with `platform: 'tvos'`; its identity is read from
it, and since tvOS has no install from a web page the host offers it as an
Apple TV download only. A tvOS publication is refused while the host runs
an older Mason than the master, which might not show it. Apple TVs cannot
register through the host's device page (tvOS has no Safari); register them
in the Apple Developer account, and the next profile Mason makes for tvOS
carries them.

A stage signs every bundle ID of its app ID unless `bundleIds` names some,
and the bundle IDs are the app ID's, not a platform's. When an app ID's iOS
and tvOS apps have different extensions, each stage names the bundle IDs
its own app signs, so a tvOS stage makes no tvOS profile for an iOS-only
widget, and the other way around (setting the app ID up still makes each
platform's profiles for all of them):

```ts fragment
m.stage('tv', {
  on: { type: 'mac-xcode', labels: ['apple-signing'] },
  apple: {
    distribution: 'adHoc',
    app: 'com.example.app',
    platform: 'tvos',
    bundleIds: ['com.example.app', 'com.example.app.topshelf'],
  },
  publishes: ['com.example.app'],
  run: async (ctx) => {
    const { ipa } = await ctx.apple.archive({ workspace: 'App.xcworkspace', scheme: 'App TV' })
    await ctx.publish({ app: 'com.example.app', platform: 'tvos', path: ipa! })
  },
})
```

Before the stage function runs, the worker:

- creates a temporary keychain with a random password, imports the signing
  identity, allows `codesign` to use it without prompting, and appends it to
  the user's keychain search list, later removing only that entry (it never
  reorders the list or changes the default keychain);
- installs the stage's profiles where Xcode looks for them;
- removes both when the stage ends — success, failure, cancel or crash
  recovery — so no signing material stays on the node.

At its start, and before each new stage keychain, the worker also takes off
the search list every Mason keychain under its data directory that no
running stage owns (one an older Mason or a failed removal left), and
deletes it: left there, a keychain locks itself after six hours, and every
keychain search on the Mac then waits for a password prompt. Each keychain
step has a time limit; one that gets no answer fails the stage with an error
naming the SecurityAgent prompt instead of waiting.

Any macOS node can sign without being prepared for it: no certificates,
profiles, Apple ID or keychain setup on the node. A project can restrict
signing to nodes with a label (for example to keep signing keys off cloud
machines). The signing identity's private key is the one credential a worker
ever holds, and only for the length of a stage.

### `ctx.apple`

```ts
import type { Stage } from '@edge.app/mason-types'

export async function buildIos(ctx: Stage) {
  const build = ctx.getBuildNumber('com.example.app')
  const { ipa, dsyms } = await ctx.apple.archive({
    workspace: 'ios/App.xcworkspace',
    scheme: 'App',
    configuration: 'Release',
    version: '1.4.2',
    buildNumber: build,
  })
  if (ipa == null) throw new Error('No IPA was exported')
  await ctx.publish({ app: 'com.example.app', platform: 'ios', path: ipa, buildNumber: build })
  await ctx.artifacts.save('dsyms', dsyms)
  await ctx.apple.testflight({
    path: ipa,
    whatToTest: ctx.run.changes.map((c) => c.subject).join('\n'),
    groups: ['Internal', 'Coaches'],
    usesNonExemptEncryption: false,
  })
}
```

- **`ctx.apple.signing`** — `{ teamId, identity, keychain, profiles,
  buildSettings, exportOptions }` for stages that drive `xcodebuild` themselves.
  `buildSettings` holds `CODE_SIGN_STYLE=Manual`, `DEVELOPMENT_TEAM`,
  `CODE_SIGN_IDENTITY` and a `PROVISIONING_PROFILE_SPECIFIER` per bundle ID;
  `exportOptions` is the path of a ready `ExportOptions.plist`.
- **`ctx.apple.archive(options)`** (Fastlane `gym`) runs `xcodebuild archive`
  and `-exportArchive` with the stage's signing, sets `MARKETING_VERSION` and
  `CURRENT_PROJECT_VERSION` from `version` and `buildNumber` without editing the
  project, condenses Xcode's output in the log (full output saved as an
  artifact), and resolves with `{ archive, ipa? , app?, pkg?, dsyms }`.
  Options: `project` or `workspace`, `scheme`, `configuration`, `destination`,
  `version`, `buildNumber`, `sdk`, `xcargs`, `output`.
- **`ctx.apple.resign(options)`** (Fastlane `resign`) signs an iOS or tvOS
  build an earlier stage produced with this stage's identity and profiles, and
  resolves with `{ ipa, bundles }`: the signed `.ipa` and every bundle
  signed, deepest first, with its bundle ID and profile. Options: `path` (an
  `.ipa`, `.xcarchive` or `.app` in the workspace), `output` (the `.ipa`;
  default `<name>-<distribution>.ipa` beside the input), `entitlements`
  (plist paths by bundle ID), `version`, `buildNumber`. See
  [Re-signing a build](#re-signing-a-build).
- **`ctx.apple.testflight(options)`** (Fastlane `pilot`) uploads the IPA (or
  macOS `.pkg`) through App Store Connect's build-upload API. The **master**,
  holding the API key, creates the build upload and its file record and
  passes the worker only the pre-signed upload URLs and headers Apple returns;
  the worker sends the file straight to Apple, and the master marks the upload
  complete. The master then waits for App Store Connect to finish processing, sets the export-compliance answer, writes "What to Test", adds
  the build to the named beta groups, and submits it for beta app review when
  an external group is named. It resolves with `{ buildId, version,
  buildNumber, state }`. Options: `path`, `whatToTest`, `groups`,
  `usesNonExemptEncryption`, `waitForProcessing` (default `true`),
  `notifyTesters` (default `true`). No Transporter, `altool` or Xcode is
  involved on the master. If the link drops mid-upload, the worker finishes
  sending to Apple and the master completes the upload when it reconnects.
- **`ctx.apple.notarize(options)`** (Fastlane `notarize`) notarizes a DMG, ZIP
  or PKG through Apple's notary web API. The **master** opens the submission
  with its API key and passes the worker only the temporary, single-submission
  upload credentials Apple returns; the worker uploads the file, the master
  polls for the result, and the worker staples the ticket with `xcrun stapler`,
  which needs no credentials. A rejection fails the stage with Apple's log attached
  as an artifact. Options: `path`, `staple` (default `true`).

### Re-signing a build

A build can be made once, without signing material, and signed for
distribution by a later stage of the same run, on whichever Mac holds the
signing label. The build stage needs no `apple` option; the signing stage
needs no checkout.

```ts
import type { Setup, Stage } from '@edge.app/mason-types'

const APP = 'com.example.app'

export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber(APP, { check: 'apple' })
  m.stage('ios', { on: 'mac-xcode', buildNumbers: [APP], run: buildIos })
  m.stage('sign', {
    on: { type: 'mac-xcode', labels: ['apple-signing'] },
    checkout: false,
    apple: { distribution: 'appStore', app: APP },
    publishes: [APP],
    run: signIos,
  })
}

export async function buildIos(ctx: Stage) {
  await ctx.sh(
    `xcodebuild archive -workspace ios/App.xcworkspace -scheme App -destination generic/platform=iOS -archivePath build/App.xcarchive CURRENT_PROJECT_VERSION=${ctx.getBuildNumber(APP)} CODE_SIGNING_ALLOWED=NO`,
  )
  await ctx.stash('ios-build', 'build/App.xcarchive/**')
}

export async function signIos(ctx: Stage) {
  await ctx.unstash('ios-build')
  const { ipa } = await ctx.apple.resign({ path: 'build/App.xcarchive' })
  await ctx.apple.testflight({ path: ipa, groups: ['Internal'] })
  await ctx.publish({ app: APP, platform: 'ios', path: ipa })
}
```

`ctx.apple.resign` runs only on macOS, with Apple's `codesign`, `ditto`,
`plutil` and `security`. It takes an unsigned build, one signed ad hoc
(`-`), or one signed for development or another team, and:

1. copies the app out of the `.ipa`, `.xcarchive` or `.app` (with every
   folder beside an `.ipa`'s `Payload`, such as `SwiftSupport`,
   `WatchKitSupport2` and `Symbols`, or an archive's `SwiftSupport`); the
   input is left as it was. The input, `output` and `entitlements` must be in
   the workspace, also through any symlink on the way, the app is taken only
   from inside the input, and a symlink in the package that leads out of it
   or nowhere (followed as the system follows it, an earlier link first), a
   `Frameworks`, `PlugIns`, `Extensions`, `Watch` or `AppClips` folder that
   is a symlink, or an app's or extension's `Info.plist` that is a symlink, is
   refused;
2. finds what is signed separately — frameworks, dylibs and test bundles in
   `Frameworks`, extensions in `PlugIns` and `Extensions`, `Watch` apps and
   `AppClips` — and needs a profile for the bundle ID of every app and
   extension; a missing one is an error naming the bundle IDs the stage must
   sign (the app ID's bundle IDs and the stage's `apple.bundleIds`);
3. takes each bundle's entitlements from `options.entitlements`, else from
   its own signature, else from its profile (wildcards left out), and
   rewrites them for the profile: `application-identifier` and the team
   identifier from the profile, values prefixed with an App ID prefix moved to
   the profile's prefix, `get-task-allow`, `aps-environment` and
   `beta-reports-active` as the profile has them, and keys the profile does
   not grant left out. Of a key's values (app groups, iCloud containers and
   services, keychain groups, associated domains, …) only those the profile
   grants are kept, `*` in a grant matching anything; each value left out is
   named in the log. Keys left out go to the master first, as an archive's do: it adds the capabilities
   to the bundle IDs, makes new profiles, and the stage signs with them;
4. sets `CFBundleShortVersionString` and `CFBundleVersion` of the app and its
   extensions from `version` and `buildNumber`, when given;
5. embeds each profile, signs deepest first with the stage's identity and
   keychain so each outer signature seals the inner ones, checks the app with
   `codesign --verify --deep --strict` and each bundle's team and profile,
   and zips `Payload` (and `SwiftSupport`) into the `.ipa`, symlinks kept.

The log has a line per bundle signed; a tool's output appears only when it
fails, and the failure stops the stage. The certificate is the one the master
holds for the stage's distribution; nothing about it changes for re-signing.

### Fastlane coverage

| Fastlane | Mason |
| --- | --- |
| `match` (certificates and profiles from a repository) | Certificates and profiles kept in the master's database, which reaches git only inside the master's encrypted backup (Mason's equivalent of Match's encrypted repository); Match repositories importable |
| `cert`, `sigh` | Automatic certificates and profiles on the master |
| `register_devices` | Devices registered on the host are added automatically |
| `produce` | Missing bundle IDs created; capabilities synced from entitlements |
| `gym` / `build_app` | `ctx.apple.archive` |
| `resign` | `ctx.apple.resign`: an earlier stage's `.ipa`, `.xcarchive` or `.app`, signed with the stage's certificate and profiles |
| `increment_build_number`, `increment_version_number` | `buildNumber` and `version` passed to `archive` (project files untouched) |
| `pilot` / `upload_to_testflight` | `ctx.apple.testflight` |
| `notarize` | `ctx.apple.notarize` |
| `setup_ci`, `create_keychain`, `unlock_keychain` | Automatic temporary keychain per stage |
| `xcpretty` | Condensed Xcode output in the log; full output as an artifact |

App Store release submission (`deliver`: metadata, screenshots, submit for
review) is not in this version.

## 13. Example: a complete app

```ts
import type { Setup, Stage } from '@edge.app/mason-types'

const APP = 'com.example.app'

export function setup(m: Setup) {
  m.apiVersion(1)
  m.buildNumber(APP, { check: 'apple' })

  m.stage('test', {
    on: 'linux',
    tools: { node: '24' },
    cache: [{ key: 'npm', paths: ['~/.npm'] }],
    run: test,
  })

  m.parallel('build', {
    ios: {
      on: { type: 'mac-xcode', labels: ['apple-signing'] },
      tools: { node: '24', xcode: '>=26' },
      apple: { distribution: 'adHoc', app: APP },
      publishes: [APP],
      run: buildIos,
    },
    android: {
      on: 'linux',
      tools: {
        node: '24',
        java: '21',
        android: ['platforms;android-35', 'build-tools;35.0.0'],
      },
      publishes: [APP],
      secrets: ['ANDROID_KEYSTORE'],
      run: buildAndroid,
    },
    web: { on: 'linux', tools: { node: '24' }, run: buildWeb },
  })

  m.stage('e2e', {
    on: 'mac-simulators',
    tools: { node: '24' },
    timeout: '90m',
    retry: { attempts: 2, on: ['failed'] },
    run: e2e,
  })

  m.post({
    failure: { on: 'linux', secrets: ['SLACK_WEBHOOK'], run: notifyFailure },
  })

  m.workflow(
    'release',
    {
      triggers: [{ request: true }],
      params: { external: { type: 'boolean', default: false } },
      concurrency: { group: 'project' },
    },
    (w) => {
      const ship = w.approval('approve', {
        roles: ['admin'],
        message: 'Send this commit to TestFlight?',
      })
      w.stage('testflight', {
        needs: [ship],
        on: 'mac-xcode',
        tools: { node: '24', xcode: '>=26' },
        apple: { distribution: 'appStore', app: APP },
        buildNumbers: [APP],
        run: releaseToTestflight,
      })
    },
  )
}

export async function test(ctx: Stage) {
  await ctx.sh('npm ci')
  await ctx.sh(
    'npm run lint && npm test -- --reporter junit --output reports/unit.xml',
    {
      allowFailure: true,
    },
  )
  await ctx.tests('junit', 'reports/*.xml')
  await ctx.stash('node_modules', ['node_modules/**'])
}

// The stage's tools.node ('24' here; 'project' reads the .nvmrc) runs npm,
// CocoaPods' scripts and Xcode's React Native bundling phase.
async function archiveIos(ctx: Stage) {
  await ctx.sh('npm ci && npx pod-install ios')
  const build = ctx.getBuildNumber(APP)
  const result = await ctx.apple.archive({
    workspace: 'ios/App.xcworkspace',
    scheme: 'App',
    configuration: 'Release',
    version: '1.4.2',
    buildNumber: build,
  })
  if (result.ipa == null) throw new Error('No IPA was exported')
  return { ipa: result.ipa, dsyms: result.dsyms, build }
}

export async function buildIos(ctx: Stage) {
  const { ipa, dsyms, build } = await archiveIos(ctx)
  await ctx.publish({
    app: APP,
    platform: 'ios',
    path: ipa,
    buildNumber: build,
  })
  await ctx.artifacts.save('ios-dsym', dsyms)
}

export async function buildAndroid(ctx: Stage) {
  const build = ctx.getBuildNumber(APP)
  await ctx.sh(`./gradlew assembleRelease -PversionCode=${build}`, {
    cwd: 'android',
    env: { KEYSTORE: ctx.secretFile('ANDROID_KEYSTORE') },
  })
  await ctx.publish({
    app: APP,
    platform: 'android',
    path: 'android/app/build/outputs/apk/release/app-release.apk',
    buildNumber: build,
  })
}

export async function buildWeb(ctx: Stage) {
  await ctx.unstash('node_modules')
  await ctx.sh('npm run build:web')
  await ctx.stash('web', ['dist/web/**'])
}

export async function e2e(ctx: Stage) {
  await ctx.unstash('node_modules')
  await ctx.unstash('web')
  await ctx.artifacts.fetch(
    { workflow: 'build', commit: ctx.run.commit, name: 'ios-dsym' },
    'tmp/dsym',
  )
  await ctx.sh('npm run e2e', { allowFailure: true })
  await ctx.tests('junit', 'reports/e2e/*.xml')
  await ctx.artifacts.save('screenshots', 'reports/e2e/screens/**', {
    kind: 'report',
    entry: 'reports/e2e/screens/index.html',
  })
}

export async function notifyFailure(ctx: Stage) {
  await fetch(ctx.secret('SLACK_WEBHOOK'), {
    method: 'POST',
    body: JSON.stringify({ text: `${ctx.run.url} failed` }),
  })
}

export async function releaseToTestflight(ctx: Stage) {
  const { ipa } = await archiveIos(ctx)
  await ctx.apple.testflight({
    path: ipa,
    whatToTest: ctx.run.changes.map((c) => c.subject).join('\n'),
    groups: ctx.run.params.external ? ['Internal', 'Coaches'] : ['Internal'],
    usesNonExemptEncryption: false,
  })
}
```

## 14. Jenkins coverage

| Jenkins | Mason |
| --- | --- |
| `pipeline`, `stages`, `stage`, `steps` | `setup`, `m.stage`, stage functions |
| `agent { label }`, `agent none` | `on` node selector; approvals hold no node |
| `parallel`, `failFast`, sequential `stages` inside a parallel branch | `m.parallel`, `failFast`, sequences as parallel members |
| `matrix`, `axes`, `excludes` | `m.matrix` |
| `when { branch, changeset, environment, expression, beforeAgent }` | `when`, or plain `if` in setup; `when` is always evaluated before a node is chosen |
| `environment`, `credentials()`, `withCredentials` | `env`; `secrets` + `ctx.secret`/`secretFile`, masked |
| `parameters` | workflow `params` |
| `triggers { cron, pollSCM, upstream }` | `schedule`; push detection by the master; `after` |
| `options { timeout, retry, disableConcurrentBuilds, buildDiscarder, skipDefaultCheckout, timestamps, preserveStashes }` | `timeout`, `retry`, `concurrency`, `keep`, `checkout: false`, always timestamped, `keep.stashes` |
| `timeout(activity: true)` | `activityTimeout` |
| `ansiColor` | always on; rendered on the master and host |
| `agent { node { customWorkspace } }` | `workspace: { path }` |
| Restart from stage | run restart from a chosen stage |
| Pipeline durability across controller restarts | runs resume after a master restart |
| GitHub webhook triggers | host webhook endpoint forwarded to the master; polling as fallback |
| Cloud agents (EC2, DigitalOcean plugins) | cloud node types with pools on the master |
| `input` | `m.approval` |
| `post { always, success, failure, unstable, changed, fixed, regression, aborted, cleanup }` | `m.post` (`changed` = `fixed` or `regression`; cleanup is automatic) |
| `stash`/`unstash` | `ctx.stash`/`ctx.unstash` |
| `archiveArtifacts`, `copyArtifacts` | `ctx.artifacts.save`, `ctx.artifacts.fetch` |
| `junit`, test trends | `ctx.tests` |
| `tools { jdk, nodejs }` | `tools` with automatic installation |
| `lock` (Lockable Resources) | `lock` |
| `build job:` (downstream) | `after` triggers within the project |
| `currentBuild.result`, `unstable()`, `catchError` | return/throw, `ctx.unstable`, `continueOnError` |
| `currentBuild.description`/`displayName` | `ctx.describe` |
| `sh`, `bat`, `powershell`, `dir`, `ws` | `ctx.sh`, `ctx.exec`, `cwd` |
| `retry`, `timeout`, `sleep`, `waitUntil` | `ctx.retry`, `ctx.timeout`, `ctx.sleep`, `ctx.waitUntil` |
| `checkout scm`, multiple SCMs, `sshagent` for pushes | automatic pinned checkout fetched from the master; `ctx.checkout`; `ctx.git.tag` pushed by the master |
| Shared libraries | ordinary TypeScript imports from the repository |
| Blue Ocean stage view, console log | master and host run pages with live logs |
| Build numbers (`BUILD_NUMBER`) | `ctx.run.number` per workflow; app build numbers per app ID |
