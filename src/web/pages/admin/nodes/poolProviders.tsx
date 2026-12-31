// The Cloud page's money and its cards: the month's budget as a bar, and one
// card per provider (a cloud account, a VM host, or one since removed that
// still has pools or spend), each with what its own page part puts at its
// top, its Pools part with Add a pool, and what it spent this month by
// type. A type's button opens what makes it up, one at a time on the page.
// Bars ease to a new share, a changed amount fades in, details and cards
// grow in and out (`Reveal`, `useLeaving`), and a type that arrives or
// leaves cross-fades the types while their height eases (`Resize`).
import type { JSX, ReactNode } from 'react'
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
import type { Resource } from '../../../hooks/useResource.js'
import { Button } from '../../../ui/Button.js'
import { cx } from '../../../ui/cx.js'
import { Resize, Reveal, showsEmpty, useLeaving } from '../../../ui/Grow.js'
import { ShareToggle } from '../../../ui/ShareToggle.js'
import { Meter } from '../../../ui/StatTile.js'
import { CardError, CardLoading, readState, Shifting } from './parts.js'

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
 * colour from 80%. The master's notice starts there too, and at 50% when
 * that is reached in the month's first ten days.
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

/** One provider's card. */
export interface Provider {
  /** The account's id, or `host:<fingerprint>`. */
  key: string
  name: string
  /** Where Add a pool makes one; none on AWS and on one since removed. */
  target?: PoolTarget
  /** A VM host, whose machines cost nothing. */
  host: boolean
  pools: Pool[]
  /** Whether it shows what it spent: all but a VM host, and AWS with no spend and no Device Farm. */
  spends: boolean
  /** What it was charged this month, when anything. */
  spend?: AccountSpend
}

/** The page's cards, each kind in its order. */
export interface Providers {
  accounts: Array<Provider & { account: CloudAccountView }>
  hosts: Array<Provider & { vmHost: VmHostView }>
  /** Accounts and hosts that are gone and still have spend or a pool. */
  gone: Provider[]
}

/**
 * The page's cards: every account, every VM host, then each account or host
 * that is gone and still has spend or a pool. With the accounts not known
 * (`accounts` undefined) none is called removed.
 */
export function providersOf(
  accounts: CloudAccountView[] | undefined,
  hosts: VmHostView[],
  pools: Pool[],
  money: CloudBudget | undefined,
): Providers {
  const spends = money?.byAccount ?? {}
  const poolsOf = new Map<string, Pool[]>()
  for (const pool of pools) {
    const own = poolsOf.get(pool.account)
    if (own == null) poolsOf.set(pool.account, [pool])
    else own.push(pool)
  }
  const provider = (
    key: string,
    name: string,
    target?: PoolTarget,
  ): Provider => ({
    key,
    name,
    target,
    host: key.startsWith(HOST_ACCOUNT),
    pools: poolsOf.get(key) ?? [],
    spends: !key.startsWith(HOST_ACCOUNT),
    spend: spends[key],
  })
  const own = (accounts ?? []).map((account) => {
    // Pools run on DigitalOcean and NoMac only; an AWS account is Device Farm's.
    const aws = account.provider === 'aws'
    return {
      ...provider(
        account.id,
        account.name,
        aws ? undefined : { kind: 'account', account },
      ),
      ...(aws && {
        spends:
          spends[account.id] != null ||
          money?.deviceFarm?.account === account.id,
      }),
      account,
    }
  })
  const local = hosts.map((vmHost) => {
    const target: PoolTarget = { kind: 'host', host: vmHost }
    return { ...provider(targetKey(target), vmHost.name, target), vmHost }
  })
  const shown = new Set([...own, ...local].map(({ key }) => key))
  const gone = new Set(
    [...Object.keys(spends), ...poolsOf.keys()].filter(
      (key) => !shown.has(key),
    ),
  )
  return {
    accounts: own,
    hosts: local,
    gone: [...gone].map((key) =>
      provider(
        key,
        accounts != null && spends[key] != null ? `${key} (removed)` : key,
      ),
    ),
  }
}

/** The one type whose details are open on the card. */
export interface OpenSpend {
  account: string
  category: SpendCategory
}

/** What makes up a type, or who spent it: names and dollars, the largest first, then the rest as one. */
export function SpendDetails({
  spend,
}: {
  spend: Pick<CategorySpend, 'items' | 'more'>
}): JSX.Element {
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

/** The pools of one provider, or that there are none yet. */
function PoolRows({
  provider,
  children,
}: {
  provider: Provider
  children: (pool: Pool) => ReactNode
}): JSX.Element {
  const pools = useLeaving(provider.pools, (pool) => pool.name)
  return (
    <>
      <Reveal
        open={
          provider.target != null && showsEmpty(pools, provider.pools.length)
        }
      >
        <p className="m-t-subhead m-secondary m-nodes__none">No pools yet.</p>
      </Reveal>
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
    </>
  )
}

/** One provider's card: its top, its Pools part, and what it spent. */
export function ProviderSection({
  provider,
  top,
  read,
  split,
  open,
  onOpen,
  onAdd,
  children,
}: {
  provider: Provider
  /** The card's header, and an account's facts. */
  top: ReactNode
  /** The pools' read, whose state the Pools part shows. */
  read: Resource<Pool[]>
  /** Whether the master says what each account spent. */
  split: boolean
  open: SpendCategory | undefined
  onOpen: (category: SpendCategory | undefined) => void
  /** Opens the sheet for a pool here; none where the viewer or the provider can have none. */
  onAdd: (() => void) | undefined
  children: (pool: Pool) => ReactNode
}): JSX.Element {
  const state = readState(read)
  return (
    <section
      className="m-card"
      aria-label={provider.name}
      data-provider={provider.key}
    >
      {top}
      <Reveal open={provider.target != null || provider.pools.length > 0}>
        <div className="m-nodes__part">
          <div className="m-card__header m-card__header--plain">
            <h3 className="m-t-headline m-nodes__parttitle">Pools</h3>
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
          <Resize>
            <div key={state} className="m-swap">
              {state === 'loading' && <CardLoading label="Loading the pools" />}
              {state === 'failed' && (
                <CardError
                  what="The pools"
                  message={read.error?.message ?? ''}
                  retry={read.reload}
                />
              )}
              {state === 'read' && (
                <PoolRows provider={provider}>{children}</PoolRows>
              )}
            </div>
          </Resize>
        </div>
      </Reveal>
      {provider.host ? (
        <div className="m-nodes__spendpad">
          <p className="m-t-subhead m-secondary m-nodes__free">
            No cloud spend. Machines here run on your own hardware.
          </p>
        </div>
      ) : (
        <Reveal open={split && provider.spends}>
          <div className="m-nodes__spendpad">
            <SpendPanel spend={provider.spend} open={open} onOpen={onOpen} />
          </div>
        </Reveal>
      )}
    </section>
  )
}
