/**
 * Managing automation state, two tools:
 *   bundles_action: play / pause / delete / restore / copy / move_to_group by ids,
 *                   groups (create_group / rename_group / delete_group), cancelling a data migration;
 *   update_bundle:  name, group, schedule, launch mode.
 *
 * Safety:
 *  - dryRun on every write: what will change, without writing;
 *  - the user's confirmation for play, pause, delete, delete_group with automations, switching to
 *    data migration mode, and for any operation on many automations (MASS_CONFIRM or more).
 *    If the host supports elicitation, we ask the user directly, bypassing the model. If not, the first call
 *    returns a preview and the second, with confirmed: true, executes; the model must show the preview to the user;
 *  - automations only by an explicit list of ids (no "everything in the space"), up to MAX_IDS per call;
 *  - before play: /bundle/check; automations that are not ready are not started, the reason is in the response;
 *  - every executed write goes to the audit log (.state/audit.jsonl) without tokens; what was created goes to the session log.
 */

import { BUNDLE_STATUS, HISTORIC_RUN_TYPE, LAUNCH_MODE, RUNNING_STATUSES, label } from './statuses.mjs';

export const MAX_IDS = 50;
/** From how many automations confirmation is required for any action. */
export const MASS_CONFIRM = 10;

const CONFIRM_ALWAYS = new Set(['play', 'pause', 'delete']);
const BUNDLE_ACTIONS = ['play', 'pause', 'delete', 'restore', 'copy', 'move_to_group', 'cancel_historic_run'];
const GROUP_ACTIONS = ['create_group', 'rename_group', 'delete_group'];

/** Schedule mode (Schedule.mode). */
export const SCHEDULE_MODE = {
    0: 'custom schedule', 1: 'one time', 2: 'once a day', 3: 'daily', 4: 'on days of the month', 5: 'on days of the week',
};
const SCHEDULE_KEYS = ['mode', 'oneTime', 'frequency', 'startDate', 'endDate', 'timeIntervalFrom', 'timeIntervalTo', 'daysOfWeek', 'daysOfMonth'];

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

const ids = (value) => [...new Set((Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map(Number).filter(Number.isFinite))];

const WRITE_FLAGS = {
    dryRun: bool('Only show what will change, without writing'),
    confirmed: bool('The user saw the preview and approved. Set only after their explicit "yes" in the chat'),
};

export const createActionTools = ({ client, state, tokenName, elicit, scopeOr, explain }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const remember = (kind, id) => state?.session?.record({ kind, id });

    /**
     * The user's confirmation. Returns null (go ahead) or a ready tool response
     * (preview / refusal). Elicitation outranks confirmed: the model cannot approve on the user's behalf.
     */
    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;

        const answer = elicit ? await elicit({ message, title: 'Run' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });

        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true,
            ...preview,
            howTo: 'Show this preview to the user in full. Only after their explicit approval in the chat, call ' +
                'the same request with confirmed: true. Do not confirm on your own.',
        });
    };

    /** Automations by ids, grouped by space: {groups: [{scope, bundles}], missing}. */
    const loadBundles = async (list, { withSchedule = false } = {}) => {
        const located = await Promise.all(list.map(async (id) => ({ id, scope: await client.scopeFor({ bundleId: id }) })));
        const missing = located.filter((x) => !x.scope.ok).map((x) => x.id);

        const bySpace = new Map();
        for (const { id, scope } of located.filter((x) => x.scope.ok))
        {
            const key = `${scope.workspaceId}:${scope.spaceId}`;
            if (!bySpace.has(key)) bySpace.set(key, { scope, ids: [] });
            bySpace.get(key).ids.push(id);
        }

        const groups = await Promise.all([...bySpace.values()].map(async ({ scope, ids: group }) => {
            const res = await client.call({
                verb: 'GET',
                path: '/bundle',
                query: { filter: { id: { in: group } }, 'per-page': MAX_IDS, ...(withSchedule ? { expand: 'schedule' } : {}) },
                scope,
            });
            return { scope, ids: group, res, bundles: res.ok ? res.data : [] };
        }));

        const failed = groups.find((g) => !g.res.ok);
        if (failed) return { error: explain(failed.res, { what: 'reading automations', scope: failed.scope }) };

        const found = new Set(groups.flatMap((g) => g.bundles.map((b) => Number(b.id))));
        return { groups, missing: [...missing, ...list.filter((id) => !missing.includes(id) && !found.has(id))] };
    };

    /** What the automation's trigger supports: launch modes and data migration types. null means unknown. */
    const historicSupport = async (bundleId, scope) => {
        const steps = await client.call({ verb: 'GET', path: '/bundle/:bundleId/steps', params: { bundleId }, query: { 'per-page': 50 }, scope });
        const trigger = steps.ok ? [...steps.data].sort((a, b) => (a.level ?? 0) - (b.level ?? 0))[0] : null;
        if (!trigger) return null;

        const info = await client.call({
            verb: 'GET', path: '/partners/trigger-actions/info',
            query: { filter: { triggerActionId: trigger.triggerActionId }, fields: 'triggerActionId,name,bundleLaunchModes,historicRunTypes' },
        });
        const t = info.ok ? info.data?.[0] : null;
        if (!t) return null;

        const types = t.historicRunTypes && typeof t.historicRunTypes === 'object'
            ? Object.entries(t.historicRunTypes).filter(([, on]) => Number(on)).map(([k]) => Number(k))
            : [];
        return { name: t.name, modes: (t.bundleLaunchModes ?? [0]).map(Number), types };
    };

    const brief = (b) => ({ id: b.id, title: b.title, status: label(BUNDLE_STATUS, b.status), ...(b.dateDeleted ? { deleted: true } : {}) });

    /** Response of /bundle/play|pause|delete|restore: [{id, status, deleted, error}] → per automation. */
    const resultRows = (data, before) => (Array.isArray(data) ? data : []).map((r) => ({
        id: r.id,
        title: before.get(Number(r.id))?.title ?? null,
        before: before.has(Number(r.id)) ? label(BUNDLE_STATUS, before.get(Number(r.id)).status) : null,
        after: label(BUNDLE_STATUS, r.status),
        ...(r.deleted ? { deleted: true } : {}),
        ...(r.error ? { error: r.error } : {}),
    }));

    /* ───────────────────────── definitions ───────────────────────── */

    const definitions = [
        {
            name: 'bundles_action',
            description:
                `Action on automations by an explicit list of ids (up to ${MAX_IDS}): play, pause, delete (to the trash), restore, ` +
                'copy, move_to_group, cancel_historic_run; groups: create_group, rename_group, delete_group. ' +
                'play, pause, delete and actions on many automations need the user\'s confirmation: the first call returns ' +
                'a preview for them. Details: describe {topic: "actions"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: [...BUNDLE_ACTIONS, ...GROUP_ACTIONS] },
                    ids: { type: 'array', items: { type: 'number' }, description: 'Automation IDs' },
                    groupId: num('move_to_group, rename_group, delete_group: group ID'),
                    name: str('create_group, rename_group: group name'),
                    title: str('copy: name of the copy (only for a single automation)'),
                    withBundles: bool('delete_group: also delete the group\'s automations'),
                    spaceId: num('Groups: space ID, if there are several spaces'),
                    ...WRITE_FLAGS,
                },
                required: ['action'],
            },
        },
        {
            name: 'update_bundle',
            description:
                'Automation properties: title, groupId, schedule, launchMode (data migration needs the user\'s confirmation). ' +
                'Only what is passed changes; the response shows before and after. Schedule fields and modes: ' +
                'describe {topic: "actions"}; dryRun also shows the available frequencies.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('Automation ID'),
                    title: str('New name'),
                    groupId: num('Group ID, 0 for no group'),
                    schedule: { type: 'object', description: 'Schedule fields to change' },
                    launchMode: num('0 regular, 1 data migration'),
                    historicRunType: num('1 all data, 2 for a period'),
                    historicRunConfig: { type: 'object', description: '{timeFrom, timeTo, interval (days), includeToday}' },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId'],
            },
        },
    ];

    /* ───────────────────────── handlers ───────────────────────── */

    const groupAction = async ({ action, groupId, name, withBundles = false, spaceId, dryRun, confirmed }) => {
        const { scope, error } = await scopeOr({ spaceId });
        if (error) return error;

        if (action === 'create_group')
        {
            if (!name) return fail('create_group: name is required');
            const stop = await gate({ needed: false, dryRun, preview: { create: { name }, spaceId: scope.spaceId } });
            if (stop) return stop;
            const res = await client.call({ verb: 'POST', path: '/bundle/group', body: { name }, scope });
            if (!res.ok) return explain(res, { what: 'creating the group', scope });
            audit({ action, spaceId: scope.spaceId, groupId: res.data?.id, name });
            remember('group', res.data?.id);
            return ok({ group: { id: res.data?.id, name: res.data?.name ?? name } });
        }

        if (groupId === undefined) return fail(`${action}: groupId is required`);
        const current = await client.call({ verb: 'GET', path: '/bundle/group/:id', params: { id: groupId }, scope });
        // A non-existent group comes back as success:false with HTTP 200.
        if (!current.ok || !current.data) return fail(`group ${groupId} not found in space ${scope.spaceId}`);

        if (action === 'rename_group')
        {
            if (!name) return fail('rename_group: name is required');
            const stop = await gate({ needed: false, dryRun, preview: { group: groupId, before: current.data.name, after: name } });
            if (stop) return stop;
            const res = await client.call({ verb: 'PUT', path: '/bundle/group/:id', params: { id: groupId }, body: { name }, scope });
            if (!res.ok) return explain(res, { what: 'renaming the group', scope });
            audit({ action, spaceId: scope.spaceId, groupId, before: current.data.name, after: name });
            return ok({ group: { id: groupId, before: current.data.name, after: res.data?.name ?? name } });
        }

        // delete_group: the group's automations, so the preview is honest.
        const members = await client.callAll({
            verb: 'GET', path: '/bundle', query: { filter: { groupId, dateDeleted: { NULL: '' } } }, scope,
        });
        const bundles = members.ok ? members.data.map(brief) : [];
        const preview = {
            deleteGroup: { id: groupId, name: current.data.name },
            bundles: withBundles ? { delete: bundles } : { keep: bundles.length, note: 'the automations stay, without a group' },
        };
        const stop = await gate({
            needed: withBundles && bundles.length > 0,
            dryRun, confirmed, preview,
            message: `Delete group "${current.data.name}" and the ${bundles.length} automation(s) in it?\n` +
                bundles.map((b) => `• ${b.id} ${b.title} (${b.status})`).join('\n'),
        });
        if (stop) return stop;

        const res = await client.call({
            verb: 'DELETE', path: '/bundle/group/:id', params: { id: groupId },
            query: withBundles ? { withBundles: 'true' } : {}, scope,
        });
        if (!res.ok) return explain(res, { what: 'deleting the group', scope });
        audit({ action, spaceId: scope.spaceId, groupId, withBundles, bundles: bundles.map((b) => b.id) });
        return ok({ deletedGroup: groupId, ...(withBundles ? { deletedBundles: bundles.map((b) => b.id) } : {}) });
    };

    const handlers = {
        async bundles_action(args = {})
        {
            const { action, ids: raw, groupId, title, dryRun = false, confirmed = false } = args;
            if (GROUP_ACTIONS.includes(action)) return groupAction(args);
            if (!BUNDLE_ACTIONS.includes(action)) return fail(`action: one of ${[...BUNDLE_ACTIONS, ...GROUP_ACTIONS].join(', ')}`);

            const list = ids(raw);
            if (!list.length) return fail(`${action}: an explicit list of ids is required; there are no bulk "all" actions`);
            if (list.length > MAX_IDS) return fail(`up to ${MAX_IDS} automations per call, got ${list.length}`);
            if (action === 'move_to_group' && groupId === undefined) return fail('move_to_group: groupId is required (0 for no group)');
            if (action === 'copy' && title && list.length > 1) return fail('copy: title is only for copying a single automation');

            const loaded = await loadBundles(list);
            if (loaded.error) return loaded.error;
            const all = loaded.groups.flatMap((g) => g.bundles);
            const before = new Map(all.map((b) => [Number(b.id), b]));

            // What will actually be done and what is skipped, worked out up front so the preview does not lie.
            const skip = [];
            let plan = all;
            let checks = new Map();

            if (action === 'play')
            {
                const results = await Promise.all(loaded.groups.map((g) => client.call({
                    verb: 'POST', path: '/bundle/check', body: { ids: g.ids }, scope: g.scope,
                })));
                checks = new Map(results.flatMap((r) => (r.ok && Array.isArray(r.data) ? r.data : [])).map((c) => [Number(c.id), c]));

                plan = all.filter((b) => {
                    if (b.dateDeleted) { skip.push({ ...brief(b), reason: 'deleted' }); return false; }
                    if (RUNNING_STATUSES.has(Number(b.status))) { skip.push({ ...brief(b), reason: 'already running' }); return false; }
                    if (Number(b.status) === 3) { skip.push({ ...brief(b), reason: 'setup incomplete' }); return false; }
                    const c = checks.get(Number(b.id));
                    if (c?.hasErrors)
                    {
                        skip.push({ ...brief(b), reason: 'not ready to run', errors: [...(c.bundleErrors ?? []), ...flatStepErrors(c.stepsErrors)] });
                        return false;
                    }
                    return true;
                });
            }
            if (action === 'pause')
            {
                plan = all.filter((b) => {
                    if (!RUNNING_STATUSES.has(Number(b.status))) { skip.push({ ...brief(b), reason: 'not running' }); return false; }
                    return true;
                });
            }
            if (action === 'delete') plan = all.filter((b) => (b.dateDeleted ? (skip.push({ ...brief(b), reason: 'already deleted' }), false) : true));
            if (action === 'restore') plan = all.filter((b) => (!b.dateDeleted ? (skip.push({ ...brief(b), reason: 'not deleted' }), false) : true));
            if (action === 'cancel_historic_run')
            {
                plan = all.filter((b) => {
                    if (!b.historicRun || Number(b.historicRun.status) !== 4 || Number(b.status) !== 0)
                    {
                        skip.push({ ...brief(b), reason: 'no paused data migration on a stopped automation' });
                        return false;
                    }
                    return true;
                });
            }

            const verbs = {
                play: 'Start', pause: 'Stop', delete: 'Delete (to the trash)', restore: 'Restore',
                copy: 'Copy', move_to_group: `Move to group ${groupId}`, cancel_historic_run: 'Cancel data migration',
            };
            const preview = {
                action,
                [action === 'play' ? 'willStart' : 'willChange']: plan.map(brief),
                ...(skip.length ? { skipped: skip } : {}),
                ...(loaded.missing.length ? { notFound: loaded.missing } : {}),
                ...(action === 'play' ? { note: 'once started, the automation spends operations and transactions on its schedule' } : {}),
            };

            if (!plan.length) return ok({ ...preview, done: [], note: 'nothing to do' });

            const stop = await gate({
                needed: CONFIRM_ALWAYS.has(action) || plan.length >= MASS_CONFIRM,
                dryRun, confirmed, preview,
                message: `${verbs[action]}: ${plan.length} automation(s):\n${plan.map((b) => `• ${b.id} ${b.title} (${label(BUNDLE_STATUS, b.status)})`).join('\n')}` +
                    (skip.length ? `\n\nSkipped: ${skip.map((s) => `${s.id}: ${s.reason}`).join('; ')}` : ''),
            });
            if (stop) return stop;

            const planIds = new Set(plan.map((b) => Number(b.id)));
            const done = [];
            const errors = [];

            for (const g of loaded.groups)
            {
                const group = g.ids.filter((id) => planIds.has(id));
                if (!group.length) continue;

                if (['play', 'pause', 'delete', 'restore'].includes(action))
                {
                    const res = await client.call({ verb: 'POST', path: `/bundle/${action}`, body: { ids: group }, scope: g.scope });
                    if (!res.ok) { errors.push(explain(res, { what: action, scope: g.scope }).errors[0]); continue; }
                    done.push(...resultRows(res.data, before));
                }
                else if (action === 'move_to_group')
                {
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/move-to-group/:groupId', params: { groupId }, body: { ids: group }, scope: g.scope,
                    });
                    if (!res.ok) { errors.push(explain(res, { what: 'moving to the group', scope: g.scope }).errors[0]); continue; }
                    const moved = new Set((res.data?.ids ?? []).map(Number));
                    done.push(...group.map((id) => ({
                        id, title: before.get(id)?.title, groupId: moved.has(id) ? groupId : before.get(id)?.groupId ?? 0,
                        ...(moved.has(id) ? {} : { error: 'the backend did not move it (a solution automation?)' }),
                    })));
                }
                else if (action === 'copy')
                {
                    for (const id of group)
                    {
                        const res = await client.call({
                            verb: 'POST', path: '/bundle/copy/:id', params: { id },
                            body: { ...(title ? { title } : {}), normalizeLevels: true }, scope: g.scope,
                        });
                        if (!res.ok) { done.push({ id, title: before.get(id)?.title, error: explain(res).errors[0] }); continue; }
                        const newId = res.data?.newBundleId ?? res.data?.id ?? null;
                        if (newId) { remember('bundle', newId); client.rememberBundle(newId, g.scope); }
                        done.push({ id, title: before.get(id)?.title, copyId: newId, note: 'the copy is created stopped' });
                    }
                }
                else if (action === 'cancel_historic_run')
                {
                    for (const id of group)
                    {
                        const res = await client.call({ verb: 'POST', path: '/bundle/:id/historic-run/cancel', params: { id }, scope: g.scope });
                        done.push({ id, title: before.get(id)?.title, ...(res.ok ? { cancelled: true } : { error: explain(res).errors[0] }) });
                    }
                }
            }

            for (const row of done) if (!row.error) remember('bundle-touched', row.id);
            audit({ action, ids: [...planIds], ...(groupId !== undefined ? { groupId } : {}), result: done, ...(errors.length ? { errors } : {}) });

            return ok({
                action,
                done,
                ...(skip.length ? { skipped: skip } : {}),
                ...(loaded.missing.length ? { notFound: loaded.missing } : {}),
                ...(errors.length ? { errors } : {}),
            });
        },

        async update_bundle({ bundleId, title, groupId, schedule, launchMode, historicRunType, historicRunConfig, dryRun = false, confirmed = false } = {})
        {
            const loaded = await loadBundles(ids(bundleId), { withSchedule: true });
            if (loaded.error) return loaded.error;
            const group = loaded.groups[0];
            const bundle = group?.bundles[0];
            if (!bundle) return fail(`automation ${bundleId} not found`);
            const { scope } = group;

            const changes = {};
            if (title !== undefined && title !== bundle.title) changes.title = { before: bundle.title, after: title };
            if (groupId !== undefined && Number(groupId) !== Number(bundle.groupId ?? 0)) changes.groupId = { before: bundle.groupId ?? 0, after: groupId };

            let scheduleBody = null;
            if (schedule && typeof schedule === 'object')
            {
                const unknown = Object.keys(schedule).filter((k) => !SCHEDULE_KEYS.includes(k));
                if (unknown.length) return fail(`schedule: unknown fields ${unknown.join(', ')}. Available: ${SCHEDULE_KEYS.join(', ')}`);

                const current = bundle.schedule ?? {};
                const diff = Object.fromEntries(Object.entries(schedule)
                    .filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(current[k])));
                if (Object.keys(diff).length)
                {
                    scheduleBody = diff;
                    changes.schedule = {
                        before: Object.fromEntries(Object.keys(diff).map((k) => [k, current[k] ?? null])),
                        after: diff,
                        ...(diff.mode !== undefined ? { mode: label(SCHEDULE_MODE, diff.mode) } : {}),
                    };
                }
            }

            const switching = launchMode !== undefined && Number(launchMode) !== Number(bundle.launchMode ?? 0);
            if (switching)
            {
                changes.launchMode = { before: label(LAUNCH_MODE, bundle.launchMode ?? 0), after: label(LAUNCH_MODE, launchMode) };
                if (Number(launchMode) === 1)
                {
                    if (![1, 2].includes(Number(historicRunType))) return fail('data migration mode: historicRunType is required: 1 all data, 2 for a period');
                    changes.launchMode.historicRunType = label(HISTORIC_RUN_TYPE, historicRunType);
                    if (historicRunConfig) changes.launchMode.historicRunConfig = historicRunConfig;

                    // Not every trigger supports data migration: bundleLaunchModes and historicRunTypes
                    // ({"2": 1} means type 2 is available) are in the trigger catalog.
                    const support = await historicSupport(bundle.id, scope);
                    if (support && !support.modes.includes(1))
                    {
                        return fail(`trigger "${support.name}" does not support data migration`);
                    }
                    if (support && support.types.length && !support.types.includes(Number(historicRunType)))
                    {
                        return fail(`trigger "${support.name}" supports data migration only as: ` +
                            support.types.map((t) => `${t}: ${label(HISTORIC_RUN_TYPE, t)}`).join(', '));
                    }
                }
            }

            // Check the frequency against the ones available to the automation; otherwise the backend replies with an unclear validation error.
            let frequencies = null;
            if (scheduleBody?.frequency !== undefined || dryRun)
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/:id/available-frequency', params: { id: bundle.id }, scope });
                frequencies = res.ok && Array.isArray(res.data) ? res.data.map(Number) : null;
                if (scheduleBody?.frequency !== undefined && frequencies && !frequencies.includes(Number(scheduleBody.frequency)))
                {
                    return fail(`frequency ${scheduleBody.frequency}: available to this automation: ${frequencies.join(', ')} (minutes)`);
                }
            }

            const preview = {
                bundle: { id: bundle.id, title: bundle.title, status: label(BUNDLE_STATUS, bundle.status) },
                changes,
                ...(frequencies ? { availableFrequency: frequencies } : {}),
                ...(switching && Number(launchMode) === 1
                    ? { note: 'data migration exports the history in one go and spends transactions on every record' }
                    : {}),
            };
            if (!Object.keys(changes).length) return ok({ ...preview, note: 'nothing to change: the values are already set' });

            const stop = await gate({
                needed: switching && Number(launchMode) === 1,
                dryRun, confirmed, preview,
                message: `Switch automation ${bundle.id} "${bundle.title}" to data migration mode ` +
                    `(${label(HISTORIC_RUN_TYPE, historicRunType)})? Exporting the history spends transactions.`,
            });
            if (stop) return stop;

            const applied = [];
            const fails = [];
            const put = async (what, req) => {
                const res = await client.call({ ...req, params: { id: bundle.id }, scope });
                if (res.ok) applied.push(what);
                else fails.push(`${what}: ${explain(res, { what, scope }).errors[0]}`);
                return res;
            };

            if (changes.title || changes.groupId)
            {
                await put('title/groupId', {
                    verb: 'PUT', path: '/bundle/:id',
                    body: { ...(changes.title ? { title } : {}), ...(changes.groupId ? { groupId } : {}) },
                });
            }
            if (scheduleBody) await put('schedule', { verb: 'PUT', path: '/bundle/:id/schedule', body: scheduleBody });
            if (switching)
            {
                // Changing the mode requires a schedule: send the current one with the edits.
                const fullSchedule = { ...pickSchedule(bundle.schedule), ...(scheduleBody ?? {}) };
                await put('launchMode', {
                    verb: 'PUT', path: '/bundle/:id/launch-mode',
                    body: {
                        launchMode: Number(launchMode),
                        schedule: fullSchedule,
                        ...(historicRunType !== undefined ? { historicRunType } : {}),
                        ...(historicRunConfig ? { historicRunConfig } : {}),
                    },
                });
            }

            remember('bundle-touched', bundle.id);
            audit({ action: 'update_bundle', bundleId: bundle.id, changes, applied, ...(fails.length ? { errors: fails } : {}) });

            const after = await client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundle.id }, expand: 'schedule' }, scope });
            const now = after.ok ? after.data?.[0] : null;

            return ok({
                bundleId: bundle.id,
                applied,
                ...(fails.length ? { errors: fails } : {}),
                changes,
                ...(now ? {
                    now: {
                        title: now.title, groupId: now.groupId ?? 0, status: label(BUNDLE_STATUS, now.status),
                        launchMode: label(LAUNCH_MODE, now.launchMode ?? 0), schedule: pickSchedule(now.schedule),
                    },
                } : {}),
            });
        },
    };

    return { definitions, handlers };
};

const pickSchedule = (schedule) => Object.fromEntries(SCHEDULE_KEYS
    .filter((k) => schedule && schedule[k] !== undefined).map((k) => [k, schedule[k]]));

/** stepsErrors from /bundle/check (an array or an object {stepId: [errors]}) into a flat list of strings. */
const flatStepErrors = (stepsErrors) => {
    if (!stepsErrors) return [];
    const entries = Array.isArray(stepsErrors) ? stepsErrors.map((e, i) => [e?.stepId ?? i, e?.errors ?? e]) : Object.entries(stepsErrors);
    return entries.flatMap(([stepId, errs]) => (Array.isArray(errs) ? errs : [errs]).map((e) => `step ${stepId}: ${typeof e === 'string' ? e : JSON.stringify(e)}`));
};
