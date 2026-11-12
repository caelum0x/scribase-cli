import type { Operation, Problem } from './types.gen.js';

/**
 * Base class for every error the client raises. Carrying a discriminant
 * (`name`) plus the parsed {@link Problem} lets callers branch without
 * string-matching messages.
 */
export class ScribaseError extends Error {
  override readonly name: string = 'ScribaseError';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    // Restore the prototype chain across the TS `extends Error` downlevel gap.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The API replied with a non-2xx status and a `application/problem+json`
 * (RFC 9457) body. Subclasses narrow by status; `problem.code` is the stable,
 * machine-readable discriminator the contract guarantees.
 */
export class ScribaseApiError extends ScribaseError {
  override readonly name: string = 'ScribaseApiError';
  readonly status: number;
  readonly code: string;
  readonly problem: Problem;
  readonly requestId: string | undefined;
  /** `Retry-After` seconds when the server supplied it (429 / 503). */
  readonly retryAfterSeconds: number | undefined;

  constructor(problem: Problem, retryAfterSeconds?: number) {
    super(`${problem.status} ${problem.code}: ${problem.title}`);
    this.status = problem.status;
    this.code = problem.code;
    this.problem = problem;
    this.requestId = problem.request_id;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  /** True for statuses that are safe to retry with the same idempotency key. */
  get retryable(): boolean {
    return this.status === 429 || this.status === 503;
  }
}

export class BadRequestError extends ScribaseApiError {
  override readonly name = 'BadRequestError';
}
export class UnauthorizedError extends ScribaseApiError {
  override readonly name = 'UnauthorizedError';
}
export class ForbiddenError extends ScribaseApiError {
  override readonly name = 'ForbiddenError';
}
export class NotFoundError extends ScribaseApiError {
  override readonly name = 'NotFoundError';
}
export class ConflictError extends ScribaseApiError {
  override readonly name = 'ConflictError';
}
export class QuotaExceededError extends ScribaseApiError {
  override readonly name = 'QuotaExceededError';
}
export class ServiceUnavailableError extends ScribaseApiError {
  override readonly name = 'ServiceUnavailableError';
}

/** Transport failed before a response arrived (DNS, connection, TLS, abort). */
export class NetworkError extends ScribaseError {
  override readonly name = 'NetworkError';
  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

/** A request exceeded the configured per-attempt timeout. */
export class TimeoutError extends ScribaseError {
  override readonly name = 'TimeoutError';
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
  }
}

/** A polled {@link Operation} reached a terminal non-success state. */
export class OperationFailedError extends ScribaseError {
  override readonly name = 'OperationFailedError';
  readonly operation: Operation;
  constructor(operation: Operation) {
    super(
      operation.state === 'cancelled'
        ? `operation ${operation.id} was cancelled`
        : `operation ${operation.id} failed: ${operation.error ?? 'unknown error'}`,
    );
    this.operation = operation;
  }
}

/** Polling a long-running resource exceeded the caller's deadline. */
export class PollTimeoutError extends ScribaseError {
  override readonly name = 'PollTimeoutError';
  constructor(what: string, timeoutMs: number) {
    super(`gave up waiting for ${what} after ${timeoutMs}ms`);
  }
}

const BY_STATUS: Record<number, new (problem: Problem, retryAfter?: number) => ScribaseApiError> = {
  400: BadRequestError,
  401: UnauthorizedError,
  403: ForbiddenError,
  404: NotFoundError,
  409: ConflictError,
  429: QuotaExceededError,
  503: ServiceUnavailableError,
};

/**
 * Build the most specific {@link ScribaseApiError} for a response. When the
 * body is not a well-formed Problem (a proxy 502, an HTML error page) we
 * synthesize one so callers still get a typed `status`/`code` to branch on.
 */
export function errorFromResponse(
  status: number,
  body: unknown,
  retryAfterSeconds?: number,
): ScribaseApiError {
  const problem = coerceProblem(status, body);
  const Ctor = BY_STATUS[problem.status] ?? ScribaseApiError;
  return new Ctor(problem, retryAfterSeconds);
}

function coerceProblem(status: number, body: unknown): Problem {
  if (isProblem(body)) {
    return body;
  }
  const detail =
    typeof body === 'string' && body.length > 0
      ? body.slice(0, 2048)
      : undefined;
  return {
    type: 'about:blank',
    title: 'Unexpected error response',
    status,
    code: 'unexpected_response',
    ...(detail !== undefined ? { detail } : {}),
  };
}

function isProblem(value: unknown): value is Problem {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['type'] === 'string' &&
    typeof candidate['title'] === 'string' &&
    typeof candidate['status'] === 'number' &&
    typeof candidate['code'] === 'string'
  );
}
