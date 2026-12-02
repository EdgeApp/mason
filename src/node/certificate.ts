import { createHash, X509Certificate, type KeyObject } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import {
  ipBytes,
  newEcKey,
  oid,
  randomSerial,
  sequence,
  signCertificate,
  tlv,
} from './x509.js'

// A self-signed ECDSA P-256 X.509 v3 certificate, built on x509.ts. Nodes
// pin certificates by hash, so the certificate only has to be well formed.

export interface NodeCertificate {
  /** PEM certificate. */
  cert: string
  /** PEM PKCS #8 private key. */
  key: string
}

/**
 * Creates a self-signed ECDSA P-256 certificate valid for `years` years,
 * naming the given DNS names and IP addresses.
 */
export function createCertificate(
  names: string[],
  now = new Date(),
  years = 20,
): NodeCertificate {
  const { privateKey, publicKey } = newEcKey()
  const until = new Date(now)
  until.setUTCFullYear(until.getUTCFullYear() + years)
  const alternatives = names.map((value) =>
    isIPv4(value) || isIPv6(value)
      ? tlv(0x87, ipBytes(value))
      : tlv(0x82, Buffer.from(value, 'ascii')),
  )
  const cert = signCertificate(privateKey, {
    serial: randomSerial(),
    issuer: 'mason-node',
    subject: 'mason-node',
    notBefore: now,
    notAfter: until,
    publicKey,
    extensions:
      alternatives.length === 0
        ? []
        : [sequence(oid('2.5.29.17'), tlv(0x04, sequence(...alternatives)))],
  })
  return {
    cert,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

/** base64url SHA-256 of the certificate's DER encoding. */
export function certificateHash(cert: string | Buffer): string {
  const raw = Buffer.isBuffer(cert) ? cert : new X509Certificate(cert).raw
  return createHash('sha256').update(raw).digest('base64url')
}

/** curl-style public-key pin: `sha256//<base64 SHA-256 of the SPKI>`. */
export function publicKeyPin(cert: string | Buffer | KeyObject): string {
  const key =
    typeof cert === 'string' || Buffer.isBuffer(cert)
      ? new X509Certificate(cert).publicKey
      : cert
  return (
    'sha256//' +
    createHash('sha256')
      .update(key.export({ type: 'spki', format: 'der' }))
      .digest('base64')
  )
}
