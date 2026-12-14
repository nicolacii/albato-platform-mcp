/**
 * logs_report {kind: "lookup"}: a list of values against the run history, in portions, with files.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { classify, tokensOf } from '../src/lookup.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data) => new Response(JSON.stringify({ success: true, data }), {
    status: 200, headers: { 'x-pagination-page-count': '1', 'x-pagination-total-count': String(data.length) },
});

// Run history: value → events of automation 10 (step 102 is the send step) and automation 20 (step 202).
const LOG = {
    10: {
        aaa111: [{ id: 1, dateCreated: '2026-12-02 10:00:00', steps: [[{ bundleDataId: 101, status: 1 }, { bundleDataId: 102, status: 1 }]] }],
        bbb222: [{ id: 2, dateCreated: '2026-12-02 11:00:00', steps: [[{ bundleDataId: 102, status: 3, error: 'Token expired' }]] }],
        ccc333: [{ id: 3, dateCreated: '2026-12-02 12:00:00', steps: [[{ bundleDataId: 101, status: 1 }]] }],
    },
    20: {
        aaa111: [{ id: 9, dateCreated: '2026-12-03 10:00:00', steps: [[{ bundleDataId: 202, status: 1 }]] }],
    },
};

const setup = ({ exportDir = null, flaky = new Set() } = {}) => {
    const hits = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [
            { id: 10, title: 'A', status: 2, steps: [] }, { id: 20, title: 'B', status: 2, steps: [] },
        ] }] }],
        extra: ({ path, u }) => {
            if (path !== '/bundle/events') return null;
            const bundle = u.searchParams.get('filter[bundleId]');
            const value = u.searchParams.get('filter[searchText][like]');
            hits.push(`${bundle}:${value}`);
            if (flaky.has(value)) return new Response(JSON.stringify({ success: false, errors: ['boom'] }), { status: 400 });
            return respond(LOG[bundle]?.[value] ?? []);
        },
    });
    const { handlers } = createTools({ client: api.client, exportDir });
    return { handlers, hits };
};

test('classify: step success, step error, not reached, not found', () => {
    assert.equal(classify(LOG[10].aaa111, 102).status, 'sent');
    assert.deepEqual(classify(LOG[10].bbb222, 102), { status: 'step_error', eventId: 2, date: '2026-12-02 11:00:00', events: 1, error: 'Token expired' });
    assert.equal(classify(LOG[10].ccc333, 102).status, 'step_not_reached');
    assert.equal(classify([], 102).status, 'not_found');
    assert.equal(classify(LOG[10].ccc333).status, 'found');
});

test('lookup: two automations from a file: own files for each, earlier jobs are not overwritten', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'albato-lookup-'));
    try
    {
        const valuesFile = join(dir, 'values.txt');
        writeFileSync(valuesFile, 'aaa111\r\nbbb222\n# comment\n\nccc333\nddd444\naaa111\n');
        const { handlers } = setup({ exportDir: dir });
        const args = { kind: 'lookup', mode: 'search', valuesFile, dateFrom: '2026-12-01', dateTo: '2026-12-10', targets: [{ bundleId: 10, stepId: 102 }, { bundleId: 20, stepId: 202 }] };
        const res = await handlers.logs_report(args);

        assert.equal(res.data.done, true);
        assert.equal(res.data.checked, 4);
        const [a, b] = res.data.targets;
        assert.deepEqual(a.counts, { sent: 1, step_error: 1, step_not_reached: 1, not_found: 1 });
        assert.equal(readFileSync(a.files.unconfirmed, 'utf8'), 'bbb222\nccc333\nddd444\n');
        assert.equal(readFileSync(b.files.unconfirmed, 'utf8'), 'bbb222\nccc333\nddd444\n');
        assert.match(readFileSync(a.files.results, 'utf8'), /bbb222,step_error,2,2026-12-02 11:00:00,1,Token expired/);

        const again = await handlers.logs_report(args);
        assert.notEqual(again.data.jobId, res.data.jobId);
        assert.notEqual(again.data.targets[0].files.unconfirmed, a.files.unconfirmed);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('lookup: API error: 3 attempts, status error; repeating a finished job rechecks only those', async () => {
    const flaky = new Set(['bbb222']);
    const api = setup({ flaky });
    const first = await api.handlers.logs_report({ kind: 'lookup', mode: 'search', bundleId: 10, stepId: 102, values: ['aaa111', 'bbb222'], dateFrom: '2026-12-01' });
    assert.equal(first.data.done, true);
    assert.equal(first.data.targets[0].counts.error, 1);
    assert.match(first.data.warning, /not "not found"/);
    assert.deepEqual(first.data.targets[0].unconfirmedValues, ['bbb222']);

    flaky.clear();
    const retried = await api.handlers.logs_report({ kind: 'lookup', jobId: first.data.jobId });
    assert.deepEqual(retried.data.targets[0].counts, { sent: 1, step_error: 1 });
    assert.equal(api.hits.filter((h) => h === '10:aaa111').length, 1);
    assert.equal(api.hits.filter((h) => h === '10:bbb222').length, 4);
});

test('lookup: time is up: jobId and progress, the next call finishes reading', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'A', status: 2, steps: [] }] }] }],
        extra: ({ path }) => (path === '/bundle/events' ? respond([]) : null),
    });
    let t = 0;
    const { createLookup } = await import('../src/lookup.mjs');
    const { explain } = await import('../src/tools.mjs');
    const lookup = createLookup({
        client: api.client, explain, concurrency: 1, budgetMs: 6, clock: () => t++,
        scopeOr: async (args) => ({ scope: await api.client.scopeFor(args) }),
    });
    const part = await lookup({ bundleId: 10, mode: 'search', values: ['v01', 'v02', 'v03', 'v04'] });
    assert.equal(part.data.done, false);
    assert.ok(part.data.progress.search.checked < 4);
    assert.match(part.data.next, new RegExp(part.data.jobId));
    let res = part;
    for (let i = 0; i < 20 && !res.data.done; i += 1) res = await lookup({ jobId: part.data.jobId });
    assert.equal(res.data.done, true);
    assert.deepEqual(res.data.targets[0].counts, { not_found: 4 });
});

test('lookup: input checks', async () => {
    const { handlers } = setup();
    assert.match((await handlers.logs_report({ kind: 'lookup', values: ['abc'] })).errors[0], /an automation is required/);
    assert.match((await handlers.logs_report({ kind: 'lookup', bundleId: 10, values: ['ab'] })).errors[0], /3 characters or more/);
    assert.match((await handlers.logs_report({ kind: 'lookup', bundleId: 10, valuesFile: 'x.txt' })).errors[0], /only in local mode/);
    assert.match((await handlers.logs_report({ kind: 'lookup', jobId: 'nope' })).errors[0], /job nope does not exist/);
});

// Run history for a scan: runs by day, steps with stepLevel, trigger data by run step id.
const RUNS = {
    '2026-12-02': [
        { id: 1, dateCreated: '2026-12-02 10:00:00', status: 1, steps: [[{ id: 11, bundleDataId: 101, stepLevel: 1, status: 1 }, { id: 12, bundleDataId: 102, stepLevel: 2, status: 1 }]] },
        { id: 2, dateCreated: '2026-12-02 11:00:00', status: 3, steps: [[{ id: 21, bundleDataId: 101, stepLevel: 1, status: 1 }, { id: 22, bundleDataId: 102, stepLevel: 2, status: 3, error: 'Token expired' }]] },
    ],
    '2026-12-03': [
        { id: 3, dateCreated: '2026-12-03 12:00:00', status: 1, steps: [[{ id: 31, bundleDataId: 101, stepLevel: 1, status: 1 }]] },
    ],
};
const DATA = {
    11: { values: { 'Request ID': '839020063', Text: 'client 555' }, rowSections: [{ n: 'Messages', v: [[{ n: 'ID', v: 777001 }]] }] },
    21: { values: { 'Request ID': '839020064' } },
    31: { values: { 'Request ID': '1839020065' } },
};

const scanSetup = ({ total = 3, failData = new Set() } = {}) => {
    const seen = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'A', status: 2, steps: [] }] }] }],
        extra: ({ path, u }) => {
            const step = /^\/bundle\/events\/steps\/(\d+)$/.exec(path);
            if (step)
            {
                seen.push(`data:${step[1]}`);
                if (failData.has(Number(step[1]))) return new Response(JSON.stringify({ success: false, errors: ['boom'] }), { status: 400 });
                return new Response(JSON.stringify({ success: true, data: { id: Number(step[1]), data: DATA[step[1]] ?? {} } }), { status: 200 });
            }
            if (path !== '/bundle/events') return null;
            if (u.searchParams.get('filter[searchText][like]')) { seen.push('search'); return respond([]); }
            const day = u.searchParams.get('filter[dateCreated][gte]').slice(0, 10);
            const page = Number(u.searchParams.get('page'));
            const per = Number(u.searchParams.get('per-page'));
            if (!u.searchParams.get('expand')) return new Response(JSON.stringify({ success: true, data: [] }), { status: 200, headers: { 'x-pagination-total-count': String(total) } });
            seen.push(`list:${day}:${page}`);
            const runs = RUNS[day] ?? [];
            return new Response(JSON.stringify({ success: true, data: runs.slice((page - 1) * per, page * per) }), {
                status: 200, headers: { 'x-pagination-page-count': String(Math.max(1, Math.ceil(runs.length / per))), 'x-pagination-total-count': String(runs.length) },
            });
        },
    });
    const { handlers } = createTools({ client: api.client });
    return { handlers, seen };
};

test('tokensOf: field values whole and by words, numbers as strings', () => {
    const t = tokensOf(DATA[11]);
    assert.ok(t.has('839020063') && t.has('555') && t.has('client 555') && t.has('777001'));
    assert.ok(!t.has('83902006'));
});

test('lookup scan: pass by day, trigger data, exact match and step status', async () => {
    const { handlers, seen } = scanSetup();
    const res = await handlers.logs_report({
        kind: 'lookup', mode: 'scan', bundleId: 10, stepId: 102, dateFrom: '2026-12-01', dateTo: '2026-12-03',
        values: ['839020063', '839020064', '839020065', '777001', '999999'],
    });
    assert.equal(res.data.done, true);
    const t = res.data.targets[0];
    assert.equal(t.mode, 'scan');
    // 777001 is in a row section of the data of run 1; 839020065 does not match 1839020065.
    assert.deepEqual(t.counts, { sent: 2, step_error: 1, not_found: 2 });
    assert.deepEqual(t.unconfirmedValues, ['839020064', '839020065', '999999']);
    assert.ok(!seen.includes('search'));
    assert.deepEqual(seen.filter((x) => x.startsWith('data:')).sort(), ['data:11', 'data:21', 'data:31']);
    assert.match(res.data.note, /exact match/);
});

test('lookup scan: source step not read because of the API: a warning, not a silent "not found"', async () => {
    const { handlers } = scanSetup({ failData: new Set([21]) });
    const res = await handlers.logs_report({ kind: 'lookup', mode: 'scan', bundleId: 10, stepId: 102, dateFrom: '2026-12-02', dateTo: '2026-12-02', values: ['839020064'] });
    assert.equal(res.data.targets[0].counts.not_found, 1);
    assert.deepEqual(res.data.scanGaps, [{ bundleId: 10, pages: 0, runs: 1 }]);
});

test('lookup auto: a short list on a long run history: search; a long one: scan', async () => {
    const few = scanSetup({ total: 24_000 });
    const a = await few.handlers.logs_report({ kind: 'lookup', bundleId: 10, dateFrom: '2026-12-02', dateTo: '2026-12-02', values: ['839020063'] });
    assert.equal(a.data?.targets?.[0]?.mode, 'search', JSON.stringify(a).slice(0, 400));
    assert.equal(a.data.targets[0].estimate.runs, 24_000);

    // 1000 values (the remote mode limit) on 1000 runs: scan ≈ 1.7 min, search ≈ 3 min.
    const many = scanSetup({ total: 1000 });
    const values = Array.from({ length: 1000 }, (_, i) => String(900000000 + i));
    const b = await many.handlers.logs_report({ kind: 'lookup', bundleId: 10, dateFrom: '2026-12-02', dateTo: '2026-12-02', values });
    assert.equal(b.data.targets[0].mode, 'scan');
});

test('lookup eta: while the list is being collected, the estimate is by the number of runs, not by page speed', async () => {
    const { fakeApi: make } = await import('./fixtures/fake-api.mjs');
    const { createLookup } = await import('../src/lookup.mjs');
    const { explain } = await import('../src/tools.mjs');
    // 6000 runs by estimate; the day's run history has 3 runs per page, 240 pages (as 6000/25).
    const api = make({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'A', status: 2, steps: [] }] }] }],
        extra: ({ path, u }) => {
            if (path !== '/bundle/events') return null;
            if (!u.searchParams.get('expand')) return new Response(JSON.stringify({ success: true, data: [] }), { status: 200, headers: { 'x-pagination-total-count': '6000' } });
            const page = Number(u.searchParams.get('page'));
            const runs = [1, 2, 3].map((i) => ({ id: page * 10 + i, dateCreated: '2026-12-02 10:00:00', steps: [[{ id: page * 100 + i, bundleDataId: 101, stepLevel: 1, status: 1 }]] }));
            return new Response(JSON.stringify({ success: true, data: runs }), { status: 200, headers: { 'x-pagination-page-count': '240' } });
        },
    });
    let t = 0;
    const lookup = createLookup({
        client: api.client, explain, scanConcurrency: 1, budgetMs: 6, clock: () => t++,
        scopeOr: async (args) => ({ scope: await api.client.scopeFor(args) }),
    });
    const part = await lookup({ bundleId: 10, mode: 'scan', dateFrom: '2026-12-02', dateTo: '2026-12-02', values: ['abc'] });
    assert.equal(part.data.done, false);
    assert.equal(part.data.modes[10].estimate.runs, 6000);
    // ≈ 6000 × (25 + 50) ms = 7.5 min.
    assert.match(part.data.eta, /^≈(7|8) min$/);
});
