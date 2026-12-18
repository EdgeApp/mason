// Published builds: docs/api.md section 14.

import type { Platform } from '@edge.app/mason-types'

/** `GET /api/v2/builds`'s query; every field is optional. */
export interface BuildQuery {
  /** A project slug. */
  project?: string
  /** An app ID. */
  app?: string
  /** A branch, exactly. */
  branch?: string
  platform?: Platform
  /** A variant name; `''` is the default variant, the file published with none. */
  variant?: string
  /** A run's id: the builds that run published. */
  run?: string
  /** Only the newest build of each app, branch, platform and variant. */
  latest?: boolean
  /** 1 to 500, 50 when absent. */
  limit?: number
}

/** A published build. */
export interface Build {
  id: number
  /** The app ID. */
  app: string
  appName: string
  /** Null for an app no project owns. */
  project: string | null
  branch: string
  platform: Platform
  /** `''` for the default variant. */
  variant: string
  version: string
  buildNumber: string
  commit: string
  bundleId: string
  format: string
  size: number
  /** The file's SHA-256, in hex. */
  digest: string
  publishedAt: number
  expiresAt: number
  /** The run that published it; null for none. */
  run: string | null
  /** The path its file downloads from. */
  download: string
}
