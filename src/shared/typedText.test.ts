import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'mocha'
import {
  rowWithoutTypedText,
  TYPED_FIELDS,
  typedKeyForms,
  withoutTypedText,
} from './typedText.js'

/** The cases the engine's tests read too. */
const cases = JSON.parse(
  readFileSync('engine/pkg/audit/testdata/typed-text.json', 'utf8'),
) as {
  fields: Record<string, { field: string; key: boolean }>
  records: Array<{
    name: string
    kind: string
    command: string
    before: Record<string, unknown>
    after: Record<string, unknown>
  }>
  keys: Array<{ key: string; typed: boolean; forms: string[] }>
  errors: Array<{
    name: string
    command: string
    args: Record<string, unknown>
    error: string
    after: string
  }>
}

interface TestRecord {
  id: string
  kind: string
  name: string
  argsRedacted: unknown
  result: string
  error?: unknown
  durationMs: number
}

const record = (
  name: string,
  argsRedacted: unknown,
  error?: unknown,
  kind = 'step',
): TestRecord => ({
  id: 'spool:1',
  kind,
  name,
  argsRedacted,
  result: error == null ? 'ok' : 'failed',
  ...(error == null ? {} : { error }),
  durationMs: 3,
})

/** The error that is left of `error` in a record, which a second pass must not change. */
const errorOf = (
  name: string,
  args: unknown,
  error: string,
  kind?: string,
): unknown => {
  const kept = withoutTypedText(record(name, args, error, kind))
  assert.equal(withoutTypedText(kept), kept, `${name}: ${error}, twice`)
  return kept.error
}

describe('Typed text in device-command records', () => {
  it('U8 the table is the engine’s', () => {
    assert.deepEqual(
      Object.fromEntries(
        [...TYPED_FIELDS].map(([command, { name, key }]) => [
          command,
          { field: name, key },
        ]),
      ),
      cases.fields,
    )
  })

  it('U8 each record of the shared cases has its typed text as its length, and only that', () => {
    assert(cases.records.length > 0)
    for (const { name, kind, command, before, after } of cases.records) {
      const given = record(command, before, undefined, kind)
      const copy = structuredClone(given)
      const kept = withoutTypedText(given)
      assert.deepEqual(kept, { ...given, argsRedacted: after }, name)
      assert.deepEqual(given, copy, `${name}: the record given is not edited`)
      // Nothing to change, now or the second time: the same object.
      if (JSON.stringify(before) === JSON.stringify(after))
        assert.equal(kept, given, name)
      assert.equal(withoutTypedText(kept), kept, `${name}, twice`)
      // The fields keep their order.
      assert.deepEqual(Object.keys(kept), Object.keys(given))
    }
  })

  it('U8 a key that types a character is typed text in each form a driver echoes; any other is kept', () => {
    assert(cases.keys.length > 0)
    for (const { key, typed, forms } of cases.keys) {
      assert.deepEqual(typedKeyForms(key), forms, key)
      for (const command of ['pressKey', 'keyDown', 'keyUp'])
        assert.deepEqual(
          withoutTypedText(record(command, { key })).argsRedacted,
          { key: typed ? { redacted: [...key].length } : key },
          `${command} ${key}`,
        )
    }
    assert.deepEqual(typedKeyForms(''), [])
    assert.deepEqual(typedKeyForms(' \u3000 '), [])
    // A key as long as a record can hold is read once, not once for each part.
    const long = 'shift+'.repeat(80_000)
    assert.deepEqual(typedKeyForms(`${long}a`), [`${long}a`, 'a'])
    assert.deepEqual(typedKeyForms(`${long}enter`), [])
    const odd = record('pressKey', { key: 7 })
    assert.equal(withoutTypedText(odd), odd)
  })

  it('U8 each error of the shared cases holds no typed text', () => {
    assert(cases.errors.length > 0)
    for (const { name, command, args, error, after } of cases.errors)
      assert.equal(errorOf(command, args, error), after, name)
  })

  it('U8 a text is looked for as Go quotes it, control and unprintable characters included', () => {
    assert.equal(
      errorOf(
        'inputText',
        { text: '\x07\b\f\n\r\v\x01\\é\u200b\u{e0001}' },
        'type "\\a\\b\\f\\n\\r\\v\\x01\\\\é\\u200b\\U000e0001" failed',
      ),
      'type "<redacted, 11 chars>" failed',
    )
  })

  it('U8 a piece of text an older driver quoted is its placeholder, also where the error was cut', () => {
    const typed = { text: 'пароль123' }
    for (const [error, after] of [
      [
        'put "пароль" on the clipboard to paste it: clipboard busy',
        'put <redacted, 6 chars> on the clipboard to paste it: clipboard busy',
      ],
      ['paste "пароль": no paste', 'paste <redacted, 6 chars>: no paste'],
      // A Go escape is one character.
      [
        'paste "a\\"b\\\\c\\u200b\\x01\\n": no paste',
        'paste <redacted, 8 chars>: no paste',
      ],
      // Cut within the piece, within an escape, at its quote and behind it.
      ['paste "паро', 'paste <redacted, 4 chars>'],
      ['paste "пар\\', 'paste <redacted, 4 chars>'],
      ['paste "пар\\u20', 'paste <redacted, 4 chars>'],
      ['paste "пароль"', 'paste <redacted, 6 chars>'],
      ['put "пароль"', 'put <redacted, 6 chars>'],
      ['put "пароль" on the clip', 'put <redacted, 6 chars> on the clip'],
      // The engine had taken a piece out that was the whole text.
      [
        'paste "<redacted, 6 chars>": no paste',
        'paste "<redacted, 6 chars>": no paste',
      ],
      // Not these messages.
      ['paste "здесь" failed', 'paste "здесь" failed'],
      ['toothpaste "здесь": no', 'toothpaste "здесь": no'],
    ] as const)
      assert.equal(errorOf('inputText', typed, error), after, error)
    for (const [error, after] of [
      [
        "Screen Sharing cannot type '😀' (U+1F600): only characters up to U+FFFF reach the Mac; nothing was typed",
        'Screen Sharing cannot type <redacted, 1 chars>: only characters up to U+FFFF reach the Mac; nothing was typed',
      ],
      [
        "Screen Sharing cannot type '\\U000e0001' (U+E0001): only",
        'Screen Sharing cannot type <redacted, 1 chars>: only',
      ],
      ...["'😀' (U+1F", "'😀' (U+", "'😀' (", "'😀'", "'😀"].map(
        (cut) =>
          [
            `Screen Sharing cannot type ${cut}`,
            'Screen Sharing cannot type <redacted, 1 chars>',
          ] as const,
      ),
    ] as const)
      assert.equal(errorOf('inputText', { text: 'hi 😀!' }, error), after)
  })

  it('U8 a record that passes a typing step’s error on loses the quoted piece, one of a step that types nothing does not', () => {
    const errors = [
      [
        'put "пароль" on the clipboard to paste it: busy',
        'put <redacted, 6 chars> on the clipboard to paste it: busy',
      ],
      [
        'step 2: paste "пароль": no paste',
        'step 2: paste <redacted, 6 chars>: no paste',
      ],
      [
        "Screen Sharing cannot type '😀' (U+1F600): only",
        'Screen Sharing cannot type <redacted, 1 chars>: only',
      ],
    ] as const
    for (const [error, after] of errors) {
      for (const name of ['pasteText', 'runFlow', 'repeat', 'retry'])
        assert.equal(errorOf(name, {}, error), after, name)
      assert.equal(errorOf('Sign in', {}, error, 'flow'), after)
      const tap = record('tapOn', { text: 'Paste' }, error)
      assert.equal(withoutTypedText(tap), tap)
      const lease = record('runFlow', {}, error, 'lease')
      assert.equal(withoutTypedText(lease), lease)
    }
    // Any other error of theirs, and the env of an older engine's flow, stay.
    const flow = record(
      'Sign in',
      { env: { WHO: 'grace' } },
      "Type '1' failed",
      'flow',
    )
    assert.equal(withoutTypedText(flow), flow)
  })

  it('U8 what an older engine’s record cannot tell stays in its error: a short text and a key typed through a variable', () => {
    for (const [name, args, error, length] of [
      ['inputText', { text: '${QTY}' }, "Type '1' failed", 6],
      ['pressKey', { key: '${K}' }, 'unknown key: x', undefined],
    ] as const) {
      const given = record(name, args, error)
      const kept = withoutTypedText(given)
      assert.equal(kept.error, error)
      if (length == null) assert.equal(kept, given)
      else assert.deepEqual(kept.argsRedacted, { text: { redacted: length } })
    }
  })

  it('U8 a text an older engine cut counts as the original, and a near miss as it stands', () => {
    const text = 'a'.repeat(4096)
    for (const [given, length] of [
      [`${text}…(+904 chars)`, 5000],
      [`${'😀'.repeat(4096)}…(+1 chars)`, 4097],
      [`${text.slice(1)}…(+904 chars)`, 4095 + 13],
      [`${text}…(+904 chars).`, 4096 + 14],
      [`${text}…(+ chars)`, 4096 + 10],
      [`${text}…(+0 chars)`, 4096 + 11],
      [`${text}…(+${'9'.repeat(400)} chars)`, 4096 + 410],
    ] as const)
      assert.deepEqual(
        withoutTypedText(record('inputText', { text: given })).argsRedacted,
        { text: { redacted: length } },
      )
  })

  it('U8 a typed field that is no string is its length as JSON, as the engine counts it', () => {
    for (const [text, length] of [
      ['', 0],
      [null, 0],
      [1234, 4],
      [{ redacted: 'no number' }, 24],
      [{ redacted: 1, more: 2 }, 23],
    ] as const)
      assert.deepEqual(
        withoutTypedText(record('setClipboard', { text })).argsRedacted,
        { text: { redacted: length } },
      )
  })

  it('U8 an error that grows is kept to 1,000 characters', () => {
    const kept = withoutTypedText(
      record('inputText', { text: '1' }, '1 '.repeat(500)),
    )
    assert.equal(kept.error, '<redacted, 1 chars> '.repeat(50))
  })

  it('U8 the same record comes back when it holds none, whatever its shape', () => {
    for (const given of [
      record('tapOn', { text: 'Sign in' }, 'Element not found: Sign in'),
      record('inputText', { id: 'field' }),
      record('inputText', { text: { redacted: 3 } }, "Type '1' failed"),
      record('inputText', 'no object'),
      record('inputText', null),
      record('inputText', ['text']),
      record('constructor', { text: 'kept' }),
      record('runFlow', {}, 42),
      record('runFlow', {}),
      {},
      { kind: 'step', name: 7, argsRedacted: { text: 'kept' } },
    ])
      assert.equal(withoutTypedText(given), given)
    // An error that is no string stays.
    assert.equal(
      withoutTypedText(record('inputText', { text: 'abcd' }, 42)).error,
      42,
    )
  })

  it('U8 an outbox row is rewritten only when its record is', () => {
    const row = (
      data: string,
      stream = 'device_command',
    ): {
      seq: number
      stream: string
      id: string
      at: number
      data: string
    } => ({
      seq: 4,
      stream,
      id: 'spool:1',
      at: 9,
      data,
    })
    const typed = record('inputText', { text: 'made-up' })
    const given = row(JSON.stringify(typed))
    assert.deepEqual(rowWithoutTypedText(given), {
      ...given,
      data: JSON.stringify({
        ...typed,
        argsRedacted: { text: { redacted: 7 } },
      }),
    })
    for (const same of [
      // Its bytes stay as they were.
      row(' { "kind": "step", "name": "tapOn", "argsRedacted": {} } '),
      row(JSON.stringify(typed), 'system'),
      row(JSON.stringify(typed), 'ssh_session'),
      row('{"kind":'),
      row('null'),
      row('7'),
      row('[]'),
    ])
      assert.equal(rowWithoutTypedText(same), same)
  })

  it('U8 every parameter of a command that could be typed text is placed', () => {
    /** Commands whose `text` names an element. */
    const selectors = [
      'assertNotVisible',
      'assertVisible',
      'copyTextFrom',
      'doubleTapOn',
      'holdOn',
      'hoverOn',
      'longPressOn',
      'tapOn',
      'uploadFile',
    ].map((command) => `${command}.text`)
    const typesNothing = [
      ...selectors,
      // The names of the settings to reset.
      'resetDeviceEmulation.keys',
    ]
    const found: string[] = []
    let command = ''
    for (const line of readFileSync(
      'types/mason/testing/commands.ts',
      'utf8',
    ).split('\n')) {
      const params = /^export interface (\w+)Params\b/.exec(line)
      if (params != null)
        command = params[1]!.charAt(0).toLowerCase() + params[1]!.slice(1)
      const field = /^ {2}(text|promptText|keys?|value|content)\??:/.exec(line)
      if (field != null) found.push(`${command}.${field[1]!}`)
    }
    assert.deepEqual(
      found.sort(),
      [
        ...typesNothing,
        ...[...TYPED_FIELDS].map(([name, field]) => `${name}.${field.name}`),
      ].sort(),
    )
  })
})
