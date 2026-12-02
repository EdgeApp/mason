// Records the Go golden of the cluster mesh's certificates
// (engine/pkg/hub/testdata): a CA and a mesh certificate made by
// src/node/x509.ts, and the leaf's serial as serialText gives it, which
// engine/pkg/hub/x509_golden_test.go checks against Go's crypto/x509.
//
//   npm run build
//   node scripts/record-mesh-golden.ts --out engine/pkg/hub/testdata
//
// It draws serials until the leaf's first byte is below 0x10, so the
// serial's text has a leading zero nibble to drop. The certificates last
// 20 years; no private key is written.

import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  createMeshCa,
  issueMeshLeaf,
  newEcKey,
  randomSerial,
  serialText,
} from '../lib/node/x509.js'

const { values } = parseArgs({ options: { out: { type: 'string' } } })
if (values.out == null) throw new Error('--out <dir> is required')
const now = Date.now()
const ca = createMeshCa('Mason mesh CA golden00', now)
let serial = randomSerial()
while (serial[0]! >= 0x10) serial = randomSerial()
const leaf = issueMeshLeaf(
  ca,
  'golden-node',
  newEcKey().publicKey,
  now - 5 * 60_000,
  now + 20 * 365 * 24 * 3_600_000,
  serial,
)
writeFileSync(path.join(values.out, 'mesh-ca.pem'), ca.certificate)
writeFileSync(path.join(values.out, 'mesh-leaf.pem'), leaf.certificate)
writeFileSync(
  path.join(values.out, 'mesh-leaf-serial.txt'),
  serialText(serial) + '\n',
)
console.log(`mesh golden: leaf serial ${serialText(serial)}`)
