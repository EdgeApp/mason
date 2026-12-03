import type { DatabaseSync } from 'node:sqlite'
import type { FakeCloud } from './fakeCloud.js'

/**
 * The address-pair tests' DigitalOcean account: reserved IPs 203.0.113.10
 * and .11 in nyc3 and .12 in sfo3, and example.com's A records pair-1,
 * pair-2 and pair-3 on them, alias on .12 too, www on another address, and
 * twice with two A records (one on .10).
 */
export function seedAccountA(cloud: FakeCloud): void {
  cloud.addReservedIp('203.0.113.10', 'nyc3')
  cloud.addReservedIp('203.0.113.11', 'nyc3')
  cloud.addReservedIp('203.0.113.12', 'sfo3')
  cloud.domains_.add('example.com')
  cloud.addRecord('example.com', 'pair-1', '203.0.113.10')
  cloud.addRecord('example.com', 'pair-2', '203.0.113.11')
  cloud.addRecord('example.com', 'pair-3', '203.0.113.12')
  cloud.addRecord('example.com', 'alias', '203.0.113.12')
  cloud.addRecord('example.com', 'www', '198.51.100.5')
  cloud.addRecord('example.com', 'twice', '203.0.113.10')
  cloud.addRecord('example.com', 'twice', '198.51.100.6')
}

/** A second account: 203.0.113.13 in sfo3 with example.net's apex on it. */
export function seedAccountB(cloud: FakeCloud): void {
  cloud.addReservedIp('203.0.113.13', 'sfo3')
  cloud.domains_.add('example.net')
  cloud.addRecord('example.net', '@', '203.0.113.13')
}

/** A `test_machines` row in a DigitalOcean account, on a droplet. */
export function insertMachine(
  db: DatabaseSync,
  id: string,
  account: string,
  droplet: string,
  state = 'ready',
  owner = 'key:k1',
): void {
  db.prepare(
    `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,host_key,machine_key,state,created_at,expires_at)
     VALUES(?,?,'test','[]','{}','ubuntu','24.04','x64','digitalocean',?,'nyc3','s-1vcpu-1gb',1,1,25,0.01,'{}','inbound',?,'h','m',?,1,2)`,
  ).run(id, owner, account, droplet, state)
}

/** An open claim row, as a claim writes it. */
export function insertClaim(
  db: DatabaseSync,
  name: string,
  ip: string,
  account: string,
  machine: string,
  state: 'pending' | 'assigned',
  at = 1796032800000,
): void {
  db.prepare(
    "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,assigned_at) VALUES(?,?,?,?,NULL,?,'key:k1','request',?,?)",
  ).run(name, ip, account, machine, state, at, state === 'assigned' ? at : null)
}
