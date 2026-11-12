import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';
import type { EnvironmentReference, PortableIdentifier } from '../types.gen.js';

/**
 * One capped resource line of the envelope. The product rule is binding: we
 * never bill a metered line item. Exceeding `cap` is enforced, not charged; the
 * customer buys a {@link CapacityPack} to raise it.
 */
export interface UsageLine {
  /** Stable metric key, e.g. `database_bytes`. */
  metric: string;
  /** Human label for the console. */
  label: string;
  used: number;
  /** Amount included in the flat price. */
  included: number;
  /** Hard ceiling (included plus any active packs). */
  cap: number;
  unit: string;
}

/** A discrete capacity increment attached to the environment's plan. */
export interface CapacityPack {
  pack_id: PortableIdentifier;
  metric: string;
  label: string;
  /** How much one pack adds to the metric's cap. */
  amount: number;
  unit: string;
  active: boolean;
}

/**
 * The flat-price usage envelope for one environment, exactly as
 * `crates/control-api/src/adapters/usage.rs` renders it. There is deliberately
 * no metered line item: a flat price, hard caps, and optional capacity packs.
 */
export interface UsageEnvelope {
  environment: EnvironmentReference;
  plan: string;
  /** Flat monthly price in US dollars (e.g. `25.99`). */
  flat_price_usd: number;
  period_start_epoch_seconds: number;
  period_end_epoch_seconds: number;
  lines: UsageLine[];
  packs: CapacityPack[];
}

/** One invoice from the organization's billing provider. */
export interface Invoice {
  invoice_id: string;
  status: string;
  amount_usd: number;
  period_start_epoch_seconds: number;
  period_end_epoch_seconds: number;
  /** Provider-hosted invoice PDF, when the provider exposes one. */
  download_url?: string;
}

/**
 * `GET /v1/organizations/{org}/billing`. An external billing provider is
 * optional; when none is connected `configured` is false and `notes` says so.
 */
export interface BillingOverview {
  organization_id: PortableIdentifier;
  configured: boolean;
  provider: string | null;
  invoices: Invoice[];
  /** Display form of the payment method on file, e.g. `visa ending 4242`. */
  payment_method: string | null;
  notes: string;
}

/** Usage (per environment) and billing (per organization). */
export class UsageResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/usage` — the environment's flat-price envelope. */
  async get(ref: EnvironmentRef): Promise<UsageEnvelope> {
    const result = await this.#http.send<UsageEnvelope>({
      method: 'GET',
      path: `${environmentPath(ref)}/usage`,
    });
    return result.data;
  }

  /**
   * Lines at or above a utilization threshold (default 0.8) of their cap — the
   * console's "approaching a cap, consider a pack" signal.
   */
  async capsNearingLimit(ref: EnvironmentRef, threshold = 0.8): Promise<UsageLine[]> {
    const envelope = await this.get(ref);
    return linesNearingCap(envelope, threshold);
  }

  /** `GET /v1/organizations/{org}/billing` — provider status and invoices. */
  async billing(organizationId: PortableIdentifier): Promise<BillingOverview> {
    const result = await this.#http.send<BillingOverview>({
      method: 'GET',
      path: `/v1/organizations/${encodeURIComponent(organizationId)}/billing`,
    });
    return result.data;
  }
}

/** Pure form of {@link UsageResource.capsNearingLimit} for an envelope in hand. */
export function linesNearingCap(envelope: UsageEnvelope, threshold = 0.8): UsageLine[] {
  return envelope.lines.filter((line) => line.cap > 0 && line.used / line.cap >= threshold);
}
