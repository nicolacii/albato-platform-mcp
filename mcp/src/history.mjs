/**
 * Run history beyond reading (reading is get_logs, logs_report in tools.mjs):
 *
 *   rerun: rerun of failed runs (POST /bundle/history/:id/rerun, /bundle/history/rerun).
 *     The backend continues the run from the failed step with its input data: actions that
 *     already succeeded are not repeated. A run without data is not rerun, nor is one already rerun.
 *     A rerun spends transactions and runs actions → always a preview and the user's confirmation.
 *     In batch mode only by an explicit list of automations: without bundleIds the backend would rerun everything failed in the space.
 *   export: logs_report {kind: "export"}: events for a period as CSV/JSON with the selected columns; locally
 *     a file is written (ALBATO_EXPORT_DIR), in remote mode the rows come in the response.
 *
 * Error groups (/bundle/events/groups) are not used: it is an internal error categorization tool for
 * staff, a global list not tied to a space.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { clampPeriod } from './period.mjs';
import { EVENT_KIND, eventStatus, label } from './statuses.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

export const MAX_RERUN_IDS = 50;
const PAGE = 500;
const MAX_PAGES = 6;

/** Event mask: data (1) and error (2): the backend reruns these (data + error, and those with rejected data). */
const rerunnable = (mask) => (Number(mask) & 3) === 3;

export const EXPORT_COLUMNS = ['id', 'date', 'bundleId', 'bundle', 'event', 'status', 'error', 'stepId', 'stepError', 'version'];

const csvCell = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = (rows, columns) => [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\n');

/** Run history event → a flat row for export: the error of the failed step next to the event. */
export const exportRow = (e, titles) => {
    const failed = (Array.isArray(e.steps) ? e.steps.flat() : []).find((s) => s?.error);
    return {
        id: e.id,
        date: e.dateCreated,
        bundleId: e.bundleId,
        bundle: titles.get(Number(e.bundleId)) ?? null,
        event: label(EVENT_KIND, e.event),
        status: eventStatus(e.status),
        error: e.error ?? null,
        stepId: failed?.bundleDataId ?? null,
        stepError: failed?.error ?? null,
        version: e.version ?? null,
    };
};

export const createHistoryTools = ({ client, state, tokenName, elicit, scopeOr, explain, exportDir = null, now = () => new Date() }) => {
    const audit = (entry) => state?.audit?.write({ account: tokenName, ...entry });

    const consent = async ({ confirmed, message, preview }) => {
        const answer = elicit ? await elicit({ message, title: 'Rerun' }) : null;
        if (answer === 'accept') return null;
        if (answer === 'decline') return ok({ cancelled: true, reason: 'the user did not confirm', ...preview });
        if (confirmed === true) return null;
        return ok({
            needsConfirmation: true, ...preview,
            howTo: 'Show this to the user and call again with confirmed: true only after their explicit "yes". Do not confirm on your own.',
        });
    };

    /** Events for a period by filter, paging through. */
    const eventsFor = async ({ scope, period, bundleId, status, withSteps = true }) => {
        const filter = {
            dateCreated: { gte: `${period.dateFrom} 00:00:00`, lte: `${period.dateTo} 23:59:59` },
            ...(bundleId !== undefined ? { bundleId } : {}),
            ...(status !== undefined ? { status } : {}),
        };
        const events = [];
        let pageCount = 1;
        let total = null;
        for (let p = 1; p <= Math.min(pageCount, MAX_PAGES); p += 1)
        {
            const res = await client.call({
                verb: 'GET', path: '/bundle/events', query: { filter, ...(withSteps ? { expand: 'steps' } : {}), page: p, 'per-page': PAGE }, scope,
            });
            if (!res.ok) return { error: explain(res, { what: 'event run history', scope }) };
            events.push(...(res.data ?? []));
            pageCount = res.pagination?.pageCount ?? 1;
            total = res.pagination?.total ?? total;
        }
        return { events, total };
    };

    const titlesOf = async (ids, scope) => {
        if (!ids.length) return new Map();
        const res = await client.call({ verb: 'GET', path: '/bundle', query: { filter: { id: { in: ids } }, 'per-page': 50 }, scope });
        return new Map((res.ok ? res.data : []).map((b) => [Number(b.id), b.title]));
    };

    const definitions = [{
        name: 'rerun',
        description:
            'Rerun failed runs: the backend continues each one from the failed step with the same data; actions that already ' +
            `succeeded are not repeated. events: up to ${MAX_RERUN_IDS} runs from get_logs ({id, version}); or in batch: ` +
            'bundleIds + period (dateFrom/dateTo): all runs with data and an error. Always with the user\'s confirmation: ' +
            'the first call returns a preview (how many and what failed). Spends transactions. Fix the cause of the error first.',
        inputSchema: {
            type: 'object',
            properties: {
                events: { type: 'array', items: { type: ['object', 'number'] }, description: '[{id, version}] from get_logs, or id' },
                bundleIds: { type: 'array', items: { type: 'number' }, description: 'Batch: automations' },
                dateFrom: str('Batch: YYYY-MM-DD (default 7 days ago)'),
                dateTo: str('Batch: YYYY-MM-DD (default today)'),
                spaceId: num('If there are several spaces'),
                confirmed: bool('The user saw the preview and approved'),
            },
        },
    }];

    const handlers = {
        async rerun({ events, bundleIds, dateFrom, dateTo, spaceId, confirmed = false } = {})
        {
            const items = (Array.isArray(events) ? events : [])
                .map((e) => (typeof e === 'object' && e ? { id: Number(e.id), version: e.version ? Number(e.version) : null } : { id: Number(e), version: null }))
                .filter((e) => Number.isFinite(e.id));
            const bundles = [...new Set((Array.isArray(bundleIds) ? bundleIds : []).map(Number).filter(Number.isFinite))];

            if (items.length && bundles.length) return fail('either events (specific runs) or bundleIds + period (batch)');
            if (!items.length && !bundles.length) return fail('events are required (runs from get_logs), or bundleIds + period. There is no rerun of "everything failed in the space"');
            if (items.length > MAX_RERUN_IDS) return fail(`up to ${MAX_RERUN_IDS} runs per call`);
            if (bundles.length > MAX_RERUN_IDS) return fail(`up to ${MAX_RERUN_IDS} automations per call`);

            const { scope, error } = await scopeOr(bundles.length === 1 ? { bundleId: bundles[0] } : { spaceId });
            if (error) return error;

            if (items.length)
            {
                const noVersion = items.filter((e) => !e.version).length;
                const preview = {
                    rerun: items.map((e) => ({ id: e.id, ...(e.version ? { version: e.version } : {}) })),
                    warning: 'each run continues from the failed step: actions will run, completed runs will spend transactions',
                    ...(noVersion ? { note: `${noVersion} without version: the backend looks in run history version 1 first; take {id, version} from get_logs` } : {}),
                };
                const stop = await consent({ confirmed, preview, message: `Rerun ${items.length} failed runs? Actions will run from the failed step, transactions will be spent.` });
                if (stop) return stop;

                const results = [];
                for (const e of items)
                {
                    const res = await client.call({
                        verb: 'POST', path: '/bundle/history/:id/rerun', params: { id: e.id },
                        body: e.version ? { version: e.version } : {}, scope,
                    });
                    results.push({ id: e.id, ...(res.ok ? { queued: true } : { error: explain(res).errors[0] }) });
                }
                audit({ action: 'rerun', events: items, results });
                return ok({
                    queued: results.filter((r) => r.queued).length,
                    results,
                    next: 'result in a minute in get_logs {bundleId, withSteps: true}',
                });
            }

            const period = clampPeriod({ dateFrom, dateTo, now: now() });
            if (!period.ok) return fail(...period.errors);

            // An honest preview: how many runs with data and an error each automation has, and what the errors are.
            const perBundle = [];
            for (const bundleId of bundles)
            {
                const got = await eventsFor({ scope, period, bundleId, status: 2 });
                if (got.error) return got.error;
                const candidates = got.events.filter((e) => rerunnable(e.status));
                const errors = new Map();
                for (const e of candidates)
                {
                    const text = (Array.isArray(e.steps) ? e.steps.flat() : []).find((s) => s?.error)?.error ?? e.error ?? '(no text)';
                    const key = String(text).slice(0, 120);
                    errors.set(key, (errors.get(key) ?? 0) + 1);
                }
                perBundle.push({
                    bundleId,
                    willRerun: candidates.length,
                    ...(got.total !== null && got.total > got.events.length ? { note: `checked ${got.events.length} of ${got.total} events with errors` } : {}),
                    topErrors: [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([text, count]) => ({ text, count })),
                });
            }

            const titles = await titlesOf(bundles, scope);
            const total = perBundle.reduce((sum, b) => sum + b.willRerun, 0);
            const preview = {
                period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
                ...(period.note ? { periodNote: period.note } : {}),
                bundles: perBundle.map((b) => ({ ...b, title: titles.get(b.bundleId) ?? null })),
                total,
                warning: 'each run continues from the failed step: actions will run, completed runs will spend transactions',
            };
            if (!total) return ok({ ...preview, note: 'nothing to rerun: no runs with data and an error in the period' });

            const stop = await consent({
                confirmed, preview,
                message: `Rerun ${total} failed runs in ${bundles.length} automation(s) for ${period.dateFrom} — ${period.dateTo}? ` +
                    'Actions will run from the failed step, transactions will be spent.',
            });
            if (stop) return stop;

            const res = await client.call({
                verb: 'POST', path: '/bundle/history/rerun',
                body: { bundleIds: bundles, dateFrom: `${period.dateFrom} 00:00:00`, dateTo: `${period.dateTo} 23:59:59` },
                scope,
            });
            if (!res.ok) return explain(res, { what: 'batch rerun', scope });

            const rows = Array.isArray(res.data) ? res.data : [];
            audit({ action: 'rerun_bulk', bundleIds: bundles, period, result: rows });
            return ok({
                period: preview.period,
                results: rows.map((r) => ({ bundleId: r.bundleId, title: titles.get(Number(r.bundleId)) ?? null, queued: r.numberOfSuccess, notQueued: r.numberOfErrors })),
                note: 'notQueued: without data or already rerun. Result in a minute in get_logs.',
            });
        },
    };

    /** logs_report {kind: "export"}: called from tools.mjs. */
    const exportEvents = async ({ spaceId, bundleId, status, dateFrom, dateTo, columns, format = 'csv' }) => {
        const { scope, error } = await scopeOr(bundleId !== undefined ? { bundleId } : { spaceId });
        if (error) return error;
        const period = clampPeriod({ dateFrom, dateTo, now: now() });
        if (!period.ok) return fail(...period.errors);

        const cols = Array.isArray(columns) && columns.length ? columns : EXPORT_COLUMNS.filter((c) => c !== 'version');
        const unknown = cols.filter((c) => !EXPORT_COLUMNS.includes(c));
        if (unknown.length) return fail(`columns: unknown ${unknown.join(', ')}. Available: ${EXPORT_COLUMNS.join(', ')}`);
        if (!['csv', 'json'].includes(format)) return fail('format: csv or json');

        const got = await eventsFor({ scope, period, bundleId, status });
        if (got.error) return got.error;
        const titles = await titlesOf([...new Set(got.events.map((e) => Number(e.bundleId)))].slice(0, 50), scope);
        const rows = got.events.map((e) => exportRow(e, titles));
        const picked = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
        const text = format === 'csv' ? toCsv(picked, cols) : JSON.stringify(picked, null, 2);
        const partial = got.total !== null && got.total > got.events.length
            ? { partial: `exported ${got.events.length} of ${got.total}: narrow the period or pick an automation` } : {};

        if (exportDir)
        {
            mkdirSync(exportDir, { recursive: true });
            const stamp = now().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            const file = join(exportDir, `events-${period.dateFrom}_${period.dateTo}${bundleId ? `-b${bundleId}` : ''}-${stamp}.${format}`);
            writeFileSync(file, format === 'csv' ? `﻿${text}` : text, 'utf8');
            audit({ action: 'export', file, rows: picked.length });
            return ok({ file, rows: picked.length, columns: cols, period: { dateFrom: period.dateFrom, dateTo: period.dateTo }, preview: picked.slice(0, 3), ...partial });
        }

        // Remote mode: the user will not get a file, so return the rows, but no more than is reasonable.
        const INLINE = 200;
        return ok({
            rows: picked.length, columns: cols, format,
            ...(format === 'csv' ? { csv: toCsv(picked.slice(0, INLINE), cols) } : { data: picked.slice(0, INLINE) }),
            ...(picked.length > INLINE ? { truncated: `showing ${INLINE} of ${picked.length}: in remote mode no file is written; narrow the period` } : {}),
            ...partial,
        });
    };

    return { definitions, handlers, exportEvents };
};
