/**
 * Code steps (JavaScript 223004, Python 305000): get_steps shows the code, inputs and outputs;
 * update_steps edits them in one write without losing references from the following steps.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionLog } from '@albato/mcp-core/state';

import { assigns, customFieldsView, fieldKey } from '../src/customFields.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';
import { applyStepPut, cfVar } from './fixtures/custom-fields-api.mjs';

const respond = (data, status = 200) => new Response(JSON.stringify(status < 400 ? { success: true, data } : { success: false, errors: data }), { status });

// Keys as in the frontend: md5("fieldsOut_finalMessage") is a real key.
const OUT = 'cf__fbbb4336d0637b83734e2914080e7814';
const IN = fieldKey('who', 'fieldsIn');

const setup = ({ language = 'javascript' } = {}) => {
    const codeType = language === 'python' ? 305000 : 223004;
    const steps = [
        { id: 201, branchId: 1, level: 0, type: 1, partnerId: 222, triggerActionId: 222001, triggerAction: { label: 'Start', variables: [
            { name: 'date', label: 'Date', type: 1, value: null },
        ] } },
        { id: 202, branchId: 1, level: 1, type: 2, partnerId: language === 'python' ? 305 : 223, triggerActionId: codeType,
            data: { code: 'const finalMessage = "hi " + who;' },
            triggerAction: { label: 'Run code',
                customFieldGroups: [{ name: 'fieldsIn', label: 'Input data', isEditable: true }, { name: 'fieldsOut', label: 'Output data', isEditable: false }],
                rowSections: [],
                variables: [cfVar('fieldsIn', 'who', IN, '{%201:date%}'), cfVar('fieldsOut', 'finalMessage', OUT)] } },
        { id: 203, branchId: 1, level: 2, type: 2, partnerId: 33114, triggerActionId: 10052148, triggerAction: { label: 'Send message', variables: [
            { name: 'text', label: 'Text', type: 1, value: `{%202:${OUT}%}`, isRequired: true },
        ] } },
    ];
    const bundle = { id: 80, title: 'Code', status: 0, steps: steps.map(({ triggerAction, ...s }) => s) };
    const puts = [];

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [bundle] }] }],
        extra: ({ path, u, init }) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (path === '/bundle' && init.method === 'GET') return respond([{ ...bundle, mainBranch: { id: 1, childBranches: [] } }]);
            if (path === '/bundle/data' && init.method === 'GET')
            {
                const wanted = u.searchParams.getAll('filter[id][in][]').map(Number);
                return respond(structuredClone(steps.filter((s) => !wanted.length || wanted.includes(s.id)).map((s) => ({ ...s, bundleId: 80 }))));
            }
            const prev = /^\/bundle\/80\/steps\/(\d+)\/prev-step-fields$/.exec(path);
            if (prev)
            {
                const me = steps.find((s) => s.id === Number(prev[1]));
                return respond(steps.filter((s) => s.level < me.level).map((s) => ({ id: s.id, variables: s.triggerAction.variables.map(({ name, label }) => ({ name, label, value: null })) })));
            }
            const put = /^\/bundle\/data\/(\d+)$/.exec(path);
            if (put && init.method === 'PUT')
            {
                const id = Number(put[1]);
                puts.push({ id, body });
                const problem = applyStepPut(steps.find((s) => s.id === id), body);
                return problem ? respond([problem], 400) : respond({ id });
            }
            return null;
        },
    });

    const session = createSessionLog();
    session.record({ kind: 'bundle', id: 80 });
    const { handlers } = createTools({ client: api.client, state: { audit: { write() {} }, session } });
    return { handlers, puts, steps };
};

test('get_steps: a code step has codeStep with the full code, inputs and outputs; they are not in the general fields', async () => {
    const { handlers } = setup();
    const res = await handlers.get_steps({ ids: [202], bundleId: 80 });
    const step = res.data.steps[0];

    assert.equal(step.codeStep.language, 'javascript');
    assert.equal(step.codeStep.code, 'const finalMessage = "hi " + who;');
    assert.deepEqual(step.codeStep.inputs, [{ name: 'who', type: 'string', key: IN, value: '{%201:date%}' }]);
    assert.deepEqual(step.codeStep.outputs, [{ name: 'finalMessage', type: 'string', key: OUT, tag: `{%202:${OUT}%}` }]);
    assert.equal(step.codeStep.outputsNotAssigned, undefined);
    assert.equal(step.fields.length, 0);
    assert.equal(step.staticCustomFields, undefined);
});

test('update_steps: code, a new input, an output rename — the key follows the new name, the next step\'s reference is rewritten', async () => {
    const { handlers, puts, steps } = setup();
    const code = 'const days = 3;\nlet message = `${who}: ${days}`;';
    const res = await handlers.update_steps({ bundleId: 80, steps: [{
        id: 202,
        code,
        inputs: [{ name: 'who' }, { name: 'count', type: 'int', value: 5 }],
        outputs: [{ name: 'message', from: 'finalMessage' }],
    }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('message', 'fieldsOut');
    // First the step with the rename (the key appears), then the step with the reference.
    assert.deepEqual(puts.map((p) => p.id), [202, 203]);
    const { customFields, data } = puts[0].body;
    assert.deepEqual(Object.keys(customFields), ['v', 'rs']);
    assert.deepEqual(customFields.v.fieldsOut.map((f) => [f.name, f.code]), [['message', NEW]]);
    const countKey = fieldKey('count', 'fieldsIn');
    assert.deepEqual(customFields.v.fieldsIn.map((f) => [f.name, f.code, f.valueType]), [['who', IN, 1], ['count', countKey, 2]]);
    assert.deepEqual(data, { code, [countKey]: '5' });
    assert.deepEqual(puts[1].body, { data: { text: `{%202:${NEW}%}` } });
    assert.deepEqual(res.data.rewired.steps, [{ id: 203, step: 'Send message', fields: [{ field: 'text', before: `{%202:${OUT}%}`, after: `{%202:${NEW}%}` }] }]);

    const view = res.data.steps[0].codeStep;
    assert.equal(view.code, code);
    assert.deepEqual(view.inputs.map((i) => [i.name, i.type, i.value ?? null]), [['who', 'string', '{%201:date%}'], ['count', 'int', '5']]);
    assert.deepEqual(view.outputs.map((o) => [o.name, o.key]), [['message', NEW]]);
    assert.equal(steps[2].triggerAction.variables[0].value, `{%202:${NEW}%}`);

    // Revert restores both the key and the reference.
    const back = await handlers.update_steps({ bundleId: 80, revert: res.data.applyId });
    assert.equal(back.data.results.every((r) => r.restored), true);
    assert.equal(steps[2].triggerAction.variables[0].value, `{%202:${OUT}%}`);
    assert.deepEqual(steps[1].triggerAction.variables.filter((v) => v.field.group === 'fieldsOut').map((v) => v.name), [OUT]);
});

test('update_steps: renaming an input moves its value to the new key', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, inputs: [{ name: 'person', from: 'who' }] }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const NEW = fieldKey('person', 'fieldsIn');
    assert.deepEqual(puts[0].body.customFields.v.fieldsIn.map((f) => f.code), [NEW]);
    assert.deepEqual(puts[0].body.data, { [NEW]: '{%201:date%}' });
    assert.deepEqual(res.data.steps[0].codeStep.inputs, [{ name: 'person', type: 'string', key: NEW, value: '{%201:date%}' }]);
});

test('update_steps: code only — one write without customFields; warnings about outputs and fetch', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'fetch("https://x"); const other = 1;' }] });

    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].body, { data: { code: 'fetch("https://x"); const other = 1;' } });
    const text = res.data.warnings.join('\n');
    assert.match(text, /finalMessage/);
    assert.match(text, /fetch does not work/);
});

test('update_steps: a referenced output cannot be removed; names are identifiers; nothing is written', async () => {
    const { handlers, puts } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{
        id: 202,
        inputs: [{ name: 'my field' }, { name: 'class' }],
        outputs: [{ name: 'other' }],
    }] });

    assert.equal(res.ok, false);
    const text = res.errors.join('\n');
    assert.match(text, /"my field".*identifier/);
    assert.match(text, /"class".*identifier/);
    assert.equal(puts.length, 0);

    const used = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, outputs: [{ name: 'other' }] }] });
    assert.match(used.errors.join('\n'), /"finalMessage" \(outputs\) is used in steps 203/);
});

test('update_steps: code on a regular step — an error', async () => {
    const { handlers } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 203, code: 'x = 1' }] });
    assert.match(res.errors[0], /only for JavaScript and Python steps/);
});

test('python: an output is not assigned — a warning that the step crashes', async () => {
    const { handlers } = setup({ language: 'python' });
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'x = who.upper()' }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.match(res.data.warnings.join('\n'), /Python an unassigned output crashes the step/);
});

test('assigns: assignment is detected in different forms', () => {
    assert.equal(assigns('javascript', 'const a = 1', 'a'), true);
    assert.equal(assigns('javascript', 'a += 2', 'a'), true);
    assert.equal(assigns('javascript', 'const { a, b } = obj;', 'b'), true);
    assert.equal(assigns('javascript', 'if (a == 1) {}', 'a'), false);
    assert.equal(assigns('javascript', 'x.a = 1', 'a'), false);
    assert.equal(assigns('javascript', 'const ab = 1', 'a'), false);
    assert.equal(assigns('python', 'a = 1', 'a'), true);
    assert.equal(assigns('python', 'b, a = 1, 2', 'a'), true);
    assert.equal(assigns('python', 'if a == 1:\n    pass', 'a'), false);
    assert.equal(assigns('python', 'y = a', 'a'), false);
});

test('customFieldsView: a legacy JS step — the code is readable, editing inputs is marked as unavailable', () => {
    const { view } = customFieldsView({ id: 5, triggerActionId: 223002, data: { code: 'x' }, triggerAction: { variables: [] } });
    assert.equal(view.codeStep.code, 'x');
    assert.match(view.codeStep.legacy, /not editable/);
});

test('python: imports outside the allowlist and network modules — warnings; allowed ones — silent', async () => {
    const { handlers } = setup({ language: 'python' });
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'import json, re\nfrom datetime import datetime\nimport pandas as pd\nimport requests\nfinalMessage = json.dumps({})' }] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const text = (res.data.warnings ?? []).join('\n');
    assert.match(text, /requests: network/);
    assert.match(text, /modules pandas are not in the Python sandbox allowlist/);
    assert.doesNotMatch(text, /json|datetime|\bre\b/);
});

test('javascript: require/import — a warning', async () => {
    const { handlers } = setup();
    const res = await handlers.update_steps({ bundleId: 80, steps: [{ id: 202, code: 'const _ = require("lodash");\nconst finalMessage = "x";' }] });
    assert.match(res.data.warnings.join('\n'), /require\/import/);
});
