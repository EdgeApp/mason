// A project's secrets: docs/api.md section 6.

/** One variant of a secret, never its contents. */
export interface SecretVariant {
  id: number
  name: string
  kind: 'value' | 'file'
  /** Empty: every config (the default variant). */
  configs: string[]
  /** Values always; files when they are UTF-8 with no NUL. */
  text: boolean
  /** False only in script projects: a value added unmasked. */
  masked: boolean
  /** Script projects: the variable that holds an injected file's path. */
  pathEnv?: string
  /** Script projects: where a migrated file is injected. */
  destination?: string
  bytes: number
  updatedAt: number
}

/** A variant's contents: a value, a text file's text, or a binary file in base64. */
export type Secret = { value: string } | { text: string } | { contents: string }
