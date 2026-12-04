import assert from 'node:assert/strict'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import {
  nodeInfo,
  renderApp,
  shellReplies,
  type Reply,
} from '../../test/render.js'
import { commandsTab, testDevicesTabs } from './tabs.js'
import { TestCommandsTab } from './TestCommandsTab.js'

afterEach(() => cleanup())

/** Device commands answered from `records`, keeping the addresses read. */
function reading(): { reply: Reply; reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    reply: (url: string): Response => {
      reads.push(url)
      return new Response(
        JSON.stringify({
          records: [
            {
              id: 's1:1',
              at: new Date().toISOString(),
              node: 'w1',
              deviceId: 'w1-1@w1',
              deviceModel: '',
              platform: 'mock',
              principal: 'key:k1',
              kind: 'command',
              name: 'tapOn',
              argsRedacted: { text: 'Login' },
              result: 'ok',
              durationMs: 0,
            },
          ],
        }),
        { status: 200 },
      )
    },
  }
}

describe('Test devices → Test commands', () => {
  it('is the third tab: audit.read, on the master and the host', () => {
    assert.equal(testDevicesTabs[2], commandsTab)
    assert.deepEqual(
      [
        commandsTab.id,
        commandsTab.label,
        commandsTab.permission,
        commandsTab.profiles,
        commandsTab.Component,
      ],
      [
        'commands',
        'Test commands',
        'audit.read',
        ['master', 'host'],
        TestCommandsTab,
      ],
    )
  })

  it('U6.2 reads the device and node of the page’s address', async () => {
    for (const node of ['master', 'host'] as const) {
      const read = reading()
      renderApp({
        node: nodeInfo(node),
        path: '/test-devices?tab=commands&device=w1-1%40w1&node=w1',
        replies: shellReplies('manager', node, {
          '/api/v2/logs/device-commands': read.reply,
        }),
      })
      await screen.findByText('tapOn')
      assert.deepEqual(
        read.reads,
        ['/api/v2/logs/device-commands?device=w1-1%40w1&node=w1'],
        node,
      )
      cleanup()
    }
  })

  it('U6.3 reads every record without a device', async () => {
    const read = reading()
    renderApp({
      path: '/test-devices?tab=commands',
      replies: shellReplies('admin', 'master', {
        '/api/v2/logs/device-commands': read.reply,
      }),
    })
    await screen.findByText('tapOn')
    assert.deepEqual(read.reads, ['/api/v2/logs/device-commands'])
    screen.getByRole('region', { name: 'Test commands' })
  })
})
