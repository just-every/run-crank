# Crank setup adapter

Start an existing Crank checkout with `rer dev` from its root. For a fresh
checkout, run `npx -y @runeditrun/rer dev just-every/run-crank`, or follow
[Run it locally](RUN-LOCALLY.md) for explicit owner setup and launch recovery.
See the [seed command contract](SEED-COMMAND-CONTRACT.md) for command behavior.

To migrate supported n8n workflows, sign in as the owner, open **Move in**
at `/app/import` and review the plan before applying it. See
[Move in from n8n](docs/IMPORTING.md) for limits and Undo. Use
[Backup, restore and erasure](docs/BACKUP-RESTORE.md) to transfer a Crank
installation's portable data in a `.rer` archive.

## Edition-owned inputs

The Crank edition owns:

- `rer-setup.json`, the single source of setup fields, groups, defaults,
  managed secrets and ordered setup steps;
- `scripts/installer/local.mjs`, the declarative adapter for actual build,
  migration, start, health, owner, sign-in, deployment and portability behavior;
- `scripts/installer/ui/seed.mjs` and its background artwork, which describe
  the product presentation for setup surfaces;
- `src/branding.json`, which stores the app's actual name and color.

The current manifest collects `APP_NAME`, `PRIMARY_COLOR`, `OWNER_EMAIL`,
`SESSION_SECRET`, `INSTALLATION_KEY` and `SETUP_TOKEN`. The CLI may prompt
for the required owner email or accept the documented owner-email flag. Managed secrets
are kept private. The branding hook writes application values before the real
build; the owner-claim step uses the declared owner and setup-token fields.
Keep setup defaults factual. Use the declared owner identity and credentials.
See the isolated workspace branding in the
[Harbour & Vine example](examples/harbour-and-vine/README.md).

The adapter exports `install` and `commandAdapter`. The command adapter points
to the same root manifest and declares the real internal targets: build,
migrations, Vite development, production preview, verification, owner-account
deployment and local portability. Keep internal targets distinct from public
RER aliases to avoid recursive calls.

## Lifecycle and safety

RER validates answers before effects. Setup preserves an existing owner, data
and exact private settings on reruns; it does not create a second owner or
rotate secrets. It performs the real build and local migrations, prepares the
first owner through operator-auth.
The temporary local Worker stops before setup exits. Local tooling proves
installation ownership using the session secret, without sending mail.
Development and demo mail is silently suppressed.

The shared adapter lifecycle captures declared child commands, redacts
credential values from output and private logs, stops owned descendants on
failure or cancellation, and restores private settings after build. Adapter
hooks must use the shared command store for child work, report the actual
health endpoint, and preserve process cleanup. Never pass secrets as command
arguments, print generated values, or add sample providers or mock runtime
fallbacks.

Canonical local durable data is `.wrangler/state`; private settings and
installer records remain outside source control. State selection rejects
symlinks, unsafe overlap and ambiguous prior state. Preserve unclear bytes and
require explicit recovery. The portability policy verifies archives and
restores them atomically into an empty destination. Crank exercises a local
export/import/export round trip across supported resources. Remote transfer
requires complete resource coverage. Unsupported targets fail visibly.

Preserve applied migration history. Make schema changes with forward
migrations and verify transition and recovery for existing data. The edition
owns its real resource names, migration choices, auth behavior, data policy
and deployment inputs. Keep authorization in every private server handler and
keep server-only secrets out of client bundles.

For command flags, reset inventory, transfer exclusions, account credentials,
managed foreground server lifecycle, and verification boundaries, follow
`RUN-LOCALLY.md` and `SEED-COMMAND-CONTRACT.md`. Local checks do not prove
provider delivery or hosted acceptance.
