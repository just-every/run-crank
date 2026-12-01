# Adapt Crank to your business

Start in your fork or branch with [a local Crank install](../RUN-LOCALLY.md).
Run it once with the stock defaults so you can distinguish install problems
from changes to your edition. The [Saltmarsh Outdoor Co. example](../examples/saltmarsh-outdoor/README.md)
uses these same steps on a Maine warehouse returns workflow.

## Brand the installed workspace

Edit [`src/branding.json`](../src/branding.json) in your edition, then restart
`rer dev` or build again. `name` appears in the Lobby, sign-in and setup pages,
the app header, browser titles and footer. `primaryColor` is a six-digit hex
colour for primary actions. Set the optional `workspaceIntro` to the one-line
description workers see on **Flows** when they sign in.

For a new installation, `APP_NAME` and `PRIMARY_COLOR` in the private
[`rer setup --answers` file](../RUN-LOCALLY.md#install-for-a-real-owner) also set
the name and colour. Setup preserves the edition's `workspaceIntro`. The checked-in
theme provides the fonts and other palette values. Change the served mark in
`public/brand/` and the run site's presentation under `src/site/` if your fork
also needs its own artwork or public marketing site.

## Give a workflow a business field

Start from **Flows → Advanced graph import** and paste a native graph JSON
object containing `trigger`, `steps` and optional `settings`. This form creates
an inert draft. **Move in** handles supported external platform exports.
The [workflow API](API.md) describes the same graph and draft lifecycle.

For a manual trigger, enter your field as a key in **Run now → Run input (JSON
object)** after publishing. Steps refer to it as `trigger.input.<field>`.
To give the run list a column, add an entry to `settings.run_columns`:

```json
{ "label": "Return disposition", "value": "{{trigger.input.disposition}}" }
```

The workflow editor's run list displays the declared columns. The workspace
**Runs** list highlights the first nonnumeric and first numeric values when
present. A native owner can select the workflow in **Runs** and enter a field
value in **Search runs**. Text search matches the stored plaintext input,
including values that have no column mapping. Encrypted input retains its
existing search restrictions. The [installation archive](BACKUP-RESTORE.md)
carries both the input and its workflow version's mapping.

## Change how the workflow decides

Use a native `filter` to stop out-of-scope inputs, `paths` to select a branch,
and an `approval` step where people must decide. An exclusive path takes the
first matching branch or its fallback. Use a `map` step to check a decision
or prepare an output in local development. The workflow can be tested with
synthetic input before adding a connector.

An owner must review an explicit per-run estimate before publishing. Open
**Review four per-run estimates** on the workflow, enter the amounts and their
assumptions, and select **Save owner estimate**. A published manual workflow
exposes **Run now**. An approval requires a reviewer other than the person
who started the run. Keep that rule when adapting an existing workflow.
