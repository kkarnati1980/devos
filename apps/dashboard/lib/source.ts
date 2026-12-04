import { mockSource } from "./mock";
import { parseApiOrigin } from "./headers.mjs";
import type { DashboardSource } from "./types";

export type SourceKind = "mock" | "api";

/**
 * DEVOS-277 (docs/modules/M1.3.md "Decision M1.3-b"): which data the pages show. With a valid `DEVOS_API_ORIGIN`
 * the dashboard is on a real server, so it is "api": the pages never show the M1.3 fixtures and the project page
 * renders for any well-formed slug, its real data coming from the API panels with KK's session. Tests and the
 * e2e opt back into the fixtures with `DEVOS_DASHBOARD_SOURCE=mock`. No API origin → "mock" (local, CI).
 * Read per request, like the API origin itself.
 */
export function sourceKind(env: NodeJS.ProcessEnv = process.env): SourceKind {
  if (env.DEVOS_DASHBOARD_SOURCE === "mock") return "mock";
  return parseApiOrigin(env.DEVOS_API_ORIGIN) ? "api" : "mock";
}

/** The mock fixtures; only used when `sourceKind()` is "mock". */
export function getSource(): DashboardSource {
  return mockSource;
}

const SLUG = /^[a-z0-9-]{2,40}$/;
export function isSlug(value: string): boolean {
  return SLUG.test(value);
}
