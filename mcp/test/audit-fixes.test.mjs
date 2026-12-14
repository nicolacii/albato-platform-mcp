/**
 * Regressions: duplicates on an action, empty required fields visible before writing, step copy,
 * compact options for steps with dozens of lists, the period in logs_report runs.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'x-pagination-page-count': '1' } });

const setup = ({ dupApplicable = 1, manyLists = false } = {}) => {
    const lists = manyLists
        ? Array.from({ length: 12 }, (_, i) => ({ name: `l${i}`, label: `List ${i}`, type: 1, value: null, data: [{ key: 'a', label: 'A' }] }))
        : [];
    const steps = [
        { id: 1, bundleId: 10, branchId: 1, level: 0, type: 1, partnerId: 23, triggerActionId: 23011, triggerAction: { label: 'Lead', variables: [{ name: 'email', label: 'Email', type: 1, value: null }] } },
        { id: 2, bundleId: 10, branchId: 1, level: 1, type: 2, partnerId: 37351, triggerActionId: 600, dupAction: 1, triggerAction: {
            label: 'Create or update row', isDupActionApplicable: dupApplicable, dupSearch: [], dupData: [],
            variables: [
                { name: 'email', label: 'Email', type: 1, value: null, isRequired: true, isSearchable: true, isUpdatable: true },
                { name: 'phone', label: 'Phone', type: 1, value: null, isRequired: true, isSearchable: false, isUpdatable: true },
                { name: 'id', label: 'ID', type: 1, value: null, isSearchable: true, isUpdatable: false },
                ...lists,
            ],
        } },
    ];
    const bundle = { id: 10, title: 'B', status: 0, steps };
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        triggerActions: { 23011: { name: 'Lead', isAction: false, partnerId: 23 }, 600: { name: 'Create or update row', isAction: true, partnerId: 37351 } },
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body, query: Object.fromEntries(u.searchParams) });
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: { id: 1, childBranches: [] } }]);
            if (path === '/bundle/data' && init.method === 'GET') return respond(steps.filter((s) => !u.searchParams.get('filter[id]') || String(s.id) === u.searchParams.get('filter[id]')));
            if (path === '/bundle/10/steps/2/prev-step-fields') return respond([{ id: 1, variables: [{ name: 'email', label: 'Email' }] }]);
            if (path === '/bundle/data/2' && init.method === 'PUT') return respond({ id: 2 });
            if (path === '/bundle/data/copy/2') return respond({ id: 3 });
            if (path === '/bundle/stats/runs') return respond([]);
            return null;
        },
    });
    const session = createSessionLog();
    session.record({ kind: 'bundle', id: 10 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, calls };
};

test('update_steps: duplicates: mode, search fields and what to write into the one found; errors before writing', async () => {
    const { handlers, calls } = setup();

    const bad = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, onDuplicate: 'update_or_create', duplicateSearch: ['phone', 'Email'], duplicateUpdate: { id: 'x' } }] });
    const text = bad.errors.join('\n');
    assert.match(text, /does not search for duplicates by field "phone"/);
    assert.match(text, /duplicate search field "email" is empty/);
    assert.match(text, /"id" cannot be updated on the record found/);

    const done = await handlers.update_steps({ bundleId: 10, steps: [{
        id: 2, fields: { email: '{trigger.email}' },
        onDuplicate: 'update_or_create', duplicateSearch: ['Email'], duplicateUpdate: { phone: '{trigger.email}' },
    }] });
    assert.equal(done.ok, true, JSON.stringify(done.errors));
    const put = calls.find((c) => c.path === '/bundle/data/2' && c.method === 'PUT').body;
    assert.equal(put.dupAction, 3);
    assert.deepEqual(put.data2, { email: true });
    assert.deepEqual(put.data3, { phone: '{%1:email%}' });
});

test('update_steps: duplicates on an action without built-in search are refused', async () => {
    const { handlers } = setup({ dupApplicable: 0 });
    const res = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, onDuplicate: 'skip' }] });
    // No built-in search does not mean "impossible": a hint to build it from steps.
    assert.match(res.errors[0], /has no built-in duplicate search/);
    assert.match(res.errors[0], /search action.*Branching \(1068\).*update action.*create action/s);
});

test('get_steps: an action with built-in search shows a clear duplicate state and what can be searched by', async () => {
    const { handlers } = setup();
    const res = await handlers.get_steps({ ids: [2], bundleId: 10 });
    assert.deepEqual(res.data.steps[0].duplicates, {
        mode: 'none: do not search', searchable: ['email', 'id'], how: 'update_steps {onDuplicate, duplicateSearch, duplicateUpdate}',
    });

    const plain = setup({ dupApplicable: 0 });
    const noDup = await plain.handlers.get_steps({ ids: [2], bundleId: 10 });
    assert.equal(noDup.data.steps[0].duplicates, undefined);
});

test('search_catalog: actions with built-in duplicate search are flagged; without the flag, a hint about steps', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [] }] }],
        triggerActions: {
            600: { name: 'Create row', isAction: true, partnerId: 37351, isDupActionApplicable: 1 },
            601: { name: 'Find row', isAction: true, partnerId: 37351, isDupActionApplicable: 0 },
        },
    });
    const res = await createTools({ client: api.client }).handlers.search_catalog({ appIds: [37351] });
    const [create, find] = res.data.capabilities[0].actions;
    assert.equal(create.duplicateSearch, true);
    assert.equal(find.duplicateSearch, undefined);
    assert.match(res.data.capabilities[0].duplicatesNote, /built from steps: search → Branching/);
});

test('update_steps dryRun: which required fields stay empty is visible before writing', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.update_steps({ bundleId: 10, steps: [{ id: 2, fields: { email: '{trigger.email}' } }], dryRun: true });
    assert.deepEqual(res.data.willChange[0].missingRequiredAfter, ['phone']);
    assert.equal(calls.some((c) => c.method === 'PUT'), false);
});

test('create_steps copyOf: an action copy goes in a separate batch, a trigger is not copied', async () => {
    const { handlers, calls } = setup();
    const mixed = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 2 }, { type: 600 }] });
    assert.match(mixed.errors[0], /separate batch/);

    const trigger = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 1 }] });
    assert.match(trigger.errors[0], /a trigger cannot be copied/);

    const done = await handlers.create_steps({ bundleId: 10, steps: [{ copyOf: 2 }] });
    assert.deepEqual(done.data.copied, [{ copyOf: 2, id: 3 }]);
    assert.ok(calls.some((c) => c.path === '/bundle/data/copy/2'));
});

test('get_steps options: 12 list fields are compact, without options', async () => {
    const { handlers } = setup({ manyLists: true });
    const res = await handlers.get_steps({ ids: [2], bundleId: 10, expand: ['options'] });
    const { options } = res.data.steps[0];
    assert.equal(options.fields.length, 12);
    assert.equal(options.fields[0].optionsCount, 1);
    assert.equal(options.fields[0].options, undefined);
    assert.match(options.note, /step_options/);
});

test('logs_report runs: an early dateFrom is cut with an explanation', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.logs_report({ kind: 'runs', dateFrom: '2020-01-01' });
    assert.match(res.data.periodNote, /no more than/);
    assert.notEqual(calls.find((c) => c.path === '/bundle/stats/runs').query.dateFrom, '2020-01-01');
});
