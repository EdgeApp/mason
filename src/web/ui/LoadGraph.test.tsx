import assert from 'node:assert/strict'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type { JSX } from 'react'
import type { LoadPoint } from '../../shared/api/testMachines.js'
import { LoadGraph, LoadKeys, type LoadGraphProps } from './LoadGraph.js'

const NOW = 1_700_000_000_000
const STEP = 120_000

/** `count` readings, one every 2 minutes, the newest `age` seconds old; the nth oldest has n% CPU. */
const hour = (count: number, age = 20, received = 26): LoadPoint[] =>
  Array.from({ length: count }, (_, n) => [
    (count - 1 - n) * 120 + age,
    n,
    34,
    received,
    1700,
  ])

const graph = (props: Partial<LoadGraphProps> = {}): JSX.Element => (
  <LoadGraph name="granite" history={hour(30)} at={NOW} {...props} />
)
const plot = (name = 'granite'): HTMLElement =>
  screen.getByRole('group', { name: new RegExp(`^Load of ${name} `) })
const all = (selector: string): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>(selector),
]
const isOff = (element: Element): boolean => element.hasAttribute('data-off')
/** The sentence that shows over the plot. */
const words = (): string[] =>
  all('.m-load__words')
    .filter((line) => !isOff(line))
    .map((line) => line.textContent ?? '')
/** What the box says, or nothing while no moment is read. */
const box = (): string[] | undefined => {
  const element = all('.m-load__box')[0]!
  return isOff(element)
    ? undefined
    : [...element.children].map((line) => line.textContent ?? '')
}
const key = (name: string): HTMLElement => screen.getByRole('button', { name })
const lines = (line: string): HTMLElement[] =>
  all(`.m-load__line[data-line="${line}"]`)

afterEach(() => {
  // The choice outlives a graph, as it does a page's: all on again.
  cleanup()
  render(<LoadKeys label="Reset" />)
  for (const button of screen.getAllByRole('button'))
    if (button.getAttribute('aria-pressed') === 'false') fireEvent.click(button)
  cleanup()
})

describe('The load graph', () => {
  it('U4 names itself by its latest figures, with both scales and the hour under it', () => {
    render(graph())
    assert.equal(
      plot().getAttribute('aria-label'),
      'Load of granite over the last hour. Latest: CPU 29%, memory 34%, upload 1.7 Mbps, download 26 kbps. Arrow keys read earlier ones.',
    )
    assert.equal(plot().tabIndex, 0)
    const [left, right] = all('.m-load__axis')
    assert.deepEqual(
      [left, right].map((axis) =>
        [...axis!.querySelectorAll('span')].map((label) => label.textContent),
      ),
      [
        ['100%', '50%', '0'],
        ['100 Mbps', '50 Mbps', '0'],
      ],
    )
    assert.equal(all('.m-load__foot')[0]!.textContent, '1 h agoNow')
    assert.deepEqual(words(), [])
    assert.equal(all('.m-load__line').length, 4)
  })

  it('U4 says its lines grow until a second reading, and nothing of a figure no reading has', () => {
    const { rerender } = render(graph({ history: [], at: undefined }))
    const grow = 'The lines grow with each reading, every 2 minutes.'
    assert.deepEqual(words(), [grow])
    assert.match(plot().getAttribute('aria-label')!, /No reading yet\.$/)
    fireEvent.keyDown(plot(), { key: 'ArrowLeft' })
    assert.equal(box(), undefined, 'nothing to read')
    rerender(graph({ history: [[10, null, 34, null, null]] }))
    assert.deepEqual(words(), [grow])
    assert.match(plot().getAttribute('aria-label')!, /Latest: memory 34%\./)
    fireEvent.keyDown(plot(), { key: 'End' })
    assert.deepEqual(box(), [
      'Now',
      '—CPU',
      '34%Memory',
      '—Upload',
      '—Download',
    ])
    rerender(graph({ history: hour(2), at: NOW + STEP }))
    assert.deepEqual(words(), [])
  })

  it('U4 reads the nearest moment by pointer, finger and keys, and Escape ends it', () => {
    const above: string[] = []
    render(<div onKeyDown={(event) => above.push(event.key)}>{graph()}</div>)
    const area = plot()
    area.getBoundingClientRect = (): DOMRect =>
      ({ left: 100, width: 290, top: 0, height: 104 }) as DOMRect
    assert.equal(box(), undefined)
    // 29 steps of 10 px: the tenth reading is at 100 px.
    fireEvent.pointerMove(area, { clientX: 203, pointerType: 'mouse' })
    assert.deepEqual(box(), [
      '38 min ago',
      '10%CPU',
      '34%Memory',
      '1.7 MbpsUpload',
      '26 kbpsDownload',
    ])
    assert(!isOff(all('.m-load__hair')[0]!))
    assert.match(all('.m-load__hair')[0]!.style.left, /^34\.48/)
    fireEvent.pointerLeave(area, { pointerType: 'mouse' })
    assert.equal(box(), undefined, 'the mouse left')
    // A finger that lifts leaves the box; one elsewhere takes it away.
    fireEvent.pointerDown(area, { clientX: 390, pointerType: 'touch' })
    fireEvent.pointerLeave(area, { pointerType: 'touch' })
    assert.equal(box()![0], 'Now')
    fireEvent.pointerDown(document.body, { pointerType: 'touch' })
    assert.equal(box(), undefined)

    const press = (name: string, more = {}): boolean =>
      fireEvent.keyDown(area, { key: name, ...more })
    act(() => area.focus())
    press('Escape')
    assert.deepEqual(above.splice(0), ['Escape'], 'nothing read: not its own')
    press('ArrowLeft')
    assert.equal(box()![0], 'Now', 'the first press starts at the latest')
    press('ArrowLeft')
    press('ArrowLeft')
    assert.equal(box()![0], '4 min ago')
    press('ArrowRight')
    assert.equal(box()![0], '2 min ago')
    press('Home')
    press('ArrowLeft')
    assert.deepEqual(box()!.slice(0, 2), ['58 min ago', '0.0%CPU'])
    press('End')
    press('ArrowRight')
    assert.equal(box()![0], 'Now')
    assert(press('ArrowLeft', { altKey: true }), 'the browser’s Back')
    assert.equal(box()![0], 'Now')
    above.length = 0
    press('Escape')
    assert.equal(box(), undefined)
    assert.deepEqual(above, [], 'this Escape only ended the reading')
    press('Escape')
    assert.deepEqual(above, ['Escape'])
    press('ArrowRight')
    act(() => area.blur())
    assert.equal(box(), undefined, 'focus left')
  })

  it('U4 one row of switches turns lines on and off in every graph, Network both of its lines and the right scale', () => {
    render(
      <>
        <LoadKeys label="Last hour" />
        <LoadKeys label="Show in the graph" />
        {graph()}
        <LoadGraph name="quarry" history={hour(4)} at={NOW} />
      </>,
    )
    const first = within(screen.getByRole('group', { name: 'Last hour' }))
    const second = within(
      screen.getByRole('group', { name: 'Show in the graph' }),
    )
    const press = (name: string): void =>
      void fireEvent.click(first.getByRole('button', { name }))
    const off = (line: string): boolean[] => lines(line).map(isOff)
    /** Each graph's left scale, then its right. */
    const scales = (): boolean[] => all('.m-load__axis').map(isOff)
    press('Network')
    assert.deepEqual(off('sent'), [true, true])
    assert.deepEqual(off('received'), [true, true])
    assert.deepEqual(off('cpu'), [false, false])
    assert.deepEqual(scales(), [false, true, false, true])
    assert.equal(
      second
        .getByRole('button', { name: 'Network' })
        .getAttribute('aria-pressed'),
      'false',
      'the other row follows',
    )
    fireEvent.keyDown(plot(), { key: 'End' })
    assert.deepEqual(box(), ['Now', '29%CPU', '34%Memory'])
    press('CPU')
    assert.deepEqual(off('cpu'), [true, true])
    assert.deepEqual(scales(), [false, true, false, true], 'memory uses it')
    assert.deepEqual(words(), [])
    press('Memory')
    assert.deepEqual(scales(), [true, true, true, true])
    const none = 'Turn on CPU, memory or network to see its line.'
    assert.deepEqual(words(), [none, none])
    assert.equal(box(), undefined, 'nothing to read')
    press('Network')
    assert.deepEqual(off('sent'), [false, false])
    assert.deepEqual(words(), [])
  })

  it('U4 the Network key has upload’s stroke over download’s, an arrow at the right of each', () => {
    render(<LoadKeys label="Last hour" />)
    const pair = [...key('Network').querySelectorAll('.m-load__pair > span')]
    assert.deepEqual(
      pair.map((row) => [
        row.firstElementChild!.getAttribute('data-line'),
        row.lastChild!.textContent,
      ]),
      [
        ['sent', '↑'],
        ['received', '↓'],
      ],
    )
    for (const [name, line] of [
      ['CPU', 'cpu'],
      ['Memory', 'memory'],
    ] as const)
      assert.equal(
        key(name).querySelector('.m-load__stroke')!.getAttribute('data-line'),
        line,
      )
  })

  it('U4 draws again only as a reading arrives, which slides the lines a step; ages alone and a reading sent again draw nothing', () => {
    /** What React last gave the plot: another object each time it is drawn. */
    const given = (): unknown =>
      Object.entries(plot()).find(([name]) =>
        name.startsWith('__reactProps'),
      )![1]
    const { rerender } = render(graph({}))
    const run = (): HTMLElement => all('.m-load__run')[0]!
    const slides = (): boolean => run().matches('.m-load__run--slides')
    const path = (): string =>
      lines('cpu')[0]!.querySelector('path')!.getAttribute('d')!
    const before = path()
    const label = plot().getAttribute('aria-label')
    assert(!slides(), 'a page that opens slides nothing')
    const first = given()
    rerender(graph({ history: hour(30, 50) }))
    rerender(graph({ history: hour(30, 80), at: NOW + 40 }))
    rerender(graph({ history: hour(30, 81), at: NOW - 40 }))
    assert(given() === first, 'the page drew alone')
    assert.equal(path(), before)
    // A new reading, the oldest gone: the line still runs out to the left.
    const next = hour(30, 5).map(
      ([age, , ...rest], n): LoadPoint => [age, n + 1, ...rest],
    )
    const old = run()
    rerender(graph({ history: next, at: NOW + STEP }))
    assert(given() !== first)
    assert.notEqual(run(), old, 'its slide starts anew')
    assert(slides())
    assert.equal(run().style.getPropertyValue('--m-load-slide'), '10.34px')
    assert(path().startsWith('M-10.3 100.0L0.0 99.0L'), path().slice(0, 40))
    assert.notEqual(plot().getAttribute('aria-label'), label)
    // Turning a line off starts no slide.
    const settled = run()
    render(<LoadKeys label="Last hour" />)
    fireEvent.click(key('Memory'))
    assert.equal(run(), settled)
    // The oldest reading ages out with none arriving: drawn again, not slid.
    const last = given()
    rerender(graph({ history: next.slice(1), at: NOW + STEP }))
    assert(given() !== last)
    assert.equal(run(), settled)
  })

  it('U4 a node’s first time to compare slides nothing, nor does a master’s clock set back', () => {
    const { rerender } = render(graph({ at: undefined }))
    rerender(graph({ at: NOW }))
    const slides = (): boolean => all('.m-load__run--slides').length > 0
    assert(!slides())
    rerender(graph({ at: NOW - 10 * STEP }))
    assert(!slides())
    rerender(graph({ at: NOW }))
    assert(slides())
  })

  it('U4 a new scale is a keyed swap of the right scale and its lines; the left ones stay', () => {
    const { rerender } = render(graph())
    const scaled = (): HTMLElement[] => all('.m-load__scale, .m-load__scaled')
    const was = scaled()
    assert.equal(was.length, 2)
    rerender(graph({ history: hour(30, 5), at: NOW + STEP }))
    assert.deepEqual(scaled(), was, 'the same scale')
    rerender(graph({ history: hour(30, 5, 340_000), at: NOW + 2 * STEP }))
    const next = scaled().filter((e) => e.closest('[data-ghost]') == null)
    assert.equal(next.length, 2)
    for (const element of next) {
      assert(!was.includes(element))
      assert(element.matches('.m-resize > .m-arrive'), 'it fades in')
    }
    assert.equal(
      next.find((e) => e.matches('.m-load__scale'))!.textContent,
      '500 Mbps250 Mbps0',
    )
  })

  it('U4 the offline, loading and failed forms stand in the graph’s place, and loading never says the lines grow', () => {
    const grow = /lines grow/
    const { rerender } = render(graph({ history: [], loading: true }))
    const form = (): HTMLElement =>
      all('.m-resize > .m-swap:not([data-ghost]) > .m-load__still')[0]!
    assert.equal(form().getAttribute('role'), 'status')
    assert(form().querySelector('.m-skel') != null)
    assert.equal(screen.queryByText(grow), null)
    const asked: string[] = []
    const failed = (message: string, by: string): LoadGraphProps['failed'] => ({
      message,
      retry: () => asked.push(by),
    })
    rerender(graph({ history: [], failed: failed('Locked', 'first') }))
    assert.equal(form().getAttribute('role'), 'alert')
    within(form()).getByText('The last hour could not be read: Locked')
    rerender(graph({ history: [], failed: failed('Locked', 'second') }))
    fireEvent.click(within(form()).getByRole('button', { name: 'Retry' }))
    assert.deepEqual(asked, ['second'])
    rerender(graph({ offline: true }))
    assert.equal(form().textContent, 'No readings while the node is offline.')
    assert.equal(screen.queryByText(grow), null)
    const kept = form()
    rerender(graph({ offline: true, history: hour(12), at: undefined }))
    assert.equal(form(), kept)
    rerender(graph())
    plot()
  })
})
