// The last step of `npm run build`: writes the package's version into the
// built dist/*/version.js, which cannot read package.json in both formats.
// npmPack (src/release/npmPack.ts) names the version it packs; without one
// it is package.json's.

import { readFileSync, writeFileSync } from 'node:fs'

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')
const version =
  process.env.MASON_PACKAGE_VERSION ?? JSON.parse(read('package.json')).version
for (const format of ['cjs', 'esm']) {
  const file = `dist/${format}/version.js`
  const built = read(file)
  const stamped = built.replace("'0.0.0-unbuilt'", JSON.stringify(version))
  if (stamped === built) throw new Error(`${file} names no version to replace`)
  writeFileSync(new URL(file, import.meta.url), stamped)
}
