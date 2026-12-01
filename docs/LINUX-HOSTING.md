# Host Crank on your Linux server

Install one Crank workspace for your company on a Linux server you control.
The service starts on boot, serves your HTTPS origin and stores its D1 data
under `/var/lib/crank`. Crank's scheduled workflows, waits and run queue use
the same database and per-minute Worker handler as the Cloudflare build.

## Prepare the server

- Use a systemd Linux host such as Ubuntu 24.04 with the Node and pnpm versions
  pinned in the checkout. Point your DNS name at the host and allow inbound
  TCP 443, or the TCP port in your HTTPS origin.
- Obtain a certificate for that name. Put its full PEM certificate chain in
  `/etc/crank/tls.crt` and matching unencrypted PEM private key in
  `/etc/crank/tls.key`. Manage issuance and renewal with your certificate
  provider. Keep both files root-owned and mode `0600`.
- Create `/etc/crank` as root with mode `0700`. Use a private editor to create
  `/etc/crank/settings.json` as a root-owned file with mode `0600`. Provide the
  settings below in a JSON object whose values are strings.

| Setting | Value |
| --- | --- |
| `AUTH_ORIGIN` | The exact HTTPS origin, such as `https://crank.example.com`, with no trailing slash. |
| `OWNER_EMAIL` | Your company's first owner mailbox. |
| `SESSION_SECRET`, `INSTALLATION_KEY`, `SETUP_TOKEN` | Three independently generated cryptographically random strings of at least 32 characters. Keep the session and installation values across updates. |
| `MAIL_PROVIDER`, `MAIL_FROM`, `MAIL_API_KEY` | For email sign-in, set the provider to `resend` and supply a verified sender and private API credential. Crank sends sign-in links and configured notices through that provider. |
| `LISTEN_HOST` | Optional local interface IP. Defaults to `0.0.0.0`. |

## Install and claim your workspace

From the Crank checkout, use your regular account for the build and root for
the service installation.

```sh
pnpm install --frozen-lockfile
pnpm build
sudo bash scripts/installer/install-linux.sh "$(command -v node)"
curl --fail https://crank.example.com/health
```

The installer copies the built Worker, browser assets, migrations and runtime
to `/opt/crank`. It starts and enables `crank.service` after the Worker has
applied its D1 migrations and passed its health check.

Open `/signin` on your HTTPS origin, use the setup token to claim the first
owner, and complete setup. Then remove `SETUP_TOKEN` from the private settings
file and restart the service. Use your owner email for subsequent sign-ins.

## Maintain the installation

- After replacing the TLS files or editing settings, run
  `sudo systemctl restart crank.service`. Use
  `sudo journalctl -u crank.service` and the app's Operations report to inspect
  startup or scheduled execution failures.
- To update, build the new checkout and rerun the same installer. Protect the
  data directory, settings and TLS files in your backups. The installer keeps
  prior build directories under `/opt/crank/releases` and uses the same state
  directory across restarts and updates.
- Crank evaluates due work on startup and each UTC minute. Each workflow's
  missed-occurrence policy controls what happens during downtime. Use the
  workflow's trigger view and Runs history to inspect admitted occurrences.
- Inbound Cloudflare Email Routing and managed Run Edit Run hosting use their
  own provider integrations. Local server backups can use the in-app export
  door. To capture the full on-disk installation for host recovery, stop the
  service before backing up its state and private settings.
