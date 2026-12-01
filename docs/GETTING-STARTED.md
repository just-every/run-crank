# Get started with Crank

Crank turns an event from one app into a run for a person to review. Only an
owner can select **Approve and deliver**. Creating a flow, receiving an event
or importing a workflow does not send anything to its destination.

## Open your workspace

To start from nothing, run:

```sh rer-start
curl -fsSL https://runeditrun.com/install.sh | sh -s -- dev just-every/run-crank
```

Git is required; rer brings Node and pnpm. Already have Node 22 or later? This does the same:

```sh rer-alternative
npx -y @runeditrun/rer dev just-every/run-crank
```

The line installs `rer` and gets Crank into a `run-crank` folder. To start it again later, run `rer dev` from that checkout. If `rer` is unavailable in a new terminal, add the installer's printed PATH entry.

The first start can take several minutes. Keep the terminal open, open the
private **RER_OPEN** link it prints, confirm the owner checkbox, and select **Finish setup**. Treat that
link as a sign-in credential. Local development messages stay in the local
outbox; they are not emailed externally. If the command times out, run it again
to resume. Stop Crank with `rer dev --stop`.

For the clone command, installing the runner or setting up your own owner email,
see [Run it in the README](../README.md#run-it).

## Deliver your first event

The included **Operations inbox** is a separate receiving app. In a second
terminal, from the same checkout, start it with:

```sh
npm exec --yes --package=node@22.20.0 -- node examples/inbox/server.mjs
```

Open `http://127.0.0.1:9051`. Messages are stored locally in
`.rer/inbox/inbox.sqlite`. Keep its terminal open too; stop the inbox with Ctrl-C.

1. Open **Flows** at `/app`. Under **Create a flow**, enter **Support follow-up**
   for **Flow name**, **Support desk** for **Source app**, **Operations inbox**
   for **Destination app**, and `http://127.0.0.1:9051/events` for
   **Destination URL**. Select **Create draft flow**.
2. Follow **Review estimate and budget** on the flow and expand the four
   per-run estimates. For this local exercise, save `0` USD with the
   assumption `Local exercise with no metered services` for each component.
   Return to **Flows** and select **Activate flow** as owner.
3. Open the private link from `rer dev --as admin` in a separate browser profile.
   Expand **Prepare a run**, enter `ticket-1042` as the **Event ID**, and use
   this **Event input (JSON object)**:

   ```json
   {"customer":"Harbor Workshop","task":"Book a callback"}
   ```

4. Select **Prepare for approval**. In the owner's profile, open the run from
   **Runs** and check the source, destination URL and **Exact input sent on
   approval**. The owner must be different from the person who prepared the run.
5. Select **Approve and deliver**, then inspect **Approval history** and
   **Delivery attempts**. Refresh the Operations inbox to see the message.

Manual preparation lets you try the approval step before connecting a source.
A source app uses a flow-specific trigger credential to submit events; it cannot
approve delivery. An agent can prepare flows and runs for you to inspect.

## Put Crank online

For your own Cloudflare account, edit `deploy.json` before deployment. Set
`vars.MAIL_PROVIDER` to your provider and replace `vars.MAIL_FROM` with a real
sender on that provider's verified domain, then commit `deploy.json`. Exporting
`MAIL_FROM` in your shell does not replace the fixed sender in that file.
Resend and SendGrid need a private `MAIL_API_KEY`; Cloudflare also needs its
account ID. RER mail needs the installation relay URL and private credential
assigned by Managed hosting. Never commit private values.

Required private deployment inputs are `CLOUDFLARE_API_TOKEN`, `OWNER_EMAIL`,
`SESSION_SECRET`, `INSTALLATION_KEY`, `SETUP_TOKEN` and `MAIL_API_KEY`.
`CLOUDFLARE_ACCOUNT_ID` selects your account. Keep private values outside Git;
files named `.env` and their variants are ignored. Follow the deployment section
of [Operations](../OPERATIONS.md#deployment), run `rer deploy --dry-run` to check
your configuration locally, then use `rer deploy` only when you intend to deploy.
A successful local check does not establish hosted operation or mail delivery.

## What to do next

- [Flows and runs](FLOWS-AND-RUNS.md): pause a flow, reject a run and use one manual replay.
- [Access](ACCESS.md): invite people or connect a source or agent.
- [Move in from n8n](IMPORTING.md): review a supported workflow before importing it.
- [Backup, restore and erasure](BACKUP-RESTORE.md): keep your data and preserve deletion records.

Your own receiving app must implement Crank's
[destination contract](FLOWS-AND-RUNS.md#connect-your-own-destination) before you use
it for deliveries.
