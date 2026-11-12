import type { HttpTransport } from '../client.js';
import { OperationFailedError, PollTimeoutError } from '../errors.js';
import type { Operation, OperationState, PortableIdentifier } from '../types.gen.js';

const TERMINAL_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  'succeeded',
  'failed',
  'cancelled',
]);

/** True once an operation can no longer change state. */
export function isTerminal(state: OperationState): boolean {
  return TERMINAL_STATES.has(state);
}

export interface WaitOptions {
  /** Poll interval in milliseconds. Default 1000. */
  intervalMs?: number;
  /** Give up after this many milliseconds. Default 300000 (5 min). */
  timeoutMs?: number;
  /** Invoked on every poll with the latest operation snapshot. */
  onUpdate?: (operation: Operation) => void;
  /** Throw {@link OperationFailedError} on failed/cancelled. Default true. */
  throwOnFailure?: boolean;
  /** Caller cancellation for the whole poll loop. */
  signal?: AbortSignal;
}

/**
 * Asynchronous operations — the handle every mutation returns. `wait` polls
 * until the operation is terminal, so agents can turn "accepted" into "done"
 * without re-implementing backoff at each call site.
 */
export class OperationsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /**
   * `GET /v1/operations/{id}` — requires the organization scope header
   * (`X-Scribase-Organization-ID`) for membership resolution.
   */
  async get(
    operationId: PortableIdentifier,
    organizationId: PortableIdentifier,
  ): Promise<Operation> {
    const result = await this.#http.send<Operation>({
      method: 'GET',
      path: `/v1/operations/${encodeURIComponent(operationId)}`,
      organizationHeader: organizationId,
    });
    return result.data;
  }

  /**
   * Poll `get` until the operation reaches a terminal state. Resolves with the
   * terminal {@link Operation}; by default throws {@link OperationFailedError}
   * when it terminates as `failed`/`cancelled`.
   */
  async wait(
    operationId: PortableIdentifier,
    organizationId: PortableIdentifier,
    options?: WaitOptions,
  ): Promise<Operation> {
    const intervalMs = options?.intervalMs ?? 1000;
    const timeoutMs = options?.timeoutMs ?? 300_000;
    const throwOnFailure = options?.throwOnFailure ?? true;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      options?.signal?.throwIfAborted();
      const operation = await this.get(operationId, organizationId);
      options?.onUpdate?.(operation);

      if (isTerminal(operation.state)) {
        if (
          throwOnFailure &&
          (operation.state === 'failed' || operation.state === 'cancelled')
        ) {
          throw new OperationFailedError(operation);
        }
        return operation;
      }

      if (Date.now() + intervalMs > deadline) {
        throw new PollTimeoutError(`operation ${operationId}`, timeoutMs);
      }
      await sleep(intervalMs, options?.signal);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason ?? new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
