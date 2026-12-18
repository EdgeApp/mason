import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { after, afterEach, before, describe, it } from 'mocha'
import type { RunPage } from '../../../shared/api/index.js'
import { fakeLogLayout } from '../../test/layout.js'
import { until, where } from '../../test/render.js'
import { heading, open, RUN_PATH, runFixture } from '../../test/runs.js'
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
