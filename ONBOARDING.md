# Crank setup adapter

Start an existing Crank checkout with `rer dev` from its root. For a fresh
checkout, run `npx -y @runeditrun/rer dev just-every/run-crank`. For explicit
owner setup, run `npx -y @runeditrun/rer setup just-every/run-crank` or
`rer setup` from the checkout. See [Run it locally](RUN-LOCALLY.md) for
launch recovery and the [seed command contract](SEED-COMMAND-CONTRACT.md) for
command behavior.

For workflow move-in, sign in as the owner and open **Move in** at
`/app/import`. Review the plan and approve it, then reconcile the resulting
draft. See [Move workflows into Crank](docs/IMPORTING.md) for supported
sources, limits and Undo. Use **Data** or `rer import` in an empty destination
to restore a portable `.rer` archive. See [Backup, restore and erasure](docs/BACKUP-RESTORE.md).

## Edition-owned inputs

Crank keeps its setup inputs in these files.

- `rer-setup.json`, the single source of setup fields, groups, defaults,
  managed secrets and ordered setup steps;
- `scripts/installer/local.mjs`, the declarative adapter for actual build,
  migration, start, health, owner, sign-in, deployment and portability behavior;
- `scripts/installer/ui/seed.mjs` and its background artwork, which describe
  the product presentation for setup surfaces;
- `src/branding.json`, which stores the app's name and primary colour;
- `src/workspace.json` for Lobby and signed-in wording, and
  `public/rer-theme.css` for the matching action colour and text contrast.
  See [Brand the installed workspace](docs/ADAPTING.md#brand-the-installed-workspace).

The current manifest collects `APP_NAME`, `PRIMARY_COLOR`, `OWNER_EMAIL`,
`SESSION_SECRET`, `INSTALLATION_KEY` and `SETUP_TOKEN`. The CLI may prompt
for the required owner email or accept the documented owner-email flag. Managed secrets
are kept private. The branding hook writes application values before the real
build; the owner-claim step uses the declared owner and setup-token fields.
Keep setup defaults factual. Use the declared owner identity and credentials.
The manifest also declares optional identity and mail configuration.
See the [Harbour & Vine](examples/harbour-and-vine/README.md) and
[Saltmarsh](examples/saltmarsh/README.md) examples for workspace adaptations.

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
