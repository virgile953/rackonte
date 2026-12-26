export class AgentUpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 | 503 = 400,
  ) {
    super(message)
    this.name = 'AgentUpdateError'
  }
}
