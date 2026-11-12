import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** How much a finding is likely to matter. */
export type InsightSeverity = 'info' | 'warning' | 'critical';

/** How sure the analyzer is, given it works from statistics rather than traces. */
export type InsightConfidence = 'certain' | 'likely' | 'possible';

/** A change an agent can apply without asking a human to interpret anything. */
export interface InsightRemediation {
  /** One sentence describing the change. */
  summary: string;
  /** SQL to apply; `null` when the fix is a code change, not a schema change. */
  sql: string | null;
  /** True when applying this can block writes or rewrite a table. */
  requires_review: boolean;
}

/**
 * One advisor result: a machine-applicable change plus the query that proves
 * whether it worked.
 */
export interface InsightFinding {
  /** Stable machine identifier, e.g. `rls.per_row_subquery`. */
  code: string;
  severity: InsightSeverity;
  confidence: InsightConfidence;
  /** Short human title. */
  title: string;
  /** The object this is about, e.g. `public.documents`. */
  subject: string;
  /** Measured facts the finding was derived from. */
  evidence: Record<string, string>;
  remediation: InsightRemediation;
  /** SQL that returns the metric to re-check after applying the remediation. */
  verification: string | null;
}

/** The advisor report for an environment: the analyzed findings, worst first. */
export interface InsightsReport {
  findings: InsightFinding[];
}

/**
 * Insights — the read-only workload advisor. It collects the workload from the
 * tenant database and returns machine-actionable findings, each carrying the
 * evidence, remediation SQL, and verification SQL an agent needs.
 */
export class InsightsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/insights` — the analyzed advisor findings. */
  async get(ref: EnvironmentRef): Promise<InsightsReport> {
    const result = await this.#http.send<InsightsReport>({
      method: 'GET',
      path: `${environmentPath(ref)}/insights`,
    });
    return result.data;
  }
}
