/**
 * Projections of API responses into a compact form for the model: automation, branch tree, step, wizard,
 * run history event, statistics summary. Pure functions, tested without the API.
 */

import { trim } from '@albato/mcp-core/shape';

import { customFieldsView } from './customFields.mjs';

import {
    BUNDLE_SOURCE, BUNDLE_STATUS, ERROR_HANDLING, EVENT_KIND, HISTORIC_RUN_STATUS, LAUNCH_MODE,
    STEP_STATUS, STEP_TYPE, eventStatus, label,
} from './statuses.mjs';


export const omit = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

export const shorten = (text, max) => {
    if (typeof text !== 'string') return text ?? null;
    // Catalog descriptions may contain HTML (<p>…</p>); the model and the user need plain text.
    const plain = text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return plain.length > max ? `${plain.slice(0, max)}…` : plain;
};

export const historicBrief = (run) => ({
    status: label(HISTORIC_RUN_STATUS, run.status),
    ...omit(run, ['status']),
});

/**
 * Steps → branches in execution order. In the /bundle/:id/steps response a step has branchId and level;
 * branches other than the main one start from a parent step (parentDataId is the Branching step).
 */
export const stepTree = (steps, { appTitle, stepTitle, catalog, mainBranch = null }) => {
    const byBranch = new Map();
    for (const s of steps)
    {
        const key = s.branchId ?? 0;
        if (!byBranch.has(key)) byBranch.set(key, []);
        byBranch.get(key).push(s);
    }

    const brief = (s) => {
        const ta = catalog.triggerAction(s.triggerActionId);
        return {
            id: s.id,
            order: s.level,
            kind: ta?.instrument ? 'built-in tool' : ta ? (ta.isAction ? 'action' : 'trigger') : (s.level === 0 ? 'trigger' : null),
            app: s.partnerId === 1 ? 'Built-in tools' : appTitle(s.partnerId),
            appId: s.partnerId,
            step: stepTitle(s),
            triggerActionId: s.triggerActionId,
            ...(s.title ? { title: s.title } : {}),
            ...(s.credentialId ? { credentialId: s.credentialId } : s.partnerId === 1 ? {} : { credentialId: null }),
            ...(Number(s.isActive) === 1 ? {} : { inactive: true }),
            ...(Number(s.errorHandlingType)
                ? { onError: label(ERROR_HANDLING, s.errorHandlingType), ...(s.errorGoToStepDataId ? { onErrorGoTo: s.errorGoToStepDataId } : {}) }
                : {}),
            ...(s.parentDataId ? { parentStepId: s.parentDataId } : {}),
            ...(s.activeSampleId ? { activeSampleId: s.activeSampleId } : {}),
        };
    };

    // Branches come from the automation's expand=mainBranch.childBranches: title, condition, parent.
    // Steps are attached by branchId; branches without steps are shown too: an empty Branching branch is a fact.
    const meta = new Map();
    const walk = (branch, depth) => {
        if (!branch || meta.has(branch.id)) return;
        meta.set(branch.id, { ...branch, depth });
        for (const child of branch.childBranches ?? []) walk(child, depth + 1);
    };
    walk(mainBranch, 0);
    for (const id of byBranch.keys()) if (!meta.has(id)) meta.set(id, { id, depth: 1 });

    return [...meta.values()].sort((a, b) => a.depth - b.depth).map((m) => {
        const sorted = [...(byBranch.get(m.id) ?? [])].sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
        const fromStep = sorted.find((s) => s.parentDataId)?.parentDataId ?? null;
        // The condition is an object {type: "group", op, fields}; an empty one ([]) is the "otherwise" branch.
        const condition = m.condition && (Array.isArray(m.condition) ? m.condition.length : Object.keys(m.condition).length)
            ? m.condition : null;

        return {
            branchId: m.id,
            ...(m.depth === 0 ? { main: true } : {}),
            ...(m.title && m.title !== 'Default' ? { title: m.title } : {}),
            ...(m.parentBranchId ? { parentBranchId: m.parentBranchId } : {}),
            ...(fromStep ? { fromStepId: fromStep } : {}),
            ...(condition ? { condition } : (m.depth > 0 ? { otherwise: true } : {})),
            steps: sorted.map(brief),
        };
    });
};

const DUP_MODE = { 1: 'none: do not search', 2: 'skip: found, do nothing', 3: 'update_or_create: update or create', 4: 'update_only: only update' };

/**
 * Built-in duplicate search of an action: the mode, which fields it searches by, what it writes into the found record
 * and which fields can be searched at all. Only for actions with isDupActionApplicable; others do "find or create" with steps.
 */
export const duplicatesOf = (step) => {
    const ta = step.triggerAction ?? {};
    const names = (value) => (Array.isArray(value) ? value : Object.keys(value ?? {}).filter((k) => value[k]));
    const searchBy = names(ta.dupSearch);
    const update = ta.dupData && typeof ta.dupData === 'object' && !Array.isArray(ta.dupData) ? ta.dupData : null;
    const vars = (ta.variables ?? []).filter((v) => !String(v.name).startsWith('__cw__'));
    return {
        mode: DUP_MODE[Number(step.dupAction ?? 1)] ?? `code ${step.dupAction}`,
        ...(searchBy.length ? { searchBy } : {}),
        ...(update && Object.keys(update).length ? { update } : {}),
        searchable: vars.filter((v) => v.isSearchable).map((v) => v.name),
        how: 'update_steps {onDuplicate, duplicateSearch, duplicateUpdate}',
    };
};

/** Step field: name, label, value, required flag. */
const fieldBrief = (v) => ({
    name: v.name,
    label: typeof v.label === 'string' ? v.label.trim() : v.label,
    type: v.type,
    ...(v.value !== null && v.value !== undefined && v.value !== '' ? { value: trim(v.value) } : {}),
    ...(v.isRequired ? { required: true } : {}),
    ...(v.hint ? { hint: v.hint } : {}),
    ...(v.isReadOnly ? { readOnly: true } : {}),
    ...(v.hidden ? { hidden: true } : {}),
    ...(v.displayCondition ? { displayCondition: v.displayCondition } : {}),
    ...(v.customFieldsSetName ? { customFieldsSet: v.customFieldsSetName } : {}),
});

/** Service wizard fields (__cw__…) are wizard answers, not mapping fields. */
const isWizardField = (v) => String(v.name ?? '').startsWith('__cw__');

export const stepDetail = (step, { allFields = false, appTitle, stepTitle }) => {
    const ta = step.triggerAction ?? {};
    const vars = Array.isArray(ta.variables) ? ta.variables : [];

    const wizard = vars.filter(isWizardField);
    // Static custom fields (added by the user: code inputs and outputs, request parameters, response fields)
    // go in their own block; dynamic custom fields from the app API stay regular fields.
    const custom = customFieldsView(step);
    const fields = vars.filter((v) => !isWizardField(v) && !custom?.hide.has(v.name));
    const filled = fields.filter((v) => v.value !== null && v.value !== undefined && v.value !== '');
    const shown = allFields ? fields : fields.filter((v) => filled.includes(v) || v.isRequired);
    const missingRequired = fields.filter((v) => v.isRequired && !filled.includes(v)).map((v) => v.name);

    const validation = validationOf(step);

    return {
        id: step.id,
        bundleId: step.bundleId,
        branchId: step.branchId,
        order: step.level,
        kind: label(STEP_TYPE, step.type),
        app: step.partnerId === 1 ? 'Built-in tools' : appTitle(step.partnerId),
        appId: step.partnerId,
        step: ta.label ?? stepTitle(step),
        triggerActionId: step.triggerActionId,
        ...(step.title ? { title: step.title } : {}),
        status: label(STEP_STATUS, step.status),
        active: Number(step.isActive) === 1,
        credentialId: step.credentialId ?? null,
        onError: label(ERROR_HANDLING, step.errorHandlingType ?? 0),
        ...(step.errorGoToStepDataId ? { onErrorGoTo: step.errorGoToStepDataId } : {}),
        ...(step.activeSampleId ? { activeSampleId: step.activeSampleId } : {}),
        ...(ta.canBeTested !== undefined ? { canBeTested: Boolean(ta.canBeTested) } : {}),
        ...(Number(ta.isDupActionApplicable) ? { duplicates: duplicatesOf(step) } : {}),
        ...(wizard.length
            ? { wizard: Object.fromEntries(wizard.filter((v) => !String(v.name).endsWith('__label'))
                .map((v) => [v.name.replace(/^__cw__/, ''), {
                    value: v.value,
                    label: wizard.find((w) => w.name === `${v.name}__label`)?.value ?? null,
                }])) }
            : {}),
        ...(custom?.view ?? {}),
        fields: shown.map(fieldBrief),
        fieldsTotal: fields.length,
        ...(allFields ? {} : { hiddenEmpty: fields.length - shown.length }),
        ...(missingRequired.length ? { missingRequired } : {}),
        ...(ta.filter && (Array.isArray(ta.filter) ? ta.filter.length : Object.keys(ta.filter).length) ? { filter: ta.filter } : {}),
        ...(ta.settingsDescription ? { settingsDescription: ta.settingsDescription } : {}),
        ...(validation ? { validation } : {}),
    };
};

/**
 * Step validation errors (expand=triggerAction.validation):
 * errors [{field, message}] → "field → what is wrong", validationErrors are general messages.
 * No errors: null.
 */
export const validationOf = (step) => {
    const ta = step.triggerAction ?? {};
    const fields = Array.isArray(ta.errors)
        ? Object.fromEntries(ta.errors.filter((e) => e && typeof e === 'object')
            .map((e) => [e.field ?? '—', e.message ?? JSON.stringify(e)]))
        : {};
    const messages = Array.isArray(ta.validationErrors) ? ta.validationErrors.filter(Boolean) : [];
    const result = ta.result?.validation;
    const resultMessages = Array.isArray(result?.validationErrors) ? result.validationErrors : [];

    if (!Object.keys(fields).length && !messages.length && !resultMessages.length) return null;

    return {
        ...(Object.keys(fields).length ? { fields } : {}),
        ...(messages.length ? { messages } : {}),
        ...(resultMessages.length ? { result: resultMessages } : {}),
    };
};

/** Automation, compact. scope.multi: mark the space (the response is collected from several). */
export const bundleBrief = (b, { appTitle, scope = null, withSteps = true } = {}) => ({
    id: b.id,
    title: b.title,
    status: label(BUNDLE_STATUS, b.status),
    statusCode: b.status,
    ...(b.blocked ? { blocked: true } : {}),
    ...(Number(b.launchMode) ? { launchMode: label(LAUNCH_MODE, b.launchMode) } : {}),
    ...(b.groupId ? { groupId: b.groupId } : {}),
    ...(b.createByCopilot ? { source: label(BUNDLE_SOURCE, 5) } : {}),
    ...(withSteps && Array.isArray(b.steps)
        ? { apps: [...new Set([...b.steps].sort((x, y) => (x.level ?? 0) - (y.level ?? 0))
            .map((s) => (s.partnerId === 1 ? 'Built-in tools' : appTitle(s.partnerId) ?? `app ${s.partnerId}`)))] }
        : {}),
    dateUpdated: b.dateUpdated,
    ...(b.dateDeleted ? { deleted: b.dateDeleted } : {}),
    ...(scope?.multi ? { spaceId: scope.spaceId, workspaceId: scope.workspaceId } : {}),
});

/** Step sample: {field: value}, trimmed; wizard service fields are not needed separately. */
export const sampleBrief = (sample) => {
    const vars = sample?.data?.variables ?? {};
    return {
        id: sample?.id ?? null,
        values: Object.fromEntries(Object.entries(vars).map(([name, v]) =>
            [name, trim(v && typeof v === 'object' && 'v' in v ? v.v : v, { maxString: 120 })])),
        ...(Array.isArray(sample?.data?.rowSections) && sample.data.rowSections.length
            ? { rowSections: trim(sample.data.rowSections, { maxString: 120, maxItems: 3 }) }
            : {}),
    };
};

export const wizardQuery = ({ bundleStepId, triggerActionId, credentialId }) => ({
    ...(bundleStepId !== undefined ? { bundleStepId } : {}),
    ...(triggerActionId !== undefined ? { triggerActionId } : {}),
    ...(credentialId !== undefined ? { credentialId } : {}),
});

export const wizardBody = (answers) => {
    if (!answers || typeof answers !== 'object') return {};
    return { data: Object.fromEntries(Object.entries(answers).map(([index, value]) => [String(index), { value }])) };
};

/** Wizard, compact: steps with the selected and allowed values. */
export const wizardBrief = (data) => {
    const steps = Array.isArray(data) ? data : data?.steps ?? [];
    return {
        steps: steps.filter(Boolean).map((s) => {
            // The backend's values is an object {key: label} ; sometimes an array.
            const list = s.values && typeof s.values === 'object'
                ? (Array.isArray(s.values)
                    ? s.values.map((v) => (v && typeof v === 'object' ? { value: v.value ?? v.key ?? v.id, title: v.title ?? v.label ?? v.name } : { value: v, title: v }))
                    : Object.entries(s.values).map(([value, title]) => ({ value, title })))
                : null;
            const chosen = list?.find((v) => String(v.value) === String(s.value));
            return {
                index: s.index,
                title: s.title,
                ...(s.required !== undefined ? { required: Boolean(s.required) } : {}),
                ...(s.isValid !== undefined ? { valid: Boolean(s.isValid) } : {}),
                ...(s.value !== undefined && s.value !== null ? { value: s.value } : {}),
                ...(chosen ? { valueLabel: chosen.title } : {}),
                ...(s.hasMultipleChoice ? { multiple: true } : {}),
                ...(s.isRefreshable ? { refreshable: true } : {}),
                ...(s.creator ? { creator: { title: s.creator.title, fields: (s.creator.variables ?? []).map((v) => ({ name: v.name, label: v.label, ...(v.isRequired ? { required: true } : {}) })) } } : {}),
                ...(list ? { values: list.slice(0, 50), ...(list.length > 50 ? { valuesMore: list.length - 50 } : {}) } : {}),
            };
        }),
        ...(Array.isArray(data) ? {} : omit(data ?? {}, ['steps'])),
    };
};

/** Statistics period label in the workspace time zone (minutes from UTC). */
export const periodLabel = (timestamp, offsetMinutes = 0, groupBy = 'day') => {
    if (!timestamp) return null;
    const local = new Date((Number(timestamp) + (offsetMinutes ?? 0) * 60) * 1000).toISOString();
    return groupBy === 'hour' ? `${local.slice(0, 13)}:00` : local.slice(0, 10);
};

/** Statistics summary: totals by period and the automations with the most operations and errors. */
export const summarizeRuns = (rows) => {
    const sum = (list, key) => list.reduce((acc, r) => acc + (Number(r[key]) || 0), 0);
    const by = (key) => {
        const map = new Map();
        for (const r of rows)
        {
            const k = r[key];
            if (!map.has(k)) map.set(k, []);
            map.get(k).push(r);
        }
        return map;
    };

    const periods = [...by('period').entries()].sort(([a], [b]) => String(a).localeCompare(String(b)))
        .map(([period, list]) => ({ period, operations: sum(list, 'operationCount'), transactions: sum(list, 'trxCount'), errors: sum(list, 'errorsCount') }));
    const bundles = [...by('bundleId').entries()].map(([bundleId, list]) => ({
        bundleId, title: list[0].bundleTitle, operations: sum(list, 'operationCount'),
        transactions: sum(list, 'trxCount'), errors: sum(list, 'errorsCount'),
    }));

    return {
        total: { operations: sum(rows, 'operationCount'), transactions: sum(rows, 'trxCount'), errors: sum(rows, 'errorsCount'), bundles: bundles.length },
        periods,
        topByOperations: [...bundles].sort((a, b) => b.operations - a.operations).slice(0, 10),
        topByErrors: bundles.filter((b) => b.errors).sort((a, b) => b.errors - a.errors).slice(0, 10),
    };
};

/** Run history event: what happened in words, status mask in words, steps in brief. */
export const eventBrief = (e) => ({
    id: e.id,
    bundleId: e.bundleId,
    date: e.dateCreated,
    event: label(EVENT_KIND, e.event),
    status: eventStatus(e.status),
    // Run history version (1 old, 2 new): run ids overlap between them, so rerun needs the pair.
    ...(e.version ? { version: e.version } : {}),
    ...(e.error ? { error: e.error } : {}),
    ...(Array.isArray(e.steps)
        ? { steps: e.steps.flat().map((st) => ({
            id: st.id,
            stepId: st.bundleDataId,
            order: st.stepLevel,
            status: st.status,
            ...(st.resultMessage ? { result: st.resultMessage } : {}),
            ...(st.error ? { error: st.error } : {}),
            // Already rerun and waiting in the queue: the backend will reject a repeated rerun.
            ...(st.hasActiveRerun ? { rerunning: true } : {}),
        })) }
        : {}),
});


