import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { before, describe, it } from 'mocha'
import { assetsDir } from '../node/assets.js'
import { WEB_ASSETS, webBundlesDir } from '../node/webRoutes.js'

describe('scripts/bundle-web.mjs', () => {
  let names: string[]
  let html: string
  const read = (name: string): string =>
    readFileSync(path.join(webBundlesDir, name), 'utf8')

  before(() => {
    names = readdirSync(webBundlesDir).sort()
    html = read('index.html')
  })

  it('writes hashed app, stylesheet and worker files, theme-boot.js and index.html', () => {
    assert.deepEqual(
      // Sorted after the hashes go, so the order never depends on them.
      names.map((name) => name.replace(/-[A-Z0-9]{8}\./, '-[hash].')).sort(),
      [
        'THIRD_PARTY_LICENCES.md',
        'app-[hash].css',
        'app-[hash].js',
        'index.html',
        'password-worker-[hash].js',
        'push-worker.js',
        'theme-boot.js',
      ],
    )
  })

  it('names each file the page loads in index.html, theme-boot.js first and synchronously', () => {
    const boot = html.indexOf(
      `<script src="${WEB_ASSETS}/theme-boot.js"></script>`,
    )
    assert(boot > 0)
    // The licences go into the release notice, not the page, and the browser
    // fetches the pop-ups' worker from the master's own route for it.
    for (const name of names.filter(
      (name) =>
        name !== 'index.html' &&
        name !== 'push-worker.js' &&
        !name.endsWith('.md'),
    ))
      assert(html.includes(`${WEB_ASSETS}/${name}"`), name)
    assert(!html.includes('push-worker'))
    const css = names.find((name) => name.endsWith('.css'))!
    const app = names.find((name) => /^app-.*\.js$/.test(name))!
    assert(boot < html.indexOf(css) && html.indexOf(css) < html.indexOf(app))
    assert.match(
      html,
      new RegExp(`<script type="module" src="${WEB_ASSETS}/${app}">`),
    )
    assert.match(html, /<div id="root"><\/div>/)
  })

  it('declares Mason’s logo as the tab, home-screen and touch icon', () => {
    const attribute = (tag: string, name: string): string | undefined =>
      new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]
    const icons = [...html.matchAll(/<link\b[^>]*>/g)]
      .map(([tag]) => ({
        rel: attribute(tag, 'rel'),
        type: attribute(tag, 'type'),
        sizes: attribute(tag, 'sizes'),
        href: attribute(tag, 'href'),
      }))
      .filter(({ rel }) => rel !== 'stylesheet')
    assert.deepEqual(icons, [
      {
        rel: 'icon',
        type: undefined,
        sizes: '16x16 32x32 48x48 64x64',
        href: '/favicon.ico',
      },
      {
        rel: 'icon',
        type: 'image/png',
        sizes: '256x256',
        href: '/assets/logo/mason-logo-256.png',
      },
      {
        rel: 'icon',
        type: 'image/png',
        sizes: '512x512',
        href: '/assets/logo/mason-logo-512.png',
      },
      {
        rel: 'apple-touch-icon',
        type: undefined,
        sizes: undefined,
        href: '/assets/logo/mason-logo-180.png',
      },
    ])
    assert.doesNotMatch(html, /rel="manifest"/)

    const logos = path.join(assetsDir, 'logo')
    for (const { rel, sizes, href } of icons.slice(1)) {
      // A PNG's width and height are the first two fields of its IHDR chunk.
      const png = readFileSync(path.join(logos, path.basename(href!)))
      assert.equal(png.toString('latin1', 1, 4), 'PNG', href)
      assert.equal(
        `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`,
        rel === 'apple-touch-icon' ? '180x180' : sizes,
        href,
      )
    }
    // An .ico file's directory: a count, then 16 bytes an image, whose first
    // two are its width and height.
    const ico = readFileSync(path.join(logos, 'favicon.ico'))
    const images = Array.from(
      { length: ico.readUInt16LE(4) },
      (_, index) => `${ico[6 + index * 16]}x${ico[7 + index * 16]}`,
    )
    assert.equal(images.join(' '), icons[0]!.sizes)
  })

  it('builds app.css from the library, the tokens, the components and the app’s additions, in that order', () => {
    const css = read(names.find((name) => name.endsWith('.css'))!)
    const library = css.indexOf('--label-primary:')
    const bridge = css.indexOf('html:root:not([data-theme=light])')
    const component = css.indexOf('.m-app{')
    const additions = css.indexOf('.m-dialog{')
    assert(
      library >= 0 &&
        bridge > library &&
        component > bridge &&
        additions > component,
    )
    assert.doesNotMatch(css, /\.x-[a-z]/)
    // The fonts stay where the node serves them.
    for (const font of ['geist-variable', 'jetbrains-mono-variable'])
      assert(css.includes(`url(/assets/fonts/${font}.woff2)`), font)
  })

  it('applies the stored Appearance from theme-boot.js', () => {
    const boot = read('theme-boot.js')
    assert.match(boot, /mason-appearance/)
    assert.doesNotMatch(boot, /\bimport\b|\bexport\b/)
  })
})
