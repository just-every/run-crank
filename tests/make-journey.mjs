import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { deliver, door, fakeEdge, hookUrl, runs, settled } from './kit.mjs';

function blueprint(origin) {
  const body = '{"event":"{{1.event}}","amount":{{1.amount}}}';
  const action = (id, route, filter) => ({
    id, module: 'http:MakeRequest', version: 4,
    parameters: { authenticationType: 'noAuth', tlsType: '', proxyKeychain: '' },
    ...(filter ? { filter } : {}),
    mapper: {
      url: origin + '/' + route, method: 'post', contentType: 'json', inputMethod: 'jsonString',
      jsonStringBodyContent: body, shareCookies: false, allowRedirects: true, stopOnHttpError: true,
      parseResponse: false, requestCompressedContent: true,
    },
    metadata: { designer: { x: 300, y: 100 } },
  });
  return {
    name: 'Synthetic Make order routing',
    flow: [
      { id: 1, module: 'gateway:CustomWebHook', version: 1, parameters: { hook: 123, maxResults: 1 }, mapper: {} },
      { id: 2, module: 'builtin:BasicRouter', version: 1, mapper: null, parameters: { else: 2 }, routes: [
        { flow: [action(3, 'priority', { name: 'Priority', conditions: [
          [{ a: '{{1.amount}}', o: 'number:greater', b: '100' }, { a: '{{1.region}}', o: 'text:equal', b: 'US' }],
          [{ a: '{{1.plan}}', o: 'text:equal:ci', b: 'priority' }],
        ] })] },
        { flow: [action(4, 'domestic', { name: 'Domestic', conditions: [[{ a: '{{1.region}}', o: 'text:equal', b: 'US' }]] })] },
        { flow: [{
          id: 5, module: 'http:ActionSendData', version: 3, parameters: { handleErrors: true },
          filter: { name: 'Other orders', conditions: [[{ a: '{{1.event}}', o: 'exist' }]] },
          mapper: {
            url: origin + '/other', method: 'post', bodyType: 'raw', contentType: 'application/json',
            data: body, authUser: '', authPass: '', headers: [], qs: [],
          },
        }] },
      ] },
    ],
    metadata: { version: 1, scenario: { roundtrips: 1, maxErrors: 3, autoCommit: true }, designer: { orphans: [] } },
  };
}

export async function makeJourney() {
  const origin = 'https://make-receiver.example';
  const receiver = fakeEdge();
  receiver.routes.set(new URL(origin).host, () => Response.json({ received: true }));
  const h = await harness(origin, { edge: receiver.edge });
  const form = async (path, fields, cookie = h.owner) => {
    const response = await h.mf.dispatchFetch(h.origin + path, {
      method: 'POST', redirect: 'manual', headers: {
        host: new URL(h.origin).host, origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded',
      }, body: new URLSearchParams(fields).toString(),
    });
    return { status: response.status, location: response.headers.get('location'), text: await response.text() };
  };
  const move = (action, fields) => form('/app/import/' + action, { importSource: 'make-router', ...fields });
  const makeDoor = (action, fields) => door(h, action, fields, h.owner, { 'X-Import-Source': 'make-router' });
  const hidden = (html, name) => {
    const field = html.match(new RegExp('name="' + name + '" value="([^"]+)"'));
    assert.ok(field, 'missing form field ' + name);
    return field[1];
  };
  const outbound = () => receiver.to(new URL(origin).host);
  try {
    await form('/setup', { confirm: 'yes' });
    const page = await h.send('/app/import', undefined, h.owner);
    assert.equal(page.status, 200);
    assert.match(page.text, /<option value="make-router">Make<\/option>/);

    const source = blueprint(origin);
    const unsupported = structuredClone(source);
    unsupported.flow[1].routes[0].flow.push({ id: 6, module: 'util:FunctionSleep', version: 1, mapper: { duration: '5' } });
    const refused = await move('preview', { source: JSON.stringify([source, unsupported]) });
    assert.equal(refused.status, 200, refused.text);
    assert.match(refused.text, /Manual conversions/);
    assert.match(refused.text, /util:FunctionSleep has no native mapping/);
    assert.doesNotMatch(refused.text, /Approve this plan/);
    const rejectedId = hidden(refused.text, 'planId');
    const rejected = await makeDoor('status', { planId: rejectedId });
    assert.equal(rejected.status, 200, rejected.text);
    assert.equal(rejected.value.job, null);
    assert.match(refused.text, /2 workflows in the upload: 1 new/);
    const blocked = await move('apply', { planId: rejectedId, reviewedFingerprint: rejected.value.fingerprint });
    assert.equal(blocked.status, 409, blocked.text);
    assert.match(blocked.text, /rejected_import_records/);
    const stillRejected = await makeDoor('status', { planId: rejectedId });
    assert.equal(stillRejected.value.job, null);
    assert.equal(stillRejected.value.approval, null);
    assert.deepEqual(await h.get('workflows'), []);
    assert.equal((await move('undo', { planId: rejectedId })).location, '/app/import');

    const errorRoute = structuredClone(source);
    errorRoute.flow[1].routes[0].flow[0].onerror = [{ id: 7, module: 'builtin:Ignore', version: 1 }];
    errorRoute.metadata.scenario.sequential = true;
    const errorReview = await move('preview', { source: JSON.stringify(errorRoute) });
    assert.equal(errorReview.status, 200, errorReview.text);
    assert.match(errorReview.text, /flow\[0\]\.onerror .*Error routes need manual conversion: builtin:Ignore/);
    assert.match(errorReview.text, /Nondefault scenario settings: sequential/);
    assert.doesNotMatch(errorReview.text, /Approve this plan/);
    assert.equal((await move('undo', { planId: hidden(errorReview.text, 'planId') })).location, '/app/import');

    const authenticated = structuredClone(source);
    const privateValue = crypto.randomUUID();
    authenticated.flow[1].routes[2].flow[0].mapper.authPass = privateValue;
    authenticated.flow[1].routes[2].flow[0].module = 'http:ActionSendDataBasicAuth';
    const credentialReview = await move('preview', { source: JSON.stringify(authenticated) });
    assert.equal(credentialReview.status, 200);
    assert.match(credentialReview.text, /Remove authentication material/);
    assert.match(credentialReview.text, /http:ActionSendDataBasicAuth has no native mapping/);
    assert.doesNotMatch(credentialReview.text, /Approve this plan/);
    assert.equal(credentialReview.text.includes(privateValue), false);
    const credentialPlan = hidden(credentialReview.text, 'planId');
    const retainedChunks = await h.db.prepare(`SELECT COUNT(*) AS count FROM ik_door_chunks c
      JOIN ik_door_uploads u ON u.id=c.upload_id JOIN ik_door_plans p ON p.bundle_sha256=u.bundle_sha256
      WHERE p.id=? AND u.namespace='make-router'`).bind(credentialPlan).first('count');
    assert.equal(retainedChunks, 0, 'the original containing Basic Auth material was withheld');
    assert.equal((await move('undo', { planId: credentialPlan })).location, '/app/import');

    const review = await move('preview', { source: JSON.stringify(source) });
    assert.equal(review.status, 200, review.text);
    assert.match(review.text, /Approve this plan/);
    assert.match(review.text, /Supported fallback route Other orders/);
    assert.match(review.text, /Source differences/);
    assert.match(review.text, /\.metadata: Make editor and schema metadata stays in import provenance \(designer\)/);
    assert.match(review.text, /\.parseResponse: Crank parses the response according to its Content-Type/);
    assert.match(review.text, /\.allowRedirects: Crank stops on redirects/);
    assert.deepEqual(await h.get('workflows'), []);
    assert.equal(outbound().length, 0);
    const fields = { planId: hidden(review.text, 'planId'), reviewedFingerprint: hidden(review.text, 'reviewedFingerprint') };
    assert.equal(hidden(review.text, 'importSource'), 'make-router');
    assert.equal((await door(h, 'status', { planId: fields.planId })).status, 404, 'Make plans have their own source namespace');
    assert.equal((await door(h, 'status', { planId: fields.planId }, '', { 'X-Import-Source': 'make-router' })).status, 401);
    const applied = await move('apply', fields);
    assert.equal(applied.status, 200, applied.text);
    assert.match(applied.text, /1 native drafts verified/);
    const [workflow] = await h.get('workflows');
    const base = 'workflows/' + workflow.id;
    const detail = await h.get(base);
    assert.equal(detail.name, source.name);
    assert.equal(detail.status, 'draft');
    assert.deepEqual(detail.hooks, []);
    assert.deepEqual(detail.versions, []);
    assert.deepEqual(await runs(h, workflow), []);
    const history = await h.send('/app/import', undefined, h.owner);
    assert.match(history.text, /name="importSource" value="make-router"/);

    const cases = [
      { body: { event: 'both', amount: 101, region: 'US', plan: 'standard' }, matched: ['route_1', 'route_2'], paths: ['/priority', '/domestic'] },
      { body: { event: 'second', amount: 100, region: 'US', plan: 'standard' }, matched: ['route_2'], paths: ['/domestic'] },
      { body: { event: 'or-group', amount: 200, region: 'us', plan: 'PRIORITY' }, matched: ['route_1'], paths: ['/priority'] },
      { body: { event: 'fallback', amount: 200, region: 'us', plan: 'standard' }, matched: ['fallback'], paths: ['/other'] },
    ];
    for (const { body, matched } of cases) {
      const preview = await h.post(base + '/preview', { sample: { body } });
      assert.deepEqual(preview.steps[0].matched, matched);
    }
    assert.equal(outbound().length, 0, 'review, import and sample preview never dispatch requests');

    await h.post(base + '/publish', {}, h.owner, 201);
    const hook = await hookUrl(h, workflow);
    for (const { body, matched, paths } of cases) {
      const count = outbound().length;
      const response = await deliver(h, hook, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-event-id': body.event },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, response.text);
      const run = await settled(h, (await runs(h, workflow))[0].id);
      assert.equal(run.status, 'succeeded', JSON.stringify(run));
      assert.deepEqual(run.steps.find(step => step.step_id === 'm2').output.matched, matched);
      assert.deepEqual(outbound().slice(count).map(request => [
        request.method, request.url.pathname, request.headers['content-type'], JSON.parse(request.body),
      ]), paths.map(path => ['POST', path, 'application/json', { event: body.event, amount: body.amount }]));
    }

    const count = outbound().length;
    const failedBody = await deliver(h, hook, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-event-id': 'invalid-json-body' },
      body: JSON.stringify({ event: 'unescaped "quote"', amount: 101, region: 'US', plan: 'standard' }),
    });
    assert.equal(failedBody.status, 200, failedBody.text);
    const failedRun = await settled(h, (await runs(h, workflow))[0].id);
    assert.equal(failedRun.status, 'failed');
    assert.match(JSON.stringify(failedRun.steps), /mapped Make HTTP body is not valid JSON/);
    assert.equal(outbound().length, count, 'a malformed JSON mapping sends no requests');

    const other = await harness('http://127.0.0.1:9051');
    try {
      const otherDoor = (action, body) => door(other, action, body, other.owner, { 'X-Import-Source': 'make-router' });
      assert.equal((await otherDoor('status', { planId: fields.planId })).status, 404);
      assert.deepEqual(await other.get('workflows'), []);
      const local = blueprint('http://127.0.0.1:9051');
      const bytes = Buffer.from(JSON.stringify(local));
      const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
      const upload = await otherDoor('uploads', { name: 'make-blueprint.json', bundleSha256: sha256, totalBytes: bytes.length,
        totalChunks: 1, index: 0, chunkSha256: sha256, base64: bytes.toString('base64') });
      assert.equal(upload.status, 200, upload.text);
      const localPlan = await otherDoor('plan', { uploadId: upload.value.uploadId });
      assert.equal(localPlan.status, 200, localPlan.text);
      assert.equal(localPlan.value.rejected.length, 1);
      assert.ok(localPlan.value.diagnostics.some(note => note.message.includes('Configure a public HTTPS import destination')));
    } finally {
      await other.close();
    }
  } finally {
    await h.close();
  }
}
