# Saltmarsh Outdoor Co.

Saltmarsh is an online outdoor gear retailer with a small warehouse in
Rockland, Maine. Its receiving team tags returned gear before putting it back
on the shelf. A warehouse lead reviews damaged returns and any item worth
$200 or more. This example records clearance in Crank without moving stock or
calling a provider.

## Apply the example

From a clean adaptation checkout, run:

```sh
git apply --check examples/saltmarsh/workspace.patch
git apply examples/saltmarsh/workspace.patch
rer dev
```

Keep the patch's changes in the company's source branch before taking a
backup. Stage the changes and regenerate `sources.lock.json` using
[Crank verification](../../VERIFY-WORKFLOW.md#maintain-the-adopted-files)
before committing. `src/branding.json` is the existing setup and sign-in branding
input. The signed-in shell, its main action color and the Flows introduction
needed source changes. The patch keeps those changes out of the generic seed.
Restart the app after applying the patch to a running checkout.

In **Flows**, open **Advanced graph import**. Name the workflow
**Warehouse return triage**, paste [returns.graph.json](returns.graph.json)
into **Workflow graph (JSON)**, and select **Create draft workflow**.
Open **Before publishing: per-run USD estimate**, then **Review four per-run
estimates for Warehouse return triage**. For this exercise, record USD 0 and
an assumption for each of orchestration, connectors, models and executors. The
example only filters, reviews and maps locally. Select **Save owner estimate**,
then **Publish**.

## Exercise returns and warehouse access

Open **Run now** on the published workflow. For damage, use this input:

```json
{"return_id":"RET-4027","return_category":"damaged-on-arrival","amount_usd":49}
```

Try `fit-exchange` at $89, then `warranty-inspection` at $200 with distinct
return IDs. The first finishes with `restock_cleared: true` in **Record restock
clearance**. Damage and the $200 boundary wait for approval. Unknown categories,
negative amounts and return IDs outside the `RET-4027` format cannot clear
restock.

To complete the review, invite a warehouse lead in a separate browser profile
and grant **Approver** on **Warehouse return triage** with no connections.
Start both exception runs as the owner. As the lead, open **Approvals** and
approve one run and reject the other. Check that only the approved run records
restock clearance.

**Return category** is a native run column backed by the input field
`return_category`. The workflow's run list displays it. On **Runs**, use
**Search runs** with `damaged-on-arrival`. Text search matches the stored
plaintext input value, and the portable archive retains the input and
the graph version that defined the column. This example uses synthetic,
unclassified input. [Encrypted payload search has different limits](../../docs/BACKUP-RESTORE.md#encrypted-customer-financial-and-health-data).

Create an unshared draft called **Wholesale credits**. Invite Mara Wells
(`mara.wells@example.test`) as **Member — sign-in only**. Have her
[sign in to accept the invitation](../../docs/ACCESS.md) in a separate browser
profile. Under **Team workflow access**, grant **Viewer** on Warehouse return
triage only. Leave connections unchecked and reload her browser.
Mara should see the waiting run's status. Its category and the other workflow
should be absent, and starting or approving a run should be unavailable.
An owner can compare these results with the same URLs in the owner session.

## Rehearse a release upgrade and recovery

[Rehearse the Git merge](../../docs/UPGRADING.md) and
[make a portable backup](../../docs/BACKUP-RESTORE.md) before upgrading.
Use another checkout so you can compare the source and receiving app. Record
one run ID, its published version, the category and the Viewer scope before
starting. After the in-place upgrade, compare those same IDs and Mara's scope.
After fresh restore, check for the paused workflow and the retained version,
completed run and searchable category. Re-invite Mara and recreate her
scoped grant if the receiving installation should provide access.

The comparison range for this example is tag `v0.1.1` to
`028d075d` (the 0.1.2 release-preparation commit). The upstream change touches
the deploy binding, release metadata and source lock. The example graph
and workspace source changes do not share those source paths. There are no
migration changes in this range. To repeat that comparison from the current
checkout, start a worktree with `git worktree add --detach ../saltmarsh-old v0.1.1`,
apply this example's patch in that worktree using its absolute path, and commit
the adaptation there before merging `028d075d`. Use the same workflow JSON
from this checkout to create the workflow on the old revision.

A separate Git-only rehearsal changed `MAIL_PROVIDER` on v0.1.1 and reproduced
a conflict in `deploy.json`. Taking the upstream file as the base and reapplying
the local provider choice retained the new `MAIL_RELAY_URL` declaration.
