# Saltmarsh Outdoor Co.

Saltmarsh is a fictional online retailer selling packs, rainwear and camping
gear. Its small Biddeford, Maine warehouse triages returns after a physical
inspection. Resalable gear can go straight to restock. Repair and quarantine
require a warehouse lead's decision. This example records the disposition in
Crank's run history and uses synthetic return IDs.

1. Work in a local development checkout. If Crank is running, stop it with
   `rer dev --stop`. Copy the example branding over the seed branding and
   start Crank from the repository root:

   ```sh
   cp examples/saltmarsh-outdoor/branding.json src/branding.json
   rer dev
   ```

   The Lobby and installed workspace use Saltmarsh's name and evergreen accent.
   Open the private **RER_OPEN** link and finish setup if prompted. **Flows**
   describes the warehouse's work. The branding file is edition source, so keep
   your own choices there when adapting your fork.
2. Open **Flows → Advanced graph import**. Enter **Warehouse return triage**
   as the workflow name and paste the contents of
   [`returns-triage.json`](returns-triage.json) into **Workflow graph (JSON)**.
   Select **Create draft workflow**.
3. Open **Review four per-run estimates for Warehouse return triage**. For
   this loopback-only exercise, enter `0` for each component and use
   `Local exercise with no metered services` as each assumption. Select
   **Save owner estimate**, then **Publish**.
4. Use **Run now** and **Start run** for each of these inputs:

   | Run input (JSON object) | Expected status |
   | --- | --- |
   | `{"return_id":"RET-1042","disposition":"restock"}` | Success |
   | `{"return_id":"RET-1043","disposition":"quarantine"}` | Waiting for approval |
   | `{"return_id":"RET-1044","disposition":"repair"}` | Waiting for approval |
   | `{"return_id":"RET-1045","disposition":"scrap"}` | Stopped by filter |

   The map steps record the decision inside the run. With two signed-in
   people, have one start the run and a different authorized reviewer check its
   proposal in **Approvals**. The [team access guide](../../docs/TEAM-ACCESS.md)
   explains scoped starter and reviewer roles.
5. Open **Runs**, select **Warehouse return triage** and search for
   `quarantine`. The matching row shows that value under **Return
   disposition**. Clear the search to see the other dispositions.
6. As owner, open **Data → Download archive**. The private `.rer` archive
   includes the run's `trigger_json` with `input.disposition` and the workflow
   version's `graph_json` with the column mapping. It also includes workflow
   and approval history. See [Backup and restore](../../docs/BACKUP-RESTORE.md)
   for inspecting or restoring an archive safely.

This example uses Crank's branding file, native graph, run search and archive.
See [Adapt Crank](../../docs/ADAPTING.md) for the reusable instructions.
