// The daemons and hubs these scripts start sweep browsers' code-sign copies
// (macOS) under MAESTRO_D_CODE_SIGN_CLONE_ROOT. Importing this file points it
// at a path that does not exist, unless the caller set one, so no run removes
// the copies of this Mac's browsers or spends its measurements deleting them.
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT ||= path.join(
  tmpdir(),
  `no-code-sign-clones-${process.pid}`,
)
