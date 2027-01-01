// The design's surface rules, read from the stylesheets themselves: cards,
// buttons, pills and overlays draw no outline (their border is the
// transparent edge, which Increase Contrast and forced colours draw), fields
// keep theirs, and every pill pads its sides by its corner radius. Each
// file is parsed into rule blocks, so a rule spread over lines is read whole.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'mocha'

/** The repository, from src/web/theme or lib/web/theme alike. */
const repo = fileURLToPath(new URL('../../../', import.meta.url))

interface Rule {
  file: string
  /** The enclosing at-rule's prelude, or '' at the top level. */
  media: string
  selectors: string[]
  declarations: Map<string, string>
}

/** A stylesheet's rule blocks, comments stripped and at-rules entered. */
function parseRules(css: string, file = ''): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: Rule[] = []
  const media: string[] = []
  let at = 0
  for (;;) {
    const open = text.indexOf('{', at)
    const close = text.indexOf('}', at)
    if (close === -1) break
    if (open !== -1 && open < close) {
      const prelude = text.slice(at, open).trim()
      const next = text.indexOf('{', open + 1)
      const end = text.indexOf('}', open + 1)
      if (prelude.startsWith('@') && next !== -1 && next < end) {
        // An at-rule holding rules: its prelude applies until its own brace closes.
        media.push(prelude)
        at = open + 1
        continue
      }
      const body = text.slice(open + 1, end)
      const declarations = new Map<string, string>()
      for (const part of body.split(';')) {
        const colon = part.indexOf(':')
        if (colon === -1) continue
        declarations.set(
          part.slice(0, colon).trim(),
          part
            .slice(colon + 1)
            .replace(/\s+/g, ' ')
            .trim(),
        )
      }
      rules.push({
        file,
        media: media[media.length - 1] ?? '',
        selectors: prelude.split(',').map((s) => s.replace(/\s+/g, ' ').trim()),
        declarations,
      })
      at = end + 1
    } else {
      media.pop()
      at = close + 1
    }
  }
  return rules
}

const FILES = [
  'components.css',
  'pages.css',
  'shell.css',
  'catalog.css',
  'admin.css',
  'admin-nodes.css',
  'admin-settings.css',
  'run.css',
  'test-devices.css',
]
const rules = FILES.flatMap((file) =>
  parseRules(
    readFileSync(path.join(repo, 'src', 'web', 'theme', file), 'utf8'),
    file,
  ),
)

/** The top-level rules naming this selector. */
const rulesFor = (selector: string, media = ''): Rule[] =>
  rules.filter(
    (rule) => rule.media === media && rule.selectors.includes(selector),
  )

/** A declaration on a selector, from its last top-level rule that sets it. */
const value = (selector: string, property: string): string | undefined =>
  rulesFor(selector)
    .map((rule) => rule.declarations.get(property))
    .filter((found) => found != null)
    .at(-1)

describe('Surfaces without outlines', () => {
  it('parses rule blocks across lines and inside at-rules', () => {
    const parsed = parseRules(
      '/* a */ .a,\n.b {\n  border: 0;\n  color: red\n}\n@media (x) { .c { padding: 1px; } }\n.d { margin: 0; }',
    )
    assert.deepEqual(
      parsed.map((rule) => [
        rule.media,
        rule.selectors,
        [...rule.declarations],
      ]),
      [
        [
          '',
          ['.a', '.b'],
          [
            ['border', '0'],
            ['color', 'red'],
          ],
        ],
        ['@media (x)', ['.c'], [['padding', '1px']]],
        ['', ['.d'], [['margin', '0']]],
      ],
    )
  })

  it('draws cards, buttons, pills and overlays with the transparent edge and no ring', () => {
    const outlineFree = [
      '.m-card',
      '.m-card--interactive:hover',
      '.m-well',
      '.m-glyphbox',
      '.m-chip',
      '.m-status',
      '.m-kbd',
      '.m-filter',
      '.m-seg',
      '.m-node-pill',
      '.m-errsummary',
      '.m-copy',
      '.m-banner',
      '.m-callout',
      '.m-toast',
      '.m-empty__glyph',
      '.m-alert',
      '.m-formsheet',
      '.m-menu',
      '.m-popover',
      '.m-palette',
      '.m-picker',
      '.m-largesheet',
      '.m-editor',
      '.m-actionsheet__group',
      '.m-searchcap',
      '.m-searchcap:hover',
      '.m-commit__sha',
      '.m-runchip',
      '.m-runchip:hover',
      '.m-graph',
      '.m-log',
      '.m-log__tool',
      ".m-log__tool[aria-pressed='true']",
      '.m-code',
      '.m-steps li::before',
      '.m-steps li.done::before',
      '.m-approval',
      '.m-toggletip',
      '.m-btn',
      '.m-btn--secondary',
      '.m-btn--secondary:hover',
      '.m-btn--tinted:hover',
      '.m-btn--danger',
      ".m-navitem[aria-current='page']",
      '.m-badge--neutral',
      '.m-settings__choice',
      '.m-disclosure--boxed',
      '.m-approval--waiting',
      ".m-seg__opt[aria-current='true']",
    ]
    for (const selector of outlineFree) {
      const found = rulesFor(selector)
      assert(found.length > 0, `no rule for ${selector}`)
      for (const rule of found) {
        for (const [property, set] of rule.declarations) {
          if (property === 'border' && set !== '0')
            // The always-dark log draws with the terminal's own edge.
            assert.match(
              set,
              /var\(--m-(term-)?edge\)/,
              `${selector} ${property}`,
            )
          if (property === 'border-color')
            assert.fail(`${selector} sets border-color ${set}`)
          if (property === 'box-shadow')
            assert.doesNotMatch(
              set,
              /inset 0 0 0/,
              `${selector} draws a ring: ${set}`,
            )
        }
      }
    }
    assert.match(value('.m-gnode', 'stroke')!, /var\(--m-edge\)/)
  })

  it('keeps the outline on fields, checkboxes and steppers', () => {
    for (const selector of ['.m-input', '.m-select', '.m-textarea'])
      assert.match(value(selector, 'border')!, /var\(--m-border-control\)/)
    assert.match(
      value('.m-check input', 'border')!,
      /var\(--m-border-control\)/,
    )
    assert.match(value('.m-stepper', 'border')!, /var\(--m-border-control\)/)
  })

  it('draws the outlines in forced colours', () => {
    const forced = rules.find(
      (rule) =>
        rule.media === '@media (forced-colors: active)' &&
        rule.selectors.includes('.m-card'),
    )
    assert(forced != null)
    for (const selector of ['.m-card', '.m-btn', '.m-chip'])
      assert(forced.selectors.includes(selector), selector)
    assert.equal(forced.declarations.get('border'), '1px solid CanvasText')
  })
})

describe('Pills padded by their corner radius', () => {
  const pills: Array<[string, string]> = [
    ['.m-btn', 'var(--m-control-md)'],
    ['.m-chip', '1.5rem'],
    ['.m-status', '1.5rem'],
    ['.m-node-pill', '1.5rem'],
    ['.m-runchip', '1.75rem'],
    ['.m-badge', '1.25rem'],
    ['.m-filter__opt', '2rem'],
    ['.m-seg__opt', '1.875rem'],
    ['.m-searchcap', '2.375rem'],
  ]

  it('pads each pill’s sides by half its height and rounds it by the same', () => {
    for (const [selector, height] of pills) {
      assert.equal(value(selector, '--h'), height, selector)
      assert.equal(value(selector, 'padding'), '0 calc(var(--h) / 2)', selector)
      assert.equal(
        value(selector, 'border-radius'),
        'calc(var(--h) / 2)',
        selector,
      )
    }
    // The library's own button radius is outranked by the same rule.
    assert.equal(
      value('.m-btn.ios27-btn', 'border-radius'),
      'calc(var(--h) / 2)',
    )
    // Sizes change the height only, so the padding follows it.
    assert.equal(value('.m-btn--sm', '--h'), 'var(--m-control-sm)')
    assert.equal(value('.m-btn--lg', '--h'), 'var(--m-control-lg)')
    for (const selector of ['.m-btn--sm', '.m-btn--lg', '.m-btn--plain'])
      assert.equal(value(selector, 'padding'), undefined, selector)
    // A track never wraps: it stays a full pill.
    for (const selector of ['.m-seg', '.m-filter'])
      assert.equal(
        value(selector, 'border-radius'),
        'var(--m-radius-pill)',
        selector,
      )
  })

  it('grows the touch pills to 44 px with their padding', () => {
    const coarse = rules.filter(
      (rule) => rule.media === '@media (pointer: coarse)',
    )
    const grown = new Set(
      coarse
        .filter(
          (rule) => rule.declarations.get('--h') === 'var(--m-target-min)',
        )
        .flatMap((rule) => rule.selectors),
    )
    for (const selector of [
      '.m-btn',
      '.m-runchip',
      'a.m-chip',
      'button.m-chip',
      '.m-filter__opt',
      '.m-seg__opt',
      '.m-node-pill',
    ])
      assert(grown.has(selector), selector)
  })

  it('grows a pill only through its --h, so it stays fully round', () => {
    const pill =
      /\.m-(btn|chip|status|runchip|node-pill|badge|filter__opt|seg__opt|searchcap)(?![\w-]*__)[^ >+~]*$/
    const grown = rules.filter(
      (rule) =>
        rule.selectors.some((selector) => pill.test(selector)) &&
        rule.declarations.has('min-height') &&
        rule.declarations.get('min-height') !== 'var(--h)' &&
        // An attached button is squared on one side, not a pill.
        !rule.declarations.has('border-radius') &&
        // The touch floor raises controls to 44 px, which a touch pill's --h already is.
        rule.media !== '@media (pointer: coarse)',
    )
    assert.deepEqual(
      grown.map((rule) => `${rule.file} ${rule.selectors.join(', ')}`),
      [],
    )
  })

  it('lets nothing inside a pill reach past its padding', () => {
    assert.equal(value('.m-runchip .m-icon', 'margin-left'), undefined)
  })
})

describe('The phone tab bar', () => {
  it('hides only the labels when a tab has no room, never the icons', () => {
    const hiding = rules.filter(
      (rule) =>
        rule.declarations.get('clip') === 'rect(0 0 0 0)' &&
        rule.selectors.some((selector) =>
          selector.startsWith('.m-tabbar__item'),
        ),
    )
    assert.equal(hiding.length, 2)
    for (const rule of hiding)
      assert.deepEqual(rule.selectors, ['.m-tabbar__item span:not(.m-icon)'])
  })

  it('lets a press held on a slider option drag the thumb, without a link menu', () => {
    for (const selector of ['.m-seg__opt', '.m-filter__opt', '.m-tabbar__item'])
      assert.equal(value(selector, '-webkit-touch-callout'), 'none', selector)
  })

  it('fits three 44 px tabs whose labels clear their pills’ ends from 360 px', () => {
    const narrow =
      '@media (max-width: 46.49em), (max-height: 31.24em) and (max-width: 79.99em)'
    assert.equal(value('.m-tabbar__item', 'height'), '44px')
    assert.equal(value('.m-tabbar__item .m-icon', 'font-size'), '20px')
    // Icon and label fit the 44 px at any text size: the label stops growing at 150 %.
    assert.equal(
      value('.m-tabbar__item span:not(.m-icon)', 'line-height'),
      'min(1rem, 24px)',
    )
    assert.equal(
      value('.m-tabbar__item span:not(.m-icon)', 'font-size'),
      'min(0.75rem, 18px)',
    )
    assert.equal(value('.m-tabbar__item', 'padding'), '0')
    const platter = rules.find(
      (rule) =>
        rule.media === narrow && rule.selectors.includes('.m-tabbar__platter'),
    )!
    assert.equal(platter.declarations.get('gap'), '0')
    assert.equal(platter.declarations.get('padding'), '3px')
    const search = rules.find(
      (rule) =>
        rule.media === narrow && rule.selectors.includes('.m-tabbar__search'),
    )!
    assert.equal(search.declarations.get('width'), '3rem')
    // The labels follow the bar's own width, so a scrollbar counts.
    const bar = rules.find(
      (rule) =>
        rule.media === narrow &&
        rule.selectors.includes('.m-app > .m-app__tabbar') &&
        rule.declarations.has('container'),
    )!
    assert.equal(bar.declarations.get('container'), 'tabbar / inline-size')
    assert(
      rules.some(
        (rule) =>
          rule.media === '@container tabbar (max-width: 21.24rem)' &&
          rule.selectors.includes('.m-tabbar__item span:not(.m-icon)'),
      ),
    )
  })
})

describe('The catalog platform switch on a phone', () => {
  const narrow =
    '@media (max-width: 46.49em), (max-height: 31.24em) and (max-width: 79.99em)'
  /** The declarations a selector gets under a prelude, from catalog.css. */
  const under = (selector: string, media: string): Map<string, string> =>
    new Map(
      rules
        .filter(
          (rule) =>
            rule.file === 'catalog.css' &&
            rule.media === media &&
            rule.selectors.includes(selector),
        )
        .flatMap((rule) => [...rule.declarations]),
    )

  it('stacks each 44 px option’s icon over its label, as the tab bar does', () => {
    const option = under('.m-catalog-platforms .m-seg__opt', narrow)
    assert.equal(option.get('--h'), '44px')
    assert.equal(option.get('height'), 'var(--h)')
    // The touch floor (2.75rem) cannot grow it past 44 px at larger text.
    assert.equal(option.get('min-height'), 'var(--h)')
    assert.equal(option.get('flex-direction'), 'column')
    assert.equal(option.get('gap'), '0')
    // It stays a pill padded by its radius: the base rule's padding and radius stand.
    assert.equal(option.has('padding'), false)
    assert.equal(option.has('border-radius'), false)
    assert.equal(value('.m-seg__opt', 'padding'), '0 calc(var(--h) / 2)')
    assert.equal(value('.m-seg__opt', 'border-radius'), 'calc(var(--h) / 2)')
    assert.equal(
      under('.m-catalog-platforms .m-seg__opt .m-icon', narrow).get(
        'font-size',
      ),
      '20px',
    )
    const label = under(
      '.m-catalog-platforms .m-seg__opt > :not(.m-icon)',
      narrow,
    )
    assert.equal(label.get('font-size'), 'min(0.75rem, 18px)')
    assert.equal(label.get('line-height'), 'min(1rem, 24px)')
    assert.equal(label.get('text-overflow'), 'clip')
    assert.equal(label.get('overflow'), 'visible')
  })

  it('sizes each option to its whole label and shares the rest of the row', () => {
    // Its own width plus an equal share, never squeezed: a row that is too
    // narrow overflows, and scrolls.
    assert.equal(
      under('.m-catalog-platforms .m-seg__opt', narrow).get('flex'),
      '1 0 auto',
    )
    const track = under('.m-catalog-platforms .m-seg', narrow)
    assert.equal(track.get('display'), 'flex')
    assert.equal(track.get('width'), '100%')
    assert.equal(track.get('overflow-x'), 'auto')
    assert.equal(track.get('scrollbar-width'), 'none')
    assert.equal(track.get('scroll-padding-inline-end'), '2rem')
    assert.equal(
      under('.m-catalog-platforms', narrow).get('align-self'),
      'stretch',
    )
  })

  it('draws the switch’s surface, edge and halo on the nav, outside the faded track', () => {
    const nav = under('.m-catalog-platforms', narrow)
    assert.equal(nav.get('background'), 'var(--m-surface-sunken)')
    assert.equal(nav.get('border'), '1px solid var(--m-edge)')
    assert.equal(nav.get('box-shadow'), 'var(--m-halo-sm)')
    assert.equal(nav.get('border-radius'), 'var(--m-radius-pill)')
    const track = under('.m-catalog-platforms .m-seg', narrow)
    assert.equal(track.get('background'), 'none')
    assert.equal(track.get('border'), '0')
    assert.equal(track.get('box-shadow'), 'none')
    // Forced colours draw the nav's edge, as they do every track's.
    assert.equal(
      under('.m-catalog-platforms', '@media (forced-colors: active)').get(
        'border-color',
      ),
      'CanvasText',
    )
  })

  it('draws an option’s focus ring inside it, clear of the scrolling track’s clip', () => {
    assert.equal(
      under('.m-catalog-platforms .m-seg__opt:focus-visible', narrow).get(
        'outline-offset',
      ),
      '-2px',
    )
    // The track's clip is its 3 px padding, less than the global ring's 4 px reach.
    assert.equal(value(':focus-visible', 'outline-offset'), '2px')
  })

  it('fades the scrolling row’s edge only while there is more', () => {
    const fade = under(
      '.m-catalog-platforms .m-seg',
      '@supports (animation-timeline: scroll())',
    )
    assert.equal(fade.get('animation'), 'm-edge-fade linear both')
    assert.equal(fade.get('animation-timeline'), 'scroll(self inline)')
  })

  it('keeps the icon beside the label in wider windows', () => {
    const wide = rules.filter(
      (rule) =>
        rule.file === 'catalog.css' &&
        rule.media === '' &&
        rule.selectors.some((selector) =>
          selector.startsWith('.m-catalog-platforms .m-seg__opt'),
        ),
    )
    for (const rule of wide) {
      assert.equal(rule.declarations.has('flex-direction'), false)
      assert.equal(rule.declarations.has('--h'), false)
    }
  })
})

/** A rule's whole selector list as written (a `:is(…)` or `:has(…)` keeps its commas). */
const preludeOf = (rule: Rule): string => rule.selectors.join(', ')

/** The rules whose selector list is exactly `prelude`, inside `media` ('' at the top level). */
const rulesAt = (prelude: string, media = ''): Rule[] =>
  rules.filter((rule) => rule.media === media && preludeOf(rule) === prelude)

/** A declaration of the last rule whose selector list is exactly `prelude`. */
const declared = (
  prelude: string,
  property: string,
  media = '',
): string | undefined =>
  rulesAt(prelude, media)
    .map((rule) => rule.declarations.get(property))
    .filter((found) => found != null)
    .at(-1)

const REDUCED = '@media (prefers-reduced-motion: reduce)'
const NARROW_MEDIA = '@media (max-width: 46.49em)'
/** The parents whose gap a Reveal takes inside its collapsing area. */
const GAP_PARENTS = [
  '.m-stack',
  '.m-swap',
  '.m-form',
  '.m-fieldset',
  '.m-field',
  '.m-page',
  '.m-page__heading',
  '.m-approval',
  '.m-editblock',
  '.m-howto > li > div',
  '.m-testdevices__card',
  '.m-testdevices__text',
  '.m-stat',
  '.m-runchips--stack',
]
const GAP_IS = `:is(${GAP_PARENTS.join(', ')})`

/** A keyframes block's steps, by its name. */
const keyframes = (name: string): Rule[] =>
  rules.filter((rule) => rule.media === `@keyframes ${name}`)

describe('Motion pieces', () => {
  it('fades every button between enabled and disabled', () => {
    assert.match(value('.m-btn', 'transition')!, /opacity var\(--m-dur-fast\)/)
  })

  it('grows a Reveal through a grid row and follows a Resize’s height, snapping both and cross-fading a swap under Reduce Motion', () => {
    assert.equal(value('.m-grow', 'grid-template-rows'), '0fr')
    assert.equal(
      value('.m-grow', 'transition'),
      'grid-template-rows var(--m-dur-base) var(--m-ease-gentle)',
    )
    assert.equal(value('.m-grow[data-open]', 'grid-template-rows'), '1fr')
    assert.equal(value('.m-grow__clip', 'min-height'), '0')
    assert.equal(value('.m-grow__clip', 'overflow'), 'hidden')
    assert.equal(
      value('.m-resize', 'transition'),
      'height var(--m-dur-base) var(--m-ease-gentle)',
    )
    // Clipped without becoming a scroll container, so a flex column (a
    // sheet's body) keeps it at the height it moves through.
    assert.equal(value('.m-resize[data-resizing]', 'overflow'), 'clip')
    assert.equal(value('.m-resize:has(> [data-ghost])', 'position'), 'relative')
    const ghost = '.m-resize > [data-ghost]'
    assert.equal(value(ghost, 'position'), 'absolute')
    assert.equal(value(ghost, 'inset'), '0 0 auto')
    assert.equal(value(ghost, 'pointer-events'), 'none')
    assert.equal(
      value(ghost, 'animation'),
      'm-fade-out var(--m-dur-instant) var(--m-ease-exit) forwards',
    )
    // Put back as a ghost, content already on screen replays none of the
    // fade-ins inside it (an .m-arrive value, a nested swap, a nested
    // Resize's child, under Reduce Motion too), while a nested ghost fades.
    assert.equal(
      declared(
        '.m-resize > [data-ghost] .m-arrive:not([data-ghost]), .m-resize > [data-ghost] .m-swap:not([data-ghost]), .m-resize > [data-ghost] .m-resize > :not([data-ghost])',
        'animation',
      ),
      'none',
    )
    assert.equal(declared('.m-grow, .m-resize', 'transition', REDUCED), 'none')
    // The snapped height clips a taller ghost while it fades out.
    assert.equal(
      declared('.m-resize:has(> [data-ghost])', 'overflow', REDUCED),
      'clip',
    )
    assert.equal(
      declared('.m-grow[data-leaving]', 'grid-template-rows', REDUCED),
      '1fr',
    )
    assert.equal(
      declared(
        '.m-grow[data-leaving] > .m-grow__clip > .m-grow__pad',
        'animation',
        REDUCED,
      ),
      'm-fade-out 200ms ease-out forwards',
    )
    assert.equal(
      declared(
        '.m-grow[data-open] > .m-grow__clip > .m-grow__pad, .m-resize > *',
        'animation',
        REDUCED,
      ),
      'm-fade-in 200ms ease-out',
    )
    for (const name of ['m-fade-out', 'm-fade-back', 'm-sink-out'])
      assert(keyframes(name).length === 2, `${name} is defined`)
    assert.equal(keyframes('m-fade-out')[1]!.declarations.get('opacity'), '0')
  })

  it('keeps every layout gap’s value through --m-gap, at each width', () => {
    const gaps: Array<[string, string, string]> = [
      ['.m-stack', '', 'var(--m-space-5)'],
      ['.m-stack--lg', '', 'var(--m-space-6)'],
      [
        '.m-stack--lg',
        '@container main (min-width: 64rem)',
        'var(--m-space-7)',
      ],
      ['.m-stack--tight', '', 'var(--m-space-3)'],
      ['.m-form', '', 'var(--m-space-6)'],
      ['.m-fieldset', '', 'var(--m-space-5)'],
      ['.m-settings__perms .m-fieldset', '', 'var(--m-space-3)'],
      ['.m-field', '', 'var(--m-space-2)'],
      ['.m-page', '', 'var(--m-space-7)'],
      ['.m-page', '@container main (max-width: 63.99rem)', 'var(--m-space-6)'],
      ['.m-page', '@container main (max-width: 46.49rem)', 'var(--m-space-5)'],
      ['.m-page__heading', '', 'var(--m-space-3)'],
      ['.m-approval', '', 'var(--m-space-4)'],
      ['.m-howto > li > div', '', 'var(--m-space-3)'],
    ]
    for (const [selector, media, gap] of gaps)
      assert.equal(declared(selector, '--m-gap', media), gap, selector + media)
    for (const selector of GAP_PARENTS)
      assert.equal(declared(selector, 'gap'), 'var(--m-gap)', selector)
    // A row of form fields keeps its form's gap past the wide-window rule.
    assert.equal(value('.m-grid-2.m-grid--fields', 'gap'), 'var(--m-gap)')
    // The wide-window rule sets the tiles' and grids' gap, not the stack's.
    const wide = rules.filter(
      (rule) =>
        rule.media === '@container main (min-width: 64rem)' &&
        rule.declarations.has('gap'),
    )
    assert(wide.length > 0)
    for (const rule of wide)
      assert(!rule.selectors.includes('.m-stack--lg'), preludeOf(rule))
  })

  it('sets no gap on a gap parent, or a modifier of one, without --m-gap', () => {
    const parents = [...GAP_PARENTS, '.m-stack--lg', '.m-stack--tight']
    const classes = parents
      .filter((name) => !name.includes(' '))
      .map((name) => name.slice(1))
    // A parent written as a compound selector (`.m-howto > li > div`) is
    // matched on the selector's end.
    const compounds = parents.filter((name) => name.includes(' '))
    const endsInGapParent = (selector: string): boolean => {
      const spaced = selector.replace(/\s*([>+~])\s*/g, ' $1 ').trim()
      if (compounds.some((compound) => spaced.endsWith(compound))) return true
      const last = selector.split(/[\s>+~]+/).at(-1) ?? ''
      return classes.some((name) =>
        new RegExp(`\\.${name}(?![\\w-])`).test(last),
      )
    }
    for (const rule of rules) {
      if (!rule.declarations.has('gap')) continue
      for (const selector of rule.selectors) {
        if (!endsInGapParent(selector)) continue
        const isBase = rule.declarations.get('gap') === 'var(--m-gap)'
        assert(
          isBase || rule.declarations.has('--m-gap'),
          `${rule.file} ${rule.media} ${selector} sets gap without --m-gap`,
        )
      }
    }
  })

  it('takes no press on a Reveal’s own boxes, which may lie over a neighbour, only on its content', () => {
    assert.equal(value('.m-grow', 'pointer-events'), 'none')
    // No weight, so content that takes no press of its own still takes none.
    assert.equal(value(':where(.m-grow__pad > *)', 'pointer-events'), 'auto')
  })

  it('wraps a long name anywhere, over its title’s own style, and keeps a card in a Reveal as wide as its column', () => {
    assert.equal(value('.m-wrap-any', 'overflow-wrap'), 'anywhere')
    assert.equal(
      declared(
        ':where(.m-t-title1, .m-t-title2, .m-t-title3, .m-t-headline)',
        'overflow-wrap',
      ),
      'break-word',
    )
    assert.equal(
      declared(
        '.m-t-title1, .m-t-title2, .m-t-title3, .m-t-headline',
        'overflow-wrap',
      ),
      undefined,
    )
    assert.equal(
      value('.m-grow--unclipped', 'grid-template-columns'),
      'minmax(0, 1fr)',
    )
  })

  it('takes a Reveal’s parent gap inside its collapsing area, on its end side when first, none when alone', () => {
    const grow = `${GAP_IS} > .m-grow`
    const pad = ' > .m-grow__clip > .m-grow__pad'
    assert.equal(declared(grow, 'margin-top'), 'calc(-1 * var(--m-gap))')
    assert.equal(declared(grow + pad, 'padding-top'), 'var(--m-gap)')
    assert.equal(declared(`${grow}:first-child`, 'margin-top'), '0')
    assert.equal(
      declared(`${grow}:first-child`, 'margin-bottom'),
      'calc(-1 * var(--m-gap))',
    )
    assert.equal(
      declared(`${grow}:first-child${pad}`, 'padding-bottom'),
      'var(--m-gap)',
    )
    assert.equal(declared(`${grow}:first-child${pad}`, 'padding-top'), '0')
    assert.equal(declared(`${grow}:only-child`, 'margin'), '0')
    assert.equal(declared(`${grow}:only-child${pad}`, 'padding'), '0')
  })

  it('keeps no row gap for a closed Reveal in a form section’s grid of rows', () => {
    const rows = '.m-formsection__grid--rows'
    const gap = 'var(--m-space-4)'
    assert.equal(declared(rows, 'row-gap'), '0')
    assert.equal(declared(rows, 'margin-top'), `calc(-1 * ${gap})`)
    assert.equal(declared(`${rows} > :not(.m-grow)`, 'margin-top'), gap)
    assert.equal(declared(`${rows} > .m-grow`, 'grid-column'), '1 / -1')
    assert.equal(
      declared(
        `${rows} > .m-grow > .m-grow__clip > .m-grow__pad`,
        'padding-top',
      ),
      gap,
    )
  })

  it('lays a how-to step’s body out the same inside a Resize', () => {
    for (const selector of [
      '.m-howto > li > div',
      '.m-howto > li > .m-resize > div',
    ]) {
      assert.equal(value(selector, 'display'), 'flex', selector)
      assert.equal(value(selector, 'flex-direction'), 'column', selector)
      assert.equal(value(selector, 'min-width'), '0', selector)
    }
    assert.equal(
      value('.m-howto > li > .m-resize > div', 'gap'),
      'var(--m-space-3)',
    )
  })

  it('cross-fades a swap in as a flex column with its page’s gap', () => {
    assert.equal(value('.m-swap', 'display'), 'flex')
    assert.equal(value('.m-swap', 'flex-direction'), 'column')
    assert.equal(value('.m-swap', 'gap'), 'var(--m-gap)')
    assert.equal(
      value('.m-swap', 'animation'),
      'm-fade-in var(--m-dur-fast) var(--m-ease-stiff)',
    )
  })

  it('fades content in where a hidden placeholder kept its space', () => {
    assert.equal(
      value('.m-arrive', 'animation'),
      'm-fade-in var(--m-dur-fast) var(--m-ease-stiff)',
    )
    assert.equal(
      declared('.m-arrive', 'animation', REDUCED),
      'm-fade-in 200ms ease-out',
    )
  })

  it('fades each scrim in and out over exactly its surface’s exit, at both widths', () => {
    assert.equal(
      value('.m-scrim', 'animation'),
      'm-fade-in var(--m-dur-base) var(--m-ease-gentle)',
    )
    assert.equal(
      value('.m-scrim[data-leaving]', 'animation'),
      'm-fade-out var(--m-dur-sheet-out) var(--m-ease-exit) forwards',
    )
    assert.equal(value('.m-scrim[data-leaving]', 'pointer-events'), 'none')
    const fastScrim = '.m-scrim[data-leaving]:has(> .m-alert, > .m-palette)'
    assert.equal(declared(fastScrim, 'animation-duration'), 'var(--m-dur-fast)')
    assert.equal(value('.m-dialog:popover-open', 'display'), 'block')
    const sheets =
      '.m-scrim[data-leaving] > :is(.m-formsheet, .m-largesheet, .m-editor, .m-actionsheet)'
    const small = '.m-scrim[data-leaving] > :is(.m-alert, .m-palette)'
    const sunk =
      '.m-scrim[data-leaving] > :is(.m-formsheet, .m-largesheet, .m-actionsheet)'
    assert.equal(
      declared(sheets, 'animation'),
      'm-pop-out var(--m-dur-sheet-out) var(--m-ease-exit) forwards',
    )
    assert.equal(
      declared(small, 'animation'),
      'm-pop-out var(--m-dur-fast) var(--m-ease-exit) forwards',
    )
    assert.equal(
      declared(sunk, 'animation', NARROW_MEDIA),
      'm-sink-out var(--m-dur-sheet-out) var(--m-ease-exit) forwards',
    )
    assert.equal(
      keyframes('m-sink-out')[0]!.declarations.get('transform'),
      'translateY(var(--m-drag, 0px))',
    )
    // A drag sets it on the surface each move; registered, it does not inherit.
    assert.match(
      readFileSync(path.join(repo, 'src/web/theme/components.css'), 'utf8'),
      /@property --m-drag \{ syntax: '<length>'; inherits: false; initial-value: 0px; \}/,
    )
    // Every surface's exit lasts as long as its scrim's, wide and narrow.
    const duration = (animation: string): string =>
      animation.split(' ')[1] ?? ''
    for (const surface of [
      '.m-formsheet',
      '.m-largesheet',
      '.m-editor',
      '.m-actionsheet',
      '.m-alert',
      '.m-palette',
    ]) {
      const small = surface === '.m-alert' || surface === '.m-palette'
      const scrim = small
        ? declared(fastScrim, 'animation-duration')
        : duration(value('.m-scrim[data-leaving]', 'animation')!)
      const wide = duration(
        declared(
          small ? '.m-scrim[data-leaving] > :is(.m-alert, .m-palette)' : sheets,
          'animation',
        )!,
      )
      assert.equal(wide, scrim, `${surface} wide`)
      // Below 46.49em the bottom sheets sink out instead.
      const narrowExit = /formsheet|largesheet|actionsheet/.test(surface)
        ? duration(declared(sunk, 'animation', NARROW_MEDIA)!)
        : wide
      assert.equal(narrowExit, scrim, `${surface} narrow`)
    }
  })

  it('U11 keeps a bottom sheet’s grabber whole, however long the sheet’s content', () => {
    for (const [surface, media] of [
      ['.m-formsheet', NARROW_MEDIA],
      [
        '.m-sidepane',
        '@media (max-width: 46.49em), (max-height: 31.24em) and (max-width: 79.99em)',
      ],
    ] as const)
      assert.equal(
        declared(`${surface}::before`, 'flex', media),
        'none',
        surface,
      )
  })

  it('springs a released drag back, and fades it back in at rest under Reduce Motion', () => {
    assert.equal(
      declared(
        '.m-formsheet:not([data-dragging]), .m-largesheet:not([data-dragging])',
        'transition',
      ),
      'transform var(--m-dur-base) var(--m-ease-gentle)',
    )
    assert.equal(
      declared(
        '.m-formsheet[data-returned], .m-largesheet[data-returned]',
        'animation',
        REDUCED,
      ),
      'm-fade-in 200ms ease-out, m-fade-back 200ms ease-out',
    )
  })

  it('fades the scrim in and every overlay out under Reduce Motion', () => {
    const entering = rules.find(
      (rule) =>
        rule.media === REDUCED &&
        rule.selectors.includes('.m-scrim') &&
        rule.selectors.includes('.m-formsheet'),
    )
    assert.equal(
      entering?.declarations.get('animation'),
      'm-fade-in 200ms ease-out',
    )
    assert.equal(
      declared(
        '.m-scrim[data-leaving], .m-scrim[data-leaving]:has(> .m-alert, > .m-palette), .m-scrim[data-leaving] > :is(.m-formsheet, .m-largesheet, .m-editor, .m-actionsheet, .m-alert, .m-palette)',
        'animation',
        REDUCED,
      ),
      'm-fade-out 200ms ease-out forwards',
    )
  })
})

describe('The Devices tab’s filter', () => {
  const fast = 'var(--m-dur-fast) var(--m-ease-stiff)'

  it('U9 fades every checkbox’s colours and its tick both ways, looking as before at rest, and leaves radios alone', () => {
    const box = ".m-check input[type='checkbox']"
    assert.equal(
      value(box, 'transition'),
      `background-color ${fast}, border-color ${fast}`,
    )
    const tick = `${box}::after`
    assert.equal(value(tick, 'content'), "'\\e5ca'")
    assert.equal(value(tick, 'color'), '#fff')
    assert.equal(value(tick, 'font-size'), '0.875rem')
    assert.equal(value(tick, 'opacity'), '0')
    assert.equal(
      value(tick, 'transition'),
      `opacity ${fast}, transform ${fast}`,
    )
    assert.equal(value(`${box}:checked::after`, 'opacity'), '1')
    assert.equal(value(`${box}:checked::after`, 'transform'), 'none')
    for (const property of ['background', 'border-color'])
      assert.equal(
        value('.m-check input:checked', property),
        'var(--m-accent)',
        property,
      )
    for (const radio of [
      '.m-check input',
      ".m-check input[type='radio']",
      ".m-check input[type='radio']:checked::after",
    ])
      assert.equal(value(radio, 'transition'), undefined, radio)
  })

  it('U9 eases the sheet’s thumb to its end, and leaves the shared thumb’s curve', () => {
    const thumb = '.m-testdevices__filter .m-filter[data-thumb]::before'
    assert.equal(value(thumb, 'transition-duration'), 'var(--m-dur-fast)')
    assert.equal(
      value(thumb, 'transition-timing-function'),
      'var(--m-ease-stiff)',
    )
    const shared = 'var(--m-dur-slow) var(--m-ease-snappy)'
    assert.equal(
      value('.m-filter[data-thumb]::before', 'transition'),
      `transform ${shared}, width ${shared}, height ${shared}`,
    )
  })

  it('U9 stands the sheet’s groups apart, each option’s space inside its Reveal, the pills in one row on a phone', () => {
    const form = '.m-testdevices__filter'
    assert.equal(value(form, '--m-gap'), 'var(--m-space-7)')
    assert.equal(value(`${form} .m-formsection__grid`, 'row-gap'), '0')
    assert.equal(
      value('.m-testdevices__option', 'padding-bottom'),
      'var(--m-space-4)',
    )
    assert.equal(
      declared(`${form} .m-filter`, 'flex-wrap', NARROW_MEDIA),
      'nowrap',
    )
    assert.equal(declared(`${form} .m-filter`, 'gap', NARROW_MEDIA), '0')
  })

  it('U9 scales a live badge in from its corner and out faster, the funnel’s from the button’s, the notifications’ at its own place', () => {
    const badge = '.m-iconbadge--live > .m-badge'
    const on = '.m-iconbadge--live[data-on] > .m-badge'
    assert.equal(value(badge, 'opacity'), '0')
    assert.equal(value(badge, 'transform'), 'scale(0)')
    assert.equal(value(on, 'opacity'), '1')
    assert.equal(value(on, 'transform'), 'none')
    const leave = 'var(--m-dur-instant) var(--m-ease-exit)'
    assert.equal(
      value(badge, 'transition'),
      `opacity ${leave}, transform ${leave}`,
    )
    assert.equal(value(on, 'transition'), `opacity ${fast}, transform ${fast}`)
    assert.equal(
      value('.m-iconbadge--out > .m-icon', 'transition'),
      `color ${fast}`,
    )
    assert.equal(value('.m-iconbadge > .m-badge', 'top'), '2px')
    assert.equal(value(badge, 'transform-origin'), '100% 0')
    const funnel = '.m-iconbadge--out > .m-badge'
    assert.equal(value(funnel, 'transform-origin'), 'calc(100% - 9px) 7px')
    for (const property of ['opacity', 'transform', 'transition'])
      assert.equal(value(funnel, property), undefined, property)
  })
})

describe('The Devices tab’s table and cards', () => {
  const COARSE = '@media (pointer: coarse)'

  it('fixes each column’s width at each page width, on this table alone', () => {
    assert.equal(value('.m-testdevices__table', 'table-layout'), 'fixed')
    assert.equal(value('.m-table', 'table-layout'), undefined)
    const least = (media: string): string | undefined =>
      declared('.m-testdevices__table', 'min-width', media)
    const width = (column: string, media: string): string | undefined =>
      declared(`.m-testdevices__col-${column}`, 'width', media)
    const at = ['', '89em', '96em'].map((from) =>
      from === '' ? '' : `@media (min-width: ${from})`,
    )
    /** What applies at each page width: the last rule up to it. */
    const applied = (
      read: (media: string) => string | undefined,
    ): Array<string | undefined> => {
      let last: string | undefined
      return at.map((media) => (last = read(media) ?? last))
    }
    assert.deepEqual(applied(least), ['53.25rem', '67.75rem', '74rem'])
    for (const [column, widths] of Object.entries({
      device: [undefined, undefined, undefined],
      type: ['6rem', '6rem', '8.5rem'],
      node: ['4.5rem', '4.5rem', '6rem'],
      lease: ['8rem', '8.25rem', '8.25rem'],
      upcoming: ['7.75rem', '12.375rem', '12.375rem'],
      actions: ['15.25rem', '20rem', '28%'],
    }))
      assert.deepEqual(
        applied((media) => width(column, media)),
        widths,
        column,
      )
  })

  it('wraps a cell’s content inside it, each button whole', () => {
    assert.equal(value('.m-testdevices__table th', 'white-space'), 'normal')
    assert.equal(value('.m-testdevices__table td', 'overflow-wrap'), 'anywhere')
    assert.equal(
      value('.m-testdevices__table .m-testdevices__text code', 'white-space'),
      'normal',
    )
    assert.equal(value('.m-testdevices__actions', 'flex-wrap'), 'wrap')
    for (const line of ['actions', 'prep']) {
      const button = `.m-testdevices__${line} .m-btn`
      assert.equal(value(button, 'white-space'), 'nowrap')
      assert.equal(value(button, 'max-width'), 'none')
    }
    assert.equal(
      declared(
        '.m-testdevices__table .m-testdevices__prep',
        'padding-left',
        COARSE,
      ),
      '0',
    )
  })

  it('shows a focus ring at an open Reveal’s edge with its reach, which moves nothing and closes with it', () => {
    const open = '.m-grow--reach[data-open] > .m-grow__clip'
    assert.equal(value(open, 'padding'), '4px')
    assert.equal(value(open, 'margin'), '-4px')
    for (const plain of ['.m-grow__clip', '.m-grow--reach > .m-grow__clip'])
      for (const property of ['padding', 'margin'])
        assert.equal(value(plain, property), undefined, plain)
    const motion = 'var(--m-dur-base) var(--m-ease-gentle)'
    assert.equal(
      value('.m-grow--reach > .m-grow__clip', 'transition'),
      `padding ${motion}, margin ${motion}`,
    )
  })

  it('scrolls a refused save’s error into view with its focus ring and the sheet’s end padding', () => {
    const error = '.m-grow--reach .m-field__error[tabindex]'
    assert.equal(value(error, 'scroll-margin'), '4px 0 var(--m-space-6)')
    assert.equal(value('.m-formsheet__body', 'padding'), 'var(--m-space-6)')
  })

  it('closes a row’s padding and divider with its cells, and holds the padding through a Reduce Motion fade', () => {
    const cell = '.m-table .m-growrow > td'
    const motion = 'var(--m-dur-base) var(--m-ease-gentle)'
    assert.equal(
      value(cell, 'transition'),
      `padding ${motion}, border-bottom-width ${motion}`,
    )
    const closed = '.m-table .m-growrow:not([data-open]) > td'
    for (const property of [
      'padding-top',
      'padding-bottom',
      'border-bottom-width',
    ])
      assert.equal(value(closed, property), '0', property)
    const fading = '.m-table .m-growrow:has(> td > .m-grow[data-leaving]) > td'
    for (const property of ['padding-top', 'padding-bottom'])
      assert.equal(
        declared(fading, property, REDUCED),
        value('.m-table td', 'padding'),
        property,
      )
  })

  it('fades a value of an app ID’s row or a run’s chip in only as it replaces another', () => {
    const drawn =
      ':is(.m-approw, .m-runchips) .m-resize:not([data-swapped]) > :is(.m-arrive, .m-swap)'
    assert.equal(declared(drawn, 'animation'), 'none')
    assert.match(value('.m-arrive', 'animation') ?? '', /^m-fade-in /)
  })

  it('eases the width of a VM’s or a node’s value, a stage’s time or a build’s age only where something follows it, and of a state', () => {
    for (const last of [
      '[data-vm] .m-resize--width:last-child:not(.m-testdevices__state)',
      '.m-nodes__monitor .m-resize--width:last-child',
      '.m-queue__entry > .m-t-subhead > .m-resize--width:last-child',
      '.m-builds__age > .m-resize--width:last-child',
    ])
      assert.equal(value(last, 'transition'), 'none', last)
    assert.match(value('.m-resize--width', 'transition') ?? '', /^width /)
  })

  it('wraps what is wider than its line at large text: a pill or a value, a banner’s title, a commit’s message and a form’s field', () => {
    const inline = '.m-resize.m-resize--width'
    assert.equal(value('.m-resize--width', 'max-width'), '100%')
    assert.equal(value(`${inline} > *`, 'min-width'), '0')
    assert.equal(value(`${inline} > *`, 'max-width'), undefined)
    assert.equal(value(`${inline} > *`, 'flex-shrink'), undefined)
    assert.equal(
      value(`${inline}[data-resizing] > *`, 'max-width'),
      'var(--m-room, none)',
    )
    assert.equal(value('.m-banner__title', 'overflow-wrap'), 'anywhere')
    const chip = '.m-approw__platforms > .m-chip'
    assert.equal(value(chip, 'white-space'), 'normal')
    assert.equal(value(chip, 'overflow-wrap'), 'anywhere')
    assert.equal(value('.m-commit', 'flex-wrap'), 'wrap')
    assert.equal(value('.m-commit__msg', 'flex'), '1 1 5rem')
    assert.equal(value('.m-callout', 'overflow-wrap'), 'anywhere')
    // At large text alone: at normal text the rows line up with each other.
    for (const [selector, width, property, wanted] of [
      ['.m-settings__team > .m-list__main', '17.49rem', 'flex-basis', '8rem'],
      ['.m-settings__team .m-btn', '17.49rem', 'flex-wrap', 'wrap'],
      ['.m-callout', '11.99rem', 'flex-wrap', 'wrap'],
      ['.m-testdevices__line', '11.99rem', 'gap', 'var(--m-space-2)'],
      ['.m-testdevices__line .m-status', '11.99rem', 'padding-right', '0'],
      [
        '.m-testdevices__line .m-status',
        '11.99rem',
        'overflow-wrap',
        'anywhere',
      ],
      ['.m-approw', '11.99rem', 'grid-template-columns', 'minmax(0, 1fr)'],
    ] as const) {
      const narrow = rulesFor(
        selector,
        `@container main (max-width: ${width})`,
      ).map((rule) => rule.declarations.get(property))
      assert.deepEqual(narrow, [wanted], selector)
      assert.notEqual(value(selector, property), wanted, selector)
    }
    assert.equal(
      value('.m-settings__checkform .m-field', 'min-width'),
      'min(14rem, 100%)',
    )
  })

  it('keeps a header’s pill at its own height while its box eases to it', () => {
    assert.equal(value('.m-project__hook', 'display'), 'flex')
    assert.equal(value('.m-project__hook', 'align-items'), 'flex-start')
  })

  it('gives a header’s pill the line under the title on a phone, whatever its words, with the line’s gap inside its box', () => {
    const PHONE = '@container main (max-width: 37.49rem)'
    const group = '.m-card__header > .m-resize--group'
    const pill = '.m-resize--group > .m-resize--width'
    for (const [selector, property, wanted] of [
      ['.m-card__header:has(> .m-resize--group)', 'row-gap', '0'],
      [group, 'flex', '0 0 100%'],
      [`${group} > :not(:empty)`, 'padding-top', 'var(--m-space-4)'],
      // The pill it had fades where it was.
      [`.m-card__header > ${pill} > [data-ghost]`, 'top', 'var(--m-space-4)'],
    ] as const)
      assert.deepEqual(
        rulesFor(selector, PHONE)
          .map((rule) => rule.declarations.get(property))
          .filter((found) => found != null),
        [wanted],
        selector,
      )
    // Block-level, so that with no pill the line takes no room.
    assert.equal(value(pill, 'display'), 'flex')
  })

  it('takes a gap of its own into a line that comes and goes below a row’s, so an empty one takes no room', () => {
    assert.equal(value('.m-list__main', 'gap'), '2px')
    assert.equal(value('.m-list__extra', 'margin-top'), '-2px')
    assert.equal(value('.m-list__extra > :not(:empty)', 'padding-top'), '2px')
    assert.equal(
      value('.m-approw__platforms:not(:empty)', 'padding-top'),
      'calc(var(--m-space-2) + 2px)',
    )
  })

  it('keeps the preparation line’s space, and a card’s padding, gap and divider, inside their Reveals', () => {
    for (const property of ['margin', 'margin-top'])
      assert.equal(value('.m-testdevices__prep', property), undefined)
    assert.equal(
      value('.m-testdevices__prepspace', 'padding-top'),
      'var(--m-space-2)',
    )
    assert.equal(value('.m-testdevices__card', '--m-gap'), 'var(--m-space-4)')
    assert.equal(value('.m-testdevices__card', 'gap'), 'var(--m-gap)')
    assert.equal(
      value('.m-testdevices__card', 'padding'),
      'var(--m-space-4) var(--m-space-6)',
    )
    assert.equal(value('.m-testdevices__card', 'border-top'), undefined)
    assert.equal(
      value(
        '.m-testdevices__item + .m-testdevices__item .m-testdevices__card',
        'border-top',
      ),
      '1px solid var(--m-border-subtle)',
    )
    // The filters' row has the card header's gutter at both widths.
    const PHONE = '@container main (max-width: 37.49rem)'
    assert.equal(
      value('.m-testdevices__chips', 'padding'),
      'var(--m-space-4) var(--m-space-6)',
    )
    assert.equal(
      declared('.m-testdevices__chips', 'padding-left', PHONE),
      'var(--m-space-5)',
    )
    assert.equal(
      value('.m-testdevices__chips', 'border-bottom'),
      '1px solid var(--m-border-subtle)',
    )
  })
})

describe('Stale content', () => {
  it('U10 dims and comes back over the same time, on its children’s own boxes', () => {
    // `display: contents` has no box a compositor could fade.
    assert.equal(value('.m-stale', 'display'), 'contents')
    assert.equal(value('.m-stale', 'transition'), undefined)
    assert.equal(
      value('.m-stale > *', 'transition'),
      'opacity var(--m-dur-fast)',
    )
    assert.equal(value('.m-stale[data-stale] > *', 'opacity'), '0.55')
    assert.equal(value('.m-stale[data-stale] > *', 'transition'), undefined)
  })
})

describe('Sign-in, on Your account', () => {
  it('U17 lets the old text fade out past a box that has nothing to say, under Reduce Motion', () => {
    const box = '.m-account__signin > .m-resize:first-child'
    const css = readFileSync(
      path.join(repo, 'src', 'web', 'theme', 'admin-people.css'),
      'utf8',
    )
    const rule = parseRules(css).find(
      ({ media, selectors }) =>
        media === REDUCED && selectors.includes(`${box}:has(> .m-swap:empty)`),
    )
    assert.equal(rule?.declarations.get('overflow'), 'visible')
  })
})

describe('A row and its edit block, on People', () => {
  const rules = parseRules(
    readFileSync(
      path.join(repo, 'src', 'web', 'theme', 'admin-people.css'),
      'utf8',
    ),
  )
  const say = (
    selector: string,
    property: string,
    media = '',
  ): string | undefined =>
    rules
      .filter((rule) => rule.media === media)
      .filter((rule) => rule.selectors.includes(selector))
      .map((rule) => rule.declarations.get(property))
      .findLast((found) => found != null)
  const STACKED = '@container table (max-width: 51.99rem)'
  const PHONE = '@container table (max-width: 29.99rem)'
  const eased = 'var(--m-dur-base) var(--m-ease-gentle)'

  it('U17 clips the rows without a scroll container, so no column is narrower than its words and a field’s focus moves nothing', () => {
    const clip = '> td > .m-grow > .m-grow__clip'
    assert.equal(say(`.m-people .m-growrow ${clip}`, 'overflow'), 'clip')
    assert.equal(say(`.m-people__editrow ${clip}`, 'margin'), '0')
  })

  it('U17 changes places under Reduce Motion as with motion on', () => {
    // The setting takes the shared duration to 0; this table keeps its own.
    assert.equal(say('.m-people .m-growrow', '--m-dur-base', REDUCED), '220ms')
    const grow = '.m-people .m-growrow > td > .m-grow'
    assert.equal(
      say(grow, 'transition', REDUCED),
      `grid-template-rows ${eased}`,
    )
    assert.equal(
      say(`${grow}[data-leaving]`, 'grid-template-rows', REDUCED),
      '0fr',
    )
  })

  it('U17 keeps a stacked row’s cells as wide as the card, so a long address ends in an ellipsis', () => {
    assert.equal(
      say(
        '.m-people .m-growrow > td > .m-grow',
        'grid-template-columns',
        STACKED,
      ),
      'minmax(0, 1fr)',
    )
    // As a table its columns are as wide as their words.
    assert.equal(
      say('.m-people .m-growrow > td > .m-grow', 'grid-template-columns'),
      undefined,
    )
    assert.equal(value('.m-truncate', 'text-overflow'), 'ellipsis')
  })

  it('U17 eases no divider as a role or a search changes the list as one, and keeps the old list in the card under Reduce Motion', () => {
    for (const part of ['.m-growrow', '.m-growrow > td'])
      assert.equal(
        say(`.m-people > tbody[data-whole] > ${part}`, 'transition'),
        'none',
      )
    assert.equal(
      say(
        '.m-people__card > .m-resize:has(> [data-ghost])',
        'overflow',
        REDUCED,
      ),
      'clip',
    )
  })

  it('U17 closes a stacked row’s space and its labels with it', () => {
    const closed = '.m-people .m-growrow:not([data-open])'
    for (const property of [
      'row-gap',
      'padding-top',
      'padding-bottom',
      'border-top-width',
    ])
      assert.equal(say(closed, property, STACKED), '0', property)
    const label = `${closed} > td[data-label]::before`
    assert.equal(say(label, 'height', STACKED), '0')
    assert.equal(say(label, 'margin-bottom', STACKED), '0')
  })

  it('U17 gives “Nothing changed yet” a line of its own on a phone, which closes with its gap', () => {
    const text = '.m-people__nochange'
    assert.equal(say(text, 'flex', PHONE), '0 0 100%')
    assert.equal(say(`${text}--out`, 'height', PHONE), '0')
    assert.equal(
      say(
        '.m-people .m-editblock__foot:has(> .m-people__nochange--out)',
        'margin-top',
        PHONE,
      ),
      'calc(-1 * var(--m-space-3))',
    )
    assert.equal(value('.m-editblock__foot', 'gap'), 'var(--m-space-3)')
  })
})

describe('Who spent it, on the budget card', () => {
  const block = '.m-nodes__callers'
  const NARROW = '@container main (max-width: 37.49rem)'

  it('U10 eases its slider’s thumb to its end, and leaves the shared thumb’s curve', () => {
    const thumb = `${block} .m-seg[data-thumb]::before`
    assert.equal(value(thumb, 'transition-duration'), 'var(--m-dur-fast)')
    assert.equal(
      value(thumb, 'transition-timing-function'),
      'var(--m-ease-stiff)',
    )
    const shared = 'var(--m-dur-slow) var(--m-ease-snappy)'
    assert.equal(
      value('.m-seg[data-thumb]::before', 'transition'),
      `transform ${shared}, width ${shared}, height ${shared}`,
    )
  })

  it('U10 fills a narrow panel with the slider, which scrolls inside itself when its text is too large', () => {
    const track = `${block} .m-seg`
    assert.equal(declared(track, 'width', NARROW), '100%')
    assert.equal(declared(track, 'overflow-x', NARROW), 'auto')
    const option = `${block} .m-seg__opt`
    assert.equal(declared(option, 'flex', NARROW), '1 0 auto')
    assert.equal(declared(option, 'padding', NARROW), '0 var(--m-space-2)')
    assert.equal(
      declared(`${option}:focus-visible`, 'outline-offset', NARROW),
      '-2px',
    )
    assert.equal(value(track, 'width'), undefined)
  })

  it('U10 takes the gap above each part of the answer inside its collapsing area', () => {
    const inside = `${block} > .m-stale > .m-stack >`
    assert.equal(
      declared(`${inside} :is(.m-grow, .m-resize)`, 'margin-top'),
      'calc(-1 * var(--m-gap))',
    )
    assert.equal(
      declared(
        `${inside} .m-grow > .m-grow__clip > .m-grow__pad`,
        'padding-top',
      ),
      'var(--m-gap)',
    )
    assert.equal(
      declared('.m-nodes__spend .m-swap:not(:empty)', 'padding-top'),
      'var(--m-gap)',
    )
  })

  it('U10 takes a leaving line’s height away with the list’s, under Reduce Motion, while it fades', () => {
    const line = `${block} > .m-stale > .m-stack > .m-grow[data-leaving]`
    assert.equal(declared(line, 'grid-template-rows', REDUCED), '0fr')
    assert.equal(
      declared(`${line} > .m-grow__clip`, 'overflow', REDUCED),
      'visible',
    )
  })
})

describe('The load graph', () => {
  const nodes = parseRules(
    readFileSync(
      path.join(repo, 'src', 'web', 'theme', 'admin-nodes.css'),
      'utf8',
    ),
  )

  it('U4 gives each line its own colour', () => {
    assert.deepEqual(
      ['cpu', 'memory', 'sent', 'received'].map((line) =>
        value(`[data-line='${line}']`, '--line'),
      ),
      [
        'var(--m-cat-1)',
        'var(--m-cat-5)',
        'var(--m-load-sent)',
        'var(--m-cat-6)',
      ],
    )
  })

  it('U4 fades in tokens Reduce Motion keeps, out faster than in, and slides in a time of its own', () => {
    const own = rules.filter((rule) =>
      rule.selectors.some((selector) => selector.includes('.m-load__')),
    )
    assert(own.length > 20)
    for (const rule of own)
      for (const property of ['transition', 'animation'])
        assert.doesNotMatch(
          rule.declarations.get(property) ?? '',
          /--m-dur-(base|slow)|--m-ease-snappy/,
          rule.selectors.join(),
        )
    assert.match(
      value('.m-load__line', 'transition')!,
      /^opacity var\(--m-dur-fast\) var\(--m-ease-stiff\)/,
    )
    const off = own.find(
      (rule) =>
        rule.selectors.at(-1)!.endsWith('[data-off]') &&
        rule.declarations.get('opacity') === '0',
    )!
    assert.match(
      off.declarations.get('transition')!,
      /^opacity var\(--m-dur-instant\) var\(--m-ease-exit\)/,
    )
    assert.equal(off.declarations.get('visibility'), 'hidden')
    assert.equal(
      value('.m-load__run--slides', 'animation'),
      'm-load-slide 400ms var(--m-ease-stiff)',
    )
    assert.equal(
      value('[data-ghost] .m-load__run--slides', 'animation'),
      'none',
    )
  })

  it('U4 stands as tall in every form', () => {
    assert.equal(
      value('.m-load__still', 'height'),
      value('.m-load', '--m-load-plot'),
    )
    // The line under the plot: 0.5rem over a line of 1rem.
    assert.equal(value('.m-load__still', 'margin'), '0 0 1.5rem')
    assert.equal(value('.m-load__foot', 'margin-top'), 'var(--m-space-3)')
    assert.equal(value('.m-load__foot', 'line-height'), '1rem')
  })

  it('U4 makes the compact switches 32 px high, 44 px for a finger, their label beside them', () => {
    const option = '.m-toggles--compact > .m-toggles__opt'
    assert.equal(value(option, 'min-height'), 'var(--m-control-sm)')
    assert.equal(
      rulesFor(option, '@media (pointer: coarse)')[0]!.declarations.get(
        'min-height',
      ),
      'var(--m-target-min)',
    )
    assert.equal(
      value('.m-field:has(> .m-toggles--compact)', 'flex-flow'),
      'row wrap',
    )
  })

  it('U5 stands beside a card’s facts from 46.5rem of page, and under them below that', () => {
    const columns = (media: string): string | undefined =>
      nodes
        .find(
          (rule) =>
            rule.media === media && rule.selectors.includes('.m-nodes__body'),
        )
        ?.declarations.get('grid-template-columns')
    assert.equal(columns(''), 'minmax(0, 1fr)')
    assert.equal(
      columns('@container main (min-width: 46.5rem)'),
      'minmax(0, 1fr) minmax(20rem, 42%)',
    )
  })
})

describe('The Topology page’s styles', () => {
  const page = parseRules(
    readFileSync(
      path.join(repo, 'src', 'web', 'theme', 'topology.css'),
      'utf8',
    ),
  )
  /** What a rule of that selector says of a property, in any of the page's rules of that condition. */
  const says = (selector: string, property: string): string | undefined =>
    page
      .filter((rule) => rule.media === '' && rule.selectors.includes(selector))
      .map((rule) => rule.declarations.get(property))
      .filter((found) => found != null)
      .at(-1)

  it('U11 lets no thumb pass its end, where the shared ones do', () => {
    for (const thumb of [
      '.m-topology .m-seg[data-thumb]::before',
      '.m-topology .m-toggle input',
      '.m-topology .m-toggle input::after',
    ]) {
      assert.equal(
        says(thumb, 'transition-timing-function'),
        'var(--m-ease-stiff)',
        thumb,
      )
      assert.equal(says(thumb, 'transition-duration'), 'var(--m-dur-fast)')
    }
    assert.match(
      value('.m-toggle input::after', 'transition') ?? '',
      /--m-ease-snappy/,
    )
    for (const rule of page)
      for (const [property, said] of rule.declarations)
        assert(!said.includes('--m-ease-snappy'), `${property}: ${said}`)
  })

  it('U9 keeps the picture of the old map as it was', () => {
    for (const part of ['.m-topology__was', '.m-topology__was *'])
      for (const property of ['animation', 'transition'])
        assert.equal(says(part, property), 'none !important')
  })

  it('U10 never moves a banner’s action as a pane slides', () => {
    const over = '.m-fill:has(> .m-topology) > .m-fill__over'
    // No container of the page's own folds it; the window's width does.
    assert.equal(says(`${over} > .m-banners`, 'container'), undefined)
    const actions = page.filter((rule) =>
      rule.selectors.includes(`${over} .m-banner__actions`),
    )
    assert.deepEqual(
      actions.map(({ media, declarations }) => [
        media,
        declarations.get('width'),
      ]),
      [['@media (max-width: 79.99em) and (min-height: 31.25em)', '100%']],
    )
  })

  it('U10 keeps the banners’ button and the Filters button in reach on a low window', () => {
    // The layer ends with the content, and in it the banners alone give way.
    for (const media of [
      '',
      '@media (max-width: 46.49em), (max-height: 31.24em) and (max-width: 79.99em)',
    ])
      assert.match(
        rulesFor('.m-fill__over', media)
          .at(-1)
          ?.declarations.get('max-height') ?? '',
        /^calc\(100% - /,
        media,
      )
    assert.equal(value('.m-fill__over > *', 'flex'), 'none')
    assert.equal(value('.m-fill__over > .m-banners', 'flex'), '0 1 auto')
    assert.equal(value('.m-banners--overlay > .m-grow', 'flex'), 'none')
    const list = '.m-banners--overlay > .m-banners__list'
    assert.equal(value(list, 'overflow-y'), 'auto')
    assert.equal(value(list, 'pointer-events'), undefined)
    // Beside both the Filters button and the map's own, at the left edge.
    const LOW =
      '@media (max-height: 31.24em) and (max-width: 79.99em), (max-height: 45.99em) and (max-width: 46.49em)'
    const low = (selector: string, property: string): string | undefined =>
      page
        .find((rule) => rule.media === LOW && rule.selectors.includes(selector))
        ?.declarations.get(property)
    assert.equal(low('.m-topology__opens', 'position'), 'absolute')
    assert.match(
      low('.m-fill:has(> .m-topology)', '--m-beside') ?? '',
      /--m-target-min/,
    )
    // In any other window, however many they are, they end above the map's.
    assert.match(
      page
        .find(
          (rule) =>
            rule.media ===
            '@media (min-height: 46em), (min-width: 46.5em) and (min-height: 31.25em)',
        )
        ?.declarations.get('max-height') ?? '',
      /^calc\(100% - 4 \* var\(--m-target-min\) - /,
    )
  })

  it('U9 leaves no space for a closed banner: each holds the space under it', () => {
    assert.equal(value('.m-banners', 'gap'), undefined)
    assert.equal(
      value('.m-banners', 'margin-bottom'),
      'calc(-1 * var(--m-space-3))',
    )
    const pad = rules.filter((rule) =>
      rule.selectors.some((one) =>
        one.endsWith(
          '.m-banners__list) > .m-grow > .m-grow__clip > .m-grow__pad',
        ),
      ),
    )
    assert.deepEqual(
      pad.map(({ declarations }) => declarations.get('padding-bottom')),
      ['var(--m-space-3)'],
    )
  })

  it('U11 keeps every fade’s time under Reduce Motion, where the longer ones are none', () => {
    const LONGER = /var\(--m-dur-(base|slow)\)/
    for (const rule of page)
      for (const [property, said] of rule.declarations) {
        if (!/^(transition|animation)/.test(property)) continue
        for (const part of said.split(/,(?![^(]*\))/))
          if (/opacity|filter|color|background|stroke|fade/.test(part))
            assert(
              !LONGER.test(part),
              `${rule.selectors.join(', ')}: ${part.trim()}`,
            )
      }
    // The one move that takes longer has a time of its own there.
    assert.match(says('.m-topology__line', 'transition') ?? '', LONGER)
    assert.equal(
      page
        .filter(
          (rule) =>
            rule.media === REDUCED &&
            rule.selectors.includes('.m-topology__line'),
        )
        .at(-1)
        ?.declarations.get('transition-duration'),
      'var(--m-dur-fast)',
    )
  })

  it('U9 opens a line’s gaps, and fades a mark and a badge in and out', () => {
    const line = '.m-topology__lines path'
    // Dashes with no gap between them: a whole line that can open.
    assert.equal(says(line, 'stroke-dasharray'), '5 0')
    assert.equal(says(`${line}[data-dashed]`, 'stroke-dasharray'), '5 5')
    assert.match(
      says(line, 'transition') ?? '',
      /stroke-dasharray var\(--m-dur-fast\)/,
    )
    for (const part of ['.m-topology__system', '.m-topology__badge'])
      assert.match(
        says(part, 'transition') ?? '',
        /opacity var\(--m-dur-fast\)/,
        part,
      )
  })

  it('U11 gives the filters their width, and what floats beside them the same', () => {
    const fill = '.m-fill:has(> .m-topology)'
    assert.equal(says(fill, '--m-filters-width'), '17rem')
    assert.match(
      says('.m-topology > .m-sidepane--left', 'width') ?? '',
      /--m-filters-width/,
    )
  })
})
