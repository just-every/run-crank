const parents = { workflow: 'crank://workflows/', run: 'crank://runs/' }
const names = { workflow: 'Workflow', run: 'Workflow run' }
type RecordKind = keyof typeof parents

export const workflowTemplate = parents.workflow + '{id}'
export const runTemplate = parents.run + '{id}'

export function recordLink(kind: RecordKind, id: string) {
  return { uri: parents[kind] + encodeURIComponent(id), name: names[kind] }
}
