# Changes

## 0.1.4 — 2026-12-17

Data v2 backups now exclude Business ownership, team access and settings. When you restore a 0.1.3 backup through Data or the local installer, Crank keeps the receiving installation’s settings and team. Restored workflows stay inactive until you review them.

If you restored a backup with an earlier version, check the owner and team before resuming work. Upgrading does not remove roles imported by an earlier restore. There are no new database migrations.

## 0.1.3 — 2026-12-16

Start a manual draft with just a workflow name. Expand the options to add a description or folder, or open graph import to bring in an existing workflow. Flows groups navigation under Activity, Tools and Settings and shows each approval route from source to destination.

The editor opens with the step map above cost estimates and sample warnings. On phones, use **View selected step** to jump to its settings.

Upgrading from 0.1.2 also brings six migrations already on main for intake forms, assignments, erasure, completion webhooks and their history, and feed samples. Pause triggers and outbound work, export your data and apply migrations 0098 through 0103 in order. Check the selected samples and approval destinations before resuming.

## 0.1.2 — 2026-12-01

Hosted deployments now bind `MAIL_RELAY_URL` from the deployment environment so Run Edit Run Business sign-in email can reach the configured relay.

## 0.1.1 — 2026-11-30

Release carries the site bundle for the Run Edit Run catalogue.

## 0.1.0 — 2026-11-26

The first release. Crank is human-approved workflow automation that runs in your own Cloudflare account: an incoming event becomes a visible run, and a person approves its exact body and destination before Crank sends anything.

### What a team gets

- **Approved delivery.** Each run shows what it will send and where; nothing leaves until a named person approves it. A failed delivery gets one manual replay with the same idempotency key.
- **Workflows and connections.** Triggers, webhooks, app polls and inbound email start runs; steps can be tested on samples before publishing.
- **Your data stays yours.** It lives in your own D1 database, with owner-authenticated export and restore and erasure on request.
- **Mail optional.** A Business can run Crank with mail off (`MAIL_PROVIDER=none`); the owner signs in with a one-time link from `rer signin`.

### Upgrading

This is the first tagged release; every migration under `migrations/core` counts as added. It pins `@runeditrun/rer` 0.2.134. Keep an export made before upgrading an existing installation.

## 2026-11-25 — Business setup with outbound email off

- Upgrade the runner to `@runeditrun/rer` 0.2.134. Set `MAIL_PROVIDER=none`
  to deploy without a sender or provider key. The owner signs in using a
  one-time link from `rer signin`, backed by migration `0097_owner_signin`.
- Crank records skipped workflow email notices as `mail_off` without retrying.
- The shared auth layer supports the runner's scoped local `rer dev --as` links.
- Crank's Data exports record applied D1 migration file hashes so reviewed
  restores can still cross an additive migration inserted into the history.

## 2026-11-09 — rer 0.2.105 legacy Business approval safety

- Pin `@runeditrun/rer` 0.2.105 and refresh maintained Base copies from
  `feb76ac8321ff1275168cce10009291721064738`, preserving seed adaptations.
- Legacy saved Business-sponsored approvals without a principal `source` now
  require a positively running Business and refuse `sponsor_unavailable` after
  stop or unreadable stop state. Existing 0.2.104 schema and Business-stop
  reader adoption remain unchanged; no new migration is required.

## 2026-11-09

- Pin `@runeditrun/rer` 0.2.104 and refresh maintained Base copies from
  `96045612467d5e752c668e8557b4bf6e906edfb1`, preserving seed adaptations.
- Use the existing seed-owned executable archive policy through Base's container
  transfer support. Restore retains inactive workflow adoption and credential
  exclusions; agent policy, approvals and relay custody remain installation-local.
- Upgrade agent-door schema with an additive migration and retain Crank's native
  recovery, named-person approval checks and busy-refusal audit classification.

## 2026-10-17

- Add published multi-step workflows beside the HTTP flows: secret webhook URLs
  with provider signatures, dedup windows and synchronous responses; feed, URL
  poll and schedule triggers on a per-minute Cron pass; flood holds; filters and
  exclusive or parallel paths; built-in transforms, line items and file fetches;
  general HTTP requests; delays, callback waits and delay queues; approval steps
  with editable capped fields; publish authority with opt-in USD caps; auto-pause.
- Add encrypted connections (API keys, bearer, basic, HMAC, OAuth 2.0 with
  refresh) and a Slack connector, a catalog and a coverage report.
- Pin `@runeditrun/rer` 0.2.38.

## 2026-10-16

- Run the hosted demo on rer 0.2.30's native Worker Loader host: each visitor
  gets their own isolate and SQLite storage instead of a container. Pin
  `@runeditrun/rer` 0.2.30 and refresh every verbatim Base copy, Base's
  `run-demo.yml` and DEMO.md together from `rer-v0.2.30`; drop the retired
  `instanceType` and the container-era demo observer.

## 2026-10-15

- Build Crank's picked aluminium and chartreuse design across the run-site
  homepage, shared sign-in/setup theme and workflow workspace.
- Publish repository Markdown guides at `/docs`; keep the installed `/` Lobby
  and shared `/run` instructions. Run-site deployment remains disabled by default.
- Refresh the exact runner pin to 0.2.19. Paused flows now offer the existing
  activate action, and browser timestamps display in the viewer's time zone.
