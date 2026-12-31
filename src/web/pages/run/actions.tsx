// The run page's actions, each through the run API (on the host, forwarded
// to the master): an approval decided with its parameters, Request run with
// a workflow's typed parameters, Cancel (confirmed once the run has started)
// and Restart from a stage. Each shows its busy state, says what happened
// in a toast, and keeps the node's refusal next to the control.
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type RefObject,
} from 'react'
import { useNavigate } from 'react-router'
import {
  asCancelled,
  asProjectBranches,
  asRunCreated,
  projectBranchesPath,
  runActionPath,
  type ParamSpec,
  type ProjectBranches,
  type RunPage,
  type WorkflowSpec,
} from '../../../shared/api/index.js'
import { absoluteTime } from '../../../shared/format.js'
import { useApi } from '../../api/context.js'
import { REDUCED_MOTION } from '../../hooks/useMedia.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { Alert } from '../../ui/Alert.js'
import { Button } from '../../ui/Button.js'
import { ComboInput, type ComboOption } from '../../ui/ComboInput.js'
import { SelectInput, TextInput } from '../../ui/Field.js'
import { Reveal, Resize } from '../../ui/Grow.js'
import { Icon } from '../../ui/Icon.js'
import { Sheet } from '../../ui/Sheet.js'
import { useToast } from '../../ui/Toast.js'
import { RevealedSubmitError, useSubmit } from '../admin/nodes/parts.js'
import { runName } from '../artifacts/Artifacts.js'
import { roleList, workflowParams } from './model.js'
import {
  ParamFields,
  paramDefaults,
  typedParams,
  type ParamTexts,
} from './params.js'

/** Where the run page for a run is. */
export const runHref = (id: string): string => `/runs/${encodeURIComponent(id)}`

/** A reason an action cannot be used now, beside or on its control. */
export interface Unavailable {
  reason: string
}

interface ApprovalProps {
  run: RunPage
  stage: string
  canDecide: boolean
  unavailable?: Unavailable | undefined
  onDecided: () => void
}

/**
 * A stage's approval, growing in when `open` and collapsing when not. The
 * collapsing box keeps what it last drew, out of reach, and takes no decision.
 *
 * It begins to collapse in the next frame, the one an arrival opens in
 * (`useLeaving`), so that as a stage's box moves between the page and the
 * stage panel the two heights change together and what is below both keeps
 * its place. Under Reduce Motion, where a leaving box keeps its height while
 * it fades, one that `moved` goes at once.
 */
export function ApprovalReveal({
  open,
  moved,
  onClosed,
  ...approval
}: ApprovalProps & {
  open: boolean
  /** It is not `open` because its box is now in the other place. */
  moved: boolean
  onClosed: () => void
}): JSX.Element {
  const waits = useRef(open)
  waits.current = open
  const [held, setHeld] = useState(open)
  const last = useRef<JSX.Element | null>(null)
  if (open) last.current = <ApprovalBox {...approval} waits={waits} />
  useEffect(() => {
    if (open) {
      setHeld(true)
      return undefined
    }
    if (!held) return undefined
    const frame = requestAnimationFrame(() => {
      if (moved && window.matchMedia(REDUCED_MOTION).matches) onClosed()
      else setHeld(false)
    })
    return (): void => cancelAnimationFrame(frame)
    // Only a change of `open` starts or ends a close.
  }, [open])
  return (
    <Reveal open={open || held} onClosed={onClosed}>
      <div inert={!open}>{last.current}</div>
    </Reveal>
  )
}

/**
 * A stage waiting for approval: its message and parameters with Approve and
 * Reject for whoever may decide, else who it waits for.
 */
function ApprovalBox({
  run,
  stage,
  canDecide,
  unavailable,
  onDecided,
  waits,
}: ApprovalProps & {
  /** Whether the stage waits now: a ref, since a collapsing box is not drawn again. */
  waits: RefObject<boolean>
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const approval = run.graph?.approvals[stage]
  const specs = approval?.params ?? {}
  const [values, setValues] = useState<ParamTexts>(() => paramDefaults(specs))
  const [errors, setErrors] = useState<ParamTexts>({})
  // The page's box and the stage panel's are both drawn while one collapses.
  const title = useId()
  const submit = useSubmit({ pastText: true })
  const [pressed, setPressed] = useState<'approve' | 'reject'>('approve')
  const busy = submit.busy ? pressed : undefined
  const roles = approval?.roles ?? ['admin', 'manager']
  if (!canDecide)
    return (
      <section
        className="m-approval m-approval--waiting"
        aria-label={`Approval of ${stage}`}
      >
        <div className="m-approval__head">
          <Icon name="pan_tool" />
          <span>{stage} waits for approval</span>
        </div>
        {approval?.message != null && (
          <p className="m-t-callout m-approval__message">{approval.message}</p>
        )}
        <p className="m-t-callout m-secondary">
          Waiting for {roleList(roles)} to approve.
        </p>
      </section>
    )
  const decide = async (approve: boolean): Promise<void> => {
    if (!waits.current) return
    let params: Record<string, string | number | boolean> = {}
    if (approve) {
      const typed = typedParams(specs, values)
      setErrors(typed.errors)
      if (Object.keys(typed.errors).length > 0) return
      params = typed.params
    }
    setPressed(approve ? 'approve' : 'reject')
    await submit.run(async () => {
      await client.post(runActionPath(run.id, 'approve'), asRunCreated, {
        body: {
          stage,
          approve,
          ...(approve && Object.keys(params).length > 0 ? { params } : {}),
        },
      })
      toast({
        text: `${stage} ${approve ? 'approved' : 'rejected'}`,
        icon: approve ? 'check_circle' : 'block',
      })
      onDecided()
    })
  }
  return (
    <section
      className="m-approval"
      aria-labelledby={title}
      data-approval={stage}
    >
      <div className="m-approval__head">
        <Icon name="pan_tool" />
        <span id={title}>{stage} waits for your approval</span>
      </div>
      {approval?.message != null && (
        <p className="m-t-callout m-approval__message">{approval.message}</p>
      )}
      {Object.keys(specs).length > 0 && (
        <div className="m-approval__fields">
          <ParamFields
            specs={specs}
            values={values}
            errors={errors}
            onChange={(name, value) =>
              setValues((was) => ({ ...was, [name]: value }))
            }
          />
        </div>
      )}
      <RevealedSubmitError submit={submit} />
      <div className="m-btngroup">
        <Button
          variant="primary"
          icon="check"
          busy={busy === 'approve'}
          disabled={unavailable != null || busy === 'reject'}
          title={unavailable?.reason}
          onClick={() => void decide(true)}
        >
          Approve
        </Button>
        <Button
          variant="danger"
          icon="block"
          busy={busy === 'reject'}
          disabled={unavailable != null || busy === 'approve'}
          title={unavailable?.reason}
          onClick={() => void decide(false)}
        >
          Reject
        </Button>
      </div>
      <Reveal open={unavailable != null}>
        <p className="m-t-subhead m-secondary">{unavailable?.reason}</p>
      </Reveal>
    </section>
  )
}

/** What Request run starts from: a run's project, app ID, branch and workflow, or a project's defaults. */
export interface RequestTarget {
  /** Tells one sheet's fields from another's. */
  id: string
  project: { slug: string; name: string }
  /** The project's app IDs, in its order; none: the sheet has no App ID field. */
  apps: Array<{ bundleId: string; name: string }>
  /** The app ID it starts on; `null`: the Masonfile decides. */
  app: string | null
  branch: string
  workflow: string
  /** The workflows the recorded Masonfile declares; none: the workflow is typed. */
  workflows?: WorkflowSpec[] | undefined
  /** The parameters of `workflow` when the list does not hold it. */
  params?: Record<string, ParamSpec> | undefined
}

/** A run's Request run: its own app ID (none: the Masonfile decides), branch and workflow. */
export const runTarget = (run: RunPage): RequestTarget => ({
  id: run.id,
  project: { slug: run.project.slug, name: run.project.name },
  apps: run.project.apps,
  app: run.appId ?? null,
  branch: run.branch,
  workflow: run.workflow,
  workflows: run.graph?.workflows,
  params: workflowParams(run, run.workflow),
})

/** The parameters a workflow of the target takes. */
const paramsOf = (
  target: RequestTarget,
  workflow: string,
): Record<string, ParamSpec> =>
  target.workflows?.find((entry) => entry.name === workflow)?.params ??
  (workflow === target.workflow ? (target.params ?? {}) : {})

/** How long a typed workflow rests before the branches are read for it. */
export const WORKFLOW_SETTLE_MS = 300

/** The App ID select's value for "Masonfile decides": no app ID is sent. */
const MASONFILE_DECIDES = ''

/** The branches a person may request for an app ID and workflow; read only while the sheet is open. */
export const useBranches = (
  slug: string,
  app: string | null,
  workflow: string,
  open: boolean,
): Resource<ProjectBranches> =>
  useResource(
    open
      ? projectBranchesPath(slug, {
          ...(app == null ? {} : { app }),
          workflow,
        })
      : null,
    asProjectBranches,
  )

/** A branch list's headings: built for the app ID, the other allowed ones, those no run has checked. */
const branchOptions = (
  branches: ProjectBranches | undefined,
  app: string | null,
): ComboOption[] =>
  (branches?.branches ?? []).map((branch) => ({
    value: branch.name,
    at: branch.at,
    ...(app == null
      ? {}
      : {
          group:
            branch.group === 'built'
              ? `Built ${app}`
              : branch.group === 'other'
                ? 'Other branches'
                : 'Not checked yet',
        }),
  }))

/** A time the master gives in seconds or milliseconds, in milliseconds. */
const millis = (at: number): number => (at < 1e12 ? at * 1000 : at)

/** What the sheet's fields start on for a target, to tell whether they were changed. */
const startOf = (target: RequestTarget): string =>
  JSON.stringify([
    target.app,
    target.branch,
    target.workflow,
    paramDefaults(paramsOf(target, target.workflow)),
  ])

/**
 * The Request run sheet: app ID, branch, workflow and that workflow's typed
 * parameters. Memoized: its host's own ticks (a run page's clock, the
 * shell's status) render nothing inside it while its props keep their identity.
 */
export const RequestSheet = memo(function RequestSheet({
  target,
  open,
  onClose,
}: {
  target: RequestTarget
  open: boolean
  onClose: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const navigate = useNavigate()
  const workflows = target.workflows?.map((entry) => entry.name)
  const [app, setApp] = useState<string | null>(target.app)
  const [branch, setBranch] = useState(target.branch)
  const [workflow, setWorkflow] = useState(target.workflow)
  /** The workflow the branches are read for: a typed one once it rests, a chosen one at once. */
  const [readFor, setReadFor] = useState(target.workflow)
  useEffect(() => {
    if (readFor === workflow) return undefined
    const timer = setTimeout(() => setReadFor(workflow), WORKFLOW_SETTLE_MS)
    return (): void => clearTimeout(timer)
  }, [workflow, readFor])
  const specs = paramsOf(target, workflow)
  const [values, setValues] = useState<ParamTexts>(() =>
    paramDefaults(paramsOf(target, target.workflow)),
  )
  const [errors, setErrors] = useState<ParamTexts>({})
  const [branchError, setBranchError] = useState<string | undefined>()
  const submit = useSubmit({ pastText: true })
  const [initial, setInitial] = useState(() => startOf(target))
  const dirty = JSON.stringify([app, branch, workflow, values]) !== initial
  /** Starts the fields on the target as it is now: its app ID, branch and workflow. */
  const reset = (): void => {
    setApp(target.app)
    setBranch(target.branch)
    setWorkflow(target.workflow)
    setReadFor(target.workflow)
    setValues(paramDefaults(paramsOf(target, target.workflow)))
    setErrors({})
    setBranchError(undefined)
    submit.clear()
    setInitial(startOf(target))
  }
  // Each open starts on the target the page has then: the page may have moved
  // to another app ID, branch or project since this sheet was first drawn.
  const [shown, setShown] = useState(open)
  if (open !== shown) {
    setShown(open)
    if (open) reset()
  }
  const branches = useBranches(target.project.slug, app, readFor, open)
  const options = useMemo(
    () => branchOptions(branches.data, app),
    [branches.data, app],
  )
  const typedBranch = branch.trim()
  const warning =
    app != null &&
    typedBranch !== '' &&
    branches.data?.excluded.includes(typedBranch) === true
      ? `${typedBranch} does not build ${app}` +
        (branches.data.mapAt == null
          ? ''
          : ` as of ${absoluteTime(millis(branches.data.mapAt), Date.now())}`)
      : undefined
  const request = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const typed = typedParams(specs, values)
    setErrors(typed.errors)
    const noBranch = branch.trim() === '' ? 'Enter a branch.' : undefined
    setBranchError(noBranch)
    if (noBranch != null || Object.keys(typed.errors).length > 0) return
    await submit.run(async () => {
      const created = await client.post('/api/v2/runs', asRunCreated, {
        body: {
          project: target.project.slug,
          branch: branch.trim(),
          workflow,
          ...(app == null ? {} : { appId: app }),
          ...(Object.keys(typed.params).length > 0
            ? { params: typed.params }
            : {}),
        },
      })
      toast({
        text: `${runName(workflow, created.number)} requested`,
        icon: 'play_arrow',
      })
      onClose()
      navigate(runHref(created.id))
    })
  }
  const formId = `request-run-${target.id}`
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Request a run"
      dirty={dirty}
      footer={(requestClose) => (
        <>
          <Button variant="secondary" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="play_arrow"
            type="submit"
            form={formId}
            busy={submit.busy}
          >
            Request
          </Button>
        </>
      )}
    >
      <form
        id={formId}
        name="request-run"
        className="m-stack"
        noValidate
        onSubmit={(event) => void request(event)}
      >
        <p className="m-t-callout m-secondary">
          A new run of <strong>{target.project.name}</strong>.
        </p>
        {target.apps.length > 0 && (
          <SelectInput
            label="App ID"
            name="app"
            value={app ?? MASONFILE_DECIDES}
            onChange={(value) =>
              setApp(value === MASONFILE_DECIDES ? null : value)
            }
            options={[
              ...target.apps.map((entry) => ({
                value: entry.bundleId,
                label: `${entry.name} — ${entry.bundleId}`,
              })),
              { value: MASONFILE_DECIDES, label: 'Masonfile decides' },
            ]}
          />
        )}
        <div className="m-grid-2 m-grid--fields">
          <ComboInput
            label="Branch"
            value={branch}
            onChange={(value) => {
              setBranch(value)
              setBranchError(undefined)
            }}
            error={branchError}
            warning={warning}
            options={options}
            loading={branches.loading}
            unavailable={
              branches.error != null && branches.data == null
                ? 'Branches unavailable'
                : undefined
            }
            listLabel="Branches"
            name="branch"
            mono
            verbatim
            required
          />
          {workflows != null && workflows.length > 0 ? (
            <div className="m-field">
              <label className="m-field__label" htmlFor={`${formId}-workflow`}>
                Workflow
              </label>
              <select
                id={`${formId}-workflow`}
                name="workflow"
                className="m-select"
                value={workflow}
                onChange={(event) => {
                  setWorkflow(event.target.value)
                  setReadFor(event.target.value)
                  setValues(paramDefaults(paramsOf(target, event.target.value)))
                  setErrors({})
                }}
              >
                {workflows.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <TextInput
              label="Workflow"
              value={workflow}
              onChange={(value) => {
                setWorkflow(value)
                setValues(paramDefaults(paramsOf(target, value)))
              }}
              name="workflow"
              mono
              verbatim
            />
          )}
        </div>
        <Reveal open={Object.keys(specs).length > 0}>
          <Resize>
            <fieldset key={workflow} className="m-formsection">
              <legend className="m-t-eyebrow">Parameters of {workflow}</legend>
              <ParamFields
                specs={specs}
                values={values}
                errors={errors}
                onChange={(name, value) =>
                  setValues((was) => ({ ...was, [name]: value }))
                }
              />
            </fieldset>
          </Resize>
        </Reveal>
        <RevealedSubmitError submit={submit} />
      </form>
    </Sheet>
  )
})

/**
 * Cancel run: a queued run goes at once (tier 1); one that has started asks
 * first, naming it (tier 2).
 */
export function CancelAction({
  run,
  status,
  unavailable,
  onCancelled,
}: {
  run: RunPage
  status: string
  unavailable?: Unavailable | undefined
  onCancelled: () => void
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const name = runName(run.workflow, run.number)
  const cancel = async (): Promise<void> => {
    setBusy(true)
    try {
      const answer = await client.post(
        runActionPath(run.id, 'cancel'),
        asCancelled,
        { body: {} },
      )
      setAsking(false)
      toast({
        text: answer.cancelled
          ? `${name} cancelled`
          : `${name} had already ended`,
        icon: 'block',
      })
      onCancelled()
    } catch (reason) {
      setAsking(false)
      toast({ text: (reason as Error).message, icon: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button
        variant="danger"
        icon="stop_circle"
        busy={busy && !asking}
        disabled={unavailable != null}
        title={unavailable?.reason}
        onClick={() => {
          if (status === 'queued') void cancel()
          else setAsking(true)
        }}
      >
        Cancel run
      </Button>
      <Alert
        open={asking}
        title={`Cancel ${name}?`}
        message={`${name} of ${run.project.name} on ${run.branch} stops: its running stages are stopped and the rest never start.`}
        cancel="Keep running"
        confirm="Cancel run"
        tone="danger"
        busy={busy}
        onCancel={() => setAsking(false)}
        onConfirm={() => void cancel()}
      />
    </>
  )
}

/** Restart from a stage: a new run that keeps what came before it. */
export function RestartAction({
  run,
  stage,
  finished,
  unavailable,
}: {
  run: RunPage
  stage: string
  finished: boolean
  unavailable?: Unavailable | undefined
}): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const reason =
    unavailable?.reason ??
    (finished ? undefined : 'Available when the run has finished')
  return (
    <span className="m-row m-restart">
      <Button
        variant="secondary"
        size="sm"
        icon="replay"
        busy={busy}
        disabled={reason != null}
        title={reason}
        onClick={() => {
          setBusy(true)
          client
            .post(runActionPath(run.id, 'restart'), asRunCreated, {
              body: { stage },
            })
            .then(
              (created) => {
                toast({
                  text: `${runName(run.workflow, created.number)} restarts from ${stage}`,
                  icon: 'replay',
                })
                navigate(runHref(created.id))
              },
              (failure: unknown) =>
                toast({ text: (failure as Error).message, icon: 'error' }),
            )
            .finally(() => setBusy(false))
        }}
      >
        Restart from {stage.split('/').pop()}
      </Button>
      {reason != null && (
        <span className="m-t-subhead m-tertiary">{reason}</span>
      )}
    </span>
  )
}
