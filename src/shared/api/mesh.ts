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
  /** Where its mesh listener is dialed, `https://<host>:<port>`; empty when no member can dial it. */
  addr: string
  /** Its Mason version. */
  version: string
  /** The transport it is dialed through: `direct`. */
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
