import { createPublicKey, randomBytes, type KeyObject } from 'node:crypto'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import {
  compareSemver,
  installTarball,
  major,
  verifyRelease,
  type ReleaseManifest,
} from '../release/install.js'
import {
  ownedBy,
  SOFTNET,
  SOFTNET_DIR,
  softnetReady,
} from '../vmhost/softnet.js'
import {
  hashOf,
  ProxmoxRefused,
  proxmoxLedger,
  proxmoxSetup,
  proxmoxCapacity,
  proxmoxSnippetRemove,
  proxmoxSnippetWrite,
  proxmoxTemplate,
  proxmoxWan,
} from './proxmox.js'

/** What the helper needs from the computer; tests replace the commands. */
export interface HelperContext {
  platform: 'darwin' | 'linux'
  /** The computer's architecture; the helper's own when absent. */
  arch?: string
  /** The Mason service's user: the only account that can reach the socket. */
  user: { name: string; uid: number; gid: number; home: string }
  paths: {
    /** Root-owned master public key: /Library/Application Support/Mason/master.pub or /etc/mason/master.pub. */
    keyFile: string
    /** /opt/mason */
    prefix: string
    /** /usr/local/bin */
    bindir: string
    /** /Applications */
    applications: string
    /** Root-owned scratch space for expanding Xcode archives. */
    work: string
    /** Homebrew's prefix on Apple silicon: /opt/homebrew. */
    homebrew?: string
    /** Proxmox's image directory: /var/lib/vz/template/iso. */
    iso?: string
    /** Proxmox's API certificate: /etc/pve/local/pve-ssl.pem. */
    pveCert?: string
    /** An uploaded or ACME API certificate: /etc/pve/local/pveproxy-ssl.pem. */
    pveProxyCert?: string
    /** Proxmox's cluster file system: /etc/pve. */
    pve?: string
    /** The kernel's network interfaces: /sys/class/net. */
    sysNet?: string
    /** The `mason-snippets` storage's directory: /var/lib/mason-snippets. */
    snippets?: string
    /** Softnet's directory: /Library/Application Support/Mason/softnet. */
    softnet?: string
  }
  /** Downloads; tests answer them. */
  fetch?: (url: string) => Promise<Response>
  /** The softnet release to install: Mason's pin; tests give their own. */
  softnetRelease?: typeof SOFTNET
  /** Runs a command as root, or as the service's user with `asUser`. */
  run(
    command: string,
    args: string[],
    options?: {
      asUser?: boolean
      env?: Record<string, string>
      cwd?: string
      input?: string
    },
  ): Promise<{ stdout: string; stderr: string }>
  /** Restarts the worker service so it runs the newly installed release. */
  restartService(): Promise<void>
  /**
   * Has the helper's own service manager restart it into the newly
   * installed release, once no other request is in progress.
   */
  restartHelper(): Promise<void>
}

export class Refused extends Error {}

/** A Proxmox op's refusal is the helper's. */
async function refusing<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task()
  } catch (error) {
    if (error instanceof ProxmoxRefused) throw new Refused(error.message)
    throw error
  }
}

const asObject = (value: unknown): Record<string, unknown> => {
  if (value == null || typeof value !== 'object' || Array.isArray(value))
    throw new Refused('Arguments must be an object')
  return value as Record<string, unknown>
}
const names = (
  value: unknown,
  what: string,
  pattern = /^[a-z0-9][a-z0-9@._+-]{0,99}$/,
): string[] => {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 100 ||
    value.some((item) => typeof item !== 'string' || !pattern.test(item))
  )
    throw new Refused(`${what} must be a list of package names`)
  return value as string[]
}
/**
 * A Homebrew formula or cask: a plain name, or one fully qualified by its
 * tap (`owner/tap/formula`), with two slashes at most.
 */
const BREW_NAME =
  /^(?:[a-z0-9][a-z0-9_-]{0,38}\/[a-z0-9][a-z0-9._-]{0,49}\/)?[a-z0-9][a-z0-9@._+-]{0,99}$/
/** The tap a fully qualified formula comes from (`owner/tap`); none for a core one. */
export const tapOf = (name: string): string | undefined => {
  const parts = name.split('/')
  return parts.length === 3 ? `${parts[0]!}/${parts[1]!}` : undefined
}
/** Homebrew's prefix: /opt/homebrew, the default on Apple silicon. */
const homebrewPrefix = (context: HelperContext): string =>
  context.paths.homebrew ?? '/opt/homebrew'
/** The brew program: Mason's or the owner's (/usr/local on Intel), else from the path. */
const brewProgram = (context: HelperContext): string =>
  [
    path.join(homebrewPrefix(context), 'bin', 'brew'),
    ...(context.paths.homebrew == null ? ['/usr/local/bin/brew'] : []),
  ].find((file) => existsSync(file)) ?? 'brew'
/**
 * How every command runs as the service's user: from its home, since `git`
 * and `brew` fail in root's home ("Unable to read current working
 * directory"), without Homebrew's analytics, and with git reading neither
 * the system's nor the user's git config (as `checkoutEnvironment` does).
 * The user's `~/.gitconfig` may rewrite `https://github.com/` to SSH
 * (`url.git@github.com:.insteadOf`), and the helper runs with no SSH agent
 * for a key that may have a passphrase, so a public clone would fail with
 * `Permission denied (publickey)`. The user's file is left unchanged.
 */
export const asServiceUser = (
  context: HelperContext,
  env: Record<string, string> = {},
): { asUser: true; cwd: string; env: Record<string, string> } => ({
  asUser: true,
  cwd: context.user.home,
  env: {
    HOMEBREW_NO_ANALYTICS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...env,
  },
})
/** A failed command's message with what it printed. */
const failureText = (error: unknown): string =>
  [
    (error as Error)?.message,
    (error as { stdout?: unknown })?.stdout,
    (error as { stderr?: unknown })?.stderr,
  ]
    .filter((part) => typeof part === 'string' && part !== '')
    .join('\n')
/** The last line a failed command printed, for a refusal. */
const lastLine = (error: unknown): string =>
  failureText(error)
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .pop() ?? 'it failed'

/** The standard directories of Homebrew's prefix, made for the service's user. */
const HOMEBREW_DIRECTORIES = [
  'bin',
  'etc',
  'include',
  'lib',
  'sbin',
  'share',
  'var',
  'opt',
  'Cellar',
  'Caskroom',
  'Frameworks',
]

/** Tart's formula: it moved from cirruslabs/cli to openai/tools. */
export const TART_FORMULA = 'openai/tools/tart'
/** Tart's network helper, from the same tap. */
const TART_SOFTNET = 'openai/tools/softnet'

/** How many same-tap dependencies one install may trust, one formula at a time. */
const MAX_TRUSTS = 10

/**
 * Homebrew's official core and cask taps: since Homebrew 4 it installs
 * their formulae and casks from its API and no longer clones them.
 */
const API_TAPS = new Set(['homebrew/core', 'homebrew/cask'])

/**
 * Clones each tap the request names that Homebrew does not have yet, as
 * the service's user, into `$(brew --repository)/Library/Taps/<owner>/
 * homebrew-<repo>`, so `brew install` finds it and does not clone it.
 * Homebrew's API taps are left to `brew install`, which resolves their
 * names without a clone.
 * Brew's own clone cannot ignore the user's git config: `bin/brew` re-execs
 * itself through `env -i`, which drops `GIT_CONFIG_NOSYSTEM` and
 * `GIT_CONFIG_GLOBAL`, so a user whose `~/.gitconfig` rewrites GitHub to SSH
 * could not tap a public repository. A clone that fails (a private tap that
 * needs the user's credential helper, a proxy in the user's git config)
 * falls back to `brew tap`, which reads that config. Returns a log line for
 * each tap.
 */
async function cloneTaps(
  context: HelperContext,
  brew: string,
  taps: Set<string>,
): Promise<string[]> {
  const cloned: string[] = []
  const wanted = [...taps].filter(
    (tap) => !API_TAPS.has(tap.replace(/\/homebrew-/, '/')),
  )
  if (wanted.length === 0) return cloned
  const { stdout } = await context.run(
    brew,
    ['--repository'],
    asServiceUser(context),
  )
  const repository = stdout.trim() || homebrewPrefix(context)
  for (const tap of wanted) {
    const [owner, name] = tap.split('/') as [string, string]
    const repo = `homebrew-${name.replace(/^homebrew-/, '')}`
    const dir = path.join(repository, 'Library', 'Taps', owner, repo)
    if (existsSync(dir)) continue
    const url = `https://github.com/${owner}/${repo}`
    try {
      await context.run('git', ['clone', url, dir], asServiceUser(context))
    } catch (error) {
      // A private tap, or a proxy set in the user's git config: brew's own
      // tap reads that config, as it did before the helper cloned taps.
      const cloneError = lastLine(error)
      try {
        await context.run(brew, ['tap', tap], asServiceUser(context))
      } catch (tapError) {
        throw new Refused(
          `Could not tap ${tap}: ${cloneError}; brew tap ${tap}: ${lastLine(tapError)}`,
        )
      }
      cloned.push(
        `Tapped ${tap} with brew tap: git clone ${url} failed: ${cloneError}`,
      )
      continue
    }
    cloned.push(`Tapped ${tap}: git clone ${url} ${dir}`)
  }
  return cloned
}

/**
 * `brew install`, trusting a same-tap dependency Homebrew refuses to load.
 * Since Homebrew 6 installing `owner/tap/formula` trusts that formula only;
 * a dependency from the same tap is refused ("Refusing to load formula
 * owner/tap/dep from untrusted tap owner/tap"). Each such dependency of a
 * tap the request named is trusted by itself and the install retried. A
 * whole tap, or a formula of a tap the request did not name, never is.
 * A named tap Homebrew lacks is cloned first by the helper (`cloneTaps`),
 * since brew's own clone would follow the user's git config.
 */
async function brewInstall(
  context: HelperContext,
  args: string[],
  requested: string[],
  steps: string[] = [],
): Promise<string[]> {
  const brew = brewProgram(context)
  const taps = new Set(requested.map(tapOf).filter((tap) => tap != null))
  steps.push(...(await cloneTaps(context, brew, taps)))
  const trustedFormulae: string[] = []
  for (let trusted = 0; ; trusted++) {
    try {
      await context.run(brew, ['install', ...args], asServiceUser(context))
      return trustedFormulae
    } catch (error) {
      const refused =
        /Refusing to load formula (\S+?) from untrusted tap (\S+?)\.?(?:\s|$)/.exec(
          failureText(error),
        )
      if (refused == null) throw error
      const formula = refused[1]!
      const tap = tapOf(formula)
      if (!BREW_NAME.test(formula) || tap == null || !taps.has(tap))
        throw new Refused(
          `Homebrew refused ${formula} from the untrusted tap ${refused[2]!}, which the request did not name`,
        )
      if (trusted >= MAX_TRUSTS)
        throw new Refused(
          `Homebrew still refuses formulae from ${tap} after trusting ${MAX_TRUSTS}`,
        )
      await context.run(
        brew,
        ['trust', '--formula', formula],
        asServiceUser(context),
      )
      trustedFormulae.push(formula)
    }
  }
}

/**
 * Installs Mason's pinned softnet (`SOFTNET`) set-user-ID root in root's
 * own directory, where Tart finds it first and runs it without a password.
 * The release is checked by its SHA-256 before it is unpacked, and the
 * program by its own; one already in place and unchanged is kept.
 */
export async function installSoftnet(context: HelperContext): Promise<string> {
  const release = context.softnetRelease ?? SOFTNET
  const dir = context.paths.softnet ?? SOFTNET_DIR
  const owner = process.getuid?.() ?? 0
  for (const each of [path.dirname(dir), dir]) {
    if (!existsSync(each)) mkdirSync(each, { mode: 0o755 })
    const stat = lstatSync(each)
    if (!stat.isDirectory() || !ownedBy(stat, owner))
      throw new Refused(`${each} is not root's own directory`)
  }
  const program = path.join(dir, 'softnet')
  if (
    softnetReady(dir, owner) &&
    (await hashOf(program, 'sha256')) === release.binarySha256
  )
    return `softnet ${release.version} is already in ${dir}`
  mkdirSync(context.paths.work, { recursive: true, mode: 0o700 })
  const scratch = mkdtempSync(path.join(context.paths.work, 'softnet-'))
  try {
    const tarball = path.join(scratch, 'softnet.tar.gz')
    const response = await (context.fetch ?? fetch)(release.url)
    if (!response.ok || response.body == null)
      throw new Refused(
        `softnet ${release.version} could not be downloaded: ${release.url} answered ${response.status}`,
      )
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      createWriteStream(tarball),
    )
    const got = await hashOf(tarball, 'sha256')
    if (got !== release.tarballSha256)
      throw new Refused(
        `${release.url} does not match Mason's pin: sha256 ${got}, expected ${release.tarballSha256}`,
      )
    await context.run('tar', ['-xzof', tarball, '-C', scratch, 'softnet'])
    const unpacked = path.join(scratch, 'softnet')
    if (
      !lstatSync(unpacked).isFile() ||
      (await hashOf(unpacked, 'sha256')) !== release.binarySha256
    )
      throw new Refused(
        `The softnet program in ${release.url} does not match Mason's pin`,
      )
    // A new file the helper writes is root's own: tar, as root, keeps the
    // archive's owner, and a copy keeps the unpacked file's. It is renamed
    // over whatever was there.
    const temporary = `${program}.${randomBytes(6).toString('hex')}.new`
    writeFileSync(temporary, readFileSync(unpacked), {
      mode: 0o700,
      flag: 'wx',
    })
    chmodSync(temporary, 0o4755)
    renameSync(temporary, program)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return `Installed softnet ${release.version} in ${dir}, set-user-ID root`
}

/**
 * Installs Homebrew in its default prefix for the service's user, without
 * its interactive installer or a sudo password: Command Line Tools when
 * missing, the prefix owned by the user (group admin, mode 0775), Homebrew's
 * latest release cloned into it, then `brew update`, which pours Homebrew's
 * portable Ruby and fetches the core taps. Present already, it is left as is.
 */
export async function bootstrapHomebrew(
  context: HelperContext,
): Promise<{ installed: boolean; version: string }> {
  if (context.platform !== 'darwin')
    throw new Refused('Homebrew is installed by Mason on macOS only')
  // Homebrew's prefix on Intel is /usr/local, which Mason does not lay out.
  if ((context.arch ?? process.arch) !== 'arm64')
    throw new Refused(
      'Mason installs Homebrew on Apple silicon only: on this Intel Mac, install it from brew.sh by hand',
    )
  const prefix = homebrewPrefix(context)
  const brew = path.join(prefix, 'bin', 'brew')
  const user = asServiceUser(context)
  const version = async (): Promise<string> => {
    const { stdout } = await context.run(brew, ['--version'], user)
    return /Homebrew (\S+)/.exec(stdout)?.[1] ?? stdout.trim()
  }
  if (existsSync(brew)) return { installed: false, version: await version() }
  try {
    await context.run('xcode-select', ['-p'])
  } catch {
    await operations['clt.install']!({}, context)
  }
  mkdirSync(prefix, { recursive: true })
  if (readdirSync(prefix).length > 0)
    throw new Refused(`${prefix} holds files but no Homebrew; move them away`)
  const owner = `${context.user.name}:admin`
  // -h: a link is changed itself, never the file it points to.
  await context.run('chown', ['-h', owner, prefix])
  await context.run('chmod', ['-h', '775', prefix])
  const repository = 'https://github.com/Homebrew/brew'
  let tag: string | undefined
  try {
    const { stdout } = await context.run(
      'git',
      [
        'ls-remote',
        '--tags',
        '--refs',
        '--sort=-v:refname',
        repository,
        '[0-9]*',
      ],
      user,
    )
    tag = /refs\/tags\/(\d+\.\d+\.\d+)\s*$/m.exec(stdout)?.[1]
  } catch (error) {
    throw new Refused(`Could not read Homebrew's releases: ${lastLine(error)}`)
  }
  if (tag == null) throw new Refused('Homebrew lists no release')
  try {
    await context.run(
      'git',
      ['clone', '--quiet', '--depth', '1', '--branch', tag, repository, prefix],
      user,
    )
  } catch (error) {
    rmSync(prefix, { recursive: true, force: true })
    mkdirSync(prefix, { recursive: true })
    throw new Refused(`Could not clone Homebrew ${tag}: ${lastLine(error)}`)
  }
  const directories = HOMEBREW_DIRECTORIES.map((name) =>
    path.join(prefix, name),
  )
  // The prefix is the user's by now: anything in it that is not a real
  // directory (a link to /opt/mason, say) is refused, and -h keeps a link
  // made after this check from being followed.
  for (const dir of directories) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat == null) mkdirSync(dir)
    else if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Refused(`${dir} is not a directory`)
  }
  await context.run('chown', ['-h', owner, ...directories])
  await context.run('chmod', ['-h', '775', ...directories])
  try {
    await context.run(brew, ['update', '--force', '--quiet'], user)
  } catch (error) {
    throw new Refused(`brew update failed: ${lastLine(error)}`)
  }
  return { installed: true, version: await version() }
}

/**
 * The newest Command Line Tools `softwareupdate --list` offers: labels read
 * `Command Line Tools for Xcode-26.1` on older macOS and `Command Line Tools
 * for Xcode 26.6-26.6` on macOS 26.
 */
export function newestCommandLineTools(list: string): string | undefined {
  const labels = [
    ...list.matchAll(
      /\* Label: (Command Line Tools for Xcode[- ]([\d.]+)\S*)/g,
    ),
  ]
  const parts = (version: string): number[] => version.split('.').map(Number)
  return labels
    .sort((a, b) => {
      const [x, y] = [parts(a[2]!), parts(b[2]!)]
      for (let i = 0; i < Math.max(x.length, y.length); i++)
        if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
      return 0
    })
    .at(0)?.[1]
}

const xcodeVersion = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^\d+(?:\.\d+){0,2}(?:-beta\d*|-rc\d*)?$/.test(value)
  )
    throw new Refused('Invalid Xcode version')
  return value
}
/** A regular file the service's user hands over; never a symlink. */
const userFile = (value: unknown, context: HelperContext): string => {
  if (typeof value !== 'string' || !path.isAbsolute(value))
    throw new Refused('A file is an absolute path')
  const stat = lstatSync(value)
  if (!stat.isFile()) throw new Refused('Not a regular file')
  if (stat.uid !== context.user.uid && stat.uid !== 0)
    throw new Refused('The file belongs to another user')
  return value
}
/** An Xcode bundle Mason installed: `<applications>/Xcode-<version>.app`. */
const masonXcode = (version: string, context: HelperContext): string =>
  path.join(context.paths.applications, `Xcode-${version}.app`)
/** Any Xcode bundle directly under the applications folder. */
const anyXcode = (value: unknown, context: HelperContext): string => {
  if (
    typeof value !== 'string' ||
    path.dirname(value) !== context.paths.applications ||
    !/^Xcode[A-Za-z0-9._-]*\.app$/.test(path.basename(value))
  )
    throw new Refused(
      `Xcode must be an app directly in ${context.paths.applications}`,
    )
  return value
}

export function storedKey(context: HelperContext): KeyObject | undefined {
  if (!existsSync(context.paths.keyFile)) return undefined
  return createPublicKey({
    key: Buffer.from(
      readFileSync(context.paths.keyFile, 'utf8').trim(),
      'base64',
    ),
    format: 'der',
    type: 'spki',
  })
}

function installedVersion(context: HelperContext): string | undefined {
  try {
    return readlinkSync(path.join(context.paths.prefix, 'current'))
  } catch {
    return undefined
  }
}

const developerEnv = (app: string): Record<string, string> => ({
  DEVELOPER_DIR: path.join(app, 'Contents', 'Developer'),
})

type Operation = (
  args: Record<string, unknown>,
  context: HelperContext,
) => Promise<unknown>

/**
 * Everything the helper can do. Each operation validates its arguments;
 * there is no way to run an arbitrary command.
 */
export const operations: Record<string, Operation> = {
  /** Stores the master's key the first time; any other key later is refused. */
  'key.set': async (args, context) => {
    const text = String(args.publicKey ?? '')
    let key: KeyObject
    try {
      key = createPublicKey({
        key: Buffer.from(text, 'base64'),
        format: 'der',
        type: 'spki',
      })
    } catch {
      throw new Refused('Not a public key')
    }
    const der = key.export({ type: 'spki', format: 'der' }).toString('base64')
    const stored = storedKey(context)
    if (stored != null) {
      if (
        stored.export({ type: 'spki', format: 'der' }).toString('base64') ===
        der
      )
        return { stored: false }
      throw new Refused(
        'A master key is already set; replace it with sudo mason worker --new-key',
      )
    }
    mkdirSync(path.dirname(context.paths.keyFile), {
      recursive: true,
      mode: 0o755,
    })
    writeFileSync(context.paths.keyFile, der + '\n', { mode: 0o644 })
    return { stored: true }
  },

  /** Installs a Mason release the master signed, then restarts the worker and the helper into it. */
  'release.install': async (args, context) => {
    const key = storedKey(context)
    if (key == null) throw new Refused('No master key is set')
    const manifest = asObject(args.manifest) as unknown as ReleaseManifest
    if (
      typeof args.signature !== 'string' ||
      !verifyRelease(manifest, args.signature, key)
    )
      throw new Refused(
        'The release signature does not verify with the master key',
      )
    const current = installedVersion(context)
    if (current != null) {
      if (major(manifest.version) !== major(current))
        throw new Refused(
          `Release ${manifest.version} is another major version than ${current}`,
        )
      if (compareSemver(manifest.version, current) < 0)
        throw new Refused(
          `Release ${manifest.version} is older than ${current}`,
        )
    }
    const dest = await installTarball(
      userFile(args.tarball, context),
      { prefix: context.paths.prefix, bindir: context.paths.bindir },
      manifest,
    )
    // Answer first: the worker waits for this answer, so restarting it now
    // would hold its shutdown until the service manager kills it. The
    // helper goes last, so it is not left on the release it ran before.
    setTimeout(() => {
      void context
        .restartService()
        .catch(() => undefined)
        .then(async () => await context.restartHelper())
        .catch(() => undefined)
    }, 1000)
    return { installed: dest }
  },

  /** Expands an Apple-signed Xcode archive and installs it beside the others as Xcode-<version>.app. */
  'xcode.install': async (args, context) => {
    const version = xcodeVersion(args.version)
    const xip = userFile(args.xip, context)
    const { stdout } = await context.run('pkgutil', ['--check-signature', xip])
    if (!/Status: signed Apple Software/.test(stdout))
      throw new Refused('The Xcode archive is not signed by Apple')
    const target = masonXcode(version, context)
    const work = path.join(context.paths.work, `xcode-${version}`)
    rmSync(work, { recursive: true, force: true })
    mkdirSync(work, { recursive: true, mode: 0o700 })
    try {
      await context.run('xip', ['--expand', xip], { cwd: work })
      const app = readdirSync(work).find((name) => /^Xcode.*\.app$/.test(name))
      if (app == null) throw new Refused('The archive holds no Xcode')
      rmSync(target, { recursive: true, force: true })
      renameSync(path.join(work, app), target)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    await context.run('xcodebuild', ['-license', 'accept'], {
      env: developerEnv(target),
    })
    await context.run('xcodebuild', ['-runFirstLaunch'], {
      env: developerEnv(target),
    })
    return { installed: target }
  },
  'xcode.license': async (args, context) => {
    await context.run('xcodebuild', ['-license', 'accept'], {
      env: developerEnv(anyXcode(args.path, context)),
    })
    return null
  },
  'xcode.firstLaunch': async (args, context) => {
    await context.run('xcodebuild', ['-runFirstLaunch'], {
      env: developerEnv(anyXcode(args.path, context)),
    })
    return null
  },
  /** Removes an Xcode Mason installed; never another one. */
  'xcode.remove': async (args, context) => {
    const target = masonXcode(xcodeVersion(args.version), context)
    if (!existsSync(target))
      throw new Refused(`${path.basename(target)} is not installed`)
    rmSync(target, { recursive: true, force: true })
    return { removed: target }
  },
  'runtime.import': async (args, context) => {
    const file = userFile(args.file, context)
    await context.run('xcodebuild', ['-importPlatform', file], {
      env: developerEnv(anyXcode(args.xcode, context)),
    })
    return null
  },
  /** Deletes a simulator runtime disk image by its UUID. */
  'runtime.remove': async (args, context) => {
    if (
      typeof args.image !== 'string' ||
      !/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i.test(
        args.image,
      )
    )
      throw new Refused('A runtime image is a UUID')
    await context.run('xcrun', ['simctl', 'runtime', 'delete', args.image])
    return null
  },

  'clt.install': async (_args, context) => {
    if (context.platform !== 'darwin')
      throw new Refused('Command Line Tools are for macOS')
    const marker =
      '/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress'
    writeFileSync(marker, '')
    try {
      const { stdout } = await context.run('softwareupdate', ['--list'])
      const label = newestCommandLineTools(stdout)
      if (label == null)
        throw new Refused('softwareupdate offers no Command Line Tools')
      await context.run('softwareupdate', ['--install', label])
      return { installed: label }
    } finally {
      rmSync(marker, { force: true })
    }
  },
  'rosetta.install': async (_args, context) => {
    if (context.platform !== 'darwin') throw new Refused('Rosetta is for macOS')
    await context.run('softwareupdate', [
      '--install-rosetta',
      '--agree-to-license',
    ])
    return null
  },
  /** Homebrew in its default prefix for the service's user; nothing when it is there. */
  'brew.bootstrap': async (_args, context) => await bootstrapHomebrew(context),
  /**
   * Homebrew refuses to run as root, so it runs as the service's user. A
   * formula may name its tap (`owner/tap/formula`); its same-tap
   * dependencies are trusted one by one, never the tap.
   */
  'brew.install': async (args, context) => {
    const formulae =
      args.formulae == null ? [] : names(args.formulae, 'formulae', BREW_NAME)
    const casks =
      args.casks == null ? [] : names(args.casks, 'casks', BREW_NAME)
    if (formulae.length > 0) await brewInstall(context, formulae, formulae)
    if (casks.length > 0)
      await brewInstall(context, ['--cask', ...casks], casks)
    return null
  },
  /**
   * Tart, from its tap, with Homebrew installed first when missing. Tart's
   * formula needs `openai/tools/softnet` from the same tap, trusted alone;
   * the softnet Tart runs is the helper's own (`installSoftnet`).
   */
  'tart.install': async (_args, context) => {
    const homebrew = await bootstrapHomebrew(context)
    const brew = brewProgram(context)
    // What was done, for the installer's log.
    const steps: string[] = []
    // A tap not yet tapped cannot be trusted; the install trusts it then.
    steps.push(
      await context
        .run(brew, ['trust', '--formula', TART_SOFTNET], asServiceUser(context))
        .then(
          () => `Trusted ${TART_SOFTNET}`,
          (error: unknown) =>
            `Could not trust ${TART_SOFTNET} yet: ${lastLine(error)}`,
        ),
    )
    const trusted = await brewInstall(
      context,
      [TART_FORMULA],
      [TART_FORMULA],
      steps,
    )
    for (const formula of trusted)
      steps.push(`Trusted ${formula}, which Homebrew refused untrusted`)
    steps.push(`Installed ${TART_FORMULA}`)
    const { stdout } = await context
      .run(
        path.join(homebrewPrefix(context), 'bin', 'tart'),
        ['--version'],
        asServiceUser(context),
      )
      .catch((error: unknown) => {
        throw new Refused(
          `Tart was installed but does not run: ${lastLine(error)}`,
        )
      })
    steps.push(await installSoftnet(context))
    return {
      tartVersion: stdout.trim(),
      homebrew: homebrew.version,
      homebrewInstalled: homebrew.installed,
      steps,
    }
  },
  /** A Proxmox node's VMs, storages and bridges, which Mason's token cannot read. */
  'proxmox.ledger': async (_args, context) =>
    await refusing(async () => await proxmoxLedger(context)),
  /** A Proxmox node's VMs, storages, public bridge and firewall, for a create checked under the worker's lock. */
  'proxmox.capacity': async (args, context) =>
    await refusing(async () => await proxmoxCapacity(args, context)),
  /** Set up Proxmox: Mason's user, pool, token, grants and snippets storage. */
  'proxmox.setup': async (args, context) =>
    await refusing(async () => await proxmoxSetup(args, context)),
  /** Adds, changes or removes one of the node's public addresses and its virtual MAC. */
  'proxmox.wan': async (args, context) =>
    await refusing(async () => await proxmoxWan(args, context)),
  /** A Mason VM's user data, as the snippet Proxmox reads as root. */
  'proxmox.snippet.write': async (args, context) =>
    await refusing(async () => proxmoxSnippetWrite(args, context)),
  'proxmox.snippet.remove': async (args, context) =>
    await refusing(async () => proxmoxSnippetRemove(args, context)),
  /** Add template: a distribution's cloud image as Mason's template. */
  'proxmox.template': async (args, context) =>
    await refusing(async () => await proxmoxTemplate(args, context)),
  'apt.install': async (args, context) => {
    const packages = names(args.packages, 'packages')
    const env = { DEBIAN_FRONTEND: 'noninteractive' }
    await context.run('apt-get', ['update'], { env })
    await context.run('apt-get', ['install', '-y', ...packages], { env })
    return null
  },
  'dnf.install': async (args, context) => {
    await context.run('dnf', [
      'install',
      '-y',
      ...names(args.packages, 'packages'),
    ])
    return null
  },
  /** Docker Engine on Linux, with the service's user allowed to use it. */
  'docker.install': async (_args, context) => {
    if (context.platform !== 'linux')
      throw new Refused('Docker on macOS is installed by the computer’s owner')
    await context.run('apt-get', ['install', '-y', 'docker.io'], {
      env: { DEBIAN_FRONTEND: 'noninteractive' },
    })
    await context.run('usermod', ['-aG', 'docker', context.user.name])
    await context.run('systemctl', ['enable', '--now', 'docker'])
    return null
  },
  /**
   * Restarts the helper into the installed release once the requests in
   * progress are done, for `mason update`; the answer comes first.
   */
  'helper.restart': async (_args, context) => {
    setImmediate(() => {
      context.restartHelper().catch(() => undefined)
    })
    return { restarting: true }
  },

  /** Settings builds need; machine-level choices (auto-login, FileVault) are never touched. */
  'settings.apply': async (args, context) => {
    switch (args.name) {
      case 'noSleep':
        await context.run('pmset', ['-a', 'sleep', '0'])
        return null
      case 'devToolsSecurity':
        await context.run('DevToolsSecurity', ['-enable'])
        return null
      case 'automationMode':
        await context.run('automationmodetool', [
          'enable-automationmode-without-authentication',
        ])
        return null
      default:
        throw new Refused('Unknown setting')
    }
  },
}

/** Runs one catalog operation; anything outside the catalog is refused. */
export async function perform(
  op: unknown,
  args: unknown,
  context: HelperContext,
): Promise<unknown> {
  if (typeof op !== 'string' || !Object.hasOwn(operations, op))
    throw new Refused(`${String(op)} is not a helper operation`)
  return await operations[op]!(asObject(args ?? {}), context)
}
