import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import { RelayRig } from '../../test/relayRig.js'
import { BackupFailed } from '../backup.js'
import { localOperator } from '../roles.js'
import { sshKeyPair } from './onward.js'
import { UNBACKED_CA, type IssuedCertificate } from './sshCa.js'
import { parseCertificate, signedBy } from './sshCert.js'

const rigs: RelayRig[] = []
const rig = (): RelayRig => {
  const made = new RelayRig()
  rigs.push(made)
  return made
}

const audits = (r: RelayRig): string[] =>
  (
    r.database.db
      .prepare('SELECT action,via FROM audit ORDER BY id')
      .all() as Array<{
      action: string
      via: string
    }>
  ).map((row) => `${row.action} ${row.via}`)

describe('The SSH CA', () => {
  afterEach(async () => {
    for (const rig of rigs.splice(0)) await rig.close()
  })

  it('with backups, saves the keys only after a backup holding them is pushed', async () => {
    const r = rig()
    r.backups.configured = true
    let liveDuringPush: unknown = 'not asked'
    r.backups.onPushed = (): void => {
      liveDuringPush = r.settings.value('sshCa')
    }
    const ca = await r.ca.ensure()
    assert.equal(liveDuringPush, undefined, 'saved before the push')
    assert.deepEqual(r.backups.pushes, [
      { sshCa: true, audit: ['sshCa.create'] },
    ])
    assert.deepEqual(r.ca.stored(), ca)
    assert.deepEqual(audits(r), ['sshCa.create master'])
    // Backed up: no notice; a second ask reuses the keys and pushes nothing.
    assert.equal(r.ca.notice(), undefined)
    assert.deepEqual(await r.ca.ensure(), ca)
    assert.equal(r.backups.pushes.length, 1)
  })

  it('saves nothing when the push fails', async () => {
    const r = rig()
    r.backups.configured = true
    r.backups.failPush = 'remote refused'
    await assert.rejects(r.ca.ensure(), (error: Error) => {
      assert(error instanceof BackupFailed)
      assert.equal(error.message, 'remote refused')
      return true
    })
    assert.equal(r.ca.stored(), undefined)
    assert.deepEqual(audits(r), [])
    r.backups.failPush = undefined
    await r.ca.ensure()
    assert.notEqual(r.ca.stored(), undefined)
  })

  it('without backups, makes the CA unbacked and says so until backups are configured', async () => {
    const r = rig()
    assert.equal(r.ca.notice(), undefined)
    const [one, two] = await Promise.all([r.ca.ensure(), r.ca.ensure()])
    assert.deepEqual(one, two)
    assert.deepEqual(audits(r), ['sshCa.create master'])
    assert.equal(r.backups.pushes.length, 0)
    assert.equal(r.ca.notice(), UNBACKED_CA)
    r.backups.configured = true
    assert.equal(r.ca.notice(), undefined)
  })

  it('refuses the area’s API write and hides its private keys', async () => {
    const r = rig()
    const ca = await r.ca.ensure()
    await assert.rejects(
      r.settings.set(localOperator, 'sshCa', { publicKey: 'x' }),
      /The master makes its SSH CA/,
    )
    assert.deepEqual(r.settings.get(localOperator, 'sshCa'), {
      publicKey: ca.publicKey,
      hostPublicKey: ca.hostPublicKey,
      privateKey: { set: true },
      hostPrivateKey: { set: true },
    })
    for (const key of [ca.privateKey, ca.hostPrivateKey]) {
      const parsed = ssh2.utils.parseKey(key)
      assert(!(parsed instanceof Error) && parsed.type === 'ssh-ed25519')
    }
  })

  it('issues increasing serials, each recorded and audited, for an ed25519 key only', async () => {
    const r = rig()
    const lease = r.key('manager', ['testMachines.lease'])
    const pair = sshKeyPair()
    const issue = async (hours: number): Promise<IssuedCertificate> =>
      await r.ca.issue({
        actor: lease.actor,
        machine: 'tm-aaaaaaaaaa',
        publicKey: pair.public,
        hours,
      })
    const first = await issue(24)
    const second = await issue(48)
    assert.equal(second.serial, first.serial + 1)
    assert.equal(
      second.validBefore - second.validAfter,
      48 * 3_600_000 + 300_000,
    )
    const cert = parseCertificate(first.certificate)
    assert(signedBy(cert, r.ca.stored()!.publicKey))
    assert.equal(cert.keyId, `key:${lease.id}/tm-aaaaaaaaaa`)
    assert.deepEqual(
      { ...r.ca.row(first.serial) },
      {
        serial: first.serial,
        machine: 'tm-aaaaaaaaaa',
        principal: `key:${lease.id}`,
        key_fingerprint: first.keyFingerprint,
        valid_after: first.validAfter,
        valid_before: first.validBefore,
        issued_at: first.issuedAt,
        revoked_at: null,
      },
    )
    assert.equal(r.ca.row(2n ** 60n), undefined)
    assert.equal(
      audits(r).filter((line) => line.startsWith('ssh.certificate')).length,
      2,
    )
    const ecdsa = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 })
    await assert.rejects(
      r.ca.issue({
        actor: lease.actor,
        machine: 'tm-aaaaaaaaaa',
        publicKey: ecdsa.public,
        hours: 24,
      }),
      /not an ssh-ed25519 key/,
    )
    await assert.rejects(
      r.ca.issue({
        actor: lease.actor,
        machine: 'tm-aaaaaaaaaa',
        publicKey: 'garbage',
        hours: 24,
      }),
      /not valid/,
    )
  })
})
