import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isIPv4 } from 'node:net'
import path from 'node:path'

// DER encoding of X.509 v3 certificates (RFC 5280) signed with ECDSA P-256
// and SHA-256: the node's self-signed link and web certificates, and the
// cluster mesh's CA and the mesh certificates it issues.

export function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size])
  const bytes: number[] = []
  for (let n = size; n > 0; n >>= 8) bytes.unshift(n & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
export function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), length(body.length), body])
}
export const sequence = (...parts: Buffer[]): Buffer => tlv(0x30, ...parts)
export function oid(value: string): Buffer {
  const [first, second, ...rest] = value.split('.').map(Number)
  const bytes = [first! * 40 + second!]
  for (const arc of rest) {
    const chunk = [arc & 0x7f]
    for (let n = arc >> 7; n > 0; n >>= 7) chunk.unshift(0x80 | (n & 0x7f))
    bytes.push(...chunk)
  }
  return tlv(0x06, Buffer.from(bytes))
}
/** UTCTime before 2050, GeneralizedTime from then on; whole seconds. */
export function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'
  return date.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(iso.slice(2), 'ascii'))
    : tlv(0x18, Buffer.from(iso, 'ascii'))
}
/** A distinguished name of one common name. */
export function name(common: string): Buffer {
  return sequence(
    tlv(0x31, sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from(common, 'utf8')))),
  )
}
export function ipBytes(address: string): Buffer {
  if (isIPv4(address)) return Buffer.from(address.split('.').map(Number))
  const [head, tail] = address.split('::')
  const words = (part: string | undefined): number[] =>
    part ? part.split(':').map((word) => parseInt(word, 16)) : []
  const left = words(head)
  const right = words(tail)
  const middle =
    tail == null ? [] : new Array(8 - left.length - right.length).fill(0)
  const all = [...left, ...middle, ...right]
  return Buffer.from(all.flatMap((word) => [word >> 8, word & 0xff]))
}
/** A BIT STRING with no unused bits, or with `unused` trailing bits. */
export const bitString = (bytes: Buffer, unused = 0): Buffer =>
  tlv(0x03, Buffer.from([unused]), bytes)
export const octetString = (bytes: Buffer): Buffer => tlv(0x04, bytes)
export const boolean = (value: boolean): Buffer =>
  tlv(0x01, Buffer.from([value ? 0xff : 0]))
/** A non-negative INTEGER, DER minimal. */
export function integer(value: number | Buffer): Buffer {
  let bytes = Buffer.isBuffer(value) ? value : Buffer.alloc(0)
  if (!Buffer.isBuffer(value)) {
    const out: number[] = []
    for (let n = value; n > 0; n = Math.floor(n / 256)) out.unshift(n % 256)
    bytes = Buffer.from(out)
  }
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  bytes = bytes.subarray(start)
  if (bytes.length === 0) bytes = Buffer.from([0])
  if ((bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes])
  return tlv(0x02, bytes)
}
/** A GeneralName URI (`[6]`). */
export const uri = (value: string): Buffer =>
  tlv(0x86, Buffer.from(value, 'ascii'))
/** One extension: its OID, whether it is critical, and its DER value. */
export const extension = (
  id: string,
  critical: boolean,
  value: Buffer,
): Buffer =>
  sequence(oid(id), ...(critical ? [boolean(true)] : []), octetString(value))

const ECDSA_SHA256 = (): Buffer => sequence(oid('1.2.840.10045.4.3.2'))
const OID = {
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyIdentifier: '2.5.29.35',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
}

/**
 * 16 random bytes for a serial: the top bit cleared, so it is positive,
 * and the low bit of the first byte set, so it has no leading zero byte.
 */
export function randomSerial(): Buffer {
  const serial = randomBytes(16)
  serial.writeUInt8((serial.readUInt8(0) & 0x7f) | 0x01, 0)
  return serial
}

/**
 * A serial's canonical text: the positive integer as lowercase hex with no
 * leading zeros, as Go's `SerialNumber.Text(16)` gives it. Takes the
 * serial's bytes, or any hex spelling (`X509Certificate.serialNumber`).
 */
export function serialText(serial: Buffer | string): string {
  const hex = Buffer.isBuffer(serial) ? serial.toString('hex') : serial
  return BigInt('0x' + (hex === '' ? '0' : hex)).toString(16)
}

/** A certificate's subject key identifier: SHA-1 of its public key's bits (RFC 5280 4.2.1.2 method 1). */
export function keyIdentifier(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  // An uncompressed P-256 point closes the SPKI: 0x04, x and y.
  return createHash('sha1')
    .update(spki.subarray(spki.length - 65))
    .digest()
}

/** What a certificate says, before it is signed. */
export interface CertificateFields {
  serial: Buffer
  issuer: string
  subject: string
  notBefore: Date
  notAfter: Date
  publicKey: KeyObject
  /** Each from `extension()`; none leaves the extensions out. */
  extensions: Buffer[]
}

/** PEM of a DER certificate: 64 characters a line, with no blank line when the body fills its last line exactly. */
export function certificatePem(der: Buffer): string {
  const body = der
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n')
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`
}

/** Signs the fields with the issuer's key (`sign('sha256', tbs, key)`); PEM. */
export function signCertificate(
  issuerKey: KeyObject,
  fields: CertificateFields,
): string {
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, fields.serial),
    ECDSA_SHA256(),
    name(fields.issuer),
    sequence(time(fields.notBefore), time(fields.notAfter)),
    name(fields.subject),
    fields.publicKey.export({ type: 'spki', format: 'der' }),
    ...(fields.extensions.length === 0
      ? []
      : [tlv(0xa3, sequence(...fields.extensions))]),
  )
  const signature = sign('sha256', tbs, issuerKey)
  return certificatePem(sequence(tbs, ECDSA_SHA256(), bitString(signature)))
}

/** A certificate's time, cut to the whole second the DER holds. */
export const wholeSecond = (at: number): Date =>
  new Date(Math.floor(at / 1000) * 1000)

export const newEcKey = (): { privateKey: KeyObject; publicKey: KeyObject } =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' })

export interface MeshCaCertificate {
  /** PEM certificate. */
  certificate: string
  /** PEM PKCS #8 private key. */
  privateKey: string
}

/**
 * The cluster's mesh CA: a new ECDSA P-256 key and a self-signed
 * certificate for `CN=<common name>`, valid `years` years, CA with path
 * length 0, for signing certificates and CRLs.
 */
export function createMeshCa(
  common: string,
  now: number,
  years = 20,
): MeshCaCertificate {
  const { privateKey, publicKey } = newEcKey()
  const until = wholeSecond(now)
  until.setUTCFullYear(until.getUTCFullYear() + years)
  const certificate = signCertificate(privateKey, {
    serial: randomSerial(),
    issuer: common,
    subject: common,
    notBefore: wholeSecond(now),
    notAfter: until,
    publicKey,
    extensions: [
      extension(
        OID.basicConstraints,
        true,
        sequence(boolean(true), integer(0)),
      ),
      // keyCertSign (bit 5) and cRLSign (bit 6).
      extension(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)),
      extension(
        OID.subjectKeyIdentifier,
        false,
        octetString(keyIdentifier(publicKey)),
      ),
    ],
  })
  return {
    certificate,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

/** A mesh certificate as issued: its PEM and what the master records of it. */
export interface MeshLeaf {
  certificate: string
  serial: string
  notBefore: number
  notAfter: number
}

/**
 * Issues a mesh certificate for a node: `CN=<mesh name>`, the URI SAN
 * `mason-mesh:<mesh name>`, for serverAuth and clientAuth, not a CA, valid
 * from `notBefore` to `notAfter`.
 */
export function issueMeshLeaf(
  ca: { certificate: string; privateKey: string },
  meshName: string,
  publicKey: KeyObject,
  notBefore: number,
  notAfter: number,
  serial: Buffer = randomSerial(),
): MeshLeaf {
  const caCert = new X509Certificate(ca.certificate)
  const from = wholeSecond(notBefore)
  const until = wholeSecond(notAfter)
  const certificate = signCertificate(createPrivateKey(ca.privateKey), {
    serial,
    issuer: commonName(caCert.subject),
    subject: meshName,
    notBefore: from,
    notAfter: until,
    publicKey,
    extensions: [
      extension(OID.basicConstraints, true, sequence()),
      // digitalSignature (bit 0).
      extension(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)),
      extension(
        OID.extKeyUsage,
        false,
        sequence(oid(OID.serverAuth), oid(OID.clientAuth)),
      ),
      extension(
        OID.subjectAltName,
        false,
        sequence(uri(`mason-mesh:${meshName}`)),
      ),
      extension(
        OID.authorityKeyIdentifier,
        false,
        sequence(tlv(0x80, keyIdentifier(caCert.publicKey))),
      ),
    ],
  })
  return {
    certificate,
    serial: serialText(serial),
    notBefore: from.getTime(),
    notAfter: until.getTime(),
  }
}

/** The common name of an `X509Certificate` subject (`CN=…`). */
function commonName(subject: string): string {
  const line = subject.split('\n').find((part) => part.startsWith('CN='))
  return line == null ? subject : line.slice(3)
}

/**
 * Whether a mesh certificate is the CA's, for the public key and the mesh
 * name given: signed by the CA, naming `mason-mesh:<name>`, holding the key.
 */
export function verifyMeshLeaf(
  caPem: string,
  leafPem: string,
  meshName: string,
  publicKey?: KeyObject,
): string | undefined {
  const ca = new X509Certificate(caPem)
  let leaf: X509Certificate
  try {
    leaf = new X509Certificate(leafPem)
  } catch {
    return 'the certificate does not parse'
  }
  if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey))
    return 'the certificate is not the cluster CA’s'
  if (leaf.subjectAltName !== `URI:mason-mesh:${meshName}`)
    return `the certificate does not name ${meshName}`
  if (
    publicKey != null &&
    !leaf.publicKey
      .export({ type: 'spki', format: 'der' })
      .equals(publicKey.export({ type: 'spki', format: 'der' }))
  )
    return 'the certificate holds another key'
  return undefined
}

/** `sha256:<lowercase hex>` of a certificate's DER, as the engine's `CAFingerprint` gives it. */
export function caFingerprint(certificate: string): string {
  return (
    'sha256:' +
    createHash('sha256')
      .update(new X509Certificate(certificate).raw)
      .digest('hex')
  )
}

/**
 * The node's mesh key: `<data>/mesh/key.pem` (0600, the directory 0700),
 * an ECDSA P-256 key made the first time and kept. Only its public key
 * leaves the node.
 */
export function meshKey(dataDir: string): KeyObject {
  const dir = path.join(dataDir, 'mesh')
  const file = path.join(dir, 'key.pem')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  try {
    return createPrivateKey(readFileSync(file))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const { privateKey } = newEcKey()
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(
      temporary,
      privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600, flag: 'wx' },
    )
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
  return privateKey
}

/** The public half of a private key, as SPKI DER in base64. */
export const spkiBase64 = (key: KeyObject): string =>
  createPublicKey(key)
    .export({ type: 'spki', format: 'der' })
    .toString('base64')
