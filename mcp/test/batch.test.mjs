/**
 * Read batches, pick, trimming, the automation map in one call, raw logs.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyPick, maskBody, maskHeaderLine, maskUrl, trim } from '@albato/mcp-core/shape';

import { MAX_STEPS, createTools, summarizeErrors } from '../src/tools.mjs';
import { MANY_SPACES, ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

const tools = (opts = {}) => {
    const api = fakeApi({
        workspaces: ONE_SPACE,
        partners: { 23: 'Facebook', 10055: 'HubSpot' },
        triggerActions: { 23011: { name: 'Lead Ad', isAction: false, hasCredentialWizard: true }, 555: { name: 'Create contact', isAction: true } },
        ...opts,
    });
    return { api, ...createTools({ client: api.client }) };
};

test('get_steps: a batch in one request; a missing step gets an error, the rest are returned', async () => {
    const { api, handlers } = tools();
    const res = await handlers.get_steps({ ids: [101, 404, 102], pick: ['step', 'app'] });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data.steps.map((s) => s.id), [101, 404, 102]);
    assert.match(res.data.steps[1].error, /not found/);
    assert.deepEqual(res.data.steps[0], { id: 101, step: 'Lead Ad', app: 'Facebook' });
    assert.equal(api.seen.filter((r) => r.path === '/bundle/data').length, 1);

    const tooMany = await handlers.get_steps({ ids: Array.from({ length: MAX_STEPS + 1 }, (_, i) => i + 1) });
    assert.equal(tooMany.ok, false);
});

test('get_bundle_tree: the map, an unfinished wizard and readiness to run in one call', async () => {
    const { handlers } = tools();
    const res = await handlers.get_bundle_tree({ bundleId: 10 });

    assert.equal(res.ok, true);
    const [trigger, action] = res.data.branches[0].steps;
    assert.equal(trigger.kind, 'trigger');
    assert.deepEqual(trigger.wizard, { notPassed: ['1 "Pipeline"'] });
    assert.equal(action.wizard, undefined);
    assert.equal(res.data.checks.ready, true);
});

test('search_catalog: apps and built-in tools by one query, capabilities in a batch', async () => {
    const { handlers } = tools({ instruments: [{ id: 1030, partnerId: 1, label: 'Router' }, { id: 1012, partnerId: 1, label: 'Filter' }] });

    const res = await handlers.search_catalog({ query: 'rout' });
    assert.deepEqual(res.data.instruments, [{ id: 1030, label: 'Router' }]);

    const caps = await handlers.search_catalog({ appIds: [23] });
    assert.deepEqual(caps.data.capabilities[0].triggers.map((t) => t.name), ['Lead Ad']);

    const none = await handlers.search_catalog({});
    assert.equal(none.ok, false);
});

test('get_logs raw: secrets hidden, body trimmed; without the workspace flag, a clear refusal without a request', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const on = await handlers.get_logs({ spaceId: 70, eventStepId: 5, raw: true });
    const [entry] = on.data.requests;
    assert.equal(entry.request.url, 'https://x.test/a?api_key=***&q=1');
    assert.deepEqual(entry.request.headers, ['Authorization: ***', 'Accept: */*']);
    assert.equal(entry.request.body, '{"token":"***","name":"Ann"}');
    assert.match(entry.response.body, /truncated, 3000 chars/);

    const before = api.seen.length;
    const off = await handlers.get_logs({ spaceId: 80, eventStepId: 5, raw: true });
    assert.equal(off.data.raw, null);
    assert.match(off.data.note, /not enabled/);
    assert.equal(api.seen.slice(before).some((r) => r.path.endsWith('/raw-logs')), false);
});

test('summarizeErrors: identical errors with different numbers form one group', () => {
    const s = summarizeErrors([
        { id: 1, bundleId: 10, dateCreated: '2026-11-01', steps: [[{ bundleDataId: 5, error: 'Timeout after 30 s, id 123' }]] },
        { id: 2, bundleId: 10, dateCreated: '2026-11-02', steps: [[{ bundleDataId: 5, error: 'Timeout after 31 s, id 456' }]] },
        { id: 3, bundleId: 20, dateCreated: '2026-11-03', error: 'Bundle blocked' },
    ]);
    assert.equal(s.byError[0].count, 2);
    assert.equal(s.byError[0].exampleEventId, 2);
    assert.deepEqual(s.byError[0].steps, [5]);
    assert.deepEqual(s.byBundle.map((b) => [b.bundleId, b.errors]), [[10, 2], [20, 1]]);
});

test('core/shape: pick, trim with a note, masking', () => {
    assert.deepEqual(applyPick({ id: 1, a: { b: 2, c: 3 }, d: [{ id: 5, e: 1, f: 2 }] }, ['a.b', 'd.e']),
        { id: 1, a: { b: 2 }, d: [{ id: 5, e: 1 }] });
    assert.deepEqual(trim([1, 2, 3], { maxItems: 2 }), [1, 2, { '…': '1 more' }]);
    assert.equal(trim('abcdef', { maxString: 3 }), 'abc… [truncated, 6 chars]');
    assert.equal(maskHeaderLine('X-Api-Key: 123'), 'X-Api-Key: ***');
    assert.equal(maskUrl('https://a?access_token=1&x=2'), 'https://a?access_token=***&x=2');
    assert.equal(maskBody('client_secret=1&name=2'), 'client_secret=***&name=2');
});

test('get_logs raw: an empty response and expired logs come with an explanation, not a bare []', async () => {
    const make = (rawResponse) => fakeApi({
        workspaces: ONE_SPACE.map((w) => ({ ...w, hasAccessToRawBundleEventLogs: true })),
        extra: ({ path }) => {
            if (path.endsWith('/raw-logs')) return rawResponse();
            if (path === '/bundle/events/steps/7') return new Response(JSON.stringify({ success: true, data: { id: 7, bundleDataId: 102, token: 't_12', error: 'Field validation error', data: { variables: [{ n: 'Response status code', v: '422' }] } } }));
            return null;
        },
    });

    const empty = make(() => new Response(JSON.stringify({ success: true, data: [] })));
    const a = await createTools({ client: empty.client }).handlers.get_logs({ eventStepId: 7, raw: true });
    assert.deepEqual(a.data.requests, []);
    assert.match(a.data.note, /does NOT mean there was no request to the app/);
    assert.equal(a.data.step.data.values['Response status code'], '422');
    assert.equal(a.data.token, 't_12');

    const old = make(() => new Response(JSON.stringify({ success: false, errors: [{ field: 'eventDataResult', message: 'The maximum interval is 10 days' }] }), { status: 400 }));
    const b = await createTools({ client: old.client }).handlers.get_logs({ eventStepId: 7, raw: true });
    assert.equal(b.ok, true);
    assert.match(b.data.note, /kept for 10 days/);
});

test('search_catalog: several similar apps get a note to ask the user', async () => {
    const many = await createTools({ client: fakeApi({ workspaces: ONE_SPACE, partners: { 33114: 'Telegram', 101: 'Telegram bot (Albato)' } }).client })
        .handlers.search_catalog({ query: 'telegram' });
    assert.match(many.data.apps.choose, /Matching apps: 2.*ask/);

    const one = await createTools({ client: fakeApi({ workspaces: ONE_SPACE, partners: { 10055: 'HubSpot' } }).client })
        .handlers.search_catalog({ query: 'hubspot' });
    assert.equal(one.data.apps.choose, undefined);
});
