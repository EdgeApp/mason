import type { HostResources } from '../vmhost/capacity.js'
import { VmHost } from '../vmhost/host.js'
import { FakeTart } from './fakeTart.js'

// A process that runs two scripts in a VM over SSH and deletes the VM:
// `vmHostExit <vmhost dir> <ssh port>`. With nothing left to do, it exits.
const vmhost = new VmHost({
  dir: process.argv[2]!,
  tart: new FakeTart().cli(),
  resources: (): HostResources => ({
    cores: 10,
    memoryMb: 65536,
    diskGb: 994,
    freeDiskGb: 290,
  }),
  ssh: { port: Number(process.argv[3]), host: (): string => '127.0.0.1' },
})
await vmhost.create({
  name: 'mason-exit',
  image: 'ubuntu',
  cpus: 1,
  memoryGb: 1,
  diskGb: 20,
})
for (let run = 0; run < 2; run++) await vmhost.provision('mason-exit', 'true\n')
await vmhost.destroy('mason-exit')
console.log('deleted')
