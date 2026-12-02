// DEVOS-278 (docs/modules/M1.3.md "Decision M1.3-c"): the dashboard home's project list. A read-only `GET /projects`
// behind the global session check (ADR-0011: GET never writes). Keyset paging by slug (unique), bounded per page; the
// rows carry only slug, name, stage, updatedAt, pausedAt and archivedAt. A store failure is a fixed code, never its text.
import { Controller, Get, Inject, Query } from "@nestjs/common";
import { httpError } from "./auth.js";

export const PROJECT_LIST = Symbol("devos:project-list");

/** The dashboard's project slug (apps/dashboard/lib/source.ts `isSlug`). */
const SLUG = /^[a-z0-9-]{2,40}$/;
export const PROJECT_LIST_DEFAULT = 50;
export const PROJECT_LIST_MAX = 100;

export interface ProjectListRow {
  slug: string;
  name: string;
  stage: string;
  updatedAt: Date;
  pausedAt: Date | null;
  archivedAt: Date | null;
}

export interface ProjectListReader {
  /** At most `take` projects whose slug sorts after `after` (null → from the start), in slug order. */
  page(after: string | null, take: number): Promise<readonly ProjectListRow[]>;
}

export interface ProjectListItem {
  slug: string;
  name: string;
  stage: string;
  updatedAt: string;
  pausedAt: string | null;
  archivedAt: string | null;
}

/** BS-A01: the query is validated before anything reaches the store. Returns a code on failure. */
export function parseListQuery(q: Record<string, unknown> | undefined): { after: string | null; limit: number } | string {
  const query = q ?? {};
  // A fixed code: the caller's key is never echoed back (PR302-r1).
  for (const k of Object.keys(query)) if (k !== "after" && k !== "limit") return "unknown-field";
  let limit = PROJECT_LIST_DEFAULT;
  if (query.limit !== undefined) {
    if (typeof query.limit !== "string" || !/^[1-9][0-9]{0,2}$/.test(query.limit)) return "invalid:limit";
    limit = Number(query.limit);
    if (limit > PROJECT_LIST_MAX) return "invalid:limit";
  }
  let after: string | null = null;
  if (query.after !== undefined) {
    if (typeof query.after !== "string" || !SLUG.test(query.after)) return "invalid:after";
    after = query.after;
  }
  return { after, limit };
}

const iso = (d: Date | null): string | null => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);

/** One page of the list. Reads one row more than asked, so `next` is set only when another page exists. */
export async function listProjects(reader: ProjectListReader, after: string | null, limit: number): Promise<{ projects: ProjectListItem[]; next: string | null }> {
  const rows = await reader.page(after, limit + 1);
  const shown = rows.slice(0, limit);
  return {
    projects: shown.map((r) => ({
      slug: String(r.slug),
      name: String(r.name),
      stage: String(r.stage),
      updatedAt: iso(r.updatedAt) ?? "",
      pausedAt: iso(r.pausedAt),
      archivedAt: iso(r.archivedAt),
    })),
    next: rows.length > limit && shown.length ? String(shown[shown.length - 1]!.slug) : null,
  };
}

@Controller("projects")
export class ProjectListController {
  constructor(@Inject(PROJECT_LIST) private readonly reader: ProjectListReader | null) {}

  /** The project list for the dashboard home (session; read-only). */
  @Get()
  async list(@Query() query: Record<string, unknown>) {
    const parsed = parseListQuery(query);
    if (typeof parsed === "string") throw httpError(400, parsed);
    if (!this.reader) throw httpError(503, "project-list-not-configured");
    try {
      return await listProjects(this.reader, parsed.after, parsed.limit);
    } catch {
      throw httpError(503, "project-list-store-failed");
    }
  }
}

export interface PrismaListTxLike {
  $transaction<T>(fn: (tx: any) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
}

/** The Postgres reader: one transaction bounded by a statement timeout (ADR-0011 §9), one indexed keyset query. */
export class PrismaProjectListStore implements ProjectListReader {
  constructor(private readonly db: PrismaListTxLike, private readonly timeoutMs = 10_000) {}

  page(after: string | null, take: number): Promise<readonly ProjectListRow[]> {
    const n = Math.max(1, Math.min(take, PROJECT_LIST_MAX + 1));
    return this.db.$transaction(
      async (tx: any) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
        return tx.project.findMany({
          where: after === null ? {} : { slug: { gt: after } },
          orderBy: { slug: "asc" },
          take: n,
          select: { slug: true, name: true, stage: true, updatedAt: true, pausedAt: true, archivedAt: true },
        });
      },
      { timeout: this.timeoutMs, maxWait: this.timeoutMs },
    );
  }
}
