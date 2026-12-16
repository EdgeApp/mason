import {
  asBoolean,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
} from 'cleaners'

/** `GET|PUT /api/v2/settings/backup`, master only: the `backup` setting and the backup status. */
export const BACKUP_SETTING_PATH = '/api/v2/settings/backup'
/** `POST /api/v2/settings/backup/confirm`: an administrator stored the backup key. */
export const BACKUP_CONFIRM_PATH = '/api/v2/settings/backup/confirm'

/** What pushed a backup, or pushes the next one. */
export type BackupAuth = 'deployKey' | 'github'

/** The backup status, as `GET /api/v2/backups` also answers it. */
export interface BackupStatusView {
  configured: boolean
  /** Whether the latest backup pushed, or found nothing changed since the last push. */
  backedUp: boolean
  /** The last push. */
  lastSuccess?: {
    at: number
    commit: string
    kind: string
    auth?: BackupAuth
  }
  /** The newest backup that found nothing changed, and the head it saw; only when newer than `lastSuccess`. */
  lastUnchanged?: { at: number; commit: string }
  /** When the next scheduled backup runs, while one is scheduled. */
  nextAt?: number
  lastFailure?: { at: number; error: string }
}

/** Seconds after the previous backup that any change backs up, while the setting's `debounceSeconds` is unset. */
export const DEBOUNCE_SECONDS = 1800

/** How often the master checks for changes no edit scheduled (runs, builds) and backs them up on the debounce. */
export const BACKUP_TICK_SECONDS = 1800

/** What `GET|PUT /api/v2/settings/backup` answers: the setting, its status and, for an administrator, the key. */
export interface BackupSettingView extends BackupStatusView {
  /** Unset until backups are configured. */
  repository?: string
  branch?: string
  auth?: BackupAuth
  /** The deploy key's public half, to add to the repository with write access. */
  deployKey?: string
  /** An administrator, once backups are configured: the key that opens the snapshots. */
  backupKey?: string
  /** An administrator with an account: whether they confirmed they stored the key. */
  keyConfirmed?: boolean
  /** Seconds after the previous backup that a change backs up; `DEBOUNCE_SECONDS` while unset. */
  debounceSeconds?: number
}

/** The body of `PUT /api/v2/settings/backup`. */
export interface BackupSettingChange {
  repository: string
  branch: string
  auth?: BackupAuth
  /** Seconds after the previous backup that a change backs up (10 to 3600, default `DEBOUNCE_SECONDS`); left out, it stays. */
  debounceSeconds?: number
}

/** What `POST …/confirm` answers. */
export interface BackupConfirm {
  keyConfirmed: boolean
}

export const asBackupAuth = asValue('deployKey', 'github')

export const asBackupSettingView = asObject<BackupSettingView>({
  configured: asBoolean,
  backedUp: asBoolean,
  lastSuccess: asOptional(
    asObject({
      at: asNumber,
      commit: asString,
      kind: asString,
      auth: asOptional(asBackupAuth),
    }),
  ),
  lastUnchanged: asOptional(asObject({ at: asNumber, commit: asString })),
  nextAt: asOptional(asNumber),
  lastFailure: asOptional(asObject({ at: asNumber, error: asString })),
  repository: asOptional(asString),
  branch: asOptional(asString),
  auth: asOptional(asBackupAuth),
  deployKey: asOptional(asString),
  backupKey: asOptional(asString),
  keyConfirmed: asOptional(asBoolean),
  debounceSeconds: asOptional(asNumber),
})

export const asBackupConfirm = asObject<BackupConfirm>({
  keyConfirmed: asBoolean,
})
