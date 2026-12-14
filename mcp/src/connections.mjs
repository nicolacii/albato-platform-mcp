/**
 * Step connections. Extends the credentials tool:
 *
 *   link / link_status / link_cancel: connection via a link (credentials/grant-access-sharing).
 *     The main path for OAuth and for any keys and passwords in general: the user goes through authorization
 *     via the link themselves, secrets do not pass through the chat with the model. The link is single-use and lives 48 hours;
 *     for an expired connection, the same link with credentialId (a new token).
 *     URL: https://connect.integrations-hub.<zone>?id=<id>&token=<token>, the domain comes from ALBATO_BASE_URL
 *     (.com, .net); ALBATO_CONNECT_URL overrides it.
 *   wizard_save / wizard_refresh / wizard_create_item: writing to the step's connection wizard;
 *     answers are checked by the backend (POST /bundle/credentials-wizard) before saving, value labels
 *     are converted to keys.
 *
 * A connection is attached to a step with update_steps {credentialId}, which checks it belongs to the same
 * app. Creating a connection from keys in the chat (POST /credentials/:partnerId) is deliberately not
 * supported by the server: a key from the chat stays in the model context and in the host logs.
 */

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

export const LINK_STATUS = { 0: 'waiting for the user to open the link', 1: 'access granted', 2: 'waiting for OAuth to finish', 3: 'revoked' };
export const LINK_LIFETIME_HOURS = 48;

/** Wizard batches: items per wizard_create_item call, steps per wizard_save call. */
export const MAX_WIZARD_ITEMS = 30;
export const MAX_WIZARD_STEPS = 50;

const omitKey = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

export const CONNECTION_ACTIONS =['link', 'link_status', 'link_cancel', 'wizard_save', 'wizard_refresh', 'wizard_create_item'];

/** Link base by API address: the top-level domain of api.albato.<tld> (.com by default). */
export const connectBase = (baseUrl, env = process.env) => {
    if (env.ALBATO_CONNECT_URL) return env.ALBATO_CONNECT_URL.replace(/\/+$/, '');
    let host = '';
    try { host = new URL(baseUrl).hostname; } catch { /* default below */ }
    const zone = /\.(com|net)$/.exec(host)?.[1] ?? 'com';
    return `https://connect.integrations-hub.${zone}`;
};

export const linkUrl = (base, sharing) => `${base}?id=${encodeURIComponent(sharing.id)}&token=${encodeURIComponent(sharing.token)}`;

/** A sharing record in short; the token only inside the link. */
const linkBrief = (s, base) => {
    const created = s.dateCreated ? new Date(String(s.dateCreated).replace(' ', 'T')) : null;
    const expires = created && !Number.isNaN(created.getTime()) ? new Date(created.getTime() + LINK_LIFETIME_HOURS * 3_600_000) : null;
    const active = [0, 2].includes(Number(s.status));

    return {
        linkId: s.id,
        appId: s.partnerId,
        title: s.title || null,
        status: LINK_STATUS[s.status] ?? `code ${s.status}`,
        statusCode: s.status,
        credentialId: s.credentialId ?? null,
        ...(active && s.token ? { url: linkUrl(base, s) } : {}),
        ...(s.dateCreated ? { created: s.dateCreated } : {}),
        ...(expires && active ? { expiresAround: expires.toISOString().slice(0, 16).replace('T', ' ') } : {}),
        ...(Array.isArray(s.lastAttemptErrors) && s.lastAttemptErrors.length ? { lastAttemptErrors: s.lastAttemptErrors } : {}),
    };
};

/** Wizard answers {index: value} → backend body {data: {"0": {value}}}. */
export const wizardBody = (answers) => ({
    data: Object.fromEntries(Object.entries(answers ?? {}).map(([index, value]) => [String(index), { value }])),
});

/** Value label → key by the step's values ({key: label}); multiple choice takes an array. */
export const answerKey = (step, value) => {
    const values = step?.values && typeof step.values === 'object' && !Array.isArray(step.values) ? step.values : null;
    const one = (v) => {
        if (!values) return { value: v };
        if (Object.prototype.hasOwnProperty.call(values, String(v))) return { value: v };
        const byLabel = Object.entries(values).find(([, l]) => String(l).toLowerCase() === String(v).toLowerCase());
        return byLabel ? { value: byLabel[0] } : { error: `"${v}" is not among the values of step ${step.index} "${step.title}"` };
    };

    if (Array.isArray(value))
    {
        if (!step?.hasMultipleChoice) return { error: `step ${step?.index} "${step?.title}" takes one option, not a list` };
        const parts = value.map(one);
        const bad = parts.find((p) => p.error);
        return bad ?? { value: parts.map((p) => p.value) };
    }
    return one(value);
};

export const createConnectionHandlers = ({ client, state, tokenName, baseUrl, scopeOr, explain, wizardBrief, own }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });
    const base = connectBase(baseUrl);

    const wizardOf = async (query, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/credentials-wizard', query, scope });
        return res.ok && Array.isArray(res.data) ? { steps: res.data } : { error: explain(res, { what: 'wizard', scope }) };
    };

    /** Backend check: answers → wizard steps with valid and values. */
    const checkAnswers = async (query, merged, scope) => {
        const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard', query, body: wizardBody(merged), scope });
        return res.ok ? { steps: Array.isArray(res.data) ? res.data : res.data?.steps ?? [] } : { error: explain(res, { what: 'checking wizard answers', scope }) };
    };

    /**
     * Answers of one automation step → a backend-checked set for save. Labels are converted to keys by
     * the step's values; values of later steps depend on earlier answers (a sheet depends on the spreadsheet), so
     * a label that is not yet in the saved wizard is looked up a second time, in the check response.
     */
    const prepareSave = async ({ bundleStepId: stepId, answers: given }, scope) => {
        const query = { bundleStepId: stepId };
        const current = await wizardOf(query, scope);
        if (current.error) return { bundleStepId: stepId, errors: current.error.errors };

        const errors = [];
        const deferred = [];
        const merged = Object.fromEntries(current.steps.filter((s) => s.value !== null && s.value !== undefined).map((s) => [s.index, s.value]));
        const sorted = Object.entries(given).sort(([a], [b]) => Number(a) - Number(b));
        for (const [idx, raw] of sorted)
        {
            const step = current.steps.find((s) => s.index === Number(idx));
            if (!step) { errors.push(`the wizard has no step ${idx} (available: ${current.steps.map((s) => `${s.index} "${s.title}"`).join(', ')})`); continue; }
            const key = answerKey(step, raw);
            const dependsOnEarlier = sorted.some(([other]) => Number(other) < Number(idx));
            if (key.error && dependsOnEarlier) { deferred.push([step.index, raw]); merged[step.index] = raw; }
            else if (key.error) errors.push(key.error);
            else merged[step.index] = key.value;
        }
        if (errors.length) return { bundleStepId: stepId, errors };

        let check = await checkAnswers(query, merged, scope);
        if (check.error) return { bundleStepId: stepId, errors: check.error.errors };
        if (deferred.length)
        {
            for (const [idx, raw] of deferred)
            {
                const key = answerKey(check.steps.find((s) => s.index === idx), raw);
                if (key.error) errors.push(key.error);
                else merged[idx] = key.value;
            }
            if (errors.length) return { bundleStepId: stepId, errors };
            check = await checkAnswers(query, merged, scope);
            if (check.error) return { bundleStepId: stepId, errors: check.error.errors };
        }

        const checked = wizardBrief(check.steps).steps;
        const invalid = checked.filter((s) => s.valid === false || (s.required && (s.value === undefined || s.value === null || s.value === '')));
        if (invalid.length)
        {
            return { bundleStepId: stepId, notValid: invalid.map((s) => ({ index: s.index, title: s.title, value: s.value ?? null, ...(s.values ? { values: s.values } : {}) })) };
        }
        return {
            bundleStepId: stepId, merged,
            preview: { bundleStepId: stepId, answers: checked.map((s) => ({ index: s.index, title: s.title, value: s.value, ...(s.valueLabel ? { label: s.valueLabel } : {}) })) },
        };
    };

    return async (args) => {
        const { action, spaceId, appId, credentialId, title, linkId, bundleStepId, bundleId, triggerActionId, index, answers, item, items, steps, dryRun = false, confirmed = false } = args;

        if (action === 'link')
        {
            if (appId === undefined) return fail('link: appId is required (the app\'s partnerId)');
            if (credentialId === undefined && !title) return fail('link: a new connection needs title, the name to give it');

            const { scope, error } = await scopeOr({ spaceId });
            if (error) return error;

            const body = { partnerId: appId, ...(credentialId !== undefined ? { credentialId } : {}), ...(title ? { title } : {}) };
            if (dryRun) return ok({ dryRun: true, create: body, spaceId: scope.spaceId });

            let res = await client.call({ verb: 'POST', path: '/credentials/grant-access-sharing', body, scope });
            let refreshed = false;

            // The connection is already shared: refresh the existing link (a new token, another 48 hours).
            if (!res.ok && credentialId !== undefined && /already shared/i.test((res.errors ?? []).join(' ')))
            {
                const list = await client.callAll({
                    verb: 'GET', path: '/credentials/grant-access-sharing', query: { filter: { credentialId, partnerId: appId } }, scope,
                });
                const existing = list.ok ? list.data.find((s) => Number(s.credentialId) === Number(credentialId)) : null;
                if (existing)
                {
                    res = await client.call({ verb: 'PUT', path: '/credentials/grant-access-sharing/:id', params: { id: existing.id }, body: {}, scope });
                    refreshed = true;
                }
            }
            if (!res.ok) return explain(res, { what: 'connection link', scope });
            if (res.data?.errors) return fail(...[].concat(res.data.errors).map((e) => (typeof e === 'string' ? e : JSON.stringify(e))));

            audit({ action: refreshed ? 'link_refresh' : 'link_create', appId, linkId: res.data?.id, credentialId: credentialId ?? null });
            return ok({
                ...linkBrief(res.data, base),
                ...(refreshed ? { refreshed: true } : {}),
                howTo: 'Give the url to the user: they open the link and enter the keys or go through OAuth themselves, without signing in to Albato; ' +
                    'secrets do not pass through the chat. The link is single-use and lives 48 hours. When they say it is done, call ' +
                    'credentials {action: "link_status", linkId}: a credentialId appears, attach it to the step with update_steps.',
            });
        }

        if (action === 'link_status' || action === 'link_cancel')
        {
            if (linkId === undefined) return fail(`${action}: linkId is required`);
            const { scope, error } = await scopeOr({ spaceId });
            if (error) return error;

            if (action === 'link_status')
            {
                const res = await client.call({ verb: 'GET', path: '/credentials/grant-access-sharing/:id', params: { id: linkId }, scope });
                // The backend deletes a cancelled link without a connection; after that it returns 404.
                if (res.status === 404) return fail(`link ${linkId} does not exist: it was cancelled (without a connection it is deleted) or it is from another space`);
                if (!res.ok) return explain(res, { what: 'link status', scope });
                const brief = linkBrief(res.data, base);
                return ok({
                    ...brief,
                    ...(brief.credentialId && Number(res.data.status) === 1
                        ? { next: `the connection is ready: update_steps {steps: [{id: <step>, credentialId: ${brief.credentialId}}]}` }
                        : {}),
                });
            }

            const res = await client.call({ verb: 'DELETE', path: '/credentials/grant-access-sharing/:id', params: { id: linkId }, scope });
            if (!res.ok) return explain(res, { what: 'cancelling the link', scope });
            audit({ action: 'link_cancel', linkId });
            return ok({ linkId, status: LINK_STATUS[3], note: 'the link no longer works; the connection created through it stays' });
        }

        // ── wizard, writing ──
        if (bundleStepId === undefined && triggerActionId === undefined && !(action === 'wizard_save' && steps !== undefined))
        {
            return fail(`${action}: bundleStepId (a step in the automation) or triggerActionId + credentialId is required`);
        }
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
        if (error) return error;
        const query = {
            ...(bundleStepId !== undefined ? { bundleStepId } : {}),
            ...(triggerActionId !== undefined ? { triggerActionId } : {}),
            ...(credentialId !== undefined ? { credentialId } : {}),
        };

        if (action === 'wizard_refresh' || action === 'wizard_create_item')
        {
            if (index === undefined) return fail(`${action}: the wizard step index is required`);
            const current = await wizardOf(query, scope);
            if (current.error) return current.error;
            const known = Object.fromEntries(current.steps.filter((s) => s.index < index && s.value !== null && s.value !== undefined).map((s) => [s.index, s.value]));
            const prior = { ...known, ...(answers ?? {}) };

            if (action === 'wizard_refresh')
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard/update-step/:index', params: { index }, query, body: wizardBody(prior), scope });
                if (!res.ok) return explain(res, { what: 'refreshing the wizard step', scope });
                return ok({ index, step: wizardBrief(Array.isArray(res.data) ? res.data : [res.data?.step ?? res.data]).steps[0] ?? res.data });
            }

            const step = current.steps.find((s) => s.index === Number(index));
            if (!step?.creator) return fail(`wizard step ${index} cannot create items`);
            const list = items !== undefined ? items : item !== undefined ? [item] : [];
            if (!Array.isArray(list) || !list.length || list.some((x) => !x || typeof x !== 'object'))
            {
                return fail(`wizard_create_item: item or items is required, with fields: ${(step.creator.variables ?? []).map((v) => v.name).join(', ')}`);
            }
            if (list.length > MAX_WIZARD_ITEMS) return fail(`items: up to ${MAX_WIZARD_ITEMS} per call, got ${list.length}`);
            if (dryRun) return ok({ dryRun: true, index, create: list, creator: step.creator.title });

            // One at a time: the backend has no batch method. If an item fails, the rest are still tried; the response shows which one.
            const created = [];
            let lastStep = null;
            let refreshFailed = false;
            for (const one of list)
            {
                const res = await client.call({
                    verb: 'POST', path: '/bundle/credentials-wizard/create-step-item/:index', params: { index }, query,
                    body: { ...wizardBody(prior), item: one }, scope,
                });
                if (!res.ok) { created.push({ item: one, error: explain(res, { what: 'creating the wizard item', scope }).errors[0] }); continue; }
                if (Number(res.data?.result) === 0) { created.push({ item: one, error: (res.data?.errors ?? ['item not created']).join('; ') }); continue; }
                if (Number(res.data?.result) === 1) refreshFailed = true;
                // The backend selects the created item in the response (step.value), but does not save it in the automation step.
                const brief = res.data?.step ? wizardBrief([res.data.step]).steps[0] : null;
                if (brief) lastStep = brief;
                created.push({ item: one, value: brief?.value ?? null, ...(brief?.valueLabel ? { label: brief.valueLabel } : {}) });
            }
            const good = created.filter((c) => !c.error);
            audit({ action: 'wizard_create_item', bundleStepId: bundleStepId ?? null, index, items: created });
            if (!good.length) return fail(...created.map((c) => c.error));

            return ok({
                index,
                ...(list.length === 1 ? { created: true, value: good[0].value, ...(lastStep ? { step: lastStep } : {}) } : { created, ...(lastStep ? { values: lastStep.values } : {}) }),
                ...(refreshFailed ? { note: 'created, but the list of values could not be refreshed; use wizard_refresh' } : {}),
                saved: false,
                next: `not saved in the step: choose value in wizard_save {answers: {${index}: value}}; ` +
                    `items of the next wizard step for it: wizard_items {index: ${Number(index) + 1}, answers: {${index}: value}}`,
            });
        }

        if (action === 'wizard_save')
        {
            const common = answers && typeof answers === 'object' ? answers : {};
            const batch = steps !== undefined
                ? steps
                : bundleStepId !== undefined ? [{ bundleStepId, answers: common }] : null;
            if (!batch) return fail('wizard_save: bundleStepId (or steps: [{bundleStepId, answers}]) is required, since the wizard of an automation step is what gets saved');
            if (!Array.isArray(batch) || !batch.length) return fail('steps: at least one step is required');
            if (batch.length > MAX_WIZARD_STEPS) return fail(`steps: up to ${MAX_WIZARD_STEPS} per call, got ${batch.length}`);

            const jobs = batch.map((x) => ({
                bundleStepId: Number(x?.bundleStepId),
                answers: { ...(steps !== undefined ? common : {}), ...(x?.answers && typeof x.answers === 'object' ? x.answers : {}) },
            }));
            const bad = jobs.filter((j) => !Number.isFinite(j.bundleStepId) || !Object.keys(j.answers).length);
            if (bad.length) return fail('wizard_save: each step needs bundleStepId and answers {index: value} (shared ones go in top-level answers)');

            // All steps are checked first: if even one fails, nothing is saved.
            const prepared = await Promise.all(jobs.map((j) => prepareSave(j, scope)));
            const failed = prepared.filter((p) => p.errors || p.notValid);
            if (failed.length)
            {
                if (jobs.length === 1 && failed[0].errors) return fail(...failed[0].errors);
                return ok({
                    saved: false,
                    ...(jobs.length === 1 ? omitKey(failed[0], 'bundleStepId') : { steps: failed }),
                    note: 'nothing was saved. ' + (failed.some((p) => p.notValid)
                        ? 'The backend did not accept the answers: choose from values (or wizard_refresh / credentials wizard_items) and retry'
                        : 'Fix the answers and retry'),
                });
            }

            const previews = prepared.map((p) => p.preview);
            const preview = jobs.length === 1 ? previews[0] : { steps: previews };
            if (dryRun) return ok({ dryRun: true, ...preview });
            if (!own(bundleId) && !confirmed)
            {
                return ok({
                    needsConfirmation: true, ...preview,
                    howTo: 'You did not build this automation in this session: show the answers to the user and retry with confirmed: true after the user approves.',
                });
            }

            const results = [];
            for (const p of prepared)
            {
                const res = await client.call({ verb: 'POST', path: '/bundle/credentials-wizard/save', query: { bundleStepId: p.bundleStepId }, body: wizardBody(p.merged), scope });
                results.push(res.ok ? { bundleStepId: p.bundleStepId, saved: true } : { bundleStepId: p.bundleStepId, saved: false, error: explain(res, { what: 'saving the wizard', scope }).errors[0] });
                if (res.ok) audit({ action: 'wizard_save', bundleStepId: p.bundleStepId, answers: p.merged });
            }

            if (jobs.length === 1)
            {
                if (!results[0].saved) return fail(results[0].error);
                return ok({ saved: true, ...previews[0], next: 'the step fields may have changed; re-read them with get_steps' });
            }
            return ok({
                saved: results.every((r) => r.saved),
                steps: results.map((r, i) => ({ ...r, answers: previews[i].answers })),
                next: 'the steps\' fields may have changed; re-read them with get_steps in a batch',
            });
        }

        return fail(`action: ${CONNECTION_ACTIONS.join(', ')}`);
    };
};
