# Adapt Crank for your business

Start in a checkout of the seed and keep your edition on a local branch. Store
reusable workflow request bodies and edition source in Git. Run `rer dev` from
the existing checkout. See [local launch recovery](../RUN-LOCALLY.md#recover-a-first-launch)
for pinned runtime downloads and container process cleanup. Use synthetic
samples when testing. Keep live event payloads, credentials and `.rer` archives
in private storage.

The [Fernleaf runbook](../examples/fernleaf-field-services/RUNBOOK.md) follows
one imported dispatch workflow from incumbent export through a staffed crew board.
The [Harbour & Vine edition](../examples/harbour-and-vine/README.md) uses these
steps for a two-site wine bar's stock transfers.

## Brand the installed workspace

Set the name and primary colour in `src/branding.json` before first setup.
Set the matching literal `--rer-accent` and its contrasting `--rer-accent-text`
in `public/rer-theme.css`. Sign-in and the workspace use that theme. The header,
browser title and footer use the saved name. Edit the plain text in
`src/workspace.json` for the Lobby purpose, tagline, Flows introduction and
footer. The purpose accepts the existing `{deployment}` placeholder.
Restart dev after changing edition files. Store the changes in your edition
branch and regenerate its source lock. Each example patch selects one edition.

## Update a workflow you moved in

In **Flows**, open the imported workflow, expand **Edit draft graph**, and
copy the current JSON before editing. Keep its mapped steps and import
metadata in `settings`. Paste the revised graph and select **Save draft
graph**. This updates the same draft ID. The editor checks the displayed
draft digest. If another editor saved first, reload and review their changes
before reapplying yours. Preview the rule before estimating and publishing.
**Advanced graph import** on the Flows list creates a separate workflow.

## Add a category to manual runs

In a native graph's manual trigger, declare `input_choices` as an object
keyed by field name. Each field has a `label` and `options` with stable
`value` slugs and display `label`s. **Run now** renders each field as a required
dropdown. The dropdown selection takes precedence if the same key is entered
in **Additional input**. An API caller supplies the slug in its `input`
object. Missing or unknown choices are refused before a run is recorded.
The form and API both use the published version, so editing a draft has no
effect on someone's current form. If a new version is published while the form
is open, reopen **Run now** and review the new fields before submitting.
Held requests must satisfy the choices in the version that will run them.
If a choice was removed, the owner can release compatible requests separately,
discard the incompatible ones and ask staff to submit new requests.

Add a `settings.run_columns` entry to display the saved value. For the example
the entry is `{"label":"Sending venue","value":"{{trigger.input.venue}}"}`.
Use a stable field name and slug in rules and mappings. Changing a label
keeps the stored slug. Use a new slug when the business meaning changes.

In **Runs**, select one workflow to see its populated named columns. The
all-workflow view shows one text value and one numeric value per run.
Search for the stored slug, or use
`GET /api/crank/workflow-runs?workflow=ID&q=carlton`. Search matches text in
the readable trigger payload and other run metadata. A column can display
mapped text or a label that does not occur in that payload. Search does not
index those rendered cells. It also cannot match encrypted or expired payloads.
For encrypted workflows, use an appropriate non-sensitive business key or
the declared identifier search on **Data**.

A `.rer` archive carries the underlying retained trigger input and the exact
graph version that declared the category and column. Keep the editable
template in Git as well. Restoration does not redefine an existing run against
today's template. Check both the version and a known run in the receiving app.

## Preview and revise a rule

To create the [example workflow](../examples/harbour-and-vine/stock-transfer.json),
send the file as the JSON body of `POST /api/crank/workflows` using your normal
signed-in or agent API access. In a signed-in browser on Crank, you can use this
in the developer console. Replace `WORKFLOW` with the JSON object from the file.

```js
const workflowResponse = await fetch('/api/crank/workflows', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(WORKFLOW),
});
const workflow = await workflowResponse.json();
if (!workflowResponse.ok) throw new Error(workflow.error);
location.assign('/app/workflows/' + encodeURIComponent(workflow.id));
```

The result is an inert draft. The native graph uses **Paths** with an exclusive
first-match branch and a fallback. An approval step waits for a person. For
version changes, use the following review sequence.

1. Read `GET /api/crank/workflows/ID` for its current `draft_digest`. Submit
   `{graph, draft_digest}` to `POST /api/crank/workflows/ID/draft`, or edit
   the branch rule in the workflow editor. A stale digest returns 409.
2. Check the graph with `POST /api/crank/workflows/ID/validate` and body `{}`.
   Preview below, at and above the boundary with **Test** in the editor or
   `POST /api/crank/workflows/ID/preview`. A manual sample uses the trigger
   envelope, such as
   `{"sample":{"input":{"venue":"carlton","wine":"House pinot noir","bottles":12}}}`.
   Inspect `steps[].matched` on the **Paths** step and the rule trace.
   Preview reaches the approval step without opening an actual approval
   or creating a run.
3. If a version is live, read
   `GET /api/crank/workflows/ID/compare?from=published&to=draft` to review
   the exact graph changes. Draft saves and previews leave the live version
   unchanged. Before publishing, the owner saves an estimate for the
   revised graph, including all four components and their assumptions.
   See [owner usage and budgets](API.md#owner-usage-and-budgets-ops-002).
4. Decide what the outgoing version should do with runs already waiting.
   `settings.waiting_runs` is frozen in each published graph. The default
   `continue` keeps the waiting run on its original graph.
   `cancel_on_new_version` cancels the outgoing version's waiting runs at
   publication. `cancel_on_pause` cancels them on pause. A new setting in the
   draft cannot retroactively change the outgoing version's policy.
   The owner publishes, then checks an already-waiting run and starts both a
   routine and a review case under the new version.

The [backup and upgrade guide](BACKUP-RESTORE.md#upgrade-a-customized-installation)
covers testing the edition source and workflow data together in an empty
installation.
