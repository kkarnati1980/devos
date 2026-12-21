# DevOS deploy (R1, docs/modules/R1.md)

One Coolify **Docker Compose** application built from this repo:

- Coolify settings (as used at first launch, 9 Nov 2026): **Base Directory** `/deploy`, **Docker Compose Location** `/compose.yaml`. Coolify runs compose with `--project-directory` set to the Base Directory, so `context: ..` in `compose.yaml` resolves to the repo root.
- Branch `main`. The server agent (DEVOS-74) sets the exact commit (`git_commit_sha`) and deploys only a SHA with green CI and a Codex PASS (D1).
- **`GIT_SHA` is set by the server agent** (DEVOS-83), as a build-time and runtime variable, before each deploy. Coolify passes only build-time variables to the build, and `/health` reports this value. Do not set or edit `GIT_SHA` by hand.

## Environment (names only; values live in Coolify env, never in the repo or in chat)

| Name | Required | What it is |
|---|---|---|
| `DEVOS_BIND_IP` | yes | the server's tailnet IPv4 (`tailscale ip -4`). Ports are published on this address only |
| `POSTGRES_PASSWORD` | yes | DevOS Postgres password (random, ≥ 32 characters) |
| `DEVOS_KK_LOGIN` | yes | KK's Tailscale login |
| `DEVOS_SESSION_KEY` | yes | session/CSRF HMAC key (random, ≥ 32 bytes) |
| `DEVOS_POLICY_HMAC_KEY` | yes (compose refuses to start without it) | policy receipt HMAC key (random, ≥ 32 bytes); api and worker |
| `DEVOS_ALLOWED_ORIGINS` | yes | the dashboard's `https://<machine>.<tailnet>.ts.net:3000` origin |
| `DEVOS_VAULT_KEY` | yes (compose refuses to start without it) | M1.4 vault key: base64 of exactly 32 random bytes |
| `DEVOS_VAULT_KEY_VERSION` | optional | M1.4 vault key version (default 1) |
| `DEVOS_API_ORIGIN` | yes (compose refuses to start without it) | the API origin the dashboard pages call: `https://<machine>.<tailnet>.ts.net:3001` (R3, DEVOS-81) |
| `DEVOS_DASHBOARD_URL` | optional | dashboard link used in notifications |
| `DEVOS_SMTP_HOST`, `_PORT`, `_SECURITY`, `_USER`, `_FROM` | optional | M1.6 email; the password is a vault secret |
| `DEVOS_TLS_DIR` | default `/root/.devos/tls` | host directory with the `tailscale cert` files (mounted read-only) |
| `DEVOS_TLS_CERT_FILE`, `DEVOS_TLS_KEY_FILE` | yes (compose refuses to start without them) | paths **inside** the container, e.g. `/certs/dashboard.crt`, `/certs/dashboard.key`; the api and the dashboard use the same files |
| `DEVOS_COOKIE_SECURE` | default `1` | api and dashboard; keep `1` on the server (M1.3-a). With `1` the api and the dashboard each refuse to start (`config-tls-required`) unless both TLS files are readable |
| `DEVOS_ISOLATION_STATE_TOKEN` | yes (secret) | S4 isolation state listener; set on the server by `scripts/server/isolation-token-setup.sh`, never typed (S4-t1) |
| `DEVOS_TAILNET_IP`, `DEVOS_COOLIFY_URL`, `DEVOS_PROJECT_PORTS` | no | M2.4 provisioning (d4a): unset, the API uses `DEVOS_BIND_IP` (a tailnet address) and `http://<DEVOS_BIND_IP>:8000`, and ports `20000-20999`. |
| `DEVOS_GITHUB_OWNER`, `DEVOS_COOLIFY_SERVER_UUID` | yes (compose refuses to start without them); set by the server agent, never typed | M2.4 provisioning (d4b): the GitHub owner of the repo the server agent tracks, and the uuid of the Coolify server named `localhost` (`GET /servers`). The server agent (v1.7.0) upserts both into the Coolify env before each deploy, so a dropped value comes back on the next deploy. A hand-made Coolify deploy without them stops with a compose message |
| `DEVOS_LINEAR_SYNC` | default empty (= off) | M2.6 Linear mirror; `on` mirrors active projects into the Devos Linear team every 10 minutes and lets archive and purge close them in Linear. `listed` (M2.6-d) mirrors only the projects in `DEVOS_LINEAR_SYNC_PROJECTS` and is off when that list is blank or missing (`linear-sync-projects-missing`). `listed:<slug>[,<slug>]` (M2.6-e) carries its own list and ignores `DEVOS_LINEAR_SYNC_PROJECTS`. Spends Linear capacity, so it is set only on KK's answer (M2.6 decision 2, M2.6-c) |
| `DEVOS_LINEAR_TEAM_KEY` | default empty (= `DEVOS`) | M2.6 Linear team key |
| `DEVOS_LINEAR_SYNC_PROJECTS` | default empty (with `on`: every active project; with `listed`: mirror off; ignored with `listed:<slugs>`) | M2.6-c: comma-separated project slugs; with it, the mirror syncs only those projects (the G2 test uses one throwaway project). A malformed list turns the mirror off (`linear-sync-projects-invalid`) |
| `DEVOS_REVIEW_SOCKET` | `/run/devos-review/review.sock` = on; default empty, or `off` = off | M3.4-c3-c-2a: the host review service's socket as the api sees it. It turns on model calls that cost money (S5's first selection of each project), so the server agent (v1.12.0) sets it before each deploy: on once `scripts/server/install-reviewd.sh` has installed and proved the service on this host, else `off`. Never typed |
| `API_INTERNAL_PORT` | default `3002` | host loopback port of the isolation state listener (`127.0.0.1` only). The container port stays 3002. Change it only together with `API_INTERNAL_PORT=` in the host's `/root/.devos/server-agent.conf`, which `isolation-apply.sh` reads |
| `DEVOS_API_PORT`, `DASHBOARD_PORT` | default `3001`, `3000` | host ports on `DEVOS_BIND_IP` |
| `DEVOS_TAILSCALE_SOCKET_HOST` | default `/var/run/tailscale/tailscaled.sock` | mounted read-only into the api |

### What `/ready` reports
The API's `GET /ready` answers 503 with code `not-ready` until its configuration is complete; the response never says which part is missing. The two causes are internal codes in `apps/api/src/runtime.ts`:

| Internal code | Cause | Fix |
|---|---|---|
| `database-not-configured` | `DATABASE_URL` is empty (`with-db-url.mjs` builds it from `POSTGRES_PASSWORD`) | set `POSTGRES_PASSWORD` |
| `policy-not-configured` | `DEVOS_POLICY_HMAC_KEY` is empty | set `DEVOS_POLICY_HMAC_KEY` |

To tell them apart, read the api's `api-started` log line: `"policyEngine":false` means one of the two is missing (check both with the length command below). A malformed value does not reach `/ready`: start-up stops with an `api-start-failed` line carrying a `config-*` code (for example `config-vault-key-invalid`, `config-tls-required`), never the value.

Provider keys and spending caps are **not** env: they are entered in the setup wizard (M1.4, H9).

Required variables use `${NAME:?…}` in `compose.yaml`, so a value Coolify drops or blanks stops the deploy with `NAME is required` instead of starting a half-configured stack.

### Check the values are set (lengths only, never the values)
On the server, as root, this prints each variable's name and length from the env file Coolify generates for the DevOS app (the app UUID comes from the server agent's `coolify-deploy.env`; `missing` = not set):

```
f="/data/coolify/applications/$(sed -n 's/^COOLIFY_APP_UUID=//p' /root/.devos/coolify-deploy.env | head -n1)/.env"; for n in DEVOS_BIND_IP POSTGRES_PASSWORD DEVOS_KK_LOGIN DEVOS_SESSION_KEY DEVOS_POLICY_HMAC_KEY DEVOS_VAULT_KEY DEVOS_ALLOWED_ORIGINS DEVOS_API_ORIGIN DEVOS_TLS_CERT_FILE DEVOS_TLS_KEY_FILE; do v=$(grep -m1 "^$n=" "$f" | cut -d= -f2-); [ -n "$v" ] && echo "$n length ${#v}" || echo "$n missing"; done
```

## TLS certificate
The api and the dashboard each terminate HTTPS themselves with the same `tailscale cert` files (M1.3-a, R3-a), mounted read-only at `/certs`. An HTTPS dashboard page cannot call a plain-HTTP API (browsers block mixed content). The files must be readable by the container user (uid 1000). Renewal is automatic (R3-d, DEVOS-87): the server agent runs `tailscale cert` once a day and, only when the files change, keeps their owner and mode and restarts the api and dashboard containers. It finds the files as the single `*.crt` and `*.key` in `DEVOS_TLS_DIR`; if there are more, set `TLS_CERT_NAME=` and `TLS_KEY_NAME=` (file names) in `/root/.devos/server-agent.conf`. The result is in `/root/.devos/agent/cert-renew.state`.

## Review service socket

The api mounts `/var/lib/devos-review-api/socket` read-only at `/run/devos-review`: the host review service's socket (M3.4-c3-c-2a). Docker makes the directory if it is missing, so a deploy does not need the service; until it is installed the directory is empty. Do not remove the directory while the api runs: its mount would keep the removed one until the api is restarted.

## Sandbox launcher socket

The worker mounts `/var/lib/devos-sandbox/worker` read-only at `/run/devos-sandbox`: the sandbox launcher's socket for the worker (M3.1 c2-b-ii-b). Docker makes the directory if it is missing, so a deploy does not need the launcher; until the launcher is installed the directory is empty and no sandbox run can start. Do not remove the directory while the worker runs: its mount would keep the removed one until the worker is restarted. Put nothing else in it: the launcher refuses to start while it holds anything besides its socket (log line `sandboxd-worker-dir-stray`); move the extra entry away.

## Server checks
`scripts/server/checks/health-sha.sh` (this module; since R3 it calls `https://<MagicDNS name>:<API_PORT>/health` with the certificate verified) and `dashboard-tailnet-only.sh` (server agent) run after each deploy and post `server-check` on the SHA.
