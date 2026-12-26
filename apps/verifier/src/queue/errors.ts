/** Retrying this job cannot help, so the queue gives up on it. */
export class TerminalJobError extends Error {
  override readonly name: string = 'TerminalJobError';
}

/** No job can succeed until an operator acts, so the worker stops. */
export class StopWorkerError extends Error {
  override readonly name: string = 'StopWorkerError';
}
