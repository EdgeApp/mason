import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import type ssh2 from 'ssh2'
import type { Client as SshClient, SFTPWrapper } from 'ssh2'
import { RelayRig } from '../../test/relayRig.js'
import { run } from '../../test/ssh2ProxyClient.js'
import { localOperator } from '../roles.js'
import { auditRecords } from './records.js'

const rigs: RelayRig[] = []

const rig = (
  options: ConstructorParameters<typeof RelayRig>[0] = {},
): RelayRig => {
  const made = new RelayRig(options)
  rigs.push(made)
  return made
}

/** Whether a connection is refused at authentication. */
async function refused(connecting: Promise<SshClient>): Promise<string> {
  try {
    const client = await connecting
    client.end()
  } catch (error) {
    return (
      (error as Error & { level?: string }).level ?? (error as Error).message
    )
  }
  assert.fail('the relay accepted the connection')
}

const sftp = async (client: SshClient): Promise<SFTPWrapper> =>
  await new Promise((resolve, reject) =>
    client.sftp((error, wrapper) =>
      error != null ? reject(error) : resolve(wrapper),
    ),
  )

describe('The SSH relay', function () {
  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.close()
  })

  this.timeout(60_000)

  it('accepts a fresh certificate for the machine named as the user, and runs commands with their exit status', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    assert.deepEqual(await run(client, 'echo hello; true'), {
      stdout: 'hello\n',
      stderr: '',
      code: 0,
    })
    const seven = await run(client, 'echo oops >&2; exit 7')
    assert.equal(seven.code, 7)
    assert.equal(seven.stderr, 'oops\n')
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
  })

  it('refuses, with the one sentence, every credential but a live certificate for this machine', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const second = await r.machine(lease.actor)
    const good = await r.cert(lease.actor, id)
    const auth = 'client-authentication'
    // A bare key, the certificate's own.
    assert.equal(
      await refused(r.client(id, { privateKey: good.privateKey })),
      auth,
    )
    // A password.
    assert.equal(await refused(r.client(id, { password: 'root' })), auth)
    // A certificate for another machine.
    assert.equal(
      await refused(r.client(id, await r.cert(lease.actor, second))),
      auth,
    )
    // A user that is not the transport's machine.
    assert.equal(await refused(r.client(second, good, id)), auth)
    // Made by another CA, with the same serial.
    const other = new RelayRig()
    rigs.push(other)
    await other.ca.ensure()
    const foreign = await other.cert(other.key('admin').actor, id)
    assert.equal(await refused(r.client(id, foreign)), auth)
    // A revoked serial.
    const revoked = await r.cert(lease.actor, id)
    r.database.db
      .prepare(
        'UPDATE ssh_certificates SET revoked_at=1 WHERE serial=(SELECT MAX(serial) FROM ssh_certificates)',
      )
      .run()
    assert.equal(await refused(r.client(id, revoked)), auth)
    // A serial issued to another key.
    r.database.db
      .prepare(
        "UPDATE ssh_certificates SET key_fingerprint='SHA256:x' WHERE serial=1",
      )
      .run()
    assert.equal(await refused(r.client(id, good)), auth)
    // Expired: a day and a minute later.
    const fresh = await r.cert(lease.actor, id)
    const client = await r.client(id, fresh)
    client.end()
    r.clock.now += 24 * 3_600_000 + 60_000
    assert.equal(await refused(r.client(id, fresh)), auth)
    // Not valid yet: the clock moved back past its start.
    const later = await r.cert(lease.actor, id)
    r.clock.now -= 10 * 60_000
    assert.equal(await refused(r.client(id, later)), auth)
  })

  it('re-checks the machine and the key at every connection', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const cert = await r.cert(lease.actor, id)
    ;(await r.client(id, cert)).end()
    // A key that lost testMachines.lease.
    r.database.db
      .prepare(
        'UPDATE api_keys SET permissions=\'["testMachines.manage"]\' WHERE id=?',
      )
      .run(lease.id)
    assert.equal(await refused(r.client(id, cert)), 'client-authentication')
    r.database.db
      .prepare(
        'UPDATE api_keys SET permissions=\'["testMachines.lease"]\' WHERE id=?',
      )
      .run(lease.id)
    ;(await r.client(id, cert)).end()
    // An expired key.
    r.database.db
      .prepare('UPDATE api_keys SET expires_at=? WHERE id=?')
      .run(r.clock.now - 1, lease.id)
    assert.equal(await refused(r.client(id, cert)), 'client-authentication')
    r.database.db
      .prepare('UPDATE api_keys SET expires_at=NULL WHERE id=?')
      .run(lease.id)
    // A key whose creator is disabled.
    r.database.db
      .prepare(
        "INSERT INTO accounts(id,name,username,password,role,created_at) VALUES(9,'Nell','nell','{}','manager',0)",
      )
      .run()
    const nell = r.keys.create(
      { role: 'manager', label: 'account:9', accountId: 9 },
      { name: 'nell', role: 'manager', permissions: ['testMachines.lease'] },
    )
    const nellActor = r.keys.actor(r.keys.get(nell.id)!)
    const hers = await r.machine(nellActor)
    const nellCert = await r.cert(nellActor, hers)
    ;(await r.client(hers, nellCert)).end()
    r.database.db.prepare('UPDATE accounts SET disabled=1 WHERE id=9').run()
    assert.equal(
      await refused(r.client(hers, nellCert)),
      'client-authentication',
    )
    // A revoked key.
    r.keys.revoke(localOperator, lease.id)
    assert.equal(await refused(r.client(id, cert)), 'client-authentication')
    // A destroyed machine.
    const other = r.key('manager', ['testMachines.lease'])
    const theirs = await r.machine(other.actor)
    const theirCert = await r.cert(other.actor, theirs)
    await r.machines.destroy(other.actor, theirs)
    assert.equal(
      await refused(r.client(theirs, theirCert)),
      'client-authentication',
    )
  })

  it('lets a testMachines.manage holder in on another key’s machine with its own certificate, and no other lease holder', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const admin = r.key('admin')
    const client = await r.client(id, await r.cert(admin.actor, id))
    assert.equal((await run(client, 'echo in')).stdout, 'in\n')
    client.end()
    const other = r.key('manager', ['testMachines.lease'])
    assert.equal(
      await refused(r.client(id, await r.cert(other.actor, id))),
      'client-authentication',
    )
  })

  it('bridges a shell with a pty and its window changes, passing only LANG, LC_* and TERM', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const shell = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.shell(
        { rows: 30, cols: 100, term: 'xterm-256color' },
        { env: { LANG: 'C.UTF-8', LC_ALL: 'C', TERM: 'xterm', SECRET: 'no' } },
        (error, stream) => (error != null ? reject(error) : resolve(stream)),
      ),
    )
    let out = ''
    shell.on('data', (chunk: Buffer) => (out += chunk.toString()))
    shell.setWindow(40, 120, 0, 0)
    shell.write('echo "lang=$LANG all=$LC_ALL secret=$SECRET"\nexit 3\n')
    const [code] = (await once(shell, 'exit')) as [number]
    assert.equal(code, 3)
    assert.match(out, /lang=C\.UTF-8 all=C secret=\n/)
    const fake = r.fake(id)
    await r.until(() => fake.ptys.length === 2, 'the window change')
    assert.deepEqual(fake.ptys, [
      { term: 'xterm-256color', rows: 30, cols: 100 },
      { term: '', rows: 40, cols: 120 },
    ])
    assert.deepEqual(fake.envs.at(-1), {
      LANG: 'C.UTF-8',
      LC_ALL: 'C',
      TERM: 'xterm',
    })
    // An exec with a pty asks the machine for one too.
    await new Promise<void>((resolve, reject) =>
      client.exec('true', { pty: { rows: 5, cols: 6 } }, (error, stream) => {
        if (error != null) reject(error)
        else stream.on('close', () => resolve()).resume()
      }),
    )
    assert.equal(fake.ptys.at(-1)?.rows, 5)
    client.end()
  })

  it('U1.1 delivers the whole stderr tail, 64 KB of x after 7 MB, of a command that exits 3, while the client reads slowly', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    // The client holds stderr unread until the command has exited. ssh2's
    // client takes about 4 MB (its 2 MB buffer and window) before it stops
    // the window, so the relay holds the rest of the 7 MB, the tail 64 KB of
    // it, queued for the client when the machine's channel closes. The lines
    // come from awk, not seq: macOS's seq prints 1000000 as "1e+06", twice.
    const lines = 1_000_000
    const want =
      Array.from({ length: lines }, (_, i) => `${i + 1}\n`).join('') +
      'x'.repeat(65536)
    const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.exec(
        `awk 'BEGIN { for (i = 1; i <= ${lines}; i++) print i }' >&2; head -c 65536 /dev/zero | tr "\\0" x >&2; exit 3`,
        (error, opened) => (error != null ? reject(error) : resolve(opened)),
      ),
    )
    const chunks: Buffer[] = []
    let code: number | null | undefined
    stream.on('exit', (status: number | null) => (code = status))
    stream.stderr.pause()
    await delay(1500)
    stream.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.stderr.resume()
    stream.resume()
    await once(stream, 'close')
    const stderr = Buffer.concat(chunks).toString()
    assert.equal(code, 3)
    assert.equal(stderr.length, want.length)
    assert.equal(stderr.slice(-100), want.slice(-100))
    assert.equal(stderr, want)
    client.end()
  })

  it('passes signals on and reports a signal exit', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.exec('echo started; exec sleep 30', (error, opened) =>
        error != null ? reject(error) : resolve(opened),
      ),
    )
    await once(stream, 'data')
    stream.signal('TERM')
    const [code, signal] = (await once(stream, 'exit')) as [
      number | null,
      string,
    ]
    assert.equal(code, null)
    assert.equal(signal, 'SIGTERM')
    client.end()
  })

  it('carries sftp both ways byte for byte', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const fake = r.fake(id)
    const payload = randomBytes(5_000_000)
    const local = path.join(fake.dir, '..', `${id}-up.bin`)
    writeFileSync(local, payload)
    const wrapper = await sftp(client)
    const remote = path.join(fake.dir, 'payload.bin')
    await new Promise<void>((resolve, reject) =>
      wrapper.fastPut(local, remote, (error) =>
        error != null ? reject(error) : resolve(),
      ),
    )
    assert.ok(readFileSync(remote).equals(payload))
    const back = path.join(fake.dir, '..', `${id}-down.bin`)
    await new Promise<void>((resolve, reject) =>
      wrapper.fastGet(remote, back, (error) =>
        error != null ? reject(error) : resolve(),
      ),
    )
    assert.ok(readFileSync(back).equals(payload))
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
    assert.ok(r.records.ends[0]!.bytesIn > 5_000_000)
    assert.ok(r.records.ends[0]!.bytesOut > 5_000_000)
  })

  it('forwards direct-tcpip to a port on the machine and refuses remote forwarding, agent and X11', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const echo = await echoServer()
    const client = await r.client(id, await r.cert(lease.actor, id))
    const channel = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.forwardOut(
        '127.0.0.1',
        1234,
        '127.0.0.1',
        echo.port,
        (error, stream) => (error != null ? reject(error) : resolve(stream)),
      ),
    )
    channel.write('ping')
    const [data] = (await once(channel, 'data')) as [Buffer]
    assert.equal(data.toString(), 'ping')
    channel.end()
    // A port nothing listens on is refused.
    await assert.rejects(
      new Promise((resolve, reject) =>
        client.forwardOut('127.0.0.1', 1, '127.0.0.1', 1, (error, stream) =>
          error != null ? reject(error) : resolve(stream),
        ),
      ),
    )
    await assert.rejects(
      new Promise((resolve, reject) =>
        client.forwardIn('127.0.0.1', 0, (error) =>
          error != null ? reject(error) : resolve(undefined),
        ),
      ),
    )
    const x11 = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
      client.exec('echo $DISPLAY', { x11: true }, (error, stream) =>
        error != null ? reject(error) : resolve(stream),
      ),
    ).catch((error: Error) => error)
    // ssh2 refuses the whole exec when its X11 request is refused.
    assert.ok(x11 instanceof Error, 'X11 forwarding was accepted')
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
    assert.deepEqual(
      r.records.ends[0]!.forwards.map(({ host, port }) => `${host}:${port}`),
      [`127.0.0.1:${echo.port}`],
    )
    assert.equal(r.records.ends[0]!.forwards[0]!.bytes, 8)
    echo.server.close()
  })

  it('shares one onward connection between concurrent sessions and closes it after the last', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const fake = r.fake(id)
    const before = fake.connections
    const cert = await r.cert(lease.actor, id)
    const clients = await Promise.all(
      [1, 2, 3].map(async () => await r.client(id, cert)),
    )
    const outs = await Promise.all(
      clients.map(async (client, i) => await run(client, `echo ${i}`)),
    )
    assert.deepEqual(
      outs.map((out) => out.stdout),
      ['0\n', '1\n', '2\n'],
    )
    assert.equal(fake.connections - before, 1)
    assert.ok(r.onward.has(id))
    for (const client of clients.slice(0, 2)) client.end()
    await delay(100)
    assert.ok(
      r.onward.has(id),
      'the onward connection closed with a session still open',
    )
    clients[2]!.end()
    await r.until(() => !r.onward.has(id), 'the onward connection to close')
  })

  it('ends a session when its machine is destroyed, its key revoked or its creator disabled, and not when its certificate expires', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const closed = once(client, 'close')
    void r.machines.destroy(lease.actor, id)
    await closed

    const other = r.key('manager', ['testMachines.lease'])
    const second = await r.machine(other.actor)
    const kept = await r.client(second, await r.cert(other.actor, second))
    // Past the certificate's end, the session runs on.
    r.clock.now += 25 * 3_600_000
    assert.equal((await run(kept, 'echo still')).stdout, 'still\n')
    const ended = once(kept, 'close')
    r.keys.revoke(localOperator, other.id)
    await ended

    r.clock.now -= 25 * 3_600_000
    r.database.db
      .prepare(
        "INSERT INTO accounts(id,name,username,password,role,created_at) VALUES(9,'Nell','nell','{}','manager',0)",
      )
      .run()
    const nell = r.keys.create(
      { role: 'manager', label: 'account:9', accountId: 9 },
      { name: 'nell', role: 'manager', permissions: ['testMachines.lease'] },
    )
    const nellActor = r.keys.actor(r.keys.get(nell.id)!)
    const hers = await r.machine(nellActor)
    const session = await r.client(hers, await r.cert(nellActor, hers))
    const gone = once(session, 'close')
    r.database.transaction(() => {
      r.database.db.prepare('UPDATE accounts SET disabled=1 WHERE id=9').run()
      r.database.change('account', 9)
    })
    await gone
    // Another change leaves a session that still holds alone.
    const admin = r.key('admin')
    const third = await r.machine(admin.actor)
    const stays = await r.client(third, await r.cert(admin.actor, third))
    r.database.change('key', 'unrelated')
    assert.equal((await run(stays, 'echo here')).stdout, 'here\n')
    stays.end()
  })

  it('ends a held machine’s sessions and refuses new ones until it is resumed; other machines’ sessions stay', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const second = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const kept = await r.client(second, await r.cert(lease.actor, second))
    assert.equal((await run(client, 'echo up')).stdout, 'up\n')
    const closed = once(client, 'close')
    r.machines.hold(id, 'restoring')
    await closed
    assert.equal(
      await refused(r.client(id, await r.cert(lease.actor, id))),
      'client-authentication',
    )
    assert.equal((await run(kept, 'echo other')).stdout, 'other\n')
    assert.equal(
      await r.machines.resume(id, 'ready', { waitSsh: true }),
      'resumed',
    )
    const back = await r.client(id, await r.cert(lease.actor, id))
    assert.equal((await run(back, 'echo back')).stdout, 'back\n')
    back.end()
    kept.end()
    // A stopped relay no longer listens for holds.
    r.relay.stop()
    assert.equal(r.machines.listenerCount('held'), 0)
  })

  it('forwards to a port on a machine for the mesh, and refuses a destroyed machine', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const echo = await echoServer()
    const stream = await r.relay.forward(id, echo.port)
    stream.write('both ways')
    const [data] = (await once(stream, 'data')) as [Buffer]
    assert.equal(data.toString(), 'both ways')
    stream.end()
    await r.machines.destroy(lease.actor, id)
    await assert.rejects(r.relay.forward(id, echo.port), /not ready/)
    await assert.rejects(
      r.relay.forward('tm-unknown00', echo.port),
      /not ready/,
    )
    echo.server.close()
  })

  describe('U7 when a machine’s SSH last carried anything', () => {
    /** Moves the clock a minute, acts, and says whether that counted as traffic. */
    const counts = async (
      r: RelayRig,
      id: string,
      act: () => Promise<unknown>,
    ): Promise<boolean> => {
      r.clock.now += 60_000
      await act()
      return r.relay.trafficAt(id) === r.clock.now
    }

    it('is a session’s opening and each byte of a shell, a command, its stderr, sftp and a forward', async () => {
      const r = rig()
      const lease = r.key('manager', ['testMachines.lease'])
      const id = await r.machine(lease.actor)
      const other = await r.machine(lease.actor)
      const cert = await r.cert(lease.actor, id)
      assert.equal(r.relay.trafficAt(id), undefined)
      let client!: SshClient
      assert(
        await counts(r, id, async () => {
          client = await r.client(id, cert)
        }),
      )
      const command = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
        client.exec('cat', (error, stream) =>
          error != null ? reject(error) : resolve(stream),
        ),
      )
      assert(
        await counts(r, id, async () => {
          command.write('x')
          await once(command, 'data')
        }),
        'a command',
      )
      command.end()
      assert(await counts(r, id, async () => await run(client, 'echo >&2')))
      const shell = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
        client.shell((error, stream) =>
          error != null ? reject(error) : resolve(stream),
        ),
      )
      assert(
        await counts(r, id, async () => {
          shell.write('echo shell\n')
          await once(shell, 'data')
        }),
        'a shell',
      )
      const files = await sftp(client)
      assert(
        await counts(r, id, async () => {
          await new Promise((resolve) => files.stat('/', resolve))
        }),
        'sftp',
      )
      const echo = await echoServer()
      const channel = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
        client.forwardOut(
          '127.0.0.1',
          1,
          '127.0.0.1',
          echo.port,
          (e, stream) => (e != null ? reject(e) : resolve(stream)),
        ),
      )
      assert(
        await counts(r, id, async () => {
          channel.write('ping')
          await once(channel, 'data')
        }),
        'a forward',
      )
      echo.server.close()
      assert.equal(r.relay.trafficAt(other), undefined)

      // Another machine's, a refused login, the mesh's link and an open
      // session that carries nothing are not this machine's use.
      const last = r.relay.trafficAt(id)
      const theirs = await r.client(other, await r.cert(lease.actor, other))
      assert.equal(
        await counts(r, id, async () => await run(theirs, 'echo hi')),
        false,
      )
      assert.equal(r.relay.trafficAt(other), r.clock.now)
      assert.equal(
        await counts(r, id, async () => {
          await refused(r.client(id, { password: 'no' }))
          const link = await r.relay.forward(id, echo.port).catch(() => null)
          link?.end()
          await delay(50)
        }),
        false,
      )
      r.clock.now += 40 * 60_000
      assert.equal(r.relay.trafficAt(id), last)
    })

    it('does not count the mesh’s bytes, and is forgotten with the machine, not with a hold', async () => {
      const r = rig()
      const lease = r.key('manager', ['testMachines.lease'])
      const id = await r.machine(lease.actor)
      const echo = await echoServer()
      const link = await r.relay.forward(id, echo.port)
      link.write('mesh')
      await once(link, 'data')
      link.end()
      echo.server.close()
      assert.equal(r.relay.trafficAt(id), undefined)

      const client = await r.client(id, await r.cert(lease.actor, id))
      const opened = r.relay.trafficAt(id)
      assert.equal(opened, r.clock.now)
      r.clock.now += 1000
      const ended = once(client, 'close')
      r.machines.hold(id, 'snapshotting')
      await ended
      assert.equal(r.relay.trafficAt(id), opened)
      await r.machines.resume(id, 'ready', { waitSsh: true })
      await r.client(id, await r.cert(lease.actor, id))
      await r.machines.destroy(lease.actor, id)
      await delay(50)
      assert.equal(r.relay.trafficAt(id), undefined)
    })
  })

  it('records each session: one ssh.session audit row with the transport and principal, and the counts at its end', async () => {
    const r = rig({ records: undefined })
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const lines: string[] = []
    const audit = auditRecords(r.database, (line) => lines.push(line))
    const client = await r.client(id, await r.cert(lease.actor, id))
    await run(client, 'echo counted')
    client.end()
    await r.until(() => r.records.ends.length === 1, 'the session end')
    const start = r.records.starts[0]!
    assert.equal(start.principal, `key:${lease.id}`)
    assert.equal(start.machine, id)
    assert.equal(start.transport, 'in-process')
    const end = r.records.ends[0]!
    assert.equal(end.id, start.id)
    assert.ok(end.end! >= end.start)
    assert.equal(end.bytesOut, 'counted\n'.length)
    const edits = { count: 0 }
    r.database.edits.add(() => edits.count++)
    audit.sessionStart(start)
    audit.sessionEnd({
      ...end,
      forwards: [{ host: '127.0.0.1', port: 80, bytes: 3 }],
    })
    audit.certificate({} as never)
    assert.equal(edits.count, 0, 'ssh.session marked a settings edit')
    assert.deepEqual(
      r.database.db
        .prepare(
          "SELECT action,target,via FROM audit WHERE action LIKE 'ssh.%' ORDER BY id",
        )
        .all()
        .map((row) => ({ ...row })),
      [
        { action: 'ssh.certificate', target: id, via: `key:${lease.id}` },
        {
          action: 'ssh.session',
          target: id,
          via: `in-process key:${lease.id}`,
        },
      ],
    )
    assert.match(
      lines[0]!,
      new RegExp(
        `SSH session ${start.id} to ${id} by key:${lease.id} over in-process`,
      ),
    )
    assert.match(lines[0]!, /forwards 127\.0\.0\.1:80 3/)
    // A certificate issue is a settings edit.
    await r.cert(lease.actor, id)
    assert.equal(edits.count, 1)
  })

  it('connects again for a later channel when the onward connect failed (review 3.harness-review.2)', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    const connect = r.machines.connect.bind(r.machines)
    let failures = 2
    r.machines.connect = async <T>(
      machine: string,
      body: (onward: SshClient) => Promise<T>,
    ): Promise<T> => {
      if (failures-- > 0) throw new Error(`machine ${machine} is not connected`)
      return await connect(machine, body)
    }
    const failed = await run(client, 'true')
    assert.equal(failed.code, 255)
    assert.match(failed.stderr, /mason: machine tm-\w+ is not connected/)
    const forwardOut = async (port: number): Promise<ssh2.ClientChannel> =>
      await new Promise((resolve, reject) =>
        client.forwardOut(
          '127.0.0.1',
          1234,
          '127.0.0.1',
          port,
          (error, stream) => (error != null ? reject(error) : resolve(stream)),
        ),
      )
    const echo = await echoServer()
    await assert.rejects(forwardOut(echo.port))
    // The same client: a new session and a new forward both reach the machine.
    assert.equal((await run(client, 'echo again')).stdout, 'again\n')
    const channel = await forwardOut(echo.port)
    channel.write('ping')
    const [data] = (await once(channel, 'data')) as [Buffer]
    assert.equal(data.toString(), 'ping')
    channel.end()
    client.end()
    echo.server.close()
  })

  it('closes a stream at once while no CA exists', async () => {
    const r = rig()
    const stream = r.relay.connect('tm-aaaaaaaaaa')
    await once(stream, 'close')
  })

  it('answers a client whose machine cannot be reached with the reason and exit 255', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const id = await r.machine(lease.actor)
    const client = await r.client(id, await r.cert(lease.actor, id))
    // The machine stops answering: its listener and connections close.
    await r.fake(id).close()
    r.onward.close(id)
    await r.until(() => !r.onward.has(id), 'the onward connection to go')
    const out = await run(client, 'true').catch((error: Error) => ({
      stdout: '',
      stderr: error.message,
      code: 255,
    }))
    assert.equal(out.code, 255)
    assert.match(out.stderr, /mason: /)
    client.end()
  })
})

async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.pipe(socket))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: (server.address() as { port: number }).port }
}
