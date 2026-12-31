import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { perform, type HelperContext } from '../helper/catalog.js'
import {
  helperPaths,
  helperRequest,
  serveHelper,
  systemContext,
} from '../helper/server.js'
import { MasterDatabase } from '../master/database.js'
import { Releases } from '../master/releases.js'
import {
  FETCH_RETRY_MS,
  HELD_TRIES,
  HOST_RETRY_MS,
  RELINK_RETRY_MS,
  UPDATE_WAIT_MS,
  Updates,
} from '../master/updates.js'
import { IN_PROCESS } from '../master/nodes.js'
import { LinkError } from '../link/link.js'
import { migrateMaster } from '../master/schema.js'
import { loadIdentity } from '../node/identity.js'
import { controlRequest } from '../node/control.js'
import { nodeMain, type MainIO } from '../node/main.js'
import {
  installHelperService,
  uninstallHelperService,
  type ServiceSystem,
  noHelperForRelease,
} from '../node/service.js'
import { cluster } from '../test/cluster.js'
import { stdinFailure, stoppableScript, stopped } from '../test/stdinError.js'
import { releasesRepository, repository, repositoryName } from '../version.js'
import {
  buildRelease,
  cliArchiveName,
  launcherScript,
  normalizeProducts,
  releaseCreateArgs,
  releaseMain,
  releaseVersion,
  tarballName,
  udmTarballName,
} from './build.js'
import type { NpmPackOptions } from './npmPack.js'
import {
  checkOffer,
  receiveUpdate,
  type UpdateContext,
} from '../worker/update.js'
import { EventEmitter } from 'node:events'
import { createConnection, createServer as createSocketServer } from 'node:net'
import {
  compareSemver,
  copyAnew,
  installTarball,
  renewRelease,
  releasePlatform,
  runningInstall,
  serviceProgram,
  signRelease,
  verifyRelease,
} from './install.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const repo = fileURLToPath(new URL('../..', import.meta.url))
const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'release-'))
const here = releasePlatform()
/**
 * A directory for a helper socket, removed when the tests exit. A Unix
 * socket path has 104 bytes on macOS and Node refuses a longer one, while a
 * fixture directory under macOS's per-user temporary directory takes 92 of
 * them; one under /tmp leaves room.
 */
const socketDir = (): string => {
  const dir = mkdtempSync('/tmp/mason-helper-')
  process.once('exit', () => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
/**
 * The fixture releases' platforms, sorted as the store lists them: this
 * platform and linux-x64, once each, so a linux-x64 host builds one tarball.
 */
const fixturePlatforms = [...new Set([here, 'linux-x64'])].sort()
/** Runs a command without blocking this process, whose servers it talks to. */
async function run(
  command: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ status: number; out: string; stdout: string }> {
  return await new Promise((resolve) => {
    const child = spawn(command, args, { env })
    let out = ''
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.on('close', (code) => {
      resolve({ status: code ?? 1, out, stdout })
    })
  })
}

const sha256 = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')

/**
 * Go binaries as goBuild lays them out, for every platform: a fake `mason`
 * that prints its version and hands every other command to the `masond`
 * beside its resolved path, as the real one hands over the lifecycle, and a
 * fake `mason-engine`; darwin-arm64's fake `mason-usb-reenumerate`, unless
 * `helper` is false; and drivers, with the `embed.go` a release leaves out.
 */
function fakeBinaries(dir: string, version: string, helper = true): string {
  for (const platform of [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
    'linux-arm64',
  ]) {
    mkdirSync(path.join(dir, platform), { recursive: true })
    writeFileSync(
      path.join(dir, platform, 'mason'),
      [
        '#!/bin/sh',
        `case "$1" in --version) echo "mason ${version} (fake Go binary, ${platform})"; exit 0 ;; esac`,
        'dir=$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")',
        'exec "$dir/masond" "$@"',
        '',
      ].join('\n'),
      { mode: 0o644 },
    )
    writeFileSync(
      path.join(dir, platform, 'mason-engine'),
      '#!/bin/sh\necho mason-engine\n',
    )
  }
  if (helper)
    writeFileSync(
      path.join(dir, 'darwin-arm64', 'mason-usb-reenumerate'),
      '#!/bin/sh\necho mason-usb-reenumerate\n',
      { mode: 0o644 },
    )
  mkdirSync(path.join(dir, 'drivers', 'ios'), { recursive: true })
  writeFileSync(path.join(dir, 'drivers', 'ios', 'runner.txt'), 'driver\n')
  writeFileSync(path.join(dir, 'drivers', 'embed.go'), 'package drivers\n')
  return dir
}

/** nodejs.org/dist in miniature: runtimes whose `node` is this test's Node. */
function nodeDist(dir: string, version: string): string {
  const dist = path.join(dir, 'dist', `v${version}`)
  mkdirSync(dist, { recursive: true })
  const lines: string[] = []
  for (const platform of [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
    'linux-arm64',
  ]) {
    const top = path.join(dir, 'runtime', `node-v${version}-${platform}`)
    mkdirSync(path.join(top, 'bin'), { recursive: true })
    mkdirSync(path.join(top, 'include'), { recursive: true })
    writeFileSync(
      path.join(top, 'bin', 'node'),
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    )
    writeFileSync(path.join(top, 'bin', 'npm'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(path.join(top, 'LICENSE'), 'Node.js licence\n')
    const name = `node-v${version}-${platform}.tar.gz`
    execFileSync('tar', [
      '-czf',
      path.join(dist, name),
      '-C',
      path.join(dir, 'runtime'),
      `node-v${version}-${platform}`,
    ])
    lines.push(`${sha256(path.join(dist, name))}  ${name}`)
  }
  writeFileSync(path.join(dist, 'SHASUMS256.txt'), lines.join('\n') + '\n')
  return path.join(dir, 'dist')
}

function serve(
  dir: string,
  handle?: (
    url: URL,
    res: import('node:http').ServerResponse,
    req: import('node:http').IncomingMessage,
  ) => boolean,
): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://local')
      if (handle?.(url, res, req) === true) return
      const file = path.join(dir, decodeURIComponent(url.pathname))
      if (
        !file.startsWith(dir) ||
        !existsSync(file) ||
        !statSync(file).isFile()
      ) {
        res.writeHead(404).end()
        return
      }
      res.end(readFileSync(file))
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      })
    })
  })
}

/**
 * GitHub's release API, pretty-printed as GitHub answers, for EdgeApp/mason (public) and
 * example/private-mason (private: nothing without a token). A wrong token is
 * refused everywhere, as GitHub does.
 */
function githubApi(
  releases: Record<string, string>,
  tampered = new Set<string>(),
): (
  url: URL,
  res: import('node:http').ServerResponse,
  req: import('node:http').IncomingMessage,
) => boolean {
  // GitHub numbers assets; this remembers which file each number is.
  const assets: Array<[string, string]> = []
  return (url, res, req) => {
    const repo = /^\/repos\/(EdgeApp\/mason|example\/private-mason)\//.exec(
      url.pathname,
    )?.[1]
    if (repo == null) return false
    const authorization = req.headers.authorization
    if (authorization != null && authorization !== 'Bearer read-token') {
      res.writeHead(401).end('{"message":"Bad credentials"}')
      return true
    }
    if (repo === 'example/private-mason' && authorization == null) {
      res.writeHead(404).end('{"message":"Not Found"}')
      return true
    }
    const base = `http://${req.headers.host!}/repos/${repo}`
    const asset = /\/releases\/assets\/(\d+)$/.exec(url.pathname)
    if (asset != null) {
      const [version, name] = assets[Number(asset[1])]!
      const file = path.join(releases[version]!, name)
      const body = readFileSync(file)
      res.end(
        tampered.has(name) ? Buffer.concat([body, Buffer.from('x')]) : body,
      )
      return true
    }
    const route = /\/releases\/(latest|tags\/v(.+))$/.exec(url.pathname)
    if (route == null) return false
    const version =
      route[1] === 'latest'
        ? Object.keys(releases).sort(compareSemver).pop()!
        : route[2]!
    if (releases[version] == null) {
      res.writeHead(404).end()
      return true
    }
    // Every file of the release folder, as a published release carries
    // them: the CLI archives and SHA256SUMS.cli too.
    const names = readdirSync(releases[version]).sort()
    res.end(
      JSON.stringify(
        {
          url: `${base}/releases/1`,
          tag_name: `v${version}`,
          assets: names.map((name) => ({
            url: `${base}/releases/assets/${assets.push([version, name]) - 1}`,
            id: assets.length - 1,
            node_id: 'x',
            name,
            uploader: { login: 'paul' },
          })),
        },
        null,
        2,
      ),
    )
    return true
  }
}

function io(
  extra: Partial<MainIO> = {},
): MainIO & { lines: string[]; errors: string[] } {
  const lines: string[] = []
  const errors: string[] = []
  return {
    lines,
    errors,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    system: (): ServiceSystem => {
      throw new Error('no system')
    },
    stopped: async () => undefined,
    program: () => ['/opt/mason/current/mason'],
    ...extra,
  }
}

/**
 * The AppleDouble (`._`) entries in a tarball, read from its headers: macOS's
 * tar folds them back into extended attributes when it lists one.
 */
function appleDouble(tarball: string): string[] {
  const raw = gunzipSync(readFileSync(tarball))
  const names: string[] = []
  for (let at = 0; at + 512 <= raw.length; ) {
    const name = raw.toString('utf8', at, at + 100).replace(/\0.*$/s, '')
    if (name === '') break
    const size = parseInt(raw.toString('ascii', at + 124, at + 136), 8) || 0
    names.push(name)
    at += 512 + Math.ceil(size / 512) * 512
  }
  assert(names.length > 0)
  return names.filter((name) => /(^|\/)\._/.test(name))
}

/** What another account cannot read (or enter), or can change, in a directory, itself included. */
const unreadable = (dir: string): string[] =>
  [
    dir,
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) =>
      path.join(dir, name),
    ),
  ].filter((file) => {
    const stat = lstatSync(file)
    const wanted = stat.isDirectory() ? 0o055 : 0o044
    return (
      !stat.isSymbolicLink() &&
      (stat.mode & 0o077 & (wanted | 0o022)) !== wanted
    )
  })

describe('Releases, install.sh and updates', function () {
  this.timeout(300000)
  let work: string
  let dist: string
  let distServer: { server: Server; base: string }
  let distBase: string
  after(() => {
    distServer?.server.close()
  })
  const releases: Record<string, string> = {}
  let binaries: string

  before(async () => {
    work = root()
    dist = nodeDist(work, '24.22.0')
    distServer = await serve(dist)
    distBase = distServer.base
    // The fixture releases are the checkout's major version and sort above
    // it, as a worker run from it reports it: always an update it may take.
    const running = (
      JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) as {
        version: string
      }
    ).version
    assert(
      /^2\.([0-9]|[1-8][0-9]|9[0-8])\./.test(running),
      `Mason ${running} is not a 2.x below the 2.99.x fixture releases: renumber them`,
    )
    binaries = fakeBinaries(path.join(work, 'go'), 'fixture')
    for (const version of ['2.99.1', '2.99.2']) {
      const out = path.join(work, 'out', version)
      await buildRelease({
        repo,
        version,
        out,
        platforms: fixturePlatforms as never[],
        nodeVersion: '24.22.0',
        nodeSource: distBase,
        modules: path.join(repo, 'node_modules'),
        binaries: fakeBinaries(path.join(work, 'go', version), version),
        buildArgon2X64: async () => {
          const fake = path.join(work, 'argon2-x64.node')
          writeFileSync(fake, 'x64')
          return fake
        },
      })
      releases[version] = out
    }
  })

  it('U9.1 builds self-contained tarballs, install.sh and SHA256SUMS', () => {
    const out = releases['2.99.1']!
    const sums = readFileSync(path.join(out, 'SHA256SUMS'), 'utf8')
    // SHA256SUMS lists the service tarballs and install.sh, as a 1.x master
    // and install.sh read it, and no CLI archive; SHA256SUMS.cli lists those.
    assert.deepEqual(
      sums
        .trim()
        .split('\n')
        .map((line) => line.split(/\s+/)[1])
        .sort(),
      [
        ...fixturePlatforms.map((p) => tarballName('2.99.1', p as never)),
        'install.sh',
      ].sort(),
    )
    const cliSums = readFileSync(path.join(out, 'SHA256SUMS.cli'), 'utf8')
    assert.deepEqual(
      cliSums
        .trim()
        .split('\n')
        .map((line) => line.split(/\s+/)[1]),
      fixturePlatforms.map((p) => cliArchiveName('2.99.1', p as never)),
    )
    for (const platform of fixturePlatforms) {
      const name = cliArchiveName('2.99.1', platform as never)
      assert.match(
        cliSums,
        new RegExp(`^${sha256(path.join(out, name))}  `, 'm'),
      )
      // The CLI archive holds mason, its drivers and the licence, nothing else.
      assert.deepEqual(
        execFileSync('tar', ['-tzf', path.join(out, name)], {
          encoding: 'utf8',
        })
          .trim()
          .split('\n')
          .filter((entry) => !entry.endsWith('/'))
          .sort(),
        [
          'mason-cli-2.99.1/LICENSE',
          'mason-cli-2.99.1/NOTICE',
          'mason-cli-2.99.1/bin/mason',
          'mason-cli-2.99.1/drivers/ios/runner.txt',
        ],
      )
    }
    assert.deepEqual(
      readdirSync(out).sort(),
      [
        'SHA256SUMS',
        'SHA256SUMS.cli',
        'SHA256SUMS.udm',
        'install.sh',
        ...fixturePlatforms.map((p) => cliArchiveName('2.99.1', p as never)),
        ...fixturePlatforms.map((p) => tarballName('2.99.1', p as never)),
        udmTarballName('2.99.1'),
      ].sort(),
    )
    for (const name of [
      tarballName('2.99.1', here as never),
      tarballName('2.99.1', 'linux-x64'),
      'install.sh',
    ])
      assert.match(
        sums,
        new RegExp(
          `^${sha256(path.join(out, name))}  ${name.replace(/\./g, '\\.')}$`,
          'm',
        ),
      )
    const list = execFileSync(
      'tar',
      ['-tzf', path.join(out, tarballName('2.99.1', 'linux-x64'))],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    for (const entry of [
      'mason-2.99.1/mason',
      'mason-2.99.1/bin/masond',
      'mason-2.99.1/bin/mason',
      'mason-2.99.1/bin/mason-engine',
      'mason-2.99.1/drivers/ios/runner.txt',
      'mason-2.99.1/node/bin/node',
      'mason-2.99.1/lib/cli.js',
      // For mason update and a host's updater, however it is installed.
      'mason-2.99.1/release/install.sh',
      // The web app: its shell, theme boot script and fonts.
      'mason-2.99.1/lib/web/bundles/index.html',
      'mason-2.99.1/lib/web/bundles/theme-boot.js',
      'mason-2.99.1/lib/web/bundles/push-worker.js',
      'mason-2.99.1/assets/fonts/geist-variable.woff2',
      'mason-2.99.1/package.json',
      'mason-2.99.1/THIRD_PARTY_LICENCES.md',
      // Apache-2.0: Mason's licence and NOTICE travel with every copy.
      'mason-2.99.1/LICENSE',
      'mason-2.99.1/NOTICE',
      'mason-2.99.1/src/devices/apple-roots.pem',
    ])
      assert(list.includes(entry + '\n'), entry)
    assert(!list.includes('drivers/embed.go'), 'no embed.go in drivers/')
    // The root mason is a link to bin/mason, for 1.x links and services;
    // the binaries are executable.
    const verbose = execFileSync(
      'tar',
      ['-tvzf', path.join(out, tarballName('2.99.1', 'linux-x64'))],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    ).split('\n')
    assert.match(
      verbose.find((line) => / mason-2\.99\.1\/mason -> /.test(line)) ?? '',
      /^l.* mason-2\.99\.1\/mason -> bin\/mason$/,
    )
    for (const binary of ['masond', 'mason', 'mason-engine'])
      assert.match(
        verbose.find((line) => line.endsWith(` mason-2.99.1/bin/${binary}`)) ??
          '',
        /^-rwxr-xr-x/,
        binary,
      )
    // Of the web app only its bundle, which is all the nodes serve; no
    // tests or their helpers anywhere in lib/.
    const shipped = list
      .split('\n')
      .filter((entry) => entry.startsWith('mason-2.99.1/lib/'))
    assert.deepEqual(
      shipped.filter(
        (entry) =>
          entry.startsWith('mason-2.99.1/lib/web/') &&
          entry !== 'mason-2.99.1/lib/web/' &&
          !entry.startsWith('mason-2.99.1/lib/web/bundles/'),
      ),
      [],
    )
    assert.deepEqual(
      shipped.filter(
        (entry) => entry.includes('.test.js') || /\/test\//.test(entry),
      ),
      [],
    )
    assert(
      list.includes('mason-2.99.1/node_modules/argon2/prebuilds/linux-x64/'),
    )
    assert(
      !list.includes('prebuilds/darwin-arm64/'),
      'only this platform’s argon2',
    )
    assert(
      !list.includes('node_modules/argon2/build/'),
      'no argon2 compiled for the building computer',
    )
    // Root follows a release's links when it checks who can change its files:
    // none leads to the directory it was built in.
    const links = execFileSync(
      'tar',
      ['-tvzf', path.join(out, tarballName('2.99.1', 'linux-x64'))],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
      .split('\n')
      .filter((entry) => entry.startsWith('l'))
    assert(links.some((entry) => entry.includes('/node_modules/.bin/')))
    assert.deepEqual(
      links.filter((entry) => entry.includes(' -> /')),
      [],
    )
    assert.deepEqual(
      appleDouble(path.join(out, tarballName('2.99.1', 'linux-x64'))),
      [],
    )
    assert(!list.includes('node/bin/npm'))
    // The installed release still knows where its releases are published.
    const unpacked = path.join(root(), 'pkg')
    mkdirSync(unpacked)
    execFileSync('tar', [
      '-xzf',
      path.join(out, tarballName('2.99.1', 'linux-x64')),
      '-C',
      unpacked,
      'mason-2.99.1/package.json',
      'mason-2.99.1/THIRD_PARTY_LICENCES.md',
      'mason-2.99.1/LICENSE',
      'mason-2.99.1/NOTICE',
    ])
    const released = JSON.parse(
      readFileSync(path.join(unpacked, 'mason-2.99.1', 'package.json'), 'utf8'),
    ) as { masonReleases?: string; license?: string }
    assert.equal(released.masonReleases, 'EdgeApp/mason')
    // The release declares the checkout's licence.
    const checkout = JSON.parse(
      readFileSync(path.join(repo, 'package.json'), 'utf8'),
    ) as { license?: string }
    assert.equal(checkout.license, 'Apache-2.0')
    assert.equal(released.license, checkout.license)
    // This platform's tarball carries the same LICENSE and NOTICE, byte for
    // byte, as the linux-x64 one and the checkout.
    const local = path.join(root(), 'here')
    mkdirSync(local)
    execFileSync('tar', [
      '-xzf',
      path.join(out, tarballName('2.99.1', here as never)),
      '-C',
      local,
      'mason-2.99.1/LICENSE',
      'mason-2.99.1/NOTICE',
    ])
    for (const name of ['LICENSE', 'NOTICE'])
      for (const dir of [unpacked, local])
        assert.deepEqual(
          readFileSync(path.join(dir, 'mason-2.99.1', name)),
          readFileSync(path.join(repo, name)),
          `${name} in ${path.basename(dir)}`,
        )
    // The notice names the web app's bundled packages, which are not installed.
    const notice = readFileSync(
      path.join(unpacked, 'mason-2.99.1', 'THIRD_PARTY_LICENCES.md'),
      'utf8',
    )
    const bundled = notice.split(
      '\n# Bundled into the web app (lib/web/bundles)\n',
    )[1]
    assert(bundled != null, 'the web app’s licences')
    for (const name of ['react', 'react-dom', 'react-router', 'scheduler'])
      assert.match(bundled, new RegExp(`^## ${name}\n\n`, 'm'), name)
    assert.match(notice, /^## express\n\n/m)
    assert(!list.includes('node/include/'))
    assert(!/mason-2\.99\.1\/lib\/[^\n]*\.test\.js\n/.test(list))
    assert(!list.includes('mason-2.99.1/lib/test/'))
  })

  it('U9.1 builds the UDM conditioner tarball, with no Python in it, and SHA256SUMS.udm beside SHA256SUMS', () => {
    const out = releases['2.99.1']!
    const name = udmTarballName('2.99.1')
    // Its own sums file, over that tarball alone; SHA256SUMS, which 1.x
    // masters and the other installs read, does not list it.
    assert.equal(
      readFileSync(path.join(out, 'SHA256SUMS.udm'), 'utf8'),
      `${sha256(path.join(out, name))}  ${name}\n`,
    )
    assert(!readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').includes('udm'))
    const modules = readdirSync(
      path.join(repo, 'udm-conditioner', 'src', 'mason_udm_conditioner'),
    )
      .filter((file) => file.endsWith('.py'))
      .sort()
    assert(modules.includes('setup.py') && modules.includes('__main__.py'))
    const top = 'mason-udm-conditioner-2.99.1'
    const list = execFileSync('tar', ['-tvzf', path.join(out, name)], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
    const files = list
      .filter((line) => !line.startsWith('d'))
      .map((line) => line.slice(line.indexOf(`${top}/`)))
      .sort()
    assert.deepEqual(
      files,
      [
        `${top}/LICENSE`,
        `${top}/NOTICE`,
        `${top}/README.md`,
        `${top}/bin/mason-udm-conditioner`,
        ...modules.map((file) => `${top}/lib/mason_udm_conditioner/${file}`),
        `${top}/pyproject.toml`,
        `${top}/share/10-mason-udm-conditioner.sh`,
        `${top}/share/mason-udm-conditioner.service`,
      ].sort(),
    )
    // No interpreter, no bytecode and nothing but the package's own files.
    assert.deepEqual(
      files.filter((file) =>
        /(^|\/)python[^/]*$|\.pyc$|__pycache__/.test(file),
      ),
      [],
    )
    for (const runnable of [
      'bin/mason-udm-conditioner',
      'share/10-mason-udm-conditioner.sh',
    ])
      assert.match(
        list.find((line) => line.endsWith(`${top}/${runnable}`)) ?? '',
        /^-rwxr-xr-x/,
        runnable,
      )
    assert.deepEqual(appleDouble(path.join(out, name)), [])
    // The package and pyproject.toml carry the release's version.
    const unpacked = root()
    execFileSync('tar', ['-xzf', path.join(out, name), '-C', unpacked])
    assert.match(
      readFileSync(
        path.join(unpacked, top, 'lib', 'mason_udm_conditioner', '__init__.py'),
        'utf8',
      ),
      /^VERSION = "2\.99\.1"$/m,
    )
    assert.match(
      readFileSync(path.join(unpacked, top, 'pyproject.toml'), 'utf8'),
      /^version = "2\.99\.1"$/m,
    )
    // The checkout itself is left as it was.
    assert.doesNotMatch(
      readFileSync(
        path.join(
          repo,
          'udm-conditioner',
          'src',
          'mason_udm_conditioner',
          '__init__.py',
        ),
        'utf8',
      ),
      /2\.99\.1/,
    )
  })

  it('U9.1 refuses a checkout without LICENSE, NOTICE or udm-conditioner/ before any download', async () => {
    // nodejs.org in miniature, counting what is asked of it.
    let requests = 0
    const counted = await serve(dist, () => {
      requests++
      return false
    })
    try {
      for (const missing of ['NOTICE', 'LICENSE', 'udm-conditioner']) {
        const checkout = root()
        cpSync(path.join(repo, 'lib'), path.join(checkout, 'lib'), {
          recursive: true,
        })
        for (const file of [
          'package.json',
          'package-lock.json',
          'LICENSE',
          'NOTICE',
        ])
          if (file !== missing)
            cpSync(path.join(repo, file), path.join(checkout, file))
        await assert.rejects(
          buildRelease({
            repo: checkout,
            version: '2.99.3',
            out: path.join(checkout, 'out'),
            platforms: ['linux-x64'],
            nodeVersion: '24.22.0',
            nodeSource: counted.base,
            modules: path.join(repo, 'node_modules'),
            binaries,
          }),
          (error: Error) => {
            if (missing === 'udm-conditioner')
              assert.equal(
                error.message,
                `${checkout} has no udm-conditioner/ to release`,
              )
            else {
              assert.match(
                error.message,
                /LICENSE and NOTICE must be at the root/,
              )
              assert(error.message.endsWith(checkout), error.message)
            }
            return true
          },
          `no ${missing}`,
        )
      }
      assert.equal(requests, 0, 'nothing downloaded')
    } finally {
      counted.server.close()
    }
  })

  it('U9.1 builds the darwin-x64 argon2 binary the package does not ship', async () => {
    const out = path.join(work, 'x64')
    // argon2 as `npm ci` leaves it on the building computer: compiled into
    // build/, and on macOS with a file carrying an extended attribute.
    const modules = path.join(work, 'x64-modules')
    cpSync(
      path.join(repo, 'node_modules', 'argon2'),
      path.join(modules, 'argon2'),
      { recursive: true },
    )
    mkdirSync(path.join(modules, 'argon2', 'build', 'Release'), {
      recursive: true,
    })
    writeFileSync(
      path.join(modules, 'argon2', 'build', 'Release', 'argon2.node'),
      'host binary',
    )
    if (process.platform === 'darwin')
      execFileSync('xattr', [
        '-w',
        'com.example.mason',
        'test',
        path.join(modules, 'argon2', 'package.json'),
      ])
    await buildRelease({
      repo,
      version: '0.1.9',
      out,
      platforms: ['darwin-x64'],
      nodeVersion: '24.22.0',
      nodeSource: distBase,
      modules,
      binaries,
      buildArgon2X64: async () => {
        const fake = path.join(work, 'argon2-x64.node')
        writeFileSync(fake, 'x64 binary')
        return fake
      },
    })
    const list = execFileSync(
      'tar',
      ['-tzf', path.join(out, tarballName('0.1.9', 'darwin-x64'))],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    assert(
      list.includes(
        'mason-0.1.9/node_modules/argon2/prebuilds/darwin-x64/argon2.node\n',
      ),
    )
    assert(!list.includes('node_modules/argon2/build/'))
    // The USB helper is built for Apple silicon only.
    assert(!list.includes('mason-usb-reenumerate'))
    assert.deepEqual(
      appleDouble(path.join(out, tarballName('0.1.9', 'darwin-x64'))),
      [],
    )
    await assert.rejects(
      buildRelease({ repo, version: 'one', out, nodeSource: distBase }),
      /not a semver version/,
    )
  })

  it('U9.1 ships mason-usb-reenumerate executable in the darwin-arm64 service archive only, and refuses a darwin-arm64 build without it', async () => {
    const out = path.join(work, 'arm64')
    await buildRelease({
      repo,
      version: '0.1.8',
      out,
      platforms: ['darwin-arm64', 'linux-x64'],
      nodeVersion: '24.22.0',
      nodeSource: distBase,
      modules: path.join(repo, 'node_modules'),
      binaries,
    })
    const verbose = (name: string): string[] =>
      execFileSync('tar', ['-tvzf', path.join(out, name)], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }).split('\n')
    assert.match(
      verbose(tarballName('0.1.8', 'darwin-arm64')).find((line) =>
        line.endsWith(' mason-0.1.8/bin/mason-usb-reenumerate'),
      ) ?? '',
      /^-rwxr-xr-x/,
    )
    for (const name of [
      tarballName('0.1.8', 'linux-x64'),
      cliArchiveName('0.1.8', 'darwin-arm64'),
      cliArchiveName('0.1.8', 'linux-x64'),
    ])
      assert(
        !verbose(name).some((line) => line.includes('mason-usb-reenumerate')),
        name,
      )
    const lacking = fakeBinaries(
      path.join(work, 'go-no-helper'),
      '0.1.8',
      false,
    )
    await assert.rejects(
      buildRelease({
        repo,
        version: '0.1.8',
        out: path.join(work, 'arm64-no-helper'),
        platforms: ['darwin-arm64'],
        nodeVersion: '24.22.0',
        nodeSource: distBase,
        modules: path.join(repo, 'node_modules'),
        binaries: lacking,
      }),
      (error: Error) => {
        assert.equal(
          error.message,
          `${lacking} has no darwin-arm64 mason-usb-reenumerate`,
        )
        return true
      },
    )
  })

  describe('the shared Node runtime', () => {
    const runtime = 'v24.22.0'
    /** A fixture prefix: a `mktemp -d` path resolved with `pwd -P`. */
    const fixturePrefix = (): string =>
      execFileSync(
        'sh',
        ['-c', 'cd "$(mktemp -d "$1/prefix.XXXXXX")" && pwd -P', 'sh', root()],
        {
          encoding: 'utf8',
        },
      ).trim()
    /** A runtime's `node` that prints the exact path it was run as. */
    const printing = (file: string, extra = ''): void => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `#!/bin/sh\necho "$0"\n${extra}`, { mode: 0o755 })
    }
    /**
     * Release 2.99.1 of this platform in `<prefix>/2.99.1`, from the built
     * tarball: its launcher, node-version and node/, with a `node` that
     * prints its path; `current` points at it.
     */
    const unpack = (prefix: string): string => {
      const dest = path.join(prefix, '2.99.1')
      mkdirSync(dest)
      execFileSync('tar', [
        '-xzf',
        path.join(releases['2.99.1']!, tarballName('2.99.1', here as never)),
        '-C',
        dest,
        '--strip-components=1',
        'mason-2.99.1/bin/masond',
        'mason-2.99.1/node-version',
        'mason-2.99.1/node',
      ])
      mkdirSync(path.join(dest, 'lib'))
      writeFileSync(path.join(dest, 'lib', 'cli.js'), 'process.exit(0)\n')
      printing(path.join(dest, 'node', 'bin', 'node'))
      symlinkSync('2.99.1', path.join(prefix, 'current'))
      return dest
    }
    /** Runs a release's launcher with sh, through `current`; what its `node` printed. */
    /** sh, and dash where the computer has it, as Debian's sh is. */
    const shells = ['sh', ...(existsSync('/bin/dash') ? ['/bin/dash'] : [])]
    const launch = (prefix: string, shell = 'sh'): string =>
      execFileSync(
        shell,
        [path.join(prefix, 'current', 'bin', 'masond'), 'help'],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } },
      ).trim()

    it('U7.1 ships node-version and node/, and the launcher adopts and chooses the runtime in each state', () => {
      const list = execFileSync(
        'tar',
        [
          '-tzf',
          path.join(releases['2.99.1']!, tarballName('2.99.1', here as never)),
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      )
      for (const entry of [
        'mason-2.99.1/node-version',
        'mason-2.99.1/node/bin/node',
      ])
        assert(list.includes(entry + '\n'), entry)

      for (const shell of shells) {
        // adopt: the release's real node/ goes to <prefix>/node/<v>.
        let prefix = fixturePrefix()
        let dest = unpack(prefix)
        assert.equal(
          readFileSync(path.join(dest, 'node-version'), 'utf8'),
          `${runtime}\n`,
        )
        assert.equal(
          launch(prefix, shell),
          `${prefix}/node/${runtime}/bin/node`,
        )
        assert.equal(
          readlinkSync(path.join(dest, 'node')),
          `../node/${runtime}`,
        )
        assert(
          statSync(path.join(prefix, 'node', runtime, 'bin', 'node')).isFile(),
        )
        // Adopted once: the next start runs the same shared path.
        assert.equal(
          launch(prefix, shell),
          `${prefix}/node/${runtime}/bin/node`,
        )

        // own-present: the shared one exists, so nothing moves.
        prefix = fixturePrefix()
        dest = unpack(prefix)
        printing(path.join(prefix, 'node', runtime, 'bin', 'node'))
        assert.equal(launch(prefix, shell), `${prefix}/2.99.1/node/bin/node`)
        assert(!lstatSync(path.join(dest, 'node')).isSymbolicLink())

        // symlinked: the release's node is the link to the shared one.
        prefix = fixturePrefix()
        dest = unpack(prefix)
        cpSync(path.join(dest, 'node'), path.join(prefix, 'node', runtime), {
          recursive: true,
        })
        rmSync(path.join(dest, 'node'), { recursive: true })
        symlinkSync(`../node/${runtime}`, path.join(dest, 'node'))
        assert.equal(
          launch(prefix, shell),
          `${prefix}/node/${runtime}/bin/node`,
        )

        // shared-only: the release has no node/.
        rmSync(path.join(dest, 'node'))
        assert.equal(
          launch(prefix, shell),
          `${prefix}/node/${runtime}/bin/node`,
        )
      }
    })

    it("U7.1 a launcher run under umask 077 leaves the shared node/ readable by the service's user", () => {
      for (const shell of shells) {
        const prefix = fixturePrefix()
        unpack(prefix)
        const masond = path.join(prefix, 'current', 'bin', 'masond')
        assert.equal(
          execFileSync(
            shell,
            ['-c', `umask 077; exec ${shell} "$0" help`, masond],
            {
              encoding: 'utf8',
              env: { PATH: '/usr/bin:/bin' },
            },
          ).trim(),
          `${prefix}/node/${runtime}/bin/node`,
        )
        assert.equal(statSync(path.join(prefix, 'node')).mode & 0o777, 0o755)
      }
    })

    it('U7.1 a launcher that cannot write the prefix runs the release’s own node/ and moves nothing', function () {
      if (process.getuid?.() === 0) this.skip()
      const prefix = fixturePrefix()
      const dest = unpack(prefix)
      chmodSync(prefix, 0o555)
      try {
        for (const shell of shells)
          assert.equal(launch(prefix, shell), `${prefix}/2.99.1/node/bin/node`)
      } finally {
        chmodSync(prefix, 0o755)
      }
      assert(!lstatSync(path.join(dest, 'node')).isSymbolicLink())
      assert.equal(existsSync(path.join(prefix, 'node')), false)
    })

    it('U7.1 a release outside an install prefix runs its own node/ and moves nothing', () => {
      for (const shell of shells) {
        // A tarball extracted to a folder with no current link beside it.
        let parent = fixturePrefix()
        let dest = unpack(parent)
        rmSync(path.join(parent, 'current'))
        const extracted = path.join(parent, 'mason-2.99.1')
        renameSync(dest, extracted)
        const run = (release: string): string =>
          execFileSync(shell, [path.join(release, 'bin', 'masond'), 'help'], {
            encoding: 'utf8',
            env: { PATH: '/usr/bin:/bin' },
          }).trim()
        assert.equal(run(extracted), `${extracted}/node/bin/node`)
        assert(!lstatSync(path.join(extracted, 'node')).isSymbolicLink())
        assert.equal(existsSync(path.join(parent, 'node')), false)
        // Beside a current link, but in a folder not named for its version.
        parent = fixturePrefix()
        dest = unpack(parent)
        const named = path.join(parent, 'mason-2.99.1')
        renameSync(dest, named)
        assert.equal(run(named), `${named}/node/bin/node`)
        assert.equal(existsSync(path.join(parent, 'node')), false)
      }
    })

    it('U7.9 a process running the release’s own node keeps spawning process.execPath after the launcher adopts', async () => {
      const prefix = fixturePrefix()
      const dest = unpack(prefix)
      const own = path.join(dest, 'node', 'bin', 'node')
      rmSync(own)
      copyFileSync(process.execPath, own, constants.COPYFILE_FICLONE)
      chmodSync(own, 0o755)
      // A Node built against a shared libnode (Homebrew's) finds it in ../lib.
      const libs = path.join(
        path.dirname(path.dirname(realpathSync(process.execPath))),
        'lib',
      )
      for (const name of existsSync(libs) ? readdirSync(libs) : [])
        if (name.startsWith('libnode')) {
          mkdirSync(path.join(dest, 'node', 'lib'), { recursive: true })
          copyFileSync(
            path.join(libs, name),
            path.join(dest, 'node', 'lib', name),
            constants.COPYFILE_FICLONE,
          )
        }
      // Waits for a line, then spawns its own process.execPath.
      const child = spawn(
        own,
        [
          '-e',
          `process.stdin.once('data', () => {
            const r = require('node:child_process').spawnSync(process.execPath, ['-e', 'process.exit(0)'])
            console.log(JSON.stringify({ execPath: process.execPath, status: r.status, error: r.error?.message }))
            process.exit(0)
          })
          console.log('ready')`,
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      )
      let out = ''
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString()
          if (out.includes('ready\n')) resolve()
        })
        // Once ready, this changes nothing.
        child.once('close', (code) => {
          reject(new Error(`The child exited ${code}`))
        })
      })
      const closed = new Promise<void>((resolve) =>
        child.on('close', () => resolve()),
      )
      await ready
      // The launcher adopts the runtime the child runs, and runs it from there.
      execFileSync('sh', [path.join(prefix, 'current', 'bin', 'masond')], {
        env: { PATH: '/usr/bin:/bin' },
      })
      assert.equal(readlinkSync(path.join(dest, 'node')), `../node/${runtime}`)
      child.stdin.write('go\n')
      await closed
      const answer = JSON.parse(out.split('\n')[1]!) as {
        execPath: string
        status: number | null
        error?: string
      }
      assert.equal(answer.execPath, own)
      assert.equal(answer.error, undefined)
      assert.equal(answer.status, 0)
    })

    /** A small release tarball: entry points, the launcher of `runtime`, a node printing its path, and `node-version` when `named`. */
    const tarball = async (
      version: string,
      options: {
        node?: string
        named?: boolean
        body?: string
        linked?: boolean
        /** Built under umask 002: the group can write its files. */
        shared?: boolean
      } = {},
    ): Promise<{
      file: string
      manifest: { version: string; platform: string; sha256: string }
    }> => {
      const node = options.node ?? runtime
      const source = root()
      const top = path.join(source, `mason-${version}`)
      for (const entry of ['bin/mason', 'bin/mason-engine', 'lib/cli.js']) {
        mkdirSync(path.dirname(path.join(top, entry)), { recursive: true })
        writeFileSync(path.join(top, entry), '#!/bin/sh\n', { mode: 0o755 })
      }
      writeFileSync(path.join(top, 'bin', 'masond'), launcherScript(node), {
        mode: 0o755,
      })
      if (options.linked === true) {
        printing(path.join(top, 'runtime', 'bin', 'node'), options.body)
        symlinkSync('runtime', path.join(top, 'node'))
      } else printing(path.join(top, 'node', 'bin', 'node'), options.body)
      if (options.named !== false)
        writeFileSync(path.join(top, 'node-version'), `${node}\n`)
      mkdirSync(path.join(top, 'release'))
      writeFileSync(path.join(top, 'release', 'install.sh'), 'exit 0\n')
      if (options.shared === true) execFileSync('chmod', ['-R', 'g+w,o+w', top])
      const file = path.join(source, `mason-${version}.tar.gz`)
      execFileSync('tar', ['-czf', file, '-C', source, `mason-${version}`])
      return {
        file,
        manifest: { version, platform: here, sha256: sha256(file) },
      }
    }
    const install = async (
      prefix: string,
      release: Awaited<ReturnType<typeof tarball>>,
      lines: string[] = [],
    ): Promise<void> => {
      await installTarball(
        release.file,
        { prefix, bindir: path.join(prefix, 'bin') },
        release.manifest,
        { log: (line) => lines.push(line) },
      )
    }

    it("U7.2 installTarball and renewRelease under umask 077 (a pool VM's first boot) leave all they install readable by the service's user", async () => {
      const top = fixturePrefix()
      const prefix = path.join(top, 'opt', 'mason')
      const before = process.umask(0o077)
      try {
        await install(prefix, await tarball('2.99.1'))
        assert.deepEqual(unreadable(path.join(top, 'opt')), [])
        await renewRelease(prefix, { changeable: () => undefined })
        assert.deepEqual(unreadable(path.join(top, 'opt')), [])
      } finally {
        process.umask(before)
      }
    })

    it('U7.2–U7.5 installTarball moves the runtime to node/<v>, links releases with the same one, leaves a different one, and adds a new version beside', async () => {
      const prefix = fixturePrefix()
      // A broken runtime of that version (no bin/node) is replaced.
      mkdirSync(path.join(prefix, 'node', runtime), { recursive: true })
      const lines: string[] = []
      // U7.2: the first install moves node/ to <prefix>/node/<v>.
      await install(prefix, await tarball('2.99.1'), lines)
      const shared = path.join(prefix, 'node', runtime)
      assert(statSync(path.join(shared, 'bin', 'node')).isFile())
      assert.equal(
        readlinkSync(path.join(prefix, '2.99.1', 'node')),
        `../node/${runtime}`,
      )
      assert.equal(launch(prefix), `${shared}/bin/node`)
      const inode = statSync(shared).ino
      const nodeInode = statSync(path.join(shared, 'bin', 'node')).ino

      // U7.3: a second release with the same runtime links to it.
      await install(prefix, await tarball('2.99.2'), lines)
      assert.equal(
        readlinkSync(path.join(prefix, '2.99.2', 'node')),
        `../node/${runtime}`,
      )
      assert.equal(statSync(shared).ino, inode)
      assert.equal(statSync(path.join(shared, 'bin', 'node')).ino, nodeInode)
      assert.equal(launch(prefix), `${shared}/bin/node`)
      assert.deepEqual(lines, [])

      // U7.4: a different runtime of the same version stays in its release.
      await install(
        prefix,
        await tarball('2.99.3', { body: '# another build\n' }),
        lines,
      )
      assert.deepEqual(lines, [
        `Node ${runtime} in ${prefix}/node differs from this release's: the release runs its own`,
      ])
      assert(!lstatSync(path.join(prefix, '2.99.3', 'node')).isSymbolicLink())
      assert.equal(statSync(path.join(shared, 'bin', 'node')).ino, nodeInode)
      assert.equal(launch(prefix), `${prefix}/2.99.3/node/bin/node`)

      // U7.5: a new Node version goes beside; v24.22.0 stays, as 2.99.3 names it.
      await install(
        prefix,
        await tarball('2.99.4', { node: 'v24.23.0' }),
        lines,
      )
      assert.deepEqual(readdirSync(path.join(prefix, 'node')).sort(), [
        runtime,
        'v24.23.0',
      ])
      assert.equal(
        readlinkSync(path.join(prefix, '2.99.4', 'node')),
        '../node/v24.23.0',
      )
      assert.equal(launch(prefix), `${prefix}/node/v24.23.0/bin/node`)
      assert.equal(statSync(shared).ino, inode)
    })

    it('U15 installTarball as root replaces a release, and a shared runtime, that another account can change', async () => {
      const prefix = fixturePrefix()
      const release = await tarball('2.99.1')
      await install(prefix, release)
      const program = path.join(prefix, '2.99.1', 'bin', 'masond')
      const node = path.join(prefix, 'node', runtime, 'bin', 'node')
      const inodes = (): number[] =>
        [program, node].map((file) => statSync(file).ino)
      const first = inodes()
      await install(prefix, release)
      assert.deepEqual(inodes(), first, 'installed already')
      // The files are this account's, which is not root.
      const euid = process.geteuid
      process.geteuid = (): number => 0
      try {
        await install(prefix, release)
      } finally {
        process.geteuid = euid
      }
      const again = inodes()
      assert.notEqual(again[0], first[0])
      assert.notEqual(again[1], first[1])
      assert.equal(launch(prefix), `${prefix}/node/${runtime}/bin/node`)
    })

    it('U15 renewRelease unpacks the current release again from the tarball it keeps, unless that is not root’s or not the one installed', async () => {
      const prefix = fixturePrefix()
      const release = await tarball('2.99.1')
      await install(prefix, release)
      const dest = path.join(prefix, '2.99.1')
      const kept = path.join(dest, 'release')
      // As the worker of Mason 2.17 or earlier left it.
      rmSync(kept, { recursive: true })
      await assert.rejects(
        renewRelease(prefix, { changeable: () => undefined }),
        /has no tarball/,
      )
      mkdirSync(kept)
      const file = path.join(kept, `mason-2.99.1-${here}.tar.gz`)
      cpSync(release.file, file)
      writeFileSync(path.join(kept, 'install.sh'), 'exit 0\n')
      const masond = path.join(dest, 'bin', 'masond')
      const shipped = readFileSync(masond, 'utf8')
      writeFileSync(masond, 'changed')
      const node = path.join(prefix, 'node', runtime, 'bin', 'node')
      const inode = statSync(node).ino
      // As this account the tarball is not root's.
      await assert.rejects(renewRelease(prefix), /user \d+ can change/)
      await renewRelease(prefix, {
        changeable: ([first]) =>
          first === path.join(prefix, 'node', runtime)
            ? { file: first, uid: 501 }
            : undefined,
      })
      assert.equal(readFileSync(masond, 'utf8'), shipped)
      assert.notEqual(statSync(node).ino, inode)
      assert.deepEqual(readdirSync(kept).sort(), [
        'install.sh',
        `mason-2.99.1-${here}.tar.gz`,
      ])
      assert.equal(launch(prefix), node)
      assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
      assert.deepEqual(
        readdirSync(prefix).filter((name) => name.includes('partial')),
        [],
      )
      writeFileSync(file, 'another')
      await assert.rejects(
        renewRelease(prefix, { changeable: () => undefined }),
        /is not the release that was installed/,
      )
      await assert.rejects(renewRelease(root()), /has no current release/)
    })

    it('U15 renewRelease leaves the current link that an update repointed while it worked', async () => {
      const prefix = fixturePrefix()
      await install(prefix, await tarball('2.99.2'))
      await install(prefix, await tarball('2.99.1'))
      const current = path.join(prefix, 'current')
      const link = (): number => lstatSync(current).ino
      const first = link()
      await renewRelease(prefix, { changeable: () => undefined })
      assert.equal(readlinkSync(current), '2.99.1')
      assert.notEqual(link(), first, 'made anew, so that it is root’s')
      await renewRelease(prefix, {
        changeable: ([asked]) => {
          // The last thing it asks about, once the release is unpacked.
          if (asked === path.join(prefix, 'node', runtime)) {
            rmSync(current)
            symlinkSync('2.99.2', current)
          }
          return undefined
        },
      })
      assert.equal(readlinkSync(current), '2.99.2')
    })

    it('U15 copies a tarball into a new file that no other account can read, and only from a regular file', async () => {
      const dir = root()
      const from = path.join(dir, 'from')
      const to = path.join(dir, 'to')
      writeFileSync(from, 'release', { mode: 0o644 })
      await copyAnew(from, to)
      assert.equal(readFileSync(to, 'utf8'), 'release')
      assert.equal(statSync(to).mode & 0o777, 0o600)
      await assert.rejects(copyAnew(from, to), /EEXIST/)
      const link = path.join(dir, 'link')
      symlinkSync(from, link)
      const fifo = path.join(dir, 'fifo')
      execFileSync('mkfifo', [fifo])
      const other = path.join(dir, 'other')
      await assert.rejects(copyAnew(link, other), /ELOOP/)
      await assert.rejects(copyAnew(fifo, other), /is not a regular file/)
      await assert.rejects(copyAnew(dir, other), /is not a regular file/)
      assert(!existsSync(other))
    })

    it('U15 installTarball keeps the tarball, its sums and install.sh in release/, and leaves no file others can write', async () => {
      const prefix = fixturePrefix()
      const release = await tarball('2.99.1', { shared: true })
      chmodSync(release.file, 0o600)
      await install(prefix, release)
      const dest = path.join(prefix, '2.99.1')
      const kept = path.join(dest, 'release')
      const name = `mason-2.99.1-${here}.tar.gz`
      assert.equal(sha256(path.join(kept, name)), release.manifest.sha256)
      assert.equal(statSync(path.join(kept, name)).mode & 0o777, 0o644)
      assert.equal(
        readFileSync(path.join(kept, 'SHA256SUMS'), 'utf8'),
        `${release.manifest.sha256}  ${name}\n${sha256(path.join(kept, 'install.sh'))}  install.sh\n`,
      )
      const writable = (dir: string): string[] =>
        readdirSync(dir, { recursive: true, encoding: 'utf8' })
          .map((file) => path.join(dir, file))
          .filter((file) => {
            const stat = lstatSync(file)
            return !stat.isSymbolicLink() && (stat.mode & 0o022) !== 0
          })
      assert.deepEqual(writable(dest), [])
      assert.deepEqual(writable(path.join(prefix, 'node')), [])
      // One that lacks release/ gets it; one that has it is left as it is.
      const inode = (): number => statSync(path.join(dest, 'bin')).ino
      const first = inode()
      await install(prefix, release)
      assert.equal(inode(), first)
      rmSync(kept, { recursive: true })
      await install(prefix, release)
      assert(existsSync(path.join(kept, 'install.sh')))
      await assert.rejects(
        installTarball(
          release.file,
          { prefix, bindir: path.join(prefix, 'bin') },
          { ...release.manifest, platform: '../x' },
        ),
        /Invalid release platform/,
      )
    })

    it('U9.13 a release that a master offers never takes the place of a later one, also one installed while it unpacks', async () => {
      const prefix = fixturePrefix()
      const current = path.join(prefix, 'current')
      const offer = async (
        release: Awaited<ReturnType<typeof tarball>>,
        foreign: (dir: string) => boolean = () => false,
      ): Promise<string> =>
        await installTarball(
          release.file,
          { prefix, bindir: path.join(prefix, 'bin') },
          release.manifest,
          { offered: true, foreign },
        )
      await install(prefix, await tarball('2.99.1'))
      const second = await tarball('2.99.2')
      const dest = path.join(prefix, '2.99.2')
      assert.equal(await offer(second), dest)
      assert.equal(readlinkSync(current), '2.99.2')
      // Another install makes 2.99.4 current while 2.99.3 unpacks.
      assert.equal(
        await offer(await tarball('2.99.3'), (dir) => {
          if (dir === path.join(prefix, 'node', runtime)) {
            cpSync(dest, path.join(prefix, '2.99.4'), {
              recursive: true,
              verbatimSymlinks: true,
            })
            rmSync(current)
            symlinkSync('2.99.4', current)
            // It is being installed again: away for a moment.
            const away = path.join(prefix, 'away')
            renameSync(path.join(prefix, '2.99.4'), away)
            setTimeout(() => {
              renameSync(away, path.join(prefix, '2.99.4'))
            }, 300)
          }
          return false
        }),
        path.join(prefix, '2.99.4'),
      )
      assert.equal(readlinkSync(current), '2.99.4')
      const inode = statSync(dest).ino
      assert.equal(await offer(second), path.join(prefix, '2.99.4'))
      assert.equal(readlinkSync(current), '2.99.4')
      assert.equal(statSync(dest).ino, inode)
      // A later one that is missing, or there in part, is not installed.
      for (const lost of ['lib', '.']) {
        rmSync(current)
        symlinkSync('2.99.4', current)
        rmSync(path.join(prefix, '2.99.4', lost), {
          recursive: true,
          force: true,
        })
        assert.equal(await offer(second), dest)
        assert.equal(readlinkSync(current), '2.99.2')
      }
      // Nor does an offer that waits for one overlook the next that is installed.
      rmSync(current)
      symlinkSync('2.99.4', current)
      cpSync(dest, path.join(prefix, '2.99.5'), {
        recursive: true,
        verbatimSymlinks: true,
      })
      let away = false
      assert.equal(
        await offer(second, (dir) => {
          // Asked between its two looks: 2.99.5 comes during the second.
          if (dir === dest && !away) {
            away = true
            setTimeout(() => {
              rmSync(current)
              symlinkSync('2.99.5', current)
            }, 300)
          }
          return false
        }),
        path.join(prefix, '2.99.5'),
      )
      assert.equal(readlinkSync(current), '2.99.5')
      for (const installed of ['3.0.0', '1.9.0']) {
        rmSync(current)
        symlinkSync(installed, current)
        await assert.rejects(
          offer(second),
          new RegExp(`2\\.99\\.2 is another major version than ${installed}`),
        )
        assert.equal(readlinkSync(current), installed)
      }
    })

    it('U15 installs that run at the same time leave one whole release and nothing half made', async () => {
      const prefix = fixturePrefix()
      const release = await tarball('2.99.1')
      const next = await tarball('2.99.2')
      for (const foreign of [
        (): boolean => false,
        // Root that replaces files of another account: each install does.
        (): boolean => true,
      ])
        await Promise.all(
          [release, release, release, next].map(
            async (each) =>
              await installTarball(
                each.file,
                { prefix, bindir: path.join(prefix, 'bin') },
                each.manifest,
                { foreign },
              ),
          ),
        )
      await Promise.all([
        renewRelease(prefix, { changeable: () => undefined }),
        renewRelease(prefix, { changeable: () => undefined }),
      ])
      for (const version of ['2.99.1', '2.99.2']) {
        const dest = path.join(prefix, version)
        assert.deepEqual(readdirSync(dest).sort(), [
          '.sha256',
          'bin',
          'lib',
          'node',
          'node-version',
          'release',
        ])
        assert.equal(
          readlinkSync(path.join(dest, 'node')),
          `../node/${runtime}`,
        )
      }
      assert.equal(launch(prefix), `${prefix}/node/${runtime}/bin/node`)
      assert.deepEqual(readdirSync(path.join(prefix, 'node')), [runtime])
      assert.deepEqual(
        readdirSync(prefix).filter((name) => name.includes('partial')),
        [],
      )
    })

    it('U7.7 installTarball never moves the runtime of a release without node-version, nor one whose node/ is a link', async () => {
      const prefix = fixturePrefix()
      await install(prefix, await tarball('2.98.0', { named: false }))
      assert(!lstatSync(path.join(prefix, '2.98.0', 'node')).isSymbolicLink())
      assert.equal(existsSync(path.join(prefix, 'node')), false)
      await install(prefix, await tarball('2.98.1', { linked: true }))
      assert.equal(readlinkSync(path.join(prefix, '2.98.1', 'node')), 'runtime')
      assert.equal(existsSync(path.join(prefix, 'node')), false)
      // The default log is the console's.
      const logged: string[] = []
      const log = console.log
      console.log = (line: string): void => {
        logged.push(line)
      }
      try {
        printing(path.join(prefix, 'node', runtime, 'bin', 'node'), '# other\n')
        const release = await tarball('2.98.2')
        await installTarball(
          release.file,
          { prefix, bindir: path.join(prefix, 'bin') },
          release.manifest,
        )
      } finally {
        console.log = log
      }
      assert.match(logged.join('\n'), /differs from this release's/)
    })
  })

  describe('install.sh', () => {
    let github: { server: Server; base: string }
    const tampered = new Set<string>()
    before(async () => {
      github = await serve(work, githubApi(releases, tampered))
    })
    after(() => {
      github.server.close()
    })
    const bash = async (
      args: string[],
      env: Record<string, string>,
      home: string,
    ): Promise<{ status: number; out: string }> =>
      await run(
        'bash',
        [path.join(releases['2.99.1']!, 'install.sh'), ...args],
        {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: home,
          TMPDIR: path.join(home, 'tmp'),
          MASON_GITHUB_API: github.base,
          ...env,
        },
      )

    it('U9.1 installs a release with a GitHub token, links mason and masond, runs without Node or npm, and is idempotent', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const first = await bash(
        ['--user', '--version', '2.99.1'],
        { GITHUB_TOKEN: 'read-token' },
        home,
      )
      assert.equal(first.status, 0, first.out)
      assert.match(
        first.out,
        /Installed Mason 2\.99\.1 in .*\.mason\/app\/2\.99\.1/,
      )
      // ~/.mason doubles as the node's data directory: private.
      assert.equal(statSync(path.join(home, '.mason')).mode & 0o777, 0o700)
      const link = path.join(home, '.local', 'bin', 'mason')
      const masond = path.join(home, '.local', 'bin', 'masond')
      assert.equal(
        readlinkSync(link),
        path.join(home, '.mason', 'app', 'current', 'bin', 'mason'),
      )
      assert.equal(
        readlinkSync(masond),
        path.join(home, '.mason', 'app', 'current', 'bin', 'masond'),
      )
      assert.match(first.out, /Linked .*\/mason\nLinked .*\/masond\n/)
      assert.equal(
        readlinkSync(path.join(home, '.mason', 'app', 'current')),
        '2.99.1',
      )
      // bin/masond runs lib/cli.js with the release's own Node; PATH has no
      // node at all.
      const help = await run(masond, ['help'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.equal(help.status, 0, help.out)
      assert.match(help.stdout, /masond worker \[options\]/)
      const version = await run(link, ['--version'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.equal(version.status, 0, version.out)
      assert.match(version.stdout, /^mason 2\.99\.1 \(fake Go binary/)
      // mason hands the lifecycle to the masond beside it.
      const handed = await run(link, ['help'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.equal(handed.stdout, help.stdout)
      assert.equal(
        readFileSync(
          path.join(home, '.mason', 'app', '2.99.1', 'release', 'SHA256SUMS'),
          'utf8',
        ),
        readFileSync(path.join(releases['2.99.1']!, 'SHA256SUMS'), 'utf8'),
      )
      const again = await bash(
        ['--user', '--version', '2.99.1'],
        { GITHUB_TOKEN: 'read-token' },
        home,
      )
      assert.equal(again.status, 0)
      assert.match(again.out, /already installed/)
      const latest = await bash(
        ['--user'],
        { GITHUB_TOKEN: 'read-token' },
        home,
      )
      assert.match(latest.out, /Installed Mason 2\.99\.2/)
      assert.equal(
        readlinkSync(path.join(home, '.mason', 'app', 'current')),
        '2.99.2',
      )
    })

    it('U7.8 lays out the shared node/<v>/, keeps its path on a reinstall, and leaves a different runtime in the release', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      const env = { MASON_PREFIX: prefix, MASON_BIN: bin }
      const first = await bash(['--version', '2.99.1'], env, home)
      assert.equal(first.status, 0, first.out)
      const shared = path.join(prefix, 'node', 'v24.22.0')
      assert(statSync(path.join(shared, 'bin', 'node')).isFile())
      assert.equal(
        readlinkSync(path.join(prefix, '2.99.1', 'node')),
        '../node/v24.22.0',
      )
      const inode = statSync(path.join(shared, 'bin', 'node')).ino
      // The next release ships the same runtime: the same path and inode.
      const second = await bash(['--version', '2.99.2'], env, home)
      assert.equal(second.status, 0, second.out)
      assert.equal(
        readlinkSync(path.join(prefix, '2.99.2', 'node')),
        '../node/v24.22.0',
      )
      assert.equal(statSync(path.join(shared, 'bin', 'node')).ino, inode)
      assert.deepEqual(readdirSync(path.join(prefix, 'node')), ['v24.22.0'])
      // masond runs on the shared runtime.
      const help = await run(path.join(bin, 'masond'), ['help'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.equal(help.status, 0, help.out)
      assert.match(help.stdout, /masond worker \[options\]/)
      // A reinstall of the same release changes nothing.
      const again = await bash(['--version', '2.99.2'], env, home)
      assert.match(again.out, /already installed/)
      assert.equal(statSync(path.join(shared, 'bin', 'node')).ino, inode)

      // A different runtime of that version already in the prefix stays,
      // and the release keeps its own.
      const other = path.join(root(), 'opt')
      mkdirSync(path.join(other, 'node', 'v24.22.0', 'bin'), {
        recursive: true,
      })
      writeFileSync(
        path.join(other, 'node', 'v24.22.0', 'bin', 'node'),
        '#!/bin/sh\n',
      )
      const differs = await bash(
        ['--version', '2.99.1'],
        { MASON_PREFIX: other, MASON_BIN: path.join(home, 'bin2') },
        home,
      )
      assert.equal(differs.status, 0, differs.out)
      assert.match(
        differs.out,
        new RegExp(
          `Node v24\\.22\\.0 in ${other}/node differs from this release's: the release runs its own\n`,
        ),
      )
      assert(!lstatSync(path.join(other, '2.99.1', 'node')).isSymbolicLink())
    })

    it('U15 as root, unpacks files as root’s and installs again a release and a runtime that another account can change', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      // Root, as far as the script can tell; what it installs is this account's.
      const tools = path.join(home, 'tools')
      mkdirSync(tools)
      const log = path.join(home, 'tar.log')
      writeFileSync(path.join(tools, 'id'), '#!/bin/sh\necho 0\n', {
        mode: 0o755,
      })
      writeFileSync(
        path.join(tools, 'tar'),
        `#!/bin/sh\necho "$*" >> '${log}'\nexec /usr/bin/env -i PATH=/usr/bin:/bin tar "$@"\n`,
        { mode: 0o755 },
      )
      const env = { MASON_PREFIX: prefix, MASON_BIN: path.join(home, 'bin') }
      const first = await bash(['--version', '2.99.1'], env, home)
      assert.equal(first.status, 0, first.out)
      const masond = path.join(prefix, '2.99.1', 'bin', 'masond')
      const node = path.join(prefix, 'node', 'v24.22.0', 'bin', 'node')
      const shipped = readFileSync(masond, 'utf8')
      const inode = statSync(node).ino
      writeFileSync(masond, 'changed')
      // Without root the installer owns the files, and leaves them.
      const same = await bash(['--version', '2.99.1'], env, home)
      assert.match(same.out, /already installed/)
      assert.equal(readFileSync(masond, 'utf8'), 'changed')
      const again = await bash(
        ['--version', '2.99.1'],
        { ...env, PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin` },
        home,
      )
      assert.equal(again.status, 0, again.out)
      assert.match(again.out, /Installed Mason 2\.99\.1 in/)
      assert.equal(readFileSync(masond, 'utf8'), shipped)
      assert.notEqual(statSync(node).ino, inode)
      assert.match(readFileSync(log, 'utf8'), /-xzf .* --no-same-owner/)
    })

    it('U15 links again when another installer put its link there in between', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      const tools = path.join(home, 'tools')
      mkdirSync(tools)
      const log = path.join(home, 'ln.log')
      // ln removes the old link, then finds the other installer's: once a link.
      writeFileSync(
        path.join(tools, 'ln'),
        `#!/bin/sh
[ "$1" = -sfn ] || exec /bin/ln "$@"
touch '${log}'
if ! grep -qxF "$3" '${log}'; then
  echo "$3" >> '${log}'
  /bin/ln "$@"
  echo "ln: $3: File exists" >&2
  exit 1
fi
[ -z "$BROKEN" ] || { echo "ln: $3: Permission denied" >&2; exit 1; }
exec /bin/ln "$@"
`,
        { mode: 0o755 },
      )
      const env = {
        MASON_PREFIX: prefix,
        MASON_BIN: bin,
        PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
      }
      const done = await bash(['--version', '2.99.1'], env, home)
      assert.equal(done.status, 0, done.out)
      assert.doesNotMatch(done.out, /File exists/)
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
        path.join(prefix, 'current'),
        path.join(bin, 'mason'),
        path.join(bin, 'masond'),
      ])
      assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
      assert.equal(
        readlinkSync(path.join(bin, 'masond')),
        path.join(prefix, 'current', 'bin', 'masond'),
      )
      // One that cannot be made at all ends the installer, with ln's reason.
      const broken = await bash(
        ['--version', '2.99.1'],
        { ...env, BROKEN: '1' },
        home,
      )
      assert.equal(broken.status, 1, broken.out)
      assert.match(
        broken.out,
        /install\.sh: could not link .*current: ln: .*Permission denied/,
      )
    })

    it('U15 keeps its own files when another installer puts a directory there in between and takes it away again', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const tools = path.join(home, 'tools')
      mkdirSync(tools)
      // Before the move into $PLACE another installer's directory is there, and
      // right after it that is moved away, with all in it: once.
      writeFileSync(
        path.join(tools, 'mv'),
        `#!/bin/sh
to=$2
[ ! -d "$2" ] || to=$2/\${1##*/}
if [ "$to" = "$PLACE" ] && [ ! -e "$PLACE" ] && [ ! -e "$PLACE.taken" ]; then
  mkdir "$PLACE"
  : > "$PLACE/other"
  /bin/mv "$@"
  status=$?
  /bin/mv "$PLACE" "$PLACE.taken"
  exit $status
fi
exec /bin/mv "$@"
`,
        { mode: 0o755 },
      )
      const dest = path.join(prefix, '2.99.1')
      const shared = path.join(prefix, 'node', 'v24.22.0')
      for (const place of [shared, dest]) {
        const { status, out } = await bash(
          ['--version', '2.99.1'],
          {
            MASON_PREFIX: prefix,
            MASON_BIN: path.join(home, 'bin'),
            PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
            PLACE: place,
          },
          home,
        )
        assert.equal(status, 0, out)
        assert.deepEqual(readdirSync(`${place}.taken`), ['other'])
        assert(existsSync(path.join(shared, 'bin', 'node')))
        assert(existsSync(path.join(dest, 'bin', 'masond')))
        assert.deepEqual(
          readdirSync(prefix).filter((name) => name.includes('partial')),
          [],
        )
        rmSync(prefix, { recursive: true })
      }
    })

    it('U15 under umask 077, leaves all it installs readable by the service’s user', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const opt = path.join(home, 'opt')
      const before = process.umask(0o077)
      try {
        const done = await bash(
          ['--version', '2.99.1'],
          {
            MASON_PREFIX: path.join(opt, 'mason'),
            MASON_BIN: path.join(opt, 'bin'),
          },
          home,
        )
        assert.equal(done.status, 0, done.out)
      } finally {
        process.umask(before)
      }
      assert.deepEqual(unreadable(opt), [])
    })

    it('U15 fails, and changes nothing, when the release or the runtime there cannot be replaced', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const tools = path.join(home, 'tools')
      mkdirSync(tools)
      // A directory that cannot be renamed, as one with an immutable flag.
      writeFileSync(
        path.join(tools, 'mv'),
        '#!/bin/sh\n[ "$1" != "$STUCK" ] || exit 1\nexec /bin/mv "$@"\n',
        { mode: 0o755 },
      )
      const attempt = async (
        stuck: string,
      ): Promise<{ status: number; out: string }> =>
        await bash(
          ['--version', '2.99.2'],
          {
            MASON_PREFIX: prefix,
            MASON_BIN: path.join(home, 'bin'),
            PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
            STUCK: stuck,
          },
          home,
        )
      const kept = (dir: string): void => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, 'old'), 'old')
      }
      mkdirSync(prefix)
      symlinkSync('2.99.1', path.join(prefix, 'current'))
      const dest = path.join(prefix, '2.99.2')
      const shared = path.join(prefix, 'node', 'v24.22.0')
      for (const [stuck, message] of [
        [shared, /could not replace the Node\.js runtime in /],
        [dest, /could not replace the release in /],
      ] as const) {
        kept(stuck)
        const { status, out } = await attempt(stuck)
        assert.equal(status, 1, out)
        assert.match(out, message)
        assert.doesNotMatch(out, /Installed Mason/)
        assert.deepEqual(readdirSync(stuck), ['old'])
        assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
        assert.deepEqual(
          readdirSync(prefix).filter((name) => name.includes('partial')),
          [],
        )
        rmSync(stuck, { recursive: true })
      }
    })

    it('U15 puts back the release or the runtime it moved aside when it ends before the new one is in its place', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const tools = path.join(home, 'tools')
      mkdirSync(tools)
      // The move of the new directory into $PLACE does not happen: it fails,
      // or the installer is interrupted there. The next move there does.
      writeFileSync(
        path.join(tools, 'mv'),
        `#!/bin/sh
to=$2
[ ! -d "$2" ] || to=$2/\${1##*/}
if [ "$to" = "$PLACE" ] && [ ! -e "$PLACE" ] && [ ! -e "$PLACE.ended" ]; then
  : > "$PLACE.ended"
  [ "$ENDS" = fails ] || kill -s "$ENDS" $PPID
  [ "$ENDS" != INT ] || kill -s INT $$
  exit 1
fi
[ "$BACK" != stuck ] || [ "$to" != "$PLACE" ] || exit 1
exec /bin/mv "$@"
`,
        { mode: 0o755 },
      )
      // Deleting the half-made release fails when told to.
      writeFileSync(
        path.join(tools, 'rm'),
        `#!/bin/sh
case "$BACK $*" in "undeleted "*.partial) exit 1 ;; esac
exec /bin/rm "$@"
`,
        { mode: 0o755 },
      )
      const attempt = async (
        place: string,
        ends: string,
        back = '',
      ): Promise<{ status: number; out: string }> =>
        await bash(
          ['--version', '2.99.2'],
          {
            MASON_PREFIX: prefix,
            MASON_BIN: path.join(home, 'bin'),
            PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
            PLACE: place,
            ENDS: ends,
            BACK: back,
          },
          home,
        )
      const partials = (): string[] =>
        readdirSync(prefix).filter((name) => name.includes('partial'))
      mkdirSync(prefix)
      symlinkSync('2.99.1', path.join(prefix, 'current'))
      const dest = path.join(prefix, '2.99.2')
      const shared = path.join(prefix, 'node', 'v24.22.0')
      for (const place of [shared, dest])
        for (const ends of ['fails', 'TERM', 'INT']) {
          mkdirSync(place, { recursive: true })
          writeFileSync(path.join(place, 'old'), 'old')
          const { status, out } = await attempt(place, ends)
          assert.notEqual(status, 0, out)
          assert(existsSync(`${place}.ended`), `${place} ${ends}: ${out}`)
          assert.doesNotMatch(out, /Installed Mason/)
          assert.deepEqual(readdirSync(place), ['old'], `${ends}: ${out}`)
          assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
          assert.deepEqual(partials(), [])
          assert.deepEqual(readdirSync(path.join(home, 'tmp')), [])
          rmSync(place, { recursive: true })
          rmSync(`${place}.ended`)
        }
      // Nor does it matter to them that what it unpacked cannot be deleted.
      for (const place of [shared, dest]) {
        rmSync(place, { recursive: true, force: true })
        mkdirSync(place, { recursive: true })
        writeFileSync(path.join(place, 'old'), 'old')
        const { status, out } = await attempt(place, 'fails', 'undeleted')
        assert.notEqual(status, 0, out)
        assert(existsSync(`${place}.ended`), out)
        assert.deepEqual(readdirSync(place), ['old'], out)
        assert.deepEqual(readdirSync(path.join(home, 'tmp')), [])
        for (const name of partials())
          rmSync(path.join(prefix, name), { recursive: true })
        rmSync(place, { recursive: true })
        rmSync(`${place}.ended`)
      }
      // One that cannot be put back is kept, and it says where.
      mkdirSync(dest)
      writeFileSync(path.join(dest, 'old'), 'old')
      const { status, out } = await attempt(dest, 'fails', 'stuck')
      assert.equal(status, 1, out)
      const [aside, ...others] = partials()
      assert.deepEqual(others, [])
      assert(
        out.includes(`could not put ${dest} back; it is in ${prefix}/${aside}`),
      )
      assert.deepEqual(readdirSync(path.join(prefix, aside!)), ['old'])
    })

    it('U15 a release that the helper of Mason 2.17 unpacked is corrected by its own mason update', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const dest = path.join(prefix, '2.99.2')
      const tarball = path.join(
        releases['2.99.2']!,
        tarballName('2.99.2', here as never),
      )
      // What that helper did: no release/ of its own, and the builder's modes.
      mkdirSync(dest, { recursive: true })
      execFileSync('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1'])
      writeFileSync(path.join(dest, '.sha256'), sha256(tarball) + '\n')
      symlinkSync('2.99.2', path.join(prefix, 'current'))
      assert.deepEqual(readdirSync(path.join(dest, 'release')), ['install.sh'])
      await assert.rejects(
        renewRelease(prefix, { changeable: () => undefined }),
        /has no tarball/,
      )
      // The command itself; the services it would restart are a stand-in's.
      const before = { ...process.env }
      Object.assign(process.env, {
        HOME: home,
        TMPDIR: path.join(home, 'tmp'),
        MASON_GITHUB_API: github.base,
        MASON_BIN: path.join(home, 'bin'),
      })
      const ran: string[][] = []
      const out = io({
        install: () => ({ kind: 'system', appRoot: dest, prefix }),
        processes: () => [],
        system: () =>
          ({
            platform: 'linux',
            euid: 0,
            exists: () => false,
            run: (command: string, args: string[]) => {
              ran.push([command, ...args])
            },
          }) as unknown as ServiceSystem,
      })
      try {
        assert.equal(await nodeMain(['update'], out), 0, out.errors.join('\n'))
      } finally {
        for (const name of ['HOME', 'TMPDIR', 'MASON_GITHUB_API', 'MASON_BIN'])
          if (before[name] == null) delete process.env[name]
          else process.env[name] = before[name]
      }
      assert.equal(ran.length, 3)
      assert.deepEqual(readdirSync(path.join(dest, 'release')).sort(), [
        'SHA256SUMS',
        'install.sh',
        tarballName('2.99.2', here as never),
      ])
      await renewRelease(prefix, { changeable: () => undefined })
      // With no install.sh at all, the message names a command that works.
      rmSync(path.join(dest, 'release'), { recursive: true })
      assert.equal(await nodeMain(['update'], out), 1)
      assert.match(
        out.errors.join('\n'),
        /Install the release again: curl -fsSL https:\/\/github\.com\/EdgeApp\/mason\/releases\/latest\/download\/install\.sh \| sudo bash$/,
      )
    })

    it('U15 installers that run at the same time leave one whole release, and files only their owner writes', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const env = { MASON_PREFIX: prefix, MASON_BIN: path.join(home, 'bin') }
      const before = process.umask(0o002)
      try {
        const file = path.join(
          releases['2.99.1']!,
          tarballName('2.99.1', here as never),
        )
        // A worker's push beside the updaters: another program's install.
        const push = async (): Promise<string> => {
          // Until an install.sh works in the prefix.
          while (!existsSync(prefix))
            await new Promise((resolve) => setTimeout(resolve, 5))
          return await installTarball(
            file,
            { prefix, bindir: path.join(home, 'bin') },
            { version: '2.99.1', platform: here, sha256: sha256(file) },
            { log: () => undefined },
          )
        }
        const [done] = await Promise.all([
          Promise.all(
            [1, 2, 3].map(
              async () => await bash(['--version', '2.99.1'], env, home),
            ),
          ),
          push(),
          push(),
        ])
        for (const each of done) assert.equal(each.status, 0, each.out)
      } finally {
        process.umask(before)
      }
      const dest = path.join(prefix, '2.99.1')
      assert.deepEqual(
        readdirSync(prefix).filter((name) => name.includes('partial')),
        [],
      )
      assert.deepEqual(
        readdirSync(dest).filter((name) => name.startsWith('2.99.1')),
        [],
      )
      assert.deepEqual(readdirSync(path.join(prefix, 'node')), ['v24.22.0'])
      assert.equal(readlinkSync(path.join(dest, 'node')), '../node/v24.22.0')
      assert(
        !existsSync(path.join(prefix, 'node', 'v24.22.0', 'node')),
        'no runtime inside the runtime',
      )
      const writable = execFileSync(
        'find',
        [
          path.join(dest, 'bin'),
          path.join(dest, 'lib'),
          path.join(prefix, 'node', 'v24.22.0'),
          '!',
          '-type',
          'l',
          '(',
          '-perm',
          '-020',
          '-o',
          '-perm',
          '-002',
          ')',
        ],
        { encoding: 'utf8' },
      )
      assert.equal(writable, '')
      // One whose tarball is gone is installed again.
      rmSync(path.join(dest, 'release'), { recursive: true })
      const again = await bash(['--version', '2.99.1'], env, home)
      assert.match(again.out, /Installed Mason 2\.99\.1 in/)
      assert(existsSync(path.join(dest, 'release', 'install.sh')))
    })

    it('U9.1 installs from the public releases with no token, needs one for a private repository, refuses a mismatch, and has no host install', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const openHome = root()
      mkdirSync(path.join(openHome, 'tmp'))
      const open = await bash(['--user'], {}, openHome)
      assert.equal(open.status, 0, open.out)
      assert.match(open.out, /Installed Mason 2\.99\.2/)
      const none = await bash(
        ['--user'],
        { MASON_REPO: 'example/private-mason' },
        home,
      )
      assert.notEqual(none.status, 0)
      assert.match(
        none.out,
        /example\/private-mason has no latest release \(a private repository needs GITHUB_TOKEN, or 'gh auth login'\)/,
      )
      const wrong = await bash(['--user'], { GITHUB_TOKEN: 'other' }, home)
      assert.match(wrong.out, /has no latest release this token can read/)
      tampered.add(tarballName('2.99.2', here as never))
      try {
        const bad = await bash(['--user'], { GITHUB_TOKEN: 'read-token' }, home)
        assert.notEqual(bad.status, 0)
        assert.match(bad.out, /checksum mismatch .*refusing to install it/)
        assert.equal(
          existsSync(path.join(home, '.mason', 'app', '2.99.2')),
          false,
        )
      } finally {
        tampered.clear()
      }
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      const system = await bash(
        [],
        { MASON_PREFIX: prefix, MASON_BIN: bin },
        home,
      )
      assert.equal(system.status, 0, system.out)
      assert.match(system.out, /Installed Mason 2\.99\.2 in .*\/opt\/2\.99\.2/)
      assert.match(system.out, /sudo masond worker --install/)
      assert.equal(
        readlinkSync(path.join(bin, 'mason')),
        path.join(prefix, 'current', 'bin', 'mason'),
      )
      assert.equal(
        readlinkSync(path.join(bin, 'masond')),
        path.join(prefix, 'current', 'bin', 'masond'),
      )
      assert.match(
        (await bash(['--bogus'], {}, home)).out,
        /unknown option --bogus/,
      )
      // Mason installs only from its GitHub release, never from a host.
      assert.match(
        (await bash(['--from', 'https://builds.example.test'], {}, home)).out,
        /unknown option --from/,
      )
      assert.match(
        (
          await bash(
            ['--user', '--version', '9.9.9'],
            { GITHUB_TOKEN: 'read-token' },
            home,
          )
        ).out,
        /has no 9\.9\.9 release this token can read\n/,
      )
      // A token never appears in what install.sh prints.
      const leaked = await bash(
        ['--user'],
        { GITHUB_TOKEN: 'secret-token-x' },
        home,
      )
      assert(!leaked.out.includes('secret-token-x'), leaked.out)
    })

    it('U9.1 installs a system release with no HOME, as a droplet’s first boot runs it', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      // cloud-init runs a droplet's user data with no HOME in its environment.
      const installed = await run(
        'bash',
        [path.join(releases['2.99.1']!, 'install.sh'), '--version', '2.99.1'],
        {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          TMPDIR: path.join(home, 'tmp'),
          MASON_GITHUB_API: github.base,
          MASON_PREFIX: prefix,
          MASON_BIN: bin,
        },
      )
      assert.equal(installed.status, 0, installed.out)
      assert.match(
        installed.out,
        /Installed Mason 2\.99\.1 in .*\/opt\/2\.99\.1/,
      )
      assert.equal(
        readlinkSync(path.join(bin, 'masond')),
        path.join(prefix, 'current', 'bin', 'masond'),
      )
    })

    it('U9.1 installs and starts a role in one command, as root through sudo, and uninstalls it keeping the data', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      // Stands in for sudo: records what it would run as root.
      const record = path.join(home, 'sudo.log')
      const sudo = path.join(home, 'fake-sudo')
      writeFileSync(sudo, `#!/bin/sh\necho "$*" >> '${record}'\n`)
      chmodSync(sudo, 0o755)
      const env = { MASON_PREFIX: prefix, MASON_BIN: bin, MASON_SUDO: sudo }
      const master = await bash(
        ['master', '--worker', '--port', '9500'],
        env,
        home,
      )
      assert.equal(master.status, 0, master.out)
      assert.match(master.out, /Installed Mason 2\.99\.2 in .*\/opt\/2\.99\.2/)
      assert.doesNotMatch(master.out, /Next:/)
      assert.equal(
        readFileSync(record, 'utf8'),
        `${path.join(bin, 'masond')} master --install --worker --port 9500\n`,
      )
      const worker = await bash(['--version', '2.99.1', 'worker'], env, home)
      assert.equal(worker.status, 0, worker.out)
      assert.match(
        readFileSync(record, 'utf8'),
        new RegExp(`${path.join(bin, 'masond')} worker --install\\n$`),
      )
      // A service needs root; --user installs only the program.
      assert.match(
        (await bash(['--user', 'host'], env, home)).out,
        /a host service needs root: leave out --user/,
      )
      assert.match(
        (await bash(['uninstall'], env, home)).out,
        /uninstall needs the role/,
      )
      assert.match(
        (await bash(['worker', 'uninstall'], env, home)).out,
        /uninstall comes before the role/,
      )
      writeFileSync(path.join(home, '.mason-data'), 'kept')
      const removed = await bash(['uninstall', 'worker'], env, home)
      assert.equal(removed.status, 0, removed.out)
      assert.match(
        readFileSync(record, 'utf8'),
        new RegExp(
          `${path.join(prefix, 'current', 'bin', 'masond')} worker --uninstall\\n$`,
        ),
      )
      assert.match(
        removed.out,
        new RegExp(
          `Removed Mason from ${prefix}, ${path.join(bin, 'mason')} and ${path.join(bin, 'masond')}; the worker's data directory is kept\\.`,
        ),
      )
      assert.equal(existsSync(prefix), false)
      assert.equal(existsSync(path.join(bin, 'mason')), false)
      assert.equal(existsSync(path.join(bin, 'masond')), false)
      assert(existsSync(path.join(home, '.mason-data')))
      // A 1.x install has only mason, which ran the service: it uninstalls.
      const old = path.join(home, 'old')
      mkdirSync(path.join(old, '1.2.2'), { recursive: true })
      writeFileSync(path.join(old, '1.2.2', 'mason'), '#!/bin/sh\n', {
        mode: 0o755,
      })
      symlinkSync('1.2.2', path.join(old, 'current'))
      mkdirSync(path.join(home, 'oldbin'))
      symlinkSync(
        path.join(old, 'current', 'mason'),
        path.join(home, 'oldbin', 'mason'),
      )
      const oldRemoved = await bash(
        ['uninstall', 'worker'],
        { ...env, MASON_PREFIX: old, MASON_BIN: path.join(home, 'oldbin') },
        home,
      )
      assert.equal(oldRemoved.status, 0, oldRemoved.out)
      assert.match(
        readFileSync(record, 'utf8'),
        new RegExp(
          `${path.join(old, 'current', 'mason')} worker --uninstall\\n$`,
        ),
      )
      assert.deepEqual(readdirSync(path.join(home, 'oldbin')), [])
      assert.equal(existsSync(old), false)
      // Nothing that is not a Mason install is removed.
      mkdirSync(path.join(home, 'other'))
      const refused = await bash(
        ['uninstall', 'worker'],
        { ...env, MASON_PREFIX: path.join(home, 'other') },
        home,
      )
      assert.notEqual(refused.status, 0)
      assert.match(refused.out, /is not a Mason install/)
      assert(existsSync(path.join(home, 'other')))
    })

    it('U9.1 installs the udm-conditioner role from the -any tarball checked against SHA256SUMS.udm, runs its setup, and uninstalls keeping the prefix', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'persistent-udm')
      const bin = path.join(home, 'bin')
      const record = path.join(home, 'sudo.log')
      const sudo = path.join(home, 'fake-sudo')
      writeFileSync(sudo, `#!/bin/sh\necho "$*" >> '${record}'\n`)
      chmodSync(sudo, 0o755)
      const env = { MASON_PREFIX: prefix, MASON_BIN: bin, MASON_SUDO: sudo }
      // A tarball that does not match SHA256SUMS.udm is refused before
      // anything is written under the prefix.
      tampered.add(udmTarballName('2.99.2'))
      try {
        const bad = await bash(
          ['udm-conditioner', '--ifaces', 'br5:test1'],
          env,
          home,
        )
        assert.notEqual(bad.status, 0)
        assert.match(
          bad.out,
          /checksum mismatch for mason-udm-conditioner-2\.99\.2-any\.tar\.gz: refusing to install it/,
        )
        assert.deepEqual(existsSync(prefix) ? readdirSync(prefix) : [], [])
        assert(!existsSync(record), 'no setup ran')
      } finally {
        tampered.clear()
      }
      // With a recording sudo: the release lands in <prefix>/releases/<v>,
      // and the words after the role go to its setup, as root.
      const installed = await bash(
        ['udm-conditioner', '--ifaces', 'br5:test1,br6:test2'],
        env,
        home,
      )
      assert.equal(installed.status, 0, installed.out)
      const dest = path.join(prefix, 'releases', '2.99.2')
      assert.match(
        installed.out,
        new RegExp(
          `Installed the Mason UDM conditioner 2\\.99\\.2 in ${dest}\n`,
        ),
      )
      assert.equal(
        readFileSync(record, 'utf8'),
        `${dest}/bin/mason-udm-conditioner setup --ifaces br5:test1,br6:test2\n`,
      )
      // setup points current; install.sh links nothing.
      assert.deepEqual(readdirSync(prefix), ['releases'])
      assert(!existsSync(bin), 'no links')
      assert.deepEqual(readdirSync(dest).sort(), [
        '.sha256',
        'LICENSE',
        'NOTICE',
        'README.md',
        'bin',
        'lib',
        'pyproject.toml',
        'release',
        'share',
      ])
      assert.deepEqual(readdirSync(path.join(dest, 'release')).sort(), [
        'SHA256SUMS.udm',
        'install.sh',
        udmTarballName('2.99.2'),
      ])
      assert.equal(
        execFileSync('find', [prefix, '-name', 'python*'], {
          encoding: 'utf8',
        }),
        '',
      )
      // Run again, the release is kept and setup runs again.
      const again = await bash(['udm-conditioner'], env, home)
      assert.equal(again.status, 0, again.out)
      assert.match(
        again.out,
        /The Mason UDM conditioner 2\.99\.2 is already installed in /,
      )
      assert.match(
        readFileSync(record, 'utf8'),
        new RegExp(`${dest}/bin/mason-udm-conditioner setup\\n$`),
      )
      // A system install, as a master's is.
      for (const flag of ['--user', '--cli']) {
        const refused = await bash([flag, 'udm-conditioner'], env, home)
        assert.equal(refused.status, 1, refused.out)
        assert.match(
          refused.out,
          flag === '--user'
            ? /a udm-conditioner service needs root: leave out --user/
            : /--cli installs only the command line: a udm-conditioner service/,
        )
      }
      // With a pass-through sudo and a temporary gateway root, setup really
      // runs: current, env and the unit appear under the root.
      const gateway = path.join(home, 'gateway')
      const systemctl = path.join(home, 'systemctl')
      const calls = path.join(home, 'systemctl.log')
      writeFileSync(systemctl, `#!/bin/sh\necho "$*" >> '${calls}'\n`)
      chmodSync(systemctl, 0o755)
      const passThrough = path.join(home, 'pass-sudo')
      writeFileSync(passThrough, '#!/bin/sh\nexec "$@"\n')
      chmodSync(passThrough, 0o755)
      const persist = path.join(gateway, 'persistent', 'mason-udm-conditioner')
      const real = {
        MASON_PREFIX: persist,
        MASON_BIN: bin,
        MASON_SUDO: passThrough,
        MASON_UDM_ROOT: gateway,
        MASON_UDM_SYSTEMCTL: systemctl,
      }
      const setup = await bash(
        ['udm-conditioner', '--ifaces', 'br5:test1'],
        real,
        home,
      )
      assert.equal(setup.status, 0, setup.out)
      assert.match(setup.out, /Pairing key: masonudm1:[\w-]{43}\.[\w-]{43}\n/)
      assert.match(setup.out, /There is no \/data\/on_boot\.d/)
      assert.equal(
        readlinkSync(path.join(persist, 'current')),
        path.join('releases', '2.99.2'),
      )
      assert.match(
        readFileSync(path.join(persist, 'env'), 'utf8'),
        /^COND_IFACES=br5:test1$/m,
      )
      const unit = path.join(
        gateway,
        'etc',
        'systemd',
        'system',
        'mason-udm-conditioner.service',
      )
      assert.match(
        readFileSync(unit, 'utf8'),
        new RegExp(
          `ExecStart=${persist}/current/bin/mason-udm-conditioner serve`,
        ),
      )
      assert.match(
        readFileSync(calls, 'utf8'),
        /^restart mason-udm-conditioner$/m,
      )
      // With unifi-common's /data/on_boot.d, running it again (an upgrade in
      // place) adds the boot hook, and uninstall removes it.
      const bootDir = path.join(gateway, 'data', 'on_boot.d')
      mkdirSync(bootDir, { recursive: true })
      const hooked = await bash(['udm-conditioner'], real, home)
      assert.equal(hooked.status, 0, hooked.out)
      const hook = path.join(bootDir, '10-mason-udm-conditioner.sh')
      assert.equal(statSync(hook).mode & 0o777, 0o755)
      assert.match(hooked.out, /Installed the boot hook /)
      const removed = await bash(['uninstall', 'udm-conditioner'], real, home)
      assert.equal(removed.status, 0, removed.out)
      assert(!existsSync(unit), 'the unit is removed')
      assert(!existsSync(hook), 'the boot hook is removed')
      for (const kept of ['current', 'cert.pem', 'key.pem', 'env', 'state'])
        assert(existsSync(path.join(persist, kept)), kept)
      assert.match(removed.out, /is kept/)
      const notInstalled = await bash(
        ['uninstall', 'udm-conditioner'],
        { ...real, MASON_PREFIX: path.join(home, 'nothing') },
        home,
      )
      assert.equal(notInstalled.status, 1)
      assert.match(notInstalled.out, /is not a Mason UDM conditioner install/)
    })

    it('U9.1 --cli installs only the CLI archive under its own prefix, checked against SHA256SUMS.cli, and links only mason', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const cli = await bash(
        ['--cli', '--user', '--version', '2.99.1'],
        { GITHUB_TOKEN: 'read-token' },
        home,
      )
      assert.equal(cli.status, 0, cli.out)
      const prefix = path.join(home, '.mason', 'cli')
      assert.match(
        cli.out,
        new RegExp(
          `Installed the Mason CLI 2\\.99\\.1 in ${prefix}/2\\.99\\.1`,
        ),
      )
      assert.match(cli.out, /mason login <master URL>/)
      assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
      const bin = path.join(home, '.local', 'bin')
      assert.deepEqual(readdirSync(bin), ['mason'])
      assert.equal(
        readlinkSync(path.join(bin, 'mason')),
        path.join(prefix, 'current', 'bin', 'mason'),
      )
      // The archive's files, its digest, and the copy mason update runs.
      assert.deepEqual(readdirSync(path.join(prefix, '2.99.1')).sort(), [
        '.sha256',
        'LICENSE',
        'NOTICE',
        'bin',
        'drivers',
        'release',
      ])
      assert.deepEqual(
        readdirSync(path.join(prefix, '2.99.1', 'release')).sort(),
        [
          'SHA256SUMS.cli',
          'install.sh',
          cliArchiveName('2.99.1', here as never),
        ],
      )
      assert.equal(
        readFileSync(path.join(prefix, '2.99.1', '.sha256'), 'utf8').trim(),
        sha256(
          path.join(
            releases['2.99.1']!,
            cliArchiveName('2.99.1', here as never),
          ),
        ),
      )
      const version = await run(path.join(bin, 'mason'), ['--version'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.match(version.stdout, /^mason 2\.99\.1 \(fake Go binary/)
      assert(
        !existsSync(path.join(home, '.mason', 'app')),
        'no service install',
      )
      const again = await bash(
        ['--cli', '--user', '--version', '2.99.1'],
        { GITHUB_TOKEN: 'read-token' },
        home,
      )
      assert.match(again.out, /already installed/)
      // --print-version names the release it would install, the latest or
      // the one asked for, and installs nothing.
      for (const [args, printed] of [
        [[], '2.99.2'],
        [['--version', '2.99.1'], '2.99.1'],
      ] as const) {
        const resolved = await bash(
          ['--cli', '--user', '--print-version', ...args],
          { GITHUB_TOKEN: 'read-token' },
          home,
        )
        assert.equal(resolved.status, 0, resolved.out)
        assert.equal(resolved.out, `${printed}\n`)
      }
      assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
      assert.deepEqual(readdirSync(prefix).sort(), ['2.99.1', 'current'])
      const roleRefused = await bash(['--print-version', 'worker'], {}, home)
      assert.equal(roleRefused.status, 1)
      assert.match(
        roleRefused.out,
        /--print-version installs and uninstalls nothing/,
      )
      // A system CLI install takes its own prefix.
      const system = await bash(
        ['--cli'],
        {
          MASON_PREFIX: path.join(home, 'opt-cli'),
          MASON_BIN: path.join(home, 'usr-bin'),
        },
        home,
      )
      assert.equal(system.status, 0, system.out)
      assert.equal(
        readlinkSync(path.join(home, 'opt-cli', 'current')),
        '2.99.2',
      )
      assert.deepEqual(readdirSync(path.join(home, 'usr-bin')), ['mason'])
      // Uninstalling a service beside it keeps the CLI's mason link.
      const sudo = path.join(home, 'fake-sudo')
      writeFileSync(sudo, '#!/bin/sh\n')
      chmodSync(sudo, 0o755)
      const service = {
        MASON_PREFIX: path.join(home, 'opt-service'),
        MASON_BIN: path.join(home, 'usr-bin'),
        MASON_SUDO: sudo,
      }
      assert.equal((await bash([], service, home)).status, 0)
      assert.equal(
        (
          await bash(
            ['--cli'],
            {
              MASON_PREFIX: path.join(home, 'opt-cli'),
              MASON_BIN: path.join(home, 'usr-bin'),
            },
            home,
          )
        ).status,
        0,
      )
      const serviceRemoved = await bash(['uninstall', 'worker'], service, home)
      assert.equal(serviceRemoved.status, 0, serviceRemoved.out)
      assert.match(
        serviceRemoved.out,
        /Removed Mason from .*\/opt-service and .*\/usr-bin\/masond;/,
      )
      assert.equal(
        readlinkSync(path.join(home, 'usr-bin', 'mason')),
        path.join(home, 'opt-cli', 'current', 'bin', 'mason'),
      )
      // --cli uninstall removes the CLI install and its link.
      const cliRemoved = await bash(
        ['--cli', 'uninstall'],
        {
          MASON_PREFIX: path.join(home, 'opt-cli'),
          MASON_BIN: path.join(home, 'usr-bin'),
        },
        home,
      )
      assert.equal(cliRemoved.status, 0, cliRemoved.out)
      assert.match(
        cliRemoved.out,
        /Removed the Mason CLI from .*\/opt-cli and .*\/usr-bin\/mason\./,
      )
      assert.deepEqual(readdirSync(path.join(home, 'usr-bin')), [])
      assert(!existsSync(path.join(home, 'opt-cli')))
      // --cli runs no service.
      for (const role of ['master', 'worker', 'host']) {
        const refused = await bash(['--cli', role], {}, home)
        assert.equal(refused.status, 1)
        assert.match(
          refused.out,
          new RegExp(
            `--cli installs only the command line: a ${role} service needs the full release`,
          ),
        )
      }
      // A tampered CLI archive does not match SHA256SUMS.cli.
      tampered.add(cliArchiveName('2.99.2', here as never))
      try {
        const bad = await bash(['--cli', '--user'], {}, home)
        assert.notEqual(bad.status, 0)
        assert.match(
          bad.out,
          /checksum mismatch for mason-cli-2\.99\.2-.*: refusing to install it/,
        )
        assert(!existsSync(path.join(prefix, '2.99.2')))
      } finally {
        tampered.clear()
      }
    })

    it('U9.1 a 1.x install updated to this layout keeps its service program working through the root mason link', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      const prefix = path.join(home, 'opt')
      const bin = path.join(home, 'bin')
      // A 1.x release: the mason launcher at its root, which units run as
      // <prefix>/current/mason, and the one link.
      mkdirSync(path.join(prefix, '1.2.2'), { recursive: true })
      writeFileSync(
        path.join(prefix, '1.2.2', 'mason'),
        '#!/bin/sh\necho 1.x\n',
        {
          mode: 0o755,
        },
      )
      writeFileSync(path.join(prefix, '1.2.2', '.sha256'), 'digest\n')
      symlinkSync('1.2.2', path.join(prefix, 'current'))
      mkdirSync(bin)
      symlinkSync(
        path.join(prefix, 'current', 'mason'),
        path.join(bin, 'mason'),
      )
      const updated = await bash(
        ['--version', '2.99.1'],
        { MASON_PREFIX: prefix, MASON_BIN: bin },
        home,
      )
      assert.equal(updated.status, 0, updated.out)
      assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
      assert.equal(
        readlinkSync(path.join(bin, 'mason')),
        path.join(prefix, 'current', 'bin', 'mason'),
      )
      // What a 1.x unit runs reaches masond: help is masond's.
      const unit = await run(path.join(prefix, 'current', 'mason'), ['help'], {
        PATH: '/usr/bin:/bin',
        HOME: home,
      })
      assert.equal(unit.status, 0, unit.out)
      assert.match(unit.stdout, /masond worker \[options\]/)
      // The 1.x release is still there, and a runningInstall of either is a release.
      assert.deepEqual(runningInstall(path.join(prefix, '1.2.2'), home), {
        kind: 'user',
        appRoot: path.join(prefix, '1.2.2'),
        prefix,
        bindir: path.join(home, '.local', 'bin'),
      })
      assert.deepEqual(
        runningInstall(path.join(prefix, '2.99.1'), '/nowhere'),
        {
          kind: 'system',
          appRoot: path.join(prefix, '2.99.1'),
          prefix,
        },
      )
    })

    it('U9.1 installs a 1.x release, which has only the root mason, as a 1.x master asks for its own version', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      // A 1.x release: one tarball whose root mason launcher also runs the
      // service, no bin/ and no masond.
      const out = path.join(work, 'out', '1.2.2')
      const top = path.join(work, 'old-layout', 'mason-1.2.2')
      mkdirSync(top, { recursive: true })
      writeFileSync(path.join(top, 'mason'), '#!/bin/sh\necho "1.x $*"\n', {
        mode: 0o755,
      })
      mkdirSync(out, { recursive: true })
      const tarball = tarballName('1.2.2', here as never)
      execFileSync('tar', [
        '-czf',
        path.join(out, tarball),
        '-C',
        path.dirname(top),
        'mason-1.2.2',
      ])
      cpSync(
        path.join(releases['2.99.1']!, 'install.sh'),
        path.join(out, 'install.sh'),
      )
      writeFileSync(
        path.join(out, 'SHA256SUMS'),
        `${sha256(path.join(out, tarball))}  ${tarball}\n`,
      )
      releases['1.2.2'] = out
      try {
        const prefix = path.join(home, 'opt')
        const bin = path.join(home, 'bin')
        // A newer install's masond link, which a 1.x release cannot keep.
        mkdirSync(bin)
        symlinkSync(
          path.join(prefix, 'current', 'bin', 'masond'),
          path.join(bin, 'masond'),
        )
        const record = path.join(home, 'sudo.log')
        const sudo = path.join(home, 'fake-sudo')
        writeFileSync(sudo, `#!/bin/sh\n"$@" >> '${record}'\n`)
        chmodSync(sudo, 0o755)
        const env = { MASON_PREFIX: prefix, MASON_BIN: bin, MASON_SUDO: sudo }
        const installed = await bash(['--version', '1.2.2'], env, home)
        assert.equal(installed.status, 0, installed.out)
        assert.match(installed.out, /Installed Mason 1\.2\.2/)
        assert.match(installed.out, /mason help/)
        assert.deepEqual(readdirSync(bin), ['mason'])
        assert.equal(
          readlinkSync(path.join(bin, 'mason')),
          path.join(prefix, 'current', 'mason'),
        )
        const ran = await run(path.join(bin, 'mason'), ['--version'], {
          PATH: '/usr/bin:/bin',
        })
        assert.equal(ran.stdout, '1.x --version\n')
        // Again with the role, as a 1.x master's pools run it: mason runs
        // the service, and the already-installed release is kept.
        const worker = await bash(['--version', '1.2.2', 'worker'], env, home)
        assert.equal(worker.status, 0, worker.out)
        assert.match(worker.out, /Mason 1\.2\.2 is already installed/)
        assert.equal(readFileSync(record, 'utf8'), '1.x worker --install\n')
      } finally {
        delete releases['1.2.2']
      }
    })

    it('U9.1 mason update installs the newer release and keeps the data directory', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      assert.equal(
        (
          await bash(
            ['--user', '--version', '2.99.1'],
            { GITHUB_TOKEN: 'read-token' },
            home,
          )
        ).status,
        0,
      )
      const data = path.join(home, '.mason', 'data-kept')
      mkdirSync(data, { recursive: true })
      writeFileSync(path.join(data, 'keep.txt'), 'kept')
      const prefix = path.join(home, '.mason', 'app')
      // Older installs, and a failed one, that the update clears away.
      for (const old of ['0.0.8', '0.0.9', '0.1.0.partial']) {
        mkdirSync(path.join(prefix, old), { recursive: true })
        writeFileSync(path.join(prefix, old, 'mason'), '#!/bin/sh\n')
        writeFileSync(path.join(prefix, old, '.sha256'), 'digest\n')
        const day = new Date(Date.UTC(2026, 0, 1))
        utimesSync(path.join(prefix, old), day, day)
      }
      const ran: string[][] = []
      // The root helper still runs an old release until it is restarted.
      let helper = `/bin/sh ${prefix}/0.0.9/mason helper --user paul`
      const saved = { ...process.env }
      Object.assign(process.env, {
        HOME: home,
        TMPDIR: path.join(home, 'tmp'),
        GITHUB_TOKEN: 'read-token',
        MASON_GITHUB_API: github.base,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      })
      try {
        const out = io({
          install: () => ({
            kind: 'user',
            appRoot: path.join(prefix, '2.99.1'),
            prefix,
            bindir: path.join(home, '.local', 'bin'),
          }),
          system: () =>
            ({
              platform: 'darwin',
              euid: 0,
              exists: (file: string) =>
                file === '/Library/LaunchDaemons/app.mason.helper.plist',
              run: (command: string, args: string[]) => {
                ran.push([command, ...args])
                if (args.at(-1) === 'system/app.mason.helper')
                  helper = `/bin/sh ${prefix}/2.99.2/mason helper --user paul`
              },
            }) as unknown as ServiceSystem,
          processes: () => [helper],
          // A helper from before it was asked to restart itself.
          helperRequest: async () => {
            throw new Error('shell is not a helper operation')
          },
        })
        assert.equal(await nodeMain(['update'], out), 0, out.errors.join('\n'))
        assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.2')
        // Only the new release and the one that ran before it stay, beside
        // the Node runtime they share.
        assert.deepEqual(readdirSync(prefix).sort(), [
          '2.99.1',
          '2.99.2',
          'current',
          'node',
        ])
        assert.match(
          out.lines.join('\n'),
          /Removed older releases: .*0\.0\.8.*/,
        )
        // The helper restarts after the services, before older releases go.
        assert.deepEqual(
          ran.map((call) => call[3]),
          [
            `gui/${process.getuid!()}/app.mason.master`,
            `gui/${process.getuid!()}/app.mason.worker`,
            `gui/${process.getuid!()}/app.mason.host`,
            'system/app.mason.helper',
          ],
        )
        assert.match(
          out.lines.join('\n'),
          /Restarted the privileged helper into the new release\./,
        )
        assert.equal(readFileSync(path.join(data, 'keep.txt'), 'utf8'), 'kept')
        assert.match(out.lines.join('\n'), /data directories are unchanged/)
        const checkout = io({
          install: () => ({ kind: 'checkout', appRoot: repo }),
        })
        assert.equal(await nodeMain(['update'], checkout), 1)
        assert.match(checkout.errors.join(''), /source checkout/)
      } finally {
        for (const key of Object.keys(process.env))
          if (!(key in saved)) delete process.env[key]
        Object.assign(process.env, saved)
      }
    })

    it('U1.2 mason update --request installs the requested version once and refuses a bad one', async () => {
      const home = root()
      mkdirSync(path.join(home, 'tmp'))
      assert.equal(
        (
          await bash(
            ['--user', '--version', '2.99.1'],
            { GITHUB_TOKEN: 'read-token' },
            home,
          )
        ).status,
        0,
      )
      const prefix = path.join(home, '.mason', 'app')
      const request = path.join(home, 'update-request.json')
      const saved = { ...process.env }
      Object.assign(process.env, {
        HOME: home,
        TMPDIR: path.join(home, 'tmp'),
        GITHUB_TOKEN: 'read-token',
        MASON_GITHUB_API: github.base,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      })
      const update = async (
        args: string[],
        helper: {
          euid?: number
          installed?: boolean
          answers?: boolean
          systemctl?: boolean
        } = {},
      ): Promise<{ status: number; out: ReturnType<typeof io> }> => {
        const out = io({
          version: '2.99.1',
          install: () => ({
            kind: 'user',
            appRoot: path.join(prefix, '2.99.1'),
            prefix,
            bindir: path.join(home, '.local', 'bin'),
          }),
          system: () =>
            ({
              platform: 'linux',
              euid: helper.euid ?? 0,
              exists: (file: string) =>
                file === '/etc/systemd/system/mason-helper.service' &&
                helper.installed !== false,
              run: (command: string, args: string[]) => {
                ran.push([command, ...args])
                if (
                  args.at(-1) === 'mason-helper' &&
                  helper.systemctl === false
                )
                  throw new Error('exit 1')
              },
            }) as unknown as ServiceSystem,
          helperRequest: async (socket, op, _args, timeout) => {
            asked.push([socket, op, String(timeout)])
            if (helper.answers === false)
              throw new Error('connect EACCES /run/mason/helper.sock')
            return { restarting: true }
          },
        })
        return { status: await nodeMain(['update', ...args], out), out }
      }
      const ran: string[][] = []
      const asked: string[][] = []
      try {
        writeFileSync(request, '{"version":"2.99.2 --user"}')
        const refused = await update(['--request', request])
        assert.equal(refused.status, 1)
        assert.match(refused.out.errors.join(''), /not a release version/)
        assert(!existsSync(request))
        const missing = await update(['--request', request])
        assert.equal(missing.status, 1)
        assert.match(missing.out.errors.join(''), /No update request/)
        writeFileSync(request, '{"version":"2.99.2"}')
        const both = await update(['--request', request, '--version', '2.99.2'])
        assert.equal(both.status, 1)
        assert.match(both.out.errors.join(''), /not both/)
        // An older one never goes back.
        for (const version of ['2.99.1', '0.1.0']) {
          writeFileSync(request, JSON.stringify({ version }))
          const same = await update(['--request', request])
          assert.equal(same.status, 0)
          assert.match(same.out.lines.join('\n'), /Already on 2\.99\.1/)
          assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.1')
        }
        writeFileSync(request, '{"version":"2.99.2","at":1}')
        const updated = await update(['--request', request])
        assert.equal(updated.status, 0, updated.out.errors.join('\n'))
        assert(!existsSync(request))
        assert.equal(readlinkSync(path.join(prefix, 'current')), '2.99.2')
        // The updater restarts the services, then asks the root helper to
        // restart once what it is doing is done.
        const services = [
          ['systemctl', 'try-restart', 'mason-master'],
          ['systemctl', 'try-restart', 'mason-worker'],
          ['systemctl', 'try-restart', 'mason-host'],
        ]
        assert.deepEqual(ran, services)
        assert.deepEqual(asked, [
          ['/run/mason/helper.sock', 'helper.restart', '10000'],
        ])
        assert.match(
          updated.out.lines.join('\n'),
          /The privileged helper restarts into the new release once the requests it is serving are done\./,
        )
        const again = async (
          helper: Parameters<typeof update>[1],
        ): Promise<string> => {
          ran.length = 0
          asked.length = 0
          writeFileSync(request, '{"version":"2.99.2","at":2}')
          const result = await update(['--request', request], helper)
          assert.equal(result.status, 0, result.out.errors.join('\n'))
          return result.out.lines.join('\n')
        }
        // A helper that does not answer, not as root: said, not claimed.
        assert.match(
          await again({ euid: 1000, answers: false }),
          /Could not restart the privileged helper: it did not take the request \(connect EACCES \/run\/mason\/helper\.sock\), and restarting its service needs root\. Run sudo systemctl try-restart mason-helper\./,
        )
        assert.deepEqual(ran, services)
        // As root, its service is restarted; when that fails too, it is said.
        assert.match(
          await again({ answers: false }),
          /Restarted the privileged helper into the new release\./,
        )
        assert.deepEqual(ran.at(-1), [
          'systemctl',
          'try-restart',
          'mason-helper',
        ])
        assert.match(
          await again({ answers: false, systemctl: false }),
          /Could not restart the privileged helper: .*systemctl failed \(exit 1\)\./,
        )
        // No helper installed: nothing asked, nothing said.
        const none = await again({ installed: false })
        assert.deepEqual(asked, [])
        assert.doesNotMatch(none, /privileged helper/)
      } finally {
        for (const key of Object.keys(process.env))
          if (!(key in saved)) delete process.env[key]
        Object.assign(process.env, saved)
      }
    })
  })

  it('U9.14 stores releases only when SHA256SUMS matches, and serves one as current', async () => {
    const dir = root()
    const db = new MasterDatabase(new DatabaseSync(path.join(dir, 'm.sqlite')))
    migrateMaster(db.db)
    mkdirSync(path.join(dir, 'id'))
    const identity = loadIdentity(path.join(dir, 'id'))
    const store = new Releases(
      db,
      path.join(dir, 'releases'),
      identity,
      '2.99.2',
    )
    assert.equal(store.current(), undefined)
    // Today's Releases takes a folder of this layout: the CLI archives and
    // SHA256SUMS.cli beside the service tarballs are not in SHA256SUMS, so
    // it stores only what a 1.x master would.
    const stored = (version: string): string[] =>
      readdirSync(path.join(dir, 'releases', version)).sort()
    const serviceFiles = (version: string): string[] =>
      [
        'SHA256SUMS',
        'install.sh',
        ...fixturePlatforms.map((p) => tarballName(version, p as never)),
      ].sort()
    assert(existsSync(path.join(releases['2.99.1']!, 'SHA256SUMS.cli')))
    assert.equal(await store.add(releases['2.99.1']!), '2.99.1')
    assert.deepEqual(stored('2.99.1'), serviceFiles('2.99.1'))
    assert.equal(
      store.current(),
      undefined,
      'the master’s own version is not stored yet',
    )
    assert.throws(
      () => store.setCurrent('0.2.0'),
      /0\.2\.0 is not in the store/,
    )
    store.setCurrent('2.99.1')
    assert.equal(store.current(), '2.99.1')
    assert.deepEqual(store.list(), [
      {
        version: '2.99.1',
        platforms: fixturePlatforms,
        current: true,
      },
    ])
    const bad = path.join(dir, 'bad')
    mkdirSync(bad)
    // Every file but this platform's tarball, which is then missing.
    for (const name of [
      'SHA256SUMS',
      'install.sh',
      ...fixturePlatforms
        .filter((platform) => platform !== here)
        .map((platform) => tarballName('2.99.2', platform as never)),
    ])
      writeFileSync(
        path.join(bad, name),
        readFileSync(path.join(releases['2.99.2']!, name)),
      )
    await assert.rejects(store.add(bad), /listed in SHA256SUMS but missing/)
    writeFileSync(
      path.join(bad, tarballName('2.99.2', here as never)),
      'tampered',
    )
    await assert.rejects(store.add(bad), /does not match SHA256SUMS/)
    // A platform the store holds that GitHub's release lacks.
    const extra = (
      ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'] as const
    ).find(
      (platform) =>
        !existsSync(
          path.join(releases['2.99.2']!, tarballName('2.99.2', platform)),
        ),
    )!
    const local = path.join(dir, 'local-2.99.2')
    mkdirSync(local)
    const localFiles: Record<string, string> = {
      'install.sh': '#!/bin/bash\n',
      [tarballName('2.99.2', extra)]: 'local tarball',
    }
    for (const [name, text] of Object.entries(localFiles))
      writeFileSync(path.join(local, name), text)
    writeFileSync(
      path.join(local, 'SHA256SUMS'),
      Object.entries(localFiles)
        .map(
          ([name, text]) =>
            `${createHash('sha256').update(text).digest('hex')}  ${name}`,
        )
        .join('\n') + '\n',
    )
    assert.equal(await store.add(local), '2.99.2')
    const github = await serve(work, githubApi(releases))
    try {
      // The fake GitHub API serves every file of the folder, CLI archives too.
      assert.equal(
        await store.fetch('v2.99.2', 'read-token', dir, github.base),
        '2.99.2',
      )
      // The service files only, never the CLI archives, beside the platform
      // the store held that GitHub's release lacks.
      assert.deepEqual(
        stored('2.99.2'),
        [...serviceFiles('2.99.2'), tarballName('2.99.2', extra)].sort(),
      )
      // The fetch adds GitHub's platforms beside the stored one, and keeps it.
      assert(store.platforms('2.99.2').includes(extra))
      assert(store.platforms('2.99.2').includes(here))
      assert.equal(
        readFileSync(
          path.join(store.root, '2.99.2', tarballName('2.99.2', extra)),
          'utf8',
        ),
        'local tarball',
      )
      // Two fetches of one tag at once each use their own scratch directory,
      // and neither leaves it behind.
      assert.deepEqual(
        await Promise.all([
          store.fetch('v2.99.2', 'read-token', dir, github.base),
          store.fetch('v2.99.2', 'read-token', dir, github.base),
        ]),
        ['2.99.2', '2.99.2'],
      )
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.startsWith('release-')),
        [],
      )
      await assert.rejects(
        store.fetch('v2.99.2', 'wrong', dir, github.base),
        /GitHub answered 401/,
      )
      await assert.rejects(
        store.fetch('bad tag', 'read-token', dir, github.base),
        /Invalid tag/,
      )
      // Another repository is asked for its own releases; none named is refused.
      await assert.rejects(
        store.fetch(
          'v2.99.2',
          undefined,
          dir,
          github.base,
          'example/private-mason',
        ),
        /GitHub answered 404/,
      )
      await assert.rejects(
        store.fetch('v2.99.2', 'read-token', dir, github.base, 'not a repo'),
        /Name the repository/,
      )
      assert.equal(repository, 'EdgeApp/mason')
      assert.equal(
        releasesRepository({ version: '1', repository: 'github:a/b' }),
        'a/b',
      )
      assert.equal(
        releasesRepository({
          version: '1',
          repository: 'github:a/b',
          masonReleases: 'a/b-releases',
        }),
        'a/b-releases',
      )
      for (const [given, name] of [
        ['https://github.com/a/b.git', 'a/b'],
        ['git@github.com:a/b.git', 'a/b'],
        ['github:a/b', 'a/b'],
        ['https://gitlab.example.test/a/b.git', undefined],
      ] as const)
        assert.equal(repositoryName(given), name)
      assert.equal(repositoryName({ url: 'https://github.com/c/d' }), 'c/d')
      assert.equal(repositoryName(undefined), undefined)
    } finally {
      github.server.close()
    }
    db.db.prepare("DELETE FROM meta WHERE key='release_current'").run()
    assert.equal(
      store.current(),
      '2.99.2',
      'with nothing set, the master’s own stored version is current',
    )
    const signed = (await store.signed('2.99.2', 'linux-x64'))!
    assert(verifyRelease(signed, signed.signature, identity.publicKey))
    assert.equal(await store.signed('2.99.2', 'windows-x64'), undefined)
    // The copy install.sh leaves beside an install has only its own platform.
    const own = new Releases(db, path.join(dir, 'own'), identity, '2.99.1')
    const appRoot = path.join(dir, 'app')
    mkdirSync(path.join(appRoot, 'release'), { recursive: true })
    for (const name of [
      'SHA256SUMS',
      'install.sh',
      tarballName('2.99.1', here as never),
    ])
      writeFileSync(
        path.join(appRoot, 'release', name),
        readFileSync(path.join(releases['2.99.1']!, name)),
      )
    assert.equal(await own.importOwn(appRoot), '2.99.1')
    assert.deepEqual(own.list()[0]!.platforms, [here])
    assert.equal(await own.importOwn(appRoot), undefined)
  })

  describe('the privileged helper', () => {
    const user = {
      name: process.env.USER ?? 'paul',
      uid: process.getuid!(),
      gid: process.getgid!(),
      home: '/tmp',
    }
    const context = (
      dir: string,
    ): HelperContext & {
      ran: string[][]
      restarted: number
      restarts: string[]
      signed: boolean
    } => {
      const out = {
        platform: 'darwin' as const,
        user,
        paths: {
          keyFile: path.join(dir, 'Mason', 'master.pub'),
          prefix: path.join(dir, 'opt'),
          bindir: path.join(dir, 'bin'),
          applications: path.join(dir, 'Applications'),
          work: path.join(dir, 'work'),
          homebrew: path.join(dir, 'homebrew'),
        },
        ran: [] as string[][],
        restarted: 0,
        restarts: [] as string[],
        signed: true,
        async run(
          command: string,
          args: string[],
          options: {
            asUser?: boolean
            env?: Record<string, string>
            cwd?: string
          } = {},
        ): Promise<{ stdout: string; stderr: string }> {
          out.ran.push([
            command,
            ...args,
            ...(options.asUser ? ['(as user)'] : []),
            ...(options.env?.DEVELOPER_DIR == null
              ? []
              : [`DEVELOPER_DIR=${options.env.DEVELOPER_DIR}`]),
          ])
          if (command === 'pkgutil')
            return {
              stdout: out.signed
                ? 'Status: signed Apple Software\n'
                : 'Status: no signature\n',
              stderr: '',
            }
          if (command === 'xip')
            mkdirSync(path.join(options.cwd!, 'Xcode.app', 'Contents'), {
              recursive: true,
            })
          if (command === 'softwareupdate' && args[0] === '--list')
            return {
              stdout: '* Label: Command Line Tools for Xcode-26.1\n',
              stderr: '',
            }
          return { stdout: '', stderr: '' }
        },
        async restartService(): Promise<void> {
          out.restarted++
          out.restarts.push('worker')
        },
        async restartHelper(): Promise<void> {
          out.restarts.push('helper')
        },
      }
      return out
    }

    it('U9.2 keeps the first master key and installs only releases that key signed, of the same major and not older', async () => {
      const dir = root()
      const ctx = context(dir)
      mkdirSync(path.join(dir, 'master'))
      mkdirSync(path.join(dir, 'other'))
      const master = loadIdentity(path.join(dir, 'master'))
      const other = loadIdentity(path.join(dir, 'other'))
      const spki = (key: typeof master.publicKey): string =>
        key.export({ type: 'spki', format: 'der' }).toString('base64')
      const tarball = path.join(
        releases['2.99.2']!,
        tarballName('2.99.2', here as never),
      )
      const manifest = {
        version: '2.99.2',
        platform: here,
        sha256: sha256(tarball),
      }
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball,
            manifest,
            signature: signRelease(manifest, master.privateKey),
          },
          ctx,
        ),
        /No master key is set/,
      )
      assert.deepEqual(
        await perform('key.set', { publicKey: spki(master.publicKey) }, ctx),
        { stored: true },
      )
      assert.deepEqual(
        await perform('key.set', { publicKey: spki(master.publicKey) }, ctx),
        { stored: false },
      )
      await assert.rejects(
        perform('key.set', { publicKey: spki(other.publicKey) }, ctx),
        /already set; replace it with sudo mason worker --new-key/,
      )
      await assert.rejects(
        perform('key.set', { publicKey: 'nonsense' }, ctx),
        /Not a public key/,
      )
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball,
            manifest,
            signature: signRelease(manifest, other.privateKey),
          },
          ctx,
        ),
        /does not verify with the master key/,
      )
      const installed = (await perform(
        'release.install',
        {
          tarball,
          manifest,
          signature: signRelease(manifest, master.privateKey),
        },
        ctx,
      )) as Json
      assert.equal(installed.installed, path.join(ctx.paths.prefix, '2.99.2'))
      assert.equal(
        readlinkSync(path.join(ctx.paths.prefix, 'current')),
        '2.99.2',
      )
      for (const program of ['mason', 'masond'])
        assert.equal(
          readlinkSync(path.join(ctx.paths.bindir, program)),
          path.join(ctx.paths.prefix, 'current', 'bin', program),
        )
      // The service restarts a second after the answer, then the helper itself.
      assert.equal(ctx.restarted, 0)
      await new Promise((resolve) => setTimeout(resolve, 1200))
      assert.equal(ctx.restarted, 1)
      assert.deepEqual(ctx.restarts, ['worker', 'helper'])
      const older = {
        ...manifest,
        version: '2.99.1',
        sha256: sha256(
          path.join(releases['2.99.1']!, tarballName('2.99.1', here as never)),
        ),
      }
      const offer = {
        tarball: path.join(
          releases['2.99.1']!,
          tarballName('2.99.1', here as never),
        ),
        manifest: older,
      }
      await assert.rejects(
        perform(
          'release.install',
          { ...offer, signature: signRelease(older, other.privateKey) },
          ctx,
        ),
        /does not verify with the master key/,
      )
      // A later release is installed: it stays, and both restart into it.
      assert.deepEqual(
        await perform(
          'release.install',
          { ...offer, signature: signRelease(older, master.privateKey) },
          ctx,
        ),
        { installed: path.join(ctx.paths.prefix, '2.99.2') },
      )
      assert.equal(
        readlinkSync(path.join(ctx.paths.prefix, 'current')),
        '2.99.2',
      )
      assert(!existsSync(path.join(ctx.paths.prefix, '2.99.1')))
      await new Promise((resolve) => setTimeout(resolve, 1200))
      assert.deepEqual(ctx.restarts, ['worker', 'helper', 'worker', 'helper'])
      const next = { ...manifest, version: '3.0.0' }
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball,
            manifest: next,
            signature: signRelease(next, master.privateKey),
          },
          ctx,
        ),
        /another major version/,
      )
      const lie = { ...manifest, sha256: 'a'.repeat(64) }
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball,
            manifest: lie,
            signature: signRelease(lie, master.privateKey),
          },
          ctx,
        ),
        /does not match its signed digest/,
      )
      const link = path.join(dir, 'link.tar.gz')
      symlinkSync(tarball, link)
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball: link,
            manifest,
            signature: signRelease(manifest, master.privateKey),
          },
          ctx,
        ),
        /Not a regular file/,
      )
      await assert.rejects(
        perform(
          'release.install',
          {
            tarball: 'relative.tar.gz',
            manifest,
            signature: signRelease(manifest, master.privateKey),
          },
          ctx,
        ),
        /absolute path/,
      )
    })

    it('U9.2/U9.4/U9.7/U9.8 performs only catalog operations, with validated arguments', async () => {
      const dir = root()
      const ctx = context(dir)
      mkdirSync(ctx.paths.applications, { recursive: true })
      await assert.rejects(
        perform('shell', { command: 'rm -rf /' }, ctx),
        /shell is not a helper operation/,
      )
      await assert.rejects(
        perform('constructor', {}, ctx),
        /not a helper operation/,
      )
      await assert.rejects(
        perform('brew.install', { formulae: ['jq; rm -rf /'] }, ctx),
        /package names/,
      )
      await assert.rejects(
        perform('brew.install', { formulae: [] }, ctx),
        /package names/,
      )
      await assert.rejects(
        perform('settings.apply', { name: 'autoLogin' }, ctx),
        /Unknown setting/,
      )
      await assert.rejects(
        perform('xcode.license', { path: '/etc' }, ctx),
        /directly in/,
      )
      await assert.rejects(
        perform('xcode.install', { version: '26; reboot', xip: '/x' }, ctx),
        /Invalid Xcode version/,
      )
      const xip = path.join(dir, 'Xcode_26.1.xip')
      writeFileSync(xip, 'archive')
      ctx.signed = false
      await assert.rejects(
        perform('xcode.install', { version: '26.1', xip }, ctx),
        /not signed by Apple/,
      )
      ctx.signed = true
      assert.deepEqual(
        await perform('xcode.install', { version: '26.1', xip }, ctx),
        { installed: path.join(ctx.paths.applications, 'Xcode-26.1.app') },
      )
      const developer = `DEVELOPER_DIR=${path.join(ctx.paths.applications, 'Xcode-26.1.app', 'Contents', 'Developer')}`
      assert.deepEqual(
        ctx.ran.filter((call) => call[0] === 'xcodebuild'),
        [
          ['xcodebuild', '-license', 'accept', developer],
          ['xcodebuild', '-runFirstLaunch', developer],
        ],
      )
      assert(
        !ctx.ran.some((call) => call[0] === 'xcode-select'),
        'xcode-select is never run',
      )
      await perform(
        'brew.install',
        { formulae: ['jq'], casks: ['temurin'] },
        ctx,
      )
      await perform('apt.install', { packages: ['zip', 'unzip'] }, ctx)
      await perform('dnf.install', { packages: ['zip'] }, ctx)
      await perform('clt.install', {}, ctx)
      await perform('rosetta.install', {}, ctx)
      for (const name of ['noSleep', 'devToolsSecurity', 'automationMode'])
        await perform('settings.apply', { name }, ctx)
      await perform(
        'runtime.import',
        {
          file: xip,
          xcode: path.join(ctx.paths.applications, 'Xcode-26.1.app'),
        },
        ctx,
      )
      await assert.rejects(
        perform('docker.install', {}, ctx),
        /installed by the computer’s owner/,
      )
      assert.deepEqual(
        await perform('xcode.remove', { version: '26.1' }, ctx),
        { removed: path.join(ctx.paths.applications, 'Xcode-26.1.app') },
      )
      await assert.rejects(
        perform('xcode.remove', { version: '26.1' }, ctx),
        /not installed/,
      )
      assert.deepEqual(
        ctx.ran
          .filter(
            (call) =>
              call[0] !== 'pkgutil' &&
              call[0] !== 'xip' &&
              call[0] !== 'xcodebuild',
          )
          .map((call) => call.join(' ')),
        [
          'brew install jq (as user)',
          'brew install --cask temurin (as user)',
          'apt-get update',
          'apt-get install -y zip unzip',
          'dnf install -y zip',
          'softwareupdate --list',
          'softwareupdate --install Command Line Tools for Xcode-26.1',
          'softwareupdate --install-rosetta --agree-to-license',
          'pmset -a sleep 0',
          'DevToolsSecurity -enable',
          'automationmodetool enable-automationmode-without-authentication',
        ],
      )
      const linux = { ...context(dir), platform: 'linux' as const }
      await perform('docker.install', {}, linux)
      assert.deepEqual(
        linux.ran.map((call) => call[0]),
        ['apt-get', 'usermod', 'systemctl'],
      )
      await assert.rejects(perform('clt.install', {}, linux), /for macOS/)
      await assert.rejects(perform('rosetta.install', {}, linux), /for macOS/)
    })

    it('U9.2 answers only on an owner-only socket', async () => {
      const dir = root()
      const socket = path.join(socketDir(), 'run', 'helper.sock')
      const server = await serveHelper(socket, context(dir))
      try {
        assert.equal(lstatSync(socket).mode & 0o777, 0o600)
        assert.equal(lstatSync(path.dirname(socket)).mode & 0o022, 0)
        await assert.rejects(
          helperRequest(socket, 'shell', {}),
          /not a helper operation/,
        )
        assert.deepEqual(
          await helperRequest(socket, 'settings.apply', { name: 'noSleep' }),
          null,
        )
        await assert.rejects(
          helperRequest(path.join(dir, 'none.sock'), 'x', {}),
          /helper is not installed/,
        )
      } finally {
        server.close()
      }
    })

    it('U9.2 a pushed release restarts the worker, then the helper itself once no other request is in progress', async () => {
      const dir = root()
      const ctx = context(dir)
      mkdirSync(path.join(dir, 'master'))
      const master = loadIdentity(path.join(dir, 'master'))
      const tarball = path.join(
        releases['2.99.2']!,
        tarballName('2.99.2', here as never),
      )
      const manifest = {
        version: '2.99.2',
        platform: here,
        sha256: sha256(tarball),
      }
      // A request still running when the release is installed.
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const run = ctx.run.bind(ctx)
      ctx.run = async (
        command,
        args,
        options,
      ): Promise<{ stdout: string; stderr: string }> => {
        if (command === 'pmset') await gate
        return await run(command, args, options)
      }
      const socket = path.join(socketDir(), 'run', 'helper.sock')
      const server = await serveHelper(socket, ctx)
      try {
        await helperRequest(socket, 'key.set', {
          publicKey: master.publicKey
            .export({ type: 'spki', format: 'der' })
            .toString('base64'),
        })
        const slow = helperRequest(socket, 'settings.apply', {
          name: 'noSleep',
        })
        assert.deepEqual(
          await helperRequest(socket, 'release.install', {
            tarball,
            manifest,
            signature: signRelease(manifest, master.privateKey),
          }),
          { installed: path.join(ctx.paths.prefix, '2.99.2') },
        )
        await new Promise((resolve) => setTimeout(resolve, 1300))
        assert.deepEqual(ctx.restarts, ['worker'])
        // Once the restart is pending, no new request starts.
        await assert.rejects(
          helperRequest(socket, 'settings.apply', { name: 'noSleep' }),
          /The helper is restarting into a new release; ask again in a moment/,
        )
        release()
        await slow
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.deepEqual(ctx.restarts, ['worker', 'helper'])
      } finally {
        server.close()
      }
      // mason update asks for the restart itself: answered first, then done.
      const asked = context(dir)
      const again = await serveHelper(socket, asked)
      try {
        assert.deepEqual(await helperRequest(socket, 'helper.restart', {}), {
          restarting: true,
        })
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.deepEqual(asked.restarts, ['helper'])
      } finally {
        again.close()
      }
    })

    it('U9.2 worker --install adds the helper’s root service and --uninstall removes it and its key', () => {
      const writes: Array<[string, string, number]> = []
      const ran: string[][] = []
      const removed: string[] = []
      const system = (platform: 'darwin' | 'linux'): ServiceSystem => ({
        platform,
        euid: 0,
        env: { SUDO_USER: 'builder' },
        user: () => ({ uid: 501, gid: 20, home: '/Users/builder' }),
        createSystemUser: () => undefined,
        groupExists: () => false,
        writeFile: (file, content, owner) =>
          writes.push([file, content, owner.uid]),
        removeFile: (file) => removed.push(file),
        makeDirectory: () => undefined,
        run: (command, args) => ran.push([command, ...args]),
        changeable: () => undefined,
      })
      const mac = installHelperService(
        { program: ['/opt/mason/current/mason'] },
        system('darwin'),
      )
      assert.equal(mac.file, '/Library/LaunchDaemons/app.mason.helper.plist')
      const [file, plist, owner] = writes[0]!
      assert.equal(file, mac.file)
      assert.equal(owner, 0)
      assert.match(
        plist,
        /<string>\/opt\/mason\/current\/mason<\/string>\s*<string>helper<\/string>\s*<string>--user<\/string>\s*<string>builder<\/string>/,
      )
      assert.match(plist, /<key>UserName<\/key><string>root<\/string>/)
      assert.deepEqual(ran.slice(-2), [
        ['launchctl', 'enable', 'system/app.mason.helper'],
        ['launchctl', 'bootstrap', 'system', mac.file],
      ])
      const linux = installHelperService(
        { program: ['/opt/mason/current/mason'] },
        system('linux'),
      )
      assert.equal(linux.file, '/etc/systemd/system/mason-helper.service')
      assert.match(
        writes[1]![1],
        /ExecStart=\/opt\/mason\/current\/mason helper --user builder/,
      )
      uninstallHelperService(
        system('darwin'),
        '/Library/Application Support/Mason/master.pub',
      )
      assert.deepEqual(removed, [
        '/Library/Application Support/Mason/master.pub',
        '/Library/LaunchDaemons/app.mason.helper.plist',
      ])
      assert.throws(
        () => uninstallHelperService({ ...system('darwin'), euid: 501 }, 'x'),
        /needs root/,
      )
      assert.deepEqual(
        serviceProgram(
          {
            kind: 'system',
            appRoot: '/opt/mason/2.99.2',
            prefix: '/opt/mason',
          },
          '/n',
          '/c',
        ),
        ['/opt/mason/current/bin/masond'],
      )
      assert.deepEqual(
        serviceProgram({ kind: 'checkout', appRoot: repo }, '/n', '/c'),
        ['/n', '/c'],
      )
      assert.equal(runningInstall(repo).kind, 'checkout')
    })
  })

  it('U13 update --request restarts only the node that asked, into a new release or one already installed', async () => {
    const home = root()
    const data = path.join(home, 'data')
    mkdirSync(data)
    const request = path.join(data, 'update-request.json')
    const appRoot = path.join(home, 'app', '2.99.1')
    mkdirSync(path.join(appRoot, 'release'), { recursive: true })
    // install.sh stands in: it only makes the release current.
    writeFileSync(
      path.join(appRoot, 'release', 'install.sh'),
      'mkdir -p "$MASON_PREFIX/2.99.2" && ln -sfn 2.99.2 "$MASON_PREFIX/current"\n',
    )
    const uid = statSync(data).uid
    for (const [platform, file, line, restart] of [
      [
        'linux',
        '/etc/systemd/system/mason-host-update.path',
        `PathExists=${request}`,
        ['systemctl', 'try-restart', 'mason-host'],
      ],
      [
        'darwin',
        `/Library/LaunchDaemons/app.mason.host-update-${uid}.plist`,
        `    <string>${request}</string>`,
        ['launchctl', 'kickstart', '-k', `gui/${uid}/app.mason.host`],
      ],
      [
        'darwin',
        path.join(
          os.homedir(),
          `Library/LaunchAgents/app.mason.host-update-${uid}.plist`,
        ),
        `    <string>${request}</string>`,
        ['launchctl', 'kickstart', '-k', `gui/${uid}/app.mason.host`],
      ],
    ] as const)
      for (const [asked, named] of [
        ['2.99.2', true],
        ['2.99.1', true],
        // The computer has a later release than this node's master.
        ['2.99.0', true],
        ['2.99.2', false],
        ['2.99.1', false],
      ] as const) {
        const ran: string[][] = []
        writeFileSync(request, JSON.stringify({ version: asked }))
        const out = io({
          version: '2.99.1',
          install: () => ({
            kind: 'system',
            appRoot,
            prefix: path.join(home, 'app'),
          }),
          processes: () => [],
          system: () =>
            ({
              platform,
              euid: 0,
              exists: () => false,
              readFile: (name: string) =>
                name !== file
                  ? undefined
                  : named
                    ? `[Path]\n${line}\n`
                    : `[Path]\n${line.replace('data', 'other')}\n`,
              run: (command: string, args: string[]) => {
                ran.push([command, ...args])
              },
            }) as unknown as ServiceSystem,
        })
        assert.equal(
          await nodeMain(['update', '--request', request], out),
          0,
          out.errors.join('\n'),
        )
        assert(!existsSync(request))
        const text = out.lines.join('\n')
        const what = `${platform} ${asked} ${named}`
        if (named) {
          assert.deepEqual(ran, [restart], what)
          assert.match(text, /Restarted the host into the new release/)
        } else assert.equal(ran.length, asked === '2.99.2' ? 3 : 0, what)
        assert.equal(/Already on 2\.99\.1\./.test(text), asked !== '2.99.2')
      }
    // A node that could not be restarted is reported, and the updater fails.
    for (const version of ['2.99.1', '2.99.2']) {
      writeFileSync(request, JSON.stringify({ version }))
      const out = io({
        version: '2.99.1',
        install: () => ({
          kind: 'system',
          appRoot,
          prefix: path.join(home, 'app'),
        }),
        processes: () => [],
        system: () =>
          ({
            platform: 'linux',
            euid: 0,
            readFile: () => `PathExists=${request}`,
            run: (_command: string, _args: string[], allowFailure: boolean) => {
              if (!allowFailure) throw new Error('Unit is masked')
            },
          }) as unknown as ServiceSystem,
      })
      assert.equal(await nodeMain(['update', '--request', request], out), 1)
      assert.match(
        out.errors.join('\n'),
        /the master could not be restarted into it: Unit is masked/,
      )
      assert.doesNotMatch(out.lines.join('\n'), /Restarted/)
    }
  })

  it('U9.13 keeps an update sending when the link closes once the tarball is out, for 20 minutes or until the worker is back', async () => {
    const dir = root()
    const file = path.join(dir, 'mason-2.99.1-linux-x64.tar.gz')
    writeFileSync(file, 'tarball')
    let version = '2.99.0'
    let now = 1_000_000
    let breaks = false
    const node = { fingerprint: 'fp', role: 'worker', name: 'pool-1' }
    // The helper installs and restarts the worker: the link closes before the answer.
    const link = {
      openStream: (): EventEmitter => {
        const stream = Object.assign(new EventEmitter(), {
          write: async (): Promise<void> => {
            if (!breaks) return
            stream.emit('abort', 'Link closed')
            throw new Error('Link closed')
          },
          end: (): void => {
            setImmediate(() => stream.emit('abort', 'Link closed'))
          },
        })
        return stream
      },
    }
    const updates = new Updates(
      { list: () => [node], link: () => link } as never,
      {
        current: () => '2.99.1',
        platforms: () => ['linux-x64'],
        signed: async () => ({
          version: '2.99.1',
          platform: 'linux-x64',
          sha256: 'x',
          signature: 's',
          file,
        }),
      } as never,
      () => ({ version, os: 'linux', arch: 'x64' }) as never,
      () => false,
      () => now,
    )
    const sending = { version: '2.99.1', status: 'sending', at: now }
    await updates.tick()
    assert.deepEqual(updates.state('fp'), sending)
    now += UPDATE_WAIT_MS - 1
    await updates.tick()
    assert.deepEqual(updates.state('fp'), sending)
    // It came back on its old release: it failed, and is tried again a minute later.
    now += 1
    await updates.tick()
    assert.equal(updates.state('fp')?.reason, 'It did not come back on 2.99.1')
    now += 60_000
    await updates.tick()
    assert.deepEqual(updates.state('fp'), { ...sending, at: now })
    // A link that closes before the whole tarball went is a failure.
    breaks = true
    await updates.push('fp', '2.99.1', 'linux-x64')
    assert.equal(updates.state('fp')?.reason, 'Link closed')
    version = '2.99.1'
    await updates.tick()
    assert.equal(updates.state('fp')?.status, 'installed')
    assert.equal(updates.state('fp')?.reason, undefined)
  })

  it('U9.13 pushes a newer prerelease of the same version, and nothing to a worker on that prerelease or a later one', async () => {
    const dir = root()
    const file = path.join(dir, 'mason-2.99.1-dev.5-linux-x64.tar.gz')
    writeFileSync(file, 'tarball')
    let version = '2.99.1-dev.3'
    const node = { fingerprint: 'fp', role: 'worker', name: 'mac-1' }
    const offered: string[] = []
    const link = {
      openStream: (_method: string, params: Json): EventEmitter => {
        offered.push(params.manifest.version)
        const stream = Object.assign(new EventEmitter(), {
          write: async (): Promise<void> => undefined,
          end: (): void => {
            setImmediate(() => stream.emit('abort', 'Link closed'))
          },
        })
        return stream
      },
    }
    const updates = new Updates(
      { list: () => [node], link: () => link } as never,
      {
        current: () => '2.99.1-dev.5',
        platforms: () => ['linux-x64'],
        signed: async () => ({
          version: '2.99.1-dev.5',
          platform: 'linux-x64',
          sha256: 'x',
          signature: 's',
          file,
        }),
      } as never,
      () => ({ version, os: 'linux', arch: 'x64' }) as never,
      () => false,
    )
    await updates.tick()
    assert.deepEqual(offered, ['2.99.1-dev.5'])
    version = '2.99.1-dev.5'
    await updates.tick()
    assert.equal(updates.state('fp')?.status, 'installed')
    version = '2.99.1-dev.6'
    await updates.tick()
    assert.deepEqual(offered, ['2.99.1-dev.5'])
  })

  it('U9.13 downloads the release for a worker whose platform the store lacks, once, and again only after a pause when that fails', async () => {
    const dir = root()
    const file = path.join(dir, 'mason-2.99.1-darwin-arm64.tar.gz')
    writeFileSync(file, 'tarball')
    const node = { fingerprint: 'fp', role: 'worker', name: 'mac-1' }
    const offered: string[] = []
    const link = {
      openStream: (_method: string, params: Json): EventEmitter => {
        offered.push(params.manifest.platform)
        const stream = Object.assign(new EventEmitter(), {
          write: async (): Promise<void> => undefined,
          end: (): void => {
            setImmediate(() => stream.emit('abort', 'Link closed'))
          },
        })
        return stream
      },
    }
    // The master updated itself: only its own linux-x64 tarball is stored.
    const stored = ['linux-x64']
    let now = 1_000_000
    let fail = true
    const fetched: string[] = []
    const updates = new Updates(
      { list: () => [node], link: () => link } as never,
      {
        current: () => '2.99.1',
        platforms: () => [...stored],
        signed: async (_version: string, platform: string) =>
          stored.includes(platform)
            ? {
                version: '2.99.1',
                platform,
                sha256: 'x',
                signature: 's',
                file,
              }
            : undefined,
      } as never,
      () => ({ version: '2.99.0', os: 'macos', arch: 'arm64' }) as never,
      () => false,
      () => now,
      () => false,
      async (version) => {
        fetched.push(version)
        if (fail) throw new Error('GitHub answered 503')
        stored.push('darwin-arm64', 'darwin-x64', 'linux-arm64')
      },
    )
    await updates.tick()
    assert.deepEqual(fetched, ['2.99.1'])
    assert.equal(updates.state('fp')?.status, 'failed')
    assert.equal(
      updates.state('fp')?.reason,
      'Release 2.99.1 has no darwin-arm64 tarball, and downloading it failed: GitHub answered 503',
    )
    assert.deepEqual(offered, [])
    // Within the pause, no second download.
    now += FETCH_RETRY_MS - 1
    await updates.tick()
    assert.deepEqual(fetched, ['2.99.1'])
    // After it (and the minute between a worker's update attempts), the
    // download works and the worker is offered its platform.
    now += 60_000
    fail = false
    await updates.tick()
    assert.deepEqual(fetched, ['2.99.1', '2.99.1'])
    assert.deepEqual(offered, ['darwin-arm64'])
    // Stored now: a later tick downloads nothing.
    now += FETCH_RETRY_MS
    await updates.tick()
    assert.deepEqual(fetched, ['2.99.1', '2.99.1'])
  })

  it('U9.13 downloads a release once when it has no tarball for the worker’s platform at all', async () => {
    const node = { fingerprint: 'fp', role: 'worker', name: 'mac-1' }
    const stored = ['linux-x64']
    let now = 1_000_000
    const fetched: string[] = []
    const updates = new Updates(
      { list: () => [node], link: () => ({}) } as never,
      {
        current: () => '2.99.1',
        platforms: () => [...stored],
        signed: async () => undefined,
      } as never,
      () => ({ version: '2.99.0', os: 'macos', arch: 'x64' }) as never,
      () => false,
      () => now,
      () => false,
      async (version) => {
        fetched.push(version)
        // Published without darwin-x64.
        stored.push('darwin-arm64', 'linux-arm64')
      },
    )
    for (let tick = 0; tick < 4; tick++) {
      await updates.tick()
      now += FETCH_RETRY_MS + 60_000
    }
    assert.deepEqual(fetched, ['2.99.1'])
    assert.equal(
      updates.state('fp')?.reason,
      'Release 2.99.1 has no darwin-x64 tarball',
    )
  })

  it('U9.13 sends a worker one update while its platform downloads, however many ticks come meanwhile', async () => {
    const dir = root()
    const file = path.join(dir, 'mason-2.99.1-darwin-arm64.tar.gz')
    writeFileSync(file, 'tarball')
    const node = { fingerprint: 'fp', role: 'worker', name: 'mac-1' }
    const offered: string[] = []
    const link = {
      openStream: (_method: string, params: Json): EventEmitter => {
        offered.push(params.manifest.platform)
        const stream = Object.assign(new EventEmitter(), {
          write: async (): Promise<void> => undefined,
          end: (): void => {
            setImmediate(() => stream.emit('abort', 'Link closed'))
          },
        })
        return stream
      },
    }
    const stored = ['linux-x64']
    let release: () => void = () => undefined
    let busy = false
    const updates = new Updates(
      { list: () => [node], link: () => link } as never,
      {
        current: () => '2.99.1',
        platforms: () => [...stored],
        signed: async (_version: string, platform: string) =>
          stored.includes(platform)
            ? { version: '2.99.1', platform, sha256: 'x', signature: 's', file }
            : undefined,
      } as never,
      () => ({ version: '2.99.0', os: 'macos', arch: 'arm64' }) as never,
      () => busy,
      () => 1_000_000,
      () => false,
      async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        stored.push('darwin-arm64')
      },
    )
    const ticks = [updates.tick(), updates.tick(), updates.tick()]
    await new Promise((resolve) => setImmediate(resolve))
    release()
    await Promise.all(ticks)
    assert.deepEqual(offered, ['darwin-arm64'])
    // A worker that took a stage while the tarball downloaded is not sent it.
    stored.pop()
    const next = new Updates(
      { list: () => [node], link: () => link } as never,
      {
        current: () => '2.99.1',
        platforms: () => [...stored],
        signed: async () => ({
          version: '2.99.1',
          platform: 'darwin-arm64',
          sha256: 'x',
          signature: 's',
          file,
        }),
      } as never,
      () => ({ version: '2.99.0', os: 'macos', arch: 'arm64' }) as never,
      () => busy,
      () => 1_000_000,
      () => false,
      async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        stored.push('darwin-arm64')
      },
    )
    const tick = next.tick()
    await new Promise((resolve) => setImmediate(resolve))
    busy = true
    release()
    await tick
    assert.deepEqual(offered, ['darwin-arm64'])
  })

  it('U9.13 pushes the current release to idle workers, signed, and they install and restart into it', async () => {
    const dir = root()
    const restarts: string[] = []
    const prefixes = {
      alpha: path.join(dir, 'alpha-app'),
      beta: path.join(dir, 'beta-app'),
    }
    const c = await cluster(dir, {
      workers: [
        {
          name: 'alpha',
          type: 'linux',
          workerOptions: {
            install: {
              kind: 'user',
              appRoot: path.join(prefixes.alpha, '0.1.0'),
              prefix: prefixes.alpha,
              bindir: path.join(dir, 'alpha-bin'),
            },
            restart: (): void => {
              restarts.push('alpha')
            },
          },
        },
        {
          name: 'beta',
          type: 'linux',
          workerOptions: {
            install: { kind: 'checkout', appRoot: repo },
            restart: (): void => {
              restarts.push('beta')
            },
          },
        },
      ],
    })
    try {
      const master = c.master.master!
      await master.releases.add(releases['2.99.1']!)
      master.releases.setCurrent('2.99.1')
      await master.updates.tick()
      await c.until(
        () =>
          master.updates.state(c.fingerprint('alpha'))?.status === 'installed'
            ? true
            : undefined,
        60000,
        'alpha installed',
      )
      assert.equal(readlinkSync(path.join(prefixes.alpha, 'current')), '2.99.1')
      assert(existsSync(path.join(prefixes.alpha, '2.99.1', 'mason')))
      // The links go to the install's own bin directory, never the real home's.
      for (const program of ['mason', 'masond'])
        assert.equal(
          readlinkSync(path.join(dir, 'alpha-bin', program)),
          path.join(prefixes.alpha, 'current', 'bin', program),
        )
      await c.until(() => restarts.includes('alpha'), 5000, 'restart')
      const beta = await c.until(
        () => master.updates.state(c.fingerprint('beta')),
        30000,
        'beta state',
      )
      assert.equal(beta.status, 'failed')
      assert.match(beta.reason!, /source checkout/)
      const nodes = (await c.api('GET', '/api/v2/nodes')).json
      assert.equal(
        nodes.find((node: Json) => node.name === 'alpha').update.status,
        'installed',
      )
      // A tarball changed after it was stored is refused by the worker's digest check.
      const tarball = path.join(
        master.releases.root,
        '2.99.1',
        tarballName('2.99.1', here as never),
      )
      chmodSync(tarball, 0o600)
      writeFileSync(
        tarball,
        Buffer.concat([readFileSync(tarball), Buffer.from('x')]),
      )
      const tampered = await master.updates.push(
        c.fingerprint('alpha'),
        '2.99.1',
        here,
      )
      assert.equal(tampered.status, 'failed')
      assert.match(tampered.reason!, /not newer than|does not match/)
    } finally {
      await c.close()
    }
  })

  describe('U11 hosts installed by hand', () => {
    /** Nodes with a link each, a clock, and what each host was asked for. */
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    function rig(
      specs: Array<{
        name: string
        role?: 'worker' | 'host'
        hostname?: string
        version?: string
        cloud?: boolean
        /** The master's own worker. */
        own?: boolean
      }>,
    ) {
      const state = {
        now: 1_000_000,
        current: '2.18.0',
        /** Workers whose files are not root's, and whether an install corrects them. */
        files: new Map<string, boolean>(),
        /** What a worker's inventory says of its helper and its install. */
        inventory: new Map<string, Json>(),
        busy: new Set<string>(),
        away: new Set<string>(),
        versions: new Map(
          specs.map((spec) => [spec.name, spec.version ?? '2.14.0']),
        ),
        hostnames: new Map(
          specs.flatMap((spec) =>
            spec.hostname == null ? [] : [[spec.name, spec.hostname]],
          ),
        ),
        asked: [] as string[],
        pushed: [] as string[],
        answer: async (): Promise<unknown> => ({}),
        /** Whether a push ends in a refusal. */
        fails: false,
        reason: 'refused',
        /** Ends the pushes in progress. */
        finish: [] as Array<() => void>,
      }
      const list = (): Json[] =>
        specs.map((spec) => ({
          fingerprint: spec.name,
          name: spec.name,
          role: spec.role ?? 'host',
          version: state.versions.get(spec.name),
          host: spec.own === true ? IN_PROCESS : 'one.example',
        }))
      const file = path.join(root(), 'tarball')
      writeFileSync(file, 'tarball')
      const updates = new Updates(
        {
          list,
          hostname: (name: string) => state.hostnames.get(name),
          link: (name: string) =>
            state.away.has(name)
              ? undefined
              : {
                  peer: { version: state.versions.get(name) },
                  request: async (
                    method: string,
                    params: Json,
                  ): Promise<unknown> => {
                    assert.equal(method, 'node.update')
                    state.asked.push(`${name} ${params.version}`)
                    return await state.answer()
                  },
                  openStream: (): EventEmitter => {
                    state.pushed.push(name)
                    const stream = Object.assign(new EventEmitter(), {
                      write: async (): Promise<void> => undefined,
                      end: (): void => undefined,
                    })
                    state.finish.push(() => {
                      if (state.fails) {
                        stream.emit('abort', state.reason)
                        return
                      }
                      stream.emit('data', Buffer.from('{"installed":"x"}'))
                      stream.emit('end')
                    })
                    return stream
                  },
                },
        } as never,
        {
          current: () => state.current,
          platforms: () => ['linux-x64'],
          signed: async () => ({ signature: 's', file }),
        } as never,
        (name) =>
          ({
            version: state.versions.get(name),
            os: 'linux',
            arch: 'x64',
            helper: 'ready',
            ...(state.files.has(name)
              ? { files: { problem: 'x', renewable: state.files.get(name) } }
              : {}),
            ...state.inventory.get(name),
          }) as never,
        (name) => state.busy.has(name),
        () => state.now,
        undefined,
        undefined,
        (name) => specs.find((spec) => spec.name === name)?.cloud === true,
      )
      return { updates, state }
    }

    it('asks a host once for the current release; it is installed once it links on it', async () => {
      const { updates, state } = rig([{ name: 'h', hostname: 'one' }])
      await Promise.all([updates.tick(), updates.tick()])
      await updates.tick()
      assert.deepEqual(state.asked, ['h 2.18.0'])
      assert.deepEqual(updates.state('h'), {
        version: '2.18.0',
        status: 'sending',
        at: 1_000_000,
      })
      // It restarts, and a newer release waits for it to come back.
      state.away.add('h')
      state.current = '2.19.0'
      await updates.tick()
      state.away.delete('h')
      state.versions.set('h', '2.18.0')
      state.now += 1000
      await updates.tick()
      assert.deepEqual(state.asked, ['h 2.18.0', 'h 2.19.0'])
      state.versions.set('h', '2.19.1')
      await updates.tick()
      assert.equal(updates.state('h')?.status, 'installed')
      // A person who puts an older release back has it upgraded again.
      state.versions.set('h', '2.14.0')
      await updates.tick()
      assert.equal(state.asked.length, 3)
    })

    it('fails a host that is not back in 20 minutes, also an unlinked one, and asks it again an hour later', async () => {
      const { updates, state } = rig([{ name: 'h', hostname: 'one' }])
      await updates.tick()
      state.away.add('h')
      state.now += UPDATE_WAIT_MS - 1
      await updates.tick()
      assert.equal(updates.state('h')?.status, 'sending')
      state.now += 1
      await updates.tick()
      assert.deepEqual(updates.state('h'), {
        version: '2.18.0',
        status: 'failed',
        reason:
          'It did not come back on 2.18.0, which a host installs from GitHub: the release must be published there',
        at: state.now,
      })
      state.away.delete('h')
      state.now += HOST_RETRY_MS - 1
      await updates.tick()
      assert.equal(state.asked.length, 1)
      state.now += 1
      await updates.tick()
      assert.equal(state.asked.length, 2)
      // One that comes back late is installed all the same.
      state.now += UPDATE_WAIT_MS
      await updates.tick()
      assert.equal(updates.state('h')?.status, 'failed')
      state.versions.set('h', '2.18.0')
      await updates.tick()
      assert.equal(updates.state('h')?.status, 'installed')
    })

    it('keeps a host’s own refusal for an hour, or until another release; no answer is not a refusal', async () => {
      const { updates, state } = rig([{ name: 'h', hostname: 'one' }])
      state.answer = async (): Promise<never> => {
        throw new LinkError('This node updates only by hand', 'failed')
      }
      await updates.tick()
      await updates.tick()
      assert.equal(state.asked.length, 1)
      assert.equal(updates.state('h')?.status, 'failed')
      assert.equal(updates.state('h')?.reason, 'This node updates only by hand')
      state.current = '2.19.0'
      await updates.tick()
      assert.deepEqual(state.asked, ['h 2.18.0', 'h 2.19.0'])
      state.now += HOST_RETRY_MS
      for (const code of ['closed', 'timeout'] as const) {
        state.answer = async (): Promise<never> => {
          throw new LinkError('Link closed', code)
        }
        await updates.tick()
        assert.equal(updates.state('h')?.status, 'sending', code)
        state.now += UPDATE_WAIT_MS
        await updates.tick()
        assert.equal(updates.state('h')?.status, 'failed', code)
        state.now += HOST_RETRY_MS
      }
    })

    it('asks no host of another major version, on the release or a later one, unlinked, or a cloud account’s', async () => {
      const { updates, state } = rig([
        { name: 'major', hostname: 'a', version: '1.9.0' },
        { name: 'same', hostname: 'b', version: '2.18.0' },
        { name: 'newer', hostname: 'c', version: '2.19.0' },
        { name: 'cloud', hostname: 'd', cloud: true },
        { name: 'away', hostname: 'e' },
      ])
      state.away.add('away')
      await updates.tick()
      assert.deepEqual(state.asked, [])
      assert.equal(updates.state('major')?.status, 'failed')
      assert.match(
        updates.state('major')!.reason!,
        /^major runs 1\.9\.0; 2\.18\.0 is another major version$/,
      )
      for (const name of ['same', 'newer', 'cloud', 'away'])
        assert.equal(updates.state(name), undefined, name)
      for (const name of ['major', 'cloud', 'away', 'nobody'])
        assert.equal(updates.waitsFor(name), undefined, name)
    })

    it('holds a worker on the host’s computer, and waits for one that is busy or being pushed', async () => {
      const { updates, state } = rig([
        { name: 'h', hostname: 'one' },
        { name: 'beside', role: 'worker', hostname: 'one' },
        {
          name: 'elsewhere',
          role: 'worker',
          hostname: 'two',
          version: '2.18.0',
        },
        { name: 'unknown', role: 'worker', version: '2.18.0' },
      ])
      state.busy.add('beside').add('elsewhere')
      await updates.tick()
      assert.deepEqual(state.asked, [])
      assert.equal(updates.state('h'), undefined)
      assert.equal(updates.waitsFor('h'), 'beside')
      assert.equal(updates.holds('beside'), false)
      // One not linked since the master started counts while it is busy.
      state.busy.delete('beside')
      state.busy.add('unknown')
      state.versions.set('beside', '2.18.0')
      await updates.tick()
      assert.deepEqual(state.asked, [])
      assert.equal(updates.waitsFor('h'), 'unknown')
      state.busy.delete('unknown')
      state.versions.set('beside', '2.14.0')
      // Idle: the host is asked, and the worker held from before the busy check.
      let held: boolean | undefined
      const busy = state.busy
      const has = busy.has.bind(busy)
      busy.has = (name): boolean => {
        if (name === 'beside') held ??= updates.holds('beside')
        return has(name)
      }
      await updates.tick()
      assert.equal(held, true)
      assert.deepEqual(state.asked, ['h 2.18.0'])
      assert.deepEqual(
        ['beside', 'elsewhere', 'unknown'].map((name) => updates.holds(name)),
        [true, false, false],
      )
      await updates.tick()
      assert.deepEqual(state.pushed, [], 'no push to a held worker')
      // The host is back: the worker gets its own update, and a host that
      // is behind again waits for that.
      state.versions.set('h', '2.18.0')
      const pushing = updates.tick()
      assert.equal(updates.holds('beside'), false)
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.deepEqual(state.pushed, ['beside'])
      state.versions.set('h', '2.14.0')
      await updates.tick()
      assert.deepEqual(state.asked, ['h 2.18.0'])
      assert.equal(updates.waitsFor('h'), 'beside')
      assert.equal(updates.state('h'), undefined, 'no longer installed')
      for (const finish of state.finish) finish()
      await pushing
      assert.equal(updates.state('beside')?.status, 'installed')
      await updates.tick()
      assert.equal(state.asked.length, 2)
      // The hold ends with the wait, though no tick has said so yet.
      assert.equal(updates.holds('beside'), true)
      state.now += UPDATE_WAIT_MS
      assert.equal(updates.holds('beside'), false)
    })

    it('neither waits for a stage nor stops one for a host whose updater restarts it alone, but updates one node of a computer at a time', async () => {
      const { updates, state } = rig([
        { name: 'h', hostname: 'one', version: '2.18.0' },
        { name: 'beside', role: 'worker', hostname: 'one', version: '2.18.0' },
        { name: 'unknown', role: 'worker', version: '2.19.0' },
      ])
      state.current = '2.19.0'
      state.busy.add('beside').add('unknown')
      await updates.tick()
      assert.deepEqual(state.asked, ['h 2.19.0'])
      assert.equal(updates.holds('beside'), false)
      // The worker is idle now, but its release waits for the host's.
      state.busy.clear()
      await updates.tick()
      assert.deepEqual(state.pushed, [])
      state.versions.set('h', '2.19.0')
      const pushing = updates.tick()
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.deepEqual(state.pushed, ['beside'])
      state.versions.set('h', '2.18.0')
      await updates.tick()
      assert.equal(state.asked.length, 1)
      assert.equal(updates.waitsFor('h'), 'beside')
      for (const finish of state.finish) finish()
      await pushing
      await updates.tick()
      assert.equal(state.asked.length, 2)
    })

    it('asks a host whose updates never succeed once a day after three timeouts, when each stops its computer’s workers', async () => {
      for (const [version, pause] of [
        ['2.17.0', 24 * HOST_RETRY_MS],
        ['2.18.0', HOST_RETRY_MS],
      ] as const) {
        const { updates, state } = rig([
          { name: 'h', hostname: 'one', version },
        ])
        state.current = '2.19.0'
        const fail = async (): Promise<void> => {
          await updates.tick()
          state.now += UPDATE_WAIT_MS
          await updates.tick()
          assert.equal(updates.state('h')?.status, 'failed')
        }
        for (let i = 1; i < HELD_TRIES; i++) {
          await fail()
          state.now += HOST_RETRY_MS
        }
        await fail()
        assert.equal(state.asked.length, HELD_TRIES)
        state.now += pause - 1
        await updates.tick()
        assert.equal(state.asked.length, HELD_TRIES, version)
        state.now += 1
        await updates.tick()
        assert.equal(state.asked.length, HELD_TRIES + 1, version)
        // Another release is asked for as the first was.
        state.now += UPDATE_WAIT_MS
        state.current = '2.19.0'
        await updates.tick()
        assert.equal(state.asked.at(-1), 'h 2.19.0')
      }
    })

    it('U16 sends a worker the release it runs once more when its files are not root’s, and again an hour after a failure', async () => {
      const { updates, state } = rig([
        { name: 'w', role: 'worker', version: '2.18.0' },
        { name: 'clean', role: 'worker', version: '2.18.0' },
        { name: 'person', role: 'worker', version: '2.18.0' },
      ])
      state.files.set('w', true).set('person', false)
      state.busy.add('w')
      await updates.tick()
      assert.deepEqual(state.pushed, [], 'not while it is busy')
      state.busy.clear()
      const tick = async (): Promise<void> => {
        const ticking = updates.tick()
        await new Promise((resolve) => setTimeout(resolve, 20))
        // Another tick while the tarball goes out sends nothing more.
        await updates.tick()
        for (const finish of state.finish.splice(0)) finish()
        await ticking
      }
      state.fails = true
      await tick()
      assert.deepEqual(state.pushed, ['w'])
      state.now += HOST_RETRY_MS - 1
      await tick()
      assert.equal(state.pushed.length, 1)
      state.now += 1
      state.fails = false
      await tick()
      assert.deepEqual(state.pushed, ['w', 'w'])
      // It took the release and its files are still not root's: a person's now.
      state.now += 48 * HOST_RETRY_MS
      await tick()
      assert.equal(state.pushed.length, 2)
      // The next release is sent as ever.
      state.current = '2.19.0'
      await tick()
      assert.deepEqual(state.pushed.slice(2).sort(), ['clean', 'person', 'w'])
    })

    it('U16 sends a worker the release again an hour after a second push whose link closed and that corrected nothing', async () => {
      const { updates, state } = rig([
        { name: 'w', role: 'worker', version: '2.18.0' },
      ])
      /** Sends the release; the link closes once it is out. */
      const push = async (): Promise<void> => {
        const ticking = updates.tick()
        await new Promise((resolve) => setTimeout(resolve, 20))
        for (const finish of state.finish.splice(0)) finish()
        await ticking
      }
      state.fails = true
      state.reason = 'Link closed'
      state.files.set('w', true)
      await push()
      assert.deepEqual(state.pushed, ['w'])
      assert.equal(updates.state('w')?.status, 'sending')
      // Away, then back as it was: its helper may still be installing.
      state.away.add('w')
      state.now += UPDATE_WAIT_MS / 2
      await updates.tick()
      state.away.delete('w')
      await updates.tick()
      assert.equal(updates.state('w')?.status, 'sending')
      state.now += UPDATE_WAIT_MS / 2
      await updates.tick()
      const failed = {
        version: '2.18.0',
        status: 'failed',
        reason: 'Its files are still not root’s after it was sent 2.18.0 again',
        at: state.now,
      }
      assert.deepEqual(updates.state('w'), failed)
      state.now += HOST_RETRY_MS - 1
      await updates.tick()
      assert.deepEqual(updates.state('w'), failed)
      assert.equal(state.pushed.length, 1)
      state.now += 1
      await push()
      assert.deepEqual(state.pushed, ['w', 'w'])
      assert.equal(updates.state('w')?.status, 'sending')
      // This time it comes back corrected: installed, and sent nothing more.
      state.files.delete('w')
      await updates.tick()
      assert.equal(updates.state('w')?.status, 'installed')
      state.now += 2 * HOST_RETRY_MS
      await updates.tick()
      assert.equal(updates.state('w')?.status, 'installed')
      assert.equal(state.pushed.length, 2)
    })

    it('U16 a worker corrected after its second push failed reads installed', async () => {
      const { updates, state } = rig([
        { name: 'w', role: 'worker', version: '2.18.0' },
      ])
      state.files.set('w', true)
      state.fails = true
      const ticking = updates.tick()
      await new Promise((resolve) => setTimeout(resolve, 20))
      state.finish[0]!()
      await ticking
      await updates.tick()
      assert.equal(updates.state('w')?.reason, 'refused')
      state.files.delete('w')
      await updates.tick()
      assert.equal(updates.state('w')?.status, 'installed')
      assert.deepEqual(state.pushed, ['w'])
    })

    it('U9.13 is done with a worker that answers and comes back on a later release than it was sent', async () => {
      const { updates, state } = rig([{ name: 'w', role: 'worker' }])
      const ticking = updates.tick()
      await new Promise((resolve) => setTimeout(resolve, 20))
      state.finish[0]!()
      await ticking
      for (const version of ['2.14.0', '2.19.0']) {
        state.versions.set('w', version)
        state.now += HOST_RETRY_MS
        await updates.tick()
        assert.equal(updates.state('w')?.status, 'installed')
      }
      assert.deepEqual(state.pushed, ['w'])
    })

    it('U15 sends no release to a system install without the helper, says why, and sends it soon after the helper appears', async () => {
      const { updates, state } = rig(
        ['system', 'old'].map((name) => ({ name, role: 'worker' as const })),
      )
      const helper = (name: string, value: string): void => {
        state.inventory.set(name, {
          helper: value,
          ...(name === 'old' ? {} : { install: 'system' }),
        })
      }
      for (const name of ['system', 'old']) helper(name, 'missing')
      const tick = async (): Promise<string[]> => {
        const ticking = updates.tick()
        await new Promise((resolve) => setTimeout(resolve, 20))
        for (const finish of state.finish.splice(0)) finish()
        await ticking
        return state.pushed.splice(0).sort()
      }
      // Mason 2.17 or earlier does not say how it was installed: it is asked.
      state.fails = true
      state.reason =
        'The privileged helper is not installed: run sudo mason worker --install'
      assert.deepEqual(await tick(), ['old'])
      state.fails = false
      const why = {
        version: '2.18.0',
        status: 'failed',
        reason: noHelperForRelease(false),
        at: state.now,
      }
      assert.deepEqual(updates.state('system'), why)
      // Never each minute, and the reason stays.
      state.now += HOST_RETRY_MS - 1
      assert.deepEqual(await tick(), [])
      assert.deepEqual(updates.state('system'), why)
      state.now += 1
      assert.deepEqual(await tick(), ['old'])
      assert.equal(updates.state('system')?.reason, noHelperForRelease(false))
      state.now += 60_000
      helper('system', 'ready')
      assert.deepEqual(await tick(), ['system'])
      assert.equal(updates.state('system')?.status, 'installed')
      // The master's own worker is installed again with the master.
      const own = rig([{ name: 'own', role: 'worker', own: true }])
      own.state.inventory.set('own', { helper: 'missing', install: 'system' })
      await own.updates.tick()
      assert.match(
        own.updates.state('own')!.reason!,
        / Run sudo masond master --install --worker on it, with the options the master was installed with$/,
      )
      // An install in its user's home needs no helper.
      const home = rig([{ name: 'w', role: 'worker' }])
      home.state.inventory.set('w', { helper: 'missing', install: 'user' })
      const ticking = home.updates.tick()
      await new Promise((resolve) => setTimeout(resolve, 20))
      home.state.finish[0]!()
      await ticking
      assert.equal(home.updates.state('w')?.status, 'installed')
    })

    it('U11 asks a host that refused again once it links again, at most once a minute; one that timed out keeps its pause', async () => {
      const { updates, state } = rig([{ name: 'h', hostname: 'one' }])
      state.answer = async (): Promise<never> => {
        throw new LinkError('This node updates only by hand', 'failed')
      }
      await updates.tick()
      assert.equal(state.asked.length, 1)
      // It flaps: not asked on each link.
      for (let i = 0; i < 3; i++) {
        updates.linked('h')
        await updates.tick()
      }
      assert.equal(state.asked.length, 1)
      assert.equal(updates.state('h')?.status, 'failed')
      state.now += RELINK_RETRY_MS
      await updates.tick()
      assert.equal(state.asked.length, 2)
      // Refused again, and not linked again: the hour holds.
      state.now += HOST_RETRY_MS - 1
      await updates.tick()
      assert.equal(state.asked.length, 2)
      // A person ran the command it gave, and its service started again.
      state.answer = async (): Promise<unknown> => ({})
      updates.linked('h')
      await updates.tick()
      assert.equal(state.asked.length, 3)
      assert.equal(updates.state('h')?.status, 'sending')
      state.now += UPDATE_WAIT_MS
      await updates.tick()
      assert.equal(updates.state('h')?.status, 'failed')
      updates.linked('h')
      state.now += HOST_RETRY_MS - 1
      await updates.tick()
      assert.equal(state.asked.length, 3)
      state.now += 1
      await updates.tick()
      assert.equal(state.asked.length, 4)
    })

    it('drops a failure for a release that is no longer the current one', async () => {
      const { updates, state } = rig([{ name: 'h', hostname: 'one' }])
      state.answer = async (): Promise<never> => {
        throw new LinkError('No disk', 'failed')
      }
      await updates.tick()
      assert.equal(updates.state('h')?.reason, 'No disk')
      state.current = '2.14.0'
      assert.equal(updates.state('h'), undefined)
    })

    it('ends the hold when the host refuses', async () => {
      const { updates, state } = rig([
        { name: 'h', hostname: 'one' },
        {
          name: 'beside',
          role: 'worker',
          hostname: 'one',
          version: '2.18.0',
        },
      ])
      let refuse!: () => void
      state.answer = async (): Promise<unknown> =>
        await new Promise((_resolve, reject) => {
          refuse = (): void => {
            reject(new Error('No'))
          }
        })
      const tick = updates.tick()
      assert.equal(updates.holds('beside'), true)
      refuse()
      await tick
      assert.equal(updates.holds('beside'), false)
    })

    it('knows a node’s computer from the links the registry makes, the master’s own worker’s included', async () => {
      const real = os.hostname
      const c = await cluster(root(), {
        coWorker: true,
        workers: [{ name: 'beside' }],
      })
      try {
        await c.startHost('h', { updaterExists: () => true })
        // The node side of this handshake runs in this process too.
        os.hostname = (): string => 'another-computer'
        syncBuiltinESMExports()
        await c.startWorker({ name: 'elsewhere' })
        os.hostname = real
        syncBuiltinESMExports()
        const master = c.master.master!
        const { registry, scheduler } = master
        const own = c.master.identity.fingerprint
        const [host, beside, elsewhere] = ['h', 'beside', 'elsewhere'].map(
          (name) => c.fingerprint(name),
        ) as [string, string, string]
        assert.equal(registry.hostname(elsewhere), 'another-computer')
        for (const name of [host, beside, own])
          assert.equal(registry.hostname(name), real())
        assert.equal(registry.link(host)?.peer?.hostname, real())
        // Its updater would restart the workers beside it.
        registry.link(host)!.peer!.version = '2.17.0'
        const busy = new Set<string>()
        const updates = new Updates(
          registry,
          { current: () => '2.99.9', platforms: () => [] } as never,
          () => undefined,
          (name) => busy.has(name),
        )
        assert.equal(scheduler.busy(beside), false)
        for (const [worker, name] of [
          [beside, 'beside'],
          [own, registry.get(own)!.name],
        ] as const) {
          busy.add(worker)
          await updates.tick()
          assert.equal(updates.state(host), undefined)
          assert.equal(updates.waitsFor(host), name)
          busy.clear()
        }
        // Its last host name stays once it is away; a restarted master has none.
        busy.add(elsewhere)
        await updates.tick()
        assert.equal(updates.state(host)?.status, 'sending')
        assert.deepEqual(
          [beside, own, elsewhere].map((name) => updates.holds(name)),
          [true, true, false],
        )
        await c.stopWorker('beside')
        await c.until(() => registry.link(beside) == null, 5000, 'beside away')
        assert.equal(updates.holds(beside), true)
        registry.remove(beside)
        assert.equal(registry.hostname(beside), undefined)
      } finally {
        os.hostname = real
        syncBuiltinESMExports()
        await c.close()
      }
    })
  })

  describe('release tooling paths', () => {
    it('U9.1 scripts/release.ts installs production modules with npm ci, refuses bad arguments, and publishes with gh', async () => {
      const out = path.join(work, 'main')
      // A release is the version package.json carries.
      const current = (
        JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) as {
          version: string
        }
      ).version
      const published: string[][] = []
      const packed: NpmPackOptions[] = []
      const write = process.stdout.write.bind(process.stdout)
      process.stdout.write = (() => true) as typeof process.stdout.write
      try {
        assert.equal(
          await releaseMain(
            ['--out', out, '--platform', here, '--publish', `v${current}`],
            repo,
            {
              build: { nodeVersion: '24.22.0', nodeSource: distBase, binaries },
              gh: async (args) => {
                published.push(args)
              },
              pack: async (options) => {
                packed.push(options)
                mkdirSync(path.join(options.out, 'npm'), { recursive: true })
                mkdirSync(path.join(options.out, 'stage'), { recursive: true })
                const tgz = path.join(options.out, 'npm', 'pack.tgz')
                writeFileSync(tgz, '')
                return [tgz]
              },
            },
          ),
          0,
        )
      } finally {
        process.stdout.write = write
      }
      // The release packs the npm packages too, from the same binaries, into
      // <out>/npm, and publishes none of them.
      assert.equal(packed.length, 1)
      assert.equal(packed[0]!.out, out)
      assert.equal(packed[0]!.version, current)
      assert.equal(packed[0]!.binaries, binaries)
      assert.deepEqual(packed[0]!.platforms, [here])
      assert(existsSync(path.join(out, 'npm', 'pack.tgz')))
      assert(!existsSync(path.join(out, 'stage')), 'the stage is removed')
      assert(
        !published[0]!.some((file) => file.startsWith(path.join(out, 'npm'))),
        'no npm package is published',
      )
      assert.deepEqual(published[0]!.slice(0, 5), [
        'release',
        'create',
        `v${current}`,
        '--repo',
        'EdgeApp/mason',
      ])
      assert(published[0]!.includes(path.join(out, 'SHA256SUMS')))
      // Both builds are in the release: the CLI archive and its sums too,
      // and the UDM conditioner's tarball and its sums.
      assert(published[0]!.includes(path.join(out, 'SHA256SUMS.cli')))
      assert(published[0]!.includes(path.join(out, 'SHA256SUMS.udm')))
      assert(published[0]!.includes(path.join(out, udmTarballName(current))))
      assert(
        published[0]!.includes(
          path.join(out, cliArchiveName(current, here as never)),
        ),
      )
      assert(!published[0]!.includes('--prerelease'), 'a release is latest')
      const list = execFileSync(
        'tar',
        ['-tzf', path.join(out, tarballName(current, here as never))],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      )
      assert(list.includes(`mason-${current}/node_modules/express/`))
      // The web app's packages are bundled into it, never installed (npm
      // leaves an empty @ios27_design_system scope directory).
      for (const name of [
        'mocha',
        'react',
        'react-dom',
        'react-router',
        '@ios27_design_system/react',
        '@ios27_design_system/tokens',
      ])
        assert(
          !list.includes(`mason-${current}/node_modules/${name}/`),
          `no development module ${name}`,
        )
      // Their licences still ship, from the bundle's list.
      const notice = execFileSync(
        'tar',
        [
          '-xzOf',
          path.join(out, tarballName(current, here as never)),
          `mason-${current}/THIRD_PARTY_LICENCES.md`,
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      )
      assert.match(notice, /^## express\n/m)
      assert.match(notice, /^## react-dom\n/m)
      const error = console.error
      console.error = (): void => undefined
      try {
        assert.equal(await releaseMain(['--version', current], repo), 2)
      } finally {
        console.error = error
      }
      await assert.rejects(
        releaseMain(['--out', out, '--platform', 'windows-x64'], repo),
        /Unknown platform windows-x64/,
      )
      await assert.rejects(
        buildRelease({ repo: work, version: '0.1.8', out }),
        /Build lib\/ first/,
      )
    })

    it('normalizeProducts defaults to both archives and refuses an unknown one', () => {
      assert.deepEqual(normalizeProducts(undefined), ['mason', 'cli'])
      assert.deepEqual(normalizeProducts([]), ['mason', 'cli'])
      assert.deepEqual(normalizeProducts(['cli', 'cli']), ['cli'])
      assert.deepEqual(normalizeProducts(['mason', 'cli', 'mason']), [
        'mason',
        'cli',
      ])
      assert.throws(() => normalizeProducts(['rpm']), /Unknown product rpm/)
    })

    it('U9.1 --product builds one archive family and does not pack npm packages', async () => {
      const current = (
        JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) as {
          version: string
        }
      ).version
      const packed: string[] = []
      const pack = async (): Promise<string[]> => {
        packed.push('packed')
        return []
      }
      const cliOut = path.join(work, 'cli-only')
      assert.equal(
        await releaseMain(
          ['--out', cliOut, '--platform', 'linux-x64', '--product', 'cli'],
          repo,
          { build: { binaries }, pack },
        ),
        0,
      )
      assert.deepEqual(packed, [])
      assert(
        existsSync(path.join(cliOut, cliArchiveName(current, 'linux-x64'))),
      )
      assert(existsSync(path.join(cliOut, 'SHA256SUMS.cli')))
      assert(!existsSync(path.join(cliOut, 'SHA256SUMS')))
      assert(!existsSync(path.join(cliOut, 'install.sh')))
      assert(!existsSync(path.join(cliOut, tarballName(current, 'linux-x64'))))
      // The UDM conditioner ships with the service release only.
      assert(!existsSync(path.join(cliOut, udmTarballName(current))))
      assert(!existsSync(path.join(cliOut, 'SHA256SUMS.udm')))
      const modules = path.join(work, 'tiny-modules')
      mkdirSync(path.join(modules, 'leftpad'), { recursive: true })
      writeFileSync(path.join(modules, 'leftpad', 'LICENSE'), 'MIT\n')
      const masonOut = path.join(work, 'mason-only')
      assert.equal(
        await releaseMain(
          ['--out', masonOut, '--platform', 'linux-x64', '--product', 'mason'],
          repo,
          {
            build: {
              nodeVersion: '24.22.0',
              nodeSource: distBase,
              binaries,
              modules,
            },
            pack,
          },
        ),
        0,
      )
      assert.deepEqual(packed, [])
      assert(existsSync(path.join(masonOut, tarballName(current, 'linux-x64'))))
      assert(existsSync(path.join(masonOut, 'install.sh')))
      assert(existsSync(path.join(masonOut, 'SHA256SUMS')))
      assert(!existsSync(path.join(masonOut, 'SHA256SUMS.cli')))
      assert(
        !existsSync(path.join(masonOut, cliArchiveName(current, 'linux-x64'))),
      )
      const sums = readFileSync(path.join(masonOut, 'SHA256SUMS'), 'utf8')
      assert(sums.includes(tarballName(current, 'linux-x64')))
      assert(sums.includes('install.sh'))
      // What the Masonfile's mason stage saves and its github stage uploads.
      assert(existsSync(path.join(masonOut, udmTarballName(current))))
      assert.match(
        readFileSync(path.join(masonOut, 'SHA256SUMS.udm'), 'utf8'),
        new RegExp(`^[0-9a-f]{64}  ${udmTarballName(current)}\\n$`),
      )
      assert(!sums.includes('udm'))
      const bad = path.join(work, 'bad-product')
      await assert.rejects(
        releaseMain(['--out', bad, '--product', 'nope'], repo),
        /Unknown product nope/,
      )
      await assert.rejects(
        releaseMain(['--out', bad, '--product'], repo),
        /--product needs mason or cli/,
      )
      await assert.rejects(
        releaseMain(['--out', bad, '--product', '--platform'], repo),
        /--product needs mason or cli/,
      )
      assert(!existsSync(bad))
    })

    it('U9.1 cuts a release only as the version package.json carries, or a prerelease of it, tagged v<version>', async () => {
      assert.deepEqual(releaseVersion('1.0.0'), {
        version: '1.0.0',
        prerelease: false,
      })
      assert.deepEqual(
        releaseVersion('1.0.0', { version: '1.0.0', tag: 'v1.0.0' }),
        { version: '1.0.0', prerelease: false },
      )
      // A prerelease of it is always published as one.
      assert.deepEqual(
        releaseVersion('1.0.0', {
          version: '1.0.0-dev.2',
          tag: 'v1.0.0-dev.2',
        }),
        { version: '1.0.0-dev.2', prerelease: true },
      )
      assert.deepEqual(releaseVersion('1.0.0', { prerelease: true }), {
        version: '1.0.0',
        prerelease: true,
      })
      for (const version of [
        '0.6.0',
        '1.0.1',
        '1.0.0.1',
        '1.0.0dev',
        '2.0.0-dev.1',
      ])
        assert.throws(
          () => releaseVersion('1.0.0', { version }),
          /package\.json says 1\.0\.0/,
          version,
        )
      assert.throws(
        () =>
          releaseVersion('1.0.0', { version: '1.0.0-dev.2', tag: 'v1.0.0' }),
        /Tag 1\.0\.0-dev\.2 as v1\.0\.0-dev\.2, not v1\.0\.0/,
      )
      // The script refuses before it builds anything.
      const out = path.join(work, 'refused')
      await assert.rejects(
        releaseMain(['--version', '0.0.1', '--out', out], repo),
        /package\.json says/,
      )
      assert(!existsSync(out))
    })

    it('U1.7 a --prerelease publish is never marked latest', () => {
      const files = ['/out/SHA256SUMS']
      assert.deepEqual(
        releaseCreateArgs(
          'v0.2.0-dev.1',
          'example/mason',
          '0.2.0-dev.1',
          files,
          true,
        ),
        [
          'release',
          'create',
          'v0.2.0-dev.1',
          '--repo',
          'example/mason',
          '--title',
          'Mason 0.2.0-dev.1',
          '--notes',
          'Mason 0.2.0-dev.1',
          '--prerelease',
          '--latest=false',
          '/out/SHA256SUMS',
        ],
      )
      assert.deepEqual(
        releaseCreateArgs('v0.2.0', 'example/mason', '0.2.0', files),
        [
          'release',
          'create',
          'v0.2.0',
          '--repo',
          'example/mason',
          '--title',
          'Mason 0.2.0',
          '--notes',
          'Mason 0.2.0',
          '/out/SHA256SUMS',
        ],
      )
    })

    it('U9.2 runs helper commands as root or as the Mason user through sudo, and restarts the worker service', async () => {
      const ran: Array<{
        file: string
        args: string[]
        cwd?: string
        input?: string
      }> = []
      const program = async (
        file: string,
        args: string[],
        options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string },
      ): Promise<{ stdout: string; stderr: string }> => {
        ran.push({
          file,
          args,
          ...(options.cwd == null ? {} : { cwd: options.cwd }),
          ...(options.input == null ? {} : { input: options.input }),
        })
        return { stdout: 'ok', stderr: '' }
      }
      const user = { name: 'mason', uid: 502, gid: 20, home: '/Users/mason' }
      const mac = systemContext(
        'darwin',
        user,
        { applications: '/tmp/apps' },
        program,
      )
      assert.equal(mac.paths.applications, '/tmp/apps')
      assert.equal(
        mac.paths.keyFile,
        '/Library/Application Support/Mason/master.pub',
      )
      assert.deepEqual(
        await mac.run('xcodebuild', ['-license', 'accept'], {
          cwd: '/tmp',
          input: 'y',
        }),
        { stdout: 'ok', stderr: '' },
      )
      await mac.run('brew', ['install', 'jq'], { asUser: true })
      await mac.restartService()
      await mac.restartHelper()
      const linux = systemContext('linux', user, {}, program)
      assert.equal(linux.paths.keyFile, '/etc/mason/master.pub')
      assert.deepEqual(helperPaths('linux'), {
        socket: '/run/mason/helper.sock',
        keyFile: '/etc/mason/master.pub',
        work: '/var/lib/mason-helper/work',
      })
      await linux.restartService()
      await linux.restartHelper()
      assert.deepEqual(ran, [
        {
          file: 'xcodebuild',
          args: ['-license', 'accept'],
          cwd: '/tmp',
          input: 'y',
        },
        {
          file: 'sudo',
          args: ['-u', 'mason', '-H', '--', 'brew', 'install', 'jq'],
        },
        {
          file: 'launchctl',
          args: ['kickstart', '-k', 'gui/502/app.mason.worker'],
        },
        {
          file: 'launchctl',
          args: ['kickstart', '-k', 'system/app.mason.helper'],
        },
        { file: 'systemctl', args: ['restart', 'mason-worker'] },
        {
          file: 'systemctl',
          args: ['--no-block', 'restart', 'mason-helper'],
        },
      ])
      // The default runs the program itself.
      const real = systemContext('darwin', user)
      assert.equal(
        (await real.run('/bin/cat', [], { input: 'piped' })).stdout,
        'piped',
      )
      // A program that exits before reading a large input settles on its
      // exit; the failed write raises no uncaught EPIPE.
      const unread = 'y\n'.repeat(512 * 1024)
      assert.equal(
        (await real.run('/bin/sh', ['-c', 'echo done'], { input: unread }))
          .stdout,
        'done\n',
      )
      await assert.rejects(
        real.run('/bin/sh', ['-c', 'exit 3'], { input: unread }),
        /Command failed/,
      )
      // A stdin error other than EPIPE stops the program, and the request
      // fails with that error only once the program has exited.
      const stdinDir = root()
      const stdinError = Object.assign(new Error('write EIO'), { code: 'EIO' })
      const undo = stdinFailure(stdinDir, 'helper input', stdinError)
      try {
        await assert.rejects(
          real.run('/bin/sh', ['-c', stoppableScript(stdinDir)], {
            input: 'helper input',
          }),
          (thrown) => {
            assert.strictEqual(thrown, stdinError)
            assert(stopped(stdinDir), 'the program ended before the failure')
            return true
          },
        )
      } finally {
        undo()
      }

      // Unreadable and oversized requests end the connection; a silent helper times out.
      const dir = root()
      const socket = path.join(socketDir(), 'helper.sock')
      const server = await serveHelper(socket, mac)
      try {
        const reply = await new Promise<string>((resolve) => {
          const connection = createConnection(socket)
          let text = ''
          connection.setEncoding('utf8')
          connection.on('data', (chunk: string) => (text += chunk))
          connection.on('close', () => resolve(text))
          connection.write('not json\n')
        })
        assert.deepEqual(JSON.parse(reply), {
          ok: false,
          error: 'Unreadable request',
        })
        const closed = await new Promise<boolean>((resolve) => {
          const connection = createConnection(socket)
          connection.on('close', () => resolve(true))
          connection.on('error', () => undefined)
          connection.write('x'.repeat(1024 * 1024 + 10))
        })
        assert(closed)
      } finally {
        server.close()
      }
      const held: Array<import('node:net').Socket> = []
      const silent = createSocketServer((socket) => {
        held.push(socket)
      }).listen(path.join(dir, 'silent.sock'))
      await new Promise((resolve) => silent.once('listening', resolve))
      try {
        await assert.rejects(
          helperRequest(path.join(dir, 'silent.sock'), 'key.set', {}, 200),
          /did not answer/,
        )
      } finally {
        for (const socket of held) socket.destroy()
        silent.close()
      }
    })

    it('U9.2 mason helper runs only as root and needs the service user', async () => {
      const fake = (euid: number): ServiceSystem =>
        ({
          euid,
          platform: 'darwin',
          user: () => undefined,
        }) as unknown as ServiceSystem
      const cli = io({ system: () => fake(501) })
      assert.equal(await nodeMain(['helper', '--user', 'mason'], cli), 1)
      assert.match(cli.errors.join('\n'), /The helper runs as root/)
      const root0 = io({ system: () => fake(0) })
      assert.equal(await nodeMain(['helper'], root0), 1)
      assert.match(root0.errors.join('\n'), /Usage: mason helper --user <name>/)
    })

    it('U3.9 mason helper serves at the socket, key file and work directory it is given', async () => {
      const dir = mkdtempSync(path.join(root(), 'helper-at-'))
      const socket = path.join(socketDir(), 'run', 'helper.sock')
      const keyFile = path.join(dir, 'master.pub')
      let stop!: () => void
      const stopped = new Promise<void>((resolve) => {
        stop = resolve
      })
      const cli = io({
        system: () =>
          ({
            euid: 0,
            platform: 'darwin',
            changeable: () => undefined,
            user: () => ({
              uid: process.getuid!(),
              gid: process.getgid!(),
              home: dir,
            }),
          }) as unknown as ServiceSystem,
        // What the helper had said when it asked for its stop: nothing, as
        // it asks before it serves.
        stopped: async () => {
          linesWhenAsked = [...cli.lines]
          await stopped
        },
      })
      let linesWhenAsked: string[] | undefined
      const serving = nodeMain(
        [
          'helper',
          '--user',
          'mason',
          '--socket',
          socket,
          '--key-file',
          keyFile,
          '--work',
          path.join(dir, 'work'),
        ],
        cli,
      )
      const { publicKey } = generateKeyPairSync('ed25519')
      const der = publicKey
        .export({ type: 'spki', format: 'der' })
        .toString('base64')
      for (let tries = 0; !existsSync(socket) && tries < 200; tries++)
        await new Promise((resolve) => setTimeout(resolve, 10))
      await helperRequest(socket, 'key.set', { publicKey: der })
      assert(existsSync(keyFile), 'the master key is kept where it was told')
      stop()
      assert.equal(await serving, 0)
      assert.deepEqual(cli.lines, ['Mason helper serving mason'])
      assert.deepEqual(linesWhenAsked, [])
    })

    it('U9.14 mason releases list, add and current through the master', async () => {
      const c = await cluster(root(), { workers: [] })
      try {
        const data = c.master.dir
        assert.deepEqual(await controlRequest(data, 'releases.list'), [])
        assert.equal(
          await controlRequest(data, 'releases.add', {
            dir: path.resolve(releases['2.99.1']!),
          }),
          '2.99.1',
        )
        assert.equal(
          await controlRequest(data, 'releases.add', {
            dir: path.resolve(releases['2.99.2']!),
          }),
          '2.99.2',
        )
        assert.deepEqual(
          await controlRequest(data, 'releases.current', { version: '2.99.1' }),
          { current: '2.99.1' },
        )
        assert.deepEqual(await controlRequest(data, 'releases.current', {}), {
          current: '2.99.1',
        })
        assert.deepEqual(await controlRequest(data, 'releases.list'), [
          { version: '2.99.1', platforms: fixturePlatforms, current: true },
          { version: '2.99.2', platforms: fixturePlatforms, current: false },
        ])
        await assert.rejects(
          controlRequest(data, 'releases.fetch', { tag: 'v0.0.0-none' }),
        )
        const cli = io()
        assert.equal(
          await nodeMain(['releases', 'bogus', '--data', data], cli),
          1,
        )
        assert.deepEqual(cli.errors, [
          '`releases` is a mason command now: run `mason releases …`',
        ])
      } finally {
        await c.close()
      }
    })

    it('U9.13 refuses an offer before any bytes move, and installs a system release through the helper, giving it the master key first', async () => {
      const dir = root()
      mkdirSync(path.join(dir, 'master'))
      mkdirSync(path.join(dir, 'other'))
      const master = loadIdentity(path.join(dir, 'master'))
      const other = loadIdentity(path.join(dir, 'other'))
      const spki = (key: typeof master.publicKey): string =>
        key.export({ type: 'spki', format: 'der' }).toString('base64')
      const tarball = path.join(
        releases['2.99.2']!,
        tarballName('2.99.2', here as never),
      )
      const manifest = {
        version: '2.99.2',
        platform: here,
        sha256: sha256(tarball),
      }
      const signature = signRelease(manifest, master.privateKey)
      const base: UpdateContext = {
        masterKey: () => master.publicKey,
        version: '2.99.1',
        busy: () => false,
        install: {
          kind: 'system',
          appRoot: path.join(dir, 'opt', '2.99.1'),
          prefix: path.join(dir, 'opt'),
        },
        scratch: path.join(dir, 'scratch'),
        helperSocket: path.join(dir, 'helper.sock'),
        restart: () => undefined,
      }
      const refused = (
        patch: Partial<UpdateContext>,
        offer = manifest,
        sig = signature,
      ): string => {
        try {
          checkOffer(offer, sig, { ...base, ...patch })
          return 'accepted'
        } catch (error) {
          return (error as Error).message
        }
      }
      // Without the helper a system install refuses it, and says what to run.
      assert.equal(refused({}), noHelperForRelease(false))
      assert.equal(refused({ inMaster: true }), noHelperForRelease(true))
      assert.equal(
        refused({
          install: { kind: 'user', appRoot: dir, prefix: dir, bindir: dir },
        }),
        'accepted',
      )
      writeFileSync(base.helperSocket, '')
      assert.equal(refused({}), 'accepted')
      assert.match(refused({ masterKey: () => undefined }), /no master key/)
      assert.match(
        refused({}, manifest, signRelease(manifest, other.privateKey)),
        /does not verify/,
      )
      assert.match(refused({ version: '3.0.0' }), /another major version/)
      assert.match(refused({ version: '2.99.2' }), /not newer/)
      // The same release again, when root must install its files anew; never an older one.
      assert.equal(
        refused({ version: '2.99.2', renew: () => true }),
        'accepted',
      )
      assert.match(
        refused({ version: '2.99.3', renew: () => true }),
        /not newer/,
      )
      // A release is newer than its own prereleases.
      assert.equal(refused({ version: '2.99.2-dev.3' }), 'accepted')
      const foreign = {
        ...manifest,
        platform: here === 'linux-x64' ? 'darwin-arm64' : 'linux-x64',
      }
      assert.match(
        refused({}, foreign, signRelease(foreign, master.privateKey)),
        /does not run on/,
      )
      // Another node of this computer installed a release of another major.
      mkdirSync(path.join(dir, 'next'))
      symlinkSync('3.0.0', path.join(dir, 'next', 'current'))
      assert.equal(
        refused({
          install: {
            kind: 'system',
            appRoot: path.join(dir, 'next', '2.99.1'),
            prefix: path.join(dir, 'next'),
          },
        }),
        'Release 2.99.2 is another major version than 3.0.0',
      )
      assert.match(
        refused({ install: { kind: 'checkout', appRoot: repo } }),
        /source checkout/,
      )
      assert.match(
        refused({ busy: () => true }),
        /A stage, a WebDriverAgent build or work on its VMs is running/,
      )

      // A system install goes to the helper, which checks the signature again.
      const user = {
        name: process.env.USER ?? 'paul',
        uid: process.getuid!(),
        gid: process.getgid!(),
        home: dir,
      }
      let restarted = 0
      // How many worker restarts came before the helper's own.
      let helperRestarted: number | undefined
      const helper: HelperContext = {
        platform: 'darwin',
        user,
        paths: {
          keyFile: path.join(dir, 'Mason', 'master.pub'),
          prefix: path.join(dir, 'opt'),
          bindir: path.join(dir, 'bin'),
          applications: path.join(dir, 'Applications'),
          work: path.join(dir, 'work'),
        },
        run: async () => ({ stdout: '', stderr: '' }),
        restartService: async () => {
          restarted++
        },
        restartHelper: async () => {
          helperRestarted = restarted
        },
      }
      // The helper has no master key yet: it was not listening when the worker paired.
      let server = await serveHelper(base.helperSocket, helper)
      try {
        const stream = new EventEmitter() as EventEmitter & {
          written: Buffer[]
          ended: boolean
          aborted?: string
          write(chunk: Buffer): Promise<void>
          end(): void
          abort(reason: string): void
        }
        stream.written = []
        stream.ended = false
        stream.write = async (chunk): Promise<void> => {
          stream.written.push(chunk)
        }
        stream.end = (): void => {
          stream.ended = true
        }
        stream.abort = (reason): void => {
          stream.aborted = reason
        }
        const receiving = receiveUpdate(
          stream as never,
          { manifest, signature },
          base,
        )
        await new Promise((resolve) => setImmediate(resolve))
        stream.emit('data', readFileSync(tarball))
        stream.emit('end')
        await receiving
        assert.equal(stream.aborted, undefined)
        assert.deepEqual(JSON.parse(Buffer.concat(stream.written).toString()), {
          installed: '2.99.2',
        })
        assert.equal(readlinkSync(path.join(dir, 'opt', 'current')), '2.99.2')
        // The helper answers before it restarts the worker's service.
        assert.equal(restarted, 0)
        const deadline = Date.now() + 5000
        while (helperRestarted == null && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50))
        assert.equal(restarted, 1)
        // Then itself, after the worker; it takes nothing new until its
        // service manager has started it again.
        assert.equal(helperRestarted, 1)
        server.close()
        server = await serveHelper(base.helperSocket, helper)
        assert.equal(
          readFileSync(helper.paths.keyFile, 'utf8').trim(),
          spki(master.publicKey),
        )
        // Another node of this computer has installed a later release: the
        // worker restarts into that one, which stays.
        const current = path.join(dir, 'opt', 'current')
        const later: UpdateContext[] = [
          base,
          {
            ...base,
            install: {
              kind: 'user',
              appRoot: path.join(dir, 'opt', '2.99.1'),
              prefix: path.join(dir, 'opt'),
              bindir: path.join(dir, 'bin'),
            },
            restart: (): void => {
              restarted++
            },
          },
        ]
        cpSync(
          path.join(dir, 'opt', '2.99.2'),
          path.join(dir, 'opt', '2.99.3'),
          { recursive: true, verbatimSymlinks: true },
        )
        rmSync(current)
        symlinkSync('2.99.3', current)
        for (const [i, context] of later.entries()) {
          const said: string[] = []
          stream.written = []
          const behind = Object.assign(new EventEmitter(), {
            write: stream.write,
            end: stream.end,
            abort: stream.abort,
          }) as typeof stream
          const taking = receiveUpdate(
            behind as never,
            { manifest, signature },
            { ...context, log: (line) => said.push(line) },
          )
          await new Promise((resolve) => setImmediate(resolve))
          behind.emit('data', readFileSync(tarball))
          behind.emit('end')
          await taking
          assert.equal(stream.aborted, undefined)
          assert.deepEqual(
            JSON.parse(Buffer.concat(stream.written).toString()),
            { installed: '2.99.3' },
          )
          assert.match(said.join(), /^Mason 2\.99\.3 is already installed, /)
          assert.equal(readlinkSync(current), '2.99.3')
          const until = Date.now() + 5000
          while (restarted < 2 + i && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 50))
          assert.equal(restarted, 2 + i)
        }
        restarted = 1
        rmSync(current)
        symlinkSync('2.99.2', current)
        server.close()
        server = await serveHelper(base.helperSocket, helper)
        // A tarball that does not match its digest is refused.
        const bad = Object.assign(new EventEmitter(), {
          write: stream.write,
          end: stream.end,
          abort: stream.abort,
        }) as typeof stream
        const failing = receiveUpdate(
          bad as never,
          { manifest, signature },
          base,
        )
        await new Promise((resolve) => setImmediate(resolve))
        bad.emit('data', Buffer.from('not the release'))
        bad.emit('end')
        await failing
        assert.match(String(stream.aborted), /does not match its signed digest/)
        // A helper that trusts another master refuses the update.
        writeFileSync(helper.paths.keyFile, spki(other.publicKey) + '\n')
        stream.aborted = undefined
        const keyed = Object.assign(new EventEmitter(), {
          write: stream.write,
          end: stream.end,
          abort: stream.abort,
        }) as typeof stream
        const refusing = receiveUpdate(
          keyed as never,
          { manifest, signature },
          base,
        )
        await new Promise((resolve) => setImmediate(resolve))
        keyed.emit('data', readFileSync(tarball))
        keyed.emit('end')
        await refusing
        assert.match(String(stream.aborted), /A master key is already set/)
        assert.equal(restarted, 1)
      } finally {
        server.close()
      }
    })
  })
})
