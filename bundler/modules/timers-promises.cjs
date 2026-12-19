// node:timers/promises on top of the global timers, looked up on each call so that fake timers apply to it

const abortError = (signal) =>
  Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  })

function later(set, clear, args, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clear(timer)
      reject(abortError(signal))
    }

    const timer = set(
      (value) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      },
      ...args
    )
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const setTimeout = (delay, value, options) =>
  later(globalThis.setTimeout, globalThis.clearTimeout, [delay, value], options)

// Engines without setImmediate (most barebone ones) get a 0 ms timeout
const setImmediate = (value, options) =>
  globalThis.setImmediate
    ? later(globalThis.setImmediate, globalThis.clearImmediate, [value], options)
    : setTimeout(0, value, options)

// A real interval, as in Node.js: ticks that come while the loop body runs are yielded after it
async function* setInterval(delay, value, { signal } = {}) {
  const clear = globalThis.clearInterval
  let pending = 0
  let wake
  const timer = globalThis.setInterval(() => {
    pending++
    wake?.()
  }, delay)
  const onAbort = () => wake?.()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (!signal?.aborted) {
      if (pending === 0) await new Promise((resolve) => (wake = resolve))
      for (; pending > 0; pending--) yield value
    }

    throw abortError(signal)
  } finally {
    clear(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

const scheduler = {
  wait: (delay, options) => setTimeout(delay, undefined, options),
  yield: () => setImmediate(),
}

module.exports = { setTimeout, setImmediate, setInterval, scheduler }
