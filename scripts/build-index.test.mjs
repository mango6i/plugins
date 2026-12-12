import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'

const script = fileURLToPath(new URL('./build-index.mjs', import.meta.url))

// Valid minimal stored ZIP: the fixture is data, not an executable plugin.
function packageZip(descriptionLength) {
  const name = Buffer.from('plugin.json')
  const data = Buffer.from(JSON.stringify({ id: 'example.theme', version: '1.0.0', name: 'Test', description: 'a'.repeat(descriptionLength) }))
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt16LE(20, 4)
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(crc32(data), 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + data.length, 16)
  return Buffer.concat([local, name, data, central, name, end])
}

function fixture(run, descriptionLength = 0) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'market-gate-test-'))
  try {
    const archive = packageZip(descriptionLength)
    fs.writeFileSync(path.join(cwd, 'fixture.zip'), archive)
    fs.writeFileSync(path.join(cwd, 'registry.json'), JSON.stringify({
      schema: 1,
      plugins: [{
        id: 'example.theme',
        version: '1.0.0',
        kind: 'theme',
        download_url: 'https://github.com/example/public-plugin/releases/download/v1.0.0/package.zip',
        sha256: crypto.createHash('sha256').update(archive).digest('hex'),
      }],
    }))
    fs.writeFileSync(path.join(cwd, 'withdrawn.json'), '{"schema":1,"withdrawn":[]}')
    fs.writeFileSync(path.join(cwd, 'fake-fetch.mjs'), `
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      globalThis.fetch = async (url, options) => {
        assert.equal(new URL(url).hostname, 'github.com')
        assert.equal(new Headers(options.headers).has('authorization'), false)
        assert.ok(options.signal instanceof AbortSignal)
        const bytes = fs.readFileSync('fixture.zip')
        const expectedSize = process.env.TEST_OVERSIZE ? '268435457' : String(bytes.length)
        return new Response(bytes, { headers: { 'content-length': expectedSize } })
      }
    `)
    const doctor = path.join(cwd, 'doctor')
    fs.writeFileSync(doctor, `#!${process.execPath}
      const expected = process.env.TEST_SCAN_MODE
      console.log(JSON.stringify(expected === 'empty-report' ? {} : {
        hard_blocked: expected === 'blocked',
        hard_findings: expected === 'blocked' ? [{ check: 'example', message: 'Test verdict' }] : [],
        tier: 'L1',
      }))
      if (expected === 'failed' || expected === 'blocked') process.exitCode = 1
    `, { mode: 0o700 })
    const invoke = (env = {}) => spawnSync(process.execPath, [
      '--import', path.join(cwd, 'fake-fetch.mjs'), script, '--reims-bin', doctor, '--out-dir', 'dist',
    ], {
      cwd, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, GITHUB_TOKEN: 'fixture-only-token', ...env },
    })
    run({ cwd, invoke })
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

test('public archive download never receives the write token and valid package is indexed', () => {
  fixture(({ cwd, invoke }) => {
    const result = invoke()
    assert.equal(result.status, 0, result.stderr)
    const index = JSON.parse(fs.readFileSync(path.join(cwd, 'dist/index.json'), 'utf8'))
    assert.equal(index.plugins[0].id, 'example.theme')
    assert.equal(index.plugins[0].tier, 'L1')
  })
})

test('declared oversized response never produces an index', () => {
  fixture(({ cwd, invoke }) => {
    const result = invoke({ TEST_OVERSIZE: '1' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Archive exceeds 268435456/)
    assert.equal(fs.existsSync(path.join(cwd, 'dist/index.json')), false)
  })
})

test('missing, failed and hard-blocked doctor verdicts prevent publication', () => {
  for (const [mode, message] of [
    ['empty-report', /did not report a validation verdict/],
    ['failed', /doctor failed \(exit=1/],
    ['blocked', /static security gate blocked/],
  ]) {
    fixture(({ cwd, invoke }) => {
      const result = invoke({ TEST_SCAN_MODE: mode })
      assert.equal(result.status, 1)
      assert.match(result.stderr, message)
      assert.equal(fs.existsSync(path.join(cwd, 'dist/index.json')), false)
    })
  }
})

test('manifest content is bounded independently of the public archive', () => {
  fixture(({ cwd, invoke }) => {
    const result = invoke()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /plugin\.json exceeds 1048576/)
    assert.equal(fs.existsSync(path.join(cwd, 'dist/index.json')), false)
  }, 1024 * 1024)
})
