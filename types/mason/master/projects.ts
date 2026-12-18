// Projects: docs/api.md section 5.

import type { NodeSelector, Platform } from '@edge.app/mason-types'
import type { SecretVariant } from './secrets.js'

/** An app ID a project owns. */
export interface ProjectApp {
  id: number
  bundleId: string
  name: string
  platforms: Platform[]
  /** Apple signing: the team and every bundle ID the app signs. */
  apple?: { team: string; bundleIds: string[] }
}

/** An exact branch name or glob, and how matching branches build. */
export interface BranchRule {
  pattern: string
  mode: 'automatic' | 'request'
}

/** One repository: its app IDs, branch rules, secrets and settings. */
export interface Project {
  id: number
  slug: string
  name: string
  repository: string
  format: 'pipeline' | 'script'
  entrypoint?: string
  timeoutSeconds: number
  enabled: boolean
  position: number
  defaultBranch: string
  /** For `script` projects: the checkout directory, platforms and where the build stage runs. */
  script: { workspace?: string; platforms?: Platform[]; on?: NodeSelector }
  webhookSecret: { set: boolean }
  apps: ProjectApp[]
  rules: BranchRule[]
  /** Names, kinds and configs, never contents. */
  secrets: SecretVariant[]
  /** Other repositories its stages may fetch. */
  repositories: string[]
  /** Whether its stages may push tags. */
  tagPushes: boolean
  /** Signing stages run only on nodes with this label, when set. */
  signingLabel?: string
}
