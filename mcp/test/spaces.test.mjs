/**
 * The "workspace → space → automation" context: which headers are sent and how the space is found.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { MANY_SPACES, ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

test('one workspace and one space: headers are set silently, the tree is read once', async () => {
    const api = fakeApi({ workspaces: ONE_SPACE, partners: { 23: 'Facebook', 10055: 'HubSpot' } });
    const { handlers } = createTools({ client: api.client });

    const [a, b] = await Promise.all([handlers.get_bundles(), handlers.get_logs()]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.deepEqual(a.data.bundles[0].apps, ['Facebook', 'HubSpot']);
    assert.equal(a.data.bundles[0].status, 'running (polling)');

    assert.equal(api.seen.filter((r) => r.path === '/workspaces').length, 1);
    const bundleReq = api.seen.find((r) => r.path === '/bundle');
    assert.equal(bundleReq.ws, '7');
    assert.equal(bundleReq.sp, '70');
    // deleted automations are not needed
    assert.equal(bundleReq.query['filter[dateDeleted][NULL]'], '');
});

test('several spaces: get_bundles without spaceId collects all and marks the space', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_bundles();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.bundles.map((b) => [b.id, b.spaceId]).sort(), [[10, 70], [20, 71], [30, 80]]);
    assert.equal(res.data.total, 3);

    const batch = await handlers.get_bundles({ ids: [20, 30, 404] });
    assert.deepEqual(batch.data.bundles.map((b) => b.id).sort(), [20, 30]);
    assert.deepEqual(batch.data.notFound, [404]);
});

test('several spaces: a tool without an automation and without spaceId asks to choose a space', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_logs();
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /specify spaceId/);
    assert.match(res.errors[0], /71 "Marketing"/);

    const chosen = await handlers.get_logs({ spaceId: 80 });
    assert.equal(chosen.ok, true);
    const req = api.seen.findLast((r) => r.path === '/bundle/events');
    assert.equal(req.ws, '8');
    assert.equal(req.sp, '80');
});

test('several spaces: the space is found by the automation, after get_bundles — without probes', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const found = await handlers.get_bundle_tree({ bundleId: 20, checks: false });
    assert.equal(found.ok, true);
    assert.equal(found.data.spaceId, 71);

    const api2 = fakeApi({ workspaces: MANY_SPACES });
    const tools2 = createTools({ client: api2.client });
    await tools2.handlers.get_bundles();
    const before = api2.seen.length;
    await tools2.handlers.get_bundle_tree({ bundleId: 30, checks: false });
    const probes = api2.seen.slice(before).filter((r) => r.path === '/bundle' && r.sp !== '80');
    assert.equal(probes.length, 0);
});

test('several spaces: an unknown spaceId and an automation that exists nowhere', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const bad = await handlers.get_logs({ spaceId: 999 });
    assert.match(bad.errors[0], /space 999 is not among/);

    const missing = await handlers.get_bundle_tree({ bundleId: 404 });
    assert.match(missing.errors[0], /not found in any/);

    const steps = await handlers.get_steps({ ids: [1] });
    assert.match(steps.errors[0], /bundleId/);
});

test('403 — in plain language', async () => {
    const api = fakeApi({
        workspaces: ONE_SPACE,
        extra: ({ path }) => (path === '/bundle/events'
            ? new Response(JSON.stringify({ success: false, errors: ['You are not allowed to perform this action.'] }), { status: 403 })
            : null),
    });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.get_logs();
    assert.match(res.errors[0], /no permission in space 70/);
});

test('list_workspaces: tree and raw logs flag, without extra workspace fields', async () => {
    const api = fakeApi({ workspaces: MANY_SPACES });
    const { handlers } = createTools({ client: api.client });

    const res = await handlers.list_workspaces();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.workspaces.map((w) => [w.id, w.rawLogs, w.spaces.length, Boolean(w.native)]),
        [[7, true, 2, true], [8, false, 1, false]]);
    assert.match(res.data.note, /spaceId/);
});
