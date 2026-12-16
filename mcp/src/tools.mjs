/**
 * MCP tools for automations: few tools, batches, small responses.
 *
 * Every tool description goes into the context on every request, so similar operations are one tool
 * with a parameter: 9 tools for all reads. Reference info (statuses, tags, limits) comes from the describe
 * tool, not from paragraphs in every description.
 *
 * Response principles:
 *  - compact by default, pick for only the needed fields, expand to go deeper;
 *  - long strings and arrays are cut with a marker (core/shape trim);
 *  - read batches run in parallel, one failed item does not break the rest;
 *  - context (workspace/space) comes from client.scopeFor: found from the automation automatically.
 *
 * Pure module: no MCP SDK and no process state, tested offline.
 */

import { applyPick, maskBody, maskHeaderLine, maskUrl, trim } from '@albato/mcp-core/shape';

import { createAppChoices, createCatalog } from './catalog.mjs';
import { HISTORY_DAYS, clampPeriod } from './period.mjs';
import {
    bundleBrief, eventBrief, historicBrief, omit, periodLabel, sampleBrief, shorten, stepDetail, stepTree,
    summarizeRuns, validationOf, wizardBody, wizardBrief, wizardQuery,
} from './projections.mjs';
import { describeTopic, TOPICS } from './describe.mjs';
import { createActionTools } from './actions.mjs';
import { createBuildTools } from './build.mjs';
import { createMappingTools } from './mapping.mjs';
import { CONNECTION_ACTIONS, createConnectionHandlers } from './connections.mjs';
import { createTestingTools } from './testing.mjs';
import { EXPORT_COLUMNS, createHistoryTools } from './history.mjs';
import { LOOKUP_MAX_VALUES, LOOKUP_MODES, createLookup } from './lookup.mjs';
import { createOptionTools } from './options.mjs';
import { createBillingTools } from './billing.mjs';
import { LINKED_TOOLS, withBundleLinks } from './links.mjs';

const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const numList = (description) => ({ type: 'array', items: { type: 'number' }, description });
const strList = (description) => ({ type: 'array', items: { type: 'string' }, description });

const SPACE = { spaceId: num('Space ID: only if there are several spaces and the request has no automation (list_workspaces)') };
const PICK = { pick: strList('Only these response fields, dot paths: ["id","title","apps"]') };

/** get_steps read batch: how many per call. */
export const MAX_STEPS = 50;
/** Apps per call in search_catalog with appIds. */
const MAX_APPS = 10;
const PER_PAGE_MAX = 50;
/** Run history: the backend clamps per-page to 10..1000. */
const EVENTS_PER_PAGE_MIN = 10;
const EVENTS_PER_PAGE_MAX = 100;
/** Error report: the most events the server pages through. */
const REPORT_PAGE = 500;
const REPORT_MAX_PAGES = 6;

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

/** API error → clear text: permissions, space, workspace. */
export const explain = (res, { what = 'request', scope = null } = {}) => {
    const text = (res.errors ?? []).join('; ');
    const where = scope?.spaceId ? ` in space ${scope.spaceId}` : '';

    if (res.status === 403) return fail(`no permission${where}: ${what} is not allowed for this user (${text})`);
    if (/Invalid Space ID/i.test(text)) return fail(`space not selected or unavailable${where}: pass spaceId (list: list_workspaces). API response: ${text}`);
    if (/Invalid Workspace/i.test(text)) return fail(`workspace not selected or unavailable: ${text}`);
    if (res.status === 401) return fail(`token rejected by the API (401): expired or from another environment.${text ? ` ${text.replace(/\.$/, '')}.` : ''} If the server runs locally with the token in mcp/.env, the user refreshes it with npm run token and the server picks it up without a restart; if the token is in the MCP client config, the user updates it there; in remote mode, the client sends a new token in its Authorization header`);

    // Temporary failure: the client already retried, so the model should not look for the cause in the data.
    const transient = res.status === 429 || res.status === 0 || res.status >= 500;
    const tries = res.attempts > 1 ? `, attempts: ${res.attempts}` : '';
    if (transient) return fail(`${what}: temporary API failure (HTTP ${res.status}${tries}), retry later or less often. ${text}`);
    return fail(`${what}: HTTP ${res.status} — ${text}`);
};

const pageInfo = (res, page, perPage) => ({
    page: res.pagination?.page ?? page,
    // Some lists (/bundle/events) clamp per-page, so the size comes from the response.
    perPage: res.pagination?.perPage ?? perPage,
    pageCount: res.pagination?.pageCount ?? null,
    total: res.pagination?.total ?? (Array.isArray(res.data) ? res.data.length : null),
});

const ids = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map(Number).filter(Number.isFinite);

const clampInt = (value, min, max, fallback) => Math.min(Math.max(min, Number(value) || fallback), max);

const has = (list, name) => Array.isArray(list) && list.includes(name);

export const createTools = ({ client, state = null, tokenName = 'default', elicit = null, baseUrl = client?.baseUrl ?? 'https://api.albato.com', sleep, exportDir = null }) => {
    const catalog = createCatalog(client);
    const appChoices = createAppChoices(state);

    const scopeOr = async (args) => {
        const scope = await client.scopeFor(args);
        return scope.ok ? { scope } : { error: fail(...scope.errors) };
    };

    const appTitle = (partnerId) => catalog.partner(partnerId)?.title ?? null;
    const stepTitle = (step) => catalog.triggerAction(step.triggerActionId)?.name ?? null;
    const names = { appTitle, stepTitle };

    // Step lists and custom fields: choices via get_steps options, create and update via step_options.
    const options = createOptionTools({ client, state, tokenName, elicit, scopeOr, explain });

    // Rerun of failed runs and run history export.
    const history = createHistoryTools({ client, state, tokenName, elicit, scopeOr, explain, exportDir });
    const lookup = createLookup({ client, scopeOr, explain, exportDir });

    // "Billing" section: current plan, plans, invoices, payments, plan selection; read only.
    const billing = createBillingTools({ client, explain, appTitle, baseUrl, warm: (partnerIds) => catalog.warm({ partnerIds }) });

    // Connection links and wizard writes live inside credentials.
    const connections = createConnectionHandlers({
        client, state, tokenName, baseUrl, scopeOr, explain, wizardBrief,
        own: (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId))),
    });

    /** All steps of an automation, with fields and validation, as one /bundle/data list. */
    const bundleSteps = (bundleId, scope) => client.callAll({
        verb: 'GET',
        path: '/bundle/data',
        query: { filter: { bundleId }, expand: 'triggerAction.validation' },
        scope,
    });

    /* ───────────────────────── definitions ───────────────────────── */

    const definitions = [
        {
            name: 'list_workspaces',
            description:
                'Workspaces and spaces of the account, where automations live; rawLogs: whether raw step logs are enabled. ' +
                'If there are several spaces, tools without bundleId need a spaceId from here.',
            inputSchema: { type: 'object', properties: { refresh: bool('Re-read instead of using the cache') } },
        },
        {
            name: 'get_bundles',
            description:
                'Automations: a list with filters and pagination, or a batch by ids. Compact: id, title, status, ' +
                'step apps, date updated. Deleted ones are not shown. Without spaceId when there are several ' +
                'spaces: from all of them, marked with spaceId. Status codes: describe {topic: "statuses"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    ...SPACE,
                    ids: numList('Only these automations'),
                    query: str('Part of the title'),
                    status: numList('Status codes, any of'),
                    groupId: num('Group ID'),
                    groups: bool('Add the list of groups (folders) of the space'),
                    sort: str('Sort: "-dateUpdated" (default), "title", "-id"…'),
                    page: num('Page, from 1'),
                    perPage: num('Up to 50, default 20'),
                    ...PICK,
                },
            },
        },
        {
            name: 'get_bundle_tree',
            description:
                'Map of an automation in one call: branches (with conditions) and steps in order: app, ' +
                'trigger/action/built-in tool, connection, active flag, error handling; per step: empty ' +
                'required fields, validation errors, unfinished wizard; checks: what prevents starting. ' +
                'Step fields and values: get_steps.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('Automation ID'),
                    checks: bool('Check readiness to start and step wizards (default yes)'),
                    ...PICK,
                },
                required: ['bundleId'],
            },
        },
        {
            name: 'get_steps',
            description:
                `A batch of steps (up to ${MAX_STEPS}), in parallel; if one fails to read, it gets error. By default: ` +
                'filled and required fields with values (tags {%<step>:<field>%} are references to fields of ' +
                'previous steps), wizard answers, validation errors. expand: "allFields" for all fields, ' +
                '"samples" for step samples, "prevFields" for fields of previous steps with ready tags and example ' +
                'values, "wizard" for the whole connection wizard (steps, allowed values), "options" for choices of ' +
                'list fields, what can be created ("+") and custom field sets; creating: step_options.',
            inputSchema: {
                type: 'object',
                properties: {
                    ids: numList('Step IDs (id from get_bundle_tree)'),
                    bundleId: num('Automation ID of the steps: needed if there are several spaces'),
                    expand: { type: 'array', items: { type: 'string', enum: ['allFields', 'samples', 'prevFields', 'wizard', 'options'] } },
                    ...PICK,
                },
                required: ['ids'],
            },
        },
        {
            name: 'search_catalog',
            description:
                'Catalog: query/alias for apps (appId, title, whether it has a connection and a webhook) and ' +
                `matching built-in tools (filter, Branching, formatters…); appIds (up to ${MAX_APPS}) for triggers and ` +
                'actions of these apps; instruments: true for all built-in tools. triggerActionId or the built-in tool ' +
                'id is the step type. If several similar apps are found, ask the user which one to use.',
            inputSchema: {
                type: 'object',
                properties: {
                    query: str('Part of the app or built-in tool name'),
                    alias: str('App alias (shortName), exact'),
                    appIds: numList('Triggers and actions of these apps'),
                    kind: { type: 'string', enum: ['trigger', 'action', 'all'], description: 'For appIds: what to show (all)' },
                    instruments: bool('All built-in tools'),
                    includeDeprecated: bool('Show deprecated ones too'),
                    page: num('Page of apps, from 1'),
                    perPage: num('Up to 50, default 20'),
                    ...PICK,
                },
            },
        },
        {
            name: 'credentials',
            description:
                'Connections. list: connections (appId narrows); test: is it alive (appId + credentialId); ' +
                'link: a link where the user connects the app themselves (keys or OAuth, secrets do not go ' +
                'through the chat): appId + title, for an expired one credentialId; link_status / link_cancel: linkId. ' +
                'Wizard of a step (bundleStepId) or of a trigger/action not yet added (triggerActionId + credentialId): ' +
                'wizard: steps and values, wizard_items: items of wizard step index (search), wizard_save: answers ' +
                '{index: value or label}; several steps of an automation: steps: [{bundleStepId, answers}] in one call ' +
                '(top-level answers are shared), wizard_refresh, wizard_create_item (item, or items for a batch: a table, sheets, ' +
                'a pipeline; created with the same connection as the step; use this, not third-party connectors). Details: describe {topic: "connections"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'test', 'link', 'link_status', 'link_cancel', 'wizard', 'wizard_items', 'wizard_save', 'wizard_refresh', 'wizard_create_item'] },
                    ...SPACE,
                    appId: num('App ID (partnerId)'),
                    credentialId: num('Connection ID'),
                    query: str('list: part of the connection title'),
                    title: str('link: title of the new connection'),
                    linkId: num('link_status, link_cancel: link ID'),
                    bundleStepId: num('wizard: automation step ID'),
                    bundleId: num('wizard: automation ID of the step'),
                    triggerActionId: num('wizard: trigger/action ID, if the step does not exist yet'),
                    index: num('wizard_items, wizard_refresh, wizard_create_item: wizard step number'),
                    search: str('wizard_items: search in items'),
                    answers: { type: 'object', description: '{index: value}: wizard answers' },
                    item: { type: 'object', description: 'wizard_create_item: fields of the new item' },
                    items: { type: 'array', items: { type: 'object' }, description: 'wizard_create_item: several items on wizard step index (sheets)' },
                    steps: { type: 'array', items: { type: 'object' }, description: 'wizard_save: [{bundleStepId, answers}]: a batch of steps of the automation (bundleId)' },
                    dryRun: bool('link, wizard_save, wizard_create_item: check without writing'),
                    confirmed: bool('wizard_save in an automation not created in this session: the user approved'),
                },
                required: ['action'],
            },
        },
        {
            name: 'get_logs',
            description:
                'Run history of automations. Without eventStepId: events from newest to oldest (runs with data/error, start, ' +
                'stop, blocks); status: 0 everything non-empty, 1 with data, 2 with errors, 3 data or errors, ' +
                '4 system, 5 successful; withSteps: steps of each run. eventStepId: a run step with its ' +
                'data; raw: true: raw log of the step (what was sent to the app API and what came back, secrets ' +
                'hidden), only if raw logs are enabled in the workspace (list_workspaces → rawLogs). ' +
                `Run history is kept for no more than ${HISTORY_DAYS} days: an earlier dateFrom is cut with an explanation.`,
            inputSchema: {
                type: 'object',
                properties: {
                    ...SPACE,
                    bundleId: num('Only this automation'),
                    groupId: num('Only automations of the group'),
                    status: num('Filter 0–5'),
                    searchText: str('Search in data, 3 characters or more'),
                    dateFrom: str('YYYY-MM-DD, default 7 days ago'),
                    dateTo: str('YYYY-MM-DD, default today'),
                    withSteps: bool('Steps of each run'),
                    eventStepId: num('Run step ID (steps[].id from events)'),
                    version: num('Run history version of the event (1|2), if known'),
                    raw: bool('With eventStepId: raw request log'),
                    page: num('Page, from 1'),
                    perPage: num(`${EVENTS_PER_PAGE_MIN}–${EVENTS_PER_PAGE_MAX}, default 20`),
                    ...PICK,
                },
            },
        },
        {
            name: 'logs_report',
            description:
                'Summaries without a wall of records. kind: "runs": operations, transactions, errors by period and top ' +
                'automations (detail: row by row, automation × period); "errors": run history errors for a period, grouped ' +
                'by text and by automation (the server pages through the run history itself); "transactions": transactions for the current ' +
                'billing period and 24 hours; "export": events for a period in CSV/JSON (columns, format) for tables and charts; ' +
                '"lookup": whether values from a list are in the run history (order IDs, phones; ' + `up to ${LOOKUP_MAX_VALUES}` + ') and whether ' +
                'their runs reached step stepId successfully: the server picks search by value or a pass over the run history, retries failures and writes files. For a large list ' +
                'the response has jobId: call again with jobId until done. Do not write scripts or page through get_logs for this.',
            inputSchema: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['runs', 'errors', 'transactions', 'export', 'lookup'] },
                    ...SPACE,
                    bundleId: num('Only this automation'),
                    groupId: num('errors: only automations of the group'),
                    dateFrom: str('YYYY-MM-DD'),
                    dateTo: str('YYYY-MM-DD'),
                    groupBy: { type: 'string', enum: ['hour', 'day', 'week', 'month'], description: 'runs: aggregation interval' },
                    detail: bool('runs: row by row'),
                    status: num('export: run history filter 0–5 (2: with errors)'),
                    columns: { type: 'array', items: { type: 'string', enum: EXPORT_COLUMNS }, description: 'export: columns' },
                    format: { type: 'string', enum: ['csv', 'json'], description: 'export: format (csv)' },
                    stepId: num('lookup: automation step (get_bundle_tree) whose success to check'),
                    dataStepId: num('lookup scan: step whose data to search for the values (default: the first one, the trigger)'),
                    targets: {
                        type: 'array',
                        items: { type: 'object', properties: { bundleId: { type: 'number' }, stepId: { type: 'number' }, dataStepId: { type: 'number' } }, required: ['bundleId'] },
                        description: 'lookup: several automations at once, each with its own step',
                    },
                    mode: { type: 'string', enum: LOOKUP_MODES, description: 'lookup: auto (by time estimate), search: API search per value, scan: a pass over the run history' },
                    values: { type: 'array', items: { type: 'string' }, description: 'lookup: values to search for, 3 characters or more' },
                    valuesFile: str('lookup, local: a file with values, one per line (# for comments)'),
                    jobId: str('lookup: continue a job'),
                },
                required: ['kind'],
            },
        },
        {
            name: 'describe',
            description: `Reference on format and codes, instead of long descriptions in every tool. topic: ${TOPICS.join(', ')}.`,
            inputSchema: {
                type: 'object',
                properties: { topic: { type: 'string', enum: TOPICS } },
                required: ['topic'],
            },
        },
    ];

    /* ───────────────────────── handlers ───────────────────────── */

    const handlers = {
        async list_workspaces({ refresh = false } = {})
        {
            const tree = await client.tree({ refresh });
            if (!tree.ok) return explain(tree, { what: 'reading workspaces' });

            const many = (await client.spaces()).length > 1;
            return ok({
                workspaces: tree.workspaces.map((w) => ({
                    id: w.id,
                    title: w.title,
                    ...(tree.workspaces.length > 1 && w.id === tree.native ? { native: true } : {}),
                    rawLogs: w.hasAccessToRawBundleEventLogs === true,
                    spaces: w.spaces.map((s) => ({ id: s.id, title: s.title })),
                    ...(w.spacesError ? { spacesError: w.spacesError } : {}),
                })),
                note: many ? 'There are several spaces: pass spaceId to tools without bundleId.' : 'There is one space: the server selects it automatically.',
            });
        },

        async get_bundles({ spaceId, ids: only, query, status, groupId, groups = false, sort = '-dateUpdated', page = 1, perPage = 20, pick } = {})
        {
            const size = clampInt(perPage, 1, PER_PAGE_MAX, 20);
            const wanted = ids(only);
            // GET /bundle also returns deleted ones; without this filter they are in the list.
            const filter = {
                dateDeleted: { NULL: '' },
                ...(ids(status).length ? { status: { in: ids(status) } } : {}),
                ...(groupId !== undefined ? { groupId } : {}),
                ...(wanted.length ? { id: { in: wanted } } : {}),
            };
            const req = {
                verb: 'GET',
                path: '/bundle',
                query: {
                    expand: 'steps', sort, filter, ...(query ? { query } : {}),
                    page: wanted.length ? 1 : page,
                    'per-page': wanted.length ? PER_PAGE_MAX : size,
                },
            };

            const all = await client.spaces();
            const single = spaceId !== undefined || all.length <= 1;

            let parts;
            if (single)
            {
                const { scope, error } = await scopeOr({ spaceId });
                if (error) return error;
                parts = [{ scope, res: await client.call({ ...req, scope }) }];
            }
            else
            {
                parts = await Promise.all(all.map(async (s) => ({ scope: { ...s, multi: true }, res: await client.call({ ...req, scope: s }) })));
            }

            const failed = parts.filter((p) => !p.res.ok);
            if (failed.length === parts.length) return explain(failed[0].res, { what: 'automation list', scope: failed[0].scope });

            const rows = parts.flatMap((p) => (p.res.ok ? p.res.data.map((b) => ({ b, scope: p.scope })) : []));
            for (const { b, scope } of rows) client.rememberBundle(b.id, scope);

            await catalog.warm({ partnerIds: rows.flatMap(({ b }) => (b.steps ?? []).map((s) => s.partnerId)) });

            const bundles = rows.map(({ b, scope }) => applyPick(bundleBrief(b, { appTitle, scope }), pick));
            const missing = wanted.filter((id) => !rows.some(({ b }) => Number(b.id) === id));

            let groupList = null;
            if (groups && single)
            {
                const g = await client.callAll({ verb: 'GET', path: '/bundle/group', scope: parts[0].scope });
                groupList = g.ok ? g.data.map((x) => ({ id: x.id, name: x.name ?? x.title })) : { error: explain(g).errors[0] };
            }

            const total = parts.reduce((sum, p) => sum + (p.res.ok ? p.res.pagination?.total ?? p.res.data.length : 0), 0);

            return ok({
                ...(wanted.length ? {} : { total, page, perPage: size, ...(single ? { pageCount: parts[0].res.pagination?.pageCount ?? null } : {}) }),
                bundles,
                ...(missing.length ? { notFound: missing } : {}),
                ...(groupList ? { groups: groupList } : {}),
                ...(groups && !single ? { groupsNote: 'each space has its own groups: pass spaceId' } : {}),
                ...(failed.length ? { unavailable: failed.map((p) => ({ spaceId: p.scope.spaceId, error: explain(p.res).errors[0] })) } : {}),
                ...(!single && !wanted.length ? { note: `collected from ${all.length} spaces; page/perPage apply to each` } : {}),
            });
        },

        async get_bundle_tree({ bundleId, checks = true, pick })
        {
            const { scope, error } = await scopeOr({ bundleId });
            if (error) return error;

            const [list, steps, check] = await Promise.all([
                client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId }, expand: 'mainBranch.childBranches' }, scope }),
                bundleSteps(bundleId, scope),
                checks ? client.call({ verb: 'POST', path: '/bundle/check', body: { ids: [bundleId] }, scope }) : null,
            ]);

            if (!list.ok) return explain(list, { what: 'reading the automation', scope });
            const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
            if (!bundle) return fail(`automation ${bundleId} not found in space ${scope.spaceId}`);
            if (!steps.ok) return explain(steps, { what: 'reading steps', scope });

            await catalog.warm({
                partnerIds: steps.data.map((s) => s.partnerId),
                triggerActionIds: steps.data.map((s) => s.triggerActionId),
            });

            // Wizards: only for steps whose trigger/action has one; requests run at once.
            const wizards = new Map();
            if (checks)
            {
                const withWizard = steps.data.filter((s) => catalog.triggerAction(s.triggerActionId)?.wizard);
                await Promise.all(withWizard.map(async (s) => {
                    const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query: { bundleStepId: s.id }, scope });
                    if (!res.ok) { wizards.set(s.id, { error: res.errors?.[0] ?? `HTTP ${res.status}` }); return; }
                    const bad = wizardBrief(res.data).steps.filter((w) => w.valid === false || (w.required && (w.value === undefined || w.value === null || w.value === '')));
                    if (bad.length) wizards.set(s.id, { notPassed: bad.map((w) => `${w.index} "${w.title}"`) });
                }));
            }

            const extras = new Map(steps.data.map((s) => {
                const detail = stepDetail(s, names);
                return [s.id, {
                    ...(detail.missingRequired ? { missingRequired: detail.missingRequired } : {}),
                    ...(detail.validation ? { validation: detail.validation } : {}),
                    ...(wizards.has(s.id) ? { wizard: wizards.get(s.id) } : {}),
                }];
            }));

            const branches = stepTree(steps.data, { ...names, catalog, mainBranch: bundle.mainBranch })
                .map((branch) => ({ ...branch, steps: branch.steps.map((s) => ({ ...s, ...extras.get(s.id) })) }));

            const checkResult = check?.ok && Array.isArray(check.data)
                ? check.data.find((c) => String(c.id) === String(bundleId)) ?? null
                : null;

            const tree = {
                ...bundleBrief(bundle, { appTitle, withSteps: false }),
                dateCreated: bundle.dateCreated,
                ...(bundle.nextRunDate ? { nextRunDate: bundle.nextRunDate } : {}),
                ...(bundle.historicRun ? { historicRun: historicBrief(bundle.historicRun) } : {}),
                spaceId: scope.spaceId,
                stepsTotal: steps.data.length,
                branches,
                ...(checks ? { checks: checksBrief(checkResult, check) } : {}),
            };

            return ok(applyPick(tree, pick));
        },

        async get_steps({ ids: wanted, bundleId, expand = [], pick })
        {
            const list = [...new Set(ids(wanted))];
            if (!list.length) return fail('ids: at least one step ID is required');
            if (list.length > MAX_STEPS) return fail(`up to ${MAX_STEPS} steps per call, got ${list.length}`);

            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : {});
            if (error) return fail(`${error.errors[0]}, or pass the bundleId of the steps`);

            const res = await client.callAll({
                verb: 'GET',
                path: '/bundle/data',
                query: {
                    filter: { id: { in: list } },
                    // customFieldGroups and rowSections: groups of static custom fields (empty ones too) and object-array fields.
                    expand: ['triggerAction.validation', 'triggerAction.customFieldGroups', 'triggerAction.rowSections',
                        ...(has(expand, 'samples') ? ['samples'] : []),
                        ...(has(expand, 'options') ? ['triggerAction.customVariablesSets'] : [])].join(','),
                },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'reading steps', scope });

            const found = new Map((res.data ?? []).map((d) => [Number(d.id), d]));
            await catalog.warm({
                partnerIds: [...found.values()].map((s) => s.partnerId),
                triggerActionIds: [...found.values()].map((s) => s.triggerActionId),
            });

            const items = await Promise.all(list.map(async (id) => {
                const step = found.get(id);
                if (!step) return { id, error: `step ${id} not found${bundleId ? '' : ' (if it is in another space, pass bundleId)'}` };

                try
                {
                    const out = stepDetail(step, { ...names, allFields: has(expand, 'allFields') });
                    if (has(expand, 'samples'))
                    {
                        const samples = Array.isArray(step.samples) ? step.samples : [];
                        out.samples = samples.slice(0, 3).map(sampleBrief);
                        if (samples.length > 3) out.samplesMore = samples.length - 3;
                    }
                    if (has(expand, 'prevFields')) out.prevFields = await prevFields(step, scope);
                    if (has(expand, 'wizard')) out.wizardSteps = await wizardOf({ bundleStepId: id }, scope);
                    if (has(expand, 'options')) out.options = await options.optionsOf(step, scope);
                    return applyPick(out, pick);
                }
                catch (err)
                {
                    return { id, error: err.message };
                }
            }));

            return ok({ steps: items });
        },

        async search_catalog({ query, alias, appIds, kind = 'all', instruments = false, includeDeprecated = false, page = 1, perPage = 20, pick } = {})
        {
            const apps = ids(appIds);
            if (!query && !alias && !apps.length && !instruments)
            {
                return fail('need query or alias (search), appIds (triggers and actions) or instruments: true');
            }
            if (apps.length > MAX_APPS) return fail(`appIds: up to ${MAX_APPS} per call`);

            const out = {};

            if (query || alias)
            {
                const size = clampInt(perPage, 1, PER_PAGE_MAX, 20);
                const res = await client.call({
                    verb: 'GET',
                    path: '/partners/info',
                    query: {
                        filter: { ...(query ? { title: { like: query } } : {}), ...(alias ? { shortName: alias } : {}) },
                        fields: 'partnerId,title,shortName,hasCredential,hasGlobalWebhook,deprecated,isPremium,description',
                        page,
                        'per-page': size,
                    },
                });
                if (!res.ok) return explain(res, { what: 'app search' });

                out.apps = {
                    ...pageInfo(res, page, size),
                    items: res.data.filter((p) => includeDeprecated || !p.deprecated).map((p) => applyPick({
                        appId: p.partnerId,
                        title: p.title,
                        alias: p.shortName,
                        ...(p.hasCredential === false ? { noCredential: true } : {}),
                        ...(p.hasGlobalWebhook ? { globalWebhook: true } : {}),
                        ...(p.isPremium ? { premium: true } : {}),
                        ...(p.deprecated ? { deprecated: true } : {}),
                        ...(p.description ? { description: shorten(p.description, 120) } : {}),
                    }, pick)),
                };

                // Several similar apps: the user chooses. The model must not silently take
                // the first one or the "best match" by its own check. Remember the choices: create_steps
                // will not accept a step of such an app without chosenApps.
                const found = out.apps.items;
                if (found.length > 1)
                {
                    appChoices.offer(res.data.filter((p) => includeDeprecated || !p.deprecated).map((p) => ({
                        appId: p.partnerId,
                        title: p.title,
                        ...(p.description ? { description: shorten(p.description, 120) } : {}),
                    })));
                    out.apps.choose = `Matching apps: ${found.length}${out.apps.total > found.length ? ` (${out.apps.total} in total)` : ''}. ` +
                        'Show the user the choices with descriptions and ask which one to use, before create_steps. Do not choose yourself: ' +
                        'neither the first one nor the "best" one by connections or description. Skip the question only if the user named ' +
                        'one so that the others do not fit (a full name like "Telegram bot (Albato)"); just ' +
                        '"telegram" is not that. "Any account / credential" is a permission about the connection, not about the app. ' +
                        'create_steps accepts steps of these apps only with chosenApps: [appId], after the user answers.';
                }
            }

            if (query || instruments)
            {
                const tools = await catalog.instruments();
                const toolsError = catalog.instrumentsError();
                if (toolsError && instruments) return fail(`failed to load built-in tools (/instruments): ${toolsError}`);
                if (toolsError) out.instrumentsError = `built-in tools did not load (/instruments): ${toolsError}`;
                const needle = String(query ?? '').toLowerCase();
                const matched = [...tools.values()]
                    .filter((i) => instruments || String(i.label).toLowerCase().includes(needle))
                    .map((i) => ({ id: i.id, label: i.label }));
                if (matched.length || instruments) out.instruments = matched;
            }

            if (apps.length)
            {
                const results = await Promise.all(apps.map(async (appId) => {
                    const res = await client.callAll({
                        verb: 'GET',
                        path: '/partners/trigger-actions/info',
                        query: { filter: { partnerId: appId, ...(kind === 'all' ? {} : { isAction: kind === 'action' ? 1 : 0 }) } },
                    });
                    if (!res.ok) return { appId, error: explain(res).errors[0] };

                    const items = res.data.filter((t) => includeDeprecated || !t.deprecated);
                    const brief = (t) => applyPick({
                        triggerActionId: t.triggerActionId,
                        name: t.name,
                        ...(t.deprecated ? { deprecated: true } : {}),
                        ...(t.hasCredentialWizard ? { wizard: true } : {}),
                        ...(t.hasWebhookCatcher ? { webhook: true } : {}),
                        ...(t.canBeTested ? {} : { cannotTest: true }),
                        ...(t.isAction && Number(t.isDupActionApplicable) ? { duplicateSearch: true } : {}),
                        ...(t.isPremium ? { premium: true } : {}),
                        ...(t.description ? { description: shorten(t.description, 120) } : {}),
                    }, pick);

                    return {
                        appId,
                        ...(kind !== 'action' ? { triggers: items.filter((t) => !t.isAction).map(brief) } : {}),
                        ...(kind !== 'trigger' ? { actions: items.filter((t) => t.isAction).map(brief) } : {}),
                        ...(includeDeprecated || res.data.length === items.length ? {} : { hiddenDeprecated: res.data.length - items.length }),
                        ...(kind !== 'trigger' && items.some((t) => t.isAction)
                            ? { duplicatesNote: 'duplicateSearch: true: the action looks for duplicates itself (onDuplicate in update_steps). Without this flag, "find or create" is built from steps: search → Branching → update / create (describe {topic: "mapping"}).' }
                            : {}),
                    };
                }));
                out.capabilities = results;
            }

            return ok(out);
        },

        async credentials(args = {})
        {
            const { action, spaceId, appId, credentialId, query, bundleStepId, bundleId, triggerActionId, index, search, answers } = args;
            if (CONNECTION_ACTIONS.includes(action)) return connections(args);

            if (action === 'list')
            {
                const { scope, error } = await scopeOr({ spaceId, required: false });
                if (error) return error;

                const res = await client.callAll({
                    verb: 'GET',
                    path: '/credentials/list',
                    query: appId !== undefined ? { filter: { partnerId: appId } } : {},
                    scope,
                });
                if (!res.ok) return explain(res, { what: 'connection list', scope });

                let rows = res.data;
                if (appId !== undefined) rows = rows.filter((c) => Number(c.partnerId) === Number(appId));
                if (query) rows = rows.filter((c) => String(c.title ?? '').toLowerCase().includes(String(query).toLowerCase()));

                await catalog.warm({ partnerIds: rows.map((c) => c.partnerId) });

                return ok({
                    total: rows.length,
                    credentials: rows.map((c) => ({
                        id: c.id, appId: c.partnerId, app: appTitle(c.partnerId), title: c.title,
                        updated: c.updateDateTime ?? c.dateUpdated ?? null,
                    })),
                });
            }

            if (action === 'test')
            {
                if (appId === undefined || credentialId === undefined) return fail('test: appId and credentialId are required');
                const { scope, error } = await scopeOr({ spaceId, required: false });
                if (error) return error;

                const res = await client.call({
                    verb: 'GET', path: '/credentials/:partnerId/:id/test', params: { partnerId: appId, id: credentialId }, scope,
                });
                if (!res.ok)
                {
                    if (res.status === 403 || res.status === 401) return explain(res, { what: 'connection test', scope });
                    // A rejection by the app is the test result, not a tool error.
                    return ok({ credentialId, alive: false, errors: res.errors });
                }
                const alive = res.data !== false && Number(res.data?.result ?? 1) !== 0;
                return ok({ credentialId, alive, ...(res.data?.message ? { message: res.data.message } : {}) });
            }

            if (action === 'wizard' || action === 'wizard_items')
            {
                if (bundleStepId === undefined && triggerActionId === undefined)
                {
                    return fail(`${action}: need bundleStepId (a step in an automation) or triggerActionId + credentialId (not yet added)`);
                }
                const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
                if (error) return error;

                if (action === 'wizard')
                {
                    const res = await client.call({
                        verb: 'GET', path: '/bundle/credentials-wizard', query: wizardQuery({ bundleStepId, triggerActionId, credentialId }), scope,
                    });
                    if (!res.ok) return explain(res, { what: 'connection wizard', scope });
                    return ok(wizardBrief(res.data));
                }

                if (index === undefined) return fail('wizard_items: the wizard step index is required');
                const res = await client.call({
                    verb: 'POST',
                    path: '/bundle/credentials-wizard/items/:index',
                    params: { index },
                    query: { ...wizardQuery({ bundleStepId, triggerActionId, credentialId }), ...(search ? { query: search } : {}) },
                    body: wizardBody(answers),
                    scope,
                });
                if (!res.ok) return explain(res, { what: 'wizard step items', scope });

                const items = Array.isArray(res.data) ? res.data : res.data?.items ?? [];
                return ok({
                    index,
                    // The backend returns step items as {key, label}.
                    items: trim(items.map((i) => (i && typeof i === 'object' ? { value: i.key ?? i.value ?? i.id, title: i.label ?? i.title ?? i.name } : i)), { maxItems: 100 }),
                    ...(res.data?.hasMore || res.data?.nextPage ? { hasMore: true } : {}),
                });
            }

            return fail('action: list, test, wizard or wizard_items');
        },

        async get_logs({ spaceId, bundleId, groupId, status, searchText, dateFrom, dateTo, withSteps = false, eventStepId, version, raw = false, page = 1, perPage = 20, pick } = {})
        {
            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
            if (error) return error;

            if (eventStepId !== undefined)
            {
                if (raw)
                {
                    const tree = await client.tree();
                    const ws = tree.ok ? tree.workspaces.find((w) => w.id === scope.workspaceId) : null;
                    if (ws && ws.hasAccessToRawBundleEventLogs !== true)
                    {
                        return ok({ eventStepId, raw: null, note: rawLogsOff(ws) });
                    }

                    const res = await client.call({
                        verb: 'GET', path: '/bundle/events/steps/:id/raw-logs', params: { id: eventStepId },
                        query: version ? { version } : {}, scope,
                    });
                    if (res.status === 403) return ok({ eventStepId, raw: null, note: rawLogsOff(ws) });
                    // The backend keeps raw logs for 10 days and answers an old step
                    // with a validation error: this is not a failure but "the logs are gone".
                    if (!res.ok && /maximum interval/i.test((res.errors ?? []).join(' ')))
                    {
                        return ok({ eventStepId, requests: [], note: `${RAW_LOGS_EXPIRED} API response: ${res.errors.join('; ')}` });
                    }
                    if (!res.ok) return explain(res, { what: 'raw step log', scope });

                    const requests = (Array.isArray(res.data) ? res.data : []).map(rawLogBrief);
                    if (requests.length) return ok({ eventStepId, requests });

                    // Empty does not mean "there were no requests": the backend looks for logs by the step token in the
                    // "hour before the step time" window and sometimes does not find them. Give the model something to
                    // continue with, and keep it from drawing the wrong conclusion.
                    const step = await client.call({
                        verb: 'GET', path: '/bundle/events/steps/:id', params: { id: eventStepId },
                        query: { expand: 'data', ...(version ? { version } : {}) }, scope,
                    });
                    return ok({
                        eventStepId,
                        requests: [],
                        note: RAW_LOGS_EMPTY,
                        ...(step.ok ? { step: eventStepBrief(step.data), token: step.data?.token ?? null } : {}),
                    });
                }

                const res = await client.call({
                    verb: 'GET', path: '/bundle/events/steps/:id', params: { id: eventStepId },
                    query: { expand: 'data', ...(version ? { version } : {}) }, scope,
                });
                if (!res.ok) return explain(res, { what: 'run step', scope });

                return ok(applyPick(eventStepBrief(res.data), pick));
            }

            const period = clampPeriod({ dateFrom, dateTo });
            if (!period.ok) return fail(...period.errors);
            if (searchText && String(searchText).length < 3) return fail('searchText: 3 characters or more');

            const size = clampInt(perPage, EVENTS_PER_PAGE_MIN, EVENTS_PER_PAGE_MAX, 20);
            const res = await client.call({
                verb: 'GET',
                path: '/bundle/events',
                query: {
                    filter: eventsFilter({ period, bundleId, groupId, status, searchText }),
                    ...(withSteps ? { expand: 'steps' } : {}),
                    page,
                    'per-page': size,
                },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'event run history', scope });

            return ok({
                ...pageInfo(res, page, size),
                period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                ...(period.note ? { note: period.note } : {}),
                events: (res.data ?? []).map((e) => applyPick(eventBrief(e), pick)),
            });
        },

        async logs_report({ kind, spaceId, bundleId, groupId, dateFrom, dateTo, groupBy, detail = false, status, columns, format, stepId, dataStepId, targets, values, valuesFile, jobId, mode } = {})
        {
            if (kind === 'lookup') return lookup({ bundleId, stepId, dataStepId, targets, values, valuesFile, dateFrom, dateTo, jobId, mode });
            if (kind === 'export') return history.exportEvents({ spaceId, bundleId, status, dateFrom, dateTo, columns, format });

            const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
            if (error) return error;

            if (kind === 'transactions')
            {
                const res = await client.call({
                    verb: 'GET', path: '/bundle/transactions', query: bundleId !== undefined ? { id: [bundleId] } : {}, scope,
                });
                if (!res.ok) return explain(res, { what: 'transactions', scope });
                return ok({ transactions: res.data });
            }

            if (kind === 'runs')
            {
                // Same as the run history: an early dateFrom is cut to the retention period, with an explanation.
                const clamped = dateFrom ? clampPeriod({ dateFrom, dateTo }) : null;
                if (clamped && !clamped.ok) return fail(...clamped.errors);
                if (clamped) { dateFrom = clamped.dateFrom; dateTo = clamped.dateTo; }
                const res = await client.callAll({
                    verb: 'GET',
                    path: '/bundle/stats/runs',
                    query: {
                        ...(dateFrom ? { dateFrom } : {}),
                        ...(dateTo ? { dateTo } : {}),
                        ...(groupBy ? { groupBy } : {}),
                        ...(bundleId !== undefined ? { bundleIds: [bundleId] } : {}),
                        ...(groupId !== undefined ? { groupId } : {}),
                    },
                    scope,
                    maxPages: 20,
                });
                if (!res.ok) return explain(res, { what: 'run statistics', scope });

                // The period label is midnight in the workspace time zone.
                const offset = await client.timezoneOffset(scope.workspaceId);
                const rows = (res.data ?? []).map((r) => ({ period: periodLabel(r.timestamp, offset, groupBy), ...omit(r, ['timestamp']) }));

                return ok({
                    ...summarizeRuns(rows),
                    ...(clamped?.note ? { periodNote: clamped.note } : {}),
                    ...(detail ? { rows } : { note: 'summary; row by row: detail: true' }),
                    ...(res.truncated ? { truncated: res.truncated } : {}),
                });
            }

            if (kind === 'errors')
            {
                const period = clampPeriod({ dateFrom, dateTo });
                if (!period.ok) return fail(...period.errors);

                const filter = eventsFilter({ period, bundleId, groupId, status: 2 });
                const events = [];
                let pageCount = 1;
                let total = null;
                for (let p = 1; p <= Math.min(pageCount, REPORT_MAX_PAGES); p += 1)
                {
                    const res = await client.call({
                        verb: 'GET', path: '/bundle/events', query: { filter, expand: 'steps', page: p, 'per-page': REPORT_PAGE }, scope,
                    });
                    if (!res.ok) return explain(res, { what: 'event run history', scope });
                    events.push(...(res.data ?? []));
                    pageCount = res.pagination?.pageCount ?? 1;
                    total = res.pagination?.total ?? total;
                }

                return ok({
                    period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                    ...(period.note ? { note: period.note } : {}),
                    ...summarizeErrors(events),
                    ...(total !== null && total > events.length
                        ? { partial: `processed ${events.length} of ${total} events with errors: narrow the period or set bundleId` }
                        : {}),
                });
            }

            return fail('kind: runs, errors, transactions or export');
        },

        async describe({ topic })
        {
            const text = describeTopic(topic);
            return text ? ok(text) : fail(`no topic "${topic}". Available: ${TOPICS.join(', ')}`);
        },
    };

    /** Fields of previous steps with ready tags and examples from samples. */
    const prevFields = async (step, scope) => {
        const res = await client.call({
            verb: 'GET',
            path: '/bundle/:bundleId/steps/:id/prev-step-fields',
            params: { bundleId: step.bundleId, id: step.id },
            scope,
        });
        if (!res.ok) return { error: explain(res).errors[0] };

        const prev = Array.isArray(res.data) ? res.data : [];
        const prevIds = prev.map((p) => p.id);

        // Example values come from samples of previous steps (the active one, otherwise the first).
        const samples = prevIds.length
            ? await client.callAll({
                verb: 'GET', path: '/bundle/data', query: { filter: { id: { in: prevIds } }, expand: 'samples' }, scope,
            })
            : { ok: true, data: [] };
        const byId = new Map((samples.ok ? samples.data : []).map((d) => [Number(d.id), d]));
        await catalog.warm({
            partnerIds: [...byId.values()].map((d) => d.partnerId),
            triggerActionIds: [...byId.values()].map((d) => d.triggerActionId),
        });

        return prev.map((p) => {
            const data = byId.get(Number(p.id));
            const list = Array.isArray(data?.samples) ? data.samples : [];
            const sample = list.find((s) => s.id === data?.activeSampleId) ?? list[0];
            const values = sample?.data?.variables ?? {};
            const vars = Array.isArray(p.variables) ? p.variables : [];

            return {
                stepId: p.id,
                ...(data ? { app: data.partnerId === 1 ? 'Built-in tools' : appTitle(data.partnerId), step: stepTitle(data) } : {}),
                fields: trim(vars.map((v) => {
                    const example = values[v.name]?.v ?? v.value;
                    return {
                        tag: `{%${p.id}:${v.name}%}`,
                        label: typeof v.label === 'string' ? v.label.trim() : v.label,
                        ...(example !== undefined && example !== null && example !== '' ? { example } : {}),
                    };
                }), { maxString: 80, maxItems: 150 }),
                ...(sample ? {} : { noSample: true }),
            };
        });
    };

    const wizardOf = async (query, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query, scope });
        return res.ok ? wizardBrief(res.data).steps : { error: explain(res).errors[0] };
    };

    // State writes: a separate module, sharing context and error handling with reads.
    const actions = createActionTools({ client, state, tokenName, elicit, scopeOr, explain });

    // Building; after a write it returns a fresh automation map via the same get_bundle_tree.
    const readTree = async (bundleId) => {
        const res = await handlers.get_bundle_tree({ bundleId, checks: false });
        return res.ok ? res.data : null;
    };
    const build = createBuildTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, readTree, appChoices });

    // Mapping; after a write it returns steps the same way as get_steps.
    const readSteps = async (bundleId, ids) => {
        const res = await handlers.get_steps({ ids, bundleId });
        return res.ok ? res.data.steps : null;
    };
    const mapping = createMappingTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, readSteps });

    // Tests: step by step first, a run of the whole automation separately.
    const testing = createTestingTools({ client, state, tokenName, elicit, scopeOr, explain, catalog, ...(sleep ? { sleep } : {}) });

    const all = { ...handlers, ...actions.handlers, ...build.handlers, ...mapping.handlers, ...testing.handlers, ...history.handlers, ...options.handlers, ...billing.handlers };

    // Links to automations in the Albato app: one pass over the response, not in every tool (links.mjs).
    const linked = Object.fromEntries(Object.entries(all).map(([name, fn]) => [name, LINKED_TOOLS.has(name)
        ? async (args) => {
            const res = await fn(args);
            return res?.ok ? { ...res, data: withBundleLinks(res.data, baseUrl, { rootIsBundle: name === 'get_bundle_tree' }) } : res;
        }
        : fn]));

    return {
        definitions: [...definitions, ...actions.definitions, ...build.definitions, ...mapping.definitions, ...testing.definitions, ...history.definitions, ...options.definitions, ...billing.definitions],
        handlers: linked,
        catalog, tokenName, state,
    };
};

/* ───────────────────────── helpers ───────────────────────── */

/** /bundle/events filter: date in the workspace time zone, searchText as a substring match. */
const eventsFilter = ({ period, bundleId, groupId, status, searchText }) => ({
    dateCreated: { gte: `${period.dateFrom} 00:00:00`, lte: `${period.dateTo} 23:59:59` },
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(searchText ? { searchText: { like: searchText } } : {}),
});

const RAW_LOGS_EXPIRED = 'Raw logs are kept for 10 days: for this step they are already gone. Investigate using the step data (get_logs with eventStepId, without raw).';

const RAW_LOGS_EMPTY = 'The API found no raw logs for this step. This does NOT mean there was no request to the app: ' +
    'the backend looks for them by the step token in the "hour before the step time" window and does not always find them. Investigate using the step data ' +
    '(step: error, field values, response code); it is enough to understand what was sent and why it was rejected.';

const rawLogsOff = (ws) => `raw logs are not enabled in workspace${ws ? ` "${ws.title}"` : ''}. Investigate using the run ` +
    'step (get_logs with eventStepId, without raw): it has the status, error and step data.';

/** /bundle/check result: readiness and reasons. A running automation is always "already started". */
export const checksBrief = (result, res) => {
    if (!res) return null;
    if (!res.ok) return { error: (res.errors ?? []).join('; ') };
    if (!result) return { ready: null, note: 'the backend did not return a check for this automation' };

    const bundleErrors = result.bundleErrors ?? [];
    const running = bundleErrors.some((e) => /already started/i.test(String(e)));
    const stepsErrors = Array.isArray(result.stepsErrors)
        ? result.stepsErrors
        : Object.entries(result.stepsErrors ?? {}).map(([stepId, errors]) => ({ stepId: Number(stepId), errors }));

    return {
        ready: !result.hasErrors,
        ...(bundleErrors.length ? { bundleErrors } : {}),
        ...(stepsErrors.length ? { stepsErrors: trim(stepsErrors) } : {}),
        ...(running ? { note: 'the automation is already running: the backend checks readiness only for a stopped one' } : {}),
    };
};

/** Run step: status, error, step data (trimmed). */
export const eventStepBrief = (s) => ({
    id: s.id,
    stepId: s.bundleDataId,
    triggerActionId: s.triggerActionId,
    order: s.stepLevel,
    date: s.dateCreated,
    status: s.status,
    ...(s.resultMessage ? { result: s.resultMessage } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.warning ? { warning: s.warning } : {}),
    ...(s.hasActiveRerun ? { rerunning: true } : {}),
    ...(s.data
        ? {
            data: {
                values: Object.fromEntries((s.data.variables ?? []).map((v) => [v.n, trim(v.v, { maxString: 200 })])),
                ...(Array.isArray(s.data.rowSections) && s.data.rowSections.length ? { rowSections: trim(s.data.rowSections, { maxItems: 3, maxString: 120 }) } : {}),
            },
        }
        : {}),
});

/** Raw log record: secrets hidden, bodies trimmed. */
export const rawLogBrief = (r) => ({
    at: r.dateTime,
    request: {
        method: r.requestMethod,
        url: maskUrl(r.requestUrl),
        headers: (r.requestHeaders ?? []).map(maskHeaderLine),
        ...(r.requestBody ? { body: trim(maskBody(r.requestBody), { maxString: 2000 }) } : {}),
    },
    response: {
        status: String((r.responseHeaders ?? [])[0] ?? '').trim() || null,
        headers: (r.responseHeaders ?? []).slice(1).map(maskHeaderLine),
        ...(r.responseBody ? { body: trim(maskBody(r.responseBody), { maxString: 2000 }) } : {}),
    },
});

/** Error text without numbers and ids, so identical errors fall into one group. */
const errorKey = (text) => String(text ?? '').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);

/** Run history error summary: by text (with steps and an example) and by automation. */
export const summarizeErrors = (events) => {
    const byText = new Map();
    const byBundle = new Map();

    for (const e of events)
    {
        const steps = (Array.isArray(e.steps) ? e.steps.flat() : []).filter((s) => s?.error);
        const errors = steps.length ? steps.map((s) => ({ text: s.error, stepId: s.bundleDataId })) : [{ text: e.error ?? '(no error text)', stepId: null }];

        const b = byBundle.get(e.bundleId) ?? { bundleId: e.bundleId, errors: 0, last: null };
        b.errors += 1;
        if (!b.last || e.dateCreated > b.last) b.last = e.dateCreated;
        byBundle.set(e.bundleId, b);

        for (const err of errors)
        {
            const key = errorKey(err.text);
            const g = byText.get(key) ?? { error: shorten(String(err.text), 300), count: 0, bundles: new Set(), steps: new Set(), last: null, exampleEventId: e.id };
            g.count += 1;
            g.bundles.add(e.bundleId);
            if (err.stepId) g.steps.add(err.stepId);
            if (!g.last || e.dateCreated > g.last) { g.last = e.dateCreated; g.exampleEventId = e.id; }
            byText.set(key, g);
        }
    }

    return {
        eventsWithErrors: events.length,
        byError: [...byText.values()].sort((a, b) => b.count - a.count).slice(0, 20)
            .map((g) => ({ ...g, bundles: [...g.bundles], steps: [...g.steps].slice(0, 10) })),
        byBundle: [...byBundle.values()].sort((a, b) => b.errors - a.errors).slice(0, 20),
    };
};

export { validationOf };
