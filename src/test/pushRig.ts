import { DatabaseSync } from 'node:sqlite'
import { MasterDatabase } from '../master/database.js'
import { People } from '../master/people.js'
import type { PushOptions } from '../master/push/endpoints.js'
import { PushSender } from '../master/push/sender.js'
import {
  PUSH_AREA,
  PushSubscriptions,
  subscriptionId,
  webPushArea,
} from '../master/push/subscriptions.js'
import { localOperator } from '../master/roles.js'
import { Settings } from '../master/settings.js'
import type { Role } from '../shared/permissions.js'
import { FakeClock } from './fakeClock.js'
import type { FakeBrowser, FakePushService } from './fakePushService.js'

/** A master's push queue on a clock the test moves, sending to a fake push service. */
export class PushRig {
  readonly clock = new FakeClock()
  readonly database: MasterDatabase
  readonly people: People
  readonly logs: string[] = []
  readonly options: PushOptions
  subscriptions!: PushSubscriptions
  sender!: PushSender

  constructor(
    readonly service: FakePushService,
    start: number,
    options: PushOptions = {},
  ) {
    this.clock.time = start
    service.now = (): number => this.clock.now()
    this.database = new MasterDatabase(new DatabaseSync(':memory:'), () =>
      this.clock.now(),
    )
    this.people = new People(this.database)
    this.options = {
      services: [service.origin],
      ca: service.certificate.cert,
      clock: this.clock,
      ...options,
    }
    this.boot()
  }

  /** A master's start on the same database, after `sender.stop()` or a crash. */
  boot(): void {
    const settings = new Settings(this.database)
    settings.register(PUSH_AREA, webPushArea)
    this.subscriptions = new PushSubscriptions(
      this.database,
      settings,
      this.options,
    )
    this.sender = new PushSender({
      master: this.database,
      subscriptions: this.subscriptions,
      push: this.options,
      log: (line): void => void this.logs.push(line),
    })
    this.sender.start()
  }

  /** A person with that role, by name. */
  async person(username: string, role: Role = 'manager'): Promise<number> {
    const { id } = await this.people.create(localOperator, {
      name: username,
      username,
      role,
      emails: [`${username}@example.test`],
    })
    return id
  }

  /** One more browser of a person's, turned on. */
  turnOn(accountId: number, browser = this.service.subscribe()): FakeBrowser {
    this.subscriptions.put(
      { actor: localOperator, accountId, session: `s${accountId}` },
      browser,
    )
    return browser
  }

  /** What a browser was sent, or is due: `<occasion> <state>`, oldest occasion first. */
  deliveries(browser: FakeBrowser): string[] {
    return this.database.db
      .prepare(
        'SELECT occasion,state FROM push_deliveries WHERE subscription=? ORDER BY substr(occasion,1,7),CAST(substr(occasion,9) AS INTEGER)',
      )
      .all(subscriptionId(browser.endpoint))
      .map((row) => `${row.occasion} ${row.state}`)
  }

  /** Once nothing is being sent and nothing due now is left. */
  async settled(): Promise<void> {
    const busy = this.database.db.prepare(
      "SELECT COUNT(*) n FROM push_deliveries WHERE state='sending' OR (state='due' AND due_at<=?)",
    )
    const deadline = Date.now() + 8_000
    // The sender looks at its queue in a turn of its own after each change.
    for (let quiet = 0; quiet < 3; ) {
      await new Promise((resolve) => setImmediate(resolve))
      quiet = busy.get(this.clock.now())!.n === 0 ? quiet + 1 : 0
      if (Date.now() > deadline) throw new Error('The push queue never settled')
    }
  }

  /** Moves the clock, in steps a due message is sent at, and waits for each. */
  async advance(ms: number): Promise<void> {
    this.clock.advance(ms)
    await this.settled()
  }
}
