// Pools on a VM host (a Mac running Tart, a Proxmox node): the parts of
// Add a pool on <host> that a cloud account's sheet lacks. Install Tart and
// Set up Proxmox banners until the host can make VMs, then
// LocalMachineFields (vCPUs, memory, storage, base image, Add template on
// Proxmox) sized to what the host has; and the Screen sharing sheet a pool
// machine's row opens.
import { useState, type JSX, type KeyboardEvent } from 'react'
import {
  HOST_ACCOUNT,
  MACOS_LEAST,
  asProxmoxStepResult,
  asTartInstallResult,
  vmHostProxmoxPath,
  vmHostTartPath,
  vmHostTemplatesPath,
  vmHostWanPath,
  type ProxmoxFacts,
  type ProxmoxStepResult,
  type TartFacts,
  type VmHostAddressHolder,
  type VmHostFacts,
  type VmHostView,
  type VmImageOffer,
} from '../../../../shared/api/vmHosts.js'
import type { Pool, PoolMachine } from '../../../../shared/api/nodes.js'
import { poolCap } from '../../../../master/cloud/poolCap.js'
import { useApi } from '../../../api/context.js'
import { Alert } from '../../../ui/Alert.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import { Chip } from '../../../ui/Chip.js'
import { CopyField } from '../../../ui/CopyField.js'
import {
  SelectInput,
  StepperInput,
  TextInput,
  type SelectGroup,
  type SelectOption,
} from '../../../ui/Field.js'
import { FormSection } from '../../../ui/LargeSheet.js'
import { Sheet } from '../../../ui/Sheet.js'
import { StatusPill } from '../../../ui/StatusPill.js'
import { useToast } from '../../../ui/Toast.js'
import { SubmitError, SwapText, useSubmit } from './parts.js'

/** Machine states whose VM is running, so its screen can be shared. */
const SHAREABLE = new Set(['pairing', 'ready', 'retiring'])

/** The VM host a pool's `host:<fingerprint>` account names. */
export const hostOfPool = (
  pool: Pool,
  hosts: readonly VmHostView[],
): VmHostView | undefined =>
  hosts.find((host) => `${HOST_ACCOUNT}${host.fingerprint}` === pool.account)

/** Whether a pool's machines are VMs on a host of the master's. */
export const onVmHost = (pool: Pool): boolean =>
  pool.account.startsWith(HOST_ACCOUNT)

/** Whether a host can make VMs now: Tart installed, or Proxmox set up. */
export const hostReady = (facts: VmHostFacts): boolean =>
  facts.backend === 'tart' ? facts.tartVersion != null : facts.setUp

/** What the host's VMs are, for its Add a pool sheet's words. */
const hostKind = (facts: VmHostFacts): string =>
  facts.backend === 'tart' ? 'Mac' : 'Proxmox node'

/** The smallest disk a pool of the image may have, in whole tens of GB. */
export function minDiskOf(image: VmImageOffer | undefined): number {
  return Math.max(10, Math.ceil((image?.minDiskGb ?? 0) / 10) * 10)
}

/** A stored pool's machine shape, which its sheet may keep as it is. */
export interface StoredShape {
  image?: string
  cpus?: number
  memoryGb?: number
  diskGb?: number
}

/**
 * What the master lets a pool on this host ask for, as it checks at save:
 * a VM's whole disk must fit the host's free disk. A stored pool of the
 * same image may keep its own shape, which the master keeps as it is
 * after the host fills up.
 */
export function hostLimits(
  facts: VmHostFacts,
  image: VmImageOffer | undefined,
  stored?: StoredShape,
): {
  minCpus: number
  cpus: number
  minMemoryGb: number
  memoryGb: number
  minDiskGb: number
  maxDiskGb: number
  /** Two for a Mac's macOS VMs; none otherwise. */
  maxNodes: number | undefined
} {
  const macos = image?.os === 'darwin'
  // Tart runs a macOS VM with 2 vCPUs and 4 GB at the least, as the master
  // checks.
  const least = macos ? MACOS_LEAST : { cpus: 1, memoryGb: 1 }
  const minDiskGb = minDiskOf(image)
  const own = stored != null && image != null && stored.image === image.id
  const atLeast = (live: number, kept: number | undefined): number =>
    own && kept != null ? Math.max(live, kept) : live
  return {
    // A host with less than an image's least does not offer the image
    // (`imageShort`): its maximum stays what the host has.
    minCpus: least.cpus,
    cpus: atLeast(
      facts.backend === 'tart' ? facts.cores : facts.maxCpus,
      stored?.cpus,
    ),
    minMemoryGb: least.memoryGb,
    memoryGb: atLeast(facts.subscribableGb, stored?.memoryGb),
    minDiskGb,
    maxDiskGb: atLeast(
      Math.max(minDiskGb, Math.floor(facts.freeDiskGb / 10) * 10),
      stored?.diskGb,
    ),
    maxNodes: poolCap(facts.backend, macos ? 'darwin' : 'linux'),
  }
}

/**
 * How many VMs of this size the host runs at once with none of Mason's
 * running: the cores and memory its other VMs leave, less each VM's own
 * overhead (256 MB), and on a Mac at most two macOS VMs.
 */
export function fitsAtOnce(
  facts: VmHostFacts,
  cpus: number,
  memoryGb: number,
  macos: boolean,
): number {
  const overheadMb = 256
  const cores = facts.backend === 'tart' ? facts.cores : facts.maxCpus
  const byCores = Math.floor(cores / Math.max(1, cpus))
  const byMemory = Math.floor(
    (facts.subscribableGb * 1024 + overheadMb) /
      (Math.max(1, memoryGb) * 1024 + overheadMb),
  )
  const most = Math.min(byCores, byMemory)
  return Math.max(
    0,
    facts.backend === 'tart' && macos
      ? Math.min(most, facts.maxMacosGuests)
      : most,
  )
}

/** `linux-x64 · lanpve2 · 2 vCPU · 4 GB · 30 GB · Ubuntu 24.04 · public IP · setup`. */
export function localPoolSummary(
  pool: Pool,
  host: VmHostView | undefined,
): string {
  const image = host?.facts.images.find((entry) => entry.id === pool.image)
  return [
    pool.type,
    ...(pool.cpus == null ? [] : [`${pool.cpus} vCPU`]),
    ...(pool.memoryGb == null ? [] : [`${pool.memoryGb} GB`]),
    ...(pool.diskGb == null ? [] : [`${pool.diskGb} GB`]),
    image?.label ?? pool.image,
    ...(pool.publicIp === true ? ['public IP'] : []),
    pool.labels.join(', '),
  ]
    .filter((part) => part !== '')
    .join(' · ')
}

/** A host pool's size and image, as the sheet holds them. */
export interface LocalMachine {
  image: string
  cpus: number
  memoryGb: number
  diskGb: number
  maxNodes: number
}

/**
 * Why a Mac cannot run an image's VMs, as the master refuses it: macOS
 * needs 2 cores and 4 GB at the least, and an 8 GB Mac has 2 GB for VMs.
 */
export function imageShort(
  facts: VmHostFacts,
  image: VmImageOffer,
): string | undefined {
  if (facts.backend !== 'tart' || image.os !== 'darwin') return undefined
  if (facts.subscribableGb < MACOS_LEAST.memoryGb)
    return `this Mac has ${facts.subscribableGb} GB for VMs; macOS needs ${MACOS_LEAST.memoryGb}`
  if (facts.cores < MACOS_LEAST.cpus)
    return `this Mac has ${facts.cores} cores for VMs; macOS needs ${MACOS_LEAST.cpus}`
  return undefined
}

/** A new pool's size on this host: 2 vCPUs, 2 GB (4 for macOS), its image's disk. */
export function localStart(facts: VmHostFacts): LocalMachine {
  const image =
    facts.images.find((entry) => entry.os === 'linux' && entry.pulled) ??
    facts.images.find((entry) => entry.os === 'linux') ??
    facts.images.find((entry) => imageShort(facts, entry) == null)
  const limits = hostLimits(facts, image)
  return {
    image: image?.id ?? '',
    cpus: Math.min(Math.max(2, limits.minCpus), limits.cpus),
    memoryGb: Math.min(Math.max(2, limits.minMemoryGb), limits.memoryGb),
    diskGb: limits.minDiskGb,
    maxNodes: 1,
  }
}

/**
 * The base image choices: a Mac's grouped Linux ARM64 and macOS, a node's
 * templates. An image the Mac is too small for shows why, and cannot be
 * chosen; a stored pool's own stays choosable.
 */
function imageOptions(
  facts: VmHostFacts,
  current: string,
): Array<SelectOption | SelectGroup> {
  const option = (image: VmImageOffer): SelectOption => {
    const short = image.id === current ? undefined : imageShort(facts, image)
    return {
      value: image.id,
      label:
        short != null
          ? `${image.label} (${short})`
          : facts.backend === 'tart' && !image.pulled
            ? `${image.label} (downloads when first used)`
            : image.label,
      ...(short == null ? {} : { disabled: true }),
    }
  }
  if (facts.backend === 'proxmox') return facts.images.map(option)
  const groups: SelectGroup[] = [
    {
      group: 'Linux ARM64',
      options: facts.images.filter((image) => image.os === 'linux').map(option),
    },
    {
      group: 'macOS',
      options: facts.images
        .filter((image) => image.os === 'darwin')
        .map(option),
    },
  ]
  return groups.filter((group) => group.options.length > 0)
}

/** The sheet's machine fields for a host: base image, vCPUs, memory, storage, max machines. A help that follows the image or the size swaps in place. */
export function LocalMachineFields({
  host,
  facts,
  value,
  onChange,
  canSetUp,
  onFacts,
  stored,
}: {
  host: VmHostView
  facts: VmHostFacts
  value: LocalMachine
  onChange: (fields: Partial<LocalMachine>) => void
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
  /** The pool's stored shape, when the sheet edits one. */
  stored?: StoredShape
}): JSX.Element {
  const image = facts.images.find((entry) => entry.id === value.image)
  const limits = hostLimits(facts, image, stored)
  const choose = (id: string): void => {
    const next = facts.images.find((entry) => entry.id === id)
    const nextLimits = hostLimits(facts, next, stored)
    onChange({
      image: id,
      // A macOS image raises the size to what Tart runs it with.
      cpus: Math.min(nextLimits.cpus, Math.max(value.cpus, nextLimits.minCpus)),
      memoryGb: Math.min(
        nextLimits.memoryGb,
        Math.max(value.memoryGb, nextLimits.minMemoryGb),
      ),
      diskGb: Math.min(
        nextLimits.maxDiskGb,
        Math.max(value.diskGb, nextLimits.minDiskGb),
      ),
      maxNodes: Math.min(value.maxNodes, nextLimits.maxNodes ?? Infinity),
    })
  }
  const kept = facts.memoryGb - facts.subscribableGb
  return (
    <>
      {facts.images.length === 0 ? (
        <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
          {facts.backend === 'proxmox'
            ? `${host.name} has no Mason template yet: add one below.`
            : `${host.name} offers no image yet.`}
        </p>
      ) : (
        <SelectInput
          label="Base image"
          value={value.image}
          onChange={choose}
          options={imageOptions(facts, value.image)}
          help={
            facts.backend === 'proxmox'
              ? 'A Mason template on this node: each machine is a linked clone of it.'
              : 'Each machine is a clone of it; an image not yet on this Mac downloads the first time a machine needs it.'
          }
        />
      )}
      {facts.backend === 'proxmox' && (
        <AddTemplate
          host={host}
          facts={facts}
          canSetUp={canSetUp}
          onFacts={onFacts}
        />
      )}
      <StepperInput
        label="vCPUs"
        value={Math.max(limits.minCpus, Math.min(value.cpus, limits.cpus))}
        onChange={(cpus) => onChange({ cpus })}
        min={limits.minCpus}
        max={limits.cpus}
        unit="vCPUs"
        help={
          <SwapText
            text={
              facts.backend === 'tart'
                ? `${limits.minCpus}–${limits.cpus}, the Mac’s cores${limits.minCpus > 1 ? '; macOS runs on 2 at the least' : ''}.`
                : `${limits.minCpus}–${limits.cpus}: the node’s ${facts.cores} cores less what its other VMs hold.`
            }
          />
        }
      />
      <StepperInput
        label="Memory (GB)"
        value={Math.max(
          limits.minMemoryGb,
          Math.min(value.memoryGb, limits.memoryGb),
        )}
        onChange={(memoryGb) => onChange({ memoryGb })}
        min={limits.minMemoryGb}
        max={limits.memoryGb}
        unit="GB of memory"
        help={
          <SwapText
            text={`${limits.minMemoryGb > 1 ? `${limits.minMemoryGb}–${limits.memoryGb} GB, macOS needing ${limits.minMemoryGb} at the least` : `Up to ${limits.memoryGb} GB`}: ${kept} GB is kept for the host, Mason${facts.backend === 'proxmox' ? ', the ZFS cache' : ''} and the VMs already running.`}
          />
        }
      />
      <StepperInput
        label="Storage (GB)"
        value={Math.max(
          limits.minDiskGb,
          Math.min(value.diskGb, limits.maxDiskGb),
        )}
        onChange={(diskGb) => onChange({ diskGb })}
        min={limits.minDiskGb}
        max={limits.maxDiskGb}
        step={10}
        unit="GB of storage"
        help={
          <SwapText
            text={`${limits.minDiskGb}–${limits.maxDiskGb}, in tens: ${Math.floor(facts.freeDiskGb)} GB is free${facts.backend === 'proxmox' && facts.storage != null ? ` on ${facts.storage}` : ''}.`}
          />
        }
      />
    </>
  )
}

/** Max machines on a host: how many of this size it runs at once, two for macOS. */
export function LocalMaxMachines({
  facts,
  value,
  onChange,
}: {
  facts: VmHostFacts
  value: LocalMachine
  onChange: (fields: Partial<LocalMachine>) => void
}): JSX.Element {
  const image = facts.images.find((entry) => entry.id === value.image)
  const macos = image?.os === 'darwin'
  const limits = hostLimits(facts, image)
  const runs = fitsAtOnce(facts, value.cpus, value.memoryGb, macos)
  return (
    <StepperInput
      label="Max machines"
      value={Math.min(value.maxNodes, limits.maxNodes ?? Infinity)}
      onChange={(maxNodes) => onChange({ maxNodes })}
      min={1}
      max={limits.maxNodes}
      unit="machines"
      help={
        <SwapText
          text={
            limits.maxNodes == null
              ? `Spin up no more than this many at once. This host has room for ${runs} of these at once.`
              : `1–${limits.maxNodes}. This host runs ${runs} of these at once; a Mac runs at most two macOS VMs.`
          }
        />
      }
    />
  )
}

/** Install Tart on a Mac that lacks it (Homebrew first), as a banner atop its sheet. */
export function TartSetup({
  host,
  facts,
  canSetUp,
  onFacts,
}: {
  host: VmHostView
  facts: TartFacts
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
}): JSX.Element | null {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const [log, setLog] = useState<string | undefined>()
  if (facts.tartVersion != null) return null
  const install = async (): Promise<void> => {
    setLog(undefined)
    await submit.run(async () => {
      const result = await client.post(
        vmHostTartPath(host.fingerprint),
        asTartInstallResult,
        { body: {} },
      )
      if (result.facts != null) onFacts(result.facts)
      if (!result.ok) {
        setLog(result.log)
        throw new Error(result.error ?? 'Tart did not install')
      }
      toast({ text: `Tart installed on ${host.name}`, icon: 'check_circle' })
    })
  }
  return (
    <div className="m-stack">
      <Banner
        tone="info"
        icon="download"
        title={`Install Tart on ${host.name}`}
        actions={
          canSetUp && (
            <Button
              variant="tinted"
              size="sm"
              icon="download"
              busy={submit.busy}
              disabled={!host.online}
              title={host.online ? undefined : `${host.name} is offline`}
              onClick={() => void install()}
            >
              Install Tart
            </Button>
          )
        }
      >
        {facts.brew
          ? 'Pools on this Mac run as Tart VMs. Mason installs Tart with Homebrew; it takes a minute or two.'
          : 'Pools on this Mac run as Tart VMs. Mason installs Homebrew first, then Tart; it takes a few minutes.'}
        {canSetUp ? '' : ' A manager who can change nodes installs it.'}
      </Banner>
      <SubmitError submit={submit} />
      {log != null && log !== '' && (
        <pre
          className="m-t-mono-sm m-well m-nodes__log"
          aria-label="The install log"
        >
          {log}
        </pre>
      )}
    </div>
  )
}

/** The storage choices: those that hold VM disks, with their free space. */
const storageOptions = (facts: ProxmoxFacts): SelectOption[] =>
  facts.storages
    .filter((storage) => storage.images)
    .map((storage) => ({
      value: storage.id,
      label: `${storage.id} (${storage.type}, ${storage.freeGb} GB free)`,
    }))

/** Set up Proxmox for Mason on a node that is not yet, as a banner atop its sheet. */
export function ProxmoxSetup({
  host,
  facts,
  canSetUp,
  onFacts,
}: {
  host: VmHostView
  facts: ProxmoxFacts
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
}): JSX.Element | null {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const storages = storageOptions(facts)
  const [storage, setStorage] = useState(
    facts.storage ??
      (storages[0] as { value: string } | undefined)?.value ??
      '',
  )
  const [bridge, setBridge] = useState(facts.bridge ?? facts.bridges[0] ?? '')
  const [steps, setSteps] = useState<string[]>([])
  // Once set up, what setup did stays until the sheet closes.
  if (facts.setUp)
    return steps.length === 0 ? null : (
      <StepList steps={steps} label="What setup did" />
    )
  const setUp = async (): Promise<void> => {
    setSteps([])
    await submit.run(async () => {
      const result = await client.post(
        vmHostProxmoxPath(host.fingerprint),
        asProxmoxStepResult,
        { body: { storage, bridge } },
      )
      setSteps(result.steps)
      if (result.facts != null) onFacts(result.facts)
      if (!result.ok) throw new Error(result.error ?? 'Setup did not finish')
      toast({ text: `${host.name} is set up`, icon: 'check_circle' })
    })
  }
  return (
    <div className="m-stack">
      <Banner
        tone="info"
        icon="dns"
        title={`Set up Proxmox on ${host.name}`}
        actions={
          canSetUp && (
            <Button
              variant="tinted"
              size="sm"
              icon="check"
              busy={submit.busy}
              disabled={!host.online || storage === '' || bridge === ''}
              title={host.online ? undefined : `${host.name} is offline`}
              onClick={() => void setUp()}
            >
              Set up Proxmox
            </Button>
          )
        }
      >
        Mason makes its own user, API token, pool <code>mason</code> and
        snippets storage on this node, and puts its VMs on the storage and
        bridge chosen here.
        {canSetUp ? '' : ' A manager who can change nodes sets it up.'}
      </Banner>
      {canSetUp && (
        <FormSection legend="Proxmox setup">
          <SelectInput
            label="VM storage"
            value={storage}
            onChange={setStorage}
            options={storages}
            mono
            help="Where pool VMs’ disks and Mason’s templates go."
          />
          <SelectInput
            label="Network bridge"
            value={bridge}
            onChange={setBridge}
            options={facts.bridges}
            mono
            help="The bridge pool VMs join; they take an address by DHCP."
          />
        </FormSection>
      )}
      <StepList steps={steps} label="What setup did" />
      <SubmitError submit={submit} />
    </div>
  )
}

/** What a step of setup or Add template did, one line each. */
function StepList({
  steps,
  label,
}: {
  steps: string[]
  label: string
}): JSX.Element | null {
  return steps.length === 0 ? null : (
    <ul className="m-t-mono-sm m-well m-nodes__steps" aria-label={label}>
      {steps.map((step, n) => (
        <li key={n}>{step}</li>
      ))}
    </ul>
  )
}

/** Add template: makes Mason's template of a distribution on a Proxmox node. */
function AddTemplate({
  host,
  facts,
  canSetUp,
  onFacts,
}: {
  host: VmHostView
  facts: ProxmoxFacts
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
}): JSX.Element | null {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const left = facts.distros.filter((distro) => !distro.made)
  const [distro, setDistro] = useState(left[0]?.distro ?? '')
  const [steps, setSteps] = useState<string[]>([])
  if (!canSetUp) return null
  const chosen =
    left.find((entry) => entry.distro === distro) ??
    (submit.busy ? undefined : left[0])
  const label =
    facts.distros.find((entry) => entry.distro === distro)?.label ?? distro
  const add = async (): Promise<void> => {
    if (chosen == null) return
    setDistro(chosen.distro)
    setSteps([])
    await submit.run(async () => {
      const result = await client.post(
        vmHostTemplatesPath(host.fingerprint),
        asProxmoxStepResult,
        { body: { distro: chosen.distro } },
      )
      setSteps(result.steps)
      if (result.facts != null) onFacts(result.facts)
      if (!result.ok)
        throw new Error(result.error ?? 'The template was not made')
      toast({
        text: `${chosen.label} template made on ${host.name}`,
        icon: 'check_circle',
      })
    })
  }
  // The select takes one column of the Machine section's grid, like Base
  // image; its progress, steps and error take the section's width.
  return (
    <>
      {left.length > 0 && (
        <div className="m-stack m-nodes__tight">
          <SelectInput
            label="Add template"
            value={chosen?.distro ?? ''}
            onChange={setDistro}
            options={left.map((entry) => ({
              value: entry.distro,
              label: entry.label,
            }))}
            disabled={submit.busy}
            help="Mason downloads the distribution’s cloud image and makes a template of it on this node."
          />
          <div>
            <Button
              variant="secondary"
              size="sm"
              icon="add"
              busy={submit.busy}
              disabled={!host.online || chosen == null}
              title={host.online ? undefined : `${host.name} is offline`}
              onClick={() => void add()}
            >
              Add template
            </Button>
          </div>
        </div>
      )}
      {(submit.busy || steps.length > 0 || submit.failed != null) && (
        <div className="m-stack m-nodes__wide">
          {submit.busy && (
            <Banner
              tone="info"
              icon="download"
              compact
              announce
              title={`Making the ${label} template on ${host.name}: downloading its cloud image can take a few minutes.`}
            />
          )}
          <StepList steps={steps} label="What Add template did" />
          <SubmitError submit={submit} />
        </div>
      )}
    </>
  )
}

/** The banners a host shows until it can make VMs, and while it is offline. */
export function HostSetup({
  host,
  facts,
  canSetUp,
  onFacts,
}: {
  host: VmHostView
  facts: VmHostFacts
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
}): JSX.Element {
  return (
    <>
      {!host.online && (
        <Banner
          tone="warning"
          compact
          title={`${host.name} is offline: this is what it last reported, and its pools make no machines until it is back.`}
        />
      )}
      {facts.backend === 'tart' ? (
        <TartSetup
          host={host}
          facts={facts}
          canSetUp={canSetUp}
          onFacts={onFacts}
        />
      ) : (
        <ProxmoxSetup
          host={host}
          facts={facts}
          canSetUp={canSetUp}
          onFacts={onFacts}
        />
      )}
      {hostReady(facts) && (
        <p className="m-t-subhead m-secondary m-nodes__flush">
          Machines in this pool are VMs on this {hostKind(facts)}: they cost
          nothing and count toward no budget.
        </p>
      )}
      {facts.backend === 'proxmox' && facts.setUp && (
        <PublicAddresses
          host={host}
          facts={facts}
          canSetUp={canSetUp}
          onFacts={onFacts}
        />
      )}
    </>
  )
}

/** A dotted IPv4 address: four numbers from 0 to 255. */
const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

/** How a public address's holder shows in its row: a status and its label. */
export function holderPill(holder: VmHostAddressHolder): {
  status: string
  label: string
} {
  switch (holder.kind) {
    case 'free':
      return { status: 'idle', label: 'Free' }
    case 'test':
      return { status: 'busy', label: `Test machine ${holder.id}` }
    case 'pool':
      return { status: 'busy', label: `${holder.pool} · ${holder.id}` }
    case 'pair':
      return { status: 'idle', label: `Pair ${holder.name}` }
    case 'outside':
      return {
        status: 'offline',
        label:
          holder.vmid == null
            ? 'A VM outside Mason'
            : `VM ${holder.vmid} outside Mason`,
      }
  }
}

/**
 * A set-up Proxmox node's public addresses: what it has, who holds each,
 * and for a manager who can change nodes, Add address (an address and its
 * virtual MAC) and each free address's Remove.
 */
function PublicAddresses({
  host,
  facts,
  canSetUp,
  onFacts,
}: {
  host: VmHostView
  facts: ProxmoxFacts
  canSetUp: boolean
  onFacts: (facts: VmHostFacts) => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const submit = useSubmit()
  const [ip, setIp] = useState('')
  const [mac, setMac] = useState('')
  const [errors, setErrors] = useState<{ ip?: string; mac?: string }>({})
  const [doing, setDoing] = useState<'add' | 'remove' | undefined>()
  const [steps, setSteps] = useState<{ label: string; steps: string[] }>({
    label: '',
    steps: [],
  })
  const [removing, setRemoving] = useState<
    { ip: string; holder: VmHostAddressHolder } | undefined
  >()
  const wan = facts.wan
  // The facts a change answered come first; holders from the last listing.
  const holders = new Map(
    (host.addresses ?? []).map((entry) => [entry.ip, entry.holder]),
  )
  const addresses = (wan?.addresses ?? []).map((entry) => ({
    ...entry,
    holder: holders.get(entry.ip) ?? ({ kind: 'free' } as VmHostAddressHolder),
  }))
  const offline = host.online ? undefined : `${host.name} is offline`
  /** One change: its steps shown, its facts redrawn, a refusal thrown. */
  const change = async (
    action: 'add' | 'remove',
    request: () => Promise<ProxmoxStepResult>,
  ): Promise<boolean> => {
    setDoing(action)
    setSteps({ label: '', steps: [] })
    return await submit.run(async () => {
      const result = await request()
      setSteps({
        label: action === 'add' ? 'What Add address did' : 'What Remove did',
        steps: result.steps,
      })
      if (result.facts != null) onFacts(result.facts)
      if (!result.ok)
        throw new Error(
          result.error ??
            (action === 'add'
              ? 'The address was not added'
              : 'The address was not removed'),
        )
    })
  }
  const add = async (): Promise<void> => {
    const address = ip.trim()
    const virtual = mac.trim()
    const wrong = {
      ...(IPV4.test(address)
        ? {}
        : { ip: 'An IPv4 address, such as 203.0.113.10.' }),
      ...(virtual === ''
        ? { mac: 'The virtual MAC your provider assigned to this address.' }
        : {}),
    }
    setErrors(wrong)
    if (Object.keys(wrong).length > 0) return
    if (
      await change(
        'add',
        async () =>
          await client.put(
            vmHostWanPath(host.fingerprint, address),
            asProxmoxStepResult,
            { body: { mac: virtual } },
          ),
      )
    ) {
      setIp('')
      setMac('')
      toast({ text: `${address} added to ${host.name}`, icon: 'check_circle' })
    }
  }
  const remove = async (address: string): Promise<void> => {
    const done = await change(
      'remove',
      async () =>
        await client.delete(
          vmHostWanPath(host.fingerprint, address),
          asProxmoxStepResult,
        ),
    )
    setRemoving(undefined)
    if (done)
      toast({ text: `${address} removed from ${host.name}`, icon: 'delete' })
  }
  // Enter in either field adds the address; it never submits the pool.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (!submit.busy && offline == null) void add()
  }
  return (
    <FormSection legend="Public addresses">
      {wan != null && addresses.length > 0 && wan.gateway == null ? (
        <div className="m-nodes__wide">
          <Banner
            tone="warning"
            compact
            title={
              wan.refusal == null
                ? `${wan.bridge} no longer holds ${host.name}’s default route, so no VM gets a public address.`
                : `No VM on ${host.name} gets a public address.`
            }
          >
            {wan.refusal}
          </Banner>
        </div>
      ) : (
        <p className="m-t-subhead m-secondary m-nodes__wide m-nodes__flush">
          {wan != null && addresses.length > 0
            ? `${addresses.length} public ${addresses.length === 1 ? 'address' : 'addresses'} on ${wan.bridge}, gateway ${wan.gateway}`
            : canSetUp
              ? `${host.name} has no public addresses: add each additional IPv4 address with its virtual MAC below.`
              : `${host.name} has no public addresses. A manager who can change nodes adds them.`}
        </p>
      )}
      {addresses.length > 0 && (
        <ul
          className="m-nodes__machines m-nodes__wide m-nodes__flush"
          aria-label={`${host.name}’s public addresses`}
        >
          {addresses.map((entry) => {
            const pill = holderPill(entry.holder)
            const held =
              entry.holder.kind !== 'free' && entry.holder.kind !== 'pair'
                ? `${entry.ip} is held by ${pill.label}`
                : undefined
            return (
              <li key={entry.ip} className="m-row" data-address={entry.ip}>
                <Chip kind="mono">{entry.ip}</Chip>
                <StatusPill status={pill.status} quiet label={pill.label} />
                <span className="m-t-mono-sm m-tertiary">{entry.mac}</span>
                {canSetUp && (
                  <Button
                    variant="danger"
                    size="sm"
                    icon="delete"
                    aria-haspopup="dialog"
                    aria-label={`Remove ${entry.ip}`}
                    disabled={held != null || offline != null}
                    title={held ?? offline}
                    onClick={() =>
                      setRemoving({ ip: entry.ip, holder: entry.holder })
                    }
                  >
                    Remove
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {canSetUp && (
        <div
          className="m-stack m-nodes__tight m-nodes__wide"
          onKeyDown={onKeyDown}
        >
          <div className="m-formsection__grid">
            <TextInput
              label="Address"
              value={ip}
              onChange={setIp}
              mono
              verbatim
              autoComplete="off"
              placeholder="203.0.113.10"
              error={errors.ip}
            />
            <TextInput
              label="Virtual MAC"
              value={mac}
              onChange={setMac}
              mono
              verbatim
              autoComplete="off"
              placeholder="00:50:56:00:00:01"
              help="The MAC your provider assigned to this address (Hetzner Robot: IPs → the address → virtual MAC)."
              error={errors.mac}
            />
          </div>
          <div>
            <Button
              variant="secondary"
              size="sm"
              icon="add"
              busy={submit.busy && doing === 'add'}
              disabled={offline != null}
              title={offline}
              onClick={() => void add()}
            >
              Add address
            </Button>
          </div>
        </div>
      )}
      {(steps.steps.length > 0 || submit.failed != null) && (
        <div className="m-stack m-nodes__wide">
          <StepList steps={steps.steps} label={steps.label} />
          <SubmitError submit={submit} />
        </div>
      )}
      {canSetUp && (
        <Alert
          open={removing != null}
          title={`Remove ${removing?.ip ?? ''} from ${host.name}?`}
          message={
            removing == null
              ? undefined
              : `No VM on ${host.name} gets ${removing.ip} any more.${
                  removing.holder.kind === 'pair'
                    ? ` The address pair ${removing.holder.name} turns invalid until ${removing.ip} is added back.`
                    : ''
                }`
          }
          confirm="Remove"
          tone="danger"
          busy={submit.busy && doing === 'remove'}
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => {
            if (removing != null) void remove(removing.ip)
          }}
        />
      )}
    </FormSection>
  )
}

/** Whether a pool machine's screen can be shared now: a VM that is running. */
export const canShareScreen = (pool: Pool, machine: PoolMachine): boolean =>
  onVmHost(pool) && SHAREABLE.has(machine.state)

/** The Screen sharing sheet: the command that shares a pool machine's screen. */
export function ScreenSharingSheet({
  pool,
  machine,
  open,
  onClose,
}: {
  pool: Pool
  machine: PoolMachine
  open: boolean
  onClose: () => void
}): JSX.Element {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`Screen sharing ${machine.id}`}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <ol className="m-howto">
        <li>
          <div>
            <span className="m-t-headline">Run this on your computer</span>
            <span className="m-t-subhead m-secondary">
              With the Mason CLI signed in to this master with a manager’s API
              key. It listens on 127.0.0.1 and carries Screen Sharing to the VM
              through the master and its host, so neither needs to be reachable
              from your computer.
            </span>
            <CopyField
              block
              value={`mason pools vnc ${pool.name} ${machine.id}`}
              name="the Screen sharing command"
            />
          </div>
        </li>
        <li>
          <div>
            <span className="m-t-headline">Open what it prints</span>
            <span className="m-t-subhead m-secondary">
              It prints a <code>vnc://</code> address with the VM’s password:
              open it, and Screen Sharing shows the
              {machine.name == null ? ' VM’s' : ` ${machine.name}`} screen. It
              serves until you stop it.
            </span>
          </div>
        </li>
      </ol>
    </Sheet>
  )
}
