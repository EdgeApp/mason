import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { after, before, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import { RelayRig } from '../../test/relayRig.js'
import { connectThroughMason, main, run } from '../../test/ssh2ProxyClient.js'

const { utils } = ssh2

/** Runs an OpenSSH tool: its exit status and output. */
async function tool(
  command: string,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    execFile(command, argv, { timeout: 30_000 }, (error, stdout, stderr) =>
      resolve({
        code:
          error == null ? 0 : typeof error.code === 'number' ? error.code : 255,
        stdout,
        stderr,
      }),
    )
  })
}

describe('OpenSSH through the relay', function () {
  this.timeout(60_000)
  const r = new RelayRig()
  const dir = mkdtempSync(
    path.join(
      realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()),
      'openssh-',
    ),
  )
  let id: string
  let relay: Server
  let options: string[]
  let socket: string
  let certificate: string
  let privateKey: string

  before(async () => {
    const lease = r.key('manager', ['testMachines.lease'])
    id = await r.machine(lease.actor)
    const pair = utils.generateKeyPairSync('ed25519', { comment: 'openssh' })
    const issued = await r.ca.issue({
      actor: lease.actor,
      machine: id,
      publicKey: pair.public,
      hours: 24,
    })
    certificate = issued.certificate
    privateKey = pair.private
    writeFileSync(path.join(dir, 'id_ed25519'), pair.private, { mode: 0o600 })
    writeFileSync(path.join(dir, 'id_ed25519.pub'), `${pair.public}\n`)
    writeFileSync(
      path.join(dir, 'id_ed25519-cert.pub'),
      `${issued.certificate}\n`,
    )
    writeFileSync(
      path.join(dir, 'known_hosts'),
      `mason-relay-test ${r.ca.stored()!.hostPublicKey}\n`,
    )
    // The ProxyCommand: a small Node pipe to a socket the test feeds into relay.connect.
    socket = path.join(dir, 'relay.sock')
    relay = createServer((client) => {
      const stream = r.relay.connect(id)
      client.pipe(stream).pipe(client)
      client.on('error', () => stream.destroy())
      stream.on('close', () => client.destroy())
    })
    await new Promise<void>((resolve) => relay.listen(socket, resolve))
    const pipe = path.join(dir, 'pipe.cjs')
    writeFileSync(
      pipe,
      "const s = require('net').connect(process.argv[2]); process.stdin.pipe(s).pipe(process.stdout); s.on('close', () => process.exit(0))\n",
    )
    options = [
      '-F',
      '/dev/null',
      '-o',
      `ProxyCommand=${process.execPath} ${pipe} ${socket}`,
      '-o',
      `User=${id}`,
      '-o',
      `IdentityFile=${path.join(dir, 'id_ed25519')}`,
      '-o',
      `CertificateFile=${path.join(dir, 'id_ed25519-cert.pub')}`,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`,
      '-o',
      'HostKeyAlias=mason-relay-test',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'BatchMode=yes',
    ]
  })
  after(async () => {
    relay?.close()
    await r.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs a command with ssh and returns its exit status', async () => {
    const ok = await tool('ssh', [...options, id, 'echo', 'from-openssh'])
    assert.equal(ok.code, 0, ok.stderr)
    assert.equal(ok.stdout, 'from-openssh\n')
    assert.equal((await tool('ssh', [...options, id, 'exit 7'])).code, 7)
  })

  it('copies a file both ways with scp', async () => {
    const payload = randomBytes(1_000_000)
    const local = path.join(dir, 'payload.bin')
    writeFileSync(local, payload)
    const remote = path.join(r.fake(id).dir, 'payload.bin')
    const up = await tool('scp', [...options, local, `${id}:${remote}`])
    assert.equal(up.code, 0, up.stderr)
    assert.ok(readFileSync(remote).equals(payload))
    const back = path.join(dir, 'back.bin')
    const down = await tool('scp', [...options, `${id}:${remote}`, back])
    assert.equal(down.code, 0, down.stderr)
    assert.ok(readFileSync(back).equals(payload))
  })

  it('forwards a local port with -L', async () => {
    const echo = createServer((socket) => socket.pipe(socket))
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const port = (echo.address() as { port: number }).port
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const local = (probe.address() as { port: number }).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const forward = spawn('ssh', [
      ...options,
      '-N',
      '-o',
      'ExitOnForwardFailure=yes',
      '-L',
      `${local}:127.0.0.1:${port}`,
      id,
    ])
    try {
      let answer = ''
      for (let tries = 0; tries < 100 && answer === ''; tries++) {
        answer = await new Promise<string>((resolve) => {
          const socket = connect(local, '127.0.0.1', () => socket.write('hi'))
          socket.once('data', (data) => {
            socket.destroy()
            resolve(data.toString())
          })
          socket.once('error', () => resolve(''))
        })
        if (answer === '') await delay(100)
      }
      assert.equal(answer, 'hi')
    } finally {
      forward.kill()
      echo.close()
    }
  })

  it('refuses a password', async () => {
    const refused = await tool('ssh', [
      ...options,
      '-o',
      'PreferredAuthentications=password',
      '-o',
      'PubkeyAuthentication=no',
      id,
      'true',
    ])
    assert.equal(refused.code, 255)
    assert.match(refused.stderr, /Permission denied \(publickey\)/)
  })

  it('connects Node ssh2 through mason ssh --proxy with the certificate mason ssh --ensure-cert names', async () => {
    // A stub mason: --ensure-cert prints the stored certificate's path,
    // --proxy pipes to the relay; a home of its own holds ~/.mason/ssh.
    const home = path.join(dir, 'home')
    const store = path.join(home, '.mason', 'ssh')
    const certs = path.join(store, 'certs', 'test', '0123456789abcdef')
    mkdirSync(certs, { recursive: true })
    writeFileSync(path.join(store, 'id_ed25519'), privateKey, { mode: 0o600 })
    writeFileSync(path.join(certs, `${id}-cert.pub`), `${certificate}\n`)
    writeFileSync(
      path.join(store, 'known_hosts'),
      `mason-relay-other ssh-ed25519 AAAA\nmason-relay-test ${r.ca.stored()!.hostPublicKey}\n`,
    )
    const calls = path.join(dir, 'calls.log')
    const mason = path.join(dir, 'mason')
    writeFileSync(
      mason,
      `#!${process.execPath}
const fs = require('fs')
const argv = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, argv.join(' ') + '\\n')
if (argv.includes('--ensure-cert')) {
  if (argv.includes('tm-nocert')) { process.stderr.write('mason: no certificate for tm-nocert\\n'); process.exit(0) }
  process.stdout.write(${JSON.stringify(path.join(certs, `${id}-cert.pub`))} + '\\n')
} else {
  const s = require('net').connect(${JSON.stringify(socket)})
  process.stdin.pipe(s).pipe(process.stdout)
  s.on('close', () => process.exit(0))
}
`,
      { mode: 0o755 },
    )
    const env = { ...process.env, HOME: home }
    const client = await connectThroughMason({
      id,
      target: 'test',
      keyFile: 'lease.key',
      mason,
      env,
    })
    assert.deepEqual(await run(client, 'echo hello-from-ssh2'), {
      stdout: 'hello-from-ssh2\n',
      stderr: '',
      code: 0,
    })
    client.end()
    const keyFile = path.resolve('lease.key')
    assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [
      `ssh --ensure-cert --target test --key-file ${keyFile} ${id}`,
      `ssh --proxy --target test --key-file ${keyFile} ${id}`,
    ])
    // A relay host key the store does not pin is refused.
    await assert.rejects(
      connectThroughMason({ id, target: 'other', mason, env }),
      /verification failed/,
    )
    await assert.rejects(
      connectThroughMason({ id: 'tm-nocert', target: 'test', mason, env }),
      /no certificate for tm-nocert/,
    )
    // main: the output and the status, as E4 and E8 run it.
    const previous = { home: process.env.HOME, bin: process.env.MASON_BIN }
    process.env.HOME = home
    process.env.MASON_BIN = mason
    const written: string[] = []
    const write = process.stdout.write.bind(process.stdout)
    try {
      process.stdout.write = ((chunk: string): boolean => {
        written.push(String(chunk))
        return true
      }) as typeof process.stdout.write
      assert.equal(
        await main(['--target', 'test', id, 'echo', 'main', ';', 'exit', '3']),
        3,
      )
    } finally {
      process.stdout.write = write
      process.env.HOME = previous.home
      if (previous.bin == null) delete process.env.MASON_BIN
      else process.env.MASON_BIN = previous.bin
    }
    assert.deepEqual(written, ['main\n'])
    assert.equal(await main([id]), 2)
  })
})
