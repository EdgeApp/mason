import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import { startNode } from '../node/serve.js'
import { connectMason } from '../test/masonBrowser.js'

// Master sign-in in Chrome, driven by Mason's web driver. Skipped unless
// MASON_WEB_E2E=1; it needs MASON_TEST_ROOT, MASON_ARTIFACTS,
// MASON_BROWSER_BIN, MASON_DAEMON and MASON_CLIENT_ROOT (the built
// npm/mason-cli package or a Mason checkout holding it), and MASON_BIN when
// the daemon's binary is not the client's own. Run it compiled, from lib/.
const quote = (value: string): string =>
  "'" + value.replaceAll("'", "'\\''") + "'"

describe('Master sign-in in a real browser', () => {
  const enabled = process.env.MASON_WEB_E2E === '1'
  ;(enabled ? it : it.skip)(
    'U13.1 the bundled password worker runs under the page’s CSP: first-run setup, sign-out and sign-in in Chrome',
    async function () {
      this.timeout(180_000)
      const {
        MASON_TEST_ROOT: parent,
        MASON_ARTIFACTS: artifacts,
        MASON_BROWSER_BIN: browserBin,
        MASON_DAEMON: daemonName,
        MASON_CLIENT_ROOT: clientRoot,
      } = process.env
      assert(parent && artifacts && browserBin && daemonName && clientRoot)
      const root = mkdtempSync(path.join(parent, 'master-browser-'))
      const data = path.join(root, 'master')
      const node = await startNode(
        { role: 'master', data, port: 0, listen: '127.0.0.1', heartbeatMs: 0 },
        () => undefined,
      )
      const origin = node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
      const pin = node.web!.certificate!.pin.replace(/^sha256\/\//, '')
      const wrapper = path.join(root, 'browser')
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ${quote(browserBin)} --ignore-certificate-errors-spki-list=${quote(pin)} "$@"\n`,
        { mode: 0o700 },
      )
      const daemon = await connectMason({
        root: clientRoot,
        name: daemonName,
        bin: process.env.MASON_BIN,
      })
      try {
        const device = await daemon.attach({
          device: 'web-mason-master',
          platform: 'web',
          url: origin,
          extra: { browser: wrapper, windowSize: '1100x820' },
          artifacts: 'none',
          commandTimeout: 30000,
          outputDir: artifacts,
        })
        const visible = async (text: string): Promise<void> => {
          try {
            await device.command('assertVisible', { text, timeout: 30000 })
          } catch (error) {
            // The page can navigate while the assertion polls; look again.
            if (!/navigated|execution context/i.test(String(error))) {
              writeFileSync(
                path.join(artifacts, 'master-browser-failure.png'),
                await device.screenshot(),
              )
              throw error
            }
            await device.command('assertVisible', { text, timeout: 30000 })
          }
        }
        const type = async (css: string, text: string): Promise<void> => {
          await device.command('tapOn', { css })
          await device.command('inputText', { text })
        }
        const screenshot = async (name: string): Promise<void> => {
          writeFileSync(path.join(artifacts, name), await device.screenshot())
        }
        await device.command('openBrowser', { url: origin + '/' })
        await visible('^Set up this master$')
        await screenshot('master-setup.png')
        const code = readFileSync(path.join(data, 'setup-code'), 'utf8').trim()
        await type('#setup-code', code)
        await type('#setup-username', 'owner')
        await type('#setup-password', 'Owner-Horse-9-long')
        await device.command('tapOn', {
          css: 'form[name="setup"] button[type="submit"]',
        })
        // The worker computed the client hash in the page's CSP; the account exists.
        await visible('The master encrypts a snapshot of its database')
        await screenshot('master-backup-prompt.png')
        assert.equal(node.master!.configured(), true)
        // The account menu holds Sign out, which loads sign-in afresh.
        await device.command('tapOn', {
          css: 'button[aria-label="Your account"]',
        })
        await device.command('evalBrowserScript', {
          script:
            "const item = [...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] button')].find((e) => e.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim() === 'Sign out'); if (item == null) throw new Error('No Sign out in the account menu'); item.click()",
        })
        await visible('^Sign in$')
        await device.command('evalBrowserScript', {
          script:
            "if (location.pathname !== '/sign-in') throw new Error('Signed out to ' + location.pathname)",
        })
        await type('#sign-in-username', 'owner')
        await type('#sign-in-password', 'Owner-Horse-9-long')
        await device.command('tapOn', {
          css: 'form[name="sign-in"] button[type="submit"]',
        })
        // The browser's hash matches the one the server stored at setup. A
        // master with no host yet opens on Projects & apps.
        await visible('their latest builds and runs')
        await device.command('evalBrowserScript', {
          script:
            "if (location.pathname !== '/' || document.querySelector('.m-sidebar nav[aria-label=\"Destinations\"] a[aria-current=page]')?.getAttribute('href') !== '/projects') throw new Error('Not the lone master home')",
        })
        await screenshot('master-signed-in.png')
      } finally {
        // Detach only: the daemon may be shared with other suites.
        await daemon.detach('web-mason-master').catch(() => undefined)
        await node.close()
      }
    },
  )
})
