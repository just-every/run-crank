# Harbour & Vine

Harbour & Vine is a fictional Melbourne wine bar and bottle shop with 18 staff
across Fitzroy and Carlton. A lead at each venue enters inter-site bottle
transfers. The receiving venue is always the other site. Up to 11 bottles go straight
into run history. From 12 bottles, the owner checks the sending venue's stock
before staff move it. Staff move bottles and update the stock system after
review. This workflow sends no requests to that system.

## Try the edition

From a checkout containing this example, create an isolated local worktree.
The patch uses Crank's branding configuration for the installed Lobby and
updates the workspace header, tab title, footer wording and colours. The app
shell hardcodes some text and colours in this revision, so the patch changes
those source files in the example worktree.

```sh
git worktree add --detach ../crank-harbour-and-vine HEAD
cd ../crank-harbour-and-vine
git apply --check examples/harbour-and-vine/branding.patch
git apply examples/harbour-and-vine/branding.patch
rer dev
```

See [local launch recovery](../../RUN-LOCALLY.md#recover-a-first-launch) if
this checkout needs its pinned runtime or a container process reaper.

Open the private hand-off link in your browser, confirm the owner using the
checkbox and select **Finish setup**. Check the Lobby at `/` and the installed
workspace at `/app`. For an edition you keep,
create a local branch, commit the applied source with its regenerated
[source lock](../../VERIFY-WORKFLOW.md#maintain-the-adopted-files), and back
up its data and source revision together.

## Install and exercise the workflow

Use the signed-in [draft creation endpoint](../../docs/API.md#workflows) with
`stock-transfer.json` as the body. Open the returned workflow under **Flows**.
The owner reviews the draft, records an estimate with assumptions for
orchestration, connectors, models and executors, then publishes it. For a
local rehearsal, review which components have zero cost for this graph and
record that assumption.

In **Access**, invite the two leads as members. After they accept, open their
**Team workflow access**, choose **Operator — start selected workflows**, and
select **Stock transfer requests**. This graph uses no connections. Sign in as
a lead to submit the requests and as the owner to review them. Use separate
browser profiles for the two sessions. The run starter cannot approve their
own request.

1. As a lead, in **Run now**, choose **Fitzroy** under **Sending venue** and enter
   `{"wine":"House pinot noir","bottles":11}` in **Additional input**. The run
   succeeds and records `fitzroy`. Enter the wine name and a positive whole
   number for `bottles`. Invalid details stop at the first filter.
2. Choose **Carlton** and use `{"wine":"House pinot noir","bottles":12}`. The
   run waits in **Approvals**. The owner checks the venue, wine and quantity,
   then approves or rejects the request.
3. In **Runs**, filter to **Stock transfer requests** and search for
   `carlton`. The row shows the saved venue. As the owner, download the
   archive under **Data**. The run carries the venue slug, and the workflow version carries
   the option labels and rule. They travel together on restore.
4. For a version-change rehearsal, leave another 12-bottle run waiting. Change
   the branch threshold from 12 to 18 in the draft, preview a 12- and an
   18-bottle sample, and have the owner publish the revision. The waiting run
   is canceled by the old version's `cancel_on_new_version` policy. A new
   12-bottle run goes straight to history and an 18-bottle run waits.

For the API request bodies, branch preview and version review, see
[Adapt Crank](../../docs/ADAPTING.md). For a rehearsal with an empty target,
see [Backup, restore and upgrades](../../docs/BACKUP-RESTORE.md).
