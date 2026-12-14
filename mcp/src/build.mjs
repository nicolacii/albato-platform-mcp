/**
 * Automation skeleton: create_bundle, create_steps, delete_steps, manage_branches.
 * Field mapping and connections live in mapping.mjs (update_steps) and connections.mjs.
 *
 * Batches: the whole batch is validated before the first write (a typo in step 37 will not
 * leave the automation half-built), then written one by one (the API has no bulk methods).
 * If a write still fails mid-batch, whatever this batch created is deleted in reverse
 * order, and the response shows what was rolled back.
 *
 * Other people's automations: changes to an automation the agent did not create in this session
 * need the user's confirmation. Its own ones need no questions: that is the build itself.
 *
 * Backend format and rules: docs/step-data-format.md.
 */

import { BUNDLE_STATUS, RUNNING_STATUSES, label } from './statuses.mjs';

export const MAX_STEP_OPS = 100;
/** Branches per manage_branches call. */
export const MAX_BRANCH_OPS = 30;
/**
 * The router with branches is built-in tool 1068 "Branching". 1030 "Router"
 * is the old one, with gotoSuccess/gotoFailure jumps: it has no branches, and steps may follow it.
 */
export const ROUTER = 1068;

/** Branch condition operators (ConditionOperator): names and codes. */
export const CONDITION = {
    equals: 1, not_equals: 2, contains: 3, not_contains: 4, begins_with: 5,
    gt: 6, gte: 7, lt: 8, lte: 9, empty: 10, not_empty: 11, in: 12, not_in: 13,
};

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

const WRITE_FLAGS = {
    dryRun: bool('Only validate and show the plan, without writing'),
    confirmed: bool('The user approved changing an automation you did not create. Set only after their explicit "yes"'),
};

/**
 * The user's connections. A connection id is NOT unique: different apps can have the same id
 * (route /credentials/:partnerId/:id; on live data, 119 collisions out of 782). A connection is the pair
 * "app + id", and that pair is what must be checked.
 */
export const credentialIndex = (list = []) => {
    const pairs = new Set(list.map((c) => `${Number(c.partnerId)}:${Number(c.id)}`));
    const appsById = new Map();
    for (const c of list)
    {
        const id = Number(c.id);
        if (!appsById.has(id)) appsById.set(id, new Set());
        appsById.get(id).add(Number(c.partnerId));
    }
    return {
        size: list.length,
        /** null means the connection fits; otherwise the error text. */
        check: (partnerId, credentialId) => {
            const id = Number(credentialId);
            if (pairs.has(`${Number(partnerId)}:${id}`)) return null;
            const apps = appsById.get(id);
            return apps?.size
                ? `credentialId ${id} is a connection of another app (${[...apps].join(', ')}), but the step belongs to app ${partnerId}`
                : `credentialId ${id}: no such connection (credentials {action: "list", appId: ${partnerId}})`;
        },
    };
};

const isRef = (value) => typeof value === 'string' && value.trim() !== '' && !/^\d+$/.test(value.trim());

export const createBuildTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, readTree, appChoices = null }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const remember = (kind, id) => state?.session?.record({ kind, id });
    const own = (bundleId) => Boolean(state?.session?.touched?.('bundle')?.has(String(bundleId)));

    /** The user's confirmation, as in bundles_action. null means go ahead. */
    const gate = async ({ needed, dryRun, confirmed, message, preview }) => {
        if (dryRun) return ok({ dryRun: true, ...preview });
        if (!needed) return null;

        const answer = elicit ? await elicit({ message, title: 'Change' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });
        if (confirmed === true) return null;

        return ok({
            needsConfirmation: true,
            ...preview,
            howTo: 'You did not build this automation in this session: show the plan to the user and call again with confirmed: true only ' +
                'after their explicit approval. Do not confirm on your own.',
        });
    };

    /** The automation, its steps and branches, in one read for batch validation. */
    const loadStructure = async (bundleId) => {
        const { scope, error } = await scopeOr({ bundleId });
        if (error) return { error };

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: bundleId }, expand: 'mainBranch.childBranches' }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/:bundleId/steps', params: { bundleId }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'reading the automation', scope }) };
        const bundle = (list.data ?? []).find((b) => String(b.id) === String(bundleId));
        if (!bundle) return { error: fail(`automation ${bundleId} not found`) };
        if (!steps.ok) return { error: explain(steps, { what: 'reading steps', scope }) };

        const branches = new Map();
        const walk = (b, parent) => {
            if (!b) return;
            branches.set(Number(b.id), { id: Number(b.id), parentBranchId: parent, title: b.title, condition: b.condition });
            for (const child of b.childBranches ?? []) walk(child, Number(b.id));
        };
        walk(bundle.mainBranch, null);

        return { scope, bundle, steps: steps.data, branches, mainBranchId: Number(bundle.mainBranch?.id) };
    };

    /** Someone else's or a running automation: a reason to ask the user. */
    const needsConsent = (bundle) => {
        if (!own(bundle.id)) return `automation ${bundle.id} "${bundle.title}" was not created in this session`;
        return null;
    };

    const runningNote = (bundle) => (RUNNING_STATUSES.has(Number(bundle.status))
        ? `the automation is running (${label(BUNDLE_STATUS, bundle.status)}): changes take effect immediately`
        : null);

    /* ───────────────────────── definitions ───────────────────────── */

    const definitions = [
        {
            name: 'create_bundle',
            description:
                'New empty automation (status "setup incomplete"): title, groupId. If there are several spaces, ' +
                'spaceId (ask the user which one). Next: create_steps.',
            inputSchema: {
                type: 'object',
                properties: {
                    title: str('Automation name, matching the purpose of the task'),
                    groupId: num('Group ID'),
                    spaceId: num('Space ID, if there are several'),
                    dryRun: WRITE_FLAGS.dryRun,
                },
                required: ['title'],
            },
        },
        {
            name: 'create_steps',
            description:
                `Add steps in a batch (up to ${MAX_STEP_OPS}): trigger, actions, built-in tools. The batch is validated ` +
                'as a whole before writing; if a write fails, what the batch created is rolled back. Step: {type, after?, branchId?, ' +
                'credentialId?, title?, ref?}; type is a triggerActionId or a built-in tool id (search_catalog); ' +
                'after is the step id, or the ref of a step from the same batch, to place it after; "start" puts it at the start of the branch; ' +
                'without after it goes to the end of the branch (the main one if there is no branchId). An app the user chose from ' +
                'several similar ones (apps.choose in search_catalog) goes into chosenApps. Order and branches: describe {topic: "build"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('Automation ID'),
                    steps: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                type: num('triggerActionId or built-in tool id'),
                                copyOf: num('Copy of this action with all its settings; placed right after it (instead of type)'),
                                after: { type: ['number', 'string'], description: 'step id, ref from the batch, or "start"' },
                                branchId: num('Branch (defaults to the main branch or the branch of the after step)'),
                                credentialId: num('Connection of the same app'),
                                title: str('Step name'),
                                ref: str('Label for referring to this step in the after of later steps'),
                            },
                        },
                    },
                    chosenApps: {
                        type: 'array',
                        items: { type: 'number' },
                        description: 'appIds the user personally chose from similar options (apps.choose); only after their answer',
                    },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId', 'steps'],
            },
        },
        {
            name: 'delete_steps',
            description:
                'Delete automation steps (cannot be restored). Deleting a Branching step deletes its branches: the steps of the first ' +
                'non-empty branch move into the Branching step\'s place, the rest are deleted. In an automation you did not create, only with the user\'s confirmation.',
            inputSchema: {
                type: 'object',
                properties: {
                    bundleId: num('Automation ID'),
                    ids: { type: 'array', items: { type: 'number' }, description: 'Step IDs' },
                    ...WRITE_FLAGS,
                },
                required: ['bundleId', 'ids'],
            },
        },
        {
            name: 'manage_branches',
            description:
                'Branches of a Branching step (1068). action: create (routerStepId, title, conditions, afterBranchId), update ' +
                '(branchId, title, conditions), delete (branchId, together with its steps), copy (branchId). Several branches in ' +
                'one call: create/update with branches: [{title, conditions, match}] / [{branchId, …}], placed in order. conditions: ' +
                '[{field: "{%step:field%}", cond: "equals"|"not_empty"|…, value}] + match: "all"|"any"; an empty ' +
                'list makes the "otherwise" branch. Operators: describe {topic: "build"}.',
            inputSchema: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['create', 'update', 'delete', 'copy'] },
                    bundleId: num('Automation ID'),
                    routerStepId: num('create: the Branching step (1068)'),
                    branchId: num('update, delete, copy: branch'),
                    afterBranchId: num('create: which branch to place it after (defaults to the last one)'),
                    title: str('Branch name'),
                    conditions: { type: 'array', items: { type: 'object' }, description: '[{field, cond, value}]' },
                    match: { type: 'string', enum: ['all', 'any'], description: 'AND / OR between conditions (all)' },
                    branches: {
                        type: 'array',
                        items: { type: 'object' },
                        description: `create, update: a batch of up to ${MAX_BRANCH_OPS} branches instead of title/conditions: [{title, conditions, match}] or [{branchId, title, conditions, match}]`,
                    },
                    ...WRITE_FLAGS,
                },
                required: ['action', 'bundleId'],
            },
        },
    ];

    /* ───────────────────────── handlers ───────────────────────── */

    const handlers = {
        async create_bundle({ title, groupId, spaceId, dryRun = false } = {})
        {
            if (!title || !String(title).trim()) return fail('title: an automation name is required');

            const { scope, error } = await scopeOr({ spaceId });
            if (error) return fail(`${error.errors[0]} Ask the user which space to create the automation in.`);

            const body = { title: String(title).trim(), ...(groupId ? { groupId } : {}), createByMCP: true };
            if (dryRun) return ok({ dryRun: true, create: body, spaceId: scope.spaceId });

            const res = await client.call({ verb: 'POST', path: '/bundle', body, scope });
            if (!res.ok) return explain(res, { what: 'creating the automation', scope });

            const id = res.data?.id;
            remember('bundle', id);
            client.rememberBundle(id, scope);
            audit({ action: 'create_bundle', bundleId: id, spaceId: scope.spaceId, title: body.title });

            return ok({
                bundleId: id,
                title: res.data?.title ?? body.title,
                status: label(BUNDLE_STATUS, res.data?.status),
                spaceId: scope.spaceId,
                mainBranchId: res.data?.mainBranch?.id ?? null,
                next: 'create_steps: the trigger, then actions',
            });
        },

        async create_steps({ bundleId, steps, chosenApps = [], dryRun = false, confirmed = false } = {})
        {
            if (!Array.isArray(steps) || !steps.length) return fail('steps: at least one step is required');
            if (steps.length > MAX_STEP_OPS) return fail(`up to ${MAX_STEP_OPS} steps per call, got ${steps.length}`);

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            // Step copies (copyOf): the backend places the copy right after the original, with all its settings.
            // Only an action can be copied, not a trigger or a Branching step; copies are not mixed with new steps in one batch.
            const copies = steps.filter((x) => x.copyOf !== undefined);
            if (copies.length)
            {
                if (copies.length !== steps.length) return fail('copyOf goes in a separate batch, without new steps (a copy has its own position: right after the original)');
                await catalog.warm({ triggerActionIds: s.steps.map((x) => x.triggerActionId) });
                const problems = [];
                for (const [i, c] of copies.entries())
                {
                    const original = s.steps.find((x) => Number(x.id) === Number(c.copyOf));
                    const ta = original ? catalog.triggerAction(original.triggerActionId) : null;
                    if (!original) problems.push(`step #${i + 1}: step ${c.copyOf} is not in the automation`);
                    else if (Number(original.triggerActionId) === ROUTER) problems.push(`step #${i + 1}: a Branching step cannot be copied`);
                    else if (ta && !ta.isAction && !ta.instrument) problems.push(`step #${i + 1}: a trigger cannot be copied`);
                }
                if (problems.length) return fail(...problems);

                const preview = { bundle: { id: s.bundle.id, title: s.bundle.title }, willCopy: copies.map((c) => c.copyOf) };
                const reason = needsConsent(s.bundle);
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview, message: `Copy steps ${copies.map((c) => c.copyOf).join(', ')} in ${reason}?` });
                if (stop) return stop;

                const done = [];
                for (const c of copies)
                {
                    const res = await client.call({ verb: 'POST', path: '/bundle/data/copy/:id', params: { id: c.copyOf }, scope: s.scope });
                    done.push({ copyOf: c.copyOf, ...(res.ok ? { id: res.data?.id } : { error: explain(res).errors[0] }) });
                }
                audit({ action: 'copy_steps', bundleId: s.bundle.id, result: done });
                const tree = await readTree(s.bundle.id);
                return ok({ bundleId: s.bundle.id, copied: done, ...(tree ? { branches: tree.branches } : {}) });
            }

            // Catalog: what each step's type is and whose connection it is.
            await catalog.warm({ triggerActionIds: steps.map((x) => x.type) });
            const credIds = [...new Set(steps.map((x) => x.credentialId).filter(Boolean))];
            const creds = credIds.length
                ? await client.callAll({ verb: 'GET', path: '/credentials/list', scope: s.scope })
                : { ok: true, data: [] };
            const credApp = credentialIndex(creds.ok ? creds.data : []);

            const plan = planSteps(steps, s, { catalog, credApp });
            if (plan.errors.length) return fail(...plan.errors.map((e) => `step #${e.index + 1}: ${e.error}`));

            // An app from several similar ones: only by the user's choice (chosenApps).
            if (appChoices)
            {
                if (Array.isArray(chosenApps)) appChoices.choose(chosenApps);
                const unchosen = new Map();
                for (const p of plan.items)
                {
                    const appId = catalog.triggerAction(p.type)?.partnerId;
                    const alternatives = appId ? appChoices.pending(appId) : null;
                    if (alternatives && !unchosen.has(Number(appId))) unchosen.set(Number(appId), { step: p, alternatives });
                }
                if (unchosen.size)
                {
                    return fail(
                        ...[...unchosen].map(([appId, { step, alternatives }]) => {
                            const self = alternatives.find((a) => Number(a.appId) === appId);
                            return `step #${step.index + 1} (${step.name}): app "${self?.title ?? appId}" (${appId}) is one of ` +
                                `several similar ones: ${alternatives.map((a) => `"${a.title}" (${a.appId})`).join(', ')}. The user has not chosen.`;
                        }),
                        'Show the user the options with descriptions (search_catalog) and ask which one to use. "Any account" ' +
                        'is about the connection, not the app. After their answer, retry with chosenApps: [appId]; do not set it yourself.',
                    );
                }
            }

            const preview = {
                bundle: { id: s.bundle.id, title: s.bundle.title, status: label(BUNDLE_STATUS, s.bundle.status) },
                willCreate: plan.items.map((p) => ({
                    '#': p.index + 1,
                    ...(userRef(p.ref) ? { ref: p.ref } : {}),
                    step: p.name,
                    kind: p.kind,
                    position: p.positionText,
                })),
                ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}),
            };

            const reason = needsConsent(s.bundle);
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Add ${plan.items.length} step(s) to ${reason}?\n` +
                    plan.items.map((p) => `• ${p.name} — ${p.positionText}`).join('\n'),
            });
            if (stop) return stop;

            const created = [];
            const refs = new Map();
            for (const p of plan.items)
            {
                const prevDataId = p.after === 'start' ? 0 : (typeof p.after === 'string' ? refs.get(p.after) : p.after);
                const body = {
                    bundleId: s.bundle.id,
                    type: p.type,
                    branchId: p.branchId,
                    prevDataId: prevDataId ?? 0,
                    level: p.level,
                    ...(p.credentialId ? { credentialId: p.credentialId } : {}),
                    ...(p.title ? { title: p.title } : {}),
                };
                const res = await client.call({ verb: 'POST', path: '/bundle/data', body, scope: s.scope });

                if (!res.ok || !res.data?.id)
                {
                    const why = res.ok ? 'the backend did not return a step id' : explain(res, { what: 'creating a step', scope: s.scope }).errors[0];
                    const rolledBack = await rollback(created, s.scope);
                    audit({ action: 'create_steps', bundleId: s.bundle.id, failedAt: p.index + 1, error: why, rolledBack });
                    return fail(`step #${p.index + 1} (${p.name}): ${why}. ` +
                        (created.length ? `What the batch created was rolled back: ${rolledBack.deleted.join(', ') || 'none'}` +
                            (rolledBack.failed.length ? `; could not delete: ${rolledBack.failed.join(', ')}` : '') : 'Nothing was created.'));
                }

                const id = res.data.id;
                created.push(id);
                if (p.ref) refs.set(p.ref, id);
            }

            audit({ action: 'create_steps', bundleId: s.bundle.id, created });

            const tree = await readTree(s.bundle.id);
            return ok({
                bundleId: s.bundle.id,
                created: plan.items.map((p, i) => ({ id: created[i], ...(userRef(p.ref) ? { ref: p.ref } : {}), step: p.name })),
                ...(tree ? { branches: tree.branches } : {}),
                next: 'step fields: get_steps (expand prevFields); mapping is the next build step',
            });
        },

        async delete_steps({ bundleId, ids: raw, dryRun = false, confirmed = false } = {})
        {
            const list = [...new Set((Array.isArray(raw) ? raw : []).map(Number).filter(Number.isFinite))];
            if (!list.length) return fail('ids: at least one step ID is required');

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            await catalog.warm({ triggerActionIds: s.steps.map((x) => x.triggerActionId) });
            const byId = new Map(s.steps.map((x) => [Number(x.id), x]));
            const missing = list.filter((id) => !byId.has(id));
            if (missing.length) return fail(`steps ${missing.join(', ')} are not in automation ${bundleId}`);

            const items = list.map((id) => {
                const step = byId.get(id);
                const router = Number(step.triggerActionId) === ROUTER;
                const children = router
                    ? [...s.branches.values()].filter((b) => b.parentBranchId === Number(step.branchId)).map((b) => ({
                        branchId: b.id, title: b.title, steps: s.steps.filter((x) => Number(x.branchId) === b.id).length,
                    }))
                    : [];
                return {
                    id,
                    step: catalog.triggerAction(step.triggerActionId)?.name ?? `type ${step.triggerActionId}`,
                    order: step.level,
                    ...(router && children.length ? { router: true, branches: children } : {}),
                };
            });

            const preview = {
                bundle: { id: s.bundle.id, title: s.bundle.title },
                willDelete: items,
                note: 'cannot be restored' + (runningNote(s.bundle) ? `; ${runningNote(s.bundle)}` : ''),
            };
            const reason = needsConsent(s.bundle);
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Delete ${items.length} step(s) from ${reason}? This cannot be undone.\n` +
                    items.map((x) => `• ${x.id} ${x.step}${x.router ? ' (Branching, with its branches)' : ''}`).join('\n'),
            });
            if (stop) return stop;

            const done = [];
            // From the end of the branch to the start: a deletion shifts the following steps.
            for (const id of [...list].sort((a, b) => (byId.get(b).level ?? 0) - (byId.get(a).level ?? 0)))
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/data/delete/:id', params: { id }, scope: s.scope });
                done.push({ id, ...(res.ok ? { deleted: true } : { error: explain(res).errors[0] }) });
            }

            audit({ action: 'delete_steps', bundleId: s.bundle.id, result: done });
            const tree = await readTree(s.bundle.id);
            return ok({ bundleId: s.bundle.id, done, ...(tree ? { branches: tree.branches } : {}) });
        },

        async manage_branches({ action, bundleId, routerStepId, branchId, afterBranchId, title, conditions, match = 'all', branches: batch, dryRun = false, confirmed = false } = {})
        {
            if (!['create', 'update', 'delete', 'copy'].includes(action)) return fail('action: create, update, delete or copy');
            if (batch !== undefined && !['create', 'update'].includes(action)) return fail('branches: only for create and update');

            const s = await loadStructure(bundleId);
            if (s.error) return s.error;

            if (batch !== undefined) return branchBatch(s, { action, routerStepId, afterBranchId, batch, dryRun, confirmed });

            let condition;
            if (conditions !== undefined)
            {
                const built = buildCondition(conditions, match, { target: 'branch', stepIds: new Set(s.steps.map((x) => Number(x.id))) });
                if (built.error) return fail(built.error);
                condition = built.condition;
            }

            const reason = needsConsent(s.bundle);
            const base = { bundle: { id: s.bundle.id, title: s.bundle.title }, ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}) };

            if (action === 'create')
            {
                const router = s.steps.find((x) => Number(x.id) === Number(routerStepId));
                if (!router) return fail(`create: routerStepId ${routerStepId}: no such step in the automation (a Branching step is required)`);
                if (Number(router.triggerActionId) !== ROUTER) return fail(`create: branches can only be added to a Branching step (built-in tool ${ROUTER}); 1030 "Router" is the old jump tool and has no branches`);
                if (!title) return fail('create: title is required');
                if (afterBranchId !== undefined && s.branches.get(Number(afterBranchId))?.parentBranchId !== Number(router.branchId))
                {
                    return fail(`afterBranchId ${afterBranchId} is not a branch of this Branching step`);
                }

                // Without prevBranchId the backend puts the branch first; by default we append it at the end.
                const siblings = [...s.branches.values()].filter((b) => b.parentBranchId === Number(router.branchId));
                const prevBranchId = afterBranchId !== undefined ? Number(afterBranchId) : siblings.at(-1)?.id;
                const body = {
                    parentDataId: Number(routerStepId), title,
                    condition: condition ?? [],
                    ...(prevBranchId !== undefined ? { prevBranchId } : {}),
                };
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview: { ...base, create: body }, message: `Add branch "${title}" to ${reason}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'POST', path: '/bundle/:bundleId/branches', params: { bundleId: s.bundle.id }, body, scope: s.scope });
                if (!res.ok || res.data?.errors) return explain(res.ok ? { status: 400, errors: [JSON.stringify(res.data.errors)] } : res, { what: 'creating a branch', scope: s.scope });
                audit({ action: 'branch_create', bundleId: s.bundle.id, branchId: res.data?.id, title });
                // The backend stores the name separately and returns it empty in the create response.
                return ok({
                    branchId: res.data?.id, title: res.data?.title || title, condition: res.data?.condition ?? body.condition,
                    position: prevBranchId !== undefined ? `after branch ${prevBranchId}` : 'first branch of the Branching step',
                });
            }

            const branch = s.branches.get(Number(branchId));
            if (!branch) return fail(`${action}: branch ${branchId} is not in the automation`);
            if (branch.parentBranchId === null) return fail('the main branch cannot be deleted, copied or renamed');

            if (action === 'update')
            {
                const body = { ...(title !== undefined ? { title } : {}), ...(condition !== undefined ? { condition } : {}) };
                if (!Object.keys(body).length) return fail('update: title and/or conditions are required');
                const stop = await gate({
                    needed: Boolean(reason), dryRun, confirmed,
                    preview: { ...base, branch: branchId, before: { title: branch.title, condition: branch.condition }, after: body },
                    message: `Change branch "${branch.title}" in ${reason}?`,
                });
                if (stop) return stop;

                const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, body, scope: s.scope });
                if (!res.ok) return explain(res, { what: 'updating the branch', scope: s.scope });
                audit({ action: 'branch_update', bundleId: s.bundle.id, branchId, before: { title: branch.title, condition: branch.condition }, after: body });
                return ok({ branchId, title: res.data?.title, condition: res.data?.condition });
            }

            if (action === 'copy')
            {
                const body = { ...(title ? { title } : {}), ...(condition !== undefined ? { condition } : {}) };
                const stop = await gate({ needed: Boolean(reason), dryRun, confirmed, preview: { ...base, copy: branchId, ...body }, message: `Copy branch "${branch.title}" in ${reason}?` });
                if (stop) return stop;

                const res = await client.call({ verb: 'COPY', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, body, scope: s.scope });
                if (!res.ok) return explain(res, { what: 'copying the branch', scope: s.scope });
                audit({ action: 'branch_copy', bundleId: s.bundle.id, branchId, newBranchId: res.data?.id });
                return ok({ copyOf: branchId, branchId: res.data?.id, title: res.data?.title });
            }

            // delete: the steps of the branch (and nested ones) are deleted; always show exactly which.
            const nested = [];
            const collect = (id) => {
                nested.push(id);
                for (const b of s.branches.values()) if (b.parentBranchId === id) collect(b.id);
            };
            collect(branch.id);
            const lost = s.steps.filter((x) => nested.includes(Number(x.branchId))).map((x) => x.id);

            const stop = await gate({
                needed: Boolean(reason) || lost.length > 0, dryRun, confirmed,
                preview: { ...base, deleteBranch: { id: branch.id, title: branch.title }, stepsDeleted: lost },
                message: `Delete branch "${branch.title}"${lost.length ? ` and ${lost.length} step(s) in it` : ''}? This cannot be undone.`,
            });
            if (stop) return stop;

            const res = await client.call({ verb: 'DELETE', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: branchId }, scope: s.scope });
            if (!res.ok) return explain(res, { what: 'deleting the branch', scope: s.scope });
            audit({ action: 'branch_delete', bundleId: s.bundle.id, branchId, stepsDeleted: lost });
            return ok({ deletedBranch: branchId, stepsDeleted: lost });
        },
    };

    /**
     * A batch of branches in one call: everything is validated before writing, one confirmation per batch. create: branches
     * are placed one after another (the first after afterBranchId or the last branch); if a write fails, the branches
     * the batch created (still empty) are deleted.
     */
    const branchBatch = async (s, { action, routerStepId, afterBranchId, batch, dryRun, confirmed }) => {
        if (!Array.isArray(batch) || !batch.length) return fail('branches: at least one item is required');
        if (batch.length > MAX_BRANCH_OPS) return fail(`up to ${MAX_BRANCH_OPS} branches per call, got ${batch.length}`);

        const reason = needsConsent(s.bundle);
        const base = { bundle: { id: s.bundle.id, title: s.bundle.title }, ...(runningNote(s.bundle) ? { note: runningNote(s.bundle) } : {}) };
        const errors = [];
        const stepIds = new Set(s.steps.map((x) => Number(x.id)));
        const items = batch.map((raw, i) => {
            const err = (text) => { errors.push(`branches[${i}]: ${text}`); return null; };
            if (!raw || typeof raw !== 'object') return err('an object is required');
            let condition;
            if (raw.conditions !== undefined)
            {
                const built = buildCondition(raw.conditions, raw.match ?? 'all', { target: 'branch', stepIds });
                if (built.error) return err(built.error);
                condition = built.condition;
            }
            return { raw, condition };
        });

        if (action === 'create')
        {
            const router = s.steps.find((x) => Number(x.id) === Number(routerStepId));
            if (!router) return fail(`create: routerStepId ${routerStepId}: no such step in the automation (a Branching step is required)`);
            if (Number(router.triggerActionId) !== ROUTER) return fail(`create: branches can only be added to a Branching step (built-in tool ${ROUTER})`);
            const siblings = [...s.branches.values()].filter((b) => b.parentBranchId === Number(router.branchId));
            if (afterBranchId !== undefined && !siblings.some((b) => b.id === Number(afterBranchId))) return fail(`afterBranchId ${afterBranchId} is not a branch of this Branching step`);

            // Identical names are almost always a repeat (parallel call, retry), not intent.
            const taken = new Set(siblings.map((b) => String(b.title ?? '').trim().toLowerCase()));
            items.forEach((it, i) => {
                if (!it) return;
                const t = String(it.raw.title ?? '').trim();
                if (!t) { errors.push(`branches[${i}]: title is required`); return; }
                if (taken.has(t.toLowerCase())) errors.push(`branches[${i}]: this Branching step already has a branch "${t}"`);
                taken.add(t.toLowerCase());
            });
            if (errors.length) return fail(...errors);

            const prevBranchId = afterBranchId !== undefined ? Number(afterBranchId) : siblings.at(-1)?.id;
            const preview = {
                ...base, routerStepId: Number(routerStepId),
                willCreate: items.map((it) => ({ title: String(it.raw.title).trim(), condition: it.condition ?? [] })),
                position: prevBranchId !== undefined ? `after branch ${prevBranchId}, in order` : 'first, in order',
            };
            const stop = await gate({
                needed: Boolean(reason), dryRun, confirmed, preview,
                message: `Add ${items.length} branch(es) to ${reason}?\n` + preview.willCreate.map((b) => `• ${b.title}`).join('\n'),
            });
            if (stop) return stop;

            const created = [];
            let prev = prevBranchId;
            for (const [i, it] of items.entries())
            {
                const body = {
                    parentDataId: Number(routerStepId), title: String(it.raw.title).trim(), condition: it.condition ?? [],
                    ...(prev !== undefined ? { prevBranchId: prev } : {}),
                };
                const res = await client.call({ verb: 'POST', path: '/bundle/:bundleId/branches', params: { bundleId: s.bundle.id }, body, scope: s.scope });
                if (!res.ok || res.data?.errors || !res.data?.id)
                {
                    const why = !res.ok ? explain(res, { what: 'creating a branch', scope: s.scope }).errors[0]
                        : res.data?.errors ? JSON.stringify(res.data.errors) : 'the backend did not return a branch id';
                    const rolledBack = [];
                    for (const c of [...created].reverse())
                    {
                        const del = await client.call({ verb: 'DELETE', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: c.branchId }, scope: s.scope });
                        if (del.ok) rolledBack.push(c.branchId);
                    }
                    audit({ action: 'branch_create', bundleId: s.bundle.id, failedAt: i, error: why, rolledBack });
                    return fail(`branches[${i}] "${body.title}": ${why}. ` + (created.length ? `Branches created by the batch were deleted: ${rolledBack.join(', ') || 'none'}` : 'Nothing was created.'));
                }
                created.push({ branchId: res.data.id, title: body.title, condition: res.data.condition ?? body.condition });
                prev = res.data.id;
            }
            audit({ action: 'branch_create', bundleId: s.bundle.id, created: created.map((c) => c.branchId) });
            return ok({ routerStepId: Number(routerStepId), created, next: 'steps into branches: create_steps in one batch, each with its branchId' });
        }

        // update
        items.forEach((it, i) => {
            if (!it) return;
            const b = s.branches.get(Number(it.raw.branchId));
            if (!b) errors.push(`branches[${i}]: branch ${it.raw.branchId} is not in the automation`);
            else if (b.parentBranchId === null) errors.push(`branches[${i}]: the main branch cannot be renamed`);
            else if (it.raw.title === undefined && it.condition === undefined) errors.push(`branches[${i}]: title and/or conditions are required`);
        });
        if (errors.length) return fail(...errors);

        const changes = items.map((it) => {
            const b = s.branches.get(Number(it.raw.branchId));
            return {
                branchId: b.id,
                before: { title: b.title, condition: b.condition },
                after: { ...(it.raw.title !== undefined ? { title: it.raw.title } : {}), ...(it.condition !== undefined ? { condition: it.condition } : {}) },
            };
        });
        const stop = await gate({
            needed: Boolean(reason), dryRun, confirmed, preview: { ...base, willUpdate: changes },
            message: `Change ${changes.length} branch(es) in ${reason}?\n` + changes.map((c) => `• ${c.before.title}`).join('\n'),
        });
        if (stop) return stop;

        const done = [];
        for (const c of changes)
        {
            const res = await client.call({ verb: 'PUT', path: '/bundle/:bundleId/branches/:id', params: { bundleId: s.bundle.id, id: c.branchId }, body: c.after, scope: s.scope });
            done.push(res.ok ? { branchId: c.branchId, title: res.data?.title ?? c.after.title ?? c.before.title } : { branchId: c.branchId, error: explain(res).errors[0] });
        }
        audit({ action: 'branch_update', bundleId: s.bundle.id, changes, result: done });
        return ok({ updated: done });
    };

    /** Batch rollback: created steps, from the last one. */
    const rollback = async (created, scope) => {
        const deleted = [];
        const failed = [];
        for (const id of [...created].reverse())
        {
            const res = await client.call({ verb: 'POST', path: '/bundle/data/delete/:id', params: { id }, scope });
            (res.ok ? deleted : failed).push(id);
        }
        return { deleted, failed };
    };

    return { definitions, handlers };
};

/**
 * Plan for a batch of steps: the position of each and all errors before writing. Models branches the same way the backend does:
 * one trigger, first in the main branch; Branching last in its branch; after is a step of this
 * automation or a ref from earlier in the batch.
 */
export const planSteps = (steps, { steps: existing, branches, mainBranchId }, { catalog, credApp = credentialIndex([]) }) => {
    const errors = [];
    const items = [];

    // Branch model: branchId → [{id|ref, type}] in level order.
    const lanes = new Map([...branches.keys()].map((id) => [id, []]));
    for (const st of [...existing].sort((a, b) => (a.level ?? 0) - (b.level ?? 0)))
    {
        const lane = lanes.get(Number(st.branchId)) ?? [];
        lane.push({ key: Number(st.id), type: Number(st.triggerActionId) });
        lanes.set(Number(st.branchId), lane);
    }
    const where = new Map();   // key → branchId
    for (const [b, lane] of lanes) for (const x of lane) where.set(x.key, b);

    const refs = new Set();

    steps.forEach((raw, index) => {
        const type = Number(raw.type);
        const ta = catalog.triggerAction(type);
        const err = (error) => errors.push({ index, error });

        if (!Number.isFinite(type)) return err('type is required: a triggerActionId or built-in tool id');
        if (!ta) return err(`type ${type} not found in the catalog (search_catalog)`);

        const isTrigger = !ta.isAction && !ta.instrument;
        if (raw.ref !== undefined)
        {
            if (!isRef(raw.ref)) return err('ref must be a string, not a number');
            if (refs.has(raw.ref)) return err(`ref "${raw.ref}" is already used in the batch`);
        }

        // Branch and position.
        let after = raw.after;
        if (typeof after === 'string' && /^\d+$/.test(after.trim())) after = Number(after);
        let branchId = raw.branchId !== undefined ? Number(raw.branchId) : null;

        if (after !== undefined && after !== null && after !== 'start')
        {
            const key = typeof after === 'string' ? after : Number(after);
            if (typeof key === 'string' && !refs.has(key)) return err(`after: ref "${key}" is not defined earlier in the batch`);
            if (typeof key === 'number' && !where.has(key)) return err(`after: step ${key} is not in the automation`);
            const actual = where.get(key);
            if (branchId !== null && branchId !== actual) return err(`after: step ${key} is in branch ${actual}, not in ${branchId}`);
            branchId = actual;
        }
        if (branchId === null) branchId = mainBranchId;
        if (!lanes.has(branchId)) return err(`branch ${branchId} is not in the automation`);

        const lane = lanes.get(branchId);
        const isMain = branchId === mainBranchId;

        let position;
        if (after === 'start') position = isMain && !isTrigger && lane[0] && !isActionType(lane[0].type, catalog) ? 1 : 0;
        else if (after === undefined || after === null) position = lane.length;
        else position = lane.findIndex((x) => x.key === (typeof after === 'string' ? after : Number(after))) + 1;

        if (isTrigger)
        {
            if (!isMain) return err('a trigger can only be in the main branch');
            if (lane.some((x) => !isActionType(x.type, catalog))) return err('the automation already has a trigger; there can be only one');
            position = 0;
        }
        else if (isMain && position === 0 && lane.length && !isActionType(lane[0].type, catalog))
        {
            position = 1;   // the backend places an action at the start of the main branch after the trigger
        }

        const routerBefore = lane.slice(0, position).some((x) => x.type === ROUTER);
        if (routerBefore) return err('nothing can follow a Branching step in the same branch; add steps to its branches (manage_branches, branchId)');

        if (raw.credentialId !== undefined && credApp.size && ta.partnerId)
        {
            const problem = credApp.check(ta.partnerId, raw.credentialId);
            if (problem) return err(problem);
        }

        const key = raw.ref ?? `#${index + 1}`;
        if (raw.ref) refs.add(raw.ref);
        lane.splice(position, 0, { key, type });
        where.set(key, branchId);

        // For the write: which step to follow. Position 0 is the start of the branch.
        const prev = position === 0 ? 'start' : lane[position - 1].key;
        items.push({
            index,
            type,
            ref: raw.ref ?? null,
            name: ta.name ?? `type ${type}`,
            kind: ta.instrument ? 'built-in tool' : ta.isAction ? 'action' : 'trigger',
            branchId,
            // level as in the frontend: trigger 0, then one by one; a branch without a trigger (a child branch, or the main one
            // without it) starts at 1. Position is as of the write: batch steps are written in order.
            level: position + (lane[0] && !isActionType(lane[0].type, catalog) ? 0 : 1),
            after: typeof prev === 'string' && prev.startsWith('#') ? `__auto${prev}` : prev,
            positionText: `${isMain ? 'main branch' : `branch ${branchId}`}, position ${position}` +
                (position === 0 ? '' : ` (after ${typeof prev === 'number' ? `step ${prev}` : `"${prev}"`})`),
            credentialId: raw.credentialId,
            title: raw.title,
        });
    });

    // Steps without a ref that were referenced automatically (appending after a step from the batch).
    for (const it of items)
    {
        if (typeof it.after === 'string' && it.after.startsWith('__auto#'))
        {
            const n = Number(it.after.slice('__auto#'.length)) - 1;
            const target = items.find((x) => x.index === n);
            if (target && !target.ref) target.ref = `__auto#${n + 1}`;
        }
    }

    return { items, errors };
};

const userRef = (ref) => Boolean(ref) && !String(ref).startsWith('__auto#');

const isActionType = (type, catalog) => {
    const ta = catalog.triggerAction(type);
    return ta ? Boolean(ta.isAction || ta.instrument) : true;
};

/**
 * Condition field in the backend format. Branch: key "{<step>}:<field>";
 * the backend does not recognize a {%step:field%} tag there, and the condition silently never matches. Trigger filter:
 * the bare field name; the filter checks the trigger's raw record by key. We accept a tag, a key and a name.
 */
const conditionField = (raw, target, { stepIds, triggerStepId } = {}) => {
    const text = String(raw).trim();
    const m = text.match(/^\{%(\d+):([^%]+)%\}$/) ?? text.match(/^\{(\d+)\}:(.+)$/);
    if (!m && /[{}%]/.test(text)) return { error: `field "${text}": a step field tag {%step:field%} is required; system tags and concatenations do not work in a condition field (they belong in value)` };
    const step = m ? Number(m[1]) : null;
    const name = (m ? m[2] : text).trim();
    if (name.includes(':')) return { error: `field "${text}": row section fields are not supported in conditions` };

    if (target === 'trigger')
    {
        if (step !== null && triggerStepId !== undefined && step !== Number(triggerStepId))
        {
            return { error: `field "${text}": a trigger filter checks only the trigger's own fields (step ${triggerStepId}): {%${triggerStepId}:field%} or the field name` };
        }
        return { field: name };
    }

    if (step === null) return { error: `field "${text}": a field tag {%step:field%} is required (fields of previous steps: get_steps expand: prevFields)` };
    if (stepIds && !stepIds.has(step)) return { error: `field "${text}": step ${step} is not in the automation` };
    return { field: `{${step}}:${name}` };
};

/**
 * Branch condition or trigger filter: human-friendly format → backend filter format. [] is the "otherwise" branch / no filter.
 * opts.target: 'branch' (default) | 'trigger'; opts.stepIds: steps of the automation; opts.triggerStepId: the trigger step.
 */
export const buildCondition = (conditions, match = 'all', opts = {}) => {
    if (!Array.isArray(conditions)) return { error: 'conditions must be an array [{field, cond, value}]' };
    if (!conditions.length) return { condition: [] };

    const target = opts.target ?? 'branch';
    const fields = [];
    for (const [i, c] of conditions.entries())
    {
        if (!c || typeof c !== 'object') return { error: `conditions[${i}]: an object {field, cond, value} is required` };
        if (Array.isArray(c.fields))
        {
            if (!c.fields.length) return { error: `conditions[${i}]: empty group; the backend will not accept it` };
            const inner = buildCondition(c.fields, c.match, opts);
            if (inner.error) return { error: `conditions[${i}].${inner.error}` };
            fields.push(inner.condition);
            continue;
        }
        if (!c.field) return { error: `conditions[${i}]: field is required: ${target === 'trigger' ? 'a trigger field name' : 'a field tag {%step:field%}'}` };

        const f = conditionField(c.field, target, opts);
        if (f.error) return { error: `conditions[${i}]: ${f.error}` };

        const cond = typeof c.cond === 'number' ? c.cond : CONDITION[String(c.cond ?? '').toLowerCase()];
        if (!Object.values(CONDITION).includes(cond)) return { error: `conditions[${i}]: cond must be one of ${Object.keys(CONDITION).join(', ')}` };

        fields.push({ type: 'cond', field: f.field, cond, value: c.value === undefined || c.value === null ? '' : String(c.value) });
    }

    // type: 'group' at the root is required: without it the API rejects the condition.
    return { condition: { type: 'group', op: match === 'any' ? 0 : 1, fields } };
};
