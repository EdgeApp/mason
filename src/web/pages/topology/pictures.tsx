// What each object on the map looks like: line drawings of Mason's own, on
// its theme's colours, with a platform's mark where a thing has one. None is
// a picture of a maker's product.
import type { CSSProperties, JSX, ReactNode } from 'react'
import { PlatformMark, type PlatformMarkName } from '../../ui/PlatformMark.js'

export type PictureName =
  | 'master'
  | 'mac'
  | 'windows'
  | 'server'
  | 'host'
  | 'cloud'
  | 'iphone'
  | 'android'
  | 'ipad'
  | 'tv'
  | 'simulator'
  | 'emulator'
  | 'macScreen'
  | 'device'
  | 'browser'
  | 'browserPool'
  | 'vm'
  | 'vmPool'

interface Drawing {
  shapes: ReactNode
  /** A platform's mark on it: where its middle is and how wide, on the drawing's 48 by 48. */
  mark?: { name: PlatformMarkName; x: number; y: number; size: number }
}

/** A filled shape and a bare line, by the classes that colour them. */
const FILL = 'm-topology__fill'
const LINE = 'm-topology__stroke'

/** The corners of a frame, around something that is not a real device. */
const frame = (
  <path
    className={LINE}
    d="M3 10V5.5A2.5 2.5 0 0 1 5.5 3H10M38 3h4.5A2.5 2.5 0 0 1 45 5.5V10M45 38v4.5a2.5 2.5 0 0 1-2.5 2.5H38M10 45H5.5A2.5 2.5 0 0 1 3 42.5V38"
  />
)

const DRAWINGS: Record<Exclude<PictureName, 'master'>, Drawing> = {
  mac: {
    shapes: (
      <>
        <rect className={FILL} x="3" y="4" width="42" height="31" rx="3.5" />
        <path className={LINE} d="M19 35l-1.5 6h13L29 35M13 43h22" />
      </>
    ),
    mark: { name: 'apple', x: 24, y: 19, size: 21 },
  },
  windows: {
    shapes: (
      <>
        <rect className={FILL} x="3" y="4" width="42" height="31" rx="3" />
        <path className={LINE} d="M24 35v7M14 43h20" />
      </>
    ),
    mark: { name: 'windows', x: 24, y: 19.5, size: 17 },
  },
  server: {
    shapes: (
      <>
        <rect className={FILL} x="6" y="3" width="36" height="42" rx="4" />
        <path className={LINE} d="M6 13.5h36M12 8.3h.1M28 8.3h8" />
      </>
    ),
    mark: { name: 'linux', x: 24, y: 29, size: 25 },
  },
  host: {
    shapes: (
      <>
        <circle className={FILL} cx="24" cy="24" r="18" />
        <path
          className={LINE}
          d="M6 24h36M24 6c-13 12-13 24 0 36M24 6c13 12 13 24 0 36"
        />
      </>
    ),
  },
  cloud: {
    shapes: (
      <path
        className={FILL}
        d="M14 38a10 10 0 0 1-1.5-19.9A13 13 0 0 1 37.5 21 8.7 8.7 0 0 1 36 38z"
      />
    ),
  },
  iphone: {
    shapes: (
      <>
        <rect className={FILL} x="12" y="2.5" width="24" height="43" rx="5.5" />
        <path className={LINE} d="M21.5 8h5" />
      </>
    ),
    mark: { name: 'apple', x: 24, y: 25, size: 16 },
  },
  android: {
    shapes: (
      <>
        <rect className={FILL} x="12" y="2.5" width="24" height="43" rx="3.5" />
        <path className={LINE} d="M24 8h.1" />
      </>
    ),
    mark: { name: 'android', x: 24, y: 25, size: 20 },
  },
  ipad: {
    shapes: (
      <rect className={FILL} x="7" y="3" width="34" height="42" rx="4.5" />
    ),
    mark: { name: 'apple', x: 24, y: 23.5, size: 19 },
  },
  tv: {
    shapes: (
      <>
        <rect className={FILL} x="3" y="5" width="42" height="29" rx="2.5" />
        <rect className={LINE} x="16" y="38.5" width="16" height="5" rx="1.8" />
      </>
    ),
    mark: { name: 'apple', x: 24, y: 19, size: 19 },
  },
  simulator: {
    shapes: (
      <>
        {frame}
        <rect className={FILL} x="13" y="6.5" width="22" height="35" rx="5" />
      </>
    ),
    mark: { name: 'apple', x: 24, y: 23.5, size: 15 },
  },
  emulator: {
    shapes: (
      <>
        {frame}
        <rect className={FILL} x="13" y="6.5" width="22" height="35" rx="3" />
      </>
    ),
    mark: { name: 'android', x: 24, y: 24, size: 18 },
  },
  macScreen: {
    shapes: (
      <>
        <path
          className={FILL}
          d="M9 6h30a2 2 0 0 1 2 2v26H7V8a2 2 0 0 1 2-2z"
        />
        <path className={LINE} d="M2.5 40h43" />
      </>
    ),
    mark: { name: 'apple', x: 24, y: 20, size: 18 },
  },
  device: {
    shapes: (
      <>
        <rect className={FILL} x="12" y="2.5" width="24" height="43" rx="4" />
        <path className={LINE} d="M21.5 39.5h5" />
      </>
    ),
  },
  browser: {
    shapes: (
      <>
        <rect className={FILL} x="4" y="7" width="40" height="34" rx="4" />
        <path className={LINE} d="M4 16h40M10 11.6h.1M15 11.6h.1" />
      </>
    ),
  },
  browserPool: {
    shapes: (
      <>
        <path
          className={LINE}
          d="M12 8V6.5A2.5 2.5 0 0 1 14.5 4h27A2.5 2.5 0 0 1 44 6.5v23a2.5 2.5 0 0 1-2.5 2.5H40"
        />
        <rect className={FILL} x="4" y="13" width="34" height="30" rx="3.5" />
        <path className={LINE} d="M4 21.5h34M9.5 17.3h.1M14 17.3h.1" />
      </>
    ),
  },
  vm: {
    shapes: (
      <>
        <path className={FILL} d="M24 4l17.5 10v20L24 44 6.5 34V14z" />
        <path className={LINE} d="M6.5 14L24 24l17.5-10M24 24v20" />
      </>
    ),
  },
  vmPool: {
    shapes: (
      <>
        <path className={FILL} d="M24 3l10.5 6v12L24 27l-10.5-6V9z" />
        <path
          className={LINE}
          d="M13.5 9L24 15l10.5-6M24 15v12M13.5 21L3.5 27v12L14 45l10-5.7M34.5 21l10 6v12L34 45l-10-5.7M3.5 27L14 33l10-6 10 6 10.5-6M14 33v12M34 33v12M24 27v12.3"
        />
      </>
    ),
  },
}

/** A length on the drawing, as a share of its side. */
const share = (value: number): string => `${(value / 48) * 100}%`

/** An object's picture, `size` px square. It is decoration: the object's name says what it is. */
export function Picture({
  name,
  size,
}: {
  name: PictureName
  size: number
}): JSX.Element {
  if (name === 'master')
    return (
      <img
        className="m-topology__logo"
        src="/assets/logo/mason-logo-128.png"
        alt=""
        width={size}
        height={size}
        draggable={false}
      />
    )
  const { shapes, mark } = DRAWINGS[name]
  const at: CSSProperties | undefined =
    mark == null
      ? undefined
      : {
          left: share(mark.x - mark.size / 2),
          top: share(mark.y - mark.size / 2),
          fontSize: (mark.size / 48) * size,
        }
  return (
    <span className="m-topology__picture" style={{ width: size, height: size }}>
      <svg viewBox="0 0 48 48" aria-hidden="true">
        {shapes}
      </svg>
      {mark != null && (
        <span className="m-topology__pictured" style={at}>
          <PlatformMark name={mark.name} />
        </span>
      )}
    </span>
  )
}
