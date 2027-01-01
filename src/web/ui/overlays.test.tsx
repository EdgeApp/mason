import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { useRef, useState, type JSX } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { matchMedia, narrow } from '../test/render.js'
import { popoverCalls } from '../test/setup.js'
import { Alert } from './Alert.js'
import { Dialog } from './Dialog.js'
import { Menu, TYPEAHEAD_MS, type MenuEntry } from './Menu.js'
import { Popover } from './Popover.js'
import { DRAG_TO_CLOSE, Sheet } from './Sheet.js'
import { SidePane, type SidePaneProps } from './SidePane.js'

afterEach(cleanup)

/** A trigger that opens an overlay and shows when it closed. */
function Opener({
  children,
}: {
  children: (open: boolean, close: () => void) => JSX.Element
}): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <span data-testid="state">{open ? 'open' : 'closed'}</span>
      {children(open, () => setOpen(false))}
    </>
  )
}

const state = (): string => screen.getByTestId('state').textContent!
const open = async (): Promise<HTMLElement> => {
  const trigger = screen.getByRole('button', { name: 'Open' })
  trigger.focus()
  await act(async () => trigger.click())
  return trigger
}

describe('The overlay dialog', () => {
  it('opens modal, focuses its first field, wraps Tab, closes on Esc and the scrim, and gives focus back', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Dialog open={isOpen} onClose={close} label="Rename">
            <div className="panel">
              <input aria-label="Name" />
              <button>Save</button>
            </div>
          </Dialog>
        )}
      </Opener>,
    )
    const trigger = await open()
    const dialog = document.querySelector('dialog')!
    assert.equal(dialog.open, true)
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    assert.equal(dialog.getAttribute('aria-label'), 'Rename')
    const name = screen.getByRole('textbox', { name: 'Name' })
    assert.equal(document.activeElement, name)
    const save = screen.getByRole('button', { name: 'Save' })
    save.focus()
    fireEvent.keyDown(save, { key: 'Tab' })
    assert.equal(document.activeElement, name)
    fireEvent.keyDown(name, { key: 'Tab', shiftKey: true })
    assert.equal(document.activeElement, save)
    fireEvent.keyDown(name, { key: 'Tab' })
    fireEvent.keyDown(save, { key: 'Enter' })
    await act(async () => fireEvent.keyDown(save, { key: 'Escape' }))
    assert.equal(state(), 'closed')
    assert.equal(document.querySelector('dialog'), null)
    assert.equal(document.activeElement, trigger)
    await open()
    fireEvent.mouseDown(document.querySelector('.panel')!)
    assert.equal(state(), 'open')
    await act(async () =>
      fireEvent.mouseDown(document.querySelector('.m-scrim')!),
    )
    assert.equal(state(), 'closed')
    await open()
    await act(async () =>
      fireEvent(
        document.querySelector('dialog')!,
        new window.Event('cancel', { cancelable: true }),
      ),
    )
    assert.equal(state(), 'closed')
  })

  it('focuses its title without a field, or what it is told, and never closes an alert from the scrim', async () => {
    function Titled({ focus }: { focus: boolean }): JSX.Element {
      const target = useRef<HTMLButtonElement>(null)
      return (
        <Opener>
          {(isOpen, close) => (
            <Dialog
              open={isOpen}
              onClose={close}
              role="alertdialog"
              labelledBy="t"
              dismissOnScrim={false}
              {...(focus ? { initialFocus: target } : {})}
            >
              <h2 id="t" tabIndex={-1} data-dialog-title="">
                Remove Jo?
              </h2>
              <button ref={target}>Remove</button>
            </Dialog>
          )}
        </Opener>
      )
    }
    const { rerender } = render(<Titled focus={false} />)
    await open()
    const dialog = screen.getByRole('alertdialog', { name: 'Remove Jo?' })
    assert.equal(
      document.activeElement,
      screen.getByRole('heading', { name: 'Remove Jo?' }),
    )
    await act(async () =>
      fireEvent.mouseDown(dialog.querySelector('.m-scrim')!),
    )
    assert.equal(state(), 'open')
    rerender(<></>)
    rerender(<Titled focus />)
    await open()
    assert.equal(
      document.activeElement,
      screen.getByRole('button', { name: 'Remove' }),
    )
  })

  it('wraps nothing when it holds nothing to focus', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Dialog open={isOpen} onClose={close} label="Empty">
            <p>Nothing here</p>
          </Dialog>
        )}
      </Opener>,
    )
    await open()
    const dialog = document.querySelector('dialog')!
    fireEvent.keyDown(dialog, { key: 'Tab' })
    assert.equal(state(), 'open')
  })
})

/** Stylesheet rules for one test: jsdom computes styles from them. */
function withStyle(css: string): () => void {
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  return () => style.remove()
}

/** Logs the order of a <dialog>'s modality and popover calls. */
function watchDialog(dialog: HTMLDialogElement): string[] {
  const calls: string[] = []
  for (const name of [
    'close',
    'showModal',
    'showPopover',
    'hidePopover',
  ] as const) {
    const original = dialog[name].bind(dialog)
    dialog[name] = (): void => {
      calls.push(name)
      original()
    }
  }
  return calls
}

describe('The overlay dialog’s exit', () => {
  afterEach(() => {
    popoverCalls.length = 0
  })

  /** A dialog whose surface animates its exit (the inline animation-duration), and a page button. */
  function Leaving({
    onExited,
    scrimAnimates = false,
  }: {
    onExited: () => void
    scrimAnimates?: boolean
  }): JSX.Element {
    return (
      <Opener>
        {(isOpen, close) => (
          <>
            <button>Elsewhere</button>
            <Dialog
              open={isOpen}
              onClose={close}
              label="Rename"
              onExited={onExited}
              {...(scrimAnimates ? { scrimClassName: 'm-test-scrim' } : {})}
            >
              <form
                className="m-formsheet"
                style={{ animationDuration: '300ms' }}
                onSubmit={(event) => event.preventDefault()}
              >
                <input aria-label="Name" />
                <span className="inner">
                  <i>inside</i>
                </span>
                <button type="submit">Save</button>
              </form>
            </Dialog>
          </>
        )}
      </Opener>
    )
  }

  it('stops being modal, turns inert and gives focus back at once, then leaves on its surface’s own animationend', async () => {
    let exited = 0
    render(<Leaving onExited={() => exited++} />)
    const trigger = await open()
    const dialog = document.querySelector('dialog')!
    assert.equal(dialog.getAttribute('popover'), 'manual')
    const calls = watchDialog(dialog)
    popoverCalls.length = 0
    await act(async () => fireEvent.keyDown(dialog, { key: 'Escape' }))
    assert.equal(state(), 'closed')
    // Still drawn, with what it showed, but no longer modal and inert.
    assert.equal(document.querySelector('dialog'), dialog)
    const save = screen.getByRole('button', { name: 'Save', hidden: true })
    assert.equal(dialog.open, false)
    assert.equal(dialog.hasAttribute('inert'), true)
    assert.equal(save.closest('[inert]'), dialog)
    assert.equal(
      dialog.querySelector('.m-scrim')!.hasAttribute('data-leaving'),
      true,
    )
    assert.deepEqual(calls, ['close', 'showPopover'])
    assert.deepEqual(popoverCalls, [['show', dialog]])
    assert.equal(dialog.hasAttribute('data-test-popover-open'), true)
    // The focus step ran after showPopover(), whose blur would have undone it.
    assert.equal(document.activeElement, trigger)
    assert.equal(dialog.contains(document.activeElement), false)
    // An animationend bubbling from inside the surface is not the surface's.
    await act(async () =>
      fireEvent.animationEnd(dialog.querySelector('.inner i')!),
    )
    assert.equal(document.querySelector('dialog'), dialog)
    assert.equal(exited, 0)
    await act(async () =>
      fireEvent.animationEnd(dialog.querySelector('.m-formsheet')!),
    )
    assert.equal(document.querySelector('dialog'), null)
    assert.deepEqual(calls, ['close', 'showPopover', 'hidePopover'])
    assert.deepEqual(popoverCalls, [
      ['show', dialog],
      ['hide', dialog],
    ])
    assert.equal(exited, 1)
    assert.equal(document.activeElement, trigger)
  })

  it('waits for the scrim’s own exit too, and leaves focus where the page moved it', async () => {
    const restore = withStyle('.m-test-scrim { animation-duration: 0.3s; }')
    try {
      let exited = 0
      render(<Leaving onExited={() => exited++} scrimAnimates />)
      await open()
      const dialog = document.querySelector('dialog')!
      await act(async () => fireEvent.keyDown(dialog, { key: 'Escape' }))
      // The page is live during the exit: something there takes focus.
      const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
      elsewhere.focus()
      await act(async () =>
        fireEvent.animationEnd(dialog.querySelector('.m-formsheet')!),
      )
      assert.equal(document.querySelector('dialog'), dialog)
      assert.equal(exited, 0)
      await act(async () =>
        fireEvent.animationEnd(dialog.querySelector('.m-scrim')!),
      )
      assert.equal(document.querySelector('dialog'), null)
      assert.equal(exited, 1)
      assert.equal(document.activeElement, elsewhere)
    } finally {
      restore()
    }
  })

  it('reopens on the same <dialog> while it leaves', async () => {
    render(<Leaving onExited={() => undefined} />)
    await open()
    const dialog = document.querySelector('dialog')!
    const calls = watchDialog(dialog)
    await act(async () => fireEvent.keyDown(dialog, { key: 'Escape' }))
    assert.equal(dialog.hasAttribute('inert'), true)
    await open()
    assert.equal(state(), 'open')
    assert.equal(document.querySelector('dialog'), dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.hasAttribute('inert'), false)
    assert.equal(
      dialog.querySelector('.m-scrim')!.hasAttribute('data-leaving'),
      false,
    )
    assert.deepEqual(calls, [
      'close',
      'showPopover',
      'hidePopover',
      'showModal',
    ])
    assert.equal(
      document.activeElement,
      screen.getByRole('textbox', { name: 'Name' }),
    )
  })

  it('leaves at once with no animation, as jsdom draws it', async () => {
    let exited = 0
    render(
      <Opener>
        {(isOpen, close) => (
          <Dialog
            open={isOpen}
            onClose={close}
            label="Plain"
            onExited={() => exited++}
          >
            <div className="panel">
              <button>Done</button>
            </div>
          </Dialog>
        )}
      </Opener>,
    )
    const trigger = await open()
    const dialog = document.querySelector('dialog')!
    popoverCalls.length = 0
    await act(async () => fireEvent.keyDown(dialog, { key: 'Escape' }))
    assert.equal(document.querySelector('dialog'), null)
    assert.deepEqual(popoverCalls, [
      ['show', dialog],
      ['hide', dialog],
    ])
    assert.equal(exited, 1)
    assert.equal(document.activeElement, trigger)
  })

  it('gives focus back when its owner removes it while open, and none when it was never drawn', async () => {
    function Owner(): JSX.Element {
      const [mounted, setMounted] = useState(true)
      const [isOpen, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <button onClick={() => setMounted(false)}>Remove</button>
          {mounted && (
            <Dialog
              open={isOpen}
              onClose={() => setMounted(false)}
              label="Owned"
            >
              <div className="panel">
                <input aria-label="Field" />
              </div>
            </Dialog>
          )}
        </>
      )
    }
    const { unmount } = render(<Owner />)
    const trigger = await open()
    assert.equal(
      document.activeElement,
      screen.getByRole('textbox', { name: 'Field' }),
    )
    await act(async () =>
      fireEvent.keyDown(document.querySelector('dialog')!, { key: 'Escape' }),
    )
    assert.equal(document.querySelector('dialog'), null)
    assert.equal(document.activeElement, trigger)
    unmount()
    // Never drawn: removing it moves no focus.
    render(<Owner />)
    const remove = screen.getByRole('button', { name: 'Remove' })
    remove.focus()
    await act(async () => remove.click())
    assert.equal(document.activeElement, remove)
  })

  it('gives focus to the sheet’s opener when Discard closes the Alert and its sheet together', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Sheet open={isOpen} onClose={close} title="Edit" dirty>
            <p>fields</p>
          </Sheet>
        )}
      </Opener>,
    )
    const trigger = await open()
    const closeButton = screen.getByRole('button', { name: 'Close' })
    closeButton.focus()
    await act(async () => closeButton.click())
    await act(async () =>
      screen.getByRole('button', { name: 'Discard' }).click(),
    )
    assert.equal(state(), 'closed')
    assert.equal(document.querySelector('dialog'), null)
    assert.equal(document.activeElement, trigger)
  })

  it('gives focus back to the sheet’s Close when Keep editing closes only the Alert', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Sheet open={isOpen} onClose={close} title="Edit" dirty>
            <p>fields</p>
          </Sheet>
        )}
      </Opener>,
    )
    await open()
    const closeButton = screen.getByRole('button', { name: 'Close' })
    closeButton.focus()
    await act(async () => closeButton.click())
    await act(async () =>
      screen.getByRole('button', { name: 'Keep editing' }).click(),
    )
    assert.equal(state(), 'open')
    assert.equal(document.activeElement, closeButton)
  })
})

describe('Sheets', () => {
  it('names itself by its title, has a visible Close, and a footer', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Sheet
            open={isOpen}
            onClose={close}
            title="Add a value"
            footer={<button>Add</button>}
          >
            <label>
              Name <input />
            </label>
          </Sheet>
        )}
      </Opener>,
    )
    await open()
    const dialog = screen.getByRole('dialog', { name: 'Add a value' })
    assert(dialog.querySelector('.m-formsheet .m-formsheet__foot') != null)
    assert.equal(
      document.activeElement,
      screen.getByRole('textbox', { name: 'Name' }),
    )
    await act(async () => screen.getByRole('button', { name: 'Close' }).click())
    assert.equal(state(), 'closed')
  })

  it('asks before closing with unsaved changes, and keeps editing or discards', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Sheet open={isOpen} onClose={close} title="Edit" dirty size="large">
            <p>fields</p>
          </Sheet>
        )}
      </Opener>,
    )
    await open()
    assert(document.querySelector('.m-largesheet') != null)
    assert.equal(
      document.activeElement,
      screen.getByRole('heading', { name: 'Edit' }),
    )
    await act(async () => screen.getByRole('button', { name: 'Close' }).click())
    screen.getByRole('alertdialog', { name: 'Discard your changes?' })
    await act(async () =>
      screen.getByRole('button', { name: 'Keep editing' }).click(),
    )
    assert.equal(screen.queryByRole('alertdialog'), null)
    assert.equal(state(), 'open')
    await act(async () =>
      fireEvent.keyDown(document.querySelector('dialog')!, { key: 'Escape' }),
    )
    await act(async () =>
      screen.getByRole('button', { name: 'Discard' }).click(),
    )
    assert.equal(state(), 'closed')
  })

  it('closes on narrow when dragged down far enough by its head, and springs back otherwise', async () => {
    const restore = matchMedia(narrow)
    try {
      render(
        <Opener>
          {(isOpen, close) => (
            <Sheet open={isOpen} onClose={close} title="Stage">
              <p>list</p>
            </Sheet>
          )}
        </Opener>,
      )
      await open()
      const head = document.querySelector<HTMLElement>('.m-formsheet__head')!
      const sheet = document.querySelector<HTMLElement>('.m-formsheet')!
      fireEvent.pointerMove(head, { clientY: 300 })
      fireEvent.pointerUp(head)
      fireEvent.pointerDown(head, { clientY: 100 })
      fireEvent.pointerMove(head, { clientY: 140 })
      assert.equal(sheet.style.transform, 'translateY(40px)')
      fireEvent.pointerUp(head)
      assert.equal(sheet.style.transform, '')
      assert.equal(state(), 'open')
      fireEvent.pointerDown(head, { clientY: 100 })
      fireEvent.pointerMove(head, { clientY: 100 + DRAG_TO_CLOSE + 20 })
      await act(async () => fireEvent.pointerUp(head))
      assert.equal(state(), 'closed')
    } finally {
      restore()
    }
  })

  it('marks a drag, springs a short one back, and leaves a clean sheet from where it was dragged', async () => {
    const restore = matchMedia(narrow)
    // The sheet's exit animates, so its leaving frame can be read.
    const unstyle = withStyle('.m-formsheet { animation-duration: 0.3s; }')
    try {
      let exited = 0
      render(
        <Opener>
          {(isOpen, close) => (
            <Sheet
              open={isOpen}
              onClose={close}
              title="Stage"
              onExited={() => exited++}
            >
              <p>list</p>
            </Sheet>
          )}
        </Opener>,
      )
      await open()
      const head = document.querySelector<HTMLElement>('.m-formsheet__head')!
      const sheet = document.querySelector<HTMLElement>('.m-formsheet')!
      fireEvent.pointerDown(head, { clientY: 100 })
      assert.equal(sheet.hasAttribute('data-dragging'), true)
      fireEvent.pointerMove(head, { clientY: 140 })
      assert.equal(sheet.style.getPropertyValue('--m-drag'), '40px')
      fireEvent.pointerUp(head)
      assert.equal(sheet.hasAttribute('data-dragging'), false)
      assert.equal(sheet.style.transform, '')
      assert.equal(sheet.hasAttribute('data-returned'), true)
      fireEvent.pointerDown(head, { clientY: 100 })
      assert.equal(sheet.hasAttribute('data-returned'), false)
      fireEvent.pointerMove(head, { clientY: 100 + DRAG_TO_CLOSE + 20 })
      await act(async () => fireEvent.pointerUp(head))
      assert.equal(state(), 'closed')
      // Leaving, it keeps the drag its exit starts from.
      assert.equal(
        sheet.style.getPropertyValue('--m-drag'),
        `${DRAG_TO_CLOSE + 20}px`,
      )
      assert.equal(sheet.hasAttribute('data-returned'), false)
      await act(async () => fireEvent.animationEnd(sheet))
      assert.equal(document.querySelector('dialog'), null)
      assert.equal(exited, 1)
      // Opened again, it rests where a sheet rests.
      await open()
      const again = document.querySelector<HTMLElement>('.m-formsheet')!
      assert.equal(again.style.getPropertyValue('--m-drag'), '')
      assert.equal(again.style.transform, '')
    } finally {
      unstyle()
      restore()
    }
  })

  it('springs a dirty sheet dragged far back under its Alert, and Keep editing leaves it at rest', async () => {
    const restore = matchMedia(narrow)
    try {
      render(
        <Opener>
          {(isOpen, close) => (
            <Sheet open={isOpen} onClose={close} title="Edit" dirty>
              <p>fields</p>
            </Sheet>
          )}
        </Opener>,
      )
      await open()
      const head = document.querySelector<HTMLElement>('.m-formsheet__head')!
      const sheet = document.querySelector<HTMLElement>('.m-formsheet')!
      fireEvent.pointerDown(head, { clientY: 100 })
      fireEvent.pointerMove(head, { clientY: 100 + DRAG_TO_CLOSE + 40 })
      await act(async () => fireEvent.pointerUp(head))
      screen.getByRole('alertdialog', { name: 'Discard your changes?' })
      assert.equal(sheet.hasAttribute('data-dragging'), false)
      assert.equal(sheet.style.getPropertyValue('--m-drag'), '')
      assert.equal(sheet.style.transform, '')
      assert.equal(sheet.hasAttribute('data-returned'), true)
      await act(async () =>
        screen.getByRole('button', { name: 'Keep editing' }).click(),
      )
      assert.equal(state(), 'open')
      assert.equal(sheet.style.transform, '')
    } finally {
      restore()
    }
  })

  it('does not drag on wide screens', async () => {
    render(
      <Opener>
        {(isOpen, close) => (
          <Sheet open={isOpen} onClose={close} title="Stage">
            <p>list</p>
          </Sheet>
        )}
      </Opener>,
    )
    await open()
    const head = document.querySelector<HTMLElement>('.m-formsheet__head')!
    fireEvent.pointerDown(head, { clientY: 100 })
    fireEvent.pointerMove(head, { clientY: 400 })
    fireEvent.pointerUp(head)
    assert.equal(state(), 'open')
  })
})

describe('A side pane', () => {
  it('U10 sets its title as large as a sheet’s', () => {
    const size = (surface: JSX.Element): string[] => {
      render(surface)
      const { classList } = screen.getByRole('heading', { name: 'Example' })
      cleanup()
      return [...classList].filter((name) => name.startsWith('m-t-'))
    }
    const common = {
      open: true,
      onClose: (): void => undefined,
      title: 'Example',
    }
    assert.deepEqual(
      size(
        <SidePane {...common} side="left">
          <p>fields</p>
        </SidePane>,
      ),
      size(
        <Sheet {...common}>
          <p>fields</p>
        </Sheet>,
      ),
    )
  })

  const Pane = (props: Partial<SidePaneProps>): JSX.Element => (
    <Opener>
      {(isOpen, close) => (
        <SidePane
          open={isOpen}
          onClose={close}
          side="right"
          title="Example node"
          {...props}
        >
          <button>Inside</button>
        </SidePane>
      )}
    </Opener>
  )
  const pane = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.m-sidepane')

  it('U10 stands at either side with its parts, and leaves the page behind it usable', async () => {
    const { rerender } = render(
      <Pane
        lead={<i>picture</i>}
        detail={<p>Node</p>}
        aside={<b>Idle</b>}
        footer={<button>Reset</button>}
      />,
    )
    assert.equal(pane(), null)
    const trigger = await open()
    const region = screen.getByRole('region', { name: 'Example node' })
    assert(region.classList.contains('m-sidepane--right'))
    for (const text of ['picture', 'Node', 'Idle'])
      assert(screen.getByText(text).closest('.m-sidepane__head') != null)
    assert(
      screen.getByText('Reset').closest('.m-sidepane__foot') != null,
      'a footer',
    )
    // No dialog, no scrim, and no focus trap.
    assert.equal(document.querySelector('dialog, .m-scrim'), null)
    assert.equal(trigger.closest('[inert]'), null)
    trigger.focus()
    assert(document.activeElement === trigger)
    rerender(<Pane side="left" />)
    assert(pane()!.classList.contains('m-sidepane--left'))
    assert.equal(pane()!.querySelector('.m-sidepane__foot'), null)
  })

  it('U11 leaves the focus alone when it is open from the start, and names its own closer', () => {
    let closed = 0
    const the = (open: boolean): JSX.Element => (
      <SidePane
        open={open}
        onClose={() => (closed += 1)}
        side="left"
        title="Example filters"
        closer={{ icon: 'left_panel_close', label: 'Hide them' }}
      >
        <p>Inside</p>
      </SidePane>
    )
    const { rerender } = render(the(true))
    assert(!pane()!.contains(document.activeElement))
    assert.equal(screen.queryByRole('button', { name: 'Close' }), null)
    fireEvent.click(screen.getByRole('button', { name: 'Hide them' }))
    assert.equal(closed, 1)
    // Opened again, it takes the focus as any other.
    rerender(the(false))
    rerender(the(true))
    assert(
      document.activeElement ===
        screen.getByRole('heading', { name: 'Example filters' }),
    )
  })

  it('U10 takes focus to its title and gives it back, by Close and Escape', async () => {
    render(<Pane />)
    const trigger = await open()
    const title = screen.getByRole('heading', { name: 'Example node' })
    assert(document.activeElement === title)
    await act(async () => screen.getByRole('button', { name: 'Close' }).click())
    assert.equal(state(), 'closed')
    assert.equal(pane(), null)
    assert(document.activeElement === trigger)
    await open()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    assert.equal(state(), 'open')
    await act(async () =>
      fireEvent.keyDown(screen.getByRole('button', { name: 'Inside' }), {
        key: 'Escape',
      }),
    )
    assert.equal(state(), 'closed')
    assert(document.activeElement === trigger)
  })

  it('U10 gives focus to what it is told to, and takes none that has moved on', async () => {
    let close = (): void => undefined
    render(
      <>
        <button>Elsewhere</button>
        <Opener>
          {(isOpen, done) => {
            close = done
            return (
              <SidePane
                open={isOpen}
                onClose={done}
                side="right"
                title="Example"
                returnTo={() =>
                  screen.getByRole('button', { name: 'Elsewhere' })
                }
              >
                <p>text</p>
              </SidePane>
            )
          }}
        </Opener>
      </>,
    )
    const trigger = await open()
    await act(async () => close())
    const other = screen.getByRole('button', { name: 'Elsewhere' })
    assert(document.activeElement === other)
    await open()
    trigger.focus()
    await act(async () => close())
    assert(document.activeElement === trigger)
  })

  it('U10 stays drawn, inert, until it has slid out, and turns round when opened on the way', async () => {
    const unstyle = withStyle('.m-sidepane { transition-duration: 0.3s; }')
    try {
      render(<Pane />)
      await open()
      const first = pane()!
      await act(async () =>
        screen.getByRole('button', { name: 'Close' }).click(),
      )
      assert.equal(pane(), first)
      assert.equal(first.hasAttribute('inert'), true)
      assert.equal(first.hasAttribute('data-open'), false)
      // Opened again before it is gone: the same pane, and its end is no end.
      await open()
      assert.equal(pane(), first)
      assert.equal(first.hasAttribute('inert'), false)
      fireEvent.transitionEnd(first, { propertyName: 'transform' })
      assert.equal(pane(), first)
      await act(async () =>
        screen.getByRole('button', { name: 'Close' }).click(),
      )
      // What ends inside it, or another property of its own, is not its end.
      fireEvent.transitionEnd(first.firstElementChild!, {
        propertyName: 'transform',
      })
      fireEvent.transitionEnd(first, { propertyName: 'color' })
      assert.equal(pane(), first)
      fireEvent.transitionEnd(first, { propertyName: 'transform' })
      assert.equal(pane(), null)
      // One with nothing left to play goes at once.
      await open()
      pane()!.getAnimations = (): Animation[] => []
      await act(async () =>
        screen.getByRole('button', { name: 'Close' }).click(),
      )
      assert.equal(pane(), null)
    } finally {
      unstyle()
    }
  })

  it('U10 is dragged down by its head on narrow: far enough closes it, short does not', async () => {
    const restore = matchMedia(narrow)
    const unstyle = withStyle('.m-sidepane { transition-duration: 0.3s; }')
    try {
      render(<Pane />)
      await open()
      const sheet = pane()!
      const head = sheet.querySelector<HTMLElement>('.m-sidepane__head')!
      let captured = 0
      head.setPointerCapture = (): void => void captured++
      // Close is pressed, not dragged.
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Close' }), {
        clientY: 100,
      })
      fireEvent.pointerMove(head, { clientY: 300 })
      assert.equal(sheet.style.transform, '')
      assert.equal(captured, 0)
      fireEvent.pointerDown(head, { clientY: 100 })
      assert.equal(captured, 1)
      fireEvent.pointerMove(head, { clientY: 140 })
      assert.equal(sheet.style.transform, 'translateY(40px)')
      assert.equal(sheet.hasAttribute('data-dragging'), true)
      fireEvent.pointerUp(head)
      assert.equal(sheet.style.transform, '')
      assert.equal(sheet.hasAttribute('data-returned'), true)
      assert.equal(state(), 'open')
      fireEvent.pointerDown(head, { clientY: 100 })
      fireEvent.pointerMove(head, { clientY: 100 + DRAG_TO_CLOSE + 20 })
      await act(async () => fireEvent.pointerUp(head))
      assert.equal(state(), 'closed')
      // Its way out starts where the drag left it.
      assert.equal(sheet.style.transform, '')
      assert.equal(sheet.hasAttribute('data-dragging'), false)
      assert.equal(
        sheet.style.getPropertyValue('--m-drag'),
        `${DRAG_TO_CLOSE + 20}px`,
      )
    } finally {
      unstyle()
      restore()
    }
  })

  it('U10 is not dragged with room beside it', async () => {
    render(<Pane />)
    await open()
    const head = pane()!.querySelector<HTMLElement>('.m-sidepane__head')!
    fireEvent.pointerDown(head, { clientY: 100 })
    fireEvent.pointerMove(head, { clientY: 400 })
    fireEvent.pointerUp(head)
    assert.equal(pane()!.style.transform, '')
    assert.equal(state(), 'open')
  })
})

describe('Alerts', () => {
  it('confirms a destructive action with the danger fill, and backs out with Cancel or Esc', async () => {
    const events: string[] = []
    function Remove(): JSX.Element {
      const [isOpen, setOpen] = useState(true)
      return (
        <Alert
          open={isOpen}
          title="Remove Jo Park?"
          message="Jo can no longer sign in."
          confirm="Remove"
          tone="danger"
          onConfirm={() => {
            events.push('confirm')
            setOpen(false)
          }}
          onCancel={() => {
            events.push('cancel')
            setOpen(false)
          }}
        />
      )
    }
    const { rerender } = render(<Remove />)
    const confirm = screen.getByRole('button', { name: 'Remove' })
    assert.match(confirm.className, /m-btn--danger-filled/)
    screen.getByText('Jo can no longer sign in.')
    await act(async () => confirm.click())
    rerender(<></>)
    rerender(<Remove />)
    await act(async () =>
      screen.getByRole('button', { name: 'Cancel' }).click(),
    )
    rerender(<></>)
    rerender(<Remove />)
    await act(async () =>
      fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }),
    )
    assert.deepEqual(events, ['confirm', 'cancel', 'cancel'])
  })

  it('waits for the name typed exactly at the third tier, starting in the field', async () => {
    let confirmed = 0
    render(
      <Alert
        open
        title="Remove the host?"
        confirm="Remove host"
        tone="danger"
        typeToConfirm="mason-host-1"
        onConfirm={() => confirmed++}
        onCancel={() => undefined}
      />,
    )
    const field = screen.getByRole('textbox', {
      name: /Type mason-host-1 to confirm/,
    })
    assert(document.activeElement === field)
    const confirm = screen.getByRole('button', { name: 'Remove host' })
    assert.equal((confirm as HTMLButtonElement).disabled, true)
    fireEvent.change(field, { target: { value: 'mason-host' } })
    assert.equal((confirm as HTMLButtonElement).disabled, true)
    fireEvent.change(field, { target: { value: 'mason-host-1 ' } })
    assert.equal((confirm as HTMLButtonElement).disabled, false)
    await act(async () => confirm.click())
    assert.equal(confirmed, 1)
    assert.equal((field as HTMLInputElement).value, '')
  })

  it('confirms a plain action with the primary button', () => {
    render(
      <Alert
        open
        title="Save?"
        confirm="Save"
        busy
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    )
    const save = screen.getByRole('button', { name: 'Save' })
    assert.match(save.className, /m-btn--primary/)
    assert.equal(save.getAttribute('aria-busy'), 'true')
  })
})

describe('Menus', () => {
  const ran: string[] = []
  const entries = (checked: string): MenuEntry[] => [
    { kind: 'label', content: <strong>Paul</strong> },
    { kind: 'separator' },
    { kind: 'item', label: 'Your account', icon: 'person', to: '/account' },
    {
      kind: 'item',
      label: 'Dark',
      checked: checked === 'Dark',
      run: () => ran.push('Dark'),
    },
    {
      kind: 'item',
      label: 'Light',
      checked: checked === 'Light',
      run: () => ran.push('Light'),
    },
    {
      kind: 'item',
      label: 'Delete',
      danger: true,
      run: () => ran.push('Delete'),
    },
  ]
  const renderMenu = (): void => {
    render(
      <MemoryRouter>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <Menu
                  label="Account"
                  entries={entries('Dark')}
                  trigger={<span>P</span>}
                  triggerLabel="Your account"
                />
                <p>Outside</p>
              </>
            }
          />
          <Route path="/account" element={<h1>Account page</h1>} />
        </Routes>
      </MemoryRouter>,
    )
  }
  const items = (): HTMLElement[] => [
    ...document.querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  ]
  afterEach(() => {
    ran.length = 0
  })

  it('opens from its button onto the first item; arrows, Home and End move; Esc closes back to the button', async () => {
    renderMenu()
    const button = screen.getByRole('button', { name: 'Your account' })
    assert.equal(button.getAttribute('aria-haspopup'), 'menu')
    await act(async () => button.click())
    const menu = screen.getByRole('menu', { name: 'Account' })
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    assert.equal(button.getAttribute('aria-controls'), menu.id)
    assert(document.activeElement === items()[0])
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    assert(document.activeElement === items()[1])
    fireEvent.keyDown(menu, { key: 'End' })
    assert(document.activeElement === items()[3])
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    assert(document.activeElement === items()[0])
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    assert(document.activeElement === items()[3])
    fireEvent.keyDown(menu, { key: 'Home' })
    assert(document.activeElement === items()[0])
    const dark = screen.getByRole('menuitemradio', { name: 'Dark' })
    assert.equal(dark.getAttribute('aria-checked'), 'true')
    assert.equal(
      screen
        .getByRole('menuitemradio', { name: 'Light' })
        .getAttribute('aria-checked'),
      'false',
    )
    assert.match(
      screen.getByRole('menuitem', { name: 'Delete' }).className,
      /m-menu__item--danger/,
    )
    await act(async () => fireEvent.keyDown(menu, { key: 'Escape' }))
    assert.equal(screen.queryByRole('menu'), null)
    assert(document.activeElement === button)
    await act(async () => fireEvent.keyDown(button, { key: 'ArrowDown' }))
    assert(document.activeElement === items()[0])
    await act(async () =>
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' }),
    )
    assert.equal(screen.queryByRole('menu'), null)
    fireEvent.keyDown(button, { key: 'Enter' })
  })

  it('jumps to the item typed, a letter or more, and wraps', async () => {
    renderMenu()
    await act(async () =>
      screen.getByRole('button', { name: 'Your account' }).click(),
    )
    const menu = screen.getByRole('menu')
    const realNow = Date.now
    let now = 1_000_000
    Date.now = (): number => now
    try {
      fireEvent.keyDown(menu, { key: 'd' })
      assert(
        document.activeElement ===
          screen.getByRole('menuitemradio', { name: 'Dark' }),
      )
      now += 10
      fireEvent.keyDown(menu, { key: 'e' })
      assert(
        document.activeElement ===
          screen.getByRole('menuitem', { name: 'Delete' }),
      )
      now += TYPEAHEAD_MS + 1
      fireEvent.keyDown(menu, { key: 'l' })
      assert(
        document.activeElement ===
          screen.getByRole('menuitemradio', { name: 'Light' }),
      )
      now += TYPEAHEAD_MS + 1
      fireEvent.keyDown(menu, { key: 'z' })
      assert(
        document.activeElement ===
          screen.getByRole('menuitemradio', { name: 'Light' }),
      )
      fireEvent.keyDown(menu, { key: ' ' })
    } finally {
      Date.now = realNow
    }
  })

  it('runs an item, goes where it links, and closes on a press outside', async () => {
    renderMenu()
    const button = screen.getByRole('button', { name: 'Your account' })
    await act(async () => button.click())
    await act(async () =>
      screen.getByRole('menuitemradio', { name: 'Light' }).click(),
    )
    assert.deepEqual(ran, ['Light'])
    assert(document.activeElement === button)
    await act(async () => button.click())
    await act(async () => fireEvent.mouseDown(screen.getByText('Outside')))
    assert.equal(screen.queryByRole('menu'), null)
    await act(async () => button.click())
    await act(async () => button.click())
    assert.equal(screen.queryByRole('menu'), null)
    await act(async () => button.click())
    await act(async () =>
      screen.getByRole('menuitem', { name: 'Your account' }).click(),
    )
    screen.getByRole('heading', { name: 'Account page' })
  })

  it('is an action sheet on narrow, with its title, every item and Close', async () => {
    const restore = matchMedia(narrow)
    try {
      renderMenu()
      const button = screen.getByRole('button', { name: 'Your account' })
      assert.equal(button.getAttribute('aria-haspopup'), 'dialog')
      await act(async () => button.click())
      const sheet = screen.getByRole('dialog', { name: 'Account' })
      assert(sheet.querySelector('.m-actionsheet__title strong') != null)
      const dark = screen.getByRole('button', { name: /^Dark/ })
      assert.equal(dark.getAttribute('aria-pressed'), 'true')
      assert.equal(
        screen.getByRole('button', { name: 'Delete' }).className,
        'm-actionsheet__danger',
      )
      await act(async () =>
        screen.getByRole('button', { name: 'Delete' }).click(),
      )
      assert.deepEqual(ran, ['Delete'])
      assert.equal(screen.queryByRole('dialog'), null)
      await act(async () => button.click())
      await act(async () =>
        screen.getByRole('button', { name: 'Close' }).click(),
      )
      assert.equal(screen.queryByRole('dialog'), null)
    } finally {
      restore()
    }
  })
})

describe('Popovers', () => {
  function Notifications(): JSX.Element {
    const [isOpen, setOpen] = useState(false)
    return (
      <>
        <Popover
          open={isOpen}
          onClose={() => setOpen(false)}
          title="Notifications"
          aside={<span>2</span>}
          trigger={
            <button aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
              Bell
            </button>
          }
        >
          <a href="/runs/1">Run 1 waits</a>
        </Popover>
        <button>Elsewhere</button>
      </>
    )
  }

  it('hangs below its trigger, focuses its title, and closes on Esc back to the trigger', async () => {
    render(<Notifications />)
    const bell = screen.getByRole('button', { name: 'Bell' })
    await act(async () => bell.click())
    const panel = screen.getByRole('dialog', { name: 'Notifications' })
    assert.equal(panel.className, 'm-popover')
    assert.equal(panel.parentElement!.className, 'm-anchor')
    assert(
      document.activeElement ===
        screen.getByRole('heading', { name: 'Notifications' }),
    )
    fireEvent.keyDown(panel, { key: 'a' })
    await act(async () => fireEvent.keyDown(panel, { key: 'Escape' }))
    assert.equal(screen.queryByRole('dialog'), null)
    assert(document.activeElement === bell)
  })

  it('closes when focus or a press goes elsewhere', async () => {
    render(<Notifications />)
    const bell = screen.getByRole('button', { name: 'Bell' })
    await act(async () => bell.click())
    await act(async () => fireEvent.mouseDown(screen.getByRole('link')))
    screen.getByRole('dialog')
    await act(async () =>
      screen.getByRole('button', { name: 'Elsewhere' }).focus(),
    )
    assert.equal(screen.queryByRole('dialog'), null)
    await act(async () => bell.click())
    await act(async () =>
      fireEvent.mouseDown(screen.getByRole('button', { name: 'Elsewhere' })),
    )
    assert.equal(screen.queryByRole('dialog'), null)
  })

  it('is a sheet on narrow', async () => {
    const restore = matchMedia(narrow)
    try {
      render(<Notifications />)
      await act(async () =>
        screen.getByRole('button', { name: 'Bell' }).click(),
      )
      const sheet = screen.getByRole('dialog', { name: 'Notifications' })
      assert.equal(sheet.tagName, 'DIALOG')
      await act(async () =>
        screen.getByRole('button', { name: 'Close' }).click(),
      )
      assert.equal(screen.queryByRole('dialog'), null)
    } finally {
      restore()
    }
  })
})
