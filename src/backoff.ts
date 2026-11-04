/*
 * How long to wait before starting a stopped service again: SHADE's rule (shade/kernel/backoff.ts), 1 s doubling to
 * 5 min, with up to a fifth more as jitter so what failed together does not all start again at once.
 */

export const BACKOFF_FIRST_MS = 1_000
export const BACKOFF_MAX_MS = 300_000
export const BACKOFF_JITTER = 0.2

/**
 * The wait before try number `attempt` (1 for the first restart), in milliseconds: 1, 2, 4 … 256 and then 300
 * seconds, plus 0 to 20 % of it.
 * @param random a number in [0, 1), `Math.random` in production; given in tests.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt))
  const base = Math.min(BACKOFF_FIRST_MS * 2 ** Math.min(n - 1, 30), BACKOFF_MAX_MS)
  const share = Math.min(Math.max(random(), 0), 1)
  return Math.round(base + base * BACKOFF_JITTER * share)
}
