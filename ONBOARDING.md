# Crank setup adapter

Crank's **Move in** screen at `/app/import` accepts supported external workflow
exports. See [Importing](docs/IMPORTING.md) for the source formats and review
workflow. Use [Advanced graph import](docs/ADAPTING.md#give-a-workflow-a-business-field)
for a native Crank graph and [Backup and restore](docs/BACKUP-RESTORE.md) for
an installation archive.

First-party setup runs through `rer setup`. From a fresh clone, run `rer dev`
for the local trial, or run `rer install` and `rer setup --owner-email
you@example.com` to choose the owner. See [Run it locally](RUN-LOCALLY.md) and
the [command contract](SEED-COMMAND-CONTRACT.md). The onboarding package supplies
the shared lifecycle used by the command adapter.

## Edition-owned inputs

The Crank edition owns:

- `rer-setup.json`, the single source of setup fields, groups, defaults,
  managed secrets and ordered setup steps;
- `scripts/installer/local.mjs`, the declarative adapter for actual build,
  migration, start, health, owner, sign-in, deployment and portability behavior;
- `scripts/installer/ui/seed.mjs` and its background artwork, which describe
  the product presentation for setup surfaces;
- `src/branding.json`, which stores the installed name, accent colour and optional
  Flows introduction. See [Adapt Crank](docs/ADAPTING.md#brand-the-installed-workspace).

The manifest declares name and colour, the owner, managed installation secrets,
mail provider settings and an optional identity provider. The local CLI may
prompt for the owner email or accept the documented owner-email flag. Managed
secrets stay private. The branding hook saves the application name and colour
before the build and preserves the optional Flows introduction. The owner-claim step
uses the declared owner and setup-token fields.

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
require explicit recovery. To back up and restore this installation, use the declared portability
policy, verifies archives and restores atomically into an empty destination.
Every first-party seed verifies a complete local export/import/export round
trip across supported resources. Remote transfer requires complete resource
coverage; unsupported targets fail visibly.

Preserve applied migration history. Make schema changes with forward
migrations and verify transition and recovery for existing data. The edition
owns its real resource names, migration choices, auth behavior, data policy
and deployment inputs. Keep authorization in every private server handler and
keep server-only secrets out of client bundles.

For command flags, reset inventory, transfer exclusions, account credentials,
managed foreground server lifecycle, and verification boundaries, follow
`RUN-LOCALLY.md` and `SEED-COMMAND-CONTRACT.md`. Local checks do not prove
provider delivery or hosted acceptance.
