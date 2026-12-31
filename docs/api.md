# Master API reference

The Mason master serves its HTTP API under `/api/v2/` on its web listener.
The web app, the dashboard, the `mason api` command and scripts all use it.
The request and answer types the web app relies on are in
`src/shared/api/` (TypeScript types and the `cleaners` the app checks each
answer with); the `ts` examples below import them as `@mason/api`, and
`npm run check:doc-examples` typechecks them. This document
is the reference for every route under `/api/v2/`, for how callers
authenticate, and, briefly, for the few routes outside `/api/v2/` that
clients still use. The host forwards most of these routes to the master
(see [Requests through the host](#requests-through-the-host)); it answers
the builds routes and the pages' reads itself (see [Builds](#14-builds) and
[The pages' reads](#15-the-pages-reads)).

## Conventions

- Bodies are JSON (`Content-Type: application/json`), and so are answers,
  except log downloads (`text/plain`) and build downloads, which answer the
  file or a redirect to it (section 14). Live updates come over the `/live`
  WebSocket (section 4). A route that has nothing to return answers `null`.
- Times are milliseconds since the Unix epoch.
- An error answers `{ "error": "<message>" }` with one of these statuses:

  | Status | Meaning                                                                                                                                    |
  | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
  | 400    | The request is invalid: a field fails its check, or the action is refused for a reason the message gives.                                  |
  | 401    | No credential, or one that is unknown, revoked or expired (on the host, a key revoked while the master was away once the host has synced). |
  | 403    | The caller's role, a key's scopes or the CSRF check refuses it.                                                                            |
  | 404    | No such route, project, run, node or other thing the path names.                                                                           |
  | 409    | The change conflicts with what exists (a name taken, a project still running).                                                             |
  | 413    | The body is over the route's limit.                                                                                                        |
  | 429    | Sign-in or setup is locked for a while; the answer has `retryAt`.                                                                          |
  | 502    | A peer did not answer: a node during pairing, a backup push, a Space.                                                                      |
  | 503    | The host is not connected, or a host past its offline grace window.                                                                        |
  | 500    | The host failed to answer a builds route for a reason of its own.                                                                          |

  Some areas map further errors; their sections say so.

- Bodies are limited per area. The first limit that applies to a path is the
  one that holds:

  | Paths                                                                                                                                                                              | Limit |
  | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
  | `/api/v2/projects/:slug/secrets…`                                                                                                                                                  | 8 MB  |
  | `/api/v2/apple/certificates`, `…/profiles`, `…/setup`                                                                                                                              | 2 MB  |
  | the wizard's routes: `POST /api/v2/projects/check` (that path alone, so a project slugged `check` takes the next limit), `…/:slug/discover`, `…/:slug/wizard/…`, `…/:slug/webhook` | 64 KB |
  | other `/api/v2/projects…`                                                                                                                                                          | 1 MB  |
  | `/api/v2/build-numbers/…`                                                                                                                                                          | 1 MB  |
  | `/api/v2/push…`                                                                                                                                                                    | 8 KB  |
  | `/api/v2/runs…`, `/api/v2/queue…`                                                                                                                                                  | 16 KB |
  | `/api/v2/session…`, `/api/v2/people…`, `/api/v2/groups…`, `/api/v2/settings/backup…`, `/api/v2/backups`, `/api/v2/storage…`, `/api/v2/test-storage…`, `/api/v2/cloud…`             | 64 KB |
  | every other `/api/v2/…` route                                                                                                                                                      | 1 MB  |

  A host forwards at most 512 KB.

- The master serves HTTPS. When its certificate is its own rather than one a
  public CA signed, the master logs a pin at start (`pin: sha256//…`) and
  `mason status` prints it. `mason api` uses it; with curl, pass
  `--insecure --pinnedpubkey 'sha256//…'`.

The examples use `$MASON` for the master's URL (such as
`https://mason.example.test`) and `$KEY` for an API key.

## 1. Authentication

Every `/api/v2/` route except the node's description (`GET /api/v2/node`),
sign-in (`POST /api/v2/session/parameters`, `POST /api/v2/session` and
`GET /api/v2/session`) and the start and poll of a
[CLI sign-in](#cli-sign-in) needs a caller. The master takes, in this order:

1. an `Authorization: Bearer <key>` header: an API key;
2. a request the host forwarded for one of its signed-in people, on the
   master's private API socket only;
3. the master's session cookie, from a browser signed in on the master.

A request with an `Authorization` header is judged by the key alone: a bad
key is 401 even when a session cookie is also sent.

### API keys

A key is sent as `Authorization: Bearer mason_v1_<id>.<secret>`. Keys
imported from the standalone builder are 64 hex digits and work the same way.
An unknown, revoked or expired key answers 401 `An API key is required`.
The host checks keys for the builds routes itself, against the digest of
each live key the master sends it, so a key revoked while the master is
away keeps working on the host until the host syncs again.

Each key has a role, a name and optional scopes. It acts with its own role
or its creator's current role, whichever is lower, and stops working (403
`The key’s owner is disabled`) once its creator is disabled or removed. Keys
made by the local operator (`mason keys create`, `mason setup`) have no
creator and keep their role.

Ways to get a key:

- `mason setup --username ada --password-stdin --api-key-out ~/.mason/admin.key`
  creates the first administrator and an `admin` key named `Setup key`, and
  writes its token to the file.
- `mason keys create --role developer --project phones --out phones.key`
  on the master's computer, through its control socket.
- `POST /api/v2/keys` (see [API keys](#3-api-keys)), from a session or
  another key. A key cannot have a higher role than its creator, and a
  scoped key can only make keys within its own scopes.

The token is shown once, in the answer that creates it.

**Scopes.** A key may be limited to `projects` (exact project slugs) and
`branches` (branch patterns, the same globs as branch rules). An empty list
means no limit. A scoped key:

- sees only the projects, runs and queue entries its scopes cover in lists;
- is refused (403 `This key does not cover that project or branch`) on a
  project or run outside them;
- is refused (403 `This key is scoped to projects and cannot do that`) on
  anything that is not about one project: settings, nodes, people, groups,
  storage, backups, cloud and Apple routes, listing or revoking keys, and the
  shell's status, notifications, search and dashboard. It may still create
  keys within its own scopes.

### Browser sessions

People sign in on the master's own pages. Sign-in uses a client-hash
protocol: the browser asks for the account's Argon2id parameters, hashes
the password with them, and sends only the hash
(see [Session](#session)). The master answers with the cookie
`__Host-mason-master` (HttpOnly, Secure, SameSite=Strict, 14 days) and the
session's CSRF token.

A session ends when it expires, when the person signs out, and when their
permission version changes: a change of role, name, password, addresses,
disabled state or group membership. Some of these also end the browser's
[pop-ups](#pop-ups).

Every request from a session that is not `GET`, `HEAD` or `OPTIONS` must
pass the CSRF check (`checkCsrf`):

- its `Origin` header names the host it was sent to (or is `null` with
  `Sec-Fetch-Site: same-origin`, as a no-referrer page sends);
- it carries the session's CSRF token in the `X-Mason-CSRF` header, or in a
  `csrf` field of the body.

A failure answers 403 `Untrusted origin` or `Invalid request proof`. Scripts
use API keys instead.

Repeated wrong passwords lock sign-in: 5 failures for an account or 10 from
one address within 15 minutes lock it for 15 minutes (429 with `retryAt`).

Once the `master` setting names the master's public origin, its sign-in page
also offers each enabled [sign-in method](#sign-in-methods). These are
pages, not API routes, and are limited to 120 requests a minute per address:

- `GET /auth/start/:id?return=/path` starts the provider's authorization
  code flow with PKCE, a state and (OpenID Connect) a nonce, kept for ten
  minutes and bound to the browser by the cookie `__Host-mason-master-oauth`
  (HttpOnly, Secure, SameSite=Lax). A browser that opened the master at
  another address is first sent to the same path at the master's origin; one
  already signed in is sent home.
- `GET /auth/callback/:id` uses that state once, has the master exchange the
  code with the provider, and signs in the enabled person whose email, or
  whose address for that method, is the verified email the provider
  asserts, ignoring case. It sets the session cookie and answers the web
  app, which moves on to the return path from the master's own origin, since
  a SameSite=Strict cookie is not sent on the provider's redirect. A provider
  that does not assert a verified email, an address nobody has, or a
  disabled person is refused (403, with the reason). A method address that
  is a person's for that method wins over another person's email. An
  unknown or disabled method, at either route, and an expired, replayed or
  foreign state are 400. Each such sign-in is audited as
  `session.provider` with the method's ID.

Without the `master` setting these pages answer 404 and the master offers
only username and password.

Where these routes answer a page (signed in, refused, unavailable, and on
the host the account switch), the page is the web app's shell, with the
state in `<meta name="mason-flow" content="…">`: a JSON object whose
`state` is `signedIn` (`next`), `failed` (`message`), `unavailable`,
`invalid` (`message`, the host's refusals), `switch` (`name`, `provider`,
`csrf`, `return`), `switchUnavailable` or `chooseAccount` (`provider`,
`target`). The status codes above are unchanged.

### Requests through the host

The host forwards `/api/jobs…`, `/api/queue…` and `/api/v2/…` (`GET`,
`POST`, `PUT` and `DELETE`, bodies up to 512 KB) to the master over the
master's link, where they meet the same routes and checks as direct
requests. While the master is unreachable the host answers 503. `/api/apps`
is not forwarded, and neither is `GET /api/v2/builds…`: the host answers
those itself, from its cache and storage, for API keys and for its own
signed-in people, and keeps answering while the master is away (see
[Builds](#14-builds)). The host also answers `GET /api/v2/node`, the
session routes and [the pages' reads](#15-the-pages-reads) itself (see
[Node](#node) and [Session on the host](#session-on-the-host)); they never
reach the master as forwarded requests, and the reads keep answering, from
the host's cache, while the master is away.

- A forwarded request with an `Authorization` header is an API-key request;
  the master checks the key.
- A forwarded request without one is made for a person signed in on the
  host. The host allows only the run reads and run actions below, and the
  master accepts it only while that account is enabled and its permission
  version is unchanged. It is audited as `host:<account id>`.

  | Kind                                     | Requests                                                                                                                     | CSRF proof                                                                       |
  | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
  | Run reads (`isRunRead`)                  | `GET /api/v2/runs/:id/logs`                                                                                                  | none                                                                             |
  | Run actions (`isRunAction`)              | `POST /api/jobs`, `POST /api/jobs/:id/cancel`, `POST /api/v2/runs`, `POST /api/v2/runs/:id/cancel`, `…/restart`, `…/approve` | the host session's token in `X-Mason-CSRF` or `csrf`, from the host's own origin |
  | Own record (`isAccountChange`)           | `PUT /api/v2/people/:id`, the person's own                                                                                   | as for run actions                                                               |
  | CLI sign-in reads (`isCliLoginRead`)     | `GET /api/v2/cli/login/:userCode`                                                                                            | none                                                                             |
  | CLI sign-in actions (`isCliLoginAction`) | `POST /api/v2/cli/login/:userCode/approve`, `…/deny`                                                                         | as for run actions                                                               |

  Any other request from a host session answers 403.

- A forwarded request with neither a key nor a host session is refused,
  except the two [CLI sign-in](#cli-sign-in) requests made before the CLI
  has a key: `POST /api/v2/cli/login` and `POST /api/v2/cli/login/token`.
- The host forwards the client's address (the master's audit and the CLI
  sign-in's per-address limit use it, never the host's own) and the CLI's
  `X-Mason-Cli-Version`, which the master's [gate](#cli-versions) judges
  too.

- The host's `/live` is not a forwarded request: the host relays it over its
  link (see [Live updates](#live-updates)).
- The master's own session cookie is never accepted on a forwarded request,
  and sign-in and setup refuse forwarded requests (403 `Sign in on the
master itself`).

### CLI sign-in

`mason login <origin>` signs the CLI in with a device code, against the
master or a host, and stores the key it gets. The CLI starts the sign-in and
polls with no caller; a person signed in on that node opens the page the CLI
prints, `/cli/login?code=<userCode>`, compares the code and approves it.
Approving makes a personal key: its creator is the approver, its role the
approver's current role, with no scopes and no expiry, named
`mason CLI: <client>`. It then acts as any key its creator made: no higher
than the creator's role now, and nothing once they are disabled. Sign-ins
are kept in memory for ten minutes, and one approved or denied at least 30
seconds more, for the CLI's next poll; a master restart ends them.

| Method and path                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Who                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `POST /api/v2/cli/login`                   | Starts a sign-in: `{ client }`, the CLI's `<user>@<hostname>`, 1 to 109 characters (else 400). At most 10 a minute per client address (an IPv6 address's /64), else 429. At most 1000 sign-ins are kept: past that, a start drops the oldest denied one, else the oldest pending one; an approved one, whose key is made but not yet handed over, only when all 1000 are approved. Through a host, 409 while neither the host's nor the master's origin is set: there is no page to name. | none                                  |
| `POST /api/v2/cli/login/token`             | Polls: `{ deviceCode }`. 200 `{ token, key: { id, name, role }, account }` once, after the approval (`account` is the approver's username, else name); else 400 with an `error` below.                                                                                                                                                                                                                                                                                                    | none                                  |
| `GET /api/v2/cli/login/:userCode`          | `{ client, address, createdAt, expiresAt, canApprove }`. 404 once the sign-in is no longer waiting (approved, denied or expired), or for an unknown code.                                                                                                                                                                                                                                                                                                                                 | a signed-in person, not a key         |
| `POST /api/v2/cli/login/:userCode/approve` | Makes the key: `{ approved: true, key: { id, name, role } }`. 404 for an expired or used code.                                                                                                                                                                                                                                                                                                                                                                                            | a signed-in person with `keys.create` |
| `POST /api/v2/cli/login/:userCode/deny`    | Ends the sign-in: `{ denied: true }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | a signed-in person                    |

The start answers:

```ts
import type { CliLoginStart } from "@mason/api";

export const started: CliLoginStart = {
  deviceCode: "3q2-7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  userCode: "WDJB-MJHT",
  verificationUri: "https://builds.example.test/cli/login",
  verificationUriComplete:
    "https://builds.example.test/cli/login?code=WDJB-MJHT",
  expiresIn: 600,
  interval: 5,
};
```

- `deviceCode` is 32 random bytes in base64url; `userCode` is `XXXX-XXXX`
  from an alphabet with no 0, O, 1 or I.
- `verificationUri` is `<origin>/cli/login`: for a sign-in started through
  the host, the `host` setting's origin; otherwise, and through a host whose
  `host` setting is unset, the `master` setting's, else the request's own.
- The poll's `error` is `authorization_pending` before the approval,
  `slow_down` when polled again within `interval` seconds (the CLI then adds
  5 seconds), `access_denied` once denied, and `expired_token` past ten
  minutes, after the token was handed over, or for an unknown code.
- The read, approve and deny are a person's: an API key is answered 401.
- Approve and deny pass a session's CSRF check: on the master a
  [browser session's](#browser-sessions), on a host a
  [host session's](#requests-through-the-host). The read needs none.
- A role without `keys.create` (a tester) may not approve: `canApprove` is
  `false`, and approve answers 403 `Your role (tester) cannot make API keys;
ask a developer or an administrator to approve this sign-in`, leaving the
  sign-in pending for someone who may. It may still deny.
- The approval is audited as `cli.login`, with the key's id, the client and
  the address as JSON; making the key is also audited as `key.create`.

### CLI versions

The `mason` CLI sends its version as `X-Mason-Cli-Version` on every request.
A node serves every CLI of its own major version, whatever the minor, and of
a newer one. It refuses only a CLI of an older major, and names the oldest it
accepts, `<major>.0.0`, as `cli.oldest` in [`GET /api/v2/node`](#node). A
change to this API or the test-devices API that breaks a released CLI of the
same major therefore needs a new major version.

On the master, the host and a worker, an `/api/` request other than
`GET /api/v2/node` with that header answers 426 when the version is of an
older major, or is not semver (or longer than 64 characters):

```json
{
  "error": "This mason CLI (1.9.0) speaks Mason 1; this master runs 2.2.1. Run `mason update`.",
  "oldest": "2.0.0",
  "version": "2.2.1"
}
```

A request without the header (a browser, curl, an older client) is not a
CLI's, and is unchanged. The host forwards the header with the request, so
the master's own rule also judges what the host passed.

**A call the node does not have.** The CLI may call a route that this node's
Mason does not have. The 404 then names both versions, which side to update,
and the node's version as `version`:

```json
{
  "error": "This master runs Mason 2.18.0 and has no GET /api/v2/example, which mason 2.11.1 asked for. Run `mason update`.",
  "version": "2.18.0"
}
```

For a CLI newer than the node, the last sentence is `Update this master.`
(`host`); with the same version there is none. A worker lacks most calls at
every version, so its last sentence is always `A worker serves only calls
about itself; ask a master or a host.` A refused WebSocket
upgrade has the sentence as its text. A request with no CLI version is
answered `{"error": "Not found"}`. The control socket answers an unknown
command with `Unknown control command "example": this master runs Mason
2.18.0; the client is mason 2.11.1`, and the device engine names both in its
own error ([test-devices](#test-devices)).

A node on Mason 2.17 or earlier names no version. The `mason` CLI and
`@edge.app/mason` add both to the message they report, reading the node's from
`GET /api/v2/node`: `Not found (https://mason.example:9300 runs Mason 2.13.2;
this mason CLI is 2.18.0)`. Through a host the master is the node that lacks the
call, so the host names its master's version: `Not found (this master runs Mason
2.13.2; mason is 2.18.0)`.

### Roles and permissions

Every account and key has one of four roles. Each role includes the ones
below it:

| Role        | In short                                                                                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin`     | Everything, including people, sign-in methods and the backup key.                                                                                                                                                                                                            |
| `manager`   | Configures Mason: projects, secrets, settings, nodes, keys, Apple, backups, groups.                                                                                                                                                                                          |
| `developer` | Reads projects and runs, requests, cancels, restarts and approves runs, makes keys up to its own role, and leases and drives the mesh's test devices (section 18).                                                                                                           |
| `tester`    | Sees its groups' published builds on the host, and reads them through the builds routes (section 14), and lists the mesh's test devices and their leases (section 18). Through the rest of this API it can read its own person record, change its own password and sign out. |

Routes check a permission with `allow(actor, '<permission>')`, which also
applies a key's scopes, or `allowRole`, which does not. The lowest role
each permission needs (`src/master/permissions.ts`):

| Permission          | Role      |     | Permission            | Role      |
| ------------------- | --------- | --- | --------------------- | --------- |
| `builds.read`       | tester    |     | `nodes.read`          | manager   |
| `devices.register`  | tester    |     | `nodes.change`        | manager   |
| `apps.read`         | developer |     | `keys.read`           | manager   |
| `projects.read`     | developer |     | `keys.revoke`         | manager   |
| `runs.read`         | developer |     | `apple.change`        | manager   |
| `runs.request`      | developer |     | `backups.run`         | manager   |
| `runs.approve`      | developer |     | `groups.read`         | manager   |
| `keys.create`       | developer |     | `groups.change`       | manager   |
| `projects.change`   | manager   |     | `people.read`         | manager   |
| `secrets.read`      | manager   |     | `people.change`       | admin     |
| `secrets.change`    | manager   |     | `signIn.change`       | admin     |
| `buildNumbers.seed` | manager   |     | `hosts.change`        | admin     |
| `settings.read`     | manager   |     | `backups.key`         | admin     |
| `settings.change`   | manager   |     | `testDevices.read`    | tester    |
|                     |           |     | `testDevices.lease`   | developer |
|                     |           |     | `testDevices.manage`  | manager   |
|                     |           |     | `testDevices.cloud`   | developer |
|                     |           |     | `testDevices.shell`   | admin     |
|                     |           |     | `testMachines.lease`  | manager   |
|                     |           |     | `testMachines.manage` | admin     |
|                     |           |     | `testStorage.use`     | manager   |
|                     |           |     | `testStorage.admin`   | admin     |

A key with a permission list (section 3) may use a permission only when
its role, its list and its creator's current role all allow it: the list
narrows the role and never widens it. A key with no list has its role's
permissions. The `testDevices.*`, `testMachines.*` and `testStorage.*`
permissions are about the cluster's devices, machines and test storage, not
a project, so a key's project and branch scopes do not restrict them. A refusal because of the list says
`This key's permission list does not include <permission>`.

`builds.read` is checked by the builds routes (section 14), on the master
and on the host, and by the catalog; `devices.register` is checked by the
host, for its own pages and for the master's (section 15, "Install apps and
Devices").

## 2. Session and accounts

What a node is, sign-in, and the people and groups that decide what each
person may do and which builds testers see. The master's sign-in routes
answer only on its own listener; the host answers the same session routes
for its own sign-ins.

### Node

**`GET /api/v2/node`**, on the master and on the host, needs no caller. It
tells the web app which node it runs on and what to show before anyone signs
in:

| Field           | Meaning                                                                                                                                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role`          | `master` or `host`.                                                                                                                                                                                                                                                               |
| `version`       | The Mason version the node runs.                                                                                                                                                                                                                                                  |
| `masterOrigin`  | The master's public origin (the `master` setting), when one is set. The host learns it from the master.                                                                                                                                                                           |
| `hostOrigin`    | The host's public origin (the `host` setting), when one is set.                                                                                                                                                                                                                   |
| `setupNeeded`   | `true` on a master with no account yet: first-run setup. Always `false` on a host.                                                                                                                                                                                                |
| `signIn`        | `password`: whether username and password sign-in is offered (`false` on a host that has never reached its master). `providers`: the enabled [sign-in methods](#sign-in-methods) offered here, as `{ id, name }` (on the master only once the `master` setting names its origin). |
| `state`         | `ok`; on a host, `waitingForMaster` before its first sync, and `maintenance` once it has not reached its master for longer than its offline grace window.                                                                                                                         |
| `testEndpoints` | Whether the node runs with `--test-endpoints`.                                                                                                                                                                                                                                    |
| `release`       | `{ repository, version }`: the GitHub repository and version of the release the node runs, when it comes from one.                                                                                                                                                                |
| `cli`           | `{ oldest }`: the oldest `mason` CLI the node accepts (see [CLI versions](#cli-versions)). A node before this field names none.                                                                                                                                                   |

The host answers it in every state, also while it waits for its master and
in maintenance, when its other pages answer 503.

```ts
import type { NodeInfo } from "@mason/api";

export const host: NodeInfo = {
  role: "host",
  version: "1.0.0",
  masterOrigin: "https://mason.example.test",
  hostOrigin: "https://builds.example.test",
  setupNeeded: false,
  signIn: { password: true, providers: [{ id: "google", name: "Google" }] },
  state: "ok",
  testEndpoints: false,
  release: { repository: "EdgeApp/mason", version: "1.0.0" },
  cli: { oldest: "1.0.0" },
};
```

### Session

| Method and path                   | What it does                                                              | Who                  |
| --------------------------------- | ------------------------------------------------------------------------- | -------------------- |
| `POST /api/v2/session/parameters` | The Argon2id parameters to hash the password of a username or email with. | anyone               |
| `POST /api/v2/session`            | Signs in and sets the session cookie.                                     | anyone               |
| `GET /api/v2/session`             | The signed-in session, from the cookie.                                   | a session            |
| `DELETE /api/v2/session`          | Signs out and clears the cookie.                                          | a session, with CSRF |

**`POST /api/v2/session/parameters`** takes `{ "identifier": "ada" }`: a
username (1–64 letters, digits, dots, dashes or underscores) or one of the
person's confirmed emails (anything with `@`, ignoring case). `username` is
still read when `identifier` is absent. It answers the parameters:

```json
{
  "algorithm": "argon2id",
  "version": 19,
  "memoryKiB": 32768,
  "iterations": 6,
  "parallelism": 4,
  "hashLength": 32,
  "salt": "4f1c9a0e7b2d4c6a8e0f1a2b3c4d5e6f"
}
```

An unknown username or email gets stable decoy parameters, so the answer
does not tell whether an account exists.

**`POST /api/v2/session`** takes `{ "identifier": "ada", "clientHash": "<64
lowercase hex>" }`, the 32-byte Argon2id hash of the password. A body with a
`password` field is refused (400). It answers
`{ "name", "role", "csrf" }` and sets the cookie; a wrong username, email
or password is 401, a locked account or address 429. Failures count against
the account whichever identifier named it.

**`GET /api/v2/session`** answers the signed-in person, or 401 `Not
signed in`. It reads the session cookie only: an API key is not a session
and gets 401 too.

| Field                       | Meaning                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `accountId`, `name`, `role` | Who is signed in.                                                                                                                    |
| `csrf`                      | The proof every other request from this session sends in `X-Mason-CSRF`.                                                             |
| `permissions`               | The [permissions](#roles-and-permissions) the person's role holds, in the table's order; the web app shows or hides actions by them. |
| `emails`                    | The person's email addresses in order, each `{ email, confirmed }`.                                                                  |

```ts
import type { SessionInfo } from "@mason/api";

export const tester: SessionInfo = {
  accountId: 12,
  name: "Tess Tester",
  role: "tester",
  csrf: "Q2xpZW50LXByb29mLW9mLXRoZS1zZXNzaW9uLTEyMzQ",
  permissions: ["builds.read", "devices.register"],
  emails: [{ email: "tess@example.com", confirmed: true }],
};
```

**`DELETE /api/v2/session`** ends the session and answers `null`.

### Session on the host

The host answers the same four routes itself, with its own cookie
`__Host-mason-session` (HttpOnly, Secure, SameSite=Lax), and never forwards
them:

- `POST /api/v2/session/parameters` and `POST /api/v2/session` take the same
  bodies as on the master. The host relays them to the master over its
  link, as its sign-in page's `/auth/password/parameters` and
  `/auth/password` do: the master checks the hash with its lockouts and
  answers whose account it is, and the host starts its own session for that
  account. `POST /api/v2/session` answers `{ "name", "role", "csrf" }`. Both
  must come from the host's own origin (`Origin`), else 403 `Untrusted
origin`. A wrong username, email or password is 401, a locked account or
  address 429 with `retryAt`, and without the master 503 `Password sign-in
needs the master; try again shortly`.
- `GET /api/v2/session` answers the same fields as on the master, from the
  host's cache, so it keeps answering while the master is away.
- `DELETE /api/v2/session` ends the host session and clears its cookie. It
  needs the session's CSRF token in `X-Mason-CSRF` (or a `csrf` field) and
  the host's own `Origin`, else 403.

Bodies are limited to 4 KB, and the routes to 120 requests a minute per
address. Before the host's first sync and in maintenance they answer 503
with the reason. The sign-in page's `/auth/password…` routes keep working
beside them.

### People

| Method and path                        | What it does                                                  | Permission                                                                     |
| -------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /api/v2/people`                   | Every person who is not removed.                              | `people.read`                                                                  |
| `POST /api/v2/people`                  | Adds a person. 201.                                           | `people.change`                                                                |
| `GET /api/v2/people/:id`               | One person.                                                   | `people.read`, or the person themselves                                        |
| `PUT /api/v2/people/:id`               | Changes a person.                                             | `people.change`; a person may change their own `name`, `emails` and `password` |
| `DELETE /api/v2/people/:id`            | Removes a person.                                             | `people.change`                                                                |
| `POST /api/v2/people/:id/invitation`   | Makes the person's invitation link and answers it, once. 201. | `people.change`                                                                |
| `DELETE /api/v2/people/:id/invitation` | Revokes the person's invitation link.                         | `people.change`                                                                |

A person:

```json
{
  "id": 7,
  "name": "Ada Lovelace",
  "username": "ada",
  "role": "manager",
  "disabled": false,
  "password": true,
  "emails": [
    { "email": "ada@example.test", "confirmed": true },
    { "email": "ada@users.example.test", "confirmed": true }
  ],
  "groups": [2],
  "permissionVersion": 4,
  "createdAt": 1793450000000,
  "invitation": { "expiresAt": 1794054800000 }
}
```

`password` says whether the account can sign in to the master with a
password. `emails` are the person's email addresses, in order. An address
carries no sign-in method: any enabled method that verifies a confirmed
address signs its person in. `invitation` is there while the person has an
unused, unexpired invitation link.

The body of `POST` and `PUT` takes these fields, all optional for `PUT`:

| Field           | Type                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | text, up to 120 characters                                                                                                                                        |
| `username`      | 1–64 letters, digits, dots, dashes or underscores; unique, ignoring case (a person may change only its case)                                                      |
| `role`          | `admin`, `manager`, `developer` or `tester` (default `tester`)                                                                                                    |
| `disabled`      | boolean                                                                                                                                                           |
| `emails`        | a list of up to 10 email addresses, each up to 320 characters, lower-cased and without repeats; it replaces the person's list. No address may be another person's |
| `confirmEmails` | addresses the person already has, to confirm                                                                                                                      |
| `password`      | `{ "clientHash": "<64 hex>", "clientParameters": { … } }`, with parameters of at least 32 MiB, 6 iterations and 4 lanes                                           |

An address already on the person keeps whether it is confirmed; one an
administrator adds is confirmed. The old `email` and `addresses` fields are
refused (400). An address a person adds to their own record is
unconfirmed: it signs nobody in until an administrator confirms it
(`confirmEmails`), and an administrator who gives that address to someone
else takes it over. A verified email from an open-admission sign-in takes
it over too. `POST` needs `name` or `username`, and a username or at least
one email; `"username": null` clears a username, which is refused when the
person would be left with neither, or with no confirmed email and no
username after having one. A person may not remove their own last
confirmed email while they have no username. Setting a password is audited as `person.password` besides
`person.create` or `person.update`; only `people.change` (administrators)
may set another person's, and the People page does it with a client hash
the browser makes from a password typed twice, as the sign-in page hashes
one. Mason never sees the password, so its length and character rules are
checked in the browser; the master holds the hash's costs to the minimums
above. `POST` also takes `"invite": true`, which makes the person's
invitation link at once and adds `"invitation": { "url", "expiresAt" }` to
the answer. A `PUT` that changes the role, disables or enables, sets a
password, or takes away an address of someone other than the caller bumps
the person's permission version, which ends their sessions; a change of
name, username or a person's own emails keeps them. Each address added or removed is audited as
`person.email.add` or `person.email.remove`, with the person's id and the
address. A raw `password` string is refused (400). 404 for an unknown
person; 409 when the username or an address is taken, or when the change
would disable, demote or remove the last enabled admin.

`DELETE` disables the account, removes its username, password, emails
and group memberships, and revokes every key it created. The record stays for
the audit history. It answers `null`.

#### Invitation links

Mason sends no email. An invitation link lets a person choose a password
(and a username, if they have none) without one: an administrator makes it
and copies it to them.

**`POST /api/v2/people/:id/invitation`** takes `{ "days": 7 }` (1–30,
default 7) and answers `{ "url", "expiresAt" }`. The URL is
`<origin>/auth/invite#<token>`: the host's origin when the `host` setting
has one, else the master's (`master` setting), else the address the request
reached the master at. The token, 32 random bytes, is the fragment, which
browsers never send to a server; the master keeps only its SHA-256 and
cannot show it again. A new link replaces the person's earlier one. A
disabled person cannot be invited (409), and `POST /api/v2/people` with
both `"invite": true` and `"disabled": true` is refused (400) without
adding anyone. It is audited as `person.invite`.

**`DELETE /api/v2/people/:id/invitation`** revokes the link
(`person.invite.revoke`) and answers `null`, also when there was none.
Disabling or removing the person revokes it too, and so does setting
their password, by an administrator or themselves (audited as
`person.invite.revoke`).

The link opens a page on the host or the master (`GET /auth/invite`) whose
script reads the token from the fragment and makes two requests, which
must come from that origin's own page (`Origin`) and are limited with the
other `/auth` pages:

- `POST /auth/invite/lookup` `{ "token" }` answers `{ "name", "username"?,
"usernameRequired" }` (`false` when the person has a username or a
  confirmed email to sign in with)
  for a live link, or 404 `This invitation link is not valid or has
expired` (400 on the host).
- `POST /auth/invite` `{ "token", "username", "clientHash",
"clientParameters" }` sets the password from a client hash made as for
  `password` above (a raw `password` is refused) and the username, which a
  person who has one keeps (409 when it is taken) and a person with a
  confirmed email may leave empty. The link is used up, the
  permission version bumped, and the browser signed in (`{ "signedIn": true
}` with the session cookie). It is audited as `person.invite.accept` by
  the person. On the host, the master does this over the host's link and
  the host signs the person in once its cache has the change.

### Groups

A group is a named set of app IDs and the people in it; testers see the
published builds of their groups' apps.

| Method and path             | What it does                                     | Permission      |
| --------------------------- | ------------------------------------------------ | --------------- |
| `GET /api/v2/groups`        | Every group, by name.                            | `groups.read`   |
| `GET /api/v2/groups/:id`    | One group.                                       | `groups.read`   |
| `POST /api/v2/groups`       | Adds a group. 201.                               | `groups.change` |
| `PUT /api/v2/groups/:id`    | Renames a group or replaces its apps or members. | `groups.change` |
| `DELETE /api/v2/groups/:id` | Removes a group.                                 | `groups.change` |

The body takes `name` (up to 120 characters, unique; required for `POST`),
`apps` (app row IDs, as `apps[].id` in a project shows them) and `members`
(person IDs). A group answers as:

```json
{
  "id": 2,
  "name": "QA",
  "apps": [{ "id": 3, "slug": "app.example.one" }],
  "members": [7, 9],
  "createdAt": 1793450000000
}
```

Adding or removing a member bumps that person's permission version. 404 for
an unknown group; 409 for a name in use; 400 for an unknown app or person.

## 3. API keys

| Method and path                | What it does                                             | Permission    |
| ------------------------------ | -------------------------------------------------------- | ------------- |
| `GET /api/v2/keys`             | The newest 1000 keys, without tokens.                    | `keys.read`   |
| `POST /api/v2/keys`            | Creates a key and answers its token once. 201.           | `keys.create` |
| `GET /api/v2/keys/permissions` | What each role's key may be given by the caller (below). | `keys.create` |
| `DELETE /api/v2/keys/:id`      | Revokes a key.                                           | `keys.revoke` |

`POST /api/v2/keys` takes:

| Field         | Type                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------- |
| `role`        | required: `admin`, `manager`, `developer` or `tester`, no higher than the caller's          |
| `name`        | text, up to 120 characters (default `<role> key <id prefix>`)                               |
| `projects`    | project slugs, each up to 160 characters                                                    |
| `branches`    | branch patterns, each up to 200 characters                                                  |
| `expiresAt`   | a time in the future                                                                        |
| `permissions` | a permission list: permission names, at least one (leave it out for the role's permissions) |

```json
{
  "id": "3f9a1c7e5b2d4f60a8c1e3b5d7f90a2c",
  "name": "CI for phones",
  "role": "developer",
  "projects": ["phones"],
  "branches": ["release/*"],
  "createdAt": 1793450000000,
  "revoked": false,
  "format": "v1",
  "token": "mason_v1_3f9a1c7e5b2d4f60a8c1e3b5d7f90a2c.<secret>"
}
```

`GET` answers the same objects without `token`, with `expiresAt` when one is
set and `permissions` when the key has a list. `format` is `builder` for
imported builder keys. 403 when the role or scopes would be wider than the
caller's; 400 for an expiry in the past.

**Permission lists.** A key made with `permissions` may use only the
permissions its role, the list and its creator's current role all allow
(section 1). The list is stored without duplicates, in the order of the
permission table. It narrows and never widens:

- 400 `Unknown permission <name>` for a name Mason does not know.
- 400 for an empty list:
  `A permission list needs at least one permission; leave it out for the role's permissions`.
- 403 `The <role> role cannot use <name>` for a permission the key's role
  does not hold.
- 403 `A key cannot have permissions its creator does not have` for one the
  caller does not hold (its own list counts, when it is a key with one).
- 403 `A key with a permission list can only make keys with a list`: a key
  with a list that makes a key must give it a list too.

`GET /api/v2/keys/permissions` answers what the caller may give a new key:
each role's permissions, cut to the caller's own, and the groups the key
form shows them in:

```json
{
  "roles": {
    "tester": ["builds.read", "devices.register", "testDevices.read"],
    "developer": ["builds.read", "…", "testDevices.lease"],
    "manager": ["…"],
    "admin": ["…"]
  },
  "areas": [
    {
      "area": "builds",
      "label": "Builds and apps",
      "names": ["builds.read", "devices.register", "apps.read"]
    },
    {
      "area": "testDevices",
      "label": "Test devices",
      "names": ["testDevices.read", "…"]
    }
  ]
}
```

A host on an earlier release does not know keys with a permission list; use
them against the master or an upgraded host.

`DELETE` answers `null`, 404 for an unknown key, and 403 for a key whose
role is higher than the caller's.

## 4. Runs

A run is one execution of one workflow of a project at one pinned commit.
These routes list, request, follow and act on runs. Every route that names a
run checks the permission against the run's project and branch, so a scoped
key reaches only the runs it covers; an unknown run is 404.

Refusals a request can meet (no branch rule allows the branch, a bad
parameter or commit, an unknown project, a full queue, an approval that is
not waiting) answer 400.

### A run

`GET /api/v2/runs`, `GET /api/v2/runs/:id` and the run actions answer runs
in this shape:

```json
{
  "id": "5f0c2b9e-8d1a-4c3e-9a57-2f6d1e0b7c44",
  "app": "phones",
  "project": "phones",
  "workflow": "build",
  "number": 412,
  "branch": "feature/login",
  "status": "running",
  "trigger": "request",
  "created": 1793450000000,
  "started": 1793450004000,
  "commit_sha": "9c1e5a7f3b2d4e6f8a0b1c2d3e4f5a6b7c8d9e0f",
  "automatic": 0,
  "cancel": 0,
  "quarantine": 0,
  "params": { "seat": "1" },
  "stages": [
    {
      "name": "build-ios",
      "kind": "stage",
      "status": "running",
      "display": "running",
      "attempt": 1,
      "worker": "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
      "workerName": "mac-mini-2",
      "started": 1793450031000,
      "reused": false,
      "steps": [
        {
          "id": 3,
          "attempt": 1,
          "kind": "sh",
          "title": "npx react-native bundle",
          "status": "succeeded",
          "ms": 48211
        }
      ]
    }
  ],
  "artifacts": [],
  "tests": []
}
```

- `status` is `queued`, `running`, `succeeded`, `unstable`, `failed`,
  `cancelled`, `timed_out` or `interrupted`.
- `trigger` is `push`, `request`, `schedule`, `after`, `deviceRegistered` or
  `restart`.
- `actor` is who requested the run, as a label: `account:<id>`,
  `host:<account id>`, `key <first 6 characters of its id>`,
  `local operator`, or the trigger's own name (`poller`). `requestedBy` names
  them as the pages do: an account by its name, a key by its maker, its name
  and those six characters, `Paul Puey · key "TeamStation CI" (830f19)`.
- `app` is the project, as it has always been (or the app ID a v1
  `POST /api/jobs` named it by). `appId` is the app ID the run was requested
  for (`POST /api/v2/runs`'s `appId`, kept by a restart); a run without one
  leaves it out, and the Masonfile decides what it builds. The v1 job routes
  (`/api/jobs`, `/api/queue`) never carry `appId`.
- A run may also have `finished`, `requested_commit`, `exit_code`, `result`,
  `description`, `reason` (why it ended), `appId`, and, for a restart,
  `restartOf` and `restartFrom`.
- Each stage has `kind` (`setup`, `stage`, `approval` or `script`), a
  `status` (the run statuses plus `preparing`, `awaiting_approval` and
  `skipped`) and `display`, the status as the dashboard writes it. It may
  have `finished`, `reason`, `output` (the value the stage returned),
  `group`, and `approval` with the stage's approval settings and, once
  decided, its `decision`.
- `artifacts` lists saved artifacts (`stage`, `name`, `kind`, `size`,
  `digest`, `visibleTo`, `entry`, `created`) and `tests` the test summaries
  stages reported.

### GET /api/v2/runs

Runs, newest first.

- Permission: `runs.read` (role only); the list is then filtered to what a
  key's scopes cover.
- Query: `project` (slug), `workflow`, `branch`, `status`, and `limit`
  (1–500, default 50). The scope filter applies after the limit.
- Answers a list of runs.

### POST /api/v2/runs

Requests a run of any workflow on a branch or commit.

- Permission: `runs.request`, for the project and branch. Host sessions may
  make it.
- Body:

  | Field      | Type                                                                                                     |
  | ---------- | -------------------------------------------------------------------------------------------------------- |
  | `project`  | a project slug, or an app ID the project owns (`app` is accepted as well)                                |
  | `branch`   | a branch name, up to 200 characters (default: the project's default branch); a branch rule must allow it |
  | `workflow` | a workflow name (default `build`)                                                                        |
  | `params`   | an object of the workflow's parameters                                                                   |
  | `commit`   | a 40-hex commit to pin instead of the branch head                                                        |
  | `appId`    | an app ID the project lists, which the Masonfile reads as `m.app` (default: none; the Masonfile decides) |

  ```json
  {
    "project": "phones",
    "branch": "feature/login",
    "workflow": "build",
    "params": { "seat": "1" },
    "appId": "com.example.phones"
  }
  ```

- `appId` is not called `app`, which names the project. The run carries it
  to setup (`m.app`) and every stage (`ctx.run.app`). A run whose workflow
  publishes or numbers some app ID, but not this one, fails at setup with
  "`<workflow>` on `<branch>` does not build `<appId>`"; a workflow that
  publishes and numbers none (a release, a script, a deploy) runs with any.
  See [the Masonfile's `m.app`](masonfile.md#the-runs-app-id).

- The master pins the branch head (or `commit`) at once. When that commit's
  graph for the workflow is already known, `params` is checked against the
  workflow's parameters before anything runs; otherwise setup checks it.
- Answers 202 with the run. 400 for an unknown or disabled project, a branch
  no rule allows, an invalid commit, a commit or branch the master cannot
  fetch, bad parameters, an `appId` the project does not list
  (`<appId> is not an app ID of <project>`), or a queue of 100 queued and
  running runs.

### GET /api/v2/runs/:id

One run. Permission: `runs.read`. Answers the run. With `?include=` it
answers the run page's shape instead, on the master and on the host (see
[A run page](#a-run-page)).

### POST /api/v2/runs/:id/cancel

Cancels a run that has not finished. Its post stages (`aborted`, `always`)
still run.

- Permission: `runs.request`. Host sessions may make it.
- Answers `{ "cancelled": true }`, or `{ "cancelled": false }` when the run
  has already finished.

### POST /api/v2/runs/:id/restart

Starts a new run from a finished one: it reuses every stage that does not
depend on the named stage, and runs that stage and its dependents again.

- Permission: `runs.request`. Host sessions may make it.
- Body: `{ "stage": "build-ios" }`.
- Answers 201 with the new run. 400 when the run has not finished, has no
  such stage, its graph is no longer kept, or the stashes of the stages it
  would reuse have expired.

### POST /api/v2/runs/:id/approve

Decides a waiting approval.

- Permission: `runs.approve`, and one of the approval's `roles` (default
  `admin` and `manager`; an admin may always decide). Host sessions may make
  it.
- Body: `{ "stage": "<approval name>", "approve": true, "params": { … } }`.
  `approve` defaults to `true`; `false` rejects the approval and cancels the
  run. `params` is checked against the approval's parameters.
- Answers the run. 400 when no approval is waiting there; 403 when the
  caller's role may not decide it.

### GET /api/v2/runs/:id/logs

A run's log as a download.

- Permission: `runs.read`. Host sessions may read it.
- Query: `stage` for one stage's log, `step` (a step `id`, with `stage`) for
  one step's lines, and `plain=1` to strip terminal escape sequences.
  Without `stage` it is the whole run's log.
- Answers `text/plain` with
  `Content-Disposition: attachment; filename="run-<id>[-<stage>][.ansi].log"`
  (`.ansi` unless `plain=1`). A stage with no log yet answers an empty body.
  404 for an unknown run or step.

### Live updates

`GET /live` upgrades to a WebSocket that sends a run's status, stages, steps
and log, and the queue, as the master records them. The master and every
host serve it on their web port; a host relays it over its link to the
master, which checks every subscription.

- Authentication: a session cookie from a page of the same node (the
  `Origin` must be that node's own), or `Authorization: Bearer <key>` from a
  script, which may send no `Origin` but never a foreign one. Anything else
  is refused before the upgrade: 401 without a credential, 403 for a
  foreign origin or a key whose owner is disabled, 429 past 16 sockets for
  one viewer, 503 on a host while the master is unreachable.
- Messages are JSON, one per frame. A page sends:

  | Message                                                                                                                           | Meaning                                                                                                                                                                                                                                                                                                                                                      |
  | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `{ "subscribe": "run", "run": id, "stage"?: name, "after"?: offset, "tail"?: true, "log"?: false, "follow"?: true, "key"?: key }` | the run's `run`, `stages` and `steps` events, and the stage's log from byte `after`, or from its last megabyte with `tail`, or not at all with `log: false`. Without `stage` it follows the running stage, sending the last megabyte of its log from a line's start and switching when the next stage starts; `follow` keeps following after naming a stage. |
  | `{ "subscribe": "status", "run": id }`                                                                                            | the run's `run` events only                                                                                                                                                                                                                                                                                                                                  |
  | `{ "subscribe": "status" }`                                                                                                       | the shell's `status` events: what [`GET /api/v2/status`](#status-notifications-and-search) answers, whenever it changes. The master checks it on every change of a run and every two seconds; a host answers it itself, with its link to the master, and never sends it on. Every role may subscribe.                                                        |
  | `{ "subscribe": "queue" }`                                                                                                        | `queue` events: the queue panel's running and queued stages, of the runs a key's scopes cover                                                                                                                                                                                                                                                                |
  | `{ "unsubscribe": key }`                                                                                                          | stop one subscription                                                                                                                                                                                                                                                                                                                                        |

  `key` names the subscription in the frames that answer it; it defaults to
  `run:<id>`, `status:<id>`, `status` or `queue`. Each subscription is checked as the
  matching HTTP read (`runs.read` on the run's project and branch). A page
  holds 200 subscriptions at most and may send 50 messages at once and 20 a
  second after that.

- The node sends `{ "key", "event", "data" }`:

  | Event    | Data                                                                                                                                                                                                                                                                                                                                                                 |
  | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `run`    | `{ "id", "number", "workflow", "branch", "status", "created", "started"?, "finished"?, "description"?, "reason"? }`                                                                                                                                                                                                                                                  |
  | `stages` | `[{ "name", "kind", "status", "attempt", "node"?, "started"?, "finished"?, "reason"?, "disconnected"? }]`: `@setup` first, once the run has one, with its status, node, times and `reason` (why it waits for a node), then the stages; `reason` is why a queued stage waits (a pool starting a machine, its locks, its Apple signing) or why a stage ended as it did |
  | `steps`  | `{ "stage", "steps": [{ "id", "kind", "title", "status", "ms", "parent" }] }`                                                                                                                                                                                                                                                                                        |
  | `log`    | `{ "stage", "offset", "first", "text", "partial"? }`: `offset` is the byte the text ends at and `first` the number of its first line. A line longer than 256 KB comes in pieces marked `partial`, the last unmarked. A running stage's unfinished last line waits for its end.                                                                                       |
  | `queue`  | `[{ "job", "project", "workflow", "number", "branch", "stage", "status", "elapsed"?, "progress"? }]`                                                                                                                                                                                                                                                                 |
  | `status` | the shell's status (`StatusInfo`), as `GET /api/v2/status` answers it                                                                                                                                                                                                                                                                                                |
  | `end`    | the run has finished and its log has been sent                                                                                                                                                                                                                                                                                                                       |
  | `gone`   | the run does not exist                                                                                                                                                                                                                                                                                                                                               |
  | `error`  | `{ "error" }`, for a bad message or a refused subscription                                                                                                                                                                                                                                                                                                           |

  An event is sent only when its data changed. To resume after a dropped
  socket, subscribe again with `after` set to the last `offset` received:
  every later line comes once, with none lost.

- The node pings every 25 seconds and closes a client that misses two. Close
  codes: 1008 when the session or key may no longer watch (final); 1012 when
  the node restarts or a host loses its link to the master (reconnect and
  resume); 4000 when a host's master is too old to serve live updates
  (final). A host older than its master has no `/live`: its upgrade fails,
  and its pages show no live updates until it is upgraded.
- Log text goes a megabyte per turn and waits while a page has a megabyte
  unread, so a page that stops reading for long (16 MB) is dropped.

## 5. Projects

A project is one repository: its app IDs, branch rules, secrets and
settings. Errors: 404 for an unknown project, 409 for a conflict.

### A project

`GET /api/v2/projects/:slug` and the routes that change a project answer:

```json
{
  "id": 1,
  "slug": "phones",
  "name": "Phones",
  "repository": "https://github.com/example/phones.git",
  "format": "pipeline",
  "timeoutSeconds": 14400,
  "enabled": true,
  "position": 0,
  "defaultBranch": "master",
  "script": {},
  "repositories": [],
  "tagPushes": false,
  "signingLabel": "apple-signing",
  "webhookSecret": { "set": true },
  "apps": [
    {
      "id": 3,
      "bundleId": "app.example.one",
      "name": "Example One",
      "platforms": ["android", "ios"],
      "apple": { "team": "ABCDE12345", "bundleIds": ["app.example.one"] }
    }
  ],
  "rules": [
    { "pattern": "master", "mode": "automatic" },
    { "pattern": "*", "mode": "request" }
  ],
  "secrets": [
    {
      "id": 12,
      "name": "SENTRY_TOKEN",
      "kind": "value",
      "configs": [],
      "text": true,
      "masked": true,
      "bytes": 40,
      "updatedAt": 1793450000000
    }
  ]
}
```

`entrypoint` appears when set. `secrets` never holds contents.

### Project routes

| Method and path                                | What it does                                                  | Permission        |
| ---------------------------------------------- | ------------------------------------------------------------- | ----------------- |
| `GET /api/v2/projects`                         | Every project, in position order, filtered to a key's scopes. | `projects.read`   |
| `GET /api/v2/projects/:slug`                   | One project.                                                  | `projects.read`   |
| `PUT /api/v2/projects/:slug`                   | Creates a project (201) or changes the fields given (200).    | `projects.change` |
| `DELETE /api/v2/projects/:slug`                | Deletes a project and its runs.                               | `projects.change` |
| `POST /api/v2/projects/:slug/apps`             | Gives the project an app ID. 201.                             | `projects.change` |
| `DELETE /api/v2/projects/:slug/apps/:bundleId` | Releases an app ID from the project.                          | `projects.change` |
| `PUT /api/v2/projects/:slug/rules`             | Replaces the branch rules.                                    | `projects.change` |
| `GET /api/v2/projects/:slug/branches`          | The branches a run may be requested on, built ones first.     | `projects.read`   |

**`PUT /api/v2/projects/:slug`.** The slug is letters, digits, dots, dashes
and underscores, up to 160 characters. Every field is optional, but a new
project needs `repository`:

| Field            | Type                                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `name`           | text, up to 120 characters (default: the slug)                                                                             |
| `repository`     | a GitHub repository, `https://github.com/<owner>/<repo>` or `git@github.com:<owner>/<repo>`, stored lower case with `.git` |
| `format`         | `pipeline` (default) or `script`                                                                                           |
| `entrypoint`     | a relative path to the Masonfile; `null` clears it (then `Masonfile.ts`)                                                   |
| `timeoutSeconds` | 1–86400 (default 14400)                                                                                                    |
| `enabled`        | boolean (default `true`)                                                                                                   |
| `position`       | integer (default 0)                                                                                                        |
| `defaultBranch`  | a branch name (default `master`)                                                                                           |
| `webhookSecret`  | 16–256 characters, `{ "keep": true }` to keep the stored one, or `null` to clear it                                        |
| `script`         | for script projects: `{ "workspace", "platforms", "on" }`                                                                  |
| `repositories`   | up to 20 more GitHub repositories its stages may fetch                                                                     |
| `tagPushes`      | boolean: whether `ctx.git.tag` may push tags                                                                               |
| `signingLabel`   | a node label signing stages require, or `null`                                                                             |

```json
{
  "name": "Phones",
  "repository": "https://github.com/example/phones",
  "defaultBranch": "master"
}
```

**`DELETE /api/v2/projects/:slug`** answers `null`; 409 while the project
has queued or running runs.

**`POST /api/v2/projects/:slug/apps`** creates the app ID if it is new and
an enabled channel for each platform, and disables the app's other
platforms. It answers the app.

| Field       | Type                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundleId`  | required, up to 160 characters                                                                                                                                      |
| `name`      | required, up to 120 characters                                                                                                                                      |
| `platforms` | required: one or more of `ios`, `android`, `macos`, `windows`, `tvos`, each once                                                                                    |
| `apple`     | `{ "team": "<10 capitals and digits>", "bundleIds": [...] }`: the Apple team and every bundle ID it signs, the app ID or its extensions (default: the app ID alone) |

409 when the app ID belongs to another project.

**`DELETE /api/v2/projects/:slug/apps/:bundleId`** answers `null`. The app
and its builds stay. 404 when the project does not own it.

**`PUT /api/v2/projects/:slug/rules`** takes a list of up to 100
`{ "pattern", "mode" }`: `pattern` is a branch glob up to 200 characters
with no spaces or `~^:?[\`, and `mode` is `automatic` or `request`. The
first match decides. `*` matches within one path segment and `**` across,
so a rule for every branch, leaving the Masonfile's push triggers to narrow
it, is `**` → automatic; `*` misses branches like `paul/x`. It answers the
project.

**`GET /api/v2/projects/:slug/branches?app=<bundleId>&workflow=<name>`**
lists the branches the Request run sheet suggests. It reads the branches
from the master's mirror of the repository as they stand and does not wait
on GitHub: when the mirror's last fetch (a run's own fetch included) is over
a minute old, the read starts one refresh in the background, with 20
seconds to fetch, that reads made meanwhile share. A repository with no
mirror yet is cloned first: a read waits up to 20 seconds for the clone,
which runs on past that, and later reads find the mirror it made. A caller
without `runs.request` gets an empty list and starts no fetch.

It keeps only the branches some branch rule of the project allows and that
the caller may request: a caller without `runs.request` gets none, and a key
scoped to branches gets those its scopes cover. `app` is one of the
project's app IDs; without it (the Masonfile decides) every branch is
`other`, `excluded` is empty and `mapAt` is absent. `workflow` names the
workflow to request, `build` by default. Each branch has `name`, `at` (its
head's committer date, in seconds) and `group`:

- `built`: a run of the project published that app ID on it, or was
  requested for it and its workflow builds it.
- `other`: the workflow's branch map found that it builds the app ID, or
  there is no map yet.
- `unchecked`: the map has no word on it (the branch is newer than the map,
  or the probe ran out of time before it).

The groups come in that order, each newest first. A branch the map checked
and found not to build the app ID is left out of `branches`, even one built
through another workflow, since a request for it would fail the setup check
(see [the run's app ID](masonfile.md#the-runs-app-id)); it is named in
`excluded`, newest first. `mapAt` is when the map was recorded (ms since the
epoch); it is absent while the workflow has none. `branches` and `excluded`
hold at most 2,000 entries each; `more` says one was cut.

**The branch map.** The master never runs Masonfile code, so the worker that
runs a setup also evaluates the Masonfile's `setup` once per branch the
project's rules allow (the mirror's newest 500), as a request with no app ID
and default parameters, and for a branch whose `setup` read `m.app`, once
more per app ID. Each branch builds the app IDs the workflow then lists in a
stage's `publishes` or `buildNumbers`, or every app ID where it lists none.
Only two runs carry this probe: a run
on the project's default branch whose commit the workflow's map is not from
(so once per default-branch commit), and a workflow's first run, on any
branch. A workflow that lists no app ID makes no map; while its last setup
on a branch listed none, its runs there carry no probe. The probe has 20 seconds, within the setup's own timeout, and starts
an evaluation only while more time is left than the longest one so far took
(the run's own `setup` included); the
branches it did not reach are unchecked, a branch whose `setup` throws is
left unchecked, and a probe that fails never fails its setup. The master
keeps one map per project and workflow: a default-branch run's map replaces
it, another run's is kept only while there is none. The map reflects the
Masonfile at that run's commit: a branch whose own Masonfile differs is
judged by it, and its own run's setup check has the final word. Opening the
list never refreshes it.

```ts
import type { ProjectBranches } from "@mason/api";

export const branches: ProjectBranches = {
  branches: [
    { name: "feature/alpha", at: 1797400000, group: "built" },
    { name: "master", at: 1797300000, group: "built" },
    { name: "release", at: 1797350000, group: "other" },
    { name: "feature/gamma", at: 1797500000, group: "unchecked" },
  ],
  excluded: ["develop"],
  mapAt: 1797450000000,
  more: false,
};
```

404 for an unknown project, or an `app` the project does not own; 503 when
the repository has no mirror yet and its first clone fails or is still
running after the read's 20 seconds. A host forwards
the route to the master, a signed-in person's read included, and fails it
while the master is unreachable.

### Add-project wizard and Masonfile

The dashboard's add-project wizard uses these routes. Each checks its
permission and that a key's scopes cover the project it names; `check` names
no project yet, so a key scoped to projects cannot use it.

| Method and path                            | What it does                                       | Permission        |
| ------------------------------------------ | -------------------------------------------------- | ----------------- |
| `POST /api/v2/projects/check`              | Checks the master can read a repository.           | `projects.change` |
| `POST /api/v2/projects/:slug/discover`     | Starts a discovery run on the default branch. 202. | `projects.change` |
| `GET /api/v2/projects/:slug/discover`      | The latest discovery run and what it found.        | `projects.change` |
| `POST /api/v2/projects/:slug/wizard/apps`  | Adds app IDs the Masonfile declares.               | `projects.change` |
| `POST /api/v2/projects/:slug/wizard/rules` | Sets the branch rules from lines of text.          | `projects.change` |
| `POST /api/v2/projects/:slug/webhook`      | Creates the GitHub push webhook.                   | `projects.change` |
| `GET /api/v2/projects/:slug/masonfile`     | The project's Masonfile at a commit.               | `projects.read`   |

- **`check`** takes `{ "repository": "https://github.com/example/phones" }`
  and answers `{ "repository", "slug", "defaultBranch" }`, the slug derived
  from the repository's name. 400 when it is not a GitHub repository or the
  master cannot reach it.
- **`POST …/discover`** answers `{ "run": "<run id>" }`. The run is on the
  project's default branch, so a key scoped to branches must cover it
  (403). **`GET …/discover`** answers `null` before any discovery, else
  `{ "run", "status", "reason" }` and, once the Masonfile is read, `apps` (each
  `{ "bundleId", "platforms", "bundleIds" }`) and `triggers` by workflow.
- **`wizard/apps`** takes `{ "apps": "app.example.one,app.example.two",
"team": "ABCDE12345" }`: a comma-separated list of app IDs the discovery
  found, and an optional Apple team for those built for iOS, macOS or tvOS. It
  answers the project. 400 for an app ID the Masonfile does not declare.
- **`wizard/rules`** takes `{ "rules": "master automatic\n*" }`: one rule
  per line, a pattern and an optional mode (default `request`). It answers
  the project.
- **`webhook`** makes a webhook secret if the project has none, and asks
  GitHub for a push webhook to
  `<host origin>/api/webhooks/github/<slug>`. It answers
  `{ "created": true, "url": "…" }`; `created` is `false` when the GitHub
  connection is an SSH key, which cannot make webhooks. 400 when the `host`
  setting has no origin or GitHub refuses.
- A project's Masonfile at a commit is
  [`GET /api/v2/projects/:slug/masonfile`](#project-pages), with the
  project pages' reads.

## 6. Secrets

A project's secrets are named variants, each a value or a file, each limited
to build configs (empty `configs` is the default variant for all configs).
Contents are never in lists; every fetch of contents is audited as viewed,
and every change is pushed in an encrypted backup before it is saved, so
changing secrets needs backups configured.

Every route checks its permission against the project, and records a refusal
in the project's secret audit when the project exists.

| Method and path                                  | What it does                                                                  | Permission       |
| ------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------- |
| `GET /api/v2/projects/:slug/secrets`             | The variants, without contents.                                               | `projects.read`  |
| `GET /api/v2/projects/:slug/secrets/backups`     | `{ "backupsConfigured" }`: secrets are kept only once backups are configured. | `projects.read`  |
| `GET /api/v2/projects/:slug/secrets/audit`       | The latest audit entries.                                                     | `secrets.read`   |
| `GET /api/v2/projects/:slug/secrets/:id`         | One variant's contents.                                                       | `secrets.read`   |
| `POST /api/v2/projects/:slug/secrets`            | Adds a variant. 201.                                                          | `secrets.change` |
| `PUT /api/v2/projects/:slug/secrets/:id`         | A new value, or new text for a text file.                                     | `secrets.change` |
| `PUT /api/v2/projects/:slug/secrets/:id/file`    | New bytes for a file.                                                         | `secrets.change` |
| `PUT /api/v2/projects/:slug/secrets/:id/configs` | New build configs.                                                            | `secrets.change` |
| `DELETE /api/v2/projects/:slug/secrets/:id`      | Deletes a variant.                                                            | `secrets.change` |

The body limit is 8 MB, enough for the largest file (5 MiB) in base64.
Through the host the limit is 512 KB, a file of about 380 KiB.

Errors (the secrets routes' own mapping): 404 for an unknown project or
variant; 409 `Configure backups before changing secrets`; 502 when the
backup carrying the change could not be pushed (nothing is saved); 500 when
the change failed on the backup's copy, or was pushed but the live database
could not take it; 400 for a body that fails its checks.

### A variant

```json
{
  "id": 14,
  "name": "release.keystore",
  "kind": "file",
  "configs": ["release"],
  "text": false,
  "masked": true,
  "bytes": 2702,
  "updatedAt": 1793450000000
}
```

`text` is true for values and for files that are UTF-8 with no NUL.
`masked` is false only for script-project values added unmasked. Script
projects may also show `pathEnv` and `destination`.

### POST /api/v2/projects/:slug/secrets

| Field      | Type                                                                                                                                                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`     | required: `value` or `file`                                                                                                                                                                                                                                                                                                                                       |
| `name`     | required. A value's name is an environment variable name (`[A-Z_][A-Z0-9_]*`, up to 100 characters, not `MASON_…`, `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, nor a name the build environment sets, such as `PATH`, `HOME`, `CI` or `GIT_…`). A file's name is a file name in pipeline projects and a relative path in script projects. |
| `configs`  | build configs, as a list or a comma-separated string: letters, digits, dashes and underscores, at most 20; empty for all configs                                                                                                                                                                                                                                  |
| `value`    | for a value: text up to 64 KiB, no NUL                                                                                                                                                                                                                                                                                                                            |
| `contents` | for a file: base64, without line breaks, up to 5 MiB decoded                                                                                                                                                                                                                                                                                                      |
| `masked`   | script projects, values only: boolean (default `true`)                                                                                                                                                                                                                                                                                                            |
| `pathEnv`  | script projects, files only: the variable that holds the file's path                                                                                                                                                                                                                                                                                              |

A name keeps one kind, one default variant, and each config in at most one
of its variants. Script projects take no configs. It answers 201 with the
variant.

```json
{
  "kind": "value",
  "name": "SENTRY_TOKEN",
  "configs": ["release", "beta"],
  "value": "sntrys_example_0000"
}
```

### The other secret routes

- **`GET …/secrets/:id`** answers `{ "value": "…" }` for a value,
  `{ "text": "…" }` for a text file, and `{ "contents": "<base64>" }` for a
  binary file. The fetch is audited as viewed.
- **`GET …/secrets/audit`** takes `?limit=` (1–1000, default 200) and
  answers entries newest first: `{ "id", "name", "configs", "action",
"who", "address", "at", "detail" }`. `action` is `viewed`, `added`,
  `edited`, `replaced`, `deleted`, `configs changed` or `refused`. `address`
  ends in `via host` for forwarded requests.
- **`PUT …/secrets/:id`** takes `{ "value": "…" }` for a value or
  `{ "text": "…" }` for a text file; a binary file can only be replaced.
- **`PUT …/secrets/:id/file`** takes `{ "contents": "<base64>" }`, files
  only.
- **`PUT …/secrets/:id/configs`** takes `{ "configs": ["release"] }`.
- **`DELETE …/secrets/:id`** answers `null`.

The `PUT` routes answer the variant.

## 7. Build numbers

| Method and path                   | What it does                                         | Permission                           |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------ |
| `POST /api/v2/build-numbers/seed` | Sets where a project's build-number sequence stands. | `buildNumbers.seed`, for the project |

For a project moving to Mason with numbers already issued elsewhere: the
next number reserved for the key comes after `last`. Nothing is lowered.

```json
{
  "project": "phones",
  "key": "app.example.one",
  "branch": "master",
  "last": "2026103104"
}
```

- `key` is the sequence's key; the project's setup must have declared its
  scheme first.
- `branch` is required for a scheme numbered per branch, and ignored
  otherwise.
- `last` must have the scheme's format.

It answers `{ "key", "branch", "last" }`. 404 for an unknown project; 400
for a key with no scheme, a missing branch, or a `last` in another format.

## 8. Nodes

Workers and the host paired with the master.

| Method and path                             | What it does                                                                                                                                                                                                                                                                     | Permission                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /api/v2/nodes`                         | Every paired node with its inventory and software state, its `status` (`idle`, `busy` or `offline`; a host is `idle` while connected) and, while it runs one, its `stage` (`<run id> <stage>`), and `managedBy` for a node something else removes (`master`, `pool` or `cloud`). | `nodes.read`                                                                                                 |
| `POST /api/v2/nodes`                        | Pairs a node by its address and pairing key. 201.                                                                                                                                                                                                                                | `nodes.change`; a host also `hosts.change`; a `machine:` address also its own lease or `testMachines.manage` |
| `PUT /api/v2/nodes/:fingerprint`            | Sets a node's name, type, labels and slots.                                                                                                                                                                                                                                      | `nodes.change`                                                                                               |
| `DELETE /api/v2/nodes/:fingerprint`         | Unpairs a node.                                                                                                                                                                                                                                                                  | `nodes.change`; a host also `hosts.change`                                                                   |
| `GET /api/v2/topology`                      | The whole cluster in one answer (The topology, below).                                                                                                                                                                                                                           | `nodes.read`; some parts also `settings.read` or `testMachines.lease`                                        |
| `GET /api/v2/topology/load`                 | One machine's latest reading and last hour of load.                                                                                                                                                                                                                              | `nodes.read`; a test machine also `testMachines.lease`                                                       |
| `POST /api/v2/nodes/:fingerprint/mesh-name` | Renames a node's mesh name: the preview, or with `confirm` the rename (The cluster mesh, section 18).                                                                                                                                                                            | `nodes.change` and `hosts.change`                                                                            |

A node:

```json
{
  "id": 4,
  "fingerprint": "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
  "role": "worker",
  "host": "192.168.1.20",
  "port": 9310,
  "name": "mac-mini-2",
  "type": "mac-xcode",
  "labels": ["setup", "apple-signing"],
  "slots": 2,
  "workspaceRoots": [],
  "version": "0.4.0",
  "meshName": "mac-mini-2",
  "meshPort": 9330,
  "addedAt": 1793450000000,
  "lastSeen": 1793453600000,
  "connected": true,
  "checklist": [],
  "inventory": {
    "version": "0.4.0",
    "os": "macos",
    "osVersion": "15.6",
    "arch": "arm64",
    "freeDisk": 412000000000,
    "xcodes": [],
    "tools": {}
  }
}
```

`meshName` is the node's name in the cluster mesh (section 18), which its
device ids carry, and `meshPort` its engine's mesh port; both are `null`
until the node's first link up. `mason nodes list` shows the mesh name in
its `MESH` column.

`monitor` is how busy the node's computer is: the fields of a test machine's
`monitor` (section 20, The monitor), with the same meanings. Each worker and
host, the master's own worker included, reads them itself, 30 seconds after
it starts and then every 2 minutes, and sends them over its link; nothing is
installed, and only the master's memory keeps them. The first reading has
`cpuPercent` and the bandwidth too, over those 30 seconds. On macOS
`memoryUsedBytes` is what Activity Monitor calls Memory Used, the disk is the
whole APFS container, and the network cards are the `en` interfaces. `monitor`
is absent while the node is offline, until its first reading, once the
latest is over 5 minutes old, and on a node whose Mason does not send it. A
node that cannot read its figures says why in its log.

`GET /api/v2/nodes?brief=1` answers the same nodes without `reconcile` and
`inventory.system`, whose log and package list can be long. Any other `brief`
is a 400.

`GET /api/v2/nodes?history=1` adds each node's `history`: its readings of the
last hour, 30 at most, oldest first, as
`[ageSeconds, cpuPercent, memoryPercent, receivedKbps, sentKbps]`. The age is
in whole seconds by the master's clock, the figures have one decimal, and a
figure the reading did not have is `null`. A node that is offline keeps its
hour, with a gap for the time away, until it is removed. The master keeps the
hour in memory alone, so it begins again when the master restarts, and is
`[]` before a node's first reading. Any other `history` is a 400. The Nodes
page reads `?brief=1&history=1` every 30 seconds.

`checklist` lists manual steps on the node that hold stages back. The Apple
ID's sign-in is not among them: administrators have it as the shell status's
`appleNotice`. `reconcile` (the progress of its software) and `update` appear
when there is something to report.
`update` is the last release the master sent a worker, or asked a host
installed by hand to install: `{ "version": "2.18.0", "status": "sending",
"at": 1793453600000 }`. `status` is `sending`, `installed`, or `failed` with a
`reason`. A host stays `sending` until it links again on the release, for 20
minutes at most, and is asked again an hour after a failure (a day, after three
in a row, for one on 2.17 or earlier). It installs the release from GitHub, so
one that only the master has (`mason releases add`) must be published there
first; a worker takes it from the master. A host that refused is asked again
once it links again, a minute after the refusal at the earliest. A worker
installed in `/opt/mason` without the privileged helper is `failed`, with the
command to run as its `reason`, and is sent nothing until it has one. A failure
for a release that is no longer the current one is not listed. A worker whose
link closes as it installs the release also stays `sending`, for 20 minutes at
most. A cloud host has no `update`: its state is in its cloud host's own entry.

**`POST /api/v2/nodes`** takes `{ "address": "192.168.1.20:9310", "key":
"mason1:mldsa65:…" }`: the node's address and the pairing key it printed on
first start. It may also take the fields `PUT` sets (below), so a dedicated
node is paired with its labels and never carries `setup`; they are checked
before the node is paired. A worker paired without a `type` gets `on-prem`,
and one paired without `labels` gets `["builder", "setup"]`, so it takes
builds and runs setup; a field that is sent is kept as sent, `""` and `[]`
included. A host takes only a name: given any other field, a host is refused
before it pairs and can be paired again, and the defaults are never given to
it, so `{address, key}` alone still pairs a host. It answers the node. 400 for a key that is not a pairing key, a field that fails, or a host
given a worker's fields; 404 `No test machine <id>` for a `machine:` address
the caller may not reach (below); 409 when the node is already paired; 502
when the node does not answer, or its certificate or handshake does not match
the key.

The address is `host[:port]`, `[v6][:port]`, an `https://` or `wss://` URL,
or `machine:<id>[:port]` for a test machine (section 20) the master reaches
only through its SSH relay: the master's link to it is a `direct-tcpip`
stream to `127.0.0.1:<port>` on the machine, and its mesh links go through
the master too (The cluster mesh, section 18; Mesh links through the relay,
section 20). Only a test machine joins this way: `<id>` is its
`tm-<10 of a-z, 2-7>` id. The port is 9310 when it is left out. The machine
must be live (`ready` or `init-failed`), and the caller must lease it as its
owner (`testMachines.lease`) or hold `testMachines.manage`, as for an SSH
session through the relay. Otherwise the pairing is refused before any dial
with 404 `No test machine <id>`, as for an unknown machine: a machine still
`creating`, or a colleague's machine paired by someone without
`testMachines.manage`, is refused this way. The control socket's `nodes.add`
(`mason nodes add` on the master's computer) applies the same rule and fails
with the same message, and gives a worker it pairs the same `on-prem` type
and `builder` and `setup` labels.

A new installation's master is also a worker: the master whose first start
(or a `masond setup` with no master running) creates its database runs a
worker in its own process on every start, with no `--worker`. The list shows
it as a node with host `in-process` and `managedBy` `master`, as for
`master --worker`, typed `on-prem` with labels `["builder", "setup"]` when
its row is first made. A master whose database an earlier release made runs
a worker only with `--worker`, and that worker's row is made with `setup`
and no type, as before. A restart keeps whatever type and labels are stored.

**`PUT /api/v2/nodes/:fingerprint`** takes any of:

| Field            | Value                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `name`           | 1–128 characters, not all spaces, without control characters                                                                         |
| `type`           | up to 64 letters, digits, dots, dashes and underscores, or `""` for none                                                             |
| `labels`         | a list of up to 20 labels like a type, repeats dropped; it replaces the node's labels, so a node that runs setup keeps `setup` in it |
| `slots`          | 0–64 stages at a time; 0 disables a worker: it stays paired and linked but is given no setup or stage                                |
| `workspaceRoots` | absolute paths for custom workspace paths                                                                                            |

A field left out is kept. Every field is checked before any is written, and
any other field, `address` and `key` included, is refused (400). A host
takes only a name; a type, labels, slots or workspace roots for a host are
refused (400). It answers the node and sends the node its
new type and labels. 404 for an unknown node. The Nodes page edits the same
fields, and `mason nodes set` on the master's computer does too.

**`DELETE /api/v2/nodes/:fingerprint`** answers `null`; 404 for an unknown
node; 409 for one with `managedBy`: the master's own worker, a cloud pool's
machine (its pool removes it when it retires it) or a cloud node (removed
under Cloud).

**`POST /api/v2/nodes/:fingerprint/mesh-name`** takes `{ "meshName":
"bravo-two", "confirm": true }`. The fingerprint is a paired worker's or
host's, or the master's own, which renames the master. A mesh name is 1–32
of `a-z`, `0-9` and `-`. Without `confirm` it changes nothing and answers
what the rename would change: each device id the master's engine lists now
that ends `@<old name>`, with its new id, and how many live leases are on
them (`devicesListed` is false when the node is not linked, so its ids
could not be listed). With `confirm: true` it renames: in one transaction
the name changes, the node's mesh certificates are revoked and the audit
log records `node.meshName` with both names; the node is then issued a
certificate for its new name, its engine restarts under it, and every
member gets the new peer list. It answers the same, with `renamed: true`.
Its devices' ids become `<device>@<new name>`, so a lease taken by the old
id must be used by the new one. Only an administrator renames (403
`Renaming a mesh name needs hosts.change (an administrator)`); 400 for a bad
name or the node's own name; 404 for an unknown node; 409 for a name another
member holds (`The mesh name <name> is taken by <fingerprint>`) or a node
that has no mesh name yet.

```json
{
  "fingerprint": "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
  "from": "bravo",
  "to": "bravo-two",
  "devices": [
    { "from": "mock-1@bravo", "to": "mock-1@bravo-two" },
    { "from": "mock-2@bravo", "to": "mock-2@bravo-two" }
  ],
  "devicesListed": true,
  "leases": 1
}
```

`mason nodes mesh-name <mesh name|fingerprint|master> <new name>` prints the
same preview and asks before it renames; without a terminal it renames only
with `--yes`.

### UDM conditioners

A UDM conditioner is the traffic shaper on a UniFi Dream Machine Pro
(`install.sh udm-conditioner`, [udm-conditioner/README.md](../udm-conditioner/README.md)).
It is not a node: it runs no masond, joins no mesh and takes no work. The
master pairs it from the `masonudm1:` key its install prints, and from then
on every request to it is HMAC-signed ([udm-conditioner/docs/API.md](../udm-conditioner/docs/API.md#signed-requests)).

| Method and path                  | What it does                                                                                | Permission                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `POST /api/v2/nodes`             | With a `masonudm1:` key, pairs a conditioner instead of a node (below). 201.                | `nodes.change`                                |
| `GET /api/v2/conditioners`       | The paired conditioners, with their last signed health.                                     | `nodes.read` or `testDevices.manage`          |
| `PATCH /api/v2/conditioners/:id` | Renames one: `{ "name": "UDM lab" }`, 1–128 characters without control characters.         | `nodes.change`                                |
| `DELETE /api/v2/conditioners/:id` | Removes one: it unpairs the gateway (best effort, so it prints a new key) and drops it.    | `nodes.change`                                |

**Pairing.** `POST /api/v2/nodes` with `{ "address": "10.10.7.1:10443",
"key": "masonudm1:<certHash>.<secret>" }` pairs over HTTPS pinned to the
key's certificate hash; the address needs its port (10443 unless setup was
given `--port`), and no other field is taken. The master and the gateway
each derive a root key that never crosses the wire, and the master checks
the gateway's proof of it. The answer names the kind:

```ts
import type { ConditionerPaired } from "@mason/api";

export const paired: ConditionerPaired = {
  kind: "udm-conditioner",
  conditioner: {
    id: 7,
    name: "UDM 10.10.7.1",
    host: "10.10.7.1",
    port: 10443,
    certHash: "q0Z0n3HkS1cQJ9g0bW6bq3k3pX4m7cQyq9oVd2iWm3E",
    version: "2.0.0",
  },
};
```

`mason nodes add --address 10.10.7.1:10443 --key masonudm1:…` prints
`Paired udm-conditioner <name> (<certHash>) at <host>:<port>`. 400 for a
malformed key (it names the format) or an address without a port, and for
a key the gateway refuses (not the key it printed, or spent); 409 `The
conditioner at <address> is already paired; run \`mason-udm-conditioner
--new-key\` on the gateway, then pair with the key it prints`; 502 when it
does not answer or its certificate does not match the key. Pairing the same
`host:port` again after `--new-key` keeps the conditioner's id and name, and
pushes again the nodes whose devices use it.

**A conditioner** as `GET /api/v2/conditioners` lists it:

```ts
import type { ConditionerView } from "@mason/api";

export const conditioner: ConditionerView = {
  id: 7,
  name: "UDM lab",
  host: "10.10.7.1",
  port: 10443,
  certHash: "q0Z0n3HkS1cQJ9g0bW6bq3k3pX4m7cQyq9oVd2iWm3E",
  version: "2.0.0",
  interfaces: [
    { name: "br5", ssid: "spjr-test1", present: true, hooked: true },
    { name: "br6", ssid: "spjr-test2", present: true, hooked: true },
  ],
  activeCount: 1,
  maxSlots: 32,
  addedAt: 1793450000000,
  lastSeen: 1793453600000,
  lastError: null,
};
```

Every 60 s the master reads each conditioner's signed `GET /v1/health`:
`version` and `interfaces` (each shaped bridge, its label, whether it exists
and whether shaping is attached) are kept; `activeCount` (the devices it
shapes now) and `maxSlots` (how many it can) come from the last health this
master read since it started, and are `null` before one; `lastError` says
why the last read failed, and is `null` once one succeeds. The same poll
sends the conditioner its node key list (`PUT /v1/keys`): the fingerprints
of the nodes, and the master's own engine, whose shared devices are shaped
through it, so a node's derived key works only while its devices use the
conditioner.

**Removing.** `DELETE` is 409 while any device's traffic shaping names the
conditioner: `conditioner <name> is used by <n> devices: <node>/<device>, …;
set their traffic shaping to something else first`. 404 for an unknown id.
A conditioner that does not answer is still removed. The control socket's
`conditioners.list`, `conditioners.rename` and `conditioners.remove` do the
same, and `mason conditioners list [--json]`, `rename <id|name> <name>` and
`remove <id|name>` use them (or the API with `--target`); `mason nodes list`
does not list conditioners.

### The topology

**`GET /api/v2/topology`** answers what the Topology page draws, from the
master's own database and memory: it asks no node, device engine or provider.

```json
{
  "master": {
    "fingerprint": "mldsa65:TWFzdGVyU2FtcGxlRmluZ2VycHJpbnQwMDAwMDAwMDA",
    "name": "mason-master",
    "meshName": "mason-master",
    "origin": "https://mason.example.com",
    "system": { "os": "linux", "version": "6.8.0", "arch": "x64" },
    "version": "2.17.0"
  },
  "nodes": [],
  "host": {
    "origin": "https://apps.example.com",
    "account": "lab-cloud",
    "region": "sfo3",
    "size": "s-2vcpu-4gb"
  },
  "accounts": [
    { "id": "lab-cloud", "name": "Lab cloud", "provider": "digitalocean" }
  ],
  "deviceFarmAccount": "lab-aws",
  "pools": [],
  "vms": [
    {
      "id": "tm-abcdefgh23",
      "pool": "testers",
      "provider": "digitalocean lab-cloud",
      "state": "ready",
      "platform": { "os": "ubuntu", "version": "24.04", "arch": "x64" },
      "size": "s-4vcpu-8gb",
      "cores": 4,
      "memoryGb": 8,
      "createdAt": 1793450000000,
      "readyAt": 1793450090000,
      "expiresAt": 1793457200000,
      "mine": true,
      "purpose": "Try the parser on Linux"
    }
  ],
  "hidden": []
}
```

`master` has `monitor`, the reading of its own computer, once there is one,
and `worker`, the worker inside its process as one of `nodes`, when it runs
one. `nodes` is every other paired node as `GET /api/v2/nodes?brief=1` answers
it, and `pools` is what `GET /api/v2/cloud/pools` answers (section 9), whose
machines carry `fingerprint`, their node's, once it has paired. `host` is
absent with no `host` setting and no host that Cloud made, and has `account`,
`region` and `size` only for one Cloud made. `deviceFarmAccount` is absent
while AWS Device Farm is off.

`vms` is every test machine not destroyed, oldest first, with `initExit`,
`idleSince`, `idleEndsAt` and `monitor` as section 20 describes them. `mine`
says that the caller made it, or for a signed-in person that one of their API
keys did. `purpose` is there only on those, or for a caller with
`testMachines.manage`. No answer says whose another machine is, or its
address, labels, project or keys.

A caller without `settings.read` gets no `host`, `accounts`,
`deviceFarmAccount` or `pools`, and one without `testMachines.lease` no `vms`.
`hidden` names each part left out so.

**`GET /api/v2/topology/load`** takes exactly one of `node=<fingerprint>`,
`vm=<id>` and `master=1`, else it is a 400, and answers `{ "monitor": …,
"history": […] }`: the latest reading, absent when there is none, and the last
hour as `GET /api/v2/nodes?history=1` gives it. 404 for a node or test machine
that is not known or is gone.

## 9. Cloud accounts, pools, hosts and nodes

The master makes machines on cloud providers: pools of workers made on
demand, one host, and permanent cloud nodes. The provider keys are cloud
accounts, write-only once stored. Errors: 404 for an unknown account, pool,
host or node; 409 for a pool name in use; 400 otherwise.

### Cloud accounts

| Method and path                          | What it does                                                                                                            | Permission                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `GET /api/v2/cloud/accounts`             | The accounts and their last check.                                                                                      | `settings.read`                                           |
| `POST /api/v2/cloud/accounts`            | Adds an account. 201.                                                                                                   | `settings.change`                                         |
| `PUT /api/v2/cloud/accounts/:id/key`     | Replaces the account's key: `{ "key" }`, and an `aws` account's `accessKeyId` when given.                               | `settings.change`; the host's account also `hosts.change` |
| `POST /api/v2/cloud/accounts/:id/check`  | Asks the provider about the key again.                                                                                  | `settings.read`                                           |
| `DELETE /api/v2/cloud/accounts/:id`      | Removes an account.                                                                                                     | `settings.change`; the host's account also `hosts.change` |
| `GET /api/v2/cloud/accounts/:id/catalog` | The regions, sizes and images a pool may use; for the `aws` account Device Farm uses, its phone models.                 | `settings.read`                                           |
| `GET /api/v2/cloud/accounts/:id/domains` | The account's DNS domains, for a host's name: `["example.test"]`. None for NoMac or when the provider cannot list them. | `nodes.read`                                              |

`POST` takes:

| Field      | Type                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `name`     | required, up to 80 characters                                                                                           |
| `provider` | required: `digitalocean`, `nomac` or `aws`                                                                              |
| `key`      | required: a DigitalOcean API token (`dop_v1_…`), a NoMac API key (`nmk_…`), or an AWS secret access key (40 characters) |
| `id`       | a slug of lowercase letters, digits and dashes, up to 40 (default: made from the name)                                  |

An account answers as:

```json
{
  "id": "do-main",
  "name": "DigitalOcean main",
  "provider": "digitalocean",
  "key": { "set": true },
  "adminKeyed": true,
  "check": {
    "state": "ok",
    "checkedAt": 1793450000000,
    "digitalocean": {
      "email": "ops@example.test",
      "dropletLimit": 25,
      "status": "active"
    }
  }
}
```

`check.state` is `ok`, `refused`, `timeout`, `unavailable` or `error`, with a
`message` when not `ok`; a NoMac check has `nomac` with `credit`,
`spendableSeconds`, `concurrency` and `spendingBlocked`. A NoMac account has
`mostMacs`, the most Macs NoMac runs for it at once, as the master last read
it: every 5 minutes, at each check, when the account is added or its key
replaced, and after a start that NoMac refused for it. A read that fails or gives no whole number of at least 1 keeps the last;
the field is absent until the first. `DELETE` answers
`null`; 400 while a pool or a host uses the account.

`adminKeyed` says whether an administrator entered the account's key. A
host is made only in such an account, since whoever holds the account
holds the host's droplet: a key a manager adds or replaces is not one
(the same key entered again keeps what it was), and
an administrator must enter it again (**Replace key** on the Cloud page,
`PUT …/:id/key`, or `POST` a new account) before a host is made in it. The
account is checked again, with its key unchanged, just before the host is
recorded, and a host whose account no longer holds such a key is not
reconciled: it goes to `error` until an administrator replaces the key. Changing
the key of, or removing, the account a host was made in needs
`hosts.change`. An account a host was made in before this rule counts as
keyed by an administrator. The catalog answers
`{ "regions": [{ "slug", "name" }], "sizes": [{ "slug", "description",
"priceMonthly", "regions" }], "images": [{ "slug", "name" }] }`; 400 for a
provider with no catalog (NoMac).

### AWS accounts

An `aws` account holds an AWS access key for Device Farm (section 12,
Device Farm, and section 18, Cloud devices). Beside `name`, `key` and `id`,
`POST` takes:

| Field               | Type                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessKeyId`       | required: a long-lived access key's id, `AKIA` and 16 letters or digits; a temporary `ASIA` id is refused, since the account keeps no session token |
| `region`            | an AWS region (default `us-west-2`), kept for later use; Device Farm is always `us-west-2`                                                          |
| `deviceFarmProject` | a project name of 1 to 256 characters, or a Device Farm project ARN (default `mason`)                                                               |

`key` is the secret access key, write-only like every key: the account
answers `accessKeyId`, `region` and `deviceFarmProject` beside
`key: { "set": true }`. `mason cloud accounts add --provider aws
--access-key-id AKIA… --key-stdin` reads the secret from standard input,
never from its command line. AWS issues a new key id with each new secret,
so `PUT …/:id/key` on an `aws` account also takes `accessKeyId`, which
replaces the stored id with the secret.

The check calls Device Farm in `us-west-2` with the key:
`GetAccountSettings`, then the project (`GetProject` for an ARN, else
`ListProjects` by name). `check.aws` has `trialMinutes` (`{ total,
remaining }`, while the account has a free trial), `unmeteredDevices` by
platform, and `project`, `{ name, arn }` or `{ name, missing: true }` for a
name not made yet: the master's engine makes it on first use. A wrong
secret is `refused`.

The key's IAM user needs the actions of the engine's Device Farm policy
(`engine/docs/cloud-providers/devicefarm.md`, Credentials) and
`devicefarm:GetProject`, or `AWSDeviceFarmFullAccess`.

A pool cannot use an `aws` account (400), and a host is never made in one.
The account Device Farm uses, or one with Device Farm limits, is in use:
`DELETE` answers 400 naming it until `cloud.deviceFarm` lets it go.

### Pools

Pools live in the `cloud` settings area beside the monthly budget.

| Method and path                    | What it does                                                                                                      | Permission        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------- |
| `GET /api/v2/cloud/pools`          | The pools, each with its machines (`id`, `state`, `madeFor`, `builds` or `browsers`, `address`, `name`, its node's `fingerprint` once it has paired, `created`, `publicAddress`, and a browser machine's `browsers`), its live test machines (`testMachines`, a count), and a browser pool's `browsers` and `browserProbe`. | `settings.read`   |
| `GET /api/v2/cloud/budget`         | `CloudBudget`: the one monthly budget, its warning, this month's spend and its shares (`pools`, `testMachines`, `testStorage`, `deviceFarm`, and `pending` while a create's reservation is held), and what each cloud account was charged, by type (`byAccount`, section 20). | `settings.read`   |
| `POST /api/v2/cloud/pools`         | Adds a pool. 201, with a browser pool's `warnings` (below).                                                       | `settings.change` |
| `PUT /api/v2/cloud/pools/:name`    | Replaces a pool; it keeps its name. Answers a browser pool's `warnings` too.                                      | `settings.change` |
| `DELETE /api/v2/cloud/pools/:name` | Removes a pool; its machines retire without a snapshot, then its snapshots are deleted.                           | `settings.change` |

| Field                     | Type                                                                  |
| ------------------------- | --------------------------------------------------------------------- |
| `name`                    | required: a slug of lowercase letters, digits and dashes, up to 40    |
| `type`                    | the node type its machines serve, a slug (left out: the pool's own when it exists, else `on-prem` on a VM host, `cloud` on a cloud account; a browser pool's own when it was one, else `browsers`) |
| `account`                 | required: a cloud account ID, or `host:<fingerprint>` for a VM host (below) |
| `region`, `size`, `image` | required for DigitalOcean; NoMac uses `nomac`, `standard` and `macos` |
| `image` on a VM host      | required: a Mac's image ID (`ubuntu`, `macos-tahoe-base`, …) or a Proxmox node's template VM ID |
| `cpus`, `memoryGb`, `diskGb` | a VM host's only: vCPUs, GB of memory and GB of disk (a multiple of 10), within the host's limits below |
| `labels`                  | labels its machines carry, slugs (left out: the pool's own when it exists, else `["builder", "setup"]` on a VM host, `["builder"]` on a cloud account, whose machines then run no setup; `[]` for a browser pool). `builder` and `setup` say what its machines run; `tester` that test machines are made in it (section 20), which a NoMac pool and a browser pool refuse |
| `maxNodes`                | the most machines at once, its own and its test machines together: any whole number of at least 1 (default 1); NoMac 1 to the account's `mostMacs`, or to the pool's own stored number when that is higher, and without a maximum while `mostMacs` is absent; a macOS image on a Mac 1–2 |
| `slots`                   | 1–64 (default 1)                                                      |
| `ttlMinutes`              | idle minutes before a builder machine goes, 1–1440 (default 60)       |
| `maxHoursPerNode`         | the hours a builder machine lives, 1–720 (default 24); NoMac 1–8 (default 8), and NoMac ends a Mac that has cost a tenth more than these hours do at its price, or 5 dollars while it has given none. A save applies at once to idle build machines, and to browser and NoMac machines made after it |
| `testerIdleMinutes`       | a `tester` pool's only: a test machine idle this many minutes is destroyed ([When a machine is idle](#when-a-machine-is-idle)), 10–1440 (default 30) |
| `testerMaxHours`          | a `tester` pool's only: a test machine up this many hours is destroyed, even in use, 1–720 (default 8) |
| `testerCpuPercent`        | a `tester` pool's only: idle is an average CPU below this percent of the machine, 0.1–100 with at most one decimal (default 0.5) |
| `testerSentKbps`          | a `tester` pool's only: idle is sending fewer kilobits a second than this, 2–100000 (default 2) |
| `publicIp`                | a Proxmox pool's only: `true` gives each machine one of its node's public addresses (below); default off |
| `browsers`                | browsers per machine by set, `{ "generic", "gpu", "videoDecode", "hevc" }`, each a whole number from 0 to 16 (a set left out is 0); a count above 0 makes it a browser pool (below) |

`ttlMinutes` and `maxHoursPerNode` are for the machines that build; the four
`tester…` fields are for test machines. A pool without the `tester` label
refuses them, and taking the label off drops them. One left out keeps its
stored value, else takes the default, so a tester pool stored without them has
the defaults. macOS machines have no monitor, so a macOS pool takes
`testerMaxHours` alone. A change of `ttlMinutes` or of a `tester…` field
applies to the machines already running; one of `maxHoursPerNode`, to idle
build machines outside NoMac only.

Numbers may be sent as strings and `labels` as a comma-separated string, as
the dashboard's form sends them. `POST` and `PUT` answer the pool; `DELETE`
answers `null`.

A ready machine whose VM has stopped or gone, as after its host restarts,
gives its place back. Once it has had no link for two minutes, the master
asks its provider for it each minute. When two answers in a row say that it
is off or does not exist, each stage it was running ends as `interrupted`
(`cancelled` when a cancel was waiting for it) with the reason `Its machine
stopped`, and the machine is destroyed without a snapshot. A machine that
runs but has no link, and one whose host is offline, are left as they are.

A type may have several pools. A stage's entry that finds no free node asks
the pools matching it, the lowest price per hour first: the same `type`, the
entry's `os` and `arch` (a NoMac pool's and a macOS image's machines are
`macos` `arm64`, a Tart Linux image's `linux` `arm64`, a DigitalOcean
droplet `linux` `x64`, and a Proxmox VM its node's architecture, `x64` until
the node reports), and every one of the entry's `labels`. A pool on a VM
host costs nothing, so it comes before a paid one. Equal prices go to the
fewer cores, then the less memory, then the smaller disk, then the order the
pools are listed in. A paid pool whose price the master has not read yet
comes last. The first pool
that starts or is starting a machine serves the stage; one that cannot
start one now is passed over for the next. A pool labelled `tester` and not
`builder` serves no stage's entry. The live test machines made in a pool
count toward its `maxNodes`, whichever came first, and lowering it, taking
the `tester` label off or removing the pool ends none of them. A pool at its `maxNodes` limit
is passed over too, for a later pool of the entry that can start a
machine, and serves the stage only when none can, so a stage overflows to a
paid pool whenever the free ones are full. A
later pool already starting a machine for this stage serves it before an
earlier pool starts another, so one stage never starts machines in two
pools; a machine starting for another stage holds no earlier pool back.

A pool's answer has `priceHourly`, what one of its machines costs in dollars
an hour: 0 on a VM host, DigitalOcean's price for its `size`, or NoMac's
offer. The master reads a paid account's prices when a pool first uses it and
then each hour, and keeps the last ones when a read fails; the field is
absent until the first read.

A VM host's pool answers `provider` `tart` or `proxmox`, `region` `local`,
`size` `<cpus>c-<memory>g-<disk>d` and its `cpus`, `memoryGb` and `diskGb`;
its machines' `name` is the VM's name on the host, and their `address` is
`vm:<name>`, the master's way to the VM through its host, which no client
uses.

**A NoMac account's limit.** NoMac runs at most `mostMacs` Macs at once for
an account, whichever of its pools they are in. The master counts its live
Macs, one that is being stopped included, and starts no more than that: a
stage goes to a later pool with room (to a later entry's too, from a pool with
no Mac of its own), or waits with `The <pool> pool waits:
NoMac runs at most <n> Macs at once for its account`. A limit that falls ends
no Mac. While 5 of an account's Macs are starting, its pools start no other.

**A pool with public addresses.** A Proxmox pool saved with `publicIp:
true` gives each of its machines one of its node's public addresses (VM
hosts, below) for the machine's whole life. The machine's only interface
is on the node's public bridge with that address and its virtual MAC, so
it is reachable from the internet and its traffic leaves from that
address. Its inbound rules are a DigitalOcean pool machine's (TCP 9310,
the link, from the node's own address, through which the master reaches
it; TCP 9330, the mesh, from anywhere), plus inbound ICMP; everything else
inbound is dropped. A pool without it, as before, gets a private address
on the node's NAT bridge. The option is checked when the pool is saved:

- a Tart pool is 400 `A Tart pool has no public addresses`;
- a DigitalOcean or NoMac pool is 400 `DigitalOcean pool machines always
  have their own address` (`NoMac …`);
- a Proxmox node with no addresses is 400 `<node> has no public
  addresses`;
- anything but `true` or `false` is 400 `pool.publicIp is true or false`.

Each refusal names its pool (`Pool <name>: …`). `maxNodes` is not capped
by the node's address count, since test machines share the addresses. A
stored pool that has the option keeps it when its node's addresses are
removed, so it can still be saved and the option turned off; turning it
off is always allowed, and turning it on is checked against the node's
reported facts. Machines already running keep their address until they
retire; the next machine follows the setting.

The address is leased in the transaction that writes the machine's row.
When none is free (each is leased, held by a VM outside Mason, kept for an
address pair, or the bridge has lost the node's default route), the pool
writes no machine and waits five minutes, its stages told `The cloud
provider refused a new <pool> machine (capacity): No public address of
<node> is free`. The lease is released once the machine's VM is gone: when
its retirement or destroy has finished (a failed destroy keeps it until the
stray sweep's destroy succeeds), when its create failed, or when a restart
finds its VM gone. A machine made from the pool's snapshot takes its own
lease; a snapshot holds no address. The listing answers each machine's
leased address as `publicAddress`; `address` stays `vm:<name>`. The whole
listing reads the open leases once, whatever the number of pools and
machines.

```ts
import type { Pool } from "@mason/api";

export const pool: Pool = {
  name: "pve-public",
  type: "linux-x64",
  account: "host:3f2a9c1d",
  provider: "proxmox",
  region: "local",
  size: "2c-4g-20d",
  image: "9000",
  labels: ["builder", "setup"],
  maxNodes: 2,
  slots: 1,
  ttlMinutes: 60,
  maxHoursPerNode: 24,
  cpus: 2,
  memoryGb: 4,
  diskGb: 20,
  publicIp: true,
  machines: [
    {
      id: 41,
      state: "ready",
      address: "vm:mason-pool-ab12cd34ef-pve-public-41:9310",
      name: "mason-pool-ab12cd34ef-pve-public-41",
      publicAddress: "198.51.100.136",
    },
  ],
};
```

**A browser pool.** A pool saved with a `browsers` count above 0 is a
browser pool. Each of its machines offers that many headless Chrome
browsers of each set (section 18, [Browsers](#browsers)) to the mesh, and
runs no build or setup stage. Its machines start when a browser lease
waits on the master for a browser of a set it offers (section 18,
[Browser leases that wait](#browser-leases-that-wait)), never for a stage:
no stage's entry and no setup asks a browser pool. It works on every
provider: DigitalOcean and NoMac machines are paid and count toward the
budget, Tart and Proxmox machines are free.

- It carries no `builder` or `setup` label, or is 400:
  `Pool <name>: a pool with browsers runs no builds; remove the builder and setup labels`.
  Sent without `labels` it has none. Sent without `type`, a new pool, or a build
  pool turned into a browser pool, takes the type `browsers`, and a stored
  browser pool keeps its own. The dashboard sends neither for a browser
  pool.
- A count outside 0–16 is 400
  `Pool <name>: browsers.gpu is a whole number from 0 to 16`, and a key
  that is not a set is 400
  `Pool <name>: browsers.<key> is not a browser set; the sets are generic, gpu, videoDecode, hevc`.
  A pool sent with every count at 0 stores no `browsers` and is a build
  pool.
- A pool can change between a build pool and a browser pool, and a removed
  pool's name can come back as either, while its machines live: see
  "A change while machines live" below.
- Its machines pair with 0 slots, so the scheduler places no stage on them.
  A Linux machine's first boot also installs the libraries Chrome needs,
  with apt or dnf. Each browser machine's node takes its browser counts
  from the pool, and a save of the pool pushes them again to every ready
  one; once the pool offers no browsers, its browser machines keep the last
  counts until they retire.
  Such a node's `GET /api/v2/nodes/:fingerprint/browsers` answers
  `pool: "<pool>"`, and its `PUT` is 409
  `<node> takes its browsers from the <pool> pool; change the pool`. A
  machine whose pool is removed offers no browser and retires once it
  holds no lease.

**A change while machines live.** Every save of a pool works while its
machines live, and ends or moves no stage, lease or test machine, except that
the `tester…` fields apply to running test machines too. A machine
keeps what it was made with until it retires: whether it runs builds or
offers browsers (`madeFor` in the listing), its type, labels and `slots`,
its size, image and region, and, for a browser machine or a NoMac one, its
hours. Each machine made after the save gets the pool's new setting.
`maxNodes` counts old and new machines together. When a stage, a setup or a
waiting browser lease finds the pool at that limit, an idle machine whose
role, type, labels, image, size or architecture is no longer the pool's retires
early to make room, and a machine in use never does. At a NoMac account's own
limit only such a Mac of the same pool on that account does, not one of
another pool. Until it is gone it
keeps its place, no snapshot is made of it, and what waits says `Waiting for
a <pool> machine of its earlier setting to retire`. An account cannot be
removed while a live machine is on it, also when no pool uses it any more.

**What its machines offer.** Each machine's engine probes its browser as
any node's does (section 18, Browsers). The pool keeps the last finished
probe of a machine made from its current image and size as
`browserProbe`: `supported`, the sets the probe detects every feature of;
`browser`, the browser's version; and `at`, when the probe ended. A probe
that `failed` (no launch answered) is not kept. A pool saved with another
image or size drops it. A set the record does not support is withdrawn by
the machines' engines, and a lease for it starts none of the pool's
machines. A record that found no browser at all holds only while a machine
made before it lives: once those are gone, a lease starts one machine, and
its own probe decides. Saving a pool that asks for such a set still
succeeds, and the `POST` or `PUT` answer carries `warnings`:

```json
{
  "name": "pve-browsers",
  "type": "browsers",
  "labels": [],
  "browsers": { "generic": 2, "gpu": 1, "videoDecode": 0, "hevc": 0 },
  "warnings": [
    "The pve-browsers pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered"
  ],
  "…": "…"
}
```

**Each machine's browsers.** A ready machine of a browser pool is listed
with `browsers: { offered, leased }`, each set's count as the mesh lists
the machine's engine: the browsers it offers now, and those held by a
lease or by a reservation whose window has not begun. The listing reads
them from the master's view of the mesh, which it keeps while a browser
pool or a ready browser machine exists, and makes no read of its own.

**Busy, drain and retire.** A machine with a browser under a lease, or
under a reservation whose window has not begun, is busy and does not
retire idle; its idle time starts when its last lease ends. So is one the
master cannot read the leases of (its view of the mesh failed or is over
2 minutes old, or the machine's hub is unreachable), until its link has
been closed for longer than `ttlMinutes`. Before a machine retires, it
drains: its counts are pushed as 0, and once its node has applied that
push the master waits 2 s and reads its leases. A lease found then
cancels the retire, and the counts are pushed back (`Retire of <pool>
machine <id> cancelled: a lease landed while it drained`); a push not
applied puts the retire off to the next pass. A machine with no link to
the master has no lease to wait for and retires at once.

**End of life.** A machine's life ends after the `maxHoursPerNode` its pool
had when it was made, counted from when it was ready; a NoMac machine's ends
with its session, that long after it was made. With under 10 minutes left it offers no new browser. Every
lease and reservation on it ends before then: its node's
`leaseMaxSeconds` is its remaining life less 8 minutes (60 s at least),
pushed again as it shrinks, and a reservation may start at most a minute
ahead. When its life ends it retires, busy or not.

```ts
import type { Pool } from "@mason/api";

export const browserPool: Pool = {
  name: "pve-browsers",
  type: "browsers",
  account: "host:3f2a9c1d",
  provider: "proxmox",
  region: "local",
  size: "1c-2g-20d",
  image: "9000",
  labels: [],
  maxNodes: 2,
  slots: 1,
  ttlMinutes: 30,
  maxHoursPerNode: 24,
  cpus: 1,
  memoryGb: 2,
  diskGb: 20,
  browsers: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
  browserProbe: {
    supported: ["generic"],
    browser: "Chrome/131.0.6778.86",
    at: 1793450000000,
  },
  machines: [
    {
      id: 52,
      state: "ready",
      address: "vm:mason-pool-ab12cd34ef-pve-browsers-52:9310",
      name: "mason-pool-ab12cd34ef-pve-browsers-52",
      browsers: {
        offered: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
        leased: { generic: 1, gpu: 0, videoDecode: 0, hevc: 0 },
      },
    },
  ],
};
```

### VM hosts

A worker on an Apple silicon Mac (Tart) or on a Proxmox VE node is a VM
host: it reports what it has free in its inventory, and pools and test
machines (section 20) make VMs on it through its link. A VM host's machines
cost $0 and count toward no budget. A request to a host's routes is 404 `No
VM host <fingerprint>` for a node that reports none, and 409 `<fingerprint>
is offline` or `… is not a Mac` / `… is not a Proxmox node` otherwise.

| Method and path                                  | What it does                                                                                     | Permission     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------- |
| `GET /api/v2/cloud/vm-hosts`                     | `VmHostView[]`: each host's `fingerprint`, `name`, `online` and `facts`, fresh from an online host, else its last report. | `nodes.read`   |
| `POST /api/v2/cloud/vm-hosts/:fingerprint/tart`  | Installs Tart on a Mac, Homebrew first when missing. Answers `{ok, error?, log, facts?}`.         | `nodes.change` |
| `POST /api/v2/cloud/vm-hosts/:fingerprint/proxmox` | Set up Proxmox: `{storage, bridge}`. Answers `{ok, error?, steps, facts?}`.                    | `nodes.change` |
| `POST /api/v2/cloud/vm-hosts/:fingerprint/templates` | Add template: `{distro}` (`ubuntu-24.04` or `debian-13`). Answers `{ok, error?, steps, facts?}`. | `nodes.change` |
| `PUT /api/v2/cloud/vm-hosts/:fingerprint/wan/:ip` | Adds one of a Proxmox node's public addresses with its virtual MAC, `{mac}`, or changes its MAC. The address must lie in the public bridge's subnet. Answers `{ok, error?, steps, facts?}`. | `nodes.change` |
| `DELETE /api/v2/cloud/vm-hosts/:fingerprint/wan/:ip` | Removes the address. Answers `{ok, error?, steps, facts?}`.                                  | `nodes.change` |

A step that fails answers 200 with `ok: false`, the `error`, and what was
done (`log` or `steps`), since some of it may have been. `storage`,
`bridge` and `distro` are Proxmox names; any other is 400.

#### Public addresses

A provider's additional IPv4 addresses, each routed to a virtual MAC of its
own on the node's network (Hetzner's single additional IPs, for instance),
can be given to the node's VMs. The README's Proxmox section has the
node's side: its public interface bridged into a bridge that holds its main
address, and the datacenter firewall on. The `wan` routes add, change and
remove them, one at a time, in the token file the worker reads (`<data
dir>/vmhost/proxmox-token`); nothing on the node's network changes, then or
when an address moves from one VM to another. The first address grants
Mason's user and the node's token `PVESDNUser` on
`/sdn/zones/localnetwork/<bridge>`; removing the last revokes the token's
entry. The steps read `Added <ip> with the virtual MAC <mac>`, `Changed
<ip>'s virtual MAC to <mac>`, `Removed <ip>`, `Granted PVESDNUser on …`
and `Revoked PVESDNUser on …`. The same address with the same MAC changes
nothing; a MAC is stored in lower case.

The master refuses before it asks the node: 403 for a caller without
`nodes.change`; 409 for a Mac, a node not set up (`<node> is not set up for
Mason yet: run Set up Proxmox first`) or offline; 409 `<ip> is a public
address of <other node>` or `<mac> is the virtual MAC of <ip> on <other
node>`, since an address belongs to one node; and, for a `PUT` with another
MAC or a `DELETE`, 409 `<ip> of <node> is leased to <holder>` while a
machine holds it (`test machine <id>` or `<pool> · <id>`). A body without a
`mac` is 400. The node refuses with a 200 `{ok: false, error, steps: [],
facts}`:

- `<node>'s default route is not on a bridge: bridge its public interface
  first (README, Proxmox)`;
- `<node>'s public addresses are on <bridge>, which no longer holds its
  default route: remove them first`, for an add or a change (the same MAC
  included) after the route has moved to another bridge; a removal keeps
  the rest on their bridge;
- `VMs without a public address use <bridge>, the public bridge: choose a
  private bridge in Set up Proxmox first`;
- `<ip> is not an address for VMs in <bridge>'s network <cidr>`: an
  address outside the bridge's network, its network or broadcast address,
  the node's own address or its gateway, or not IPv4;
- `<mac> is not a unicast MAC address`, `<mac> is already <iface>'s own
  MAC` and `<mac> is already the virtual MAC of <ip>`;
- `The datacenter firewall is off, so <node> cannot keep VMs to their own
  addresses. …`, which names the accept rules to add first (TCP 9310 from
  the Mason master, SSH and 8006 from where the nodes are managed), and
  `The datacenter firewall's ebtables option is off, so VMs could answer
  ARP for other addresses`;
- `<ip> is being given to a VM on <node>` or `<ip> is held by VM <vmid> on
  <node>`, for a change or removal of an address a VM has.

A removal skips the firewall checks. A VM with an address gets the
firewall's IP and MAC filters for that address and MAC alone, so it cannot
send as a neighbour. The worker refuses (`capacity`) every create or
restore with an address, and the start of a stopped VM that holds one,
while the firewall or `ebtables` is off or the bridge has lost the node's
default route: no VM runs on the public bridge with an address without
its filters.

```ts
import type { ProxmoxStepResult, ProxmoxWanRequest } from "@mason/api";

export const body: ProxmoxWanRequest = { mac: "02:50:56:01:0c:64" };

export const added: ProxmoxStepResult = {
  ok: true,
  steps: [
    "Added 198.51.100.136 with the virtual MAC 02:50:56:01:0c:64",
    "Granted PVESDNUser on /sdn/zones/localnetwork/vmbr0",
  ],
};
```

The listing answers a Proxmox node with addresses with `addresses`, each
address's `ip`, `mac` and `holder`: `{kind: "free"}`, `{kind: "test",
id}` (a test machine's lease), `{kind: "pool", pool, id}` (a pool
machine's), `{kind: "pair", name}` (a free address pair's, kept for the
requests that name it, section 21) or `{kind: "outside", vmid?}` (a VM that
holds it without a lease, Mason's or not). It is read from the node's
stored facts and the leases, never from the node.

```ts
import type { VmHostAddress } from "@mason/api";

export const addresses: VmHostAddress[] = [
  {
    ip: "198.51.100.135",
    mac: "02:50:56:01:0c:f3",
    holder: { kind: "test", id: "tm-abcdefghij" },
  },
  {
    ip: "198.51.100.136",
    mac: "02:50:56:01:0c:64",
    holder: { kind: "pool", pool: "pve-public", id: "41" },
  },
  { ip: "198.51.100.173", mac: "02:50:56:01:0c:84", holder: { kind: "free" } },
];
```

`facts` is a Mac's or a Proxmox node's:

- **Both**: `backend` (`tart` or `proxmox`), `cores`, `freeCores`,
  `memoryGb`, `subscribableGb` (the most one VM may have while none of
  Mason's runs), `freeMemoryGb` (the most a VM may have now), `keptGb`
  (kept for the host, Mason and the VMs running), `diskGb`, `freeDiskGb`,
  `vms` (every VM, Mason's or not: `name`, `os`, `cpus`, `memoryMb`,
  `running`, `mason`) and `images` (`id`, `label`, `os`, `ref`,
  `minDiskGb`, `pulled`).
- **A Mac**: `tartVersion` (null until Tart is installed), `brew`,
  `macosGuests` and `maxMacosGuests` (2). Its `images` are Mason's catalog
  of Tart images; one not `pulled` is pulled when a machine first needs it.
- **A Proxmox node**: `pveVersion`, `node`, `cluster` (null alone), `arch`,
  `setUp`, `storage` and `bridge` (null before setup), `storages` (`id`,
  `type`, `images`, `totalGb`, `freeGb`), `bridges`, `maxCpus` (the cores
  its other VMs leave), `zfsCacheGb`, `distros` (`distro`, `label`,
  `made`) and `wan`: null without public addresses, else `{bridge, cidr,
  gateway, addresses: [{ip, mac}], refusal}`, the addresses in numeric
  order. `refusal` says why no VM gets an address now (the bridge no longer
  holds the default route, or the datacenter firewall or its `ebtables`
  option is off; the worker's own sentence) and is null otherwise; while it
  stands, `cidr` (the node's own address and prefix) and `gateway` are
  null, so the master offers and leases none of the addresses. Its
  `images` are Mason's templates; `freeDiskGb` is the VM storage's. Each of
  its `vms` also has `vmid` and `wanIps`, the public addresses it holds.

A pool on a host is checked when it is saved: a Mac needs Tart (`<host>
has no Tart yet: install it from Add a pool on <host>, on the Cloud page,
first`) and a Proxmox node setup (`<host> is not set up for Mason yet: run
Set up Proxmox in Add a pool on <host>, on the Cloud page, first`). `cpus`
is 1 to the Mac's `cores` or the node's `maxCpus`, `memoryGb` 1 to
`subscribableGb`, and `diskGb` from the image's `minDiskGb` (rounded up to
10) to the host's `freeDiskGb`, since each VM's whole disk must fit what is
free when it is made. A stored pool whose host, image, `cpus`, `memoryGb`
and `diskGb` are unchanged is kept as it is, whatever its host now has free
or reports, so another pool or the budget can still be saved; a new or
changed one is checked afresh, and an error names its pool (`Pool <name>:
…`). A VM that does not fit when it is made (the other VMs running) waits,
its stage queued.

#### Screen sharing

`GET /api/v2/vnc/:pool/:machine` answers a VM host pool machine's
`{pool, machine, name, password}`, where `machine` is its ID or its VM's
name; a WebSocket upgrade on the same path then carries binary frames to the
VM's VNC server (Tart's, or Proxmox's `vncproxy`) through the host's link.
Both need a manager's API key (`nodes.change`) in `Authorization: Bearer`;
a browser session is not enough, and the upgrade without one is 401. An
unknown pool or machine is 404, a machine without a console 409. `mason
pools vnc <pool> <machine> [--port <n>]` does both: it listens on
127.0.0.1 and prints the `vnc://` address that opens Screen Sharing.

### Cloud hosts

A master makes at most one host on DigitalOcean. Making, reconciling and
removing it, and pairing or unpairing any host on the Nodes routes, need
`hosts.change` (administrators): the host decides where invitation links
open and receives the client hashes of host password sign-ins, which sign
in to the master too. A manager may still give it a Space.

| Method and path                            | What it does                                   | Permission        |
| ------------------------------------------ | ---------------------------------------------- | ----------------- |
| `GET /api/v2/cloud/hosts`                  | The cloud host, if any.                        | `settings.read`   |
| `POST /api/v2/cloud/hosts`                 | Records a host and starts making it. 201.      | `hosts.change`    |
| `POST /api/v2/cloud/hosts/:name/reconcile` | Checks the host again and continues making it. | `hosts.change`    |
| `POST /api/v2/cloud/hosts/:name/space`     | Gives the host a new Space for its builds.     | `settings.change` |
| `DELETE /api/v2/cloud/hosts/:name`         | Destroys the host.                             | `hosts.change`    |

`POST /api/v2/cloud/hosts` takes:

| Field     | Type                                                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | required: a slug, up to 40                                                                                                                                                 |
| `account` | required: a DigitalOcean cloud account                                                                                                                                     |
| `region`  | required, 2–20 lowercase letters, digits and dashes                                                                                                                        |
| `size`    | required, 2–40 of the same                                                                                                                                                 |
| `image`   | default `ubuntu-24-04-x64`                                                                                                                                                 |
| `dns`     | `{ "domain": "example.test", "name": "builds" }`: a record in a domain the account's DNS holds (`@` for the domain itself); the host then gets a Let's Encrypt certificate |
| `space`   | `{ "bucket": "mason-builds", "region": "sfo3" }`: a new Space for its builds                                                                                               |

It is refused (400) when the master already has a host, the name is taken,
the account is not DigitalOcean, the domain is not in the account, or the
master has no GitHub release for the host to install.
It is refused (409) in an account whose key no administrator entered
(see [Cloud accounts](#cloud-accounts)).

The routes answer the host's record: its `name`, `account`, `region`,
`size`, `image`, `state` (`creating`, `installing`, `pairing`, `ready`,
`updating`, `error`, `removing`), `error`, `address`, `fingerprint`,
`version`, `origin`, DNS and Space fields, `labels`, `pairing` (whether it
still waits to pair) and `certificate` (`internal`, `waiting` or `trusted`).
Pairing and Space secrets are never shown.

The host's DigitalOcean firewall, which Mason writes when it makes the
host, again after the master restarts and whenever the master's address
changes, opens ports 80 and 443 to everyone and SSH (22) and
the link port to the master's public address only, so SSH from the
master's network keeps working (SSH keys are still the operator's to
install). A cloud node's firewall opens only the link port to the master.

- **`…/space`** takes `{ "bucket", "region" }`, a bucket of 3–63 lowercase
  letters, digits and dashes and a Spaces region such as `sfo3`. The host's
  storage switches to the Space once it exists. An administrator's request
  makes the Space at once; a manager's is stored, and the next check of the
  host (the master's, every ten minutes, or an administrator's reconcile)
  makes it, so a manager never sets a reconcile going.
- **`DELETE`** takes `{ "confirm": "<the host's name>", "deleteSpace": true }`
  and answers `null`. It destroys the droplet, firewall and the DNS record
  Mason made, and unpairs the host. The Space and its builds stay unless
  `deleteSpace` is `true` (or `"delete"`).

### Cloud nodes

Permanent workers the master keeps on DigitalOcean, as many as needed.

| Method and path                            | What it does                              | Permission        |
| ------------------------------------------ | ----------------------------------------- | ----------------- |
| `GET /api/v2/cloud/nodes`                  | The cloud nodes.                          | `settings.read`   |
| `POST /api/v2/cloud/nodes`                 | Records a node and starts making it. 201. | `settings.change` |
| `POST /api/v2/cloud/nodes/:name/reconcile` | Checks the node again.                    | `settings.change` |
| `DELETE /api/v2/cloud/nodes/:name`         | Destroys the node.                        | `settings.change` |

`POST` takes `name`, `account`, `region`, `size` and `image` as for a host,
plus `type` (the node type, a slug; default `cloud`) and `labels` (up to 20
lowercase labels, as a list or comma-separated; default `["builder"]`). The node gets
its type and labels once it pairs. `DELETE` takes `{ "confirm": "<name>" }`.
Answers are records in the cloud hosts' shape.

## 10. Storage

Where the host keeps builds and saved artifacts: its disk, or DigitalOcean
Spaces. Every Space Mason has used is a storage location that keeps serving
the builds in it; one location takes new builds. All routes check
`settings.change`, except `GET`, which checks `settings.read`.

| Method and path                          | What it does                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/storage`                    | The `storage` setting and every location, with the files and bytes the host holds in each when the host answers within 5 s. |
| `POST /api/v2/storage/space`             | Adds a Space by URL and key, after checking the key can write, read and delete in it.                                       |
| `POST /api/v2/storage/space/new`         | Makes a new Space and a key limited to it in a DigitalOcean cloud account.                                                  |
| `POST /api/v2/storage/disk`              | New builds go to the host's disk.                                                                                           |
| `POST /api/v2/storage/locations/:id/use` | New builds go to this location (`disk` for the disk).                                                                       |
| `DELETE /api/v2/storage/locations/:id`   | Removes a Space and its builds from Mason.                                                                                  |

- **`space`** takes
  `{ "url": "https://mason-builds.sfo3.digitaloceanspaces.com",
"accessKeyId": "…", "secretAccessKey": "…", "use": true }`. The URL may
  also be the region endpoint with the bucket as its path or in `bucket`.
  `secretAccessKey` may be `{ "keep": true }` to reuse the stored one.
- **`space/new`** takes `{ "account": "do-main", "bucket": "mason-builds",
"region": "sfo3", "use": true }`. The region is one with Spaces: `sfo3`,
  `nyc3`, `ams3`, `fra1`, `lon1`, `sgp1`, `syd1`, `blr1`, `tor1`, `atl1`.
- With `"use": false` both only remember the location; otherwise new builds
  go there. Both answer the `storage` setting, and save nothing (400
  `Nothing was saved: …`) when a check or a step fails.
- A location answers as `{ "id", "kind", "active", "bucket", "region",
"endpoint", "origin", "bucketOwned", "account", "host", "addedAt",
"addedBy", "usage" }`; `kind` is `disk` or `space`.
- **`DELETE`** takes `{ "confirm": "<bucket>" }` and answers
  `{ "files", "bucketDeleted" }`. It deletes the bucket and key only when
  Mason made them. Refused (400) for the disk, for the location that takes
  new builds, and while the host does not answer.

## 11. Backups

The master pushes encrypted snapshots of its database to a git repository,
each as many small files, so a backup uploads only what changed since the
last one. A snapshot is a directory:

| File                                | What it holds                                                                                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.enc`                      | The time of the backup, and every other file with its SHA-256.                                                                                 |
| `schema.enc`                        | The tables' and indexes' definitions, with no rows.                                                                                            |
| `tables/<table>.enc`                | A table's rows, when they fit in 256 KiB. An empty table has no file.                                                                          |
| `tables/<table>/<first>-<last>.enc` | A larger table's rows from one row ID to another, up to 256 KiB (a longer row is a file by itself). New rows leave the files before them alone. |

Each file is encrypted with the backup key. `latest/` is the newest snapshot
and `daily/YYYY-MM-DD/` the last one of each day. One commit holds all of a
backup's files, which are of one moment. A file whose rows did not change
keeps its git blob, and the days share it. Left out is what a restored
master makes again: sign-in sessions and lockouts, the change log that hosts
follow, the copies of runs' Masonfiles (a restored master reads one from the
project's repository), the browsers that get [pop-ups](#pop-ups) (each puts
itself back when its person signs in), and what a worker reports of itself on connecting.
The reports of quarantined workers stay, and so do those of every node that
can host VMs, with or without one: every Proxmox node, and every Mac with
Apple silicon that is not itself a VM, Tart installed or not. Only a small
part of such a report counts towards the 256 KiB, so
`tables/worker_inventory.enc` can be larger, by the size of the reports. The
first backup after an upgrade that migrates the database uploads every file
once. An older master kept a whole snapshot in one file, `latest.enc` or
`daily/YYYY-MM-DD.enc`. Those still restore; the first backup in parts
removes `latest.enc`, and the older days stay until their 30 days are over.

The master keeps no clone of that repository: each backup fetches the
branch's last 5 commits without their files (`--depth 5 --filter=blob:none`)
into a directory in its scratch space, commits the snapshot, pushes, and
deletes the directory, whether the push succeeded or not. When those 5 commits do not reach the last head the
master pushed or saw, it fetches the whole history, still without files,
so every commit on the branch is checked to be its own. A `backup-repo`
clone an older master left in the data directory is deleted, and so are
work directories and clones a master that stopped mid-backup left in
scratch. The repository must allow partial clone, as GitHub does; a
self-hosted bare repository needs `git config uploadpack.allowFilter true`,
and without it each backup downloads the files in those commits (the
master logs this once). The first backup of each month starts a new history
that carries the last 30 days' daily snapshots. It pushes them as a thin pack
against the branch's head, so it neither downloads nor sends them again,
and it replaces the branch only if no one pushed to it since the master
checked it.

| Method and path                        | What it does                                                                   | Permission        |
| -------------------------------------- | ------------------------------------------------------------------------------ | ----------------- |
| `GET /api/v2/settings/backup`          | The `backup` setting and the backup status; the backup key for administrators. | `settings.read`   |
| `PUT /api/v2/settings/backup`          | Configures backups.                                                            | `settings.change` |
| `POST /api/v2/settings/backup/confirm` | Records that an administrator stored the backup key.                           | `backups.key`     |
| `GET /api/v2/backups`                  | The backup status.                                                             | `backups.run`     |
| `POST /api/v2/backups`                 | Takes a backup now.                                                            | `backups.run`     |

`PUT` takes:

| Field             | Type                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `repository`      | a git URL such as `git@github.com:example/mason-backup.git` (SSH or HTTPS), up to 500 characters                             |
| `branch`          | a branch name (default `master`)                                                                                             |
| `auth`            | `deployKey` (default: the master's own SSH key, made once) or `github` (its GitHub connection)                               |
| `debounceSeconds` | optional, 10 to 3600 (default 1800): how long after the previous backup any change backs up (a settings edit on this debounce; runs and builds at the next half-hourly check, on the same debounce); a `PUT` without it keeps it |

The setting answers with the deploy key's public half as `deployKey`, to add
to the repository, together with the status:

```json
{
  "repository": "git@github.com:example/mason-backup.git",
  "branch": "master",
  "auth": "deployKey",
  "deployKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyOnly",
  "configured": true,
  "backedUp": true,
  "lastSuccess": {
    "at": 1793450000000,
    "commit": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
    "kind": "commit",
    "auth": "deployKey"
  }
}
```

Once backups are configured, an administrator also gets `backupKey` (the key
that opens the snapshots) and `keyConfirmed`. `confirm` answers
`{ "keyConfirmed": true }`; 400 when backups are not configured or the caller
has no account (a key with no creator). `GET /api/v2/backups` and
`POST /api/v2/backups` answer the status; `POST` waits for the backup, and is
400 when backups are not configured. The status fields:

| Field           | What it says                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `configured`    | Whether the `backup` setting is saved.                                                                                                  |
| `backedUp`      | Whether the latest backup pushed, or found nothing changed since the last push and the branch still ending at it.                       |
| `lastSuccess`   | The last push: `at`, `commit`, `kind` (`commit`, or `orphan` for the first backup of a month) and `auth` (`deployKey` or `github`).     |
| `lastUnchanged` | The newest backup that found nothing changed: `at`, and `commit`, the branch's head it saw. Present only when newer than `lastSuccess`. |
| `nextAt`        | When the next scheduled backup runs, while one is scheduled.                                                                            |
| `lastFailure`   | The newest failed backup: `at` and `error`, git's reason.                                                                               |

Before a backup seals anything it takes a keyed digest of the snapshot's rows
(HMAC-SHA-256 under a key derived from the backup key), one for each file and
one over them all. They cover what the snapshot holds, except columns that
only record when something was last looked at, such as a node's last
connection, and a VM host's changing figures, such as its free memory. A backup whose digest matches the last push's pushes nothing: it
checks with `git ls-remote`, through the same deploy key or GitHub connection
a push uses, that the branch still ends at that push, and is recorded as
unchanged. A revoked key or a removed repository therefore still fails the
backup, and a branch that was deleted or moved is pushed again. A backup that carries a project secret
change always pushes.

### When a backup runs

- **A project secret** saves only once the backup carrying it is pushed; a
  failed push refuses the change, and nothing is saved.
- **A settings edit** (any settings area, people, groups, API keys, projects
  with their apps and rules, storage locations, build-number seeds, Apple
  certificates, nodes paired, assigned or removed, cloud hosts and nodes, an
  import) backs up at once when the previous backup finished
  `debounceSeconds` ago or more; otherwise one backup runs `debounceSeconds`
  after the previous one, and later edits join it, so a steady stream of
  edits backs up every 30 minutes by default. No edit waits on git. Once a
  save makes a deploy key (the first `deployKey` save, or a switch back from
  `github`), or keeps it for a new `repository`, edits do not back up, since
  the key cannot be on that repository yet, until a backup succeeds there
  with it, through the key or the GitHub connection it falls back to: the half-hourly check, `POST /api/v2/backups`
  (Back up now) or a project secret change. An edit made while the master is
  stopped (`mason import`, the first admin) backs up as the master next
  starts, even when a later retry or debounce was due, and so does one that
  was due when it stopped.
- **A failed backup** shows in the master's notices and is retried after 1,
  2, 4, 8 and 16 minutes, then every 30 minutes, until one succeeds; `nextAt`
  says when.
- **Every half hour** the master checks for whatever else changed (runs,
  builds, their history) and backs it up on the same debounce as an edit:
  at once when the previous backup finished `debounceSeconds` ago or more,
  otherwise that long after it.

Each of these but the project secret is a plain backup, as is
`POST /api/v2/backups` and `mason backup`: it pushes only when the digest
changed, and otherwise checks the branch with `git ls-remote` and is recorded
as unchanged.

## 12. Settings

Settings areas share two routes; each area checks its own values. Secret
fields are write-only: reads show them as `{ "set": true }`, and a write may
send `{ "keep": true }` to keep the stored value.

| Method and path                              | What it does                                        | Permission        |
| -------------------------------------------- | --------------------------------------------------- | ----------------- |
| `GET /api/v2/settings/:area`                 | An area's value.                                    | `settings.read`   |
| `PUT /api/v2/settings/:area`                 | Replaces an area's value; answers it as `GET` does. | `settings.change` |
| `PUT /api/v2/settings/signIn/methods/:id`    | Adds or changes one sign-in method.                 | `signIn.change`   |
| `DELETE /api/v2/settings/signIn/methods/:id` | Removes one sign-in method.                         | `signIn.change`   |
| `PUT /api/v2/settings/nodeTypes/:type`       | Adds or changes one node type.                      | `settings.change` |
| `DELETE /api/v2/settings/nodeTypes/:type`    | Removes one node type.                              | `settings.change` |
| `PUT /api/v2/settings/cloud/budget`          | Sets the one monthly cloud budget.                  | `settings.change` |

An unknown area is 404. Changing `signIn`, `master`, `host` (all of it:
`origin` and `workerOrigin`) or `cluster` also needs `signIn.change`
(administrators): a sign-in method decides who signs in
as whom, and invitation links open at the host's or master's origin, so a
manager may not change them; the Settings page shows managers their
values without editors. A cloud host the master makes still sets `host`
itself. In `cloudAccounts`, changing the key of, or removing, the account
a cloud host was made in needs `hosts.change`. The areas:

| Area            | Value                                                                                                                                                                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`          | `{ "origin": "https://builds.example.test", "workerOrigin"? }`: the host's public HTTPS origin, and an origin cloud machines reach it at. An `offlineGraceHours` sent here by an older client is ignored and not stored.                                                                                        |
| `cluster`       | `{ "offlineGraceHours": 72 }`: hours (1–720, default 72) the host serves from its cache, and a worker honours its copy of the keys, without reaching the master. It reads as the default until saved. A host one release behind reads it from `host`, where the master adds it.                                 |
| `master`        | `{ "origin": "https://mason-admin.example.test:9300" }`: the master's own public HTTPS origin, where sign-in providers return the browser to the master's pages. `{}` (or an empty `origin`) offers only username and password on the master. It stays on the master.                                           |
| `github`        | `{ "kind": "token", "token" }`, `{ "kind": "app", "appId", "installationId", "privateKey" }`, or `{ "kind": "ssh" }` (the master makes a key; send `"privateKey": { "keep": true }` to keep it). A token or App is checked with GitHub on save.                                                                 |
| `signIn`        | `{ "methods": [ … ] }`: OIDC or OAuth 2 providers the host offers, and the master too once `master` is set (below).                                                                                                                                                                                             |
| `storage`       | `{ "driver": "disk" }`, or `{ "driver": "s3", "s3": { "endpoint", "bucket", "region", "accessKeyId", "secretAccessKey" } }`. The [Storage](#10-storage) routes are the usual way to change it.                                                                                                                  |
| `backup`        | Served by the [Backups](#11-backups) routes.                                                                                                                                                                                                                                                                    |
| `nodeTypes`     | `{ "<type>": { "software", "settings", "diskThresholdGb", "androidLicensesAccepted" } }` (below).                                                                                                                                                                                                               |
| `cloud`         | `{ "monthlyBudget": 200, "pools": [ … ] }`. The [Pools](#pools) routes change one pool at a time.                                                                                                                                                                                                               |
| `cloudAccounts` | `{ "accounts": [{ "id", "name", "provider", "key" }] }`. The [Cloud accounts](#cloud-accounts) routes change one at a time.                                                                                                                                                                                     |
| `apple`         | `{ "appleId", "teams": { "<team ID>": { "name", "issuerId", "keyId", "privateKey" } } }`: the Apple ID for Xcode downloads, and an App Store Connect key per team (`issuerId` a UUID, `keyId` ten characters, `privateKey` the `.p8` contents). A field left out keeps what is stored; `null` clears `appleId`. |
| `buildNumbers`  | `{ "countBase": 0 }`, 0–9999.                                                                                                                                                                                                                                                                                   |
| `testDevices`   | The [engine settings](#engine-settings) every node gets: `leaseMaxMinutes`, `reservationLeadHours`, `appleTeam`, `aiChecks` …; changing it needs `testDevices.manage`.                                                                                                                                          |
| `testSecrets`   | The write-only [test secrets](#test-secrets) nodes use; changing it needs `testDevices.manage`.                                                                                                                                                                                                                 |
| `webPush`       | `{ "publicKey", "privateKey" }`: the key pair the master signs [pop-ups](#pop-ups) with. The master makes it; `privateKey` is never shown, and a write is refused (400).                                                                                                                                        |

### Sign-in methods

**`PUT /api/v2/settings/signIn/methods/:id`** takes one method; its `id`
comes from the path (a lowercase provider ID such as `google`). Fields the
dashboard does not show stay as stored when the type is unchanged. With
`"create": true` it refuses (400) to replace a method of that ID. Unknown
fields are refused.

| Field                                                        | Type                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `type`                                                       | `oidc` or `oauth2`                                                           |
| `name`                                                       | up to 80 characters                                                          |
| `issuer`                                                     | an HTTPS URL                                                                 |
| `clientId`                                                   | up to 256 characters                                                         |
| `clientSecret`                                               | up to 4096 characters, or `{ "keep": true }`                                 |
| `enabled`                                                    | boolean (default `true`); a disabled method is kept but not offered          |
| `authentication`                                             | `post` (default) or `basic`                                                  |
| `switchParameters`                                           | up to 8 extra authorization parameters for switching accounts                |
| `signingAlgorithm`                                           | `oidc` only: `RS256` (default), `ES256` or `EdDSA`                           |
| `authorizationEndpoint`, `tokenEndpoint`, `userinfoEndpoint` | `oauth2` only: HTTPS URLs                                                    |
| `scopes`                                                     | `oauth2` only: a list                                                        |
| `claims`                                                     | `oauth2` only: `{ "subject", "name", "email", "emailVerified" }` claim names |

`DELETE` removes the method; 404 when there is none. Both answer the
`signIn` area, client secrets shown as `{ "set": true }`.

Each method is registered with its provider once per place it is offered,
with these redirect (callback) URLs, which the Settings page's Sign-in card
lists for each method:

- the host: `<host origin>/auth/callback/<id>`, for example
  `https://builds.example.test/auth/callback/google`;
- the master, when the `master` setting is set:
  `<master origin>/auth/callback/<id>`, for example
  `https://mason-admin.example.test:9300/auth/callback/google`.

Only the browser visits the provider and these URLs; the master makes the
outbound token and user-info requests. So a master reachable only on an
internal network can still offer a provider: give it a name in a public
domain (Google refuses bare host names and IP addresses in redirect URIs)
that resolves, for the people who use it, to its private address, and make
sure their browsers trust its certificate (for example a certificate for
that name, or the master's own one installed as trusted). The master must
reach the provider's HTTPS endpoints.

### Node types

**`PUT /api/v2/settings/nodeTypes/:type`** takes one type's definition; the
type name is 1–40 lowercase letters, digits and dashes. With
`"create": true` it refuses (400) to replace an existing type. It keeps a
stored Android licence acceptance and does not record a new one: that takes
`PUT /api/v2/settings/nodeTypes` with every type, and
`"androidLicensesAccepted": true` on the one accepted.

```json
{
  "software": {
    "xcode": ["16.4", "26.0"],
    "xcodeDefault": "26.0",
    "allowBeta": false,
    "simulators": ["iOS 26.0"],
    "commandLineTools": true,
    "rosetta": false,
    "brew": { "formulae": ["cocoapods"], "casks": [] },
    "apt": [],
    "dnf": [],
    "docker": false,
    "node": "22",
    "java": "17",
    "android": ["platforms;android-35", "build-tools;35.0.0"]
  },
  "settings": {
    "noSleep": true,
    "devToolsSecurity": true,
    "automationMode": false
  },
  "diskThresholdGb": 40
}
```

`software` may also name `rust`, `python`, `go` and `ruby` versions. Lists
hold up to 100 names. `diskThresholdGb` (default 40) is the free disk below
which unused Xcodes and runtimes are removed. `DELETE` removes the type; 404
when there is none. Both answer the `nodeTypes` area.

### Cloud budget

**`PUT /api/v2/settings/cloud/budget`** takes `{ "monthlyBudget": 300 }`,
dollars per calendar month across pools, test machines, test storage and
Device Farm, and keeps the pools and `deviceFarm`. It answers the `cloud`
area.

The month's spend counts pool machine time, snapshot storage, test
machines' time (section 20) and their snapshots (section 22), test
storage's stored bytes (section 19) at $0.02 per GiB-month, and Device
Farm's sessions (Device Farm, below). A test machine, snapshot or test
Space create reads it when it is asked, and is 409 with the budget's
sentence (below) once it is at or over the budget, or 503 `The
monthly cloud budget cannot be checked: <why>` when a part of it cannot be
read. Creates are checked one at a time. A test machine's create checks
before any provider is asked, then reserves its first hour at the
resolved size's price for two minutes, until its own row's hours count
it: it is refused with the same 409 when that hour would pass the budget,
so of several concurrent creates only those the budget covers are made.
A reservation is released at once when the create is refused after it. A
snapshot and a test Space check with $0 and reserve nothing. Live
reservations count in the spend the pools read and in
`GET /api/v2/cloud/budget` as `pending`. A $0 budget is spent from the
start. The pools read
it every 15 seconds while there is a pool or anything has spent this month:
at or over the budget they start no machine and retire idle ones, and
while it cannot be read they start no machine; Device Farm launches no new
phone while either holds.

**The refusal.** One sentence says that the budget is spent, wherever it
holds something back: a create's 409, a Device Farm lease's, the reason a
stage or a browser lease waits, and the notice.

- `The monthly cloud budget of $<n> is spent. It resets on <YYYY-MM-DD> at
  00:00 UTC; an administrator can raise it in Settings, under Cloud budget`:
  the date is the first day of the next month.
- `The monthly cloud budget of $0 is spent. An administrator can raise it in
  Settings, under Cloud budget`: no reset opens a $0 budget.

**In `mason status`.** The master prints what the month has been charged and
what is left, as its last read found them: `Cloud budget: $812.40 of $1000
spent this month, $187.60 left`, or `$12.00 over`. With `--json` the same
words, without the label, are `cloudBudget`. There is no line while nothing
has been spent or the spend cannot be read, nor on a worker or a host.

**The warnings.** The same read warns managers and administrators, in the
master's notices (`GET /api/v2/notifications`, `mason status`) and as
`notice` in `GET /api/v2/cloud/budget`, when the month's spend is at or past
80% and 95% of the budget. 50% warns only when it was reached on days 1 to
10 of the month; reached on day 11 or later, it warns nobody. Test storage
in those ten days' spend is priced at its size when the master reads them,
which is after day 10 and again after each restart, so storage that has grown
since can bring that warning late. Days are counted in UTC, as the month is.
There is one line, for the highest threshold passed, with the day the budget
runs out if the rest of the month costs what it has so far, or that it lasts
until the reset:

- `Cloud spend this month is $812.40 of the $1000 budget, past 80%; at this
  rate it is spent on 2026-12-19 (UTC)`
- `Cloud spend this month is $960.00 of the $1000 budget, past 95%; at this
  rate it lasts until the reset on 2027-01-01 (UTC)`

At the budget the line is the refusal's sentence (above), and while the
spend cannot be read it says so. The line goes when the month turns, or when
the budget is raised above the threshold. The warnings count what has been charged:
unlike the refusal, they leave out reservations.

While a $1-an-hour machine's first hour is held, `GET /api/v2/cloud/budget`
answers each kind's share and the hold:

```ts
import type { CloudBudget } from "@mason/api";

export const reserved: CloudBudget = {
  monthly: 200,
  spent: 19.5,
  pools: 10,
  testMachines: 5,
  testStorage: 1.5,
  pending: 1,
  addressPairs: 0,
  deviceFarm: {
    dollars: 2,
    minutes: 12,
    sessions: 2,
    running: 0,
    byAccount: {},
  },
};
```

### Device Farm

`cloud.deviceFarm` names the one `aws` account (section 9, AWS accounts)
whose Device Farm phones the master's engine serves, or `null` for off,
and keeps Device Farm's limits for each `aws` account. An account with no
entry uses the defaults. The master pushes the active account's key and
limits to its own engine only (section 18, Cloud devices).

| Method and path                         | What it does                                                                                                                          | Permission        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `GET /api/v2/settings/cloud/deviceFarm` | `DeviceFarmView`: the setting, each `aws` account's limits and month, the engine.                                                     | `settings.read`   |
| `PUT /api/v2/settings/cloud/deviceFarm` | Applies a `DeviceFarmChange`, keeping the rest of the `cloud` area; answers the view once the change's push to the engine has landed. | `settings.change` |

`DeviceFarmLimits`, an account's entry:

| Field                | Type                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `maxDevices`         | phones held at once, 0–20 (default 2); 0 launches none                                           |
| `idleReleaseMinutes` | a lease's idle release, 1–150 (default 10)                                                       |
| `sessionMinutes`     | the longest session, 5–150 (default 150, Device Farm's own limit)                                |
| `pricePerMinute`     | dollars a device minute, 0–10 (default 0.17, metered remote access)                              |
| `monthlyBudget`      | dollars of Device Farm a month on this account, 0–100000, or `null` (default): no cap of its own |

A change's `account` (absent: unchanged) must name an `aws` account, or be
`null`. Each entry of its `limits` replaces the fields it gives of that
account's entry (or of the defaults), and `null` removes the entry. A
refusal is 400 naming the field: `deviceFarm.limits.df.maxDevices is a whole
number from 0 to 20`.

```ts
import type {
  DeviceFarmChange,
  DeviceFarmSetting,
  DeviceFarmView,
} from "@mason/api";

export const change: DeviceFarmChange = {
  account: "df",
  limits: { df: { maxDevices: 3, monthlyBudget: 50 }, old: null },
};

export const setting: DeviceFarmSetting = {
  account: "df",
  limits: {
    df: {
      maxDevices: 3,
      idleReleaseMinutes: 10,
      sessionMinutes: 150,
      pricePerMinute: 0.17,
      monthlyBudget: 50,
    },
  },
};

export const view: DeviceFarmView = {
  setting,
  accounts: [
    {
      id: "df",
      name: "Device Farm",
      active: true,
      limits: setting.limits.df!,
      defaults: false,
      month: { dollars: 2.04, minutes: 12, sessions: 2, running: 1 },
    },
  ],
  engine: {
    configured: true,
    accessKeyId: "MPLE",
    project: "mason",
    maxDevices: 3,
    held: 1,
    budget: { open: true },
  },
  month: { dollars: 2.04, minutes: 12, sessions: 2, running: 1 },
};
```

`engine` is what the master's engine reports (the key id only as its last
four characters, after `…`), or `{ "error" }` when it could not be read.
Each account's `month` and the total `month` count this calendar month's
sessions in UTC: closed ones at their billed minutes, running ones for
their minutes so far, up to the session length the account had when the
session started (Device Farm stops a session there, so a row whose
release was missed stops growing; raising `sessionMinutes` later does not
move it). The hourly reconcile closes such a row at that length even while
Device Farm is off, and a release that arrives later (a session the
engine found orphaned after a restart) closes it there too, its estimated
minutes bounded by the length. A session recorded before Mason stored each session's
length uses its account's current one.

**The account's cap.** An account with a `monthlyBudget` stops launching
once its Device Farm spend this month reaches it: a new cloud lease is 409
`BUSY` `Device Farm account df has spent its monthly cap of $50`, and the
master's notices say `Device Farm account df has used 80% of its monthly
cap of $50` first. The one instance budget (Cloud budget, above) still
covers everything; the cap only closes the gate sooner for that account.

`mason cloud devicefarm` prints the view; `mason cloud devicefarm set
--account df` (or `--off`) changes the account, and `mason cloud
devicefarm limits df --max-devices 3 --monthly-budget 50` (or
`--no-monthly-budget`, or `--clear` for the defaults) its limits.

## 13. Apple

The master's Apple ID session (for Xcode downloads and team setup) and its
signing certificates and provisioning profiles. All routes need
`apple.change`. The password is write-only and the session never leaves the
master.

| Method and path                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/apple/signing`                 | What Settings shows: the Apple ID (`signedIn`, `needsCode`, `appleId`, `notice`), its teams with each configured team's key and current distribution certificate (`setup`), why a team's last setup failed (`failures`), the teams being set up now (`settingUp`) and the teams disconnected from this master (`disconnected`, and `disconnectedLabels`: each one's name and ID, signed in or not). `settings.read`. |
| `GET /api/v2/apple/session`                 | The Apple ID session's state.                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/v2/apple/session`                | Signs the Apple ID in; Apple usually asks for a code next.                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/v2/apple/session/code`           | Sends Apple's two-factor code.                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/v2/apple/session/resend`         | Asks Apple for a new two-factor code: signs the stored Apple ID in again with its stored password.                                                                                                                                                                                                                                                                                                                   |
| `GET /api/v2/apple/setup`                   | The teams the signed-in Apple ID belongs to.                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/v2/apple/setup`                  | Checks a team's signing again: its App Store Connect key and distribution certificate.                                                                                                                                                                                                                                                                                                                               |
| `POST /api/v2/apple/teams/:team/connection` | Takes `{ "connected": false }` to disconnect a team from this master, or `true` to connect it again, and answers `{ team, connected }`. A disconnected team signs nothing and gets no device, and nothing is made at Apple for it; its stored key stays. Connected again, the registered devices of its apps go to it. Needs no Apple ID session.                                                                    |
| `GET /api/v2/apple/certificates`            | The signing certificates, without private keys.                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/v2/apple/certificates`           | Imports or creates a certificate. 201.                                                                                                                                                                                                                                                                                                                                                                               |
| `DELETE /api/v2/apple/certificates/:id`     | Removes a certificate.                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /api/v2/apple/profiles`                | The provisioning profiles: `{ team, bundleId, distribution, platform, name, uuid, expiresAt }` each, `platform` being `ios`, `macos` or `tvos`.                                                                                                                                                                                                                                                                      |

- The session routes answer the state:
  `{ "appleId", "state", "since", "notice", "codeVia", "error" }`, `state`
  being `signedOut`, `needsCode`, `signedIn`, `expired` or `failed`.
  **`POST …/session`** takes `{ "appleId": "ada@example.test", "password":
"…" }` (`appleId` defaults to the stored one). **`…/session/code`** takes
  `{ "code": "123456" }`, six digits; 400 when no sign-in waits for a code.
  **`…/session/resend`** takes `{}`; 400 when no Apple ID and password are
  stored, or when the Apple ID is signed in and needs no code.
- Once the Apple ID is signed in (directly, or after the code), the master
  sets up in the background the teams it uses: the Apple ID's only team, or
  of several, those with a stored key or an app ID assigned to them (another
  is set up with `POST …/setup` or its button on Settings → Apple). Of
  those, each with no stored key, or whose last setup failed: the team's App
  Store Connect API key, then its
  distribution certificate, then the profiles of app IDs whose Apple setup
  was incomplete. The sign-in answers without waiting. Each setup is audited
  as `apple.setup` by the person who signed in. A failure (Apple's
  certificate limit, an Apple ID without the Admin role, a team without API
  access) becomes a notice naming the team and what to do, in `mason
status`, the dashboard and Settings → Apple, until a later setup of that
  team succeeds or the Apple ID no longer belongs to it.
- Apple answering 401 to any of the master's App Store Connect website calls
  moves the session to `expired`, with the call in `error`: sign in again.
  A 403 (the Apple ID's role or the team's API access) leaves the session
  signed in.
- **`GET …/setup`** answers `{ "keyName", "teams": [{ "id", "name" }] }`.
  **`POST …/setup`** ("Check signing again") takes `{ "team": "ABCDE12345" }`
  (optional with one team) and runs the same setup now: it keeps what still
  works and makes what is missing, then sets up the profiles of the team's
  app IDs that still lack them. It answers `{ "team": { "id", "name" },
"key", "keyId", "certificate" }`, where `key` is `created`, `kept` or
  `replaced` and `certificate` `created` or `kept`. 400 when the Apple ID is
  in no such team or Apple allows no more distribution certificates.
- **`POST …/certificates`** takes `team` (ten capitals and digits) and one
  of:
  - `p12` (base64) and its `password`;
  - `match`: `{ "repository", "passphrase", "branch" }`, a Fastlane Match
    repository (branch default `master`);
  - `create`: `development`, `distribution`, `developerIdApplication` or
    `developerIdInstaller`, made through App Store Connect.

  It answers what was imported or created, then sets up profiles for the
  team's app IDs that still lack them.

- A certificate: `{ "id", "team", "kind", "appleId", "serial", "name",
"sha1", "expiresAt", "source", "revoked" }`, `source` being `p12`,
  `match` or `created`. `DELETE` answers `null`; 404 for an unknown
  certificate.
- A profile: `{ "team", "bundleId", "distribution", "name", "uuid",
"expiresAt" }`.

## 14. Builds

The published builds a caller may see, and their files. Every route needs
`builds.read`, which every role has, from an API key or a browser session.

| Method and path                   | What it does                           |
| --------------------------------- | -------------------------------------- |
| `GET /api/v2/builds`              | Builds, newest first.                  |
| `GET /api/v2/builds/:id`          | One build.                             |
| `GET /api/v2/builds/:id/download` | The build's file, or a redirect to it. |

**Where they are answered.** The host answers these routes itself, from its
cache of the master's builds and from its storage, for API keys and for
people signed in on the host; it does not forward them. It keeps answering
while the master is unreachable, until the master has been away longer
than the `cluster` setting's `offlineGraceHours` (default 72), when it answers 503
`This Mason host has not reached its master for too long to serve builds`;
before its first sync it answers 503 `This Mason host is waiting for its
master`, as it does a key it does not hold when it was upgraded and its master has
not sent it the keys since (a master older than the host sends none). The master answers the same routes, for keys and its own
sessions, by relaying to the host over the link: the host decides what the
caller sees and serves the file, and a download streams from the host
through the master. With no host paired the master answers 503 `This
cluster has no host`, and with the host not connected, 503 `The host is not
connected`. Both answer the same builds for the same caller.

**Who sees what.**

- An `admin`, `manager` or `developer` sees every app's builds.
- A `tester` sees the builds of its groups' apps, as the host's catalog
  shows them, or of every app when a sign-in method admitted it. A
  tester-role key sees its creator's groups' apps; one with no creator sees
  none: a key made with `mason keys create`, or by another key through
  `POST /api/v2/keys`.
- A scoped key sees only builds whose app belongs to a project in its
  `projects` and whose branch matches its `branches`. A `project` query, or
  a build, outside them is 403 `This key does not cover that project or
branch`.

A build of an app the caller does not see is 404 `No such build`, like an
unknown one. Only ready, unexpired builds of enabled apps are listed.

### GET /api/v2/builds

Query, every field optional:

| Field      | Meaning                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------ |
| `project`  | A project slug.                                                                                  |
| `app`      | An app ID (`app.example.one`).                                                                   |
| `branch`   | A branch, exactly.                                                                               |
| `platform` | `ios`, `android`, `macos`, `windows` or `tvos`.                                                  |
| `variant`  | A variant name; empty (`variant=`) is the default variant, the file a stage published with none. |
| `run`      | A run's id: the builds that run published.                                                       |
| `latest`   | `1` keeps only the newest build of each app, branch, platform and variant.                       |
| `limit`    | 1–500, default 50, applied after the caller's apps and scopes.                                   |

A field that is invalid, or given twice, is 400 (`Invalid platform`).
Answers a list of builds in this shape:

```json
{
  "id": 41,
  "app": "app.example.one",
  "appName": "Example One",
  "project": "phones",
  "branch": "master",
  "platform": "android",
  "variant": "",
  "version": "1.2.3",
  "buildNumber": "42",
  "commit": "9c1e5a7f3b2d4e6f8a0b1c2d3e4f5a6b7c8d9e0f",
  "bundleId": "app.example.one",
  "format": "apk",
  "size": 18234112,
  "digest": "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4",
  "publishedAt": 1793450000000,
  "expiresAt": 1794659600000,
  "run": "5f0c2b9e-8d1a-4c3e-9a57-2f6d1e0b7c44",
  "download": "/api/v2/builds/41/download"
}
```

`digest` is the file's SHA-256. `project` is `null` for an app no project
owns, and `run` for a build no run published. A run's variants are separate
builds with the same `run`.

### GET /api/v2/builds/:id

The build, in the shape above.

### GET /api/v2/builds/:id/download

- A build on the host's disk answers 200 with the file and
  `Content-Type`, `Content-Disposition: attachment; filename="<app>-<version>-<buildNumber>[-<variant>].<format>"`,
  `Content-Length`, `Repr-Digest: sha-256=:<base64 SHA-256>:` and
  `ETag: "<hex SHA-256>"`.
- A build stored in a Space answers 302 with a `Location` signed to read
  the file straight from the Space for five minutes (which answers with the
  same `Content-Disposition` and `Content-Type`), `Cache-Control: no-store`, `Repr-Digest` and
  `ETag`. curl and browsers do not send the `Authorization` header on to
  the Space's host.
- `HEAD` answers the same headers without the file.
- 404 `The build’s file is no longer available` when the stored file is
  missing or its size is not the build's; 502 `The build’s storage is
unreachable` when the disk or Space cannot be read. A refusal is JSON,
  through the master too.

The host logs each download once its file is under way (`Build 41
downloaded by key 830f19 through the master`, or `Build 41 redirected to its
Space for …`); `HEAD` is not logged. Build reads are not audited.

## 15. The pages' reads

What the web app's pages show, as JSON. The master answers each read from
its database and **the host answers the same routes itself, from its
cache**, so they keep answering, read only, while the master is
unreachable; they never reach the forwarder. Both nodes answer them through
the same page-data code their pages use, so a page renders the same on
either. The caller is a session of that node, or an API key (on the host, a
key the host verifies itself); a key scoped to projects is refused (403)
where a read is not about one project. The host answers 503 before its
first sync and once past its offline grace window.

| Method and path                                            | What it answers                                                     | Permission                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------- |
| `GET /api/v2/status`                                       | The shell: the master's workers, the host's link, the banners.      | `builds.read`              |
| `GET /api/v2/notifications`                                | Approvals the caller may decide; the master's notices for managers. | `builds.read`              |
| `GET /api/v2/search?q=`                                    | ⌘K results.                                                         | `builds.read`              |
| `GET /api/v2/dashboard?platform=&project=`                 | Projects & apps.                                                    | `projects.read`            |
| `GET /api/v2/queue`                                        | The running and queued stages.                                      | `runs.read`                |
| `GET /api/v2/artifacts?project=&branch=`                   | The latest 50 runs with their build numbers and saved artifacts.    | `runs.read`                |
| `GET /api/v2/artifacts/runs/:id`                           | One run's stages, tests, published builds and saved artifacts.      | `runs.read`                |
| `GET /api/v2/runs/:id?include=graph,steps,history,details` | The run page.                                                       | `runs.read`                |
| `GET /api/v2/projects/:slug/overview`                      | A project's details.                                                | `projects.read`            |
| `GET /api/v2/projects/:slug/runs?branch=&app=&limit=`      | A project's or an app ID's Runs and builds.                         | `projects.read`            |
| `GET /api/v2/projects/:slug/apps/:appId`                   | An app ID and its build-number sequence.                            | `projects.read`            |
| `GET /api/v2/projects/:slug/masonfile/commits`             | The commits the Masonfile tab offers.                               | `projects.read`            |
| `GET /api/v2/projects/:slug/masonfile?commit=`             | The Masonfile at a commit.                                          | `projects.read`            |
| `GET /api/v2/account`                                      | The caller's own record.                                            | a session (a key gets 401) |

### Status, notifications and search

**`GET /api/v2/status`** answers `StatusInfo`: on the master `cluster`, its
workers (connected and idle, all of them, and whether every one is
connected); on a host `link`, whether it reaches its master, when it last
did, and whether it is past its grace window. `banners` holds what the shell
shows above every page: `testEndpoints` on a node with test endpoints, the
master's `backup` reminder for those with `settings.read` (and, for an
administrator who has not confirmed the backup key, that reminder), and a
host's `offline` banner while its master is unreachable. `cloudBudget`, on
the master and for those with `settings.read` (managers and administrators),
is the highest share of the monthly cloud budget passed that warns: `50`,
`80`, `95`, or `100` once it is spent (section 12, Cloud budget). It is
absent under all of them and while the spend cannot be read. While it is
absent only because a master that has just started has not read the spend
yet, `cloudBudgetPending` is `true` for the same callers, and a client keeps
the level it last had. On the master an administrator's answer also has
`appleNotice`, one sentence, while the Apple ID for Xcode downloads needs a
sign-in: its session lapsed, Apple asks for a code or refused it, or none is
signed in and a node type wants an Xcode. An API key needs `apple.change`
for it too. The `/live` `status` subscription sends the same object when it
changes, so a page hears of each threshold as it is passed.

```ts
import type { StatusInfo } from "@mason/api";

export const master: StatusInfo = {
  node: "master",
  cluster: { idle: 2, total: 3, healthy: true },
  banners: [],
  cloudBudget: 80,
};
```

```ts
import type { StatusInfo } from "@mason/api";

export const host: StatusInfo = {
  node: "host",
  link: { online: false, lastContact: 1793450000000, maintenance: false },
  banners: [
    {
      kind: "offline",
      text: "The Mason master is unreachable. You are seeing the last synced builds.",
    },
  ],
};
```

**`GET /api/v2/notifications`** lists the approvals waiting for the caller
(those whose roles include theirs, `admin` and `manager` when the approval
names none), and on the master, for managers and
administrators, its notices (the Apple ID's sign-in, the cloud budget,
node checklists, Apple setup, the backup reminder):

```ts
import type { NotificationItem } from "@mason/api";

export const notifications: NotificationItem[] = [
  {
    kind: "approval",
    text: "phones Release 4 (master) waits for your approval at ship",
    href: "/runs/1d0c6e2a",
  },
  { kind: "notice", text: "This master is not backed up" },
];
```

**`GET /api/v2/search?q=`** answers up to 20 results, each
`{ kind, label, detail, href }` (`kind` `project`, `app`, `run`, `commit` or
`branch`): projects, runs by number, commits by SHA prefix and branches for
developers and up; app IDs for everyone, a tester's opening Install apps.
The old `/search` keeps answering beside it.

### Projects & apps, the queue and Artifacts

**`GET /api/v2/dashboard`** answers `DashboardData`: the tiles (projects,
app IDs, success rate over the last finished runs, finished runs, storage
bytes), counts per platform, the filter, each project's card (repository,
webhook, latest commit, latest runs, and each app ID's latest build per
branch, push branches first, with how many branches have one), the queue,
the latest builds, each with the `run` that published it while that run is
kept, and, on the master only, `nodes`: its workers, each `idle`, `busy` or
`offline`, a busy one with the `run` it is working on. A cloud machine's
name carries its provider: `NoMac: <session>` or `DO: <droplet>`.

**`GET /api/v2/queue`** answers the queue panel's entries, as the `/live`
`queue` event carries them.

**`GET /api/v2/artifacts`** answers `{ project?, branch?, runs }`: each run
with its project, status, commit, times, the build numbers its published
builds carry, how many it published that the caller may see, and its saved
artifacts' count and bytes, with `projects` (every project's slug and
name) and `branches` (the narrowed-to project's branches, newest run
first) for its filters. **`GET /api/v2/artifacts/runs/:id`** answers
the run, its stages and test summaries, the builds it published that the
caller may see, and its saved artifacts, each with its `url` (and a
report's `viewUrl`) under `artifactOrigin`: the host's origin on the master,
`''` on the host.

```ts
import type { ArtifactRunDetail } from "@mason/api";

export const detail: ArtifactRunDetail = {
  run: {
    id: "1d0c6e2a",
    number: 12,
    workflow: "build",
    branch: "master",
    status: "succeeded",
    project: { slug: "phones", name: "Phones" },
    commit: "c3a1f00dc3a1f00dc3a1f00dc3a1f00dc3a1f00d",
    description: null,
    created: 1793450000000,
    started: 1793450001000,
    finished: 1793450301000,
  },
  stages: [
    {
      name: "android",
      status: "succeeded",
      kind: "stage",
      started: 1793450001000,
      finished: 1793450301000,
    },
  ],
  tests: [{ stage: "android", passed: 41, failed: 0, skipped: 2 }],
  builds: [
    {
      id: 88,
      appId: 3,
      app: "Phones",
      platform: "android",
      version: "2.4.0",
      buildNumber: "2611120",
      size: 48211973,
      variant: "",
      format: "apk",
    },
  ],
  artifacts: [
    {
      name: "report.html",
      stage: "android",
      kind: "report",
      size: 18233,
      created: 1793450300000,
      url: "https://builds.example.test/runs/1d0c6e2a/artifacts/report.html",
      viewUrl:
        "https://builds.example.test/runs/1d0c6e2a/artifacts/report.html/view",
    },
  ],
  artifactOrigin: "https://builds.example.test",
};
```

### A run page

**`GET /api/v2/runs/:id?include=`** answers `RunPage`: the run (status,
times, commit, description, reason, `appId` when it was requested for one,
and its project with `apps`, the project's app IDs as `{ bundleId, name }`
in the project's order), its stages (each with the
node it ran on, by name; a cloud machine's as `NoMac: <session>` or
`DO: <droplet>`; and `reason`, why a queued stage waits for a node, or
why a stage ended as it did), `setup`, the run's `@setup` as a stage
(where it ran, its status and times, and why it waits), once the run has
one, and saved artifacts (each with the `url` it downloads from: the
host's origin), and the parts `include` names, comma-separated:

| Part      | Adds                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph`   | `graph`, the workflow's recorded stages, post stages, approvals (who decides each, its message and parameters), parameters, and `workflows`, every workflow of the recorded Masonfile with its parameters (each parameter as the Masonfile declares it: `type`, `choices`, `default`, `min`, `max`, `pattern`, `description`); and `layout`, its bubbles and rails in columns and rows with each stage's state. A run whose graph is no longer kept has neither. |
| `steps`   | `steps`, every stage's steps with `logStart` and `logEnd`, the byte range of their lines in the stage's log.                                                                                                                                                                                                                                                                                                                                                     |
| `history` | `history`, the last 10 runs of the same branch and workflow, each with its stages' states.                                                                                                                                                                                                                                                                                                                                                                       |
| `details` | `details`: `trigger`, `requestedBy`, the `buildNumber` the run reserved, its `params`, the project's `repository` and the `nodes` it ran on.                                                                                                                                                                                                                                                                                                                     |

Another part is 400. The first page of the log comes from the windowed
[`GET /api/v2/runs/:id/logs?from=|last=`](#get-apiv2runsidlogs). Without
`include` the route answers the run as before.

```ts fragment
const page: RunPage = await get(
  runPath(id, ["graph", "steps", "history", "details"]),
);
```

### Project pages

**`GET /api/v2/projects/:slug/overview`** answers the project's details
(`ProjectDetails`: repository, default branch, format, app IDs with their
platforms and Apple team, branch rules, webhook, signing label, the pinned
branches its push trigger builds, and its build-number sequences) with its
`slug`, `name`, the app IDs' names, `canSeed` (a holder of
`buildNumbers.seed` on the master; never on a host), `secrets` (whether
the node has a Secrets tab: the master's) and, once a run recorded a
Masonfile graph, `workflows`: that Masonfile's workflows with their
parameters (from the project's latest run on its default branch, else its
latest run), which Request run offers. The host answers from the copy of the
details the master sends it.

**`GET /api/v2/projects/:slug/runs`** answers the branch list (pinned
first, then the 200 most recently run) and the latest runs (50, or
`?limit=` from 1 to 500), each with its version and the build number it
reserved (else those it published), and `more`, whether older runs are
left. `?branch=` narrows the runs; `?app=<app ID>` narrows both to the runs
whose workflow publishes that app ID, or that were requested for it
(`appId`) and whose workflow publishes or numbers it, and adds the app ID's heading; an app
ID the project does not have, that is disabled, or that the caller may not
see is 404.

**`GET /api/v2/projects/:slug/apps/:appId`** answers the app ID, the
sequence it takes its build numbers from (one whose `apps` lists it, else
its own key; none for the default scheme), the other app IDs that sequence
numbers, the default scheme and `canSeed`:

```ts
import type { ProjectApp } from "@mason/api";

export const beta: ProjectApp = {
  slug: "phones",
  name: "Phones",
  app: {
    id: 4,
    bundleId: "app.example.beta",
    name: "Beta",
    platforms: ["android"],
  },
  sequence: {
    key: "app.example.alpha",
    format: "N",
    scope: "app",
    apps: ["app.example.beta"],
    last: [{ branch: "", value: "41" }],
  },
  shared: ["app.example.alpha"],
  defaultScheme: { format: "N", scope: "app" },
  canSeed: false,
};
```

**`GET /api/v2/projects/:slug/masonfile/commits`** answers the commits
runs pinned, newest first, each `{ sha, branch }` (the host lists those it
holds a copy for). **`GET /api/v2/projects/:slug/masonfile?commit=`**
answers `{ commit, file, text }` for that commit, the newest without one.
The master reads the copy it kept when a run pinned the commit, then its
mirror (a Masonfile too large to keep comes from the mirror). With no copy,
as after a restore, it asks the mirror for the project's `entrypoint`, or
without one for `Masonfile.ts`, then `Masonfile.js`; `file` names the one it
found. The host answers from its copies only. 404 says why there is none:
the project builds from a script, no run has a commit yet, the host is still
copying it or has none, the mirror cannot fetch the commit, or no such file
is in it.

On both nodes a disabled project answers 404 on each of these routes. A
key scoped to branches reads only the runs, branches, artifacts and
Masonfile commits of the branches it covers, with or without `?branch=`; a
Masonfile `?commit=` no covered run has is 404.

### Your account

**`GET /api/v2/account`** answers the caller's own record: id, name, role,
username, whether they have a password, their emails, `editable` (on a
host, whether its master is reachable to take a change) and `passwordHere`
(always on the master; on a host, for testers only). A key has no account
and gets 401. Changes go to `PUT /api/v2/people/:id` as before.

```ts
import type { AccountInfo } from "@mason/api";

export const account: AccountInfo = {
  id: 12,
  name: "Tess Tester",
  role: "tester",
  password: true,
  emails: [{ email: "tess@example.com", confirmed: true }],
  editable: false,
  passwordHere: true,
};
```

### Pop-ups

A manager's or an administrator's browser can subscribe to the master's
notices, to show them as pop-ups of the operating system, even with Mason's
window closed. Each person turns them on for each browser, with **Turn on
pop-ups** under **Pop-up notifications** in Your account on the master. The
host has none. These routes keep
the subscription: the browser's address at its maker's push service, and the
keys that messages to it are encrypted with.

| Method and path                    | What it does                                                    |
| ---------------------------------- | --------------------------------------------------------------- |
| `GET /api/v2/push`                 | `{ "publicKey" }`: the key the browser subscribes with.         |
| `PUT /api/v2/push/subscription`    | Subscribes this browser, or renews it. `null`.                  |
| `DELETE /api/v2/push/subscription` | Ends one of the caller's own browsers, by `endpoint`. `null`.   |

They need `settings.read` and the browser's own session on the master, with
its CSRF proof for a change. An API key, even beside a session, and a
request through the host are 403. No route answers an endpoint or a
subscription's keys: whoever holds an endpoint may send to it.

`PUT` takes what the browser's `PushSubscription` gives as JSON. `endpoint`
is at most 2048 characters, `p256dh` a point on P-256 (65 bytes, base64url)
and `auth` 16 bytes, base64url; anything else is 400.

```ts
import type { PushKey, PushSubscriptionRequest } from "@mason/api";

export const key: PushKey = {
  publicKey:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
};
export const subscription: PushSubscriptionRequest = {
  endpoint: "https://fcm.googleapis.com/fcm/send/example",
  keys: {
    p256dh:
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  },
};
```

It is safe to repeat: the master writes only when the session, the account or
the keys changed, or after a day. A browser that another account subscribed
goes over to the caller. An account has at most 10; one more removes the one
renewed longest ago.

`PUT` answers 410 for an endpoint whose push service answered 404 or 410 to a
message, and writes nothing: that address is dead for good. The browser then
calls `unsubscribe()` and `subscribe()` for a new one and sends that, which
Mason's own page does once by itself. The master remembers a dead address, by
its hash, for 62 days.

**Which addresses.** The endpoint is an `https://` address with no user, port
or fragment, at one of the browsers' own push services:

- `fcm.googleapis.com` (Chrome, and Chromium browsers that use Google's)
- `updates.push.services.mozilla.com` (Firefox)
- a name under `push.apple.com` (Safari)
- a name under `notify.windows.com` (Edge)

Another host is 400: `Mason does not know this browser's push service
(<host>)`. No setting adds one.

The master itself connects to these hosts, on port 443, to send. A firewall
between the master and the internet must let it reach those of the browsers in
use, or it sends no pop-up; the notice in the web app does not depend on them.
The master checks the address again at each send, connects only when every
address the name has is a public one, follows no redirect, and gives a push
service 12 seconds to connect and 17 in all.

**The certificate.** A browser subscribes only on a page whose certificate it
trusts; clicking past its warning is not enough. Give the master one its
browsers trust with `--web-cert` and `--web-key`, for the name they open it by.
Without one the card says so and has no button.

**The worker.** `GET /push/worker.js` is the service worker that shows a
pop-up and opens its page when it is clicked. It is public and never cached
unchecked, controls no page of Mason and keeps nothing offline. A click on a
cloud budget pop-up opens `/cloud`, after a sign-in when there is none.

**When a pop-up shows.** The master hands each message to the browser maker's
push service, so the rest is up to the browser:

| Browser                                    | Mason's window closed, the browser running                                       | The browser quit                                                                                | From                                                                                                        |
| ------------------------------------------ | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Chrome, on macOS                           | Shown while Chrome has any window open. With none, held until one is next opened | Held until Chrome next runs                                                                    | Measured (below); quit: [Google](https://web.dev/articles/push-notifications-faq)                           |
| Chrome, on Windows                         | Shown                                                                            | Held until Chrome next runs                                                                     | [Google](https://web.dev/articles/push-notifications-faq)                                                   |
| Edge, on Windows                           | Shown                                                                            | Shown by Edge 85 and later on Windows 10 20H1 and later; people report that this fails at times | [Microsoft](https://blogs.windows.com/msedgedev/2020/11/16/improving-notifications-badging-microsoft-edge/) |
| Edge, on macOS                             | Expect what Chrome does                                                          | Expect what Chrome does                                                                         | Not measured; no page of Microsoft's found                                                                  |
| Firefox, on macOS, Linux and Windows       | Shown                                                                            | Not shown, except for some people on Windows in a trial that began in October 2026              | [Mozilla](https://support.mozilla.org/en-US/kb/push-notifications-firefox)                                  |
| Safari 16 and later, on macOS 13 and later | Shown                                                                            | Shown: macOS receives the message itself                                                        | [WebKit](https://webkit.org/blog/12945/meet-web-push/)                                                      |
| Safari, on iPhone and iPad, 16.4 and later | Only for a site added to the Home Screen and opened from there                   | Shown for such a site                                                                           | [WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)                            |

Only Chrome on macOS was measured: Chrome 159.0.8154.113 on 2026-12-30, with
real messages through Google's push service. With Mason's window closed and
another Chrome window open the pop-up came at once. With Chrome running and no
window open, Google accepted the message, nothing showed, and the pop-up came
when a window was opened. The other rows are what the browsers' makers say.

A held message lives until the end of the month (UTC), 28 days at the most,
and is lost after that. A newer threshold takes the place of one still held at
the push service. The notice in the web app stands either way. The computer's
own notification settings, or a Focus, can also hold a pop-up back.

**What is sent, and when.** Each threshold of the
[monthly cloud budget](#cloud-budget), 50% (when it is reached on days 1 to
10), 80%, 95% and the whole budget, goes once a month to every subscribed
browser whose person still has `settings.read`:

- The text is the notice's own, under the title `Mason cloud budget`. The
  screen shows the dollars spent to whoever is at it. The push service sees
  only sizes and times: the text is encrypted for the one browser (RFC 8291).
- A month that passes several thresholds at once sends the highest one. A
  browser turned on while a warning stands gets that one within a pass, about
  15 seconds.
- Raising the budget drops what is still to send for a threshold no longer
  reached. A threshold already sent, or passed by a higher one, is not sent
  again in the month.
- When a push service cannot be reached, its name has an address that is not
  a public one, or it answers 429 or 5xx, the master tries again after 1, 5,
  15 and 60 minutes and then hourly, or when `Retry-After` says (1 minute to 6
  hours), for 24 hours or until the month ends. Nothing else waits for it.
- A message is recorded before it is sent and never sent twice, through a
  restart, an upgrade or a restore. One that got no answer, or that the master
  stopped in the middle of, may be lost; the notice in the web app still
  stands.
- Any other answer (a redirect, 400, 401, 403, 413) ends the message and is
  logged once per push service and status. 401 and 403 can mean that the
  master's clock is wrong.

**What ends a subscription.**

| What happens                                                                                                              | The subscription                                             |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `DELETE`                                                                                                                  | Ends                                                         |
| The person signs out                                                                                                      | That browser's ends                                          |
| The session reaches its 14 days                                                                                           | Stays, until 90 days after the browser last renewed it       |
| A new password, a changed role, an account disabled or enabled, a confirmed address taken away by someone else            | All of the account's end                                     |
| The person is removed                                                                                                     | All of the account's end                                     |
| The person's groups change                                                                                                | Stays: the sessions restart, but the right is the same       |
| The push service answers that the browser is gone (404 or 410)                                                            | Ends, and the same endpoint is refused with 410              |
| The master is restored from a backup                                                                                      | None come back                                               |

Turning one on and ending it are audited as `push.on` and `push.off`, with the
person's id and the first 8 characters of the subscription's id, a hash of the
endpoint.

**Backup and restore.** The master makes its key pair at the first
`GET /api/v2/push` and keeps it in the [`webPush` setting](#12-settings),
which is in every backup, so a restored master has the same key. The
subscriptions are in no backup: a test master restored from a production
backup can send to nobody. The record of what was sent to each, by the same
hash, is backed up for 62 days. A backup older than the key brings none, and
the master makes a new one.

### Install apps and Devices

Install apps and Devices as JSON, on both nodes, for a person signed in
there (a key gets 401). The host answers from its cache; the master asks
the host over its link exactly as for its pages (`catalog.*`, `devices.*`)
and answers 503 when it has no host or cannot reach it. A change needs the
session's proof in `X-Mason-CSRF` from the node's own `Origin` (else 403).
The selected device is the node's `__Host-mason-device` cookie, which
`select` sets and removing the selected device clears. `?platform=` chooses
the platform; without it, the remembered choice, else the browser's.

| Method and path                                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/catalog/apps`                                                          | `{ apps, platforms }`: the apps the person may install.                                                                                                                                                                                                                                                                                                                                       |
| `GET /api/v2/catalog/apps/:id?platform=`                                            | The app, its platforms, its branches (master first) and each platform's latest build.                                                                                                                                                                                                                                                                                                         |
| `GET /api/v2/catalog/apps/:id/branches/:key?platform=`                              | A branch's builds for a platform, each with whether the selected device may install it and, for an eligible iOS app, its grant and its `installUrl` (the `itms-services://` link, on the node's public origin). `ios` says how iOS apps install from here: `{ "via": "here" }`, `{ "via": "host", "host": "<origin>" }` (a master without a public origin of its own) or `{ "via": "none" }`. |
| `POST /api/v2/catalog/builds/:id/install`                                           | `InstallAnswer`, below.                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/v2/catalog/builds/:id/prepare`                                           | Asks for a build of that branch and commit for the selected device: `{ prepared }`, `false` with none of the person's selected.                                                                                                                                                                                                                                                               |
| `GET /api/v2/devices`                                                               | The person's devices, the selected one, whether registration is configured, and every registered device for an administrator; `via` is the host's origin when registration goes through its own pages.                                                                                                                                                                                        |
| `POST /api/v2/devices/registrations`                                                | `{ url, expiresAt }`: a registration profile to download once, with a plain `GET`, within five minutes (`/devices/profiles/<token>`, `application/x-apple-aspen-config`; 404 after).                                                                                                                                                                                                          |
| `POST /api/v2/devices/:id/select`, `…/rename` (`{ "name" }`), `…/retry`, `…/remove` | The action, then the devices as `GET /api/v2/devices` answers them. 404 for a device not the person's or another action.                                                                                                                                                                                                                                                                      |
| `GET /api/v2/devices/complete/:token`                                               | Where a registration link ended: `registering`, `registered` (selecting the device) or `unavailable`.                                                                                                                                                                                                                                                                                         |

An app or build the person may not see is 404; Install apps for someone
without tester access is 403. **Install** answers what the button does:

```ts
import type { InstallAnswer } from "@mason/api";

// An iOS app: the installer's link, at the node's public origin.
export const ios: InstallAnswer = {
  kind: "itms",
  url: "itms-services://?action=download-manifest&url=https%3A%2F%2Fmason.example.test%2Finstall%2FQ2xpZW50LXByb29mLW9mLXRoZS1zZXNzaW9uLTEyMzQ%2Fmanifest.plist",
  expiresAt: 1793453600000,
};
// Anything else downloads from this node.
export const download: InstallAnswer = {
  kind: "download",
  url: "/install/Q2xpZW50LXByb29mLW9mLXRoZS1zZXNzaW9uLTEyMzQ/artifact",
  expiresAt: 1793453600000,
};
// The device must be registered, or the build prepared for it, first.
export const register: InstallAnswer = { kind: "register" };
export const prepare: InstallAnswer = { kind: "prepare", buildId: 88 };
```

On the master `itms` has no `url` until the master or the host has a
public origin. The `.mobileconfig` and grant files, `GET /devices/qr` and
`GET /install/:token/*` stay plain `GET`s. On the master without a host
these routes answer 503 with "No host is linked yet — installs come from a
host."; with its host away, 503 with "The master cannot reach the Mason
host right now; try again in a moment."

## 16. Routes outside `/api/v2/`

### The v1 job API

The builder's job API, kept on the master with its paths and fields so
existing clients keep working. The host forwards `/api/jobs` and
`/api/queue`, not `/api/apps`. Bodies are limited to 16 KB, and unknown
fields are refused.

| Method and path                      | What it does                                                          | Permission        |
| ------------------------------------ | --------------------------------------------------------------------- | ----------------- |
| `POST /api/jobs`                     | Requests a `build` run. 202.                                          | `runs.request`    |
| `GET /api/jobs/:id`                  | One job.                                                              | `runs.read`       |
| `GET /api/jobs/:id/log`              | The job's log, `text/plain`.                                          | `runs.read`       |
| `GET /api/jobs/:id/logs`             | The job's log as a download (`X-Mason-Log-Capture: full`).            | `runs.read`       |
| `POST /api/jobs/:id/cancel`          | Cancels a job: `{ "cancelled": true }`, or 409 when it is not active. | `runs.request`    |
| `GET /api/queue`                     | Queued and running jobs.                                              | `runs.read`       |
| `GET /api/apps`                      | Projects with their build settings.                                   | `apps.read`       |
| `GET /api/apps/:slug/build-settings` | A project's default branch and automatic branches.                    | `apps.read`       |
| `PUT /api/apps/:slug/build-settings` | Sets them.                                                            | `projects.change` |

`POST /api/jobs` takes `{ "app": "app.example.one", "branch": "master",
"platforms": ["ios"], "idempotencyKey": "ci-8812", "envVars":
[{ "API_URL": "https://api.example.test" }] }`: `app` is a project slug or
an app ID; `platforms` must be ones the project builds; `envVars` holds up
to 100 one-variable objects (each value up to 4096 characters) and may not
set a file secret's path variable. A repeated `idempotencyKey` from the same
caller answers the first job, or 400 when the request differs. A job has the
run's v1 fields and `stages` (`name`, `status`, `worker`).
`PUT …/build-settings` takes `{ "defaultBranch", "automaticBranches" }`, at
most 20 automatic branches, which become `automatic` rules. `GET` lists in
`branches` every branch the master has seen: `lastChecked` is the last poll
that saw it and `observedCommit` the head it last decided. A branch whose
latest push was not built has `skippedCommit` and `skippedReason`
(`<commit> has no Masonfile`, `<branch> is not in the push trigger's
branches`, or `Workflow build has no push trigger`), whether the master
decided it or setup did. A changed head the poll left for a later poll, because more than
20 of the project's branches changed at once, has `waitingCommit` and
`waitingSince` (milliseconds since the epoch) until it is decided.

### First-run setup

Until the first account exists, the master's pages create it with these
routes, gated by the six-digit setup code the master prints. They refuse
forwarded requests.

| Method and path           | What it does                                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/setup`          | `{ "configured" }`, and `waitUntil` before the next code guess is checked.                                                                                                                         |
| `POST /api/setup`         | Takes `{ "code", "username", "clientHash", "clientParameters" }`, creates the first administrator and signs them in. 201.                                                                          |
| `POST /api/setup/restore` | Takes `{ "code", "repository", "key", "branch", "date" }` and restores the master from a backup: the newest, or with `date` (`YYYY-MM-DD`) the newest daily snapshot on or before that day. 202. |

A branch can hold a snapshot in both layouts (section 11), as after an older
master ran again: the later is restored. One that does not open, because it
is damaged or under another key, is passed over for the other, which may be
the older. The answer then has `passedOver`, `{ "source", "reason" }`, and
the first-run page, the master's log and `mason setup --restore` say the
same. When neither opens, nothing is restored. Nor is anything when the
restore fails for another reason, as a full disk, or a backup from a newer
Mason: it answers that error and does not try the other.

A wrong code delays the next guess (5 s, then 10, 20, …); it and any guess
during the wait answer 429 with `retryAt`, and a guess during the wait is not
checked. Once the master is configured these routes
are 404.

### Install apps and Devices

The tester pages are the web app's on both nodes, signed in with that
node's session: each address answers the app's shell, which reads the JSON
routes above, with the status of what it will show.

| Method and path                                                           | What it does                                                                                                                                                   |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /apps`, and `GET /` for a tester (the master) or everyone (the host) | Install apps: the shell (403 while the person waits for tester access). The app sends a tester at `/` to `/apps`, and a developer on the host to `/projects`.  |
| `GET /apps/:appId`, `GET /apps/:appId/branches/:branchKey`                | An app's branches; a branch's builds for a platform. The shell, 404 for an app the person may not see or a malformed id or branch key.                         |
| `GET /install/:token/manifest.plist`, `GET /install/:token/artifact`      | A grant's iOS manifest and package, with no cookie: `HEAD`, a single `Range` (206 with `Content-Range`, 416 when unsatisfiable) and `If-Range`.                |
| `GET /devices`                                                            | Devices: the shell.                                                                                                                                            |
| `GET /devices/qr`                                                         | The QR code (SVG) that opens Devices on a phone.                                                                                                               |
| `GET /devices/complete/:token`                                            | Where a registered device lands: selects it (the `__Host-mason-device` cookie) once registered, then the shell; 410 for a link that is no longer the person's. |

Installs, preparing a build, registration profiles and device actions are
the JSON routes' (`POST /api/v2/catalog/builds/:id/install`, `…/prepare`,
`POST /api/v2/devices/registrations`, `POST /api/v2/devices/:id/:action`),
with the session's proof in `X-Mason-CSRF` from the node's own origin. The
selected device is that node's `__Host-mason-device` cookie; a device that
is not the person's counts as none, and selecting one is 404. The platform
a visit is for is `?platform=`, else the `mason-platform` cookie the app
sets when the person switches, else the browser's own.

**On the master** these pages draw their data from the host over the link,
for the account the master session authenticated; the host decides what
the person sees from its cache, as for its own pages. For each master session that uses them the host
keeps a relay session (`sessions.relayed = 1`, keyed by an HMAC of the
master session's digest), which holds its install grants and registration
requests, expires with the master session, ends when that session signs
out (`catalog.endSession`) or its account's permission version changes, and
never signs a browser in on the host. Install tokens live on the host; the
master relays a grant's manifest and package with the request's method,
`Range` and `If-Range`. With a paired host disconnected the pages answer
503 and say the host is unreachable. A master whose cluster has no host yet
opens Projects & apps at `/` for developers and up; its Install apps and
Devices pages, and a tester's `/`, answer 200 and say no host is linked yet
(their JSON routes and grant files answer 503).

Projects & apps is `/projects` on both nodes, with its filters
(`?platform=`, `?project=`) there. To a tester `/projects` and every page
under it answer the shell with 404, on both nodes, and the app draws its 404.

The master's public origin is its `master` setting. A manifest from the
master names its package there, and a registration started on the master
carries the host's callback URL (devices live on the host), whose 301 sends
the device back to `<master origin>/devices/complete/<token>`. Without that
setting the master serves a certificate iOS will not install from, so its
iOS rows and device registration link to the host's own pages instead, saying
installs on iPhone and iPad go through the host until the master has a
public address; other platforms still download from the master.

### Project and app ID pages

A project's pages are the web app's on both nodes: each address answers the
app's shell to developers and up, signed in with that node's session, and
the app reads the project through the routes in
[Project pages](#project-pages); the host answers them from the copy the
master sends it, read only. A project (or an app ID of it) the node does not
hold, that is disabled, or that the viewer may not see, answers the shell
with 404. To a tester they answer 404. `/projects/new`, the add-project
wizard, is the master's, for holders of `projects.change` (others read its 403 inside the app).

| Method and path                                 | What it shows                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /projects`                                 | Projects & apps, with `?platform=` and `?project=`.                                      |
| `GET /projects/:slug`                           | The project's Overview: app IDs, branch rules, build numbers.                            |
| `GET /projects/:slug/runs`                      | Runs and builds: its branches and the latest runs, `?branch=` for one.                   |
| `GET /projects/:slug/masonfile`                 | The Masonfile at a run's commit, `?commit=`.                                             |
| `GET /projects/:slug/secrets`                   | Secrets (the master only).                                                               |
| `GET /projects/new`                             | Add a project: the repository, its app IDs, its branches and triggers (the master only). |
| `GET /projects/:slug/apps/:appId`               | An app ID's Runs and builds, `?branch=` for one branch.                                  |
| `GET /projects/:slug/apps/:appId/build-numbers` | An app ID's Build numbers.                                                               |

An app ID's Runs and builds lists the runs whose own workflow has a stage,
in `stages` or `post`, whose `publishes` holds the app ID, read from the
graph the run recorded; its branch list holds only the branches with such
a run, those the push trigger builds first. Its Build numbers shows the
sequence the app ID takes its numbers from — one whose `apps` lists it,
else its own key, else the default scheme (`N`, across branches) — and on
the master, to a holder of `buildNumbers.seed`, _Set where it stands_, a
sheet preset to that sequence that posts `POST /api/v2/build-numbers/seed`
(on the Overview the sheet starts with a sequence to choose). An app ID that is not
the project's, or that is disabled, answers 404 under the project.

### Administration pages

Administration is the web app's on the master: each address answers the
app's shell to a role that holds its permission, signed in with the
master's session, and the app reads and changes it through the routes
above. A role without the permission reads the 403 inside the app; signed
out, each address sends to sign in.

| Method and path   | What it shows                                                                         | Permission       |
| ----------------- | ------------------------------------------------------------------------------------- | ---------------- |
| `GET /nodes`      | Nodes: paired nodes, conditioners, cloud nodes, node types, the host and its storage. | `nodes.read`     |
| `GET /cloud`      | Cloud: the budget, then each account and VM host with its pools and spend.            | `settings.read`  |
| `GET /settings`   | Settings: API keys, GitHub, Apple, sign-in methods, the host, node types, the budget. | `settings.read`  |
| `GET /people`     | People.                                                                               | `people.read`    |
| `GET /groups`     | Groups.                                                                               | `groups.read`    |
| `GET /groups/:id` | A group's apps and members; an unknown or malformed id answers the shell with 404.    | `groups.read`    |
| `GET /backups`    | Backups: the repository, the deploy key, the last run and the backup key.             | `settings.read`  |
| `GET /account`    | Your account, on both nodes.                                                          | anyone signed in |

The host answers only `/account` among them, from its cache; signed out it
sends to `/auth/login` and back. An administrator who has not confirmed the
backup key is sent to Backups by the web app, once per browser session
(`keyConfirmed` in `GET /api/v2/settings/backup`); _Skip for now_ goes on
to Projects & apps for the rest of that session.

### The host's GitHub webhook

`POST /api/webhooks/github/<project>` is served by the host, not the
master. GitHub sends pushes there; the host checks the size (1 MiB) and
rate (60 deliveries a minute per project) and passes the raw body and
`X-Hub-Signature-256` to the master, which verifies the signature with the
project's webhook secret. It answers 202 with the master's result:
`accepted` for a push on an automatic branch, which the master then
decides (see "Deciding a push" in [docs/masonfile.md](masonfile.md#triggers);
a push it does not build shows in the build settings below), `ignored`
for any other branch, or `ok` for a ping; 401 for an
unsigned delivery, a signature that does not verify, or a project with no
webhook secret; 404 for an unknown project; 422 for a body that is not JSON
or is for another repository; and 429 when the rate is exceeded. While the
master is unreachable the host keeps the latest delivery per project and
branch and answers 202 `{ "status": "queued" }`. See "Webhooks" in
[docs/masonfile.md](masonfile.md#triggers).

## 17. Examples

```sh
MASON=https://mason.example.test
KEY=$(cat ~/.mason/admin.key)
```

List the latest runs of a project:

```sh
curl -sS -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/runs?project=phones&limit=20"
```

Request a run of the `build` workflow on a branch:

```sh
curl -sS -X POST "$MASON/api/v2/runs" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"project": "phones", "branch": "feature/login", "params": {"seat": "1"}}'
```

The answer is the new run; its `id` names it in the next requests.

Read a run, then download one stage's log without terminal colours:

```sh
RUN=5f0c2b9e-8d1a-4c3e-9a57-2f6d1e0b7c44
curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/runs/$RUN"
curl -sS -H "Authorization: Bearer $KEY" -o build-ios.log \
  "$MASON/api/v2/runs/$RUN/logs?stage=build-ios&plain=1"
```

Follow the same stage live (`websocat` or any WebSocket client):

```sh
echo '{"subscribe":"run","run":"'"$RUN"'","stage":"build-ios"}' |
  websocat -n -H "Authorization: Bearer $KEY" "${MASON/https:/wss:}/live"
```

Add a file secret for the `release` and `beta` build configs. The contents
are base64 without line breaks; `jq` writes the body to a file, since a
large file does not fit on a command line:

```sh
base64 < release.keystore | tr -d '\n' > keystore.b64
jq -n --rawfile contents keystore.b64 \
  '{kind: "file", name: "release.keystore", configs: ["release", "beta"], contents: $contents}' \
  > secret.json
curl -sS -X POST "$MASON/api/v2/projects/phones/secrets" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @secret.json
```

List the newest build of each app on `master` for Android, from the host
(`$HOST`) or the master, then download one and check its digest:

```sh
curl -sS -H "Authorization: Bearer $KEY" \
  "$HOST/api/v2/builds?project=phones&branch=master&platform=android&latest=1"
BUILD=41
curl -sS -H "Authorization: Bearer $KEY" "$HOST/api/v2/builds/$BUILD" | jq -r .digest
curl -sS -L -OJ -H "Authorization: Bearer $KEY" \
  "$HOST/api/v2/builds/$BUILD/download"
shasum -a 256 app.example.one-1.2.3-42.apk
```

`-L` follows a redirect to a Space; `-OJ` saves the file under the name in
`Content-Disposition`. The build's `digest` is the SHA-256 the file must
match; so are the first response's `ETag` and `Repr-Digest` (after a
redirect, the Space's own `ETag` is not).

List nodes:

```sh
curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/nodes"
```

Set a node's type and labels. The list replaces its labels, so a node that
runs setup keeps `setup`; a dedicated node, such as a signer, leaves it out:

```sh
NODE=$(curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/nodes" \
  | jq -r '.[] | select(.name == "mac-mini-2") | .fingerprint')
curl -sS -X PUT "$MASON/api/v2/nodes/$(jq -rn --arg f "$NODE" '$f|@uri')" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"type": "mac-xcode", "labels": ["setup", "apple-signing"], "slots": 2}'
```

`mason nodes set mac-mini-2 --type mac-xcode --label setup --label
apple-signing --slots 2` does the same on the master's computer.

A permanent cloud node takes its labels when it is made:

```sh
curl -sS -X POST "$MASON/api/v2/cloud/nodes" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name": "linux-1", "account": "do-main", "region": "sfo3", "size": "s-4vcpu-8gb", "type": "linux", "labels": ["setup", "android-signing"]}'
```

## 18. Test devices

`/api/v2/test-devices/<path>` is the node's device engine: `mason-engine`,
which masond runs beside every master, worker and host and which lists and
serves the phones, simulators and emulators attached to that node's own
computer. The master (9300), the host (9200) and a worker (9320, below)
each serve their own engine's devices; the host answers these routes
itself and never forwards them to the master.

**The mapping.** A request for `/api/v2/test-devices/<path>` is the
engine's `/v1/<path>`, with the method, query string, body and the
device headers (`X-Maestro-Lease`, `X-Maestro-Api-Version`,
`X-Maestro-Client-Machine`, `X-Maestro-Client-Outputs`,
`X-Maestro-Request-Id`, `Content-Type`, `Accept`, `Range`) unchanged. The
answer is the engine's: its status, headers and body, and its own error
envelope. Bodies stream both ways with no limit of the node's own, so
`GET /api/v2/test-devices/events` (server-sent events) and
`GET /api/v2/test-devices/devices/<id>/stream` (a `video/mp4` stream)
reach the client as the engine writes them, and a client that disconnects
ends the engine's request. The caller's `Authorization`, cookies and
Mason's own headers stop at the node, except `X-Mason-Cli-Version`; the engine is told who the caller is
(`account:<id>` or `key:<id>`, its role and its `testDevices.*`
permissions) in a header the node signs, and treats every caller as
remote: it reads no path on the node's computer, never stops, and runs a
shell step only for a caller with `testDevices.shell`.

```sh
curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/test-devices/devices"
LEASE=$(curl -sS -X POST "$MASON/api/v2/test-devices/leases" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"device": "mock-1", "attach": {"platform": "mock"}}' | jq -r .lease.id)
curl -sS --max-time 4 -o screen.mp4 -H "Authorization: Bearer $KEY" \
  -H "X-Maestro-Lease: $LEASE" \
  "$MASON/api/v2/test-devices/devices/mock-1/stream"
curl -sS -X DELETE -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/test-devices/leases/$LEASE"
```

Device and lease ids carry the node's name (`mock-1@lab`); a bare
device id names the node's own. The lease's holder is the caller, and the
request's own `holder` text is its `label` (Lease holders, below):

```json
{
  "ok": true,
  "exitCode": 0,
  "lease": {
    "id": "00000000-0000-4000-8000-000000000001@lab",
    "device": "mock-1@lab",
    "holder": "key:0123456789abcdef0123456789abcdef",
    "label": "ci run 42",
    "state": "active",
    "startsAt": "2026-12-01T00:14:18Z",
    "expiresAt": "2026-12-01T08:14:18Z",
    "ttlSec": 28800,
    "maxSec": 28800
  },
  "device": { "id": "mock-1@lab", "attached": true, "…": "…" }
}
```

**Browsers.** A node's [browsers](#browsers) are listed as platform `web`,
kind `browser`, each with its set's `features`. A lease takes one by id, or
by `select` with `features`: of the free browsers that have every feature
asked, the least capable is taken, first on the node asked and then across
the mesh, so a `gpu` lease never gets a Generic browser and leaves the HEVC
ones for the leases that need them. A lease whose matches are all held is
`DEVICE_IN_USE`. On the master, a browser lease that finds no free match
can wait while a browser pool starts a machine that offers one
([Browser leases that wait](#browser-leases-that-wait), below).

```sh
curl -sS -X POST "$MASON/api/v2/test-devices/leases" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"select": {"platform": "web", "features": ["gpu"]}, "holder": "gpu check"}'
```

**Authentication.** The node's own:

- On the master, an API key (`Authorization: Bearer`) or a master session,
  with `x-mason-csrf` and a same-origin `Origin` on any request but `GET`,
  `HEAD` and `OPTIONS`.
- On the host, a key the host holds (its copy of the master's keys) or a
  host session, with `x-mason-csrf` and a same-origin `Origin` on any
  request but `GET` and `HEAD`. Before its first sync, and past its offline
  grace window, the host answers 503 as for its builds (section 14).
- On a worker, a key in the worker's copy of the master's keys (Worker
  authentication, below), with the same 503 answers before its first sync
  and past the offline grace.

No credential is 401 `Sign in or use an API key`. Only a person's session
or an API key may use test devices; any other caller is 403 `This caller
cannot use test devices`.

**Permissions.** Each request needs one of the `testDevices.*`
permissions (section 1), which the caller's role, its key's permission
list and its key's creator's current role must all allow:

| Request                                                                                                                                           | Needs                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `GET` or `HEAD` of `devices`, `devices/<id>`, `devices/<id>/info`, `leases`, `leases/<id>`, `events`, `status` and `hub`                          | `testDevices.read`                          |
| `DELETE leases/<id>`: release a lease or cancel a reservation                                                                                     | `testDevices.lease` or `testDevices.manage` |
| Anything else: lease, reserve and renew, attach, run flows and one-shot commands, install apps, take screenshots, stream, stop or delete a device | `testDevices.lease`                         |

A refusal is 403 `This needs the testDevices.<x> permission`, or `This
key's permission list does not include testDevices.<x>` for a key whose
list lacks it (for `DELETE leases/<id>`, `<x>` is `lease`). By default a
`tester` lists, a `developer` leases and drives devices, a `manager` also
ends other people's leases, and an `admin` also runs shell steps. A key's
project and branch scopes do not restrict test devices.

A `runShell` step runs on the node's computer, as the user masond runs
as, only for a caller with `testDevices.shell`; for any other it fails as
`FORBIDDEN`. A cloud device (`location: "cloud"`) also needs
`testDevices.cloud` (Cloud devices, below).

**Not served.** `shutdown`, `config` and everything under it, `hub/link`,
`hub/cluster`, `cloud` and everything under it, `logs/limit` and `viewer` answer 404 `Not found` without reaching the engine, as does a
path with an empty, `.` or `..` segment or an encoded `/`.

**When the engine is not there.**

| Status | Answer                                                                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 503    | `This node has no device engine: mason-engine was not found`, with `engine: {state: "missing"}`: the node runs without one.         |
| 503    | `The device engine is <state>`, with `engine: {state}`: it is starting, restarting after an exit, or failed and waiting to restart. |
| 502    | `The device engine did not answer`: the engine closed or refused the connection before it answered.                                 |

```json
{
  "error": "The device engine is restarting",
  "engine": { "state": "restarting" }
}
```

`GET /api/v2/node` gives the engine's `state`, `restarts` and `version`.
An engine that stays `failed` with `HUB_RUNNING` in `masond status` shares
its home with another node's engine: give each node on that computer its
own `MASON_DAEMON_HOME` (the README's "A worker on the master's computer").

### Lease holders

A lease or reservation taken through `/api/v2/test-devices` is held by
the caller, `account:<id>` for a person's session and `key:<id>` for an
API key, whatever the request's `holder` says. That text becomes the
lease's `label`: control characters removed, trimmed, at most 64
characters, and absent when the request gave none. The `mason` CLI sends
`user@host` unless `--holder` names something else. Listings
(`GET leases`, and each device's `lease` and `reservations` in `GET
devices`) show both, and the label survives a restart of the engine.

Only the holder uses its lease: a request that sends another principal's
lease in `X-Maestro-Lease` (a command, a flow, a screenshot, a stream, an
install, attaching, or claiming a reservation once it starts), or renews
or releases it, is 403 `FORBIDDEN` `lease <id> is held by <holder>`.
Anyone with `testDevices.read` may still see it in `GET leases/<id>` and
the listings. The one exception is `DELETE leases/<id>` from a caller with
`testDevices.manage`, which ends another principal's lease, or cancels its
reservation, and nothing more: it cannot renew it or use the device under
it. The engine's log names both (`lease <id>: released by key:8
(testDevices.manage) for key:7`).

`X-Maestro-Request-Id` is each principal's own: a retry with the same id
from the same caller replays its first answer, and the same id from
another caller is a new request, never a replay of a lease it does not
hold.

### The worker's listener

A worker serves HTTPS on its own port, `masond worker --port` (9320 by
default), with `--listen`, `--web-cert`/`--web-key` and `--web-plain` as on
the master and the host; without `--web-cert` it serves its own
certificate, whose pin `masond status` prints. It reports its address to
its master, which sends browsers there with device tickets: its `--listen`
address, or its host name when it listens on every address. A worker behind
a TLS terminator, or reached at another name, names its public origin with
`--web-origin https://<name>[:<port>]`, and reports that instead; a worker
with `--web-plain` must name one, as its session cookie is HTTPS-only. A
worker in the master's process (`masond master --worker`) has no listener
of its own: the master's 9300 serves its engine.

The listener serves `GET /api/v2/node` and `GET /ticket`, which need no
credential; the worker's page (`/`, the web app's shell under `/_web` and
its assets, see [Pages](#pages)), `/api/v2/test-devices`,
`GET /api/v2/worker/master`, `GET /api/v2/worker/runs` and
`GET /api/v2/session`. Any other page a browser asks for is the shell with
404, and any other path is 404 `Not found`. An API key
(`Authorization: Bearer`) may use test devices with the permissions above,
and so may a person signed in at the host or the master, through a device
ticket (Device tickets, below). The worker decides each key and session
from its own copy of the master's keys and accounts (Worker
authentication, below), so it keeps serving while its master is away, for
the cluster's offline grace. A key its copy does not hold (unknown,
revoked, expired or with the wrong secret) is 401 `An API key is
required`, as is a request with no credential, except a browser's (one
that accepts `text/html`), which is sent to sign in.

```ts
import type { WorkerNodeInfo } from "@mason/api";

export const worker: WorkerNodeInfo = {
  role: "worker",
  version: "1.3.0",
  state: "ok",
  cli: { oldest: "1.2.0" },
  engine: { state: "running", restarts: 0, version: "1.3.0" },
};
```

`state` is `ok` once the worker's copy of its master's keys has been
synced on its current link, `waitingForMaster` before that and while
the link is down, and `offlineGraceOver` once the worker has been away
from its master for longer than the offline grace.

### Worker authentication

A worker keeps a copy of what it needs to decide a key in its
`worker.sqlite`: each live key's SHA-256 digest, role, scopes, creator,
expiry and permission list; each account's role and whether it is
disabled or removed; and the `cluster`, `master` and `host` settings. It
holds no token, no key name, no password hash and no other setting (the
sign-in methods' and storage's secrets stay on the master and the host).
A worker inside the master's process (`masond master --worker`) keeps
none: the master's own listener serves its engine.

- **Sync.** Each time its link to the master comes up, the worker asks
  for the whole set (`worker.sync`, in pages when it is large) and
  reports its own listener's address and pin. The master then pushes the
  whole set again within a moment of every change to a key, an account,
  or one of those three settings, so a revoked key or a disabled creator
  is refused on the worker within a second or two.
- **A key** is decided as the host decides it: found by its id, compared
  in fixed time, refused once expired, and no higher than its creator's
  current role. A key whose creator is disabled or removed is 403
  `The key’s owner is disabled`.
- **Offline grace.** While the link is down, or up with no sync yet
  applied on it, the worker honours its copy for the `cluster` setting's
  `offlineGraceHours` (1–720, default 72) after it last reached its master
  on a link it synced on, and logs
  `Honouring cached keys until <time>` when the link closes. After that
  every credential is 503
  `This worker has not reached its master for <n> hours`, and
  `GET /api/v2/node` says `offlineGraceOver`. Before its first sync, every
  credential is 503 `This worker is waiting for its master`.
- **Revocation while away.** A key revoked, or a creator disabled, while
  a worker cannot reach its master keeps working on that worker until its
  link is back or the grace runs out.

### Device tickets

Every worker page needs sign-in, and a worker has no sign-in of its own:
a person signs in at the host or the master, which sends the browser on to
the worker with a device ticket. The worker turns the ticket into its own
session.

- **A ticket** is `mdt1.<payload>.<signature>`: a JSON payload
  `{sub, role, perms, node, iat, exp}` (the person's `account:<id>`, their
  role and `testDevices.*` permissions, and the worker it is for), signed
  by the master's identity key. Only the master signs tickets; it may be
  used for five minutes. `node` is the worker's fingerprint
  (`mldsa65:…`, as `GET /api/v2/nodes` lists it), never its name, which
  need not be unique.
- **`POST /api/v2/device-tickets`**, on the master or the host, for a
  signed-in person with `testDevices.read` and the session's CSRF proof,
  takes `{"node": "<fingerprint>", "next": "/api/v2/test-devices/devices"}`
  and answers `{"ticket": "mdt1.…", "url": "https://<worker>/ticket?t=…"}`.
  `next` is a path on the worker (`/` when left out); anything else is 400
  `next must be a path`. An API key is 401
  `Device tickets are for signed-in people; API keys call /api/v2/test-devices directly`.
  A node that is not a connected worker (unknown, removed, a host, or
  named by its name) is 404 `No connected worker has that fingerprint`; a
  worker that has not reported its address on its current link (one in
  the master's own process has none, and one whose last sync carried no
  listener has none either) is 409 `The worker has not reported its address`.
- **`GET /device-ticket?node=<fingerprint>&next=<path>`** is the browser's
  form: signed in, a 302 to that `url`; signed out, a 302 to sign-in
  (`/sign-in` on the master, `/auth/login` on the host), which comes back
  here. The master's session cookie is SameSite=Strict, so a browser that
  arrives from another site without it gets a page (no script, `no-store`)
  that opens the same address again from the master's own origin.
- **On the host** the host asks its master over the link, which re-checks
  the account (enabled, its current role) before it signs. With its
  master unreachable the host answers 503
  `The host cannot open a worker while its master is unreachable`.
- **On the worker**, `GET /ticket?t=<ticket>&next=<path>` checks `next`
  first (a path on the worker, else 400
  `next must be a path on this worker`), then the ticket: its signature by
  the paired master's key, its expiry, that it names this worker's
  fingerprint, and that the worker's copy holds the account, enabled. A
  ticket that fails is 401 naming the check, for example
  `The device ticket is for another node`. A good ticket sets the
  worker's own session cookie (HttpOnly, Secure, SameSite=Lax, eight
  hours) and 302s to `next`. Lax lets the cookie go with that redirect,
  which continues a navigation another site started. The cookie is
  `mason_worker_<16 hex>`, from a digest of the worker's fingerprint:
  cookies are not scoped by port, and two workers at one host name keep a
  session each.
- **A worker session** acts as `account:<id>`. Its role is read from the
  worker's copy on every request (an account disabled or removed since is
  401), and its permissions are the ticket's, cut to that role's. Any
  request but `GET` and `HEAD` comes from the worker's own origin (an
  `Origin` on the `Host` it was sent to) and sends the session's proof in
  `x-mason-csrf`, as on the host, else 403 `Invalid request proof`. Sessions and tickets
  follow the same offline grace as keys. `GET /api/v2/session` on the
  worker answers a session's `SessionInfo` (`accountId`, `name` from the
  worker's copy of the accounts, `role`, `permissions`, `csrf` and empty
  `emails`) with its `sub`, and 401 otherwise.
- **A browser without a credential** (one that accepts `text/html`) is
  sent to the host's `/device-ticket`, with this worker's fingerprint as
  `node` and the path it asked for as `next`; to the master's when the
  `host` setting has no origin. With neither origin set it is 401
  `Sign in on the master: no address is set`.

### The cluster mesh

Every node of a cluster (the master, its workers and its host) runs a
device engine, and the engines link to each other directly, node to node,
in one mesh. A request for a device at any node's
`/api/v2/test-devices` reaches the engine of the node the device is on
without passing through the master, and a listing at any node lists every
node's devices.

- **Members and names.** Each member has a mesh name, which its device ids
  and lease ids carry: `mock-1@bravo` is `mock-1` on the member named
  `bravo`. A node gets its name from its host name when it is paired (or
  at its first link up, for a node paired before the mesh), made unique
  with `-2`, `-3` …; the master's comes from its own host name. Names are
  1–32 of `a-z`, `0-9` and `-`. `mason nodes list` shows them, and an
  administrator renames one (Renaming, below).
- **The mesh port.** Each engine listens for the other members on its
  mesh port, `masond <role> --mesh-port` (9330 by default); a member is
  dialed at its node's address on that port, the master at its `master`
  setting's origin. Two nodes on one computer need a mesh port each. The
  firewalls Mason makes for cloud hosts and pool workers let the mesh port
  in from anywhere: it answers nothing without a cluster certificate.
- **Peers come from the master.** The master sends each member the list of
  the others over its link, and sends it again whenever a node is paired,
  removed or renamed, or changes address or version. A member keeps its
  last list across restarts, so the mesh carries on while the master is
  away.
- **Either side dials, one link per pair.** A member that can dial out but
  cannot be dialed still joins: the other side's link to it carries its
  requests both ways. A screen stream from such a member, which needs a
  link of its own, is `PEER_UNAVAILABLE` with `reason` `peer-not-dialable`.
- **Test machines through the relay.** A test machine paired at
  `machine:<id>:<port>` (section 8) is a member no peer can dial. Its
  links go through the master: every pair with it as one end is
  `via: "relay"` in the peer list the master sends, the others stay
  `via: "direct"` and never touch the master. In that list the relayed
  member's address is the placeholder `https://relay.invalid:<mesh port>`,
  which the relay transport ignores (the mesh's TLS is pinned to the
  peer's mesh name); `GET /api/v2/mesh` shows it with `via: "relay"` and
  an empty `addr`. Two relayed members link to each other through the
  master, and screen streams and screenshots between them take bulk links
  the same way. Mesh links through the relay, section 20, says how.

**Certificates.** The master holds the cluster's mesh CA and issues each
member a mesh certificate for its mesh name. Links use mutual TLS 1.3
against the CA: a member without a certificate from it, with an expired
or revoked one, or with one for a name that is not in the list, is
refused. A certificate lasts the `cluster` setting's `offlineGraceHours`
(default 72) and is renewed while the member is connected, once less than
half of it is left. A member's mesh key never leaves its computer, and the
CA's key never leaves the master.

**The CA and backups.** With backups configured, the master makes the CA
and saves it only after a backup holding it has been pushed; until then
`GET /api/v2/mesh` says `pending`, with the notice
`The cluster mesh is waiting for a backup: …`, and the master tries again
after the next backup that succeeds. Without backups it makes the CA at
once and warns, in `masond status` and `GET /api/v2/mesh` (`unbacked`),
`The mesh CA is not backed up: configure backups. …`, until a backup holds
it. A master restored without its CA makes a new one and reissues every
certificate.

**Revocation.** Removing a node revokes its certificates in the same push,
and every other member drops its links to it at once. A node removed while
the master is down keeps its links until its certificate expires.

**Version skew.** Members link with each other whatever Mason versions they
run, so a cluster is upgraded one node at a time. `GET /api/v2/mesh` gives
each member's `version`. A node on Mason 2.17 or earlier keeps its own rule
until it is upgraded: it refuses mesh links with a member of another major
version, or more than one minor version away, so its devices are missing from
the other members' lists, and theirs from its own. Its link to the master,
and its upgrade, do not use the mesh; once it is upgraded it links, with no
restart of the master. The master upgrades every worker and host of its major
version to its current release by itself.

**The caller across the mesh.** The node a request enters forwards the
caller (its `sub`, role and `testDevices.*` permissions) with the request,
and the node the device is on accepts it only over a mutually
authenticated mesh link. Lease holders, the rules on another principal's
lease and `testDevices.shell` work the same wherever the device is.

**Renaming.** `POST /api/v2/nodes/:fingerprint/mesh-name` (section 8), or
`mason nodes mesh-name bravo bravo-two`, renames a member: it shows the
device ids it changes before it is confirmed, revokes the member's
certificate and issues one for the new name, and is recorded in the audit
log. The member's devices are then `<device>@<new name>`.

**One node through a target.** `mason --target <name>/<node>` enters the
mesh at the node `<name>` names and works on `<node>`'s devices only:
`mason devices` lists only ids ending `@<node>`, a device id given without
an `@` is taken as `<id>@<node>`, and a lease or reservation by selector
picks only on `<node>` (`--hub`, if given, must name it too). A node the
entry's mesh does not hold is `DEVICE_NOT_FOUND`
`no hub named <node> in the mesh`.

```sh
mason devices --target lab/bravo
mason lease --target lab/bravo --device mock-1 --holder "ci run 42"
mason screenshot screen.png --target lab/bravo --device mock-1
mason release --target lab/bravo --device mock-1
```

**`GET /api/v2/mesh`**, on the master, with `nodes.read`, answers the
mesh: the CA (never its key), each member with its address, version,
certificate and whether it is connected, and the revoked certificates that
have not expired. `mason cluster mesh` prints it.

```ts
import type { MeshStatus } from "@mason/api";

export const mesh: MeshStatus = {
  state: "ready",
  ca: {
    fingerprint:
      "sha256:3f1c0d7a9b2e4c6f8a1d3b5e7c9f0a2b4d6e8f0a1c3e5b7d9f1a3c5e7b9d0f2a",
    createdAt: 1793450000000,
    masterName: "main",
    backedUp: true,
  },
  members: [
    {
      name: "main",
      role: "master",
      fingerprint: "mldsa65:TWFzdGVyZmluZ2VycHJpbnRzYW1wbGUwMDAwMDAwMDA",
      addr: "https://192.168.1.10:9330",
      version: "2.0.0",
      via: "direct",
      certificate: {
        serial: "1f2e3d4c5b6a79880011223344556677",
        notBefore: 1793449700000,
        notAfter: 1793709200000,
      },
      connected: true,
      meshReady: true,
    },
    {
      name: "bravo",
      role: "worker",
      fingerprint: "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
      addr: "https://192.168.1.20:9330",
      version: "2.1.0",
      via: "direct",
      certificate: {
        serial: "7766554433221100887766554433221f",
        notBefore: 1793449700000,
        notAfter: 1793709200000,
      },
      connected: true,
      meshReady: true,
    },
    {
      name: "tm-ubuntu",
      role: "worker",
      fingerprint: "mldsa65:VGVzdG1hY2hpbmVmaW5nZXJwcmludHNhbXBsZTAwMDA",
      addr: "",
      version: "2.1.0",
      via: "relay",
      certificate: {
        serial: "2f3e4d5c6b7a8998a0b1c2d3e4f50617",
        notBefore: 1793449700000,
        notAfter: 1793709200000,
      },
      connected: true,
      meshReady: true,
    },
  ],
  revoked: [
    {
      serial: "0a0b0c0d0e0f10111213141516171819",
      name: "hostb",
      revokedAt: 1793451000000,
      notAfter: 1793709200000,
    },
  ],
};
```

`state` is `ready`, `unbacked` or `pending` (The CA and backups, above),
with `reason` when it is not `ready`. A member's `meshReady` is false until
it has answered for its mesh key, and `certificate` is absent until it has
one. `addr` is empty for a member no other member can dial.

### Cloud devices

Real phones in AWS Device Farm are test devices too, served by the
master's engine alone, and leased from any node of the cluster.

- **On the master's engine.** While `cloud.deviceFarm` names an `aws`
  account (section 12, Device Farm), the master's masond pushes that
  account's key, its limits and the budget's state to its own engine over
  the engine's admin socket, at every start of the engine and on every
  change, and removes them when Device Farm is turned off. No file, flag or
  environment variable carries the key, and no other node gets it. The
  engine tells the other members of the mesh it has Device Farm.
- **From any entry.** A catalog, lease or reservation with
  `location: "cloud"` at any node's `/api/v2/test-devices` goes to the
  master's engine. With no account active it is `USAGE` `no hub in this
mesh has Device Farm credentials`.
- **Ids.** A cloud phone is `df-<8 hex>` on the master, and
  `df-<8 hex>@<master's mesh name>` from another entry, with `location`
  `cloud` and the model's name. Releasing the lease, or its idle release
  or end, stops the Device Farm session.
- **`testDevices.cloud`.** A developer has it by default. The node a
  request enters checks it before it routes a cloud request, and the
  master's engine checks it again, before it asks Device Farm anything, for
  callers at its own node and those forwarded over the mesh. A refusal is
  403 `testDevices.cloud is needed to use cloud devices`. A cloud lease
  also needs `testDevices.lease`, as any lease does.
- **The limits.** The active account's `maxDevices` (409 `BUSY` when that
  many are held or launching), `idleReleaseMinutes` and `sessionMinutes`
  (a lease longer than the session is refused before a launch).
- **The budget.** Every session's minutes are recorded on the master and
  priced at its account's `pricePerMinute` against the one monthly cloud
  budget (section 12, Cloud budget), running sessions as they run. Once the
  budget is spent, a new cloud lease is 409 `BUSY` with the budget's
  sentence, `The monthly cloud budget of $200 is spent. It resets on
  2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under
  Cloud budget`; phones already held run to their lease's end. An account's
  own `monthlyBudget` closes the gate the same way for that account. `GET
  /api/v2/cloud/budget` shows Device Farm's share:

```ts
import type { CloudBudget } from "@mason/api";

export const budget: CloudBudget = {
  monthly: 200,
  spent: 14.5,
  deviceFarm: {
    dollars: 2.04,
    minutes: 12,
    sessions: 2,
    running: 1,
    byAccount: {
      df: {
        dollars: 2.04,
        minutes: 12,
        sessions: 2,
        running: 1,
        monthlyBudget: 50,
      },
    },
  },
};
```

`spent` is this month's dollars across pools, test machines and their
snapshots, test storage and Device Farm, priced when the request is
answered (Device Farm's share, `deviceFarm`, at the same instant), and
`notice` says why pools stop growing, once the spend nears or passes the
budget.

```sh
mason device catalog --location cloud --platform android --target lab
mason lease --location cloud --platform android --name 'Google Pixel 8' --target lab/bravo
mason screenshot screen.png --target lab/bravo --device df-2fd5de78@main
mason release --target lab/bravo --device df-2fd5de78@main
```

### Port forwarding

A lease can forward TCP connections through the master, in either
direction:

- **Toward the agent** (the default), so an app on a leased device reaches
  a service on the lessee's machine (a JavaScript bundler, say): the
  device's node listens on a port, and each connection the device makes to
  it is carried to `127.0.0.1:<port>` on the lessee's machine.
- **Toward the device**, so a tool on the lessee's machine reaches the
  leased device (Chrome DevTools on a page, a debugger or a server inside
  an app): `mason forward` listens on `127.0.0.1:<port>` of the lessee's
  machine, and each connection made there is carried to the device's node,
  which connects it to a target on the device.

A forward is plain TCP: HTTP, WebSocket or any other protocol
works, and no node parses or logs the bytes it carries.

**Which devices.** Each device in `GET devices` carries `portForward:
true` when its node can forward for it: a physical phone with a known
Wi-Fi address, a simulator or emulator on the node, or a browser on the
node. Otherwise `portForward` is left out and `portForwardReason` is
`cloud device`, `TV`, `computer device` or `no known address`. A physical
iPhone has an address only when its node can run WebDriverAgent (an Apple
team in Settings → Apple). That is for forwards toward the agent. What a
forward toward the device may connect to is `forwardTargets`, by the kind
of device: `["tcp", "localabstract"]` on Android, `["tcp"]` on an iPhone,
iPad or iOS simulator, `["devtools"]` on a browser; a device with none
has `forwardTargetsReason` (`cloud device`, `TV`, `computer device`). No
page shows these fields.

**Leasing for it.** A lease asks for the capability with `"require":
["portForward"]` (`mason lease --forward`); a reservation takes no
`require`, and the lease it starts cannot forward ports. A selector passes
over devices without it, and over devices on a node whose Mason predates
forwarding; a lease naming such a device is 501 `CAPABILITY_UNAVAILABLE`
("<device> cannot forward ports: cloud device", "<device>'s node runs a
Mason without port forwarding"). A node the master cannot dial carries no
forward either: a selector passes over its devices too, and a lease naming
one is 503 `PEER_UNAVAILABLE` with `reason` `peer-not-dialable`. With
`location: "cloud"` the lease is refused before anything is launched. A
phone with no known address can still take forwards toward it, so a lease
that names it by id is granted, while a selector passes over it. The
node keeps the requirement with the lease across an engine restart; the
lease answer does not list it. `mason lease --device … --forward` while you
already hold a lease on the device that was taken without it is
`CAPABILITY_UNAVAILABLE`: release that one first.

```sh
curl -sS -X POST "$MASON/api/v2/test-devices/leases" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"select": {"platform": "android", "kind": "emulator"}, "require": ["portForward"], "holder": "metro"}'
```

**The routes.** Under the lease's `X-Maestro-Lease`, with
`testDevices.lease`, and only for a lease granted with `require:
["portForward"]` (else 501 `CAPABILITY_UNAVAILABLE`):

| Request | Answer |
| --- | --- |
| `POST devices/<id>/forwards` with `{label?, direction?, target?}` (`label` at most 64 characters) | `{ok, id, device, direction, target?, deviceHost?, devicePort?, label?, createdAt, attached}` |
| `GET devices/<id>/forwards` | `{ok, forwards: [{id, device, direction, target?, deviceHost?, devicePort?, label?, createdAt, attached}]}`, the lease's forwards on the device |
| `DELETE devices/<id>/forwards/<fid>` | `{ok, id}`; the listener and its connections close |

`direction` is `toAgent` (the default) or `toDevice`. `toAgent` answers
`deviceHost` and `devicePort`; `toDevice` takes a `target` and answers it:

| `target` | Reaches | Needs |
| --- | --- | --- |
| `tcp:<port>` | a port on the device's own loopback: Android, iPhone, iPad, iOS simulator | the lease |
| `localabstract:<name>` | an abstract Unix socket on Android, such as `chrome_devtools_remote` | the lease |
| `devtools` | the DevTools of a leased browser's pages | the lease and `testDevices.shell` |

The lease alone reaches any port of the device, adbd, WebDriverAgent and
UIAutomator included. `devtools` needs `testDevices.shell` (else 403
`FORBIDDEN`) because DevTools is unfiltered and can read the node's files;
a key that loses the permission loses the forward when its stream next
attaches. A target the device does not list, and a simulator's port that no process of the
simulator listens on, is 501 `CAPABILITY_UNAVAILABLE`, and so is a
`toDevice` forward on a node whose Mason predates them ("<device>'s node
runs a Mason without forwarding toward the device").

Toward the agent, the app connects to `deviceHost:devicePort` (`10.0.2.2` on an Android
emulator, `127.0.0.1` on a simulator or a browser, the node's LAN address
for a physical phone). `attached` is true while the lessee's broker has
the forward's stream open; until then a connection is accepted and closed
at once. A lease holds up to 6 forwards at once, of both directions
together, and each carries up to 64 connections; a seventh forward is 409
`FORWARD_LIMIT` ("<device> already has 6 forwards on this lease"), and a
node with no free port left is 503 `NO_FORWARD_PORT`. Every end of the
lease (release, expiry, removal, a failed attach, the device stopped or
deleted) closes its forwards; a node restart drops them, and a restored
lease has none. The engine's reference (`engine/docs/daemon/rest.md`,
`network.md` and `hub.md`) has the listeners, the checks on who may
connect, and the mesh.

**The node's port range.** `masond master [--worker] --forward-ports
<lo>-<hi>` and `masond worker --forward-ports <lo>-<hi>` set the ports the
node's forwards listen on; masond passes the range to its engine and
writes it into the installed service's arguments. Without it the engine's
default, `41000-41999`, applies. A range that is not two integers with
1024 ≤ lo ≤ hi ≤ 65535 is refused at start. The flag is the only way to
set it: the engine's `MASON_FORWARD_PORTS` is not passed through.

**`GET /api/v2/test-devices/forwards/session`**, on the master, is a
WebSocket upgrade that carries every forward of one broker. It takes an
API key (`Authorization: Bearer`), and needs `testDevices.lease`; the
broker pins the master's certificate by its SPKI, as the CLI does. The
master checks the key and the permission, again whenever a key or an
account changes and every 25 s, and ends the session once the key is
revoked, expires or loses a permission the session was opened with, or
gains a `testDevices` permission; the broker then reconnects with it. An
engine that does not answer the upgrade within 15 s is 502. The master
passes the WebSocket's bytes unchanged to its own
engine (`/v1/forwards/session`), which carries the multiplexing: one
stream per forward, each starting with a header line
`{"forward":"<fid>","device":"<id@node>","lease":"<lease id>"}`, bridged
to the device's node with the caller as the principal; the node checks
that the caller holds the lease. When the lease ends, or the forward is
deleted, the node opens one last inner stream whose only line is
`{"ended":"lease-ended"}` or `{"ended":"removed"}`; a stream refused for
good gets that line with the `refused` member below beside `ended`. A forward whose
stream cannot be carried now (its node cannot be dialed, say) gets
`{"refused":{"code":"…","message":"…"}}` there instead, and may be opened
again later. Every other inner stream is one connection: it starts with
the line `{}`, and the broker answers it with `{}` once its local port has
taken the connection, or with a `refused` line, on which the node closes
the device's connection. On a forward toward the device the broker opens
those streams, and the node answers each once it has connected to the
target, or refuses it with the reason. The `/api/v2/test-devices` proxy carries no
upgrades, so this is the only way in.

**The forward broker.** `mason forward add` hands the forward to a broker
on the lessee's machine, which keeps the WebSocket open and connects each
incoming connection to the local port, or, for a forward toward the
device, listens on the local port. One broker runs per OS user,
master URL (with its pin), API key and holder session, so agents that share
a key and hold no session share it:

- **Files.** `~/.mason/forward/<h>.sock` (mode 0600, in a 0700
  directory), `<h>.lock` and `<h>.log` (rotated at 10 MB), where `<h>` is
  the first 12 hex digits of the SHA-256 of the master URL, a NUL byte and
  the key's fingerprint, and, for a master known by its pin, another NUL
  byte and the pin: a corrected pin starts a broker of its own. Under a
  [holder session](#23-holder-sessions) its id follows, so each session has a
  broker of its own, which acts under that session: `ls`, `rm` and `status`
  reach the broker of the session they run under.
- **One at a time.** `mason forward add` connects to the socket; when
  nothing answers it takes an exclusive lock on `<h>.lock`, tries again,
  and otherwise starts `mason forward broker --target <t>` detached in its
  own session, in `~/.mason/forward`, and waits up to 5 s for the socket.
  The broker holds the lock for its whole life, so callers that start at
  once start one broker; an `add` that reaches one just as it exits starts
  the next.
- **Owners.** Each forward records `ownerPid`. Every 10 s the broker
  checks each owner; when it has exited, the broker deletes the forward on
  the node and drops it. A deletion that fails (`rm`'s too) is tried again
  every 10 s, for 10 minutes; `ls --json` shows the forward meanwhile with
  `"removing": true`.
- **Reconnect.** When the WebSocket drops the broker reconnects with
  backoff (1 s doubling to 30 s) and reopens each forward's stream; when
  only a forward's own stream drops, it is reopened the same way. The wait
  starts over once a WebSocket, or a stream, has lasted 30 s. A forward
  whose lease has ended, or that its node no longer lists (after a node
  restart, say), is dropped.
- **The local port of a forward toward the device** is bound before the
  forward is made on the node, so a port in use, also by a program that
  listens on every address, fails the `add` with nothing to undo. It closes with the forward: on `rm`, when the owner
  exits and when the lease ends. While the broker reconnects it stays
  bound, and a connection made meanwhile is closed at once.
- **Older versions.** A broker still running from an older `mason` cannot
  forward toward a device, and `add` says so: "the running forward broker
  is older than this mason and cannot forward toward a device; it exits
  after its last forward ends". A master or node that predates it gives
  "<device>'s node runs a Mason without forwarding toward the device".
- **Idle exit.** With no forwards for 60 s (`--idle`), it closes the
  WebSocket, removes its socket, releases the lock and exits 0. Its
  forwards end with their leases, so it exits once every lease it served
  is over. Stopped by `SIGINT` or `SIGTERM`, it first deletes the forwards
  it holds, within 3 s; one that was killed cannot, and they end with
  their leases.

| Command | |
| --- | --- |
| `mason forward add --target <t> --device <id@node> --lease <lease id> --local 127.0.0.1:<port> [--owner-pid <pid>] [--label <text>] --json` | Starts the broker if needed, creates the forward through it, waits up to 15 s for the forward's stream (one that never attaches is deleted, and the error names why) and prints `{"forward":"<fid>","deviceHost":"…","devicePort":…,"label":"…"}`. `--owner-pid` defaults to the process that ran the command (the shell or script, also with the npm package's `mason`). Pass `--owner-pid $$` under `npx`, in a pipeline and in `$(…)`: the process that ran it is then npm's or a subshell, which ends with the command, and the forward with it. Each call adds one forward, up to 6 per lease; a seventh exits non-zero with the node's `FORWARD_LIMIT` sentence |
| `mason forward add --target <t> --device <id@node> --lease <lease id> --to-device <target> [--local 127.0.0.1:<port>] [--owner-pid <pid>] [--label <text>] [--json]` | Forwards toward the device: listens on `--local` (default `127.0.0.1:0`, a port the system picks; any other address is a usage error) and prints that address and the target, or with `--json` `{"forward":"<fid>","direction":"toDevice","target":"…","localAddress":"127.0.0.1:<port>","label":"…"}` |
| `mason forward ls --target <t> [--lease <lease id>] --json` | The broker's forwards, optionally one lease's: label, direction, `deviceHost:devicePort` or the target, the local address and whether the owner is alive |
| `mason forward rm --target <t> <fid>` | Deletes a forward |
| `mason forward status --target <t> --json` | The broker's pid, uptime, forward count and connection state, or `{"running":false}` |
| `mason forward broker --target <t> [--idle <duration>]` | The broker itself, which `add` starts; `--idle` defaults to `60s` |
| `mason lease … --forward` | Leases with `require: ["portForward"]` |

```sh
OUT=$(mason lease --target lab --platform android --kind emulator --forward --json)
LEASE=$(jq -r .lease.id <<<"$OUT"); DEVICE=$(jq -r .lease.device <<<"$OUT")
mason forward add --target lab --device "$DEVICE" --lease "$LEASE" \
  --local 127.0.0.1:8081 --label metro --owner-pid $$ --json
mason forward ls --target lab --json
mason release --target lab --lease "$LEASE"   # closes its forwards; the broker exits 60 s later
```

DevTools on a page of a leased browser, with a key that has
`testDevices.shell`:

```sh
OUT=$(mason forward add --target lab --device "$BROWSER" --lease "$LEASE" --to-device devtools --owner-pid $$ --json)
curl -s "http://$(jq -r .localAddress <<<"$OUT")/json/list"   # open a page's devtoolsFrontendUrl in Chrome
```

Only pages are served, not the browser as a whole, and Mason keeps driving
them meanwhile. The engine's reference
(`engine/docs/daemon/hub.md`, DevTools of a leased browser) has the paths
and limits. For Chrome or a WebView on a leased Android device, forward to
`localabstract:chrome_devtools_remote` or
`localabstract:webview_devtools_remote_<pid>` instead.

### Audit and system logs

Every device step is recorded once, by the engine that owns the device:
each one-shot command, each step of a step list or a flow (at every
nesting depth, never rolled up into its flow), each flow, each app install
or uninstall, each `eval` and `vars` call, and each lease action (acquire,
reserve, start, renew, release, expire, end), including a request the lease
gate refuses. A record keeps the owning node's mesh name at the time, the
device id and lease id in the client's `<id>@<mesh name>` form, the
principal (`key:<id>` or `account:<id>`), the client's label (the
`X-Mason-Client-Label` header, or a lease's holder text) and address, and
the node the client entered when it is not the owner.

- **Redaction.** Before a record leaves the engine, every value whose name
  marks it as a secret is reduced to its length, `{"redacted": <length>}`:
  a name that contains `secret`, `password`, `passphrase`, `token`,
  `apikey`, `api_key` or `credential`, or is exactly `pin`, in any case,
  whether it names a request field, a setting, or an entry of an env map,
  `--env` or `vars`. Every other value is
  kept: an env or vars entry such as `API_HOST` keeps its value, and typed
  text is kept (`inputText`'s args are `{"text": "<the text>"}`). The
  engine's own daemon log, session reports, step events and step answers
  show typed text as `"<redacted, N chars>"` instead; a record keeps it in
  its args, and a record's `error` has it scrubbed the same way. Inside
  free text (a message, a log line, a record's `error`), only typed text
  of four or more characters is replaced: shorter typed text that a driver
  echoes there stays as it is. A step's
  args are its fields under their flow-file names, without a compound
  step's children; a string over 4,096 characters is cut with
  `…(+<n> chars)`, and an error's text is kept to 1,000 characters.
- **Delivery.** The engine spools its records to disk until its node's
  masond takes them; each node keeps them in its `logs.sqlite` outbox and
  sends them to the master over its link in acknowledged batches. Records
  made while the master is away arrive when the link is back, and a
  record delivered twice is stored once, by its id.
- **SSH sessions.** Every session through the master's SSH relay to a test
  machine (`mason ssh`, `scp`, `--forward`, `--proxy`) is one
  `SshSessionRecord`: written when it starts, without `end`, and
  replaced at its end by the record with `end`, the bytes each way and each
  `direct-tcpip` forward with its bytes. `node` is the master's mesh name;
  `transport` is `websocket`, `host` or `local` (the master's own, in
  process). The `audit` table still holds the session's `ssh.session` row.
- **Retention.** The master keeps device commands and SSH sessions in its
  own `logs.sqlite` for 30 days: a session by its end, or its start while it
  is open. They are never in `master.sqlite`, so no backup holds them.
- **Resource events.** Test storage's, address pairs' and snapshots' audit
  rows (every `testStorage.*`, `addressPair.*` and `testSnapshot.*` action)
  and `testMachine.restore` are also master system-log lines, one per
  committed row, `<action> <target> by <actor>`: a Space's create writes
  `testStorage.create`, `testStorage.made`, `testStorage.key` and
  `testStorage.ready`, its delete `testStorage.delete` and
  `testStorage.deleted`, and a reap `testStorage.reap <name> <reason>` and
  `testStorage.deleted`. No line holds a key or its id. A row its
  transaction rolled back writes none. They are read with the master's other
  lines (`GET /api/v2/logs/system?node=<master>&q=testStorage.`), and shipped
  with them.
- **System logs** stay on each node: masond's own log (its `<role>.log`
  under launchd, its journal under systemd, otherwise its last 5,000 lines
  in memory) and its engine's `daemon.log`. The master reads a node's lines
  over its link when asked.

Every route below is on the master, needs both `testDevices.read` and
`audit.read` (403 otherwise), and answers newest first. `audit.read` is a
manager's and an administrator's; a key's permission list may leave it out,
and no list gives it to a developer or a tester. An unknown query field or a
malformed value is 400. `limit` is 1 to 1000 (100 when left out). `since`
and `until` are an ISO 8601 time or a span back from now (`30m`, `2h`,
`7d`). Every filter is an exact match. A page with more after it has
`next`, an opaque cursor: pass it as `before` for the page after; a page
without `next` is the last.

| Route                              | Query                                                                                                                                                                                       | Answer                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET /api/v2/logs/device-commands` | `device`, `principal`, `lease`, `node`, `kind` (`command`, `step`, `flow`, `install`, `lease`), `flow`, `result` (`ok`, `failed`, `unsure`, `refused`), `since`, `until`, `before`, `limit` | `{records: DeviceCommandRecord[], next?}`                                                                |
| `GET /api/v2/logs/ssh-sessions`    | `principal`, `machine`, `open` (`true`: only sessions without an end), `since`, `until`, `before`, `limit`                                                                                  | `{records: SshSessionRecord[], next?}`                                                                   |
| `GET /api/v2/logs/system`          | `node` (a mesh name, required), `source` (`masond` or `engine`; both when left out), `q` (a substring), `since`, `until`, `before`, `limit`                                                 | `{records: SystemLogLine[], next?}`; 404 `unknown node <name>`, 503 `node <name> is not connected`       |
| `GET /api/v2/logs/status`          | none                                                                                                                                                                                        | `{store, retentionDays, oldest?, counts: {deviceCommands, sshSessions}, outbox: {master}, systemSource}` |

`status` names the store (`local`), the retention in days, the oldest
record, the counts, the rows waiting in the master's outbox, and where
system lines are read (`link`: from the node itself).

**On the host** these routes are forwarded to the master: for an API key
with its bearer token, and for a signed-in host session as a read (no
request proof), with the session's account, which the master checks for
both permissions. A host session's request of any other method to
`/api/v2/logs/*` is refused by the host with 403.

```ts
import type { DeviceCommandRecord } from "@mason/api";

export const typed: DeviceCommandRecord = {
  id: "b2f0c1d4e5a6:118",
  at: "2026-12-02T12:00:03.250Z",
  node: "bravo",
  entryNode: "alpha",
  deviceId: "pixel-8@bravo",
  deviceModel: "Pixel 8",
  platform: "android",
  leaseId: "4c1d2e3f@bravo",
  principal: "key:7",
  clientLabel: "ci@build-3",
  clientAddress: "192.0.2.10",
  kind: "step",
  name: "inputText",
  argsRedacted: { text: "hello from the flow" },
  result: "ok",
  durationMs: 412,
  flowId: "f-9a8b7c6d",
};

export const env: DeviceCommandRecord = {
  ...typed,
  id: "b2f0c1d4e5a6:117",
  kind: "flow",
  name: "flow",
  argsRedacted: {
    env: { API_HOST: "staging.example.test", API_TOKEN: { redacted: 32 } },
  },
  durationMs: 2210,
};
```

### OpenSearch

The master keeps device-command records, SSH sessions and (while shipping
is on) every node's system lines in its own `logs.sqlite` for 30 days. An
administrator can move them to an OpenSearch cluster instead: Mason then
writes them there, reads `/api/v2/logs/…` from there, and keeps only a
short local tail on each node. With OpenSearch connected, every
`/api/v2/logs/…` read keeps its route, permission, filters and answer;
querying OpenSearch directly is an addition.

**Connecting.** The `logShipping` settings area (`GET|PUT
/api/v2/settings/logShipping`, or `mason settings set logShipping --file
<json>`) holds the store and the connection. Managers read it; only
administrators write it. A write is a patch: a field left out keeps what is
stored, and `null` clears it. `password` is write-only (read as `{set:
true}`; `{keep: true}` keeps it). Setting `store: 'opensearch'`, or changing
the URL, username, password, CA or prefix while it is set, first reads `GET
/` with them and is refused with OpenSearch's reason ("OpenSearch refused
the credentials", "Mason needs OpenSearch 2.0 or later …", "OpenSearch is
unreachable: …"). Basic authentication only; the URL is `https://host:port`
with no user info or path. A cluster with a private CA takes its PEM in
`caCertificate`, which Mason trusts for that cluster alone. The area is
audited and in the encrypted backup, credentials included. `endpoints` is
accepted only on a master started with `--test-endpoints`.

```ts
import type { LogShippingSetting } from "@mason/api";

export const logShipping: LogShippingSetting = {
  store: "opensearch",
  url: "https://opensearch.example.com:25060",
  username: "doadmin",
  password: { keep: true },
  indexPrefix: "mason",
  retentionDays: 45,
  tailMb: 4,
  queueMb: 1024,
};
```

**What is indexed.** Each record goes to a daily index named for its stream
and its UTC day, under its own id, so a record delivered twice replaces
itself: `<prefix>-device-commands-YYYY.MM.DD`,
`<prefix>-ssh-YYYY.MM.DD` and `<prefix>-system-YYYY.MM.DD`. A row that can
never be indexed (OpenSearch refuses it as malformed, its id is empty or
over 512 bytes, or a device command's record id is not its row's id) is
dropped, counted in the status (`rejected`) and kept in
`<prefix>-rejected-YYYY.MM.DD` with the reason; it is not retried, and it
never holds back the rows behind it. Malformed means a 400 item of a
document-level type (`mapper_parsing_exception`, an immense term's
`illegal_argument_exception`, a parse error). A write is retried when the
store fails: OpenSearch unreachable, Mason's credentials refused, or any
other failed item, such as a daily index the cluster cannot create at its
shard limit (`validation_exception`) or a closed index, also when it fails
the copy in `<prefix>-rejected-*`. Mason installs an index
template for each and redacts nothing of its own: it stores the records as
the log service makes them. Two masters writing to one cluster need
different prefixes.

**Retention.** OpenSearch keeps records `retentionDays` days (30 to 365,
default 30); the local store always keeps 30. When the cluster has Index
State Management, the templates attach the policy `<prefix>-logs`, which
deletes an index one day past the retention; the master's hourly prune also
deletes every daily index past it, so the retention holds on a cluster
without ISM. A change of `retentionDays` updates the policy.

**Switching.** Connecting installs the templates and the policy, copies the
local store's last 30 days in (every record it keeps, a session that
started earlier and ended within them too; new records wait in the send queue while it
copies), switches the store and the system-line source, turns system-line
shipping on for every node, and empties the local tables. A master restart
mid-copy resumes where it stopped. A failed step is retried after 5, 10, 20
… 300 s, and the master's notices name it. Setting `store: 'local'`
disconnects: new records stay on the master again, the local tables start
empty, and OpenSearch keeps its history. A new password or CA takes effect
on the next write, with no switch.

**The send queue.** Records wait in the master's queue until OpenSearch has
accepted every row of a batch; an outage leaves them queued. The queue is
bounded at `queueMb` MiB (64 to 65536, default 1024): past it, system lines
are dropped first and counted, records are never dropped, and nodes hold
theirs until it has room. When writes or health probes have failed for 5
minutes, the master's notices say "OpenSearch is unreachable since …".

**The short local tail.** While shipping is on, each node's engine rotates
its `daemon.log` at half of `tailMb` (1 to 64, default 4), keeping one
previous file, and masond trims its own service log to its last `tailMb`
MiB.

**Create on DigitalOcean.** With a DigitalOcean account under Cloud
whose key an administrator entered (`adminKeyed`), an administrator can
have Mason create the cluster:
`POST /api/v2/logs/opensearch/provision` creates a one-node Managed
OpenSearch cluster `mason-logs-<the master id's first 8 characters>` (tags
`mason`, `mason-logs`) in the region and size given, at the newest version
DigitalOcean lists unless one is given, and answers 202 with
`{provisioned}` in state `creating`; a create DigitalOcean refuses answers
400 with its reason.
Mason reads it every 30 s; once it is `online`, Mason limits its trusted
sources to the master's public IPv4 address, saves its URL, user and
password (and its CA when TLS needs it) into `logShipping`, and connects,
which starts the switch. A master restart while it is being created resumes
the wait; at start and hourly, a changed master address updates the trusted
source. While it is being created, a `logShipping` write that connects
another cluster by hand is refused: delete the cluster first. A create
DigitalOcean refuses is `failed` with its reason ("DigitalOcean POST
/databases: 422 …") and made no cluster, so a new create is allowed. A
cluster that failed after it was created (not online after 45 minutes, or
online but not connected by then) is `failed` with the reason and left in
the DigitalOcean account: a new create answers 409 until Delete cluster
deletes it. The cluster is billed to the DigitalOcean account and is not
counted in `cloud.monthlyBudget`. Whoever holds the account holds the
cluster and every record in it, so an account whose key no administrator
entered is never used: the options, the create and Delete cluster answer
409 ("An administrator must re-enter the key of account …"), and the wait
of a cluster being created ends `failed` with that reason. A key replaced
while the cluster is made gets it deleted again, unrecorded.

**Delete cluster.** `DELETE /api/v2/logs/opensearch/provisioned` with
`{confirm: <the cluster's name>}` deletes a cluster Mason created, with
every record in it, and clears `provisioned` and the connection fields that
pointed at it. It is refused while the logs are kept in that cluster
(disconnect first). A cluster an administrator connected by hand can only
be disconnected.

| Route                                        | Body or query                                               | Answer                                                                                                                                                                                                                                                   | Permission      |
| -------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `GET /api/v2/logs/opensearch`                | —                                                           | `OpenSearchStatus`: the store, the cluster, the switch, the queue, `provisioned`                                                                                                                                                                         | `settings.read` |
| `POST /api/v2/logs/opensearch/check`         | `{url, username, password \| {keep: true}, caCertificate?}` | `{ok, version, clusterName, health, ism}`, or 400 with the reason                                                                                                                                                                                        | administrator   |
| `GET /api/v2/logs/opensearch/options`        | `?account=<id>`                                             | `OpenSearchOptions`: `{account, regions, versions, sizes}`; 409 for an account no administrator keyed                                                                                                                                                    | administrator   |
| `POST /api/v2/logs/opensearch/provision`     | `{account, region, size, version?}`                         | 202 `{provisioned}`; 409 when one exists, when a failed one is still in the DigitalOcean account (delete it first), when the logs are in OpenSearch, or for an account no administrator keyed; 400 with DigitalOcean's reason when it refuses the create | administrator   |
| `DELETE /api/v2/logs/opensearch/provisioned` | `{confirm: <cluster name>}`                                 | 204; 400 on a wrong name; 404 with none; 409 while connected to it, or when no administrator keyed its account                                                                                                                                           | administrator   |

These routes are the master's only.

```ts
import type { OpenSearchStatus } from "@mason/api";

export const creating: OpenSearchStatus = {
  store: "local",
  queue: { rows: 0, bytes: 0, boundBytes: 1073741824, droppedSystem: 0 },
  rejected: 0,
  provisioned: {
    account: "do",
    databaseId: "9cc10173-e9ea-4176-9dbc-a4cee4c4ff30",
    name: "mason-logs-3f2a91c0",
    region: "nyc3",
    size: "db-s-1vcpu-2gb",
    version: "2",
    state: "creating",
    createdAt: 1796385600000,
  },
  retentionDays: 30,
  retention: "master",
  systemSource: "link",
};
```

### Node device configuration

The master holds every node's device configuration: which of its devices
a node shares, and how. A device a node's engine finds is not shared until
a manager adds it, and a node needs no configuration of its own. Each
node is named by its fingerprint (a mesh rename keeps its configuration);
the master's own fingerprint configures the master's own engine, whether or
not it runs a worker beside it.

Each shared device has its engine's local id (a serial, a UDID, an AVD, or
`mac` for the node's own screen), and optionally a `name` (1–64
characters; without one the device keeps the name its engine found), a
`description` (up to 500 characters), `capabilities` (a JSON object up to
16 KB), traffic `shaping` (`{ "conditioner": <id> }`, below) and a
`leaseMaxSeconds` (60 up to the cluster's maximum; a value above it that
the device already holds, seeded or set before the maximum was lowered, is
kept, and the push caps it). `mac` takes only a name and a description.

`capabilities` here is what was configured. In the device listing and in
lease answers, the node also adds the features a physical device has by its
kind to `capabilities.features`: `microphone` and `push` on an iPhone or iPad,
`microphone` on an Android device. A `withoutFeatures` array in
`capabilities` keeps the ones it names off:
`{"class": "ios-phone", "features": ["gpu"], "withoutFeatures": ["push"]}`.
A device configured with no `capabilities` lists none. An Android TV, or an
emulator reached as `host:port`, is taken for a physical Android device; when
it has no microphone, name `microphone` in its `withoutFeatures`. The
[engine's documentation](../engine/docs/daemon/config.md#features-mason-adds)
has the whole rule.

| Method and path                                                  | What it does                                                                           |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/v2/nodes/:fingerprint/devices`                         | The node's configuration, its discovered devices beside it, and what the node applied. |
| `PUT /api/v2/nodes/:fingerprint/devices`                         | Replaces the whole configuration: `{ "devices": [ … ], "engine"?: { "adbPath"? } }`.   |
| `PUT /api/v2/nodes/:fingerprint/devices/:id`                     | Adds or changes one shared device.                                                     |
| `DELETE /api/v2/nodes/:fingerprint/devices/:id[?endLeases=true]` | Unshares one device.                                                                   |

Every route needs `testDevices.manage` (managers and administrators; a key
with a permission list needs it listed: `This key's permission list does
not include testDevices.manage`). An unknown or removed fingerprint is 404
`No node has that fingerprint`. `master` in place of a fingerprint names
the master's own engine, for a caller that does not know the master's
fingerprint (the Test devices page). Every change writes an audit row
(`testDevices.config`) and is backed up within the debounce.
`GET /api/v2/nodes` counts each node's shared devices in `sharedDevices`.
`browsers` counts the headless browsers the node offers: the supported
sets' counts, without a set whose capability is no longer detected.

```ts
import type { NodeDevicesView } from "@mason/api";

export const view: NodeDevicesView = {
  node: {
    fingerprint: "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
    name: "bench-mac",
    meshName: "bravo",
    role: "worker",
    connected: true,
    version: "2.0.0",
  },
  shared: [
    {
      id: "<serial>",
      name: "Pixel 8",
      description: "Bench, left shelf",
      capabilities: { camera: true },
      leaseMaxSeconds: 3600,
      unshareAfterLease: false,
      createdAt: 1793450000000,
      updatedAt: 1793450000000,
    },
  ],
  discovered: [
    {
      id: "<serial>",
      name: "Pixel 8",
      platform: "android",
      kind: "device",
      shared: true,
    },
    {
      id: "<udid>",
      name: "iPhone",
      platform: "ios",
      kind: "device",
      shared: false,
    },
  ],
  engine: { adbPath: "/opt/android/platform-tools/adb" },
  applied: { revision: 4, at: 1793450000200 },
  pending: false,
  browsers: 2,
};
```

**What a node receives.** The master pushes a node its whole configuration
over its link when the node connects and within 200 ms of every change: its
devices, the [engine settings](#engine-settings), its adb path and only
the [test secrets](#test-secrets) it uses. masond writes it into its
engine's `config.json` (a cache, at mode 0600), and the engine shares
exactly those devices, under their names, within a second, with no restart.
`applied` is what the node answered for its last configuration, with
`error` when it could not apply it; `pending` is true while a change waits
for the node. An older node may not take a configuration:
`notice` says `This node runs Mason <version>; its configuration applies
after it is upgraded`. A changed adb path restarts the node's engine once,
with the path's directory first on its `PATH`.

**iPhone screen capture.** Streaming or recording a USB iPhone needs macOS's
Camera permission for the engine's capture helper on the Mac it is plugged
into. While a node's engine lists a physical iPhone or iPad, the node reads
its engine's `GET /v1/host/capture-permission` with every discovery listing
(each one 10 s after the previous one finished) and reports it as
`capture`; the first time it reads `not-determined` it asks its engine to
prime it (`POST`, admin socket), so macOS shows its prompt on that Mac at
once, with no capture started. When
the engine holds the Mac's Screen Sharing credentials (the node's screen,
`mac`, with its [test secrets](#test-secrets)) it clicks Allow itself.
`capture` is in the view while the node's last report lists a physical
iPhone, or while the permission is not `authorized`: `state`
(`not-determined`, `waiting`, `authorized`, `denied`, `restricted` or
`unknown`), `app` (the name the prompt shows), `screenSharing` (`ready`
when the engine can accept the prompt itself), `promptedAt`, `accept`
(`{by: "vnc", result: "accepted" | "failed", error?, at}`), `accepting`
(`true` while the engine is accepting the prompt over Screen Sharing; a
node primes again when Screen Sharing turns `ready` while the prompt
waits with no accept), and
`checkError` (why the engine's latest check got no answer, until one
does). The Nodes tab and the node's sheet say what to do: click Allow on
that Mac while its prompt is up (`waiting`), that Mason is accepting or
accepted it, that Mason will ask (again) while it is `not-determined` with
no prompt up, or, when it is off, to
turn it on in System Settings → Privacy & Security → Camera; Mason never
changes a decided permission. While still `unknown` they say Mason is
checking, or, once a check has failed, why it could not. A node of an earlier release reports none.

**Unsharing a leased device.** Leases on devices that stay shared are never
touched. A device unshared while it is leased or reserved stops being
offered, but its holder keeps it until the lease or reservation ends; the
master then deletes its row (`unshareAfterLease` is `true` meanwhile).
`?endLeases=true` ends its leases at once and unshares it.

**Shaping through a UDM conditioner.** A device's `shaping` is
`{ "conditioner": <id> }`, a [paired conditioner](#udm-conditioners)'s id
(400 `Conditioner <id> is not paired` for any other), or left out. Calls of
the device's own (`setTrafficShape`, `resetTrafficShape`), which Mason 2.19
and earlier took, are a 400 and nothing of that write applies: `Custom
traffic-shaping calls are no longer supported: shaping is {"conditioner":
<id>}, a paired UDM conditioner, or left out`. At its first start after the
upgrade the master removes stored ones and logs which devices had them; the
devices stay shared, with everything else they had. The node turns a
conditioner into two calls to masond's own loopback relay, which shapes the
device's Wi-Fi `address` (Device preparation, below) on the gateway:

- The push carries, in `secrets.conditioners`, only the conditioners that
  node's devices use: `{ host, port, certHash, keyId, key }`, where `keyId`
  is the node's fingerprint and `key` the node's own key derived from the
  conditioner's root key, which never leaves the master. masond keeps them
  in `<data>/test-secrets/conditioners.json` (0600), which `config.json`
  never names.
- masond writes the device's calls into `config.json` as `POST` and
  `DELETE http://127.0.0.1:<relay port>/conditioners/<id>/devices/${deviceId}/shape`
  with `Authorization: Bearer {{secret:CONDITIONER_RELAY}}`; the port and
  the token are new at each masond start, and masond writes the token into
  `shaping.json` as `CONDITIONER_RELAY`, the file's only entry, before its
  engine starts. The calls carry `"needsAddress": true`, so the
  engine's device listing says `trafficShaping: true` only while the phone
  can be shaped now: it has a Wi-Fi `address` and is neither `preparing`
  nor `failed`. Otherwise `trafficShaping` is left out and
  `trafficShapingReason` says why (`no Wi-Fi IPv4 address; join the test
  network`, `preparing (address)`, `not ready: <reason>`).
- On a set, the relay takes the device's address, finds the gateway's own
  entry for it in the conditioner's `GET /v1/devices` (by that address at
  the first set in a lease, then by the MAC the gateway listed it under, so
  a DHCP change during the lease is followed), maps `download`/`upload` to
  the conditioner's `down`/`up`, and sends a signed
  `POST /v1/shape {"merge": true, "shapes": [{ip, direction, mbit, latencyMs, jitterMs, lossPct}]}`.
  `merge` leaves every other device's shape alone. A reset sends a bare
  `{ip}` for each IP it shaped.
- On Android, each set first reads the phone's Wi-Fi address and MAC again
  over adb (one shell, no session, during the lease). Unchanged, it shapes
  as above. Changed (the phone joined another SSID), it shapes the new
  address only when the gateway lists the new MAC or address, clearing the
  old address's shape and learning the new MAC; otherwise it fails closed:
  409 `<device> is no longer on the network it was prepared on: …. Nothing
  was shaped`, with what the lease shaped cleared. A phone with no Wi-Fi
  address now fails the same way.
- An iPhone's address is never read during a lease (that needs a
  WebDriverAgent session), so a set goes by the MAC the gateway listed it
  under: when the gateway lists nothing under it, the step fails closed
  (`<device> is no longer at the address it was prepared with …`). The
  limit: a gateway can keep a departed phone's neighbour entry `REACHABLE`
  for minutes after it leaves, and for that time a set still shapes the
  old address. An iPhone that changes SSID mid-lease may go unshaped
  without the step failing; keep test iPhones on one SSID.
- The step fails, with the reason, when the device has no address known
  (`no address known for <device>: <reason>`), when the conditioner answers
  with an error, or when its `warnings` say the IP is not on a shaped
  network. Values that are not numbers ≥ 0, or a direction other than
  `download`, `upload` or `both`, get 400 before any call.
- A lease's end resets the device's shape (the session's own reset, and
  masond again on `lease.released` or `lease.expired`); at the engine's
  READY after a masond restart, masond resets each device it shaped whose
  lease the engine did not restore. A lease restored across the restart
  keeps its shape.
- A device whose shaping is set to None or another conditioner while its
  lease runs stays shaped on the old conditioner until the lease ends (or,
  for another conditioner, until its next set), and is then cleared there:
  the node's reports name the conditioners its relay
  still has addresses shaped on (`shapedOn`), and the master keeps pushing
  their credentials and keeps the node's key on their key lists until they
  are cleared. A reset that failed is tried again after each push and at
  the engine's next READY.

Clients shape as for any device: `mason device <id> setTrafficShape
--latencyMs 100`, `POST /api/v2/test-devices/devices/<id>/commands/setTrafficShape`
with `X-Maestro-Lease`, or `device.setTrafficShape({ latencyMs: 100 })`.

A node whose masond predates conditioner shaping (it does not report the
`conditionerShaping` feature) is pushed such a device with no `shaping`:
it stays shared and leasable, unshaped, and `notice` says `This node runs
Mason <version>; conditioner shaping applies after it is upgraded`. Saving
the form on its devices is allowed; once it reports the feature it gets the
full form. A device whose conditioner was removed meanwhile is pushed with
no `shaping`, and `deviceNotices` names it: `{ "<device>": "conditioner
<id> is not paired" }`.

**Local edits and the master away.** A hand edit of a node's `config.json`
lasts until its next start or the next push. A node whose master is away
keeps its last configuration and keeps sharing it; leases go on. Mason's
engine has no local config API: `/v1/config/devices` is 404 on it.

**An upgraded node keeps its sharing.** At its first start of this release a
node reads the devices this computer's maestro-d hub shared (the hub's
`daemon.json` start arguments, else its LaunchAgent: `--share-device`,
`--share-tv`, per-device `--lease-max DEVICE=DURATION`, and the devices of
its `config.json`), or, for a node of an earlier Mason 2.0, every local device
it shared. Its engine shares the same devices from its first start, and at
its first link up the master takes them as the node's configuration, with
an audit row `testDevices.seed`, unless a manager configured the node
first. The node answers the same seed until the master's first push
reaches it, so an answer lost with its link is asked again; the seed's
install hosts join the cluster's and reach every node. A device's
`--lease-max` above the cluster's maximum is kept as it was (the push caps
it), and a save of the node keeps it. A hub-wide `--lease-max`, `--reservation-lead`,
`--allow-remote-shell` and the hub's AI keys are not taken (the master logs
them); they are the cluster's `testDevices` settings and test secrets. Nor
are a device's traffic-shaping calls, which the master logs by device: pick
a paired UDM conditioner for it on the Nodes tab.

### Device preparation

Each node's engine prepares a physical iPhone or Android phone it shares
before anyone can lease it, and reads its Wi-Fi address
([hub.md](../engine/docs/daemon/hub.md#device-preparation-masons-engine)).
Simulators, emulators, cloud devices, TVs, the computer device and mock
devices are never prepared. A prepared phone's listing entry in `GET
/api/v2/test-devices/devices`, and in a node's `discovered`, carries:

```ts
import type { EngineDevice } from "@mason/api";

export const phone: EngineDevice = {
  id: "<serial>@bench",
  platform: "android",
  kind: "device",
  name: "Pixel 8",
  available: true,
  prep: { state: "ready" },
  address: {
    ipv4: "10.10.5.23",
    mac: "02:00:00:aa:bb:cc",
    source: "adb",
    readAt: "2026-12-06T10:00:00Z",
  },
};
```

| `prep.state` | Leasable | A lease's answer                                                          |
| ------------ | -------- | ------------------------------------------------------------------------- |
| `preparing`  | No       | 409 `device <id> is preparing (<step>; no lease holds it)`, `step` `webdriveragent` or `address` |
| `failed`     | No       | 409 `device <id> is not ready (no lease holds it): <reason>`: an iPhone whose WebDriverAgent does not work, retried every 5 minutes and when it reconnects; a USB iPhone failing because Xcode cannot find its destination is re-enumerated on USB and prepared again (below) |
| `ready`      | Yes      | Without `address`, `prep.reason` says why (`no Wi-Fi IPv4 address; join the test network`); the address is read again every 5 minutes |

`ready` is true only while `prep.state` is `ready`; a connected phone that is
preparing or failed is listed `ready: false`, its `state` as the node found it
(`connected`, `device`). A lease by id of an iPhone that the node cannot use,
such as one that is not paired with the Mac (`state` says so), is
`DEVICE_ERROR` `device <id> is not ready: <state>`, with `details.state`.

`prep.since` (RFC 3339) is when the phone entered its state: for
`preparing` and `failed`, when it stopped being ready (a retry that fails
again keeps it); for `ready`, when it became ready.

A lease's 409 `DEVICE_IN_USE` says what holds the device in
`details.heldBy`: `lease` or `reservation` (with `details.holder`) when
someone holds it; `release`, `boot` or `daemon`; or, with "no lease holds
it" in the message, `preparation` (with `details.prep`), `probe-hold`,
`usb-recovery` or `coredevice-reset` (with `details.coreDeviceReset`).
`details.since` is when that began, where the node's engine knows. A
Retry's 409 says the same; while the machine drains for a CoreDevice reset
the message names the devices in use that hold the reset up
(`coreDeviceReset.blockedBy`).

A node lists its engine's devices, and reports the listing to the master
when it changed, then waits 10 seconds after each listing has finished
before it starts the next one, so a phone's `prep` reaches the master within
about 10 seconds plus one listing.

A shared USB iPhone that stays listed while its preparation fails because
Xcode cannot find its destination (`Unable to find a destination
matching`, `Unable to find a device matching`, `Timed out waiting for all
destinations`), for a reason other than being unpaired or not trusted,
having Developer Mode off, being busy preparing for development, being
locked, or running an OS that Xcode does not support (each of which keeps
the 5-minute retry; a phone Xcode has lost, which it reports as browsing
for it, connecting to it or waiting to reconnect to it, is not one of
these), is re-enumerated on USB by its node's engine once that
failure is 10 seconds old (one such failure is enough): the phone leaves USB, comes back, and is
prepared again at once. While that runs the phone is listed `preparing`
(`webdriveragent`), a lease is refused 409 `device <id> is re-enumerating on
USB`, and so is a Retry; a reservation whose start comes waits for it and
then for the preparation, as for any preparing phone (a phone not listed
again as the recovery ends is waited for up to 30 seconds more). A second attempt waits 5
minutes, a third 15 minutes and each later one 30 minutes, with the
5-minute retry going on, until the phone is `ready` or has been gone from
the node's listing for more than 30 seconds (10 minutes when it was still
gone as its recovery ended).

When the third attempt has not made it ready, and it still fails on its
destination (a locked or untrusted phone, or one with Developer Mode off,
never wants it), the node's engine wants a CoreDevice reset: it restarts the machine's CoreDeviceService once every
iPhone, iPad and Apple TV on that machine is idle (no lease, attach or
preparation, and no reservation of one starting within 2 minutes), then
prepares every idle iPhone there again. Resets are at least 30 minutes
apart, and the gap doubles for each one, up to every 4 hours, until every
device a reset ran for has worked since, or a day passes with no reset. While the reset is due and about to
run (the machine drains, or only the hub's own work keeps it busy), an
iPhone that wants it is not retried every 5 minutes (the reset prepares it
again), so the hub's own preparations never keep it off. With no idle gap within 2 hours and a
lease, attach, boot, teardown or reservation in the way, the machine drains: new
leases of its Apple devices are refused 409 `DEVICE_IN_USE` until the reset
has run (`heldBy` `coredevice-reset`; one a lease holds names its holder), for 2 hours at most, and a reservation whose start comes waits. During the reset itself a lease is 409 `device <id>:
CoreDevice is being reset on this machine (no lease holds it); try again
in a minute`. The
want ends once every iPhone that wanted it is `ready`, no longer shared,
listed not ready for more than 30 seconds (untrusted, or locked since a
reboot; a later failure on its destination wants it again), or gone for
longer than its USB recovery episode lasts.

The reset is also wanted, with no USB attempt first, when the machine's
CoreDevice looks wedged: at least half of its Apple devices, rounded up and
never fewer than 2, have failed on their destination (a preparation, an
address read or a wake that ends within its 30 seconds) within 10 minutes.
Only devices in use on the machine count: shared and listed ready, prepared,
or failed, one unplugged since it failed included, until a reset has run. An
Apple TV that is off or not paired does not. Their USB recovery and their 5-minute
retry wait for a reset that is about to run, but go on in the gap after one
that did not heal them, and the machine drains as soon as the
reset is due, with no 2 hours' wait, because its Apple devices cannot be
used anyway; the refusal says `this machine is draining for a CoreDevice
reset: this machine's CoreDevice looks wedged (<devices>)`. The reset
still runs only once they are idle, and the gap between resets and its
doubling apply. A device leaves the wedge when it works again, fails for
a reason a restart cannot fix, is no longer shared or is listed not ready
for more than 30 seconds, and the wedge ends when fewer than that half
still fail, and its drain with it. A machine drains for 2 hours at most in
all before each reset, however often a drain starts again. A phone's
`prep.recovery` carries its `usbAttempts`, `lastUsbAttemptAt` and
`nextUsbAttemptAt`, and, while it wants the reset or its machine drains or
resets, `coreDeviceReset` (`state` `wanted`, `draining` or `resetting`,
the `devices` it is for, `wantedSince`, `dueAt`, `drainAt`, `drainEndsAt`,
`blockedBy` (the Apple devices in use that keep it from running),
`wedge` (while the machine's CoreDevice looks wedged, the devices that
failed on their destination together), `lastResetAt`, `lastResetError`);
the refusals carry it as `details.coreDeviceReset`. See
the engine's `engine/docs/daemon/hub.md` (CoreDevice reset). A
Wi-Fi-paired iPhone stays listed over the network when unplugged, so
unplugging alone does not start its attempts over. A phone that is
leased or attached, or keeping a screen capture running, is left alone. A
phone listed on the network only, which no re-enumeration reaches, wants
the CoreDevice reset as soon as its preparation has failed on its
destination, with no attempt counted, until an attempt finds it on USB
again. Only the macOS ARM64 release carries the program
that does it (`mason-usb-reenumerate`).

An attach (a lease's, or `POST /v1/devices/<id>/attach`) that fails on an
Apple device's destination counts toward the wedge too, and takes the
device out of the pool until the reset. An iPhone's record goes `failed`,
so its leases are refused as any failed iPhone's (`DEVICE_IN_USE`,
`heldBy` `preparation`), until a preparation or a later attach of it works;
it keeps its last address, so its lease can still forward ports. While a
lease holds the device, another caller's refusal names the holder, as for
any leased device; with only a later reservation on it, the refusal gives the
failure. An attach that fails for a reason of its caller's (signing, say)
changes nothing. One that finds the device locked, not trusted or with
Developer Mode off ends its mark, its want of the reset and its USB
recovery; a failed iPhone stays `failed` and is retried every 5 minutes. A
device that is not shared counts nowhere.
An Apple TV, which has no record, is marked: it
is listed with `prep` `failed` (`step` `webdriveragent`, xcodebuild's
`reason`) and unavailable, the reset is wanted for it (`<id>, whose attach
failed on its destination`), a selector passes it over, a reservation
starting on it fails, and a lease of it is refused `DEVICE_ERROR`
`device <id>: WebDriverAgent could not start on its destination at <when>
(<reason>); it takes no lease until this machine's CoreDevice reset has
run`, with `details.prep` and `details.coreDeviceReset`. A marked device
listed not ready for more than 30 seconds (switched off) wants no reset
until it is listed ready again. The mark ends
when the reset has run, when an attach of it works or finds such a state, or
on a Retry (`POST
/api/v2/test-devices/devices/<id>/prepare`, the Devices tab's Retry),
which clears it: nothing is prepared, the answer's device has no `prep`, the
tab and `mason devices prepare` say that it is available again, and the
next attach decides. An iPhone whose attach
failed while it had no record (listed not ready for a moment during its
lease) is marked the same way until it is listed ready again; its record,
`failed` or prepared again, then takes over.

The address is read again every 30 minutes while nobody drives the phone,
and when a lease is released or expires on a phone whose address is that
old, before it can be leased again; a lease that arrives during a read waits
for it. A phone that last answered with a failure (its attach found it
locked, or its WebDriverAgent did not start, say) is listed `ready: false`
and prepared again as its lease ends in any way, a lease request whose own
attach failed included; a
reservation that starts then waits for the result. `POST
/api/v2/test-devices/devices/<id>/prepare` prepares a phone again now (a
Retry), and needs `testDevices.manage`; `mason devices prepare <id>` sends
it. A phone that is `ready` with no address leases, but its conditioner
shaping fails with `no address known`. A lease the engine restores after a
restart keeps the address its phone was prepared with (the engine keeps
each phone's last read in `prepared.json`), so shaping goes on working in
it. An iPhone that had failed is `failed` again after the restart, until an
attach or a preparation of it works.

### Browsers

A node can offer headless Chrome browsers as test devices, by count, in
four capability sets. Its engine probes the computer's browser (the
installed Google Chrome, else a downloaded Chromium) for a GPU, hardware
video decode and HEVC decode, launched as a lease would launch it, at its
start, on Re-check, and when a lease sees another browser version or GPU
driver than the probe did; never on a timer. A set is offered only while
the probe detects each of its features:

| Set           | Devices             | Features                     | What it is                |
| ------------- | ------------------- | ---------------------------- | ------------------------- |
| `generic`     | `browser-generic-N` | none                         | Generic (the GPU off)     |
| `gpu`         | `browser-gpu-N`     | `gpu`                        | GPU                       |
| `videoDecode` | `browser-video-N`   | `gpu`, `videoDecode`         | GPU + video decode        |
| `hevc`        | `browser-hevc-N`    | `gpu`, `videoDecode`, `hevc` | GPU + video decode + HEVC |

| Method and path                                  | What it does                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------- |
| `GET /api/v2/nodes/:fingerprint/browsers`        | The node's sets, its last probe, what it supports and what it offers. |
| `PUT /api/v2/nodes/:fingerprint/browsers`        | Sets the sets' counts: `{ "sets": { "<set>": <count> } }`.           |
| `POST /api/v2/nodes/:fingerprint/browsers/check` | Re-check: the node's engine probes its browser again.                 |

The routes take the same fingerprints (`master` included), need the same
`testDevices.manage`, and answer the same 404 as the device routes above.
A `PUT` writes one audit row (`testDevices.config`, target
`<fingerprint>/browsers`) and is pushed within the debounce.

**The body.** `sets` holds only `generic`, `gpu`, `videoDecode` and
`hevc`, each a browser count: a whole number from 0 to 16, where 0 is off.
There is no separate on/off flag. A set left out keeps its stored count
(0 for a set never set). Anything else is a 400 naming the field
(`sets.hevc is a whole number from 0 to 16; 0 is off`, `The browsers have
no field <name>`). A set the node's last probe does not support may be
saved only as it is stored, or 0; any other count is a 400: `<node> does
not detect HEVC; Re-check if that has changed`. Before a node's first
probe only `generic` may be raised above 0.

```sh
curl -sS -X PUT "$MASON/api/v2/nodes/master/browsers" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"sets": {"generic": 2, "gpu": 1}}'
curl -sS -X POST -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/nodes/master/browsers/check"
```

```ts
import type { NodeBrowsersView } from "@mason/api";

export const browsers: NodeBrowsersView = {
  node: {
    fingerprint: "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
    name: "bench-mac",
    meshName: "bravo",
    role: "worker",
    connected: true,
    version: "2.4.0",
  },
  probe: {
    state: "ok",
    source: "chrome",
    browser: "Chrome/131.0.6778.86",
    renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2)",
    gpu: true,
    videoDecode: true,
    hevc: false,
    checkedAt: "2026-12-10T12:00:00Z",
  },
  sets: { generic: 2, gpu: 1, videoDecode: 0, hevc: 1 },
  supported: ["generic", "gpu", "videoDecode"],
  withdrawn: [{ set: "hevc", count: 1, missing: ["hevc"] }],
  total: 3,
  applied: { revision: 5, at: 1793450000200 },
  pending: false,
};
```

**The view.** `probe` is the node's last probe from its reports (null
before its first): `state` is `ok`, `noBrowser` (no Chrome installed and
none could be downloaded), `failed` (with `error`), or `checking` while a
probe runs, beside the last result's capabilities. `supported` is the sets
it detects everything for; `total` is the browsers the node offers (the
supported sets' counts).

**Withdrawal.** When a capability stops being detected, the node's engine
stops offering the sets that need it (a leased browser stays until its
lease ends). The master keeps their counts and pushes them unchanged, so
the sets come back by themselves when the capability does; `withdrawn`
names each such set with its count and the features its probe `missing`.

**Re-check.** `POST …/browsers/check` answers the view at once with the
probe `checking`; the node's next report (within a few seconds of the
probe's end, which takes up to a minute) carries the result. A node that is
not connected is 409 `<node> is not connected, so its browser cannot be
checked now`; one on an earlier Mason is 409 `This node runs Mason
<version>; its browser can be checked after it is upgraded`.

**What a node receives.** The push carries `browsers` (each set's count,
0 for a set that is off) only while a count is above 0, and masond writes it as
the `browsers` block of its engine's `config.json`; a node with no browser
gets the push and the file it got before. Its browsers are listed by
count, so they are not in the node's `discovered` devices. Each lease runs
the browser with a fresh profile, deleted when the lease ends. A browser is
leased like any device, by id or by `select.features` (Test devices,
above).

**A browser pool machine.** The node of a browser pool's machine
(section 9, A browser pool) takes its counts from its pool, or keeps the
last ones once the pool offers no browsers, and never takes its own
settings. Its view answers `pool` with the pool's name and the pool's
counts in `sets`, and its `PUT` is 409 `<node> takes its browsers from the
<pool> pool; change the pool`. Re-check works as on any node. The node's
own settings are kept, and apply again if it stops being a pool machine.

### Browser leases that wait

On the master, a lease that asks for a browser by selector can wait for a
browser pool (section 9, A browser pool) to start a machine that offers
one. It applies to a `POST leases` with no `device` whose `select` asks
only for a browser: `features` not empty or `platform` `web`, `kind`
absent or `browser`, and none of `name`, `osVersion`, `osVersionMin`,
`osVersionMax`, `hub`, `location`, `provider` or `boot`. Every other lease
and every reservation go to the engine once, as before, with no time limit
(a client that leaves ends the engine's request), and so does every lease
sent to a host or a worker.

`select.waitSec` is how long the lease may wait: a whole number of
seconds from 0 to 1800, 600 when left out. Any other value is 400 with
`{"ok": false, "error": {"code": "USAGE", "message": "select.waitSec is a
whole number of seconds from 0 to 1800"}}`. The master removes `waitSec`
from every lease body before its engine reads it, and a reservation's is
ignored.

```sh
curl -sS -X POST "$MASON/api/v2/test-devices/leases" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'X-Maestro-Request-Id: ci-42-browser' \
  -d '{"select": {"platform": "web", "waitSec": 900}, "holder": "ci run 42"}'
```

**How a lease waits.**

1. The master sends the lease to its engine, which places it on the least
   capable free matching browser in the mesh, as for any lease. A grant,
   or any answer but a miss, is the answer.
2. A miss (`DEVICE_NOT_FOUND` or `DEVICE_IN_USE`) waits when a browser
   pool's counts offer the lease's set and `waitSec` is above 0, unless
   the 404 or 403 below applies; otherwise the miss is the answer. The
   lease's set is the least capable set whose features cover every one of
   `select.features` (`generic` for `platform` `web` alone), and a pool's
   counts offer it when one of them, for that set or a more capable one,
   is above 0.
3. While leases wait, the master starts as many machines of the matching
   pools as they need, passing over a pool whose probe record rules the
   set out: the most capable set's leases first, each pool in the order
   the pools are listed, counting the browsers of every machine
   already starting, each pool within its `maxNodes` (a pool at its limit
   passes the rest to the next), its host, and for a paid pool the
   monthly budget. A running machine with a free browser of the set takes
   the lease, and nothing new starts.
4. Each time the mesh lists more free browsers, the master sends the
   waiting leases again, each set's in the order they came, one for each
   free browser that matches, and every 5 s while any waits. The first
   grant is the lease's answer, the engine's 200 as for any lease.
5. When no pool's counts offer the set any more (its pool removed, or
   saved without the set), each lease waiting for it is sent once more at
   once, and that answer ends its wait, as a new lease is answered.

The caller is read again before each try: each try goes with the
permissions the caller's key or account has then, and only a caller that
still has `testDevices.cloud` starts a paid machine.

The client's connection stays open while the lease waits. A client that
disconnects ends its wait, once any try under way for it has returned:
until then the same request id sent again joins the wait, and gets that
try's grant. The same request id sent within 10 minutes of a wait that
ended this way goes on from that wait's next try. A machine already
started for it stays, and retires idle as usual.

**Paid machines.** Starting a DigitalOcean or NoMac machine for a lease
needs `testDevices.cloud`; a Tart or Proxmox machine needs only
`testDevices.lease`. A caller without `testDevices.cloud` still waits for
free pools' machines and for running machines' browsers, and starts no
paid machine.

**Answers that end or refuse a wait.** Each is the engine's envelope, with
`X-Maestro-Error-Code` set to its code:

| Status | Code               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 503    | `BUSY`             | `waitSec` passed with no grant. The message is what it last waited on: `Waiting for a <pool> machine to start`, `The <pool> pool is at its <n>-machine limit`, `The <pool> pool waits: NoMac runs at most <n> Macs at once for its account`, `Waiting for a <pool> machine of its earlier setting to retire`, the spent budget's sentence (section 12, Cloud budget), or another reason the pool cannot start a machine; `details` has `pool`, `set` and `waitedSec`. A lease whose last try's outcome stayed unknown answers `The lease's outcome at hub <hub> is unknown`, with `details.hub`.                   |
| 503    | `BUSY`             | `Too many browser leases are waiting (<n>); try again later`: 20 of the caller's leases, or 200 in all, already wait. `details` has `set`.                                                                                                                                                                                                                                                                                                                          |
| 503    | `BUSY`             | `The master is shutting down`, to every waiting lease. The same request id sent again starts a new wait on the restarted master.                                                                                                                                                                                                                                                                                                                                    |
| 404    | `DEVICE_NOT_FOUND` | Every pool whose counts offer the set is ruled out by its probe record, with the first one's reason: `The do-browsers pool's machines offer Generic only (no GPU)`, `The tart-gpu pool's machines offer no browsers: its GPU browsers need GPU, which its machines lack`, or `The <pool> pool's machines found no browser`. `details` has `pool` and `set`. It is answered at once, and to a waiting lease when a first probe rules out the last pool it waited on. |
| 403    | `FORBIDDEN`        | The pools that offer the set are all paid, the caller lacks `testDevices.cloud`, and none of their running machines offers the set: `Starting a <pool> machine needs the testDevices.cloud permission`. `details` has `pool` and `set`.                                                                                                                                                                                                                             |
| 403    | `FORBIDDEN`        | `This caller may no longer lease test devices`: while the lease waited, its key was revoked or expired, its account disabled or removed, or its role or key lost `testDevices.lease`. `details` has `set`.                                                                                                                                                                                                                                                          |

```json
{
  "ok": false,
  "error": {
    "code": "BUSY",
    "message": "The pve-browsers pool is at its 2-machine limit",
    "details": { "pool": "pve-browsers", "set": "generic", "waitedSec": 600 }
  }
}
```

**Request ids.** A waiting lease is known by its caller and its
`X-Maestro-Request-Id` (one the master makes, `mason-wait-<uuid>`, when
the client sends none). The same caller sending the same id while the
lease waits joins it: both requests get the one answer. A granted lease's
200 is kept for 10 minutes, and the same caller and id get it again with
`X-Maestro-Replayed: true`. Once a wait has ended without a grant, the
same id starts a new one, unless its last try's outcome was unknown
(below). Each time the master sends the lease to its
engine it uses `<id>.<n>`, where `n` counts from 1 and moves on after
each miss, so the engine's own replay of an id never answers a later try
with an earlier miss; a try whose outcome is unknown (a peer that did not
answer) is sent again under the same `<id>.<n>`, so a grant a peer made
for it is found. That holds past the end of a wait or a lease: one that
ends on an unknown outcome keeps its `<id>.<n>` for 10 minutes, where the
same caller and id start again, and a probe's 404 ends such a wait only
after one more try under it. `mason lease` sends one id for the whole
lease, and sends it again with that id after a dropped connection.

**`GET /api/v2/test-devices/leases/waits/:requestId`** (`testDevices.lease`,
the master only) answers `{"ok": true, "wait": LeaseWait}` for the
caller's own lease waiting under that id, and 404 `NOT_FOUND` (`No
browser lease of yours waits under request id <id>`) for any other id,
including one whose wait has ended or not yet begun. `mason lease` reads
it every 5 s while a selector lease is open, and prints each new reason
on stderr (`Waiting: Starting 1 pve-browsers machine`).

```ts
import type { LeaseWait } from "@mason/api";

export const wait: LeaseWait = {
  set: "generic",
  reason: "Waiting for a pve-browsers machine to start",
  pool: "pve-browsers",
  waitedSec: 41,
  deadline: "2026-12-20T18:10:00.000Z",
};
```

`reason` is what the lease waits on now: `Waiting for a free Generic
browser` (the set's name) before a pool answers, then `Starting 1 <pool> machine`
(`Starting <k> <pool> machines`), `Waiting for a <pool> machine to
start`, or a reason the pool cannot start one. `deadline` is when it
gives up.

### Engine settings

The `testDevices` settings area holds what every node's engine is
configured with, pushed with each configuration:

| Field                   | Meaning                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `leaseMaxMinutes`       | The longest lease, 1–10080 (default 480).                                                          |
| `reservationLeadHours`  | How far ahead a reservation may start, 1–720 (default 24).                                         |
| `appleTeam`             | The Apple team (a team of the `apple` area) WebDriverAgent is signed with.                         |
| `wdaBundlePrefix`       | WebDriverAgent's bundle id prefix (reverse DNS); the team's id, lowercased, when unset.            |
| `aiChecks`              | Whether nodes get the AI-check keys (default `false`).                                             |
| `aiMaxBudgetUsdPerCall` | The most one AI check may spend (not negative).                                                    |
| `installAppHosts`       | The hosts a URL `installApp` may download from: host names without scheme, port, path or wildcard. |

The only per-node engine setting is its adb path, in its configuration.
Changing the area needs `settings.change` and `testDevices.manage`.

### Test secrets

The `testSecrets` settings area holds the secrets nodes use: each node's
screen credentials (`screens`, by fingerprint: `vncPassword`,
`macosPassword`, `macosUser`) and the AI-check keys (`ai`: `jev`,
`anthropic`). It is write-only: a read shows each value as
`{ "set": true }`, and a write keeps a stored value with `{ "keep": true }`.
Changing it needs `testDevices.manage`. The named shaping secrets of Mason
2.19 and earlier (`shaping`) are gone: the master deletes stored ones at its
first start after the upgrade and logs their names. A write may still carry
an empty `shaping`, as a page or client of those versions does; one with a
name in it is a 400, `Shaping secrets are no longer stored: …`. Removing a
node drops its `screens` entry; a write that only keeps the
passwords of a screen with none stored (from a page open before the
removal) drops that entry and applies the rest.

A node gets only what it uses: its own screen's credentials while its
screen (`mac`) is shared, and the AI keys while `aiChecks` is on. It keeps
them under its data directory at mode 0600, apart from `config.json` (which names them and holds none),
and deletes them when it is removed. Neither area reaches the host.

`GET /api/v2/principals?sub=account:1,key:<id>` (master and host,
`testDevices.read`) names lease holders: an account by its name, a key by
its name on the master and as `key <id>` on the host; one it does not know
is answered as given.

### WebDriverAgent signing

A physical iPhone or iPad runs WebDriverAgent signed with the master's
Apple team, so no node needs a signing identity of its own. The team is
`testDevices.appleTeam`, or the `apple` area's only team when it is unset;
with several teams and no choice the node's `wda` status is `needsTeam`
(`Choose a team for test devices`) and nothing is built. The bundle id is
`<prefix>.mason.wda`, the prefix being `testDevices.wdaBundlePrefix` or the
team's id, lowercased; the runner Xcode makes is
`<prefix>.mason.wda.xctrunner`.

When a node shares an iPhone, its push names the team (`engine.wda`), and
its engine uses that team and bundle id for every iOS attach, whatever team
a caller sends. After that push the master, through App Store Connect:

1. registers each shared iPhone's UDID with the team, unless it is already
   registered;
2. keeps a current development certificate with its private key, creating
   one when the team has none;
3. reads the team's devices again and keeps a development profile for
   `<prefix>.mason.wda.xctrunner` covering them, made again when the
   devices, the certificate or the capabilities change or it expires within
   14 days.

It then sends the node `testDevices.wdaBuild` with the certificate, its key
and the profile. A macOS node answers at once and builds in the
background: a throwaway keychain under its scratch directory (on the search
list only for the build), the profile installed, a copy of its engine's
WebDriverAgent project signed per target (the runner with the profile and
bundle id, the framework with the team and no profile), and `xcodebuild
build-for-testing` once per iOS version of its shared iPhones into the
engine's cache, where the engine finds it. The keychain, the profile and
the copy are removed afterwards, and the node keeps no identity. Its
`testDevices.wdaBuilt` event ends the build.

A build cut off by a restart or a kill is cleaned up at the node's next
start, before it builds again: its keychain leaves the search list and is
deleted, with the profile and the copy, and so is any other Mason keychain
of the node's data directory still on the list. A stop ends a running build
and waits for that cleanup, and an update waits until no build runs. Each
keychain step has a time limit; one with no answer (a locked keychain waiting
for a SecurityAgent prompt) fails the build with that error.

The node's `wda` status in `GET /api/v2/nodes/:fingerprint/devices`:

```ts
import type { WdaStatus } from "@mason/api";

export const wda: WdaStatus = {
  team: "ABCDE12345",
  profileExpires: 1825000000000,
  builds: [{ osVersion: "18.6", digest: "9f2c…" }],
  state: "ready",
};
```

`state` is `building` from the node's answer, `ready` or `failed` (with its
`error`, xcodebuild's last lines for a failed build) from the build's end,
and `failed` with `The build on <node> did not finish` when no end comes
within 30 minutes or the node's link drops. It is `pending` when no build
was started since the master started (the node is offline, or has not been
pushed yet). A failed build is tried again at the next push, and
`POST /api/v2/nodes/:fingerprint/wda/build` (`testDevices.manage`; `master`
names the master's own engine), the Nodes tab editor's "Build again", is
`building` at once and builds again whatever the profile, after a check
that is running unless that check sent a build; while the node is building
it changes nothing. A node runs one build at a time: a check that finds a
new build due (a newly shared iPhone, a new profile) while one runs sends
it when the running build ends. A node still running a build the master
lost track of (its link dropped, or the master restarted) refuses a new one
naming the running build, and the master follows that build to its end,
then checks again. The certificate and profile are checked again every six
hours; a new profile is a new build.

### Pages

**Test devices** (`/test-devices`, on the master and the host, for
`testDevices.read`: everyone signed in) replaces maestro-d 4.0's dashboard.
Its tabs are a list (`testDevicesTabs` in
`src/web/pages/testDevices/tabs.ts`); each names the nodes it shows on and
the permission it needs, and `?tab=<id>` picks one (an unknown or hidden
one shows the first). Moving between tabs keeps the address's `device` and
`node`.

- **Devices** (master and host): every shared device with its type, its
  node, its current lease (the holder's name, the label, the time left) and
  its upcoming reservations, as cards on a narrow screen. It reads
  `GET /api/v2/test-devices/devices` and `…/leases` and follows `…/events`,
  reading the table every 5 s while the events stream is down. With
  `testDevices.lease` a person leases a free device (a duration and a
  label), releases their own lease and views its screen; with
  `testDevices.manage` they end another's lease after a confirmation naming
  the holder. The viewer plays `GET …/devices/<id>/stream` with the lease's
  `X-Maestro-Lease` through Media Source Extensions, a `blob:` URL the
  shell's policy allows (`media-src blob:`, the shell only). A worker's
  devices link to its own page ("Open node", through a
  [device ticket](#device-tickets)). With `audit.read` each row also links
  to its device's Test commands (`?tab=commands&device=<id>`).
  The funnel in its header filters the devices by current lease, type and
  node, and shows how many match each option. The filter is in the address:
  `filterLease` (`free`, `taken` or `unavailable`; any other value is
  ignored), and `filterType` and `filterNode`, once per value, a type as the
  table shows it (`filterType=Android+device`). A device matches when it
  passes every group that has a choice. **Taken** has a current lease,
  whatever else is wrong with the device; **Free** can be leased here now;
  **Unavailable** is every other device: offline, preparing, not ready,
  busy, or a phone whose address has not been read. The tab does not offer
  such a phone for lease; `POST …/leases` still leases it. Moving to
  another tab drops the filter.
- **Nodes** (master, `testDevices.manage`): the master's own engine and
  every node, each with its shared count, whether it applied its
  configuration (`Applied`, `Waiting for <node>`, or the node's error) and
  WebDriverAgent's status; its editor shows the devices the node found
  beside the ones it shares, and saves with one
  `PUT /api/v2/nodes/:fingerprint/devices`.
- **VMs** (master, `testMachines.lease`): the test machines running now
  (`GET /api/v2/test-machines?live=1`), newest first, each with its purpose,
  provider, size, state, how long it has run, its CPU and load, memory and
  disk, and bandwidth each way from `monitor`, and when its time ends, with
  how long it has been idle from two minutes on (`Idle 12 m of 30`). A dash
  stands for a figure it lacks: before its first reading, on macOS, and after
  a failed one. Its header has how many there are and what they cost an hour
  together. Under 1280 px each is a card. With
  `testMachines.manage` it shows everyone's (`&all=1`), otherwise the
  viewer's own and those their API keys made. It is read 5 s after each
  answer while the page shows, less often while reads fail, and has no
  action.
- **Test commands** (master and host, `audit.read`: managers and admins):
  the device-command records of `GET /api/v2/logs/device-commands`, newest
  first, filtered by the address's `device` and `node` (every record
  without them), read again every 5 s while the table is at its top. The
  host forwards the read to the master. `/test-devices/commands` shows the
  same table alone, for links made to it.

Settings gains two sections for `testDevices.manage`: **Test devices**
([engine settings](#engine-settings)), every setting in its field at once,
and **Screens and AI keys** ([test secrets](#test-secrets), shown only as
set or not set).

**A worker's page** (`/` on the worker's listener) is read-only, reached
through "Open node" and a device ticket; a browser with no session is sent
to sign in on the host (or the master) and comes back. It shows the
worker's own devices with their lease state (its engine's devices, kept to
ids ending `@<its engine's name>`; "This worker runs no device engine"
without one, "The device engine is <state>" until it runs), the master it
is paired to with its name, address, whether the link is up and when it
last answered ("Master unreachable since <time>" while the link is down
within the offline grace), and the stages it runs and the newest 20 it ran,
for those who may read runs. Past the grace the page says the worker
refuses sign-ins until its master answers. It reads everything every 10 s
and opens no live socket; the worker serves no status, notifications,
search or navigation.

| Method and path                | What it does                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `GET /api/v2/principals?sub=…` | Lease holders' names (see [Lease holders](#lease-holders)).                                            |
| `GET /api/v2/device-workers`   | The workers "Open node" reaches: `testDevices.read`; the host forwards it.                             |
| `GET /api/v2/worker/master`    | On a worker: its master, the link's state and the last contact: `testDevices.read`.                    |
| `GET /api/v2/worker/runs`      | On a worker: the stages it runs and the newest 20 it reported: `runs.read`, a scoped key its own only. |

`GET /api/v2/device-workers` lists each worker a device ticket opens:
connected, with a mesh name and a web address it reported, and not the
master's in-process co-worker. A device whose id ends `@<meshName>` belongs
to that worker. Through the host it is forwarded to the master under the
person's session, and answers 503 while the master is away.

```ts
import type { DeviceWorker } from "@mason/api";

export const workers: DeviceWorker[] = [
  {
    meshName: "bravo",
    fingerprint: "mldsa65:Qm9Zc2V0cmFpbHNhbXBsZWZpbmdlcnByaW50MDAwMDA",
    name: "bench-mac",
  },
];
```


`GET /api/v2/worker/master` answers the master's web origin as the
worker's copy of the settings holds it (the `master` setting's, else the
`host` setting's; both left out until one is set), `connected` while the
link is up, `lastSeen` (milliseconds) and the worker's `state`.
`GET /api/v2/worker/runs` follows the master's rule for runs: `runs.read`
(developers and up; a tester, or a key whose list lacks it, is 403 with the
master's sentences), and a key scoped to projects or branches sees only the
runs they cover. Its runs are stages: a job's setup run is never listed.
Recent runs are kept in the worker's `worker.sqlite` (`recent_runs`, the
newest 20).

```ts
import type { WorkerMaster, WorkerRuns } from "@mason/api";

export const master: WorkerMaster = {
  name: "mason.example.com",
  address: "https://mason.example.com",
  connected: true,
  lastSeen: 1796310289414,
  state: "ok",
};

export const runs: WorkerRuns = {
  current: [
    {
      key: "8f14e45f/build/1",
      project: "pages",
      branch: "master",
      runId: "8f14e45f",
      stage: "build",
      started: 1796310280000,
    },
  ],
  recent: [
    {
      key: "c9f0f895/build/1",
      project: "pages",
      branch: "master",
      runId: "c9f0f895",
      stage: "build",
      started: 1796310100000,
      result: "succeeded",
      finished: 1796310160000,
    },
  ],
};
```

## 19. Test storage

`/api/v2/test-storage` makes private DigitalOcean Spaces for tests, each
with its own access key granted `readwrite` on that Space only. It is the
master's: a host forwards it with the caller's key, so it works through a
host only while the master is reachable, and a host session cannot use it.
`/api/v2/storage` (section 10) is where the host keeps builds; it is a
different API.

**Private is the bucket, not every object.** A Space is made private: no
one lists it or reads its objects without a key. Its own key, though, can
upload an object with a public ACL (`x-amz-acl: public-read`), and
DigitalOcean then serves that object to anyone at the bucket URL. A
`readwrite` key cannot be kept from setting object ACLs, and Mason does not
check them, so a test's data stays private only while its uploads send no
ACL header (or `private`). Deleting the Space deletes every object in it.

| Method and path                       | What it does                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v2/test-storage`           | Makes a Space and its key; answers the key's secret, once (201).                                                           |
| `GET /api/v2/test-storage`            | The caller's live Spaces, newest first; `?deleted=1` adds those deleted in 30 days; `?label=<l>` keeps those labelled `l`. |
| `GET /api/v2/test-storage/:name`      | One Space, deleted ones included.                                                                                          |
| `PUT /api/v2/test-storage/:name/cors` | Changes or clears the Space's CORS; answers the Space.                                                                     |
| `DELETE /api/v2/test-storage/:name`   | Revokes its key, then empties and deletes the Space in the background (202).                                               |

**Who may call.** Every route checks `testStorage.use` (manager) before it
reads its body or name, and `testStorage.admin` (admin) sees and deletes
every Space. Both are cluster permissions: a key's project and branch
scopes do not restrict them, and a key's permission list does (a list
without `testStorage.use` is 403
`This key's permission list does not include testStorage.use`). The caller
must be a person's session (`account:<id>`) or an API key (`key:<id>`);
any other caller is 403 `This caller cannot use test storage`.

**Owners.** A Space's owner is the principal that made it. A caller's own
Spaces are those it made and, when it has an account (a session's, or the
account that made the calling key), those that account made and those its
other keys made. So a person sees and deletes the Spaces their CI keys
made, and each of those keys sees the person's. A key no account made sees
only its own. A Space the caller may not see is 404, the same as an
unknown name.

**Create.** The body is `{ "region": "sfo3", "ttlHours": 24, "name":
"ci-artifacts-42", "cors": { "origins": ["https://example.com"],
"methods": ["GET", "PUT"] }, "labels": ["ci", "run:42"] }`:

- `region` is one of `sfo3`, `nyc3`, `ams3`, `fra1`, `lon1`, `sgp1`,
  `syd1`, `blr1`, `tor1`, `atl1`;
- `ttlHours` is optional, a whole number from 1 to the `testStorage`
  area's `maxTtlHours`; without it the Space lives `defaultTtlHours`. A TTL
  is not extended: make a new Space;
- `name` is optional, a Space name (3 to 63 lowercase letters, digits and
  dashes, a letter or digit at each end); without it Mason names the Space
  `mason-ts-<16 hex digits>`;
- `cors` is optional: the Space's CORS (see "CORS" below), set before the
  create answers. Without it the Space has none, and a browser page cannot
  call it;
- `labels` is optional, as a test machine's: up to 10, each 1 to 60
  letters, digits, `:`, `-` or `_`, none starting with `mason-`;
  duplicates are dropped. They are set at create only, and
  `GET /api/v2/test-storage?label=<l>` finds the Spaces carrying one.

The answer is the only time the secret is shown. Mason stores the key's id,
so it can revoke it, and never its secret:

```ts
import type { TestSpaceCreated } from "@mason/api";

export const created: TestSpaceCreated = {
  name: "ci-artifacts-42",
  region: "sfo3",
  endpoint: "https://sfo3.digitaloceanspaces.com",
  bucketUrl: "https://ci-artifacts-42.sfo3.digitaloceanspaces.com",
  accessKeyId: "DO00EXAMPLEKEYID0000",
  secretAccessKey: "example-secret-shown-once",
  owner: "key:0123456789abcdef0123456789abcdef",
  createdAt: 1796083200000,
  expiresAt: 1796169600000,
  cors: {
    origins: ["https://example.com"],
    methods: ["GET", "PUT"],
    allowedHeaders: ["*"],
    maxAgeSeconds: 3000,
  },
  labels: ["ci", "run:42"],
};
```

The answer carries `cors` only when the request asked for it, every default
filled in, and always `labels` (`[]` when the request gave none).

Mason makes the Space and the key with a short-lived full-access key minted
from the cloud account's API token (`mason-tss-<master>-<name>-setup`,
deleted after), names the scoped key `mason-ts-<master>-<name>`, and before
it answers checks that the key can write, read and delete in the Space. A
new key is refused by DigitalOcean for a few seconds, so a create usually
takes 5 to 20 seconds and at most about three minutes. The key cannot reach another
Space, make a bucket, or change a bucket's configuration (versioning,
lifecycle, CORS), which DigitalOcean keeps to full-access keys: Mason sets
a Space's CORS itself, with the setup key, right after it makes the
bucket.
`<master>` is the 10 hex digits that name this master's cloud resources,
so another master on the same DigitalOcean account never touches these
keys.

**Refusals.**

- 400: a body that breaks the rules above, with the rule
  (`region is one of sfo3, nyc3, …`,
  `ttlHours is a whole number from 1 to 720`,
  `name is a Space name: 3 to 63 lowercase letters, digits and dashes`).
- 409 `A test Space named <name> already exists`: the name was used for a
  test Space before, in any state.
- 409 `A Space named <name> already exists in this account`: Mason never
  takes over a Space it did not make for test storage, such as the host's
  builds Space.
- 409 `The Space name <name> is taken by another account; choose another`.
- 409 `The monthly cloud budget of $<n> is spent. …`, the budget's sentence
  (section 12, "Cloud budget"): the month's cloud spend is at or over the
  budget.
- 503 `The monthly cloud budget cannot be checked: <why>`: a part of the
  month's cloud spend cannot be read, so the budget is closed.
- 409 `Test storage is at its limit of <n> Spaces; delete one first`: at
  most `maxSpaces` test Spaces (default 50) are alive at once, counting
  those being made and those being deleted, so test storage never uses up
  the account's 100 Spaces.
- 409 `No DigitalOcean account for test storage: set testStorage.account`,
  when there is no DigitalOcean cloud account or more than one and the area
  names none; `testStorage.account names <id>, which is not a DigitalOcean
account` when the account it names is gone.
- 400 `labels are at most 10, each 1 to 60 letters, digits, colons,
hyphens or underscores`, and 400 `The label <l> starts with mason-, which
Mason keeps for its own tags`, the sentences a test machine's labels get.
- 400 for a `cors` that breaks the rules under "CORS", naming the field
  (`cors.origins is 1 to 20 origins, each * or an http(s) origin with no
path, as https://example.com`).
- 502 `Test Space <name> could not be made: <the provider's sentence>`: a
  DigitalOcean failure after the name was reserved, setting its CORS
  included. Whatever was made is removed again, and the row ends `deleted`
  with reason `failedCreate`. A transient failure is retried first: a
  request to DigitalOcean's API or to Spaces that gets no answer
  (`fetch failed`, a timeout) or one cut off part way, a 5xx or a 429 is
  tried 4 times, 2, 4 and 8 s apart (a DigitalOcean `Retry-After` is
  waited instead, when it ends within the 120 s below), while the create is within 120 s of its request and the
  master is not stopping, so the 502 comes only after the retries. The
  120 s bound the retries, not the answer: when DigitalOcean starts to hang
  part way through a create, each request left runs to its timeout, and the
  502 can come after the 270 s `mason storage create` waits. That Space is
  removed all the same. Another region's answer to whether it holds the
  name is not retried. A refusal (another 4xx) is a 502 at once. When a retried
  bucket create finds that the account already owns a bucket of that name, it
  is taken as this create's own only if an earlier try may have made it (no
  answer, or a 5xx other than 503); after refusals alone (a 429 or a 503,
  also one cut off after its status) it is the 409 above, and that bucket is
  left alone.

**A Space** in the list and the read has no key id and no secret:
`{ "name", "region", "endpoint", "bucketUrl", "owner", "ownerLabel",
"state", "createdAt", "expiresAt", "bytes", "measuredAt", "deletedAt",
"deleteReason", "error", "cors", "labels" }`. `state` is `creating`, `ready`, `deleting` or
`deleted`; `ownerLabel` is the person's or the key's name when it was made;
`error` is the last teardown failure while it is retried; `cors` is the
Space's CORS, its defaults filled in, and absent when it has none;
`labels` are its labels from create, `[]` when none.

**Listing by label.** `GET /api/v2/test-storage?label=<l>` keeps, of the
Spaces the caller sees (every one for `testStorage.admin`), those carrying
`l`; with `deleted=1` it keeps the recently deleted ones carrying it too.
A `label` that is not one label is 400
`label is one label: 1 to 60 letters, digits, colons, hyphens or underscores`.

```sh
curl "$MASON/api/v2/test-storage?label=ci" \
  -H "Authorization: Bearer $MASON_API_KEY"
```

```ts
import type { TestSpaces } from "@mason/api";

export const labelled: TestSpaces = {
  spaces: [
    {
      name: "ci-artifacts-42",
      region: "sfo3",
      endpoint: "https://sfo3.digitaloceanspaces.com",
      bucketUrl: "https://ci-artifacts-42.sfo3.digitaloceanspaces.com",
      owner: "key:0123456789abcdef0123456789abcdef",
      ownerLabel: "ci",
      state: "ready",
      createdAt: 1796083200000,
      expiresAt: 1796169600000,
      bytes: 0,
      labels: ["ci", "run:42"],
    },
  ],
};
```

**CORS.** A Space has at most one CORS rule, so a page served from its
origins may call the Space with its methods (a browser upload or download
with the Space's key, or with a presigned URL). The rule is
`TestSpaceCors`:

- `origins`: 1 to 20, each `*` or an `http` or `https` origin with no path,
  query or trailing slash (`https://example.com`, `http://localhost:3000`);
- `methods`: 1 to 5 distinct of `GET`, `HEAD`, `PUT`, `POST`, `DELETE`;
- `allowedHeaders`: optional, up to 20 request header names or `*`;
  `["*"]` when left out;
- `maxAgeSeconds`: optional, how long a browser keeps the preflight's
  answer, a whole number from 0 to 86400; 3000 when left out.

Each bad field is 400 naming it, as `origins`, `methods`,
`allowedHeaders` or `maxAgeSeconds` (`cors.<field>` at create).

`PUT /api/v2/test-storage/:name/cors` changes a Space's CORS; its body is
the rule, or `{ "origins": [] }`, with no other field, to clear it. It is
the owner's or `testStorage.admin`'s, as the read and the delete are, and
answers the Space:

```sh
curl -X PUT "$MASON/api/v2/test-storage/ci-artifacts-42/cors" \
  -H "Authorization: Bearer $MASON_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"origins":["https://app.example.com"],"methods":["GET","PUT"]}'
```

```ts
import type { TestSpaceCorsRequest } from "@mason/api";

export const change: TestSpaceCorsRequest = {
  origins: ["https://app.example.com", "http://localhost:3000"],
  methods: ["GET", "HEAD", "PUT"],
  maxAgeSeconds: 600,
};
export const clear: TestSpaceCorsRequest = { origins: [] };
```

- **A setup key.** Mason applies it with a full-access key made for the
  change (`mason-tss-<master>-<name>-setup`) and deleted after (tried
  three times, 5 s apart; one still left is deleted by name at the reaper's
  next hourly measure of the account, or at the Space's teardown), then
  stores it and writes a `testStorage.cors` audit row
  (`<name> set` or `<name> cleared`), which backs up within the debounce.
- **Only while ready.** A Space that is `creating`, `deleting` or `deleted`
  is 409 `Test Space <name> is <state>; its CORS changes only while it is
ready`; a second change while one runs is 409
  `Test Space <name>'s CORS is already being changed`, and so is a delete
  of that Space until the change ends.
- **A failure leaves it.** A DigitalOcean failure is 502
  `The CORS of test Space <name> could not be changed: <the provider's
sentence>`, and the Space keeps the CORS it had.
- **Another's Space** is 404, as for a read.

**mason storage.** `mason storage create --region <r> --cors-origin <o>
--cors-method <m>` (each repeatable, both or neither) sends `cors` and
prints a `cors <methods> from <origins>` line; `mason storage cors <name>
--origin <o>... --method <m>...` changes it and prints `<name> allows
<methods> from <origins>`, and `mason storage cors <name> --clear` clears
it (`<name> has no CORS`). `mason storage create --label <l>...` sends
`labels` and prints a `labels <l>, <l>` line; `mason storage list --label
<l>` sends `?label=<l>`, and the list's LABELS column shows each Space's
labels (`-` for none). `--json` prints the answer.

**Delete** answers 202 with the Space, `deleting`, and works in the
background: it revokes the key first, so its holder cannot keep writing,
then aborts unfinished multipart uploads, deletes the objects and deletes
the Space. Poll `GET …/:name` until `state` is `deleted`. A Space whose
create is still running is 409
`Test Space <name> is still being created; delete it once the create ends`;
a deleted one is 404. A failed teardown keeps the Space `deleting` with its
`error` and is retried 1, 2, 4 … minutes later, up to an hour apart; a
`DELETE` of a `deleting` Space retries it now.

**The `testStorage` settings area** (`GET|PUT /api/v2/settings/testStorage`,
`settings.read` and `settings.change`, or
`mason settings get|set testStorage`):

| Field             | Default | Meaning                                                                                   |
| ----------------- | ------- | ----------------------------------------------------------------------------------------- |
| `defaultTtlHours` | 168     | A Space's TTL when the request names none; 1 to 720.                                      |
| `maxTtlHours`     | 720     | The longest TTL a request may ask; 1 to 720, at least `defaultTtlHours`.                  |
| `maxSpaces`       | 50      | How many test Spaces may be alive at once; 1 to 90.                                       |
| `account`         | —       | The DigitalOcean cloud account Spaces are made in; without it, the only DigitalOcean one. |

A cloud account holding a live test Space cannot be removed
(`Account <id> is used by test storage (<n> Spaces); change or remove it first`);
its key can be changed.

**The reaper.** The master runs a pass when it starts and every 10 minutes
after. Each pass, in this order:

1. **Measures**, at most once an hour per cloud account: one short-lived
   full-access key (`mason-tsu-<master>-<account>-setup`, deleted after; one a
   stopped master left is deleted first) lists every `ready` Space at its
   own region and sets its `bytes` and `measuredAt`. A Space that no
   longer exists is torn down with reason `missing`; any other failure
   keeps the last figures.
2. Tears down `ready` Spaces whose TTL has passed: `expired`.
3. Tears down `ready` Spaces whose owner is gone: `ownerGone`. An account
   owner is gone when it is disabled or removed; a key owner when the key
   is revoked, expired or deleted, or when the person who made it is
   disabled or removed (the rule that refuses the key itself). Removing a
   person revokes their keys, so the Spaces their CI keys made go too.
4. Tears down Spaces still `creating` 15 minutes after the create began
   whose create is no longer running (a master stopped mid-create):
   `abandoned`. The teardown also finds, by name, the keys such a create
   made before the master stopped.
5. Retries failed teardowns that are due.

A teardown by the reaper is the same as a `DELETE`: the key first, then
the Space. It is audited `testStorage.reap <name> <reason>` by `reaper`,
then `testStorage.deleted <name> <reason>`. From a Space's 10th failed
teardown, the master's notices (`mason status`, the dashboard) say
`Test Space <name> could not be deleted: <error>` until it succeeds.

**Spend.** Stored bytes count against the one cloud budget
(`cloud.monthlyBudget`, section 12) at $0.02 per GiB-month, DigitalOcean's
price beyond the subscription's included 250 GiB, prorated over the part
of the month each Space was alive. The $5 monthly Spaces subscription is
not counted. While the month's spend is at or over the budget, a create is
409.

**After a restore.** Creates, deletes and reaps back up within the
debounce. A Space deleted after the backup was taken reads `ready` again
in the restored master; its first pass finds it missing and marks it
`deleted` (`missing`). A Space made after the backup is not in the
restored master: find it by its key's name, `mason-ts-<master>-<name>`, among the
account's Spaces keys, and delete the key and the Space by hand.

## 20. Test machines and the SSH relay

A client asks the master for a test machine by platform, version range and
minimums, never by provider. The master resolves the request against its
providers' catalog. The master answers these routes; a host forwards them
to its master as it forwards the rest of `/api/v2`.

### Platforms and resolution

Test machines are made in the pools labelled `tester` (section 9), and
nowhere else. The pool gives a machine its account or VM host, its region
and its size, and the machine takes one of the pool's `maxNodes` places
until it is destroyed; the request gives the system and version (or the
snapshot), the TTL, the public address, the address pair and the init
script. A test machine is always a new one: it never reuses a pool's idle
build machine, and the pool's `image`, `publicIp`, `slots`, `ttlMinutes`
and `maxHoursPerNode` do not apply to it.

With no pool labelled `tester`, a create (from a snapshot too) and a
resolution are 409 `No pool serves test machines: add the tester label to a
pool`, and the platforms list is empty. Machines already running keep
their SSH access, restore, snapshots and destroy.

**`GET /api/v2/test-machines/platforms`** (`testMachines.lease`) lists every
platform the tester pools offer. A caller without the permission is 403 before
anything else is read: `Not allowed for the developer role`, or `This key's
permission list does not include testMachines.lease`.

```sh
curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/test-machines/platforms"
curl -sS -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/test-machines/platforms?request=ubuntu%40%3E%3D24.04+%3C26&minCores=2&minMemoryGb=4"
curl -sS -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/test-machines/platforms?region=ams3&request=debian"
curl -sS -H "Authorization: Bearer $KEY" \
  "$MASON/api/v2/test-machines/platforms?request=ubuntu%40%5E24&minCores=4&minMemoryGb=8&cpuClass=premium-amd"
```

```ts
import type { TestMachinePlatformsQuery } from "@mason/api";

// What `mason machine platforms debian --region ams3` sends.
export const query: TestMachinePlatformsQuery = {
  request: "debian",
  region: "ams3",
};
```

```ts
import type { TestMachinePlatforms } from "@mason/api";

export const answer: TestMachinePlatforms = {
  platforms: [
    {
      os: "ubuntu",
      version: "24.04",
      arch: "x64",
      lts: true,
      capabilities: { publicIp: true, addressPair: true, snapshot: true },
      providers: ["digitalocean do-test"],
      cpuClasses: ["regular", "premium-amd"],
    },
  ],
  skipped: 3,
  failed: [],
  resolution: {
    version: "24.04",
    provider: "digitalocean do-test",
    region: "nyc1",
    pool: "testers",
    size: "s-2vcpu-4gb",
    cpuClass: "regular",
    cores: 2,
    memoryGb: 4,
    diskGb: 80,
    priceHourly: 0.03571,
    capabilities: { publicIp: true, addressPair: true, snapshot: true },
  },
};
```

- **The catalog.** DigitalOcean's distribution images (`GET
  /v2/images?type=distribution`), sizes and regions, every page, kept by the
  master for ten minutes. An image whose slug is `<distro>-<parts>-x64` is
  a platform: `ubuntu-24-04-x64` is ubuntu 24.04, `centos-stream-9-x64`
  centos-stream 9. Any other image (no slug, another arch, another shape) is
  counted in `skipped`. `lts` is set for Ubuntu's even-year `.04` releases
  only. Each tester pool on the account offers the platforms of its region
  in its one size; a pool whose size its region does not sell offers
  nothing.
- **CPU classes.** Each size is of one CPU class, read from DigitalOcean's
  size slug: `s-…-amd` is `premium-amd`, `s-…-intel` `premium-intel`, any
  other `s-…` `regular`; `c-…` and `c2-…` are `cpu-optimized`
  (`cpu-optimized-intel` with `-intel`); `g-…` and `gd-…`
  `general-purpose`; `m-…`, `m3-…` and `m6-…` `memory-optimized`; `so-…`
  and `so1_5-…` `storage-optimized`; `gpu-…` `gpu`; anything else `other`.
  A platform's `cpuClasses` lists the classes of the sizes offered for it,
  in that order, and a resolution's `cpuClass` is its size's.
- **Capabilities.** `publicIp`, `addressPair` (a DNS name and address pair)
  and `snapshot`, per platform and region. DigitalOcean has all three in
  every region; a platform's listed capabilities are the union over its
  regions.
- **Providers**, in order: the fixture provider on a master started with
  `--test-endpoints` and a fixture file (`MASON_TEST_MACHINES=<file>`, a
  list of pre-made machines; each free entry is one offer, in the entry's
  `region`, a slug, or `fixture` when it names none, and its one size (the
  entry's name) of the entry's `cpuClass`, one of the classes above, or
  `regular` when it names none (a fixture machine's or snapshot's
  `cpuClass` is read from the file the master runs with now, so it follows
  a changed or missing entry); an entry's
  `createFailures`, `[{status, retryAfterSeconds?}]` with status 429, 500,
  502, 503 or 504, fails its first creates in the master's process in turn
  as DigitalOcean's answer would, 429 `rate` and a 5xx `unavailable`), then
  each DigitalOcean cloud account and VM host (section 9) that has a pool
  labelled `tester`, once each. The fixture provider's offers are in no
  pool and have no maximum. An account with no key is left out; a NoMac
  account is never a test-machine provider. A Mac's macOS pools offer
  `macos@26` (Tahoe) and `macos@15` (Sequoia) and its Linux pools
  `ubuntu@24.04`, on `arm64`; a Proxmox node's pools offer each of its
  templates' distributions on its own architecture once set up
  (`ubuntu@24.04`, `debian@13`). A host's region is `local-<host name>`;
  each of its pools offers its own `cpus`, `memoryGb` and `diskGb`, of
  class `regular` at $0. A pool larger than its host can ever hold, or
  smaller than the image needs, offers nothing; one whose host only has no
  room now (cores, memory or disk in use, or two macOS VMs running) still
  offers its size and counts as full. A host offers `snapshot`. A Proxmox node with public addresses (section
  9, Public addresses) whose bridge still holds its default route also
  offers `publicIp`, and `addressPair` while the pool holds a pair of one
  of its addresses that is not `invalid` (section 21); a Mac and a node
  without addresses offer neither. Its machines are reached through the
  host's link, and a macOS machine is reached as root with an SSH key.
- **Public addresses on a VM host.** A request with `publicIp` and no pair
  resolves to a Proxmox node with a free address, at $0, before any
  DigitalOcean offer; a node whose addresses are all held is passed over
  for DigitalOcean, and with neither the request is 422 `No free public
  address in a region that offers <os> <version>`. The address is leased
  in the machine's own create transaction, so a create that loses the last
  address to another is the same 422 and writes nothing. The VM's only
  interface carries that address and its virtual MAC on the node's public
  bridge, its inbound traffic is open (as a droplet's is), and the address
  stays with the machine until its VM is gone: a restore keeps it, a
  machine made from its snapshot takes an address of its own, and once the
  destroy has removed the VM the address is free again, the one released
  longest ago given first. A machine on the same node without `publicIp` or
  a pair takes no address and gets a private one behind the node's NAT;
  its stored and answered `capabilities.publicIp` is `false`, and `true`
  only for a machine that took one.
- **A provider that fails** is left out of that request and listed in
  `failed` as `{provider, account?, kind, reason}`: `kind` is the provider
  error's (`auth`, `unavailable`, `rate`, …, else `other`), and `reason`
  names the route and status, never the token. A failure is not kept: the
  next request asks again. When providers were asked and none answered,
  the answer is 502 `No test-machine provider answered: <provider>:
  <reason>` with `failed`. With no provider at all the list is empty.

**The request** is `request=<os>@<range>` (`<os>` alone is any version),
with `minCores`, `minMemoryGb` and `minDiskGb` (positive whole numbers),
`arch` (default `x64`), and the flags `lts`, `publicIp`, `addressPair` and
`snapshot` (`true` or `false`). `region=<slug>` (`sfo3`) keeps only that
region's offers, for the listing as well as the request, so it may be given
without `request`; one that is not a slug is 400 `region is a region slug,
as sfo3`. `cpuClass=<class>` keeps only sizes of that CPU class, for the
listing (a platform with no size of the class is left out, and each lists
that class alone) as well as the request, so it too may be given without
`request`; any other value is 400 `cpuClass is one of regular, premium-amd,
premium-intel, cpu-optimized, cpu-optimized-intel, general-purpose,
memory-optimized, storage-optimized, gpu, other`. A range is space-separated comparators, all of which must hold:
`>=`, `>`, `<=`, `<`, `=` or a bare version (exact), `^24.04` (up to the
next first part, `<25`), `~24.04` (up to the next last part, `<24.05`) and
`*`. Versions compare part by part, so `24.04` equals `24.4`. Anything else
is 400 `Version range <text> is invalid`.

**Resolution** keeps the platforms whose os and arch match, whose version is
in range and, with `lts`, is LTS; with `region`, only their offers in that
region (none there is 422 `No region <region> offers <os>@<range>`), so a
region resolves to its own newest version; picks the newest version that a
pool can make with every capability the request sets and the minimum cores,
memory and disk, of the request's `cpuClass` when it gives one (without one
any class counts, as before); then the cheapest such size of it. So
`cpuClass=premium-amd` with `minCores=4&minMemoryGb=8` resolves to
`s-4vcpu-8gb-amd`, though a pool of the regular `s-4vcpu-8gb` is cheaper. Equal
prices go to the fewer cores, then the less memory, then the smaller disk,
then the `testMachines.regions` order, then the order the pools are listed
in. The resolution's `pool` names the pool. It says what a request would
get and holds nothing, so a full pool resolves as a free one does. Nothing left is 422 with the reason that cut
the newest version's last candidate, and `failed`, since a provider that did not answer might
have matched:

```json
{ "error": "No platform satisfies debian@>=99 in the tester pools", "failed": [] }
```

The other reasons read `No size has 64 cores for ubuntu 24.04` (or `GB of
memory`, `GB of disk`), `No region offers addressPair for ubuntu 24.04`,
`No region sfo1 offers debian@*`, and with a class `No cpu-optimized size
for debian 13` (no size of the class at all) or `No premium-amd size has 16
cores, 8 GB of memory for ubuntu 24.04` (none meeting the minimums asked),
each followed by ` in <region>` when the request gives a region, and then
by ` in the tester pools`.

### Machines

**`POST /api/v2/test-machines`** (`testMachines.lease`) makes a machine.
The permission is checked before the body is read, so a caller without it
is 403 whatever it sends.

```sh
curl -sS -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"platform":{"os":"ubuntu","version":">=24.04 <26","lts":true},"minCores":2,"ttlMinutes":120,"purpose":"nightly e2e","labels":["ci"],"initScript":"#!/bin/bash\napt-get update\n"}' \
  "$MASON/api/v2/test-machines"
```

```ts
import type { TestMachineRequest } from "@mason/api";

export const request: TestMachineRequest = {
  platform: { os: "ubuntu", version: ">=24.04 <26", lts: true },
  minCores: 2,
  ttlMinutes: 120,
  purpose: "nightly e2e",
  labels: ["ci"],
  initScript: "#!/bin/bash\napt-get update\n",
};
```

- **The fields.** `platform.os` and `platform.version` (a range, default
  `*`), `arch` (default `x64`) and `lts`, as the platforms route reads them;
  `minCores`, `minMemoryGb`, `minDiskGb`; the capability flags `publicIp`,
  `addressPair` and `snapshot`; `ttlMinutes`, 5 to `testMachines.maxTtlMinutes`
  (default 10080); `purpose`, 1 to 200 characters; `labels`, up to 10, each 1
  to 60 letters, digits, `:`, `-` or `_` and none starting with `mason-`,
  which Mason keeps for its own tags (they become the machine's tags);
  `initScript`, a script starting with `#!`; `region`, a region slug
  (`sfo3`) the machine must be made in, which resolution reads as the
  platforms route's `region` does; `cpuClass`, the CPU class to make it in
  (the cheapest size of that class meeting the minimums), read as the
  platforms route's `cpuClass` is; `addressPairName` or `addressPairLabel`,
  the pool pair to give the machine or a label a free one must carry
  (section 21, A machine made with a pair); `fromSnapshot`, a snapshot to
  make the machine from (section 22), with which `platform` is optional;
  `readyTimeoutSeconds`, how long each droplet may take to pass the
  readiness probe once the provider reports it running, a whole number from
  60 to `testMachines.maxReadyTimeoutSeconds` (default 900), and when absent
  300 or that cap if lower; `replaceAttempts`, how many times an unready
  machine is replaced under the same id (below), a whole number from 0 to
  `testMachines.maxReplaceAttempts` (default 2), and when absent 2 or that
  cap if lower. A value past a cap is 400 naming the cap
  (`replaceAttempts is a whole number from 0 to 2`).
  Any other field, and each bad value, is 400 with a sentence naming it.
- **The init script** may be up to 1 MiB (1,048,576 bytes of UTF-8). Past
  that the answer is 413 `The init script is over 1 MiB`. The route reads
  bodies up to 8 MB, so a script at the bound always reaches it, however
  its JSON escapes it. A host forwards at most 512 KB of body: through a
  host, a larger create gets the host's 413 `The request is over the 512 KB
  a host forwards; send it to the master directly`. Send a large script to
  the master's own target.
- **The budget.** Test machines, cloud pools, test storage and Device
  Farm share the one `cloud.monthlyBudget` (section 12). When this
  month's spend is at or over it, or the resolved size's first hour
  would pass it, the answer is 409 `The monthly cloud budget of $<n> is
  spent. …`, with its reset and who can raise it; while a part of it
  cannot be read, 503 `The monthly cloud budget cannot be checked:
  <why>`. The first check comes before any
  provider is asked; the first hour is reserved for two minutes once the
  request is resolved (section 12, "Cloud budget"). With the budget spent,
  or its spend unreadable, only VM hosts are asked, and a machine on one is
  made at $0 with no reservation.
- **Resolution** is the platforms route's: 422 with the reason and
  `failed`, or 502 when no provider answered. Nothing is written then.
- **Full pools.** A create passes over the pools at their `maxNodes`, and
  those whose host has no room now, to the next lowest price, and past the
  newest version's pools to those of an older version in range. When every
  pool that fits is full, the answer is 503 with `Retry-After: 30`, `code`
  `pools-full` and each of them in the sentence. Nothing was made, and the
  same create may be sent again; Mason keeps no queue, so a place that
  frees goes to whichever request comes next. Without that `code`, a 503
  is something else (the budget below, or a gateway's own).

  ```json
  {
    "error": "No room for this test machine: testers is at its 3-machine limit, lab's host is full",
    "code": "pools-full",
    "failed": []
  }
  ```

The answer is 201 with the machine, `creating`; the rest runs in the
background. No answer ever holds a key, a token or the script.

`address` is the machine's public IPv4 (a droplet's public address, which
is also the address its traffic leaves from) once the provider has given
one; it is absent before that (a create's answer, which comes before the
provider is asked, has none) and for a machine with outbound reach, which
the master never dials. A VM host machine's `address` is the public address
it leased, from its create's answer on, and absent without one. A held
pair's reserved IP is `addressPair.ip`, not `address`. Read the machine's
public IPv4 from this answer's `address` (or `addressPair.ip` for a held
pair), not from a metadata service on the machine. The init script of a
machine with a leased address runs with `MASON_PUBLIC_IP=<address>` in its
environment, beside a pair's `MASON_ADDRESS_NAME` and `MASON_ADDRESS_IP`
(section 21).

`pool` is the pool the machine was made in, whose place it holds until it
is destroyed. A fixture machine has none, nor does one made before pools
served test machines.

`size` is the size the machine was made in, the provider's slug (a fixture
entry's name), and `cpuClass` that size's class: the slug's for
DigitalOcean, the entry's for the fixture provider. Both are read from what
the master stored at create, so a machine made before them answers them too.

```ts
import type { TestMachine } from "@mason/api";

export const machine: TestMachine = {
  id: "tm-abcdefghij",
  platform: { os: "ubuntu", version: "24.04", arch: "x64" },
  cores: 2,
  memoryGb: 4,
  diskGb: 80,
  priceHourly: 0.03571,
  region: "nyc1",
  pool: "testers",
  size: "s-2vcpu-4gb",
  cpuClass: "regular",
  provider: "digitalocean do-test",
  capabilities: { publicIp: true, addressPair: true, snapshot: true },
  address: "198.51.100.20",
  state: "ready",
  purpose: "nightly e2e",
  labels: ["ci"],
  owner: "key:3f2a9c1d",
  createdAt: 1764633600000,
  readyAt: 1764633712000,
  expiresAt: 1764640800000,
  initSha256: "9b74c9897bac770ffc029102a200c5de2b8e0c5f3f6c5ad8e1b44a7d7d4b6d1a",
  initExit: 0,
};
```

**What the master does.** It writes the row with a fresh ed25519 key of its
own for the machine and a fresh host key, and has the provider make the
machine with a first-boot script (a droplet's user data) that writes the
master's key as root's only authorized key, installs the host key, writes
the id to `/etc/mason-machine`, and writes
`/etc/ssh/sshd_config.d/00-mason.conf` with `PasswordAuthentication no`,
`KbdInteractiveAuthentication no` and `PermitRootLogin prohibit-password`.
The machine is named by its id and tagged `mason-tm`, `mason-tm-<master>`
and its labels. Then the master reaches it over SSH as root, checking the
host key against the one it made, and probes it (below). A machine the
master cannot dial (an outbound reach, below) dials the master instead: its
script also writes `/etc/mason/reach.json` and starts the
`mason-machine-agent` unit, and the machine stays `creating` until the
agent has connected.

**The readiness probe.** A machine is `ready` only once it has passed a
readiness check three times in a row, 5 s apart. Each pass is a fresh SSH
connection from the master to the machine, the path the relay's sessions
take: a new TCP connection, key exchange and authentication against the
pinned host key (an outbound machine's passes share its agent's link). On
that connection the master runs a short network check, which must exit 0
within 15 s:

- a default route (what `ip -4 route show default` prints on Linux, and
  the interface `route -n get default` prints on macOS);
- on a DigitalOcean droplet, also the metadata service's public IPv4
  (`curl`, else `wget`, to
  `http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address`),
  which must be the `address` the master dialled. The request passes by a
  proxy the image is set to use, and an image with neither tool skips this
  step.

A VM host machine runs the route check; a fixture machine runs none, so
its passes are the handshakes alone. A failed handshake or check starts the
count again after 5 s and becomes the machine's last failure (`the
readiness check exited 1: <the start of its output>`, or the handshake's
error), which an `unready:` or `stuck:` reason names. The init script runs
on the third pass's connection, so it runs only on a machine whose network
has passed.

**Replacing an unready machine.** Each droplet has `readyTimeoutSeconds`
to pass the probe, counted from when the provider first reports it
running: `active` with its address known (a VM host's first boot, while the
host still reports the VM `new`, is not counted), or for an outbound machine
the provider's answer to the create. A droplet taken from a listing after a
lost create answer (below) is counted the same way: one listed with its
address but still `new` has its address recorded, and its window started,
only once it is active. With an address pair it is counted from
when the pair is assigned, which can take minutes on a new droplet. A
droplet that has not passed by then (a third pass that ends later counts as
none, and starts no init script) is replaced under the same id while the
machine has replacements left: the master closes its connection, puts an assigned address pair back to
`pending` (section 21), destroys the droplet at the provider, and has the
provider make the machine again with the same name, first-boot script, host
key, master key, tags and leased public address, in the same pool and size.
It holds its one place in the pool's maximum throughout, and is replaced
though the pool was since removed or its maximum lowered. Callers see no new id; the
answer's `attempt` (absent on the first droplet) is 2 on the second, 3 on
the third. Each replacement is in the master's log (`Test machine <id>:
attempt <n> did not pass the readiness probe in <s> s (<last failure>);
replacing it`) and the audit log (`testMachine.replace`, by `master
replace`). A machine with `replaceAttempts` spent is destroyed with reason
`unready: <last failure> (after <n> attempts)` (`1 attempt` when it had
one), by `master unready`. A pair detach or provider destroy that fails for
now at a replacement (a 429, a 5xx, no answer, a VM host that is offline, a
droplet or address DigitalOcean says has a pending event, an unassign that
takes longer than 90 s) is tried again with the waits a create's retries have (below), while the next
try starts within 15 minutes of the replacement's start; each is in the
master's log. Any other failure, or one past those 15 minutes, destroys the
machine `unready: <error>`. A destroy ends the wait at once, and so does the
master stopping, after which no new droplet is asked for. A master restart ends a
machine's replacements, since nothing stored can rebuild its first-boot
script: a machine the restarted master resumes gets a full window from the
restart, and past it is destroyed `unready:` whatever replacements it had
left. A VM host's machine may still be in its first boot then, which the
restarted master cannot tell: its window starts when it first answers with
the pinned host key, and until then it has the 15 minutes of a `stuck:`
reap. An `initializing` or `init-failed` machine is never replaced. The
machine's TTL and its spend run from its creation, so the discarded
droplets' time is billed as the machine's own.

**States.**

| State | Meaning |
| --- | --- |
| `creating` | The provider is making it, or it has not yet passed the readiness probe: three fresh SSH connections with the pinned host key, each running the network check. The master tries every 5 s; a droplet's sshd shows the image's own key until the first-boot script has run. A droplet past `readyTimeoutSeconds` is replaced while the machine stays `creating`. |
| `initializing` | The init script runs, as root under a login shell. |
| `ready` | It passed the readiness probe, and its script (if any) exited 0. |
| `init-failed` | The script exited non-zero (`initExit`), ran past 60 minutes, or the connection was lost; `reason` says which. The machine stays, for you to look into, until its TTL ends or its pool retires it: after its idle minutes, or at its hours. |
| `snapshotting`, `restoring` | A `stop` snapshot or a restore holds it (section 22): its sessions end and no new one is admitted; it goes back to the state it was in. Its answer's `restore` is its latest restore. |
| `destroying`, `destroyed` | It is being, or was, destroyed; `reason` says why when the master did it. |

A create the provider answers 429 (`rate`) or 5xx (`unavailable`), or
cannot be reached for, is tried again: after the wait its `Retry-After`
(seconds or an HTTP date) asks for, or on a 429 with `ratelimit-remaining`
0 its `ratelimit-reset`, else (or when that wait is under a second, or would
end past the window)
after 5 s, 10 s, 20 s, 40 s, then 60 s each time, counting every attempt
made, while the next attempt starts within the 15 minutes a machine may stay
`creating`. Each retry is in the master's log and is the machine's last
failure. Once a create has failed with a 5xx, each later attempt first lists
the master's `mason-tm-<master>` droplets and takes the one named with the
machine's id, should the lost answer have made it, until a listing answers
without one. A destroy during the wait ends it at once (an outbound agent
connecting or another machine's destroy does not), and the destroy of a
machine whose create failed with a 5xx, or that a restart found `creating`
with no droplet recorded, destroys such a droplet too. Any other provider error, or
a retry that would start past the window, destroys the machine with reason
`create-failed: <error>`, followed by ` (after <n> attempts)` when more
than one ran. Each replacement's create is retried the same way, within 15
minutes of the old droplet's destroy, and so is one the provider refuses
for the account's limit (a 422 naming a limit or quota) or a VM host for
room, which another VM can take once the old one is destroyed. On a first
create either ends the machine at once. A droplet that has not passed the
probe in time is replaced or destroyed `unready:` (above), with `the host
key never matched the pinned key` as its last failure when only the key was
wrong. Once a
machine has answered, a connection that meets another host key destroys it
with reason `host-key-mismatch`. The monitor's own visits (below) are the
exception: one that meets another host key is that reading's
`monitorError`, and the machine lives.

**Reading.** `GET /api/v2/test-machines` lists the caller's machines,
newest first; with `?all=1` and `testMachines.manage`, every machine. That
is every machine ever made. `?live=1` leaves out the `destroyed` ones, for a
page or a script that asks often; without `all` it also answers a signed-in
person the machines their own API keys made, where the plain listing keeps
to those they made signed in. Any other value of `live` is 400 `live is 1 or
absent`. Each machine's `priceHourly` is what it costs in dollars an hour, 0
on a VM host.
`GET /api/v2/test-machines/:id` answers one. A machine is its owner's (the
key, or the signed-in person, that made it) and any `testMachines.manage`
holder's. Any other caller is 404 `No test machine <id>`, whether or not it
exists.

**`GET /api/v2/test-machines/:id/logs?after=<seq>`** answers the init
script's combined output after a chunk: `{state, chunks: [{seq, at,
data}], done}`. `done` is true once no more output can come. The master
writes output every 250 ms, so a chunk holds what came in that time, and a
running script's output is read at most that late. All of it is there once
the machine is `ready` or `init-failed`. The exception is a master that
cannot write, as on a full disk: it tries again every 2 s, all output can be
that late meanwhile, and `done` does not wait for it, so a log that is
`done` can still lack output. A master that dies loses what it had not
written. The master keeps 4 MiB per machine; past that
one line says so and the rest is dropped.

**`DELETE /api/v2/test-machines/:id`** answers 202 with the machine,
`destroying`. The provider destroys it, and the row becomes `destroyed`.
The script is deleted then; only its SHA-256 (`initSha256`) stays. Rows are
never deleted, so an id is never reused. Each create and destroy is in the
audit log (`testMachine.create`, `testMachine.destroy`, with the caller, or
`reaper ttl`, `reaper idle`, `reaper hours`, `reaper stuck`, `reaper orphan`,
`reaper holder`, `master create-failed` or `master unready`), and each
replacement (`testMachine.replace`, by `master replace`).

### The monitor

Mason runs a small monitor on every Linux test machine, whichever provider
made it. It is a systemd service, `mason-monitor`, of a shell script that
needs only `sh`, `awk`, `df`, `/proc` and `/sys`, and every 30 s it writes one
reading on the machine. It holds no credential and opens no connection.

Every 2 minutes the master fetches the reading of each `ready` and
`init-failed` machine, 8 machines at once and at most 20 s each. It keeps one
root SSH connection to each open for this, since a login each time would run
the machine's login scripts, which on Ubuntu take more CPU than an idle
machine may use. What those scripts print is skipped, up to 64 KB; past that
the visit fails. No client's session uses that connection: a session logs in
anew, and only sessions open at the same time share a login. A machine that
dials the master has one connection for everything. The first visit installs
the monitor, and so does a later one that finds it missing, of another Mason
version, or stopped (its reading more than 60 s old); an install that fails is
tried again every 10 minutes and never changes the machine's state. So a
machine made before the upgrade, made from a snapshot, or restored in place
gets it too, and a new machine has its first reading within about 4 minutes.
Machines held by a snapshot or restore are not read, nor are macOS ones.

A machine's answer then has `monitor`:

| Field | Meaning |
| --- | --- |
| `at` | When the machine wrote the reading. |
| `cpuPercent` | CPU used since the reading before, as a percentage of the whole machine. Waiting for I/O and time the hypervisor took are not use. |
| `cpuPeakPercent` | The busiest 30 s of the last 2 minutes. |
| `load` | The load averages over 1, 5 and 15 minutes. |
| `memoryUsedBytes`, `memoryTotalBytes` | Memory not available to programs, and all of it. |
| `diskUsedBytes`, `diskTotalBytes` | The root file system's. |
| `receivedKbps`, `sentKbps` | Kilobits a second in and out, over at least 100 s, through the machine's network cards: the interfaces with a device behind them (`/sys/class/net/<name>/device`), a bond's members included. Bridges, bonds, VLANs, tunnels (WireGuard, Tailscale, OpenVPN) and containers' interfaces are left out, since what they carry outside the machine passes a card too. Where the kernel shows no card, every interface counts but the loopback, bridges, and those named as Docker, Podman, LXC, LXD, libvirt and Kubernetes networks name theirs. |

`cpuPercent`, `receivedKbps` and `sentKbps` are absent on the first reading
and on the first after a reboot. `monitorError` says why the last visit
failed (the machine did not answer, the monitor could not be installed, its
answer was not a reading); `monitor` is then the reading before it, whose
`at` tells its age. A failed visit changes nothing else. A snapshot or restore
that holds the machine drops both, until the first visit after it. Readings
are kept in the master's memory alone: after a restart each machine has one
again within one pass, and they are gone once a machine is destroyed.

### When a machine is idle

A Linux machine is idle while all of these hold:

1. **No SSH traffic**: no client's session opened, and no byte passed either
   way in one. A session left open with nothing passing, SSH's own keepalives
   included, does not count as use, and ends with the machine. The cluster
   mesh is no SSH traffic: a mesh link, or a lease on one of the machine's
   devices or browsers, counts only by the CPU and bandwidth it uses, so a
   run that waits with one calls `keep`, below.
2. **CPU below the pool's `testerCpuPercent`**, averaged over the idle time
   across the whole machine, so a system timer's busy minute does not count.
3. **Outbound bandwidth below the pool's `testerSentKbps`** in every interval
   between readings. What it receives does not count: a public address is
   scanned all day. A system's own update jobs (Ubuntu's `apt-daily` and
   `fwupd-refresh`, for instance) can send more than 2 kbps for one interval,
   which starts the idle time again, so an unused machine may go later than
   its pool's idle minutes.

A machine's answer then has `idleSince`, and `idleEndsAt`, when its pool
destroys it if it stays idle: `testerIdleMinutes` after `idleSince`. SSH
traffic, an interval at the bandwidth limit, a `keep`, a reboot, a snapshot
asked for and its end, a restore, more than 5 minutes without a reading and a
restart of the master each start the idle time again. A machine whose pool is
gone, or serves test machines no longer, is judged by the defaults and has no
`idleEndsAt`: only its TTL ends it.

**`POST /api/v2/test-machines/:id/keep`** (`testMachines.lease`, by whoever
`GET` answers the machine to) says the machine is in use, and answers it. Call
it every few minutes while a run waits for something and the machine does
nothing. It starts the idle time again and moves neither the TTL nor the
pool's hours. Its answer has no `idleSince` or `idleEndsAt`, and `GET` has none
either until two later readings find the machine idle, up to about 4 minutes
on: time the next call by a clock, not by `idleEndsAt`. A machine that is not
`ready`, `init-failed`, `snapshotting` or `restoring` is 409. It is not audited.

### The reaper and spend

Every 30 s the master's reaper destroys machines past their TTL (reason
`ttl`) and machines `creating` for 15 minutes (`stuck: <the last
failure>`). The stuck reap is a backstop: it counts the 15 minutes from the
request and from the provider's latest answer, never while the provider is
making a droplet, and for a droplet the provider reports running only once
its ready deadline has also passed by 180 s, so a replacement or an
`unready:` destroy always comes first. A machine the provider never reports
running (no address in 15 minutes) is reaped `stuck: the provider has not
started it`.

It destroys a machine idle for its pool's `testerIdleMinutes`, once a fresh reading says it is idle
still (`idle: 30 minutes with no SSH traffic, CPU below 0.5% and outbound below
2 kbps`); one that cannot be read is kept. And it destroys a machine up for
its pool's `testerMaxHours`, even in use (`hours: up for 8 hours`), counted
from when it became `ready`, or from its creation when it never did. Neither
takes a machine while a snapshot of it, live or stopped, is being taken: one
past its hours goes at the next tick after. The TTL waits for a stopped
snapshot alone. A machine held by a snapshot or restore goes once the hold
ends. Nothing is copied off a machine first.

A machine's `expiresAt` is the end of its TTL, and once it is `ready` or
`init-failed` the end of its pool's hours when that is earlier: a create may
ask for a longer TTL than the pool's hours, and the create's answer still has
the TTL's end. A machine that is being, or was, destroyed answers the end of
its TTL again.

The reaper also destroys orphans: droplets tagged `mason-tm-<master>` that no live machine names, or
that name a live machine which has a different droplet (a second one made by
a create whose answer was lost), in the accounts machines were made in, once
two listings a tick apart both show them.

A machine made under a holder session (section 23), which it answers as
`holder`, is destroyed with reason `holder gone` once the session ends,
whatever is left of its TTL, and after a snapshot or restore of it in progress; its address pair is released with it.

**`GET /api/v2/test-machines/spend?by=key|label|project&month=YYYY-MM&limit=<n>`**
(`testMachines.lease`; default `by=key` and this month, UTC) answers what
the month's cloud spend went to, over every kind the budget pays for:

| Charge | By key | By label | By project |
| --- | --- | --- | --- |
| Test machine | Its owner | Its own labels | Its own, `none` until a run names one |
| Snapshot of a test machine, and each copy | Who took it | Its source machine's | Its source machine's |
| Test Space | Its owner | Its own labels | `none` |
| Device Farm session | Its lease's holder, `deviceFarm` when not known | `none` | `none` |
| Pool machine or pool snapshot | `pools` | `pools` | The projects whose stages ran on the machine, `pools` for the rest |

The rows are sorted by dollars, the largest first, then by name:

- A row has `key`, `label` or `project`, its `dollars` over every kind of
  charge, and `machines` and `hours`, which count test and pool machines
  alone. By key, the eight largest rows also have `name`: the person and the
  key's name.
- A charge with several labels counts whole in each label's row, and once in
  `total`. One with none is under `none`.
- A project's part of a pool machine is its stages' time over the longer of
  the machine's time alive and all its stages' time. What is left is `pools`:
  idle time, browser pools, the runs deleted since, and the attempts of a
  stage before its last. A stage a restarted run reused counts once. A
  machine counts as one in every row that has a part of it.
- `limit` (1 or more) answers that many of the largest rows and sums the rest
  as `more: {count, dollars}`; it leaves out rows of $0. Without it every row
  is answered, a caller who used only a VM host's machines at $0 too.
- `total` is every charge once, whatever the `limit`.
- `unread` lists the kinds whose spend could not be read (`pools`,
  `testMachines`, `testSnapshots`, `testStorage`, `deviceFarm`), which are in
  no figure; absent when all were.

A `testMachines.manage` holder sees every charge; anyone else only their
own, and no `pools`. Nothing is refused on these totals. `snapshots` is one
instance-wide line, the same in every answer: the snapshots of test machines
stored in the month and their storage (see [section
22](#22-snapshots-of-test-machines)). `included` is true when those dollars
are also in the rows and `total`, as they are for a `testMachines.manage`
holder; a master of 2.17 or older counts them in neither and leaves it out.

```ts
import type { TestMachineSpend } from "@mason/api";

export const spend: TestMachineSpend = {
  month: "2026-12",
  by: "key",
  rows: [
    {
      key: "key:3f2a9c1d",
      name: 'Ada Admin · key "nightly" (3f2a9c)',
      machines: 3,
      hours: 5.5,
      dollars: 0.196,
    },
    { key: "pools", name: "pools", machines: 1, hours: 2, dollars: 0.0179 },
  ],
  total: 0.2139,
  snapshots: { count: 2, dollars: 0.0123, included: true },
};
```

`GET /api/v2/cloud/budget` also answers `spent` (this month's dollars
across pools, test machines and their snapshots, test storage and Device
Farm, and live reservations, priced when the request is answered), each
kind's share of it: `pools`, `testMachines` (their snapshots' storage
included), `testStorage` and `deviceFarm`, `pending` (dollars creates
have reserved and not yet written as their own rows, present only while
one is held), and `addressPairs` (the address pool's dollars, outside
`spent` and the budget; §21). `deviceFarm.account` is the `aws` account
Device Farm launches phones in, present while it is on. `notice` is the
budget's warning, when there is one (section 12, Cloud budget); it shows in
the master's notices whether or not it has a pool.

`byAccount` splits the same spend, less `pending`, by the ID of the cloud
account charged. Only an account with spend this month has an entry, a
removed account's charges stay under its ID, and a VM host costs nothing
and has none. Each entry has its `total` and its `categories`, only those
with spend:

| Category       | What it counts                                                    | Its items                                    |
| -------------- | ----------------------------------------------------------------- | -------------------------------------------- |
| `buildPools`   | Pool machines made to run stages, and their snapshots             | The pools, by name                           |
| `browserPools` | Pool machines made to offer browsers, and their snapshots         | The pools, by name                           |
| `testMachines` | Test machines, their snapshots and the snapshots' copies          | Who made them, by name, and `VM snapshots`   |
| `testStorage`  | Test Spaces                                                       | The Spaces, by name                          |
| `deviceFarm`   | Device Farm sessions                                              | `Phone sessions`                             |

A category has its `dollars` and up to eight `items`, the largest first;
`more` (`count` and `dollars`) sums the rest when there are more. A
machine keeps the category it was made as when its pool gains or drops
browsers. A master before `byAccount` leaves the field out.

The Cloud page starts with `$<spent> of $<monthly> this month` over a bar,
with what is left or over the budget and, while a reservation is held,
`$<pending> held for new machines`. An administrator sees `Who spent it this
month` there: the eight largest keys, labels or projects of [the spend
answer](#the-reaper-and-spend), and the rest as one line. Under it each
cloud account and VM host is a card: its pools, Add a pool, and `Cloud spend
this month` with a button for each category, which opens its items. A VM
host's card says it has no cloud spend. An `aws` account has no pools, and
its spend shows when it has some this month or Device Farm uses it. A
removed account keeps a card while it has a pool or spend, as `<id>
(removed)`.

```ts
import type { CloudBudget } from "@mason/api";

export const split: CloudBudget = {
  monthly: 200,
  spent: 10.25,
  byAccount: {
    do: {
      total: 8,
      categories: {
        buildPools: {
          dollars: 5,
          items: [{ name: "linux-cloud", dollars: 5 }],
        },
        testMachines: {
          dollars: 3,
          items: [
            { name: 'Dana Lee · key "CI" (3f2a9c)', dollars: 2.5 },
            { name: "VM snapshots", dollars: 0.5 },
          ],
        },
      },
    },
    aws: {
      total: 2.25,
      categories: {
        deviceFarm: {
          dollars: 2.25,
          items: [{ name: "Phone sessions", dollars: 2.25 }],
        },
      },
    },
  },
};
```

### The testMachines setting

`PUT /api/v2/settings/testMachines` (`settings.change` and
`testMachines.manage`) takes `{regions?, maxTtlMinutes?,
snapshotTtlHours?, maxReadyTimeoutSeconds?, maxReplaceAttempts?}`:
`regions`, the regions that win a tie of price and
size, first first; `maxTtlMinutes`, the longest
TTL a machine may ask for, 5 to 43200 (default 10080, seven days);
`snapshotTtlHours`, the TTL of a snapshot taken without `ttlHours`, 1 to 720
(default 168, seven days), read at each use of the snapshot (see
[section 22](#22-snapshots-of-test-machines)); `maxReadyTimeoutSeconds`, the
longest `readyTimeoutSeconds` a create may ask for, 60 to 900 (default
900); `maxReplaceAttempts`, the most `replaceAttempts` a create may ask
for, 0 to 5 (default 2). A create that leaves either out gets its default
(300 s, 2) capped by these. A write stores the area whole:
a field left out is absent, and its default applies. Where test machines
are made is the pools' `tester` label (section 9), so `accounts` is 400
`testMachines.accounts is not a setting: label a pool tester`.

### mason machine

`mason machine platforms [<os>@<range>] [--region r] [--cpu-class c]
[--arch a] [--min-cores n] [--min-memory gb] [--min-disk gb] [--lts]
[--public-ip] [--address-pair] [--snapshot] [--json]` prints the platform
table, or with `<os>@<range>` the resolution, its size followed by its
class; `--region` sends `region` and `--cpu-class` sends `cpuClass`, each of
which narrows either. `--arch` (it needs `<os>@<range>`) sends `arch`, so a
Mac's `arm64` offers resolve as `create --arch arm64` would; without it the
request resolves for `x64`. It names each
provider that did not answer on stderr as `mason: provider <provider> did
not answer: <reason>`. It exits 0 with a listing or a resolution and 1 on
the 422 or the 502. It runs over HTTPS only (`--target`, else
`MASON_TARGET`, else the builds default); a control socket (`--data`) is
refused with exit 2.

```sh
mason machine platforms ubuntu@'>=24.04 <26' --min-cores 2 --min-memory 4
```

```
ubuntu 24.04 x64 on digitalocean do-test: s-2vcpu-4gb (regular) in nyc1
  2 cores, 4 GB memory, 80 GB disk, $0.03571 an hour
  pool: testers
  capabilities: publicIp addressPair snapshot
```

```sh
mason machine platforms ubuntu@'>=24.04 <26' --min-cores 2 --min-memory 4 --cpu-class premium-amd
```

```
ubuntu 24.04 x64 on digitalocean do-test: s-2vcpu-4gb-amd (premium-amd) in nyc1
  2 cores, 4 GB memory, 80 GB disk, $0.04167 an hour
  pool: testers-amd
  capabilities: publicIp snapshot
```

```sh
mason machine platforms debian --region ams3
```

```
debian 13 x64 on digitalocean do-test: s-1vcpu-512mb-10gb (regular) in ams3
  1 cores, 0.5 GB memory, 10 GB disk, $0.00595 an hour
  pool: testers-ams
  capabilities: publicIp snapshot
```

`mason machine create <os>@<range> --ttl <duration> [--region r]
[--cpu-class c] [--arch a] [--lts] [--min-cores n] [--min-memory gb]
[--min-disk gb] [--purpose text] [--label l]… [--init file] [--public-ip]
[--address-pair] [--snapshot] [--no-wait] [--json]` makes a machine;
`--region` sends `region` and `--cpu-class` `cpuClass`. `--ttl` is
required (`30m`, `2h`); `--purpose` defaults to `mason machine create <host
name>`. It prints the id and the machine's pool, then follows the machine every second: each state
as it changes and the init script's output as it comes. It exits 0 at
`ready`, and 1 at `init-failed` or `destroyed` with the reason. `--no-wait`
prints the id only. While every pool that fits is full it exits 1 with
the master's sentence, and may be run again. With `--json`, stdout holds only the final machine and
the rest goes to stderr. Through a host, `--init` is bounded by the host's
512 KB.

```sh
mason machine create ubuntu@'>=24.04' --min-cores 4 --ttl 2h --init setup.sh
```

```
tm-abcdefghij
pool: testers
creating
initializing
Reading package lists...
ready
```

`mason machine list [--all] [--json]`, `mason machine show <id> [--json]`,
`mason machine logs <id> [--follow]`, `mason machine destroy <id>` (waits
for `destroyed`) and `mason machine spend [--by key|label|project] [--month
YYYY-MM] [--json]` read and end machines as the routes above do; `show`
prints `size slug: <slug> (<class>)` after its `size:` line, and `public
ip: <address>` after `region:` once the machine has one. Once the machine's
monitor has been read it ends with `cpu`, `load`, `memory`, `disk`,
`network` and `read at` lines, `idle` while it is idle, and `monitor error`
when the last visit failed. `list` has `CPU` and `IDLE` columns before
`PURPOSE` when any machine listed has either. `mason machine keep <id>
[--json]` says a machine is in use and prints it as `show` does; a master older
than the command is named as such, exit 1. `spend`
prints its rows, the largest first, and `Total $<dollars> for <month>`, by
label with ` (a charge with several labels is in each label's row)` after it;
then the instance-wide `snapshots  <count> $<dollars>` line, ending
` (included above, for whoever took them)` when the answer's `included` is
true. `Not read: <kinds>` on stderr names the kinds whose spend could not be
read, and the exit is still 0. `--json` prints the answer as it came.

### SSH certificates

Every client reaches a test machine only through the master's SSH relay,
and the relay takes only an OpenSSH user certificate its CA signed. An API
key buys one for a machine.

**`POST /api/v2/test-machines/:id/ssh-certificate`** (`testMachines.lease`,
with access to the machine) takes `{publicKey}`, an `ssh-ed25519` public key
line, and answers a certificate for that key:
`ssh-ed25519-cert-v01@openssh.com`, type user, key id `<key label>/<id>`,
one principal (the machine id), valid from five minutes ago for the
`cluster` setting's `sshCertHours` (24 when none is stored), with
`permit-pty` and `permit-port-forwarding`. The answer also names the user
to log in as (the machine id) and the relay's host key to pin. Each issue
has the next serial and is in the audit log as `ssh.certificate`.

- 403 without the permission (before anything else is read), and 403 `SSH
  certificates are for API keys` for a signed-in person's session.
- 404 `No test machine <id>` for a machine the key may not reach, whether or
  not it exists; 409 unless the machine is `ready` or `init-failed`; 400
  for anything but an ed25519 key.
- The master makes its CA and the relay's host key on the first request.
  With backups configured they are saved only once a backup holding them
  is pushed; a failed push saves nothing and answers 502 with the reason.
  Without backups the CA is made at once, unbacked: the master's notices
  say `The SSH CA is not backed up: configure backups in Settings →
  Backups`, and each answer carries the same sentence as `warning`.

```ts
import type { TestMachineSshCertificate } from "@mason/api";

export const certificate: TestMachineSshCertificate = {
  certificate:
    "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAx… key:3f2a9c1d/tm-abcdefghij",
  serial: 12,
  validAfter: 1764676500000,
  validBefore: 1764762900000,
  user: "tm-abcdefghij",
  relayHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI… mason relay",
};
```

At every connection the relay checks the certificate against its CA, its
principal against the user, its window, and its serial (issued for this
machine and this key, not revoked). Then it checks that the machine is
`ready` or `init-failed`, that the key is neither revoked nor expired, and
that it still holds `testMachines.lease` as the machine's owner, or
`testMachines.manage`. Its creator's current role cuts what it may do, as
for every request. Any failure is OpenSSH's `Permission denied
(publickey)`, whether or not the machine exists. No password, no
keyboard-interactive and no bare key is accepted.

A session's certificate is checked only when it connects: a session that
outlives it runs on. Destroying the machine, revoking the key, and a role
change, disable or removal of its creator end its open sessions at once.

The relay bridges shells and commands (with a pty, window changes, signals
and exit status), `sftp`, and local forwarding (`direct-tcpip`) to the
machine. It passes on only `LANG`, `LC_*` and `TERM`, and refuses remote
forwarding, agent and X11 forwarding. Each session is in the audit log as
`ssh.session` with `via` `<transport> <key label>` (`websocket key:…`), and
its end, with its byte and forward counts, in the master's log.

### The SSH WebSocket

**`GET /api/v2/ssh/:id`** with `Upgrade: websocket` and `Authorization:
Bearer <key>` carries one SSH connection to the relay in binary frames,
end to end: the master's web listener sees only ciphertext. Before the
upgrade it answers, with a one-line `text/plain` body, 401 without a key
(a browser session is not one), 403 without `testMachines.lease`, and 404
`No test machine <id>` for a machine the key may not reach. The username
must be the machine id. The socket pings every 25 s. `mason ssh --proxy`
dials it; nothing else needs to.

### SSH through the host

A host answers the same `GET /api/v2/ssh/:id` upgrade, so `mason ssh
--target <host>` works where only the host is reachable. The host does not
check the key itself: it carries the socket to the master over its link
(an `ssh.forward` stream holding the machine, the bearer and the client's
address), where the master makes the checks its own upgrade makes and
hands the stream to the relay. The SSH session still runs end to end
between the client and the relay, so the host sees only ciphertext, and the
session's audit row reads `via` `host key:…`. Each direction is paced by
the link stream's credit, and either side closing closes the other.

Before the upgrade the host answers, with a one-line `text/plain` body,
401 without a key, and 503 `The Mason master is unreachable; retry later`
while its link is down. A refusal the master makes after the upgrade
closes the socket with code 1008 and the master's status and sentence as
the reason (`404 No test machine <id>`), which `mason ssh --proxy` prints
as `mason: <target> closed the SSH connection: <reason>`; a link that
drops mid-session closes it with 1012 and the 503's sentence. A host
waiting for its master answers 503 `This Mason host is waiting for its
master.`.

### The outbound reach and mason machine-agent

Some machines cannot be dialled: a VM on a private network, a computer
behind NAT. Their provider offers them with an outbound reach, and the
machine opens the master's onward connection itself. The first-boot script
writes `/etc/mason/reach.json` (0600: the master's origin and certificate
pin, the machine's id, and a reach token, of which the master keeps only
the SHA-256) and enables the `mason-machine-agent` systemd unit, which runs
`mason machine-agent --config /etc/mason/reach.json`; the provider puts
`mason` on the machine.

**`GET /api/v2/test-machines/:id/reach`** with `Upgrade: websocket` and
`Authorization: Bearer <reach token>` is the agent's link. The token is
compared in fixed time; a missing or wrong token, an unknown id and a
machine with an inbound reach are all 401 `The reach token is not valid for
<id>`, and a machine being or already destroyed is 410. The link carries the
bytes of the machine's local sshd in binary frames, and the master's onward
SSH connection runs over it, so the machine never listens to anyone but
`127.0.0.1`. That one connection carries every client session and stays
open between them (with an SSH keepalive every 30 s). A second link from the
same machine replaces the first, ending its sessions; destroying the
machine ends the link.

While no agent is connected, a client's SSH connection is refused, and the
relay's banner says `machine <id> is not connected`, which `mason ssh`
prints; a `ready` machine's `reason` says the same until the agent is back.
Sessions open when the link drops end with it.

`mason machine-agent --config <file> [--sshd <host:port>]` keeps the link up:
it dials the origin pinned to the certificate, connects the link to sshd
(`127.0.0.1:22` by default) once the master speaks, and dials again at
once when an accepted link that lived 5 s or more ends; a dial that fails,
or a link that ended sooner, is tried again after 1 s, doubling to 30 s. Its log (the journal, through the unit) never holds
the token. It exits 0 on `SIGTERM`.

### Mesh links through the relay

A test machine that runs a masond worker joins the cluster mesh through the
relay: pair it at `machine:<id>:<link port>` (section 8), and its mesh
links are `via: "relay"` (The cluster mesh, section 18).

- **The stream.** An engine whose peer is listed `via: "relay"` connects to
  its masond's relay socket (`<data>/mesh/relay.sock`, owner-only, or a
  socket in `/tmp/mason-control-<uid>` when that path is too long; masond
  passes it to its engine as `--mesh-relay-socket`) and writes one line,
  `{"peer": "<mesh name>", "kind": "control"}` (or `"bulk"`). That masond
  opens the link stream `mesh.relay` with the same `peer` and `kind` on its
  link to the master; on the master the same opens in process. The master
  opens the far end: into a relayed peer's machine to its mesh port
  through the SSH relay, by TCP to a direct peer's mesh address, or to its
  own engine, and pipes the bytes both ways. They are the mesh's own TLS
  1.3 between the two mesh certificates: the master and the machine's sshd
  see ciphertext only.
- **Control and bulk.** Each control link, bulk link and bulk probe opens
  its own stream. The master writes one system-log line when a stream
  opens, `mesh <kind> link <a> → <b> through the relay opened`, and one
  when it closes, `… closed after <n> s, <in> bytes in, <out> bytes out`,
  where `<a>` is the dialing member. A relayed link writes no
  `ssh_sessions` record.
- **Refusals.** A stream from a node that is not a mesh member, for an
  unknown peer, for the caller itself, or for a relayed peer whose machine
  is away or gone is aborted with the reason, and the master logs
  `mesh.relay refused: <reason>`; the engine's dialer backs off and tries
  again. A machine being destroyed, or held for a snapshot or restore,
  closes its relayed links; they link again once it is back.
- **Only those links.** A pair with no relayed end links directly and
  never reaches the master.

### The cluster.sshCertHours and sshCa settings

The `cluster` setting (`signIn.change`) gains `sshCertHours`, 24 to 720:
how long a certificate lasts. It is stored only once a write names it, and
a write that leaves it out keeps the stored value, so an older client's
grace-only write never drops it. In Settings → Cluster an administrator has
both settings in fields with Save; others read them as sentences, the
certificates' as `SSH certificates last <n> hours`.

The `sshCa` area holds the CA and the relay's host key: `publicKey` and
`hostPublicKey` read back, the private keys never. Only the master writes
it; `PUT /api/v2/settings/sshCa` is refused with `The master makes its SSH
CA`. It is in every backup like every other area.

### mason ssh, mason scp and mason ssh-config

`mason ssh <id> [--forward <local>:<remote>]… [-- <command>…]` runs the
system OpenSSH `ssh` as the machine's user, with every byte through the
target's relay: its `ProxyCommand` is `mason ssh --proxy`. Before it runs,
it makes sure it holds a certificate: `~/.mason/ssh/id_ed25519` is made once
(0600), and a certificate is traded for it with the API key the command
resolves (`--key-file`, else the target's stored key) and kept in
`~/.mason/ssh/certs/<target>/<key tag>/<id>-cert.pub`, where the key tag is
the first 16 hex digits of the key's SHA-256. A certificate belongs to the
key that bought it: another `--key-file` trades for itself, and a
certificate is traded again when less than an hour of it is left. The
relay's host key is pinned in `~/.mason/ssh/known_hosts` as
`mason-relay-<target>` (an origin given with `--url` is named
`url-<host>-<port>`). Every path handed to OpenSSH is absolute, built from
the home directory mason runs with, so `$HOME` set elsewhere still finds
the store. It exits with ssh's status. `--forward` forwards a local port to
the machine's `127.0.0.1:<remote>` (with no command, nothing else runs).

```sh
mason ssh tm-abcdefghij -- uname -sr
mason ssh --forward 8080:8080 tm-abcdefghij
```

`mason scp <src> <dst>` runs `scp` with the same options; one side is
`<id>:<path>`.

`mason ssh --proxy <id>` copies stdin and stdout to the pinned WebSocket
`/api/v2/ssh/<id>` and writes nothing else to stdout; a refused upgrade is
one line on stderr, `mason: <target> refused the SSH connection: <status>
<body>`, and exit 1. `mason ssh --ensure-cert <id>` prints the
certificate's path, or why it has none on stderr, and always exits 0. Only
`mason` is needed for these two; `mason ssh` and `mason scp` need OpenSSH 8
or later.

`mason ssh-config [--target t] [--key-file f]` prints a block to `Include`
in `~/.ssh/config`, so `ssh`, `scp`, `rsync -e ssh` and anything else that
runs OpenSSH reach `tm-*` machines through the relay:

```
Match host tm-* exec "/usr/local/bin/mason ssh --ensure-cert --target prod --key-tag 5bc78443d3a23f9e %n"
  User %n
  ProxyCommand /usr/local/bin/mason ssh --proxy --target prod --key-tag 5bc78443d3a23f9e %n
  IdentityFile /home/me/.mason/ssh/id_ed25519
  CertificateFile /home/me/.mason/ssh/certs/prod/5bc78443d3a23f9e/%n-cert.pub
  IdentitiesOnly yes
  UserKnownHostsFile /home/me/.mason/ssh/known_hosts
  HostKeyAlias mason-relay-prod
```

The block names the key it was printed for: if the target's stored key
changes, `--ensure-cert` and `--proxy` say `mason: the key for <t> changed
since mason ssh-config printed this block; print it again`, and the block
connects as no other key. `User %n` takes `%` tokens only from OpenSSH
10.2. With an older `ssh` (Ubuntu 24.04 has 9.6) the block leaves `User`
out and starts with `# OpenSSH before 10.2: name the user, ssh <id>@<id>`,
which stderr says too: there, write `ssh <id>@<id>` and `scp <file>
<id>@<id>:<path>`. `mason ssh` and `mason scp` work with both.

A Node `ssh2` client reaches a machine the same way: run `mason ssh
--ensure-cert` for the certificate, spawn `mason ssh --proxy` as the
socket, and authenticate with the store's key offering that certificate.

## 21. Address pairs

An address pair is a DNS name and an address that go together: a
DigitalOcean reserved IP that already has an A record in one of the same
account's domains, or one of a Proxmox VM host's public addresses (section
9, Public addresses) that an A record in one of a DigitalOcean account's
domains points at (a host pair). The master keeps a pool of them for test
machines. Pairs are imported from DigitalOcean, never typed in, and Mason
never creates, changes or deletes a reserved IP. The master answers these
routes; a host forwards them to its master as it forwards the rest of
`/api/v2`.

### The pool and its states

**`GET /api/v2/addresses`** (`testMachines.lease`) lists the pool by name;
`?available=1` lists only the `free` pairs, and `?label=<label>` only the
pairs carrying that label (the two combine). A label that is not one (see
Labels) is 400 `label is an address pair label`.

```sh
curl -sS -H "Authorization: Bearer $KEY" "$MASON/api/v2/addresses"
```

```ts
import type { AddressPairs } from "@mason/api";

export const answer: AddressPairs = {
  pairs: [
    {
      name: "pair-1.example.com",
      ip: "203.0.113.10",
      account: "do-test",
      region: "nyc3",
      state: "assigned",
      machine: "tm-abcdefghij",
      assignedAt: 1796032800000,
    },
    {
      name: "pair-2.example.com",
      ip: "203.0.113.11",
      account: "do-test",
      region: "sfo3",
      state: "free",
      labels: ["slice-a"],
    },
  ],
};
```

A pair's `labels` are its own (see Labels), absent when it has none. A
host pair also has `host`, the node's `fingerprint` and current `name`;
its `account` is the DigitalOcean account whose domain holds the A record,
and its `region` the node's, `local-<node>`.

```ts
import type { AddressPair } from "@mason/api";

export const hostPair: AddressPair = {
  name: "sample1.example-ip.test",
  ip: "198.51.100.136",
  account: "ts-test",
  region: "local-vmh4",
  host: { fingerprint: "3f2a9c1d", name: "vmh4" },
  state: "free",
};
```

A pair's `state` is one of:

- `free`: in the pool and on no droplet;
- `pending`: held for a machine still being made, or a claim in progress;
- `assigned`: on a Mason test machine, named in `machine` (every caller with
  `testMachines.lease` sees which machine holds a pair) since `assignedAt`;
- `outside`: DigitalOcean has the reserved IP on a droplet that is not a
  Mason test machine; Mason never claims or unassigns it;
- `invalid`: the reserved IP is gone, or the name's A record could not be
  put back; `reason` says which. `invalid` wins over the other states.

A host pair's state also follows the lease of its address: while a
machine leases it, the pair is `assigned` to that machine, from its create
until its VM is gone. A test machine is named in `machine`; a `publicIp`
pool machine, whose ID is no test machine's, is named in `poolMachine` as
`<pool> · <id>`, as the host listing names it, and `machine` is absent. It
stays `assigned` even after the machine's teardown has started (a
request that names it then is 422 `Address pair <name> is assigned`); it is
`outside` while a VM holds the address with no lease; and it is `invalid`
(`<ip> is no longer a public address of <node>`) while the address is not
one of its node's, or the node has been removed. A node that reports no
VM-host facts for a moment (its worker restarting) leaves its pairs as
they are. A pair no lease or VM holds is also `invalid`, with the node's
`wan.refusal` (`<bridge> no longer holds <node>'s default route`, or the
datacenter firewall's sentence) while the node gives out no address. When
the address is back on its node, or the route and the firewall are back,
the pair returns to the state its claim and lease give.

The master corrects these states from DigitalOcean at start and on the
reaper's tick (see Reconciliation and the DNS fix).

### Candidates

**`GET /api/v2/addresses/candidates[?account=<id>]`**
(`testMachines.manage`) reads the account's reserved IPs, domains and A
records from DigitalOcean now. `account` may be left out when the master
has one DigitalOcean account; with more it is 400 `Name the account: <ids>`,
and an unknown account, a NoMac one or one with no key is 404 `No
DigitalOcean account named <id>`. A candidate is an A record whose address
is one of the account's reserved IPs. A name with more than one A record
cannot join the pool and is listed in `skipped`; an IP with several names
lists each, and only one of them can join. An A record whose address is
one of a VM host's public addresses, as the host last reported them, is a
candidate too, with `host` and the host's region. `held` says who has the
address now: nobody (`free`), a Mason test machine (`mason`: its droplet,
or a lease of the host's address), or something outside Mason (`outside`: a
droplet, or a VM that holds the host's address with no lease). A
DigitalOcean error is 502 with its sentence.

```ts
import type { AddressCandidates } from "@mason/api";

export const candidates: AddressCandidates = {
  account: "do-test",
  candidates: [
    {
      name: "pair-1.example.com",
      ip: "203.0.113.10",
      region: "nyc3",
      domain: "example.com",
      inPool: false,
      held: "free",
    },
  ],
  skipped: [
    { name: "twice.example.com", reason: "twice.example.com has 2 A records" },
  ],
};
```

### Import and removal

**`POST /api/v2/addresses`** (`testMachines.manage`) with `{account?,
names: [...]}` adds the named candidates, all or none, and answers 201 with
the listing. Each name is read again from DigitalOcean: one that is not a
candidate now is 422 `<name> is not an A record of a reserved IP or of a
Proxmox host's public address in <account>`; a name already in the pool is 409 `<name> is already in the
pool`, and an IP already there under another name is 409 `<ip> is already
in the pool as <other>`. Each name imported is one `addressPair.import`
audit row, and the pool is backed up within the debounce like every
settings edit. The account's token must be able to read its reserved IPs
and domains, and to update and create records in the pair's domain: the
master puts a pair's A record back when it drifts.

```ts
import type { AddressImportRequest } from "@mason/api";

export const body: AddressImportRequest = {
  account: "do-test",
  names: ["pair-1.example.com"],
};
```

**`DELETE /api/v2/addresses/:name`** (`testMachines.manage`) takes a pair
out of the pool and answers `{ "removed": "<name>" }`; DigitalOcean is not
asked. A pair a machine holds (`pending` or `assigned`) is 409 `Release
<name> from <machine> first`; an unknown name is 404 `No address pair
<name>`. Each removal is one `addressPair.remove` audit row.

A cloud account whose pool has pairs cannot be removed: the refusal names
them, `Account <id> is used by address pair <name>; change or remove it
first`.

### Labels

**`PUT /api/v2/addresses/:name/labels`** (`testMachines.manage`, checked
before the body is read) with `{labels: [...]}` replaces a pair's labels and
answers the pair as the listing does; `{labels: []}` clears them. A pair
takes labels in any state. Up to 10, each 1 to 60 lower-case letters,
digits, `:`, `-` or `_`, starting with a letter or digit; a label given
twice is kept once. A bad body is 400 `A labels request is {labels}, a
list`, more than 10 is 400 `An address pair has at most 10 labels`, a bad
label 400 `The label <label> is 1 to 60 lower-case letters, …`, and an
unknown pair 404 `No address pair <name>`. Each change is one
`addressPair.labels` audit row, and the pool is backed up within the
debounce. An imported pair has no labels; reconciliation and the DNS fix
keep them. A machine asks for a free pair carrying a label with
`addressPairLabel` (A machine made with a pair).

```sh
curl -sS -X PUT -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"labels":["slice-a","ci"]}' "$MASON/api/v2/addresses/pair-1.example.com/labels"
```

```ts
import type { AddressLabelsRequest, AddressPair } from "@mason/api";

export const body: AddressLabelsRequest = { labels: ["slice-a", "ci"] };

export const answer: AddressPair = {
  name: "pair-1.example.com",
  ip: "203.0.113.10",
  account: "do-test",
  region: "nyc3",
  state: "free",
  labels: ["slice-a", "ci"],
};
```

### The addressPairs setting

The pool is the `addressPairs` settings area, `{pairs: [{name, ip, account,
region, domain, label, recordId, addedAt, addedBy, labels?}]}` (`label` is
the A record's relative name; `labels` the pair's own), so it is in every
backup. Only the address routes change it: `PUT
/api/v2/settings/addressPairs` is refused with 403 `Address pairs are
changed with mason address`. Where each pair is lives in the
`address_assignments` table (half-hourly state in the backup); DigitalOcean is
always read again for it.

### Capabilities: publicIp and addressPair

`publicIp` and `addressPair` are separate flags. `publicIp` means the
machine is reachable from the internet at its own address: every
DigitalOcean region has it, and a Proxmox node with public addresses
(section 20). `addressPair` means the machine can be given a
pool pair: a DigitalOcean account's offer has it only in a region where the
pool holds a pair of that account that is not `invalid` (free, held or
outside), and a VM host's only while the pool holds a host pair of it that
is not `invalid`. An account with no pool pair offers `publicIp` without
`addressPair`, and the fixture provider's flags are its file's. `GET
/api/v2/test-machines/platforms` and `mason machine platforms` show the
flags so narrowed, and resolution reads them: `addressPair` with no such
region is 422 `No region offers addressPair for <os> <version>`.

### A machine made with a pair

`POST /api/v2/test-machines` with `addressPair: true` resolves only to an
account and region with a `free` pair (422 `No free address pair in a
region that offers <os> <version>` when there is none), and
`addressPairName` names the pair, which pins its account and region and
implies `addressPair` (`addressPair: false` with a name is 400
`addressPairName needs addressPair`; an unknown name is 422 `No address pair
<name>`, and one that is not free 422 `Address pair <name> is <state>`,
followed by `: <reason>` for an `invalid` one).
With `region`, a named pair must be in it: one in another region is 422
`Address pair <name> is in <pair region>, not <region>`. Without a name,
`region` and `addressPair` together resolve only to that region, and only
when it has a free pair.
`addressPairLabel` asks for a free pair carrying that label (see Labels),
and implies `addressPair` (`addressPair: false` with it is 400
`addressPairLabel needs addressPair`; with `addressPairName` it is 400
`addressPairName and addressPairLabel cannot both be given`). Resolution
then counts only accounts and regions with a free pair carrying the label,
and the machine holds the first such pair by name in its region: none is 422
`No free address pair labelled <label> in a region that offers <os>
<version>`. The claim route takes a name only.
The pair is held (`pending`) in the machine's own transaction, so a request
that finds none free writes nothing and never asks the provider for a
droplet. Once the droplet's address is known, before the first SSH attempt
and the init script, the master reads the reserved IP from DigitalOcean,
assigns it to the droplet and records the claim. A call that fails for now
(a 429, a 5xx, no answer, an assign that takes longer than 90 s) is tried
again with the waits a create's retries have (section 20), while the next
try starts within 15 minutes of the provider's answer to the create; each is
in the master's log, and the `stuck:` reap leaves the machine for up to 10
minutes of a try that runs. An assign that took although its answer was lost
is not posted again: the master waits until DigitalOcean shows it done. An IP
DigitalOcean has on another droplet, any other provider error, or one past
those 15 minutes destroys the machine as `create-failed: <the sentence>`, followed by
` (after <n> attempts)` when more than one ran. When an unready droplet is
replaced (section 20), the master first unassigns the reserved IP from the old
droplet and puts the claim back to `pending` with no droplet (one
`addressPair.detach` audit row, target `<name> <machine>`, by `master
replace`; half-hourly state, not a settings edit); once the new droplet's
address is known, before its first SSH attempt, the IP is assigned to it as
above. A detach that fails for now is tried again for up to 15 minutes, as
section 20 says; any other failure, or one past them, destroys the machine
`unready: <the sentence>`.
The init script then runs with the pair in its environment:

```sh
env MASON_ADDRESS_NAME='pair-1.example.com' MASON_ADDRESS_IP='203.0.113.10' bash -l -c '/root/.mason-init'
```

A machine without a pair runs `bash -l -c '/root/.mason-init'` as before.
The SSH relay keeps dialling the droplet's own address; the reserved IP
does not change it.

**A host pair** resolves to its own node only, at $0. Its address is leased in the
machine's create transaction beside the `pending` claim (a refusal writes
neither), and goes into the VM's network as it is made, so there is no
assign step: once the VM is up, the claim is `assigned` with no provider
call. A replacement puts its claim back to `pending` with no provider call,
and the address goes into the new VM through the same lease. The init
script gets `MASON_ADDRESS_NAME`, `MASON_ADDRESS_IP` and
`MASON_PUBLIC_IP`, the last two the same address. Its destroy closes the
claim without asking DigitalOcean, and the lease is released once the VM
is gone; the next request for the name then gets the same address on a new
VM.

```ts
import type { TestMachineRequest } from "@mason/api";

export const request: TestMachineRequest = {
  platform: { os: "ubuntu", version: ">=24.04 <26", lts: true },
  ttlMinutes: 30,
  purpose: "dns e2e",
  addressPair: true,
  addressPairName: "pair-1.example.com",
};
```

While a machine holds a pair, every answer for it carries the pair:

```ts
import type { TestMachine } from "@mason/api";

export const paired: TestMachine = {
  id: "tm-abcdefghij",
  platform: { os: "ubuntu", version: "24.04", arch: "x64" },
  cores: 1,
  memoryGb: 1,
  diskGb: 25,
  priceHourly: 0.00893,
  region: "nyc3",
  size: "s-1vcpu-1gb",
  cpuClass: "regular",
  provider: "digitalocean do-test",
  capabilities: { publicIp: true, addressPair: true, snapshot: true },
  addressPair: { name: "pair-1.example.com", ip: "203.0.113.10" },
  state: "ready",
  purpose: "dns e2e",
  labels: [],
  owner: "key:3f2a9c1d",
  createdAt: 1796032800000,
  readyAt: 1796032900000,
  expiresAt: 1796034600000,
};
```

### Claim and release

**`POST /api/v2/test-machines/:id/address`** (`testMachines.lease`, on a
machine the caller may reach: its owner, or a `testMachines.manage`
holder; anyone else is 404 `No test machine <id>`) with `{name?}` assigns a
pair to a live machine and answers 200 with it. Without a name it takes the
first `free` pair, by name, in the machine's account and region. Refusals:

- 409 `Machine <id> is <state>`: the machine is not `initializing`, `ready`
  or `init-failed`;
- 409 `Machine <id> cannot take an address pair`: it is not a DigitalOcean
  machine whose account and region have pool pairs;
- 409 `Machine <id> already has <name>`;
- 404 `No address pair <name>`; 409 `Address pair <name> belongs to account
  <a>; machine <id> to <b>`, `Address pair <name> is in <region>; machine
  <id> is in <region>`, or `Address pair <name> is <state>`;
- 409 `No free address pair in <region>`;
- 409 `Address pair <name> is assigned outside Mason`: DigitalOcean has the
  reserved IP on another droplet; the pair is marked `outside`;
- 409 `Machine <id> is on a VM host: its address is set when it is made`:
  a VM host machine's address, with or without a pair, is fixed for its
  life (the same refusal for the release below);
- 502 with DigitalOcean's sentence when the assign fails.

```ts
import type { AddressClaim, AddressClaimRequest } from "@mason/api";

export const claim: AddressClaimRequest = { name: "pair-1.example.com" };

export const claimed: AddressClaim = {
  name: "pair-1.example.com",
  ip: "203.0.113.10",
  region: "nyc3",
  machine: "tm-abcdefghij",
  assignedAt: 1796032800000,
};
```

**`DELETE /api/v2/test-machines/:id/address`** (the same permission and
access) unassigns the reserved IP and answers `{ "released": "<name>" }`, also
while the create is still trying to assign it; a machine with no pair is 404
`Machine <id> has no address pair`.

```ts
import type { AddressReleased } from "@mason/api";

export const released: AddressReleased = { released: "pair-1.example.com" };
```

Every destroy releases the machine's pair, without holding the teardown
up: the master unassigns the IP (DigitalOcean also drops it with the
droplet) and closes the claim with the reason's word: `ttl`, `stuck`,
`create-failed`, `host-key-mismatch`, or `destroy` for anything else. Every
step that changes where one pair is assigned (a claim, the assign at
create, a replacement's detach, a release, a destroy's release) runs one at a time under that
pair's lock, so a claim of a pair whose release is still unassigning it
waits for it. Each claim, release and detach is one `addressPair.claim`,
`addressPair.release` or `addressPair.detach` audit row (target `<name>
<machine>`), half-hourly state rather than a settings edit. An `unready:`
destroy releases with `destroy`.

### Reconciliation and the DNS fix

DigitalOcean is the truth about where a reserved IP is. The master reads
each account's reserved IPs once at start, before the address routes
answer, and then on the reaper's tick at most once a minute, and corrects
its records pair by pair, each under the pair's lock. A pair whose lock is
held by a claim, release or destroy in flight is skipped that pass. When the
account's listing and the records disagree, the master reads that one IP
again and acts on that answer, so a claim or release that finished after the
listing is never undone:

- a claim whose IP DigitalOcean shows on no droplet, on another droplet, or
  not at all is released (`outside`, audit `addressPair.release` by `master
  reconcile`);
- a claim the master stopped in the middle of (a `pending` row of a machine
  that is `initializing`, `ready` or `init-failed`) becomes `assigned` when
  the IP is on that machine's droplet (audit `addressPair.claim` by `master
  reconcile`), and is closed otherwise; a `pending` row of a machine still
  being made is left to its create;
- an IP on the droplet of a live Mason machine that holds no pair is
  recorded as that machine's claim (`via` `reconcile`); one on a machine
  that already holds a pair is left there and the pair marked `outside`;
- an IP on the droplet of a machine being torn down is left as it is:
  DigitalOcean drops it with the droplet;
- an IP on a droplet that is no Mason machine is `outside`, never claimed
  or unassigned, until a pass finds it unassigned again;
- a reserved IP DigitalOcean no longer has is `invalid` (`the reserved IP
  <ip> is gone`) until a pass finds it again.

A host pair is never looked up among reserved IPs: its state comes from
its node's stored facts and the leases (The pool and its states, above).
A failing listing is logged once and the states stand until a read works.
On the same tick, a claim whose machine is destroyed or gone (a release a
restart missed) is closed as `missed`, unassigning the IP only when
DigitalOcean still has it on that droplet.

At start and then every ten minutes the master also checks each pool
pair's A records: exactly one, holding the pair's IP. A record holding
another address is updated back; a deleted one is made again with the
pair's label (its new id stored in the pool); each fix is one
`addressPair.dnsFix` audit row by `master reconcile`. This is the only DNS
record Mason writes, so the account's token must be able to update and
create records in the pair's domain. Several A records for the name are
`invalid` (`<name> has <n> A records`), and a fix DigitalOcean refuses (no
access, the zone gone) is `invalid` (`<name> could not be put back: <the
sentence>`), until a check finds the record right again. A host pair's
record is put back only while its address is still one of its node's, and
without reading the account's reserved IPs.

### Spend

A reserved IP on no droplet costs $5 a month, billed by the hour (672
hours a month) up to $5; one on any droplet, or one that no longer exists,
costs nothing. A host pair costs nothing and is left out of the spend, its
listing and the budget's `addressPairs`. **`GET /api/v2/addresses/spend[?month=YYYY-MM]`**
(`testMachines.lease`; this month by default, UTC; another month name is
400 `month is YYYY-MM`) answers each pool pair's hours from when it joined
the pool, by where it was, and what its unassigned hours cost:

```ts
import type { AddressSpend } from "@mason/api";

export const spend: AddressSpend = {
  month: "2026-10",
  pairs: [
    {
      name: "pair-1.example.com",
      ip: "203.0.113.10",
      account: "do-test",
      unassignedHours: 504,
      assignedHours: 240,
      outsideHours: 0,
      goneHours: 0,
      dollars: 3.75,
    },
  ],
  total: 3.75,
};
```

The pool is not counted against `cloud.monthlyBudget`: it never makes a
pool or a test machine wait for the budget. `GET /api/v2/cloud/budget`
reports this month's pool dollars beside the budget, as `addressPairs`,
outside `spent`:

```ts
import type { CloudBudget } from "@mason/api";

export const budget: CloudBudget = {
  monthly: 200,
  spent: 12.5,
  testMachines: 4.25,
  addressPairs: 3.75,
};
```

### mason address

```
mason address list [--available] [--label <label>] [--json]
mason address candidates [--account <id>] [--json]
mason address import <name>... [--account <id>] [--json]
mason address label <name> [<label>...] [--json]
mason address remove <name>
mason address spend [--month YYYY-MM] [--json]
mason machine create <os>@<range> --ttl <duration> [--address-pair] [--address-pair-name <name>] [--address-pair-label <label>] …
mason machine address claim <id> [<name>] [--json]
mason machine address release <id>
```

Each runs over HTTPS against `--target` (or `--url` with `--key-file`); a
control socket is refused. `list` prints `NAME IP ACCOUNT REGION HOST STATE
MACHINE LABELS REASON` (`--label` sends `label`; `HOST` is a host pair's
node, or `-`; `MACHINE` is `machine`, else `poolMachine`, or `-`; `LABELS`
is the pair's
labels joined by commas, or `-`), `label` sends the labels given (none
clears them) and prints `<name> is labelled <labels>` or `<name> has no
labels`, `candidates` prints `NAME IP REGION HOST DOMAIN IN POOL HELD`
and a `Skipped <name>: <reason>` line for each skipped name, `import`
prints `Added <name> (<ip>, <region>)` for each name, `remove` prints
`Removed <name>`, and `spend` prints `NAME IP ACCOUNT UNASSIGNED ASSIGNED
OUTSIDE GONE DOLLARS` and a `Total for <month>: $<total>` line, or `No
DigitalOcean address pairs in <month>` when it has none (host pairs cost
nothing and are never listed). `mason machine create --address-pair-name <name>` sends
`addressPair` and `addressPairName`, and `--address-pair-label <label>`
`addressPair` and `addressPairLabel` (the two flags cannot both be given); `mason machine address claim` prints
`Assigned <name> (<ip>) to <id>` and `release` prints `Released <name> from
<id>`. `mason machine list` shows each machine's `FLAGS` (its capability
words, joined by commas, or `-`) and `ADDRESS` (its pair, or `-`), and
`mason machine show` an `address: <name> (<ip>)` line after
`capabilities`. `--json` prints the answer as it is. A refusal exits 1
with `HTTP <status>: <error>`.

## 22. Snapshots of test machines

A test machine whose record carries the `snapshot` capability, made in a
DigitalOcean cloud account that has a key, can be snapshotted. DigitalOcean's
catalog offers `snapshot` in every region. A fixture-provider machine never
can, whatever its fixture entry says: the provider decides, and its answer is
409 `Test machine <id>'s provider takes no snapshots`.

Snapshots belong to the Mason instance, not to the key that took them. Any
caller with `testMachines.lease` lists, shows, uses and deletes every snapshot;
`creator` is kept for display only, and each audit row names its caller.
Taking a snapshot of a machine needs that machine: its owner, or a
`testMachines.manage` holder (as `GET /api/v2/test-machines/:id`). A
snapshot outlives its machine: destroying a machine leaves its snapshots.

### Taking a snapshot

**`POST /api/v2/test-machines/:id/snapshots`** (`testMachines.lease`)
takes `{name?, ttlHours?, mode?}` and answers 202 with the snapshot,
`creating`. The permission is checked before the body is read; a machine
the caller may not reach is 404 `No test machine <id>`, as an unknown id is.

```sh
curl -sS -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"before-upgrade","ttlHours":48,"mode":"stop"}' \
  "$MASON/api/v2/test-machines/tm-abcdefghij/snapshots"
```

```ts
import type { TestSnapshotRequest } from "@mason/api";

export const request: TestSnapshotRequest = {
  name: "before-upgrade",
  ttlHours: 48,
  mode: "stop",
};
```

- **`name`** is 1 to 60 characters of `a-z`, `0-9`, `.`, `_` and `-`,
  starting with a letter or digit and not with `ts-`; otherwise 400
  `Snapshot name <n> is invalid`. Names are unique among snapshots that are
  `creating` or `available`: a taken name is 409 `Snapshot name <n> is taken
  by ts-…`. A `failed`, `deleting` or `deleted` snapshot holds no name. The
  default name is `<machine id>-<UTC YYYYMMDDHHmm>`, with `-2`, `-3`, …
  appended while that is taken.
- **`ttlHours`** is 1 to 720. Without it the snapshot follows
  `testMachines.snapshotTtlHours` (default 168), read at each use. Taking a
  snapshot sets its `expiresAt` to now plus its TTL; later uses of it renew
  that, so the TTL measures the time since its last use.
- **`mode`** is `live` (the default) or `stop`. Both first run `sync` as
  root on the machine (a `sync` that fails, or runs past 60 seconds, is
  logged and the snapshot goes on). `live` snapshots the running droplet:
  the machine stays `ready` and its SSH sessions stay open. `stop` holds the
  machine `snapshotting` (its sessions end, and no new one is admitted),
  shuts it down gracefully (DigitalOcean's `shutdown`), snapshots it,
  powers it on, and puts it back in the state it was in (`ready` or
  `init-failed`) once SSH answers; if SSH does not answer within 15
  minutes the machine becomes `init-failed`, `The stop snapshot <ts-id>
  left the machine unreachable`. A shutdown that fails, or is not done
  within 2 minutes, is logged and replaced by a power-off (a power cut);
  while DigitalOcean still runs that shutdown it refuses the power-off,
  which is asked again every 5 seconds for up to an hour, and is dropped
  if the shutdown completes meanwhile. The snapshot's own state depends
  on its action alone.
- **A machine on a VM host** (section 9) is copied stopped: `live` is 422
  `Test machine <id> is a VM, which is copied stopped: ask for mode stop`.
  `stop` empties a Linux VM's `/etc/machine-id` (a failure refuses the
  snapshot), shuts the VM down, copies it on its host (a Tart clone, or a
  Proxmox full clone made a template) and starts it again. A restore or a
  machine made from the snapshot boots with a machine ID of its own. Its
  snapshots cost nothing, skip the budget check and count toward no spend.
  An action cut off by a master restart is lost: waiting on it fails with
  `… cut off by a master restart`, and one whose action was not saved yet
  fails with `The master restarted before the action was sent`.
- **Consistency.** A `live` snapshot is crash-consistent: it holds what had
  reached the disk when DigitalOcean took it, as after a power cut;
  `sync` first narrows what is lost, but anything written after it, and
  whatever the running services hold in memory, may be missing or
  half-written. A `stop` snapshot whose shutdown completed is consistent:
  the services stopped and the disks were flushed and unmounted before the
  image was taken. One that fell back to a power-off is crash-consistent,
  like `live`.
- **Refusals**, in this order: the provider (409, above); the budget, when
  this month's cloud spend is at or over `cloud.monthlyBudget` (409 `The
  monthly cloud budget of $<n> is spent. …`, section 12) or cannot be read
  (503 `The monthly cloud budget cannot be checked: <why>`); a machine busy with another
  snapshot or a restore (409 `Test machine <id> is busy: snapshot ts-… is
  being taken`); a machine that is not `ready` or `init-failed` (409 `Test
  machine <id> is <state>`); a taken name (409). Any other body field is 400.

DigitalOcean runs a snapshot as a droplet action. Mason saves the action's
id as soon as it is posted, so a master that restarts resumes waiting for
it: the snapshot ends `available` or `failed` as it would have without the
restart, never `failed` for the restart itself. An action Mason posted but
had not saved is found in the droplet's action list. Only a snapshot whose
action was never posted fails, `The master restarted before the action was
sent`, and its machine, if a `stop` snapshot held it, is powered on and put
back. A snapshot not complete an hour after its action started is `failed`.
A poll of the action that DigitalOcean rate-limits or fails (a 429, a 5xx,
no answer) is missed, not the end of the wait: the action runs on, and the
next poll 5 seconds later reads it. Restores wait the same way.

### The snapshot answer

Every route answers a snapshot as `TestSnapshot`: never a provider id, an
action id or a key.

```ts
import type { TestSnapshot } from "@mason/api";

export const snapshot: TestSnapshot = {
  id: "ts-abcdefghij",
  name: "before-upgrade",
  machine: "tm-abcdefghij",
  platform: { os: "ubuntu", version: "24.04", arch: "x64" },
  provider: "digitalocean do-test",
  region: "nyc3",
  regions: ["nyc3"],
  size: "s-2vcpu-4gb",
  cpuClass: "regular",
  sizeGb: 2.31,
  minDiskGb: 80,
  mode: "stop",
  priorState: "ready",
  ttlHours: 48,
  state: "available",
  creator: "key:4aff6171ef1ce866d8b45d2421a36880",
  createdAt: 1796029800000,
  completedAt: 1796029980000,
  expiresAt: 1796202600000,
};
```

`state` is `creating`, `available`, `failed` (with `reason`), `deleting` or
`deleted` (with `deletedVia`: `request` for a `DELETE`, `ttl` for the
reaper). `regions`, `sizeGb` and
`minDiskGb` come with `available`; `priorState` is a `stop` snapshot's
machine state before the hold; `ttlHours` is the TTL in force. `size` is
the machine's size slug and `cpuClass` its CPU class (section 20, Platforms
and resolution); a machine made from the snapshot (`fromSnapshot`) resolves
its own size, and takes `cpuClass` like any create.
`regions` grows as the snapshot is copied to other regions; `transfers`
lists those copies, newest first, and is absent until one is asked for:

```ts
import type { TestSnapshotTransfer } from "@mason/api";

export const transfers: TestSnapshotTransfer[] = [
  {
    region: "sfo3",
    state: "done",
    startedAt: 1796031000000,
    endedAt: 1796031240000,
  },
];
```

### Reading and deleting

- **`GET /api/v2/snapshots`** (`testMachines.lease`) lists every snapshot
  that is not `deleted`, whoever took it, newest first. `?machine=<id>`
  narrows it to one machine and `?deleted=1` includes deleted ones; any
  other query field is ignored.
- **`GET /api/v2/snapshots/:id`** reads a snapshot by id (any state), or the
  live (`creating` or `available`) one with that name. A name that only
  `failed`, `deleting` or `deleted` snapshots carry is 404 `No snapshot <s>`:
  read those by id.
- **`DELETE /api/v2/snapshots/:id`** (id or live name) answers 202 with the
  snapshot `deleting`, then deletes it at DigitalOcean and makes it
  `deleted`; its name is free at once. A `failed` snapshot with no disk is
  `deleted` at once. A `creating` snapshot is 409 `Snapshot <id> is
  creating`, one in use 409 `Snapshot <id> is in use by <machine>`, and one
  being copied to another region 409 `Snapshot <id> is being copied to
  <region>`. A provider failure leaves it `deleting`; deleting it again
  retries.

A key without `testMachines.lease` is 403 on every snapshot route before
any id or body is read. Each snapshot taken and deleted writes an audit row,
`testSnapshot.create` or `testSnapshot.delete`, with the snapshot as target
and the caller's label as `via`; neither is a settings edit.

### Restoring a machine in place

**`POST /api/v2/test-machines/:id/restore`** (`testMachines.lease`) takes
`{snapshot}`, an id or the name of an available snapshot, and puts the
machine back on that snapshot's disk. Any snapshot of the same machine may
be used, whoever took it, by any caller who may reach the machine (its
owner, or a `testMachines.manage` holder). It answers 202 with the machine,
`restoring`, and its `restore` `running`.

```sh
curl -sS -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"snapshot":"before-upgrade"}' \
  "$MASON/api/v2/test-machines/tm-abcdefghij/restore"
```

```ts
import type { TestRestoreRequest } from "@mason/api";

export const request: TestRestoreRequest = { snapshot: "before-upgrade" };
```

The machine keeps its id, its public address, any address pair assigned to
it and its expiry. While it is `restoring` its SSH sessions end and no new
one is admitted. DigitalOcean restores the droplet; Mason powers it on if
it is off and, once SSH answers against the machine's own host key (the
disk is its own), puts it back in the state it was in (`ready`, or
`init-failed` with its old reason). If SSH does not answer within 15
minutes the machine becomes `init-failed`, `Restore from <ts-id> left the
machine unreachable`, and stays so until its TTL or its pool's hours end.
While Mason cannot read it, it does not count as idle. A failed restore action
also puts the machine back, so the machine's `state` alone cannot tell a
failed restore from a done one. Every machine answer therefore carries its
latest restore:

```ts
import type { TestMachineRestore } from "@mason/api";

export const restore: TestMachineRestore = {
  id: 1,
  snapshot: "ts-abcdefghij",
  state: "done",
  startedAt: 1796030400000,
  endedAt: 1796030520000,
};
```

`state` is `running`, `done` or `failed` (with `reason`: the provider's
sentence, `Restore from <ts-id> left the machine unreachable`, or `The
machine was destroyed during the restore`). `done` means the action
completed and the machine answered SSH and is back in its prior state. A
caller waits until the machine is out of `restoring` and `restore.state` is
not `running`. A machine never restored has no `restore`.

- **Refusals:** the provider takes no snapshots (409); an unknown snapshot,
  or a name no available or creating snapshot has (404 `No snapshot <s>`);
  a machine busy with a snapshot or another restore (409 `Test machine <id>
  is busy: …`); a machine that is not `ready` or `init-failed` (409); a
  snapshot that is not `available` (409 `Snapshot <id> is <state>`); a
  snapshot of another machine (422 `Snapshot <id> is of test machine
  <other>, not <id>`). A restore costs nothing: the budget is not checked.
- **Use.** An accepted restore sets the snapshot's `expiresAt` to now plus
  its TTL; a refused one does not. While it runs, the snapshot is in use (409
  to delete) and the machine is busy (409 to snapshot).
- **A master restart.** The restore's DigitalOcean action id is saved as
  soon as it is posted; a restarted master resumes waiting for it (or finds
  it in the droplet's action list) and finishes the restore as it would have.
  A restore whose action was never posted fails, `The master restarted
  before the action was sent`, and the machine is put back.
- **Audit.** Each accepted restore writes `testMachine.restore`, with the
  machine as target and the caller's label as `via`.

### Making a machine from a snapshot

**`POST /api/v2/test-machines`** with `fromSnapshot` (an id, or the name of
an available snapshot) makes a new test machine on that snapshot's disk.
Any caller with `testMachines.lease` may use any snapshot, whoever took it.
`platform` may then be left out: the machine's platform is the snapshot's.
Given, its `os` and `arch` must be the snapshot's and its range must hold
the snapshot's version, else 422 `Snapshot <id> is ubuntu 24.04 x64, which
does not satisfy debian@>=12`. `region`, given, must be one of the
snapshot's `regions`, else 422 `Snapshot <id> is in nyc3, sfo3, not ams3;
copy it there with mason snapshot transfer`; the machine is then made in
that region. The other fields keep their rules.

```sh
curl -sS -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"fromSnapshot":"before-upgrade","ttlMinutes":60,"purpose":"bisect"}' \
  "$MASON/api/v2/test-machines"
```

```ts
import type { TestMachineRequest } from "@mason/api";

export const request: TestMachineRequest = {
  fromSnapshot: "before-upgrade",
  ttlMinutes: 60,
  purpose: "bisect",
};
```

- **Resolution.** The machine is made in a tester pool of the snapshot's
  cloud account or VM host, in one of the snapshot's regions that its
  catalog offers now (the request's `region`, when it gives one), with the request's minimums and
  flags and a disk at least the snapshot's minimum (`minDiskGb`). It does
  not need the platform's base image to be in the catalog any more; `lts`
  holds for an LTS snapshot only. No tester pool in those regions is 422
  `No tester pool of <a> is in a region of snapshot <id>: <regions>`; no size or capability that fits is the
  usual 422 sentence. The account without a key is 409 `Snapshot <id>'s
  cloud account <a> has no key`, and one with no pool labelled `tester` 409
  `Snapshot <id>'s cloud account <a> has no tester pool`. A snapshot stays
  in its account, so while that account's pools that fit are full the
  create is 503 `pools-full`, whatever room another account's have.
- **Refusals,** after the request and budget checks: an unknown snapshot,
  a deleted one, or a name no live snapshot has is 404 `No snapshot <s>`;
  one that is not `available` is 409 `Snapshot <id> is <state>`. The
  snapshot is checked again as the machine is written, so a delete that
  lands while the create resolves makes it 409 with nothing written.
- **The machine** is an ordinary test machine, answered 201: its own id,
  machine key and host key (the first-boot script replaces the snapshot's),
  its own TTL, spend and owner, and no address pair unless it asks for
  one. It runs no init script unless the request carries one, so without
  one it goes from `creating` to `ready`. Its answer carries `fromSnapshot`,
  the snapshot's id; a machine made from a base image has none.
- **Use.** An accepted create sets the snapshot's `expiresAt` to now plus
  its TTL; a refused one does not. While the machine is `creating`, the
  snapshot is in use (409 to delete).
- **Audit.** `testMachine.create` with the machine as target, and
  `testSnapshot.use` with the snapshot as target, each with the caller's
  label as `via`.

### Copying a snapshot to another region

**`POST /api/v2/snapshots/:id/regions`** (`testMachines.lease`) takes
`{region}` and copies an available snapshot (by id or live name) to another
region of its cloud account, with DigitalOcean's image `transfer` action. It
answers 202 with the snapshot, its new copy `running` first in `transfers`.
The permission is checked before the body is read. When the copy is done,
the region is in the snapshot's `regions`, and a machine is made there with
`fromSnapshot` and that `region`.

```sh
curl -sS -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"region":"sfo3"}' \
  "$MASON/api/v2/snapshots/before-upgrade/regions"
```

```ts
import type { TestSnapshotTransferRequest } from "@mason/api";

export const request: TestSnapshotTransferRequest = { region: "sfo3" };
```

- **`region`** is a region slug, as `sfo3` (else 400 `region is a region
  slug, as sfo3`); any other body field is 400.
- **Refusals,** in this order: the budget, spent (409 `The monthly cloud
  budget of $<n> is spent. …`, section 12) or unreadable (503); an unknown
  or deleted snapshot (404 `No snapshot <s>`); one that is not `available` (409
  `Snapshot <id> is <state>`); one already in the region, its own
  `region` included (409 `Snapshot <id> is already in <region>`); one being copied (409 `Snapshot <id> is being
  copied to <region>`, one copy at a time); its cloud account without a key
  (409); a region the account's catalog does not list (422 `<account> has no
  region <region>`), or a catalog that cannot be read (502).
- **The copy.** `transfers[].state` is `running`, then `done`, or `failed`
  with `reason` (the provider's sentence). A done copy re-reads the
  snapshot's regions from DigitalOcean. A failed one leaves `regions` as
  they were; asking again starts a new copy. A poll of the action or a
  listing that DigitalOcean rate-limits or fails is asked again, as for a
  snapshot. A copy not done six hours after its action started is done
  when DigitalOcean's listing already has the snapshot in the region, and
  fails otherwise.
- **Use.** An accepted copy sets the snapshot's `expiresAt` to now plus its
  TTL. While it runs, the snapshot cannot be deleted and the reaper leaves
  it, even past its expiry.
- **A master restart.** The action's id is saved as soon as it is posted,
  and a restarted master resumes waiting for it. A copy whose action was
  never posted fails, `The master restarted before the action was sent`.
- **Audit.** Each accepted copy writes `testSnapshot.transfer`, with the
  snapshot as target and the caller's label as `via`.

### Expiry, the reaper and spend

A snapshot's TTL is its `ttlHours`, else `testMachines.snapshotTtlHours`
(168 by default), at most 720 hours. Taking it, a restore from it and a
machine made from it each set its `expiresAt` to now plus that TTL, so the
TTL measures the time since the snapshot was last used (a copy to another
region is a use too): a shared snapshot
in use stays, one nobody uses expires. Reading and listing do not renew it.

The master's reaper (every 30 s) deletes:

- **expired snapshots**: an `available` snapshot past its `expiresAt`, and
  not in use (a restore running from it, or a machine being made from it)
  and not being copied to another region, becomes `deleting`, then `deleted` with `deletedVia` `ttl`. Its audit row
  is `testSnapshot.delete` with `via` `reaper ttl`. A `failed` snapshot
  holds no disk and is left as it is.
- **failed deletes**: a `deleting` snapshot whose provider delete failed is
  tried again each tick; after 10 failed attempts the master's log names it
  on each tick.
- **orphans**: DigitalOcean snapshots named `mason-tm-<master>-…`, in the
  accounts snapshots were taken in, that no `creating`, `available` or
  `deleting` snapshot names, once two listings a tick apart both show them
  (audit `testSnapshot.delete`, the provider's name as target, `via`
  `reaper orphan`). A snapshot still being taken, also one a restart left
  open, is never an orphan. The pools' snapshots (`mason-pool-…`) are not
  touched.

Snapshots have no owner: revoking the key that took one, or disabling its
account, deletes nothing.

Snapshot storage is billed to the Mason instance as a whole: each
snapshot costs its `sizeGb` × $0.06 a month, from when it became
`available` until it is `deleted`, counted in `cloud.monthlyBudget` with
the pools and test machines. Each copy to another region is billed as
storage of its own, at the same size and price, from when the copy was
`done` until the snapshot is `deleted`. A snapshot or a copy is refused once
that budget is spent; a restore costs nothing and is not. `GET
/api/v2/test-machines/spend` counts each snapshot and copy in the row of
whoever took it, or of its source machine's labels or project, and answers
the month's snapshots as one `snapshots: {count, dollars, included}` line
beside the rows (`count` is the snapshots stored, each once whatever its
copies; `dollars` includes the copies),
and `GET /api/v2/cloud/budget` counts them in its `testMachines` share.

### mason machine snapshot and mason snapshot

`mason machine snapshot <machine> [--name n] [--ttl <duration>] [--live |
--stop] [--no-wait] [--json]` prints the snapshot's id, then each state
until it is `available` (exit 0) or `failed` (exit 1). `--ttl` is a
duration (`90m`, `2h`) or whole days (`7d`), rounded up to whole hours.
With `--stop` it then waits until the machine is out of `snapshotting` and
prints `machine <state>`: exit 0 when the machine is back in its prior state,
1 with `Snapshot failed: <reason>`, `The machine did not come back:
<reason>` or `Test machine <id> is <state>` otherwise. `--no-wait` prints
the id alone. A master lost during the wait is exit 1, `Lost the master; the
snapshot goes on: mason snapshot show <id>` (or, waiting for a `stop`
snapshot's machine, `…; the machine is resuming: mason machine show
<machine>`).

```sh
mason machine snapshot tm-abcdefghij --stop --name before-upgrade --ttl 2d
```

```
ts-abcdefghij
creating
available
machine ready
```

`mason machine restore <machine> <s> [--no-wait] [--json]` prints
`restoring: restore <n> from <ts-id>`, then waits until the machine is out
of `restoring` and that restore has ended, prints `machine <state>`, and
judges by the restore alone: `done` is exit 0 (also for an `init-failed`
machine put back `init-failed`); `failed` is exit 1, `Restore failed:
<reason>`. Another restore after it is exit 1, `Another restore replaced
this one: mason machine show <machine>`; a master lost during the wait is
exit 1, `Lost the master; the restore goes on: mason machine show
<machine>`. `mason machine show` prints a `restore` line (`<ts-id>
<state>`, and the reason when it failed).

```sh
mason machine restore tm-abcdefghij before-upgrade
```

```
restoring: restore 1 from ts-abcdefghij
machine ready
```

`mason machine create --from-snapshot <s> --ttl <duration> [<os>@<range>]
[…]` makes a machine from a snapshot; the platform argument is optional
with the flag (and `--arch` and `--lts` need it). With no `--init` it
prints the id, `creating` and `ready`. `mason machine show` prints a `from
snapshot` line when the machine has one.

```sh
mason machine create --from-snapshot before-upgrade --ttl 1h
```

```
tm-cdefghijkl
creating
ready
```

`mason snapshot list [--machine id] [--deleted] [--json]` prints every
snapshot (id, name, machine, platform, region, size in GB, state, expiry,
creator); `mason snapshot show <s> [--json]` one; `mason snapshot delete
<s> [--no-wait]` deletes one and waits until it is `deleted`. `<s>` is a
snapshot id (`ts-…`), or the name of a snapshot being taken or available;
use the id for a failed or deleting one. `mason snapshot show` prints a
`copy` line for each copy to another region (`<region> <state> <started>`,
and the reason when it failed).

`mason snapshot transfer <s> <region> [--no-wait]` copies a snapshot to
another region: it prints `<id> copying to <region>`, then reads the
snapshot every 5 seconds for up to six hours, as long as the master waits
for the copy, and prints `<id> in <region>` once the copy is done (exit 0).
A failed copy is exit 1, `Copy to <region> failed: <reason>`; one still
running after the six hours is exit 1, `<id> is still copying to <region>:
mason snapshot show <id>`; a master lost during
the wait is exit 1, `Lost the master; the copy goes on: mason snapshot show
<id>`. `--no-wait` stops after the first line.

```sh
mason snapshot transfer before-upgrade sfo3
mason machine create --from-snapshot before-upgrade --region sfo3 --ttl 1h
```

```
ts-abcdefghij copying to sfo3
ts-abcdefghij in sfo3
tm-cdefghijkl
creating
ready
```

All of them run over HTTPS only; a control socket is exit 2.

## 23. Holder sessions

One API key often serves many agents. A holder session is one of them: the
client mints an id, beats the master while it runs, and names the id in the
`X-Mason-Holder` header of its requests. When the client ends the session,
or its beats stop, the master ends the device leases taken under it on
every node and destroys the test machines made under it. Whatever the same
key holds under another session, or under none, is left alone.

An id is `hs_` and 26 lowercase letters or digits. A malformed
`X-Mason-Holder` on any `/api/v2` route is 400 with `code` `USAGE`, on the
master and on a host, so a broken one never drops its scope unseen. The
routes below are the master's, and a host forwards them. They need
`testDevices.lease` or `testMachines.lease`, and a session belongs to the
caller that first beat it.

**Older nodes.** Update every host and worker before clients use sessions. A
host from before holder sessions forwards the beats but drops
`X-Mason-Holder` from every other request, and a worker from before them
ignores the session. What is leased or made through one is under no session,
though the session itself is live: a lease then lasts its whole window and a
test machine its `ttlMinutes`, also when the client dies. The answer shows it:
the lease has no `holderId`, or the test machine no `holder`.

**`POST /api/v2/holders/:id/heartbeat`** starts the session, or keeps it
alive. The body is optional: `{ "label": "<name>" }` names the session for
people, and a beat without one keeps the name. Beat every `intervalSec`
(60) seconds.

```sh
HOLDER=hs_0123456789abcdefghijklmnop
curl -sS -X POST -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"label":"nightly e2e"}' \
  "$MASON/api/v2/holders/$HOLDER/heartbeat"
```

```ts
import type { HolderAnswer } from "@mason/api";

export const answer: HolderAnswer = {
  holder: {
    id: "hs_0123456789abcdefghijklmnop",
    sub: "key:3f2a9c1d",
    label: "nightly e2e",
    startedAt: 1764633600000,
    lastSeenAt: 1764633660000,
    intervalSec: 60,
    missedLimit: 2,
  },
};
```

**When it ends.** A session with no beat for more than `missedLimit`
intervals and a quarter of one (135 seconds) is ended by the next pass of the
master's holder reaper, with `endedVia` `missed`. The quarter is for the beat
after a lost one, which is sent as the second interval ends and may be slow.
The reaper runs every 30 seconds and waits for no machine's teardown. A master
that has just started, whose computer slept, or whose clock was changed gives
every session those 135 seconds again from then, as it could hear no beat. An
ended session never lives again: a beat or a `DELETE` on it is 410 with
`code` `HOLDER_ENDED`. Mint a new id.

**`DELETE /api/v2/holders/:id`** ends the caller's session at once
(`endedVia` `end`) and waits up to 5 seconds for the nodes:

```ts
import type { HolderEndAnswer } from "@mason/api";

export const answer: HolderEndAnswer = {
  holder: {
    id: "hs_0123456789abcdefghijklmnop",
    sub: "key:3f2a9c1d",
    startedAt: 1764633600000,
    lastSeenAt: 1764633660000,
    endedAt: 1764633670000,
    endedVia: "end",
    intervalSec: 60,
    missedLimit: 2,
  },
  ended: {
    leases: ["lease-9f2c"],
    machines: ["tm-abcdefghij"],
    ending: ["bench-2"],
    unreached: ["bench-3"],
  },
};
```

- `leases` are the leases the nodes ended, and `machines` the test machines
  now `destroying`. One whose snapshot is being taken, or that is being
  restored, is not among them: it is destroyed once that is over.
- `ending` names the nodes still at work when the answer was sent.
- `unreached` names the nodes that did not do all of it: disconnected, failed,
  on a Mason too old to know the call, or with a lease that did not end (those
  that did are among `leases`). The master asks each again once it can, for a
  little over 7 days, the longest a lease can last.

**`GET /api/v2/holders`** lists the caller's live sessions, newest
first. `?ended=1` lists ended ones instead, last ended first, a page at a
time: `limit` is 1 to 100 (default 50), and `nextCursor`, present when
more remain, is the next page's `cursor`. `?all=1` lists every caller's and
needs `testDevices.manage`. **`GET /api/v2/holders/:id`** answers one, the
caller's own or, with `testDevices.manage`, anyone's. A session is kept for
30 days after it is reaped.

**Device leases.** `POST /api/v2/test-devices/leases` with
`X-Mason-Holder` takes the lease under that session. Once the session has
ended the answer is 410 `HOLDER_ENDED`, in the engine's shape: nothing
would end a later lease. The master checks each request, and each later
try of a browser lease that waits; every node it reached when it ended the
session refuses too, on whatever address the request came in. Mint a new
id and lease again.

```json
{
  "ok": false,
  "error": {
    "code": "HOLDER_ENDED",
    "message": "holder session hs_0123456789abcdefghijklmnop has ended, so nothing can be leased or made under it: start a new one (mason session start, or connect again when the session is a JavaScript client's own)",
    "details": { "holderId": "hs_0123456789abcdefghijklmnop" }
  }
}
```

Reading, renewing and releasing work as before under an ended session, and
a reservation belongs to no session. A lease under an id its key never beat
is granted, since the id can be another master's, but only its window ends
it: beat first.

**Test machines.** `POST /api/v2/test-machines` with `X-Mason-Holder` makes
the machine under that session, through the master or a host. Once the
session has ended the answer is 410, `{"error": "holder session <id> has
ended, …", "code": "HOLDER_ENDED"}`, with a device lease's message: mint a
new id. A session that was never beaten, is another caller's or has missed
its beats is 409 `holder session <id> is not live at this master for this key`:
beat first, then create.

| Status | When                                                              |
| ------ | ----------------------------------------------------------------- |
| 400    | A malformed id (`code` `USAGE`), or a bad `label`, query or cursor |
| 403    | Another caller's session, or a key that may lease nothing         |
| 404    | No such session, on `GET` and `DELETE`                            |
| 409    | A new test machine under a session that is not live for this key  |
| 410    | The session has ended (`code` `HOLDER_ENDED`): on a beat, a `DELETE`, a device lease or a new test machine |

Each end is one audit row: `holder.end` by the caller, or `holder.reap` by
`reaper holder`, whose target is the id and `leases=<n> machines=<n>
nodesOwed=<n>`. Beats are not audited, and sessions are not backed up: a
restored master starts with none.

`MASON_TEST_HOLDER_INTERVAL_MS`, read only by a master started with
`--test-endpoints`, sets the interval: whole seconds in milliseconds, 1000 or more.
