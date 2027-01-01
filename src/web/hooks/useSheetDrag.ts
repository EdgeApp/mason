// A bottom sheet under a finger: it follows a drag of its head down, and
// says when one is let go far enough to close it. `Sheet` and `SidePane`
// share it; each draws its own way in, back and out.
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from 'react'

/** How far a bottom sheet must be dragged down to close. */
export const DRAG_TO_CLOSE = 80

export interface SheetDrag {
  /** For the sheet itself: where the finger has it, and whether it is held or was let go short. */
  surface: {
    style: CSSProperties | undefined
    'data-dragging': '' | undefined
    'data-returned': '' | undefined
  }
  /** For the head, by which it is dragged. */
  handle: Record<
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel',
    (event: PointerEvent<HTMLElement>) => void
  >
}

export function useSheetDrag({
  enabled,
  open,
  onClose,
  onKept,
}: {
  /** Whether it is a bottom sheet now. */
  enabled: boolean
  open: boolean
  /** Let go far enough: it leaves from where the drag left it. */
  onClose: () => void
  /** In place of `onClose`, for a sheet that may not close yet: it goes back to rest. */
  onKept?: (() => void) | undefined
}): SheetDrag {
  const [drag, setDrag] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [returned, setReturned] = useState(false)
  const start = useRef<number | null>(null)
  // A sheet opens where it rests, whatever its last close left.
  useLayoutEffect(() => {
    if (!open) return
    setDrag(0)
    setReturned(false)
  }, [open])
  const release = (): void => {
    if (start.current == null) return
    start.current = null
    setDragging(false)
    if (drag > DRAG_TO_CLOSE && onKept == null) {
      onClose()
      return
    }
    if (drag > 0) {
      setDrag(0)
      setReturned(true)
    }
    if (drag > DRAG_TO_CLOSE) onKept?.()
  }
  return {
    surface: {
      style:
        drag > 0
          ? ({
              transform: `translateY(${drag}px)`,
              '--m-drag': `${drag}px`,
            } as CSSProperties)
          : undefined,
      'data-dragging': dragging ? '' : undefined,
      'data-returned': returned ? '' : undefined,
    },
    handle: {
      onPointerDown: (event): void => {
        if (!enabled) return
        start.current = event.clientY
        setDragging(true)
        setReturned(false)
      },
      onPointerMove: (event): void => {
        if (start.current == null) return
        setDrag(Math.max(0, event.clientY - start.current))
      },
      onPointerUp: release,
      onPointerCancel: release,
    },
  }
}
