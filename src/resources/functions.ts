import type { HttpTransport } from '../client.js';
import type { EnvironmentReference } from '../types.gen.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** Response of {@link FunctionsResource.list}. */
export interface FunctionsList {
  /** The environment the inventory belongs to. */
  environment: EnvironmentReference;
  /**
   * The deployed edge functions, opaque function records. Empty when the runtime
   * is unreachable or has no functions deployed yet.
   */
  functions: unknown[];
  /**
   * Present only when the list was degraded to empty; explains why. `null` on a
   * healthy, populated response.
   */
  notes: string | null;
}

/** Body of {@link FunctionsResource.deploy}. Pass `source`, `files`, or both. */
export interface DeployFunctionRequest {
  /** Letters, digits, hyphens, or underscores. */
  name: string;
  /** The entrypoint's source code. */
  source?: string;
  /**
   * Every module of a multi-file function, keyed by path relative to
   * `supabase/functions` (`hello/index.ts`, `_shared/cors.ts`), with
   * `entrypoint: 'hello/index.ts'`. No `..` segments.
   */
  files?: Record<string, string>;
  /** `index.ts` (default) or `<directory>/index.ts` inside `files`. */
  entrypoint?: string;
  /** A Deno import map (`{ imports: { ... } }`). */
  import_map?: { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> };
  /**
   * Require a valid project JWT (`apikey` or `Authorization`) on every call.
   * Defaults to true on the runtime, like `verify_jwt` in `supabase/config.toml`.
   */
  verify_jwt?: boolean;
}

/**
 * Envelope of a deploy or invoke: the function name and the runtime's reply.
 * `result` is the runtime's JSON verbatim, or its text body as a string.
 */
export interface FunctionResult<T = unknown> {
  function: string;
  result: T;
}

const FUNCTION_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * Functions — the edge-functions inventory for an environment. Lists
 * the environment's deployed functions and their status via the control plane's
 * server-side proxy to the per-env functions runtime admin API. The read degrades
 * softly: an unreachable or not-yet-deployed runtime yields an empty list plus a
 * `notes` string explaining the empty state.
 */
export class FunctionsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/functions` — the environment's edge functions. */
  async list(ref: EnvironmentRef): Promise<FunctionsList> {
    const result = await this.#http.send<FunctionsList>({
      method: 'GET',
      path: `${environmentPath(ref)}/functions`,
    });
    return result.data;
  }

  /**
   * `POST …/environments/{env}/functions` — deploy (create or replace) a
   * function. Unlike the list, a failed deploy surfaces as an error.
   */
  async deploy(ref: EnvironmentRef, request: DeployFunctionRequest): Promise<FunctionResult> {
    assertFunctionName(request.name);
    if (request.source === undefined && request.files === undefined) {
      throw new RangeError('deploy needs source or files');
    }
    const result = await this.#http.send<FunctionResult>({
      method: 'POST',
      path: `${environmentPath(ref)}/functions`,
      body: request,
    });
    return result.data;
  }

  /**
   * `POST …/environments/{env}/functions/{name}/invoke` — invoke a deployed
   * function with an optional JSON payload.
   */
  async invoke<T = unknown>(
    ref: EnvironmentRef,
    name: string,
    payload: Record<string, unknown> = {},
  ): Promise<FunctionResult<T>> {
    assertFunctionName(name);
    const result = await this.#http.send<FunctionResult<T>>({
      method: 'POST',
      path: `${environmentPath(ref)}/functions/${encodeURIComponent(name)}/invoke`,
      body: payload,
    });
    return result.data;
  }
}

function assertFunctionName(name: string): void {
  if (!FUNCTION_NAME.test(name)) {
    throw new RangeError('function name must be letters, digits, hyphens, or underscores');
  }
}
