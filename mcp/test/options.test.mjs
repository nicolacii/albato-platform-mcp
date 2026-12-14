/**
 * Step lists and custom fields: options in get_steps, creating an item and a custom field — with confirmation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

const CREATOR = { title: 'New stage', variables: [{ name: 'name', label: 'Name', isRequired: true }, { name: 'color', label: 'Color', data: [{ key: 'red', label: 'Red' }] }] };

const setup = () => {
    const stages = [{ key: 's1', label: 'New' }, { key: 's2', label: 'In progress' }];
    const step = {
        id: 102, bundleId: 10, level: 1, type: 2, partnerId: 10055, triggerActionId: 555,
        triggerAction: {
            label: 'Create deal',
            variables: [
                { name: 'stage', label: 'Stage', type: 1, value: null, data: [], dataReplace: true, canBeUpdated: true, creator: CREATOR },
                { name: 'currency', label: 'Currency', type: 1, value: null, data: [{ key: 'USD', label: 'US dollar' }], dataReplace: true },
                { name: 'title', label: 'Title', type: 1, value: null },
            ],
            customVariablesSets: [{ name: 'dealFields', title: 'Deal fields', variables: { cf_1: { name: 'cf_1' } },
                creator: { title: 'New field', variables: [{ name: 'label', label: 'Label', isRequired: true }] } }],
        },
    };
    const calls = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 10, title: 'B', status: 0, steps: [] }] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            calls.push({ method: init.method, path, body, expand: u.searchParams.get('expand') });
            if (path === '/bundle/data' && init.method === 'GET') return respond([step]);
            if (path === '/bundle/data/var-enum-items/102') return respond(stages);
            if (path === '/bundle/data/create-var-enum-item/102')
            {
                stages.push({ key: 's3', label: body.item.name });
                return respond({ result: 2, variable: { name: 'stage', data: stages } });
            }
            if (path === '/bundle/data/update-var-enum/102') return respond({ result: 'success', items: stages });
            if (path === '/bundle/data/create-custom-field/102') return respond({ result: 2 });
            if (path === '/bundle/data/update-custom-vars/102') return respond({ result: 'success', items: [{ name: 'cf_1', label: 'Source' }] });
            return null;
        },
    });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} } } });
    return { handlers, calls };
};

test('get_steps options: static and dynamic options, "can create", custom field sets', async () => {
    const { handlers, calls } = setup();
    const res = await handlers.get_steps({ ids: [102], bundleId: 10, expand: ['options'] });
    const { options } = res.data.steps[0];

    const stage = options.fields.find((f) => f.field === 'stage');
    assert.deepEqual(stage.options, [{ key: 's1', label: 'New' }, { key: 's2', label: 'In progress' }]);
    assert.equal(stage.dynamic, true);
    assert.equal(stage.refreshable, true);
    assert.deepEqual(stage.canCreate.fields.map((f) => f.name), ['name', 'color']);
    assert.deepEqual(options.fields.find((f) => f.field === 'currency').options, [{ key: 'USD', label: 'US dollar' }]);
    assert.equal(options.fields.some((f) => f.field === 'title'), false);
    assert.deepEqual(options.customFieldSets[0], { set: 'dealFields', title: 'Deal fields', fields: 1, canCreate: { title: 'New field', fields: [{ name: 'label', label: 'Label', required: true }] } });
    assert.match(calls.find((c) => c.path === '/bundle/data').expand, /customVariablesSets/);
});

test('create_item: field check before writing, confirmation, the response has the created item and a hint', async () => {
    const { handlers, calls } = setup();

    const bad = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { color: 'blue' } });
    assert.match(bad.errors.join('\n'), /"name" is required/);
    assert.match(bad.errors.join('\n'), /blue is not among red \(Red\)/);

    const ask = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { name: 'Postponed' } });
    assert.equal(ask.data.needsConfirmation, true);
    assert.equal(calls.some((c) => c.path.includes('create-var-enum-item')), false);

    const done = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'Stage', item: { name: 'Postponed' }, confirmed: true });
    assert.deepEqual(done.data.created, [{ key: 's3', label: 'Postponed' }]);
    assert.match(done.data.next, /"stage": "s3"/);
    assert.deepEqual(calls.find((c) => c.path.includes('create-var-enum-item')).body, { varName: 'stage', item: { name: 'Postponed' } });

    const noCreator = await handlers.step_options({ action: 'create_item', stepId: 102, bundleId: 10, field: 'currency', item: {} });
    assert.match(noCreator.errors[0], /does not add/);
});

test('refresh and custom fields: refreshing without confirmation, creating a field — with confirmation', async () => {
    const { handlers, calls } = setup();

    const refreshed = await handlers.step_options({ action: 'refresh', stepId: 102, bundleId: 10, field: 'stage' });
    assert.equal(refreshed.data.items.length, 2);
    const noRefresh = await handlers.step_options({ action: 'refresh', stepId: 102, bundleId: 10, field: 'currency' });
    assert.match(noRefresh.errors[0], /cannot refresh/);

    const fields = await handlers.step_options({ action: 'refresh_fields', stepId: 102, bundleId: 10, set: 'Deal fields' });
    assert.deepEqual(fields.data.fields, [{ name: 'cf_1', label: 'Source' }]);

    const ask = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, set: 'dealFields', item: { label: 'UTM' } });
    assert.equal(ask.data.needsConfirmation, true);
    const done = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, set: 'dealFields', item: { label: 'UTM' }, confirmed: true });
    assert.equal(done.data.result, 'created');
    assert.deepEqual(calls.find((c) => c.path.includes('create-custom-field')).body, { name: 'dealFields', item: { label: 'UTM' } });

    const noSet = await handlers.step_options({ action: 'create_field', stepId: 102, bundleId: 10, item: {} });
    assert.match(noSet.errors[0], /dealFields "Deal fields"/);
});
