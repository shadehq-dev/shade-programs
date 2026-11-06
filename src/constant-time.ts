import { timingSafeEqual } from 'node:crypto'

/** Whether two texts are the same, in constant time (for tokens: the time taken never tells how much matched). */
export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
