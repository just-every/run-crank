import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { fakeEdge, jsonResponse, runs, stepOf } from './kit.mjs';
import { archive, inventory } from './restore-journey.mjs';

const target = 'http://127.0.0.1:9';
const urls = ['https://feeds.example/news.rss', 'https://feeds.example/news.atom', 'https://feeds.example/news.json'];
const productionTables = new Set(['crank_workflows', 'crank_workflow_versions', 'crank_polls', 'crank_poll_log', 'crank_seen_items', 'crank_trigger_events', 'crank_wf_runs', 'crank_usage_spend', 'crank_notices', 'crank_holds']);
const productionState = text => inventory(text).filter(line => productionTables.has(JSON.parse(line).table));
const retainedSamples = text => inventory(text).filter(line => JSON.parse(line).table === 'crank_workflow_samples');

export async function feedSampleJourney() {
  const edge = fakeEdge();
  const jsonItems = [{ id: 'baseline-json', title: 'Baseline JSON', date_published: '2026-10-16T09:00:00Z' }];
  edge.routes.set('feeds.example', ({ url, method }) => {
    assert.equal(method, 'GET');
    if (url.pathname.endsWith('.rss')) return new Response(
      '<rss version="2.0"><channel><title>News RSS</title><item><guid>baseline-rss</guid><title>Baseline RSS</title><pubDate>Fri, 16 Oct 2026 08:00:00 GMT</pubDate></item></channel></rss>',
      { headers: { 'content-type': 'application/rss+xml' } });
    if (url.pathname.endsWith('.atom')) return new Response(
      '<feed xmlns="http://www.w3.org/2005/Atom"><title>News Atom</title><entry><id>baseline-atom</id><title>Baseline Atom</title><updated>2026-10-16T10:00:00Z</updated></entry></feed>',
      { headers: { 'content-type': 'application/atom+xml' } });
    return jsonResponse({ version: 'https://jsonfeed.org/version/1.1', title: 'News JSON', items: jsonItems }, 200, { 'content-type': 'application/feed+json' });
  });
  const h = await harness(target, { edge: edge.edge });
  try {
    const graph = {
      trigger: { type: 'feed', urls, interval_minutes: 1 },
      steps: [{ id: 'article', type: 'map', input: { title: '{{trigger.title}}', source: '{{trigger.feed.title}}', content: '{{trigger.content}}' } }],
    };
    const draft = await h.post('workflows', { name: 'News feed sample', graph }, h.owner, 201);
    const base = 'workflows/' + draft.id, refresh = base + '/samples/refresh-feed';
    const page = '/app/' + base + '?step=trigger&tab=test';
    const pageForm = (path, fields) => h.mf.dispatchFetch(h.origin + path, {
      method: 'POST', redirect: 'manual',
      headers: { host: new URL(h.origin).host, origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    assert.equal((await pageForm('/setup', { confirm: 'yes' })).headers.get('location'), '/app');
    const draftState = productionState(await archive(h));
    await h.post(refresh, {}, '', 401);
    assert.equal(edge.requests.length, 0);
    const { samples: initial } = await h.post(refresh);
    assert.deepEqual(initial.map(s => [s.source, s.source_id, s.source_time, s.payload.feed.url, s.payload.feed.format]), [
      ['feed', 'baseline-atom', '2026-10-16T10:00:00.000Z', urls[1], 'atom'],
      ['feed', 'baseline-json', '2026-10-16T09:00:00.000Z', urls[2], 'json_feed'],
      ['feed', 'baseline-rss', '2026-10-16T08:00:00.000Z', urls[0], 'rss'],
    ]);
    assert.ok(initial.every(s => !s.selected));
    const screen = await h.send(page, undefined, h.owner);
    assert.equal(screen.status, 200);
    assert.match(screen.text, /Refresh feed items/);
    const refreshed = await pageForm('/app/action', { path: '/api/crank/' + refresh, return_to: page });
    assert.equal(refreshed.status, 200);
    const html = await refreshed.text();
    assert.match(html, /Baseline Atom<\/strong>\s*<p[^>]*>feed item baseline-atom from https:\/\/feeds\.example\/news\.atom · <time datetime="2026-10-16T10:00:00.000Z"/);
    assert.match(html, /Use this sample/);
    assert.equal((await h.get(base + '/samples')).samples.length, initial.length, 'refreshing the same content does not duplicate samples');
    assert.deepEqual(productionState(await archive(h)), draftState, 'draft refresh does not publish, seed or admit work');

    await h.post(base + '/publish', {}, h.owner, 201);
    const due = async () => Date.parse((await h.get(base + '/trigger')).poll.next_due_at);
    await h.tick(await due());
    const seededTrigger = await h.get(base + '/trigger');
    assert.equal(seededTrigger.poll.seeded, 1);
    assert.deepEqual(await runs(h, draft), []);

    jsonItems.push({ id: 'new-issue', title: 'A new issue', content_text: 'Full issue text', date_published: '2026-10-16T11:00:00Z' });
    const seededState = productionState(await archive(h));
    const { samples } = await h.post(refresh);
    const sample = samples[0];
    assert.equal(sample.source_id, 'new-issue');
    assert.equal(sample.selected, false);
    const selection = await pageForm('/app/action', { path: '/api/crank/' + base + '/samples/select', sample_id: sample.id, return_to: page });
    assert.equal(selection.status, 303);
    assert.equal(selection.headers.get('location'), page);
    assert.equal((await h.get(base + '/samples')).samples.find(s => s.selected).id, sample.id);
    const preview = await h.post(base + '/preview');
    const expected = { title: 'A new issue', source: 'News JSON', content: 'Full issue text' };
    assert.deepEqual(preview.steps[0].output, expected);
    assert.equal(preview.source.source_id, 'new-issue');
    assert.equal(preview.steps[0].source.label, 'feed item new-issue from ' + urls[2]);
    const previewScreen = await pageForm('/app/' + base + '/preview', { step: 'trigger', sample_id: sample.id });
    assert.equal(previewScreen.status, 200);
    assert.match(await previewScreen.text(), /Full issue text/);
    assert.equal((await h.post(refresh)).samples[0].selected, true, 'refresh preserves the selection');
    await h.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100)
      INSERT INTO crank_workflow_samples(id,workflow_id,step_path,source,payload_json,created_by,created_at)
      SELECT 'newer-fixture-' || n,?,'trigger','manual','{}','fixture','2099-01-01T00:00:00.000Z' FROM seq`).bind(draft.id).run();
    assert.equal((await h.get(base + '/samples')).samples.find(item => item.selected)?.id, sample.id,
      'a selected feed sample stays available in the editor after the retained list fills');
    await h.post(base + '/samples/delete', { sample_id: initial[0].id });
    const refreshedItems = (await h.post(refresh)).samples;
    assert.notEqual(refreshedItems.find(item => item.source_id === initial[0].source_id).id, initial[0].id,
      'an intentional new fetch uses a fresh record ID after erasure');
    const exported = await archive(h);
    assert.deepEqual(productionState(exported), seededState, 'refresh, selection and preview leave all production state untouched');
    const afterTesting = await h.get(base + '/trigger');
    assert.deepEqual(afterTesting.poll, seededTrigger.poll);
    assert.deepEqual(afterTesting.poll_log, seededTrigger.poll_log);

    await h.tick(await due());
    const [run] = await runs(h, draft);
    assert.equal(run.source_time, sample.source_time);
    const executed = await h.get('workflow-runs/' + run.id);
    assert.equal(executed.mode, 'production');
    assert.deepEqual(executed.trigger, sample.payload);
    assert.deepEqual(stepOf(executed, 'article').output, expected);
    await h.tick(await due());
    assert.equal((await runs(h, draft)).length, 1, 'a later poll deduplicates the sampled item normally');

    const receiving = await harness(target, { edge: edge.edge });
    try {
      await receiving.post('data/restore', { archive: exported, confirm: 'RESTORE' });
      assert.deepEqual(retainedSamples(await archive(receiving)), retainedSamples(exported));
      assert.ok((await receiving.get(base + '/samples')).samples.every(s => !s.selected));
      await receiving.post(refresh, {}, receiving.owner, 409);
      await receiving.post(base + '/samples/select', { sample_id: sample.id }, receiving.owner, 409);
    } finally { await receiving.close(); }

    const sensitive = await h.post('workflows', { name: 'Customer feed sample', graph }, h.owner, 201);
    await h.post('data/classes', { workflow_id: sensitive.id, data_class: 'customer' });
    const privateId = 'customer-id@example.test';
    jsonItems.push({ id: privateId, title: 'Customer preview', date_published: '2026-10-16T12:00:00Z' });
    const sensitiveRefresh = await h.post('workflows/' + sensitive.id + '/samples/refresh-feed');
    assert.equal(sensitiveRefresh.samples[0].source_id, privateId, 'authorized previews still name the source item');
    assert.ok(!(await archive(h)).includes(privateId), 'a sealed sample does not expose the provider ID in archive metadata');
  } finally { await h.close(); }
}

export async function feedSampleUpgradeJourney() {
  const legacy = await harness(target, { beforeMigration: '0103_feed_samples.sql' });
  try {
    const draft = await legacy.post('workflows', {
      name: 'Existing retained sample',
      graph: { trigger: { type: 'manual' }, steps: [{ id: 'read', type: 'map', input: { title: '{{trigger.title}}' } }] },
    }, legacy.owner, 201);
    const base = 'workflows/' + draft.id;
    await legacy.post(base + '/samples', { sample: { title: 'Retained before the upgrade' } }, legacy.owner, 201);
    const exported = await archive(legacy);
    const receiving = await harness(target);
    try {
      const restored = await receiving.post('data/restore', { archive: exported, confirm: 'RESTORE' });
      assert.equal(restored.phase, 'complete');
      assert.deepEqual(retainedSamples(await archive(receiving)), retainedSamples(exported));
      const { samples } = await receiving.get(base + '/samples');
      assert.equal(samples[0].selected, false);
    } finally { await receiving.close(); }
  } finally { await legacy.close(); }
}
