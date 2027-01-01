import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, realpathSync, WriteStream } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { describe, it } from 'mocha'
import { Link, STREAM_WINDOW, type Stream } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { signClaims } from '../master/artifacts.js'
import { HostLinks } from '../master/hosts.js'
import { HostRuntime } from './runtime.js'

const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65')
const RUN = 'run-1'
const RESERVATION = 'a'.repeat(32)
const expires = Date.now() + 3_600_000
const stageToken = signClaims(
  {
    kind: 'stage',
    origin: 'https://host.example',
    run: RUN,
    stage: 'ship',
    attempt: 1,
    project: 1,
    reservations: [
      {
        id: RESERVATION,
        app: 'test.example.app',
        platform: 'macos',
        buildNumber: '7',
      },
    ],
    bytes: 64 * 1024 * 1024,
    expires,
  },
  privateKey,
)

const delay = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

async function until(done: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`)
    await delay(5)
  }
}

/** A host and the master's end of its link, in this process. */
function rig(): {
  host: HostRuntime
  master: Link
  staging: () => string[]
  relink: () => Link
} {
  const dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'host-relay-'),
  )
  const host = new HostRuntime({
    dir,
    link: (): undefined => undefined,
    masterKey: (): typeof publicKey => publicKey,
  })
  const relink = (): Link => {
    const [a, b] = memoryPair()
    new Link(b, {
      localRole: 'host',
      peerRole: 'master',
      dialer: false,
      methods: host.methods(),
    })
    return new Link(a, {
      localRole: 'master',
      peerRole: 'host',
      dialer: true,
      methods: {},
    })
  }
  return {
    host,
    master: relink(),
    relink,
    staging: (): string[] => {
      try {
        return readdirSync(path.join(dir, 'storage', 'staging'))
      } catch {
        return []
      }
    },
  }
}

const save = (link: Link): Stream =>
  link.openStream('artifacts.request', {
    method: 'POST',
    path: `/api/runs/${RUN}/artifacts/out`,
    headers: { 'x-mason-token': stageToken, 'x-mason-kind': 'file' },
  })

/** What the process would have crashed with while `work` ran. */
async function uncaught(work: () => Promise<void>): Promise<string[]> {
  const caught: string[] = []
  const listen = (error: Error): void => {
    caught.push(error.message)
  }
  const events = ['uncaughtException', 'unhandledRejection'] as const
  const before = events.map((event) => process.listeners(event as never))
  for (const event of events) {
    process.removeAllListeners(event)
    process.on(event, listen)
  }
  try {
    await work()
    await delay(50)
  } finally {
    events.forEach((event, i) => {
      process.off(event, listen)
      for (const listener of before[i]!) process.on(event, listener)
    })
  }
  return caught
}

describe('Artifact requests the master relays to the host', () => {
  it('a link that closes during an upload crashes nothing and keeps no part of the file; the next upload is stored whole, once', async () => {
    const r = rig()
    try {
      const errors = await uncaught(async () => {
        const stream = save(r.master)
        stream.collect().catch(() => undefined)
        await stream.write(randomBytes(512 * 1024))
        await until(() => r.staging().length === 1, 'the upload to start')
        r.master.close()
        await until(() => r.staging().length === 0, 'the part to go')
      })
      assert.deepEqual(errors, [])
      const rows = (): unknown[] =>
        r.host.cache.db.prepare('SELECT name,size FROM host_artifacts').all()
      assert.equal(rows().length, 0)
      const again = save(r.relink())
      const answer = again.collect()
      await again.write(Buffer.alloc(700_000, 7))
      again.end()
      assert.match((await answer).toString(), /^\{"status":201/)
      assert.deepEqual(
        rows().map((row) => ({ ...(row as object) })),
        [{ name: 'out', size: 700_000 }],
      )
      assert.deepEqual(r.staging(), [])
    } finally {
      await r.host.stop()
    }
  })

  it('a link that closes before the answer to a whole upload, or to a refused request, crashes nothing', async () => {
    const r = rig()
    try {
      const errors = await uncaught(async () => {
        const stream = save(r.master)
        stream.collect().catch(() => undefined)
        await stream.write(Buffer.alloc(1000, 1))
        stream.end()
        const put = r.host.objects.put.bind(r.host.objects)
        let stored = false
        r.host.objects.put = async (...args): Promise<void> => {
          // The file is stored, and then the link closes.
          await put(...args)
          r.master.close()
          await delay(10)
          stored = true
        }
        await until(() => stored, 'the file stored')
        r.host.objects.put = put
      })
      assert.deepEqual(errors, [])
      const refused = await uncaught(async () => {
        const link = r.relink()
        link.openStream('artifacts.request', { method: 'GET', path: '/x' })
        link.close()
        await delay(20)
      })
      assert.deepEqual(refused, [])
    } finally {
      await r.host.stop()
    }
  })

  it('a link that closes while an upload waits for the one before it crashes nothing', async () => {
    const r = rig()
    try {
      const publish = (link: Link): Stream =>
        link.openStream('artifacts.request', {
          method: 'POST',
          path: `/api/artifacts/${RESERVATION}`,
          headers: {
            'x-mason-token': stageToken,
            'x-mason-format': 'dmg',
            'x-mason-build-number': '7',
            'x-mason-version': '1.0',
          },
        })
      const errors = await uncaught(async () => {
        const first = publish(r.relink())
        first.collect().catch(() => undefined)
        await first.write(Buffer.alloc(1000, 1))
        await until(() => r.staging().length === 1, 'the first upload')
        const second = publish(r.master)
        second.collect().catch(() => undefined)
        // The waiting upload holds its window here, and no more of the file.
        let taken = false
        const more = second
          .write(Buffer.alloc(3 * STREAM_WINDOW, 2))
          .then(() => (taken = true))
          .catch(() => undefined)
        await delay(50)
        assert.equal(taken, false)
        r.master.close()
        await delay(50)
        first.abort('done')
        await more
        assert.equal(taken, false)
        await until(() => r.staging().length === 0, 'both to end')
      })
      assert.deepEqual(errors, [])
    } finally {
      await r.host.stop()
    }
  })
})

describe('A file the host cannot write or read', () => {
  it('an upload whose write fails part way takes the rest of the file from its sender, and is answered', async () => {
    const r = rig()
    const { _write, _writev } = WriteStream.prototype
    // A disk that is slow, and then full.
    const full = (done: (error?: Error) => void): void => {
      setTimeout(() => done(new Error('ENOSPC: no space left on device')), 50)
    }
    WriteStream.prototype._write = (_chunk, _encoding, done): void => full(done)
    WriteStream.prototype._writev = (_chunks, done): void => full(done)
    try {
      const stream = save(r.master)
      const answer = stream.collect()
      let taken = false
      const sending = stream
        .write(Buffer.alloc(4 * STREAM_WINDOW, 1))
        .then(() => (taken = true))
      await until(() => taken, 'the sender to come to its end')
      await sending
      stream.end()
      assert.match((await answer).toString(), /^\{"status":400/)
      assert.deepEqual(r.staging(), [])
    } finally {
      Object.assign(WriteStream.prototype, { _write, _writev })
      await r.host.stop()
    }
  })

  it('a download whose file fails before its first byte ends the stream, for the worker to ask again', async () => {
    const r = rig()
    try {
      r.host.objects.get = async (): ReturnType<typeof r.host.objects.get> =>
        await Promise.resolve({
          size: 10,
          stream: new Readable({
            read(): void {
              this.destroy(new Error('The storage closed the connection'))
            },
          }),
        })
      const stream = r.master.openStream('artifacts.request', {
        method: 'GET',
        path: '/api/artifacts/download',
        query: {
          grant: signClaims(
            {
              kind: 'download',
              origin: 'https://host.example',
              key: 'runs/run-1/out.tar.gz',
              digest: 'a'.repeat(64),
              size: 10,
              expires,
            },
            privateKey,
          ),
        },
      })
      let ended: string | undefined
      stream.once('abort', (reason: string) => (ended = reason))
      stream.end()
      await until(() => ended != null, 'the stream to end')
      assert.equal(ended, 'The storage closed the connection')
    } finally {
      await r.host.stop()
    }
  })
})

describe('An Xcode the master relays to the host', () => {
  /** A master between a host that answers with `put` and a worker. */
  function relay(put: (stream: Stream) => void): {
    db: DatabaseSync
    hostLink: Link
    worker: Link
    /** How the master's relay ended. */
    ended: () => Promise<string>
  } {
    const db = new DatabaseSync(':memory:')
    db.exec(
      'CREATE TABLE xcode_mirrors(version TEXT PRIMARY KEY, sha256 TEXT, size INTEGER, at INTEGER)',
    )
    const [toHost, hostEnd] = memoryPair()
    new Link(hostEnd, {
      localRole: 'host',
      peerRole: 'master',
      dialer: false,
      methods: { streams: { 'mirror.put': put } },
    })
    const hostLink = new Link(toHost, {
      localRole: 'master',
      peerRole: 'host',
      dialer: true,
      methods: {},
    })
    const hosts = new HostLinks({
      master: { db, now: () => 1 },
      registry: {
        list: () => [{ role: 'host', fingerprint: 'h' }],
        link: () => hostLink,
      },
    } as unknown as ConstructorParameters<typeof HostLinks>[0])
    ;(hosts as unknown as { sent: Map<string, unknown> }).sent.set('h', 1)
    const [toWorker, workerEnd] = memoryPair()
    let mirrored: Promise<string> | undefined
    new Link(toWorker, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {
        streams: {
          'xcode.mirror': (stream): void => {
            mirrored = hosts
              .mirror(
                { version: '26.6', sha256: 'a'.repeat(64), size: 1 },
                stream,
              )
              .then(
                () => 'mirrored',
                (error: Error) => error.message,
              )
          },
        },
      },
    })
    const worker = new Link(workerEnd, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: {},
    })
    return {
      db,
      hostLink,
      worker,
      ended: async () => (await mirrored) ?? 'not started',
    }
  }

  it('arrives whole and in order, and is recorded once the host has it', async () => {
    const received = createHash('sha256')
    const r = relay((stream) => {
      stream.on('data', (chunk: Buffer) => received.update(chunk))
      stream.once('end', () => stream.end())
    })
    const file = randomBytes(5 * STREAM_WINDOW + 1234)
    const stream = r.worker.openStream('xcode.mirror', {})
    for (let at = 0; at < file.length; at += 100_000)
      await stream.write(file.subarray(at, at + 100_000))
    stream.end()
    await until(
      () => r.db.prepare('SELECT 1 FROM xcode_mirrors').get() != null,
      'the record',
    )
    assert.equal(await r.ended(), 'mirrored')
    assert.equal(
      received.digest('hex'),
      createHash('sha256').update(file).digest('hex'),
    )
  })

  it('a host link that closes during the relay stops the node’s sending and crashes nothing', async () => {
    // A host that takes the first window and grants no more.
    const r = relay((stream) => stream.holdCredit())
    let stopped: string | undefined
    let taken = false
    const errors = await uncaught(async () => {
      const stream = r.worker.openStream('xcode.mirror', {})
      stream.once('abort', (reason: string) => (stopped = reason))
      const sending = stream
        .write(Buffer.alloc(3 * STREAM_WINDOW, 1))
        .then(() => (taken = true))
        .catch(() => undefined)
      await delay(50)
      r.hostLink.close()
      await sending
    })
    assert.deepEqual(errors, [])
    assert.equal(stopped, 'Link closed')
    // The host's window paced the node.
    assert.equal(taken, false)
    assert.equal(await r.ended(), 'Link closed')
    assert.deepEqual(r.db.prepare('SELECT * FROM xcode_mirrors').all(), [])
  })
})
