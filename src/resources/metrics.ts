import type { HttpTransport } from '../client.js';
import type { EnvironmentReference } from '../types.gen.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** One sample in a metric series. */
export interface MetricPoint {
  /** Sample time, epoch seconds. */
  epoch_seconds: number;
  /** Measured value at the sample time. */
  value: number;
}

/** One named metric and its samples over the reported range. */
export interface MetricSeries {
  /**
   * Stable metric identifier, e.g. `requests`, `latency_ms`, `errors`,
   * `db_connections`.
   */
  metric: string;
  /** Human-readable unit, e.g. `count` or `ms`. */
  unit: string;
  /** The samples, oldest first. Empty when no sample is available. */
  points: MetricPoint[];
}

/**
 * The time range the series cover, in epoch seconds. A single-sample series
 * reports `start === end` and a zero step.
 */
export interface MetricsRange {
  /** Inclusive range start. */
  start_epoch_seconds: number;
  /** Inclusive range end. */
  end_epoch_seconds: number;
  /** Step between samples; `0` for a single point-in-time snapshot. */
  step_seconds: number;
}

/** Response of {@link MetricsResource.get}. */
export interface MetricsReport {
  /** The environment the metrics belong to. */
  environment: EnvironmentReference;
  /** Where the sample came from, e.g. `postgres` or `unavailable`. */
  source: string;
  /** The time range the series cover. */
  range: MetricsRange;
  /** The metric series, one entry per tracked metric. */
  series: MetricSeries[];
  /** Human-readable note about the sample source or an empty state. */
  notes: string;
}

/**
 * Metrics — the read-only operational metrics surface for an environment.
 * Returns a small time-series envelope (request volume, latency, errors, database
 * connections) via the control plane's metrics proxy. The read degrades softly:
 * an unconfigured or unreachable environment yields empty series plus a `notes`
 * string explaining the empty state.
 */
export class MetricsResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/metrics` — recent operational metrics. */
  async get(ref: EnvironmentRef): Promise<MetricsReport> {
    const result = await this.#http.send<MetricsReport>({
      method: 'GET',
      path: `${environmentPath(ref)}/metrics`,
    });
    return result.data;
  }
}
