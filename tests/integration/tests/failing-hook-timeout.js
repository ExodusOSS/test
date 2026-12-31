// Run with --jest --testTimeout 100. Expect deadlines of 50, 100, 120 and 150 ms.
const cleaned = []

describe('explicit beforeEach timeout', () => {
  beforeEach(() => new Promise(() => {}), 50)
  afterEach(() => cleaned.push('afterEach'))
  test('unreachable', () => {})
})

describe('default afterEach timeout', () => {
  afterEach(() => new Promise(() => {}))
  test('passes before teardown', () => {})
})

jest.setTimeout(120)

describe('jest.setTimeout beforeAll timeout', () => {
  beforeAll(() => new Promise(() => {}))
  afterAll(() => cleaned.push('afterAll'))
  test('unreachable', () => {})
})

describe('longer explicit afterAll timeout', () => {
  afterAll(function neverCallsDone(done) {
    expect(typeof done).toBe('function')
  }, 150)
  test('passes before teardown', () => {})
})

test('teardown and subsequent tests still run', () => {
  expect(cleaned).toEqual(['afterEach', 'afterAll'])
})
