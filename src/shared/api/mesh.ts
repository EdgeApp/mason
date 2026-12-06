import { asObject, asOptional, asString, asValue } from 'cleaners'

/** `GET /api/v2/mesh`, master only: the cluster mesh's CA, members and revoked serials. */
export const MESH_PATH = '/api/v2/mesh'

/**
 * Where the mesh CA stands: `ready` once it is saved and a backup holds it;
 * `unbacked` saved without a backup (none configured), with the warning;
 * `pending` not saved yet, its backup not pushed.
 */
export type MeshState = 'ready' | 'unbacked' | 'pending'

/** A mesh certificate, by its serial's canonical text. */
export interface MeshCertificateView {
  serial: string
  notBefore: number
  notAfter: number
}

/** One member of the mesh: the master, or a paired worker or host with a mesh name. */
export interface MeshMemberView {
  name: string
  role: 'master' | 'worker' | 'host'
  fingerprint: string
  /** Where its mesh listener is dialed, `https://<host>:<port>`; empty when no member can dial it, or it is relayed. */
  addr: string
  /** Its Mason version. */
  version: string
  /**
   * The transport it is dialed through: `direct`, or `relay` for a test
   * machine paired at `machine:<id>`, whose links go through the master.
   */
  via: string
  /** Its current certificate, when it has one from the current CA. */
  certificate?: MeshCertificateView
  connected: boolean
  /** Whether it has answered for its mesh key. */
  meshReady: boolean
  /** Why the master's engine does not link with it: a version too far apart. */
  refused?: string
}

/** A revoked certificate that has not expired. */
export interface MeshRevokedView {
  serial: string
  name: string
  revokedAt: number
  notAfter: number
}

/** What `GET /api/v2/mesh` and the control method `mesh.status` answer. */
export interface MeshStatus {
  state: MeshState
  reason?: string
  /** The CA, never its key: its fingerprint (`sha256:<hex of its DER>`), when it was made, the master's mesh name. */
  ca?: {
    fingerprint: string
    createdAt: number
    masterName: string
    backedUp: boolean
  }
  members: MeshMemberView[]
  revoked: MeshRevokedView[]
}

/** `POST /api/v2/nodes/:fingerprint/mesh-name`: a member's new mesh name; the master's own fingerprint renames the master. */
export const meshNamePath = (fingerprint: string): string =>
  `/api/v2/nodes/${encodeURIComponent(fingerprint)}/mesh-name`

/** `POST /api/v2/nodes/:fingerprint/mesh-name`'s body: without `confirm: true` only the preview is answered. */
export interface MeshRenameRequest {
  meshName: string
  confirm?: boolean
}

/**
 * What a rename changes, shown before it is confirmed: the device ids
 * the master's engine lists now that end `@<from>`, each with its new id,
 * and the live leases on them, whose holders must use the new ids.
 * `devicesListed` is false when the member is not linked, the master's
 * engine has no mesh link to it or could not reach it, or that engine is
 * not running, so the ids could not be listed. A confirmed
 * rename answers the same, with `renamed: true`.
 */
export interface MeshRenamePreview {
  fingerprint: string
  from: string
  to: string
  devices: Array<{ from: string; to: string }>
  devicesListed: boolean
  leases: number
  renamed?: boolean
}

/** One other member, as a node gets it in `mesh.update`. */
export interface MeshPeer {
  name: string
  /**
   * `https://<host>:<port>`; empty when no member can dial it. A relayed
   * member's is `https://relay.invalid:<mesh port>`, which the relay
   * transport ignores.
   */
  addr: string
  version: string
  /** `direct`, or `relay` when the receiving node or this peer is relayed: the link goes through the master's `mesh.relay`. */
  via: string
}

/**
 * What the master sends a member over its link (`mesh.update`): its mesh
 * name, the cluster CA and its own certificate (PEM), every other member,
 * and the revoked serials whose certificates have not expired.
 */
export interface MeshUpdate {
  name: string
  ca: string
  certificate: string
  peers: MeshPeer[]
  revoked: string[]
}

/** Which mesh link a relayed stream carries: a control link, or a bulk link or probe. */
export type MeshLinkKind = 'control' | 'bulk'

/**
 * A relayed link's request, as the engine's line on its masond's relay
 * socket and as `mesh.relay`'s params: the peer to reach, by its mesh
 * name, and the link's kind (`control` when missing).
 */
export const asMeshRelayParams = asObject({
  peer: asString,
  kind: asOptional(asValue('control', 'bulk'), 'control'),
})
