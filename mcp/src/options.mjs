/**
 * Step lists and custom fields: the "+" next to a field in the automation.
 *
 *   Reading: get_steps {expand: ["options"]}: list fields get their options (static ones from the field,
 *   dynamic ones from var-enum-items), a "can create" flag (creator: which fields a new item needs),
 *   a "can refresh" flag (canBeUpdated); the step's custom field sets and their creators.
 *
 *   Writing, with the step_options tool:
 *     items:          items of a field's list, with search;
 *     create_item:    create a list item in the app (stage, tag, status) via POST create-var-enum-item;
 *     refresh:        re-read the list from the app via POST update-var-enum;
 *     create_field:   create a custom field in the app via POST create-custom-field;
 *     refresh_fields: re-read a custom field set via POST update-custom-vars.
 *   Creating writes to the user's app → only with the user's confirmation. Refreshing changes nothing in
 *   the app, so no questions are asked.
 *
 * Creation response (ItemCreationResult): 0 means not created, 1 means created but the list could not be refreshed,
 * 2 means created and the list refreshed.
 */

import { trim } from '@albato/mcp-core/shape';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

export const CREATION_RESULT = { 0: 'not created', 1: 'created, but the list could not be refreshed; use refresh', 2: 'created' };

const MAX_OPTIONS = 30;
/** How many dynamic lists to load per get_steps; each one is a request to the app. */
const MAX_DYNAMIC = 8;
/** With more list fields, no options are given, only names: large CRMs have dozens of them, the response got bloated. */
const MAX_FULL_FIELDS = 10;

const isList = (v) => Array.isArray(v?.data);

const itemsBrief = (items) => (items ?? []).map((i) => ({ key: i.key ?? i.value ?? i.id, label: i.label ?? i.title ?? i.name }));

/** Fields a new item needs (creator.variables), in short. */
export const creatorBrief = (creator) => (creator
    ? {
        title: creator.title ?? null,
        fields: (creator.variables ?? []).map((v) => ({
            name: v.name,
            label: typeof v.label === 'string' ? v.label.trim() : v.label,
            ...(v.isRequired ? { required: true } : {}),
            ...(isList(v) && v.data.length ? { values: itemsBrief(v.data).slice(0, MAX_OPTIONS) } : {}),
        })),
    }
    : null);

export const createOptionTools = ({ client, state, tokenName, elicit, scopeOr, explain }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Create' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'This will create a record in the user\'s app. Show the preview and call with confirmed: true only after the user says "yes".',
        });
    };

    const enumItems = async (stepId, varName, scope, { query, rowSectionName } = {}) => {
        const res = await client.call({
            verb: 'GET', path: '/bundle/data/var-enum-items/:id', params: { id: stepId },
            query: { varName, ...(rowSectionName ? { rowSectionName } : {}), ...(query ? { query } : {}) }, scope,
        });
        return res.ok && Array.isArray(res.data) ? itemsBrief(res.data) : null;
    };

    /**
     * Options for get_steps expand options: the step's list fields and custom field sets.
     * step is as returned by /bundle/data with expand triggerAction.customVariablesSets.
     */
    const optionsOf = async (step, scope, { onlyFields = null } = {}) => {
        const vars = (step.triggerAction?.variables ?? []).filter((v) => isList(v) && !String(v.name).startsWith('__cw__'));
        const wanted = onlyFields ? vars.filter((v) => onlyFields.has(v.name)) : vars;

        // Many list fields: only names, the number of options and what can be created; for options use step_options items.
        if (!onlyFields && wanted.length > MAX_FULL_FIELDS)
        {
            const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
            return {
                fields: wanted.map((v) => ({
                    field: v.name,
                    label: typeof v.label === 'string' ? v.label.trim() : v.label,
                    ...(v.data.length ? { optionsCount: v.data.length } : { dynamic: true }),
                    ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                    ...(v.canBeUpdated ? { refreshable: true } : {}),
                })),
                note: `${wanted.length} list fields; for a field's options use step_options {action: "items", field}`,
                ...(sets.length ? { customFieldSets: sets.map((set) => ({ set: set.name, title: set.title, ...(set.creator ? { canCreate: creatorBrief(set.creator) } : {}) })) } : {}),
            };
        }

        let dynamicLeft = MAX_DYNAMIC;
        const fields = [];
        for (const v of wanted)
        {
            const staticItems = v.data.length ? itemsBrief(v.data) : null;
            let items = staticItems;
            let note = null;
            if (!items)
            {
                if (dynamicLeft > 0) { dynamicLeft -= 1; items = await enumItems(step.id, v.name, scope); }
                else note = 'list not loaded; use step_options {action: "items"}';
            }
            fields.push({
                field: v.name,
                label: typeof v.label === 'string' ? v.label.trim() : v.label,
                ...(items ? { options: items.slice(0, MAX_OPTIONS), ...(items.length > MAX_OPTIONS ? { optionsMore: items.length - MAX_OPTIONS } : {}) } : {}),
                ...(staticItems ? {} : { dynamic: true }),
                ...(v.keyAppendComma || v.keyPrependComma ? { multiple: true } : {}),
                ...(v.dataReplace === false ? { freeText: true } : {}),
                ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                ...(v.canBeUpdated ? { refreshable: true } : {}),
                ...(note ? { note } : {}),
            });
        }

        const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
        return {
            fields,
            ...(sets.length
                ? { customFieldSets: sets.map((set) => ({
                    set: set.name,
                    title: set.title,
                    fields: (set.variables ? Object.values(set.variables) : []).length,
                    ...(set.creator ? { canCreate: creatorBrief(set.creator) } : {}),
                })) }
                : {}),
        };
    };

    /** An automation step with variables and custom field sets. */
    const loadStep = async ({ stepId, bundleId }) => {
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : {});
        if (error) return { error: bundleId === undefined ? fail(`${error.errors[0]}, or pass bundleId`) : error };
        const res = await client.call({
            verb: 'GET', path: '/bundle/data',
            query: { filter: { id: stepId }, expand: 'triggerAction.customVariablesSets' }, scope,
        });
        if (!res.ok) return { error: explain(res, { what: 'reading the step', scope }) };
        const step = res.data?.find((d) => String(d.id) === String(stepId));
        if (!step) return { error: fail(`step ${stepId} not found${bundleId ? '' : '; pass bundleId'}`) };
        return { step, scope };
    };

    /** A field by name or label. */
    const fieldOf = (step, key) => {
        const vars = step.triggerAction?.variables ?? [];
        return vars.find((v) => v.name === key)
            ?? vars.find((v) => typeof v.label === 'string' && v.label.trim().toLowerCase() === String(key).trim().toLowerCase());
    };

    /** Checking item against the creator's fields: required ones are filled, list values are among the allowed ones. */
    const checkItem = (creator, item) => {
        if (!item || typeof item !== 'object') return [`item is required, with fields: ${(creator.variables ?? []).map((v) => v.name).join(', ')}`];
        const errors = [];
        const names = new Set((creator.variables ?? []).map((v) => v.name));
        for (const key of Object.keys(item)) if (!names.has(key)) errors.push(`the new item has no field "${key}" (available: ${[...names].join(', ')})`);
        for (const v of creator.variables ?? [])
        {
            const value = item[v.name];
            if (v.isRequired && (value === undefined || value === null || value === '')) errors.push(`"${v.name}" is required (${v.label ?? ''})`);
            if (value !== undefined && isList(v) && v.data.length && !v.data.some((i) => String(i.key) === String(value)))
            {
                errors.push(`"${v.name}": ${value} is not among ${itemsBrief(v.data).slice(0, 10).map((i) => `${i.key} (${i.label})`).join(', ')}`);
            }
        }
        return errors;
    };

    const definitions = [{
        name: 'step_options',
        description:
            'Step lists and custom fields: what is behind the "+" button in the automation. items: items of a field\'s list (query for ' +
            'search); create_item: create a list item in the app (stage, tag, status: field + item); refresh: ' +
            're-read the list from the app; create_field: create a custom field in the app (set + item); ' +
            'refresh_fields: re-read a custom field set. To see what can be created and which fields are needed, use get_steps ' +
            '{expand: ["options"]}. Creating requires the user\'s confirmation.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['items', 'create_item', 'refresh', 'create_field', 'refresh_fields'] },
                stepId: num('Step ID'),
                bundleId: num('Automation ID, if there are several spaces'),
                field: str('items, create_item, refresh: the list field (name or label)'),
                rowSection: str('The field\'s row section, if the field is in one'),
                set: str('create_field, refresh_fields: custom field set (set from get_steps options)'),
                item: { type: 'object', description: 'create_item, create_field: fields of the new item (canCreate.fields)' },
                query: str('items: search'),
                dryRun: bool('create_*: check without writing'),
                confirmed: bool('create_*: the user has approved'),
            },
            required: ['action', 'stepId'],
        },
    }];

    const handlers = {
        async step_options({ action, stepId, bundleId, field, rowSection, set, item, query, dryRun = false, confirmed = false } = {})
        {
            const { step, scope, error } = await loadStep({ stepId, bundleId });
            if (error) return error;
            const stepName = step.triggerAction?.label ?? `step ${stepId}`;

            if (['items', 'create_item', 'refresh'].includes(action))
            {
                if (!field) return fail(`${action}: field (the list field) is required`);
                const v = fieldOf(step, field);
                if (!v) return fail(`step "${stepName}" has no field "${field}"`);
                if (!isList(v)) return fail(`field "${v.name}" is not a list`);

                if (action === 'items')
                {
                    const items = v.data.length && !query ? itemsBrief(v.data) : await enumItems(step.id, v.name, scope, { query, rowSectionName: rowSection });
                    if (!items) return fail(`could not read the items of field "${v.name}"`);
                    return ok({
                        field: v.name, label: v.label?.trim?.() ?? v.label,
                        items: trim(items, { maxItems: 100, maxString: 120 }),
                        ...(v.creator ? { canCreate: creatorBrief(v.creator) } : {}),
                        ...(v.canBeUpdated ? { refreshable: true } : {}),
                    });
                }

                if (action === 'refresh')
                {
                    if (!v.canBeUpdated) return fail(`the app cannot refresh the list of field "${v.name}"`);
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/data/update-var-enum/:id', params: { id: step.id },
                        body: { varName: v.name, ...(rowSection ? { rowSectionName: rowSection } : {}) }, scope,
                    });
                    if (!res.ok) return explain(res, { what: 'refreshing the list', scope });
                    const items = itemsBrief(res.data?.items);
                    return ok({ field: v.name, result: res.data?.result, items: trim(items, { maxItems: 100, maxString: 120 }) });
                }

                // create_item
                if (!v.creator) return fail(`the app does not add items to the list of field "${v.name}"`);
                const problems = checkItem(v.creator, item);
                if (problems.length) return fail(...problems.map((p) => `create_item: ${p}`));

                const preview = { step: { id: step.id, name: stepName }, field: v.name, create: item, creator: v.creator.title ?? null };
                if (dryRun) return ok({ dryRun: true, ...preview });
                const stop = await consent({
                    confirmed, preview,
                    message: `Create a list item "${v.label?.trim?.() ?? v.name}" in the app: ${JSON.stringify(item)}?`,
                });
                if (stop) return stop;

                const before = new Set((await enumItems(step.id, v.name, scope, { rowSectionName: rowSection }) ?? []).map((i) => String(i.key)));
                const res = await client.call({
                    verb: 'POST', path: '/bundle/data/create-var-enum-item/:id', params: { id: step.id },
                    body: { varName: v.name, ...(rowSection ? { rowSectionName: rowSection } : {}), item }, scope,
                });
                if (!res.ok) return explain(res, { what: 'creating the item', scope });
                const code = Number(res.data?.result);
                audit({ action: 'create_list_item', stepId: step.id, field: v.name, item, result: code });
                if (code === 0) return fail(...(res.data?.errors ?? ['item not created']));

                const after = itemsBrief(res.data?.variable?.data?.length ? res.data.variable.data : await enumItems(step.id, v.name, scope, { rowSectionName: rowSection }));
                const created = after.filter((i) => !before.has(String(i.key)));
                return ok({
                    field: v.name,
                    result: CREATION_RESULT[code] ?? `code ${code}`,
                    ...(created.length ? { created } : {}),
                    next: created.length === 1 ? `set the value for the field with update_steps {fields: {"${v.name}": "${created[0].key}"}}` : 'find the new item via items',
                });
            }

            if (action === 'create_field' || action === 'refresh_fields')
            {
                const sets = Array.isArray(step.triggerAction?.customVariablesSets) ? step.triggerAction.customVariablesSets : [];
                if (!set) return fail(`${action}: set (the custom field set) is required. The step has: ${sets.map((s) => `${s.name} "${s.title}"`).join(', ') || 'none'}`);
                const target = sets.find((s) => s.name === set || String(s.title).toLowerCase() === String(set).toLowerCase());
                if (!target) return fail(`step "${stepName}" has no set "${set}". Available: ${sets.map((s) => s.name).join(', ') || 'none'}`);

                if (action === 'refresh_fields')
                {
                    const res = await client.call({ verb: 'POST', path: '/bundle/data/update-custom-vars/:id', params: { id: step.id }, body: { name: target.name }, scope });
                    if (!res.ok) return explain(res, { what: 'refreshing custom fields', scope });
                    const items = Array.isArray(res.data?.items) ? res.data.items : Object.values(res.data?.items ?? {});
                    return ok({ set: target.name, result: res.data?.result, fields: items.map((f) => ({ name: f.name, label: f.label })).slice(0, 100) });
                }

                if (!target.creator) return fail(`the app does not add fields to the set "${target.title}"`);
                const problems = checkItem(target.creator, item);
                if (problems.length) return fail(...problems.map((p) => `create_field: ${p}`));

                const preview = { step: { id: step.id, name: stepName }, set: target.name, create: item, creator: target.creator.title ?? null };
                if (dryRun) return ok({ dryRun: true, ...preview });
                const stop = await consent({ confirmed, preview, message: `Create a custom field in the set "${target.title}" in the app: ${JSON.stringify(item)}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'POST', path: '/bundle/data/create-custom-field/:id', params: { id: step.id }, body: { name: target.name, item }, scope });
                if (!res.ok) return explain(res, { what: 'creating the custom field', scope });
                const code = Number(res.data?.result);
                audit({ action: 'create_custom_field', stepId: step.id, set: target.name, item, result: code });
                if (code === 0) return fail(...(res.data?.errors ?? ['field not created']));
                return ok({
                    set: target.name,
                    result: CREATION_RESULT[code] ?? `code ${code}`,
                    ...(res.data?.errors?.length ? { warnings: res.data.errors } : {}),
                    next: 'see the new field with get_steps {expand: ["allFields"]}, map it with update_steps',
                });
            }

            return fail('action: items, create_item, refresh, create_field or refresh_fields');
        },
    };

    return { definitions, handlers, optionsOf };
};
