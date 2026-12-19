import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
// The default import is the module object, which Node.js's mock.timers changes
import timers, { setTimeout, setImmediate, setInterval, scheduler } from 'node:timers/promises'

test('timers/promises resolve with the value', async () => {
  assert.equal(await setTimeout(1, 'a'), 'a')
  assert.equal(await setImmediate('b'), 'b')
  assert.equal(await scheduler.wait(1), undefined)
  assert.equal(await scheduler.yield(), undefined)
})

test('timers/promises setInterval', async () => {
  let ticks = 0
  for await (const value of setInterval(1, 'tick')) {
    assert.equal(value, 'tick')
    if (++ticks === 3) break
  }
})

test('timers/promises abort', { skip: typeof AbortController === 'undefined' }, async () => {
  const controller = new AbortController()
  const { signal } = controller
  const pending = [setTimeout(60_000, 'a', { signal }), setImmediate('b', { signal })]
  pending.push(setInterval(60_000, 'c', { signal }).next())
  controller.abort()
  pending.push(setTimeout(1, 'd', { signal })) // already aborted
  for (const promise of pending)
    await assert.rejects(promise, { name: 'AbortError', code: 'ABORT_ERR' })
})

// Bundles' mock.timers reaches test-bundler's timers/promises through the globals it replaces, and Node.js's its
// own; pure engines' mock.timers can't reach Node.js's
const engine = process.env.EXODUS_TEST_ENGINE || 'node:test'
const fakeable = process.env.EXODUS_TEST_ENVIRONMENT === 'bundle' || engine === 'node:test'
test('timers/promises with mock.timers', { skip: !fakeable }, async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    const timeout = timers.setTimeout(60_000, 'a')
    const interval = timers.setInterval(60_000, 'b')
    const tick = interval.next()
    mock.timers.tick(60_000)
    assert.equal(await timeout, 'a')
    assert.deepEqual(await tick, { value: 'b', done: false })
    await interval.return()
  } finally {
    mock.timers.reset()
  }
})
