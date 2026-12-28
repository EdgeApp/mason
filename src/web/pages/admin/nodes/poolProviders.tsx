// The Cloud pools card's money and its sections: the month's budget as a
// bar, and one section per provider (a cloud account, a VM host, the AWS
// account Device Farm uses, or one since removed that still has pools or
// spend), each with its Add a pool, its pools and what it spent this month
// by type. A type's button opens what makes it up, one at a time on the
// card. Bars ease to a new share, a changed amount fades in, details and
// sections grow in and out (`Reveal`, `useLeaving`), and a type that arrives
// or leaves cross-fades the types while their height eases (`Resize`).
import { useState, type JSX, type ReactNode } from 'react'
import {
  SPEND_CATEGORIES,
  type AccountSpend,
  type CategorySpend,
  type CloudBudget,
  type SpendCategory,
} from '../../../../shared/api/admin.js'
import type { CloudAccountView } from '../../../../shared/api/cloud.js'
import type { Pool } from '../../../../shared/api/nodes.js'
import {
  HOST_ACCOUNT,
  type VmHostView,
} from '../../../../shared/api/vmHosts.js'
import { Button } from '../../../ui/Button.js'
import { cx } from '../../../ui/cx.js'
import { Resize, Reveal, useLeaving } from '../../../ui/Grow.js'
import { ShareToggle } from '../../../ui/ShareToggle.js'
import { Meter } from '../../../ui/StatTile.js'
import { Shifting } from './parts.js'

/** Where a pool's machines are made: a cloud account, or a VM host of the master's. */
export type PoolTarget =
  | { kind: 'account'; account: CloudAccountView }
  | { kind: 'host'; host: VmHostView }

/** A target's id, as its pools' `account` has it, and its name. */
export const targetKey = (target: PoolTarget): string =>
  target.kind === 'account'
    ? target.account.id
    : `${HOST_ACCOUNT}${target.host.fingerprint}`
export const targetName = (target: PoolTarget): string =>
  target.kind === 'account' ? target.account.name : target.host.name

/** Each type's name and colour, one for the bar and its buttons. */
const CATEGORY_LOOK: Record<SpendCategory, { label: string; series: number }> =
  {
    buildPools: { label: 'Build pools', series: 1 },
    browserPools: { label: 'Browser pools', series: 4 },
    testMachines: { label: 'Test VMs', series: 2 },
    testStorage: { label: 'Test storage', series: 3 },
    deviceFarm: { label: 'Device Farm', series: 5 },
  }

/**
 * Dollars to the cent, or to a hundredth of a cent below a cent, as
 * `mason machine spend` prints them, so minutes of a small machine never
 * read as no spend.
 */
export function dollars(amount: number): string {
  if (amount > 0 && amount < 0.00005) return 'under $0.0001'
  return `$${amount > 0 && amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`
}

/**
 * The month against the budget: `$132.04 of $200 this month`, what is left
 * or over and what creates hold, over a bar that turns to the warning
 * colour from 80%, where the master's notice starts.
 */
export function BudgetBar({
  money,
  spent,
}: {
  money: CloudBudget
  spent: number
}): JSX.Element {
  const { monthly, pending = 0 } = money
  const share = monthly > 0 ? spent / monthly : 1
  const over = spent > monthly
  const held = pending > 0
  return (
    <div className="m-stack m-nodes__tight">
      <Resize>
        <div
          className="m-swap"
          key={`${over ? 'over' : 'left'}${held ? ' held' : ''}`}
        >
          <div className="m-nodes__sums">
            <span>
              <strong className="m-t-title2 m-nodes__sum">
                <Shifting value={dollars(spent)} />
              </strong>{' '}
              <span className="m-secondary">of ${monthly} this month</span>
            </span>
            {/* Only the amounts keep their own width, so the words wrap. */}
            <span className="m-t-subhead m-secondary m-nodes__sum">
              <Shifting value={dollars(Math.abs(monthly - spent))} />
              {over ? ' over budget' : ' left'}
              {held && (
                <>
                  {'\u00a0· '}
                  <Shifting value={dollars(pending)} /> held for new machines
                </>
              )}
            </span>
          </div>
        </div>
      </Resize>
      <div
        className={cx(
          'm-progress',
          'm-progress--share',
          share >= 0.8 && 'm-progress--warning',
        )}
        role="img"
        aria-label={`${Math.floor(share * 100)}% of the monthly budget spent`}
      >
        <span
          style={{
            transform: `translateX(${Math.min(share, 1) * 100 - 100}%)`,
          }}
        />
      </div>
    </div>
  )
}

/** One provider on the card. */
export interface Provider {
  /** The account's id, or `host:<fingerprint>`. */
  key: string
  name: string
  /** What it is, after its name: its account's id, or the kind of VM host. */
  kind?: string
  /** Where Add a pool makes one; none on AWS and on one since removed. */
  target?: PoolTarget
  /** A VM host, whose machines cost nothing. */
  host: boolean
  pools: Pool[]
  /** What it was charged this month, when anything. */
  spend?: AccountSpend
}

/**
 * The card's sections: the targets in their order, then an AWS account with
 * spend this month or that Device Farm uses, then each account or host that
 * is gone and still has spend or a pool. With the accounts not known
 * (`accounts` undefined) none is called removed, and with the VM hosts still
 * being read (`hostsRead` false) a host's pools and spend wait for its name.
 */
export function providersOf(
  targets: PoolTarget[],
  accounts: CloudAccountView[] | undefined,
  pools: Pool[],
  money: CloudBudget | undefined,
  hostsRead = true,
): Provider[] {
  const spends = money?.byAccount ?? {}
  const poolsOf = new Map<string, Pool[]>()
  for (const pool of pools) {
    const own = poolsOf.get(pool.account)
    if (own == null) poolsOf.set(pool.account, [pool])
    else own.push(pool)
  }
  const provider = (
    key: string,
    rest: Pick<Provider, 'name' | 'kind' | 'target'>,
  ): Provider => ({
    key,
    ...rest,
    host: key.startsWith(HOST_ACCOUNT),
    pools: poolsOf.get(key) ?? [],
    spend: spends[key],
  })
  const known = [
    ...targets.map((target) =>
      provider(targetKey(target), {
        name: targetName(target),
        kind:
          target.kind === 'account'
            ? target.account.id
            : target.host.facts.backend === 'proxmox'
              ? 'Proxmox host'
              : 'Tart VM host',
        target,
      }),
    ),
    ...(accounts ?? [])
      .filter(
        ({ id, provider: cloud }) =>
          cloud === 'aws' &&
          (spends[id] != null || money?.deviceFarm?.account === id),
      )
      .map(({ id, name }) => provider(id, { name, kind: id })),
  ]
  const shown = new Set(known.map(({ key }) => key))
  const gone = new Set(
    [...Object.keys(spends), ...poolsOf.keys()].filter(
      (key) => !shown.has(key) && (hostsRead || !key.startsWith(HOST_ACCOUNT)),
    ),
  )
  return [
    ...known,
    ...[...gone].map((key) =>
      provider(key, {
        name:
          accounts != null && spends[key] != null ? `${key} (removed)` : key,
      }),
    ),
  ]
}

/** The one type whose details are open on the card. */
export interface OpenSpend {
  account: string
  category: SpendCategory
}

/** What makes up a type: names and dollars, the largest first, then the rest as one. */
function SpendDetails({ spend }: { spend: CategorySpend }): JSX.Element {
  return (
    <ul className="m-nodes__details">
      {spend.items.map((item, index) => (
        // Two keys may share a name, so a line is known by its place too.
        <li key={`${index} ${item.name}`}>
          <span className="m-t-mono-sm m-secondary m-wrap-any">
            {item.name}
          </span>
          <span className="m-nodes__sum">
            <Shifting value={dollars(item.dollars)} />
          </span>
        </li>
      ))}
      {spend.more != null && (
        <li>
          <span className="m-secondary">{spend.more.count} more</span>
          <span className="m-nodes__sum">
            <Shifting value={dollars(spend.more.dollars)} />
          </span>
        </li>
      )}
    </ul>
  )
}

/** An account's spend this month: its total, the split bar, and a button per type that opens what makes it up. */
function SpendPanel({
  spend,
  open,
  onOpen,
}: {
  spend: AccountSpend | undefined
  /** The type whose details are open here. */
  open: SpendCategory | undefined
  onOpen: (category: SpendCategory | undefined) => void
}): JSX.Element {
  const spent = SPEND_CATEGORIES.flatMap((category) => {
    const own = spend?.categories[category]
    return own == null ? [] : [{ category, own }]
  })
  const details = open == null ? undefined : spend?.categories[open]
  return (
    <div className="m-stack m-nodes__spend">
      <div className="m-nodes__sums">
        <span className="m-t-subhead m-nodes__name">
          Cloud spend this month
        </span>
        <strong className="m-nodes__sum">
          <Shifting value={dollars(spend?.total ?? 0)} />
        </strong>
      </div>
      <Meter
        track
        parts={spent.map(({ category, own }) => ({
          ...CATEGORY_LOOK[category],
          value: own.dollars,
          text: dollars(own.dollars),
        }))}
      />
      {/* Keyed by the types: one more or less moves the others to new places
          in the grid, so the grids cross-fade while the height eases. */}
      <Resize>
        <div
          className="m-swap"
          key={spent.map(({ category }) => category).join()}
        >
          {spent.length > 0 && (
            <ul className="m-nodes__shares">
              {spent.map(({ category, own }) => (
                <li key={category}>
                  <ShareToggle
                    {...CATEGORY_LOOK[category]}
                    amount={<Shifting value={dollars(own.dollars)} />}
                    open={open === category}
                    onToggle={() =>
                      onOpen(open === category ? undefined : category)
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </Resize>
      <Reveal open={details != null}>
        {details != null && (
          // Keyed by the type: another's list cross-fades in while the height eases.
          <Resize>
            <div className="m-swap" key={open}>
              <SpendDetails spend={details} />
            </div>
          </Resize>
        )}
      </Reveal>
    </div>
  )
}

/** One provider: its heading and Add a pool, its pools, and what it spent. */
function ProviderSection({
  provider,
  split,
  open,
  onOpen,
  onAdd,
  children,
}: {
  provider: Provider
  /** Whether the master says what each account spent. */
  split: boolean
  open: SpendCategory | undefined
  onOpen: (category: SpendCategory | undefined) => void
  /** Opens the sheet for a pool here; none where the viewer or the provider can have none. */
  onAdd: (() => void) | undefined
  children: (pool: Pool) => ReactNode
}): JSX.Element {
  const pools = useLeaving(provider.pools, (pool) => pool.name)
  return (
    <section className="m-nodes__provider" aria-label={provider.name}>
      <div className="m-card__header m-card__header--plain">
        <h3 className="m-t-headline m-wrap-any m-nodes__providername">
          {provider.name}
          {provider.kind != null && (
            <span className="m-t-subhead m-secondary"> {provider.kind}</span>
          )}
        </h3>
        {onAdd != null && (
          <Button
            variant="tinted"
            size="sm"
            icon="add"
            aria-haspopup="dialog"
            aria-label={`Add a pool on ${provider.name}`}
            onClick={onAdd}
          >
            Add a pool
          </Button>
        )}
      </div>
      {provider.target != null && (
        <Reveal open={provider.pools.length === 0}>
          <p className="m-t-subhead m-secondary m-nodes__none">No pools yet.</p>
        </Reveal>
      )}
      <Reveal
        open={provider.pools.length > 0}
        // The list settled closed: the rows that left with it are gone.
        onClosed={() => {
          for (const row of pools) if (!row.present) row.onClosed()
        }}
      >
        {pools.length > 0 && (
          <ul className="m-list m-nodes__pools">
            {pools.map(({ key, item, present, onClosed }) => (
              <li key={key}>
                <Reveal open={present} onClosed={onClosed}>
                  {children(item)}
                </Reveal>
              </li>
            ))}
          </ul>
        )}
      </Reveal>
      <Reveal open={split}>
        <div className="m-nodes__spendpad">
          {provider.host ? (
            <p className="m-t-subhead m-secondary m-nodes__free">
              No cloud spend. Machines here run on your own hardware.
            </p>
          ) : (
            <SpendPanel spend={provider.spend} open={open} onOpen={onOpen} />
          )}
        </div>
      </Reveal>
    </section>
  )
}

/** Every provider's section, `children` drawing each pool's row. */
export function ProviderSections({
  providers,
  split,
  canChange,
  onAdd,
  children,
}: {
  providers: Provider[]
  split: boolean
  canChange: boolean
  onAdd: (key: string) => void
  children: (pool: Pool) => ReactNode
}): JSX.Element {
  const [open, setOpen] = useState<OpenSpend | undefined>()
  const sections = useLeaving(providers, ({ key }) => key)
  return (
    <>
      {sections.map(({ key, item, present, onClosed }) => (
        <Reveal key={key} open={present} onClosed={onClosed}>
          <ProviderSection
            provider={item}
            split={split}
            open={open?.account === item.key ? open.category : undefined}
            onOpen={(category) =>
              setOpen(
                category == null ? undefined : { account: item.key, category },
              )
            }
            onAdd={
              canChange && item.target != null
                ? (): void => onAdd(item.key)
                : undefined
            }
          >
            {children}
          </ProviderSection>
        </Reveal>
      ))}
    </>
  )
}
