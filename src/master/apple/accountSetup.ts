import type {
  CertificateKind,
  CertificateView,
} from '../../apple/certificates.js'

/**
 * Apple setup from an Apple ID. The master is signed in to Apple with the
 * Apple ID, its password and the six-digit code (the same session Xcode
 * downloads use); from there it makes the team's App Store Connect API key
 * through App Store Connect's own website calls, stores it in the `apple`
 * settings, and makes the distribution certificate with it. What it made
 * before is kept: a key named for this master whose private key is stored,
 * and certificates it holds the private key of.
 *
 * App Store Connect's website calls are not Apple's public API, so they sit
 * behind `AppleWeb`, and entering a key by hand still works when Apple
 * changes them.
 */

/** A developer team of the Apple ID, with its App Store Connect provider. */
export interface AppleWebTeam {
  id: string
  name: string
  /** None when no App Store Connect provider could be told to be this team. */
  providerId?: number
  /** Without a provider: the providers no team was found for, by name. */
  unmatched?: string[]
}

/** What Mason uses of App Store Connect's website, signed in. */
export interface AppleWeb {
  /** The teams the Apple ID belongs to: Team ID, name, App Store Connect provider. */
  teams(): Promise<AppleWebTeam[]>
  selectTeam(providerId: number): Promise<void>
  /** The selected team's App Store Connect API issuer ID. */
  issuerId(): Promise<string>
  apiKeys(): Promise<Array<{ id: string; nickname: string; active: boolean }>>
  /** Makes a team key with the Admin role; its private key can be downloaded once. */
  createApiKey(nickname: string): Promise<{ id: string }>
  /** The key's `.p8`, PEM. */
  downloadKey(id: string): Promise<string>
  revokeApiKey(id: string): Promise<void>
}

/** A request with the master's Apple session; the website's own JSON API. */
export type AppleRequest = (
  url: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: unknown
    /** A 401 refuses this call only, and leaves the session signed in. */
    keepSession?: boolean
  },
) => Promise<Response>

export class AppleWebError extends Error {}

/** A setup that stopped once its team was known, so the master can say which. */
export class AppleTeamError extends AppleWebError {
  constructor(
    readonly team: { id: string; name: string },
    message: string,
    options?: { cause: unknown },
  ) {
    super(message, options)
  }
}

/** `/olympus/v1/session`: the Apple ID's content providers, one of them current. */
interface OlympusSession {
  provider?: OlympusProvider
  availableProviders?: OlympusProvider[]
}
export interface OlympusProvider {
  providerId: number
  /** The provider's public id, which is its App Store Connect API issuer ID. */
  publicProviderId?: string
  name: string
}

const roleRefusal =
  'Apple refused: the Apple ID must be the team’s Account Holder or an Admin, and the team must have App Store Connect API access (the Account Holder requests it in Users and Access, Integrations)'
const sessionEnded = 'The Apple session ended: sign in with the Apple ID again'

/** Apple's own words for a refusal, when its answer carries them. */
function appleReason(text: string): string {
  try {
    const body = JSON.parse(text) as {
      errors?: Array<{ title?: string; detail?: string }>
      serviceErrors?: Array<{ message?: string }>
    }
    const first = body.errors?.[0]
    const words =
      first != null
        ? [first.title, first.detail].filter(Boolean).join(': ')
        : (body.serviceErrors?.[0]?.message ?? '')
    return words === '' ? '' : `: ${words.slice(0, 300)}`
  } catch {
    return ''
  }
}

/**
 * App Store Connect's website as it answers a signed-in Apple ID, with the
 * developer site for Team IDs. Each takes its own body type: olympus JSON,
 * iris JSON:API, and the developer site a form.
 */
export class AppStoreConnectWeb implements AppleWeb {
  constructor(
    private readonly request: AppleRequest,
    private readonly base = 'https://appstoreconnect.apple.com',
    private readonly developer = 'https://developer.apple.com',
  ) {}

  private async json<T>(
    route: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const site = route.startsWith('/services-account/')
      ? this.developer
      : this.base
    const type = route.startsWith('/iris/')
      ? 'application/vnd.api+json'
      : route.startsWith('/services-account/')
        ? 'application/x-www-form-urlencoded'
        : 'application/json'
    const response = await this.request(`${site}${route}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.api+json, application/json',
        ...(init.body == null ? {} : { 'Content-Type': type }),
        'X-Csrf-Itc': 'itc',
      },
    })
    const text = await response.text()
    if (response.status === 401 || response.status === 403)
      throw new AppleWebError(
        response.status === 403 ? roleRefusal : sessionEnded,
      )
    if (!response.ok)
      throw new AppleWebError(
        `App Store Connect ${init.method ?? 'GET'} ${route.split('?')[0]}: ${response.status}`,
      )
    return (text === '' ? {} : JSON.parse(text)) as T
  }

  private async session(): Promise<OlympusSession> {
    return await this.json<OlympusSession>('/olympus/v1/session')
  }

  async teams(): Promise<AppleWebTeam[]> {
    const providers = (await this.session()).availableProviders ?? []
    // The developer site has the Team IDs, by much the same names.
    const developer = await this.json<{
      teams?: Array<{ teamId: string; name: string }>
    }>('/services-account/QH65B2/account/listTeams.action', {
      method: 'POST',
      body: '',
    })
    return matchTeams(providers, developer.teams ?? [])
  }

  /**
   * Switches the session's current team, as App Store Connect's own page
   * does. A refused switch fails this team's setup and leaves the session
   * signed in: the session read just before it answered.
   */
  async selectTeam(providerId: number): Promise<void> {
    if ((await this.session()).provider?.providerId === providerId) return
    const response = await this.request(`${this.base}/olympus/v1/session`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'olympus-ui',
        'X-Csrf-Itc': 'itc',
        Origin: this.base,
        Referer: `${this.base}/`,
      },
      body: { provider: { providerId } },
      keepSession: true,
    })
    const text = await response.text()
    if (!response.ok) {
      // A session Apple no longer takes ends here, as any other call's would.
      if (response.status === 401) await this.session()
      const reason = appleReason(text)
      throw new AppleWebError(
        response.status === 403 && reason === ''
          ? roleRefusal
          : `App Store Connect refused to switch the session to this team (${response.status}${reason})`,
      )
    }
    if ((await this.session()).provider?.providerId !== providerId)
      throw new AppleWebError(
        'App Store Connect did not switch the session to this team',
      )
  }

  async issuerId(): Promise<string> {
    const issuer = (await this.session()).provider?.publicProviderId
    if (issuer == null)
      throw new AppleWebError(
        'App Store Connect did not say the team’s issuer ID',
      )
    return issuer
  }

  async apiKeys(): Promise<
    Array<{ id: string; nickname: string; active: boolean }>
  > {
    const keys = await this.json<{
      data?: Array<{
        id: string
        attributes?: { nickname?: string; isActive?: boolean }
      }>
    }>('/iris/v1/apiKeys?limit=200')
    return (keys.data ?? []).map((key) => ({
      id: key.id,
      nickname: key.attributes?.nickname ?? '',
      active: key.attributes?.isActive !== false,
    }))
  }

  async createApiKey(nickname: string): Promise<{ id: string }> {
    const made = await this.json<{ data: { id: string } }>('/iris/v1/apiKeys', {
      method: 'POST',
      body: {
        data: {
          type: 'apiKeys',
          attributes: {
            nickname,
            roles: ['ADMIN'],
            allAppsVisible: true,
            keyType: 'PUBLIC_API',
          },
        },
      },
    })
    return { id: made.data.id }
  }

  async downloadKey(id: string): Promise<string> {
    const key = await this.json<{
      data?: { attributes?: { privateKey?: string } }
    }>(`/iris/v1/apiKeys/${encodeURIComponent(id)}?fields[apiKeys]=privateKey`)
    const encoded = key.data?.attributes?.privateKey
    if (encoded == null)
      throw new AppleWebError(
        'App Store Connect no longer offers this key’s private key; it is replaced on the next setup',
      )
    const text = Buffer.from(encoded, 'base64').toString('utf8')
    return text.includes('BEGIN PRIVATE KEY') ? text : encoded
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.json(`/iris/v1/apiKeys/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        data: { type: 'apiKeys', id, attributes: { isActive: false } },
      },
    })
  }
}

/** Company suffixes one site may carry and the other leave out. */
const companySuffixes = new Set([
  'inc',
  'incorporated',
  'llc',
  'pllc',
  'ltd',
  'limited',
  'corp',
  'corporation',
  'co',
  'company',
  'gmbh',
  'ag',
  'sa',
  'sas',
  'sarl',
  'srl',
  'spa',
  'bv',
  'nv',
  'pty',
  'plc',
  'lp',
  'llp',
  'ab',
  'oy',
  'kk',
])

/**
 * A team's name with case, accents, punctuation and company suffixes set
 * aside; letters of any script stay, kana with their voicing marks. A name of only punctuation has the
 * empty key, which pairs with nothing.
 */
export function teamNameKey(name: string): string {
  const words = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
  while (words.length > 1 && companySuffixes.has(words[words.length - 1]!))
    words.pop()
  return words.join(' ')
}

/**
 * Pairs App Store Connect's providers with the developer site's teams, which
 * Apple names each on its own: by the same name, then by the same name with
 * case, punctuation and company suffixes set aside, then a provider and a
 * team that are the only ones left. A name pairs only when it picks out one
 * of each. A team left without a provider is still listed, so its setup can
 * say why. Two left over that are not one team cannot make a key in the
 * wrong account: making one takes the Admin role in the provider's team,
 * and an Admin is a member of its developer team, so that team is listed.
 */
export function matchTeams(
  providers: OlympusProvider[],
  teams: Array<{ teamId: string; name: string }>,
): AppleWebTeam[] {
  const paired = new Map<string, OlympusProvider>()
  const left = (): {
    providers: OlympusProvider[]
    teams: Array<{ teamId: string; name: string }>
  } => {
    const taken = new Set(paired.values())
    return {
      providers: providers.filter((provider) => !taken.has(provider)),
      teams: teams.filter((team) => !paired.has(team.teamId)),
    }
  }
  for (const key of [(name: string): string => name, teamNameKey]) {
    const free = left()
    for (const team of free.teams) {
      if (key(team.name) === '') continue
      const named = free.providers.filter(
        (provider) => key(provider.name) === key(team.name),
      )
      const alike = free.teams.filter(
        (other) => key(other.name) === key(team.name),
      )
      if (named.length === 1 && alike.length === 1)
        paired.set(team.teamId, named[0]!)
    }
  }
  const last = left()
  if (last.providers.length === 1 && last.teams.length === 1)
    paired.set(last.teams[0]!.teamId, last.providers[0]!)
  const unmatched = left().providers.map((provider) => provider.name)
  return teams.map((team) => {
    const provider = paired.get(team.teamId)
    return provider == null
      ? { id: team.teamId, name: team.name, unmatched }
      : {
          id: team.teamId,
          name: provider.name,
          providerId: provider.providerId,
        }
  })
}

/** One step's outcome, as the Apple page shows it. */
export interface SetupResult {
  team: { id: string; name: string }
  key: 'created' | 'kept' | 'replaced'
  keyId: string
  certificate: 'created' | 'kept'
}

export interface AppleSetupOptions {
  /** The website, while the master is signed in to Apple. */
  web: () => AppleWeb | undefined
  /** Why it is not, as the Apple session says (its sign-in lapsed, say). */
  signedOut?: () => string | undefined
  /** The `apple` settings' team keys. */
  teamKey: (
    team: string,
  ) => { keyId: string; createdByMason?: true } | undefined
  /** Marks the team's stored key as made by Mason, keeping the key. */
  markTeamKeyMason?: (team: string) => Promise<void>
  saveTeamKey: (
    team: string,
    key: {
      issuerId: string
      keyId: string
      privateKey: string
      name: string
      /** Mason made the key (setup, or "Make this master its own key"). */
      createdByMason?: true
    },
  ) => Promise<void>
  /** A certificate the master holds the private key of, and making one. */
  certificate: (
    team: string,
    kind: CertificateKind,
  ) => CertificateView | undefined
  createCertificate: (
    team: string,
    kind: CertificateKind,
  ) => Promise<CertificateView>
  /** The team's distribution certificates at Apple, for a limit's message. */
  appleCertificates: (team: string) => Promise<string[]>
  /** The master's fingerprint: its key is named `Mason <first 8>`. */
  fingerprint: string
  now?: () => number
  /** Each read of the Apple ID's teams, whoever made it. */
  onTeams?: (teams: SetupTeam[]) => void
  /** Teams disconnected from this master: nothing is made at Apple for them. */
  disconnected?: () => string[]
}

/** Why a disconnected team is left alone, as a setup or own-key refusal says it. */
export const disconnectedMessage = (team: string): string =>
  `${team} is disconnected from this master: connect it in Settings → Apple before setting it up`

/** A team of the Apple ID, as setup offers it. */
export interface SetupTeam {
  id: string
  name: string
  /**
   * False for a team App Store Connect lists no provider for, so nothing
   * but adding the Apple ID to the team there sets it up. A team left
   * unpaired among providers of unlike names is listed: its setup says
   * what to do.
   */
  connect: boolean
  /** Paired with its App Store Connect provider, so setup can switch to it. */
  paired: boolean
}

export class AppleSetup {
  private listing: { at: number; teams: Promise<SetupTeam[]> } | undefined
  constructor(private readonly options: AppleSetupOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** The teams as setup offers them, told to `onTeams` as each read lands. */
  private listed(teams: AppleWebTeam[]): SetupTeam[] {
    const out = teams.map(({ id, name, providerId, unmatched }) => ({
      id,
      name,
      connect: providerId != null || (unmatched ?? []).length > 0,
      paired: providerId != null,
    }))
    this.options.onTeams?.(out)
    return out
  }

  private web(): AppleWeb {
    const web = this.options.web()
    if (web == null)
      throw new AppleWebError(
        this.options.signedOut?.() ?? 'Sign in with the Apple ID first',
      )
    return web
  }

  /** The key this master names for itself. */
  get keyName(): string {
    return `Mason ${this.options.fingerprint.replace(/^mldsa65:/, '').slice(0, 8)}`
  }

  /** The Apple ID's teams; `connect` is false for one App Store Connect does not list. */
  async teams(): Promise<SetupTeam[]> {
    const teams = this.web()
      .teams()
      .then((listed) => this.listed(listed))
    this.listing = { at: this.now(), teams }
    teams.catch(() => {
      if (this.listing?.teams === teams) this.listing = undefined
    })
    return await teams
  }

  /**
   * The teams as last read, if within `ms`, else read again; reads at once
   * share one. For pages read again and again, so Apple is not.
   */
  async recentTeams(ms: number): Promise<SetupTeam[]> {
    this.web()
    const listing = this.listing
    if (listing != null && this.now() - listing.at < ms)
      return await listing.teams
    return await this.teams()
  }

  /**
   * Sets a team up: its API key and its distribution certificate. With one
   * team, that team; with several, the one named.
   */
  async setup(teamId?: string): Promise<SetupResult> {
    const web = this.web()
    const teams = await web.teams()
    this.listed(teams)
    // With no team named, the one App Store Connect lists.
    const listed = teams.filter((entry) => entry.providerId != null)
    const team =
      teamId == null
        ? listed.length === 1
          ? listed[0]
          : undefined
        : teams.find((entry) => entry.id === teamId)
    if (team == null)
      throw new AppleWebError(
        teams.length === 0
          ? 'This Apple ID belongs to no developer team'
          : teamId == null
            ? 'Choose the team to set up'
            : `This Apple ID is not in team ${teamId}`,
      )
    if (this.options.disconnected?.().includes(team.id) === true)
      throw new AppleWebError(disconnectedMessage(team.name))
    try {
      return await this.setupTeam(web, team)
    } catch (error) {
      throw new AppleTeamError(
        { id: team.id, name: team.name },
        (error as Error).message,
        { cause: error },
      )
    }
  }

  /**
   * Makes, downloads and stores a new key, marked as made by Mason, then
   * revokes this master's earlier keys: a failure before the new key is
   * stored leaves the stored key, and every earlier one, as they were.
   * The team is already selected.
   */
  private async newKey(
    web: AppleWeb,
    team: AppleWebTeam,
    earlier: Array<{ id: string }>,
  ): Promise<string> {
    const made = await web.createApiKey(this.keyName)
    const privateKey = await web.downloadKey(made.id)
    await this.options.saveTeamKey(team.id, {
      issuerId: await web.issuerId(),
      keyId: made.id,
      privateKey,
      name: team.name,
      createdByMason: true,
    })
    for (const old of earlier)
      if (old.id !== made.id) await web.revokeApiKey(old.id)
    return made.id
  }

  /**
   * Gives the team a key of this master's own, in place of one entered by
   * hand that another master may share: only this master's earlier
   * `Mason <fp>` keys are revoked, and the stored key is replaced whether
   * or not it still works.
   */
  async ownKey(
    teamId: string,
  ): Promise<{ team: { id: string; name: string }; keyId: string }> {
    const web = this.web()
    const teams = await web.teams()
    this.listed(teams)
    const team = teams.find((entry) => entry.id === teamId)
    if (team == null)
      throw new AppleWebError(`This Apple ID is not in team ${teamId}`)
    if (this.options.disconnected?.().includes(team.id) === true)
      throw new AppleWebError(disconnectedMessage(team.name))
    if (team.providerId == null)
      throw new AppleWebError(
        `App Store Connect lists no team for ${team.name} to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access first`,
      )
    await web.selectTeam(team.providerId)
    const mine = (await web.apiKeys()).filter(
      (key) => key.active && key.nickname === this.keyName,
    )
    const keyId = await this.newKey(web, team, mine)
    return { team: { id: team.id, name: team.name }, keyId }
  }

  /**
   * The names App Store Connect gives each team's API keys, by key ID, for
   * the teams asked: Apple lists only the selected team's keys, so each is
   * selected in turn. A team with no provider, or whose keys could not be
   * read, has no entry.
   */
  async keyNames(
    teamIds: string[],
  ): Promise<Record<string, Record<string, string>>> {
    const out: Record<string, Record<string, string>> = {}
    if (teamIds.length === 0) return out
    const web = this.web()
    const teams = await web.teams()
    this.listed(teams)
    for (const id of teamIds) {
      const team = teams.find((entry) => entry.id === id)
      if (team?.providerId == null) continue
      try {
        await web.selectTeam(team.providerId)
        out[id] = Object.fromEntries(
          (await web.apiKeys()).map((key) => [key.id, key.nickname]),
        )
      } catch {
        // This team's keys are unknown; the others are still read.
      }
    }
    return out
  }

  private async setupTeam(
    web: AppleWeb,
    team: AppleWebTeam,
  ): Promise<SetupResult> {
    if (team.providerId == null)
      throw new AppleWebError(
        (team.unmatched ?? []).length === 0
          ? `App Store Connect lists no team for ${team.name} to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access, then check signing again`
          : `App Store Connect names this Apple ID’s other teams ${team.unmatched!.join(', ')}, and none is plainly ${team.name}; store the team’s App Store Connect key with mason settings set apple`,
      )
    await web.selectTeam(team.providerId)
    // The key: this master's, kept while its private key is stored here.
    const listed = (await web.apiKeys()).filter((key) => key.active)
    const keys = listed.filter((key) => key.nickname === this.keyName)
    const stored = this.options.teamKey(team.id)
    let key: SetupResult['key'] = 'created'
    let keyId = stored?.keyId
    // This master's key, or one a person entered by hand that still works.
    const kept = listed.find((entry) => entry.id === stored?.keyId)
    if (stored != null && kept != null) {
      key = 'kept'
      // A key this master made before Mason marked its own: marked now.
      if (kept.nickname === this.keyName && stored.createdByMason !== true)
        await this.options.markTeamKeyMason?.(team.id)
    } else {
      if (keys.length > 0) key = 'replaced'
      keyId = await this.newKey(web, team, keys)
    }
    // The certificate: one the master holds, or a new one made with the key.
    let certificate: SetupResult['certificate'] = 'kept'
    if (this.options.certificate(team.id, 'distribution') == null) {
      try {
        await this.options.createCertificate(team.id, 'distribution')
      } catch (error) {
        // Apple's limit is the team's to resolve; nothing is revoked here.
        if (
          !/limit|maximum|already have a current/i.test(
            (error as Error).message,
          )
        )
          throw error
        const existing = await this.options
          .appleCertificates(team.id)
          .catch((): string[] => [])
        throw new AppleWebError(
          `Apple allows no more distribution certificates for ${team.name}: ${existing.join(', ') || 'see Certificates in the Apple Developer site'}. Revoke one there that no one uses, or import its .p12 on the Apple page, then check signing again.`,
        )
      }
      certificate = 'created'
    }
    return {
      team: { id: team.id, name: team.name },
      key,
      keyId: keyId!,
      certificate,
    }
  }
}
