/**
 * Mapping. The model writes in a human-friendly way; the server translates it into tags and does not let
 * garbage be written; a batch is either written in full or restored to how it was.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { checkField, resolveValue } from '../src/mapping.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

const prevOf = (stepId, fields) => ({
    stepId,
    fields: new Map(fields.map(([name, label]) => [name, { name, label }])),
    byLabel: new Map(fields.map(([name, label]) => [label.toLowerCase(), name])),
});

test('resolveValue: references by name and label, trigger, concatenation, system tags', () => {
    const prev = [prevOf(1, [['email', 'Email'], ['first_name', 'First name']]), prevOf(2, [['id', 'Contact ID']])];

    assert.equal(resolveValue('{1.email}', { prev, triggerId: 1 }).value, '{%1:email%}');
    assert.equal(resolveValue('{trigger.First name}', { prev, triggerId: 1 }).value, '{%1:first_name%}');
    assert.equal(resolveValue('Name: {1.first_name}, id {2.Contact ID} {%_year_%}', { prev, triggerId: 1 }).value,
        'Name: {%1:first_name%}, id {%2:id%} {%_year_%}');
    assert.equal(resolveValue(null, { prev }).value, '');
    assert.equal(resolveValue(42, { prev }).value, '42');

    // Braces in plain text are not references: email templates and JSON pass as is.
    const literal = resolveValue('Order {order.id}, {"a.b": 1}, {user.name} — {1.email}', { prev, triggerId: 1 });
    assert.deepEqual(literal.errors, []);
    assert.equal(literal.value, 'Order {order.id}, {"a.b": 1}, {user.name} — {%1:email%}');

    const bad = resolveValue('{1.phone} {9.x} {%1:nope%}', { prev, triggerId: 1 });
    assert.equal(bad.errors.length, 3);
    assert.match(bad.errors[0], /has no field "phone"/);
    assert.match(bad.errors[1], /step 9 does not come before/);
});

test('checkField: list by label → key, multi-select, constant types', () => {
    const list = { name: 'stage', type: 1, data: [{ key: '10', label: 'New' }, { key: '20', label: 'In progress' }], dataReplace: true };
    assert.equal(checkField(list, 'in progress').value, '20');
    assert.match(checkField(list, 'Closed').errors[0], /is not in the list.*10 \(New\)/);
    assert.equal(checkField({ ...list, keyAppendComma: true }, 'New, 20').value, '10,20');
    assert.equal(checkField(list, '{%1:stage%}').warnings.length, 1);

    assert.match(checkField({ name: 'n', type: 2 }, '1.5').errors[0], /integer/);
    assert.equal(checkField({ name: 'n', type: 2 }, '{%1:x%}').errors.length, 0);
    assert.match(checkField({ name: 'b', type: 9 }, 'maybe').errors[0], /true\/false or 1\/0/);
    assert.equal(checkField({ name: 'b', type: 9 }, 'TRUE').errors.length, 0);
    assert.equal(checkField({ name: 'b', type: 4 }, '0').errors.length, 0);
});

/** An automation of a trigger and an action; the backend rejects a step write if fail[id] is set. */
const setup = ({ status = 0, own = true, failOn = null } = {}) => {
    const steps = [
        { id: 101, branchId: 1, level: 0, type: 1, partnerId: 23, triggerActionId: 23011, triggerAction: { label: 'Lead Ad', filter: [], variables: [
            { name: 'email', label: 'Email', type: 1, value: null }, { name: 'name', label: 'Full name', type: 1, value: null },
        ] } },
        { id: 102, branchId: 1, level: 1, type: 2, partnerId: 10055, triggerActionId: 555, credentialId: null, triggerAction: { label: 'Create contact', variables: [
            { name: 'email', label: 'Email', type: 1, value: 'old@x', isRequired: true },
            { name: 'stage', label: 'Lifecycle stage', type: 1, value: null, data: [], dataReplace: true },
            { name: 'age', label: 'Age', type: 2, value: null },
            { name: '__cw__pipeline', label: 'Pipeline', type: 1, value: '1' },
        ] } },
        { id: 103, branchId: 1, level: 2, type: 2, partnerId: 10055, triggerActionId: 556, triggerAction: { label: 'Update contact', variables: [{ name: 'note', label: 'Note', type: 1, value: 'keep' }] } },
    ];
    const bundle = { id: 60, title: 'Mapping', status, steps: steps.map(({ triggerAction, ...s }) => s) };
    const puts = [];

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: { id: 1, childBranches: [] } }]);
            if (path === '/bundle/data' && init.method === 'GET')
            {
                const wanted = u.searchParams.getAll('filter[id][in][]').map(Number);
                return respond(steps.filter((s) => !wanted.length || wanted.includes(s.id)).map((s) => ({ ...s, bundleId: 60 })));
            }
            const prev = /^\/bundle\/60\/steps\/(\d+)\/prev-step-fields$/.exec(path);
            if (prev)
            {
                const me = steps.find((s) => s.id === Number(prev[1]));
                return respond(steps.filter((s) => s.level < me.level).map((s) => ({ id: s.id, variables: s.triggerAction.variables.map(({ name, label }) => ({ name, label, value: null })) })));
            }
            if (path === '/bundle/data/var-enum-items/102') return respond([{ key: 'lead', label: 'Lead' }, { key: 'customer', label: 'Customer' }]);
            if (path === '/credentials/list') return respond([{ id: 6, partnerId: 10055 }, { id: 5, partnerId: 23 }, { id: 6, partnerId: 23 }]);
            const put = /^\/bundle\/data\/(\d+)$/.exec(path);
            if (put && init.method === 'PUT')
            {
                const id = Number(put[1]);
                puts.push({ id, body });
                if (failOn === id) return respond(['Invalid credentials'], 400);
                const st = steps.find((s) => s.id === id);
                for (const [k, v] of Object.entries(body.data ?? {})) st.triggerAction.variables.find((x) => x.name === k).value = v;
                if (body.title !== undefined) st.title = body.title;
                return respond({ id });
            }
            return null;
        },
    });

    const session = createSessionLog();
    if (own) session.record({ kind: 'bundle', id: 60 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, puts, steps };
};

test('update_steps: references → tags, list by label → key, response has steps after the write and applyId', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 60, steps: [{
        id: 102,
        fields: { Email: '{trigger.email}', stage: 'Customer', Age: 30 },
        credentialId: 6, onError: 'ignore', title: 'Contact',
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(puts[0].body.data, { email: '{%101:email%}', stage: 'customer', age: '30' });
    assert.equal(puts[0].body.credentialId, 6);
    assert.equal(puts[0].body.errorHandlingType, 1);
    assert.match(res.data.applyId, /^apply_/);
    assert.equal(res.data.steps[0].fields.find((f) => f.name === 'email').value, '{%101:email%}');
});

test('update_steps: errors are collected across the whole batch, nothing is written', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 60, steps: [
        { id: 102, fields: { email: '{103.note}', age: 'many', __cw__pipeline: '2', phone: 'x' }, credentialId: 5 },
        { id: 999 },
    ] });

    assert.equal(res.ok, false);
    const text = res.errors.join('\n');
    assert.match(text, /step 103 does not come before/);
    assert.match(text, /integer/);
    assert.match(text, /connection wizard answer/);
    assert.match(text, /no field "phone"/);
    assert.match(text, /another app/);
    assert.match(text, /999.*not in automation/);
    assert.equal(puts.length, 0);
});

test('update_steps: a running automation is refused before writing', async () => {
    const { handlers, puts } = setup({ status: 1 });
    const res = await handlers.update_steps({ bundleId: 60, steps: [{ id: 102, title: 'x' }] });
    assert.match(res.errors[0], /only for a stopped one/);
    assert.equal(puts.length, 0);
});

test('update_steps: the second write fails, the first is restored; revert rolls back a successful batch', async () => {
    const failing = setup({ failOn: 103 });
    const res = await failing.handlers.update_steps({ bundleId: 60, steps: [
        { id: 102, fields: { email: 'new@x' } },
        { id: 103, fields: { note: 'changed' } },
    ] });
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /What was already written has been restored: 102/);
    assert.equal(failing.steps[1].triggerAction.variables[0].value, 'old@x');

    const okSetup = setup();
    const done = await okSetup.handlers.update_steps({ bundleId: 60, steps: [{ id: 102, fields: { email: 'new@x' } }] });
    assert.equal(okSetup.steps[1].triggerAction.variables[0].value, 'new@x');
    const back = await okSetup.handlers.update_steps({ bundleId: 60, revert: done.data.applyId });
    assert.equal(back.data.results[0].restored, true);
    assert.equal(okSetup.steps[1].triggerAction.variables[0].value, 'old@x');
});

test('update_steps: trigger filter, and someone else\'s automation needs confirmation', async () => {
    const { handlers, puts } = setup({ own: false });
    const ask = await handlers.update_steps({ bundleId: 60, steps: [{ id: 101, filter: [{ field: 'email', cond: 'not_empty' }] }] });
    assert.equal(ask.data.needsConfirmation, true);
    assert.equal(puts.length, 0);

    await handlers.update_steps({ bundleId: 60, steps: [{ id: 101, filter: [{ field: 'email', cond: 'not_empty' }] }], confirmed: true });
    assert.deepEqual(puts[0].body.data2, { type: 'group', op: 1, fields: [{ type: 'cond', field: 'email', cond: 11, value: '' }] });

    // A tag on a trigger field → the field name: the trigger filter checks the record by key.
    await handlers.update_steps({ bundleId: 60, steps: [{ id: 101, filter: [{ field: '{%101:email%}', cond: 'equals', value: 'a@b.c' }] }], confirmed: true });
    assert.equal(puts[1].body.data2.fields[0].field, 'email');

    const notTrigger = await handlers.update_steps({ bundleId: 60, steps: [{ id: 102, filter: [] }], confirmed: true });
    assert.match(notTrigger.errors[0], /only for the trigger/);
});
