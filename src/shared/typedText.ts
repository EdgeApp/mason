// What a device-command record keeps of the text a step types: its length, as
// `{redacted: <characters>}`, the form secret-named values have. The engine
// makes its records so (engine/pkg/audit/typed.go); masond brings the records
// of older engines and nodes to the same form as it passes them on. Both sides
// are tested against engine/pkg/audit/testdata/typed-text.json.

/** A command's argument that holds typed text. */
interface TypedField {
  name: string
  /** A key's name, which is typed text only when it types one character. */
  key: boolean
}

/** The typed field of each command that has one. Every other command's arguments are kept. */
export const TYPED_FIELDS: ReadonlyMap<string, TypedField> = new Map([
  ['inputText', { name: 'text', key: false }],
  ['setClipboard', { name: 'text', key: false }],
  ['answerJavascriptDialog', { name: 'promptText', key: false }],
  ['pressKey', { name: 'key', key: true }],
  ['keyDown', { name: 'key', key: true }],
  ['keyUp', { name: 'key', key: true }],
])

/**
 * Commands with no typed field whose error can be that of a step that typed:
 * pasteText types the copied text, the others pass a failed step's error on.
 */
const PASS_ERRORS_ON: ReadonlySet<string> = new Set([
  'pasteText',
  'runFlow',
  'repeat',
  'retry',
])

/** The longest string an older engine kept whole in a record's args. */
const MAX_STRING_CHARS = 4096
/** The most characters of a record's error. */
const MAX_ERROR_CHARS = 1000
/** A shorter text is taken out of an error only where it stands alone. */
const MIN_SCRUB_CHARS = 4

const characters = (text: string): number => [...text].length

const placeholder = (count: number): string => `<redacted, ${count} chars>`

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)

/** How an older engine cut a longer string: its first 4,096 characters, and how many it left out. */
const CUT = new RegExp(
  `^[\\s\\S]{${MAX_STRING_CHARS}}…\\(\\+([1-9][0-9]{0,14}) chars\\)$`,
  'u',
)

/** A typed text's length in characters: the original's, for one an older engine cut. */
function typedLength(text: string): number {
  const cut = CUT.exec(text)
  return cut == null ? characters(text) : MAX_STRING_CHARS + Number(cut[1])
}

/**
 * The forms a driver echoes of a key that types a character (`a`, `shift+a`,
 * `shift++`): the whole value, its character alone, and both in lower case.
 * None for a named key (`enter`) or a shortcut (`cmd+a`). The modifier is read
 * as the drivers read it: in any case, with spaces around it. A record can
 * hold a key of any length, so each part is read once.
 */
export function typedKeyForms(key: string): string[] {
  let character = key
  if (!CHARACTER.test(key)) {
    character = trim(key)
    while (character !== '' && !CHARACTER.test(character)) {
      const plus = character.indexOf('+')
      if (plus < 0 || !/^shift$/iu.test(trim(character.slice(0, plus))))
        return []
      const rest = character.slice(plus + 1)
      character = CHARACTER.test(rest) ? rest : trim(rest)
    }
  }
  if (character === '') return []
  return [
    ...new Set([key, character, key.toLowerCase(), character.toLowerCase()]),
  ]
}

/** One character. */
const CHARACTER = /^[\s\S]$/u
const SPACE = /^\p{White_Space}$/u

/** `text` without the white space around it, as Go's `strings.TrimSpace` takes it off. */
function trim(text: string): string {
  let from = 0
  let to = text.length
  while (from < to && SPACE.test(text.charAt(from))) from++
  while (to > from && SPACE.test(text.charAt(to - 1))) to--
  return text.slice(from, to)
}

/** What a command's typed field holds: its length, and the texts to take out of its error. */
interface Typed {
  length: number
  texts: string[]
}

/** The typed text `args` still hold, or undefined: none, already its length, or a key that types no character. */
function typedIn(
  field: TypedField,
  args: Record<string, unknown>,
): Typed | undefined {
  const value = args[field.name]
  if (value === undefined) return undefined
  if (field.key) {
    const texts = typeof value === 'string' ? typedKeyForms(value) : []
    return texts.length === 0
      ? undefined
      : { length: characters(value as string), texts }
  }
  if (
    isObject(value) &&
    typeof value.redacted === 'number' &&
    Object.keys(value).length === 1
  )
    return undefined
  const text =
    typeof value === 'string'
      ? value
      : value === null
        ? ''
        : JSON.stringify(value)
  return { length: typedLength(text), texts: [text] }
}

/** The characters of a Go-quoted string, an escape (also one cut short) or a placeholder's count as it says. */
const QUOTED_CHARACTER =
  /<redacted, ([0-9]+) chars>|\\(?:x[0-9a-f]{0,2}|u[0-9a-f]{0,4}|U[0-9a-f]{0,8}|[\s\S])?|[\s\S]/gu

/** Looks ahead for `text`, or for as much of it as an error cut there has. Its characters need no escape in a pattern. */
const followedBy = (text: string): string =>
  `(?=${text}|${[...text].reduceRight((rest, next) => `(?:${next}${rest})?`, '')}$)`

/**
 * A message of an older driver up to the piece it quotes (1), and the piece
 * (2), which ends at its quote when `after` matches behind it, or at the end of
 * an error whose length limit cut it there.
 */
const quotedPiece = (before: string, quote: string, after: string): RegExp =>
  new RegExp(
    `(${before})${quote}((?:[^${quote}\\\\]|\\\\[\\s\\S])*(?:\\\\$)?)(?:$|${quote}${after})`,
    'gu',
  )

/** The messages in which an older driver quoted the piece of the text it was at. */
const QUOTED_PIECES = [
  quotedPiece('\\bput ', '"', followedBy(' on the clipboard to paste it')),
  quotedPiece('\\bpaste ', '"', followedBy(': ')),
  // The character's code point, in brackets after it, goes too.
  quotedPiece(
    'Screen Sharing cannot type ',
    "'",
    '(?: \\(U\\+[0-9A-F]+\\)|(?: (?:\\((?:U(?:\\+[0-9A-F]*)?)?)?)?$)',
  ),
]

/** `error` with each piece of text an older driver quoted as its placeholder. */
function withoutQuotedPieces(error: string): string {
  let out = error
  for (const pattern of QUOTED_PIECES)
    out = out.replace(pattern, (match, before: string, piece: string) => {
      let count = 0
      for (const [, held] of piece.matchAll(QUOTED_CHARACTER))
        count += held == null ? 1 : Number(held)
      // The engine had taken the whole piece out.
      return piece === placeholder(count) ? match : before + placeholder(count)
    })
  return out
}

/** Go's escapes of control characters in a quoted string, besides `\xNN`. */
const GO_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\x07', '\\a'],
  ['\b', '\\b'],
  ['\f', '\\f'],
  ['\n', '\\n'],
  ['\r', '\\r'],
  ['\t', '\\t'],
  ['\v', '\\v'],
  ['"', '\\"'],
  ['\\', '\\\\'],
])

/** `text` as it stands inside a string Go quoted (`%q`). */
function goQuoted(text: string): string {
  return text.replace(/["\\]|[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, (character) => {
    const escape = GO_ESCAPES.get(character)
    if (escape != null) return escape
    const code = character.codePointAt(0)!
    const hex = code.toString(16)
    if (code < 0x80) return `\\x${hex.padStart(2, '0')}`
    return code < 0x10000
      ? `\\u${hex.padStart(4, '0')}`
      : `\\U${hex.padStart(8, '0')}`
  })
}

const QUOTE = '"\'`“”‘’'
const STARTS_ALONE = new RegExp(`^[\\p{White_Space}${QUOTE}(\\[{<]?$`, 'u')
const ENDS_ALONE = new RegExp(`^[\\p{White_Space}${QUOTE})\\]}>,;:.]?$`, 'u')

/** Whether `text[from:to]` is a word of its own in `text`; white space is one only between quotes. */
function standsAlone(text: string, from: number, to: number): boolean {
  const before = text.charAt(from - 1)
  const after = text.charAt(to)
  if (trim(text.slice(from, to)) === '')
    return (
      before !== '' &&
      after !== '' &&
      QUOTE.includes(before) &&
      QUOTE.includes(after)
    )
  return STARTS_ALONE.test(before) && ENDS_ALONE.test(after)
}

/**
 * `error` with `texts` as their placeholders, each also as Go quotes it, the
 * longest first and in one pass: a text of four or more characters wherever it
 * is, a shorter one where it stands alone. A placeholder already in `error` is
 * left whole.
 */
function withoutTexts(error: string, texts: string[]): string {
  const forms = texts
    .flatMap((text) => {
      const count = characters(text)
      const rule = { with: placeholder(count), alone: count < MIN_SCRUB_CHARS }
      return [
        { text, ...rule },
        { text: goQuoted(text), ...rule },
      ]
    })
    .filter(({ text }) => text !== '' && error.includes(text))
    .sort((a, b) => b.text.length - a.text.length)
  if (forms.length === 0) return error
  let out = ''
  let start = 0
  for (const [i, part] of error.split(/(<redacted, [0-9]+ chars>)/).entries()) {
    if (i % 2 === 1) out += part
    else
      for (let at = 0; at < part.length; ) {
        const form = forms.find(
          ({ text, alone }) =>
            part.startsWith(text, at) &&
            (!alone ||
              standsAlone(error, start + at, start + at + text.length)),
        )
        out += form?.with ?? part.charAt(at)
        at += form?.text.length ?? 1
      }
    start += part.length
  }
  return out
}

/**
 * A device-command record with the text its step typed as its length, and that
 * text taken out of its error; the same object when there is none, so a record
 * of this version's engine passes unchanged. What an older engine's record
 * cannot tell stays (docs/api.md, "Records of older engines and nodes").
 */
export function withoutTypedText<T extends object>(record: T): T {
  const {
    kind,
    name,
    argsRedacted: args,
    error,
  } = record as Record<string, unknown>
  // A flow's name is the caller's: it names no command.
  const command =
    (kind === 'command' || kind === 'step') && typeof name === 'string'
      ? name
      : ''
  const field = TYPED_FIELDS.get(command)
  const typed =
    field != null && isObject(args) ? typedIn(field, args) : undefined
  if (typed == null && kind !== 'flow' && !PASS_ERRORS_ON.has(command))
    return record
  let message = error
  if (typeof error === 'string') {
    message = withoutTexts(withoutQuotedPieces(error), typed?.texts ?? [])
    if (message !== error)
      message = [...(message as string)].slice(0, MAX_ERROR_CHARS).join('')
  }
  if (typed == null && message === error) return record
  return {
    ...record,
    ...(typed == null
      ? {}
      : {
          argsRedacted: {
            ...(args as Record<string, unknown>),
            [field!.name]: { redacted: typed.length },
          },
        }),
    ...(message === error ? {} : { error: message }),
  }
}

/**
 * An outbox row whose record went through `withoutTypedText`; the same row, its
 * bytes as they were, for another stream, for JSON that holds no record, and
 * when nothing changed.
 */
export function rowWithoutTypedText<T extends { stream: string; data: string }>(
  row: T,
): T {
  if (row.stream !== 'device_command') return row
  let record: unknown
  try {
    record = JSON.parse(row.data)
  } catch {
    return row
  }
  if (!isObject(record)) return row
  const kept = withoutTypedText(record)
  return kept === record ? row : { ...row, data: JSON.stringify(kept) }
}
