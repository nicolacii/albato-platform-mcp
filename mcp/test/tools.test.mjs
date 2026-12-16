/**
 * Projections and server assembly: branch tree, step fields, run history period, events, statistics summary.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createSessionLog } from '@albato/mcp-core/state';

import { createBundleServer } from '../src/app.mjs';
import { clampPeriod } from '../src/period.mjs';
import { eventBrief, periodLabel, stepDetail, stepTree, summarizeRuns } from '../src/projections.mjs';
import { ONE_SPACE, fakeApi } from './fixtures/fake-api.mjs';

const catalog = {
    triggerAction: (id) => ({ 1030: { name: 'Router', isAction: true, instrument: true }, 23011: { name: 'Lead Ad', isAction: false } })[id] ?? null,
};
const names = { appTitle: (id) => ({ 23: 'Facebook' })[id] ?? null, stepTitle: (s) => catalog.triggerAction(s.triggerActionId)?.name ?? null };

test('stepTree: main branch, child router branches by mainBranch, order by level', () => {
    const steps = [
        { id: 3, branchId: 1, level: 1, partnerId: 1, triggerActionId: 1030, isActive: 1 },
        { id: 1, branchId: 1, level: 0, partnerId: 23, triggerActionId: 23011, credentialId: 9, isActive: 1 },
        { id: 5, branchId: 2, level: 0, partnerId: 23, triggerActionId: 23011, isActive: 0, parentDataId: 3, errorHandlingType: 1 },
    ];
    const mainBranch = { id: 1, title: 'Default', condition: [], childBranches: [
        { id: 2, parentBranchId: 1, title: 'If email exists', condition: [{ field: 'email' }], childBranches: [] },
        { id: 4, parentBranchId: 1, title: 'Otherwise', condition: [], childBranches: [] },
    ] };

    const tree = stepTree(steps, { ...names, catalog, mainBranch });
    assert.deepEqual(tree.map((b) => b.branchId), [1, 2, 4]);
    assert.equal(tree[0].main, true);
    assert.deepEqual(tree[0].steps.map((s) => [s.id, s.kind]), [[1, 'trigger'], [3, 'built-in tool']]);
    assert.equal(tree[1].title, 'If email exists');
    assert.equal(tree[1].fromStepId, 3);
    assert.equal(tree[1].steps[0].inactive, true);
    assert.equal(tree[1].steps[0].onError, 'ignore the error and continue');
    assert.deepEqual(tree[2].steps, []);
});

test('stepDetail: values from triggerAction.variables, wizard separately, empty required fields visible', () => {
    const detail = stepDetail({
        id: 7, bundleId: 1, branchId: 1, level: 1, type: 2, partnerId: 23, triggerActionId: 23011, status: 0, isActive: 1,
        triggerAction: {
            label: 'Create contact',
            variables: [
                { name: '__cw__pipeline', value: '42' },
                { name: '__cw__pipeline__label', value: 'Sales' },
                { name: 'email', label: 'Email\t', type: 1, value: '{%101:email%}', isRequired: true },
                { name: 'phone', label: 'Phone', type: 1, value: null, isRequired: true },
                { name: 'note', label: 'Note', type: 1, value: '' },
            ],
        },
    }, names);

    assert.deepEqual(detail.wizard, { pipeline: { value: '42', label: 'Sales' } });
    assert.deepEqual(detail.fields.map((f) => f.name), ['email', 'phone']);
    assert.equal(detail.fields[0].label, 'Email');
    assert.deepEqual(detail.missingRequired, ['phone']);
    assert.equal(detail.hiddenEmpty, 1);
    assert.equal(detail.kind, 'action');
});

test('clampPeriod: older than 60 days is cut with an explanation, a malformed date is an error', () => {
    const now = new Date('2026-11-20T12:00:00Z');
    const p = clampPeriod({ dateFrom: '2026-01-01', now });
    assert.equal(p.dateFrom, '2026-09-21');
    assert.equal(p.dateTo, '2026-11-20');
    assert.match(p.note, /doesn't mean the automation wasn't working then/);

    assert.equal(clampPeriod({ now }).dateFrom, '2026-11-13');
    assert.equal(clampPeriod({ dateFrom: '20.11.2026', now }).ok, false);
});

test('eventBrief and periodLabel: status mask in words, day in the workspace time zone', () => {
    const e = eventBrief({ id: 1, bundleId: 2, status: 3, event: 6, dateCreated: 'x', steps: [[{ id: 9, bundleDataId: 5, stepLevel: 1, status: 0, error: 'boom' }]] });
    assert.equal(e.status, 'data + error');
    assert.equal(e.event, 'automation run');
    assert.deepEqual(e.steps[0], { id: 9, stepId: 5, order: 1, status: 0, error: 'boom' });

    // 1795035600 is midnight on 2026-11-19 at UTC+3
    assert.equal(periodLabel(1795035600, 180), '2026-11-19');
    assert.equal(periodLabel(1795035600, 0), '2026-11-18');
});

test('summarizeRuns: totals by period and top lists', () => {
    const s = summarizeRuns([
        { period: 'd1', bundleId: 1, bundleTitle: 'A', operationCount: 5, trxCount: 2, errorsCount: 1 },
        { period: 'd2', bundleId: 1, bundleTitle: 'A', operationCount: 1, trxCount: 0, errorsCount: 0 },
        { period: 'd1', bundleId: 2, bundleTitle: 'B', operationCount: 9, trxCount: 1, errorsCount: 0 },
    ]);
    assert.deepEqual(s.total, { operations: 15, transactions: 3, errors: 1, bundles: 2 });
    assert.deepEqual(s.periods.map((p) => p.operations), [14, 1]);
    assert.equal(s.topByOperations[0].bundleId, 2);
    assert.deepEqual(s.topByErrors.map((b) => b.bundleId), [1]);
});

test('server: name albato-bundles, tools and the statuses resource via a real MCP client', async () => {
    const api = fakeApi({ workspaces: ONE_SPACE, partners: { 23: 'Facebook', 10055: 'HubSpot' } });
    const { server } = createBundleServer({
        tokens: { default: { token: 't', baseUrl: 'https://api.test' } },
        state: { audit: { write() {} }, session: createSessionLog() },
        makeClient: () => api.client,
    });

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(clientSide);

    assert.equal(client.getServerVersion().name, 'albato-bundles');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
        'billing', 'bundles_action', 'create_bundle', 'create_steps', 'credentials', 'delete_steps', 'describe',
        'get_bundle_tree', 'get_bundles', 'get_logs', 'get_steps', 'list_workspaces', 'logs_report',
        'manage_branches', 'rerun', 'search_catalog', 'step_options', 'test', 'update_bundle', 'update_steps',
    ]);

    const res = await client.callTool({ name: 'get_bundles', arguments: {} });
    assert.equal(JSON.parse(res.content[0].text).bundles[0].title, 'Leads');

    const statuses = await client.readResource({ uri: 'albato://docs/statuses' });
    assert.match(statuses.contents[0].text, /waiting for incoming events/);

    await client.close();
});

test('BundleClient.tokenChanged: workspaces and bundle spaces are looked up again', async () => {
    const { BundleClient } = await import('../src/client.mjs');
    const client = new BundleClient({ baseUrl: 'https://api.test', token: 't', fetchImpl: async () => new Response('{}') });
    client.treePromise = Promise.resolve({ workspaces: [] });
    client.bundleSpaces.set(1, { workspaceId: 1, spaceId: 1 });

    client.tokenChanged();
    assert.equal(client.treePromise, null);
    assert.equal(client.bundleSpaces.size, 0);
});

test('server assembly: the token reloader reaches the account client', async () => {
    const { createBundleServer } = await import('../src/app.mjs');
    const { BundleClient } = await import('../src/client.mjs');
    const got = [];
    const reloadToken = () => 'fresh';
    createBundleServer({
        tokens: { default: { token: 't', baseUrl: 'https://api.test', reloadToken } },
        state: { audit: () => {}, session: { add: () => {}, list: () => [] } },
        makeClient: (account) => { got.push(account); return new BundleClient(account); },
    });
    assert.equal(got[0].reloadToken, reloadToken);
});
