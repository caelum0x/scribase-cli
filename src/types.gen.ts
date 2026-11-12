/**
 * DO NOT EDIT BY HAND.
 *
 * Generated from `api/openapi.yaml` by `scripts/generate.ts`.
 * Run `pnpm generate` to refresh after the contract changes.
 */

export interface TokenIntrospection {
  active: boolean;
  kind: "personal_access_token" | "organization_api_key" | "oidc" | "sso_session" | "builtin_session";
  subject: string;
  organization_id?: string;
  role?: "owner" | "admin" | "developer" | "viewer" | null;
}

export type QuotaMetric = "database_gb" | "storage_gb" | "backup_gb" | "preview_environments" | "egress_gb" | "compute_hours" | "rows" | "function_invocations";

export interface ProjectQuotaOverride {
  metric: QuotaMetric;
  label: string;
  unit: string;
  cap: number;
  updated_by: string;
  updated_at_epoch_seconds: number;
}

export interface ProjectQuotas {
  organization_id: string;
  project_id: string;
  overrides: ProjectQuotaOverride[];
  metrics: {
    metric: QuotaMetric;
    label: string;
    unit: string;
  }[];
  /** Fraction of the cap at which usage.threshold_reached fires. */
  threshold: number;
}

export interface PutProjectQuotasRequest {
  /** metric -> cap (non-negative number) or null to remove the override. */
  overrides: {

  };
}

export interface EventDelivery {
  delivery_id: string;
  event_id: string;
  event_type: string;
  target_url: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  last_status_code?: number;
  last_error?: string;
  created_epoch_seconds: number;
  delivered_epoch_seconds?: number;
  next_attempt_epoch_seconds?: number;
  /** The signed body: {id, type, created_epoch_seconds, organization_id, project_id, environment_id, data}. */
  payload: {

  };
}

export interface EventDeliveryList {
  deliveries: EventDelivery[];
  webhook_configured: boolean;
  max_attempts: number;
}

export interface EventSigningSecret {
  secret: string;
  rotated: boolean;
  header: string;
  scheme: string;
}

export interface EnvironmentTypes {
  /** The TypeScript module source. */
  types: string;
  schemas: string[];
}

export interface JsonObject {

}

export interface ItemPage {
  items: {

  }[];
}

export interface Teardown {
  organization_id: PortableIdentifier;
  project_id?: PortableIdentifier;
  scheduled: boolean;
  deleted: boolean;
  state: "deleted" | "deleting_environments";
  environments: {
    project_id?: string;
    environment_id?: string;
    phase?: string;
  }[];
}

export interface CreateInvitationRequest {
  email: string;
  role?: "owner" | "admin" | "developer" | "viewer";
}

export interface Invitation {
  invitation_id?: string;
  organization_id?: string;
  email?: string;
  role?: string;
  invited_by?: string;
  created_at_epoch_seconds?: number;
  expires_at_epoch_seconds?: number;
  status?: "pending" | "accepted" | "revoked" | "expired";
  accept_url?: string;
  token?: string;
  delivery?: "email" | "link";
}

export interface EnvironmentApiKeys {
  organization_id?: string;
  project_id?: string;
  environment_id?: string;
  api_url?: unknown;
  /** Legacy anon JWT; works as the client key of any supabase-js v2 app. */
  anon_key: string;
  /** Opaque `sb_publishable_` key; the project router swaps it for the anon JWT. */
  publishable_key?: string;
  /** Bypasses row-level security. Null for viewers. */
  service_role_key?: unknown;
  /** Opaque `sb_secret_` key for the service role. Null for viewers. */
  secret_key?: unknown;
  jwt_secret_version: number;
  jwt_secret_source: "control_plane" | "operator";
  jwt_secret?: string;
}

export interface AuthUserActionResult {
  user_id: string;
  applied: boolean;
}

export interface WebhookConfig {
  url: string;
  method?: "POST";
  headers?: {

  };
  timeout_ms?: number;
  retry_count?: number;
}

export interface CreateWebhookRequest {
  name: string;
  table_schema: string;
  table_name: string;
  events: "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE"[];
  config: WebhookConfig;
}

export interface Webhook {
  webhook_id?: string;
  name?: string;
  table_schema?: string;
  table_name?: string;
  events?: string[];
  config?: WebhookConfig;
  status?: "active" | "paused" | "error";
  created_at_epoch_seconds?: number;
  last_fired_epoch_seconds?: number;
  failure_count?: number;
}

export interface WebhookList {
  webhooks: Webhook[];
  notes: unknown;
}

export type PortableIdentifier = string;

export type Role = "owner" | "admin" | "developer" | "viewer";

export interface PutOrganizationRequest {
  display_name: string;
}

export interface Organization {
  organization_id: PortableIdentifier;
  display_name: string;
}

export interface PutMembershipRequest {
  subject: string;
  role: Role;
}

export interface Membership {
  organization_id: PortableIdentifier;
  subject: string;
  role: Role;
}

export interface PutProjectRequest {
  region: PortableIdentifier;
  postgres_major: 17;
  /** SB4. With a machine token (agent token, personal access token or organization API key), a new project that adds to this month's bill is refused with 402 confirm_billable naming monthly_delta_cents; send that amount here after the person approves. Past the organization's max_projects_by_agent the answer is 402 agent_project_limit. Console sessions never need it. */
  confirm_billable_cents?: number;
}

export interface Project {
  organization_id: PortableIdentifier;
  project_id: PortableIdentifier;
  region: PortableIdentifier;
  postgres_major: 17;
}

export interface CreateEnvironmentRequest {
  organization_id: PortableIdentifier;
  project_id: PortableIdentifier;
  environment_id: PortableIdentifier;
  kind: EnvironmentKind;
  data_mode: DataMode;
  region: PortableIdentifier;
  postgres_major: 17;
  ttl_hours?: number;
}

export type EnvironmentKind = "preview" | "staging" | "production";

export type DataMode = "schema_only" | "sanitized" | "snapshot";

export type EnvironmentPhase = "requested" | "provisioning" | "ready" | "updating" | "suspended" | "failed_recoverable" | "deleting" | "deleted";

export interface Environment {
  organization_id: PortableIdentifier;
  project_id: PortableIdentifier;
  environment_id: PortableIdentifier;
  kind: EnvironmentKind;
  data_mode: DataMode;
  region: PortableIdentifier;
  postgres_major: number;
  ttl_hours?: number;
  phase: EnvironmentPhase;
  desired_generation: number;
  observed_generation: number;
  retry_count: number;
  last_error?: ProviderError;
  last_activity_epoch_seconds: number;
  /** Present only for expiring preview environments. */
  expires_at_epoch_seconds?: number;
  finalizers: string[];
}

export type OperationState = "pending" | "running" | "waiting_retry" | "succeeded" | "failed" | "cancelled";

export interface Operation {
  id: PortableIdentifier;
  kind: "create_environment" | "suspend_environment" | "resume_environment" | "delete_environment" | "rollout_environment";
  environment: EnvironmentReference;
  state: OperationState;
  attempt_count: number;
  error?: string;
}

export interface EnvironmentReference {
  organization_id: PortableIdentifier;
  project_id: PortableIdentifier;
  environment_id: PortableIdentifier;
}

export interface ProviderError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface AuditEvent {
  sequence: number;
  actor_subject: string;
  action: string;
  organization_id: PortableIdentifier;
  project_id?: PortableIdentifier;
  environment_id?: PortableIdentifier;
  operation_id?: PortableIdentifier;
  detail: string;
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  request_id?: string;
}

export interface ImportDestination {
  organizationId: PortableIdentifier;
  projectId: PortableIdentifier;
  environmentId: PortableIdentifier;
}

export interface CreateImportRequest {
  /** The source Supabase project reference. */
  sourceProjectRef: string;
  /** Source Postgres connection string; used once, never returned. */
  sourceConnectionString: string;
  /** Source service key; used once, never returned. */
  sourceServiceKey: string;
  destination: ImportDestination;
  /** When true, plan the move and report — nothing is written. */
  dryRun: boolean;
}

export type ImportCategory = "schema" | "auth users" | "data" | "policies" | "storage" | "edge functions" | "secrets";

export type ImportSeverity = "info" | "action" | "warning";

export interface ImportFinding {
  category: ImportCategory;
  severity: ImportSeverity;
  detail: string;
}

export interface ImportTally {
  tables: number;
  rows: number;
  authUsers: number;
  identities: number;
  mfaFactors: number;
  policies: number;
  buckets: number;
  objects: number;
  objectBytes: number;
  edgeFunctions: number;
  /** Signing keys reissued (never copied). */
  signingKeysReissued: number;
  /** User secrets left for the operator to re-enter. */
  secretsDeferred: number;
}

export type ImportCheckStatus = "pass" | "fail" | "warn" | "skipped";

export interface ImportVerificationCheck {
  name: string;
  status: ImportCheckStatus;
  detail: string;
}

export interface ImportVerification {
  checks: ImportVerificationCheck[];
}

export interface ImportDryRun {
  projectRef: string;
  destination: string;
  planned: ImportTally;
  tables: string[];
  findings: ImportFinding[];
}

export interface ImportReport {
  projectRef: string;
  destination: string;
  moved: ImportTally;
  findings: ImportFinding[];
  /** Populated once the verifier has run; null when unverifiable. */
  verification?: ImportVerification | null;
}

export interface ImportJobError {
  code: string;
  detail: string;
}

export interface ImportJob {
  import_id: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  /** The phase in progress: schema, auth_users, data, policies, storage_objects, edge_functions, secrets, verify, done. */
  phase: string;
  /** Every phase in run order. */
  phases?: string[];
  organization_id?: string;
  project_id?: string;
  environment_id?: string;
  source?: "supabase" | "firebase" | "instantdb";
  source_ref?: string;
  dry_run?: boolean;
  counts?: ImportTally;
  /** Findings raised so far. */
  findings?: number;
  errors: ImportJobError[];
  /** Whether `POST /v1/imports/{import_id}/resume` can continue the run (it stopped after at least one committed step). */
  resumable?: boolean;
  /** How many times the run has been started (1 + resumes). */
  attempts?: number;
  /** Epoch seconds. */
  started_at: number;
  /** Epoch seconds. */
  updated_at: number;
  /** Epoch seconds of the running replica's last liveness signal (durable progress only). */
  heartbeat_at?: number;
  /** Epoch seconds; absent while running. */
  finished_at?: number;
  /** Whether the fail-closed parity verdict passed. */
  passed?: boolean;
  /** Whether the report was stored in the import history under `import_id` (readable at /v1/organizations/{org}/imports/{id}). */
  report_recorded?: boolean;
  report?: ImportReport;
}

export interface OrganizationPlanProjects {
  used?: number;
  limit?: number;
}

export interface OrganizationPlanUpgrade {
  plan: string;
  name: string;
  price_usd?: number;
  projects?: number;
}

export interface OrganizationPlan {
  organization_id: string;
  plan: string;
  name: string;
  catalog?: "legacy" | "tiered";
  /** True only on a flat plan with a project cap (Studio). */
  project_limits_enforced: boolean;
  projects: OrganizationPlanProjects;
}

export interface MigrationInput {
  version: string;
  name: string;
  up: string;
  down?: string;
}

export interface RunMigrationsRequest {
  migrations: MigrationInput[];
  /** When false, plan and lint only — nothing is executed. */
  apply: boolean;
}

export interface AppendMigrationRequest {
  migration: MigrationInput;
  /** When false or absent, lint only — nothing is executed. */
  apply?: boolean;
}

export interface MigrationLedger {
  migrations: {
    version: number;
    name: string;
    sha256: string;
    applied_at?: unknown;
  }[];
}

export type MigrationDirection = "up" | "down";

export interface MigrationPlanStep {
  version: number;
  name: string;
  direction: MigrationDirection;
  checksum: string;
}

export interface MigrationPlan {
  steps: MigrationPlanStep[];
}

export type MigrationLintSeverity = "BLOCK" | "WARN";

export interface MigrationLintFinding {
  rule: string;
  severity: MigrationLintSeverity;
  message: string;
  subject: string;
  line: number;
}

export interface RunMigrationsResult {
  plan: MigrationPlan;
  lintFindings: MigrationLintFinding[];
  /** Versions actually applied; empty when apply was false or a finding blocked. */
  applied: number[];
}

export type ExportFormat = "compose" | "kustomize";

export interface CreateExportRequest {
  format: ExportFormat;
}

export interface ExportIntegrityClaim {
  path: string;
  sha256: string;
  size_bytes: number;
}

export interface ExportDatabaseArtifact {
  path: string;
  format: string;
  sha256: string;
  size_bytes: number;
  postgres_major: number;
}

export interface ExportStorageSummary {
  root: string;
  object_count: number;
  total_bytes: number;
}

export interface ExportManifestSignature {
  algorithm: string;
  /** Non-secret identifier of the key used, so a verifier can select it. */
  key_id: string;
  value: string;
}

export interface ExportManifest {
  schema_version: number;
  bundle_id: string;
  organization_id: string;
  project_id: string;
  environment_id: string;
  created_at_epoch_seconds: number;
  database: ExportDatabaseArtifact;
  storage: ExportStorageSummary;
  render_targets: string[];
  artifacts: ExportIntegrityClaim[];
  signature?: ExportManifestSignature;
}

export interface ExportResult {
  manifest: ExportManifest;
  /** Reference to the assembled bundle (its addressable root/id). */
  bundleRef: string;
}

/** Inline 200 body of `getPlans`. */
export interface GetPlansResponse {
  billing: {

  };
  order: string[];
  fallback: string;
  plans: {

  };
}

/** Inline 200 body of `listEnvironments`. */
export interface ListEnvironmentsResponse {
  environments: Environment[];
}

/** Inline 200 body of `listAuditEvents`. */
export interface ListAuditEventsResponse {
  items: AuditEvent[];
}
