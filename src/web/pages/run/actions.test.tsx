import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import type { RunPage, StatusInfo } from '../../../shared/api/index.js'
import { fakeLogLayout } from '../../test/layout.js'
import { growths, held, isBusy, revealOf, scrolls } from '../../test/nodes.js'
import { matchMedia, until, where } from '../../test/render.js'
import { heading, open, RUN_PATH, runFixture } from '../../test/runs.js'
import { triggerResize } from '../../test/setup.js'
import { WORKFLOW_SETTLE_MS } from './actions.js'
import { paramDefaults, typedParams } from './params.js'

afterEach(() => cleanup())

/** A release waiting for a manager's approval, with parameters. */
const waiting = (fields: Partial<RunPage> = {}): RunPage => {
  const base = runFixture()
  return runFixture({
    status: 'running',
    finished: null,
    stages: [
      base.stages[0]!,
      {
        name: 'approve',
        kind: 'approval',
        status: 'awaiting_approval',
        attempt: 0,
        started: null,
        finished: null,
      },
    ],
    graph: {
      ...base.graph!,
      approvals: {
        approve: {
          roles: ['manager'],
          message: 'Ship Alpha to the testers?',
          params: {
            notes: { type: 'text', description: 'What changed.' },
            rollout: { type: 'number', min: 1, max: 100, default: 10 },
          },
        },
      },
    },
    layout: undefined,
    ...fields,
  })
}

/** Whatever the node was sent last for a request. */
const bodyOf = async (
  app: ReturnType<typeof open>,
  key: string,
): Promise<unknown> => {
  await until(() => app.node.requests.includes(key), key)
  return sentBodies.get(key)
}
const sentBodies = new Map<string, unknown>()
/** A reply that records its request's body. */
const recording =
  (key: string, status: number, body: unknown) =>
  (_url: string, init: RequestInit): Response => {
    sentBodies.set(key, JSON.parse(String(init.body ?? 'null')))
    return new Response(JSON.stringify(body), { status })
  }

/** A field by its label. */
const field = (scope: HTMLElement, label: string): HTMLInputElement =>
  within(scope).getByLabelText(label) as HTMLInputElement

describe('Run page actions', () => {
  let restore: () => void
  before(() => {
    restore = fakeLogLayout()
  })
  after(() => restore())

  it('lets whoever may decide approve with typed parameters, checked first, or reject', async () => {
    const app = open(
      '/runs/r1',
      {
        [RUN_PATH]: waiting(),
        'POST /api/v2/runs/r1/approve': recording(
          'POST /api/v2/runs/r1/approve',
          200,
          { id: 'r1', number: 182 },
        ),
      },
      { role: 'manager' },
    )
    await heading('Build 26110902')
    const box = screen.getByRole('region', {
      name: 'approve waits for your approval',
    })
    within(box).getByText('Ship Alpha to the testers?')
    within(box).getByText('What changed.')
    within(box).getByText('From 1 to 100.')
    const rollout = field(box, 'rollout')
    assert.equal(rollout.value, '10')
    fireEvent.change(rollout, { target: { value: '500' } })
    fireEvent.change(field(box, 'notes'), {
      target: { value: 'Offline cache' },
    })
    await act(async () =>
      within(box)
        .getByRole('button', { name: /Approve/ })
        .click(),
    )
    within(box).getByText('Enter at most 100.')
    assert(!app.node.requests.includes('POST /api/v2/runs/r1/approve'))
    fireEvent.change(rollout, { target: { value: '50' } })
    await act(async () =>
      within(box)
        .getByRole('button', { name: /Approve/ })
        .click(),
    )
    assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs/r1/approve'), {
      stage: 'approve',
      approve: true,
      params: { notes: 'Offline cache', rollout: 50 },
    })
    await screen.findByText('approve approved')
    // A refusal stays beside the buttons.
    app.node.set('POST /api/v2/runs/r1/approve', {
      status: 409,
      body: { error: 'approve is not waiting for approval' },
    })
    await act(async () =>
      within(box)
        .getByRole('button', { name: /Reject/ })
        .click(),
    )
    await within(box).findByText('approve is not waiting for approval')
    app.node.set(
      'POST /api/v2/runs/r1/approve',
      recording('POST /api/v2/runs/r1/approve', 200, { id: 'r1', number: 182 }),
    )
    await act(async () =>
      within(box)
        .getByRole('button', { name: /Reject/ })
        .click(),
    )
    await screen.findByText('approve rejected')
    assert.deepEqual(sentBodies.get('POST /api/v2/runs/r1/approve'), {
      stage: 'approve',
      approve: false,
    })
  })

  it('tells a viewer who cannot decide whom the approval waits for, also in the stage panel', async () => {
    open('/runs/r1', { [RUN_PATH]: waiting() }, { role: 'developer' })
    await heading('Build 26110902')
    const box = screen.getByRole('region', { name: 'Approval of approve' })
    within(box).getByText('Waiting for manager to approve.')
    assert.equal(within(box).queryByRole('button'), null)
    cleanup()
    open(
      '/runs/r1?stage=approve',
      {
        [RUN_PATH]: waiting({
          graph: {
            ...waiting().graph!,
            approvals: {
              approve: { roles: ['admin', 'manager'], params: {} },
            },
          },
        }),
      },
      { role: 'developer' },
    )
    await heading('Build 26110902')
    const panel = document.querySelector<HTMLElement>('.m-stagepanel')!
    within(panel).getByText('Waiting for admin or manager to approve.')
    // Chosen, the approval is the panel's, not also above the graph.
    assert.equal(document.querySelectorAll('.m-approval').length, 1)
    cleanup()
    // An administrator decides any approval.
    open('/runs/r1?stage=approve', { [RUN_PATH]: waiting() }, { role: 'admin' })
    await heading('Build 26110902')
    within(document.querySelector<HTMLElement>('.m-stagepanel')!).getByRole(
      'button',
      { name: /Approve/ },
    )
  })

  it('requests a run from the sheet: branch, a workflow chosen from the Masonfile and its typed parameters', async () => {
    const release = {
      channel: {
        type: 'choice',
        choices: ['testflight', 'app-store'],
        description: 'Where publish sends the build.',
      },
      skipTests: { type: 'boolean', default: false },
      rollout: { type: 'number', min: 1, max: 100, default: 10 },
      notes: { type: 'text' },
      tag: { type: 'string', pattern: '^v\\d+$' },
    }
    const app = open('/runs/r1', {
      [RUN_PATH]: runFixture({
        graph: {
          ...runFixture().graph!,
          workflows: [
            { name: 'build', params: {} },
            { name: 'release', params: release },
          ],
        },
      }),
      'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
        id: 'r9',
        number: 9,
      }),
      '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
        id: 'r9',
        number: 9,
        workflow: 'release',
      }),
    })
    await heading('Build 26110902')
    await act(async () =>
      screen.getByRole('button', { name: /Request run/ }).click(),
    )
    const sheet = screen.getByRole('dialog', { name: 'Request a run' })
    const branch = field(sheet, 'Branch')
    assert.equal(branch.value, 'paul/offlineCache')
    assert.equal(document.activeElement, branch)
    const workflow = within(sheet).getByRole('combobox', { name: 'Workflow' })
    assert.equal((workflow as HTMLSelectElement).value, 'build')
    assert.equal(within(sheet).queryByRole('group'), null)
    fireEvent.change(workflow, { target: { value: 'release' } })
    within(sheet).getByText('Parameters of release')
    within(sheet).getByText('Where publish sends the build.')
    within(sheet).getByText('Matches ^v\\d+$.')
    assert.equal(
      (
        within(sheet).getByRole('combobox', {
          name: 'skipTests',
        }) as HTMLSelectElement
      ).value,
      'false',
    )
    fireEvent.change(
      within(sheet).getByRole('combobox', { name: 'skipTests' }),
      {
        target: { value: 'true' },
      },
    )
    fireEvent.change(field(sheet, 'rollout'), { target: { value: 'ten' } })
    fireEvent.change(field(sheet, 'tag'), { target: { value: 'two' } })
    fireEvent.change(branch, { target: { value: ' ' } })
    await act(async () =>
      within(sheet)
        .getByRole('button', { name: /^Request$/ })
        .click(),
    )
    within(sheet).getByText('Enter a branch.')
    within(sheet).getByText('Enter a number.')
    within(sheet).getByText('Enter text that matches ^v\\d+$.')
    assert(!app.node.requests.includes('POST /api/v2/runs'))
    fireEvent.change(branch, { target: { value: 'develop' } })
    fireEvent.change(field(sheet, 'rollout'), { target: { value: '20' } })
    fireEvent.change(field(sheet, 'tag'), { target: { value: 'v2' } })
    fireEvent.change(field(sheet, 'notes'), {
      target: { value: 'two\nlines' },
    })
    await act(async () =>
      within(sheet)
        .getByRole('button', { name: /^Request$/ })
        .click(),
    )
    assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs'), {
      project: 'fixture',
      branch: 'develop',
      workflow: 'release',
      params: {
        channel: 'testflight',
        skipTests: true,
        rollout: 20,
        notes: 'two\nlines',
        tag: 'v2',
      },
    })
    await until(() => where.path === '/runs/r9', 'the new run')
    await screen.findByText('Run 9 · release requested')
  })

  it('keeps a refused request in the sheet, and asks before closing it with changes', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: runFixture({ graph: undefined, layout: undefined }),
      'POST /api/v2/runs': {
        status: 403,
        body: { error: 'Your key may not request runs of develop' },
      },
    })
    await heading('Build 26110902')
    await act(async () =>
      screen.getByRole('button', { name: /Request run/ }).click(),
    )
    let sheet = screen.getByRole('dialog', { name: 'Request a run' })
    // Without the Masonfile's workflows, the workflow is typed.
    const workflow = field(sheet, 'Workflow')
    fireEvent.change(workflow, { target: { value: 'nightly' } })
    await act(async () =>
      within(sheet)
        .getByRole('button', { name: /^Request$/ })
        .click(),
    )
    await within(sheet).findByText('Your key may not request runs of develop')
    assert.deepEqual(
      app.node.requests.filter((r) => r.startsWith('POST')),
      ['POST /api/v2/runs'],
    )
    await act(async () =>
      within(sheet).getByRole('button', { name: 'Cancel' }).click(),
    )
    const confirm = screen.getByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    await act(async () =>
      within(confirm).getByRole('button', { name: 'Discard' }).click(),
    )
    assert.equal(screen.queryByRole('dialog', { name: 'Request a run' }), null)
    // Opened again, it starts from the run.
    await act(async () =>
      screen.getByRole('button', { name: /Request run/ }).click(),
    )
    sheet = screen.getByRole('dialog', { name: 'Request a run' })
    assert.equal(field(sheet, 'Workflow').value, 'build')
  })

  it('cancels a running run after asking, and a queued one at once', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: runFixture({ status: 'running', finished: null }),
      'POST /api/v2/runs/r1/cancel': { cancelled: true },
    })
    await heading('Build 26110902')
    await act(async () =>
      screen.getByRole('button', { name: /Cancel run/ }).click(),
    )
    const alert = screen.getByRole('alertdialog', { name: 'Cancel Run 182?' })
    within(alert).getByText(
      'Run 182 of Fixture on paul/offlineCache stops: its running stages are stopped and the rest never start.',
    )
    await act(async () =>
      within(alert).getByRole('button', { name: 'Keep running' }).click(),
    )
    assert(!app.node.requests.includes('POST /api/v2/runs/r1/cancel'))
    await act(async () =>
      screen.getByRole('button', { name: /Cancel run/ }).click(),
    )
    await act(async () =>
      within(screen.getByRole('alertdialog', { name: 'Cancel Run 182?' }))
        .getByRole('button', { name: 'Cancel run' })
        .click(),
    )
    await screen.findByText('Run 182 cancelled')
    assert(app.node.requests.includes('POST /api/v2/runs/r1/cancel'))
    cleanup()
    const queued = open('/runs/r1', {
      [RUN_PATH]: runFixture({
        status: 'queued',
        finished: null,
        started: null,
      }),
      'POST /api/v2/runs/r1/cancel': { cancelled: false },
    })
    await heading('Build 26110902')
    await act(async () =>
      screen.getByRole('button', { name: /Cancel run/ }).click(),
    )
    assert.equal(screen.queryByRole('alertdialog'), null)
    await screen.findByText('Run 182 had already ended')
    assert(queued.node.requests.includes('POST /api/v2/runs/r1/cancel'))
    queued.node.set('POST /api/v2/runs/r1/cancel', {
      status: 503,
      body: { error: 'The master is unreachable' },
    })
    await act(async () =>
      screen.getByRole('button', { name: /Cancel run/ }).click(),
    )
    await screen.findByText('The master is unreachable')
  })

  it('types parameters as the Masonfile declares them', () => {
    const specs = {
      choice: { type: 'choice', choices: ['a', 'b'] },
      flag: { type: 'boolean' },
      count: { type: 'number', min: 2 },
      most: { type: 'number', max: 5 },
      text: { type: 'text', default: 'kept' },
      line: { type: 'string', default: 'x' },
      bad: { type: 'string', pattern: '(' },
      free: { type: 'string' },
    }
    assert.deepEqual(paramDefaults(specs), {
      choice: 'a',
      flag: 'false',
      count: '',
      most: '',
      text: 'kept',
      line: 'x',
      bad: '',
      free: '',
    })
    assert.deepEqual(
      typedParams(specs, {
        choice: 'c',
        flag: '',
        count: '1',
        most: '9',
        text: '',
        line: 'a\nb',
        bad: 'anything',
        free: '',
      }),
      {
        params: { bad: 'anything', free: '' },
        errors: {
          choice: 'Choose one of a, b.',
          flag: 'Enter a value.',
          count: 'Enter at least 2.',
          most: 'Enter at most 5.',
          line: 'Enter one line.',
        },
      },
    )
  })
})

/** The fixture project's two app IDs, in its order. */
const APPS = [
  { bundleId: 'com.example.alpha', name: 'Alpha' },
  { bundleId: 'com.example.beta', name: 'Beta' },
]

/** A run of a project with app IDs, requested with `appId` (none: the Masonfile decided). */
const appRun = (appId?: string, fields: Partial<RunPage> = {}): RunPage =>
  runFixture({
    project: { slug: 'fixture', name: 'Fixture', apps: APPS },
    ...(appId == null ? {} : { appId }),
    graph: {
      ...runFixture().graph!,
      workflows: [
        { name: 'build', params: {} },
        { name: 'release', params: { notes: { type: 'text' } } },
      ],
    },
    ...fields,
  })

const BRANCHES_PATH = '/api/v2/projects/fixture/branches'

/** The branches route, answering for whichever app ID it is asked about. */
const branchesReply =
  (excluded: string[] = []) =>
  (url: string): Response => {
    const app = new URL(url, 'http://node.test').searchParams.get('app')
    return new Response(
      JSON.stringify({
        branches: [
          ...(app == null
            ? []
            : [{ name: 'master', at: 1_700_000_300, group: 'built' }]),
          { name: 'feature/beta', at: 1_700_000_200, group: 'other' },
          { name: 'feature/alpha', at: 1_700_000_100, group: 'other' },
        ],
        excluded,
        ...(excluded.length > 0 ? { mapAt: 1_700_000_000_000 } : {}),
        more: false,
      }),
      { status: 200 },
    )
  }

const branchReads = (app: ReturnType<typeof open>): string[] =>
  app.node.requests.filter((request) => request.includes(BRANCHES_PATH))

const openSheet = async (): Promise<HTMLElement> => {
  await heading('Build 26110902')
  await act(async () =>
    screen.getByRole('button', { name: /Request run/ }).click(),
  )
  return screen.getByRole('dialog', { name: 'Request a run' })
}

const requestIn = async (sheet: HTMLElement): Promise<void> =>
  await act(async () =>
    within(sheet)
      .getByRole('button', { name: /^Request$/ })
      .click(),
  )

const listed = (): string[] =>
  [...document.querySelectorAll('[role="option"] .m-t-mono')].map(
    (option) => option.textContent ?? '',
  )

describe('The Request run sheet', () => {
  let restore: () => void
  before(() => {
    restore = fakeLogLayout()
  })
  after(() => restore())

  it('chooses an app ID first, in the project’s order, then Masonfile decides, and sends it', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(),
      'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
        id: 'r9',
        number: 9,
      }),
      '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
        id: 'r9',
        number: 9,
      }),
    })
    const sheet = await openSheet()
    const select = within(sheet).getByRole('combobox', {
      name: 'App ID',
    }) as HTMLSelectElement
    // Branch and Workflow share a row of fields spaced like App ID above them.
    const row = within(sheet).getByLabelText('Branch').closest('.m-grid-2')!
    assert.equal(row.className, 'm-grid-2 m-grid--fields')
    assert.equal(row.previousElementSibling, select.closest('.m-field'))
    assert.deepEqual(
      [...select.options].map((option) => option.textContent),
      [
        'Alpha — com.example.alpha',
        'Beta — com.example.beta',
        'Masonfile decides',
      ],
    )
    assert.equal(select.value, 'com.example.alpha')
    // App ID comes before Branch.
    const branch = within(sheet).getByRole('combobox', { name: 'Branch' })
    assert.equal(
      select.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING,
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    fireEvent.change(select, { target: { value: 'com.example.beta' } })
    await requestIn(sheet)
    assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs'), {
      project: 'fixture',
      branch: 'paul/offlineCache',
      workflow: 'build',
      appId: 'com.example.beta',
    })
  })

  it('sends no app ID when the Masonfile decides, and starts there for a run made without one', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: appRun(undefined),
      [BRANCHES_PATH]: branchesReply(),
      'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
        id: 'r9',
        number: 9,
      }),
      '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
        id: 'r9',
        number: 9,
      }),
    })
    const sheet = await openSheet()
    const select = within(sheet).getByRole('combobox', {
      name: 'App ID',
    }) as HTMLSelectElement
    assert.equal(select.value, '')
    assert.equal(select.selectedOptions[0]?.textContent, 'Masonfile decides')
    await requestIn(sheet)
    assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs'), {
      project: 'fixture',
      branch: 'paul/offlineCache',
      workflow: 'build',
    })
    // Without an app ID every branch is listed with no heading.
    assert.equal(branchReads(app).at(-1), `GET ${BRANCHES_PATH}?workflow=build`)
  })

  it('shows no App ID field for a project with none, and sends none', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: runFixture(),
      [BRANCHES_PATH]: branchesReply(),
      'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
        id: 'r9',
        number: 9,
      }),
      '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
        id: 'r9',
        number: 9,
      }),
    })
    const sheet = await openSheet()
    assert.equal(within(sheet).queryByLabelText('App ID'), null)
    await requestIn(sheet)
    const body = (await bodyOf(app, 'POST /api/v2/runs')) as object
    assert.equal('appId' in body, false)
  })

  it('reads the branches only while open, again on an app ID or workflow change, never on typing, and keeps the typed branch', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(),
    })
    await heading('Build 26110902')
    assert.deepEqual(branchReads(app), [])
    const sheet = await openSheet()
    await until(() => branchReads(app).length === 1, 'one branches read')
    assert.deepEqual(branchReads(app), [
      `GET ${BRANCHES_PATH}?app=com.example.alpha&workflow=build`,
    ])
    const branch = field(sheet, 'Branch')
    fireEvent.change(branch, { target: { value: 'fea' } })
    fireEvent.change(branch, { target: { value: 'feat' } })
    assert.equal(branchReads(app).length, 1)
    await until(() => listed().length === 2, 'the matches')
    // Built first under its heading, then the others.
    fireEvent.change(branch, { target: { value: '' } })
    assert.deepEqual(listed(), ['master', 'feature/beta', 'feature/alpha'])
    assert.deepEqual(
      [...document.querySelectorAll('.m-palette__group')].map((group) =>
        group.getAttribute('aria-label'),
      ),
      ['Built com.example.alpha', 'Other branches'],
    )
    fireEvent.change(branch, { target: { value: 'feat' } })
    fireEvent.change(within(sheet).getByLabelText('App ID'), {
      target: { value: 'com.example.beta' },
    })
    await until(() => branchReads(app).length === 2, 'a second read')
    assert.equal(
      branchReads(app)[1],
      `GET ${BRANCHES_PATH}?app=com.example.beta&workflow=build`,
    )
    fireEvent.change(within(sheet).getByLabelText('Workflow'), {
      target: { value: 'release' },
    })
    await until(() => branchReads(app).length === 3, 'a third read')
    assert.equal(
      branchReads(app)[2],
      `GET ${BRANCHES_PATH}?app=com.example.beta&workflow=release`,
    )
    assert.equal(branch.value, 'feat')
  })

  it('reads the branches for a typed workflow once it rests, not per keystroke', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha', {
        graph: { ...runFixture().graph!, workflows: undefined },
      }),
      [BRANCHES_PATH]: branchesReply(),
    })
    const sheet = await openSheet()
    await until(() => branchReads(app).length === 1, 'one branches read')
    // No recorded workflows: Workflow is a text field.
    const workflow = field(sheet, 'Workflow')
    assert.equal(workflow.tagName, 'INPUT')
    for (const typed of [
      'r',
      're',
      'rel',
      'rele',
      'relea',
      'releas',
      'release',
    ])
      fireEvent.change(workflow, { target: { value: typed } })
    assert.equal(branchReads(app).length, 1)
    await until(() => branchReads(app).length === 2, 'the settled read')
    assert.equal(
      branchReads(app)[1],
      `GET ${BRANCHES_PATH}?app=com.example.alpha&workflow=release`,
    )
    await new Promise((done) => setTimeout(done, 2 * WORKFLOW_SETTLE_MS))
    assert.equal(branchReads(app).length, 2)
  })

  it('counts the app ID as a change, and starts over from the target', async () => {
    open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(),
    })
    let sheet = await openSheet()
    fireEvent.change(within(sheet).getByLabelText('App ID'), {
      target: { value: '' },
    })
    await act(async () =>
      within(sheet).getByRole('button', { name: 'Cancel' }).click(),
    )
    const confirm = screen.getByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    await act(async () =>
      within(confirm).getByRole('button', { name: 'Discard' }).click(),
    )
    await act(async () =>
      screen.getByRole('button', { name: /Request run/ }).click(),
    )
    sheet = screen.getByRole('dialog', { name: 'Request a run' })
    assert.equal(
      (within(sheet).getByLabelText('App ID') as HTMLSelectElement).value,
      'com.example.alpha',
    )
    // Back on the target, Cancel asks nothing.
    await act(async () =>
      within(sheet).getByRole('button', { name: 'Cancel' }).click(),
    )
    assert.equal(screen.queryByRole('alertdialog'), null)
  })

  it('sends a branch picked from the list, and clears "Enter a branch." as Branch is typed in or picked', async () => {
    const app = open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(),
      'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
        id: 'r9',
        number: 9,
      }),
      '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
        id: 'r9',
        number: 9,
      }),
    })
    const sheet = await openSheet()
    const branch = field(sheet, 'Branch')
    fireEvent.change(branch, { target: { value: '' } })
    await requestIn(sheet)
    const error = within(sheet).getByText('Enter a branch.')
    const grow = error.closest('.m-grow')!
    assert.equal(grow.hasAttribute('data-open'), true)
    assert.equal(grow.parentElement?.classList.contains('m-field'), true)
    // One character typed removes it.
    fireEvent.change(branch, { target: { value: 'f' } })
    assert.equal(grow.hasAttribute('data-open'), false)
    assert.equal(within(sheet).queryByText('Enter a branch.'), null)
    fireEvent.change(branch, { target: { value: '' } })
    await requestIn(sheet)
    within(sheet).getByText('Enter a branch.')
    // Picking a branch removes it too.
    fireEvent.keyDown(branch, { key: 'Escape' })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Show branches' }),
    )
    await until(() => listed().length === 3, 'the list')
    const option = [...document.querySelectorAll('[role="option"]')].find(
      (element) => element.textContent?.startsWith('feature/alpha'),
    )!
    fireEvent.click(option)
    assert.equal(within(sheet).queryByText('Enter a branch.'), null)
    assert.equal(branch.value, 'feature/alpha')
    await requestIn(sheet)
    assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs'), {
      project: 'fixture',
      branch: 'feature/alpha',
      workflow: 'build',
      appId: 'com.example.alpha',
    })
  })

  it('warns, in a Reveal under Branch, of a typed branch the app ID is not built from', async () => {
    open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(['develop']),
    })
    const sheet = await openSheet()
    const branch = field(sheet, 'Branch')
    await until(() => listed().length === 0 && branchReadsDone(), 'the read')
    fireEvent.change(branch, { target: { value: 'develop' } })
    const warning = await within(sheet).findByText(
      /^develop does not build com\.example\.alpha as of /,
    )
    assert.equal(warning.classList.contains('m-field__warning'), true)
    assert.equal(warning.closest('.m-grow')?.hasAttribute('data-open'), true)
    fireEvent.change(branch, { target: { value: 'developer' } })
    assert.equal(within(sheet).queryByText(/does not build/), null)
  })

  it('grows the Parameters fieldset and the request’s failure in through Reveal', async () => {
    open('/runs/r1', {
      [RUN_PATH]: appRun('com.example.alpha'),
      [BRANCHES_PATH]: branchesReply(),
      'POST /api/v2/runs': {
        status: 403,
        body: { error: 'Your key may not request runs of develop' },
      },
    })
    const sheet = await openSheet()
    const form = sheet.querySelector('form')!
    const grows = (): Element[] =>
      [...form.children].filter((child) => child.classList.contains('m-grow'))
    assert.equal(grows().length, 2)
    assert.equal(grows()[0]!.hasAttribute('data-open'), false)
    fireEvent.change(within(sheet).getByLabelText('Workflow'), {
      target: { value: 'release' },
    })
    const fieldset = within(sheet).getByText(
      'Parameters of release',
    ).parentElement!
    assert.equal(fieldset.parentElement?.classList.contains('m-resize'), true)
    assert.equal(grows()[0]!.hasAttribute('data-open'), true)
    await requestIn(sheet)
    const failure = await within(sheet).findByText(
      'Your key may not request runs of develop',
    )
    assert.equal(failure.closest('.m-grow')?.hasAttribute('data-open'), true)
    assert.equal(failure.closest('.m-grow'), grows()[1])
    fireEvent.change(within(sheet).getByLabelText('Workflow'), {
      target: { value: 'build' },
    })
    assert.equal(grows()[0]!.hasAttribute('data-open'), false)
    assert.equal(within(sheet).queryByText('Parameters of release'), null)
  })

  it('frames choice, boolean and text parameters with their errors, on Request run and on Approve parameters', async () => {
    const params = {
      target: { type: 'choice', description: 'Where it goes.' },
      dryRun: { type: 'boolean', description: 'Only say what it would do.' },
      notes: { type: 'text', description: 'What changed.' },
    }
    const run = appRun('com.example.alpha', {
      status: 'running',
      finished: null,
      stages: [
        runFixture().stages[0]!,
        {
          name: 'approve',
          kind: 'approval',
          status: 'awaiting_approval',
          attempt: 0,
          started: null,
          finished: null,
        },
      ],
      graph: {
        ...runFixture().graph!,
        workflows: [{ name: 'build', params }],
        approvals: { approve: { roles: ['admin'], params } },
      },
      layout: undefined,
    })
    open('/runs/r1', {
      [RUN_PATH]: run,
      [BRANCHES_PATH]: branchesReply(),
    })
    await heading('Build 26110902')
    const check = async (
      scope: HTMLElement,
      press: () => Promise<void>,
    ): Promise<void> => {
      const choice = within(scope).getByLabelText('target') as HTMLSelectElement
      await press()
      const error = within(scope).getByText('Enter a value.')
      assert.equal(error.closest('.m-grow')?.hasAttribute('data-open'), true)
      assert.equal(
        error.closest('.m-grow')?.parentElement?.classList.contains('m-field'),
        true,
      )
      assert.equal(
        choice.getAttribute('aria-describedby'),
        `${choice.id}-help ${error.id}`,
      )
      assert.equal(error.id, `${choice.id}-error`)
      assert.equal(choice.getAttribute('aria-invalid'), 'true')
      const flag = within(scope).getByLabelText('dryRun')
      assert.equal(flag.tagName, 'SELECT')
      assert.equal(
        flag.closest('.m-field')?.querySelector('.m-field__label .m-t-mono')
          ?.textContent,
        'dryRun',
      )
      within(scope).getByText('Only say what it would do.')
      const notes = within(scope).getByLabelText('notes')
      assert.equal(notes.tagName, 'TEXTAREA')
      assert.equal(notes.getAttribute('aria-describedby'), `${notes.id}-help`)
      assert.equal(
        notes.closest('.m-field')?.querySelector('.m-field__label .m-t-mono')
          ?.textContent,
        'notes',
      )
    }
    const box = screen.getByRole('region', {
      name: 'approve waits for your approval',
    })
    await check(box, async () =>
      act(async () =>
        within(box)
          .getByRole('button', { name: /Approve/ })
          .click(),
      ),
    )
    await act(async () =>
      screen.getByRole('button', { name: /Request run/ }).click(),
    )
    const sheet = screen.getByRole('dialog', { name: 'Request a run' })
    await check(sheet, async () => await requestIn(sheet))
  })

  for (const [name, reply] of [
    ['answering 503', { status: 503, body: { error: 'No mirror' } }],
    [
      'failing as a host whose master is unreachable does',
      (): never => {
        throw new TypeError('Failed to fetch')
      },
    ],
  ] as const)
    it(`says "Branches unavailable" with the branches read ${name}, and still sends the typed branch`, async () => {
      const app = open('/runs/r1', {
        [RUN_PATH]: appRun('com.example.alpha'),
        [BRANCHES_PATH]: reply,
        'POST /api/v2/runs': recording('POST /api/v2/runs', 202, {
          id: 'r9',
          number: 9,
        }),
        '/api/v2/runs/r9?include=graph,steps,history,details': runFixture({
          id: 'r9',
          number: 9,
        }),
      })
      const sheet = await openSheet()
      const branch = field(sheet, 'Branch')
      fireEvent.change(branch, { target: { value: 'hotfix/one' } })
      await until(
        () => document.body.textContent?.includes('Branches unavailable'),
        'Branches unavailable',
      )
      assert.equal(branch.value, 'hotfix/one')
      await requestIn(sheet)
      assert.deepEqual(await bodyOf(app, 'POST /api/v2/runs'), {
        project: 'fixture',
        branch: 'hotfix/one',
        workflow: 'build',
        appId: 'com.example.alpha',
      })
    })

  it('grows an approval’s failure in above its buttons through a Reveal, and out once a decision succeeds', async () => {
    const app = open(
      '/runs/r1',
      {
        [RUN_PATH]: waiting(),
        'POST /api/v2/runs/r1/approve': {
          status: 409,
          body: { error: 'approve is not waiting for approval' },
        },
      },
      { role: 'manager' },
    )
    await heading('Build 26110902')
    const box = screen.getByRole('region', {
      name: 'approve waits for your approval',
    })
    for (const button of [/Approve/, /Reject/]) {
      await act(async () =>
        within(box).getByRole('button', { name: button }).click(),
      )
      const failure = await within(box).findByText(
        'approve is not waiting for approval',
      )
      const grow = failure.closest('.m-grow')!
      assert.equal(grow.hasAttribute('data-open'), true)
      assert.equal(grow.parentElement, box)
      assert.equal(
        grow.nextElementSibling?.classList.contains('m-btngroup'),
        true,
      )
      await until(
        () => document.activeElement === failure.closest('.m-field__error'),
        'focus on the failure',
      )
    }
    app.node.set(
      'POST /api/v2/runs/r1/approve',
      recording('POST /api/v2/runs/r1/approve', 200, { id: 'r1', number: 182 }),
    )
    await act(async () =>
      within(box)
        .getByRole('button', { name: /Approve/ })
        .click(),
    )
    await screen.findByText('approve approved')
    assert.equal(
      within(box).queryByText('approve is not waiting for approval'),
      null,
    )
    assert.equal(
      [...box.querySelectorAll(':scope > .m-grow')].every(
        (grow) => !grow.hasAttribute('data-open'),
      ),
      true,
    )
  })
})

/** Whether the sheet's branches read has answered (its options or "Nothing matches." can show). */
const branchReadsDone = (): boolean =>
  document.querySelector('.m-palette__status .m-spinner') == null

/** Gives every `Reveal` the transition the app's styles do; jsdom loads none. Returns the undoing. */
const withTransitions = (): (() => void) => {
  const style = document.createElement('style')
  style.textContent = '.m-grow { transition-duration: 0.22s; }'
  document.head.append(style)
  return (): void => style.remove()
}
/** Ends a `Reveal`'s own growing or collapsing. */
const settle = (reveal: Element): void => {
  fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
}
const isOpen = (reveal: Element): boolean => reveal.hasAttribute('data-open')

const APPROVE_PATH = 'POST /api/v2/runs/r1/approve'
const approvalBox = (): HTMLElement =>
  screen.getByRole('region', { name: 'approve waits for your approval' })

describe('A refused run action', () => {
  let restore: () => void
  before(() => {
    restore = fakeLogLayout()
  })
  after(() => restore())

  type Held = ReturnType<typeof held>['reply']
  /** A page opened on an action: where it is, its button, and another field there. */
  interface Started {
    scope: HTMLElement
    button: HTMLElement
    other: HTMLElement
  }
  /** Each action that shows its refusal inline: its page opened, and the button that asks for it. */
  const actions = [
    {
      name: 'Approve',
      path: APPROVE_PATH,
      start: async (reply: Held): Promise<Started> => {
        open('/runs/r1', { [RUN_PATH]: waiting(), [APPROVE_PATH]: reply })
        await heading('Build 26110902')
        const scope = approvalBox()
        return {
          scope,
          button: within(scope).getByRole('button', { name: /Approve/ }),
          other: field(scope, 'notes'),
        }
      },
    },
    {
      name: 'Request',
      path: 'POST /api/v2/runs',
      start: async (reply: Held): Promise<Started> => {
        open('/runs/r1', {
          [RUN_PATH]: appRun('com.example.alpha'),
          [BRANCHES_PATH]: branchesReply(),
          'POST /api/v2/runs': reply,
        })
        const scope = await openSheet()
        return {
          scope,
          button: within(scope).getByRole('button', { name: /^Request$/ }),
          other: within(scope).getByLabelText('Workflow'),
        }
      },
    },
  ]

  for (const { name, start } of actions) {
    it(`${name}: has focus on its error even when timers run before React draws, and again for the same words`, async () => {
      const answer = held()
      const { scope, button } = await start(answer.reply)
      const real = globalThis.setTimeout
      // Every zero-delay callback runs at once, as if the computer were too busy to draw first.
      globalThis.setTimeout = ((
        run: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ): unknown => {
        if (ms !== 0) return real(run, ms, ...args)
        run(...args)
        return undefined
      }) as typeof setTimeout
      try {
        for (const time of ['first', 'second']) {
          act(() => button.focus())
          fireEvent.click(button)
          await until(() => isBusy(button), `the ${time} request`)
          answer.answer(409, { error: 'Not now' })
          await until(
            () =>
              document.activeElement?.classList.contains('m-field__error') ===
              true,
            `focus on the ${time} failure`,
          )
          assert.ok(scope.contains(document.activeElement))
          assert.match(document.activeElement!.textContent!, /Not now$/)
        }
      } finally {
        globalThis.setTimeout = real
      }
    })

    it(`${name}: brings its error into view when its growth ends, is cut short or never runs, and not as it closes`, async () => {
      const answer = held()
      const { scope, button } = await start(answer.reply)
      const undo = withTransitions()
      const growth = growths()
      const seen = scrolls()
      /** Refused again with the same words: the box that holds them closes and opens. */
      const refuse = async (): Promise<Element> => {
        act(() => button.focus())
        fireEvent.click(button)
        await until(() => isBusy(button), 'the busy button')
        answer.answer(409, { error: 'Not now' })
        const isError = (): boolean =>
          document.activeElement?.classList.contains('m-field__error') === true
        await until(isError, 'focus on the error')
        assert.ok(scope.contains(document.activeElement))
        return document.activeElement!
      }
      try {
        await refuse()
        assert.deepEqual([growth.waiting(), seen.shown.length], [1, 0])
        await growth.end()
        assert.equal(seen.shown.length, 1)
        // Reopened before its closing had moved it: nothing grows, or ends.
        growth.runs(false)
        const again = await refuse()
        assert.deepEqual([growth.waiting(), seen.shown.length], [0, 2])
        assert.ok(seen.shown[1] === again)
        // Another growth in place of the first, then that one cut short for good.
        growth.runs(true)
        await refuse()
        await growth.cancel()
        assert.deepEqual([growth.waiting(), seen.shown.length], [1, 2])
        growth.runs(false)
        await growth.cancel()
        assert.equal(seen.shown.length, 3)
        // Cut short because it closes: the error is on its way out.
        growth.runs(true)
        const last = await refuse()
        delete revealOf(last).dataset.open
        await growth.cancel()
        assert.ok(document.activeElement === last)
        assert.deepEqual([growth.waiting(), seen.shown.length], [0, 3])
      } finally {
        seen.undo()
        growth.undo()
        undo()
      }
    })

    it(`${name}: brings its error into view once it has grown, and leaves focus in a field the person has gone on to`, async () => {
      const answer = held()
      const { scope, button, other } = await start(answer.reply)
      const undo = withTransitions()
      const growth = growths()
      const { shown: seen, undo: unwatch } = scrolls()
      const refuse = async (
        words: string,
        meanwhile = (): void => undefined,
      ): Promise<HTMLElement> => {
        act(() => button.focus())
        fireEvent.click(button)
        await until(() => isBusy(button), 'the busy button')
        act(meanwhile)
        answer.answer(409, { error: words })
        const line = await within(scope).findByText(words)
        // Focus moves in an effect that may run after the text is drawn.
        await act(async () => {})
        return line.closest<HTMLElement>('.m-field__error')!
      }
      try {
        const error = await refuse('Not now')
        assert.ok(document.activeElement === error, 'the error has focus')
        assert.ok(revealOf(error).classList.contains('m-grow--reach'))
        assert.equal(seen.length, 0)
        await growth.end()
        assert.equal(seen.length, 1)
        assert.ok(seen[0] === error, 'the error is shown')
        // A click beside the fields goes nowhere: it leaves focus on the page,
        // or on the sheet itself (its text, its footer) or its title. Behind
        // an open sheet the page takes no click.
        const sheet = scope.closest('dialog')
        // Chrome puts focus on a sheet that is clicked; jsdom needs a tabindex.
        if (sheet != null) sheet.tabIndex = -1
        const places =
          sheet == null
            ? [document.querySelector<HTMLElement>('main')!]
            : [sheet, sheet.querySelector<HTMLElement>('h2[tabindex="-1"]')!]
        for (const [n, place] of places.entries()) {
          const again = await refuse(`Again ${n}`, () => {
            place.focus()
            assert.ok(document.activeElement === place)
          })
          assert.ok(document.activeElement === again, 'the error has focus')
          await growth.end()
          assert.ok(seen.at(-1) === again, 'the error is shown')
        }
        const shown = seen.length
        assert.equal(shown, 1 + places.length)
        // A popover opened meanwhile has focus, on its title or on itself, and keeps it.
        const popover = document.createElement('dialog')
        popover.tabIndex = -1
        popover.open = true
        popover.innerHTML = '<h2 tabindex="-1">Notifications</h2>'
        document.body.append(popover)
        try {
          for (const [n, part] of [
            popover.querySelector('h2')!,
            popover,
          ].entries()) {
            await refuse(`Meanwhile ${n}`, () => part.focus())
            assert.ok(
              document.activeElement === part,
              'the popover keeps focus',
            )
          }
        } finally {
          popover.remove()
        }
        await refuse('Later', () => other.focus())
        await growth.end()
        assert.ok(document.activeElement === other, 'the field keeps focus')
        assert.equal(seen.length, shown)
      } finally {
        unwatch()
        growth.undo()
        undo()
      }
    })
  }

  it('shows only the pressed decision busy, and the other disabled, while it is out', async () => {
    const answer = held()
    const { scope } = await actions[0]!.start(answer.reply)
    const approve = within(scope).getByRole('button', { name: /Approve/ })
    const reject = within(scope).getByRole('button', { name: /Reject/ })
    for (const [pressed, other] of [
      [approve, reject],
      [reject, approve],
    ] as const) {
      fireEvent.click(pressed)
      await until(() => isBusy(pressed), 'the pressed button busy')
      assert.equal(isBusy(other), false)
      assert.equal(other.hasAttribute('disabled'), true)
      answer.answer(409, { error: 'Not now' })
      await until(() => !isBusy(pressed), 'the answer')
      assert.equal(other.hasAttribute('disabled'), false)
    }
  })
})

describe('An approval’s box', () => {
  let restore: () => void
  let undo: () => void
  // For each test: another file's hook empties the page's head after every one.
  beforeEach(() => {
    restore = fakeLogLayout()
    undo = withTransitions()
  })
  afterEach(() => {
    undo()
    restore()
  })

  /** The waiting run with its approval in another state. */
  const approvalAs = (status: string): RunPage => {
    const run = waiting()
    return {
      ...run,
      stages: [run.stages[0]!, { ...run.stages[1]!, status }],
    }
  }
  /** The master has the run as `run` now, and /live says so. */
  const becomes = async (
    app: ReturnType<typeof open>,
    run: RunPage,
  ): Promise<void> => {
    app.node.set(RUN_PATH, run)
    await act(async () =>
      app.live.socket.frame({
        key: 'run:r1',
        event: 'stages',
        data: run.stages.map(({ name, kind, status, attempt }) => ({
          name,
          kind,
          status,
          attempt,
        })),
      }),
    )
  }
  const box = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('[data-approval="approve"]')
  /** Holds each animation frame until `nextFrame`; `release` gives the browser's back. */
  const heldFrames = (): {
    nextFrame: () => Promise<void>
    release: () => void
  } => {
    const names = ['requestAnimationFrame', 'cancelAnimationFrame'] as const
    const real = names.map(
      (name) => Object.getOwnPropertyDescriptor(globalThis, name)!,
    )
    let count = 0
    const frames = new Map<number, FrameRequestCallback>()
    const fakes = [
      (run: FrameRequestCallback): number => {
        frames.set(++count, run)
        return count
      },
      (id: number): void => void frames.delete(id),
    ]
    names.forEach((name, n) =>
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: fakes[n],
      }),
    )
    return {
      nextFrame: async () =>
        await act(async () => {
          const due = [...frames.values()]
          frames.clear()
          for (const run of due) run(performance.now())
        }),
      release: () =>
        names.forEach((name, n) =>
          Object.defineProperty(globalThis, name, real[n]!),
        ),
    }
  }

  for (const [where, address] of [
    ['on the run page', '/runs/r1'],
    ['in the stage panel', '/runs/r1?stage=approve'],
  ] as const) {
    it(`${where}: is open at once on a page that opens on it, collapses once decided, takes no decision meanwhile, and is dropped once it has settled`, async () => {
      const app = open(address, {
        [RUN_PATH]: waiting(),
        [APPROVE_PATH]: { id: 'r1', number: 182 },
      })
      await heading('Build 26110902')
      const shown = box()!
      const reveal = revealOf(shown)
      assert.equal(isOpen(reveal), true)
      assert.ok(shown.closest('[inert]') == null, 'in reach')
      await act(async () => app.live.socket.accept())
      await becomes(app, approvalAs('succeeded'))
      await until(() => !isOpen(reveal), 'the box collapsing')
      assert.ok(box() === shown, 'the box is still drawn as it collapses')
      assert.ok(shown.closest('[inert]') != null, 'out of reach')
      for (const name of [/Approve/, /Reject/])
        await act(async () =>
          within(shown).getByRole('button', { name }).click(),
        )
      assert.equal(app.node.requests.includes(APPROVE_PATH), false)
      // Something inside it settling does not end it.
      settle(shown.querySelector('.m-grow')!)
      assert.ok(box() === shown)
      settle(reveal)
      assert.ok(box() == null, 'no box')
    })

    it(`${where}: grows in when its stage starts to wait`, async () => {
      const app = open(address, { [RUN_PATH]: approvalAs('queued') })
      await heading('Build 26110902')
      assert.ok(box() == null, 'no box')
      await act(async () => app.live.socket.accept())
      const { nextFrame, release } = heldFrames()
      try {
        await becomes(app, waiting())
        // The arrival is drawn closed first, in the page's list as in the panel's.
        assert.ok(box() == null, 'no box')
        const reveal = document.querySelector(
          address === '/runs/r1'
            ? '.m-page > .m-grow:not([data-open])'
            : '.m-stagepanel__body > .m-grow:not([data-open])',
        )
        assert.ok(reveal != null, 'its Reveal, closed')
        await nextFrame()
        assert.equal(isOpen(reveal), true)
        assert.ok(revealOf(box()!) === reveal)
      } finally {
        release()
      }
    })
  }

  const boxIn = (place: 'page' | 'panel'): HTMLElement | undefined =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-approval="approve"]'),
    ].find(
      (one) => (one.closest('.m-stagepanel') != null) === (place === 'panel'),
    )
  // Chosen from the whole run and left for it, whose panel has no card; then
  // chosen again, and left for another stage.
  const choices = [
    ['/runs/r1?stage=approve', 'page', 'panel'],
    ['/runs/r1', 'panel', 'page'],
    ['/runs/r1?stage=approve', 'page', 'panel'],
    ['/runs/r1?stage=checkout', 'panel', 'page'],
  ] as const

  it('moves between the page and the stage panel as its stage is chosen or left: from one frame on, one collapses, taking no decision, while the other grows in', async () => {
    const app = open('/runs/r1', { [RUN_PATH]: waiting() })
    await heading('Build 26110902')
    const { nextFrame, release } = heldFrames()
    try {
      for (const [address, from, to] of choices) {
        const leaving = boxIn(from)!
        assert.equal(isOpen(revealOf(leaving)), true)
        await act(async () => where.navigate(address))
        assert.ok(boxIn(from) === leaving, `still drawn in the ${from}`)
        assert.equal(isOpen(revealOf(leaving)), true)
        assert.ok(leaving.closest('[inert]') != null, 'out of reach at once')
        assert.ok(boxIn(to) == null, `no box in the ${to} yet`)
        await act(async () =>
          within(leaving)
            .getByRole('button', { name: /Approve/ })
            .click(),
        )
        await nextFrame()
        assert.equal(isOpen(revealOf(leaving)), false)
        assert.equal(isOpen(revealOf(boxIn(to)!)), true)
        assert.ok(boxIn(to)!.closest('[inert]') == null, 'the other in reach')
        assert.notEqual(
          boxIn(to)!.getAttribute('aria-labelledby'),
          leaving.getAttribute('aria-labelledby'),
        )
        await act(async () =>
          within(leaving)
            .getByRole('button', { name: /Approve/ })
            .click(),
        )
        assert.equal(app.node.requests.includes(APPROVE_PATH), false)
        settle(revealOf(leaving))
        assert.ok(boxIn(from) == null, `no box left in the ${from}`)
        assert.equal(document.querySelectorAll('.m-approval').length, 1)
      }
    } finally {
      release()
    }
  })

  it('moves at once under Reduce Motion, where a fading box would keep its height beside the other', async () => {
    const back = matchMedia((query) => query.includes('reduced-motion'))
    open('/runs/r1', { [RUN_PATH]: waiting() })
    await heading('Build 26110902')
    const { nextFrame, release } = heldFrames()
    try {
      for (const [address, from, to] of choices) {
        await act(async () => where.navigate(address))
        assert.ok(boxIn(from) != null && boxIn(to) == null)
        await nextFrame()
        assert.ok(boxIn(from) == null, `no box left in the ${from}`)
        assert.equal(isOpen(revealOf(boxIn(to)!)), true)
      }
    } finally {
      release()
      back()
    }
  })

  it('grows the line for a master that cannot be reached in under its buttons, and out with its words kept', async () => {
    const status = (online: boolean): StatusInfo => ({
      node: 'host',
      link: { online, maintenance: false },
      banners: [],
    })
    const app = open(
      '/runs/r1',
      { [RUN_PATH]: waiting(), '/api/v2/status': status(true) },
      { node: 'host' },
    )
    await heading('Build 26110902')
    await act(async () => app.live.socket.accept())
    const tell = async (online: boolean): Promise<void> =>
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: status(online),
        }),
      )
    await tell(true)
    const reveal = approvalBox().lastElementChild!
    assert.equal(reveal.classList.contains('m-grow'), true)
    assert.equal(
      reveal.previousElementSibling!.classList.contains('m-btngroup'),
      true,
    )
    assert.equal(isOpen(reveal), false)
    assert.equal(reveal.textContent, '')
    await tell(false)
    assert.equal(isOpen(reveal), true)
    assert.match(reveal.textContent!, /^The master is unreachable/)
    await tell(true)
    assert.equal(isOpen(reveal), false)
    assert.match(reveal.textContent!, /^The master is unreachable/)
    settle(reveal)
    assert.equal(reveal.textContent, '')
  })
})

describe('The stage panel’s own content', () => {
  let restore: () => void
  let style: HTMLStyleElement
  beforeEach(() => {
    restore = fakeLogLayout()
    style = document.createElement('style')
    style.textContent =
      '.m-resize { transition-duration: 0.22s; } .m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
  })
  afterEach(() => {
    style.remove()
    restore()
  })

  const panel = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-stagepanel')!
  /** The boxes whose height eases: round the head, the facts, and the steps with the artifacts. */
  const boxes = (): HTMLElement[] => [
    ...panel().querySelectorAll<HTMLElement>('.m-resize--steady'),
  ]
  /** The picture of what a box held before, fading out over what it holds now. */
  const picture = (box: HTMLElement): HTMLElement | null =>
    box.querySelector<HTMLElement>(':scope > [data-ghost]')
  const heights = (): string[] => boxes().map((box) => box.style.height)
  /** Lays the boxes' contents out at these heights. */
  const layOut = (...sizes: number[]): void =>
    act(() =>
      boxes().forEach((box, n) =>
        triggerResize(box.firstElementChild!, sizes[n]!, 600),
      ),
    )
  /** Ends each box's own motion, and the fade of what it held. */
  const finish = (): void =>
    act(() => {
      for (const box of boxes()) {
        fireEvent.transitionEnd(box, { propertyName: 'height' })
        const old = picture(box)
        if (old != null) fireEvent.animationEnd(old)
      }
    })

  it('cross-fades and eases its height as a stage is chosen or left for the whole run, round the same log', async () => {
    open('/runs/r1', { [RUN_PATH]: waiting() })
    await heading('Build 26110902')
    assert.equal(boxes().length, 3)
    layOut(24, 0, 0)
    assert.deepEqual(heights(), ['', '', ''])
    const log = panel().querySelector('.m-log__body')!
    for (const [address, title, old, sizes, was] of [
      [
        '/runs/r1?stage=checkout',
        'checkout',
        ['Whole run', '', ''],
        [32, 44, 90],
        [24, 0, 0],
      ],
      [
        '/runs/r1?stage=approve',
        'approve',
        ['checkout', 'Succeeded', 'Steps'],
        [32, 40, 60],
        [32, 44, 90],
      ],
      [
        '/runs/r1',
        'Whole run',
        ['approve', 'Waiting', 'Steps'],
        [24, 0, 0],
        [32, 40, 60],
      ],
    ] as const) {
      await act(async () => where.navigate(address))
      // Held at the old heights, the old content over the new.
      assert.deepEqual(
        heights(),
        was.map((height) => `${height}px`),
      )
      boxes().forEach((box, n) => {
        const shown = picture(box)!
        assert.ok(shown.textContent!.includes(old[n]!), old[n])
        assert.equal(shown.inert, true)
        assert.ok(shown.querySelector('[id]') == null, 'no id twice')
      })
      const titles = panel().querySelectorAll('#stage-title')
      assert.equal(titles.length, 1)
      assert.ok(titles[0]!.textContent!.includes(title), title)
      layOut(...sizes)
      // One whose new content is as tall as the old has nowhere to go.
      assert.deepEqual(
        heights(),
        sizes.map((height, n) => (height === was[n] ? '' : `${height}px`)),
      )
      finish()
      assert.deepEqual(heights(), ['', '', ''])
      assert.ok(boxes().every((box) => picture(box) == null))
      assert.ok(
        panel().querySelector('.m-log__body') === log,
        'the log is not mounted again',
      )
    }
  })

  it('starts nothing on a read that changes nothing, and keeps Steps closed from stage to stage', async () => {
    const app = open('/runs/r1?stage=checkout', { [RUN_PATH]: waiting() })
    await heading('Build 26110902')
    await act(async () => app.live.socket.accept())
    layOut(32, 44, 90)
    const steps = panel().querySelector('details')!
    steps.open = false
    for (let read = 0; read < 2; read++)
      await act(async () =>
        app.live.socket.frame({
          key: 'run:r1',
          event: 'stages',
          data: waiting().stages.map(({ name, kind, status, attempt }) => ({
            name,
            kind,
            status,
            attempt,
          })),
        }),
      )
    assert.deepEqual(heights(), ['', '', ''])
    assert.ok(boxes().every((box) => picture(box) == null))
    await act(async () => where.navigate('/runs/r1?stage=approve'))
    assert.ok(panel().querySelector('details') === steps)
    assert.equal(steps.open, false)
    // Still in the page, where the browser's find reaches and opens it.
    assert.ok(steps.querySelector('.m-steps, .m-steps__none') != null)
  })

  it('cross-fades the head alone as the master is lost and comes back, with Restart the same button', async () => {
    const status = (online: boolean): StatusInfo => ({
      node: 'host',
      link: { online, maintenance: false },
      banners: [],
    })
    const app = open(
      '/runs/r1?stage=checkout',
      { [RUN_PATH]: runFixture(), '/api/v2/status': status(true) },
      { node: 'host' },
    )
    await heading('Build 26110902')
    await act(async () => app.live.socket.accept())
    layOut(76, 44, 90)
    const restart = within(panel()).getByRole('button', { name: /Restart/ })
    restart.focus()
    for (const [online, was, now] of [
      [false, 76, 112],
      [true, 112, 76],
    ] as const) {
      await act(async () =>
        app.live.socket.frame({
          key: 'shell-status',
          event: 'status',
          data: status(online),
        }),
      )
      const [head, ...rest] = boxes()
      assert.equal(head!.style.height, `${was}px`)
      assert.equal(
        picture(head!)!.textContent!.includes('The master is unreachable'),
        online,
      )
      assert.equal(
        head!.firstElementChild!.textContent!.includes(
          'The master is unreachable',
        ),
        !online,
      )
      assert.ok(rest.every((box) => picture(box) == null))
      layOut(now, 44, 90)
      assert.deepEqual(heights(), [`${now}px`, '', ''])
      finish()
      assert.deepEqual(heights(), ['', '', ''])
      assert.ok(
        within(panel()).getByRole('button', { name: /Restart/ }) === restart,
      )
    }
  })
})
