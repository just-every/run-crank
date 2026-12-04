import { readFileSync, writeFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../agent-surface.json', import.meta.url), 'utf8'))
const { specialist, capabilities, documentation, tools } = manifest
const { requestsPerMinute, maxBodyBytes } = documentation.limits
const rows = [...tools].sort((a, b) => a.name.localeCompare(b.name)).map(tool =>
  `| \`${tool.name}\` | \`${tool.scope}\` | ${tool.job} | ${tool.classes.join(', ')} | ${tool.clauses.join(', ')} |`)

writeFileSync(new URL('../docs/agents.md', import.meta.url), [
  '<!-- Generated from agent-surface.json with node scripts/write-agent-docs.mjs. -->',
  '# Crank agent tools',
  '',
  specialist,
  '',
  'Send MCP requests to `/mcp` with the sponsoring person’s bearer credential. Use',
  '`tools/list` to discover what the credential can access under current policy.',
  `The installed reference at \`${documentation.path}\` shows schemas, protocol versions and error codes.`,
  'Credentials issued from a local dev session also require the [local dev gate](../README.md#connect-a-source-or-agent).',
  '',
  `Crank declares ${capabilities.join(', ')}.`,
  `Capacity is ${requestsPerMinute} requests per minute per agent and ${maxBodyBytes} bytes per request.`,
  '',
  'Preparation saves drafts or proposals for review. Use Crank’s signed-in controls to',
  'publish, authorize accounts or dispatch workflows. Reuse the idempotency key for a retry.',
  '',
  '| Tool | Scope | Job | Classes | Contract clauses |',
  '| --- | --- | --- | --- | --- |',
  ...rows,
  '',
].join('\n'))
