// The Cloud page's cards: the monthly budget, its notice and who spent it
// (spendByCaller.tsx), then one per provider (poolProviders.tsx) with its
// pools, machines made on demand for a node type. Each pool lists its machines, and one that serves tests links
// to its test VMs. Add a pool on an account or a VM host and Edit are a large
// sheet (Machine; Capacity and retirement), NoMac's variant without
// region, size and image, a host's with its vCPUs, memory and storage
// (hostPools.tsx); Remove is a tier-2 Alert. A VM host pool's machines
// offer Screen sharing. A browser pool (a count in its sheet's Browsers per
// machine) takes no node type or labels; its row says its browsers per
// machine, and each ready machine's leased and offered browsers per set. A
// row's capacity line counts the test machines of a pool that serves them,
// and ends with what a machine costs an hour; the line under it says when
// its builders and its testers retire. The sheet sets the two apart: the
// builders' fields and the testers' each grow in while its labels ask for
// them.
// Machine rows grow in and out (`Reveal`, kept while they leave by
// `useLeaving`), and a value that changes in a row cross-fades in place
// while the line eases to its width (`Resize` with `axis="width"`); a line
// that wraps onto more or fewer lines eases its height (`Resize`). The
// budget's notice changes its text the same way, on the card and in the sheet.
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react'
import { Link } from 'react-router'
import { asUnknown } from 'cleaners'
import {
  asCloudBudget,
  CLOUD_BUDGET_PATH,
  type CloudBudget,
} from '../../../../shared/api/admin.js'
import { poolCap } from '../../../../master/cloud/poolCap.js'
import { TESTER_SETTINGS } from '../../../../master/cloud/testerLimits.js'
import { probeWarning, setNames } from '../../../../master/nodeBrowsers.js'
import { relativeTime } from '../../../../shared/format.js'
import {
  BROWSER_SET_LABELS,
  BROWSER_SETS,
  type BrowserCounts,
  type BrowserSet,
} from '../../../../shared/api/testDevices.js'
import type { CloudAccountView } from '../../../../shared/api/cloud.js'
import {
  asVmHostViews,
  VM_HOSTS_PATH,
  type VmHostFacts,
  type VmHostView,
} from '../../../../shared/api/vmHosts.js'
import {
  asPools,
  asPoolSaveAnswer,
  CLOUD_POOLS_PATH,
  BUILDER_LABEL,
  CLOUD_TYPE,
  cloudPoolPath,
  ON_PREM_TYPE,
  SETUP_LABEL,
  TESTER_LABEL,
  type Pool,
  type PoolMachine,
  type PoolRequest,
  type PoolSaveAnswer,
} from '../../../../shared/api/nodes.js'
import { useApi } from '../../../api/context.js'
import { usePolled } from '../../../hooks/usePolled.js'
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { useShell } from '../../../layout/ShellContext.js'
import { Alert } from '../../../ui/Alert.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import { Chip } from '../../../ui/Chip.js'
import { EmptyState } from '../../../ui/EmptyState.js'
import { CheckboxInput, StepperInput, TextInput } from '../../../ui/Field.js'
import {
  Resize,
  Reveal,
  showsEmpty,
  SteadyGroup,
  useLeaving,
} from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { FormSection, LargeSheet, useDraft } from '../../../ui/LargeSheet.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import {
  canShareScreen,
  HostSetup,
  hostLimits,
  hostOfPool,
  hostReady,
  localPoolSummary,
  localStart,
  LocalMachineFields,
  LocalMaxMachines,
  useAddTemplate,
  onVmHost,
  ScreenSharingSheet,
} from './hostPools.js'
import {
  CardError,
  CardLoading,
  CatalogFailure,
  focusLabels,
  labelledAs,
  labelsOf,
  LabelsInput,
  labelsWrong,
  sameForm,
  type Labelled,
  type LabelKind,
  MachineFields,
  readState,
  RevealedSubmitError,
  Shifting,
  SLUG,
  SwapText,
  useCatalog,
  useSubmit,
} from './parts.js'
import {
  BudgetBar,
  ProviderSection,
  providersOf,
  targetKey,
  targetName,
  type OpenSpend,
  type PoolTarget,
  type Provider,
} from './poolProviders.js'
import { SpendByCaller, useSpendByCaller } from './spendByCaller.js'
import {
  BrowserSetRows,
  browsers,
  Notice,
} from '../../testDevices/BrowserSetRows.js'
import { Failed, Loading } from '../../projects/project.js'

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? '' : 's'}`

/** The test machines made in a pool that live now. */
const testsIn = (pool: Pool): number => pool.testMachines ?? 0

/** Whether test machines are made in a pool, as the master decides it: the label does nothing on a browser or NoMac pool. */
const servesTests = (pool: Pool): boolean =>
  pool.labels.includes(TESTER_LABEL) &&
  pool.browsers == null &&
  pool.provider !== 'nomac'

/** What a pool's capacity line counts: `build` its own machines, `both` with its test machines, `tests` for a pool that takes no builds. */
const capacityKind = (pool: Pool): 'build' | 'both' | 'tests' =>
  !servesTests(pool) && testsIn(pool) === 0
    ? 'build'
    : pool.labels.includes(BUILDER_LABEL)
      ? 'both'
      : 'tests'

/**
 * The capacity line after its counts: `of at most 3 machines · …`. A
 * browser pool's machines run no stage, so its line has no stages part, and
 * neither has the line of a pool that takes no builds.
 */
const capacityRest = (pool: Pool): string =>
  [
    `of at most ${plural(pool.maxNodes, 'machine')}`,
    ...(pool.browsers == null && capacityKind(pool) !== 'tests'
      ? [`${plural(pool.slots, 'stage')} at a time`]
      : []),
  ].join(' · ')

/** Whether labels ask for machines that run stages: all but Tester with neither Builder nor Setup. */
const runsStages = (labels: readonly string[]): boolean =>
  !labels.includes(TESTER_LABEL) ||
  labels.includes(BUILDER_LABEL) ||
  labels.includes(SETUP_LABEL)

/**
 * When a pool's machines retire: `retire builders after 60 idle minutes or
 * 24 hours · retire testers after 30 idle minutes or 8 hours`, each part only
 * for a pool that makes them. A macOS tester has no idle time, and a browser
 * pool's machines are neither.
 */
export function retirement(pool: Pool): string {
  const after = (hours: number, minutes?: number): string =>
    `after ${minutes == null ? '' : `${plural(minutes, 'idle minute')} or `}${plural(hours, 'hour')}`
  const own = after(pool.maxHoursPerNode, pool.ttlMinutes)
  if (pool.browsers != null) return `retire ${own}`
  const tests = servesTests(pool)
  return [
    ...(!tests || runsStages(pool.labels) ? [`retire builders ${own}`] : []),
    ...(tests && pool.testerMaxHours != null
      ? [`retire testers ${after(pool.testerMaxHours, pool.testerIdleMinutes)}`]
      : []),
  ].join(' · ')
}

/** What one of a pool's machines costs: `Free`, `$0.0714 an hour each`; none until the master has read it. */
export const poolPrice = (pool: Pool): string | undefined =>
  pool.priceHourly == null
    ? undefined
    : pool.priceHourly === 0
      ? 'Free'
      : `$${pool.priceHourly.toFixed(4).replace(/0{1,2}$/, '')} an hour each`

/**
 * A pool's capacity: `1 of at most 3 machines · 1 stage at a time ·
 * $0.0714 an hour each`; one that serves test machines counts them too, `1 build and 2 test of at most 3
 * machines · …`. A label that changes what is counted, a changed maximum or
 * stages, and a price that becomes known or stops being known, cross-fade
 * the line while its height eases.
 */
function CapacityLine({ pool }: { pool: Pool }): JSX.Element {
  const kind = capacityKind(pool)
  const price = poolPrice(pool)
  return (
    <Resize>
      <div
        className="m-swap"
        key={`${kind} ${capacityRest(pool)} ${price != null}`}
      >
        <span className="m-list__sub">
          <Shifting value={pool.machines.length} />
          {kind !== 'build' && (
            <>
              {' build and '}
              <Shifting value={testsIn(pool)} />
              {' test'}
            </>
          )}{' '}
          {capacityRest(pool)}
          {price != null && (
            <>
              {/* The dot stays on the line before, when the price wraps. */}
              {'\u00a0· '}
              <Resize axis="width">
                <span key={price} className="m-arrive">
                  {price}
                </span>
              </Resize>
            </>
          )}
        </span>
      </div>
    </Resize>
  )
}

/** No browsers: a build pool's counts. */
const NO_BROWSERS: BrowserCounts = {
  generic: 0,
  gpu: 0,
  videoDecode: 0,
  hevc: 0,
}

/** Whether counts ask for any browser: a browser pool's. */
const asksBrowsers = (counts: BrowserCounts): boolean =>
  BROWSER_SETS.some((set) => counts[set] > 0)

/** The sets counts ask browsers of, least capable first. */
const askedSets = (counts: BrowserCounts): BrowserSet[] =>
  BROWSER_SETS.filter((set) => counts[set] > 0)

const sumCounts = (a: BrowserCounts, b: BrowserCounts): BrowserCounts =>
  Object.fromEntries(
    BROWSER_SETS.map((set) => [set, a[set] + b[set]]),
  ) as BrowserCounts

/**
 * What the sheet says of a pool's running machines made for the other use
 * than the one it would save: `2 running machines keep taking builds until
 * they retire.` Undefined when there is none.
 */
const keptLine = (
  pool: Pool | undefined,
  browserPool: boolean,
): string | undefined => {
  const other = browserPool ? 'builds' : 'browsers'
  const kept = (pool?.machines ?? []).filter(
    (machine) =>
      machine.madeFor === other &&
      machine.state !== 'retiring' &&
      machine.state !== 'snapshotting',
  ).length
  if (kept === 0) return undefined
  const does = browserPool ? 'taking builds' : 'offering browsers'
  return kept === 1
    ? `1 running machine keeps ${does} until it retires.`
    : `${kept} running machines keep ${does} until they retire.`
}

/** `2 Generic, 1 GPU`: a browser pool's browsers per machine. */
export const browsersPerMachine = (counts: BrowserCounts): string =>
  askedSets(counts)
    .map((set) => `${counts[set]} ${BROWSER_SET_LABELS[set]}`)
    .join(', ')

/** How long after each pools read lands the next one starts, while a browser or tester pool exists. */
export const poolsPoll = { ms: 5_000 }

/**
 * The Cloud page's pools listing. While the page shows, it is read again
 * on each status change, as the nodes are, and `poolsPoll.ms` after each
 * answer (`usePolled`) while any pool is a browser pool or serves test
 * machines: a machine can start for a lease or a create at any time, and
 * its row's state, address and browsers, or its pool's count, change as it
 * does.
 */
export const useBrowserPools = (): Resource<Pool[]> =>
  usePolled(CLOUD_POOLS_PATH, asPools, {
    everyMs: poolsPoll.ms,
    invalidatedBy: ['status'],
    active: (pools) =>
      pools?.some(
        (pool) =>
          pool.browsers != null ||
          capacityKind(pool) !== 'build' ||
          pool.machines.some((machine) => machine.madeFor === 'browsers'),
      ) === true,
  })

/** `linux-x86 · sfo3 · s-2vcpu-4gb · setup`; a NoMac pool has no region or size. Its section names its account. */
export const poolSummary = (
  pool: Pool,
  account: CloudAccountView | undefined,
): string =>
  [
    pool.type,
    ...((account?.provider ?? pool.provider) === 'nomac'
      ? []
      : [pool.region, pool.size]),
    pool.labels.join(', '),
  ]
    .filter((part) => part !== '')
    .join(' · ')

type TesterField = keyof typeof TESTER_SETTINGS

/** The pool sheet's fields, numbers as typed. */
interface PoolForm {
  name: string
  type: string
  region: string
  size: string
  image: string
  labelled: Labelled
  maxNodes: number
  slots: number
  ttlMinutes: string
  maxHoursPerNode: string
  /** A tester pool's; kept while Tester is off. */
  testerMaxHours: string
  testerIdleMinutes: string
  testerCpuPercent: string
  testerSentKbps: string
  /** A VM host pool's. */
  cpus: number
  memoryGb: number
  diskGb: number
  /** A Proxmox pool's: each machine gets a public address. */
  publicIp: boolean
  /** Browsers per machine by set; any above 0 makes it a browser pool. */
  browsers: BrowserCounts
}

function poolStart(target: PoolTarget, pool: Pool | undefined): PoolForm {
  const mac = target.kind === 'account' && target.account.provider === 'nomac'
  const local = target.kind === 'host' ? localStart(target.host.facts) : null
  // A browser pool's type and labels are no build pool's: the hidden Node
  // type and Labels start as a new pool's, for when its counts go to 0.
  const build = pool?.browsers == null ? pool : undefined
  const tester = (field: TesterField): string =>
    String(pool?.[field] ?? TESTER_SETTINGS[field].fallback)
  return {
    name: pool?.name ?? (mac ? 'macos-cloud' : ''),
    // A cloud account's machines are the cloud's and build; a VM host's
    // are the cluster's own, and build and run setup.
    type: build?.type ?? (target.kind === 'host' ? ON_PREM_TYPE : CLOUD_TYPE),
    region: pool?.region ?? 'sfo3',
    size: pool?.size ?? 's-2vcpu-4gb',
    image: pool?.image ?? local?.image ?? 'ubuntu-24-04-x64',
    labelled: labelledAs(
      build?.labels ??
        (target.kind === 'host'
          ? [BUILDER_LABEL, SETUP_LABEL]
          : [BUILDER_LABEL]),
      mac ? 'nomac' : 'pool',
    ),
    maxNodes: pool?.maxNodes ?? 1,
    slots: pool?.slots ?? 1,
    ttlMinutes: String(pool?.ttlMinutes ?? 60),
    maxHoursPerNode: String(pool?.maxHoursPerNode ?? (mac ? 8 : 24)),
    testerMaxHours: tester('testerMaxHours'),
    testerIdleMinutes: tester('testerIdleMinutes'),
    testerCpuPercent: tester('testerCpuPercent'),
    testerSentKbps: tester('testerSentKbps'),
    cpus: pool?.cpus ?? local?.cpus ?? 2,
    memoryGb: pool?.memoryGb ?? local?.memoryGb ?? 2,
    diskGb: pool?.diskGb ?? local?.diskGb ?? 20,
    publicIp: pool?.publicIp === true,
    browsers: { ...NO_BROWSERS, ...pool?.browsers },
  }
}

/** A whole number in a range, or why not. */
const whole = (text: string, min: number, max: number): string | undefined =>
  /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max
    ? undefined
    : `A whole number from ${min} to ${max}.`

/** A tester setting in its range, or why not. */
function testerWrong(field: TesterField, text: string): string | undefined {
  const { min, max } = TESTER_SETTINGS[field]
  if (!('tenths' in TESTER_SETTINGS[field])) return whole(text, min, max)
  return /^\d+(\.\d)?$/.test(text) && Number(text) >= min && Number(text) <= max
    ? undefined
    : `A number from ${min} to ${max}, with at most one decimal.`
}

/** The master's budget notice, on the card and in an account's pool sheet. */
function BudgetNotice({ text }: { text: string }): JSX.Element {
  return <Banner tone="warning" icon="monitoring" compact title={text} />
}

/** How many machines a NoMac pool may have: what its account runs at once, and what the stored pool keeps above that. */
const macsHelp = (
  most: number | undefined,
  stored: number | undefined,
): string => {
  if (most == null)
    return 'NoMac has not said how many Macs this account may run at once. Mason starts no more than NoMac allows.'
  const above = stored != null && stored > most
  const runs =
    most === 1
      ? 'runs 1 Mac at a time for this account, and its pools share it.'
      : `runs up to ${most} Macs at once for this account, and its pools share them.`
  return above
    ? `NoMac now ${runs} This pool keeps its ${stored} until you lower it.`
    : `${most === 1 ? '' : `1–${most}. `}NoMac ${runs}`
}

/** Add a pool on an account or a VM host, or edit one (it keeps its name). */
export function PoolSheet({
  target,
  pool,
  open,
  budget,
  canSetUp = false,
  onClose,
  onSaved,
  onHostChanged,
}: {
  target: PoolTarget
  /** The pool edited; none adds one. */
  pool: Pool | undefined
  open: boolean
  budget: CloudBudget | undefined
  /** Whether Install Tart, Set up Proxmox and Add template are offered (`nodes.change`). */
  canSetUp?: boolean
  onClose: () => void
  onSaved: () => void
  /** A host's facts changed: Tart installed, Proxmox set up, a template made. */
  onHostChanged?: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const formId = useId()
  const account = target.kind === 'account' ? target.account : undefined
  const host = target.kind === 'host' ? target.host : undefined
  const mac = account?.provider === 'nomac'
  const kind: LabelKind = mac ? 'nomac' : 'pool'
  const labelsId = `${formId}-labels`
  // A browser pool's are no build pool's (`poolStart`).
  const storedLabels = pool?.browsers == null ? pool?.labels : undefined
  /** The most machines an account's pool may have: what NoMac runs for it, else none. */
  const maxCap =
    account == null
      ? undefined
      : poolCap(account.provider, mac ? 'darwin' : 'linux', {
          most: account.mostMacs,
          stored: pool?.maxNodes,
        })
  // What a setup step answered, until the host's next read says the same.
  const [fresh, setFresh] = useState<VmHostFacts | undefined>()
  const facts = host == null ? undefined : (fresh ?? host.facts)
  // Whether the sheet is open now: a step's answer can come after it closed.
  const shown = useRef(open)
  shown.current = open
  const ready = facts == null || hostReady(facts)
  // Taken when the sheet opens: useDraft adopts it as its key changes.
  const start = useMemo(() => poolStart(target, pool), [target, pool])
  // A new name whenever the form's fields change: a draft an older version
  // left would be laid over the new fields, and lose what it had typed.
  const draft = useDraft<PoolForm>(
    open ? `poolLabelled:${targetKey(target)}:${pool?.name ?? ''}` : null,
    start,
  )
  const catalog = useCatalog(account, open && account != null && !mac)
  const [errors, setErrors] = useState<Partial<Record<keyof PoolForm, string>>>(
    {},
  )
  const [labelsChecked, setLabelsChecked] = useState(false)
  const form = draft.value
  const set = (fields: Partial<PoolForm>): void =>
    draft.set((was) => ({ ...was, ...fields }))
  const setCount = (browserSet: BrowserSet, count: number): void =>
    draft.set((was) => ({
      ...was,
      browsers: { ...was.browsers, [browserSet]: count },
    }))
  // A browser pool's machines take the browsers type and no labels.
  const browserPool = asksBrowsers(form.browsers)
  const kept = keptLine(pool, browserPool)
  const record = pool?.browserProbe
  const total = BROWSER_SETS.reduce(
    (sum, browserSet) => sum + form.browsers[browserSet],
    0,
  )
  const maxHours = mac ? 8 : 720
  const labels = labelsOf(form.labelled)
  // As the master decides it: a browser or NoMac pool serves no test machines.
  const tests = !browserPool && !mac && labels.includes(TESTER_LABEL)
  const stages = !tests || runsStages(labels)
  // A macOS test machine has no monitor, so it is never idle.
  const macImage =
    facts?.images.find((image) => image.id === form.image)?.os === 'darwin'
  const testerFields: TesterField[] = !tests
    ? []
    : macImage
      ? ['testerMaxHours']
      : [
          'testerMaxHours',
          'testerIdleMinutes',
          'testerCpuPercent',
          'testerSentKbps',
        ]
  // A Proxmox node's public addresses; a stored pool that has the option
  // keeps its checkbox after they are removed, so it can be turned off.
  const publicAddresses =
    facts?.backend === 'proxmox' ? (facts.wan?.addresses.length ?? 0) : 0
  const offersPublicIp =
    host != null &&
    facts?.backend === 'proxmox' &&
    ready &&
    (publicAddresses > 0 || pool?.publicIp === true)
  const close = (): void => {
    draft.clear()
    setErrors({})
    setLabelsChecked(false)
    submit.clear()
    adding.clear()
    setFresh(undefined)
    onClose()
  }
  const onFacts = (next: VmHostFacts): void => {
    // An answer that comes after the sheet closed only reloads the hosts:
    // kept, it would stand for them the next time the sheet opens.
    if (shown.current) {
      setFresh(next)
      // A host made ready (or given a template) offers its images now.
      if (facts != null && !hostReady(facts) && hostReady(next))
        set(localStart(next))
      else if (form.image === '' && next.images.length > 0)
        set({ image: next.images[0]!.id })
    }
    onHostChanged?.()
  }
  const adding = useAddTemplate(host, facts, shown, onFacts)
  // What the Machine section offers: it cross-fades as a whole when that changes.
  const offers = [
    browserPool ? 'browsers' : 'build',
    ...(ready ? ['ready'] : []),
    ...(facts != null && facts.images.length > 0 ? ['images'] : []),
    ...(adding.left.length > 0 ? ['templates'] : []),
    ...(offersPublicIp ? ['public'] : []),
  ].join(' ')
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const slug = 'Lowercase letters, digits and dashes, up to 40.'
    // Fields that are not on screen are not checked: what was typed in them
    // is left out, for the stored values.
    const own = stages ? form : start
    const ttl = whole(own.ttlMinutes, 1, 1440)
    const hours = whole(own.maxHoursPerNode, 1, maxHours)
    const wrong: Partial<Record<keyof PoolForm, string>> = {
      ...(pool == null && !SLUG.test(form.name) ? { name: slug } : {}),
      // A browser pool's Type is not on screen, so what is left in it is not checked.
      ...(browserPool || SLUG.test(form.type) ? {} : { type: slug }),
      ...(ttl == null ? {} : { ttlMinutes: ttl }),
      ...(hours == null ? {} : { maxHoursPerNode: hours }),
    }
    for (const field of testerFields) {
      const why = testerWrong(field, form[field])
      if (why != null) wrong[field] = why
    }
    const limits =
      facts == null
        ? undefined
        : hostLimits(
            facts,
            facts.images.find((image) => image.id === form.image),
            pool,
          )
    if (facts != null && form.image === '') wrong.image = 'Choose a base image.'
    setErrors(wrong)
    const badLabels = browserPool
      ? {}
      : labelsWrong(form.labelled, kind, storedLabels)
    const relabel = Object.keys(badLabels).length > 0
    setLabelsChecked(relabel)
    // The labels stand after the name, type and image, before the rest.
    if (
      relabel &&
      wrong.name == null &&
      wrong.type == null &&
      wrong.image == null
    )
      focusLabels(labelsId, badLabels)
    if (relabel || Object.keys(wrong).length > 0) return
    const name = pool?.name ?? form.name
    const local =
      limits == null
        ? {}
        : {
            image: form.image,
            cpus: Math.min(form.cpus, limits.cpus),
            memoryGb: Math.min(form.memoryGb, limits.memoryGb),
            diskGb: Math.max(
              limits.minDiskGb,
              Math.min(form.diskGb, limits.maxDiskGb),
            ),
          }
    const body: PoolRequest = {
      account: targetKey(target),
      name,
      ...(browserPool ? {} : { type: form.type }),
      ...(mac || host != null
        ? local
        : { region: form.region, size: form.size, image: form.image }),
      ...(browserPool ? {} : { labels }),
      maxNodes: Math.min(
        form.maxNodes,
        (limits == null ? maxCap : limits.maxNodes) ?? Infinity,
      ),
      slots: form.slots,
      ttlMinutes: Number(own.ttlMinutes),
      maxHoursPerNode: Number(own.maxHoursPerNode),
      ...Object.fromEntries(
        testerFields.map((field) => [field, Number(form[field])]),
      ),
      ...(offersPublicIp && form.publicIp ? { publicIp: true } : {}),
      // Every set's count, for a browser pool and for one made a build pool again.
      ...(browserPool || pool?.browsers != null
        ? { browsers: form.browsers }
        : {}),
    }
    // The sets the saved pool asks for that its machines last did not offer.
    let warnings: string[] = []
    if (
      await submit.run(async () => {
        const saved: PoolSaveAnswer =
          pool == null
            ? await client.post(CLOUD_POOLS_PATH, asPoolSaveAnswer, { body })
            : await client.put(cloudPoolPath(pool.name), asPoolSaveAnswer, {
                body,
              })
        warnings = saved.warnings ?? []
      })
    ) {
      const done = pool == null ? `${name} added` : `${name} saved`
      toast(
        warnings.length === 0
          ? { text: done, icon: 'check_circle' }
          : { text: `${done}. ${warnings.join('. ')}.`, icon: 'warning' },
      )
      close()
      onSaved()
    }
  }
  return (
    <LargeSheet
      open={open}
      onClose={close}
      title={
        pool == null
          ? `Add a pool on ${targetName(target)}`
          : `Edit ${pool.name}`
      }
      dirty={draft.dirty && !sameForm(form, start)}
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            icon={pool == null ? 'add' : 'check'}
            busy={submit.busy}
            disabled={!ready}
          >
            {pool == null ? 'Add pool' : 'Save'}
          </Button>
        </>
      )}
    >
      <form
        noValidate
        id={formId}
        className="m-stack"
        onSubmit={(event) => void save(event)}
      >
        {host != null && facts != null ? (
          <Resize>
            <div className="m-stack">
              <HostSetup
                host={host}
                facts={facts}
                canSetUp={canSetUp}
                onFacts={onFacts}
              />
            </div>
          </Resize>
        ) : (
          <Reveal open={budget != null}>
            {budget != null && (
              <Resize>
                <div className="m-swap" key={budget.notice ?? 'budget'}>
                  {budget.notice != null ? (
                    <BudgetNotice text={budget.notice} />
                  ) : (
                    <p className="m-t-subhead m-secondary m-nodes__flush">
                      Monthly budget across pools, test machines, test storage
                      and Device Farm: ${budget.monthly}.
                    </p>
                  )}
                </div>
              </Resize>
            )}
          </Reveal>
        )}
        {host == null && !mac && account != null && (
          <CatalogFailure account={account} catalog={catalog} />
        )}
        <SteadyGroup id={offers} className="m-swap">
          <FormSection
            legend="Machine"
            grid={facts?.backend === 'proxmox' ? 'rows' : true}
          >
            {host != null && facts != null && !ready && (
              <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
                {facts.backend === 'tart'
                  ? 'Install Tart above to choose this pool’s image and size.'
                  : 'Set up Proxmox above to choose this pool’s template and size.'}
              </p>
            )}
            {pool == null && (
              <TextInput
                label="Name"
                value={form.name}
                onChange={(name) => set({ name })}
                required
                mono
                verbatim
                autoComplete="off"
                placeholder={host == null ? 'linux-cloud' : 'linux-local'}
                help="The pool’s name on this master."
                error={errors.name}
              />
            )}
            {browserPool ? (
              <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
                A browser pool runs no builds: it takes the browsers type and no
                labels.
              </p>
            ) : (
              <TextInput
                label="Node type"
                value={form.type}
                onChange={(type) => set({ type })}
                required
                mono
                verbatim
                autoComplete="off"
                placeholder={
                  facts == null
                    ? 'linux-x86'
                    : facts.backend === 'tart'
                      ? 'linux-arm64'
                      : `linux-${facts.arch}`
                }
                help="Type of node as specified in the Masonfile."
                error={errors.type}
              />
            )}
            {host != null && facts != null ? (
              ready && (
                <LocalMachineFields
                  host={host}
                  facts={facts}
                  value={form}
                  onChange={(fields) => set(fields)}
                  canSetUp={canSetUp}
                  adding={adding}
                  stored={pool}
                  imageError={errors.image}
                />
              )
            ) : mac ? (
              <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
                NoMac runs an Apple silicon Mac with Xcode for up to eight
                hours.
              </p>
            ) : (
              account != null && (
                <MachineFields
                  catalog={catalog}
                  value={form}
                  onChange={(choice) => set(choice)}
                  imageLabel="Base image"
                />
              )
            )}
            {!browserPool && (
              <LabelsInput
                id={labelsId}
                kind={kind}
                value={form.labelled}
                onChange={(labelled) => set({ labelled })}
                checked={labelsChecked}
                stored={storedLabels}
              />
            )}
            {offersPublicIp && (
              <CheckboxInput
                label="Public address"
                checked={form.publicIp}
                onChange={(publicIp) => set({ publicIp })}
                help={
                  publicAddresses > 0
                    ? `Each machine gets one of ${host.name}’s ${publicAddresses} public ${publicAddresses === 1 ? 'address' : 'addresses'} for its life.`
                    : `${host.name} has no public addresses now: this pool makes no machines until this is off or an address is added.`
                }
              />
            )}
          </FormSection>
        </SteadyGroup>
        <FormSection legend="Browsers per machine" grid={false}>
          <div className="m-stack">
            <BrowserSetRows
              sets={BROWSER_SETS}
              counts={form.browsers}
              onCount={setCount}
            />
            {/* A closed Reveal per set, so its notice grows in when its count or a re-read rules it out. */}
            {BROWSER_SETS.map((browserSet) => {
              const unsupported =
                record != null &&
                form.browsers[browserSet] > 0 &&
                !record.supported.includes(browserSet)
              return (
                <Reveal key={browserSet} open={unsupported}>
                  {unsupported && pool != null && (
                    <Notice>
                      {probeWarning(pool.name, browserSet, record.supported)}.
                    </Notice>
                  )}
                </Reveal>
              )
            })}
            <Reveal open={kept != null}>
              {kept != null && (
                <Resize>
                  <div className="m-swap" key={kept}>
                    <Notice>{kept}</Notice>
                  </div>
                </Resize>
              )}
            </Reveal>
            {/* Keyed by the total: the new one cross-fades in over the old. It
                keeps no bottom margin, which would add to the probe line's top one. */}
            <Resize>
              <div className="m-swap" key={total}>
                <p className="m-t-callout m-nodes__total">
                  Total: {browsers(total)} per machine
                </p>
              </div>
            </Resize>
            <Resize>
              <div className="m-swap" key={record == null ? 'none' : 'probed'}>
                <p className="m-t-callout m-secondary">
                  {record == null ? (
                    'Not probed yet: the first machine’s engine checks its browser'
                  ) : (
                    <>
                      Last probed {relativeTime(record.at, Date.now())}:{' '}
                      {record.supported.length === 0
                        ? 'no browser'
                        : setNames(record.supported)}
                      {record.browser != null && (
                        <>
                          {' '}
                          <Chip kind="mono">{record.browser}</Chip>
                        </>
                      )}
                    </>
                  )}
                </p>
              </div>
            </Resize>
          </div>
        </FormSection>
        {/* Keyed by whether it is a browser pool, as the Machine section: its
            machines run no stage, so Stages per machine leaves with the swap. */}
        <Resize>
          <div className="m-swap" key={browserPool ? 'browsers' : 'build'}>
            <FormSection legend="Capacity and retirement" grid={false}>
              <div className="m-stack">
                <SteadyGroup id={ready ? 'ready' : ''}>
                  <div className="m-formsection__grid m-formsection__grid--fill">
                    {host != null && facts != null ? (
                      ready && (
                        <LocalMaxMachines
                          facts={facts}
                          value={form}
                          onChange={(fields) => set(fields)}
                        />
                      )
                    ) : (
                      <StepperInput
                        label="Max machines"
                        value={Math.min(form.maxNodes, maxCap ?? Infinity)}
                        onChange={(maxNodes) => set({ maxNodes })}
                        min={1}
                        max={maxCap}
                        unit="machines"
                        help={
                          mac ? (
                            <SwapText
                              text={macsHelp(account?.mostMacs, pool?.maxNodes)}
                            />
                          ) : (
                            'Spin up no more than this many at once.'
                          )
                        }
                      />
                    )}
                    {!browserPool && (
                      <StepperInput
                        label="Stages per machine"
                        value={form.slots}
                        onChange={(slots) => set({ slots })}
                        min={1}
                        max={64}
                        unit="stages"
                        help="1–64. How many stages one machine runs at the same time."
                      />
                    )}
                  </div>
                </SteadyGroup>
                <Reveal open={stages} reach>
                  <div className="m-formsection__grid m-formsection__grid--fill">
                    <TextInput
                      label={
                        browserPool
                          ? 'Retire after idle minutes'
                          : 'Retire builder VM after idle minutes'
                      }
                      value={form.ttlMinutes}
                      onChange={(ttlMinutes) => set({ ttlMinutes })}
                      required
                      mono
                      inputMode="numeric"
                      autoComplete="off"
                      help={
                        browserPool
                          ? '1–1440. A machine with no browser leased for this long is shut down and deleted.'
                          : '1–1440. A machine with no stage to run for this long is shut down and deleted.'
                      }
                      error={errors.ttlMinutes}
                    />
                    <TextInput
                      label={
                        browserPool
                          ? 'Retire after hours up'
                          : 'Retire builder VM after hours up'
                      }
                      value={form.maxHoursPerNode}
                      onChange={(maxHoursPerNode) => set({ maxHoursPerNode })}
                      required
                      mono
                      inputMode="numeric"
                      autoComplete="off"
                      help={
                        browserPool
                          ? `1–${maxHours}. A machine is replaced after this many hours, even if it keeps getting work; it takes no new browser lease in its last 10 minutes, and no lease outlives it.`
                          : `1–${maxHours}. A machine is replaced after this many hours, even if it keeps getting work; its current stage finishes first.`
                      }
                      error={errors.maxHoursPerNode}
                    />
                  </div>
                </Reveal>
                {/* The hours stand first, alone in their row: a macOS image collapses the rest. */}
                <Reveal open={tests} reach>
                  <div className="m-stack">
                    <div className="m-formsection__grid m-formsection__grid--fill">
                      <TextInput
                        label="Retire tester VM after hours up"
                        value={form.testerMaxHours}
                        onChange={(testerMaxHours) => set({ testerMaxHours })}
                        required
                        mono
                        inputMode="numeric"
                        autoComplete="off"
                        help="1–720. A tester VM is destroyed after this many hours, even in use."
                        error={errors.testerMaxHours}
                      />
                    </div>
                    <Reveal open={!macImage} reach>
                      <div className="m-formsection__grid m-formsection__grid--fill">
                        <TextInput
                          label="Retire tester VM after idle minutes"
                          value={form.testerIdleMinutes}
                          onChange={(testerIdleMinutes) =>
                            set({ testerIdleMinutes })
                          }
                          required
                          mono
                          inputMode="numeric"
                          autoComplete="off"
                          help="10–1440. A tester VM is idle when it has no SSH traffic and both limits below hold for this long."
                          error={errors.testerIdleMinutes}
                        />
                        <TextInput
                          label="CPU below (%)"
                          value={form.testerCpuPercent}
                          onChange={(testerCpuPercent) =>
                            set({ testerCpuPercent })
                          }
                          required
                          mono
                          inputMode="decimal"
                          autoComplete="off"
                          help="0.1–100. The average over the idle minutes, across the whole machine."
                          error={errors.testerCpuPercent}
                        />
                        <TextInput
                          label="Outbound bandwidth below (kbps)"
                          value={form.testerSentKbps}
                          onChange={(testerSentKbps) => set({ testerSentKbps })}
                          required
                          mono
                          inputMode="numeric"
                          autoComplete="off"
                          help="2–100000. What it receives does not count."
                          error={errors.testerSentKbps}
                        />
                      </div>
                    </Reveal>
                  </div>
                </Reveal>
              </div>
            </FormSection>
          </div>
        </Resize>
        <RevealedSubmitError submit={submit} />
      </form>
    </LargeSheet>
  )
}

/**
 * A pool machine's lines: its id, state, address and Screen sharing, and
 * for one that lists browsers, a chip per set of its pool's counts (of its
 * own once the pool offers none) with its leased and offered browsers. A
 * value that changes cross-fades in place; the chip line grows in and
 * collapses (`Reveal`).
 */
function MachineLines({
  pool,
  machine,
  local,
  canShare,
  onShare,
}: {
  pool: Pool
  machine: PoolMachine
  /** A VM host pool's: its machines' vm:<name> addresses never show. */
  local: boolean
  canShare: boolean
  onShare: () => void
}): JSX.Element {
  const listed = machine.browsers
  // One made for browsers keeps its chips once its pool offers none.
  const sets =
    listed == null
      ? []
      : askedSets(pool.browsers ?? sumCounts(listed.offered, listed.leased))
  const address = machine.publicAddress ?? (local ? undefined : machine.address)
  return (
    <div className="m-stack m-nodes__pool">
      <div className="m-row">
        <span className="m-chip m-chip--mono">{machine.id}</span>
        <Resize axis="width">
          <StatusPill
            key={machine.state}
            status={machine.state}
            quiet
            className="m-arrive"
          />
        </Resize>
        {address != null && (
          <span className="m-t-mono-sm m-tertiary m-arrive">{address}</span>
        )}
        {canShare && (
          // Its icon alone on every row, so a row that also shows
          // a public address keeps one line like the rest.
          <Button
            variant="plain"
            size="sm"
            icon="desktop_mac"
            iconOnly
            label={`Screen sharing ${machine.id}`}
            aria-haspopup="dialog"
            className="m-arrive"
            onClick={onShare}
          />
        )}
      </div>
      <Reveal open={listed != null && sets.length > 0}>
        {listed != null && sets.length > 0 && (
          // Keyed by the sets: a re-read that changes them cross-fades the
          // line while its height eases; one that wraps it eases the height.
          <Resize>
            <div className="m-row" key={sets.join()}>
              {sets.map((browserSet) => (
                <Chip key={browserSet} className="m-arrive">
                  <span>
                    {BROWSER_SET_LABELS[browserSet]}{' '}
                    <Resize axis="width">
                      <span
                        key={listed.leased[browserSet]}
                        className="m-arrive"
                      >
                        {listed.leased[browserSet]}
                      </span>
                    </Resize>
                    /
                    <Resize axis="width">
                      <span
                        key={listed.offered[browserSet]}
                        className="m-arrive"
                      >
                        {listed.offered[browserSet]}
                      </span>
                    </Resize>{' '}
                    leased
                  </span>
                </Chip>
              ))}
            </div>
          </Resize>
        )}
      </Reveal>
    </div>
  )
}

/** One pool: what it makes, its capacity and its machines; a manager's Edit and Remove. */
function PoolRow({
  pool,
  account,
  host,
  canChange,
  canSetUp,
  seesTests,
  budget,
  onChanged,
  onHostChanged,
}: {
  pool: Pool
  account: CloudAccountView | undefined
  /** A VM host pool's host, while the master knows it. */
  host: VmHostView | undefined
  canChange: boolean
  canSetUp: boolean
  /** Whether the viewer may open the list of test VMs. */
  seesTests: boolean
  budget: CloudBudget | undefined
  onChanged: () => void
  onHostChanged: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const remove = useSubmit()
  const [editing, setEditing] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [sharing, setSharing] = useState<PoolMachine | undefined>()
  const machines = useLeaving(pool.machines, (machine) => machine.id)
  const perMachine =
    pool.browsers == null ? undefined : browsersPerMachine(pool.browsers)
  const retires = retirement(pool)
  const local = onVmHost(pool)
  const offline = host != null && !host.online
  const summary = local
    ? localPoolSummary(pool, host)
    : poolSummary(pool, account)
  const target: PoolTarget | undefined = useMemo(
    () =>
      host != null
        ? { kind: 'host', host }
        : account != null
          ? { kind: 'account', account }
          : undefined,
    [host, account],
  )
  return (
    <div className="m-list__row m-nodes__row" data-pool={pool.name}>
      <span className="m-list__main m-stack m-nodes__tight m-nodes__pool">
        {/* Keyed by whether its host is offline: the pill fades in and out while the line's height eases. */}
        <Resize>
          <div className="m-row m-arrive" key={offline ? 'offline' : ''}>
            <span className="m-t-mono m-nodes__name">{pool.name}</span>
            {offline && (
              <StatusPill status="offline" label={`${host.name} offline`} />
            )}
          </div>
        </Resize>
        {/* Keyed by its text: a changed label or size cross-fades in while the height eases. */}
        <Resize>
          <div className="m-swap" key={summary}>
            <span className="m-list__sub m-t-mono-sm">{summary}</span>
          </div>
        </Resize>
        <Reveal open={perMachine != null}>
          {perMachine != null && (
            // Keyed by the counts: new ones cross-fade in over the old while the height eases.
            <Resize>
              <div className="m-list__sub m-swap" key={perMachine}>
                Browsers per machine: {perMachine}
              </div>
            </Resize>
          )}
        </Reveal>
        <CapacityLine pool={pool} />
        {/* Keyed by its text, as the summary: a changed setting or label cross-fades in while the height eases. */}
        <Resize>
          <div className="m-list__sub m-swap" key={retires}>
            {retires}
          </div>
        </Resize>
        <Reveal
          open={pool.machines.length > 0}
          // The list settled closed: the rows that left with it are gone.
          onClosed={() => {
            for (const row of machines) if (!row.present) row.onClosed()
          }}
        >
          {pool.machines.length > 0 && (
            <ul
              className="m-nodes__machines m-nodes__machines--reveal"
              aria-label={`${pool.name}’s machines`}
            >
              {machines.map(({ key, item: machine, present, onClosed }) => (
                <li key={key}>
                  <Reveal open={present} onClosed={onClosed}>
                    <MachineLines
                      pool={pool}
                      machine={machine}
                      local={local}
                      canShare={canSetUp && canShareScreen(pool, machine)}
                      onShare={() => setSharing(machine)}
                    />
                  </Reveal>
                </li>
              ))}
            </ul>
          )}
        </Reveal>
        <Reveal open={seesTests && servesTests(pool)}>
          <Link className="m-t-subhead" to="/test-devices?tab=vms">
            View its test VMs
          </Link>
        </Reveal>
        <RevealedSubmitError submit={remove} />
      </span>
      {canChange && (
        <span className="m-list__end">
          <Button
            variant="secondary"
            size="sm"
            icon="edit"
            aria-haspopup="dialog"
            aria-label={`Edit ${pool.name}`}
            disabled={target == null}
            title={
              target != null
                ? undefined
                : local
                  ? 'Its VM host is gone'
                  : 'Its cloud account is gone'
            }
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
          <Button
            variant="danger"
            size="sm"
            icon="delete"
            aria-haspopup="dialog"
            aria-label={`Remove ${pool.name}`}
            busy={remove.busy}
            onClick={() => setRemoving(true)}
          >
            Remove
          </Button>
        </span>
      )}
      {canChange && target != null && (
        <PoolSheet
          target={target}
          pool={pool}
          open={editing}
          budget={budget}
          canSetUp={canSetUp}
          onClose={() => setEditing(false)}
          onSaved={onChanged}
          onHostChanged={onHostChanged}
        />
      )}
      {sharing != null && (
        <ScreenSharingSheet
          pool={pool}
          machine={sharing}
          open
          onClose={() => setSharing(undefined)}
        />
      )}
      {canChange && (
        <Alert
          open={removing}
          title={`Remove the pool ${pool.name}?`}
          message={`Its ${plural(pool.machines.length, 'machine')} retire: each finishes its current stage and is destroyed. Stages that ask for ${pool.type} wait for another node.`}
          confirm="Remove"
          tone="danger"
          busy={remove.busy}
          onCancel={() => setRemoving(false)}
          onConfirm={() =>
            void remove
              .run(async () => {
                await client.delete(cloudPoolPath(pool.name), asUnknown)
              })
              .then((done) => {
                setRemoving(false)
                if (!done) return
                toast({ text: `${pool.name} removed`, icon: 'delete' })
                onChanged()
              })
          }
        />
      )}
    </div>
  )
}

/**
 * The month's budget: spent against it, or the amount alone from a master
 * that does not say what was spent. It is read again when the shell's status
 * says that spend passed a threshold, not on each status: its route reads the
 * whole month's spend. A master that has just started has yet to read the
 * spend, and says so: the last level stands until it has.
 */
function BudgetSection({ read }: { read: Resource<CloudBudget> }): JSX.Element {
  const { status } = useShell()
  const { reload } = read
  const known = status != null
  const level = status?.cloudBudget
  const pending = status?.cloudBudgetPending === true
  /** The level of the last status; none until the first one. */
  const lastLevel = useRef<{ level: typeof level } | null>(null)
  useEffect(() => {
    if (!known) return
    const last = lastLevel.current
    if (pending && last != null) return
    lastLevel.current = { level }
    if (last != null && last.level !== level) reload()
  }, [known, pending, level, reload])
  const callers = useSpendByCaller(read)
  const money = read.data
  const state = readState(read)
  return (
    <section className="m-card" aria-label="Monthly budget">
      <Resize>
        <div
          key={money != null && money.spent == null ? 'unspent' : state}
          className="m-swap"
        >
          {state === 'loading' && <CardLoading label="Loading the budget" />}
          {money != null && (
            <div className="m-card__body m-stack">
              {money.spent == null ? (
                <p className="m-nodes__flush">
                  Monthly budget: ${money.monthly}.
                </p>
              ) : (
                <BudgetBar money={money} spent={money.spent} />
              )}
              <Reveal open={money.notice != null}>
                {money.notice != null && (
                  <Resize>
                    <div className="m-swap" key={money.notice}>
                      <BudgetNotice text={money.notice} />
                    </div>
                  </Resize>
                )}
              </Reveal>
              <SpendByCaller budget={money} read={callers} />
            </div>
          )}
        </div>
      </Resize>
      {/* A read that fails later keeps the last amounts, and says so under them. */}
      <Reveal open={read.error != null}>
        {read.error != null && (
          <CardError
            what="The budget"
            message={read.error.message}
            retry={read.reload}
          />
        )}
      </Reveal>
    </section>
  )
}

/** A VM host's header: its name, its kind, and the way to its node. */
function HostHead({ host }: { host: VmHostView }): JSX.Element {
  return (
    <header className="m-card__header m-nodes__nodehead">
      <span className="m-glyphbox">
        <Icon name="dns" />
      </span>
      <div className="m-list__main">
        <h2 className="m-t-title3 m-wrap-any">{host.name}</h2>
        <span className="m-t-subhead m-secondary">
          {host.facts.backend === 'proxmox' ? 'Proxmox host' : 'Tart VM host'}
        </span>
      </div>
      <Link className="m-t-subhead" to="/nodes">
        View node
      </Link>
    </header>
  )
}

/** Cards of one kind, each growing in as it arrives and collapsing as it goes, and `empty` in the place of none. */
function Cards<P extends Provider>({
  providers,
  empty,
  children,
}: {
  providers: P[]
  empty?: ReactNode
  children: (provider: P) => ReactNode
}): JSX.Element {
  const cards = useLeaving(providers, ({ key }) => key)
  return (
    <>
      {empty != null && (
        <Reveal open={showsEmpty(cards, providers.length)} unclipped>
          {empty}
        </Reveal>
      )}
      {cards.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed} unclipped>
          {children(item)}
        </Reveal>
      ))}
    </>
  )
}

const NO_POOLS: Pool[] = []
const NO_HOSTS: VmHostView[] = []

/**
 * The Cloud page's cards: the budget, then one per cloud account, per VM
 * host, and per one that is gone with pools or spend left. The page passes
 * the accounts it holds, so its changes show at once, and draws each one's
 * header and facts (`children`). The pools, budget and VM hosts are read
 * here, each loading and failing in its own place, so their answers render
 * these cards and not the page or its sheets.
 */
export const CloudProviders = memo(function CloudProviders({
  accounts,
  error,
  reload,
  canChange,
  canSetUp,
  seesTests,
  children,
}: {
  /** The accounts, once read. */
  accounts: CloudAccountView[] | undefined
  /** Why the accounts could not be read, and reading them again. */
  error: string | undefined
  reload: () => void
  canChange: boolean
  /** Whether a host's Install Tart, Set up Proxmox, Add template and Screen sharing are offered. */
  canSetUp: boolean
  /** Whether the viewer may open the list of test VMs. */
  seesTests: boolean
  children: (account: CloudAccountView) => ReactNode
}): JSX.Element {
  const pools = useBrowserPools()
  const budget = useResource(CLOUD_BUDGET_PATH, asCloudBudget)
  const vmHosts = useResource(VM_HOSTS_PATH, asVmHostViews)
  const [adding, setAdding] = useState<string | undefined>()
  const [open, setOpen] = useState<OpenSpend | undefined>()
  const money = budget.data
  const machines = vmHosts.data ?? NO_HOSTS
  const providers = useMemo(
    () => providersOf(accounts, machines, pools.data ?? NO_POOLS, money),
    [accounts, machines, pools.data, money],
  )
  // Kept across pools and budget answers, so an open sheet's draft keeps its start.
  const targets = useMemo(() => {
    const at = providersOf(accounts, machines, NO_POOLS, undefined)
    return [...at.accounts, ...at.hosts].flatMap(({ target }) =>
      target == null ? [] : [target],
    )
  }, [accounts, machines])
  const accountState =
    accounts != null ? 'read' : error != null ? 'failed' : 'loading'
  const hostState = readState(vmHosts)
  const changed = (): void => {
    pools.reload()
    budget.reload()
  }
  const card = (provider: Provider, top: ReactNode): JSX.Element => (
    <ProviderSection
      provider={provider}
      top={top}
      read={pools}
      split={money?.byAccount != null}
      open={open?.account === provider.key ? open.category : undefined}
      onOpen={(category) =>
        setOpen(
          category == null ? undefined : { account: provider.key, category },
        )
      }
      onAdd={
        canChange && provider.target != null
          ? (): void => setAdding(provider.key)
          : undefined
      }
    >
      {(pool) => (
        <PoolRow
          pool={pool}
          account={accounts?.find((account) => account.id === pool.account)}
          host={hostOfPool(pool, machines)}
          canChange={canChange}
          canSetUp={canSetUp}
          seesTests={seesTests}
          budget={money}
          onChanged={changed}
          onHostChanged={vmHosts.reload}
        />
      )}
    </ProviderSection>
  )
  return (
    <>
      <div className="m-stack m-stack--lg">
        <BudgetSection read={budget} />
        <Resize>
          <div key={accountState} className="m-swap m-stack m-stack--lg">
            {accountState === 'loading' && (
              <Loading label="Loading the cloud accounts" />
            )}
            {accountState === 'failed' && (
              <Failed
                what="The cloud accounts"
                message={error ?? ''}
                retry={reload}
              />
            )}
            {accountState === 'read' && (
              <Cards
                providers={providers.accounts}
                empty={
                  <section className="m-card">
                    <EmptyState icon="cloud" title="No cloud accounts yet.">
                      {canChange
                        ? 'Add a DigitalOcean or NoMac account to make pools and a host in, or an AWS account for Device Farm.'
                        : undefined}
                    </EmptyState>
                  </section>
                }
              >
                {(provider) => card(provider, children(provider.account))}
              </Cards>
            )}
          </div>
        </Resize>
        <Reveal
          open={hostState !== 'read' || providers.hosts.length > 0}
          unclipped
        >
          <Resize>
            <div key={hostState} className="m-swap m-stack m-stack--lg">
              {hostState === 'read' ? (
                <Cards providers={providers.hosts}>
                  {(provider) =>
                    card(provider, <HostHead host={provider.vmHost} />)
                  }
                </Cards>
              ) : (
                <section className="m-card" aria-label="VM hosts">
                  {hostState === 'loading' ? (
                    <CardLoading label="Loading the VM hosts" />
                  ) : (
                    <CardError
                      what="The VM hosts"
                      message={vmHosts.error?.message ?? ''}
                      retry={vmHosts.reload}
                    />
                  )}
                </section>
              )}
            </div>
          </Resize>
        </Reveal>
        {/* One is gone only once both lists that could name it have answered. */}
        <Cards
          providers={
            accountState === 'loading' || hostState === 'loading'
              ? []
              : providers.gone
          }
        >
          {(provider) =>
            card(
              provider,
              <header className="m-card__header m-nodes__nodehead">
                <span className="m-glyphbox">
                  <Icon name={provider.host ? 'dns' : 'cloud'} />
                </span>
                <div className="m-list__main">
                  <h2 className="m-t-title3 m-wrap-any">{provider.name}</h2>
                </div>
              </header>,
            )
          }
        </Cards>
      </div>
      {canChange &&
        targets.map((target) => (
          <PoolSheet
            key={targetKey(target)}
            target={target}
            pool={undefined}
            open={adding === targetKey(target)}
            budget={money}
            canSetUp={canSetUp}
            onClose={() => setAdding(undefined)}
            onSaved={changed}
            onHostChanged={vmHosts.reload}
          />
        ))}
    </>
  )
})
