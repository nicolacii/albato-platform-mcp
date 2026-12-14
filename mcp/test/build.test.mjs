/**
 * Automation skeleton. Tests what the backend does silently or breaks halfway:
 * step positions, a single trigger, the router last, batch rollback, confirmation for someone else's automation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { buildCondition, credentialIndex, planSteps } from '../src/build.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

const CATALOG = {
    23011: { name: 'Lead Ad', isAction: false, partnerId: 23 },
    555: { name: 'Create contact', isAction: true, partnerId: 10055 },
    556: { name: 'Update contact', isAction: true, partnerId: 10055 },
};
const INSTRUMENTS = [{ id: 1068, partnerId: 1, label: 'Branching' }, { id: 1012, partnerId: 1, label: 'Filter' }];

const catalog = {
    triggerAction: (id) => (Number(id) === 1068 ? { name: 'Branching', isAction: true, instrument: true }
        : Number(id) === 1012 ? { name: 'Filter', isAction: true, instrument: true } : CATALOG[id] ?? null),
};

/** An in-memory automation as the backend sees it: branches, steps with level, shifts on insert. */
const setup = ({ own = true, failOnType = null, partners = {} } = {}) => {
    let nextId = 1000;
    const bundle = { id: 50, title: 'Build', status: 3, steps: [] };
    const branches = [{ id: 1, parentBranchId: null, title: 'Default', condition: [] }];
    const writes = [];

    const tree = (id) => ({
        ...branches.find((b) => b.id === id),
        childBranches: branches.filter((b) => b.parentBranchId === id).map((b) => tree(b.id)),
    });

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        triggerActions: Object.fromEntries(Object.entries(CATALOG).map(([id, t]) => [id, { ...t, triggerActionId: Number(id) }])),
        instruments: INSTRUMENTS,
        partners,
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (init.method !== 'GET') writes.push({ method: init.method, path, body });

            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: tree(1) }]);
            if (path === '/bundle' && init.method === 'POST') { bundle.title = body.title; return respond({ id: 50, title: body.title, status: 3, mainBranch: { id: 1 } }); }
            if (path === '/bundle/50/steps') return respond(bundle.steps);
            if (path === '/credentials/list') return respond([{ id: 5, partnerId: 23 }, { id: 6, partnerId: 10055 }]);
            if (path === '/bundle/data' && init.method === 'GET')
            {
                return respond(bundle.steps.map((s) => ({ ...s, bundleId: 50, type: CATALOG[s.triggerActionId]?.isAction === false ? 1 : 2, triggerAction: { variables: [] } })));
            }
            if (path === '/bundle/data' && init.method === 'POST')
            {
                if (Number(body.type) === failOnType) return respond(['Invalid credentials'], 400);
                const prev = bundle.steps.find((s) => s.id === body.prevDataId);
                const level = prev ? prev.level + 1 : (body.branchId === 1 && Number(body.type) !== 23011 ? 1 : 0);
                const branchId = prev ? prev.branchId : body.branchId;
                for (const s of bundle.steps) if (s.branchId === branchId && s.level >= level) s.level += 1;
                const step = { id: nextId++, branchId, level, triggerActionId: Number(body.type), partnerId: CATALOG[body.type]?.partnerId ?? 1, isActive: 1, credentialId: body.credentialId ?? null };
                bundle.steps.push(step);
                return respond({ id: step.id });
            }
            const del = /^\/bundle\/data\/delete\/(\d+)$/.exec(path);
            if (del)
            {
                const s = bundle.steps.find((x) => x.id === Number(del[1]));
                bundle.steps = bundle.steps.filter((x) => x !== s);
                for (const x of bundle.steps) if (x.branchId === s.branchId && x.level > s.level) x.level -= 1;
                return respond({ id: s.id });
            }
            if (path === '/bundle/50/branches' && init.method === 'POST')
            {
                const router = bundle.steps.find((s) => s.id === body.parentDataId);
                const b = { id: 100 + branches.length, parentBranchId: router.branchId, title: body.title, condition: body.condition };
                branches.push(b);
                return respond(b);
            }
            const br = /^\/bundle\/50\/branches\/(\d+)$/.exec(path);
            if (br && init.method === 'DELETE')
            {
                const id = Number(br[1]);
                branches.splice(branches.findIndex((b) => b.id === id), 1);
                bundle.steps = bundle.steps.filter((s) => s.branchId !== id);
                return respond({ id });
            }
            return null;
        },
    });

    const session = createSessionLog();
    if (own) session.record({ kind: 'bundle', id: 50 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, writes, bundle, branches };
};

test('planSteps: trigger first, action by ref, "start" in the main branch goes after the trigger', () => {
    const structure = {
        steps: [{ id: 1, branchId: 1, level: 0, triggerActionId: 23011 }, { id: 2, branchId: 1, level: 1, triggerActionId: 555 }],
        branches: new Map([[1, { id: 1, parentBranchId: null }]]),
        mainBranchId: 1,
    };

    const { items, errors } = planSteps([
        { type: 556, after: 'start', ref: 'upd' },
        { type: 1012, after: 'upd' },
        { type: 1068 },
    ], structure, { catalog });

    assert.deepEqual(errors, []);
    assert.deepEqual(items.map((i) => [i.name, i.after]), [['Update contact', 1], ['Filter', 'upd'], ['Branching', 2]]);
    // level as in the frontend: trigger 0, upd 1, Filter 2, the old action 3, Branching 4.
    assert.deepEqual(items.map((i) => i.level), [1, 2, 4]);
});

test('planSteps: level as in the frontend: trigger 0, without a trigger and in a child branch from 1', () => {
    const empty = { steps: [], branches: new Map([[1, { id: 1, parentBranchId: null }], [2, { id: 2, parentBranchId: 1 }]]), mainBranchId: 1 };

    const noTrigger = planSteps([{ type: 1012 }, { type: 556 }], empty, { catalog });
    assert.deepEqual(noTrigger.errors, []);
    assert.deepEqual(noTrigger.items.map((i) => i.level), [1, 2]);

    const withTrigger = planSteps([{ type: 23011 }, { type: 556 }, { type: 1012, branchId: 2 }, { type: 555, branchId: 2 }], empty, { catalog });
    assert.deepEqual(withTrigger.errors, []);
    assert.deepEqual(withTrigger.items.map((i) => i.level), [0, 1, 1, 2]);
});

test('planSteps: second trigger, step after the router, another app\'s connection, unknown ref are errors before writing', () => {
    const structure = {
        steps: [{ id: 1, branchId: 1, level: 0, triggerActionId: 23011 }, { id: 3, branchId: 1, level: 1, triggerActionId: 1068 }],
        branches: new Map([[1, { id: 1, parentBranchId: null }]]),
        mainBranchId: 1,
    };
    const { errors } = planSteps([
        { type: 23011 },
        { type: 555 },
        { type: 555, after: 'start', credentialId: 5 },
        { type: 555, after: 'nope' },
        { type: 999 },
    ], structure, { catalog, credApp: credentialIndex([{ id: 5, partnerId: 23 }]) });

    assert.deepEqual(errors.map((e) => e.index), [0, 1, 2, 3, 4]);
    assert.match(errors[0].error, /already has a trigger/);
    assert.match(errors[1].error, /nothing can follow a Branching step/);
    assert.match(errors[2].error, /another app/);
    assert.match(errors[3].error, /not defined earlier/);
    assert.match(errors[4].error, /not found in the catalog/);
});

test('buildCondition: names → codes, groups, empty is the "otherwise" branch', () => {
    assert.deepEqual(buildCondition([{ field: '{%1:email%}', cond: 'not_empty' }, { field: '{%1:age%}', cond: 'gt', value: 18 }], 'any'),
        { condition: { type: 'group', op: 0, fields: [
            { type: 'cond', field: '{1}:email', cond: 11, value: '' },
            { type: 'cond', field: '{1}:age', cond: 6, value: '18' },
        ] } });
    assert.deepEqual(buildCondition([]), { condition: [] });
    assert.match(buildCondition([{ field: '{%1:x%}', cond: 'like' }]).error, /cond must be one of/);
});

test('buildCondition: a branch field is the key {step}:field, as in the UI', () => {
    const lead = 'cf__975be71af9c98afc5e6884d00ab18468';
    const built = buildCondition([{ field: `{%1327348:${lead}%}`, cond: 'equals', value: 'NEW' }], 'all', { stepIds: new Set([1327348]) });
    assert.deepEqual(built.condition, { type: 'group', op: 1, fields: [{ type: 'cond', field: `{1327348}:${lead}`, cond: 1, value: 'NEW' }] });
    // A ready-made key passes as is; a tag in value is left alone.
    assert.equal(buildCondition([{ field: '{5}:email', cond: 'equals', value: '{%5:name%}' }]).condition.fields[0].field, '{5}:email');
    assert.equal(buildCondition([{ field: '{5}:email', cond: 'equals', value: '{%5:name%}' }]).condition.fields[0].value, '{%5:name%}');
    assert.match(buildCondition([{ field: 'email', cond: 'not_empty' }]).error, /a field tag .* is required/);
    assert.match(buildCondition([{ field: '{%9:email%}', cond: 'not_empty' }], 'all', { stepIds: new Set([1]) }).error, /step 9 is not in the automation/);
    assert.match(buildCondition([{ field: '{%1:rows:sku%}', cond: 'not_empty' }]).error, /row section fields/);
    assert.match(buildCondition([{ field: '{%_year_%}', cond: 'not_empty' }]).error, /system tags/);
    // Nested groups: same translation, and errors are not lost.
    const nested = buildCondition([{ match: 'any', fields: [{ field: '{%1:a%}', cond: 'empty' }, { field: '{%1:b%}', cond: 'empty' }] }]);
    assert.deepEqual(nested.condition.fields[0], { type: 'group', op: 0, fields: [
        { type: 'cond', field: '{1}:a', cond: 10, value: '' }, { type: 'cond', field: '{1}:b', cond: 10, value: '' },
    ] });
    assert.match(buildCondition([{ fields: [{ field: 'a', cond: 'empty' }] }]).error, /conditions\[0\]\.conditions\[0\]/);
    assert.match(buildCondition([{ fields: [] }]).error, /empty group/);
});

test('buildCondition: a trigger filter uses the trigger field name', () => {
    const t = { target: 'trigger', triggerStepId: 101 };
    assert.equal(buildCondition([{ field: 'email', cond: 'not_empty' }], 'all', t).condition.fields[0].field, 'email');
    assert.equal(buildCondition([{ field: '{%101:email%}', cond: 'not_empty' }], 'all', t).condition.fields[0].field, 'email');
    assert.equal(buildCondition([{ field: '{101}:email', cond: 'not_empty' }], 'all', t).condition.fields[0].field, 'email');
    assert.match(buildCondition([{ field: '{%7:email%}', cond: 'not_empty' }], 'all', t).error, /only the trigger's own fields/);
});

test('create_bundle + create_steps: a batch with refs is written in order, the response has the map', async () => {
    const { handlers, writes, bundle } = setup();

    const created = await handlers.create_bundle({ title: 'FB → HubSpot' });
    assert.equal(created.data.bundleId, 50);
    assert.equal(writes[0].body.createByMCP, true);

    const res = await handlers.create_steps({ bundleId: 50, steps: [
        { type: 23011, credentialId: 5, ref: 'lead' },
        { type: 555, after: 'lead', credentialId: 6 },
        { type: 556 },
    ] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(res.data.created.map((c) => c.step), ['Lead Ad', 'Create contact', 'Update contact']);
    assert.deepEqual([...bundle.steps].sort((a, b) => a.level - b.level).map((s) => s.triggerActionId), [23011, 555, 556]);
    const posts = writes.filter((w) => w.path === '/bundle/data');
    assert.equal(posts[1].body.prevDataId, posts.length && res.data.created[0].id);
    assert.equal(res.data.branches[0].steps.length, 3);
});

test('create_steps: a write fails mid-batch, what was created is rolled back', async () => {
    const { handlers, bundle } = setup({ failOnType: 556 });
    const res = await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }, { type: 555 }, { type: 556 }] });

    assert.equal(res.ok, false);
    assert.match(res.errors[0], /step #3 .*Invalid credentials.*rolled back/);
    assert.equal(bundle.steps.length, 0);
});

test('someone else\'s automation: without confirmation only the plan, nothing is written', async () => {
    const { handlers, writes } = setup({ own: false });
    const res = await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }] });

    assert.equal(res.data.needsConfirmation, true);
    assert.equal(res.data.willCreate[0].step, 'Lead Ad');
    assert.equal(writes.length, 0);

    const yes = await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }], confirmed: true });
    assert.equal(yes.ok, true);
});

test('router and branches: branch with a condition, step into the branch, deleting a branch shows the steps lost', async () => {
    const { handlers, branches, bundle } = setup();
    await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011, ref: 't' }, { type: 1068, ref: 'r' }] });
    const router = bundle.steps.find((s) => s.triggerActionId === 1068);

    const branch = await handlers.manage_branches({
        action: 'create', bundleId: 50, routerStepId: router.id, title: 'Has email',
        conditions: [{ field: `{%${bundle.steps[0].id}:email%}`, cond: 'not_empty' }],
    });
    assert.equal(branch.ok, true, JSON.stringify(branch.errors));
    assert.equal(branches.at(-1).condition.fields[0].cond, 11);
    assert.equal(branches.at(-1).condition.fields[0].field, `{${bundle.steps[0].id}}:email`);

    const inBranch = await handlers.create_steps({ bundleId: 50, steps: [{ type: 555, branchId: branch.data.branchId }] });
    assert.equal(inBranch.ok, true, JSON.stringify(inBranch.errors));

    const notRouter = await handlers.manage_branches({ action: 'create', bundleId: 50, routerStepId: bundle.steps[0].id, title: 'x' });
    assert.match(notRouter.errors[0], /can only be added to a Branching step/);

    const del = await handlers.manage_branches({ action: 'delete', bundleId: 50, branchId: branch.data.branchId });
    assert.equal(del.data.needsConfirmation, true);
    assert.equal(del.data.stepsDeleted.length, 1);

    const done = await handlers.manage_branches({ action: 'delete', bundleId: 50, branchId: branch.data.branchId, confirmed: true });
    assert.equal(done.data.deletedBranch, branch.data.branchId);
});

test('manage_branches: a batch of branches in one call, in order; duplicate names are rejected', async () => {
    const { handlers, branches, bundle, writes } = setup();
    await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }, { type: 1068 }] });
    const router = bundle.steps.find((s) => s.triggerActionId === 1068);
    const tag = `{%${bundle.steps[0].id}:status%}`;

    const dup = await handlers.manage_branches({ action: 'create', bundleId: 50, routerStepId: router.id, branches: [{ title: 'New' }, { title: 'new' }] });
    assert.match(dup.errors[0], /already has a branch/);

    const before = writes.length;
    const res = await handlers.manage_branches({
        action: 'create', bundleId: 50, routerStepId: router.id,
        branches: [
            { title: 'New', conditions: [{ field: tag, cond: 'equals', value: 'NEW' }] },
            { title: 'Open', conditions: [{ field: tag, cond: 'equals', value: 'OPEN' }] },
            { title: 'Otherwise', conditions: [] },
        ],
    });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(res.data.created.map((c) => c.title), ['New', 'Open', 'Otherwise']);
    const posts = writes.slice(before).filter((w) => w.path === '/bundle/50/branches');
    assert.equal(posts.length, 3);
    assert.equal(posts[1].body.prevBranchId, res.data.created[0].branchId);
    assert.equal(posts[2].body.prevBranchId, res.data.created[1].branchId);
    assert.deepEqual(branches.at(-1).condition, []);

    const again = await handlers.manage_branches({ action: 'create', bundleId: 50, routerStepId: router.id, branches: [{ title: 'Open' }] });
    assert.match(again.errors[0], /already has a branch "Open"/);
});

test('delete_steps: own automation, no questions, deletes from the end of the branch', async () => {
    const { handlers, writes, bundle } = setup();
    await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }, { type: 555 }, { type: 556 }] });
    const [t, a, b] = [...bundle.steps].sort((x, y) => x.level - y.level).map((s) => s.id);

    const res = await handlers.delete_steps({ bundleId: 50, ids: [a, b] });
    assert.deepEqual(res.data.done.map((d) => d.id), [b, a]);
    assert.deepEqual(bundle.steps.map((s) => s.id), [t]);
    assert.equal(writes.filter((w) => w.path.startsWith('/bundle/data/delete')).length, 2);
});

test('credentialIndex: a connection id is not unique; the app + id pair is checked', () => {
    // A real case: 640 exists both for Webhook (38) and for app 194.
    const index = credentialIndex([{ id: 640, partnerId: 38 }, { id: 640, partnerId: 194 }, { id: 7, partnerId: 194 }]);
    assert.equal(index.check(38, 640), null);
    assert.equal(index.check(194, 640), null);
    assert.match(index.check(38, 7), /another app \(194\)/);
    assert.match(index.check(38, 999), /no such connection/);
});

test('create_steps: an app from several similar ones only after the user chooses (chosenApps)', async () => {
    const { handlers, bundle } = setup({ partners: { 10055: 'HubSpot', 10056: 'HubSpot CRM' } });

    const found = await handlers.search_catalog({ query: 'hubspot' });
    assert.match(found.data.apps.choose, /chosenApps/);

    // The model chose on its own: the server does not write and lists the options.
    const refused = await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }, { type: 555 }] });
    assert.equal(refused.ok, false);
    assert.match(refused.errors.join(' '), /"HubSpot" \(10055\).*"HubSpot CRM" \(10056\).*The user has not chosen/);
    assert.equal(bundle.steps.length, 0);

    // The user chose: it goes through, and the choice is remembered afterwards.
    const done = await handlers.create_steps({ bundleId: 50, steps: [{ type: 23011 }, { type: 555 }], chosenApps: [10055] });
    assert.equal(done.ok, true);
    const again = await handlers.create_steps({ bundleId: 50, steps: [{ type: 556 }] });
    assert.equal(again.ok, true);
});
