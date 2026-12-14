# Publishing Mason to npm

Mason ships two npm packages, at the root `package.json` version:

| Package | Holds |
| --- | --- |
| `@edge.app/mason-types` | The Masonfile types (`index.d.ts`), and the command and event types under `./testing` |
| `@edge.app/mason` | The `mason` command and its JavaScript client, with the Go `mason` for macOS ARM64 (`bin/mason-darwin-arm64`) and Linux x86_64 (`bin/mason-linux-x64`) and the engine drivers (`drivers/`) |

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
