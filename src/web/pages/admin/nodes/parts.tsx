// The Nodes page's shared pieces: a card's loading and error states, a
// request with its busy flag and inline error, the install how-to, and the
// region, size and image fields every cloud sheet takes from its account's
// catalog (text fields when the catalog cannot be read).
import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  asCloudCatalog,
  cloudCatalogPath,
  type CloudAccountView,
  type CloudCatalog,
} from '../../../../shared/api/cloud.js'
import type { CloudMachine } from '../../../../shared/api/nodes.js'
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { Banner } from '../../../ui/Banner.js'
import { Button } from '../../../ui/Button.js'
import { CopyField } from '../../../ui/CopyField.js'
import { openerOf } from '../../../ui/Dialog.js'
import { FormError, SelectInput, TextInput } from '../../../ui/Field.js'
import { cx } from '../../../ui/cx.js'
import { durationMs, Resize, Reveal } from '../../../ui/Grow.js'
import { Icon } from '../../../ui/Icon.js'
import { SkeletonText } from '../../../ui/Skeleton.js'
import { StatusPill } from '../../../ui/StatusPill.js'

/** Who may do what on the page, from the session's permissions. */
export interface Allowed {
  /** Pair and edit nodes (`nodes.change`). */
  nodes: boolean
  /** Make, reconcile, pair and remove the host (`hosts.change`, administrators). */
  hosts: boolean
  /** Cloud nodes, pools and the host's Space (`settings.change`). */
  settings: boolean
}

/** The release the master runs, for the install commands. */
export type Release = { repository: string; version: string } | undefined

/** A card's body while its read is under way; `inside` a body that has the inset already. */
export function CardLoading({
  label,
  inside = false,
}: {
  label: string
  inside?: boolean
}): JSX.Element {
  return (
    <div className={inside ? undefined : 'm-card__body'}>
      <SkeletonText lines={3} label={label} />
    </div>
  )
}

/** A card's body when its read failed: why, and Retry; `inside` a body that has the inset already. */
export function CardError({
  what,
  message,
  retry,
  inside = false,
}: {
  what: string
  message: string
  retry: () => void
  inside?: boolean
}): JSX.Element {
  return (
    <div className={cx(!inside && 'm-card__body', 'm-stack')}>
      <FormError>
        {what} could not be read: {message}
      </FormError>
      <div>
        <Button variant="secondary" size="sm" icon="refresh" onClick={retry}>
          Retry
        </Button>
      </div>
    </div>
  )
}

/** A value within a line: a new one fades in while the line eases to its width. */
export function Shifting({ value }: { value: number | string }): JSX.Element {
  return (
    <Resize axis="width">
      <span key={value} className="m-arrive">
        {value}
      </span>
    </Resize>
  )
}

/** A status pill at a line's or header's end: a new state fades in while its box eases to its width. */
export function StatePill({
  status,
  ...rest
}: {
  /** The status table's key; none shows no pill. */
  status: string | undefined
  label?: string
  quiet?: boolean
}): JSX.Element {
  return (
    <Resize axis="width">
      {status != null && (
        <span key={`${status} ${rest.label ?? ''}`} className="m-arrive">
          <StatusPill status={status} {...rest} />
        </span>
      )}
    </Resize>
  )
}

/** Text on lines of its own: new text fades in over the old while the height eases. */
export function SwapText({
  text,
  className,
  children,
}: {
  text: string
  className?: string
  /** What draws the text; the text itself when left out. */
  children?: ReactNode
}): JSX.Element {
  return (
    <Resize>
      <div className="m-swap" key={text}>
        <span className={className}>{children ?? text}</span>
      </div>
    </Resize>
  )
}

/** What a read shows now: its skeleton, why it failed, or its data. */
export const readState = (
  read: Pick<Resource<unknown>, 'data' | 'error'>,
): 'loading' | 'failed' | 'read' =>
  read.data != null ? 'read' : read.error != null ? 'failed' : 'loading'

export interface Submit {
  busy: boolean
  failed: string | undefined
  /** The inline error, focused when a request fails. */
  error: RefObject<HTMLParagraphElement | null>
  /** Runs a request: true when it succeeded; a failure stays inline. */
  run: (request: () => Promise<void>) => Promise<boolean>
  clear: () => void
}

/** Shows the whole of a failure that has focus, once the `Reveal` it is in has grown. */
function bringIntoView(shown: HTMLElement): void {
  const show = (behavior: ScrollBehavior): void => {
    if (document.activeElement === shown)
      shown.scrollIntoView?.({ block: 'nearest', behavior })
  }
  const grow = shown.closest('.m-grow')
  if (
    grow == null ||
    durationMs(getComputedStyle(grow).transitionDuration) === 0
  ) {
    show('instant')
    return
  }
  const grown = (event: Event): void => {
    if (event.target !== grow) return
    grow.removeEventListener('transitionend', grown)
    show('smooth')
  }
  grow.addEventListener('transitionend', grown)
}

/**
 * A request from a sheet or a button: busy while it runs, its failure kept,
 * focused and brought into view, unless focus has gone on to another field.
 * One confirmed in an alert leaves focus on what opened the alert, which is
 * no move of the user's.
 */
export function useSubmit(): Submit {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | undefined>()
  const error = useRef<HTMLParagraphElement>(null)
  /** What had focus as the request was made, and what an alert it was made in gives focus back to. */
  const asked = useRef<Array<Element | null>>([])
  // Once the failure is drawn.
  useEffect(() => {
    const shown = error.current
    const active = document.activeElement
    if (failed == null || shown == null) return
    if (active !== document.body && !asked.current.includes(active)) return
    shown.focus({ preventScroll: true })
    bringIntoView(shown)
  }, [failed])
  return {
    busy,
    failed,
    error,
    clear: (): void => setFailed(undefined),
    run: async (request): Promise<boolean> => {
      const active = document.activeElement
      asked.current = [active, openerOf(active)]
      setBusy(true)
      setFailed(undefined)
      try {
        await request()
        return true
      } catch (reason) {
        setFailed((reason as Error).message)
        return false
      } finally {
        setBusy(false)
      }
    },
  }
}

/**
 * A submit's failure under the fields, growing in and out: a closing one
 * keeps its text as it collapses. For a sheet whose fields sit in a flex
 * column with a gap. It takes focus, so its box reaches its focus ring.
 */
export function RevealedSubmitError({
  submit,
}: {
  submit: Submit
}): JSX.Element {
  return (
    <Reveal open={submit.failed != null} reach>
      {submit.failed != null && (
        <FormError ref={submit.error}>{submit.failed}</FormError>
      )}
    </Reveal>
  )
}

/** A submit's failure under the fields, if any. */
export function SubmitError({
  submit,
}: {
  submit: Submit
}): JSX.Element | null {
  return submit.failed == null ? null : (
    <FormError ref={submit.error}>{submit.failed}</FormError>
  )
}

/** Comma-separated labels as a list, repeats and blanks dropped. */
export const listOf = (text: string): string[] => [
  ...new Set(
    text
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  ),
]

/** A slug: a name, a type or a label as the cloud routes take it. */
export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/
/** A node type as a paired node takes it. */
export const NODE_TYPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** The one line that installs Mason and starts it as `role`, from the master's release. */
export const installCommand = (
  release: { repository: string; version: string },
  role: 'worker' | 'host',
): string =>
  `curl -fsSL https://github.com/${release.repository}/releases/download/v${release.version}/install.sh | bash -s -- --version ${release.version} ${role}`

/** The how-to's first step: install and start Mason as `role`. */
export function InstallStep(props: InstallStepProps): JSX.Element {
  return (
    <li>
      <div>
        <InstallStepBody {...props} />
      </div>
    </li>
  )
}

interface InstallStepProps {
  release: Release
  role: 'worker' | 'host'
  /** Where to run it: "On the new computer." */
  where: string
}

/** What `InstallStep` shows inside its step. */
export function InstallStepBody({
  release,
  role,
  where,
}: InstallStepProps): JSX.Element {
  return (
    <>
      <span className="m-t-headline">
        Install and start Mason as {role === 'host' ? 'the host' : 'a worker'}
      </span>
      {release == null ? (
        <p className="m-t-subhead m-secondary m-nodes__flush">
          This master runs no GitHub release of Mason, so there is no install
          command to give.
        </p>
      ) : (
        <>
          <span className="m-t-subhead m-secondary">
            {where} It installs Mason {release.version}, the master’s version,
            from GitHub, and starts it as a {role} service under your account;
            it asks for your password once.
          </span>
          <CopyField
            block
            value={installCommand(release, role)}
            name={`the ${role} install command`}
          />
          <span className="m-t-subhead m-secondary">
            It prints the pairing key.
          </span>
        </>
      )}
    </>
  )
}

/** One `bridge[:label]` entry of a conditioner's `--ifaces`. */
const BRIDGE = /^[A-Za-z0-9_.-]{1,15}(?::[A-Za-z0-9_.-]{1,64})?$/

/**
 * The Test network bridges field as setup checks `--ifaces`: comma-separated
 * `bridge[:label]` entries, the main LAN's `br0` refused. Its entries joined
 * with commas, or why they are wrong; empty is no bridges (an upgrade).
 */
export function conditionerBridges(
  text: string,
): { bridges: string } | { error: string } {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  const wrong = entries.find((entry) => !BRIDGE.test(entry))
  if (wrong != null)
    return {
      error: `“${wrong}” is not a bridge[:label] entry, like br5:test1: a bridge name of up to 15 letters, digits, dots, dashes and underscores, then an optional label.`,
    }
  if (entries.some((entry) => entry.split(':')[0] === 'br0'))
    return {
      error:
        'br0 is the main LAN, which the conditioner never shapes: name only the test networks’ bridges.',
    }
  return { bridges: entries.join(',') }
}

/** The one line that installs or upgrades the UDM conditioner from the master's release, shaping `bridges` when given. */
export const conditionerInstallCommand = (
  release: { repository: string; version: string },
  bridges: string,
): string =>
  `curl -fsSL https://github.com/${release.repository}/releases/download/v${release.version}/install.sh | bash -s -- --version ${release.version} udm-conditioner${bridges === '' ? '' : ` --ifaces '${bridges}'`}`

/** The how-to's first step for a `masonudm1:` key: install the conditioner on the gateway. */
export function ConditionerInstallStep(
  props: ConditionerInstallStepProps,
): JSX.Element {
  return (
    <li>
      <div>
        <ConditionerInstallStepBody {...props} />
      </div>
    </li>
  )
}

interface ConditionerInstallStepProps {
  release: Release
  /** The Test network bridges field, as typed. */
  bridges: string
  onBridges: (bridges: string) => void
}

/** What `ConditionerInstallStep` shows inside its step. */
export function ConditionerInstallStepBody({
  release,
  bridges,
  onBridges,
}: ConditionerInstallStepProps): JSX.Element {
  const checked = conditionerBridges(bridges)
  return (
    <>
      <span className="m-t-headline">Install the conditioner</span>
      {release == null ? (
        <p className="m-t-subhead m-secondary m-nodes__flush">
          This master runs no GitHub release of Mason, so there is no install
          command to give.
        </p>
      ) : (
        <>
          <span className="m-t-subhead m-secondary">
            On the gateway (UDM Pro), signed in over SSH as root. It installs
            the conditioner {release.version}, the master’s version, from
            GitHub, and starts it as a systemd service. It runs as root, so it
            asks for no password.
          </span>
          <TextInput
            label="Test network bridges"
            optional
            value={bridges}
            onChange={onBridges}
            mono
            verbatim
            autoComplete="off"
            placeholder="br5:test1,br6:test2"
            help="bridge[:label], comma-separated: the test networks the conditioner shapes."
            error={'error' in checked ? checked.error : undefined}
          />
          <CopyField
            block
            value={conditionerInstallCommand(
              release,
              'bridges' in checked ? checked.bridges : '',
            )}
            name="the conditioner install command"
          />
          <span className="m-t-subhead m-secondary">
            A first install needs the bridges. Leave the field empty to upgrade
            a gateway that already runs the conditioner, 1.x included: setup
            keeps its interfaces. It prints the pairing key.
          </span>
        </>
      )}
    </>
  )
}

/** A host's DNS name, from its record and domain. */
export const dnsName = (machine: CloudMachine): string | undefined =>
  machine.dns_domain == null || machine.dns_name == null
    ? undefined
    : machine.dns_name === '@'
      ? machine.dns_domain
      : `${machine.dns_name}.${machine.dns_domain}`

/** A machine's place and size: `sfo3 · s-1vcpu-1gb · 203.0.113.5 · Mason 0.6.0`. */
export const machineLine = (
  machine: CloudMachine,
  extra: string[] = [],
): string =>
  [
    ...extra,
    machine.region,
    machine.size,
    machine.address ?? '',
    dnsName(machine) ?? '',
    machine.version == null || machine.state === 'updating'
      ? ''
      : `Mason ${machine.version}`,
  ]
    .filter((part) => part !== '')
    .join(' · ')

/** The notice while a machine updates to the release the master asked for. */
export function UpdatingNotice({
  machine,
}: {
  machine: CloudMachine
}): JSX.Element | null {
  if (machine.state !== 'updating' || machine.version == null) return null
  return (
    <div className="m-callout">
      <Icon name="sync" />
      <span>
        Updating to Mason {machine.version}, as the master asked over its link;
        it reconnects on its own.
      </span>
    </div>
  )
}

/** A machine's error, in the danger colour. */
export function MachineError({
  machine,
}: {
  machine: CloudMachine
}): JSX.Element | null {
  return machine.error == null ? null : (
    <p className="m-t-subhead m-nodes__error">{machine.error}</p>
  )
}

/** The region, size and image a cloud sheet starts with. */
export interface MachineChoice {
  region: string
  size: string
  image: string
}

/** An account's catalog, read while its sheet is open. */
export const useCatalog = (
  account: CloudAccountView | undefined,
  open: boolean,
): Resource<CloudCatalog> =>
  useResource(
    open && account != null ? cloudCatalogPath(account.id) : null,
    asCloudCatalog,
  )

/** Options with a stored value the catalog no longer lists kept first. */
const keeping = (
  value: string,
  options: Array<{ value: string; label: string }>,
): Array<{ value: string; label: string }> =>
  value === '' || options.some((option) => option.value === value)
    ? options
    : [{ value, label: value }, ...options]

/**
 * Why the catalog could not be read, with Retry, growing in and out. Each
 * `MachineFields` caller renders one for the same catalog, in a flex column
 * with a gap (never in a grid, whose row gap a closed row would keep).
 */
export function CatalogFailure({
  account,
  catalog,
}: {
  account: CloudAccountView
  catalog: Resource<CloudCatalog>
}): JSX.Element {
  const failed = catalog.data == null && catalog.error != null
  return (
    <Reveal open={failed}>
      {failed && (
        <Banner
          tone="warning"
          compact
          title={`Could not list ${account.name}’s regions and sizes: ${catalog.error!.message}`}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon="refresh"
              onClick={catalog.reload}
            >
              Retry
            </Button>
          }
        />
      )}
    </Reveal>
  )
}

/** Region, size and image: selects from the catalog, text fields without one. */
export function MachineFields({
  catalog,
  value,
  onChange,
  imageLabel = 'Image',
}: {
  catalog: Resource<CloudCatalog>
  value: MachineChoice
  onChange: (value: MachineChoice) => void
  imageLabel?: string
}): JSX.Element {
  const set =
    (field: keyof MachineChoice) =>
    (next: string): void =>
      onChange({ ...value, [field]: next })
  const data = catalog.data
  if (data == null)
    return (
      <>
        <TextInput
          label="Region"
          value={value.region}
          onChange={set('region')}
          required
          mono
          verbatim
          placeholder="sfo3"
          {...(catalog.loading ? { help: 'Reading the regions…' } : {})}
        />
        <TextInput
          label="Size"
          value={value.size}
          onChange={set('size')}
          required
          mono
          verbatim
          placeholder="s-2vcpu-4gb"
        />
        <TextInput
          label={imageLabel}
          value={value.image}
          onChange={set('image')}
          required
          mono
          verbatim
        />
      </>
    )
  // Sizes the region offers, and the one chosen.
  const sizes = data.sizes.filter(
    (size) =>
      size.slug === value.size ||
      size.regions.length === 0 ||
      size.regions.includes(value.region),
  )
  return (
    <>
      <SelectInput
        label="Region"
        value={value.region}
        onChange={set('region')}
        options={keeping(
          value.region,
          data.regions.map((region) => ({
            value: region.slug,
            label: `${region.name} (${region.slug})`,
          })),
        )}
      />
      <SelectInput
        label="Size"
        value={value.size}
        onChange={set('size')}
        options={keeping(
          value.size,
          sizes.map((size) => ({
            value: size.slug,
            label: `${size.slug} · ${size.description} · $${size.priceMonthly}/month`,
          })),
        )}
      />
      <SelectInput
        label={imageLabel}
        value={value.image}
        onChange={set('image')}
        options={keeping(
          value.image,
          data.images.map((image) => ({
            value: image.slug,
            label: image.name,
          })),
        )}
      />
    </>
  )
}
