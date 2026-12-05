// DEVOS-286 M3.4-b (docs/modules/M3.4.md, decisions 3 and 9 as revised for part b): the review verdict store and the
// dashboard badge's read route, on M1.1's own tables: a verdict is a `review_verdict` row of the head's `commit` row
// (project, sha), with its findings in `review_finding`; rows are immutable (M1.1 triggers). One row per (commit,
// round); a second store of the same round is refused and changes nothing. The route answers for exactly the head it is asked about: another SHA's verdict never shows
// (decision 3, `verdictFor`). A refusal or store failure is a fixed code, never the driver's or the verdict's text.
import { Controller, Get, Inject, Param, Query } from "@nestjs/common";
import { parseVerdict, verdictFor, type Verdict } from "@devos/review";
import { httpError } from "./auth.js";

export const REVIEW_VERDICTS = Symbol("devos:review-verdicts");
/** Who wrote a stored verdict (M1.1 enum `reviewer`). Part b stores Codex reviews; the tie-break is part c's. */
export type ReviewerKind = "codex" | "opus_tiebreak";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
/** The dashboard's project slug (apps/dashboard/lib/source.ts `isSlug`, as GET /projects). */
const SLUG_RE = /^[a-z0-9-]{2,40}$/;
/** M3.4 rounds count from 0 (`nextStep`); M1.1's `review_verdict.round` counts from 1 (check `round >= 1`). */
const MAX_ROUND = 1000;
const PG_INT_MAX = 2_147_483_647;

/** What part c stores after one Codex review: the raw reply, parsed for `headSha` before anything is written. */
export interface ReviewVerdictInput {
  projectId: string;
  headSha: string;
  /** The M3.4 round index (0 = first review of the PR). Stored as `round + 1`. */
  round: number;
  verdict: unknown;
}

export class ReviewVerdictError extends Error {
  constructor(public readonly code: "review-verdict-invalid" | "review-verdict-exists" | "review-verdict-store-error") {
    super(code);
    this.name = "ReviewVerdictError";
  }
}

/** Checks one input; the verdict must parse as M0.3's verdict for exactly `headSha` (decision 2, `parseVerdict`). */
export function checkVerdictInput(i: ReviewVerdictInput): { projectId: string; headSha: string; round: number; verdict: Verdict } {
  const bad = (): never => { throw new ReviewVerdictError("review-verdict-invalid"); };
  if (!i || typeof i !== "object") return bad();
  const { projectId, headSha, round, verdict } = i;
  if (typeof projectId !== "string" || !UUID_RE.test(projectId)) return bad();
  if (typeof headSha !== "string" || !SHA_RE.test(headSha)) return bad();
  if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0 || round >= MAX_ROUND) return bad();
  let parsed: Verdict;
  try {
    parsed = parseVerdict(verdict, headSha);
  } catch {
    return bad();
  }
  // Pre-review: Postgres text and jsonb refuse NUL, so a reply holding one is a bad reply, not a store failure.
  const nul = (t: string): boolean => t.includes("\u0000");
  if (nul(parsed.summary) || parsed.findings.some((f) => nul(f.file) || nul(f.evidence) || nul(f.consequence))) return bad();
  // Codex PR348-r1: `review_finding.line` is a Postgres integer, so a line above its range is a bad reply.
  if (parsed.findings.some((f) => f.line > PG_INT_MAX)) return bad();
  return { projectId, headSha, round, verdict: parsed };
}

/** The newest stored round for one (project, head, kind), as the badge reads it. */
export interface StoredVerdict { round: number; verdict: unknown; createdAt: Date }

export interface ReviewVerdictReader {
  /** null when no project has this slug; otherwise the newest Codex round for (project, head SHA), or `none`. */
  latest(slug: string, headSha: string): Promise<StoredVerdict | "none" | null>;
}

export type BadgeAnswer =
  | { head: string; status: "none" }
  | { head: string; status: "PASS" | "CHANGES_REQUESTED"; round: number; summary: string; findings: { high: number; medium: number; low: number }; reviewedAt: string };

/**
 * Decision 3 at the read side: a stored row counts only when its verdict parses for exactly the asked head
 * (`parseVerdict`, then `verdictFor`). A row that does not (a hand-edited row, another SHA) is `none`, never shown.
 */
export function badgeFor(head: string, stored: StoredVerdict | "none"): BadgeAnswer {
  if (stored === "none") return { head, status: "none" };
  let v: Verdict | null;
  try {
    v = verdictFor(parseVerdict(stored.verdict, head), head);
  } catch {
    v = null;
  }
  if (v === null || !(stored.createdAt instanceof Date) || Number.isNaN(stored.createdAt.getTime())) return { head, status: "none" };
  const findings = { high: 0, medium: 0, low: 0 };
  for (const f of v.findings) findings[f.severity]++;
  return { head, status: v.verdict, round: stored.round, summary: v.summary, findings, reviewedAt: stored.createdAt.toISOString() };
}

/** BS-A01: the query is validated before anything reaches the store. Returns a code on failure. */
export function parseBadgeQuery(slug: unknown, q: Record<string, unknown> | undefined): { slug: string; head: string } | string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) return "invalid:slug";
  const query = q ?? {};
  for (const k of Object.keys(query)) if (k !== "head") return "unknown-field";
  if (typeof query.head !== "string" || !SHA_RE.test(query.head)) return "invalid:head";
  return { slug, head: query.head };
}

@Controller("projects/:slug/review-verdict")
export class ReviewVerdictController {
  constructor(@Inject(REVIEW_VERDICTS) private readonly reader: ReviewVerdictReader | null) {}

  /** The review badge for one exact head SHA (session; read-only, ADR-0011: GET never writes). */
  @Get()
  async badge(@Param("slug") slug: unknown, @Query() query: Record<string, unknown>): Promise<BadgeAnswer> {
    const parsed = parseBadgeQuery(slug, query);
    if (typeof parsed === "string") throw httpError(400, parsed);
    if (!this.reader) throw httpError(503, "review-verdicts-not-configured");
    let stored: StoredVerdict | "none" | null;
    try {
      stored = await this.reader.latest(parsed.slug, parsed.head);
    } catch {
      throw httpError(503, "review-verdicts-store-failed");
    }
    if (stored === null) throw httpError(404, "project-not-found");
    return badgeFor(parsed.head, stored);
  }
}

export interface PrismaVerdictTxLike {
  $transaction<T>(fn: (tx: any) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
}

/** The Postgres store: each call is one transaction bounded by a statement timeout (ADR-0011 §9). */
export class PrismaReviewVerdictStore implements ReviewVerdictReader {
  constructor(private readonly db: PrismaVerdictTxLike, private readonly timeoutMs = 10_000) {}

  private tx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return this.db.$transaction(
      async (tx: any) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
        return fn(tx);
      },
      { timeout: this.timeoutMs, maxWait: this.timeoutMs },
    );
  }

  /**
   * Stores one Codex verdict: the head's `commit` row (found, or created), then the `review_verdict` row and its
   * `review_finding` rows, in one transaction. The same round for the same commit twice is refused
   * (`review-verdict-exists`) and writes nothing.
   */
  async record(input: ReviewVerdictInput): Promise<void> {
    const row = checkVerdictInput(input);
    const v = row.verdict;
    try {
      await this.tx(async (tx) => {
        await tx.$executeRaw`INSERT INTO "commit" ("project_id", "sha") VALUES (${row.projectId}::uuid, ${row.headSha}) ON CONFLICT ("project_id", "sha") DO NOTHING`;
        const commit = await tx.commit.findUnique({ where: { projectId_sha: { projectId: row.projectId, sha: row.headSha } }, select: { id: true } });
        if (!commit) throw new ReviewVerdictError("review-verdict-store-error");
        await tx.reviewVerdict.create({
          data: {
            commitId: commit.id, round: row.round + 1, reviewer: "codex", verdict: v.verdict === "PASS" ? "pass" : "changes_requested", summary: v.summary, raw: v,
            findings: { create: v.findings.map((f) => ({ severity: f.severity, file: f.file, line: f.line, evidence: f.evidence, consequence: f.consequence })) },
          },
          select: { id: true },
        });
      });
    } catch (e) {
      if (e instanceof ReviewVerdictError) throw e;
      if ((e as { code?: unknown })?.code === "P2002") throw new ReviewVerdictError("review-verdict-exists");
      throw new ReviewVerdictError("review-verdict-store-error");
    }
  }

  latest(slug: string, headSha: string): Promise<StoredVerdict | "none" | null> {
    if (typeof slug !== "string" || !SLUG_RE.test(slug) || typeof headSha !== "string" || !SHA_RE.test(headSha)) return Promise.resolve(null);
    return this.tx(async (tx) => {
      const project = await tx.project.findUnique({ where: { slug }, select: { id: true } });
      if (!project) return null;
      const row = await tx.reviewVerdict.findFirst({
        where: { reviewer: "codex", commit: { projectId: project.id, sha: headSha } },
        orderBy: { round: "desc" },
        select: { round: true, raw: true, createdAt: true },
      });
      return row ? { round: row.round - 1, verdict: row.raw, createdAt: row.createdAt } : "none";
    });
  }
}
