import { createHash, randomBytes } from 'node:crypto'
import ssh2, { type ParsedKey } from 'ssh2'

const { utils } = ssh2

/** The one certificate type the relay makes and accepts. */
export const CERT_ALGO = 'ssh-ed25519-cert-v01@openssh.com'
const ED25519 = 'ssh-ed25519'
/** A user certificate (a host certificate is 2). */
export const USER_CERT = 1
/** What a certificate lets its holder do on the relay. */
export const EXTENSIONS = ['permit-port-forwarding', 'permit-pty']

/** SSH wire strings, uint32s and uint64s. */
class Writer {
  private readonly parts: Buffer[] = []
  string(value: Buffer | string): this {
    const data = typeof value === 'string' ? Buffer.from(value) : value
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    this.parts.push(length, data)
    return this
  }
  uint32(value: number): this {
    const out = Buffer.alloc(4)
    out.writeUInt32BE(value)
    this.parts.push(out)
    return this
  }
  uint64(value: bigint): this {
    const out = Buffer.alloc(8)
    out.writeBigUInt64BE(value)
    this.parts.push(out)
    return this
  }
  buffer(): Buffer {
    return Buffer.concat(this.parts)
  }
}

class Reader {
  private pos = 0
  constructor(private readonly data: Buffer) {}
  private need(bytes: number): void {
    if (this.pos + bytes > this.data.length)
      throw new Error('The certificate is cut short')
  }
  string(): Buffer {
    this.need(4)
    const length = this.data.readUInt32BE(this.pos)
    this.pos += 4
    this.need(length)
    const out = this.data.subarray(this.pos, this.pos + length)
    this.pos += length
    return out
  }
  text(): string {
    return this.string().toString('utf8')
  }
  uint32(): number {
    this.need(4)
    const out = this.data.readUInt32BE(this.pos)
    this.pos += 4
    return out
  }
  uint64(): bigint {
    this.need(8)
    const out = this.data.readBigUInt64BE(this.pos)
    this.pos += 8
    return out
  }
  get offset(): number {
    return this.pos
  }
  done(): boolean {
    return this.pos === this.data.length
  }
}

/** The packed strings of a principals, options or extensions field. */
function strings(data: Buffer): string[] {
  const reader = new Reader(data)
  const out: string[] = []
  while (!reader.done()) out.push(reader.text())
  return out
}

/** The name-and-data pairs of an options or extensions field. */
function pairs(data: Buffer): string[] {
  const reader = new Reader(data)
  const out: string[] = []
  while (!reader.done()) {
    out.push(reader.text())
    reader.string()
  }
  return out
}

/** An ed25519 public key's 32 bytes, from its OpenSSH blob or line. */
export function ed25519Bytes(key: string | Buffer): Buffer {
  const parsed = utils.parseKey(key)
  if (parsed instanceof Error || parsed.type !== ED25519)
    throw new Error('The public key is not an ssh-ed25519 key')
  const reader = new Reader(parsed.getPublicSSH())
  reader.text()
  const bytes = reader.string()
  if (bytes.length !== 32) throw new Error('The ed25519 key is not 32 bytes')
  return Buffer.from(bytes)
}

/** The OpenSSH blob of an ed25519 public key. */
const ed25519Blob = (bytes: Buffer): Buffer =>
  new Writer().string(ED25519).string(bytes).buffer()

/** `SHA256:<base64>`, as `ssh-keygen -l` prints a key's fingerprint. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
}

/** A user certificate's fields, as made or parsed. */
export interface CertificateFields {
  nonce: Buffer
  /** The certified ed25519 key's 32 bytes. */
  key: Buffer
  serial: bigint
  type: number
  keyId: string
  principals: string[]
  /** Seconds since the epoch. */
  validAfter: bigint
  validBefore: bigint
  criticalOptions: string[]
  extensions: string[]
  /** The CA's public key blob. */
  signatureKey: Buffer
}

export interface ParsedCertificate extends CertificateFields {
  /** The whole certificate blob. */
  blob: Buffer
  /** The bytes the CA signed. */
  signed: Buffer
  /** The CA's signature, as its raw 64 bytes. */
  signature: Buffer
  /** The certified key's own OpenSSH blob. */
  keyBlob: Buffer
}

/** An ed25519 signature's raw bytes, from `string("ssh-ed25519") string(sig)` or bare. */
export function unwrapSignature(signature: Buffer): Buffer {
  if (signature.length === 64) return signature
  const reader = new Reader(signature)
  const name = reader.text()
  const raw = reader.string()
  if (name !== ED25519 || raw.length !== 64 || !reader.done())
    throw new Error('The signature is not an ssh-ed25519 signature')
  return Buffer.from(raw)
}

/**
 * Makes an `ssh-ed25519-cert-v01@openssh.com` user certificate and signs
 * it with the CA's private key (OpenSSH private form): ssh2 makes and
 * reads none, so the wire format is written here.
 */
export function makeCertificate(options: {
  caPrivateKey: string
  /** The certified key: an OpenSSH public line or blob. */
  publicKey: string | Buffer
  serial: number | bigint
  keyId: string
  principals: string[]
  /** Milliseconds since the epoch. */
  validAfter: number
  validBefore: number
  type?: number
  extensions?: string[]
}): Buffer {
  const ca = utils.parseKey(options.caPrivateKey)
  if (ca instanceof Error || ca.type !== ED25519 || !ca.isPrivateKey())
    throw new Error('The SSH CA key is not an ed25519 private key')
  const principals = new Writer()
  for (const principal of options.principals) principals.string(principal)
  const extensions = new Writer()
  for (const name of [...(options.extensions ?? EXTENSIONS)].sort())
    extensions.string(name).string('')
  const signed = new Writer()
    .string(CERT_ALGO)
    .string(randomBytes(32))
    .string(ed25519Bytes(options.publicKey))
    .uint64(BigInt(options.serial))
    .uint32(options.type ?? USER_CERT)
    .string(options.keyId)
    .string(principals.buffer())
    .uint64(BigInt(Math.floor(options.validAfter / 1000)))
    .uint64(BigInt(Math.floor(options.validBefore / 1000)))
    .string('')
    .string(extensions.buffer())
    .string('')
    .string(ca.getPublicSSH())
    .buffer()
  const signature = ca.sign(signed)
  if (signature instanceof Error) throw signature
  return Buffer.concat([
    signed,
    new Writer()
      .string(new Writer().string(ED25519).string(signature).buffer())
      .buffer(),
  ])
}

/** A certificate's OpenSSH public line: `ssh-ed25519-cert-v01@openssh.com <base64> <comment>`. */
export function certificateLine(blob: Buffer, comment?: string): string {
  return `${CERT_ALGO} ${blob.toString('base64')}${comment == null ? '' : ` ${comment}`}`
}

/** A certificate blob from its OpenSSH line, or the blob itself. */
export function certificateBlob(line: string | Buffer): Buffer {
  if (Buffer.isBuffer(line)) return line
  const [algo, data] = line.trim().split(/\s+/)
  if (algo !== CERT_ALGO || data == null)
    throw new Error(`The certificate is not an ${CERT_ALGO} line`)
  return Buffer.from(data, 'base64')
}

/** Reads a certificate blob; refuses anything but an ed25519 certificate signed by an ed25519 key. */
export function parseCertificate(input: string | Buffer): ParsedCertificate {
  const blob = certificateBlob(input)
  const reader = new Reader(blob)
  if (reader.text() !== CERT_ALGO)
    throw new Error(`The certificate is not an ${CERT_ALGO}`)
  const nonce = Buffer.from(reader.string())
  const key = Buffer.from(reader.string())
  if (key.length !== 32) throw new Error('The certified key is not 32 bytes')
  const serial = reader.uint64()
  const type = reader.uint32()
  const keyId = reader.text()
  const principals = strings(reader.string())
  const validAfter = reader.uint64()
  const validBefore = reader.uint64()
  const criticalOptions = pairs(reader.string())
  const extensions = pairs(reader.string())
  reader.string()
  const signatureKey = Buffer.from(reader.string())
  const signedEnd = reader.offset
  const signature = unwrapSignature(reader.string())
  if (!reader.done()) throw new Error('The certificate has trailing bytes')
  return {
    blob,
    signed: blob.subarray(0, signedEnd),
    signature,
    nonce,
    key,
    keyBlob: ed25519Blob(key),
    serial,
    type,
    keyId,
    principals,
    validAfter,
    validBefore,
    criticalOptions,
    extensions,
    signatureKey,
  }
}

/** Whether the CA (its public line or blob) signed the certificate. */
export function signedBy(
  cert: ParsedCertificate,
  caPublicKey: string | Buffer,
): boolean {
  const ca = utils.parseKey(caPublicKey)
  if (ca instanceof Error || ca.type !== ED25519) return false
  if (!cert.signatureKey.equals(ca.getPublicSSH())) return false
  return ca.verify(cert.signed, cert.signature) === true
}

/** Why a certificate is not good for a user and a moment; undefined when it is. */
export function certificateProblem(
  cert: ParsedCertificate,
  options: {
    caPublicKey: string | Buffer
    principal: string
    /** Milliseconds since the epoch. */
    now: number
  },
): string | undefined {
  if (!signedBy(cert, options.caPublicKey)) return 'not signed by the CA'
  if (cert.type !== USER_CERT) return 'not a user certificate'
  if (!cert.principals.includes(options.principal))
    return `not for ${options.principal}`
  const now = BigInt(Math.floor(options.now / 1000))
  if (now < cert.validAfter) return 'not valid yet'
  if (now >= cert.validBefore) return 'expired'
  if (cert.criticalOptions.length > 0) return 'has critical options'
  return undefined
}

/**
 * Checks a publickey signature over the session blob with the
 * certificate's key. ssh2 unwraps a signature only when its inner name is
 * the request's algorithm, so OpenSSH's (named `ssh-ed25519` inside a
 * certificate request) arrives wrapped and ssh2's own arrives bare.
 */
export function signatureMatches(
  cert: ParsedCertificate,
  blob: Buffer,
  signature: Buffer,
): boolean {
  let raw: Buffer
  try {
    raw = unwrapSignature(signature)
  } catch {
    return false
  }
  const key = utils.parseKey(cert.keyBlob)
  return !(key instanceof Error) && key.verify(blob, raw) === true
}

/**
 * A parsed private key that offers its certificate: ssh2 sends the key's
 * `type` as the algorithm and `getPublicSSH()` as the blob, and signs with
 * the key, so Node `ssh2` authenticates with a certificate through this.
 */
export function certKey(
  privateKey: string | Buffer,
  certLine: string,
): ParsedKey {
  const parsed = utils.parseKey(privateKey)
  if (parsed instanceof Error || parsed.type !== ED25519)
    throw new Error('The private key is not an ed25519 key')
  const cert = parseCertificate(certLine)
  if (!cert.keyBlob.equals(parsed.getPublicSSH()))
    throw new Error('The certificate is not for this key')
  const wrapped = Object.create(parsed) as ParsedKey
  Object.defineProperty(wrapped, 'type', { value: CERT_ALGO })
  Object.defineProperty(wrapped, 'getPublicSSH', {
    value: (): Buffer => cert.blob,
  })
  return wrapped
}
