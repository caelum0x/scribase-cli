/**
 * Verification evidence — the shared trust model behind the product's two
 * money surfaces: the restore-evidence viewer and the export/import report.
 *
 * "Verified restore" and "runnable export" are only worth anything if the
 * client can render *proof*: row counts that match, checksums that match,
 * every RLS policy accounted for, and a real login that succeeded. These types
 * carry that proof to the console verbatim; they are intentionally rich so the
 * UI never has to guess what passed and what needs a human.
 *
 * These planned surfaces are not yet in `openapi.yaml`; they follow BUILDOUT
 * §9 and ROADMAP §3-4 and mirror the contract's naming (epoch-second integers,
 * portable identifiers, additive-only optional fields).
 */

/** Per-relation row-count comparison between a source and its verified copy. */
export interface RowCountDiff {
  relation: string;
  source: number;
  target: number;
  matched: boolean;
}

/** Per-relation content checksum comparison. */
export interface ChecksumMatch {
  relation: string;
  algorithm: 'sha256';
  source_digest: string;
  target_digest: string;
  matched: boolean;
}

/** Whether a specific RLS policy survived the copy on both sides. */
export interface PolicyParity {
  policy: string;
  relation: string;
  present_in_source: boolean;
  present_in_target: boolean;
  matched: boolean;
}

/**
 * A real authentication performed against the verified copy — the strongest
 * possible evidence that auth data (users, identities, MFA factors, and the
 * user IDs the JWTs are signed against) moved intact.
 */
export interface LoginProof {
  subject: string;
  method: 'password' | 'oauth' | 'magic_link' | 'otp';
  succeeded: boolean;
  checked_at_epoch_seconds: number;
  detail?: string;
}

export type VerificationCheckStatus = 'passed' | 'failed' | 'skipped';

/** A single named assertion in the verification run. */
export interface VerificationCheck {
  name: string;
  status: VerificationCheckStatus;
  detail?: string;
  observed?: string;
  expected?: string;
}

export type VerificationState = 'unverified' | 'verifying' | 'verified' | 'failed';

/**
 * The complete verification record for a backup, restore, or import. Rendered
 * as the evidence card the product sells on. `state === 'verified'` is the only
 * value that should present a green result; everything else demands attention.
 */
export interface VerificationSummary {
  state: VerificationState;
  verified_at_epoch_seconds?: number;
  checks: VerificationCheck[];
  row_counts: RowCountDiff[];
  checksums: ChecksumMatch[];
  policy_parity: PolicyParity[];
  login_proof: LoginProof[];
}

/** True only when the summary is fully verified with no failed check. */
export function isFullyVerified(summary: VerificationSummary): boolean {
  return (
    summary.state === 'verified' &&
    summary.checks.every((check) => check.status !== 'failed') &&
    summary.row_counts.every((diff) => diff.matched) &&
    summary.checksums.every((match) => match.matched) &&
    summary.policy_parity.every((parity) => parity.matched) &&
    summary.login_proof.every((proof) => proof.succeeded)
  );
}

/** Count checks by status for a compact headline in the evidence viewer. */
export function summarizeChecks(
  summary: VerificationSummary,
): Record<VerificationCheckStatus, number> {
  const tally: Record<VerificationCheckStatus, number> = {
    passed: 0,
    failed: 0,
    skipped: 0,
  };
  for (const check of summary.checks) {
    tally[check.status] += 1;
  }
  return tally;
}
