import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { HolderAgent } from './holderAgent.js'

describe('The agent helper', () => {
  it('runs each command in a shell of its own and answers its output and exit code', async () => {
    const agent = HolderAgent.start(process.env)
    try {
      assert.deepEqual(await agent.run('echo ok'), {
        stdout: 'ok\n',
        stderr: '',
        code: 0,
      })
      assert.deepEqual(await agent.run('echo "two\nlines" >&2; exit 3'), {
        stdout: '',
        stderr: 'two\nlines\n',
        code: 3,
      })
      // The agent, not the test, is the shell's parent.
      const parent = await agent.run('echo $PPID')
      assert.equal(parent.stdout.trim(), String(agent.pid))
      assert.notEqual(agent.pid, process.pid)
    } finally {
      await agent.end()
    }
    await assert.rejects(agent.run('echo late'), /The agent has ended/)
  })

  it('kill ends it at once, and the command it was asked for rejects', async () => {
    const agent = HolderAgent.start(process.env)
    await agent.run('true')
    const cut = assert.rejects(
      agent.run('kill -STOP $PPID'),
      /The agent ended before its command did/,
    )
    await agent.kill()
    await cut
    assert.throws(() => process.kill(agent.pid, 0), { code: 'ESRCH' })
  })
})
