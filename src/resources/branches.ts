import type { HttpTransport } from '../client.js';
import type { PortableIdentifier } from '../types.gen.js';

/** The two portable identifiers that address one project. */
export interface ProjectRef {
  organizationId: PortableIdentifier;
  projectId: PortableIdentifier;
}

/** One recorded branch, as returned by {@link BranchesResource.list}. */
export interface BranchRecord {
  /** The branch environment identifier. */
  environment_id: string;
  /** Epoch seconds the branch was recorded. */
  created_at: number;
  /** The parent environment, when this branch forked from one. */
  base?: string;
  /** The linked pull request reference, when one is attached. */
  pull_request?: string;
  /** The rendered preview URL, when one is set. */
  preview_url?: string;
}

/** The recorded branches for a project. */
export interface BranchList {
  branches: BranchRecord[];
}

/** Body for recording a branch's lineage. */
export interface RegisterBranchRequest {
  /** The branch environment to record. */
  environment_id: string;
  /** The parent environment. Omit for a root branch (forks from an empty base). */
  base_environment_id?: string;
}

/** Result of {@link BranchesResource.register}. */
export interface RegisteredBranch {
  /** Always true on success. */
  registered: boolean;
  /** The branch environment that was recorded. */
  environment_id: string;
  /** How many schema objects were captured as the fork base. */
  fork_base_objects: number;
}

/** A schema object as it appears in a diff: identity and fingerprint only. */
export interface SchemaObject {
  /** Object kind (`view`, `materialized_view`, `index`, `function`, `trigger`). */
  kind: string;
  /** Schema the object belongs to. */
  schema: string;
  /** Object name. */
  name: string;
  /** `md5` fingerprint of the object's canonical definition. */
  fingerprint: string;
}

/** A changed object in a diff: its state on each side. */
export interface ChangedObject {
  before: SchemaObject;
  after: SchemaObject;
}

/** Body for a two-way schema diff. */
export interface BranchDiffRequest {
  /** The base branch environment. */
  base: string;
  /** The head branch environment. */
  head: string;
}

/** A two-way schema diff between two branches. */
export interface SchemaDiff {
  /** Objects present on head but not base. */
  added: SchemaObject[];
  /** Objects present on base but not head. */
  removed: SchemaObject[];
  /** Objects present on both whose definition differs. */
  changed: ChangedObject[];
}

/** Body for a three-way merge of `head` into `base`. */
export interface BranchMergeRequest {
  /** The base branch the merge applies to. */
  base: string;
  /** The head branch being merged in. */
  head: string;
  /** Apply a conflicting plan anyway. A clean plan applies without this. */
  force?: boolean;
}

/** One planned change in a merge. */
export interface MergeChange {
  /** The qualified object the change applies to. */
  object: string;
  /** The merge action (for example `apply` or `drop`). */
  action: string;
}

/** One conflict in a merge plan. */
export interface MergeConflict {
  /** The qualified object in conflict. */
  object: string;
  /** The conflict kind. */
  kind: string;
}

/** The outcome of a three-way merge. */
export interface MergeResult {
  /** Whether the plan's statements were applied to the base branch. */
  applied: boolean;
  /** Whether the plan was conflict-free. */
  clean: boolean;
  changes: MergeChange[];
  conflicts: MergeConflict[];
}

/** The pull-request provider a branch is linked to. */
export type PullRequestProvider = 'github' | 'gitlab' | 'bitbucket' | 'generic';

/** Body for linking a branch to a pull request. */
export interface LinkPullRequestRequest {
  provider: PullRequestProvider;
  /** The repository the pull request lives in. */
  repository: string;
  /** The pull-request number. */
  number: number;
  /**
   * Optional preview-URL template. `{organization}`, `{project}`, and
   * `{environment}` are substituted.
   */
  url_template?: string;
}

/** The result of linking a branch to a pull request. */
export interface LinkedPullRequest {
  /** The branch environment that was linked. */
  branch: string;
  /** The canonical pull-request reference. */
  pull_request: string;
  /** The rendered preview URL, when a template was provided. */
  preview_url?: string;
}

/**
 * Branches — copy-on-write database branches for a project. `register` records a
 * branch's lineage (the fork base a later `merge` needs); `diff` is a two-way
 * schema diff between any two branches; `merge` is a three-way merge; `linkPr`
 * attaches a branch to a pull request and renders its preview URL.
 */
export class BranchesResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/projects/{project}/branches` — the recorded branches. */
  async list(ref: ProjectRef): Promise<BranchRecord[]> {
    const result = await this.#http.send<BranchList>({
      method: 'GET',
      path: branchesPath(ref),
    });
    return result.data.branches;
  }

  /** `POST …/branches` — record a branch's lineage and fork base. */
  async register(ref: ProjectRef, request: RegisterBranchRequest): Promise<RegisteredBranch> {
    const result = await this.#http.send<RegisteredBranch>({
      method: 'POST',
      path: branchesPath(ref),
      body: request,
    });
    return result.data;
  }

  /** `POST …/branches/diff` — a two-way schema diff between two branches. */
  async diff(ref: ProjectRef, request: BranchDiffRequest): Promise<SchemaDiff> {
    const result = await this.#http.send<SchemaDiff>({
      method: 'POST',
      path: `${branchesPath(ref)}/diff`,
      body: request,
    });
    return result.data;
  }

  /** `POST …/branches/merge` — a three-way merge of `head` into `base`. */
  async merge(ref: ProjectRef, request: BranchMergeRequest): Promise<MergeResult> {
    const result = await this.#http.send<MergeResult>({
      method: 'POST',
      path: `${branchesPath(ref)}/merge`,
      body: request,
    });
    return result.data;
  }

  /** `POST …/branches/{branch}/pr` — link a branch to a pull request. */
  async linkPullRequest(
    ref: ProjectRef,
    branch: string,
    request: LinkPullRequestRequest,
  ): Promise<LinkedPullRequest> {
    const result = await this.#http.send<LinkedPullRequest>({
      method: 'POST',
      path: `${branchesPath(ref)}/${encodeURIComponent(branch)}/pr`,
      body: request,
    });
    return result.data;
  }
}

/** Build the canonical branches path, encoding each portable identifier. */
export function branchesPath(ref: ProjectRef): string {
  return (
    `/v1/organizations/${encodeURIComponent(ref.organizationId)}` +
    `/projects/${encodeURIComponent(ref.projectId)}/branches`
  );
}
