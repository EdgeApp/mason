// The migration guide's JavaScript, checked against this client: every
// name its examples import from @edge.app/mason-cli is an export, every
// method they call exists, and every maestro-d name its section 6 maps to a
// Mason name is one maestro-d's client exports.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import * as client from '../dist/esm/index.js'

const guideFile = new URL(
  '../../../docs/migrating-to-mason.md',
  import.meta.url,
)
const maestroDIndex = new URL(
  '../../../engine/npm/maestro-d/src/index.ts',
  import.meta.url,
)

/** The bodies of md's fences of one language. */
function fences(md, lang) {
  const out = []
  let inFence = false
  let body = null
  for (const line of md.split('\n')) {
    const fence = /^\s*```(\S*)/.exec(line)
    if (fence != null && !inFence) {
      inFence = true
      body = fence[1] === lang ? [] : null
    } else if (fence != null) {
      if (body != null) out.push(body.join('\n'))
      inFence = false
    } else if (body != null && inFence) {
      body.push(line)
    }
  }
  return out
}

/** The problems with md's js examples against the client's exports. */
function checkExamples(md, exports = client) {
  const errors = []
  const blocks = fences(md, 'js')
  if (blocks.length === 0) errors.push('the guide has no js example')
  const { Mason, MasonDevice } = exports
  for (const code of blocks) {
    for (const [, names] of code.matchAll(
      /import\s*\{([^}]*)\}\s*from\s*'@edge\.app\/mason-cli'/g,
    )) {
      for (const name of names
        .split(',')
        .map((n) => n.trim().split(/\s+/)[0])) {
        if (name !== '' && !(name in exports)) {
          errors.push(`@edge.app/mason-cli has no export ${name}`)
        }
      }
    }
    for (const [, name] of code.matchAll(/\bMason\.(\w+)\(/g)) {
      if (typeof Mason[name] !== 'function') {
        errors.push(`Mason.${name} is not a function`)
      }
    }
    for (const [, variable, name] of code.matchAll(/await\s+(\w+)\.(\w+)\(/g)) {
      if (variable === 'Mason') continue
      if (!(name in Mason.prototype) && !(name in MasonDevice.prototype)) {
        errors.push(`${variable}.${name} is not a Mason or MasonDevice method`)
      }
    }
  }
  return errors
}

/**
 * The lines outside fences of the section whose heading, after its number,
 * is title. A `#` line inside a fence is code, not a heading.
 */
function section(md, title) {
  const out = []
  let level = 0
  let inFence = false
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const heading = /^(#{1,6})\s+(?:\d+\.\s*)?(.*?)\s*$/.exec(line)
    if (heading != null && level > 0 && heading[1].length <= level) break
    if (heading != null && level === 0 && heading[2] === title) {
      level = heading[1].length
      continue
    }
    if (level > 0) out.push(line)
  }
  return out.join('\n')
}

/** The names in source's `export { … }` lists (not `export type`). */
function exportLists(source) {
  const names = new Set()
  for (const [, list] of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const name of list.split(',')) {
      const n = name.trim().split(/\s+/).pop()
      if (n !== '') names.add(n)
    }
  }
  return names
}

/** The problems with the `A` → `B` pairs of md's JavaScript client section. */
function checkNameMap(md, maestroD, exports = client) {
  const errors = []
  const pairs = [
    ...section(md, 'The JavaScript client').matchAll(
      /`([A-Za-z_$][\w$]*)`\s*→\s*`([A-Za-z_$][\w$]*)`/g,
    ),
  ]
  for (const [, from, to] of pairs) {
    if (!maestroD.has(from)) errors.push(`maestro-d exports no ${from}`)
    if (!(to in exports)) errors.push(`@edge.app/mason-cli has no export ${to}`)
  }
  return { errors, pairs: pairs.length }
}

const guide = fs.readFileSync(guideFile, 'utf8')
const maestroD = exportLists(fs.readFileSync(maestroDIndex, 'utf8'))

test('the guide’s JavaScript example uses only what the client has', () => {
  assert.deepEqual(checkExamples(guide), [])
  const code = fences(guide, 'js').join('\n')
  for (const name of [
    'connect',
    'attach',
    'launchApp',
    'tapOn',
    'screenshot',
    'detach',
    'shutdown',
  ]) {
    assert.match(code, new RegExp(`\\.${name}\\(`), name)
  }
})

test('a wrong name or method in an example fails', () => {
  const js = (code) => '```js\n' + code + '\n```\n'
  assert.deepEqual(
    checkExamples(js("import { MaestroD } from '@edge.app/mason-cli'")),
    ['@edge.app/mason-cli has no export MaestroD'],
  )
  assert.deepEqual(checkExamples(js('Mason.frobnicate()')), [
    'Mason.frobnicate is not a function',
  ])
  assert.deepEqual(checkExamples(js('await device.frobnicate()')), [
    'device.frobnicate is not a Mason or MasonDevice method',
  ])
  assert.deepEqual(checkExamples(js("await Mason.connect({ name: 'x' })")), [])
  assert.deepEqual(checkExamples(js('await Mason.frobnicate()')), [
    'Mason.frobnicate is not a function',
  ])
  assert.deepEqual(checkExamples(js('const x = 1')), [])
  assert.deepEqual(
    checkExamples(
      js('const x = 1') + '```sh\nawait device.frobnicate()\n```\n',
    ),
    [],
  )
  assert.deepEqual(checkExamples('# No example\n'), [
    'the guide has no js example',
  ])
})

test('the guide’s name map pairs maestro-d’s exports with the client’s', () => {
  const { errors, pairs } = checkNameMap(guide, maestroD)
  assert.deepEqual(errors, [])
  assert.ok(pairs >= 3, `${pairs} pairs`)
  for (const name of ['MaestroDevice', 'MaestroError', 'isMaestroError']) {
    assert.ok(maestroD.has(name), name)
  }
})

test('a wrong name in the name map fails, outside the section it is not read, past a fenced # line', () => {
  const doc = (body) =>
    `# Guide\n\n## 6. The JavaScript client\n\n${body}\n\n## 7. REST\n\n- \`MAESTRO_D\` → \`MASON_DAEMON\`\n`
  assert.deepEqual(
    checkNameMap(doc('- `MaestroDDevice` → `MasonDevice`'), maestroD).errors,
    ['maestro-d exports no MaestroDDevice'],
  )
  assert.deepEqual(
    checkNameMap(doc('- `MaestroDevice` → `MasonFrobnicator`'), maestroD)
      .errors,
    ['@edge.app/mason-cli has no export MasonFrobnicator'],
  )
  assert.deepEqual(
    checkNameMap(doc('- `MaestroDevice` → `MasonDevice`'), maestroD),
    { errors: [], pairs: 1 },
  )
  assert.deepEqual(
    checkNameMap(
      doc(
        '- `MaestroDevice` → `MasonDevice`\n\n```sh\n# a comment, not a heading\nmason devices\n```\n\n- `MaestroDDevice` → `MasonDevice`',
      ),
      maestroD,
    ),
    { errors: ['maestro-d exports no MaestroDDevice'], pairs: 2 },
  )
})
