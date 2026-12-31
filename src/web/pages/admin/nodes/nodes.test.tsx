import assert from 'node:assert/strict'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import {
  asNodeCard,
  asNodeTypes,
  NODE_CARDS_PATH,
  SPACES_REGIONS,
} from '../../../../shared/api/nodes.js'
import { spacesRegions } from '../../../../master/cloud/regions.js'
import { nodeInfo, until } from '../../../test/render.js'
import { crumbs, heading, text } from '../../../test/projects.js'
import {
  collapses,
  conditionerView,
  held,
  hostNode,
  isBusy,
  labelsShown,
  linuxNode,
  nodeHour,
  nodeReading,
  nodeTypes,
  openNodes,
  PATHS,
  pending,
  revealOf,
  setLabels,
  swaps,
  workerNode,
} from '../../../test/nodes.js'
import { asPairAnswer } from '../../../../shared/api/conditioners.js'
import {
  conditionerAddress,
  nodeAddress,
  nodeFacts,
  nodeKind,
  nodePlatform,
  nodeSummary,
  nodeTools,
} from './nodeCards.js'
import { monitorFigures, Network } from './monitor.js'
import { nodesPoll } from './Nodes.js'
import { nodeTypeSummary } from './nodeTypes.js'
import {
  conditionerBridges,
  conditionerInstallCommand,
  installCommand,
  InstallStep,
  listOf,
} from './parts.js'

afterEach(() => cleanup())

/** A node's card by its name. */
const card = (name: string): HTMLElement =>
  screen.getByRole('article', { name })

describe('Nodes', () => {
  it('shows each node’s status, summary, activity, Xcodes, tools and checklist', async () => {
    openNodes()
    await heading('Nodes')
    assert.deepEqual(crumbs(), ['Mason Master', 'Nodes'])
    screen.getByText('The computers connected to this master, and the host.')
    await screen.findByRole('article', { name: 'bern' })
    const bern = card('bern')
    within(bern).getByText(
      'worker · macOS arm64 · type macos-arm64 · 2 slots · setup, mac-signing',
    )
    within(bern).getByText('Idle', { selector: '.m-status' })
    assert.equal(
      text(
        within(bern).getByText('Now', { selector: 'dt' }).nextElementSibling,
      ),
      'Idle · Mason 0.6.0 · macOS 15.1 arm64 · 120.4 GB free',
    )
    within(bern).getByText('26.1, 16.4')
    within(bern).getByText('node 24.1 · java 21 · ruby 3.3 · cocoapods 1.16.2')
    within(bern).getByRole('heading', { name: 'Checklist' })
    within(bern).getByRole('img', { name: 'Done' })
    within(bern).getByText('Xcode 26.1 installed')
    within(bern).getByRole('img', { name: 'To do' })
    within(bern).getByText('Accept the Android SDK licences')
    const android = card('mason-android-1771')
    within(android).getByText(
      'worker · Linux x64 · type linux-x64 · 1 slot · android',
    )
    within(android).getByText('Busy', { selector: '.m-status' })
    const run = within(android).getByRole('link', {
      name: 'ec24b917 build-android',
    })
    assert.equal(run.getAttribute('href'), '/runs/ec24b917')
    assert.equal(
      text(
        within(android).getByText('Now', { selector: 'dt' }).nextElementSibling,
      ),
      'Running ec24b917 build-android · Mason 0.6.0 · Linux 24.04 x64 · 48.2 GB free',
    )
    assert.equal(within(android).queryByText('Xcode'), null)
    assert.equal(within(android).queryByText('Checklist'), null)
  })

  it('reads a node’s inventory loosely and words it', () => {
    const node = asNodeCard({
      ...workerNode(),
      inventory: { os: 'plan9', freeDisk: 512 },
      checklist: [{ text: 'Old step' }, 'not an item', { id: 'x' }],
    })
    assert.deepEqual(node.checklist, [
      { title: 'Old step', done: false },
      { id: 'x', title: '', done: false },
    ])
    assert.deepEqual(nodeFacts(node), ['Mason 0.6.0', 'plan9', '512 B free'])
    const bare = asNodeCard({
      ...workerNode({ version: '' }),
      inventory: 'nonsense',
    })
    assert.equal(bare.inventory, undefined)
    assert.deepEqual(nodeFacts(bare), [])
    assert.equal(nodePlatform(node), 'plan9')
    assert.equal(nodePlatform(bare), '')
    assert.equal(
      nodePlatform(
        workerNode({ inventory: { arch: 'arm64', xcodes: [], tools: {} } }),
      ),
      'arm64',
      'an architecture without a system',
    )
    assert.equal(nodeKind(hostNode()), 'Host')
    assert.equal(nodeKind(workerNode()), 'Worker')
    assert.equal(nodeAddress(workerNode()), '192.168.1.20:9310')
    assert.equal(nodeAddress(workerNode({ host: 'fd00::1' })), '[fd00::1]:9310')
    assert.equal(
      nodeAddress(workerNode({ host: 'fe80::1%en0' })),
      '[fe80::1%en0]:9310',
    )
    assert.equal(
      nodeAddress(workerNode({ host: 'nomac:abc123' })),
      'nomac:abc123:9310',
    )
    assert.equal(
      nodeAddress(workerNode({ host: 'machine:bench-1' })),
      'machine:bench-1:9310',
    )
    assert.equal(
      nodeAddress(workerNode({ host: 'in-process', port: 0 })),
      'This master (in process)',
    )
    assert.equal(
      nodeSummary(hostNode()),
      'host',
      'a host has no type, slots or labels',
    )
    assert.equal(
      nodeSummary(workerNode({ slots: 1, labels: [] })),
      'worker · macOS arm64 · type macos-arm64 · 1 slot',
    )
    assert.equal(
      nodeSummary(workerNode({ slots: 0, labels: ['setup'] })),
      'worker · macOS arm64 · type macos-arm64 · disabled · setup',
      'a worker with no slots is disabled',
    )
    assert.equal(
      nodeTools({
        a: ['1'],
        b: '2',
        c: null,
        d: { version: 3 },
        e: [],
        f: ['6'],
        g: ['7'],
        h: ['8'],
        i: ['9'],
      }),
      'a 1 · b 2 · d 3 · f 6 · g 7 · h 8',
    )
    assert.deepEqual(listOf(' a, b,,a , c '), ['a', 'b', 'c'])
    assert.deepEqual(SPACES_REGIONS, spacesRegions)
    assert.equal(
      installCommand({ repository: 'EdgeApp/mason', version: '1.2.3' }, 'host'),
      'curl -fsSL https://github.com/EdgeApp/mason/releases/download/v1.2.3/install.sh | bash -s -- --version 1.2.3 host',
    )
  })

  it('shows a Windows worker and a host by their glyphs, and a host as offline', async () => {
    openNodes({
      [PATHS.nodes]: [
        linuxNode({
          name: 'win',
          fingerprint: 'w',
          inventory: { os: 'windows', xcodes: [], tools: {} },
        }),
        hostNode(),
      ],
    })
    const win = await screen.findByRole('article', { name: 'win' })
    assert.ok(win.querySelector('.m-glyphbox .m-icon'))
    const host = card('builds')
    within(host).getByText('host')
    within(host).getByText('Offline', { selector: '.m-status' })
  })

  it('loads, fails with Retry, and says when no nodes are paired', async () => {
    const app = openNodes({ [PATHS.nodes]: pending })
    await heading('Nodes')
    await screen.findByLabelText('Loading the nodes')
    cleanup()
    const failing = openNodes({
      [PATHS.nodes]: { status: 500, body: { error: 'The registry is locked' } },
    })
    await screen.findByText(
      /The nodes could not be read: The registry is locked/,
    )
    failing.node.set(PATHS.nodes, [])
    const nodesSection = screen.getByRole('region', { name: 'Nodes' })
    fireEvent.click(within(nodesSection).getByRole('button', { name: 'Retry' }))
    await screen.findByText('No nodes are paired.')
    screen.getByText(
      'Install Mason as a worker on a Mac or Linux machine, then pair it here.',
    )
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Nodes' })).getByRole(
        'button',
        { name: 'Pair a node' },
      ),
    )
    await screen.findByRole('dialog', { name: 'Pair a node' })
    void app
  })

  it('lists the node types with what each installs, and links to Settings', async () => {
    openNodes()
    const types = await screen.findByRole('region', { name: 'Node types' })
    await within(types).findByText('macos-arm64')
    within(types).getByText(
      'Xcode 26.1, 16.4 · Node 24 · 3 Homebrew packages · Docker',
    )
    within(types).getByText('Nothing managed yet')
    assert.equal(
      within(types)
        .getByRole('link', { name: 'Edit in Settings' })
        .getAttribute('href'),
      '/settings#nodeTypes',
    )
    assert.equal(
      nodeTypeSummary({
        node: '24',
        java: '21',
        rust: '1.80',
        python: '3.12',
        go: '1.23',
        ruby: '3.3',
        apt: ['git'],
        dnf: ['make'],
        android: ['platforms;android-35'],
        xcode: [],
      }),
      'Node 24 · Java 21 · Rust 1.80 · Python 3.12 · Go 1.23 · Ruby 3.3 · 2 Linux packages · 1 Android package',
    )
    assert.deepEqual(
      asNodeTypes({ broken: { software: 'no' }, ...nodeTypes }).broken,
      {},
    )
  })

  it('loads, fails with Retry, and says when there are no node types', async () => {
    const app = openNodes({
      [PATHS.types]: { status: 500, body: { error: 'Settings are locked' } },
    })
    const types = await screen.findByRole('region', { name: 'Node types' })
    await within(types).findByText(
      /The node types could not be read: Settings are locked/,
    )
    app.node.set(PATHS.types, {})
    fireEvent.click(within(types).getByRole('button', { name: 'Retry' }))
    await within(types).findByText('None yet.')
    cleanup()
    openNodes({ [PATHS.types]: pending })
    await screen.findByLabelText('Loading the node types')
  })

  it('reads the nodes again on a status event', async () => {
    const app = openNodes()
    await screen.findByRole('article', { name: 'bern' })
    const reads = (): number =>
      app.node.requests.filter((r) => r === `GET ${NODE_CARDS_PATH}`).length
    const before = reads()
    act(() => app.invalidations.invalidate('status'))
    await until(() => reads() > before, 'the nodes read again')
  })
})

describe('The Nodes page’s cards', () => {
  it('U14 stand in one column that ends with Host, then Host storage, and read no pool, budget or VM host', async () => {
    const app = openNodes({ [PATHS.conditioners]: [conditionerView()] })
    await screen.findByRole('region', { name: 'Host storage' })
    await screen.findByRole('article', { name: 'bern' })
    await screen.findByRole('article', { name: 'UDM lab' })
    assert.deepEqual(
      [...document.querySelectorAll('.m-card h2')].map((title) => text(title)),
      [
        'bern',
        'mason-android-1771',
        'UDM conditioners',
        'Cloud nodes',
        'Node types',
        'Host',
        'Host storage',
      ],
    )
    assert.equal(document.querySelector('.m-split'), null)
    for (const path of [PATHS.pools, PATHS.budget, PATHS.vmHosts])
      assert(!app.node.requests.includes(`GET ${path}`), path)
  })

  it('draws a node’s card again when its read answers, not when the page draws', async () => {
    const app = openNodes({ [PATHS.nodes]: [workerNode()] })
    const card = await screen.findByRole('article', { name: 'bern' })
    /** What React last gave the card: another object each time it is drawn. */
    const drawn = (): unknown =>
      Object.entries(card).find(([name]) => name.startsWith('__reactProps'))![1]
    await screen.findByRole('region', { name: 'Host storage' })
    const first = drawn()
    assert(first != null)
    fireEvent.click(within(card).getByRole('button', { name: 'Edit bern' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
    assert(drawn() === first, 'the page drew alone')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    app.node.set(PATHS.nodes, [workerNode({ status: 'busy' })])
    act(() => app.invalidations.invalidate('status'))
    await within(card).findByText('Busy', { selector: '.m-status' })
    assert(drawn() !== first, 'its read answered')
  })

  it('U14 a paired node’s card grows in and collapses, and so does the empty card, each unclipped at rest', async () => {
    const app = openNodes({ [PATHS.nodes]: [] })
    const empty = await screen.findByText('No nodes are paired.')
    const again = (nodes: unknown[]) => (): void => {
      app.node.set(PATHS.nodes, nodes)
      act(() => app.invalidations.invalidate('status'))
    }
    assert(revealOf(empty).matches('.m-grow--unclipped[data-open]'))
    await collapses(
      revealOf(empty),
      again([workerNode()]),
      () => screen.queryByText('No nodes are paired.') == null,
    )
    const reveal = (
      await screen.findByRole('article', { name: 'bern' })
    ).closest<HTMLElement>('.m-grow--unclipped')!
    await until(() => reveal.hasAttribute('data-open'), 'the card grown in')
    await collapses(
      reveal,
      again([]),
      () => screen.queryByRole('article', { name: 'bern' }) == null,
    )
    await screen.findByText('No nodes are paired.')
  })

  it('U14 a node’s card eases as its status changes: its pill, its lines keyed by their text, a checklist item in and out', async () => {
    const app = openNodes({ [PATHS.nodes]: [workerNode()] })
    await screen.findByRole('article', { name: 'bern' })
    const bern = card('bern')
    const pill = bern.querySelector('header .m-resize--width')!
    const lines = (): Element[] => [
      bern.querySelector('header .m-swap')!,
      ...bern.querySelectorAll('dd .m-swap'),
    ]
    const before = lines()
    assert.equal(before.length, 4, 'the summary, Now, Xcode and Tools')
    // An item's mark is in a Resize, which cross-fades the old with the new.
    assert(
      within(bern)
        .getByRole('img', { name: 'To do' })
        .matches('.m-resize--width > .m-arrive'),
    )
    const item = within(bern).getByText('Xcode 26.1 installed')
    await collapses(
      revealOf(item),
      () => {
        app.node.set(PATHS.nodes, [
          workerNode({
            status: 'busy',
            stage: 'ec24b917 build-android',
            slots: 3,
            checklist: [{ id: 'android', title: 'Accept', done: true }],
          }),
        ])
        act(() => app.invalidations.invalidate('status'))
      },
      () => within(bern).queryByText('Xcode 26.1 installed') == null,
    )
    within(pill as HTMLElement).getByText('Busy')
    assert(pill.firstElementChild!.matches('.m-arrive'))
    assert.deepEqual(
      lines().map((line, n) => line === before[n]),
      [false, false, true, true],
      'only what changed is drawn again',
    )
    // The list closes whole with its last item.
    await collapses(
      revealOf(within(bern).getByRole('heading', { name: 'Checklist' })),
      () => {
        app.node.set(PATHS.nodes, [
          workerNode({
            checklist: [],
            inventory: { os: 'macos', xcodes: [], tools: {} },
          }),
        ])
        act(() => app.invalidations.invalidate('status'))
      },
      () => within(bern).queryByText('Accept') == null,
    )
    assert.equal(bern.querySelectorAll('dt').length, 1)
  })

  it('U14 the nodes, cloud nodes and node types swap from loading to what was read inside a Resize', async () => {
    openNodes({
      [PATHS.nodes]: pending,
      [PATHS.cloudNodes]: pending,
      [PATHS.types]: pending,
    })
    for (const label of [
      'Loading the nodes',
      'Loading the cloud nodes',
      'Loading the node types',
    ])
      assert(swaps(await screen.findByLabelText(label)), label)
  })
})

describe('How busy each node is', () => {
  const poll = nodesPoll.ms
  beforeEach(() => {
    nodesPoll.ms = 30
  })
  afterEach(() => {
    nodesPoll.ms = poll
    delete (document as { hidden?: boolean }).hidden
  })
  /** A node's table, by its name. */
  const table = (name: string): HTMLElement =>
    within(card(name)).getByRole('table', { name: `How busy ${name} is` })
  /** What its CPU, Memory and Network cells read, two lines run together. */
  const figures = (name: string): string[] =>
    [...table(name).querySelectorAll('td')].map(
      (cell) => cell.textContent ?? '',
    )
  /** The names of its figures. */
  const names = (name: string): Array<string | null> =>
    within(table(name))
      .queryAllByRole('img')
      .map((part) => part.getAttribute('aria-label'))
  const reads = (app: ReturnType<typeof openNodes>): number =>
    app.node.requests.filter((r) => r === `GET ${NODE_CARDS_PATH}`).length
  const wait = async (ms: number): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms))
    })
  }

  it('U6 ends every card with the table: a worker, a busy Linux node and the host, and dashes for a node with no reading', async () => {
    openNodes({
      [PATHS.nodes]: [
        workerNode({ monitor: nodeReading() }),
        linuxNode({
          monitor: nodeReading({
            cpuPercent: 91,
            load: [12.44, 10.8, 11.2],
            memoryTotalBytes: 7.76 * 2 ** 30,
          }),
        }),
        hostNode({
          status: 'idle',
          monitor: nodeReading({
            cpuPercent: undefined,
            receivedKbps: undefined,
            sentKbps: undefined,
          }),
        }),
        workerNode({ id: 9, fingerprint: 'fp-new', name: 'quarry' }),
        workerNode({
          id: 10,
          fingerprint: 'fp-off',
          name: 'slate',
          connected: false,
          status: 'offline',
        }),
      ],
    })
    await screen.findByRole('article', { name: 'bern' })
    for (const name of [
      'bern',
      'mason-android-1771',
      'builds',
      'quarry',
      'slate',
    ]) {
      assert.deepEqual(
        within(table(name))
          .getAllByRole('columnheader')
          .map((heading) => heading.textContent),
        ['CPU', 'Memory', 'Network'],
        name,
      )
      assert.equal(within(table(name)).getAllByRole('row').length, 2, name)
      const last = card(name).lastElementChild!
      assert(last.matches('.m-nodes__monitor'), 'last in its card')
      assert(last.contains(table(name)))
    }
    assert.deepEqual(figures('bern'), [
      '12%1.9 2.8 2.4',
      '8%Disk 61%',
      '↓ 26 kbps↑ 1.7 Mbps',
    ])
    assert.deepEqual(names('bern'), [
      'CPU 12%, peak 48% in the last 2 minutes',
      'Load average: 1.9 over 1 minute, 2.8 over 5 minutes, 2.4 over 15 minutes',
      'Memory 5.4 of 64 GB',
      'Receives 26 kbps',
      'Sends 1.7 Mbps',
    ])
    assert.equal(figures('mason-android-1771')[0], '91%12.4 10.8 11.2')
    assert.equal(names('mason-android-1771')[2], 'Memory 5.4 of 7.8 GB')
    assert.deepEqual(figures('builds'), ['—1.9 2.8 2.4', '8%Disk 61%', '—'])
    for (const name of ['quarry', 'slate']) {
      assert.deepEqual(figures(name), ['—', '—', '—'], name)
      assert.deepEqual(names(name), [], name)
    }
  })

  it('U6 reads again by itself: a new reading replaces its own figure alone, the second lines go with none and come with the first', async () => {
    const app = openNodes({
      [PATHS.nodes]: [workerNode({ monitor: nodeReading() })],
    })
    await screen.findByRole('article', { name: 'bern' })
    const bern = card('bern')
    const part = (value: string): Element | undefined =>
      [...table('bern').querySelectorAll('.m-arrive')].findLast(
        (line) => line.textContent === value,
      )
    const kept = ['8%', '61%', '1.9', '2.4', '↓ 26 kbps'].map(
      (value) => [value, part(value)] as const,
    )
    assert(kept.every(([, element]) => element != null))
    const cpu = part('12%')
    app.node.set(PATHS.nodes, [
      workerNode({
        monitor: nodeReading({ cpuPercent: 97, load: [1.9, 3.1, 2.44] }),
      }),
    ])
    await until(() => part('97%') != null, 'the new CPU')
    assert.notEqual(part('97%'), cpu)
    assert(part('3.1') != null)
    for (const [value, element] of kept)
      assert.equal(part(value), element, `${value} stays`)
    const lines = (): HTMLElement[] => [
      ...table('bern').querySelectorAll<HTMLElement>('.m-grow'),
    ]
    assert.equal(lines().length, 3)
    await collapses(
      lines()[0]!,
      () => app.node.set(PATHS.nodes, [workerNode()]),
      () => figures('bern')[0] === '—',
    )
    await until(() => figures('bern').join() === '—,—,—', 'dashes')
    app.node.set(PATHS.nodes, [workerNode({ monitor: nodeReading() })])
    await until(() => figures('bern')[0] === '12%1.9 2.8 2.4', 'figures again')
    assert(lines().every((line) => line.hasAttribute('data-open')))
    assert.equal(card('bern'), bern, 'the same card throughout')
  })

  it('U6 reads nothing while the page is hidden, and keeps the cards under the reason when a later read fails', async () => {
    const app = openNodes({
      [PATHS.nodes]: [workerNode({ monitor: nodeReading() })],
    })
    await screen.findByRole('article', { name: 'bern' })
    await until(() => reads(app) > 2, 'the nodes read again')
    const hide = (hidden: boolean): void => {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => hidden,
      })
      act(() => {
        document.dispatchEvent(new window.Event('visibilitychange'))
      })
    }
    hide(true)
    await wait(30)
    const before = reads(app)
    await wait(200)
    assert.equal(reads(app), before, 'none while hidden')
    app.node.set(PATHS.nodes, { status: 500, body: { error: 'Locked' } })
    hide(false)
    await until(() => reads(app) > before + 1, 'read and failed, twice')
    assert.equal(figures('bern')[0], '12%1.9 2.8 2.4')
    const reason = screen.getByText('The nodes could not be read: Locked')
    const grown = reason.closest<HTMLElement>('.m-grow')!
    assert(grown.hasAttribute('data-open'), 'the reason has grown in')
    const bern = card('bern')
    assert(
      grown.compareDocumentPosition(bern) & Node.DOCUMENT_POSITION_FOLLOWING,
      'above the cards',
    )
    const told = within(grown).getByRole('alert')
    assert(told.contains(reason), 'it is told')
    const retry = within(grown).getByRole('button', { name: 'Retry' })
    retry.focus()
    const failed = reads(app)
    await until(() => reads(app) > failed + 1, 'failed the same way, twice')
    assert(reason.isConnected, 'the same reason is not drawn again')
    app.node.set(PATHS.nodes, { status: 403, body: { error: 'Refused' } })
    const refused = 'The nodes could not be read: Refused'
    await until(() => screen.queryByText(refused) != null, 'the new reason')
    assert(!reason.isConnected, 'another reason is drawn anew, to cross-fade')
    assert(swaps(screen.getByText(refused)))
    assert.equal(within(grown).getAllByRole('alert').length, 1, 'told once')
    assert(document.activeElement === retry, 'Retry stays, and keeps focus')
    const asked = reads(app)
    await wait(200)
    assert.equal(reads(app), asked, 'a refusal ends the polling')
    await collapses(
      grown,
      () => {
        app.node.set(PATHS.nodes, [
          workerNode({ monitor: nodeReading({ cpuPercent: 50 }) }),
        ])
        fireEvent.click(within(grown).getByRole('button', { name: 'Retry' }))
      },
      () => screen.queryByText(refused) == null,
    )
    await until(() => figures('bern')[0]!.startsWith('50%'), 'read once more')
    assert.equal(card('bern'), bern, 'the same card throughout')
  })

  it('U6 keeps what is typed in an open sheet as the nodes are read again', async () => {
    const app = openNodes({ [PATHS.nodes]: [workerNode()] })
    await screen.findByRole('article', { name: 'bern' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit bern' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
    const field = within(sheet).getByLabelText<HTMLInputElement>(/^Name/)
    fireEvent.change(field, { target: { value: 'berne' } })
    const before = reads(app)
    app.node.set(PATHS.nodes, [workerNode({ monitor: nodeReading() })])
    await until(() => figures('bern')[0]!.startsWith('12%'), 'a new reading')
    assert(reads(app) > before)
    assert.equal(field.value, 'berne')
    assert(field.isConnected)
  })
})

describe('Each node’s last hour of load', () => {
  const OFFLINE = 'No readings while the node is offline.'
  const group = (): HTMLElement =>
    screen.getByRole('group', { name: 'Last hour' })
  const plot = (name: string): HTMLElement | null =>
    within(card(name)).queryByRole('group', {
      name: new RegExp(`^Load of ${name} over the last hour`),
    })
  const strokes = (scope: ParentNode): Array<string | null> =>
    [...scope.querySelectorAll('.m-load__stroke')].map((stroke) =>
      stroke.getAttribute('data-line'),
    )
  const quarry = workerNode({
    id: 9,
    fingerprint: 'fp-new',
    name: 'quarry',
    history: nodeHour(1),
  })

  it('U5 a worker, a busy node, one just paired and the host each have the graph after their facts, an offline one the words', async () => {
    openNodes({
      [PATHS.nodes]: [
        workerNode({ monitor: nodeReading(), history: nodeHour() }),
        linuxNode({ monitor: nodeReading(), history: nodeHour(12) }),
        hostNode({
          status: 'idle',
          monitor: nodeReading(),
          history: nodeHour(),
        }),
        quarry,
        workerNode({
          id: 10,
          fingerprint: 'fp-off',
          name: 'slate',
          connected: false,
          status: 'offline',
          history: nodeHour(5),
        }),
      ],
    })
    await screen.findByRole('article', { name: 'bern' })
    for (const name of ['bern', 'mason-android-1771', 'builds', 'quarry']) {
      const body = plot(name)!.closest('.m-nodes__body')!
      assert(body.previousElementSibling!.matches('header'), name)
      assert(body.nextElementSibling!.matches('.m-nodes__monitor'), name)
      assert(body.firstElementChild!.matches('.m-nodes__facts'), name)
      assert(body.lastElementChild!.contains(plot(name)), name)
      assert.equal(within(card(name)).queryByText(OFFLINE), null)
    }
    assert.match(
      plot('bern')!.getAttribute('aria-label')!,
      /Latest: CPU 12%, memory 8\.4%, upload 1\.7 Mbps, download 26 kbps\./,
    )
    assert.equal(plot('slate'), null)
    const words = within(card('slate')).getByText(OFFLINE)
    assert(words.closest('.m-nodes__body') != null && swaps(words))
  })

  it('U5 the table has each line’s stroke by its heading or its figure', async () => {
    openNodes({ [PATHS.nodes]: [workerNode({ monitor: nodeReading() })] })
    await screen.findByRole('article', { name: 'bern' })
    const table = within(card('bern')).getByRole('table')
    const [cpu, memory, network] = table.querySelectorAll('th')
    assert.deepEqual(
      [cpu, memory, network].map((cell) => strokes(cell!)),
      [['cpu'], ['memory'], []],
    )
    assert.deepEqual(strokes(table.querySelector('tbody')!), [
      'received',
      'sent',
    ])
    // The VMs tab's cell, which has no graph to name.
    const vm = render(<Network figures={monitorFigures(nodeReading())} />)
    assert.deepEqual(strokes(vm.container), [])
  })

  it('U5 one row of switches comes with the first card and goes with the last, under the reason a read failed', async () => {
    const app = openNodes({ [PATHS.nodes]: [] })
    await screen.findByText('No nodes are paired.')
    assert.equal(screen.queryByRole('group', { name: 'Last hour' }), null)
    const again = (nodes: unknown): void => {
      app.node.set(PATHS.nodes, nodes)
      act(() => app.invalidations.invalidate('status'))
    }
    again([workerNode({ history: nodeHour() }), quarry])
    await screen.findByRole('article', { name: 'quarry' })
    const reveal = revealOf(group())
    assert(reveal.hasAttribute('data-open'))
    const network = within(group()).getByRole('button', { name: 'Network' })
    const off = (): number =>
      document.querySelectorAll('.m-load__line[data-off]').length
    fireEvent.click(network)
    assert.equal(off(), 4, 'both of its lines on both cards')
    fireEvent.click(network)
    assert.equal(off(), 0)
    again({ status: 500, body: { error: 'Locked' } })
    const reason = await screen.findByText(
      'The nodes could not be read: Locked',
    )
    const follows = (a: Element, b: Element): boolean =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    assert(follows(reason, group()) && follows(group(), card('bern')))
    again([workerNode({ history: nodeHour() })])
    await until(
      () => screen.queryByRole('article', { name: 'quarry' }) == null,
      'one card left',
    )
    assert(reveal.hasAttribute('data-open'))
    await collapses(
      reveal,
      () => again([]),
      () => screen.queryByRole('group', { name: 'Last hour' }) == null,
    )
  })

  it('U5 a poll with no new reading leaves the graph as it is, and one with a reading slides it', async () => {
    const app = openNodes({
      [PATHS.nodes]: [
        workerNode({ monitor: nodeReading(), history: nodeHour() }),
      ],
    })
    await screen.findByRole('article', { name: 'bern' })
    const run = (): Element => card('bern').querySelector('.m-load__run')!
    const again = (node: object): void => {
      app.node.set(PATHS.nodes, [node])
      act(() => app.invalidations.invalidate('status'))
    }
    const first = run()
    const older = nodeHour().map(([age, ...rest]) => [age + 30, ...rest])
    again({
      ...workerNode({ monitor: nodeReading() }),
      history: older,
      slots: 3,
    })
    await within(card('bern')).findByText(/3 slots/)
    assert.equal(run(), first)
    again(
      workerNode({
        monitor: nodeReading({ at: nodeReading().at + 120_000 }),
        history: nodeHour(),
      }),
    )
    await until(() => run() !== first, 'the new reading drawn')
    assert(run().matches('.m-load__run--slides'))
  })
})

describe('Pair a node', () => {
  /** The sheet, opened, with a worker's address and key typed in. */
  const openPair = async (
    routes: Parameters<typeof openNodes>[0] = {},
  ): Promise<HTMLElement> => {
    openNodes(routes)
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    await within(sheet).findByText('It prints the pairing key.')
    fireEvent.change(within(sheet).getByLabelText('Address and port'), {
      target: { value: '192.168.1.20:9310' },
    })
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: 'mason1:abc' },
    })
    return sheet
  }

  it('M9 sends only what differs from a worker’s defaults: the address and key as shown, a changed or cleared field with both', async () => {
    const cases: Array<
      [
        { type?: string; on?: string[]; other?: string },
        Record<string, unknown>,
      ]
    > = [
      [{}, {}],
      [{ type: 'linux' }, { type: 'linux' }],
      [{ on: ['Builder', 'Setup'], other: ' builder ' }, {}],
      [{ on: ['Setup'], other: '' }, { labels: ['setup'] }],
      [{ on: [], other: 'docker' }, { labels: ['docker'] }],
      [{ type: '' }, { type: '' }],
    ]
    for (const [typed, sent] of cases) {
      const pair = held()
      const sheet = await openPair({ [`POST ${PATHS.nodes}`]: pair.reply })
      if (typed.type != null)
        fireEvent.change(within(sheet).getByLabelText(/^Node type/), {
          target: { value: typed.type },
        })
      if (typed.on != null) setLabels(sheet, typed.on, typed.other ?? '')
      const button = within(sheet).getByRole('button', { name: 'Pair node' })
      fireEvent.click(button)
      await until(() => isBusy(button), 'the busy button')
      assert.deepEqual(
        pair.body(),
        { address: '192.168.1.20:9310', key: 'mason1:abc', ...sent },
        JSON.stringify(typed),
      )
      cleanup()
    }
  })

  it('U15 Pair a node starts on Builder and Setup, and asks before losing a real change only', async () => {
    const sheet = await openPair()
    assert.deepEqual(labelsShown(sheet), {
      offered: ['Builder', 'Setup'],
      on: ['Builder', 'Setup'],
      other: '',
    })
    for (const field of ['Address and port', 'Pairing key'])
      fireEvent.change(within(sheet).getByLabelText(field), {
        target: { value: '' },
      })
    setLabels(sheet, ['Builder'], '')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const asked = await screen.findByRole('alertdialog')
    fireEvent.click(within(asked).getByRole('button', { name: 'Keep editing' }))
    setLabels(sheet, ['Builder', 'Setup'], 'setup')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed, unasked')
  })

  it('M9 collapses Node type and Labels in one Reveal for a conditioner key, cross-fades the intro and install step in keyed swaps, and grows them back with their values', async () => {
    const sheet = await openPair()
    const type = within(sheet).getByLabelText(/^Node type/)
    const reveal = type.closest('.m-grow') as HTMLElement
    assert(reveal.hasAttribute('data-open'))
    assert(reveal.contains(within(sheet).getByLabelText(/^Labels/)))
    assert(reveal.parentElement!.matches('.m-howto > li > div'))
    assert(reveal.querySelector('.m-grow__pad > .m-stack.m-stack--tight'))
    fireEvent.change(type, { target: { value: 'linux' } })
    // The intro and the install step each swap in a keyed .m-swap, so a
    // conditioner's key cross-fades them in their Resize.
    const intro = within(sheet).getByText(/^Add a node, which Mason/)
    const introSwap = intro.parentElement!
    assert(introSwap.matches('.m-resize > .m-swap'))
    const introResize = introSwap.parentElement!
    const step = within(sheet).getByText('Install and start Mason as a worker')
    const stepSwap = step.parentElement!
    assert(stepSwap.matches('.m-howto > li > .m-resize > .m-swap'))
    const stepResize = stepSwap.parentElement!
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: UDM_KEY },
    })
    // Settled at once in jsdom: closed, holding nothing.
    assert(!reveal.hasAttribute('data-open'))
    assert.equal(within(sheet).queryByLabelText(/^Node type/), null)
    assert.equal(within(sheet).queryByLabelText(/^Labels/), null)
    assert(
      introResize.textContent!.startsWith('Add a UDM conditioner'),
      introResize.textContent!,
    )
    assert.match(stepResize.textContent!, /^Install the conditioner/)
    const conditionerIntro = introResize.querySelector(':scope > .m-swap')!
    const conditionerStep = stepResize.querySelector(':scope > .m-swap')!
    assert.notEqual(conditionerIntro, introSwap)
    assert.notEqual(conditionerStep, stepSwap)
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: '' },
    })
    assert(reveal.hasAttribute('data-open'))
    assert.notEqual(
      introResize.querySelector(':scope > .m-swap'),
      conditionerIntro,
    )
    assert.notEqual(
      stepResize.querySelector(':scope > .m-swap'),
      conditionerStep,
    )
    assert.match(introResize.textContent!, /^Add a node, which Mason/)
    assert.equal(
      (within(sheet).getByLabelText(/^Node type/) as HTMLInputElement).value,
      'linux',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder', 'Setup'], ''])
    }
  })

  it('M9 grows a failed pair’s error in, and keeps the host sheets’ install step as before', async () => {
    const sheet = await openPair({
      [`POST ${PATHS.nodes}`]: {
        status: 502,
        body: { error: 'The node did not answer' },
      },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pair node' }))
    const error = await within(sheet).findByText('The node did not answer')
    assert(error.closest('.m-grow[data-open]'))
    // InstallStep, as the host sheets draw it: its body in the step's div.
    const { container } = render(
      <ol className="m-howto">
        <InstallStep release={undefined} role="host" where="Here." />
      </ol>,
    )
    const body = container.querySelector('.m-howto > li > div')!
    assert.match(body.textContent!, /^Install and start Mason as the host/)
    assert.equal(container.querySelector('.m-resize'), null)
  })

  it('shows the install command from the master’s release and pairs with type and labels', async () => {
    const pair = held()
    const app = openNodes({ [`POST ${PATHS.nodes}`]: pair.reply })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    await within(sheet).findByText(
      'curl -fsSL https://github.com/EdgeApp/mason/releases/download/v0.6.0/install.sh | bash -s -- --version 0.6.0 worker',
    )
    within(sheet).getByText('It prints the pairing key.')
    within(sheet).getByText(
      'Add a node, which Mason can use for building, signing, and testing apps, or any other pipeline tasks. Run the following commands to start Mason on a Linux or macOS computer (Windows coming).',
    )
    within(sheet).getByRole('button', {
      name: 'Copy: the worker install command',
    })
    assert.equal(
      (within(sheet).getByLabelText(/^Node type/) as HTMLInputElement).value,
      'on-prem',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Builder', 'Setup'], ''])
    }
    within(sheet).getByText('Builder takes builds. Setup runs setup stages.')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pair node' }))
    await within(sheet).findByText('Enter the node’s address and port.')
    within(sheet).getByText('Enter the pairing key.')
    fireEvent.change(within(sheet).getByLabelText('Address and port'), {
      target: { value: ' 192.168.1.20:9310 ' },
    })
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: 'mason1:abc' },
    })
    fireEvent.change(within(sheet).getByLabelText(/^Node type/), {
      target: { value: 'bad type!' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pair node' }))
    await within(sheet).findByText(
      'Up to 64 letters, digits, dots, dashes and underscores.',
    )
    fireEvent.change(within(sheet).getByLabelText(/^Node type/), {
      target: { value: 'linux-x64' },
    })
    setLabels(sheet, ['Setup'], 'android')
    const button = within(sheet).getByRole('button', { name: 'Pair node' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(pair.body(), {
      address: '192.168.1.20:9310',
      key: 'mason1:abc',
      type: 'linux-x64',
      labels: ['setup', 'android'],
    })
    const reads = app.node.requests.filter(
      (r) => r === `GET ${NODE_CARDS_PATH}`,
    ).length
    pair.answer(201, { name: 'linux-3' })
    await screen.findByText('linux-3 paired')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    await until(
      () =>
        app.node.requests.filter((r) => r === `GET ${NODE_CARDS_PATH}`).length >
        reads,
      'the nodes read again',
    )
  })

  it('keeps a refusal in the sheet, says when there is no release, and asks before discarding', async () => {
    openNodes({
      [PATHS.node]: nodeInfo('master'),
      [`POST ${PATHS.nodes}`]: {
        status: 502,
        body: { error: 'The node did not answer' },
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    await within(sheet).findByText(
      'This master runs no GitHub release of Mason, so there is no install command to give.',
    )
    fireEvent.change(within(sheet).getByLabelText('Address and port'), {
      target: { value: '10.0.0.2:9310' },
    })
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: 'mason1:x' },
    })
    setLabels(sheet, [], '')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pair node' }))
    const error = await within(sheet).findByText('The node did not answer')
    await until(
      () => document.activeElement === error.closest('.m-field__error'),
      'the error focused',
    )
    assert.equal(
      (within(sheet).getByLabelText('Address and port') as HTMLInputElement)
        .value,
      '10.0.0.2:9310',
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const discard = await screen.findByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
  })
})

/** A conditioner's pairing key, as `mason-udm-conditioner pairing-key` prints it. */
const UDM_KEY = `masonudm1:${'h'.repeat(43)}.${'s'.repeat(43)}`

describe('Pair a conditioner', () => {
  it('words the conditioner install command, with the bridges only when they are given', () => {
    const release = { repository: 'EdgeApp/mason', version: '2.0.0' }
    assert.equal(
      conditionerInstallCommand(release, ''),
      'curl -fsSL https://github.com/EdgeApp/mason/releases/download/v2.0.0/install.sh | bash -s -- --version 2.0.0 udm-conditioner',
    )
    assert.equal(
      conditionerInstallCommand(release, 'br5:test1,br6:test2'),
      "curl -fsSL https://github.com/EdgeApp/mason/releases/download/v2.0.0/install.sh | bash -s -- --version 2.0.0 udm-conditioner --ifaces 'br5:test1,br6:test2'",
    )
    assert.deepEqual(conditionerBridges(''), { bridges: '' })
    assert.deepEqual(conditionerBridges(' br5:test1 , br6,, '), {
      bridges: 'br5:test1,br6',
    })
    for (const bad of [
      'br5:a:b',
      ':test1',
      "br5:it's",
      'br5 br6',
      'a'.repeat(16),
    ])
      assert.match(
        (conditionerBridges(bad) as { error: string }).error,
        /is not a bridge\[:label\] entry/,
        bad,
      )
    assert.match(
      (conditionerBridges('br5,br0:lan') as { error: string }).error,
      /^br0 is the main LAN/,
    )
    assert.equal(conditionerAddress(' 10.10.7.1 '), '10.10.7.1:10443')
    assert.equal(conditionerAddress('udm.lan'), 'udm.lan:10443')
    assert.equal(conditionerAddress('[fd00::1]'), '[fd00::1]:10443')
    assert.equal(conditionerAddress('10.10.7.1:10444'), '10.10.7.1:10444')
    assert.equal(conditionerAddress('[fd00::1]:10443'), '[fd00::1]:10443')
    assert.deepEqual(
      asPairAnswer({
        kind: 'udm-conditioner',
        conditioner: { id: 1, name: 'UDM 10.10.7.1' },
      }),
      { name: 'UDM 10.10.7.1' },
    )
    assert.deepEqual(asPairAnswer({ name: 'linux-3', role: 'worker' }), {
      name: 'linux-3',
    })
    assert.deepEqual(asPairAnswer({}), { name: undefined })
  })

  it('adapts the sheet to a masonudm1: key: no type or labels, the gateway’s install step, and :10443 appended', async () => {
    const pair = held()
    const app = openNodes({
      [`POST ${PATHS.nodes}`]: pair.reply,
      [PATHS.conditioners]: [],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    const address = within(sheet).getByLabelText(
      'Address and port',
    ) as HTMLInputElement
    const key = within(sheet).getByLabelText('Pairing key')
    assert.equal(address.placeholder, '192.168.1.20:9310')
    // A worker's key keeps the worker form.
    fireEvent.change(key, { target: { value: 'mason1:abc' } })
    within(sheet).getByLabelText(/^Node type/)
    within(sheet).getByLabelText(/^Labels/)
    within(sheet).getByText('Install and start Mason as a worker')
    within(sheet).getByRole('button', { name: 'Pair node' })
    // A conditioner's key, pasted with spaces around it.
    fireEvent.change(key, { target: { value: ` ${UDM_KEY} ` } })
    assert.equal(within(sheet).queryByLabelText(/^Node type/), null)
    assert.equal(within(sheet).queryByLabelText(/^Labels/), null)
    assert.equal(
      within(sheet).queryByText('Install and start Mason as a worker'),
      null,
    )
    assert.equal(address.placeholder, '10.10.7.1:10443')
    within(sheet).getByText('Install the conditioner')
    within(sheet).getByText(
      'Add a UDM conditioner, which shapes the network of the test devices on the gateway’s test networks. Install it on the gateway, then pair it with the key it prints.',
    )
    assert.match(
      text(sheet),
      /On the gateway \(UDM Pro\), signed in over SSH as root\. It installs the conditioner 0\.6\.0, the master’s version, from GitHub, and starts it as a systemd service\. It runs as root, so it asks for no password\./,
    )
    within(sheet).getByText(
      'A first install needs the bridges. Leave the field empty to upgrade a gateway that already runs the conditioner, 1.x included: setup keeps its interfaces. It prints the pairing key.',
    )
    within(sheet).getByText(
      'curl -fsSL https://github.com/EdgeApp/mason/releases/download/v0.6.0/install.sh | bash -s -- --version 0.6.0 udm-conditioner',
    )
    within(sheet).getByRole('button', {
      name: 'Copy: the conditioner install command',
    })
    const bridges = within(sheet).getByLabelText(
      /^Test network bridges/,
    ) as HTMLInputElement
    assert.equal(bridges.placeholder, 'br5:test1,br6:test2')
    fireEvent.change(bridges, { target: { value: 'br0' } })
    within(sheet).getByText(
      'br0 is the main LAN, which the conditioner never shapes: name only the test networks’ bridges.',
    )
    fireEvent.change(bridges, { target: { value: 'br5:test1,br6:test2' } })
    assert.equal(within(sheet).queryByRole('alert'), null)
    within(sheet).getByText(
      "curl -fsSL https://github.com/EdgeApp/mason/releases/download/v0.6.0/install.sh | bash -s -- --version 0.6.0 udm-conditioner --ifaces 'br5:test1,br6:test2'",
    )
    const button = within(sheet).getByRole('button', {
      name: 'Pair conditioner',
    })
    fireEvent.click(button)
    await within(sheet).findByText('Enter the gateway’s address.')
    fireEvent.change(address, { target: { value: '10.10.1.17' } })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(pair.body(), {
      address: '10.10.1.17:10443',
      key: UDM_KEY,
    })
    const reads = app.node.requests.filter(
      (r) => r === `GET ${PATHS.conditioners}`,
    ).length
    pair.answer(201, {
      kind: 'udm-conditioner',
      conditioner: {
        id: 1,
        name: 'UDM 10.10.1.17',
        host: '10.10.1.17',
        port: 10443,
        certHash: 'h',
        version: '2.0.0',
      },
    })
    await screen.findByText('UDM 10.10.1.17 paired')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    await until(
      () =>
        app.node.requests.filter((r) => r === `GET ${PATHS.conditioners}`)
          .length > reads,
      'the conditioners read again',
    )
  })

  it('sends an address with a port as typed, keeps a refusal, and says when there is no release', async () => {
    const pair = held()
    openNodes({
      [PATHS.node]: nodeInfo('master'),
      [`POST ${PATHS.nodes}`]: pair.reply,
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const sheet = await screen.findByRole('dialog', { name: 'Pair a node' })
    fireEvent.change(within(sheet).getByLabelText('Pairing key'), {
      target: { value: UDM_KEY },
    })
    within(sheet).getByText('Install the conditioner')
    within(sheet).getByText(
      'This master runs no GitHub release of Mason, so there is no install command to give.',
    )
    assert.equal(within(sheet).queryByLabelText(/^Test network bridges/), null)
    fireEvent.change(within(sheet).getByLabelText('Address and port'), {
      target: { value: '10.10.7.1:10444' },
    })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Pair conditioner' }),
    )
    await until(() => pair.body() != null, 'the request')
    assert.deepEqual(pair.body(), { address: '10.10.7.1:10444', key: UDM_KEY })
    pair.answer(409, {
      error:
        'The conditioner at 10.10.7.1:10444 is already paired; run `mason-udm-conditioner --new-key` on the gateway, then pair with the key it prints',
    })
    await within(sheet).findByText(/is already paired; run/)
    // A pairing answer without a name still says it paired.
    cleanup()
    const unnamed = held()
    openNodes({ [`POST ${PATHS.nodes}`]: unnamed.reply })
    fireEvent.click(await screen.findByRole('button', { name: 'Pair a node' }))
    const again = await screen.findByRole('dialog', { name: 'Pair a node' })
    fireEvent.change(within(again).getByLabelText('Pairing key'), {
      target: { value: UDM_KEY },
    })
    fireEvent.change(within(again).getByLabelText('Address and port'), {
      target: { value: '10.10.7.1' },
    })
    fireEvent.click(
      within(again).getByRole('button', { name: 'Pair conditioner' }),
    )
    await until(() => unnamed.body() != null, 'the request')
    unnamed.answer(201, {})
    await screen.findByText('The conditioner paired')
  })
})

describe('Edit a node', () => {
  it('saves a worker’s name, type, labels and slots', async () => {
    const save = held()
    const app = openNodes({
      [`PUT /api/v2/nodes/${encodeURIComponent('mldsa65:bern')}`]: save.reply,
    })
    await screen.findByRole('article', { name: 'bern' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit bern' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
    // What it cannot change comes first, above the name.
    const about = sheet.querySelector('dl[aria-label="About bern"]')!
    assert.deepEqual(
      [...about.querySelectorAll('dt')].map((dt) => [
        text(dt),
        text(dt.nextElementSibling),
      ]),
      [
        ['Kind', 'Worker'],
        ['Platform', 'macOS 15.1 arm64'],
        ['Mason', '0.6.0'],
        ['Address', '192.168.1.20:9310'],
        ['Fingerprint', 'mldsa65:bern'],
      ],
    )
    const name = within(sheet).getByLabelText('Name') as HTMLInputElement
    assert.ok(
      about.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING,
      'the facts come before the name',
    )
    assert.equal(name.value, 'bern')
    assert.equal(
      (within(sheet).getByLabelText(/^Node type/) as HTMLInputElement).value,
      'macos-arm64',
    )
    {
      const { on, other } = labelsShown(sheet)
      assert.deepEqual([on, other], [['Setup'], 'mac-signing'])
    }
    fireEvent.change(name, { target: { value: '  ' } })
    fireEvent.change(within(sheet).getByLabelText(/^Node type/), {
      target: { value: '-bad' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await within(sheet).findByText('Enter a name.')
    within(sheet).getByText(
      'Up to 64 letters, digits, dots, dashes and underscores.',
    )
    fireEvent.change(name, { target: { value: 'bern-2' } })
    fireEvent.change(within(sheet).getByLabelText(/^Node type/), {
      target: { value: '' },
    })
    setLabels(sheet, [], 'mac-signing')
    fireEvent.click(within(sheet).getByRole('button', { name: 'More slots' }))
    const button = within(sheet).getByRole('button', { name: 'Save' })
    fireEvent.click(button)
    await until(() => isBusy(button), 'the busy button')
    assert.deepEqual(save.body(), {
      name: 'bern-2',
      type: '',
      labels: ['mac-signing'],
      slots: 3,
    })
    save.answer(200, { name: 'bern-2' })
    await screen.findByText('bern-2 saved')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    assert.ok(
      app.node.requests.filter((r) => r === `GET ${NODE_CARDS_PATH}`).length >=
        2,
    )
  })

  it('removes a node from its sheet after a confirm, Remove on the left of Cancel and Save, and keeps a refusal', async () => {
    const key = `DELETE /api/v2/nodes/${encodeURIComponent('mldsa65:bern')}`
    const remove = held()
    const app = openNodes({ [key]: remove.reply })
    await screen.findByRole('article', { name: 'bern' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit bern' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
    const foot = sheet.querySelector('.m-formsheet__foot')!
    assert.deepEqual(
      [...foot.querySelectorAll('button')].map((button) => text(button)),
      ['Remove', 'Cancel', 'Save'],
    )
    const button = within(sheet).getByRole('button', { name: 'Remove' })
    assert.match(button.className, /m-btn--danger/)
    assert.match(button.className, /m-formsheet__lead/)
    // Cancelled, nothing is sent.
    fireEvent.click(button)
    let confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the node bern?',
    })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await until(
      () => screen.queryByRole('alertdialog') == null,
      'the confirm closed',
    )
    assert.equal(remove.body(), undefined)
    // A refusal stays in the sheet.
    fireEvent.click(button)
    confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the node bern?',
    })
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'Remove node' }),
    )
    await until(() => app.node.requests.includes(key), 'the request')
    remove.answer(403, { error: 'Not allowed' })
    await within(sheet).findByText('Not allowed')
    // Confirmed, the node is removed and the list read again.
    const reads = (): number =>
      app.node.requests.filter((r) => r === `GET ${NODE_CARDS_PATH}`).length
    const before = reads()
    fireEvent.click(button)
    confirm = await screen.findByRole('alertdialog', {
      name: 'Remove the node bern?',
    })
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'Remove node' }),
    )
    await until(
      () => app.node.requests.filter((r) => r === key).length === 2,
      'the second request',
    )
    remove.answer(200, null)
    await screen.findByText('bern removed')
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    await until(() => reads() > before, 'the nodes read again')
  })

  it('focuses a refused Remove’s error once its alert has given focus back, but not over a field gone to since', async () => {
    const remove = held()
    const key = `DELETE ${PATHS.nodes}/${encodeURIComponent('mldsa65:bern')}`
    const app = openNodes({
      [PATHS.nodes]: [workerNode()],
      [key]: remove.reply,
    })
    await screen.findByText('bern')
    fireEvent.click(screen.getByRole('button', { name: 'Edit bern' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
    const button = within(sheet).getByRole('button', { name: 'Remove' })
    const ask = async (times: number): Promise<HTMLElement> => {
      button.focus()
      fireEvent.click(button)
      const alert = await screen.findByRole('alertdialog', {
        name: 'Remove the node bern?',
      })
      const confirm = within(alert).getByRole('button', { name: 'Remove node' })
      confirm.focus()
      fireEvent.click(confirm)
      await until(
        () => app.node.requests.filter((r) => r === key).length === times,
        'the request',
      )
      return alert
    }
    await ask(1)
    remove.answer(503, { error: 'Try again' })
    const error = await within(sheet).findByText('Try again')
    await until(
      () => document.activeElement === error.closest('.m-field__error'),
      'the error focused',
    )
    assert(revealOf(error).matches('.m-grow--reach'))
    // Its alert closed while it runs, and another field gone to.
    const alert = await ask(2)
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => document.activeElement === button, 'focus back')
    const name = within(sheet).getByLabelText('Name')
    name.focus()
    remove.answer(503, { error: 'Still busy' })
    await within(sheet).findByText('Still busy')
    assert.equal(document.activeElement, name)
  })

  it('offers no Remove for a node something else removes: a pool’s machine, a cloud node or the master’s worker', async () => {
    for (const managedBy of ['pool', 'cloud', 'master'] as const) {
      openNodes({ [PATHS.nodes]: [workerNode({ managedBy })] })
      await screen.findByRole('article', { name: 'bern' })
      fireEvent.click(screen.getByRole('button', { name: 'Edit bern' }))
      const sheet = await screen.findByRole('dialog', { name: 'Edit bern' })
      assert.deepEqual(
        [...sheet.querySelectorAll('.m-formsheet__foot button')].map((button) =>
          text(button),
        ),
        ['Cancel', 'Save'],
        managedBy,
      )
      cleanup()
    }
  })

  it('edits only a host’s name, and keeps a refusal in the sheet', async () => {
    const key = `PUT /api/v2/nodes/${encodeURIComponent('mldsa65:host')}`
    const save = held()
    openNodes({ [PATHS.nodes]: [hostNode()], [key]: save.reply })
    await screen.findByRole('article', { name: 'builds' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit builds' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit builds' })
    assert.equal(within(sheet).queryByLabelText(/^Node type/), null)
    assert.deepEqual(
      [...sheet.querySelectorAll('dl[aria-label="About builds"] dt')].map(
        (dt) => [text(dt), text(dt.nextElementSibling)],
      ),
      [
        ['Kind', 'Host'],
        ['Platform', 'Not reported yet'],
        ['Mason', '0.6.0'],
        ['Address', '192.168.1.20:9310'],
        ['Fingerprint', 'mldsa65:host'],
      ],
    )
    assert.equal(
      within(sheet).queryByRole('button', { name: 'More slots' }),
      null,
    )
    fireEvent.change(within(sheet).getByLabelText('Name'), {
      target: { value: 'builds-2' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => save.body() != null, 'the request')
    assert.deepEqual(save.body(), { name: 'builds-2' })
    save.answer(400, { error: 'name is too long' })
    await within(sheet).findByText('name is too long')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
    const discard = await screen.findByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))
    await until(() => screen.queryByRole('dialog') == null, 'the sheet closed')
    // Opened again, it starts from the node.
    fireEvent.click(screen.getByRole('button', { name: 'Edit builds' }))
    const again = await screen.findByRole('dialog', { name: 'Edit builds' })
    assert.equal(
      (within(again).getByLabelText('Name') as HTMLInputElement).value,
      'builds',
    )
    assert.equal(within(again).queryByText('name is too long'), null)
  })

  it('shows a host’s type and labels, which it does not take, among the facts', async () => {
    openNodes({
      [PATHS.nodes]: [
        hostNode({
          version: '',
          type: 'edge',
          labels: ['public'],
          inventory: { arch: 'x64', xcodes: [], tools: {} },
        }),
      ],
    })
    await screen.findByRole('article', { name: 'builds' })
    within(card('builds')).getByText('host · x64 · type edge · public')
    fireEvent.click(screen.getByRole('button', { name: 'Edit builds' }))
    const sheet = await screen.findByRole('dialog', { name: 'Edit builds' })
    assert.deepEqual(
      [...sheet.querySelectorAll('dl[aria-label="About builds"] dt')].map(
        (dt) => [text(dt), text(dt.nextElementSibling)],
      ),
      [
        ['Kind', 'Host'],
        ['Platform', 'x64'],
        ['Address', '192.168.1.20:9310'],
        ['Fingerprint', 'mldsa65:host'],
        ['Type', 'edge'],
        ['Labels', 'public'],
      ],
    )
  })

  it('shows a developer the 403 and hides Pair and Edit from those who may not change nodes', async () => {
    openNodes({}, 'developer')
    await screen.findByRole('heading', { level: 1 })
    assert.equal(screen.queryByRole('button', { name: 'Pair a node' }), null)
  })
})

describe('A paired node’s labels', () => {
  it('U15 Edit node shows Builder and Setup by button and any other in the field, sends one of another form as typed, and none at all', async () => {
    const save = held()
    const node = workerNode({ labels: ['tester', 'My.Label', 'builder'] })
    openNodes({
      [PATHS.nodes]: [node],
      [`PUT ${PATHS.nodes}/${encodeURIComponent(node.fingerprint)}`]:
        save.reply,
    })
    const open = async (): Promise<HTMLElement> => {
      fireEvent.click(await screen.findByRole('button', { name: 'Edit bern' }))
      return await screen.findByRole('dialog', { name: 'Edit bern' })
    }
    let sheet = await open()
    assert.deepEqual(labelsShown(sheet), {
      offered: ['Builder', 'Setup'],
      on: ['Builder'],
      other: 'tester, My.Label',
    })
    within(sheet).getByText('Builder takes builds. Setup runs setup stages.')
    // Another order is no change.
    setLabels(sheet, ['Builder'], 'My.Label, tester')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed, unasked')
    sheet = await open()
    setLabels(sheet, [], 'My.Label')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
    await until(() => save.body() != null, 'the request')
    assert.deepEqual((save.body() as { labels: string[] }).labels, ['My.Label'])
    save.answer(500, { error: 'Not now' })
    await within(sheet).findByText('Not now')
    setLabels(sheet, [], '')
    assert.equal(
      within(sheet).queryByText('Choose or enter at least one.'),
      null,
    )
  })
})
