// The daemons and hubs a test starts sweep browsers' code-sign copies (macOS)
// under MAESTRO_D_CODE_SIGN_CLONE_ROOT. Importing this file points it at a path
// that does not exist, so no test removes the copies of this Mac's browsers.

import * as os from 'node:os'
import * as path from 'node:path'

process.env.MAESTRO_D_CODE_SIGN_CLONE_ROOT = path.join(
  os.tmpdir(),
  `no-code-sign-clones-${process.pid}`,
)
