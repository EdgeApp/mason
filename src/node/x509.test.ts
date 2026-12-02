import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPublicKey, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'mocha'
import { createCertificate, publicKeyPin } from './certificate.js'
import {
  caFingerprint,
  createMeshCa,
  integer,
  ipBytes,
  issueMeshLeaf,
  meshKey,
  newEcKey,
  randomSerial,
  serialText,
  spkiBase64,
  time,
  verifyMeshLeaf,
} from './x509.js'

/**
 * A certificate the base's `createCertificate` made (before it was rebuilt
 * on x509.ts), for ['mason.example', '127.0.0.1', '::1'] at
 * 2026-12-01T00:00:00Z: the rebuilt one must have the same structure.
 */
const BASE_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBWzCCAQKgAwIBAgIQA8edahzwIMaGdYqh782ZXzAKBggqhkjOPQQDAjAVMRMw
EQYDVQQDDAptYXNvbi1ub2RlMB4XDTI2MTIwMTAwMDAwMFoXDTQ2MTIwMTAwMDAw
MFowFTETMBEGA1UEAwwKbWFzb24tbm9kZTBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABDL7k9/BQOZKNUHk1665Xollzl/fgx1o/f6QCoNVftAIW5CK/m/rEyvKnCzJ
XVwqizOB91KS5hDFg1b0WX3AhNGjNDAyMDAGA1UdEQQpMCeCDW1hc29uLmV4YW1w
bGWHBH8AAAGHEAAAAAAAAAAAAAAAAAAAAAEwCgYIKoZIzj0EAwIDRwAwRAIgVXyP
Jemi3gWHeCL15RnndJLr/OAm8qDhGDloJRlxSCkCIEPbol9svmLa9JptWSzvwE3E
JyaD+a/OgZHWjCeSD/Y0
-----END CERTIFICATE-----
`

/** What the structure comparison reads of a certificate. */
function structure(pem: string): Record<string, unknown> {
  const cert = new X509Certificate(pem)
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    subjectAltName: cert.subjectAltName,
    keyType: cert.publicKey.asymmetricKeyType,
    curve: cert.publicKey.asymmetricKeyDetails?.namedCurve,
    span: new Date(cert.validTo).getTime() - new Date(cert.validFrom).getTime(),
    ca: cert.ca,
    serialLength: Buffer.from(cert.serialNumber, 'hex').length,
    // The extensions as openssl prints them, values aside.
    extensions: execFileSync('openssl', ['x509', '-noout', '-text'], {
      input: pem,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => /X509v3 /.test(line))
      .map((line) => line.trim()),
  }
}

describe('x509', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  it('createCertificate keeps the structure the base made, and its key matches', () => {
    const made = createCertificate(
      ['mason.example', '127.0.0.1', '::1'],
      new Date('2026-12-01T00:00:00Z'),
    )
    assert.deepEqual(structure(made.cert), structure(BASE_CERTIFICATE))
    assert.equal(
      publicKeyPin(createPublicKey(made.key)),
      publicKeyPin(made.cert),
    )
    // Self-signed, so it verifies with its own key.
    const cert = new X509Certificate(made.cert)
    assert.equal(cert.verify(cert.publicKey), true)
    // No names: no extensions at all.
    const bare = new X509Certificate(createCertificate([]).cert)
    assert.equal(bare.subjectAltName, undefined)
  })

  it('time is UTCTime before 2050 and GeneralizedTime from then on', () => {
    assert.equal(time(new Date('2049-12-31T23:59:59Z'))[0], 0x17)
    assert.equal(time(new Date('2050-01-01T00:00:00Z'))[0], 0x18)
    assert.deepEqual([...ipBytes('10.1.2.3')], [10, 1, 2, 3])
    assert.equal(ipBytes('fe80::1').length, 16)
  })

  it('integer is DER minimal and positive', () => {
    assert.deepEqual([...integer(0)], [2, 1, 0])
    assert.deepEqual([...integer(255)], [2, 2, 0, 255])
    assert.deepEqual([...integer(Buffer.from([0, 0, 5]))], [2, 1, 5])
    assert.deepEqual([...integer(Buffer.alloc(0))], [2, 1, 0])
  })

  it('serialText drops leading zeros and agrees with Go on the golden leaf', () => {
    const low = Buffer.from('05ab' + '00'.repeat(14), 'hex')
    assert.equal(serialText(low), '5ab' + '00'.repeat(14))
    const high = Buffer.from('7f' + '01'.repeat(15), 'hex')
    assert.equal(serialText(high), '7f' + '01'.repeat(15))
    assert.equal(serialText('0005AB'), '5ab')
    assert.equal(serialText(''), '0')
    for (let n = 0; n < 50; n++) {
      const serial = randomSerial()
      assert.equal(serial.length, 16)
      assert.equal(serial[0]! & 0x80, 0)
      assert.equal(serial[0]! & 0x01, 1)
    }
    const golden = path.join(
      import.meta.dirname,
      '../../engine/pkg/hub/testdata',
    )
    const leaf = new X509Certificate(
      readFileSync(path.join(golden, 'mesh-leaf.pem')),
    )
    const text = readFileSync(
      path.join(golden, 'mesh-leaf-serial.txt'),
      'utf8',
    ).trim()
    assert.equal(serialText(leaf.serialNumber), text)
    assert.ok(leaf.serialNumber.startsWith('0'), leaf.serialNumber)
    assert.equal(text.length, 31)
    assert.equal(
      verifyMeshLeaf(
        readFileSync(path.join(golden, 'mesh-ca.pem'), 'utf8'),
        leaf.toString(),
        'golden-node',
      ),
      undefined,
    )
  })

  it('meshKey makes <dir>/mesh/key.pem 0600 in a 0700 directory once, and returns it after', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mesh-key-'))
    dirs.push(dir)
    const first = meshKey(dir)
    const file = path.join(dir, 'mesh', 'key.pem')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(dir, 'mesh')).mode & 0o777, 0o700)
    assert.equal(first.asymmetricKeyDetails?.namedCurve, 'prime256v1')
    const again = meshKey(dir)
    assert.equal(spkiBase64(again), spkiBase64(first))
    // A directory where the key should be is an error, not a new key.
    const broken = mkdtempSync(path.join(tmpdir(), 'mesh-key-'))
    dirs.push(broken)
    execFileSync('mkdir', ['-p', path.join(broken, 'mesh', 'key.pem')])
    assert.throws(() => meshKey(broken))
  })

  it('a CA verifies its own signature: CA true, path length 0, keyCertSign', () => {
    const now = Date.parse('2026-12-01T12:00:00.500Z')
    const ca = createMeshCa('Mason mesh CA abcdefgh', now)
    const cert = new X509Certificate(ca.certificate)
    assert.equal(cert.verify(cert.publicKey), true)
    assert.equal(cert.ca, true)
    assert.equal(cert.subject, 'CN=Mason mesh CA abcdefgh')
    assert.equal(cert.issuer, cert.subject)
    assert.equal(new Date(cert.validFrom).getTime(), now - 500)
    assert.equal(new Date(cert.validTo).getUTCFullYear(), 2046)
    const text = execFileSync('openssl', ['x509', '-noout', '-text'], {
      input: ca.certificate,
      encoding: 'utf8',
    })
    assert.match(text, /Basic Constraints: critical\s+CA:TRUE, pathlen:0/)
    assert.match(text, /Key Usage: critical\s+Certificate Sign, CRL Sign/)
    assert.match(text, /Subject Key Identifier/)
    assert.match(ca.privateKey, /BEGIN PRIVATE KEY/)
    assert.match(caFingerprint(ca.certificate), /^sha256:[0-9a-f]{64}$/)
  })

  it('a leaf verifies against the CA with the URI SAN, both usages, CA false and its validity', () => {
    const now = Date.now()
    const ca = createMeshCa('Mason mesh CA test', now)
    const { publicKey } = newEcKey()
    const leaf = issueMeshLeaf(
      ca,
      'alpha',
      publicKey,
      now - 5 * 60_000,
      now + 72 * 3_600_000,
    )
    const cert = new X509Certificate(leaf.certificate)
    assert.equal(
      cert.verify(new X509Certificate(ca.certificate).publicKey),
      true,
    )
    assert.equal(cert.ca, false)
    assert.equal(cert.subject, 'CN=alpha')
    assert.equal(cert.subjectAltName, 'URI:mason-mesh:alpha')
    assert.deepEqual(cert.keyUsage, ['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'])
    assert.equal(new Date(cert.validFrom).getTime(), leaf.notBefore)
    assert.equal(new Date(cert.validTo).getTime(), leaf.notAfter)
    assert.equal(leaf.notBefore, Math.floor((now - 5 * 60_000) / 1000) * 1000)
    assert.equal(
      leaf.notAfter,
      Math.floor((now + 72 * 3_600_000) / 1000) * 1000,
    )
    assert.equal(leaf.serial, serialText(cert.serialNumber))
    const text = execFileSync('openssl', ['x509', '-noout', '-text'], {
      input: leaf.certificate,
      encoding: 'utf8',
    })
    assert.match(text, /Basic Constraints: critical\s+CA:FALSE/)
    assert.match(text, /Key Usage: critical\s+Digital Signature/)
    assert.match(text, /Authority Key Identifier/)
    assert.equal(
      verifyMeshLeaf(ca.certificate, leaf.certificate, 'alpha', publicKey),
      undefined,
    )
    assert.equal(
      verifyMeshLeaf(ca.certificate, leaf.certificate, 'bravo'),
      'the certificate does not name bravo',
    )
    assert.equal(
      verifyMeshLeaf(
        ca.certificate,
        leaf.certificate,
        'alpha',
        newEcKey().publicKey,
      ),
      'the certificate holds another key',
    )
    const other = createMeshCa('Mason mesh CA other', now)
    assert.equal(
      verifyMeshLeaf(other.certificate, leaf.certificate, 'alpha'),
      'the certificate is not the cluster CA’s',
    )
    assert.equal(
      verifyMeshLeaf(ca.certificate, 'not a certificate', 'alpha'),
      'the certificate does not parse',
    )
  })
})
