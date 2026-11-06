import { Store } from '../../src/store.js'

/** A store that keeps its state in memory only. */
export class MemoryStore extends Store {
  constructor() {
    super('')
  }

  override save() {
    return Promise.resolve()
  }
}
