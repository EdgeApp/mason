// Your account, on the master and the host (screen-13-account): the
// viewer's name and addresses, edited and saved through the same confirm as
// People; their username and role, read-only; Appearance; their password,
// hashed in the worker (on a host only a tester's changes there); Sign out;
// and on the master, for who may read the budget, this browser's pop-ups
// (PopUps.tsx). While a host cannot reach its master the page is read-only.
import { asUnknown } from 'cleaners'
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type JSX,
  type SetStateAction,
} from 'react'
import { useHref } from 'react-router'
import {
  ACCOUNT_PATH,
  asAccountInfo,
  type AccountInfo,
} from '../../../shared/api/account.js'
import { personPath } from '../../../shared/api/people.js'
import { useApi } from '../../api/context.js'
import {
  APPEARANCE_LABELS,
  useAppearance,
  type Appearance,
} from '../../hooks/useAppearance.js'
import { useResource, type Resource } from '../../hooks/useResource.js'
import { Page } from '../../layout/Page.js'
import { useShell } from '../../layout/ShellContext.js'
import { useProfile } from '../../profile/NodeProfile.js'
import { leave, PUSH_PERMISSION } from '../../push/pushClient.js'
import { Alert } from '../../ui/Alert.js'
import { Banner } from '../../ui/Banner.js'
import { Button } from '../../ui/Button.js'
import { FormError, TextInput } from '../../ui/Field.js'
import { KeyedGroup, Resize, Reveal } from '../../ui/Grow.js'
import { SkeletonText } from '../../ui/Skeleton.js'
import { SliderTrack } from '../../ui/SliderTrack.js'
import { useToast } from '../../ui/Toast.js'
import {
  AddEmailSheet,
  ChangeLines,
  EmailLines,
  PasswordSheet,
  SELF_EMAIL_HINT,
} from '../admin/people/editing.js'
import {
  changesOf,
  draftOf,
  NAME_MAX,
  nameProblem,
  ROLE_WORDS,
  type Draft,
  type PersonState,
} from '../admin/people/personDraft.js'
import { Failed } from '../projects/project.js'
import { CardHeader } from './CardHeader.js'
import { PopUpsCard } from './PopUps.js'

/** Why nothing can be changed while a host's master is away. */
export const READ_ONLY =
  'The host cannot reach the master right now, so your account cannot be changed. Try again shortly.'

const APPEARANCES: Appearance[] = ['dark', 'light', 'system']

/** The account as its form starts from. */
const stateOf = (account: AccountInfo): PersonState => ({
  name: account.name,
  username: account.username ?? '',
  role: account.role,
  emails: account.emails,
})

/** What the profile's form is changing, and why its last save failed. */
interface Edit {
  /** The account the changes are to: a new one starts afresh. */
  of: AccountInfo | undefined
  draft: Draft
  nameError?: string | undefined
  failure?: string | undefined
}

const editOf = (account: AccountInfo | undefined): Edit => ({
  of: account,
  draft: draftOf(
    account == null
      ? { name: '', username: '', role: 'tester', emails: [] }
      : stateOf(account),
  ),
})

/** The profile's fields: the name and addresses to change, the username and role to read. */
function ProfileForm({
  account,
  edit,
  busy,
  onEdit,
  onAdd,
  onSave,
}: {
  account: AccountInfo
  edit: Edit
  busy: boolean
  onEdit: Dispatch<SetStateAction<Edit>>
  /** Opens the sheet that adds an address. */
  onAdd: () => void
  onSave: () => void
}): JSX.Element {
  const { draft, nameError, failure } = edit
  const failed = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (failure != null) failed.current?.focus()
  }, [failure])
  const editable = account.editable
  const { lines } = changesOf(stateOf(account), draft)
  const change = (next: Draft): void =>
    onEdit((was) => ({ ...was, draft: next }))
  const count = !editable
    ? 'Read-only while the master is unreachable'
    : lines.length === 0
      ? 'Nothing changed yet'
      : `${lines.length} ${lines.length === 1 ? 'change' : 'changes'} to save`
  return (
    <form
      className="m-form"
      name="account"
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const problem = nameProblem(draft.name)
        onEdit((was) => ({ ...was, nameError: problem }))
        if (problem == null && lines.length > 0) onSave()
      }}
    >
      <TextInput
        label="Full name"
        name="name"
        value={draft.name}
        onChange={(name) => change({ ...draft, name })}
        error={nameError}
        maxLength={NAME_MAX}
        autoComplete="name"
        readOnly={!editable}
        required
      />
      <TextInput
        label="Username"
        name="username"
        value={account.username ?? '—'}
        onChange={() => undefined}
        help="Only an administrator changes it."
        readOnly
        mono
      />
      <div className="m-field" role="group" aria-labelledby="account-emails">
        <span className="m-field__label" id="account-emails">
          Email addresses
        </span>
        <EmailLines
          draft={draft}
          mode={editable ? 'self' : 'none'}
          onChange={change}
        />
        <Button
          variant="tinted"
          size="sm"
          icon="add"
          aria-haspopup="dialog"
          aria-label="Add an email address"
          className="m-people__addemail"
          disabled={!editable}
          title={editable ? undefined : READ_ONLY}
          onClick={onAdd}
        >
          Add an address
        </Button>
        <p className="m-field__help">{SELF_EMAIL_HINT}</p>
      </div>
      <dl className="m-kv">
        <dt>Role</dt>
        <dd>{ROLE_WORDS[account.role]}</dd>
      </dl>
      <Reveal open={failure != null} reach>
        <FormError ref={failed}>{failure}</FormError>
      </Reveal>
      <div className="m-form__actions">
        <Button
          variant="primary"
          type="submit"
          busy={busy}
          disabled={!editable || lines.length === 0}
          title={editable ? undefined : READ_ONLY}
        >
          Save
        </Button>
        {/* Its height eases, not its width, so a long line still wraps. */}
        <Resize className="m-account__count">
          <div className="m-swap" key={count}>
            <span className="m-t-subhead m-tertiary">{count}</span>
          </div>
        </Resize>
      </div>
    </form>
  )
}

/**
 * Profile: its skeleton, its form and a failed read cross-fade. A saved
 * account's form replaces the old one, so the sheet and the confirm, which
 * is still leaving then, are drawn outside the swap.
 */
function ProfileCard({ read }: { read: Resource<AccountInfo> }): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const account = read.data
  const [edit, setEdit] = useState<Edit>(() => editOf(account))
  const [adding, setAdding] = useState(false)
  const [confirming, setConfirming] = useState(false)
  /** What the confirm asks, kept while it leaves. */
  const [asked, setAsked] = useState<{ name: string; lines: string[] }>({
    name: '',
    lines: [],
  })
  const [busy, setBusy] = useState(false)
  // Read again unchanged, the account keeps the form and what was typed.
  const key = JSON.stringify(account)
  if (JSON.stringify(edit.of) !== key) setEdit(editOf(account))

  const save = async (id: number, original: PersonState): Promise<void> => {
    setBusy(true)
    setEdit((was) => ({ ...was, failure: undefined }))
    try {
      const { body } = changesOf(original, edit.draft)
      await client.put(personPath(id), asUnknown, { body })
      toast({ text: 'Your account is saved', icon: 'check_circle' })
      read.reload()
    } catch (reason) {
      setEdit((was) => ({ ...was, failure: (reason as Error).message }))
    } finally {
      setConfirming(false)
      setBusy(false)
    }
  }
  const unread = read.error != null && account == null
  return (
    <div>
      <Resize>
        <div className="m-swap" key={unread ? 'failed' : 'card'}>
          {unread ? (
            <Failed
              what="Your account"
              message={read.error!.message}
              retry={read.reload}
            />
          ) : (
            <section className="m-card" aria-labelledby="account-profile">
              <CardHeader id="account-profile" icon="person" title="Profile" />
              <div className="m-card__body">
                <Resize>
                  <div className="m-swap" key={key ?? 'loading'}>
                    {account == null ? (
                      <SkeletonText lines={5} label="Loading your account" />
                    ) : (
                      <ProfileForm
                        account={account}
                        edit={edit}
                        busy={busy}
                        onEdit={setEdit}
                        onAdd={() => setAdding(true)}
                        onSave={() => {
                          setAsked({
                            name: account.name,
                            lines: changesOf(stateOf(account), edit.draft)
                              .lines,
                          })
                          setConfirming(true)
                        }}
                      />
                    )}
                  </div>
                </Resize>
              </div>
            </section>
          )}
        </div>
      </Resize>
      {account != null && (
        <>
          <AddEmailSheet
            open={adding}
            draft={edit.draft}
            admin={false}
            onClose={() => setAdding(false)}
            onAdd={(draft) => setEdit((was) => ({ ...was, draft }))}
          />
          <Alert
            open={confirming}
            title={`Save changes to ${asked.name}?`}
            message={<ChangeLines lines={asked.lines} />}
            confirm="Save"
            busy={busy}
            onCancel={() => setConfirming(false)}
            onConfirm={() => void save(account.id, stateOf(account))}
          />
        </>
      )}
    </div>
  )
}

/** Appearance: Dark, Light or Match system, saved in this browser. */
function AppearanceCard(): JSX.Element {
  const [appearance, setAppearance] = useAppearance()
  return (
    <section className="m-card" aria-labelledby="account-look">
      <CardHeader id="account-look" icon="tune" title="Appearance" />
      <div className="m-card__body m-stack">
        <SliderTrack className="m-seg" role="group" aria-label="Appearance">
          {APPEARANCES.map((value) => (
            <button
              key={value}
              type="button"
              className="m-seg__opt"
              aria-pressed={appearance === value}
              onClick={() => setAppearance(value)}
            >
              {APPEARANCE_LABELS[value]}
            </button>
          ))}
        </SliderTrack>
        <p className="m-field__help">
          Dark is Mason’s default. Saved in this browser.
        </p>
      </div>
    </section>
  )
}

/** Sign-in: the password (where it changes here) and Sign out. */
function SignInCard({ read }: { read: Resource<AccountInfo> }): JSX.Element {
  const client = useApi()
  const toast = useToast()
  const profile = useProfile()
  const here = useHref('/account')
  const [setting, setSetting] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const account = read.data
  /** What the card says: loading, nothing when the read failed, or the password's state. */
  const said =
    account == null
      ? read.error == null
        ? 'loading'
        : 'nothing'
      : `${String(account.password)} ${String(account.passwordHere)}`
  /** The button that sets it, where it can be set here. */
  const password =
    account?.passwordHere !== true
      ? undefined
      : account.password
        ? 'Change password'
        : 'Set password'
  const signOut = (): void => {
    setLeaving(true)
    void leave(client, profile.signedOut)
  }
  return (
    <section className="m-card" aria-labelledby="account-signin">
      <CardHeader id="account-signin" icon="lock" title="Sign-in" />
      <div className="m-card__body m-stack m-account__signin">
        <Resize>
          <div className="m-swap" key={said}>
            {account == null ? (
              read.error == null && (
                <SkeletonText lines={1} label="Loading your sign-in" />
              )
            ) : (
              <>
                <span className="m-t-callout">
                  {account.password
                    ? 'Password set. Changing it ends your other sessions.'
                    : 'No password set.'}
                </span>
                {!account.passwordHere && (
                  <p className="m-field__help">
                    Change your password on the master.
                  </p>
                )}
              </>
            )}
          </div>
        </Resize>
        <KeyedGroup
          id={password == null ? 'signout' : `${password} signout`}
          className="m-row"
        >
          {password != null && (
            <Button
              variant="secondary"
              icon="key"
              aria-haspopup="dialog"
              data-action="password"
              disabled={account?.editable !== true}
              title={account?.editable === true ? undefined : READ_ONLY}
              onClick={() => setSetting(true)}
            >
              {password}
            </Button>
          )}
          <Button
            variant="secondary"
            icon="logout"
            data-action="signout"
            busy={leaving}
            onClick={signOut}
          >
            Sign out
          </Button>
        </KeyedGroup>
      </div>
      {account != null && (
        <PasswordSheet
          open={setting}
          title="Your password"
          intro="You sign in with it and your username or a confirmed email, on the host and the master. Your other sessions end, and you sign in again."
          path={personPath(account.id)}
          onClose={() => setSetting(false)}
          onSet={() => {
            setSetting(false)
            toast({ text: 'Your password is set', icon: 'key' })
            // Sessions end with a new password: a full load signs in again.
            client.leave(here)
          }}
        />
      )}
    </section>
  )
}

/** `/account`, on both nodes, for everyone signed in. */
export function AccountPage(): JSX.Element {
  const read = useResource(ACCOUNT_PATH, asAccountInfo)
  const profile = useProfile()
  const { session } = useShell()
  const popUps =
    profile.role === 'master' && session.permissions.includes(PUSH_PERMISSION)
  return (
    <Page
      crumbs={[{ label: 'Your account' }]}
      title="Your account"
      description={
        popUps
          ? 'Your name and email addresses, how you sign in, how Mason looks and what it tells you.'
          : 'Your name and email addresses, how you sign in, and how Mason looks.'
      }
    >
      <Reveal open={read.data?.editable === false}>
        <Banner tone="warning" title="Your account is read-only here" announce>
          {READ_ONLY}
        </Banner>
      </Reveal>
      <div className="m-grid-2 m-account">
        <ProfileCard read={read} />
        <div className="m-stack">
          <AppearanceCard />
          {popUps && <PopUpsCard />}
          <SignInCard read={read} />
        </div>
      </div>
    </Page>
  )
}
