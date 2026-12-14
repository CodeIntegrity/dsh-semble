import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  CAPTURE_LIMIT_BYTES,
  childEnvironment,
  DEFAULT_MAX_CONCURRENT,
  parseSembleArgs,
  runSemble,
  SEMBLE_UPSTREAM_VERSION,
  SEMBLE_UVX_PREFIX,
  SEMBLE_USAGE,
} from '../lib/cli.js'

/** `node -e <script>` is a portable stand-in for the pinned uvx invocation. */
const NODE_PREFIX = ['-e']

describe('parseSembleArgs', () => {
  it('maps the allow-listed subcommands', () => {
    assert.deepEqual(parseSembleArgs('savings'), { kind: 'run', argv: ['savings'] })
    assert.deepEqual(parseSembleArgs('  file-types  '), { kind: 'run', argv: ['file-types'] })
    assert.deepEqual(parseSembleArgs('version'), { kind: 'run', argv: ['--version'] })
  })

  it('forwards clear only with an explicit target the CLI accepts', () => {
    assert.deepEqual(parseSembleArgs('clear index'), { kind: 'run', argv: ['clear', 'index'] })
    assert.deepEqual(parseSembleArgs('clear orphans'), { kind: 'run', argv: ['clear', 'orphans'] })
    assert.deepEqual(parseSembleArgs('clear savings'), { kind: 'run', argv: ['clear', 'savings'] })
    assert.deepEqual(parseSembleArgs('clear all'), { kind: 'run', argv: ['clear', 'all'] })
  })

  it('shows usage for a bare clear instead of deleting anything', () => {
    assert.deepEqual(parseSembleArgs('clear'), { kind: 'usage' })
    assert.deepEqual(parseSembleArgs('clear  '), { kind: 'usage' })
  })

  it('shows usage for a clear target outside the CLI surface', () => {
    assert.deepEqual(parseSembleArgs('clear everything'), { kind: 'usage' })
    assert.deepEqual(parseSembleArgs('clear all extra'), { kind: 'usage' })
  })

  it('shows usage for empty input', () => {
    assert.deepEqual(parseSembleArgs(''), { kind: 'usage' })
    assert.deepEqual(parseSembleArgs(undefined), { kind: 'usage' })
    assert.deepEqual(parseSembleArgs('   '), { kind: 'usage' })
  })

  it('rejects anything outside the allow-list, including extra words', () => {
    assert.deepEqual(parseSembleArgs('savings --format json'), {
      kind: 'unknown',
      name: 'savings --format json',
    })
    assert.deepEqual(parseSembleArgs('rm -rf /'), { kind: 'unknown', name: 'rm -rf /' })
  })

  it('keeps the usage text free of ANSI escapes', () => {
    assert.match(SEMBLE_USAGE, /savings/)
    assert.match(SEMBLE_USAGE, /file-types/)
    assert.match(SEMBLE_USAGE, /clear index/)
    assert.doesNotMatch(SEMBLE_USAGE, /\u001B\[/)
  })
})

describe('runSemble', () => {
  it('captures stdout from a successful child', async () => {
    const result = await runSemble(['process.stdout.write("hello")'], {
      command: process.execPath,
      prefix: NODE_PREFIX,
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'hello')
    assert.equal(result.stderr, '')
    assert.equal(result.error, undefined)
  })

  it('reports a non-zero exit with its stderr', async () => {
    const result = await runSemble(['process.stderr.write("oops"); process.exit(3)'], {
      command: process.execPath,
      prefix: NODE_PREFIX,
    })
    assert.equal(result.code, 3)
    assert.match(result.stderr, /oops/)
  })

  it('surfaces a missing executable as an error instead of throwing', async () => {
    const result = await runSemble([], { command: 'dsh-semble-definitely-not-installed' })
    assert.equal(result.code, null)
    assert.match(result.error ?? '', /ENOENT|not found/i)
  })

  it('gives up on a child that outlives the timeout', async () => {
    const result = await runSemble(['setTimeout(() => {}, 5000)'], {
      command: process.execPath,
      prefix: NODE_PREFIX,
      timeoutMs: 200,
    })
    assert.equal(result.timedOut, true)
    assert.equal(result.code, null)
  })

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    // Windows reports a kill as an exit code instead of a signal, so only the
    // POSIX run observes the escalation; both must still settle as timedOut.
    const trap = process.platform === 'win32' ? '' : "process.on('SIGTERM', () => {})"
    const result = await runSemble([`${trap}; setTimeout(() => {}, 60_000)`], {
      command: process.execPath,
      prefix: NODE_PREFIX,
      timeoutMs: 200,
    })
    assert.equal(result.timedOut, true)
    if (process.platform !== 'win32') assert.equal(result.signal, 'SIGKILL')
  })

  it('kills the child when the invocation is aborted', async () => {
    const controller = new AbortController()
    const pending = runSemble(['setTimeout(() => {}, 5000)'], {
      command: process.execPath,
      prefix: NODE_PREFIX,
      signal: controller.signal,
    })
    controller.abort()
    const result = await pending
    assert.equal(result.aborted, true)
  })

  it('caps oversized stdout at the byte limit and marks the cut', async () => {
    const result = await runSemble([`process.stdout.write("x".repeat(${300 * 1024}))`], {
      command: process.execPath,
      prefix: NODE_PREFIX,
    })
    assert.equal(result.code, 0)
    assert.ok(result.stdout.startsWith('x'.repeat(CAPTURE_LIMIT_BYTES)))
    assert.match(result.stdout, /output truncated by dsh-semble/)
  })

  it('never splits a multi-byte character at the cut', async () => {
    // '你' takes 3 UTF-8 bytes and CAPTURE_LIMIT_BYTES = 3 * 87381 + 1, so the
    // leftover byte of character 87382 must be dropped, not decoded into garbage.
    const result = await runSemble(['process.stdout.write("你".repeat(200000))'], {
      command: process.execPath,
      prefix: NODE_PREFIX,
    })
    assert.ok(result.stdout.startsWith('你'.repeat(87381)))
    assert.ok(!result.stdout.includes('你'.repeat(87382)))
    assert.ok(!result.stdout.includes('\uFFFD'))
    assert.match(result.stdout, /output truncated by dsh-semble/)
  })

  it('passes the caller environment through to the child', async () => {
    const script =
      'console.log(process.env.DSH_SEMBLE_PROBE, process.env.NO_COLOR, process.env.PYTHONUTF8, process.env.PYTHONIOENCODING)'
    const result = await runSemble([script], {
      command: process.execPath,
      prefix: NODE_PREFIX,
      env: { DSH_SEMBLE_PROBE: '42' },
    })
    assert.equal(result.stdout.trim(), '42 1 1 utf-8')
  })

  it('withholds host variables that are not on the allow-list', async () => {
    // The child is third-party code: a host credential that happens to be in
    // process.env must not be readable by it, while the variables uv and the
    // model download actually need must survive.
    const script = [
      'console.log(JSON.stringify({',
      '  secret: process.env.DSH_SEMBLE_SECRET ?? null,',
      '  proxy: process.env.HTTPS_PROXY ?? null,',
      '  semble: process.env.SEMBLE_MODEL_NAME ?? null,',
      '  uv: process.env.UV_CACHE_DIR ?? null,',
      '  path: process.env.PATH ?? process.env.Path ?? null,',
      '}))',
    ].join(' ')
    const names = ['DSH_SEMBLE_SECRET', 'HTTPS_PROXY', 'SEMBLE_MODEL_NAME', 'UV_CACHE_DIR']
    /** @type {Record<string, string | undefined>} */
    const saved = {}
    for (const name of names) saved[name] = process.env[name]
    process.env.DSH_SEMBLE_SECRET = 'host-only'
    process.env.HTTPS_PROXY = 'http://proxy.internal:8080'
    process.env.SEMBLE_MODEL_NAME = 'local-model'
    process.env.UV_CACHE_DIR = '/tmp/uv-cache'

    try {
      const result = await runSemble([script], { command: process.execPath, prefix: NODE_PREFIX })
      assert.equal(result.code, 0)
      const seen = JSON.parse(result.stdout)
      assert.equal(seen.secret, null, 'a non-allow-listed host variable reached the child')
      assert.equal(seen.proxy, 'http://proxy.internal:8080', 'proxy variables must pass through')
      assert.equal(seen.semble, 'local-model', 'SEMBLE_* must pass through')
      assert.equal(seen.uv, '/tmp/uv-cache', 'UV_* must pass through')
      assert.ok(typeof seen.path === 'string' && seen.path.length > 0, 'PATH must reach the child')
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
    }
  })

  it('keeps the runner-owned variables above a configured override', async () => {
    const script = 'console.log(process.env.NO_COLOR, process.env.PYTHONUTF8)'
    const result = await runSemble([script], {
      command: process.execPath,
      prefix: NODE_PREFIX,
      env: { NO_COLOR: '0', PYTHONUTF8: '0' },
    })
    assert.equal(result.stdout.trim(), '1 1')
  })

  it('pins the upstream release in the shipped uvx prefix', () => {
    assert.match(SEMBLE_UPSTREAM_VERSION, /^\d+\.\d+\.\d+$/)
    assert.deepEqual(SEMBLE_UVX_PREFIX, ['--from', `semble[mcp]==${SEMBLE_UPSTREAM_VERSION}`, 'semble'])
  })

  it('builds the child environment from an allow-list, not the whole host env', () => {
    const env = childEnvironment({ EXTRA: 'x' }, {
      PATH: '/usr/bin',
      HF_ENDPOINT: 'https://hf-mirror.com',
      GITHUB_TOKEN: 'secret',
      Path: 'C:\\Windows',
    })
    assert.equal(env.PATH, '/usr/bin')
    assert.equal(env.HF_ENDPOINT, 'https://hf-mirror.com')
    assert.equal(env.Path, 'C:\\Windows')
    assert.equal(env.EXTRA, 'x')
    assert.equal(env.GITHUB_TOKEN, undefined)
    assert.equal(env.NO_COLOR, '1')
    assert.equal(env.PYTHONUTF8, '1')
  })

  it('bounds concurrent invocations to DEFAULT_MAX_CONCURRENT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-semble-conc-'))
    const traceFile = join(dir, 'trace.txt')
    const script = [
      'const fs = require("node:fs");',
      'fs.appendFileSync(process.env.TRACE_FILE, "+");',
      'setTimeout(() => { fs.appendFileSync(process.env.TRACE_FILE, "-"); }, 80);',
    ].join(' ')

    try {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          runSemble([script], {
            command: process.execPath,
            prefix: NODE_PREFIX,
            env: { TRACE_FILE: traceFile },
          }),
        ),
      )

      assert.equal(results.every((r) => r.code === 0), true)
      const trace = readFileSync(traceFile, 'utf8')
      let active = 0
      let peak = 0
      for (const ch of trace) {
        if (ch === '+') {
          active += 1
          if (active > peak) peak = active
        } else if (ch === '-') {
          active -= 1
        }
      }
      assert.equal(trace.length, 8)
      assert.equal(active, 0)
      assert.ok(peak <= DEFAULT_MAX_CONCURRENT, `expected peak <= ${DEFAULT_MAX_CONCURRENT}, got ${peak}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('honors a custom maxConcurrent limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-semble-conc-one-'))
    const traceFile = join(dir, 'trace.txt')
    const script = [
      'const fs = require("node:fs");',
      'fs.appendFileSync(process.env.TRACE_FILE, "+");',
      'setTimeout(() => { fs.appendFileSync(process.env.TRACE_FILE, "-"); }, 60);',
    ].join(' ')

    try {
      const results = await Promise.all(
        Array.from({ length: 3 }, () =>
          runSemble([script], {
            command: process.execPath,
            prefix: NODE_PREFIX,
            env: { TRACE_FILE: traceFile },
            maxConcurrent: 1,
          }),
        ),
      )
      assert.equal(results.every((r) => r.code === 0), true)
      const trace = readFileSync(traceFile, 'utf8')
      let active = 0
      let peak = 0
      for (const ch of trace) {
        if (ch === '+') {
          active += 1
          peak = Math.max(peak, active)
        } else {
          active -= 1
        }
      }
      assert.equal(peak, 1)
      assert.equal(active, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts a queued invocation without spawning or leaking a slot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-semble-abort-queue-'))
    const markerFile = join(dir, 'queued-ran.txt')
    const holdScript = 'setTimeout(() => {}, 150)'
    const queuedScript = `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`

    try {
      const holders = Array.from({ length: DEFAULT_MAX_CONCURRENT }, () =>
        runSemble([holdScript], {
          command: process.execPath,
          prefix: NODE_PREFIX,
        }),
      )

      const controller = new AbortController()
      const queued = runSemble([queuedScript], {
        command: process.execPath,
        prefix: NODE_PREFIX,
        signal: controller.signal,
      })

      controller.abort()
      const queuedResult = await queued
      assert.equal(queuedResult.aborted, true)
      assert.equal(queuedResult.code, null)

      const holderResults = await Promise.all(holders)
      assert.equal(holderResults.every((r) => r.code === 0), true)

      // Slot must still be healthy for a subsequent invocation.
      const followUp = await runSemble(['process.stdout.write("ok")'], {
        command: process.execPath,
        prefix: NODE_PREFIX,
      })
      assert.equal(followUp.code, 0)
      assert.equal(followUp.stdout, 'ok')
      assert.throws(() => readFileSync(markerFile))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
