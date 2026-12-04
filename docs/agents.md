<!-- Generated from agent-surface.json with node scripts/write-agent-docs.mjs. -->
# Crank agent tools

Automation operations lead

Send MCP requests to `/mcp` with the sponsoring person’s bearer credential. Use
`tools/list` to discover what the credential can access under current policy.
The installed reference at `/docs/agents` shows schemas, protocol versions and error codes.
Credentials issued from a local dev session also require the [local dev gate](../README.md#connect-a-source-or-agent).

Crank declares tools, policy, pause, audit, idempotency, resources, prompts, events.
Capacity is 600 requests per minute per agent and 1048576 bytes per request.

Preparation saves drafts or proposals for review. Use Crank’s signed-in controls to
publish, authorize accounts or dispatch workflows. Reuse the idempotency key for a retry.

| Tool | Scope | Job | Classes | Contract clauses |
| --- | --- | --- | --- | --- |
| `crank.agents.narrow` | `agents:narrow` | Manage my access | access | BASE-AGENT-005 |
| `crank.catalog.list` | `catalog:read` | Assess installed capabilities | standard | CONN-001 |
| `crank.connections.list` | `connections:read` | Inspect account bindings | standard | CONN-002 |
| `crank.coverage.report` | `catalog:read` | Assess installed capabilities | standard | CONN-001, CONN-011 |
| `crank.custom.propose` | `workflows:prepare` | Prepare inert work | standard | CONN-011, CONN-020 |
| `crank.events.list` | `events:read` | Follow workflow changes | standard | BASE-AGENT-010 |
| `crank.runs.get` | `runs:read` | Inspect run history | standard | EXEC-005 |
| `crank.runs.list` | `runs:read` | Inspect run history | standard | EXEC-005 |
| `crank.workflows.create` | `workflows:prepare` | Prepare inert work | standard | WORK-001, WORK-002, WORK-003, WORK-004, WORK-013 |
| `crank.workflows.duplicate` | `workflows:prepare` | Prepare inert work | standard | WORK-001 |
| `crank.workflows.get` | `workflows:read` | Inspect workflows | standard | WORK-001, WORK-008 |
| `crank.workflows.list` | `workflows:read` | Inspect workflows | standard | WORK-001 |
| `crank.workflows.update` | `workflows:prepare` | Prepare inert work | standard | WORK-001, WORK-002, WORK-003, WORK-004, WORK-008, WORK-013, EXEC-003 |
| `crank.workflows.validate` | `workflows:prepare` | Prepare inert work | standard | WORK-002, WORK-003, WORK-013 |
