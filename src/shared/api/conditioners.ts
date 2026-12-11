// UDM conditioners (the Nodes page's UDM conditioners section, and
// NodeEditor's shaping picker): the gateways a master paired with a
// `masonudm1:` key, as `GET /api/v2/conditioners` lists them, and the answer
// `POST /api/v2/nodes` gives such a key.
import {
  asArray,
  asBoolean,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  type Cleaner,
} from 'cleaners'

/** `GET /api/v2/conditioners`: the paired conditioners. */
export const CONDITIONERS_PATH = '/api/v2/conditioners'
/** `PATCH|DELETE /api/v2/conditioners/:id`: rename or remove one. */
export const conditionerPath = (id: number): string =>
  `${CONDITIONERS_PATH}/${id}`

/** A UDM conditioner's pairing key starts with this; a node's with `mason1:`. */
export const CONDITIONER_KEY_PREFIX = 'masonudm1:'
/** The port a conditioner listens on unless its setup was given `--port`. */
export const CONDITIONER_PORT = 10443
/** The `kind` of `POST /api/v2/nodes`' answer to a `masonudm1:` key. */
export const CONDITIONER_KIND = 'udm-conditioner'

/** One bridge a conditioner shapes, from its signed health. */
export interface ConditionerInterface {
  name: string
  /** The label setup was given (the test network's SSID), if any. */
  ssid?: string | null
  /** The bridge exists on the gateway. */
  present: boolean
  /** Its shaping tree is in place. */
  hooked: boolean
}

/** A paired conditioner, as the API and the control socket list it. */
export interface ConditionerView {
  id: number
  name: string
  host: string
  port: number
  certHash: string
  /** From the last signed health (or the pairing). */
  version: string | null
  interfaces: unknown[] | null
  /** Devices it shapes now, and how many it can, from the last health this master read since it started. */
  activeCount: number | null
  maxSlots: number | null
  addedAt: number
  lastSeen: number | null
  /** Why the last health poll failed; null once one succeeds. */
  lastError: string | null
}

/** `POST /api/v2/nodes`' answer to a conditioner key. */
export interface ConditionerPaired {
  kind: typeof CONDITIONER_KIND
  conditioner: Pick<
    ConditionerView,
    'id' | 'name' | 'host' | 'port' | 'certHash' | 'version'
  >
}

/** Whether a pairing key is a conditioner's, as it is typed. */
export const isConditionerKey = (key: unknown): boolean =>
  typeof key === 'string' && key.trim().startsWith(CONDITIONER_KEY_PREFIX)

const asNumberOrNull = asEither(asNumber, asNull)
const asStringOrNull = asEither(asString, asNull)

/** An interface as health reports it; one that does not read is left out by `conditionerInterfaces`. */
export const asConditionerInterface = asObject<ConditionerInterface>({
  name: asString,
  ssid: asOptional(asStringOrNull),
  present: asBoolean,
  hooked: asBoolean,
})

/** The interfaces of a view that read as such. */
export const conditionerInterfaces = (
  view: Pick<ConditionerView, 'interfaces'>,
): ConditionerInterface[] =>
  (view.interfaces ?? []).flatMap((raw) => {
    const item = asMaybe(asConditionerInterface)(raw)
    return item == null ? [] : [item]
  })

export const asConditionerView = asObject<ConditionerView>({
  id: asNumber,
  name: asString,
  host: asString,
  port: asNumber,
  certHash: asString,
  version: asStringOrNull,
  interfaces: asEither(asArray(asUnknown), asNull),
  activeCount: asOptional(asNumberOrNull, null),
  maxSlots: asOptional(asNumberOrNull, null),
  addedAt: asNumber,
  lastSeen: asNumberOrNull,
  lastError: asStringOrNull,
})
export const asConditionerViews = asArray(asConditionerView)

/** `POST /api/v2/nodes`' answer: a conditioner's by its `kind`, else a node's name. */
export const asPairAnswer: Cleaner<{ name?: string | undefined }> = (raw) => {
  const paired = asMaybe(
    asObject({
      kind: asValue(CONDITIONER_KIND),
      conditioner: asObject({ name: asString }),
    }),
  )(raw)
  if (paired != null) return { name: paired.conditioner.name }
  return asObject({ name: asOptional(asString) })(raw)
}
