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
    fs.mkdirSync(path.join(cwd, 'profile'))
    fs.writeFileSync(path.join(cwd, 'profile', 'location.json'), 'fixture profile')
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
      const fs = require('node:fs')
      const expected = fs.readFileSync('fixture-mode', 'utf8')
      fs.writeFileSync('doctor-call.json', JSON.stringify({
        args: process.argv.slice(2),
        dataRoot: process.env.REIMS_GO_DATA_ROOT,
        rootExists: fs.statSync(process.env.REIMS_GO_DATA_ROOT).isDirectory(),
        locationFile: process.env.REIMS_GO_LOCATION_FILE,
        platform: process.env.REIMS_GO_PLATFORM,
        hasToken: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
      }))
      const report = {
        plugin_id: 'example.theme',
        version: '1.0.0',
        passed: expected !== 'blocked',
        hard_blocked: expected === 'blocked',
        hard_findings: expected === 'blocked' ? [{ check: 'example', message: 'Test verdict' }] : [],
        tier: 'L1',
      }
      if (expected === 'no-pass') delete report.passed
      if (expected === 'not-passed') report.passed = false
      if (expected === 'string-pass') report.passed = 'true'
      if (expected === 'wrong-id') report.plugin_id = 'other.theme'
      if (expected === 'wrong-version') report.version = '1.0.1'
      if (expected === 'no-id') delete report.plugin_id
      if (expected === 'no-version') delete report.version
      console.log(JSON.stringify(expected === 'empty-report' ? {} : report))
      if (expected === 'failed' || expected === 'blocked') process.exitCode = 1
    `, { mode: 0o700 })
    const invoke = (env = {}) => {
      fs.writeFileSync(path.join(cwd, 'fixture-mode'), env.TEST_SCAN_MODE || 'valid')
      return spawnSync(process.execPath, [
        '--import', path.join(cwd, 'fake-fetch.mjs'), script, '--reims-bin', doctor, '--out-dir', 'dist',
      ], {
        cwd, encoding: 'utf8', timeout: 10_000,
        env: {
          ...process.env, GITHUB_TOKEN: 'fixture-only-token', GH_TOKEN: 'fixture-only-token',
          REIMS_GO_DATA_ROOT: path.join(cwd, 'profile'),
          REIMS_GO_LOCATION_FILE: path.join(cwd, 'profile', 'location.json'),
          REIMS_GO_PLATFORM: 'windows-x64', ...env,
        },
      })
    }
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

test('doctor uses a disposable data root, never the configured profile or credentials', () => {
  for (const mode of ['valid', 'blocked']) {
    fixture(({ cwd, invoke }) => {
      const result = invoke({ TEST_SCAN_MODE: mode })
      assert.equal(result.status, mode === 'valid' ? 0 : 1, result.stderr)
      const call = JSON.parse(fs.readFileSync(path.join(cwd, 'doctor-call.json'), 'utf8'))
      const zip = call.args.at(-1)
      assert.deepEqual(call.args, ['--data-root', call.dataRoot, 'plugin', 'doctor', '--json', zip])
      assert.equal(call.rootExists, true)
      assert.equal(path.dirname(call.dataRoot), path.dirname(zip))
      assert.notEqual(call.dataRoot, path.join(cwd, 'profile'))
      assert.equal(call.locationFile, path.join(call.dataRoot, 'location.json'))
      assert.equal(call.platform, 'windows-x64')
      assert.equal(call.hasToken, false)
      assert.equal(fs.existsSync(call.dataRoot), false)
      assert.equal(fs.readFileSync(path.join(cwd, 'profile', 'location.json'), 'utf8'), 'fixture profile')
    })
  }
})

test('doctor must explicitly pass the exact plugin and version before indexing', () => {
  for (const mode of ['no-pass', 'not-passed', 'string-pass', 'wrong-id', 'wrong-version', 'no-id', 'no-version']) {
    fixture(({ cwd, invoke }) => {
      const result = invoke({ TEST_SCAN_MODE: mode })
      assert.equal(result.status, 1, mode)
      assert.match(result.stderr, /doctor did not pass|doctor identity mismatch/)
      for (const file of ['index.json', 'changes.json']) {
        assert.equal(fs.existsSync(path.join(cwd, 'dist', file)), false, mode)
      }
    })
  }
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
