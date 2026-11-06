/** A refusal the API answers with a status. */
export class HostError extends Error {
  override name = 'HostError'
  constructor(readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION' | 'BAD_GATEWAY' | 'TIMEOUT', message: string) {
    super(message)
  }
}
