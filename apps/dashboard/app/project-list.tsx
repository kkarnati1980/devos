"use client";
// DEVOS-278 (docs/modules/M1.3.md "Decision M1.3-c"): the home page's project list on a real server. It reads
// `GET /projects` in the browser with KK's session (the server render has none), one page at a time, and links each
// project to its page. Every text is escaped by React (strict nonce CSP); only a well-formed slug becomes a link.
import { useCallback, useEffect, useRef, useState } from "react";
import { DevosApi, explain, type ProjectListItem } from "../lib/api";
import { formatIst, label } from "../lib/format";

const SLUG = /^[a-z0-9-]{2,40}$/;
/** A safety bound on "Show more": 20 pages of 50 is far more projects than DevOS runs. */
const MAX_PAGES = 20;

export function projectListError(code: string): string {
  switch (code) {
    case "project-list-not-configured": return "The project list is not switched on on the server yet.";
    case "project-list-store-failed": return "The project list could not be read. Try again in a minute.";
    default: return explain(code);
  }
}

export function ProjectList({ apiOrigin }: { apiOrigin: string }) {
  const api = useRef(new DevosApi(apiOrigin)).current;
  const [items, setItems] = useState<ProjectListItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [pages, setPages] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const live = useRef(true);

  const load = useCallback(async (after: string | null) => {
    setBusy(true);
    const r = await api.projects(after);
    if (!live.current) return;
    setBusy(false);
    if (!r.ok) return setMsg(`${projectListError(r.code)} (${r.code})`);
    setMsg(null);
    const rows = Array.isArray(r.data?.projects) ? r.data.projects.filter((p) => typeof p?.slug === "string" && SLUG.test(p.slug)) : [];
    setItems((prev) => {
      const seen = new Set((prev ?? []).map((p) => p.slug));
      return [...(prev ?? []), ...rows.filter((p) => !seen.has(p.slug))];
    });
    setNext(typeof r.data?.next === "string" && SLUG.test(r.data.next) ? r.data.next : null);
    setPages((n) => n + 1);
  }, [api]);

  useEffect(() => {
    live.current = true;
    void (async () => {
      const si = await api.connect();
      if (!live.current) return;
      if (!si.ok) return setMsg(`${projectListError(si.code)} (${si.code})`);
      await load(null);
    })();
    return () => { live.current = false; };
  }, [api, load]);

  return (
    <section aria-label="Projects" data-testid="project-list">
      {msg ? <p className="muted" data-testid="project-list-error">{msg}</p> : null}
      {!msg && items === null ? <p className="muted">Loading…</p> : null}
      {items !== null ? <p className="muted" data-testid="project-count">{items.length === 1 ? "1 project" : `${items.length} projects`}{next ? " so far" : ""}</p> : null}
      {items !== null && items.length === 0 ? <p className="muted" data-testid="project-list-empty">DevOS has no projects yet.</p> : null}
      {items && items.length ? (
        <ul className="grid" aria-label="Project list">
          {items.map((p) => (
            <li key={p.slug} className="card" data-testid="project-card">
              <a className="card-title" href={`/projects/${encodeURIComponent(p.slug)}`}>{String(p.name || p.slug)}</a>
              <div className="row">
                <span className="badge">{label(String(p.stage))}</span>
                {p.pausedAt ? <span className="badge paused">paused</span> : null}
                {p.archivedAt ? <span className="badge warn">archived</span> : null}
              </div>
              <dl className="facts">
                <dt>Updated</dt><dd>{formatIst(String(p.updatedAt))}</dd>
              </dl>
            </li>
          ))}
        </ul>
      ) : null}
      {next && pages < MAX_PAGES ? (
        <p><button type="button" disabled={busy} onClick={() => void load(next)} data-testid="project-list-more">Show more projects</button></p>
      ) : null}
      {next && pages >= MAX_PAGES ? (
        <p className="muted" data-testid="project-list-capped">This page shows the first {items?.length ?? 0} projects only. Open any other project from its link.</p>
      ) : null}
    </section>
  );
}
