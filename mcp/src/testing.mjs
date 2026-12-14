/**
 * Testing: one tool, test, with modes:
 *
 *   step        step test (POST /bundle/data/test/:id). The default path: an action is tested on the
 *               sample of the previous step, so the whole chain is checked step by step. Spends no
 *               transactions. But an action creates real data in the app → only with confirmation.
 *               Waiting for a hook (result 3/4): the webhook URL is taken from the trigger's connection.
 *   samples     step samples, choosing the active one (select), waiting for a hook (wait).
 *   run, run_check, run_cancel  a live run of the whole automation (test-run/one → check → cancel). A separate
 *               scenario, only at the user's request and with their confirmation: spends transactions, actions
 *               are really executed.
 *   test_mode   test mode (test-run/bundle): the trigger creates a test event itself. Only
 *               Facebook Lead Ads supports it; all others are refused before the request.
 *
 * Backend trap: test-run/one first sets the automation to status 6 "test mode", then refuses
 * webhook triggers ("Only api triggers can start"), and the automation stays in test mode. So the
 * trigger type is checked before the call, and on refusal the run is cancelled.
 */

import { trim } from '@albato/mcp-core/shape';

import { BUNDLE_STATUS, label } from './statuses.mjs';
import { sampleBrief } from './projections.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });

export const STEP_RESULT = {
    0: 'no data', 1: 'data received', 2: 'error', 3: 'waiting for an event: webhook subscribed automatically',
    4: 'waiting for an event: the webhook must be set up in the app manually', 5: 'timeout',
};
export const RUN_STATUS = { 0: 'still running', 1: 'success', 2: 'partial: there are errors', 4: 'trigger has no data', 9: 'error' };

/** Facebook Lead Ads is the only trigger with testPlay (common/io/Facebook/Trigger/AdLead). */
const TEST_MODE_PARTNERS = new Set([23]);

const MAX_WAIT_S = 60;
const POLL_EVERY_MS = 3000;

export const createTestingTools = ({ client, state, tokenName, elicit, scopeOr, explain, catalog, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Run' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Show this to the user and call again with confirmed: true only after their explicit "yes". Do not confirm on your own.',
        });
    };

    /** The automation and its steps (with active samples), for checks before a test. */
    const load = async (bundleId, stepId) => {
        const scopeArgs = bundleId !== undefined ? { bundleId } : {};
        const { scope, error } = await scopeOr(scopeArgs);
        if (error) return { error: bundleId === undefined ? fail(`${error.errors[0]}, or pass bundleId`) : error };

        let id = bundleId;
        if (id === undefined && stepId !== undefined)
        {
            const one = await client.call({ verb: 'GET', path: '/bundle/data', query: { filter: { id: stepId } }, scope });
            id = one.ok ? one.data?.[0]?.bundleId : undefined;
            if (id === undefined) return { error: fail(`step ${stepId} not found; pass bundleId`) };
        }

        const [list, steps] = await Promise.all([
            client.call({ verb: 'GET', path: '/bundle', query: { filter: { id } }, scope }),
            client.callAll({ verb: 'GET', path: '/bundle/data', query: { filter: { bundleId: id } }, scope }),
        ]);
        if (!list.ok) return { error: explain(list, { what: 'reading the automation', scope }) };
        const bundle = list.data?.find((b) => String(b.id) === String(id));
        if (!bundle) return { error: fail(`automation ${id} not found`) };
        if (!steps.ok) return { error: explain(steps, { what: 'reading steps', scope }) };

        const ordered = [...steps.data].sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
        return { scope, bundle, steps: ordered, trigger: ordered.find((s) => Number(s.type) === 1) ?? null };
    };

    /** The webhook URL from the step's connection, and only that: the other connection fields are secret. */
    const webhookUrlOf = async (step, scope) => {
        if (!step?.credentialId) return null;
        const res = await client.call({
            verb: 'GET', path: '/credentials/:partnerId/:id', params: { partnerId: step.partnerId, id: step.credentialId }, scope,
        });
        if (!res.ok) return null;
        const fields = res.data?.fields ?? {};
        const direct = fields.webhookUrl ?? fields.webhook_url ?? null;
        if (typeof direct === 'string' && direct) return direct;
        const found = Object.values(fields).find((v) => typeof v === 'string' && /\/wh\//.test(v));
        return found ?? null;
    };

    const samplesOf = async (bundleId, stepId, scope) => {
        const res = await client.call({ verb: 'GET', path: '/bundle/:bundleId/steps/:id/samples', params: { bundleId, id: stepId }, scope });
        return res.ok && Array.isArray(res.data) ? res.data : null;
    };

    /** {%id:…%} tags in the step's values → ids of the steps whose data it uses. */
    const usedSteps = (step) => {
        const text = JSON.stringify(step.triggerAction?.variables?.map((v) => v.value) ?? []);
        return [...new Set([...text.matchAll(/\{%(\d+):/g)].map((m) => Number(m[1])))];
    };

    const runResult = (data, ctx) => {
        if (Array.isArray(data) && typeof data[0] === 'string') return { status: 'the automation is no longer in test mode', note: data[0] };
        const status = Number(data?.status);
        const byPos = data?.log && typeof data.log === 'object' ? Object.entries(data.log) : [];
        const names = new Map(ctx.steps.map((s) => [Number(s.triggerActionId), s.triggerAction?.label ?? null]));
        return {
            status: RUN_STATUS[status] ?? `code ${status}`,
            statusCode: status,
            ...(byPos.length
                ? { steps: byPos.map(([pos, s]) => ({
                    order: Number(pos), step: names.get(Number(s.triggerActionId)) ?? s.triggerActionId,
                    ...(s.error ? { error: trim(s.error, { maxString: 300 }) } : { ok: true }),
                })) }
                : {}),
        };
    };

    const pollRun = async (bundleId, scope, ctx, waitS) => {
        const deadline = Date.now() + Math.min(Math.max(0, Number(waitS) || 0), MAX_WAIT_S) * 1000;
        for (;;)
        {
            const res = await client.call({ verb: 'GET', path: '/bundle/test-run/check/:id', params: { id: bundleId }, scope });
            if (!res.ok) return explain(res, { what: 'checking the run', scope });
            const result = runResult(res.data, ctx);
            if (result.statusCode !== 0 || Date.now() >= deadline) return ok({ bundleId, ...result,
                ...(result.statusCode === 0 ? { note: 'the run is still going; repeat test {mode: "run_check", bundleId, wait} or run_cancel' } : {}),
                ...(result.statusCode !== 0 && result.statusCode !== undefined ? { next: 'step details: get_logs {bundleId, withSteps: true}' } : {}) });
            await sleep(POLL_EVERY_MS);
        }
    };

    const definitions = [{
        name: 'test',
        description:
            'Tests. mode: step (the default and preferred) tests step stepId: a trigger fetches data or waits for ' +
            'an event (we give the webhook URL); an action runs on the sample of the previous step, creating real data, ' +
            'so the user\'s confirmation is needed; spends no transactions. samples: step samples, select makes one active, wait waits for a hook ' +
            '(seconds). A run of the whole automation is separate and only at the user\'s request: run (with confirmation: spends transactions), ' +
            'run_check, run_cancel; test_mode: a test event (Facebook Lead Ads only). Details: describe {topic: "testing"}.',
        inputSchema: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['step', 'samples', 'run', 'run_check', 'run_cancel', 'test_mode'] },
                stepId: num('step, samples: step ID'),
                bundleId: num('Automation ID (for a step: if there are several spaces)'),
                select: num('samples: ID of the sample to make active'),
                wait: num(`samples, run, run_check: how many seconds to wait (up to ${MAX_WAIT_S})`),
                confirmed: bool('The user approved the action test or the run'),
            },
            required: ['mode'],
        },
    }];

    const handlers = {
        async test({ mode = 'step', stepId, bundleId, select, wait, confirmed = false } = {})
        {
            if (mode === 'step' || mode === 'samples')
            {
                if (stepId === undefined) return fail(`${mode}: stepId is required`);
                const ctx = await load(bundleId, stepId);
                if (ctx.error) return ctx.error;
                const step = ctx.steps.find((s) => Number(s.id) === Number(stepId));
                if (!step) return fail(`step ${stepId} is not in automation ${ctx.bundle.id}`);
                const name = step.triggerAction?.label ?? `step ${stepId}`;
                const isTrigger = Number(step.type) === 1;

                if (mode === 'samples')
                {
                    if (select !== undefined)
                    {
                        if (Number(ctx.bundle.status) !== 0) return fail('a sample can only be selected on a stopped automation');
                        const res = await client.call({ verb: 'PUT', path: '/bundle/data/:id', params: { id: stepId }, body: { activeSampleId: Number(select) }, scope: ctx.scope });
                        if (!res.ok) return explain(res, { what: 'selecting the sample', scope: ctx.scope });
                    }

                    const deadline = Date.now() + Math.min(Math.max(0, Number(wait) || 0), MAX_WAIT_S) * 1000;
                    let samples = await samplesOf(ctx.bundle.id, stepId, ctx.scope);
                    while (samples && !samples.length && Date.now() < deadline)
                    {
                        await sleep(POLL_EVERY_MS);
                        samples = await samplesOf(ctx.bundle.id, stepId, ctx.scope);
                    }
                    if (samples === null) return fail('could not read the samples');

                    const active = select !== undefined ? Number(select) : step.activeSampleId ?? null;
                    return ok({
                        stepId, step: name,
                        samples: samples.slice(0, 5).map((s) => ({ ...sampleBrief(s), ...(Number(s.id) === Number(active) ? { active: true } : {}) })),
                        ...(samples.length > 5 ? { samplesMore: samples.length - 5 } : {}),
                        ...(!samples.length ? { note: wait ? 'no data arrived within the time given' : 'no samples; run test {mode: "step"} first' } : {}),
                    });
                }

                // The step uses data from previous steps; they must be tested (otherwise the backend refuses).
                const untested = usedSteps(step)
                    .map((id) => ctx.steps.find((s) => Number(s.id) === id))
                    .filter((s) => s && (s.level ?? 0) < (step.level ?? 0) && !s.activeSampleId);
                if (untested.length)
                {
                    return fail(`first test the steps whose data this one uses: ${untested.map((s) => `${s.id} "${s.triggerAction?.label ?? ''}"`).join(', ')}`);
                }
                if (step.triggerAction?.canBeTested === false)
                {
                    if (!isTrigger) return fail(`the backend cannot test step "${name}"`);
                    // A trigger without test methods (the generic "Incoming webhook" and the like): the backend does not
                    // test the step. Give what can be worked with: the webhook URL and an honest way to check.
                    const url = await webhookUrlOf(step, ctx.scope);
                    return ok({
                        stepId, step: name, testable: false,
                        ...(url ? { webhookUrl: url } : {}),
                        note: 'The backend does not support testing this trigger; there will be no samples from a test. ' +
                            (url ? 'The webhook URL is above: set it up in the event source. ' : '') +
                            'Fields for mapping: get_steps (allFields on the trigger). To check end to end: actions via test {mode: "step"}, ' +
                            'then start the automation (bundles_action play, with the user\'s confirmation), trigger an event and check get_logs.',
                    });
                }

                if (!isTrigger)
                {
                    const stop = await consent({
                        confirmed,
                        preview: { step: { id: step.id, name, app: step.partnerId }, warning: 'testing the action really executes it, for example creates a contact in the app. Spends no transactions.' },
                        message: `Test "${name}"? The action will really execute: it will create or change data in the app.`,
                    });
                    if (stop) return stop;
                }

                const res = await client.call({ verb: 'POST', path: '/bundle/data/test/:id', params: { id: stepId }, scope: ctx.scope });
                if (!res.ok) return explain(res, { what: 'testing the step', scope: ctx.scope });

                const code = Number(res.data?.result);
                audit({ action: 'test_step', bundleId: ctx.bundle.id, stepId, result: code });
                const samples = Array.isArray(res.data?.samples) ? res.data.samples : [];
                const out = {
                    stepId, step: name,
                    result: STEP_RESULT[code] ?? `code ${code}`,
                    resultCode: code,
                    ...(res.data?.error ? { error: res.data.error } : {}),
                    ...(samples.length ? { samples: samples.slice(0, 3).map(sampleBrief), ...(samples.length > 3 ? { samplesMore: samples.length - 3 } : {}) } : {}),
                };

                if (code === 3 || code === 4)
                {
                    const url = code === 4 ? await webhookUrlOf(step, ctx.scope) : null;
                    out.howTo = code === 3
                        ? 'The webhook subscribed itself. Ask the user to trigger an event in the app (a new row, lead, deal), then test {mode: "samples", stepId, wait: 30}.'
                        : `Ask the user to set up the webhook URL in the app${url ? '' : ' (the URL is in the connection settings in the Albato app)'} and trigger a test event there, then test {mode: "samples", stepId, wait: 30}.`;
                    if (url) out.webhookUrl = url;
                }
                if (code === 0) out.note = isTrigger ? 'the app has no matching data yet; create a record and retry' : 'the action returned nothing';
                if (code === 1 && isTrigger) out.next = 'fields and sample values for mapping: get_steps with expand ["prevFields"] on the next step';
                return ok(out);
            }

            // ── automation run ──
            if (bundleId === undefined) return fail(`${mode}: bundleId is required`);
            const ctx = await load(bundleId);
            if (ctx.error) return ctx.error;
            const { bundle, scope, trigger } = ctx;

            if (mode === 'run_check') return pollRun(bundle.id, scope, ctx, wait ?? 0);

            if (mode === 'run_cancel')
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/test-run/cancel/:id', params: { id: bundle.id }, scope });
                if (!res.ok) return explain(res, { what: 'cancelling the run', scope });
                audit({ action: 'test_run_cancel', bundleId: bundle.id });
                return ok({ bundleId: bundle.id, cancelled: true });
            }

            if (Number(bundle.status) !== 0)
            {
                return fail(`automation ${bundle.id} is ${label(BUNDLE_STATUS, bundle.status)}: a run is only possible on a stopped one`);
            }
            if (!trigger) return fail('the automation has no trigger');
            await catalog.warm({ partnerIds: [trigger.partnerId], triggerActionIds: [trigger.triggerActionId] });

            if (mode === 'test_mode' && !TEST_MODE_PARTNERS.has(Number(trigger.partnerId)))
            {
                return fail(`test mode is supported only by Facebook Lead Ads; trigger "${trigger.triggerAction?.label ?? trigger.triggerActionId}" does not support it. ` +
                    'Test the steps one by one (test {mode: "step"}) or do a live run (run).');
            }

            if (mode === 'run')
            {
                // The backend will not run a webhook trigger and will leave the automation in test mode, so refuse up front.
                const info = await client.call({
                    verb: 'GET', path: '/partners/trigger-actions/info',
                    query: { filter: { triggerActionId: trigger.triggerActionId }, fields: 'triggerActionId,bundleActiveStatus' },
                });
                if (info.ok && Number(info.data?.[0]?.bundleActiveStatus) === 2)
                {
                    return fail('the trigger waits for external events (webhook): the backend does not do a live run for it. Test the steps ' +
                        'one by one (test {mode: "step"}: a testable trigger gives the URL and waits for the event) or start ' +
                        'the automation (bundles_action play, with confirmation) and check the run history with get_logs after the event.');
                }
            }

            const isFacebook = mode === 'test_mode';
            const stop = await consent({
                confirmed,
                preview: {
                    bundle: { id: bundle.id, title: bundle.title },
                    mode: isFacebook ? 'test mode: a test lead is created in the Facebook form and the automation runs on it' : 'one live run on the trigger\'s real data',
                    warning: 'actions will really execute; if the run completes, transactions will be charged',
                },
                message: `${isFacebook ? 'Test mode' : 'Live run'} of automation ${bundle.id} "${bundle.title}"? Actions will really execute; a completed run spends transactions.`,
            });
            if (stop) return stop;

            if (isFacebook)
            {
                const res = await client.call({ verb: 'GET', path: '/bundle/test-run/bundle/:id', params: { id: bundle.id }, scope });
                if (!res.ok) return explain(res, { what: 'test mode', scope });
                audit({ action: 'test_mode', bundleId: bundle.id });
                return ok({ bundleId: bundle.id, started: true, next: 'result: get_logs {bundleId, withSteps: true}' });
            }

            const res = await client.call({ verb: 'GET', path: '/bundle/test-run/one/:id', params: { id: bundle.id }, scope });
            if (!res.ok)
            {
                // The refusal may have left the automation in test mode; bring it back.
                await client.call({ verb: 'GET', path: '/bundle/test-run/cancel/:id', params: { id: bundle.id }, scope });
                return explain(res, { what: 'live run', scope });
            }
            audit({ action: 'test_run', bundleId: bundle.id });
            return pollRun(bundle.id, scope, ctx, wait ?? 40);
        },
    };

    return { definitions, handlers };
};
