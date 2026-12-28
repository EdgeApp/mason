// Cloud pools (screen-09-nodes, screen-09b-nodes-host): machines made on
// demand for a node type, with the monthly budget and its notice. Each pool
// lists its machines; Add a pool on an account or a VM host and Edit are a
// large sheet (Machine; Capacity and retirement), NoMac's variant without
// region, size and image, a host's with its vCPUs, memory and storage
// (hostPools.tsx); Remove is a tier-2 Alert. A VM host pool's machines
// offer Screen sharing. A browser pool (a count in its sheet's Browsers per
// machine) takes no node type or labels; its row says its browsers per
// machine, and each ready machine's leased and offered browsers per set. A
// row's capacity line counts the test machines of a pool that serves them,
// and ends with what a machine costs an hour.
// Machine rows grow in and out (`Reveal`, kept while they leave by
// `useLeaving`), and a value that changes in a row cross-fades in place
// while the line eases to its width (`Resize` with `axis="width"`); a line
// that wraps onto more or fewer lines eases its height (`Resize`).
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react'
import { Link } from 'react-router'
import { asUnknown } from 'cleaners'
import type { CloudBudget } from '../../../../shared/api/admin.js'
import { poolCap } from '../../../../master/cloud/poolCap.js'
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
  HOST_ACCOUNT,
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
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { Alert } from '../../../ui/Alert.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import { Chip } from '../../../ui/Chip.js'
import { EmptyState } from '../../../ui/EmptyState.js'
import { CheckboxInput, StepperInput, TextInput } from '../../../ui/Field.js'
import { Resize, Reveal, useLeaving } from '../../../ui/Grow.js'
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
  onVmHost,
  ScreenSharingSheet,
} from './hostPools.js'
import {
  CardError,
  CardLoading,
  CatalogFailure,
  listOf,
  MachineFields,
  RevealedSubmitError,
  SLUG,
  SubmitError,
  useCatalog,
  useSubmit,
} from './parts.js'
import {
  BrowserSetRows,
  browsers,
  Notice,
} from '../../testDevices/BrowserSetRows.js'
import { lastingFailure, pollDelay } from '../../testDevices/NodeBrowsers.js'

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
 * browser pool's machines run no stage, so its line has no stages part;
 * stages and retirement say nothing of test machines, so the line of a pool
 * that takes no builds has neither.
 */
const capacityRest = (pool: Pool): string =>
  [
    `of at most ${plural(pool.maxNodes, 'machine')}`,
    ...(pool.browsers == null && capacityKind(pool) !== 'tests'
      ? [`${plural(pool.slots, 'stage')} at a time`]
      : []),
    ...(capacityKind(pool) === 'tests'
      ? []
      : [
          `retire after ${pool.ttlMinutes} idle minutes or ${pool.maxHoursPerNode} hours`,
        ]),
  ].join(' · ')

/** What one of a pool's machines costs: `Free`, `$0.0714 an hour each`; none until the master has read it. */
export const poolPrice = (pool: Pool): string | undefined =>
  pool.priceHourly == null
    ? undefined
    : pool.priceHourly === 0
      ? 'Free'
      : `$${pool.priceHourly.toFixed(4).replace(/0{1,2}$/, '')} an hour each`

/** A value within a line: a new one fades in while the line eases to its width. */
function Shifting({ value }: { value: number | string }): JSX.Element {
  return (
    <Resize axis="width">
      <span key={value} className="m-arrive">
        {value}
      </span>
    </Resize>
  )
}

/**
 * A pool's capacity: `1 of at most 3 machines · 1 stage at a time · retire
 * after 60 idle minutes or 24 hours · $0.0714 an hour each`; one that
 * serves test machines counts them too, `1 build and 2 test of at most 3
 * machines · …`. A label that changes what is counted, and a price that
 * becomes known or stops being known, cross-fade the line while its height
 * eases.
 */
function CapacityLine({ pool }: { pool: Pool }): JSX.Element {
  const kind = capacityKind(pool)
  const price = poolPrice(pool)
  return (
    <Resize>
      <div className="m-swap" key={`${kind} ${price != null}`}>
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

/** `2 Generic, 1 GPU`: a browser pool's browsers per machine. */
export const browsersPerMachine = (counts: BrowserCounts): string =>
  askedSets(counts)
    .map((set) => `${counts[set]} ${BROWSER_SET_LABELS[set]}`)
    .join(', ')

/** How long after each pools read lands the next one starts, while a browser or tester pool exists. */
export const poolsPoll = { ms: 5_000 }

/** Whether the page is hidden (another tab, a minimized window), as it changes. */
function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.hidden)
  useEffect(() => {
    const changed = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', changed)
    return (): void => document.removeEventListener('visibilitychange', changed)
  }, [])
  return hidden
}

/**
 * The Nodes page's pools listing. While the page shows, it is read again
 * on each status change, as the nodes are, and `poolsPoll.ms` after each
 * answer while any pool is a browser pool or serves test machines: a
 * machine can start for a lease or a create at any time, and its row's
 * state, address and browsers, or its pool's count, change as it does. The next poll is armed only once the last read has landed; a
 * 4xx stops it, and any other failure backs off, doubling up to 30 s.
 * Nothing is read while the page is hidden, and it is read once when the
 * page shows again.
 */
export function useBrowserPools(): Resource<Pool[]> {
  const hidden = usePageHidden()
  const read = useResource(CLOUD_POOLS_PATH, asPools, {
    invalidatedBy: hidden ? [] : ['status'],
  })
  const { reload, loading, error } = read
  const wasHidden = useRef(hidden)
  useEffect(() => {
    if (wasHidden.current && !hidden) reload()
    wasHidden.current = hidden
  }, [hidden, reload])
  const active =
    read.data?.some(
      (pool) => pool.browsers != null || capacityKind(pool) !== 'build',
    ) === true
  const [failures, setFailures] = useState(0)
  useEffect(() => {
    if (loading) return
    setFailures((n) => (error == null ? 0 : n + 1))
  }, [loading, error])
  const stopped = lastingFailure(error)
  useEffect(() => {
    if (!active || loading || stopped || hidden) return undefined
    const timer = setTimeout(reload, pollDelay(poolsPoll.ms, failures))
    return (): void => clearTimeout(timer)
  }, [active, loading, stopped, hidden, failures, reload])
  return read
}

/** `linux-x86 · DigitalOcean · sfo3 · s-2vcpu-4gb · setup`; a NoMac pool has no region or size. */
export const poolSummary = (
  pool: Pool,
  account: CloudAccountView | undefined,
): string =>
  [
    pool.type,
    account?.name ?? pool.account,
    ...((account?.provider ?? pool.provider) === 'nomac'
      ? []
      : [pool.region, pool.size]),
    pool.labels.join(', '),
  ]
    .filter((part) => part !== '')
    .join(' · ')

/** Where a pool's machines are made: a cloud account, or a VM host of the master's. */
export type PoolTarget =
  | { kind: 'account'; account: CloudAccountView }
  | { kind: 'host'; host: VmHostView }

/** The pool sheet's fields, numbers as typed. */
interface PoolForm {
  name: string
  type: string
  region: string
  size: string
  image: string
  labels: string
  maxNodes: number
  slots: number
  ttlMinutes: string
  maxHoursPerNode: string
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
  return {
    name: pool?.name ?? (mac ? 'macos-cloud' : ''),
    // A cloud account's machines are the cloud's and build; a VM host's
    // are the cluster's own, and build and run setup.
    type: build?.type ?? (target.kind === 'host' ? ON_PREM_TYPE : CLOUD_TYPE),
    region: pool?.region ?? 'sfo3',
    size: pool?.size ?? 's-2vcpu-4gb',
    image: pool?.image ?? local?.image ?? 'ubuntu-24-04-x64',
    labels: (
      build?.labels ??
      (target.kind === 'host' ? [BUILDER_LABEL, SETUP_LABEL] : [BUILDER_LABEL])
    ).join(', '),
    maxNodes: pool?.maxNodes ?? 1,
    slots: pool?.slots ?? 1,
    ttlMinutes: String(pool?.ttlMinutes ?? 60),
    maxHoursPerNode: String(pool?.maxHoursPerNode ?? (mac ? 8 : 24)),
    cpus: pool?.cpus ?? local?.cpus ?? 2,
    memoryGb: pool?.memoryGb ?? local?.memoryGb ?? 2,
    diskGb: pool?.diskGb ?? local?.diskGb ?? 20,
    publicIp: pool?.publicIp === true,
    browsers: { ...NO_BROWSERS, ...pool?.browsers },
  }
}

/** A target's id for its sheet's draft, and its name for the title. */
const targetKey = (target: PoolTarget): string =>
  target.kind === 'account'
    ? target.account.id
    : `${HOST_ACCOUNT}${target.host.fingerprint}`
const targetName = (target: PoolTarget): string =>
  target.kind === 'account' ? target.account.name : target.host.name

/** A whole number in a range, or why not. */
const whole = (text: string, min: number, max: number): string | undefined =>
  /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max
    ? undefined
    : `A whole number from ${min} to ${max}.`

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
  /** The most machines an account's pool may have: NoMac's two, else none. */
  const maxCap =
    account == null
      ? undefined
      : poolCap(account.provider, mac ? 'darwin' : 'linux')
  // What a setup step answered, until the host's next read says the same.
  const [fresh, setFresh] = useState<VmHostFacts | undefined>()
  const facts = host == null ? undefined : (fresh ?? host.facts)
  // Whether the sheet is open now: a step's answer can come after it closed.
  const shown = useRef(open)
  shown.current = open
  const ready = facts == null || hostReady(facts)
  // Taken when the sheet opens: useDraft adopts it as its key changes.
  const start = useMemo(() => poolStart(target, pool), [target, pool])
  const draft = useDraft<PoolForm>(
    open ? `pool:${targetKey(target)}:${pool?.name ?? ''}` : null,
    start,
  )
  const catalog = useCatalog(account, open && account != null && !mac)
  const [errors, setErrors] = useState<Partial<Record<keyof PoolForm, string>>>(
    {},
  )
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
  const record = pool?.browserProbe
  const total = BROWSER_SETS.reduce(
    (sum, browserSet) => sum + form.browsers[browserSet],
    0,
  )
  const maxHours = mac ? 8 : 720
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
    submit.clear()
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
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const slug = 'Lowercase letters, digits and dashes, up to 40.'
    const ttl = whole(form.ttlMinutes, 1, 1440)
    const hours = whole(form.maxHoursPerNode, 1, maxHours)
    const wrong: Partial<Record<keyof PoolForm, string>> = {
      ...(pool == null && !SLUG.test(form.name) ? { name: slug } : {}),
      // A browser pool's Type is not on screen, so what is left in it is not checked.
      ...(browserPool || SLUG.test(form.type) ? {} : { type: slug }),
      ...(ttl == null ? {} : { ttlMinutes: ttl }),
      ...(hours == null ? {} : { maxHoursPerNode: hours }),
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
    if (Object.keys(wrong).length > 0) return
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
      ...(browserPool ? {} : { labels: listOf(form.labels) }),
      maxNodes: Math.min(
        form.maxNodes,
        (limits == null ? maxCap : limits.maxNodes) ?? Infinity,
      ),
      slots: form.slots,
      ttlMinutes: Number(form.ttlMinutes),
      maxHoursPerNode: Number(form.maxHoursPerNode),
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
      dirty={draft.dirty}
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
        ) : budget?.notice != null ? (
          <Banner
            tone="warning"
            icon="monitoring"
            compact
            title={budget.notice}
          />
        ) : budget != null ? (
          <p className="m-t-subhead m-secondary m-nodes__flush">
            Monthly budget across pools, test machines, test storage and Device
            Farm: ${budget.monthly}.
          </p>
        ) : null}
        {host == null && !mac && account != null && (
          <CatalogFailure account={account} catalog={catalog} />
        )}
        {/* Keyed by whether it is a browser pool: the fields swap as a whole. */}
        <Resize>
          <div className="m-swap" key={browserPool ? 'browsers' : 'build'}>
            <FormSection legend="Machine">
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
                  A browser pool runs no builds: it takes the browsers type and
                  no labels.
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
                    onFacts={onFacts}
                    stored={pool}
                  />
                )
              ) : mac ? (
                <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
                  NoMac runs an Apple silicon Mac with Xcode for up to eight
                  hours, and two at once when the account has bought credit and
                  NoMac has a Mac to spare.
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
              {errors.image != null && host != null && (
                <p className="m-nodes__error m-nodes__wide" role="alert">
                  {errors.image}
                </p>
              )}
              {!browserPool && (
                <TextInput
                  label="Labels"
                  optional
                  value={form.labels}
                  onChange={(labels) => set({ labels })}
                  mono
                  verbatim
                  autoComplete="off"
                  help={`Labels its machines carry, comma-separated, for stages that ask for them. A node or pool labelled ${BUILDER_LABEL} takes builds; one labelled ${SETUP_LABEL} runs setup${mac ? '' : `; one labelled ${TESTER_LABEL} serves test machines`}.`}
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
          </div>
        </Resize>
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
            <FormSection legend="Capacity and retirement">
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
                    maxCap == null
                      ? 'Spin up no more than this many at once.'
                      : `1–${maxCap}. The second starts beside the first when NoMac has a Mac to spare.`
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
              <TextInput
                label="Retire after idle minutes"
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
                label="Retire after hours up"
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
 * for a browser pool, once it lists browsers, a chip per set of the pool's
 * counts with its leased and offered browsers. A value that changes
 * cross-fades in place; the chip line grows in and collapses (`Reveal`).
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
  const counts = pool.browsers
  const listed = machine.browsers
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
      <Reveal open={counts != null && listed != null}>
        {counts != null && listed != null && (
          // Keyed by the sets: a re-read that changes them cross-fades the
          // line while its height eases; one that wraps it eases the height.
          <Resize>
            <div className="m-row" key={askedSets(counts).join()}>
              {askedSets(counts).map((browserSet) => (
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
  const local = onVmHost(pool)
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
    <li className="m-list__row m-nodes__row" data-pool={pool.name}>
      <span className="m-list__main m-stack m-nodes__tight m-nodes__pool">
        <span className="m-row">
          <span className="m-t-mono m-nodes__name">{pool.name}</span>
          {host != null && !host.online && (
            <StatusPill status="offline" label={`${host.name} offline`} />
          )}
        </span>
        <span className="m-list__sub m-t-mono-sm">
          {local ? localPoolSummary(pool, host) : poolSummary(pool, account)}
        </span>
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
        <SubmitError submit={remove} />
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
    </li>
  )
}

/**
 * Dollars to the cent, or to a hundredth of a cent below a cent, as
 * `mason machine spend` prints them, so minutes of a small machine never
 * read as no spend.
 */
function dollars(amount: number): string {
  if (amount > 0 && amount < 0.00005) return 'under $0.0001'
  return `$${amount > 0 && amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`
}

/**
 * The budget sentence: this month's spend and each kind's share the master
 * answers, and what creates hold while a reservation is live.
 */
function budgetLine(money: CloudBudget): string {
  if (money.spent == null) return ` Monthly budget: $${money.monthly}.`
  const shares = [
    ['pools', money.pools],
    ['test machines', money.testMachines],
    ['test storage', money.testStorage],
    ['Device Farm', money.deviceFarm?.dollars],
  ]
    .filter((share): share is [string, number] => share[1] != null)
    .map(([name, amount]) => `${name} ${dollars(amount)}`)
  if (money.pending != null && money.pending > 0)
    shares.push(`pending ${dollars(money.pending)}`)
  return ` This month: ${dollars(money.spent)} of $${money.monthly}${shares.length === 0 ? '' : `: ${shares.join(', ')}`}.`
}

/** The Cloud pools card: the budget, every pool, and Add a pool per account and per VM host. */
export function PoolsCard({
  read,
  budget,
  accounts,
  vmHosts,
  canChange,
  canSetUp = false,
  onChanged,
  onHostsChanged = (): void => undefined,
}: {
  read: Resource<Pool[]>
  budget: Resource<CloudBudget>
  accounts: Resource<CloudAccountView[]>
  /** The Macs and Proxmox nodes that host VMs. */
  vmHosts?: Resource<VmHostView[]>
  canChange: boolean
  /** Whether a host's Install Tart, Set up Proxmox, Add template and Screen sharing are offered. */
  canSetUp?: boolean
  onChanged: () => void
  onHostsChanged?: () => void
}): JSX.Element {
  const [adding, setAdding] = useState<string | undefined>()
  // Pools run on DigitalOcean and NoMac only; an AWS account is Device Farm's.
  const all = useMemo(
    () =>
      (accounts.data ?? []).filter(
        (account) =>
          account.provider === 'digitalocean' || account.provider === 'nomac',
      ),
    [accounts.data],
  )
  const hosts = useMemo(() => vmHosts?.data ?? [], [vmHosts?.data])
  // Kept across renders, so an open sheet's draft keeps its start.
  const targets = useMemo(
    () => [
      ...all.map((account): PoolTarget => ({ kind: 'account', account })),
      ...hosts.map((host): PoolTarget => ({ kind: 'host', host })),
    ],
    [all, hosts],
  )
  const money = budget.data
  return (
    <section className="m-card" aria-labelledby="nodes-pools-title">
      <header className="m-card__header">
        <div className="m-card__title">
          <Icon name="cloud" />
          <h2 className="m-t-title3" id="nodes-pools-title">
            Cloud pools
          </h2>
          {money != null && (
            <span className="m-count">Budget ${money.monthly} / month</span>
          )}
        </div>
        {canChange && targets.length > 0 && (
          <div className="m-btngroup">
            {targets.map((target) => (
              <Button
                key={targetKey(target)}
                variant="tinted"
                size="sm"
                icon="add"
                aria-haspopup="dialog"
                onClick={() => setAdding(targetKey(target))}
              >
                Add a pool on {targetName(target)}
              </Button>
            ))}
          </div>
        )}
      </header>
      <div className="m-card__body m-stack">
        <p className="m-t-subhead m-secondary m-nodes__flush">
          Machines made on demand for a node type, reused like your own
          computers and retired when idle.
          {money != null && budgetLine(money)}
        </p>
        {money?.notice != null && (
          <Banner
            tone="warning"
            icon="monitoring"
            compact
            title={money.notice}
          />
        )}
        {budget.error != null && (
          <CardError
            what="The budget"
            message={budget.error.message}
            retry={budget.reload}
          />
        )}
        {canChange && accounts.data != null && all.length === 0 && (
          <p className="m-t-subhead m-secondary m-nodes__flush">
            Add a DigitalOcean or NoMac account on the{' '}
            <Link to="/cloud">Cloud</Link> page to make pools
            {hosts.length > 0 ? ' in the cloud' : ''}.
          </p>
        )}
        {vmHosts?.error != null && (
          <CardError
            what="The VM hosts"
            message={vmHosts.error.message}
            retry={vmHosts.reload}
          />
        )}
        {accounts.error != null && (
          <CardError
            what="The cloud accounts"
            message={accounts.error.message}
            retry={accounts.reload}
          />
        )}
      </div>
      {read.data == null ? (
        read.error != null ? (
          <CardError
            what="The pools"
            message={read.error.message}
            retry={read.reload}
          />
        ) : (
          <CardLoading label="Loading the pools" />
        )
      ) : read.data.length === 0 ? (
        <EmptyState icon="cloud" title="None yet." />
      ) : (
        <ul className="m-list">
          {read.data.map((pool) => (
            <PoolRow
              key={pool.name}
              pool={pool}
              account={all.find((account) => account.id === pool.account)}
              host={hostOfPool(pool, hosts)}
              canChange={canChange}
              canSetUp={canSetUp}
              budget={money}
              onChanged={onChanged}
              onHostChanged={onHostsChanged}
            />
          ))}
        </ul>
      )}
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
            onSaved={onChanged}
            onHostChanged={onHostsChanged}
          />
        ))}
    </section>
  )
}
