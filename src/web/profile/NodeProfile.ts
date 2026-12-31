// What differs between the master and the host, in one place (the design
// plan's node-profile table). Pages take the profile from context and render
// the same components on both; a difference that does not fit here is the
// API answering different shapes, fixed on the server.
import { createContext, useContext } from 'react'
import { asEither } from 'cleaners'
import {
  asNodeInfo,
  asWorkerNodeInfo,
  type NodeInfo,
  type WorkerNodeInfo,
} from '../../shared/api/index.js'
import { masterSignIn } from '../../shared/routes.js'

export interface NodeProfile {
  role: 'master' | 'host' | 'worker'
  /** The breadcrumbs' first pill: "Mason Master", "Mason Host" or "Mason Worker". */
  name: string
  /** The sidebar's node pill: "Master", "Host" or "Worker". */
  short: string
  version: string
  /** Where a 401 sends the browser (a full load: `PASSWORD_PATHS`), given where it was. */
  signIn: (from: string) => string
  /** Where signing out leaves for: sign-in, saying so. */
  signedOut: string
  /** The top bar's cluster chips, from the master's workers. */
  clusterChips: boolean
  /** Seeding build numbers and Secrets live on the master only. */
  secrets: boolean
  /** Master-only destinations (Nodes, Cloud, People, Groups, Settings, Backups, Add a project). */
  admin: boolean
}

export const masterProfile = (version: string): NodeProfile => ({
  role: 'master',
  name: 'Mason Master',
  short: 'Master',
  version,
  // The CLI sign-in page, a device ticket and the budget's page come back after sign-in; the master opens at home otherwise.
  signIn: masterSignIn,
  signedOut: '/sign-in?signed_out=1',
  clusterChips: true,
  secrets: true,
  admin: true,
})

export const hostProfile = (version: string): NodeProfile => ({
  role: 'host',
  name: 'Mason Host',
  short: 'Host',
  version,
  signIn: (from) => `/auth/login?return=${encodeURIComponent(from)}`,
  signedOut: '/auth/login?signed_out=1',
  clusterChips: false,
  secrets: false,
  admin: false,
})

/**
 * A worker's own page: no sign-in of its own (a 401 loads the same address
 * again, which the worker sends to sign in through a device ticket), and
 * no admin, nav or routes but its page.
 */
export const workerProfile = (version: string): NodeProfile => ({
  role: 'worker',
  name: 'Mason Worker',
  short: 'Worker',
  version,
  signIn: (from) => from,
  signedOut: '/',
  clusterChips: false,
  secrets: false,
  admin: false,
})

/** Either node answer `GET /api/v2/node` gives: a master's or host's, or a worker's. */
export type AnyNodeInfo = NodeInfo | WorkerNodeInfo

export const asAnyNodeInfo = asEither(asNodeInfo, asWorkerNodeInfo)

/** The profile of the node `GET /api/v2/node` describes. */
export const profileFor = (node: AnyNodeInfo): NodeProfile =>
  node.role === 'master'
    ? masterProfile(node.version)
    : node.role === 'worker'
      ? workerProfile(node.version)
      : hostProfile(node.version)

export const ProfileContext = createContext<NodeProfile>(masterProfile(''))

/** The node the app runs on. */
export const useProfile = (): NodeProfile => useContext(ProfileContext)
