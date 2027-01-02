import type { DatabaseSync } from 'node:sqlite'
import type { Graph } from '../pipeline/graph.js'
import { buildsForDevice } from '../pipeline/pushTriggers.js'
import { migrate } from '../schema.js'

/**
 * The master's own tables, versioned in `meta` under `master_schema` so the
 * distribution tables can keep their `PRAGMA user_version` migrations.
 */
export const MASTER_SCHEMA = 66

const migrations: Array<(db: DatabaseSync) => void> = [
  (db): void =>
    db.exec(`
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      certificate_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('worker','host')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK(port >= 0 AND port <= 65535),
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      labels TEXT NOT NULL DEFAULT '[]',
      version TEXT NOT NULL DEFAULT '',
      added_at INTEGER NOT NULL,
      last_seen INTEGER,
      removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1))
    ) STRICT;`),
  (db): void => {
    db.exec(`
    ALTER TABLE accounts ADD COLUMN username TEXT;
    ALTER TABLE accounts ADD COLUMN password TEXT;
    ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'tester'
      CHECK(role IN ('admin','manager','developer','tester'));
    CREATE UNIQUE INDEX account_username ON accounts(username COLLATE NOCASE) WHERE username IS NOT NULL;
    CREATE TABLE account_addresses (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      method TEXT NOT NULL, email TEXT NOT NULL,
      PRIMARY KEY(account_id, method), UNIQUE(method, email)
    ) STRICT;
    ALTER TABLE audit ADD COLUMN via TEXT NOT NULL DEFAULT '';
    CREATE TABLE groups (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE group_apps (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      PRIMARY KEY(group_id, app_id)
    ) STRICT;
    CREATE TABLE group_members (
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      PRIMARY KEY(group_id, account_id)
    ) STRICT;
    CREATE TABLE api_keys_next (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, apps TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER,
      revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
      role TEXT NOT NULL CHECK(role IN ('admin','manager','developer','tester','upload')),
      projects TEXT NOT NULL DEFAULT '[]', branches TEXT NOT NULL DEFAULT '[]',
      format TEXT NOT NULL DEFAULT 'v1' CHECK(format IN ('v1','builder')),
      creator INTEGER REFERENCES accounts(id)
    ) STRICT;
    INSERT INTO api_keys_next(id,hash,name,apps,created_at,expires_at,revoked,role)
      SELECT id,hash,name,apps,created_at,expires_at,revoked,role FROM api_keys;
    DROP TABLE api_keys;
    ALTER TABLE api_keys_next RENAME TO api_keys;
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, repository TEXT NOT NULL,
      format TEXT NOT NULL CHECK(format IN ('pipeline','script')), entrypoint TEXT,
      timeout_seconds INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      position INTEGER NOT NULL DEFAULT 0, default_branch TEXT NOT NULL DEFAULT 'master',
      webhook_secret TEXT, script TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE project_apps (
      app_id INTEGER PRIMARY KEY REFERENCES apps(id),
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE project_env (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL, value TEXT NOT NULL, secret INTEGER NOT NULL DEFAULT 1 CHECK(secret IN (0,1)),
      PRIMARY KEY(project_id, name)
    ) STRICT;
    CREATE TABLE project_files (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      destination TEXT NOT NULL, contents TEXT NOT NULL, env TEXT,
      PRIMARY KEY(project_id, destination)
    ) STRICT;
    CREATE TABLE branch_rules (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, pattern TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('automatic','request')),
      PRIMARY KEY(project_id, position)
    ) STRICT;
    CREATE TABLE settings (
      area TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
    ) STRICT;
    CREATE TABLE change_log (
      revision INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('put','delete')), at INTEGER NOT NULL
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
      workflow TEXT NOT NULL DEFAULT 'build', number INTEGER NOT NULL,
      branch TEXT NOT NULL, requested_commit TEXT, commit_sha TEXT,
      trigger TEXT NOT NULL CHECK(trigger IN ('push','request','schedule','after','deviceRegistered','restart')),
      status TEXT NOT NULL, created INTEGER NOT NULL, started INTEGER, finished INTEGER,
      params TEXT NOT NULL DEFAULT '{}', request TEXT NOT NULL, token TEXT UNIQUE,
      client_ip TEXT, key_id TEXT, actor TEXT NOT NULL DEFAULT '',
      cancel INTEGER NOT NULL DEFAULT 0 CHECK(cancel IN (0,1)),
      exit_code INTEGER, result TEXT,
      UNIQUE(project_id, workflow, number)
    ) STRICT;
    CREATE INDEX jobs_queue ON jobs(status, created);
    CREATE TABLE automatic_branches (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, branch TEXT NOT NULL,
      last_checked INTEGER, observed_commit TEXT, poll_error TEXT,
      last_attempted_commit TEXT, last_successful_commit TEXT, last_job_id TEXT,
      PRIMARY KEY(project_id, branch)
    ) STRICT;
    CREATE TABLE automatic_attempts (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, branch TEXT NOT NULL,
      commit_sha TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0 CHECK(succeeded IN (0,1)),
      PRIMARY KEY(project_id, branch, commit_sha)
    ) STRICT;
    CREATE TABLE build_number_schemes (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL,
      scheme TEXT NOT NULL, PRIMARY KEY(project_id, key)
    ) STRICT;
    CREATE TABLE build_numbers (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL,
      branch TEXT NOT NULL, date_part TEXT NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(project_id, key, branch, date_part)
    ) STRICT;
    CREATE TABLE build_number_last (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL,
      branch TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project_id, key, branch)
    ) STRICT;
    CREATE TABLE build_number_reservations (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL,
      reservation TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, key, reservation)
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    ALTER TABLE nodes ADD COLUMN slots INTEGER NOT NULL DEFAULT 1 CHECK(slots BETWEEN 1 AND 64);
    ALTER TABLE nodes ADD COLUMN workspace_roots TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE projects ADD COLUMN repositories TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE projects ADD COLUMN tag_pushes INTEGER NOT NULL DEFAULT 0 CHECK(tag_pushes IN (0,1));
    ALTER TABLE jobs ADD COLUMN description TEXT;
    ALTER TABLE jobs ADD COLUMN graph_key TEXT;
    ALTER TABLE jobs ADD COLUMN restart_of TEXT;
    ALTER TABLE jobs ADD COLUMN restart_from TEXT;
    ALTER TABLE jobs ADD COLUMN concurrency TEXT;
    ALTER TABLE jobs ADD COLUMN deadline INTEGER;
    ALTER TABLE jobs ADD COLUMN reason TEXT;
    CREATE TABLE graphs (
      key TEXT PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      branch TEXT NOT NULL, commit_sha TEXT NOT NULL, workflow TEXT NOT NULL,
      graph TEXT NOT NULL, created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX graphs_branch ON graphs(project_id, branch, created);
    CREATE TABLE job_stages (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, name TEXT NOT NULL,
      position INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0, worker TEXT, assigned INTEGER, started INTEGER, finished INTEGER,
      deadline INTEGER, disconnected INTEGER NOT NULL DEFAULT 0 CHECK(disconnected IN (0,1)),
      log_seq INTEGER NOT NULL DEFAULT 0, step_seq INTEGER NOT NULL DEFAULT 0,
      output TEXT, reason TEXT, reused INTEGER NOT NULL DEFAULT 0 CHECK(reused IN (0,1)),
      token TEXT, approval TEXT, cancel INTEGER NOT NULL DEFAULT 0 CHECK(cancel IN (0,1)),
      PRIMARY KEY(job_id, name)
    ) STRICT;
    CREATE INDEX job_stages_worker ON job_stages(worker, status);
    CREATE TABLE job_steps (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, stage TEXT NOT NULL,
      attempt INTEGER NOT NULL, id INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, ms INTEGER, at INTEGER NOT NULL,
      PRIMARY KEY(job_id, stage, attempt, id)
    ) STRICT;
    CREATE TABLE stashes (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, name TEXT NOT NULL,
      stage TEXT NOT NULL, size INTEGER NOT NULL, file TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(job_id, name)
    ) STRICT;
    CREATE TABLE worker_inventory (
      fingerprint TEXT PRIMARY KEY, inventory TEXT NOT NULL, quarantine TEXT, updated INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE resource_locks (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL,
      job_id TEXT NOT NULL, stage TEXT NOT NULL, PRIMARY KEY(project_id, name)
    ) STRICT;
    CREATE TABLE schedule_fires (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, workflow TEXT NOT NULL,
      branch TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(project_id, workflow, branch, at)
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    CREATE TABLE host_receipts (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('device','prepare','artifact')),
      host TEXT NOT NULL, payload TEXT NOT NULL, received_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE xcode_mirrors (
      version TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    CREATE TABLE cloud_machines (
      id INTEGER PRIMARY KEY, pool TEXT NOT NULL, provider_id TEXT, address TEXT, port INTEGER,
      fingerprint TEXT, size TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('creating','pairing','ready','retiring','snapshotting','destroyed')),
      created_at INTEGER NOT NULL, ready_at INTEGER, last_used INTEGER, destroyed_at INTEGER,
      from_snapshot INTEGER, error TEXT
    ) STRICT;
    CREATE INDEX cloud_machines_state ON cloud_machines(state);
    CREATE TABLE cloud_snapshots (
      id INTEGER PRIMARY KEY, pool TEXT NOT NULL, provider_id TEXT NOT NULL, source_machine INTEGER,
      size_gb REAL NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    CREATE TABLE build_reservations (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, stage TEXT NOT NULL,
      attempt INTEGER NOT NULL, project_id INTEGER NOT NULL, app_id INTEGER NOT NULL, platform TEXT NOT NULL,
      build_number TEXT NOT NULL, created_at INTEGER NOT NULL, build_id INTEGER, staged_at INTEGER
    ) STRICT;
    CREATE INDEX build_reservations_job ON build_reservations(job_id, stage, attempt);
    CREATE TABLE run_artifacts (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, stage TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, visible_to TEXT, entry TEXT,
      storage_key TEXT NOT NULL, created_at INTEGER NOT NULL, deleting INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(job_id, name)
    ) STRICT;
    CREATE TABLE run_tests (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, stage TEXT NOT NULL, attempt INTEGER NOT NULL,
      summary TEXT NOT NULL, PRIMARY KEY(job_id, stage, attempt)
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    ALTER TABLE accounts ADD COLUMN removed_at INTEGER;
    CREATE TABLE master_sessions (
      hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      permission_version INTEGER NOT NULL, csrf TEXT NOT NULL, address TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX master_sessions_account ON master_sessions(account_id);
    CREATE TABLE sign_in_failures (
      key TEXT PRIMARY KEY, failures INTEGER NOT NULL, first_at INTEGER NOT NULL,
      locked_until INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE backup_confirmations (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      key_digest TEXT NOT NULL, confirmed_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE backup_runs (
      id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
      kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
      commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1
    ) STRICT;`)
  },
  (db): void => {
    db.exec(`
    ALTER TABLE project_apps ADD COLUMN apple TEXT;
    ALTER TABLE projects ADD COLUMN signing_label TEXT;
    CREATE TABLE apple_certificates (
      id INTEGER PRIMARY KEY, team_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('development','distribution','developerIdApplication','developerIdInstaller')),
      apple_id TEXT, serial TEXT NOT NULL, name TEXT NOT NULL, sha1 TEXT NOT NULL,
      certificate TEXT NOT NULL, private_key TEXT NOT NULL, expires_at INTEGER NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('p12','match','created')),
      revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)), created_at INTEGER NOT NULL,
      UNIQUE(team_id, serial)
    ) STRICT;
    CREATE TABLE apple_bundle_ids (
      team_id TEXT NOT NULL, identifier TEXT NOT NULL, apple_id TEXT NOT NULL,
      platform TEXT NOT NULL, capabilities TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL,
      PRIMARY KEY(team_id, identifier)
    ) STRICT;
    CREATE TABLE apple_profiles (
      id INTEGER PRIMARY KEY, team_id TEXT NOT NULL, bundle_id TEXT NOT NULL,
      distribution TEXT NOT NULL, apple_id TEXT NOT NULL, name TEXT NOT NULL, uuid TEXT NOT NULL,
      content TEXT NOT NULL, expires_at INTEGER NOT NULL, certificate_id INTEGER NOT NULL,
      devices TEXT NOT NULL, capabilities TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER
    ) STRICT;
    CREATE INDEX apple_profiles_current ON apple_profiles(team_id, bundle_id, distribution) WHERE deleted_at IS NULL;
    CREATE TABLE apple_cache (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, fetched_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE apple_uploads (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, stage TEXT NOT NULL, team_id TEXT NOT NULL,
      app_id TEXT NOT NULL, file_id TEXT NOT NULL, options TEXT NOT NULL,
      state TEXT NOT NULL, build_id TEXT, result TEXT, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE apple_submissions (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, stage TEXT NOT NULL, team_id TEXT NOT NULL,
      name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;`)
  },
  // 10: where each step's lines are in its stage log, so a step can show only its own.
  (db): void => {
    db.exec(`ALTER TABLE job_steps ADD COLUMN log_start INTEGER;
    ALTER TABLE job_steps ADD COLUMN log_end INTEGER;`)
  },
  // 11: cloud accounts. The `cloud` area's token becomes the `digitalocean`
  // account, every pool names it, and machines and snapshots record theirs.
  (db): void => {
    db.exec(`ALTER TABLE cloud_machines ADD COLUMN account TEXT;
    ALTER TABLE cloud_snapshots ADD COLUMN account TEXT;`)
    const row = db
      .prepare("SELECT value FROM settings WHERE area='cloud'")
      .get() as { value: string } | undefined
    if (row == null) return
    const cloud = JSON.parse(row.value) as {
      token?: string
      pools?: Array<Record<string, unknown>>
    }
    const { token, ...rest } = cloud
    if (token != null) {
      db.prepare(
        "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloudAccounts',?,?,'migration') ON CONFLICT(area) DO NOTHING",
      ).run(
        JSON.stringify({
          accounts: [
            {
              id: 'digitalocean',
              name: 'DigitalOcean',
              provider: 'digitalocean',
              key: token,
            },
          ],
        }),
        Date.now(),
      )
      db.exec(
        "UPDATE cloud_machines SET account='digitalocean'; UPDATE cloud_snapshots SET account='digitalocean';",
      )
    }
    db.prepare("UPDATE settings SET value=? WHERE area='cloud'").run(
      JSON.stringify({
        ...rest,
        pools: (rest.pools ?? []).map((pool) => ({
          ...pool,
          account: pool.account ?? 'digitalocean',
        })),
      }),
    )
  },
  // 12: Mason hosts the master made on a cloud provider, reconciled from these rows.
  (db): void => {
    db.exec(`
    CREATE TABLE cloud_hosts (
      name TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL,
      region TEXT NOT NULL, size TEXT NOT NULL, image TEXT NOT NULL,
      dns_domain TEXT, dns_name TEXT, provider_id TEXT, address TEXT, port INTEGER,
      dns_record_id TEXT, dns_owned INTEGER NOT NULL DEFAULT 0 CHECK(dns_owned IN (0,1)),
      fingerprint TEXT, pairing_hash TEXT, pairing_secret TEXT, origin TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','installing','pairing','ready','error','removing','removed')),
      error TEXT, version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX cloud_hosts_name ON cloud_hosts(name) WHERE state<>'removed';`)
  },
  // 13: when a host's DNS name first answered with a trusted certificate.
  (db): void => {
    db.exec('ALTER TABLE cloud_hosts ADD COLUMN certificate_at INTEGER;')
  },
  // 14: a cloud host's DigitalOcean Space for its builds, and the key limited to it.
  (db): void => {
    db.exec(`ALTER TABLE cloud_hosts ADD COLUMN space_bucket TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_region TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_key_id TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_secret TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_owned IN (0,1));
    ALTER TABLE cloud_hosts ADD COLUMN space_key_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_key_owned IN (0,1));
    ALTER TABLE cloud_hosts ADD COLUMN space_pending INTEGER NOT NULL DEFAULT 0 CHECK(space_pending IN (0,1));`)
  },
  // 15: a cloud host restarting into the release its master asked for.
  (db): void => {
    db.exec(`
    CREATE TABLE cloud_hosts_15 (
      name TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL,
      region TEXT NOT NULL, size TEXT NOT NULL, image TEXT NOT NULL,
      dns_domain TEXT, dns_name TEXT, provider_id TEXT, address TEXT, port INTEGER,
      dns_record_id TEXT, dns_owned INTEGER NOT NULL DEFAULT 0 CHECK(dns_owned IN (0,1)),
      fingerprint TEXT, pairing_hash TEXT, pairing_secret TEXT, origin TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','installing','pairing','ready','updating','error','removing','removed')),
      error TEXT, version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      certificate_at INTEGER,
      space_bucket TEXT, space_region TEXT, space_key_id TEXT, space_secret TEXT,
      space_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_owned IN (0,1)),
      space_key_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_key_owned IN (0,1)),
      space_pending INTEGER NOT NULL DEFAULT 0 CHECK(space_pending IN (0,1))
    ) STRICT;
    INSERT INTO cloud_hosts_15 SELECT name,account,provider,region,size,image,
      dns_domain,dns_name,provider_id,address,port,dns_record_id,dns_owned,
      fingerprint,pairing_hash,pairing_secret,origin,state,error,version,
      created_at,updated_at,certificate_at,space_bucket,space_region,
      space_key_id,space_secret,space_owned,space_key_owned,space_pending
      FROM cloud_hosts;
    DROP TABLE cloud_hosts;
    ALTER TABLE cloud_hosts_15 RENAME TO cloud_hosts;
    CREATE UNIQUE INDEX cloud_hosts_name ON cloud_hosts(name) WHERE state<>'removed';`)
  },
  // 16: permanent cloud nodes beside the host: each row's role, and a node's type and labels.
  (db): void => {
    db.exec(`
    CREATE TABLE cloud_hosts_16 (
      name TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL,
      region TEXT NOT NULL, size TEXT NOT NULL, image TEXT NOT NULL,
      dns_domain TEXT, dns_name TEXT, provider_id TEXT, address TEXT, port INTEGER,
      dns_record_id TEXT, dns_owned INTEGER NOT NULL DEFAULT 0 CHECK(dns_owned IN (0,1)),
      fingerprint TEXT, pairing_hash TEXT, pairing_secret TEXT, origin TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','installing','pairing','ready','updating','error','removing','removed')),
      error TEXT, version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      certificate_at INTEGER,
      space_bucket TEXT, space_region TEXT, space_key_id TEXT, space_secret TEXT,
      space_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_owned IN (0,1)),
      space_key_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_key_owned IN (0,1)),
      space_pending INTEGER NOT NULL DEFAULT 0 CHECK(space_pending IN (0,1)),
      role TEXT NOT NULL DEFAULT 'host' CHECK(role IN ('host','worker')),
      node_type TEXT, labels TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    INSERT INTO cloud_hosts_16(name,account,provider,region,size,image,
      dns_domain,dns_name,provider_id,address,port,dns_record_id,dns_owned,
      fingerprint,pairing_hash,pairing_secret,origin,state,error,version,
      created_at,updated_at,certificate_at,space_bucket,space_region,
      space_key_id,space_secret,space_owned,space_key_owned,space_pending)
      SELECT name,account,provider,region,size,image,
      dns_domain,dns_name,provider_id,address,port,dns_record_id,dns_owned,
      fingerprint,pairing_hash,pairing_secret,origin,state,error,version,
      created_at,updated_at,certificate_at,space_bucket,space_region,
      space_key_id,space_secret,space_owned,space_key_owned,space_pending
      FROM cloud_hosts;
    DROP TABLE cloud_hosts;
    ALTER TABLE cloud_hosts_16 RENAME TO cloud_hosts;
    CREATE UNIQUE INDEX cloud_hosts_name ON cloud_hosts(name) WHERE state<>'removed';`)
  },
  // 17: every Space builds are stored in, beside the host's disk; the storage
  // setting names the one new builds go to.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS storage_locations (
      id TEXT PRIMARY KEY, bucket TEXT NOT NULL, region TEXT NOT NULL, endpoint TEXT NOT NULL,
      access_key_id TEXT NOT NULL, secret TEXT NOT NULL,
      origin TEXT NOT NULL CHECK(origin IN ('made','added','host')),
      bucket_owned INTEGER NOT NULL DEFAULT 0 CHECK(bucket_owned IN (0,1)),
      key_owned INTEGER NOT NULL DEFAULT 0 CHECK(key_owned IN (0,1)),
      account TEXT, key_id TEXT, host TEXT,
      added_at INTEGER NOT NULL, added_by TEXT NOT NULL,
      UNIQUE(bucket, endpoint)
    ) STRICT;`)
    importStorageLocations(db)
  },
  // 18: what pushed each backup: the deploy key or the GitHub connection.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(backup_runs)').all()
    if (!columns.some((column) => column.name === 'auth'))
      db.exec('ALTER TABLE backup_runs ADD COLUMN auth TEXT')
  },
  // 19: secrets become variants (values or files, each limited to build
  // configs), with an audit of every view and change.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS project_secrets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('value','file')),
      configs TEXT NOT NULL DEFAULT '', contents TEXT NOT NULL,
      text INTEGER NOT NULL CHECK(text IN (0,1)),
      masked INTEGER NOT NULL DEFAULT 1 CHECK(masked IN (0,1)),
      path_env TEXT, destination TEXT, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(project_id, name, configs)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS secret_audit (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL, configs TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('viewed','added','edited','replaced','deleted','configs changed','refused')),
      account_id INTEGER REFERENCES accounts(id), key_id TEXT, via TEXT NOT NULL,
      address TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS secret_audit_project ON secret_audit(project_id, id);`)
    const legacy = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='project_env'",
      )
      .get()
    if (legacy == null) return
    // This step keeps its own copy of the legacy mapping (secrets.ts
    // legacyRows does the same for mason import): a migration must do what it
    // did when it shipped, whatever later changes make to the live code.
    const now = Date.now()
    const insert = db.prepare(
      "INSERT INTO project_secrets(project_id,name,kind,configs,contents,text,masked,path_env,destination,bytes,updated_at) VALUES(?,?,?,'',?,?,?,?,?,?,?)",
    )
    for (const project of db.prepare('SELECT id,format FROM projects').all()) {
      const id = Number(project.id)
      // Values keep their names. A pipeline file is named by its variable,
      // else its destination, as stages declared it; a script file by its
      // destination, which it keeps to be injected at. A name that is not a
      // safe relative path has its other characters replaced, and a taken
      // name falls back to the destination, then gains .file until free.
      const taken = new Set<string>()
      for (const row of db
        .prepare(
          'SELECT name,value,secret FROM project_env WHERE project_id=? ORDER BY name',
        )
        .all(id)) {
        taken.add(String(row.name))
        insert.run(
          id,
          String(row.name),
          'value',
          String(row.value),
          1,
          row.secret === 1 ? 1 : 0,
          null,
          null,
          Buffer.byteLength(String(row.value)),
          now,
        )
      }
      const safe = (name: string): string =>
        name
          .split('/')
          .map((part) =>
            part.toLowerCase() === '.git'
              ? '_git'
              : part === '.' || part === '..' || part === ''
                ? '_'
                : part.replace(/[^A-Za-z0-9_.-]/g, '_'),
          )
          .join('/')
      for (const row of db
        .prepare(
          'SELECT destination,contents,env FROM project_files WHERE project_id=? ORDER BY env IS NULL, destination',
        )
        .all(id)) {
        const destination = String(row.destination)
        const env = row.env == null ? null : String(row.env)
        let name = safe(
          project.format === 'script' ? destination : (env ?? destination),
        )
        if (taken.has(name)) name = safe(destination)
        while (taken.has(name)) name += '.file'
        taken.add(name)
        const bytes = Buffer.from(String(row.contents), 'base64')
        let text = !bytes.includes(0)
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        } catch {
          text = false
        }
        insert.run(
          id,
          name,
          'file',
          String(row.contents),
          text ? 1 : 0,
          1,
          env,
          project.format === 'script' ? destination : null,
          bytes.length,
          now,
        )
      }
    }
    db.exec('DROP TABLE project_env; DROP TABLE project_files;')
  },
  // 20: a run's build number may be a block of numbers, N to N+block−1.
  (db): void => {
    for (const table of ['build_number_reservations', 'build_reservations'])
      if (
        !db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .some((column) => column.name === 'block')
      )
        db.exec(
          `ALTER TABLE ${table} ADD COLUMN block INTEGER NOT NULL DEFAULT 1`,
        )
  },
  // 21: the Zealot upload API left the cluster, and its upload keys with it.
  (db): void => {
    db.exec("DELETE FROM api_keys WHERE role='upload'")
  },
  // 22: a reservation may publish several variants; each is recorded here.
  // A staged publication from before has no digest yet; its confirm sets it.
  // build_reservations.build_id and staged_at stay in the table but are no
  // longer read or written.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS build_publications (
      reservation_id TEXT NOT NULL REFERENCES build_reservations(id) ON DELETE CASCADE,
      variant TEXT NOT NULL, digest TEXT, build_id INTEGER, staged_at INTEGER,
      PRIMARY KEY(reservation_id, variant)
    ) STRICT;
    INSERT OR IGNORE INTO build_publications(reservation_id,variant,digest,build_id,staged_at)
      SELECT r.id,'',b.digest,r.build_id,r.staged_at FROM build_reservations r LEFT JOIN builds b ON b.id=r.build_id
      WHERE r.build_id IS NOT NULL OR r.staged_at IS NOT NULL;`)
  },
  // 23: the section step each step ran in, so the run page nests it there.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(job_steps)').all()
    if (!columns.some((column) => column.name === 'parent'))
      db.exec('ALTER TABLE job_steps ADD COLUMN parent INTEGER')
  },
  // 24: setup runs only on nodes labelled setup; every node, permanent
  // cloud worker and pool had run it, so each gains the label.
  (db): void => {
    const withSetup = (labels: unknown): string => {
      const list = JSON.parse(String(labels ?? '[]')) as unknown
      const out = Array.isArray(list) ? list.map(String) : []
      return JSON.stringify(out.includes('setup') ? out : [...out, 'setup'])
    }
    for (const row of db.prepare('SELECT fingerprint,labels FROM nodes').all())
      db.prepare('UPDATE nodes SET labels=? WHERE fingerprint=?').run(
        withSetup(row.labels),
        String(row.fingerprint),
      )
    for (const row of db
      .prepare("SELECT rowid,labels FROM cloud_hosts WHERE role='worker'")
      .all())
      db.prepare('UPDATE cloud_hosts SET labels=? WHERE rowid=?').run(
        withSetup(row.labels),
        Number(row.rowid),
      )
    const cloud = db
      .prepare("SELECT value FROM settings WHERE area='cloud'")
      .get() as { value: string } | undefined
    if (cloud == null) return
    const value = JSON.parse(cloud.value) as {
      pools?: Array<{ labels?: unknown }>
    }
    if (!Array.isArray(value.pools)) return
    for (const pool of value.pools)
      pool.labels = JSON.parse(withSetup(JSON.stringify(pool.labels ?? [])))
    db.prepare("UPDATE settings SET value=? WHERE area='cloud'").run(
      JSON.stringify(value),
    )
  },
  // 25: who made each API key, as its actor label, so a run a key requested
  // names the person behind it. A key made before is credited from its
  // key.create audit entry, or else from its creating account.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(api_keys)').all()
    if (!columns.some((column) => column.name === 'created_by'))
      db.exec('ALTER TABLE api_keys ADD COLUMN created_by TEXT')
    db.exec(`
    UPDATE api_keys SET created_by=(
      SELECT CASE WHEN a.via<>'' THEN a.via WHEN a.actor IS NOT NULL THEN 'account:'||a.actor END
      FROM audit a WHERE a.action='key.create' AND a.target=api_keys.id ORDER BY a.id LIMIT 1)
      WHERE created_by IS NULL;
    UPDATE api_keys SET created_by='account:'||creator WHERE created_by IS NULL AND creator IS NOT NULL;`)
  },
  // 26: pushes decided without a node: the push triggers each branch's last
  // setup recorded, valid while its Masonfile and local imports are the
  // same, and the commit of a branch a push did not build, with why and
  // where its Masonfile was looked for.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS push_triggers (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, branch TEXT NOT NULL,
      sources TEXT NOT NULL, triggers TEXT NOT NULL, commit_sha TEXT NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(project_id, branch)
    ) STRICT`)
    const columns = db.prepare('PRAGMA table_info(automatic_branches)').all()
    if (!columns.some((column) => column.name === 'skipped_commit'))
      db.exec(`
      ALTER TABLE automatic_branches ADD COLUMN skipped_commit TEXT;
      ALTER TABLE automatic_branches ADD COLUMN skipped_key TEXT;
      ALTER TABLE automatic_branches ADD COLUMN skipped_reason TEXT;`)
  },
  // 27: a branch head the poll found changed but left for a later poll,
  // and since when it has waited, so the longest-waiting goes next; and
  // when a branch's push setup last recorded a build that runs when a
  // device is registered (null when it did not), filled from each
  // branch's latest graph of build.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(automatic_branches)').all()
    if (!columns.some((column) => column.name === 'waiting_commit'))
      db.exec(`
      ALTER TABLE automatic_branches ADD COLUMN waiting_commit TEXT;
      ALTER TABLE automatic_branches ADD COLUMN waiting_since INTEGER;
      ALTER TABLE automatic_branches ADD COLUMN device_registered INTEGER;`)
    const latest = db
      .prepare(
        "SELECT g.project_id,g.branch,g.graph,g.created FROM graphs g JOIN automatic_branches b ON b.project_id=g.project_id AND b.branch=g.branch WHERE g.workflow='build' AND g.created=(SELECT MAX(created) FROM graphs WHERE project_id=g.project_id AND branch=g.branch AND workflow='build')",
      )
      .all()
    for (const row of latest) {
      let graph: { workflows?: unknown }
      try {
        graph = JSON.parse(String(row.graph)) as { workflows?: unknown }
      } catch {
        continue
      }
      if (
        Array.isArray(graph.workflows) &&
        buildsForDevice(graph as Pick<Graph, 'workflows'>)
      )
        db.prepare(
          'UPDATE automatic_branches SET device_registered=? WHERE project_id=? AND branch=?',
        ).run(Number(row.created), Number(row.project_id), String(row.branch))
    }
  },
  // 28: an iOS channel also takes iPhone Simulator builds, zipped; each
  // app changed is sent to the hosts again.
  (db): void => {
    const channels = db
      .prepare("SELECT id,app_id,formats FROM channels WHERE platform='ios'")
      .all()
    for (const row of channels) {
      const formats = JSON.parse(String(row.formats)) as string[]
      if (formats.includes('ipa') && !formats.includes('zip')) {
        db.prepare('UPDATE channels SET formats=? WHERE id=?').run(
          JSON.stringify([...formats, 'zip']),
          Number(row.id),
        )
        db.prepare(
          "INSERT INTO change_log(entity,key,operation,at) VALUES('app',?,'put',?)",
        ).run(String(row.app_id), Date.now())
      }
    }
  },
  // 29: each Apple profile's platform, so a bundle ID's iOS and tvOS
  // profiles are two. One made before is macOS when its distribution is
  // macOS-only, or its bundle ID is macOS-only; iOS otherwise.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(apple_profiles)').all()
    if (!columns.some((column) => column.name === 'platform'))
      db.exec(
        "ALTER TABLE apple_profiles ADD COLUMN platform TEXT NOT NULL DEFAULT 'ios'",
      )
    db.exec(`UPDATE apple_profiles SET platform='macos' WHERE distribution IN ('developerId','macAppStore')
      OR EXISTS (SELECT 1 FROM apple_bundle_ids b WHERE b.team_id=apple_profiles.team_id AND b.identifier=apple_profiles.bundle_id AND b.platform='MAC_OS')`)
  },
  // 30: a person's invitation link, at most one each: only the SHA-256 of
  // its token is kept, and it is gone once used, replaced or revoked.
  (db): void =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS person_invitations (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;`),
  // 31: a host is made only in a cloud account whose key an administrator
  // entered. An account a host was made in before counts as one; any other
  // needs its key entered again.
  (db): void => {
    const row = db
      .prepare("SELECT value FROM settings WHERE area='cloudAccounts'")
      .get() as { value: string } | undefined
    if (row == null) return
    const hosts = new Set(
      db
        .prepare(
          "SELECT account FROM cloud_hosts WHERE role='host' AND state<>'removed'",
        )
        .all()
        .map((host) => String(host.account)),
    )
    const value = JSON.parse(row.value) as {
      accounts?: Array<Record<string, unknown>>
    }
    for (const account of value.accounts ?? [])
      if (hosts.has(String(account.id))) account.adminKeyed = true
    db.prepare("UPDATE settings SET value=? WHERE area='cloudAccounts'").run(
      JSON.stringify(value),
    )
  },
  // 32: a tester admitted by a sign-in method can install every app.
  // Replaying an older schema number keeps the column in place.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(accounts)').all()
    if (!columns.some((column) => column.name === 'open_admission'))
      db.exec(
        'ALTER TABLE accounts ADD COLUMN open_admission INTEGER NOT NULL DEFAULT 0 CHECK(open_admission IN (0,1))',
      )
  },
  // 33: the host verifies API keys for the builds API: every live key goes
  // to it once, as a change, and later writes record their own. A last key
  // change that names no key tells a host waiting for keys it has them all,
  // even when there are none.
  (db): void => {
    const add = db.prepare(
      "INSERT INTO change_log(entity,key,operation,at) SELECT 'key',id,'put',? FROM api_keys WHERE revoked=0 ORDER BY id",
    )
    add.run(Date.now())
    db.prepare(
      "INSERT INTO change_log(entity,key,operation,at) VALUES('key','*','delete',?)",
    ).run(Date.now())
  },
  // 34: a person's addresses are plain emails, any number of them, with no
  // sign-in method. Each old row becomes an email of its person, the
  // any-method one first; an address two people held stays with the
  // any-method holder, else the lower account id, and the drop is audited.
  (db): void => migrateEmails(db),
  // 35: each run's Masonfile, as the master read it when it pinned the
  // commit, so a host can show it without the repository.
  (db): void =>
    db.exec(`CREATE TABLE IF NOT EXISTS masonfiles (
      key TEXT PRIMARY KEY, project_id INTEGER NOT NULL, commit_sha TEXT NOT NULL,
      file TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;`),
  // 36: a worker with no slots is disabled, so slots may be 0. SQLite
  // cannot change a column's check, so the table is copied.
  (db): void => allowNoSlots(db),
  // 37–46 are Mason 2.0's. 2.0.0-dev.1 numbered them 36–45, before 1.2.2's
  // 36 came first; 47 gives its databases that 36.
  // 37: a backup whose contents match the last pushed one is recorded as
  // unchanged, and each run keeps the keyed digest of what it backed up.
  // SQLite cannot widen a CHECK, so the table is rebuilt with its rows and
  // ids; they keep a null digest, so the first backup after it pushes.
  (db): void => addBackupDigest(db),
  // 38: a key may carry a permission list, and the offline grace moves
  // from the host setting to the cluster's.
  (db): void => migrateClusterSetting(db),
  // 39: test Spaces, each with a key scoped to it; the key's id, never its
  // secret. Deleted rows are kept for the month's spend and the record.
  // `made` is 1 once the create found the name free and sent its PUT: only
  // then may a teardown delete a bucket of that name.
  (db): void => createTestStorage(db),
  // 40: test machines, asked for by platform, and their init scripts'
  // output; the SSH certificates the relay issued for them (configuration:
  // `machine` is the id as text, with no foreign key into the hourly
  // machines). Rows are never deleted, so an id is never reused. Replaying
  // an older schema number finds the tables already made. It also makes
  // 39's test_storage: a Machines-lane database has test_machines and no
  // test_storage.
  (db): void => {
    createTestStorage(db)
    createTestMachines(db)
  },
  // 41: address pairs' assignments: a row per claim of a pool pair by a test
  // machine, per span the pair's reserved IP was on a droplet outside Mason
  // (`outside`), and per span the reserved IP was gone (`gone`). Rows are
  // never deleted. At most one open row per pair, and at most one open claim
  // per machine.
  // It also makes 39's test_storage: a Pairs-lane database has
  // address_assignments and no test_storage, and a Snapshots-lane one has
  // neither.
  (db): void => {
    createTestStorage(db)
    createAddressAssignments(db)
  },
  // 42: the cluster mesh: its CA (one row, saved after its backup is
  // pushed, or unbacked without backups), the mesh certificates it issues,
  // and each node's mesh name and port. Existing nodes keep a NULL name
  // until their first link up names them from the handshake's host name.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS mesh_ca (
      id INTEGER PRIMARY KEY CHECK(id=1), master_name TEXT NOT NULL,
      certificate TEXT NOT NULL, private_key TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mesh_certificates (
      serial TEXT PRIMARY KEY, node_fingerprint TEXT NOT NULL,
      mesh_name TEXT NOT NULL, public_key TEXT NOT NULL,
      not_before INTEGER NOT NULL, not_after INTEGER NOT NULL,
      issued_at INTEGER NOT NULL, revoked_at INTEGER
    ) STRICT;`)
    const columns = db.prepare('PRAGMA table_info(nodes)').all()
    // Replaying an older schema number keeps the columns in place.
    if (!columns.some((column) => column.name === 'mesh_name'))
      db.exec('ALTER TABLE nodes ADD COLUMN mesh_name TEXT')
    if (!columns.some((column) => column.name === 'mesh_port'))
      db.exec('ALTER TABLE nodes ADD COLUMN mesh_port INTEGER')
  },
  // 43: snapshots of test machines. A machine is held `snapshotting` or
  // `restoring` and records the snapshot it was made from; SQLite cannot
  // widen a CHECK, so `test_machines` is rebuilt with its rows (and
  // `test_machine_output` with it, to move its reference). Snapshots and
  // restores keep the provider's action id, so a restarted master resumes
  // the action. Rows are never deleted, so ids are never reused. It first
  // makes 40's tables: a Cloud-lane database (the mesh and Device Farm) has
  // none.
  (db): void => {
    createTestMachines(db)
    migrateTestSnapshots(db)
  },
  // 44: Device Farm's sessions, one row per session the master's engine
  // started: its account, holder and billed minutes, priced at the
  // account's price per minute when it began.
  (db): void =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS device_farm_sessions (
      ref TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      device TEXT NOT NULL,
      model TEXT NOT NULL,
      platform TEXT NOT NULL,
      holder TEXT,
      started_at INTEGER NOT NULL,
      released_at INTEGER,
      metered_minutes REAL,
      total_minutes REAL,
      estimated INTEGER NOT NULL DEFAULT 0,
      price_per_minute REAL NOT NULL
    ) STRICT;`),
  // 45: each node's device configuration, the master's own engine's under
  // the master's fingerprint: the devices it shares (a device with no row
  // is not shared) and its engine's own settings. Neither references
  // `nodes`: a master with no co-worker has no row there for its engine.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS node_devices (
      node TEXT NOT NULL, device TEXT NOT NULL, name TEXT,
      description TEXT NOT NULL DEFAULT '', capabilities TEXT, shaping TEXT,
      lease_max_seconds INTEGER,
      unshare_after_lease INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (node, device)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS node_engines (
      node TEXT PRIMARY KEY, settings TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;`)
  },
  // 46: each Device Farm session's own session length, its account's when
  // it began; a row from before has none and is priced under the
  // account's current one.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(device_farm_sessions)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'session_minutes'))
      db.exec(
        'ALTER TABLE device_farm_sessions ADD COLUMN session_minutes REAL',
      )
  },
  // 47: a database 2.0.0-dev.1 made is at 45 without 1.2.2's 36, so its
  // nodes still refuse 0 slots; any other database's already allow it. One
  // that 1.2.2 took to 36 before 2.0.0-dev.1 ran took that 36 for its own
  // backup digest, which it never ran: 37 runs again for it.
  (db): void => {
    allowNoSlots(db)
    addBackupDigest(db)
  },
  // 48: copies of a snapshot to another region, one row per copy asked
  // for. A copy keeps the provider's action id, so a restarted master
  // resumes it; rows are never deleted, and a done copy is billed from
  // its end.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS test_snapshot_transfers (
      id INTEGER PRIMARY KEY,
      snapshot TEXT NOT NULL REFERENCES test_snapshots(id),
      region TEXT NOT NULL, actor TEXT NOT NULL, action_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('running','done','failed')),
      reason TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS test_snapshot_transfers_snapshot
      ON test_snapshot_transfers(snapshot);`)
  },
  // 49: a test Space's CORS, as JSON with its defaults filled in; NULL
  // when it has none.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(test_storage)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'cors'))
      db.exec('ALTER TABLE test_storage ADD COLUMN cors TEXT')
  },
  // 50: a test Space's labels, a JSON array set at create; existing Spaces
  // have none.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(test_storage)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'labels'))
      db.exec(
        "ALTER TABLE test_storage ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'",
      )
  },
  // 51: the UDM conditioners the master paired, each with the root key
  // both sides derived (plain text, as cloud_hosts keeps its pairing
  // secret) and what its last signed health reported.
  (db): void =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS conditioners (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK(port > 0 AND port <= 65535),
      cert_hash TEXT NOT NULL,
      root_key TEXT NOT NULL,
      version TEXT,
      interfaces TEXT,
      added_at INTEGER NOT NULL,
      last_seen INTEGER,
      last_error TEXT,
      removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1))
    ) STRICT;`),
  // 52: pool machines by node, for the lookups every VM host, scheduler
  // pick and pool pass make by fingerprint (destroyed rows are never deleted).
  (db): void =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS cloud_machines_fingerprint ON cloud_machines(fingerprint);',
    ),
  // 53: the base image a pool machine was made from, and so its snapshot's,
  // so a pool whose image changes does not clone a snapshot of the old one.
  // Rows from before take their pool's image now, the one they were most
  // likely made from; those of a pool that is gone keep none. The live
  // snapshots by pool, for every create and the pass's sweep (deleted rows
  // are never removed).
  (db): void => {
    for (const table of ['cloud_machines', 'cloud_snapshots']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all()
      // Replaying an older schema number keeps the column in place.
      if (!columns.some((column) => column.name === 'image'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN image TEXT`)
    }
    const row = db
      .prepare("SELECT value FROM settings WHERE area='cloud'")
      .get() as { value: string } | undefined
    const pools = (
      row == null
        ? []
        : ((JSON.parse(row.value) as { pools?: unknown }).pools ?? [])
    ) as Array<{ name?: unknown; image?: unknown }>
    for (const pool of Array.isArray(pools) ? pools : [])
      if (typeof pool.name === 'string' && typeof pool.image === 'string')
        for (const table of ['cloud_machines', 'cloud_snapshots'])
          db.prepare(
            `UPDATE ${table} SET image=? WHERE pool=? AND image IS NULL`,
          ).run(pool.image, pool.name)
    db.exec(
      'CREATE INDEX IF NOT EXISTS cloud_snapshots_live ON cloud_snapshots(pool) WHERE deleted_at IS NULL;',
    )
  },
  // 54: leases of VM hosts' public addresses to test and pool machines. At
  // most one open lease per address; open leases by holder; and each
  // address's latest release, for the lease choice. Released rows are kept.
  (db): void =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS host_address_leases (
      id INTEGER PRIMARY KEY, host TEXT NOT NULL, ip TEXT NOT NULL,
      holder_kind TEXT NOT NULL CHECK(holder_kind IN ('test','pool')),
      holder TEXT NOT NULL, pair TEXT,
      held_at INTEGER NOT NULL, released_at INTEGER,
      release_via TEXT CHECK(release_via IN ('destroy','create-failed','reconcile','host-removed'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS host_address_leases_open
      ON host_address_leases(host, ip) WHERE released_at IS NULL;
    CREATE INDEX IF NOT EXISTS host_address_leases_open_holder
      ON host_address_leases(holder_kind, holder) WHERE released_at IS NULL;
    CREATE INDEX IF NOT EXISTS host_address_leases_latest
      ON host_address_leases(host, ip, released_at);`),
  // 55: how a retiring pool machine's public address lease is released once
  // the stray sweep has destroyed its VM: `create-failed` for a create that
  // may have made it, so a restart keeps it; NULL for a destroy.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(cloud_machines)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'release_via'))
      db.exec(
        "ALTER TABLE cloud_machines ADD COLUMN release_via TEXT CHECK(release_via IN ('create-failed'))",
      )
  },
  // 56: the app ID a run was requested for and the one a kept graph was
  // recorded for (none for every run and graph before it), and each app ID
  // a kept graph's own workflow publishes or numbers, filled from the
  // graphs already kept; runs are found by their graph through `jobs_graph`,
  // and each branch's newest graph with and without an app ID through
  // `graphs_branch_app`.
  (db): void => {
    for (const table of ['jobs', 'graphs']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all()
      // Replaying an older schema number keeps the column in place.
      if (!columns.some((column) => column.name === 'app_id'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN app_id TEXT`)
    }
    db.exec(`
    CREATE INDEX IF NOT EXISTS graphs_branch_app ON graphs(project_id, branch, app_id, created);
    CREATE TABLE IF NOT EXISTS graph_apps (
      project_id INTEGER NOT NULL, graph_key TEXT NOT NULL REFERENCES graphs(key) ON DELETE CASCADE,
      app TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('publishes','numbers')),
      PRIMARY KEY(project_id, app, kind, graph_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS graph_apps_graph ON graph_apps(graph_key);
    CREATE INDEX IF NOT EXISTS jobs_graph ON jobs(graph_key);`)
    backfillGraphApps(db)
  },
  // 57: which branches each app ID allows, per project and workflow, from a
  // setup's branch probe: one row each, the default branch's map winning.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_branches (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      workflow TEXT NOT NULL, branch TEXT NOT NULL, commit_sha TEXT NOT NULL,
      created INTEGER NOT NULL, checked TEXT NOT NULL, allowed TEXT NOT NULL,
      PRIMARY KEY(project_id, workflow)
    ) STRICT;`)
  },
  // 58: whether a pool machine was made for a browser pool: its node takes
  // no stage and offers its pool's browsers, for as long as it lives.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(cloud_machines)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'browsers'))
      db.exec(
        'ALTER TABLE cloud_machines ADD COLUMN browsers INTEGER NOT NULL DEFAULT 0 CHECK(browsers IN (0,1))',
      )
  },
  // 59: what each browser pool's machines last offered, on the image and
  // size they ran: the sets their probe supports, as a JSON array.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS pool_browser_probes (
      pool TEXT PRIMARY KEY, image TEXT NOT NULL, size TEXT NOT NULL,
      supported TEXT NOT NULL, browser TEXT, at INTEGER NOT NULL
    ) STRICT;`)
  },
  // 60: the parts of the last backup pushed (`backupParts.ts`), each with
  // its rows' digest, its git blob and the sealed file's SHA-256: the next
  // backup uploads only the parts whose digest changed.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS backup_parts (
      path TEXT PRIMARY KEY, digest TEXT NOT NULL, blob TEXT NOT NULL,
      sha256 TEXT NOT NULL
    ) STRICT;`)
  },
  // 61: the pool a test machine was made in, whose maximum it counts
  // toward (none for one made before), and an index of the live ones by it.
  // The pools labelled `tester` say where test machines are made, so the
  // `testMachines` setting's account list goes.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(test_machines)').all()
    if (!columns.some((column) => column.name === 'pool'))
      db.exec('ALTER TABLE test_machines ADD COLUMN pool TEXT')
    db.exec(
      "CREATE INDEX IF NOT EXISTS test_machines_pool ON test_machines(pool) WHERE state<>'destroyed'",
    )
    db.exec(
      "UPDATE settings SET value=json_remove(value,'$.accounts') WHERE area='testMachines' AND json_valid(value)",
    )
  },
  // 62: which droplet of a test machine this is: 1, and one more each time
  // an unready one is replaced under the same id.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(test_machines)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'attempt'))
      db.exec(
        'ALTER TABLE test_machines ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1',
      )
  },
  // 63: the browsers that get the master's notices as pop-ups, by the
  // SHA-256 of their endpoint, and what each was sent. A delivery outlives
  // its subscription, so a browser that comes back is sent nothing twice; a `gone` one says
  // that the push service has dropped that endpoint.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      session TEXT NOT NULL,
      endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      created_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS push_subscriptions_account ON push_subscriptions(account_id);
    CREATE TABLE IF NOT EXISTS push_deliveries (
      subscription TEXT NOT NULL, notice TEXT NOT NULL, occasion TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('due','sending','sent','unknown','failed','gone','passed')),
      message TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(subscription, notice, occasion)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS push_deliveries_due ON push_deliveries(due_at) WHERE state='due';`)
  },
  // 64: holder sessions (one agent under a shared key), the nodes that
  // still have to end a reaped session's leases, and the session each test
  // machine was made under.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(test_machines)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'holder'))
      db.exec('ALTER TABLE test_machines ADD COLUMN holder TEXT')
    db.exec(`
    CREATE INDEX IF NOT EXISTS test_machines_holder
      ON test_machines(holder) WHERE holder IS NOT NULL;
    CREATE TABLE IF NOT EXISTS holders (
      id TEXT PRIMARY KEY, sub TEXT NOT NULL, label TEXT,
      started_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
      ended_at INTEGER, ended_via TEXT CHECK(ended_via IN ('end','missed')),
      reaped_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS holders_seen ON holders(ended_at, last_seen_at);
    CREATE INDEX IF NOT EXISTS holders_unreaped
      ON holders(ended_at) WHERE ended_at IS NOT NULL AND reaped_at IS NULL;
    CREATE INDEX IF NOT EXISTS holders_sub ON holders(sub, ended_at);
    CREATE TABLE IF NOT EXISTS holder_unreached (
      node TEXT NOT NULL, holder_id TEXT NOT NULL, since INTEGER NOT NULL,
      PRIMARY KEY(node, holder_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS holder_unreached_since ON holder_unreached(since);
    CREATE INDEX IF NOT EXISTS holder_unreached_newest
      ON holder_unreached(node, since, holder_id);`)
  },
  // 65: what each pool machine was made with (`MadeWith`, JSON), which it
  // keeps whatever its pool is saved as; none for one made before, which
  // the master fills from its pool as it starts.
  (db): void => {
    const columns = db.prepare('PRAGMA table_info(cloud_machines)').all()
    // Replaying an older schema number keeps the column in place.
    if (!columns.some((column) => column.name === 'made_with'))
      db.exec('ALTER TABLE cloud_machines ADD COLUMN made_with TEXT')
  },
  // 66: what each run says for each context of its commit on GitHub, and
  // what GitHub is to show for it. A status with a `next_attempt` is still
  // to be sent; `posted` is what GitHub took last.
  (db): void => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS commit_results (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      commit_sha TEXT NOT NULL, context TEXT NOT NULL, run TEXT NOT NULL,
      created INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','success','failure','error')),
      description TEXT NOT NULL, changed_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, commit_sha, context, run)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS commit_statuses (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      commit_sha TEXT NOT NULL, context TEXT NOT NULL, run TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','success','failure','error')),
      description TEXT NOT NULL, posted TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER, changed_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, commit_sha, context)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS commit_statuses_due
      ON commit_statuses(next_attempt) WHERE next_attempt IS NOT NULL;`)
  },
]

/**
 * Fills `graph_apps` from the graphs kept in `graphs`, inside SQLite: one
 * graph at a time, with no graph text read into JavaScript. A graph whose
 * JSON is not valid adds no rows.
 */
export function backfillGraphApps(db: DatabaseSync): void {
  for (const part of ['stages', 'post'])
    for (const [list, kind] of [
      ['publishes', 'publishes'],
      ['buildNumbers', 'numbers'],
    ])
      db.exec(
        `INSERT OR IGNORE INTO graph_apps(project_id,graph_key,app,kind) SELECT g.project_id, g.key, v.value, '${kind}' FROM graphs g, json_each(CASE WHEN json_valid(g.graph) THEN g.graph END,'$.workflows') w, json_each(w.value,'$.${part}') s, json_each(s.value,'$.${list}') v WHERE json_extract(w.value,'$.name')=g.workflow`,
      )
}

/**
 * Migrations 37 and 47: `backup_runs` rebuilt so a run may be `unchanged`
 * and keep its content digest. Replaying either finds it rebuilt.
 */
function addBackupDigest(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(backup_runs)').all()
  // Replaying an older schema number finds the table already rebuilt.
  if (columns.some((column) => column.name === 'content_digest')) return
  db.exec(`
  CREATE TABLE backup_runs_copy (
    id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
    status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','unchanged')),
    kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
    commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1,
    auth TEXT, content_digest TEXT
  ) STRICT;
  INSERT INTO backup_runs_copy(id,started_at,finished_at,status,kind,commit_sha,error,attempts,auth)
    SELECT id,started_at,finished_at,status,kind,commit_sha,error,attempts,auth FROM backup_runs;
  DROP TABLE backup_runs;
  ALTER TABLE backup_runs_copy RENAME TO backup_runs;`)
}

/**
 * Migrations 36 and 47: `nodes` copied so slots may be 0, with the mesh
 * columns when it has them. Nodes that already allow 0 are left alone, so
 * replaying either changes nothing.
 */
function allowNoSlots(db: DatabaseSync): void {
  const nodes = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
    )
    .get() as { sql: string } | undefined
  if (nodes == null || !nodes.sql.includes('BETWEEN 1 AND 64')) return
  const present = new Set(
    (
      db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
    ).map((column) => column.name),
  )
  const mesh = [
    ['mesh_name', 'mesh_name TEXT'],
    ['mesh_port', 'mesh_port INTEGER'],
  ].filter(([name]) => present.has(name!))
  const columns = [
    'id,fingerprint,public_key,certificate_hash,role,host,port,name,type,labels,version,added_at,last_seen,removed,slots,workspace_roots',
    ...mesh.map(([name]) => name),
  ].join(',')
  db.exec(`
    CREATE TABLE nodes_copy (
      id INTEGER PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      certificate_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('worker','host')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK(port >= 0 AND port <= 65535),
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      labels TEXT NOT NULL DEFAULT '[]',
      version TEXT NOT NULL DEFAULT '',
      added_at INTEGER NOT NULL,
      last_seen INTEGER,
      removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
      slots INTEGER NOT NULL DEFAULT 1 CHECK(slots BETWEEN 0 AND 64),
      workspace_roots TEXT NOT NULL DEFAULT '[]'${mesh.map(([, definition]) => `,\n      ${definition}`).join('')}
    ) STRICT;
    INSERT INTO nodes_copy(${columns}) SELECT ${columns} FROM nodes;
    DROP TABLE nodes;
    ALTER TABLE nodes_copy RENAME TO nodes;`)
}

/**
 * Migration 40's test machines, their output and the relay's SSH
 * certificates, which 43 replays before its rebuild.
 */
function createTestMachines(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS test_machines (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, creator_account INTEGER, project TEXT,
      purpose TEXT NOT NULL, labels TEXT NOT NULL, request TEXT NOT NULL,
      os TEXT NOT NULL, version TEXT NOT NULL, arch TEXT NOT NULL,
      provider TEXT NOT NULL, account TEXT, region TEXT NOT NULL, size TEXT NOT NULL,
      cores INTEGER NOT NULL, memory_gb REAL NOT NULL, disk_gb REAL NOT NULL,
      price_hourly REAL NOT NULL, capabilities TEXT NOT NULL,
      reach TEXT NOT NULL CHECK(reach IN ('inbound','outbound')),
      provider_id TEXT, address TEXT, port INTEGER, host_key TEXT NOT NULL,
      machine_key TEXT NOT NULL, reach_token_hash TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','initializing','ready','init-failed','destroying','destroyed')),
      reason TEXT, init_script TEXT, init_sha256 TEXT, init_exit INTEGER,
      created_at INTEGER NOT NULL, ready_at INTEGER, expires_at INTEGER NOT NULL,
      destroyed_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS test_machines_state ON test_machines(state);
    CREATE INDEX IF NOT EXISTS test_machines_owner ON test_machines(owner);
    CREATE TABLE IF NOT EXISTS test_machine_output (
      machine TEXT NOT NULL REFERENCES test_machines(id), seq INTEGER NOT NULL,
      at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(machine, seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ssh_certificates (
      serial INTEGER PRIMARY KEY, machine TEXT NOT NULL, principal TEXT NOT NULL,
      key_fingerprint TEXT NOT NULL, valid_after INTEGER NOT NULL,
      valid_before INTEGER NOT NULL, issued_at INTEGER NOT NULL, revoked_at INTEGER
    ) STRICT;`)
}

/** Migration 41's address pair assignments and their indexes. */
function createAddressAssignments(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS address_assignments (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, ip TEXT NOT NULL,
      account TEXT NOT NULL, machine TEXT, droplet TEXT,
      state TEXT NOT NULL CHECK(state IN ('pending','assigned','outside','gone','released')),
      claimed_by TEXT NOT NULL,
      via TEXT NOT NULL CHECK(via IN ('request','create','reconcile')),
      created_at INTEGER NOT NULL, assigned_at INTEGER, released_at INTEGER,
      release_via TEXT CHECK(release_via IN ('request','destroy','ttl','stuck','create-failed','host-key-mismatch','outside','missed','failed','reconcile','removed'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS address_assignments_open_pair
      ON address_assignments(name) WHERE state IN ('pending','assigned','outside','gone');
    CREATE UNIQUE INDEX IF NOT EXISTS address_assignments_open_machine
      ON address_assignments(machine) WHERE state IN ('pending','assigned');`)
}

/** Migration 39's test Spaces table and index, which 40 and 41 replay. */
function createTestStorage(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_storage (
      name TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      region TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      key_id TEXT,
      owner TEXT NOT NULL,
      owner_label TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('creating','ready','deleting','deleted')),
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      deleted_at INTEGER,
      delete_reason TEXT CHECK(delete_reason IN ('deleted','expired','ownerGone','abandoned','missing','failedCreate')),
      bytes INTEGER NOT NULL DEFAULT 0,
      measured_at INTEGER,
      made INTEGER NOT NULL DEFAULT 0 CHECK(made IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS test_storage_state ON test_storage(state, expires_at);`)
}

/**
 * Migration 43, in the migration's transaction with foreign keys on.
 * Replaying it on a database that already has `from_snapshot` rebuilds
 * nothing.
 */
function migrateTestSnapshots(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(test_machines)').all()
  if (!columns.some((column) => column.name === 'from_snapshot'))
    db.exec(`
    ALTER TABLE test_machines RENAME TO test_machines_old;
    CREATE TABLE test_machines (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, creator_account INTEGER, project TEXT,
      purpose TEXT NOT NULL, labels TEXT NOT NULL, request TEXT NOT NULL,
      os TEXT NOT NULL, version TEXT NOT NULL, arch TEXT NOT NULL,
      provider TEXT NOT NULL, account TEXT, region TEXT NOT NULL, size TEXT NOT NULL,
      cores INTEGER NOT NULL, memory_gb REAL NOT NULL, disk_gb REAL NOT NULL,
      price_hourly REAL NOT NULL, capabilities TEXT NOT NULL,
      reach TEXT NOT NULL CHECK(reach IN ('inbound','outbound')),
      provider_id TEXT, address TEXT, port INTEGER, host_key TEXT NOT NULL,
      machine_key TEXT NOT NULL, reach_token_hash TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','initializing','ready','init-failed','snapshotting','restoring','destroying','destroyed')),
      reason TEXT, init_script TEXT, init_sha256 TEXT, init_exit INTEGER,
      created_at INTEGER NOT NULL, ready_at INTEGER, expires_at INTEGER NOT NULL,
      destroyed_at INTEGER, from_snapshot TEXT
    ) STRICT;
    INSERT INTO test_machines(id,owner,creator_account,project,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,port,host_key,machine_key,reach_token_hash,state,reason,init_script,init_sha256,init_exit,created_at,ready_at,expires_at,destroyed_at)
      SELECT id,owner,creator_account,project,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,port,host_key,machine_key,reach_token_hash,state,reason,init_script,init_sha256,init_exit,created_at,ready_at,expires_at,destroyed_at FROM test_machines_old;
    CREATE TABLE test_machine_output_new (
      machine TEXT NOT NULL REFERENCES test_machines(id), seq INTEGER NOT NULL,
      at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(machine, seq)
    ) STRICT;
    INSERT INTO test_machine_output_new(machine,seq,at,data)
      SELECT machine,seq,at,data FROM test_machine_output;
    DROP TABLE test_machine_output;
    DROP TABLE test_machines_old;
    ALTER TABLE test_machine_output_new RENAME TO test_machine_output;`)
  db.exec(`
    CREATE INDEX IF NOT EXISTS test_machines_state ON test_machines(state);
    CREATE INDEX IF NOT EXISTS test_machines_owner ON test_machines(owner);
    CREATE TABLE IF NOT EXISTS test_snapshots (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, machine TEXT NOT NULL,
      creator TEXT NOT NULL, creator_account INTEGER,
      provider TEXT NOT NULL, account TEXT,
      provider_id TEXT, provider_name TEXT NOT NULL, action_id TEXT,
      os TEXT NOT NULL, version TEXT NOT NULL, arch TEXT NOT NULL,
      size TEXT NOT NULL, region TEXT NOT NULL, regions TEXT,
      size_gb REAL, min_disk_gb REAL,
      mode TEXT NOT NULL CHECK(mode IN ('live','stop')),
      prior_state TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','available','failed','deleting','deleted')),
      reason TEXT, ttl_hours INTEGER,
      created_at INTEGER NOT NULL, completed_at INTEGER, expires_at INTEGER NOT NULL,
      deleted_at INTEGER,
      deleted_via TEXT CHECK(deleted_via IN ('request','ttl')),
      delete_attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS test_snapshots_live_name
      ON test_snapshots(name) WHERE state IN ('creating','available');
    CREATE INDEX IF NOT EXISTS test_snapshots_machine ON test_snapshots(machine);
    CREATE INDEX IF NOT EXISTS test_snapshots_state ON test_snapshots(state);
    CREATE TABLE IF NOT EXISTS test_restores (
      id INTEGER PRIMARY KEY, machine TEXT NOT NULL, snapshot TEXT NOT NULL,
      actor TEXT NOT NULL, prior_state TEXT NOT NULL, action_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('running','done','failed')),
      reason TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS test_restores_machine ON test_restores(machine);`)
}

/**
 * Migration 38: `api_keys.permissions` (NULL: no list), and the `host`
 * setting's `offlineGraceHours` moved to a `cluster` row, the rest of
 * `host` kept. With no host row, no cluster row is written: the area's
 * default answers. The host hears of both rows through the change log.
 */
function migrateClusterSetting(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(api_keys)').all()
  // Replaying an older schema number keeps the column in place.
  if (!columns.some((column) => column.name === 'permissions'))
    db.exec('ALTER TABLE api_keys ADD COLUMN permissions TEXT')
  const row = db
    .prepare(
      "SELECT value,updated_at,updated_by FROM settings WHERE area='host'",
    )
    .get() as
    | { value: string; updated_at: number; updated_by: string }
    | undefined
  if (row == null) return
  const host = JSON.parse(row.value) as Record<string, unknown>
  if (!('offlineGraceHours' in host)) return
  const { offlineGraceHours, ...rest } = host
  db.prepare(
    "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cluster',?,?,?) ON CONFLICT(area) DO NOTHING",
  ).run(JSON.stringify({ offlineGraceHours }), row.updated_at, row.updated_by)
  db.prepare("UPDATE settings SET value=? WHERE area='host'").run(
    JSON.stringify(rest),
  )
  const change = db.prepare(
    "INSERT INTO change_log(entity,key,operation,at) VALUES('setting',?,'put',?)",
  )
  change.run('cluster', Date.now())
  change.run('host', Date.now())
}

/** Moves `account_addresses` into `account_emails` (migration 34). */
function migrateEmails(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS account_emails (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      email TEXT NOT NULL COLLATE NOCASE,
      position INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 1 CHECK(confirmed IN (0,1)),
      PRIMARY KEY(account_id, email), UNIQUE(email)
    ) STRICT;`)
  // Replaying an older schema number finds the table already moved.
  if (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='account_addresses'")
      .get() == null
  )
    return
  const rows = db
    .prepare(
      "SELECT account_id,method,email FROM account_addresses ORDER BY method<>'*', account_id, method",
    )
    .all() as Array<{ account_id: number; method: string; email: string }>
  const owner = new Map<string, number>()
  const positions = new Map<number, number>()
  const insert = db.prepare(
    'INSERT INTO account_emails(account_id,email,position,confirmed) VALUES(?,?,?,1)',
  )
  const dropped = db.prepare(
    "INSERT INTO audit(actor,action,target,at,via) VALUES(NULL,'person.email.dropped',?,?,'migration')",
  )
  // Any-method rows come first, so their holders keep a shared address.
  for (const row of rows) {
    const email = row.email.toLowerCase()
    const held = owner.get(email)
    if (held === row.account_id) continue
    if (held != null) {
      dropped.run(`${row.account_id} ${email}`, Date.now())
      continue
    }
    owner.set(email, row.account_id)
    const position = positions.get(row.account_id) ?? 0
    positions.set(row.account_id, position + 1)
    insert.run(row.account_id, email, position)
  }
  db.exec('DROP TABLE account_addresses')
  for (const account of positions.keys())
    db.prepare(
      "INSERT INTO change_log(entity,key,operation,at) VALUES('account',?,'put',?)",
    ).run(String(account), Date.now())
}

/**
 * The Spaces a master knew before storage locations: the storage setting's
 * and each cloud host's. Run once, by migration 17.
 */
function importStorageLocations(db: DatabaseSync): void {
  const add = db.prepare(
    `INSERT OR IGNORE INTO storage_locations(id,bucket,region,endpoint,access_key_id,secret,origin,bucket_owned,key_owned,account,key_id,host,added_at,added_by)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'migration')`,
  )
  const now = Date.now()
  const hosts = db
    .prepare(
      "SELECT name,account,space_bucket,space_region,space_key_id,space_secret,space_owned,space_key_owned FROM cloud_hosts WHERE role='host' AND state<>'removed' AND space_bucket IS NOT NULL AND space_key_id IS NOT NULL AND space_secret IS NOT NULL",
    )
    .all() as Array<{
    name: string
    account: string
    space_bucket: string
    space_region: string
    space_key_id: string
    space_secret: string
    space_owned: number
    space_key_owned: number
  }>
  const row = db
    .prepare("SELECT value FROM settings WHERE area='storage'")
    .get() as { value: string } | undefined
  const storage =
    row == null
      ? undefined
      : (JSON.parse(row.value) as {
          driver?: string
          s3?: {
            endpoint: string
            bucket: string
            region: string
            accessKeyId: string
            secretAccessKey: string
          }
          managed?: { account: string; keyId: string }
        })
  if (storage?.driver === 's3' && storage.s3 != null) {
    const s3 = storage.s3
    const host = hosts.find((entry) => entry.space_bucket === s3.bucket)
    add.run(
      storageLocationId(s3.bucket, s3.endpoint),
      s3.bucket,
      s3.region,
      s3.endpoint,
      s3.accessKeyId,
      s3.secretAccessKey,
      storage.managed != null ? 'made' : host != null ? 'host' : 'added',
      storage.managed != null ? 1 : (host?.space_owned ?? 0),
      storage.managed != null ? 1 : (host?.space_key_owned ?? 0),
      storage.managed?.account ?? host?.account ?? null,
      storage.managed?.keyId ?? host?.space_key_id ?? null,
      host?.name ?? null,
      now,
    )
  }
  for (const host of hosts) {
    const endpoint = `https://${host.space_region}.digitaloceanspaces.com`
    add.run(
      storageLocationId(host.space_bucket, endpoint),
      host.space_bucket,
      host.space_region,
      endpoint,
      host.space_key_id,
      host.space_secret,
      'host',
      host.space_owned,
      host.space_key_owned,
      host.account,
      host.space_key_id,
      host.name,
      now,
    )
  }
}

/** A storage location's id: its bucket and endpoint's host, `space-mason-builds-sfo3.digitaloceanspaces.com`. */
export function storageLocationId(bucket: string, endpoint: string): string {
  let host = endpoint
  try {
    host = new URL(endpoint).host
  } catch {}
  return `space-${bucket}-${host}`
}

export function migrateMaster(db: DatabaseSync): void {
  // The distribution tables (accounts, apps, builds, devices, keys) come first.
  migrate(db)
  db.exec(
    'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
  )
  const row = db
    .prepare("SELECT value FROM meta WHERE key='master_schema'")
    .get() as { value: string } | undefined
  const current = row == null ? 0 : Number(row.value)
  if (current > MASTER_SCHEMA)
    throw new Error('Database belongs to a newer Mason version')
  for (let version = current + 1; version <= MASTER_SCHEMA; version++) {
    db.exec('BEGIN IMMEDIATE')
    try {
      migrations[version - 1]!(db)
      db.prepare(
        "INSERT INTO meta(key,value) VALUES('master_schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(String(version))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
