import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { useState, type JSX } from 'react'
import { popoverCalls, resizeObservers, triggerResize } from '../test/setup.js'
import {
  COMBO_LIMIT,
  COMBO_PAGE,
  ComboInput,
  comboGroups,
  type ComboInputProps,
  type ComboOption,
} from './ComboInput.js'
import { COPIED_MS, CopyField } from './CopyField.js'
import {
  CheckboxInput,
  SelectInput,
  StepperInput,
  TextAreaInput,
  TextInput,
} from './Field.js'
import {
  draftKey,
  FormDisclosure,
  FormSection,
  LargeSheet,
  useDraft,
} from './LargeSheet.js'
import { ToggleGroup } from './ToggleGroup.js'

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
})

/** The clipboard the field writes to: what it was given, or a refusal. */
function clipboard(refuse = false): { written: string[]; restore: () => void } {
  const written: string[] = []
  const had = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (refuse) throw new Error('denied')
        written.push(text)
      },
    },
  })
  return {
    written,
    restore: (): void => {
      if (had == null) delete (navigator as { clipboard?: unknown }).clipboard
      else Object.defineProperty(navigator, 'clipboard', had)
    },
  }
}

describe('The copy field', () => {
  it('copies its value and says Copied, then Copy again', async () => {
    const board = clipboard()
    try {
      render(<CopyField value="mason1:abc" label="Key" block />)
      assert.equal(
        document.querySelector('.m-copy--block code')!.textContent,
        'mason1:abc',
      )
      assert.equal(document.querySelector('.m-copy__label')!.textContent, 'Key')
      const button = screen.getByRole('button', { name: 'Copy' })
      await act(async () => button.click())
      assert.deepEqual(board.written, ['mason1:abc'])
      assert.equal(button.textContent?.includes('Copied'), true)
      await act(
        async () =>
          await new Promise((resolve) => setTimeout(resolve, COPIED_MS + 50)),
      )
      assert.equal(button.textContent?.includes('Copy'), true)
      assert.equal(button.textContent?.includes('Copied'), false)
    } finally {
      board.restore()
    }
  })

  it('selects the value to copy by hand where the clipboard is refused, and names its button', async () => {
    const board = clipboard(true)
    try {
      render(
        <CopyField
          value="https://h/auth/callback/g"
          name="the host's callback URL"
        />,
      )
      const button = screen.getByRole('button', {
        name: "Copy: the host's callback URL",
      })
      await act(async () => button.click())
      assert.equal(button.textContent?.includes('Select and copy'), true)
      assert.equal(
        window.getSelection()?.toString(),
        'https://h/auth/callback/g',
      )
    } finally {
      board.restore()
    }
  })
})

describe('The form fields', () => {
  it('grows a text field’s error row in under it through a Reveal, and out again', () => {
    const draw = (error?: string): JSX.Element => (
      <TextInput
        label="Branch"
        value=""
        onChange={() => undefined}
        id="branch"
        {...(error == null ? {} : { error })}
      />
    )
    const { rerender } = render(draw())
    assert.equal(document.querySelector('.m-field__error'), null)
    rerender(draw('Enter a branch.'))
    const row = screen.getByRole('alert')
    assert.equal(row.id, 'branch-error')
    assert.equal(row.classList.contains('m-field__error'), true)
    assert.equal(row.textContent?.includes('Enter a branch.'), true)
    const grow = row.closest('.m-grow')!
    assert.equal(grow.hasAttribute('data-open'), true)
    assert.equal(grow.parentElement?.classList.contains('m-field'), true)
    const input = screen.getByRole('textbox', { name: 'Branch' })
    assert.equal(input.getAttribute('aria-describedby'), 'branch-error')
    assert.equal(input.getAttribute('aria-invalid'), 'true')
    rerender(draw())
    assert.equal(document.querySelector('.m-field__error'), null)
    assert.equal(input.getAttribute('aria-describedby'), null)
  })

  it('draws a select with its options, help and error, and reports the choice', () => {
    const chosen: string[] = []
    render(
      <SelectInput
        label="Region"
        value="sfo3"
        options={['nyc3', { value: 'sfo3', label: 'San Francisco 3 (sfo3)' }]}
        onChange={(value) => chosen.push(value)}
        help="Where it runs."
        error="Choose a region"
        mono
        optional
      />,
    )
    const select = screen.getByRole('combobox', { name: /Region/ })
    assert.equal((select as HTMLSelectElement).value, 'sfo3')
    assert.equal(select.getAttribute('aria-invalid'), 'true')
    assert.match(select.className, /m-input--mono/)
    fireEvent.change(select, { target: { value: 'nyc3' } })
    assert.deepEqual(chosen, ['nyc3'])
    assert.equal(
      screen.getByRole('alert').textContent?.includes('Choose a region'),
      true,
    )
  })

  it('draws a text area and a checkbox with help', () => {
    const typed: string[] = []
    const checked: boolean[] = []
    render(
      <>
        <TextAreaInput
          label="Private key"
          value=""
          mono
          rows={4}
          onChange={(value) => typed.push(value)}
        />
        <CheckboxInput
          label="Enabled"
          checked={false}
          help="A disabled method is kept but not offered."
          onChange={(value) => checked.push(value)}
        />
      </>,
    )
    const area = screen.getByRole('textbox', { name: 'Private key' })
    assert.match(area.className, /m-textarea--mono/)
    fireEvent.change(area, { target: { value: '-----BEGIN' } })
    assert.deepEqual(typed, ['-----BEGIN'])
    const box = screen.getByRole('checkbox', { name: 'Enabled' })
    assert.equal(
      document.getElementById(box.getAttribute('aria-describedby')!)!
        .textContent,
      'A disabled method is kept but not offered.',
    )
    fireEvent.click(box)
    assert.deepEqual(checked, [true])
  })

  it('U7.15 steps by its step, and rounds a typed number to a multiple of it within its range', () => {
    function Storage(): JSX.Element {
      const [gb, setGb] = useState(20)
      return (
        <StepperInput
          label="Storage (GB)"
          unit="GB"
          min={20}
          max={60}
          step={10}
          value={gb}
          onChange={setGb}
        />
      )
    }
    render(<Storage />)
    const fewer = screen.getByRole('button', { name: 'Fewer GB' })
    const more = screen.getByRole('button', { name: 'More GB' })
    const input = screen.getByRole('textbox', { name: 'Storage (GB)' })
    assert.equal((fewer as HTMLButtonElement).disabled, true)
    fireEvent.click(more)
    assert.equal((input as HTMLInputElement).value, '30')
    fireEvent.change(input, { target: { value: '44' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '40')
    fireEvent.change(input, { target: { value: '45' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '50')
    fireEvent.change(input, { target: { value: '7' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '20')
    fireEvent.change(input, { target: { value: '500' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '60')
    assert.equal((more as HTMLButtonElement).disabled, true)
    fireEvent.click(fewer)
    assert.equal((input as HTMLInputElement).value, '50')
  })

  it('U1 with no most, steps up and takes a typed number as it is', () => {
    function Machines(): JSX.Element {
      const [count, setCount] = useState(1)
      return (
        <StepperInput
          label="Max machines"
          unit="machines"
          min={1}
          value={count}
          onChange={setCount}
        />
      )
    }
    render(<Machines />)
    const more = screen.getByRole('button', { name: 'More machines' })
    const input = screen.getByRole('textbox', { name: 'Max machines' })
    fireEvent.change(input, { target: { value: '200' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '200')
    assert.equal((more as HTMLButtonElement).disabled, false)
    fireEvent.click(more)
    assert.equal((input as HTMLInputElement).value, '201')
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '1')
  })

  it('draws a select’s groups under their headings', () => {
    let chosen = ''
    render(
      <SelectInput
        label="Base image"
        value="ubuntu"
        onChange={(value) => {
          chosen = value
        }}
        options={[
          {
            group: 'Linux ARM64',
            options: [{ value: 'ubuntu', label: 'Ubuntu' }],
          },
          { group: 'macOS', options: ['macos-tahoe-base'] },
        ]}
      />,
    )
    const select = screen.getByRole('combobox', {
      name: 'Base image',
    }) as HTMLSelectElement
    assert.deepEqual(
      [...select.querySelectorAll('optgroup')].map((group) => group.label),
      ['Linux ARM64', 'macOS'],
    )
    fireEvent.change(select, { target: { value: 'macos-tahoe-base' } })
    assert.equal(chosen, 'macos-tahoe-base')
  })

  it('steps a number within its range and takes a typed one', () => {
    function Slots(): JSX.Element {
      const [slots, setSlots] = useState(1)
      return (
        <StepperInput
          label="Slots"
          unit="slots"
          min={1}
          max={3}
          value={slots}
          onChange={setSlots}
          help="1–3."
        />
      )
    }
    render(<Slots />)
    const fewer = screen.getByRole('button', { name: 'Fewer slots' })
    const more = screen.getByRole('button', { name: 'More slots' })
    const input = screen.getByRole('textbox', { name: 'Slots' })
    assert.equal((fewer as HTMLButtonElement).disabled, true)
    fireEvent.click(more)
    fireEvent.click(more)
    assert.equal((input as HTMLInputElement).value, '3')
    assert.equal((more as HTMLButtonElement).disabled, true)
    fireEvent.change(input, { target: { value: '' } })
    assert.equal((input as HTMLInputElement).value, '')
    fireEvent.change(input, { target: { value: '9' } })
    fireEvent.blur(input)
    assert.equal((input as HTMLInputElement).value, '3')
    fireEvent.click(fewer)
    assert.equal((input as HTMLInputElement).value, '2')
  })
})

/** A large sheet over a draft of two fields, one of them a secret. */
function Editor({ draft }: { draft: string | null }): JSX.Element {
  const form = useDraft(draft, { name: 'google', secret: '' }, ['secret'])
  return (
    <LargeSheet
      open={draft != null}
      onClose={() => form.clear()}
      title="Sign-in method"
      badge={<span className="m-chip">OpenID Connect</span>}
      dirty={form.dirty}
      footer={(close) => (
        <button type="button" onClick={close}>
          Cancel
        </button>
      )}
    >
      <FormSection legend="Provider">
        <input
          aria-label="Name"
          value={form.value.name}
          onChange={(event) =>
            form.set((was) => ({ ...was, name: event.target.value }))
          }
        />
        <input
          aria-label="Secret"
          value={form.value.secret}
          onChange={(event) =>
            form.set({ ...form.value, secret: event.target.value })
          }
        />
      </FormSection>
      <FormSection legend="Availability" grid={false}>
        <span>{form.restored ? 'restored' : 'fresh'}</span>
      </FormSection>
      <FormDisclosure summary="Claims" note="(OAuth 2 methods only)">
        <input aria-label="Subject claim" />
      </FormDisclosure>
    </LargeSheet>
  )
}

describe('The large sheet', () => {
  it('U9 draws a section’s legend as an eyebrow, or as a headline when asked', () => {
    render(
      <>
        <FormSection legend="Provider">fields</FormSection>
        <FormSection legend="Type" headline>
          fields
        </FormSection>
      </>,
    )
    assert.deepEqual(
      [...document.querySelectorAll('legend')].map((legend) => [
        legend.textContent,
        legend.className,
      ]),
      [
        ['Provider', 'm-t-eyebrow'],
        ['Type', 'm-t-headline'],
      ],
    )
  })

  it('draws sections and a collapsed disclosure, keeps a draft without its secrets, and restores it', async () => {
    const first = render(<Editor draft="method:google" />)
    assert.ok(document.querySelector('.m-largesheet'))
    assert.equal(
      screen.getByRole('heading', { name: /Sign-in method/ }).textContent,
      'Sign-in method OpenID Connect',
    )
    assert.equal(document.querySelectorAll('legend.m-t-eyebrow').length, 2)
    assert.equal(document.querySelector('details')!.open, false)
    assert.ok(screen.getByText('fresh'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'okta' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Secret' }), {
      target: { value: 'hunter2' },
    })
    assert.deepEqual(
      JSON.parse(window.sessionStorage.getItem(draftKey('method:google'))!),
      { name: 'okta' },
    )
    first.unmount()
    // The page reloads: the draft comes back, the secret does not.
    render(<Editor draft="method:google" />)
    assert.equal(
      (screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value,
      'okta',
    )
    assert.equal(
      (screen.getByRole('textbox', { name: 'Secret' }) as HTMLInputElement)
        .value,
      '',
    )
    assert.ok(screen.getByText('restored'))
    // Closing with changes asks first; Discard forgets the draft.
    await act(async () =>
      screen.getByRole('button', { name: 'Cancel' }).click(),
    )
    await act(async () =>
      screen.getByRole('button', { name: 'Discard' }).click(),
    )
    assert.equal(window.sessionStorage.getItem(draftKey('method:google')), null)
    assert.equal(
      (screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value,
      'google',
    )
  })

  it('keeps nothing while closed, starts over for another key, and survives refusing storage', () => {
    const view = render(<Editor draft={null} />)
    assert.equal(document.querySelector('.m-largesheet'), null)
    assert.equal(window.sessionStorage.length, 0)
    window.sessionStorage.setItem(draftKey('method:okta'), '{not json')
    view.rerender(<Editor draft="method:okta" />)
    assert.ok(screen.getByText('fresh'))
    const storage = Object.getPrototypeOf(window.sessionStorage) as Storage
    const setItem = storage.setItem
    storage.setItem = (): never => {
      throw new Error('full')
    }
    try {
      fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
        target: { value: 'kept in memory' },
      })
      assert.equal(
        (screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement)
          .value,
        'kept in memory',
      )
    } finally {
      storage.setItem = setItem
    }
    const getItem = storage.getItem
    storage.getItem = (): never => {
      throw new Error('refused')
    }
    try {
      view.rerender(<Editor draft="method:other" />)
      assert.ok(screen.getByText('fresh'))
    } finally {
      storage.getItem = getItem
    }
    const removeItem = storage.removeItem
    storage.removeItem = (): never => {
      throw new Error('refused')
    }
    try {
      view.rerender(<Editor draft={null} />)
    } finally {
      storage.removeItem = removeItem
    }
  })
})

/** Branches as the Request run sheet lists them: built first, then the others, then the unchecked. */
const BRANCHES: ComboOption[] = [
  { value: 'master', at: 1_700_000_300, group: 'Built com.example.alpha' },
  { value: 'feature/beta', at: 1_700_000_200, group: 'Other branches' },
  { value: 'feature/alpha', at: 1_700_000_100, group: 'Other branches' },
  { value: 'release/feature', at: 1_700_000_400, group: 'Other branches' },
  { value: 'feature/gamma', at: 1_700_000_500, group: 'Not checked yet' },
]

/** A branch combobox holding its own value, inside a parent that records the keys reaching it. */
function Combo(
  props: Partial<ComboInputProps> & { reached?: string[] },
): JSX.Element {
  const [value, setValue] = useState(props.value ?? '')
  const { reached, ...rest } = props
  return (
    <div
      className="m-formsheet"
      onKeyDown={(event) => reached?.push(event.key)}
    >
      <ComboInput
        label="Branch"
        help="The branch to build."
        id="branch"
        options={BRANCHES}
        listLabel="Branches"
        mono
        verbatim
        {...rest}
        value={value}
        onChange={(next) => {
          setValue(next)
          props.onChange?.(next)
        }}
      />
      <button type="button">Elsewhere</button>
    </div>
  )
}

const comboInput = (): HTMLInputElement =>
  screen.getByRole('combobox', { name: 'Branch' }) as HTMLInputElement
const listbox = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[role="listbox"]')
const optionNames = (): string[] =>
  [...document.querySelectorAll('[role="option"]')].map(
    (option) => option.querySelector('.m-t-mono')?.textContent ?? '',
  )
const key = (target: Element, name: string): boolean =>
  fireEvent.keyDown(target, { key: name })

describe('The combobox', () => {
  afterEach(() => {
    popoverCalls.length = 0
  })

  it('frames the library text field with its label, help and error, as a combobox', () => {
    render(<Combo error="Enter a branch." />)
    const input = comboInput()
    const wrapper = input.closest('.ios27-textfield')!
    for (const name of ['m-textfield', 'm-textfield--mono', 'm-textfield--end'])
      assert.equal(wrapper.classList.contains(name), true, name)
    assert.equal(input.getAttribute('role'), 'combobox')
    assert.equal(input.getAttribute('aria-expanded'), 'false')
    assert.equal(input.getAttribute('aria-autocomplete'), 'list')
    assert.equal(input.getAttribute('autocapitalize'), 'none')
    assert.equal(
      input.getAttribute('aria-describedby'),
      'branch-help branch-error',
    )
    assert.equal(input.getAttribute('aria-invalid'), 'true')
    screen.getByText('The branch to build.')
    assert.equal(
      screen.getByRole('alert').closest('.m-grow')?.hasAttribute('data-open'),
      true,
    )
    // A closed list is not in the DOM.
    assert.equal(listbox(), null)
  })

  it('lists every branch under its heading from ▾, and filters what is typed, prefix first', () => {
    render(<Combo />)
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    const list = listbox()!
    assert.equal(comboInput().getAttribute('aria-expanded'), 'true')
    assert.equal(comboInput().getAttribute('aria-controls'), list.id)
    const groups = [...list.querySelectorAll('.m-palette__group')]
    assert.deepEqual(
      groups.map((group) => group.getAttribute('aria-label')),
      ['Built com.example.alpha', 'Other branches', 'Not checked yet'],
    )
    assert.deepEqual(
      groups.map((group) => group.querySelector('.m-t-eyebrow')?.textContent),
      ['Built com.example.alpha', 'Other branches', 'Not checked yet'],
    )
    assert.deepEqual(optionNames(), [
      'master',
      'feature/beta',
      'feature/alpha',
      'release/feature',
      'feature/gamma',
    ])
    // ▾ again closes it.
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    assert.equal(listbox(), null)
    fireEvent.change(comboInput(), { target: { value: 'FEA' } })
    // Within a group a prefix match comes first, then the newest.
    assert.deepEqual(optionNames(), [
      'feature/beta',
      'feature/alpha',
      'release/feature',
      'feature/gamma',
    ])
    const marks = [...document.querySelectorAll('[role="option"] mark')]
    assert.deepEqual(
      marks.map((mark) => mark.textContent),
      ['fea', 'fea', 'fea', 'fea'],
    )
    // Each shows when its head last changed.
    assert.equal(
      document.querySelectorAll('[role="option"] .m-tertiary').length,
      4,
    )
    fireEvent.change(comboInput(), { target: { value: 'nothing' } })
    screen.getByText('Nothing matches.')
    assert.equal(comboInput().value, 'nothing')
  })

  it('shows at most fifty matches', () => {
    const many = Array.from({ length: 80 }, (_, n) => ({
      value: `feature/${n}`,
      at: n,
    }))
    render(<Combo options={many} />)
    fireEvent.change(comboInput(), { target: { value: 'feature' } })
    assert.equal(optionNames().length, COMBO_LIMIT)
    assert.equal(optionNames()[0], 'feature/79')
    // An option with no group has no heading.
    assert.equal(document.querySelector('.m-palette__group .m-t-eyebrow'), null)
  })

  it('draws an unfiltered list a page at a time as it is scrolled, every option counted', () => {
    const many = Array.from({ length: 2000 }, (_, n) => ({
      value: `feature/${n}`,
      at: 1_700_000_000 - n,
      group: n < 10 ? 'Built' : 'Other branches',
    }))
    render(<Combo options={many} />)
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    const list = listbox()!
    assert.equal(optionNames().length, COMBO_PAGE)
    assert.equal(optionNames()[0], 'feature/0')
    const last = document.querySelectorAll('[role="option"]')[COMBO_PAGE - 1]!
    assert.equal(last.getAttribute('aria-posinset'), String(COMBO_PAGE))
    assert.equal(last.getAttribute('aria-setsize'), '2000')
    // Scrolled near its end, it draws the next page; far from it, nothing more.
    const box = (top: number): void => {
      Object.defineProperty(list, 'scrollTop', {
        value: top,
        configurable: true,
      })
      Object.defineProperty(list, 'clientHeight', {
        value: 400,
        configurable: true,
      })
      Object.defineProperty(list, 'scrollHeight', {
        value: optionNames().length * 44,
        configurable: true,
      })
      fireEvent.scroll(list)
    }
    box(0)
    assert.equal(optionNames().length, COMBO_PAGE)
    box(COMBO_PAGE * 44 - 700)
    assert.equal(optionNames().length, 2 * COMBO_PAGE)
    // ↑ from none goes to the last drawn row and draws nothing more.
    const activeName = (): string | null | undefined =>
      document
        .querySelector('[role="option"][aria-selected="true"]')
        ?.querySelector('.m-t-mono')?.textContent
    key(comboInput(), 'ArrowUp')
    assert.equal(optionNames().length, 2 * COMBO_PAGE)
    assert.equal(activeName(), `feature/${2 * COMBO_PAGE - 1}`)
    // ↓ past it draws one page more.
    key(comboInput(), 'ArrowDown')
    assert.equal(optionNames().length, 3 * COMBO_PAGE)
    assert.equal(activeName(), `feature/${2 * COMBO_PAGE}`)
    // ↑ from the first row wraps to the last drawn row, drawing nothing more.
    key(comboInput(), 'Escape')
    key(comboInput(), 'ArrowDown')
    key(comboInput(), 'ArrowDown')
    assert.equal(activeName(), 'feature/0')
    key(comboInput(), 'ArrowUp')
    assert.equal(optionNames().length, COMBO_PAGE)
    assert.equal(activeName(), `feature/${COMBO_PAGE - 1}`)
    // Typing caps it at fifty again, and a new open starts on the first page.
    fireEvent.change(comboInput(), { target: { value: 'feature' } })
    assert.equal(optionNames().length, COMBO_LIMIT)
    key(comboInput(), 'Escape')
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    assert.equal(optionNames().length, COMBO_PAGE)
  })

  it('re-renders only the rows whose active state flips as ↓ and the pointer move', () => {
    // A row reads its option's time as it renders; nothing else does unfiltered.
    let renders = 0
    const many = Array.from({ length: 300 }, (_, n) => ({
      value: `feature/${n}`,
      get at(): number {
        renders += 1
        return 1_600_000_000 - n * 86_400
      },
    }))
    render(<Combo options={many} />)
    const input = comboInput()
    key(input, 'ArrowDown')
    const perRow = renders / COMBO_PAGE
    assert.equal(Number.isInteger(perRow) && perRow > 0, true)
    renders = 0
    key(input, 'ArrowDown')
    assert.equal(renders, perRow, 'the first row becomes active')
    renders = 0
    key(input, 'ArrowDown')
    assert.equal(renders, 2 * perRow, 'one row leaves, one becomes active')
    renders = 0
    const row = document.querySelectorAll('[role="option"]')[7]!
    fireEvent.mouseMove(row)
    assert.equal(row.getAttribute('aria-selected'), 'true')
    assert.equal(renders, 2 * perRow)
    // The pointer moving within the active row changes nothing.
    renders = 0
    fireEvent.mouseMove(row)
    assert.equal(renders, 0)
  })

  it('moves with ↓/↑ over the options, picks one with Enter, and keeps typed text on Enter with none active', () => {
    const changes: string[] = []
    const reached: string[] = []
    render(
      <Combo onChange={(value) => changes.push(value)} reached={reached} />,
    )
    const input = comboInput()
    // ↓ opens a closed list.
    key(input, 'ArrowDown')
    assert.notEqual(listbox(), null)
    assert.equal(input.getAttribute('aria-activedescendant'), null)
    key(input, 'ArrowDown')
    key(input, 'ArrowDown')
    let active = document.getElementById(
      input.getAttribute('aria-activedescendant')!,
    )!
    assert.equal(active.getAttribute('aria-selected'), 'true')
    assert.equal(active.textContent?.startsWith('feature/beta'), true)
    key(input, 'ArrowUp')
    active = document.getElementById(
      input.getAttribute('aria-activedescendant')!,
    )!
    assert.equal(active.textContent?.startsWith('master'), true)
    // ↑ from the first wraps to the last; ↓ from the last to the first.
    key(input, 'ArrowUp')
    active = document.getElementById(
      input.getAttribute('aria-activedescendant')!,
    )!
    assert.equal(active.textContent?.startsWith('feature/gamma'), true)
    key(input, 'ArrowDown')
    key(input, 'ArrowDown')
    const enter = fireEvent.keyDown(input, { key: 'Enter' })
    assert.equal(enter, false, 'Enter on the list does not submit')
    assert.equal(input.value, 'feature/beta')
    assert.deepEqual(changes, ['feature/beta'])
    assert.equal(listbox(), null)
    // Typed text with nothing active: Enter closes the list and keeps it.
    fireEvent.change(input, { target: { value: 'newthing' } })
    assert.notEqual(listbox(), null)
    assert.equal(fireEvent.keyDown(input, { key: 'Enter' }), false)
    assert.equal(listbox(), null)
    assert.equal(input.value, 'newthing')
    // With the list closed, Enter and ↑ are left alone.
    assert.equal(fireEvent.keyDown(input, { key: 'Enter' }), true)
    assert.equal(fireEvent.keyDown(input, { key: 'ArrowUp' }), true)
    assert.equal(listbox(), null)
    // A list with no options: ↓ moves nothing.
    fireEvent.change(input, { target: { value: 'zzz' } })
    key(input, 'ArrowDown')
    assert.equal(input.getAttribute('aria-activedescendant'), null)
    // Keys an input method composes with are left alone.
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    assert.notEqual(listbox(), null)
  })

  it('picks a clicked option, and keeps the text on Tab and on a press outside', () => {
    const changes: string[] = []
    render(<Combo onChange={(value) => changes.push(value)} />)
    const input = comboInput()
    fireEvent.change(input, { target: { value: 'alp' } })
    const option = [...document.querySelectorAll('[role="option"]')].find(
      (element) => element.textContent?.startsWith('feature/alpha'),
    )!
    fireEvent.mouseMove(option)
    assert.equal(option.getAttribute('aria-selected'), 'true')
    // A press in the list keeps focus where it is.
    assert.equal(fireEvent.mouseDown(option), false)
    fireEvent.click(option)
    assert.equal(input.value, 'feature/alpha')
    assert.deepEqual(changes, ['alp', 'feature/alpha'])
    fireEvent.change(input, { target: { value: 'typed' } })
    key(input, 'Tab')
    assert.equal(listbox(), null)
    assert.equal(input.value, 'typed')
    fireEvent.change(input, { target: { value: 'typed2' } })
    assert.notEqual(listbox(), null)
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Elsewhere' }))
    assert.equal(listbox(), null)
    assert.equal(input.value, 'typed2')
  })

  it('closes only the list on Esc, kept from the sheet; with the list closed Esc is the sheet’s', () => {
    const reached: string[] = []
    render(<Combo reached={reached} />)
    const input = comboInput()
    fireEvent.change(input, { target: { value: 'fea' } })
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      input.dispatchEvent(event)
    })
    assert.equal(event.defaultPrevented, true)
    assert.deepEqual(reached, [])
    assert.equal(listbox(), null)
    assert.equal(input.value, 'fea')
    const second = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      input.dispatchEvent(second)
    })
    assert.equal(second.defaultPrevented, false)
    assert.deepEqual(reached, ['Escape'])
  })

  it('shows the list in the top layer under the input, and follows the input as the sheet changes size', async () => {
    render(<Combo />)
    const input = comboInput()
    let rect = {
      left: 40,
      width: 300,
      bottom: 200,
      top: 160,
      right: 340,
      height: 40,
    }
    input.getBoundingClientRect = (): DOMRect =>
      ({ ...rect, x: rect.left, y: rect.top, toJSON: () => rect }) as DOMRect
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    const list = listbox()!
    assert.deepEqual(popoverCalls, [['show', list]])
    assert.equal(list.getAttribute('popover'), 'manual')
    assert.equal(list.classList.contains('m-combo__list'), true)
    assert.equal(list.classList.contains('m-menu'), true)
    assert.equal(list.style.left, '40px')
    assert.equal(list.style.width, '300px')
    assert.equal(list.style.top, '204px')
    assert.notEqual(list.style.maxHeight, '')
    // The sheet grows, moving the input down: the list follows.
    rect = { ...rect, top: 190, bottom: 230 }
    const surface = document.querySelector('.m-formsheet')!
    const watching = [...resizeObservers].find((observer) =>
      observer.targets.has(surface),
    )!
    act(() => triggerResize(surface, 500))
    assert.equal(list.style.top, '234px')
    // A scroll that moves the input places it once, in the next frame.
    rect = { ...rect, top: 100, bottom: 140 }
    let reads = 0
    const measure = input.getBoundingClientRect
    input.getBoundingClientRect = (): DOMRect => {
      reads += 1
      return measure()
    }
    fireEvent.scroll(window)
    fireEvent.scroll(window)
    assert.equal(list.style.top, '234px')
    await act(
      async () =>
        await new Promise((done) =>
          requestAnimationFrame(() => done(undefined)),
        ),
    )
    assert.equal(list.style.top, '144px')
    assert.equal(reads, 1)
    // The list's own scroll does not move the input: nothing is read.
    fireEvent.scroll(list)
    await act(
      async () =>
        await new Promise((done) =>
          requestAnimationFrame(() => done(undefined)),
        ),
    )
    assert.equal(reads, 1)
    // A resize places it at once.
    rect = { ...rect, top: 120, bottom: 160 }
    fireEvent(window, new window.Event('resize'))
    assert.equal(list.style.top, '164px')
    key(input, 'Escape')
    assert.equal(listbox(), null)
    assert.deepEqual(popoverCalls.at(-1), ['hide', list])
    assert.equal(watching.disconnects, 1)
  })

  it('plays the list’s exit before it leaves the top layer, and plays the entrance again when opened while leaving', () => {
    render(<Combo />)
    const input = comboInput()
    fireEvent.change(input, { target: { value: 'fea' } })
    let list = listbox()!
    list.style.animationDuration = '150ms'
    key(input, 'Escape')
    assert.equal(list.hasAttribute('data-leaving'), true)
    assert.equal(input.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(
      popoverCalls.map(([kind]) => kind),
      ['show'],
    )
    // An animation ending inside the list is not the list's own.
    fireEvent.animationEnd(list.querySelector('[role="option"]')!)
    assert.equal(listbox(), list)
    // Opened again while leaving: a new list enters.
    fireEvent.change(input, { target: { value: 'feat' } })
    const again = listbox()!
    assert.notEqual(again, list)
    assert.equal(again.hasAttribute('data-leaving'), false)
    assert.deepEqual(popoverCalls.at(-1), ['show', again])
    list = again
    list.style.animationDuration = '150ms'
    key(input, 'Escape')
    fireEvent.animationEnd(list)
    assert.equal(listbox(), null)
    assert.deepEqual(popoverCalls.at(-1), ['hide', list])
  })

  it('says it is loading, that the branches are unavailable, and warns under the field', () => {
    const { rerender } = render(<Combo options={[]} loading />)
    fireEvent.click(screen.getByRole('button', { name: 'Show branches' }))
    screen.getByText('Loading branches…')
    rerender(<Combo options={[]} unavailable="Branches unavailable" />)
    screen.getByText('Branches unavailable')
    // The typed text is still taken.
    fireEvent.change(comboInput(), { target: { value: 'develop' } })
    assert.equal(comboInput().value, 'develop')
    rerender(<Combo warning="develop does not build com.example.alpha" />)
    const warning = screen.getByText('develop does not build com.example.alpha')
    assert.equal(warning.classList.contains('m-field__warning'), true)
    assert.equal(warning.closest('.m-grow')?.hasAttribute('data-open'), true)
    assert.equal(
      comboInput().getAttribute('aria-describedby'),
      `branch-help ${warning.id}`,
    )
    rerender(<Combo />)
    assert.equal(document.querySelector('.m-field__warning'), null)
  })

  it('groups and orders the options by recency within a filter', () => {
    assert.deepEqual(comboGroups(BRANCHES, null).length, 3)
    assert.deepEqual(
      comboGroups(BRANCHES, 'mas').map((entry) => entry.group),
      ['Built com.example.alpha'],
    )
    assert.deepEqual(
      comboGroups(
        [{ value: 'b' }, { value: 'ab', at: 2 }, { value: 'b2' }],
        'b',
        2,
      ),
      [{ group: '', options: [{ value: 'b' }, { value: 'b2' }] }],
    )
  })
})

describe('ToggleGroup', () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta' },
  ]
  it('U15 is a group named by its label, with any number of its buttons on, each a stop of its own', () => {
    const toggled: Array<[string, boolean]> = []
    render(
      <ToggleGroup
        label="Kinds"
        help="Any number."
        options={options}
        value={['b']}
        onToggle={(value, on) => toggled.push([value, on])}
      />,
    )
    const group = screen.getByRole('group', { name: 'Kinds' })
    const [alpha, beta] = screen.getAllByRole('button') as HTMLButtonElement[]
    assert(group.contains(alpha!) && group.contains(beta!))
    assert.deepEqual(
      [alpha, beta].map((button) => button!.getAttribute('aria-pressed')),
      ['false', 'true'],
    )
    // Native buttons: Tab reaches each, and Space and Enter press it.
    for (const button of [alpha!, beta!]) {
      assert.equal(button.type, 'button')
      assert(button.tabIndex === 0 && !button.disabled)
    }
    assert.equal(
      document.getElementById(group.getAttribute('aria-describedby')!)
        ?.textContent,
      'Any number.',
    )
    fireEvent.click(alpha!)
    fireEvent.click(beta!)
    assert.deepEqual(toggled, [
      ['a', true],
      ['b', false],
    ])
  })

  it('U4 has a compact form, and an option’s label may hold a picture beside its word', () => {
    const group = (compact?: boolean): JSX.Element => (
      <ToggleGroup
        label="Kinds"
        options={[
          {
            value: 'a',
            label: (
              <>
                <i aria-hidden="true">~</i>Alpha
              </>
            ),
          },
        ]}
        value={[]}
        onToggle={() => undefined}
        {...(compact != null && { compact })}
      />
    )
    const { rerender } = render(group())
    const classes = (): string => screen.getByRole('group').className
    assert.equal(classes(), 'm-toggles', 'as before without it')
    assert(screen.getByRole('button', { name: 'Alpha' }).querySelector('i'))
    rerender(group(true))
    assert.equal(classes(), 'm-toggles m-toggles--compact')
    screen.getByRole('group', { name: 'Kinds' })
  })

  it('U15 grows its error in under the help, tied to the group', () => {
    const group = (error?: string): JSX.Element => (
      <ToggleGroup
        id="kinds"
        label="Kinds"
        help="Any number."
        error={error}
        options={options}
        value={[]}
        onToggle={() => undefined}
      />
    )
    const { rerender } = render(group())
    assert.equal(screen.queryByRole('alert'), null)
    rerender(group('Choose one.'))
    const error = screen.getByRole('alert')
    assert.match(error.textContent!, /Choose one\./)
    assert(error.closest('.m-grow')!.hasAttribute('data-open'))
    assert.equal(
      screen.getByRole('group').getAttribute('aria-describedby'),
      'kinds-help kinds-error',
    )
    assert.equal(
      document.getElementById('kinds'),
      screen.getAllByRole('button')[0],
    )
  })
})
