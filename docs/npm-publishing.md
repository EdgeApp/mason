# Publishing Mason to npm

Mason ships two npm packages, at the root `package.json` version:

| Package | Holds |
| --- | --- |
| `@edge.app/mason-types` | The Masonfile types (`index.d.ts`), the command and event types under `./testing`, and the request and answer types of the master's API under `./master` |
| `@edge.app/mason` | The `mason` command and its JavaScript client, with the Go `mason` for macOS ARM64 (`bin/mason-darwin-arm64`), macOS x86_64 (`bin/mason-darwin-x64`) and Linux x86_64 (`bin/mason-linux-x64`) and the engine drivers (`drivers/`) |

`@edge.app/mason` depends on `@edge.app/mason-types` at exactly its own version.
The Mason service is not on npm: it installs from the GitHub release through
`install.sh`.

## The build's npm artifact

Every run of the Masonfile's `build` workflow has an `npm` stage, beside
`mason` and `mason-cli`. It runs on either Mac:

1. `npm ci`;
2. `npm run pack:npm -- --out dist`, with `--version <version>` when the
   run builds a prerelease (the `version` parameter). That stages in
   `dist/stage` and `dist/go`, builds both
   packages in place, builds `mason` for the two bundled platforms with
   `-s -w`, and packs `dist/npm/edge.app-mason-types-<version>.tgz`,
   `dist/npm/edge.app-mason-<version>.tgz` and `dist/npm/SHA256SUMS.npm`. A
   `@edge.app/mason` tarball over 70 MiB is refused: npm takes it base64 in
   one request.

The three files are the run's `npm` artifact. The stage refuses to finish
if either tarball or the checksum file is missing, or if anything else is in
`dist/npm`.

To try a build's packages without the registry, download the artifact and
install the two tarballs into a project:

```sh
shasum -a 256 -c SHA256SUMS.npm
npm install -D ./edge.app-mason-types-<version>.tgz ./edge.app-mason-<version>.tgz
npx --no-install mason --version
```

Always pass `--no-install` to `npx`: without it, and without the package
installed, `npx mason` downloads an unrelated public package named `mason`.

With `publish` on, the `github` stage needs `mason`, `mason-cli` and `npm`,
so nothing is uploaded unless all three builds succeed. It uploads the two
npm tarballs and `SHA256SUMS.npm` to the release `v<version>` beside the
install tarballs.

## Publishing

With `publish` on, the run's last stage, `npm-publish`, needs `github`. It
publishes the two tarballs that are now on the release, under `latest` for a
release and `next` for a prerelease (`version` with a suffix, such as
`2.9.0-dev.1`). It runs `src/release/npmPublish.ts` from source, with the
project's `GITHUB_TOKEN` as `GH_TOKEN`:

1. It reads both tarballs and refuses unless they are exactly
   `@edge.app/mason-types` and `@edge.app/mason` at the run's version, with
   `@edge.app/mason` holding both executable binaries and `drivers/`, and the
   dist-tag suits the version.
2. It reads each package from the registry. A version already published with
   the same `dist.integrity` is skipped, and if both are, the stage is done.
   A version already published with other contents is refused: npm versions
   cannot change, so the fix is a new version.
3. It checks that the release lists both files at their local sizes, and
   downloads each from its public URL, with no token, as the workflow will,
   refusing unless the SHA-256 matches the file Mason built.
4. It dispatches `.github/workflows/npm-publish.yml` on `master` with the
   version, dist-tag, release, a random request id, and each tarball's
   SHA-256 computed from the local file.
5. It finds that run by the request id in its title (within 2 minutes) and
   follows it (up to 45 minutes). Any conclusion but `success` fails the
   stage, naming the run.
6. It waits up to 15 minutes for the registry to show both versions with the
   local integrity, the dist-tag on them, and a provenance attestation, then
   prints each package's npmjs.com address.

The workflow runs on a GitHub-hosted runner in the `npm-publish`
environment. It checks out nothing and builds nothing: it downloads the two
files from the public release, checks them with `sha256sum -c` against the
hashes from the dispatch, and runs `npm publish <tarball> --access public
--tag <dist-tag>` for each, types first, skipping one already published.
npm trusted publishing gives it a short-lived OIDC credential for exactly
those packages and adds provenance. A file changed or replaced on the release
after Mason uploaded it fails the hash check, and nothing is published.

Why a GitHub job at all: npm accepts publishing with no long-lived token
only through trusted publishing, which npm supports on GitHub-hosted runners
(not self-hosted ones, and not on Mason's own machines). The job is a relay:
every byte it publishes was built by Mason.

## One-time setup

Done once, by an owner of the npm org `edge.app`. Both packages already
exist: 2.8.0 was published by hand on 2026-12-14, which is what npm requires
before a trusted publisher can be configured.

1. For each of `@edge.app/mason-types` and `@edge.app/mason`, on npmjs.com
   open the package's Settings → Trusted publishing → GitHub Actions and
   enter organization `EdgeApp`, repository `mason`, workflow
   `npm-publish.yml`, environment `npm-publish`. Allow `npm publish`.
2. Under Publishing access, choose "Require two-factor authentication and
   disallow tokens". Trusted publishing still works; tokens no longer do.
   Revoke any npm token made for the manual publish.
3. In GitHub EdgeApp/mason, Settings → Environments, create `npm-publish`
   and limit its deployment branches to `master`.
4. Make sure the Mason project's `GITHUB_TOKEN` secret can dispatch
   workflows: a classic token with `repo` can; a fine-grained one needs
   Actions read and write beside Contents read and write.

Then try it without publishing: run `npmPublish.ts` with `--dry-run` against
a prerelease's release, which dispatches the workflow with `dry-run` and
skips the registry check:

```sh
GH_TOKEN=<token> node src/release/npmPublish.ts --repo EdgeApp/mason \
  --release v<version>-dev.0 --version <version>-dev.0 --dist-tag next --dry-run \
  edge.app-mason-types-<version>-dev.0.tgz edge.app-mason-<version>-dev.0.tgz
```

## When a publish fails

- **Before the dispatch** (a refused tarball, a release file that differs):
  nothing reached npm. Fix the cause and run the build again.
- **The workflow failed**: open the run the stage names. The release is
  unchanged, so dispatch again for the same release, by running the
  `npm-publish` stage's command by hand with the build's `npm` artifact:
  `GH_TOKEN=<token> node src/release/npmPublish.ts --repo EdgeApp/mason
  --release v<version> --version <version> --dist-tag <latest|next>
  edge.app-mason-types-<version>.tgz edge.app-mason-<version>.tgz`. A package
  that did publish is skipped, here and in the workflow.
- **Only the registry check timed out**: the registry can take minutes to
  show a new version (a first publish showed a `0.0.0-stage` placeholder for
  about seven minutes). Run the same command: it finds both published and
  stops with success.
- A published version cannot be replaced. To fix one, publish the next
  version; `npm deprecate` can mark the bad one.
