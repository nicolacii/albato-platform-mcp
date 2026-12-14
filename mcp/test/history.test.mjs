/**
 * Rerun of failed runs and run history export.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { toCsv } from '../src/history.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, headers = {}) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'x-pagination-page-count': '1', ...headers } });

const EVENTS = [
    { id: 1, bundleId: 10, status: 3, event: 6, dateCreated: '2026-11-25 10:00:00', version: 2, steps: [[{ bundleDataId: 102, error: 'Token expired' }]] },
    { id: 2, bundleId: 10, status: 3, event: 6, dateCreated: '2026-11-25 11:00:00', version: 1, steps: [[{ bundleDataId: 102, error: 'Token expired' }]] },
    { id: 3, bundleId: 10, status: 2, event: 6, dateCreated: '2026-11-25 12:00:00', version: 2, error: 'No data, "error"', steps: [] },
];

const setup = ({ exportDir = null } = {}) => {
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'Leads', status: 1, steps: [] }] }] }],
        extra: ({ path, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body });
            if (path === '/bundle/events') return respond(EVENTS, { 'x-pagination-total-count': '3' });
            if (/^\/bundle\/history\/\d+\/rerun$/.test(path)) return respond(null);
            if (path === '/bundle/history/rerun') return respond([{ bundleId: 10, numberOfSuccess: 2, numberOfErrors: 0 }]);
            return null;
        },
    });
    const audited = [];
    const { handlers } = createTools({
        client: api.client, state: { audit: { write: (e) => audited.push(e) } }, exportDir,
    });
    return { handlers, calls, audited };
};

test('rerun: without events and bundleIds refused; specific runs: preview, then one by one with version', async () => {
    const { handlers, calls } = setup();

    const nothing = await handlers.rerun({});
    assert.match(nothing.errors[0], /everything failed in the space/);

    const ask = await handlers.rerun({ events: [{ id: 1, version: 2 }, 2] });
    assert.equal(ask.data.needsConfirmation, true);
    assert.match(ask.data.note, /without version/);
    assert.equal(calls.filter((c) => /rerun/.test(c.path)).length, 0);

    const done = await handlers.rerun({ events: [{ id: 1, version: 2 }], confirmed: true });
    assert.equal(done.data.queued, 1);
    assert.deepEqual(calls.find((c) => c.path === '/bundle/history/1/rerun').body, { version: 2 });
});

test('batch rerun: preview counts only runs with data and an error, then one request with the automations', async () => {
    const { handlers, calls } = setup();
    const ask = await handlers.rerun({ bundleIds: [10], dateFrom: '2026-11-20', dateTo: '2026-11-26' });
    assert.equal(ask.data.total, 2);
    assert.deepEqual(ask.data.bundles[0].topErrors, [{ text: 'Token expired', count: 2 }]);
    assert.equal(ask.data.bundles[0].title, 'Leads');

    const done = await handlers.rerun({ bundleIds: [10], dateFrom: '2026-11-20', dateTo: '2026-11-26', confirmed: true });
    assert.deepEqual(done.data.results[0], { bundleId: 10, title: 'Leads', queued: 2, notQueued: 0 });
    const bulk = calls.find((c) => c.path === '/bundle/history/rerun').body;
    assert.deepEqual(bulk, { bundleIds: [10], dateFrom: '2026-11-20 00:00:00', dateTo: '2026-11-26 23:59:59' });
});

test('export: CSV file locally, rows in remote mode; unknown columns refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'albato-export-'));
    try
    {
        const local = setup({ exportDir: dir });
        const res = await local.handlers.logs_report({ kind: 'export', bundleId: 10, dateFrom: '2026-11-20', columns: ['id', 'bundle', 'stepError', 'error'] });
        assert.equal(res.data.rows, 3);
        const text = readFileSync(res.data.file, 'utf8');
        assert.equal(text.split('\n')[0], '﻿id,bundle,stepError,error');
        assert.match(text, /1,Leads,Token expired,/);
        assert.match(text, /"No data, ""error"""/);

        const remote = setup();
        const inline = await remote.handlers.logs_report({ kind: 'export', bundleId: 10, format: 'json', columns: ['id', 'version'] });
        assert.deepEqual(inline.data.data, [{ id: 1, version: 2 }, { id: 2, version: 1 }, { id: 3, version: 2 }]);

        const bad = await remote.handlers.logs_report({ kind: 'export', columns: ['password'] });
        assert.match(bad.errors[0], /unknown password/);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('toCsv: commas, quotes and line breaks are escaped', () => {
    assert.equal(toCsv([{ a: 'x,y', b: 'say "hi"', c: 'l1\nl2', d: null }], ['a', 'b', 'c', 'd']),
        'a,b,c,d\n"x,y","say ""hi""","l1\nl2",');
});

test('get_logs: event version, for an exact rerun', async () => {
    const { handlers } = setup();
    const res = await handlers.get_logs({ bundleId: 10 });
    assert.deepEqual(res.data.events.map((e) => e.version), [2, 1, 2]);
});

test('get_logs: a step already being rerun is marked rerunning', async () => {
    const { handlers } = setup();
    EVENTS[0].steps[0][0].hasActiveRerun = true;
    try
    {
        const res = await handlers.get_logs({ bundleId: 10, withSteps: true });
        assert.equal(res.data.events[0].steps[0].rerunning, true);
        assert.equal(res.data.events[1].steps[0].rerunning, undefined);
    }
    finally { delete EVENTS[0].steps[0][0].hasActiveRerun; }
});
