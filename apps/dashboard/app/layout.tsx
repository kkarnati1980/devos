import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import { ApprovalsNavLink } from "./approvals/pending-count";
import { parseApiOrigin } from "../lib/headers.mjs";
import { sourceKind } from "../lib/source";

export const dynamic = "force-dynamic"; // every page is rendered per request, so each carries this request's CSP nonce

export const metadata: Metadata = {
  title: "DevOS",
  description: "DevOS dashboard",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading the request headers opts out of static prerendering (nonce must be per request).
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en-IN">
      <body data-nonce-set={nonce ? "1" : "0"}>
        <header className="top">
          <a className="brand" href="/">DevOS</a>
          <nav className="nav">
            <a href="/setup">Setup</a>
            <a href="/settings">Settings</a>
            <a href="/notifications">Notifications</a>
            <a href="/dead-letters">Failed runs</a>
            <ApprovalsNavLink apiOrigin={parseApiOrigin(process.env.DEVOS_API_ORIGIN)} />
            {/* DEVOS-277: the label is shown only while the pages show the M1.3 fixtures. */}
            {sourceKind() === "mock" ? <span className="mode" data-testid="mock-label">mock data</span> : null}
          </nav>
        </header>
        <main className="wrap">{children}</main>
      </body>
    </html>
  );
}
