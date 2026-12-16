// M1.4 browser client for the DevOS API (docs/modules/M1.4.md). The browser calls the API origin
// directly with the session cookie (credentials: "include"), so the API sees KK's tailnet peer.
// The CSRF token is kept in memory only, never in storage or the URL. Secret values are sent once
// and never kept: callers clear their field after a save.

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; code: string };

export interface SettingsView {
  anthropicCapUsd: string;
  openaiCapUsd: string;
  defaultProjectCapUsd: string;
  defaultLanes: number;
  maxLanes: number;
  deadlockAttempts: number;
  /** DEVOS-176: the analyst model pass (`analyst.model_pass`), default off. */
  analystModelPass: boolean;
  capsConfirmedAt: string | null;
  updatedAt: string | null;
}

export interface SecretMeta {
  name: string;
  set: boolean;
  hint: string | null;
  keyVersion: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SetupStatus {
  capsConfirmed: boolean;
  vaultConfigured: boolean;
  secrets: { name: string; set: boolean }[];
  complete: boolean;
}

const TIMEOUT_MS = 10_000; // ADR-0011 §9: every outbound call has a timeout
/** M2.5-b3: Archive and Restore run in the request, bounded at 120 s by the API (TEARDOWN_ROUTE_TIMEOUT_MS); a margin on top. */
export const TEARDOWN_TIMEOUT_MS = 130_000;

/**
 * M2.3-b2 (DEVOS-135): page-wide signals for the nav's pending-approvals count. The nav never signs in
 * itself (a second sign-in would rotate the cookie and stale the page's CSRF token, and an unsigned
 * probe would log a 401), so it waits until a page's DevosApi holds a session, then only reads.
 */
export const SESSION_EVENT = "devos:session";
export const APPROVALS_CHANGED_EVENT = "devos:approvals-changed";
let sessionSeen = false;
export function hasSession(): boolean {
  return sessionSeen;
}
function markSession(): void {
  sessionSeen = true;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_EVENT));
}

/** ADR-0012 CR-a3 (DEVOS-199): the project page's read-only pre-flight view. Secret items carry names only. */
export interface PreflightItemView {
  id: string;
  kind: "decision" | "secret";
  text: string;
  default: string;
  options?: string[];
  blocks?: string[];
}
export interface PreflightView {
  continuousRun: boolean;
  state: "pending" | "approved" | "rejected" | null;
  open: boolean;
  items: PreflightItemView[];
  missingSecrets: string[];
  secretsUnverified: boolean;
  decisions: { itemId: string; answer: string; source: string; createdAt: string }[];
}

/** M2.4-d2 (DEVOS-225): provisioning status; `code` is a fixed error code only. */
export interface ProvisionStepView { key: string; provider: string; kind: string; status: "pending" | "done" | "failed"; attempts: number; code: string | null; updatedAt: string }
export interface ProvisionView { projectId: string; stage: string; parked: boolean; steps: ProvisionStepView[] }
/** S5-c3-b: the project's build-rule selection (apps/api selection-routes.ts). */
export type SelectionView = { enabled: false } | {
  enabled: true; projectId: string; paused: boolean; status: "pending" | "done" | "failed" | null; code: string | null; inForce: boolean; kept: string[];
  capUsd: number; spentUsd: number; capMinUsd: number; capMaxUsd: number; modules: { id: string; name: string }[];
};
export type SelectionInstruction = { module: string; do: "add"; level: "lite" | "full"; reason: string } | { module: string; do: "drop"; reason: string };
/** M2.6-b2b3 (DEVOS-248): Linear URLs for the project and its modules (the API sends only https://linear.app ones). */
export interface LinearLinksView {
  enabled: boolean;
  project: string | null;
  modules: { key: string; url: string }[];
}

/** ADR-0012 CR-b2c (DEVOS-216): the project page's batch cards (apps/api card-batch-view.ts). */
/** M2.5-b1/b3 (DEVOS-244, DEVOS-246): the teardown state behind the "Remove project" panel; scan fields are text. */
export interface TeardownView {
  projectId: string;
  slug: string;
  stage: string;
  archivedAt: string | null;
  purgeAfter: string | null;
  active: Record<string, number>;
  lastScan: { scannedAt: string; hits: { provider: string; kind: string; externalId: string; name: string }[]; errors: { scanner: string; code: string }[] } | null;
  purgeCardId: string | null;
  purgeAskAvailable: boolean;
}

export interface BatchQuestionView {
  ref: string;
  text: string;
  source: string;
  default: string;
  answer: string | null;
  answerSource: string | null;
}
export interface BatchView {
  id: string;
  istDay: string;
  state: string;
  cardId: string | null;
  cardStatus: "pending" | "approved" | "rejected" | "expired" | null;
  applied: boolean;
  handedOff: boolean;
  questions: BatchQuestionView[];
  stoppedTasks: { id: string; title: string }[];
}
export interface BatchesView {
  waiting: { text: string; source: string; default: string; queuedAt: string }[];
  waitingCount: number;
  batches: BatchView[];
  truncated: boolean;
}

/** DEVOS-278 (M1.3-c): one row of the home page's project list (`GET /projects`). */
export interface ProjectListItem { slug: string; name: string; stage: string; updatedAt: string; pausedAt: string | null; archivedAt: string | null }
export interface ProjectListPage { projects: ProjectListItem[]; next: string | null }

/** M1.6 notifications. */
export type ChannelKind = "dashboard" | "mybrain" | "email";
export interface Delivery {
  channel: ChannelKind;
  status: "pending" | "sent" | "failed";
  error: string | null;
}
export interface NoticeItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  reasons: string[];
  createdAt: string;
  deliveries: Delivery[];
}
export interface ChannelView {
  kind: ChannelKind;
  enabled: boolean;
  target: string | null;
  configured: boolean;
}

/** In-flight `connect` per API origin (single flight across the clients on one page). */
const connecting = new Map<string, Promise<ApiResult<{ login: string; expiresAt: string }>>>();

export class DevosApi {
  private csrf: string | null = null;
  constructor(private readonly origin: string) {}

  /**
   * A write refused before it took effect because another tab signed in (new cookie, so this tab's
   * CSRF token is stale) or the 12-hour session ended is retried once after recovering the token
   * (PR17-r1). Both refusals happen in the API guard, before any change, so the retry is safe.
   */
  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<ApiResult<T>> {
    const first = await this.once<T>(method, path, body, timeoutMs);
    if (first.ok || method === "GET" || path === "/auth/session") return first;
    if (first.code === "csrf-token-invalid") {
      const r = await this.refresh();
      if (!r.ok) return first;
    } else if (first.status === 401) {
      const r = await this.signIn();
      if (!r.ok) return first;
    } else return first;
    return this.once<T>(method, path, body, timeoutMs);
  }

  private async once<T>(method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<ApiResult<T>> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["content-type"] = "application/json";
      if (method !== "GET" && this.csrf) headers["x-devos-csrf"] = this.csrf;
      const res = await fetch(this.origin + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: ctl.signal,
      });
      const json = res.status === 204 ? null : await res.json().catch(() => null);
      if (!res.ok) return { ok: false, status: res.status, code: typeof json?.code === "string" ? json.code : "api-error" };
      return { ok: true, data: json as T };
    } catch {
      return { ok: false, status: 0, code: "api-unreachable" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Re-reads the CSRF token for the current cookie (shared by every tab), without rotating it. */
  private async refresh(): Promise<ApiResult<{ login: string; expiresAt: string }>> {
    const r = await this.once<{ login: string; expiresAt: string; csrfToken: string }>("GET", "/auth/session");
    if (!r.ok) return r;
    this.csrf = r.data.csrfToken;
    markSession();
    return { ok: true, data: { login: r.data.login, expiresAt: r.data.expiresAt } };
  }

  /**
   * Page load: reuse the session another tab may already hold (no cookie rotation, so open tabs
   * keep working); sign in only when there is no valid session.
   */
  async connect(): Promise<ApiResult<{ login: string; expiresAt: string }>> {
    // CR-b2c (DEVOS-216): panels on one page connect at once. Only one of them may sign in (a sign-in rotates the
    // cookie and ends the other's session); the others wait for it, then read their own CSRF token without rotating.
    const pending = connecting.get(this.origin);
    if (pending) {
      const first = await pending;
      return first.ok ? this.refresh() : first;
    }
    const p = (async () => {
      const r = await this.refresh();
      if (r.ok || r.status !== 401) return r;
      return this.signIn();
    })();
    connecting.set(this.origin, p);
    try {
      return await p;
    } finally {
      connecting.delete(this.origin);
    }
  }

  /** Sign-in: a fresh 12-hour session for KK's tailnet identity; keeps the CSRF token in memory. */
  async signIn(): Promise<ApiResult<{ login: string; expiresAt: string }>> {
    const r = await this.once<{ login: string; expiresAt: string; csrfToken: string }>("POST", "/auth/session");
    if (!r.ok) return r;
    this.csrf = r.data.csrfToken;
    markSession();
    return { ok: true, data: { login: r.data.login, expiresAt: r.data.expiresAt } };
  }

  setup() {
    return this.call<SetupStatus>("GET", "/setup");
  }
  saveCaps(caps: { anthropicCapUsd: string; openaiCapUsd: string; defaultProjectCapUsd: string }) {
    return this.call<{ settings: SettingsView }>("PUT", "/setup/caps", caps);
  }
  settings() {
    return this.call<{ settings: SettingsView }>("GET", "/settings");
  }
  saveSettings(patch: Partial<Pick<SettingsView, "anthropicCapUsd" | "openaiCapUsd" | "defaultProjectCapUsd" | "defaultLanes" | "deadlockAttempts" | "analystModelPass">>) {
    return this.call<{ settings: SettingsView }>("PUT", "/settings", patch);
  }
  secrets() {
    return this.call<{ secrets: SecretMeta[] }>("GET", "/vault/secrets");
  }
  saveSecret(name: string, value: string) {
    return this.call<{ secret: SecretMeta; rotated: boolean }>("PUT", `/vault/secrets/${encodeURIComponent(name)}`, { value });
  }
  notifications() {
    return this.call<{ notices: NoticeItem[] }>("GET", "/notifications");
  }
  channels() {
    return this.call<{ channels: ChannelView[] }>("GET", "/notifications/channels");
  }
  saveChannel(kind: ChannelKind, patch: { enabled?: boolean; target?: string | null }) {
    return this.call<{ channel: Omit<ChannelView, "configured"> }>("PUT", `/notifications/channels/${kind}`, patch);
  }
  sendTest() {
    return this.call<{ deliveries: Delivery[] }>("POST", "/notifications/test");
  }
  /** DEVOS-77 dead-letter view. */
  deadLetters() {
    return this.call<{ deadLetters: DeadLetter[] }>("GET", "/runs/dead-letters");
  }
  retryDeadLetter(jobId: string) {
    return this.call<{ retried: string }>("POST", `/runs/dead-letters/${encodeURIComponent(jobId)}/retry`);
  }
  /** ADR-0012 CR-a3 (DEVOS-199). */
  preflight(slug: string) {
    return this.call<{ preflight: PreflightView }>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/preflight`);
  }
  /** M2.4-d2 (DEVOS-225). */
  provision(slug: string) {
    return this.call<ProvisionView>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/provision`);
  }
  retryProvision(projectId: string) {
    return this.call<{ queued: boolean }>("POST", `/projects/${encodeURIComponent(projectId)}/provision`);
  }
  selection(slug: string) {
    return this.call<SelectionView>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/selection`);
  }
  overrideSelection(projectId: string, body: { instructions: SelectionInstruction[]; capUsd?: number }) {
    return this.call<{ queued: boolean }>("POST", `/projects/${encodeURIComponent(projectId)}/selection`, body);
  }
  /** DEVOS-278 (M1.3-c): one page of the project list, in slug order; pass `next` as `after` for the next page. */
  projects(after?: string | null) {
    return this.call<ProjectListPage>("GET", after ? `/projects?after=${encodeURIComponent(after)}` : "/projects");
  }
  /** M2.6-b2b3 (DEVOS-248): the "Open in Linear" links; `enabled: false` while the Linear sync is off. */
  linearLinks(slug: string) {
    return this.call<LinearLinksView>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/linear-links`);
  }
  /** M2.5-b3 (DEVOS-246): the "Remove project" panel. Archive and Restore never delete; a purge needs KK's card. */
  teardown(slug: string) {
    return this.call<TeardownView>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/teardown`);
  }
  archiveProject(projectId: string) {
    return this.call<{ stage: string; archivedAt: string; purgeAfter: string }>("POST", `/projects/${encodeURIComponent(projectId)}/archive`, undefined, TEARDOWN_TIMEOUT_MS);
  }
  restoreProject(projectId: string) {
    return this.call<{ stage: string | null }>("POST", `/projects/${encodeURIComponent(projectId)}/restore`, undefined, TEARDOWN_TIMEOUT_MS);
  }
  askPurge(projectId: string) {
    return this.call<{ approvalId: string; raised: boolean }>("POST", `/projects/${encodeURIComponent(projectId)}/purge-request`);
  }
  /** ADR-0012 CR-b2c (DEVOS-216). */
  batches(slug: string) {
    return this.call<{ batches: BatchesView }>("GET", `/projects/by-slug/${encodeURIComponent(slug)}/batches`);
  }
  /** M2.3-b2 (DEVOS-135): the approvals inbox over the M2.3-b1 routes. */
  approvals(query: { status?: ApprovalStatus; cursor?: string } = {}) {
    const q = new URLSearchParams();
    if (query.status) q.set("status", query.status);
    if (query.cursor) q.set("cursor", query.cursor);
    const qs = q.toString();
    return this.call<{ approvals: ApprovalRow[]; nextCursor: string | null }>("GET", `/approvals${qs ? `?${qs}` : ""}`);
  }
  approval(id: string) {
    return this.call<ApprovalDetail>("GET", `/approvals/${encodeURIComponent(id)}`);
  }
  approve(id: string, body: { expiresInHours?: number; maxUses?: number; confirmation?: string }) {
    return this.call<{ approval: ApprovalCard; grantId: string }>("POST", `/approvals/${encodeURIComponent(id)}/approve`, body);
  }
  reject(id: string, comment?: string) {
    return this.call<{ approval: ApprovalCard }>("POST", `/approvals/${encodeURIComponent(id)}/reject`, comment ? { comment } : {});
  }
  commentApproval(id: string, body: string) {
    return this.call<{ comment: ApprovalComment }>("POST", `/approvals/${encodeURIComponent(id)}/comments`, { body });
  }
  revokeApprovalGrant(id: string) {
    return this.call<{ revoked: boolean; grantIds: string[] }>("POST", `/approvals/${encodeURIComponent(id)}/grant/revoke`);
  }
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

/** M2.3-b1 `cardView` (apps/api/src/approvals-routes.ts). */
export interface ApprovalCard {
  id: string;
  /** M2.3 gate name (e.g. "decision", "purge"); see apps/api/src/approvals.ts GATES. */
  gate: string;
  action: string;
  target: string;
  reason: string;
  consequence: string | null;
  /** Decimal string, e.g. "12.50". */
  costUsd: string | null;
  projectId: string | null;
  status: ApprovalStatus;
  createdAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
}

/** M2.3-b1 `grantView`: the newest live grant, else the newest. */
export interface ApprovalGrant {
  id: string;
  scopeAction: string;
  scopeResource: string | null;
  projectId: string | null;
  sha: string | null;
  expiresAt: string | null;
  maxUses: number;
  uses: number;
  revoked: boolean;
}

export interface ApprovalRow extends ApprovalCard {
  blockedTasks: number;
  grant: ApprovalGrant | null;
}

export interface ApprovalComment {
  id: string;
  author: string;
  body: string;
  createdAt: string | null;
}

export interface ApprovalDetail {
  approval: ApprovalCard;
  comments: ApprovalComment[];
  blockedTasks: { id: string; title: string; status: string }[];
  grant: ApprovalGrant | null;
}

/** DEVOS-77: a run job that failed for good (M1.5 dead-letter list). */
export interface DeadLetter {
  jobId: string;
  runId: string;
  reason: string;
  attemptsMade: number;
  failedAt: string | null;
}

export const SECRET_LABELS: Record<string, string> = {
  anthropic_api_key: "Anthropic API key",
  openai_api_key: "OpenAI API key",
  github_token: "GitHub fine-grained token",
  linear_api_key: "Linear API key",
  r2_access_key_id: "Cloudflare R2 access key ID",
  r2_secret_access_key: "Cloudflare R2 secret access key",
  coolify_api_token: "Coolify API token",
  mybrain_bell_key: "MyBrain bell signing key (same value as in MyBrain)",
  smtp_password: "Email (SMTP) password",
};

/** Human messages for API codes; the code itself is shown too, never any input. */
export function explain(code: string): string {
  if (code === "project-not-found") return "No pre-flight for this project yet (the API does not know it).";
  if (code === "preflight-not-configured" || code === "requirements-not-configured") return "The pre-flight needs the database (DATABASE_URL).";
  if (code === "batches-not-configured") return "Build questions need the database (DATABASE_URL).";
  if (code === "requirements-store-error") return "The pre-flight could not be read. Try again in a minute.";
  if (code === "api-unreachable") return "The DevOS API did not answer. Check you are on the tailnet.";
  if (code === "not-kk") return "This device is not signed in to the tailnet as KK.";
  if (code === "notifications-not-configured") return "Notifications need the database (DATABASE_URL).";
  if (code === "invalid:target-https-only") return "The MyBrain bell address must start with https://.";
  if (code === "invalid:target-host") return "The MyBrain bell address must be a public host name, not an IP address or localhost.";
  if (code === "dead-letters-not-configured") return "The failed-runs view needs the run queue (REDIS_URL) and the database.";
  if (code === "dead-letters-unavailable") return "The run queue did not answer. Try again in a minute.";
  if (code === "dead-letter-not-found") return "That run is no longer in the failed list (it may have been retried already).";
  if (code === "approvals-not-configured") return "Approvals need the database and the policy key on the server.";
  if (code === "approvals-store-error") return "The approvals store did not answer. Try again in a minute.";
  if (code === "card-not-found") return "That approval card no longer exists.";
  if (code === "card-not-pending") return "That card was already decided.";
  if (code === "invalid-input") return "Check the values you entered: whole numbers within the shown limits, and comments up to 2,000 characters.";
  if (code === "card-contains-secret") return "That text looks like a key or password, so it was not saved. Remove it and try again.";
  if (code === "purge-confirmation-mismatch") return "The typed phrase does not match. Type it exactly as shown.";
  if (code === "grant-not-found") return "There is no live grant on this card to revoke.";
  if (code === "vault-not-configured") return "The server vault key is not set yet (DEVOS_VAULT_KEY).";
  if (code.startsWith("invalid:value")) return "That value is not a valid key (16–4,096 characters, no spaces).";
  if (code.startsWith("invalid:") || code.startsWith("missing:")) return `Check the field: ${code.split(":")[1]}.`;
  return "Something went wrong.";
}
