import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { compareVersions, parseRange, versionParts } from './versions.js'

describe('Test-machine versions and ranges', () => {
  it('compares part by part, a missing part being 0', () => {
    assert.equal(compareVersions('24.04', '24.4'), 0)
    assert.equal(compareVersions('24', '24.0'), 0)
    assert(compareVersions('24.10', '24.04') > 0)
    assert(compareVersions('9', '10') < 0)
    assert.deepEqual(versionParts('24.04'), [24, 4])
    assert.equal(versionParts('24.x'), undefined)
  })

  it('holds a version when every comparator holds', () => {
    const range = parseRange('>=24.04 <26')
    assert.equal(range.text, '>=24.04 <26')
    assert(range.holds('24.04'))
    assert(range.holds('25.10'))
    assert(!range.holds('26.04'))
    assert(!range.holds('22.04'))
    assert(!range.holds('latest'))
    assert(parseRange('>24.04').holds('24.10'))
    assert(!parseRange('>24.04').holds('24.4'))
    assert(parseRange('<=12').holds('12'))
    assert(!parseRange('<=12').holds('12.1'))
  })

  it('reads ^, ~, *, = and a bare version', () => {
    assert(parseRange('^24.04').holds('24.10'))
    assert(!parseRange('^24.04').holds('25.04'))
    assert(!parseRange('^24.04').holds('23.10'))
    assert(parseRange('~24.04').holds('24.04'))
    assert(!parseRange('~24.04').holds('24.10'))
    assert(!parseRange('~24.04').holds('24.05'))
    assert(parseRange('~12').holds('12.7'))
    assert(!parseRange('~12').holds('13'))
    assert(parseRange('*').holds('1.2.3'))
    assert(parseRange('=12').holds('12'))
    assert(parseRange('12').holds('12.0'))
    assert(!parseRange('12').holds('13'))
  })

  it('refuses anything else with one sentence', () => {
    for (const text of [
      '>=',
      '24.x',
      'latest',
      '',
      '>=24.04  <26',
      ' 24',
      '24 ',
      '=>24',
      '^',
    ])
      assert.throws(
        () => parseRange(text),
        (error: Error) => error.message === `Version range ${text} is invalid`,
        text,
      )
  })
})
