import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { absoluteTime } from '../../../../shared/format.js'
import { recording, sent, text } from '../../../test/projects.js'
import {
  DAY,
  NOW,
  PEOPLE,
  accountFixture,
  never,
  openAccount,
  openPeople,
  peopleFixture,
  person,
} from '../../../test/people.js'
import { until } from '../../../test/render.js'
import { triggerResize } from '../../../test/setup.js'
import { PICTURE_ROWS } from '../../../ui/Grow.js'
import { COPY_NOW, inviteText } from './InviteSheet.js'
import { matches } from './People.js'

afterEach(() => cleanup())
beforeEach(() => {
  sent.clear()
  sessionStorage.clear()
})

const row = (id: number): HTMLElement =>
  document.querySelector<HTMLElement>(`tr[data-person="${id}"]`)!

const cells = (id: number): string[] =>
  [...row(id).querySelectorAll('td')].map(text)

const table = async (): Promise<HTMLElement> => await screen.findByRole('table')

const type = (field: HTMLElement, value: string): void => {
  fireEvent.change(field, { target: { value } })
}

/** Opens a row's edit block. */
const edit = async (name: string): Promise<HTMLElement> => {
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }))
  return await screen.findByRole('form', { name: `Editing ${name}` })
}

/** Adds an address through the sheet. */
const addEmail = async (email: string): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole('button', { name: 'Add an email address' }))
  const sheet = await screen.findByRole('dialog', {
    name: 'Add an email address',
  })
  type(within(sheet).getByLabelText('Email address'), email)
  fireEvent.click(within(sheet).getByRole('button', { name: 'Add' }))
  return sheet
}

/** Each cell's Reveal in a row. */
const revealsOf = (tr: Element): HTMLElement[] => [
  ...tr.querySelectorAll<HTMLElement>(':scope > td > .m-grow'),
]

/** Gives a row the time its close takes in a browser: jsdom loads no styles. */
const eases = (tr: Element): void => {
  for (const reveal of revealsOf(tr)) reveal.style.transitionDuration = '220ms'
}

/** Ends a row's close. */
const settles = (tr: Element): void => {
  for (const reveal of revealsOf(tr))
    fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
}

/** The people in the table, those leaving it included. */
const listed = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('tr[data-person]')].map(
    (tr) => `${tr.dataset.person}${tr.dataset.open == null ? ' closed' : ''}`,
  )

const linesOf = (alert: HTMLElement): string[] =>
  [...alert.querySelectorAll('.m-people__change')].map(text)

describe('People', () => {
  it('lists everyone with their addresses, role, invitation and password to an administrator', async () => {
    openPeople()
    await screen.findByRole('heading', { level: 1, name: 'People' })
    screen.getByText(
      'Who signs in, with which email addresses, and what their role lets them do.',
    )
    screen.getByRole('button', { name: 'Add a person' })
    await table()
    assert.deepEqual(
      [
        ...screen
          .getByRole('group', { name: 'Role' })
          .querySelectorAll('button'),
      ].map(text),
      ['Everyone 4', 'Admins 1', 'Managers 1', 'Developers 1', 'Testers 1'],
    )
    assert.deepEqual(cells(1).slice(0, 4), [
      'PPaul Puey',
      'paul',
      'paul@example.test',
      'Admin',
    ])
    const ada = cells(2)
    assert.equal(ada[1], '—')
    assert.equal(ada[2], 'ada@example.testada.l@example.testUnconfirmed')
    assert.equal(
      ada[4],
      `InvitedInvite againExpires ${absoluteTime(NOW + 5 * DAY, Date.now())}`,
    )
    assert.equal(ada[5], 'No passwordSet password')
    within(row(2)).getByRole('button', { name: 'Invite Ada Lovelace again' })
    within(row(2)).getByRole('button', { name: 'Set Ada Lovelace’s password' })
    within(row(3)).getByRole('button', { name: 'Invite Sam Rivera' })
    within(row(3)).getByRole('button', {
      name: 'Change Sam Rivera’s password',
    })
    within(row(3)).getByRole('button', { name: 'Remove Sam Rivera' })
    within(row(3)).getByRole('button', { name: 'Edit Sam Rivera' })
    // A disabled person can be edited or removed, not invited or given a password.
    assert.match(cells(4)[0]!, /Olive OldDisabled/)
    assert.equal(within(row(4)).queryByRole('button', { name: /Invite/ }), null)
    assert.equal(
      within(row(4)).queryByRole('button', { name: /password/ }),
      null,
    )
    within(row(4)).getByRole('button', { name: 'Remove Olive Old' })
  })

  it('shows a manager a read-only table, with Edit on their own row only', async () => {
    openPeople('manager')
    await table()
    assert.equal(screen.queryByRole('button', { name: 'Add a person' }), null)
    within(row(1)).getByRole('button', { name: 'Edit Paul Puey' })
    for (const id of [2, 3, 4])
      assert.equal(within(row(id)).queryAllByRole('button').length, 0)
    assert.equal(cells(2)[4]!.startsWith('Invited'), true)
    assert.equal(cells(3)[5], 'Password set')
  })

  it('shows a skeleton while loading, then the table', async () => {
    openPeople('admin', { [PEOPLE]: never })
    await screen.findByRole('status', { name: 'Loading people' })
    assert.equal(screen.queryByRole('table'), null)
  })

  it('says when nobody is there yet', async () => {
    openPeople('admin', { [PEOPLE]: [] })
    await screen.findByRole('heading', { name: 'Nobody yet.' })
  })

  it('offers Retry when the list cannot be read', async () => {
    const app = openPeople('admin', {
      [PEOPLE]: { status: 500, body: { error: 'Database busy' } },
    })
    await screen.findByRole('heading', { name: 'People could not be read' })
    screen.getByText('Database busy')
    app.node.set(PEOPLE, peopleFixture())
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await table()
  })

  it('narrows by role and by a search of names, usernames and addresses', async () => {
    openPeople()
    await table()
    const pills = screen.getByRole('group', { name: 'Role' })
    fireEvent.click(within(pills).getByRole('button', { name: /^Developers/ }))
    assert.deepEqual(
      [...document.querySelectorAll('tr[data-person]')].map((tr) =>
        tr.getAttribute('data-person'),
      ),
      ['2'],
    )
    fireEvent.click(within(pills).getByRole('button', { name: /^Everyone/ }))
    type(screen.getByRole('searchbox', { name: 'Find a person' }), 'SAM@')
    assert.deepEqual(
      [...document.querySelectorAll('tr[data-person]')].map((tr) =>
        tr.getAttribute('data-person'),
      ),
      ['3'],
    )
    type(screen.getByRole('searchbox', { name: 'Find a person' }), 'nobody')
    await screen.findByRole('heading', { name: 'Nothing matches.' })
    fireEvent.click(screen.getByRole('button', { name: 'Show everyone' }))
    await until(
      () => document.querySelectorAll('tr[data-person]').length === 4,
      'everyone',
    )
    assert.equal(
      (
        screen.getByRole('searchbox', {
          name: 'Find a person',
        }) as HTMLInputElement
      ).value,
      '',
    )
  })

  /** Gives a swapped-out picture the time its fade takes in a browser. */
  const fades = (): HTMLStyleElement => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    return style
  }
  const pictures = (): HTMLElement[] => [
    ...document.querySelectorAll<HTMLElement>(
      '.m-people__card > .m-resize > [data-ghost]',
    ),
  ]
  const group = (): HTMLElement =>
    document.querySelector<HTMLElement>(
      '.m-people__card > .m-resize > .m-swap:not([data-ghost])',
    )!
  /** The people in the list itself, not in a picture of it. */
  const drawn = (): string[] =>
    [...group().querySelectorAll<HTMLElement>('tr[data-person]')].map(
      (tr) => `${tr.dataset.person}${tr.dataset.open == null ? ' closed' : ''}`,
    )

  it('U17 changes the list as one for a role or a search: a picture of the old fades, no row moves, and the focus stays in the search', async () => {
    const style = fades()
    try {
      openPeople()
      await table()
      // The first draw is whole: nothing grows in.
      assert.deepEqual(listed(), ['1', '2', '3', '4'])
      act(() => triggerResize(group(), 400))
      assert.equal(pictures().length, 0)
      const body = (): HTMLElement => group().querySelector('tbody')!
      const pills = screen.getByRole('group', { name: 'Role' })
      const pick = (role: RegExp): void => {
        fireEvent.click(within(pills).getByRole('button', { name: role }))
      }
      const search = screen.getByRole('searchbox', { name: 'Find a person' })
      const ada = row(2)
      for (const id of [1, 2, 3, 4]) eases(row(id))
      pick(/^Developers/)
      assert.deepEqual(drawn(), ['2'])
      assert.equal(row(2), ada, 'the row that stays is the same')
      assert(body().hasAttribute('data-whole'))
      const [picture] = pictures()
      assert.equal(picture!.querySelectorAll('tr[data-person]').length, 4)
      assert(picture!.inert)
      fireEvent.animationEnd(picture!)
      assert.equal(pictures().length, 0)
      pick(/^Everyone/)
      // Back at once, open.
      assert.deepEqual(drawn(), ['1', '2', '3', '4'])
      for (const ghost of pictures()) fireEvent.animationEnd(ghost)

      search.focus()
      type(search, 'a')
      // Everybody has an a, but for Olive Old.
      assert.deepEqual(drawn(), ['1', '2', '3'])
      assert.equal(pictures().length, 1)
      fireEvent.animationEnd(pictures()[0]!)
      // A key that takes nobody away changes nothing.
      const redrawn = group().dataset.redrawn
      type(search, 'a ')
      assert.equal(pictures().length, 0)
      assert.equal(group().dataset.redrawn, redrawn)
      type(search, 'nobody')
      await screen.findByRole('heading', { name: 'Nothing matches.' })
      assert.equal(pictures().length, 1)
      type(search, '')
      assert.deepEqual(drawn(), ['1', '2', '3', '4'])
      assert.equal(document.activeElement, search)
    } finally {
      style.remove()
    }
  })

  it('U17 pictures a long list by its first rows, and draws no row again that a key leaves as it is', async () => {
    const style = fades()
    try {
      openPeople('admin', {
        [PEOPLE]: [
          ...peopleFixture(),
          ...Array.from({ length: 56 }, (_, n) =>
            person(n + 5, `Tester ${n + 5}`),
          ),
        ],
      })
      await table()
      act(() => triggerResize(group(), 4000))
      /** What React last drew an element with: another object each time it draws it. */
      const drawnWith = (id: number): unknown => {
        const tr = row(id)
        const key = Object.keys(tr).find((name) =>
          name.startsWith('__reactProps$'),
        )!
        return (tr as unknown as Record<string, unknown>)[key]
      }
      const search = screen.getByRole('searchbox', { name: 'Find a person' })
      const before = [1, 5, 60].map(drawnWith)
      assert(before.every((props) => props != null))
      type(search, 't')
      type(search, 'te')
      const [one, five, last] = [1, 5, 60].map(drawnWith)
      assert.equal(one, before[0])
      assert.equal(five, before[1])
      assert.equal(last, before[2])
      type(search, 'tester 1')
      assert.equal(row(12), group().querySelector('tr[data-person="12"]'))
      assert(pictures().length > 0)
      for (const picture of pictures())
        assert.equal(
          picture.querySelectorAll('tbody > tr').length,
          PICTURE_ROWS,
        )
      type(search, '')

      // The edit block: the others are drawn once as it opens, for their
      // buttons, and not for the block's frame or a key typed in it.
      const form = await edit('Sam Rivera')
      const waiting = [1, 5, 60].map(drawnWith)
      type(within(form).getByLabelText('Full name'), 'Sam Renamed')
      type(within(form).getByLabelText('Full name'), 'Sam Renamed again')
      assert([1, 5, 60].every((id, n) => drawnWith(id) === waiting[n]))
    } finally {
      style.remove()
    }
  })

  it('U17 collapses the row of a person removed and grows in the row of one added', async () => {
    const app = openPeople('admin', {
      [`DELETE ${PEOPLE}/3`]: { status: 200, body: null },
    })
    await table()
    eases(row(3))
    const [paul, ada, , olive] = peopleFixture()
    app.node.set(PEOPLE, [paul!, ada!, olive!, person(5, 'Nia Newcomer')])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sam Rivera' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', { name: 'Remove Sam Rivera?' }),
      ).getByRole('button', { name: 'Remove' }),
    )
    await until(() => listed().join() === '1,2,3 closed,4,5', 'both under way')
    settles(row(3))
    await until(() => listed().join() === '1,2,4,5', 'the row gone')
  })

  it('matches a person by name, username or address, ignoring case', () => {
    const sam = peopleFixture()[2]!
    assert.equal(matches(sam, ''), true)
    assert.equal(matches(sam, ' rivera '), true)
    assert.equal(matches(sam, 'SAM'), true)
    assert.equal(matches(sam, 'example.test'), true)
    assert.equal(matches(sam, 'ada'), false)
    assert.equal(matches(person(9, 'No Name'), 'name'), true)
  })
})

describe('People’s edit block', () => {
  /** Each editor of a person's addresses, opened: Paul's own, one confirmed and one not. */
  const EDITORS = {
    People: async (): Promise<HTMLElement> => {
      const [paul, ...rest] = peopleFixture()
      openPeople('admin', {
        [PEOPLE]: [{ ...paul!, emails: accountFixture().emails }, ...rest],
      })
      return await edit('Paul Puey')
    },
    'Your account': async (): Promise<HTMLElement> => {
      openAccount()
      return (await screen.findByLabelText('Full name')).closest('form')!
    },
  }
  for (const [name, open] of Object.entries(EDITORS))
    it(`U17 grows an added address in and collapses one taken away, on ${name}`, async () => {
      const form = await open()
      const line = (email: string): HTMLElement | null =>
        form.querySelector(`li[data-email="${email}"]`)
      const reveal = (email: string): HTMLElement =>
        line(email)!.querySelector('.m-grow')!
      const press = (label: string): void => {
        const pressed = within(form).getByRole('button', { name: label })
        pressed.focus()
        fireEvent.click(pressed)
      }
      const NEW = 'new@example.test'
      await addEmail(NEW)
      // Mounted closed, open from the next frame.
      assert.equal(reveal(NEW).dataset.open, undefined)
      await until(() => reveal(NEW).dataset.open != null, 'it opens')
      // The row is laid out inside its Reveal, whose li holds nothing else.
      assert.equal(line(NEW)!.childElementCount, 1)
      assert(reveal(NEW).querySelector('.m-people__line > .m-resize') != null)
      reveal(NEW).style.transitionDuration = '220ms'
      press(`Remove ${NEW}`)
      assert.equal(reveal(NEW).dataset.leaving, '')
      within(line(NEW)!).getByText(NEW)
      fireEvent.transitionEnd(reveal(NEW), {
        propertyName: 'grid-template-rows',
      })
      await until(() => line(NEW) == null, 'it is gone')

      // × and Undo are one group's control: the focus stays on it.
      const SAVED = 'paul@other.example.test'
      const group = (): Element =>
        line(SAVED)!.querySelector('.m-people__line > .m-resize > .m-row')!
      const before = group()
      press(`Remove ${SAVED}`)
      assert.notEqual(group(), before)
      within(line(SAVED)!).getByText('removed on Save')
      assert.equal(
        document.activeElement,
        within(form).getByRole('button', { name: `Keep ${SAVED}` }),
      )
      press(`Keep ${SAVED}`)
      assert.equal(
        document.activeElement,
        within(form).getByRole('button', { name: `Remove ${SAVED}` }),
      )
      if (name === 'People') {
        press(`Confirm ${SAVED}`)
        within(line(SAVED)!).getByText('Confirmed on Save')
        assert.equal(
          document.activeElement,
          within(form).getByRole('button', { name: `Confirm ${SAVED}` }),
        )
      }
    })

  it('U17 swaps the last line and “No email addresses.” in one box', async () => {
    openAccount({ emails: [] })
    const form = (await screen.findByLabelText('Full name')).closest('form')!
    const none = within(form).getByText('No email addresses.')
    const box = none.closest<HTMLElement>('.m-field > .m-resize')!
    const shown = (): Element[] => [
      ...box.querySelectorAll(':scope > .m-swap:not([data-ghost])'),
    ]
    const empty = shown()[0]
    await addEmail('first@example.test')
    const first = await within(form).findByText('first@example.test')
    // One box follows both, and the first line is whole in it at once: a line
    // growing in there too would move what is below twice.
    assert.equal(shown().length, 1)
    assert.notEqual(shown()[0], empty)
    assert(shown()[0]!.contains(first))
    assert.equal(first.closest<HTMLElement>('.m-grow')!.dataset.open, '')
    assert.equal(
      form.querySelector('.m-field > .m-grow .m-people__emails'),
      null,
    )
    fireEvent.click(
      await within(form).findByRole('button', {
        name: 'Remove first@example.test',
      }),
    )
    const again = await within(form).findByText('No email addresses.')
    assert.equal(shown().length, 1)
    assert(shown()[0]!.contains(again))
    await until(() => form.querySelector('li[data-email]') == null, 'gone')
  })

  it('lets an administrator change everything, listing each change before saving', async () => {
    const app = openPeople('admin', {
      [`PUT ${PEOPLE}/2`]: recording(`PUT ${PEOPLE}/2`, 200, {}),
    })
    const block = await edit('Ada Lovelace')
    // Other rows wait while one is edited.
    assert.equal(
      (
        within(row(3)).getByRole('button', {
          name: 'Edit Sam Rivera',
        }) as HTMLButtonElement
      ).disabled,
      true,
    )
    const unchanged = within(block).getByText('Nothing changed yet')
    assert(!unchanged.classList.contains('m-people__nochange--out'))
    const save = within(block).getByRole('button', { name: 'Save changes' })
    assert.equal((save as HTMLButtonElement).disabled, true)
    type(within(block).getByLabelText('Full name'), 'Ada L.')
    // It fades in its place: the buttons beside it do not move.
    assert(unchanged.classList.contains('m-people__nochange--out'))
    type(within(block).getByLabelText(/^Username/), 'ada')
    fireEvent.change(within(block).getByLabelText('Role'), {
      target: { value: 'manager' },
    })
    // Confirm, then remove one address; Undo brings one back.
    fireEvent.click(
      within(block).getByRole('button', { name: 'Confirm ada.l@example.test' }),
    )
    within(block).getByText('Confirmed on Save')
    fireEvent.click(
      within(block).getByRole('button', { name: 'Remove ada@example.test' }),
    )
    const removed = block.querySelector('li[data-email="ada@example.test"]')!
    assert.ok(removed.classList.contains('m-people__email--removed'))
    within(removed as HTMLElement).getByText('removed on Save')
    fireEvent.click(
      within(block).getByRole('button', { name: 'Keep ada@example.test' }),
    )
    assert.ok(!removed.classList.contains('m-people__email--removed'))
    fireEvent.click(
      within(block).getByRole('button', { name: 'Remove ada@example.test' }),
    )
    await addEmail('Ada@New.example.test')
    const added = block.querySelector('li[data-email="ada@new.example.test"]')!
    assert.ok(added.classList.contains('m-people__email--added'))
    await within(added as HTMLElement).findByText('added on Save')
    // An administrator's address is confirmed: no tag.
    assert.equal(within(added as HTMLElement).queryByText('Unconfirmed'), null)

    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alertdialog', {
      name: 'Save changes to Ada Lovelace?',
    })
    assert.deepEqual(linesOf(alert), [
      'Name: Ada Lovelace → Ada L.',
      'Username: — → ada',
      'Role: developer → manager',
      'Email added: ada@new.example.test',
      'Email removed: ada@example.test',
      'Email confirmed: ada.l@example.test',
    ])
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('alertdialog') == null, 'cancelled')
    assert.ok(!app.node.requests.includes(`PUT ${PEOPLE}/2`))
    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: 'Save changes to Ada Lovelace?',
        }),
      ).getByRole('button', { name: 'Save' }),
    )
    await screen.findByText('Ada L. saved')
    assert.deepEqual(sent.get(`PUT ${PEOPLE}/2`), {
      name: 'Ada L.',
      username: 'ada',
      role: 'manager',
      emails: ['ada.l@example.test', 'ada@new.example.test'],
      confirmEmails: ['ada.l@example.test'],
    })
    await until(
      () =>
        screen.queryByRole('form', { name: 'Editing Ada Lovelace' }) == null,
      'the row back',
    )
    assert.equal(
      app.node.requests.filter((request) => request === `GET ${PEOPLE}`).length,
      2,
    )
  })

  it('clears a username, drops a new address with ×, and re-adds a removed one', async () => {
    openPeople('admin', {
      [`PUT ${PEOPLE}/3`]: recording(`PUT ${PEOPLE}/3`, 200, {}),
    })
    const block = await edit('Sam Rivera')
    type(within(block).getByLabelText(/^Username/), '')
    await addEmail('extra@example.test')
    fireEvent.click(
      await within(block).findByRole('button', {
        name: 'Remove extra@example.test',
      }),
    )
    await until(
      () => block.querySelector('li[data-email="extra@example.test"]') == null,
      'the new address gone',
    )
    fireEvent.click(
      within(block).getByRole('button', { name: 'Remove sam@example.test' }),
    )
    await addEmail('sam@example.test')
    assert.ok(
      !block
        .querySelector('li[data-email="sam@example.test"]')!
        .classList.contains('m-people__email--removed'),
    )
    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alertdialog', {
      name: 'Save changes to Sam Rivera?',
    })
    assert.deepEqual(linesOf(alert), ['Username: sam → —'])
    fireEvent.click(within(alert).getByRole('button', { name: 'Save' }))
    await screen.findByText('Sam Rivera saved')
    assert.deepEqual(sent.get(`PUT ${PEOPLE}/3`), { username: null })
  })

  it('refuses an address that is not one or is already theirs, in the sheet', async () => {
    openPeople()
    const block = await edit('Ada Lovelace')
    const sheet = await addEmail('')
    within(sheet).getByText('Enter an email address')
    type(within(sheet).getByLabelText('Email address'), 'ADA@example.test')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add' }))
    within(sheet).getByText('They already have that address')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    const discard = await screen.findByRole('alertdialog', {
      name: 'Discard your changes?',
    })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    assert.equal(block.querySelectorAll('li[data-email]').length, 2)
  })

  it('checks the name and username before asking', async () => {
    openPeople()
    const block = await edit('Sam Rivera')
    type(within(block).getByLabelText('Full name'), '  ')
    type(within(block).getByLabelText(/^Username/), '-bad name')
    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    within(block).getByText('Enter their name')
    within(block).getByText(
      'A username is 1–64 letters, digits, dots, dashes or underscores',
    )
    assert.equal(screen.queryByRole('alertdialog'), null)
  })

  it('keeps the changes and says why when the save is refused', async () => {
    openPeople('admin', {
      [`PUT ${PEOPLE}/3`]: {
        status: 409,
        body: { error: 'That username is taken' },
      },
    })
    const block = await edit('Sam Rivera')
    type(within(block).getByLabelText(/^Username/), 'ada')
    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: 'Save changes to Sam Rivera?',
        }),
      ).getByRole('button', { name: 'Save' }),
    )
    const error = await within(block).findByText('That username is taken')
    assert(error.closest('form > .m-grow[data-open]') != null, 'in a Reveal')
    await until(
      () => document.activeElement === error.closest('p'),
      'focus on the error',
    )
    assert(error.closest('.m-grow--reach[data-open]') != null)
    assert.equal(
      (within(block).getByLabelText(/^Username/) as HTMLInputElement).value,
      'ada',
    )
    assert.equal(screen.queryByRole('alertdialog'), null)
  })

  it('cancels with Escape or Cancel, keeping nothing', async () => {
    openPeople()
    let block = await edit('Sam Rivera')
    type(within(block).getByLabelText('Full name'), 'Changed')
    fireEvent.keyDown(within(block).getByLabelText('Full name'), {
      key: 'Escape',
    })
    await until(() => row(3).dataset.open != null, 'the row back')
    assert.equal(screen.queryByRole('form'), null)
    assert.equal(cells(3)[0], 'SSam Rivera')
    block = await edit('Sam Rivera')
    fireEvent.keyDown(block, { key: 'Enter' })
    fireEvent.click(within(block).getByRole('button', { name: 'Cancel' }))
    await until(() => row(3).dataset.open != null, 'the row back again')
    assert.equal(screen.queryByRole('form'), null)
  })

  it('U17 grows the edit block in as the row closes, with the focus in its first field, and back', async () => {
    openPeople()
    await table()
    const grow = (tr: Element): HTMLElement =>
      tr.querySelector<HTMLElement>(':scope > td > .m-grow')!
    const block = (): Element | null => row(3).nextElementSibling
    for (const reveal of row(3).querySelectorAll<HTMLElement>('td > .m-grow'))
      reveal.style.transitionDuration = '220ms'
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sam Rivera' }))
    // Mounted closed under the open row; they change places a frame later.
    assert(block()!.matches('.m-people__editrow:not([data-open])'))
    assert.equal(row(3).dataset.open, '')
    const form = await screen.findByRole('form', {
      name: 'Editing Sam Rivera',
    })
    assert.equal(block()!.getAttribute('aria-selected'), 'true')
    assert(block()!.hasAttribute('data-open'))
    assert.equal(row(3).dataset.open, undefined)
    assert.equal(
      document.activeElement,
      within(form).getByLabelText('Full name'),
    )
    // The closed row holds its columns' widths, out of reach.
    assert.equal(cells(3)[0], 'SSam Rivera')
    assert.equal(
      screen.queryByRole('button', { name: 'Edit Sam Rivera' }),
      null,
    )

    grow(block()!).style.transitionDuration = '220ms'
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    assert.equal(row(3).dataset.open, '')
    assert(!block()!.hasAttribute('data-open'))
    assert(block()!.contains(form), 'it stays while it closes')
    fireEvent.transitionEnd(grow(block()!), {
      propertyName: 'grid-template-rows',
    })
    await until(() => !form.isConnected, 'the block gone')
    assert.equal(block(), row(4))
  })

  it('U17 takes no input in a cancelled block while it closes', async () => {
    openPeople()
    const form = await edit('Sam Rivera')
    const block = form.closest('tr')!
    const field = within(form).getByLabelText('Full name')
    /** Enter in the field, which a browser gives to nothing inert. */
    const enter = (): void => {
      if (field.closest('[inert]') == null) fireEvent.submit(form)
    }
    type(field, 'Dropped')
    eases(block)
    fireEvent.keyDown(field, { key: 'Escape' })
    assert(field.isConnected, 'it stays while it closes')
    enter()
    assert.equal(screen.queryByRole('alertdialog'), null)
    assert.equal(block.dataset.open, undefined)
    settles(block)
    await until(() => !form.isConnected, 'the block gone')
    // The same press in a block that is open asks.
    const again = await edit('Sam Rivera')
    type(within(again).getByLabelText('Full name'), 'Sam Renamed')
    fireEvent.submit(again)
    await screen.findByRole('alertdialog', {
      name: 'Save changes to Sam Rivera?',
    })
  })

  it('U17 takes the edit block away with its person as a search changes the list, keeps the edit, and leaves the focus in the search as it comes back', async () => {
    openPeople()
    const form = await edit('Sam Rivera')
    type(within(form).getByLabelText('Full name'), 'Sam Renamed')
    const search = screen.getByRole('searchbox', { name: 'Find a person' })
    search.focus()
    type(search, 'sam')
    // Still in the list, the block is the same one.
    assert.equal(screen.getByRole('form'), form)
    type(search, 'ada')
    assert.equal(form.isConnected, false)
    assert.equal(row(3), null)
    type(search, '')
    const back = screen.getByRole('form', { name: 'Editing Sam Rivera' })
    assert.equal(
      (within(back).getByLabelText('Full name') as HTMLInputElement).value,
      'Sam Renamed',
    )
    assert(back.closest('tr')!.hasAttribute('data-open'))
    assert.equal(row(3).dataset.open, undefined)
    assert.equal(document.activeElement, search)
    // The next edit starts in its first field again.
    fireEvent.click(within(back).getByRole('button', { name: 'Cancel' }))
    await until(() => !back.isConnected, 'the block gone')
    const next = await edit('Ada Lovelace')
    assert.equal(
      document.activeElement,
      within(next).getByLabelText('Full name'),
    )
  })

  it('lets a person change only their own name and addresses, which wait for an administrator', async () => {
    openPeople('developer', {
      [`PUT ${PEOPLE}/1`]: recording(`PUT ${PEOPLE}/1`, 200, {}),
    })
    // A developer reaches People only by its 403; a manager reads it.
    await screen.findByRole('heading', { level: 1 })
    cleanup()
    openPeople('manager', {
      [`PUT ${PEOPLE}/1`]: recording(`PUT ${PEOPLE}/1`, 200, {}),
    })
    const block = await edit('Paul Puey')
    assert.equal(within(block).queryByLabelText(/^Username/), null)
    assert.equal(within(block).queryByLabelText('Role'), null)
    within(block).getByText(
      'An address you add signs you in once an administrator confirms it.',
    )
    await addEmail('me@example.test')
    const added = block.querySelector('li[data-email="me@example.test"]')!
    await within(added as HTMLElement).findByText('Unconfirmed')
    assert.equal(
      within(added as HTMLElement).queryByRole('button', { name: /Confirm/ }),
      null,
    )
    fireEvent.click(within(block).getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alertdialog', {
      name: 'Save changes to Paul Puey?',
    })
    assert.deepEqual(linesOf(alert), ['Email added: me@example.test'])
    fireEvent.click(within(alert).getByRole('button', { name: 'Save' }))
    await screen.findByText('Paul Puey saved')
    assert.deepEqual(sent.get(`PUT ${PEOPLE}/1`), {
      emails: ['paul@example.test', 'me@example.test'],
    })
  })
})

describe('People’s overlays', () => {
  it('removes a person only after the confirm says what goes', async () => {
    const app = openPeople('admin', {
      [`DELETE ${PEOPLE}/3`]: { status: 200, body: null },
      [`DELETE ${PEOPLE}/1`]: {
        status: 409,
        body: { error: 'Mason needs one enabled administrator' },
      },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove Sam Rivera' }),
    )
    const alert = await screen.findByRole('alertdialog', {
      name: 'Remove Sam Rivera?',
    })
    assert.deepEqual(linesOf(alert), [
      'Their email addresses, password, group memberships and invitation link go.',
      'Every API key they created is revoked.',
      'The account is disabled and kept for the audit history.',
    ])
    assert.ok(
      within(alert)
        .getByRole('button', { name: 'Remove' })
        .classList.contains('m-btn--danger-filled'),
    )
    fireEvent.click(within(alert).getByRole('button', { name: 'Cancel' }))
    await until(() => screen.queryByRole('alertdialog') == null, 'kept')
    assert.ok(!app.node.requests.includes(`DELETE ${PEOPLE}/3`))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sam Rivera' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', { name: 'Remove Sam Rivera?' }),
      ).getByRole('button', { name: 'Remove' }),
    )
    await screen.findByText('Sam Rivera removed')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Paul Puey' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', { name: 'Remove Paul Puey?' }),
      ).getByRole('button', { name: 'Remove' }),
    )
    const error = await screen.findByText(
      'Mason needs one enabled administrator',
    )
    assert.equal(error.closest('tr')!.previousElementSibling, row(1))
    // Editing the row clears its error.
    await edit('Paul Puey')
    assert.equal(
      screen.queryByText('Mason needs one enabled administrator'),
      null,
    )
  })

  it('makes an invitation link and shows it once, to copy', async () => {
    openPeople('admin', {
      [`POST ${PEOPLE}/3/invitation`]: recording(
        `POST ${PEOPLE}/3/invitation`,
        201,
        {
          url: 'https://mason.example.test/auth/invite#token',
          expiresAt: NOW + 7 * DAY,
        },
      ),
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Invite Sam Rivera' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Invite Sam Rivera',
    })
    within(sheet).getByText(
      'A link, valid for a week, where Sam Rivera chooses a password. Mason sends no email: copy the link to them.',
    )
    assert.equal(
      within(sheet).queryByRole('button', { name: 'Revoke invitation' }),
      null,
    )
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Make the link' }),
    )
    await within(sheet).findByText(COPY_NOW)
    assert.equal(
      text(sheet.querySelector('.m-copy code')),
      'https://mason.example.test/auth/invite#token',
    )
    assert.deepEqual(sent.get(`POST ${PEOPLE}/3/invitation`), { days: 7 })
    await screen.findByText('Invitation link for Sam Rivera made')
    within(sheet).getByRole('button', { name: 'Revoke invitation' })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }))
    await until(() => screen.queryByRole('dialog') == null, 'closed')
  })

  it('invites again, revokes, and says why either is refused', async () => {
    const app = openPeople('admin', {
      [`POST ${PEOPLE}/2/invitation`]: {
        status: 409,
        body: { error: 'A disabled person cannot be invited' },
      },
      [`DELETE ${PEOPLE}/2/invitation`]: {
        status: 500,
        body: { error: 'Busy' },
      },
    })
    fireEvent.click(
      await screen.findByRole('button', { name: 'Invite Ada Lovelace again' }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Invite Ada Lovelace',
    })
    within(sheet).getByText(/The earlier link stops working\./)
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Make the link' }),
    )
    await within(sheet).findByText('A disabled person cannot be invited')
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Revoke invitation' }),
    )
    await within(sheet).findByText('Busy')
    app.node.set(`DELETE ${PEOPLE}/2/invitation`, { status: 200, body: null })
    fireEvent.click(
      within(sheet).getByRole('button', { name: 'Revoke invitation' }),
    )
    await screen.findByText('Ada Lovelace’s invitation revoked')
    await until(() => screen.queryByRole('dialog') == null, 'closed')
    fireEvent.click(screen.getByRole('button', { name: 'Invite Sam Rivera' }))
    fireEvent.click(
      within(
        await screen.findByRole('dialog', { name: 'Invite Sam Rivera' }),
      ).getByRole('button', { name: 'Cancel' }),
    )
    await until(() => screen.queryByRole('dialog') == null, 'cancelled')
  })

  it('words the invitation for someone with or without a username', () => {
    assert.equal(
      inviteText(person(5, 'Neo')),
      'A link, valid for a week, where Neo chooses a password (and a username if they have no confirmed email). Mason sends no email: copy the link to them.',
    )
  })

  it('sets a password from its client hash, after checking it in the browser', async () => {
    const app = openPeople('admin', {
      [`PUT ${PEOPLE}/2`]: recording(`PUT ${PEOPLE}/2`, 200, {}),
    })
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Set Ada Lovelace’s password',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Set Ada Lovelace’s password',
    })
    within(sheet).getByText(
      'Ada Lovelace signs in with it and their username or a confirmed email, on the host and the master. Their sessions end.',
    )
    within(sheet).getByText(
      'At least 8 characters with uppercase, lowercase and a number, or 17 characters or more. The browser hashes it; Mason never sees it.',
    )
    type(within(sheet).getByLabelText('Password'), 'short')
    type(within(sheet).getByLabelText('Confirm the password'), 'other')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set password' }))
    within(sheet).getByText(/Use at least 8 characters/)
    within(sheet).getByText('The passwords do not match.')
    type(within(sheet).getByLabelText('Password'), 'Correct horse 1')
    type(
      within(sheet).getByLabelText('Confirm the password'),
      'Correct horse 1',
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set password' }))
    await screen.findByText('Ada Lovelace’s password is set')
    assert.deepEqual(app.hasher.calls, ['new Correct horse 1'])
    const body = sent.get(`PUT ${PEOPLE}/2`) as {
      password: { clientHash: string; clientParameters: { memoryKiB: number } }
    }
    assert.equal(body.password.clientHash, 'new:Correct horse 1')
    assert.equal(body.password.clientParameters.memoryKiB, 32768)
    assert.deepEqual(Object.keys(body), ['password'])
  })

  it('keeps the password sheet open with the reason when hashing or saving fails', async () => {
    const app = openPeople('admin', {
      [`PUT ${PEOPLE}/3`]: { status: 400, body: { error: 'Weak parameters' } },
    })
    app.hasher.fail = 'This browser could not prepare the password'
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Change Sam Rivera’s password',
      }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Change Sam Rivera’s password',
    })
    type(within(sheet).getByLabelText('Password'), 'Correct horse 1')
    type(
      within(sheet).getByLabelText('Confirm the password'),
      'Correct horse 1',
    )
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set password' }))
    const refused = await within(sheet).findByText(
      'This browser could not prepare the password',
    )
    assert(refused.closest('form > .m-grow--reach[data-open]') != null)
    await until(
      () => document.activeElement === refused.closest('p'),
      'focus on the reason',
    )
    assert.equal(within(sheet).queryByText(/Preparing the password/), null)
    delete app.hasher.fail
    fireEvent.click(within(sheet).getByRole('button', { name: 'Set password' }))
    await within(sheet).findByText('Weak parameters')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
    fireEvent.click(
      within(
        await screen.findByRole('alertdialog', {
          name: 'Discard your changes?',
        }),
      ).getByRole('button', { name: 'Discard' }),
    )
    await until(() => screen.queryByRole('dialog') == null, 'closed')
  })
})
