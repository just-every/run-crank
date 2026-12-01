# Fernleaf Field Services · Portland dispatch

Fernleaf’s 40 people maintain grounds across Portland. Eastbank handles courtyard contracts, West Hills covers hillside properties, and North Loop maintains rain gardens. Dispatch assigns a crew to each work order. The field supervisor checks capacity before releasing visits of four hours or longer. A released visit appears on the crew board in Crank. Crew leads arrange the work from that board.

## Open the local installation

For a new installation, start in the seed checkout containing this example. Create a separate company checkout and apply the edition settings once.

```sh
git worktree add -b fernleaf-local ../fernleaf-local HEAD
cd ../fernleaf-local
git apply --check examples/fernleaf-field-services/workspace.patch
git apply examples/fernleaf-field-services/workspace.patch
rer dev
```

On this Cloud handoff the company checkout is already at `/workspace/fernleaf-local`. To reopen, run `rer dev` there and use its private sign-in link. Confirm the owner on **Finish setup** at first sign-in. Check the company name, forest-green action button and Portland dispatch footer. Use `rer dev --stop` to close. A worker without a process reaper needs the [foreground launch instructions](../../RUN-LOCALLY.md#recover-a-first-launch).

## Move in the dispatch desk

The two source files are synthetic exports of Fernleaf’s old dispatch desk. One describes its n8n workflow. The other lists its three open tickets. Keep real exports private.

1. As owner, open **Move in → Move from n8n**. Paste [n8n-dispatch.json](n8n-dispatch.json) into **Workflow export JSON**. Choose **Upload and plan**. Expect one new workflow with a manual trigger and **Record visit ticket**. Review the mapping, select **Approve this plan**, then check **Import history**.
2. Under **Flows**, open the resulting **Crew visit dispatch**. Expand **Edit draft graph**. Replace the JSON with [dispatch.graph.json](dispatch.graph.json) and select **Save draft graph**. This keeps the original ticket mapping and n8n provenance on the same workflow ID.
3. In **Test → Test on a sample**, expand **Preview without saving**, paste this into **Manual sample JSON**, and select **Run preview**. Use `{"input":{"work_order":"FL-4170","site":"Practice courtyard","minutes":239,"crew":"eastbank"}}`. At 239 minutes expect routine dispatch. At 240 and 241 expect supervisor review. Under **Before publishing**, review all four per-run estimates and save them. For this local exercise record USD 0 with the assumptions of local mapping, zero connector calls, zero model calls and zero external execution. Select **Publish**.

## Assign people and move the open tickets

Invite these people as **Member — sign-in only** in **Access**. Each signs in once before the owner grants their role on **Crew visit dispatch**. All three crews share this workflow scope. Leave connections empty. For local sign-in, run `rer dev --as EMAIL` in the company checkout and open the private link in a separate browser profile. [Access guide](../../docs/ACCESS.md)

| Person | Email | Product role |
| --- | --- | --- |
| Rosa Chen, dispatcher | dispatch@fernleaf.example.test | Operator |
| Andre Mills, field supervisor | field-supervisor@fernleaf.example.test | Approver |
| June Park, scheduling clerk | crew-board@fernleaf.example.test | Viewer |

Rosa is the sole operator transferring [open-work-orders.json](open-work-orders.json). Freeze entry in the old desk. In **Runs**, select **Crew visit dispatch** and search each work-order ID. For a missing ID, open **Run now**, select **Assigned crew**, and paste that row’s `work_order`, `site` and numeric `minutes` as a JSON object in **Additional input**. Select **Start run** once. Record its run ID against the old ticket. After an interrupted submission, search and compare the exact ticket and crew before retrying.

| Ticket | Crew | Minutes | Handoff check |
| --- | --- | ---: | --- |
| FL-4171 | eastbank | 180 | Released immediately |
| FL-4172 | west-hills | 240 | Andre approves the available slot in **Approvals**. The release step completes. |
| FL-4173 | north-loop | 300 | Andre rejects the unavailable slot. No crew release is recorded. |

Reconcile three distinct ticket IDs. Rosa can search a crew slug and see its **Assigned crew** column. June can track status. Ticket inputs and dispatch controls require a different grant.

## Close the shift

As owner, open **Data → Download archive**. Keep the private archive, its checksum, the edition source revision and the access roster together in the recovery inventory. The archive contains ticket inputs, decisions and the exact version defining their crew choices. In a new company checkout, commit the applied branding with its regenerated [source lock](../../VERIFY-WORKFLOW.md#maintain-the-adopted-files). Recreate grants after restoring to an empty installation, review the paused workflow and check these three tickets before resuming dispatch. [Backup and restore](../../docs/BACKUP-RESTORE.md)
