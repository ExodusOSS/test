import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bin = resolve('bin/index.js')

function runInband(files) {
  const dir = mkdtempSync(join(tmpdir(), 'exodus-inband-crash-'))
  try {
    const names = Object.keys(files)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content)
    }

    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !k.startsWith('EXODUS_TEST_') && !k.startsWith('NODE_TEST') && k !== 'NODE_OPTIONS'
      )
    )

    try {
      const stdout = execFileSync(process.execPath, [bin, ...names], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...env, NO_COLOR: '1', CI: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { status: 0, stdout }
    } catch (err) {
      return { status: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('crashed inband process reports running file as failed and unstarted files as not run', () => {
  const { status, stdout } = runInband({
    'a.inband.test.js':
      "import { test } from 'node:test'\ntest('a passes', async () => { await new Promise((r) => setTimeout(r, 100)) })\n",
    'b.inband.test.js':
      "import { test } from 'node:test'\ntest('b crashes', async () => { await new Promise((r) => setTimeout(r, 100)); process.kill(process.pid, 'SIGKILL') })\n",
    'c.inband.test.js': "import { test } from 'node:test'\ntest('c never runs', () => {})\n",
  })

  expect(status).not.toBe(0)
  expect(stdout).toContain('PASS a passes')
  expect(stdout).toContain('Test suites failed: 2 / 3 (passed: 1 / 3)')

  const failedSection = stdout.slice(stdout.indexOf('Failed test suites:'))
  expect(failedSection).not.toContain('a.inband.test.js')
  expect(failedSection).toContain('b.inband.test.js')
  expect(failedSection).toContain('c.inband.test.js')
  expect(stdout).toContain('c.inband.test.js (not run)')
})

test('crashed first inband file reports first file as failed and remaining files as not run', () => {
  const { status, stdout } = runInband({
    'a.inband.test.js':
      "import { test } from 'node:test'\ntest('a crashes', () => { process.kill(process.pid, 'SIGKILL') })\n",
    'b.inband.test.js': "import { test } from 'node:test'\ntest('b never runs', () => {})\n",
  })

  expect(status).not.toBe(0)
  expect(stdout).toContain('Test suites failed: 2 / 2')

  const failedSection = stdout.slice(stdout.indexOf('Failed test suites:'))
  expect(failedSection).toContain('a.inband.test.js')
  expect(failedSection).toContain('b.inband.test.js')
  expect(failedSection).not.toContain('undefined')
  expect(stdout).toContain('b.inband.test.js (not run)')
})

test('normal inband test failure still reports only the failing file', () => {
  const { status, stdout } = runInband({
    'a.inband.test.js':
      "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('a fails', () => { assert.equal(1, 2) })\n",
    'b.inband.test.js': "import { test } from 'node:test'\ntest('b passes', () => {})\n",
  })

  expect(status).not.toBe(0)
  expect(stdout).toContain('Test suites failed: 1 / 2 (passed: 1 / 2)')

  const failedSection = stdout.slice(stdout.indexOf('Failed test suites:'))
  expect(failedSection).toContain('a.inband.test.js')
  expect(failedSection).not.toContain('b.inband.test.js')
})
