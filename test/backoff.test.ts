import { describe, expect, it } from 'vitest'
import { backoffDelay } from '../src/backoff.js'

describe('the restart backoff', () => {
  it('backs off as SHADE does: 1 s doubling to 5 min, plus up to a fifth', () => {
    expect([1, 2, 3, 9, 10, 40].map(attempt => backoffDelay(attempt, () => 0))).toEqual([1000, 2000, 4000, 256_000, 300_000, 300_000])
    expect(backoffDelay(1, () => 0.999_999)).toBe(1200)
  })
})
