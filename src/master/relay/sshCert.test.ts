import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import {
  CERT_ALGO,
  certificateBlob,
  certificateLine,
  certificateProblem,
  certKey,
  ed25519Bytes,
  fingerprint,
  makeCertificate,
  parseCertificate,
  signatureMatches,
  signedBy,
  unwrapSignature,
} from './sshCert.js'

const { utils } = ssh2

const dir = mkdtempSync(
  path.join(process.env.MASON_TEST_ROOT ?? tmpdir(), 'ssh-cert-'),
)
after(() => rmSync(dir, { recursive: true, force: true }))

const ca = utils.generateKeyPairSync('ed25519', { comment: 'ca' })
const user = utils.generateKeyPairSync('ed25519', { comment: 'user' })
const now = Date.UTC(2026, 11, 2, 12)

const make = (
  overrides: Partial<Parameters<typeof makeCertificate>[0]> = {},
): Buffer =>
  makeCertificate({
    caPrivateKey: ca.private,
    publicKey: user.public,
    serial: 42,
    keyId: 'key:abc/tm-aaaaaaaaaa',
    principals: ['tm-aaaaaaaaaa'],
    validAfter: now - 5 * 60_000,
    validBefore: now + 24 * 3_600_000,
    ...overrides,
  })

const problem = (
  blob: Buffer,
  at = now,
  principal = 'tm-aaaaaaaaaa',
): string | undefined =>
  certificateProblem(parseCertificate(blob), {
    caPublicKey: ca.public,
    principal,
    now: at,
  })

describe('SSH certificates', () => {
  it('makes a user certificate ssh-keygen -L reads with every field', () => {
    const file = path.join(dir, 'made-cert.pub')
    writeFileSync(file, `${certificateLine(make(), 'key:abc/tm-aaaaaaaaaa')}\n`)
    const listed = execFileSync('ssh-keygen', ['-L', '-f', file], {
      encoding: 'utf8',
    })
    assert.match(
      listed,
      /Type: ssh-ed25519-cert-v01@openssh\.com user certificate/,
    )
    assert.match(listed, /Key ID: "key:abc\/tm-aaaaaaaaaa"/)
    assert.match(listed, /Serial: 42/)
    assert.match(listed, /Principals: \n\s+tm-aaaaaaaaaa\n/)
    assert.match(listed, /Critical Options: \(none\)/)
    assert.match(
      listed,
      /Extensions: \n\s+permit-port-forwarding\n\s+permit-pty\n/,
    )
    const caLine = execFileSync('ssh-keygen', ['-l', '-f', '/dev/stdin'], {
      input: `${ca.public}\n`,
      encoding: 'utf8',
    })
    assert.ok(listed.includes(caLine.split(' ')[1]!), 'the signing CA')
    // From five minutes before to a day after, in local time as ssh-keygen prints it.
    const local = (ms: number): string => {
      const d = new Date(ms)
      const p = (n: number): string => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }
    assert.match(
      listed,
      new RegExp(
        `Valid: from ${local(now - 300_000)} to ${local(now + 86_400_000)}`,
      ),
    )
    const parsed = parseCertificate(readFileSync(file, 'utf8'))
    assert.equal(parsed.serial, 42n)
    assert.equal(parsed.type, 1)
    assert.deepEqual(parsed.extensions, [
      'permit-port-forwarding',
      'permit-pty',
    ])
    assert.equal(parsed.nonce.length, 32)
    assert.ok(parsed.key.equals(ed25519Bytes(user.public)))
    assert.equal(problem(parsed.blob), undefined)
  })

  it('reads and verifies a certificate ssh-keygen -s made with the same CA', () => {
    const caFile = path.join(dir, 'ca')
    const userFile = path.join(dir, 'user.pub')
    writeFileSync(caFile, ca.private, { mode: 0o600 })
    writeFileSync(userFile, `${user.public}\n`)
    execFileSync('ssh-keygen', [
      '-q',
      '-s',
      caFile,
      '-I',
      'theirs',
      '-n',
      'tm-aaaaaaaaaa',
      '-z',
      '9',
      '-V',
      '-5m:+1d',
      userFile,
    ])
    const theirs = parseCertificate(
      readFileSync(path.join(dir, 'user-cert.pub'), 'utf8'),
    )
    assert.equal(theirs.keyId, 'theirs')
    assert.equal(theirs.serial, 9n)
    assert.ok(signedBy(theirs, ca.public))
    assert.equal(problem(theirs.blob, Date.now()), undefined)
  })

  it('refuses a flipped byte, another CA, a host certificate, a wrong principal, too early and too late', () => {
    const good = make()
    const flipped = Buffer.from(good)
    flipped.writeUInt8(flipped.readUInt8(60) ^ 1, 60)
    assert.equal(problem(flipped), 'not signed by the CA')
    const other = utils.generateKeyPairSync('ed25519')
    assert.equal(
      problem(make({ caPrivateKey: other.private })),
      'not signed by the CA',
    )
    assert.equal(problem(make({ type: 2 })), 'not a user certificate')
    assert.equal(problem(good, now, 'tm-bbbbbbbbbb'), 'not for tm-bbbbbbbbbb')
    assert.equal(problem(good, now - 6 * 60_000), 'not valid yet')
    assert.equal(problem(good, now + 24 * 3_600_000), 'expired')
    assert.equal(problem(good, now + 24 * 3_600_000 - 1000), undefined)
    // A key that is not ed25519 never signs.
    const rsa = utils.generateKeyPairSync('ecdsa', { bits: 256 })
    assert.equal(signedBy(parseCertificate(good), rsa.public), false)
    assert.throws(
      () => make({ caPrivateKey: rsa.private }),
      /not an ed25519 private key/,
    )
    assert.throws(
      () => make({ publicKey: rsa.public }),
      /not an ssh-ed25519 key/,
    )
  })

  it('refuses what is not an ed25519 certificate', () => {
    assert.throws(
      () => certificateBlob('ssh-ed25519 AAAA'),
      /not an ssh-ed25519-cert/,
    )
    assert.throws(
      () => parseCertificate(Buffer.from([0, 0, 0, 1, 0x41])),
      /not an ssh-ed25519-cert/,
    )
    assert.throws(() => parseCertificate(make().subarray(0, 100)), /cut short/)
    assert.throws(
      () => parseCertificate(Buffer.concat([make(), Buffer.from([0])])),
      /trailing bytes/,
    )
    assert.equal(certificateBlob(make()).length, make().length)
    assert.match(
      certificateLine(make()),
      new RegExp(`^${CERT_ALGO} [A-Za-z0-9+/=]+$`),
    )
  })

  it('checks a publickey signature, wrapped as OpenSSH sends it or bare as ssh2 leaves it', () => {
    const cert = parseCertificate(make())
    const key = utils.parseKey(user.private)
    assert.ok(!(key instanceof Error))
    const blob = Buffer.from('the session blob')
    const raw = key.sign(blob) as Buffer
    const name = Buffer.from('ssh-ed25519')
    const wrapped = Buffer.concat([
      Buffer.from([0, 0, 0, name.length]),
      name,
      Buffer.from([0, 0, 0, raw.length]),
      raw,
    ])
    assert.ok(signatureMatches(cert, blob, raw))
    assert.ok(signatureMatches(cert, blob, wrapped))
    assert.ok(unwrapSignature(wrapped).equals(raw))
    assert.equal(
      signatureMatches(cert, Buffer.from('another blob'), raw),
      false,
    )
    assert.equal(signatureMatches(cert, blob, Buffer.from('short')), false)
    assert.match(fingerprint(cert.keyBlob), /^SHA256:[A-Za-z0-9+/]{43}$/)
  })

  it('wraps a private key so ssh2 offers its certificate and signs with the key', () => {
    const line = certificateLine(make())
    const wrapped = certKey(user.private, line)
    assert.equal(wrapped.type, CERT_ALGO)
    assert.ok(wrapped.getPublicSSH().equals(certificateBlob(line)))
    assert.ok(wrapped.isPrivateKey())
    const signature = wrapped.sign(Buffer.from('x')) as Buffer
    assert.ok(
      signatureMatches(parseCertificate(line), Buffer.from('x'), signature),
    )
    const other = utils.generateKeyPairSync('ed25519')
    assert.throws(() => certKey(other.private, line), /not for this key/)
    const ecdsa = utils.generateKeyPairSync('ecdsa', { bits: 256 })
    assert.throws(() => certKey(ecdsa.private, line), /not an ed25519 key/)
  })
})
