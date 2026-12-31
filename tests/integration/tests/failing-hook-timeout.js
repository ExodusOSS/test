// Run with --jest --testTimeout 100. Every suite should report a hook timeout.
describe('explicit beforeEach timeout', () => {
  beforeEach(() => new Promise(() => {}), 50)
  test('unreachable', () => {})
})

describe('default afterEach timeout', () => {
  afterEach(() => new Promise(() => {}))
  test('passes before teardown', () => {})
})

describe('default beforeAll timeout', () => {
  beforeAll(() => new Promise(() => {}))
  test('unreachable', () => {})
})

describe('explicit afterAll timeout', () => {
  afterAll(() => new Promise(() => {}), 50)
  test('passes before teardown', () => {})
})
