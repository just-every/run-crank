<img src="public/brand/mark.svg" alt="" width="72" height="72">

# Crank

Human-approved workflow automation. An incoming event becomes a visible run;
a person approves its exact body and destination before Crank sends anything.
Failed delivery gets one manual replay with the same idempotency key.

Crank’s complete source is [MIT licensed](LICENSE), including its connectors,
workflow engine, run site and migration modules. All shipped capabilities are
available on every installation with no paid tier, author account or license
key. You pay only for your own infrastructure, providers and model usage.

## Run it

Already have a checkout? Switch to your company branch, then run `rer dev` from its root.
Follow [Adapt Crank](docs/ADAPTING.md) for workspace settings and workflows.
For a complete local move-in with three crews, follow the
[Fernleaf dispatcher runbook](examples/fernleaf-field-services/RUNBOOK.md).
See [local launch recovery](RUN-LOCALLY.md#recover-a-first-launch) if a pinned download fails.

For a new checkout, use the two commands from [run-crank.com/run](https://run-crank.com/run).

```sh
curl -fsSL https://runeditrun.com/install.sh | sh
rer dev just-every/run-crank
```

The first line installs `rer` for you alone, with its own Node if you have no
Node 22 or later; it changes no shell settings, so if it prints an
`export PATH=…` line, run that line before the second. The second gets Crank,
installs everything, makes you the owner and prints a link that opens Crank
signed in. Already have Node 22 or later? `npx -y @runeditrun/rer dev just-every/run-crank`
does both in one line. To start it again later, run `cd run-crank && rer dev`. Keep this terminal open. RER installs the pinned dependencies, selects Node
22.20.0, migrates local D1, and creates a local owner. Initial setup can take
several minutes. Open the **RER_OPEN** link it prints, confirm the owner on
**Finish setup**, and open **Flows**. That link is a credential; keep it private.
Local development mail stays in the local outbox; nothing is emailed externally.
If a command times out, repeat it to resume. Stop with `rer dev --stop`.

For an installation with your own owner email, run `npx -y @runeditrun/rer install just-every/run-crank`, then `rer setup --owner-email you@example.com` from the checkout before `rer dev`. `rer dev --login`
uses an ordinary email sign-in link from the gated development outbox instead
of dev identity. `rer dev --as admin` and `--as member` open local role personas.

## Set up for a company

Run `rer setup --answers answers.json --non-interactive` with a private,
mode-0600 answers file containing `OWNER_EMAIL` and a `company` object. Use
`name`, `about`, `offers` (a list of objects with a `name`), and the contact
fields `email`, `phone`, `address` and `website` for information customers may
see. The installed home page shows these details and offers a staff sign-in.
Customers can email about a service, call or follow the company's website
when those details are supplied.

On a fresh workspace, Flows opens with an inquiry triage draft formatted for
the first listed service. Open the draft and use a synthetic inquiry with
`reference`, `summary` and `reply_to` to test the follow-up record. Include
`service` to specify a different service, or to name one if no services were
provided. The owner reviews and publishes the workflow through the usual
controls. The first app request after the owner claim creates the draft and
its audit entry together when the workspace is empty.

## Do the first jobs

In a second terminal in this checkout, start the included receiving application
(Node 22.20.0 or later is required for its SQLite storage):

```sh
npm exec --yes --package=node@22.20.0 -- node examples/inbox/server.mjs
```

Open `http://127.0.0.1:9051`. This is a separate **Operations inbox**, with real
messages persisted in `.rer/inbox/inbox.sqlite`. It binds only to loopback.
Stop it with Ctrl-C. It is a local receiving app, not a hosted service or a
replacement for your business apps.

1. In Crank, create **Support follow-up**, source **Support desk**, destination
   **Operations inbox**, URL `http://127.0.0.1:9051/events`. Follow **Review
   estimate and budget**, save a USD 0 estimate with an assumption for each of
   the four components, then return to **Flows** and select **Activate flow**.
2. [Invite a separate preparer](docs/ACCESS.md#invite-people). Grant them
   **Builder** on **Approval flow: Support follow-up** without selecting any
   connections. In their browser profile, expand **Prepare a run**. Use event ID `ticket-1042` and input
   `{"customer":"Harbor Workshop","task":"Book a callback"}`. This manual
   preparation represents an event from your source; the authenticated webhook
   and agent commands below provide the automated source connection.
3. In the owner profile, open the pending run from **Runs**. Inspect the input
   and destination, then **Approve and deliver**. The run
   shows the decision and delivery attempt. Refresh the inbox to see one message.
   A second submission with the same event ID and body returns the existing run;
   changed input under that ID is refused.
4. In the inbox, select **Pause receiving**. Have the preparer submit
   `ticket-1043`, then approve as the owner.
   Crank shows failed delivery. Resume the inbox, then select **Replay once** in
   Crank. Refresh the inbox: the event appears once. No second replay is available.
   Have the preparer submit another event and **Reject** it as the owner to leave
   a decision without delivery.
5. Open **Move in**. Under **Move from n8n**, select **Download the
   documented-shape example**, paste it into **Workflow export JSON**, and
   select **Upload and plan**. Review the mapping and choose **Approve this
   plan**. **Import history** records the result. **Undo unused import** is
   available until the draft is edited, activated or used. Other incumbent
   exports have their own sections on the same page. See
   [the supported formats](docs/IMPORTING.md).
6. Open **Data** to download an archive. Restore only into an empty installation.
   To erase a run, pause its flow, open the completed run, and select **Erase run
   and its data**. The receiving app retains its existing effect.

## Connect a source or agent

See the [MCP tool and scope reference](docs/agents.md) for agent access.

Company agents use the shared `/mcp` door under signed policy; its current
[CORE surface and limits](docs/AGENT-DOOR.md) cover inert drafts and redacted
metadata. The following credentials keep their native source/preparation purposes.

In **Access**, create a flow-scoped **Trigger** credential for your sending app,
or an **Agent** credential for preparation. Save the one-time value in a regular,
mode-0600 file outside source control. Agents cannot activate flows, approve,
reject, replay, manage credentials, import, export or erase. Invite people on the same page and assign [scoped product access](docs/ACCESS.md).

```sh
export CRANK_ORIGIN=http://127.0.0.1:8787 # use the actual RER_READY origin
export CRANK_TOKEN_FILE=/private/path/crank.token
node scripts/crank.mjs state
node scripts/crank.mjs prepare-flow flow.json
node scripts/crank.mjs prepare-run FLOW_ID event.json
node scripts/crank.mjs trigger FLOW_ID event.json
```

Use an agent token for `state` and preparation; a trigger token can only use
`trigger` for its one flow. `event.json` is
`{"event_id":"ticket-1044","input":{"customer":"Harbor Workshop"}}`.
`flow.json` has `name`, `source_app`, `destination_app`, and `target_url`.
The person then opens **Runs** to approve. [API contract](docs/API.md).

Tokens created with local dev identity also require the local dev gate. Save
the `rer-dev` fragment value from your private RER_OPEN link in another 0600
file and set `CRANK_DEV_KEY_FILE` to that file. Alternatively stop dev, start
`rer dev --login`, sign in through the outbox and mint a native credential.
Credentials are stored as hashes, revoked immediately, and excluded from archives.

## Export and restore

See [Backup, restore and erasure](docs/BACKUP-RESTORE.md) for exporting a
private archive, recording the source revision, restoring to an empty checkout
and retaining the latest erasure journal. Restored workflows require review
before activation. Crank never dispatches on restore.

For an adapted installation, see [Adapt Crank for your business](docs/ADAPTING.md)
and [Upgrade an adapted Crank checkout](docs/UPGRADING.md) to rehearse a
release merge and verify your data and team grants before resuming work.

## Deploy to your Cloudflare account

`rer deploy` builds and applies D1 migrations; it never runs tests. Keep the
project `automation/crank`, Worker `automation-crank`, package and D1 IDs intact.
No domain purchase is needed: the app can use its workers.dev address.

1. In `deploy.json`, set `vars.MAIL_FROM` to your verified Resend sender and
   add `vars.CRANK_TARGET_ORIGIN` with your receiver's exact HTTPS origin.
   The receiver must implement the contract below. If it requires a bearer
   secret, add `{"binding":"CRANK_TARGET_TOKEN","environment":"CRANK_TARGET_TOKEN"}`
   to `secrets`; supply it through the same-named environment variable.
2. Supply `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `OWNER_EMAIL`,
   `SESSION_SECRET`, `SETUP_TOKEN`, and `MAIL_API_KEY` through your private
   deployment environment. Never commit or paste their values. Use a Cloudflare
   account where you may create Workers and D1; project work here is restricted
   to the RunEditRun account. Use independently generated strong session/setup secrets.
3. Commit deployment configuration changes, then run:

   ```sh
   rer deploy --dry-run
   rer deploy
   ```

   Dry run validates and builds without provider calls. Real deploy reports the
   hosted address after health checks. Open it, sign in with the configured
   owner email, and complete setup. Your verified mail provider must deliver
   that link. Deployment credentials and a verified sender are owner-supplied.

Crank sends JSON to the declared destination origin only, without following
redirects. It sends `Idempotency-Key: <run-id>`. The receiver must atomically
retain that key and body digest with its effect, refuse different bytes under
the same key, and return JSON `{"id":"destination-id","idempotencyKey":"<run-id>"}`
on first delivery and duplicates. A timeout is uncertain, not proof of no effect.
Exactly-once effects depend on this receiver contract; arbitrary webhook APIs
are not compatible. Crank does not store third-party credentials or execute
arbitrary n8n code. Destination credentials live only in deployment bindings.

## Development

Stop dev before `rer verify`. It builds the Worker and site, typechecks, runs the
shared checks and executes the shards in `verification.json`. For a short
change-specific check, run the matching Node test, for example
`npm exec --yes --package=node@22.20.0 -- node --test tests/app.test.mjs`
for the workspace. See
[source verification](docs/SOURCES.md#verify-and-lock-source) for the browser install and verification commands.
There are no tests during build or deploy. See [ACCEPTANCE.md](ACCEPTANCE.md),
[source attribution](docs/SOURCES.md), and [the command contract](SEED-COMMAND-CONTRACT.md).
Owner guides are published on the run site at `/docs` and kept in [docs/](docs/GETTING-STARTED.md). Build the static homepage, `/run` and guides with `rer build --site`.

This is a public seed candidate; release review and a release tag are separate work.
