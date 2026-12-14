/**
 * Field mapping and step settings: update_steps.
 *
 * The model decides what maps to what. The server's job is to accept a human-friendly format,
 * translate it into backend tags and not let garbage be written:
 *   - "{123.email}", "{123.Email}" (by label), "{trigger.email}", "{123.rows.price}" are references to
 *     fields of previous steps → {%123:email%}; ready-made {%…%} tags and system ones like {%_year_%} pass as is;
 *   - the field exists, is not internal and not read-only; the source is a previous step;
 *   - a list value is one of the allowed ones (a label is translated into its key), multi-select is comma-separated;
 *   - a constant fits the type (integer, decimal, boolean);
 *   - the automation is stopped, otherwise the backend will not accept the edit.
 *
 * Batch: everything is validated before writing; writes go step by step; "how it was" is saved before each write.
 * If a write fails mid-batch, what was already written is restored. A successful batch can be
 * rolled back later: update_steps {revert: applyId} (kept for 30 minutes).
 */

import { createShelf } from '@albato/mcp-core/state';

import { BUNDLE_STATUS, label } from './statuses.mjs';
import { buildCondition, credentialIndex } from './build.mjs';
import { CUSTOM_EDIT_KEYS, planCustomEdit, planRewires, referencesTo, refPattern, rewriteDeep } from './customFields.mjs';

const isCustomEdit = (edit) => CUSTOM_EDIT_KEYS.some((k) => edit[k] !== undefined);

export const MAX_STEP_EDITS = 100;

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

/** Variable types (VarType). */
export const VAR_TYPE = {
    1: 'string', 2: 'integer', 3: 'decimal', 4: 'boolean', 5: 'date and time', 6: 'phone', 7: 'file',
    8: 'date', 9: 'boolean', 100: 'array',
};

const ON_ERROR = { stop: 0, ignore: 1, goto: 2 };

/**
 * "Find or create" without built-in duplicate search: built from steps. Far from every action has
 * built-in search, and its absence does not mean it cannot be done: the app usually has separate
 * search, create and update actions.
 */
export const FIND_OR_CREATE_STEPS =
    'This action has no built-in duplicate search; "find and update, otherwise create" is built from steps: ' +
    'the app\'s search action (Find/Search/Get: search_catalog {appIds}) → Branching (1068) with branches: ' +
    '"found" (condition not_empty on the id from the search) → update action, "otherwise" → create action. ' +
    'Test what the search returns when it finds nothing: empty goes to the "otherwise" branch; an error means set onError: "ignore" on the search.';

/** What to do with a duplicate only for actions with isDupActionApplicable. */
export const ON_DUPLICATE = { none: 1, skip: 2, update_or_create: 3, update_only: 4 };

const TAG = /\{%[^%]+%\}/g;
/**
 * A reference in curly braces: {123.email}, {trigger.Email}, {123.rows.price}. It is a reference only if
 * the left part is a number or trigger: anything else in braces ({order.id} in an email template, JSON) is plain text.
 */
const REF = /\{(?!%)\s*(\d+|trigger)\.([^{}]+?)\s*\}/g;

const hasTags = (value) => typeof value === 'string' && /\{%[^%]+%\}/.test(value);

/** The backend writes row sections as a three-part tag; prev-step-fields does not return their fields. */
const splitPath = (path) => String(path).split('.').map((x) => x.trim()).filter(Boolean);

/**
 * Field value in the model's format → string for the backend.
 * prev: [{stepId, fields: Map(name → {name, label}), byLabel: Map(lowercase label → name)}],
 * triggerId: the trigger id (for {trigger.x}). Returns {value, refs, errors, warnings}.
 */
export const resolveValue = (raw, { prev, triggerId }) => {
    const errors = [];
    const warnings = [];
    const refs = [];

    if (raw === null) return { value: '', refs, errors, warnings };
    if (typeof raw === 'number' || typeof raw === 'boolean') return { value: String(raw), refs, errors, warnings };
    if (typeof raw !== 'string') return { value: null, refs, errors: ['the value must be a string, number, boolean, or null (to clear)'], warnings };

    const value = raw.replace(REF, (all, stepPart, path) => {
        const stepId = stepPart === 'trigger' ? triggerId : Number(stepPart);
        if (!Number.isFinite(stepId)) { errors.push(`${all}: the automation has no trigger`); return all; }

        const source = prev.find((p) => p.stepId === stepId);
        if (!source) { errors.push(`${all}: step ${stepId} does not come before this step`); return all; }

        const parts = splitPath(path);
        if (parts.length === 2)
        {
            // Row section: {step.section.field}. prev-step-fields does not return section fields, so we do not check them.
            warnings.push(`${all}: a row section field; the server does not check that it exists`);
            refs.push({ stepId, field: parts.join(':') });
            return `{%${stepId}:${parts[0]}:${parts[1]}%}`;
        }

        const key = parts[0];
        const name = source.fields.has(key) ? key : source.byLabel.get(key.toLowerCase());
        if (!name)
        {
            errors.push(`${all}: step ${stepId} has no field "${key}"${suggest(key, [...source.fields.keys(), ...source.fields.values()].map((f) => (typeof f === 'string' ? f : f.label)))}`);
            return all;
        }
        refs.push({ stepId, field: name });
        return `{%${stepId}:${name}%}`;
    });

    // Ready-made tags: check those that point to a step and field; system ones ({%_year_%}) pass as is.
    for (const tag of value.match(TAG) ?? [])
    {
        const inner = tag.slice(2, -2);
        if (/^_.*_$/.test(inner)) continue;
        const [stepPart, ...rest] = inner.split(':');
        const stepId = Number(stepPart);
        if (!Number.isFinite(stepId)) { warnings.push(`${tag}: unusual tag, passed as is`); continue; }
        if (refs.some((r) => r.stepId === stepId && r.field === rest.join(':'))) continue;

        const source = prev.find((p) => p.stepId === stepId);
        if (!source) { errors.push(`${tag}: step ${stepId} does not come before this step`); continue; }
        if (rest.length === 1 && !source.fields.has(rest[0])) errors.push(`${tag}: step ${stepId} has no field "${rest[0]}"`);
        refs.push({ stepId, field: rest.join(':') });
    }

    return { value, refs, errors, warnings };
};

/** A constant (no tags) against the field's type and list. Returns {value, errors, warnings}. */
export const checkField = (variable, value, { enumItems = null } = {}) => {
    const errors = [];
    const warnings = [];
    const tagged = hasTags(value);
    let out = value;

    const items = Array.isArray(variable.data) && variable.data.length ? variable.data : enumItems;
    const multi = Boolean(variable.keyAppendComma || variable.keyPrependComma);

    if (items && items.length && value !== '' && !tagged)
    {
        const parts = multi ? String(value).split(',').map((x) => x.trim()).filter(Boolean) : [String(value)];
        const mapped = [];
        for (const part of parts)
        {
            const byKey = items.find((i) => String(i.key) === part);
            const byLabel = items.find((i) => String(i.label).toLowerCase() === part.toLowerCase());
            if (byKey) mapped.push(String(byKey.key));
            else if (byLabel) mapped.push(String(byLabel.key));
            else if (variable.dataReplace !== false)
            {
                errors.push(`"${part}" is not in the list. Allowed: ${items.slice(0, 15).map((i) => `${i.key} (${i.label})`).join(', ')}` +
                    `${items.length > 15 ? ` and ${items.length - 15} more` : ''}`);
            }
            else mapped.push(part);
        }
        out = mapped.join(',');
    }
    else if (items && items.length && tagged)
    {
        warnings.push('a list field is filled with a tag: the value will come from a previous step and must match a list key');
    }

    if (!tagged && value !== '' && !(items && items.length))
    {
        const t = Number(variable.type);
        if (t === 2 && !/^-?\d+$/.test(String(value).trim())) errors.push(`expects an integer, not "${value}"`);
        if (t === 3 && !Number.isFinite(Number(String(value).replace(',', '.')))) errors.push(`expects a number, not "${value}"`);
        if ((t === 4 || t === 9) && !/^(true|false|1|0)$/i.test(String(value).trim())) errors.push(`expects a boolean: true/false or 1/0, not "${value}"`);
        if ((t === 5 || t === 8) && Number.isNaN(Date.parse(String(value)))) warnings.push(`"${value}" does not look like a date; check the format`);
    }

    return { value: out, errors, warnings };
};

const suggest = (needle, pool) => {
    const n = String(needle).toLowerCase();
    const hits = [...new Set(pool.filter(Boolean).map(String))]
        .filter((x) => x.toLowerCase().includes(n) || n.includes(x.toLowerCase())).slice(0, 5);
    return hits.length ? `. Similar: ${hits.join(', ')}` : '';
};

export const createMappingTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, readSteps }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const own = (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId)));
    const applies = createShelf('apply');

    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;
        const answer = elicit ? await elicit({ message, title: 'Change' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'You did not build this automation in this session: show the plan to the user and call again with confirmed: true only after their explicit approval.',
        });
    };

    const definitions = [
        {
            name: 'update_steps',
            description:
                `Configure steps in a batch (up to ${MAX_STEP_EDITS}): fields (field mapping), title, isActive, credentialId, ` +
                'onError, filter (trigger conditions), onDuplicate + duplicateSearch + duplicateUpdate (duplicates for an action). A field value is a constant or references to fields of previous steps: ' +
                '"{123.email}", "{trigger.email}", "Name: {123.first} {123.last}"; null clears it; a list takes a key or ' +
                'a label. The whole batch is validated before writing; the response has the fields after the write and backend validation errors. ' +
                'JavaScript and Python steps: code is the code text, inputs and outputs are the full list of inputs and outputs ' +
                '[{name, type, from?, value?}] (an input value works like a field value). Static custom fields of any step (added by the user: ' +
                'parameters, headers, response fields, row section columns): staticCustomFields and staticCustomFieldsInSections. ' +
                'The automation must be stopped. revert: applyId rolls back a batch. Details: describe {topic: "mapping"}, code: describe {topic: "code"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('Automation ID'),
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                id: num('Step ID'),
                                fields: { type: 'object', description: '{field name or label: value}' },
                                title: str('Step name'),
                                isActive: bool('Step is active'),
                                credentialId: num('Connection of the same app'),
                                onError: { type: 'string', enum: ['stop', 'ignore', 'goto'] },
                                onErrorGoTo: num('onError goto: step id'),
                                filter: { type: 'array', items: { type: 'object' }, description: 'Trigger: [{field: trigger field name (or {%trigger id:field%}), cond, value}], [] means no filter' },
                                filterMatch: { type: 'string', enum: ['all', 'any'] },
                                onDuplicate: { type: 'string', enum: ['none', 'skip', 'update_or_create', 'update_only'], description: 'Action: what to do if the record already exists' },
                                duplicateSearch: { type: 'array', items: { type: 'string' }, description: 'Fields to search for a duplicate by' },
                                duplicateUpdate: { type: 'object', description: 'What to write into the duplicate found: {field: value}' },
                                code: str('JavaScript/Python step: the full code (replaces the previous code)'),
                                inputs: {
                                    type: 'array',
                                    items: { type: 'object' },
                                    description: 'JavaScript/Python step: ALL inputs, [{name, type?, from?, value?}]; name is the variable in the code, ' +
                                        'type: string, int, decimal, boolean, date, datetime, stringArray…; from is the old name when renaming (the key is new, references from other steps are rewritten); ' +
                                        'value is what to pass in: "{123.email}" or a constant. An input not named in the list is deleted',
                                },
                                staticCustomFields: {
                                    type: 'object',
                                    description: 'Static custom fields of the step: the ones the user adds themselves (parameters and headers of a custom request, response fields…), ' +
                                        'not the dynamic ones from the app API: {group: ALL fields of the group [{name, type?, from?, value?, children?}]}. ' +
                                        'Groups and fields: get_steps (staticCustomFields). value only for groups with mappable: true. ' +
                                        'Array of objects: type "arrayOfObjects" + children [{name, type?, value?}]. A field not named in the list is deleted. ' +
                                        'Renaming: {name, from}; the key is recalculated, references from other steps and branches are rewritten in the same batch',
                                },
                                staticCustomFieldsInSections: {
                                    type: 'object',
                                    description: 'Static custom fields of row sections: {section: {group: ALL fields [{name, type?, from?, value?}]}}. ' +
                                        'Sections and groups: get_steps (staticCustomFieldsInSections)',
                                },
                                outputs: {
                                    type: 'array',
                                    items: { type: 'object' },
                                    description: 'JavaScript/Python step: ALL outputs, [{name, type?, from?}]; the code assigns a variable with this name. ' +
                                        'Renaming goes through from (the key is new, the server rewrites references from later steps and branches); an output that is referenced cannot be deleted',
                                },
                            },
                            required: ['id'],
                        },
                    },
                    revert: str('applyId of the batch to roll back'),
                    dryRun: bool('Only validate and show what will be written'),
                    confirmed: bool('The user approved changing an automation you did not create'),
                },
                required: ['bundleId'],
            },
        },
    ];

    /** Everything needed for validation: the automation, steps with fields, fields of previous steps, connections. */
    const loadContext = async (bundleId, stepIds) => {
        const { scope, error } = await scopeOr({ bundleId });
        if (error) return { error };

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId } }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/data', query: { filter: { bundleId } }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'reading the automation', scope }) };
        const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
        if (!bundle) return { error: fail(`automation ${bundleId} not found`) };
        if (!steps.ok) return { error: explain(steps, { what: 'reading steps', scope }) };

        const byId = new Map(steps.data.map((s) => [Number(s.id), s]));
        const trigger = steps.data.find((s) => Number(s.type) === 1) ?? null;

        const prev = new Map();
        await Promise.all(stepIds.filter((id) => byId.has(id)).map(async (id) => {
            const res = await client.call({
                verb: 'GET', path: '/bundle/:bundleId/steps/:id/prev-step-fields', params: { bundleId, id }, scope,
            });
            prev.set(id, (res.ok && Array.isArray(res.data) ? res.data : []).map((p) => {
                const fields = new Map((p.variables ?? []).map((v) => [v.name, { name: v.name, label: typeof v.label === 'string' ? v.label.trim() : v.label }]));
                const byLabel = new Map([...fields.values()].filter((f) => f.label).map((f) => [String(f.label).toLowerCase(), f.name]));
                return { stepId: Number(p.id), fields, byLabel };
            }));
        }));

        return { scope, bundle, byId, trigger, prev };
    };

    /** Items of a dynamic list, when the field does not have them (data is empty). */
    const enumItemsOf = async (stepId, varName, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/data/var-enum-items/:id', params: { id: stepId }, query: { varName }, scope });
        return res.ok && Array.isArray(res.data) ? res.data.map((i) => ({ key: i.key, label: i.label })) : null;
    };

    const revert = async ({ bundleId, applyId }) => {
        const entry = applies.get(applyId);
        if (!entry) return fail(`applyId ${applyId} not found or older than 30 minutes`);
        if (Number(entry.bundleId) !== Number(bundleId)) return fail(`applyId ${applyId} belongs to automation ${entry.bundleId}`);

        const { scope, error } = await scopeOr({ bundleId });
        if (error) return error;
        const results = await restore(entry.before, scope);
        audit({ action: 'update_steps_revert', bundleId, applyId, results });
        return ok({ reverted: applyId, results });
    };

    /** Restore steps (and branch conditions) to the saved "before" state. */
    const restore = async (before, scope) => Promise.all(before.map(async (b) => {
        const res = b.branchId
            ? await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: b.bundleId, id: b.branchId }, body: b.body, scope })
            : await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: b.id }, body: b.body, scope });
        const id = b.branchId ? `branch ${b.branchId}` : b.id;
        return { id, ...(res.ok ? { restored: true } : { error: explain(res).errors[0] }) };
    }));

    const handlers = {
        async update_steps({ bundleId, steps, revert: applyId, dryRun = false, confirmed = false } = {})
        {
            if (applyId) return revert({ bundleId, applyId });
            if (!Array.isArray(steps) || !steps.length) return fail('steps: at least one step is required (or revert: applyId)');
            if (steps.length > MAX_STEP_EDITS) return fail(`up to ${MAX_STEP_EDITS} steps per call, got ${steps.length}`);

            const ids = steps.map((s) => Number(s.id));
            const ctx = await loadContext(bundleId, ids);
            if (ctx.error) return ctx.error;
            const { scope, bundle, byId, trigger, prev } = ctx;

            if (Number(bundle.status) !== 0)
            {
                return fail(`automation ${bundle.id} is ${label(BUNDLE_STATUS, bundle.status)}: the backend edits steps only for a stopped one. ` +
                    'Stop it (bundles_action pause, with the user\'s confirmation) and retry.');
            }

            const needsCreds = steps.some((s) => s.credentialId !== undefined);
            const creds = needsCreds ? await client.callAll({ verb: 'GET', path: '/credentials/list', scope }) : null;
            const credApp = credentialIndex(creds?.ok ? creds.data : []);

            // Editing code and static custom fields: all steps of the automation, with groups and row sections.
            // Without sections an array field or section fields could be erased; references to what is deleted are also searched in other steps' sections.
            // Branches are needed for references in conditions: a renamed key is rewritten there too.
            const full = new Map();
            const branches = [];
            if (steps.some(isCustomEdit))
            {
                const [res, tree] = await Promise.all([
                    client.callAll({
                        verb: 'GET', path: '/bundle/data',
                        query: { filter: { bundleId: bundle.id }, expand: 'triggerAction.customFieldGroups,triggerAction.rowSections' },
                        scope,
                    }),
                    client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundle.id }, expand: 'mainBranch.childBranches' }, scope }),
                ]);
                if (!res.ok) return explain(res, { what: 'reading custom fields of steps', scope });
                for (const s of res.data ?? []) full.set(Number(s.id), s);
                const walk = (b) => {
                    if (!b) return;
                    branches.push({ id: Number(b.id), title: b.title, condition: b.condition });
                    (b.childBranches ?? []).forEach(walk);
                };
                if (tree.ok) walk((tree.data ?? []).find((b) => String(b.id) === String(bundle.id))?.mainBranch);
            }
            const branchUses = (stepId, key) => {
                const tag = refPattern(stepId, key);
                return branches.filter((b) => tag.test(JSON.stringify(b.condition ?? []))).map((b) => `branch "${b.title ?? b.id}"`);
            };

            const errors = [];
            const warnings = [];
            const plan = [];
            /** Renamed static custom fields: stepId → Map(old key → new key). */
            const renames = new Map();

            for (const [i, edit] of steps.entries())
            {
                const where = `step #${i + 1} (${edit.id})`;
                const step = byId.get(Number(edit.id));
                if (!step) { errors.push(`${where}: not in automation ${bundle.id}`); continue; }

                const vars = step.triggerAction?.variables ?? [];
                const byName = new Map(vars.map((v) => [v.name, v]));
                const byLabel = new Map(vars.filter((v) => typeof v.label === 'string').map((v) => [v.label.trim().toLowerCase(), v]));
                const body = {};
                const before = {};
                const changes = [];

                const fieldOf = (key) => byName.get(key) ?? byLabel.get(String(key).trim().toLowerCase());

                /** Field value: references → tags, list and type checks. null means the error is already recorded. */
                const resolveField = async (variable, raw, what = 'field') => {
                    const resolved = resolveValue(raw, { prev: prev.get(Number(edit.id)) ?? [], triggerId: trigger ? Number(trigger.id) : null });
                    errors.push(...resolved.errors.map((e) => `${where}, ${what} "${variable.name}": ${e}`));
                    warnings.push(...resolved.warnings.map((e) => `${where}, ${what} "${variable.name}": ${e}`));
                    if (resolved.value === null || resolved.errors.length) return null;

                    const dynamic = Array.isArray(variable.data) && !variable.data.length && 'data' in variable && !hasTags(resolved.value) && resolved.value !== '';
                    const items = dynamic ? await enumItemsOf(step.id, variable.name, scope) : null;
                    const checked = checkField(variable, resolved.value, { enumItems: items });
                    errors.push(...checked.errors.map((e) => `${where}, ${what} "${variable.name}": ${e}`));
                    warnings.push(...checked.warnings.map((e) => `${where}, ${what} "${variable.name}": ${e}`));
                    return checked.errors.length ? null : checked.value;
                };

                for (const [key, raw] of Object.entries(edit.fields ?? {}))
                {
                    const variable = fieldOf(key);
                    if (!variable) { errors.push(`${where}: no field "${key}"${suggest(key, vars.map((v) => v.name))}`); continue; }
                    if (variable.name.startsWith('__cw__')) { errors.push(`${where}: "${variable.name}" is a connection wizard answer, not a mapping field`); continue; }
                    if (variable.isReadOnly) { errors.push(`${where}: field "${variable.name}" is read-only`); continue; }

                    const value = await resolveField(variable, raw);
                    if (value === null) continue;
                    const checked = { value };

                    body.data ??= {};
                    body.data[variable.name] = checked.value;
                    before.data ??= {};
                    before.data[variable.name] = variable.value ?? '';
                    changes.push({ field: variable.name, label: variable.label?.trim?.() ?? variable.label, before: variable.value ?? null, after: checked.value });
                }

                if (edit.title !== undefined) { body.title = edit.title; before.title = step.title ?? ''; changes.push({ title: edit.title }); }
                if (edit.isActive !== undefined) { body.isActive = edit.isActive ? 1 : 0; before.isActive = Number(step.isActive); changes.push({ isActive: Boolean(edit.isActive) }); }

                if (edit.credentialId !== undefined)
                {
                    const problem = credApp.check(step.partnerId, edit.credentialId);
                    if (problem) errors.push(`${where}: ${problem}`);
                    else { body.credentialId = Number(edit.credentialId); before.credentialId = step.credentialId ?? null; changes.push({ credentialId: edit.credentialId }); }
                }

                if (edit.onError !== undefined)
                {
                    if (!(edit.onError in ON_ERROR)) errors.push(`${where}: onError must be stop, ignore or goto`);
                    else if (edit.onError === 'goto' && !byId.has(Number(edit.onErrorGoTo))) errors.push(`${where}: onError goto requires onErrorGoTo, the id of a step in this automation`);
                    else
                    {
                        body.errorHandlingType = ON_ERROR[edit.onError];
                        body.errorGoToStepDataId = edit.onError === 'goto' ? Number(edit.onErrorGoTo) : null;
                        before.errorHandlingType = Number(step.errorHandlingType ?? 0);
                        before.errorGoToStepDataId = step.errorGoToStepDataId ?? null;
                        changes.push({ onError: edit.onError, ...(edit.onError === 'goto' ? { goTo: Number(edit.onErrorGoTo) } : {}) });
                    }
                }

                if (edit.filter !== undefined)
                {
                    if (Number(step.type) !== 1) errors.push(`${where}: filter is only for the trigger; for an action, a filter is a separate built-in tool step`);
                    else
                    {
                        const built = buildCondition(edit.filter, edit.filterMatch, { target: 'trigger', triggerStepId: Number(step.id) });
                        if (built.error) errors.push(`${where}: filter: ${built.error}`);
                        else
                        {
                            body.data2 = built.condition;
                            // The API does not return data2; the current trigger filter is in triggerAction.filter.
                            before.data2 = step.triggerAction?.filter ?? [];
                            changes.push({ filter: built.condition });
                        }
                    }
                }

                // Duplicates: what to do, which fields to search by, what to write into the one found (dupAction, data2, data3).
                if (edit.onDuplicate !== undefined || edit.duplicateSearch !== undefined || edit.duplicateUpdate !== undefined)
                {
                    const ta = step.triggerAction ?? {};
                    if (Number(step.type) !== 2 || !Number(ta.isDupActionApplicable))
                    {
                        errors.push(`${where}: "${ta.label ?? edit.id}" has no built-in duplicate search (onDuplicate). ${FIND_OR_CREATE_STEPS}`);
                    }
                    else
                    {
                        const mode = edit.onDuplicate !== undefined ? ON_DUPLICATE[edit.onDuplicate] : Number(step.dupAction ?? 1);
                        if (mode === undefined) errors.push(`${where}: onDuplicate must be one of ${Object.keys(ON_DUPLICATE).join(', ')}`);

                        const search = [];
                        for (const key of edit.duplicateSearch ?? [])
                        {
                            const variable = fieldOf(key);
                            if (!variable) { errors.push(`${where}: duplicate search: no field "${key}"`); continue; }
                            if (!variable.isSearchable) { errors.push(`${where}: the app does not search for duplicates by field "${variable.name}"`); continue; }
                            const filled = body.data?.[variable.name] ?? variable.value;
                            if (filled === undefined || filled === null || filled === '') errors.push(`${where}: duplicate search field "${variable.name}" is empty; map it`);
                            search.push(variable.name);
                        }
                        const savedSearch = Array.isArray(ta.dupSearch) ? ta.dupSearch.length : Object.keys(ta.dupSearch ?? {}).length;
                        if (mode > 1 && edit.duplicateSearch !== undefined && !search.length) errors.push(`${where}: onDuplicate requires at least one field in duplicateSearch`);
                        if (mode > 1 && edit.duplicateSearch === undefined && !savedSearch) errors.push(`${where}: for onDuplicate, set duplicateSearch: which fields to search for a duplicate by`);

                        const update = {};
                        for (const [key, raw] of Object.entries(edit.duplicateUpdate ?? {}))
                        {
                            const variable = fieldOf(key);
                            if (!variable) { errors.push(`${where}: duplicate update: no field "${key}"`); continue; }
                            if (!variable.isUpdatable) { errors.push(`${where}: field "${variable.name}" cannot be updated on the record found`); continue; }
                            const value = await resolveField(variable, raw, 'duplicate update, field');
                            if (value !== null) update[variable.name] = value;
                        }

                        if (mode !== undefined)
                        {
                            body.dupAction = mode;
                            before.dupAction = Number(step.dupAction ?? 1);
                            if (edit.duplicateSearch !== undefined) { body.data2 = Object.fromEntries(search.map((n) => [n, true])); before.data2 = ta.dupSearch ?? []; }
                            if (Object.keys(update).length) { body.data3 = update; before.data3 = ta.dupData ?? []; }
                            changes.push({
                                onDuplicate: Object.keys(ON_DUPLICATE).find((k) => ON_DUPLICATE[k] === mode),
                                ...(search.length ? { duplicateSearch: search } : {}),
                                ...(Object.keys(update).length ? { duplicateUpdate: update } : {}),
                            });
                        }
                    }
                }

                // Code (JavaScript/Python) and the step's static custom fields.
                // One write, as in the frontend: the backend parses customFields before data (alphabetical key order), so values
                // of new fields are accepted by the same request.
                if (isCustomEdit(edit))
                {
                    const planned = await planCustomEdit(full.get(Number(edit.id)) ?? step, edit, {
                        where, errors, warnings,
                        resolve: (raw, variable, what) => resolveField(variable, raw, what),
                        usage: (key) => [...referencesTo([...(full.size ? full : byId).values()], step.id, key), ...branchUses(step.id, key)],
                    });
                    if (planned)
                    {
                        if (planned.renamed.size) renames.set(Number(edit.id), planned.renamed);
                        if (planned.body.customFields) { body.customFields = planned.body.customFields; before.customFields = planned.before.customFields; }
                        if (planned.body.data) body.data = { ...(body.data ?? {}), ...planned.body.data };
                        if (planned.before.data) before.data = { ...(before.data ?? {}), ...planned.before.data };
                        changes.push(...planned.changes);
                    }
                }

                // Required fields that will stay empty after the write: visible in dryRun too, before writing.
                const stillMissing = vars.filter((v) => v.isRequired && !String(v.name).startsWith('__cw__'))
                    .filter((v) => {
                        const after = body.data && v.name in body.data ? body.data[v.name] : v.value;
                        return after === undefined || after === null || after === '';
                    }).map((v) => v.name);

                if (Object.keys(body).length) plan.push({ id: Number(edit.id), name: step.triggerAction?.label ?? `step ${edit.id}`, body, before, changes, ...(stillMissing.length ? { missingRequired: stillMissing } : {}) });
            }

            if (errors.length) return fail(...errors);
            if (!plan.length) return ok({ note: 'nothing to change', ...(warnings.length ? { warnings } : {}) });

            // Renaming changes the field key (frontend rule: the key comes from the group and name). References to the old
            // key in other steps and branch conditions are rewritten in the same batch so the mapping does not break.
            const rewires = planRewires({ steps: [...full.values()], branches, renames });
            const rewired = [];
            for (const [id, r] of rewires.steps)
            {
                const step = full.get(id);
                const p = plan.find((x) => x.id === id);
                const stepName = step?.triggerAction?.label ?? `step ${id}`;
                rewired.push({ id, step: stepName, fields: r.fields.map((f) => ({ field: f.field, before: f.before, after: f.after })) });
                if (p)
                {
                    // The step itself is also edited in the batch: its values take priority; references in them are rewritten below.
                    for (const [k, v] of Object.entries(r.data ?? {}))
                    {
                        if (p.body.data && k in p.body.data) continue;
                        p.body.data = { ...(p.body.data ?? {}), [k]: v };
                        p.before.data = { ...(p.before.data ?? {}), [k]: r.dataBefore[k] };
                    }
                    if (r.data3 && !p.body.data3) { p.body.data3 = r.data3; p.before.data3 = r.data3Before; }
                    p.changes.push({ rewired: r.fields.map((f) => f.field) });
                }
                else
                {
                    plan.push({
                        id, name: stepName,
                        body: { ...(r.data ? { data: r.data } : {}), ...(r.data3 ? { data3: r.data3 } : {}) },
                        before: { ...(r.dataBefore ? { data: r.dataBefore } : {}), ...(r.data3Before ? { data3: r.data3Before } : {}) },
                        changes: [{ rewired: r.fields.map((f) => f.field) }],
                        rewireOnly: true,
                    });
                }
            }
            if (renames.size)
            {
                // Values written by this same batch that reference the old key are switched to the new one as well.
                for (const p of plan) if (p.body.data) p.body.data = rewriteDeep(p.body.data, renames);
                // Steps with renames go first: new keys must exist before references to them.
                plan.sort((a, b) => Number(renames.has(b.id)) - Number(renames.has(a.id)) || Number(Boolean(a.rewireOnly)) - Number(Boolean(b.rewireOnly)));
            }

            const reason = own(bundle.id) ? null : `automation ${bundle.id} "${bundle.title}" was not created in this session`;
            const preview = {
                bundle: { id: bundle.id, title: bundle.title },
                willChange: plan.filter((p) => !p.rewireOnly).map((p) => ({ id: p.id, step: p.name, changes: p.changes, ...(p.missingRequired ? { missingRequiredAfter: p.missingRequired } : {}) })),
                ...(rewired.length || rewires.branches.length
                    ? { rewired: {
                        why: 'renamed fields have a new key; references to them in other steps and branches are rewritten',
                        steps: rewired,
                        ...(rewires.branches.length ? { branches: rewires.branches.map((b) => ({ branchId: b.branchId, title: b.title })) } : {}),
                    } }
                    : {}),
                ...(warnings.length ? { warnings } : {}),
            };
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Change ${plan.length} step(s)${rewires.branches.length ? ` and ${rewires.branches.length} branch(es)` : ''} in ${reason}?\n` +
                    plan.map((p) => `• ${p.id} ${p.name}: ${p.rewireOnly ? 'references to renamed fields' : `${p.changes.length} change(s)`}`).join('\n'),
            });
            if (stop) return stop;

            const written = [];
            const fault = async (what, why) => {
                const restored = written.length ? await restore(written.map((w) => w.undo), scope) : [];
                audit({ action: 'update_steps', bundleId: bundle.id, failedAt: what, error: why, restored });
                return fail(`${what}: ${why}. ` +
                    (written.length ? `What was already written has been restored: ${restored.map((r) => `${r.id}${r.error ? ` (failed: ${r.error})` : ''}`).join(', ')}` : 'Nothing was written.'));
            };
            for (const p of plan)
            {
                const res = await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: p.id }, body: p.body, scope });
                if (!res.ok) return fault(`step ${p.id} (${p.name})`, explain(res, { what: 'writing the step', scope }).errors[0]);
                written.push({ undo: { id: p.id, body: p.before } });
            }
            for (const b of rewires.branches)
            {
                const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: bundle.id, id: b.branchId }, body: { condition: b.after }, scope });
                if (!res.ok) return fault(`branch ${b.branchId} (${b.title})`, explain(res, { what: 'writing the branch condition', scope }).errors[0]);
                written.push({ undo: { branchId: b.branchId, bundleId: bundle.id, body: { condition: b.before } } });
            }

            const entry = applies.put({ bundleId: bundle.id, before: written.map((w) => w.undo) });
            audit({ action: 'update_steps', bundleId: bundle.id, applyId: entry.id, changes: plan.map((p) => ({ id: p.id, changes: p.changes })), branches: rewires.branches.map((b) => b.branchId) });

            const after = await readSteps(bundle.id, plan.filter((p) => !p.rewireOnly).map((p) => p.id));
            return ok({
                applyId: entry.id,
                steps: after,
                ...(preview.rewired ? { rewired: preview.rewired } : {}),
                ...(warnings.length ? { warnings } : {}),
                note: 'To roll back: update_steps {bundleId, revert: applyId} within 30 minutes.',
            });
        },
    };

    return { definitions, handlers };
};
