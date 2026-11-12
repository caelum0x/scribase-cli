/**
 * `scribase` — the typed TypeScript client for the Scribase control-plane /v1
 * API. Import the client and call typed resource methods:
 *
 * ```ts
 * import { ScribaseClient } from 'scribase';
 *
 * const scribase = new ScribaseClient({
 *   baseUrl: 'https://api.scribase.com',
 *   token: process.env.SCRIBASE_ACCESS_TOKEN ?? '',
 * });
 *
 * const { operation } = await scribase.environments.create({
 *   organization_id: 'acme',
 *   project_id: 'store',
 *   environment_id: 'production',
 *   kind: 'production',
 *   data_mode: 'snapshot',
 *   region: 'us-east',
 *   postgres_major: 17,
 * });
 * await scribase.operations.wait(operation.id, 'acme');
 * ```
 */

export { ScribaseClient } from './client.js';
export type {
  ScribaseClientOptions,
  TokenProvider,
  RequestOptions,
  ApiResult,
  HttpTransport,
  AcceptedOperation,
} from './client.js';

export {
  ScribaseError,
  ScribaseApiError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  QuotaExceededError,
  ServiceUnavailableError,
  NetworkError,
  TimeoutError,
  OperationFailedError,
  PollTimeoutError,
  errorFromResponse,
} from './errors.js';

export {
  newIdempotencyKey,
  assertIdempotencyKey,
  resolveIdempotencyKey,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MIN_IDEMPOTENCY_KEY_LENGTH,
} from './idempotency.js';

export { Paginator } from './pagination.js';
export type { Page, PageFetcher } from './pagination.js';

export { isFullyVerified, summarizeChecks } from './evidence.js';
export type {
  RowCountDiff,
  ChecksumMatch,
  PolicyParity,
  LoginProof,
  VerificationCheck,
  VerificationCheckStatus,
  VerificationState,
  VerificationSummary,
} from './evidence.js';

// Resource classes and their request/response types.
export { OrganizationsResource } from './resources/organizations.js';
export { ProjectsResource } from './resources/projects.js';
export { EnvironmentsResource, environmentPath } from './resources/environments.js';
export type {
  EnvironmentRef,
  ListEnvironmentsParams,
  MutationOptions,
  RenewedEnvironment,
  EnvironmentConnection,
  LogLevel,
  LogEntry,
  LogPage,
  ListLogsParams,
} from './resources/environments.js';
export { PreviewsResource, DEFAULT_PREVIEW_TTL_HOURS } from './resources/previews.js';
export type { CreatePreviewRequest, ListPreviewsParams } from './resources/previews.js';
export { BackupsResource, isRestorable } from './resources/backups.js';
export type {
  Backup,
  BackupStatus,
  BackupObjectLocation,
  CreateBackupOptions,
  ListBackupsParams,
  ListBackupsResponse,
} from './resources/backups.js';
export { RestoresResource, restoreEvidence } from './resources/restores.js';
export type {
  Restore,
  RestoreStatus,
  RestoreRequest,
  RestoreEvidence,
  AcceptedRestore,
} from './resources/restores.js';
export { OperationsResource, isTerminal } from './resources/operations.js';
export type { WaitOptions } from './resources/operations.js';
export { UsageResource, linesNearingCap } from './resources/usage.js';
export type {
  UsageEnvelope,
  UsageLine,
  CapacityPack,
  Invoice,
  BillingOverview,
} from './resources/usage.js';
export { ExportResource } from './resources/export.js';
export type {
  ExportRequest,
  ProjectExportRequest,
  ListExportsResponse,
  ExportRecord,
  ExportState,
  ExportFormat,
  ExportResult,
  ExportManifest,
  ExportManifestSignature,
  ExportDatabaseArtifact,
  ExportStorageSummary,
  ExportIntegrityClaim,
} from './resources/export.js';
export { MigrationsResource } from './resources/migrations.js';
export type {
  MigrationInput,
  RunMigrationsRequest,
  RunMigrationsResult,
  MigrationPlan,
  MigrationPlanStep,
  MigrationDirection,
  MigrationLintFinding,
  MigrationLintSeverity,
} from './resources/migrations.js';
export { AuditResource } from './resources/audit.js';
export type { ListAuditEventsParams } from './resources/audit.js';
export type {
  OrganizationSummary,
  UpdateOrganizationRequest,
  ScheduledDeletion,
  NotificationSettings,
  PutNotificationSettingsRequest,
  ApiKey,
  ApiKeyScope,
  CreateApiKeyRequest,
  RevokedApiKey,
  OrgPolicy,
  McpTool,
  EventDelivery,
  EventDeliveryList,
  EventSigningSecret,
} from './resources/organizations.js';
export type {
  CustomDomain,
  QuotaMetric,
  ProjectQuotaOverride,
  ProjectQuotas,
  QuotaOverrides,
} from './resources/projects.js';
export { ImportsResource, ImportFailedError, tableParity } from './resources/imports.js';
export type {
  AnyImportSource,
  SupabaseImportSource,
  FirebaseImportSource,
  InstantImportSource,
  FirebaseHashParameters,
  ImportLoginProof,
  ImportTableParity,
  ImportSummary,
  ImportRecord,
  ImportHistoryParams,
  ImportRequest,
  ImportSource,
  ImportDestination,
  ImportReport,
  ImportDryRun,
  ImportTally,
  ImportFinding,
  ImportCategory,
  ImportSeverity,
  ImportVerification,
  ImportVerificationCheck,
  ImportCheckStatus,
  ImportJob,
  ImportJobError,
  ImportWaitOptions,
} from './resources/imports.js';
export { InsightsResource } from './resources/insights.js';
export type {
  InsightSeverity,
  InsightConfidence,
  InsightRemediation,
  InsightFinding,
  InsightsReport,
} from './resources/insights.js';
export { QueuesResource } from './resources/queues.js';
export type {
  QueueSummary,
  PeekOptions,
  QueueCreated,
  SentMessage,
  QueueMessage,
  ReadMessages,
  ArchivedMessage,
  DeletedMessage,
  PurgedQueue,
  SendOptions,
  ReadOptions,
} from './resources/queues.js';
export { BranchesResource, branchesPath } from './resources/branches.js';
export type {
  ProjectRef,
  BranchRecord,
  BranchList,
  RegisterBranchRequest,
  RegisteredBranch,
  SchemaObject,
  ChangedObject,
  BranchDiffRequest,
  SchemaDiff,
  BranchMergeRequest,
  MergeChange,
  MergeConflict,
  MergeResult,
  PullRequestProvider,
  LinkPullRequestRequest,
  LinkedPullRequest,
} from './resources/branches.js';
export { AuthResource } from './resources/auth.js';
export type {
  AuthPolicy,
  AuthPolicies,
  AuthUsers,
  AuthUsersData,
  AuthProviders,
  AuthProvidersData,
  AuthConfig,
  AuthSettingsPatch,
  AuthProviderSettings,
} from './resources/auth.js';
export { StorageResource } from './resources/storage.js';
export type { BucketList, ObjectList, ListObjectsOptions } from './resources/storage.js';
export { FunctionsResource } from './resources/functions.js';
export type {
  FunctionsList,
  DeployFunctionRequest,
  FunctionResult,
} from './resources/functions.js';
export { MetricsResource } from './resources/metrics.js';
export type {
  MetricsReport,
  MetricSeries,
  MetricPoint,
  MetricsRange,
} from './resources/metrics.js';
export { RealtimeResource } from './resources/realtime.js';
export type { Channel, ChannelList } from './resources/realtime.js';
export { DatabaseResource } from './resources/database.js';
export type {
  DatabaseColumn,
  DatabaseTable,
  DatabaseNote,
  DatabaseTables,
  TableAccess,
  QueryOptions,
  QueryRows,
  QueryExplain,
  QueryResult,
  GenerateTypesOptions,
  EnvironmentTypes,
} from './resources/database.js';
export { AccountResource } from './resources/account.js';
export type {
  AccountProfile,
  UpdateAccountProfileRequest,
  PersonalAccessToken,
  CreatedPersonalAccessToken,
  CreatePersonalAccessTokenRequest,
  MfaFactor,
  MfaEnrollment,
  MfaChallengeResult,
  AccountSession,
  AccountSecurity,
} from './resources/account.js';

// The generated wire contract.
export type * from './types.gen.js';
