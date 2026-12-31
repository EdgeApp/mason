// Who spent it this month, under the budget's notice on its card: the largest
// keys, labels or projects over every kind of cloud spend, one list at a time
// from a slider. Only a viewer who sees every caller has it (administrators),
// and only when the master says what is spent. Its first read starts with the
// budget's (`useSpendByCaller`), it reads once for each choice, and again
// with each later answer to the budget above it, so that the two never tell
// of different moments. The block fades in with the budget's amounts while
// the card's height eases; a list that is being read again dims (`Stale`)
// until the answer comes, then the two cross-fade while the height eases
// (`Resize`), as skeleton, error and empty do; the lines under the list grow
// in and collapse (`Reveal`).
import { useEffect, useId, useRef, useState, type JSX } from 'react'
import type { CloudBudget } from '../../../../shared/api/admin.js'
import {
  asTestMachineSpend,
  TEST_MACHINE_SPEND_PATH,
  type TestMachineSpend,
  type TestMachineSpendBy,
} from '../../../../shared/api/testMachines.js'
import { useResource, type Resource } from '../../../hooks/useResource.js'
import { useShell } from '../../../layout/ShellContext.js'
import { Resize, Reveal } from '../../../ui/Grow.js'
import { SkeletonText } from '../../../ui/Skeleton.js'
import { SliderTrack } from '../../../ui/SliderTrack.js'
import { Stale } from '../../../ui/Stale.js'
import { CardError } from './parts.js'
import { SpendDetails } from './poolProviders.js'

/** The rows listed; the master sums the rest as `more`. */
const LISTED = 8

const CHOICES: ReadonlyArray<{ by: TestMachineSpendBy; label: string }> = [
  { by: 'key', label: 'Key' },
  { by: 'label', label: 'Label' },
  { by: 'project', label: 'Project' },
]

/** The kinds of spend, as the master names them, in words. */
const KINDS: Partial<Record<string, string>> = {
  pools: 'pool machines',
  testMachines: 'test machines',
  testSnapshots: 'VM snapshots',
  testStorage: 'test storage',
  deviceFarm: 'Device Farm',
}

/** An answer's list, or that nobody spent anything. */
function Callers({ spend }: { spend: TestMachineSpend }): JSX.Element {
  if (spend.rows.length === 0)
    return (
      <p className="m-t-subhead m-secondary m-nodes__flush">
        Nothing spent this month.
      </p>
    )
  return (
    <SpendDetails
      spend={{
        items: spend.rows.map((row) => ({
          name: row.name ?? row[spend.by] ?? '',
          dollars: row.dollars,
        })),
        more: spend.more,
      }}
    />
  )
}

/** The list's read and the choice it is for. */
export interface SpendRead extends Resource<TestMachineSpend> {
  by: TestMachineSpendBy
  choose: (by: TestMachineSpendBy) => void
}

/**
 * The list's read, for the card that reads the budget: the two start
 * together, so the list is there with the amounts. It is read again with each
 * later answer to the budget. The first answer needs that only when it was
 * asked for after the list was (`restarted`: the budget was read again before
 * it had answered). A viewer who does not see every caller reads nothing.
 */
export function useSpendByCaller(budget: Resource<CloudBudget>): SpendRead {
  const { session } = useShell()
  const [by, setBy] = useState<TestMachineSpendBy>('key')
  const read = useResource(
    session.permissions.includes('testMachines.manage')
      ? `${TEST_MACHINE_SPEND_PATH}?by=${by}&limit=${LISTED}`
      : null,
    asTestMachineSpend,
    { keepAcrossQuery: true },
  )
  const { data, restarted } = budget
  const { reload } = read
  /** The budget's answer this list was last read for. */
  const readFor = useRef<CloudBudget | undefined>(undefined)
  useEffect(() => {
    if (data == null || readFor.current === data) return
    const first = readFor.current == null
    readFor.current = data
    if (!first || restarted) reload()
  }, [data, restarted, reload])
  return { ...read, by, choose: setBy }
}

/** The block itself. */
function CallersPanel({ read }: { read: SpendRead }): JSX.Element {
  const title = useId()
  const { by, choose, data, error, loading, reload } = read
  /** Counts the answers, each of which replaces the one before it. */
  const answer = useRef({ data, count: 0 })
  if (answer.current.data !== data)
    answer.current = { data, count: answer.current.count + 1 }
  const none = data?.rows.length === 0
  const unread = data?.unread ?? []
  const shows =
    data != null
      ? `answer ${answer.current.count}`
      : error != null
        ? 'error'
        : 'loading'
  return (
    <div
      className="m-stack m-nodes__spend m-nodes__callers"
      role="group"
      aria-labelledby={title}
    >
      <div className="m-row m-row--between">
        <h3 className="m-t-subhead m-nodes__name m-nodes__flush" id={title}>
          Who spent it this month
        </h3>
        <SliderTrack className="m-seg" role="group" aria-label="Spend by">
          {CHOICES.map((choice) => (
            <button
              key={choice.by}
              className="m-seg__opt"
              type="button"
              aria-pressed={by === choice.by}
              onClick={() => choose(choice.by)}
            >
              {choice.label}
            </button>
          ))}
        </SliderTrack>
      </div>
      <Stale stale={loading && data != null}>
        {/* The box that dims: its parts have transitions of their own. */}
        <div className="m-stack">
          <Resize>
            <div className="m-swap" key={shows}>
              {data != null ? (
                <Callers spend={data} />
              ) : error != null ? (
                <CardError
                  what="Who spent it"
                  message={error.message}
                  retry={reload}
                  inside
                />
              ) : (
                <SkeletonText lines={3} label="Loading who spent it" />
              )}
            </div>
          </Resize>
          <Reveal open={data?.by === 'label' && !none}>
            <p className="m-t-subhead m-secondary m-nodes__flush">
              Something with several labels counts under each.
            </p>
          </Reveal>
          <Reveal open={unread.length > 0}>
            <p className="m-t-subhead m-secondary m-nodes__flush">
              Not counted, because it could not be read:{' '}
              {unread.map((kind) => KINDS[kind] ?? kind).join(', ')}.
            </p>
          </Reveal>
        </div>
      </Stale>
      {/* A read that fails later keeps the list, and says so under it. */}
      <Reveal open={data != null && error != null} reach>
        {error != null && (
          <CardError
            what="Who spent it"
            message={error.message}
            retry={reload}
            inside
          />
        )}
      </Reveal>
    </div>
  )
}

/** The budget card's `Who spent it this month`, for a viewer who sees every caller. */
export function SpendByCaller({
  budget,
  read,
}: {
  budget: CloudBudget
  /** `useSpendByCaller`'s, from where the budget is read. */
  read: SpendRead
}): JSX.Element | null {
  const { session } = useShell()
  const shown =
    budget.spent != null && session.permissions.includes('testMachines.manage')
  return shown ? <CallersPanel read={read} /> : null
}
