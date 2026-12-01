/** Older Any field saves retained an invalid token in the immutable draft.
 * Decode that one omitted trigger property without rewriting the saved bytes. */
export function parseDraftGraph(json) {
  try { return JSON.parse(json); }
  catch (error) {
    const omitted = /,"watched_fields":undefined(?=[,}])/;
    if (!omitted.test(json)) throw error;
    const marker = crypto.randomUUID();
    const graph = JSON.parse(json.replace(omitted, `,"watched_fields":"${marker}"`));
    const trigger = graph?.trigger;
    if (trigger?.type !== 'app_poll' || trigger.any_field !== true || trigger.watched_fields !== marker) throw error;
    delete trigger.watched_fields;
    return graph;
  }
}
