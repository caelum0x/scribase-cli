import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';
import type {
  MigrationInput,
  RunMigrationsRequest,
  RunMigrationsResult,
} from '../types.gen.js';

// The migration wire models live in the generated contract. They are re-exported
// here so callers keep importing them from this resource, with one definition
// that tracks `api/openapi.yaml`.
export type {
  MigrationInput,
  RunMigrationsRequest,
  RunMigrationsResult,
  MigrationDirection,
  MigrationPlanStep,
  MigrationPlan,
  MigrationLintSeverity,
  MigrationLintFinding,
} from '../types.gen.js';

/**
 * Migrations for one environment: plan → lint → apply. A blocking lint finding
 * refuses the migration before a single statement runs. Backs `scribase migrate`.
 */
export class MigrationsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `POST …/migrations` — plan, lint, and (when `apply`) run the migrations. */
  async run(
    ref: EnvironmentRef,
    request: RunMigrationsRequest,
    options?: { signal?: AbortSignal },
  ): Promise<RunMigrationsResult> {
    const result = await this.#http.send<RunMigrationsResult>({
      method: 'POST',
      path: `${environmentPath(ref)}/migrations`,
      body: request,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return result.data;
  }

  /**
   * Plan-and-lint only: forces `apply: false` so nothing is executed. Use this
   * to preview the plan and surface blocking findings before committing.
   */
  async plan(
    ref: EnvironmentRef,
    migrations: MigrationInput[],
    options?: { signal?: AbortSignal },
  ): Promise<RunMigrationsResult> {
    return this.run(ref, { migrations, apply: false }, options);
  }
}
