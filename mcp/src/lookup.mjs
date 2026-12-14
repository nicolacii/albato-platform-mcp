/**
 * logs_report {kind: "lookup"}: searching for a list of values in the run history of automations.
 *
 * Why: "are these 10,000 IDs in the run history and did they reach step X" used to be done by the agent with a script:
 * one get_logs call per value, tens of thousands of calls, API errors without retries, overwritten
 * files. Here the server does the same:
 *   - one /bundle/events request per value, with filter[searchText][like] and steps;
 *   - in parallel, but within the client queue; the client retries temporary failures itself;
 *   - work goes in time portions (BUDGET_MS) so a tool call does not hit the MCP client
 *     timeout: if not finished, the response has jobId, and the next call continues where it stopped;
 *   - each job has its own folder: earlier results are not overwritten;
 *   - a value on which the API failed even after the client's retries is checked again (up to MAX_ATTEMPTS);
 *     a repeated call of a finished job with jobId rechecks only those.
 *
 * Two methods, chosen per automation (mode: auto, by time estimate):
 *   search: API search per value. Cost ∝ number of values × run history length: on an automation with 24k
 *     runs a month, about a second per value, and parallelism does not help (the API is the bottleneck).
 *     Substring match: "839020063" also matches "1839020063".
 *   scan: one pass over the run history: the list of runs in small pages by day, then the data of
 *     one step of each run (by default the first one, the trigger; otherwise dataStepId).
 *     Cost ∝ number of runs and does not depend on the number of values; exact match by a field value
 *     or a word in it. Measured on an automation with 24k runs a month: ~100 ms per run in total
 *     (list and step data): a month ≈ 40 min for any number of values, search for 10k values ≈ 3 h.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

import { clampPeriod } from './period.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });

export const LOOKUP_MAX_VALUES = 20_000;
/** In remote mode the result is returned in the response, so the list is smaller. */
export const LOOKUP_MAX_VALUES_REMOTE = 1_000;
export const LOOKUP_MAX_TARGETS = 5;
const MAX_ATTEMPTS = 3;
const PER_PAGE = 100;
const SAVE_EVERY = 200;
const ERROR_TEXT = 200;

/** List page size for a scan: the backend returns small pages with steps fast and in parallel. */
const SCAN_PAGE = 25;
/** Runs with data or an error: empty and system events carry no values. */
const SCAN_STATUS = 3;

/**
 * Time estimate, ms (measured on the live API, 8 requests at once; a run of 10k values
 * on an automation with 8,800 runs a month: list 3.5 min, step data 7 min):
 *   search: per value: base + run history length of the automation for the period;
 *   scan: per run: a row in the list and the data of the source step, each with its own cost.
 */
const SEARCH_MS = (events) => 140 + events * 0.04;
const LIST_MS = 25;
const READ_MS = 50;
const SCAN_MS = (events) => events * (LIST_MS + READ_MS);
export const LOOKUP_MODES = ['auto', 'search', 'scan'];

/** Result per value: with a step, whether it reached the step successfully; without a step, whether it was found. */
export const LOOKUP_STATUS = {
    sent: 'found, the step succeeded',
    step_error: 'found, the step failed with an error',
    step_not_reached: 'found, but the run did not reach the step',
    found: 'found',
    not_found: 'not found in the run history for the period',
    error: 'not checked: API error',
};

/** Run step status: the same mask as for an event: 1 data, 2 error, 4 data rejected. */
const stepOk = (s) => (Number(s.status) & 1) === 1 && (Number(s.status) & 2) === 0 && !s.error;
const stepFailed = (s) => Boolean(s.error) || (Number(s.status) & 2) === 2;

/** Events found by a value → result per value. */
export const classify = (events, stepId) => {
    if (!events.length) return { status: 'not_found' };
    const first = events[0];
    const base = { eventId: first.id, date: first.dateCreated, events: events.length };
    if (stepId === undefined || stepId === null) return { status: 'found', ...base };

    const hits = events.flatMap((e) => (Array.isArray(e.steps) ? e.steps.flat() : [])
        .filter((s) => s && Number(s.bundleDataId) === Number(stepId))
        .map((s) => ({ e, s })));
    const good = hits.find(({ s }) => stepOk(s));
    if (good) return { status: 'sent', eventId: good.e.id, date: good.e.dateCreated, events: events.length };
    const bad = hits.find(({ s }) => stepFailed(s));
    if (bad)
    {
        return {
            status: 'step_error', eventId: bad.e.id, date: bad.e.dateCreated, events: events.length,
            ...(bad.s.error ? { error: String(bad.s.error).slice(0, ERROR_TEXT) } : {}),
        };
    }
    return { status: 'step_not_reached', ...base };
};

const csvCell = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** Words from step data: field values whole and split into words, for an exact match. */
export const tokensOf = (data, out = new Set()) => {
    if (data === null || data === undefined) return out;
    if (typeof data === 'string' || typeof data === 'number')
    {
        const text = String(data).trim();
        if (!text) return out;
        out.add(text);
        for (const word of text.split(/[\s,;:"'()[\]{}<>|/\\=]+/)) if (word) out.add(word);
        return out;
    }
    if (Array.isArray(data)) { for (const item of data) tokensOf(item, out); return out; }
    if (typeof data === 'object') for (const value of Object.values(data)) tokensOf(value, out);
    return out;
};

const daysOf = (from, to) => {
    const out = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1))
    {
        out.push(d.toISOString().slice(0, 10));
    }
    return out;
};

const parseValues = (text) => [...new Set(String(text).split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')))];

export const createLookup = ({
    client, scopeOr, explain, exportDir = null, now = () => new Date(),
    budgetMs = 35_000, concurrency = 6, scanConcurrency = 8, clock = () => Date.now(),
}) => {
    const jobs = new Map();

    const dirOf = (jobId) => (exportDir ? join(exportDir, 'lookups', jobId) : null);

    const save = (job) => {
        const dir = dirOf(job.jobId);
        if (!dir) return;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'job.json'), JSON.stringify(job), 'utf8');
    };

    const load = (jobId) => {
        if (jobs.has(jobId)) return jobs.get(jobId);
        if (!/^[\w-]+$/.test(jobId)) return null;
        const dir = dirOf(jobId);
        if (!dir || !existsSync(join(dir, 'job.json'))) return null;
        const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
        jobs.set(jobId, job);
        return job;
    };

    /** Values and automations of a new job from the arguments. */
    const create = ({ bundleId, stepId, dataStepId, targets, values, valuesFile, dateFrom, dateTo, mode = 'auto' }) => {
        if (!LOOKUP_MODES.includes(mode)) return { error: fail(`lookup: mode must be one of ${LOOKUP_MODES.join(', ')}`) };
        const list = Array.isArray(targets) && targets.length
            ? targets
            : (bundleId !== undefined ? [{ bundleId, stepId, dataStepId }] : []);
        const optional = (v) => (v !== undefined && v !== null ? Number(v) : undefined);
        const clean = list.map((t) => {
            const step = optional(t?.stepId);
            const dataStep = optional(t?.dataStepId);
            return {
                bundleId: Number(t?.bundleId),
                ...(step !== undefined ? { stepId: step } : {}),
                ...(dataStep !== undefined ? { dataStepId: dataStep } : {}),
            };
        });
        if (!clean.length) return { error: fail('lookup: an automation is required: bundleId (and stepId), or targets: [{bundleId, stepId}]') };
        if (clean.length > LOOKUP_MAX_TARGETS) return { error: fail(`lookup: up to ${LOOKUP_MAX_TARGETS} automations per job`) };
        if (clean.some((t) => [t.bundleId, t.stepId, t.dataStepId].some((v) => v !== undefined && !Number.isFinite(v))))
        {
            return { error: fail('lookup: bundleId, stepId and dataStepId must be numbers') };
        }

        let all;
        if (valuesFile)
        {
            if (!exportDir) return { error: fail('lookup: valuesFile works only in local mode; pass values as a list') };
            const path = resolve(String(valuesFile));
            if (!existsSync(path)) return { error: fail(`lookup: file ${path} does not exist`) };
            all = parseValues(readFileSync(path, 'utf8'));
        }
        else if (Array.isArray(values)) all = parseValues(values.map(String).join('\n'));
        else return { error: fail('lookup: values are required (a list of values), or valuesFile (a file, one value per line)') };

        const max = exportDir ? LOOKUP_MAX_VALUES : LOOKUP_MAX_VALUES_REMOTE;
        if (!all.length) return { error: fail('lookup: the list of values is empty') };
        if (all.length > max) return { error: fail(`lookup: up to ${max} values per job, got ${all.length}: split the list`) };
        const short = all.filter((v) => v.length < 3);
        if (short.length) return { error: fail(`lookup: search needs 3 characters or more; shorter: ${short.slice(0, 5).join(', ')}`) };

        const period = clampPeriod({ dateFrom, dateTo, now: now() });
        if (!period.ok) return { error: fail(...period.errors) };

        const stamp = now().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const job = {
            jobId: `lookup-${stamp}-${randomBytes(3).toString('hex')}`,
            period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
            ...(period.note ? { periodNote: period.note } : {}),
            mode,
            targets: clean,
            values: all,
            results: Object.fromEntries(clean.map((t) => [t.bundleId, {}])),
            scan: {},
        };
        return { job };
    };

    /** Method for each automation: the given one or the cheaper by estimate (needs the run history length for the period). */
    const plan = async (job, scopes) => {
        for (const target of job.targets)
        {
            let events = null;
            // The run history length is needed to choose the method and to estimate the scan time.
            if (job.mode !== 'search')
            {
                const res = await client.call({
                    verb: 'GET', path: '/bundle/events', scope: scopes.get(target.bundleId),
                    query: { filter: { ...dayFilter(job.period.dateFrom, job.period.dateTo), bundleId: target.bundleId, status: SCAN_STATUS }, page: 1, 'per-page': 10 },
                });
                if (!res.ok) return explain(res, { what: 'event run history' });
                events = res.pagination?.total ?? (Array.isArray(res.data) ? res.data.length : 0);
            }
            const searchMs = events === null ? Infinity : job.values.length * SEARCH_MS(events);
            const scanMs = events === null ? Infinity : SCAN_MS(events);
            target.mode = job.mode !== 'auto' ? job.mode : (scanMs < searchMs ? 'scan' : 'search');
            if (events !== null)
            {
                target.estimate = { runs: events, searchMin: Math.ceil(searchMs / 60_000), scanMin: Math.ceil(scanMs / 60_000) };
            }
            if (target.mode === 'scan')
            {
                job.scan[target.bundleId] = {
                    pages: daysOf(job.period.dateFrom, job.period.dateTo).map((day) => ({ day, page: 1, attempts: 0 })),
                    events: [],
                    matches: {},
                    failedPages: 0,
                    done: false,
                };
            }
        }
        return null;
    };

    const dayFilter = (from, to) => ({ dateCreated: { gte: `${from} 00:00:00`, lte: `${to} 23:59:59` } });

    /** A page of the run list for one day → compact events: only what the result needs. */
    const listPage = async ({ job, target, scope, unit, seen }) => {
        const state = job.scan[target.bundleId];
        const res = await client.call({
            verb: 'GET', path: '/bundle/events', scope,
            query: { filter: { ...dayFilter(unit.day, unit.day), bundleId: target.bundleId, status: SCAN_STATUS }, expand: 'steps', page: unit.page, 'per-page': SCAN_PAGE },
        });
        if (!res.ok)
        {
            unit.attempts += 1;
            if (unit.attempts >= MAX_ATTEMPTS) { state.failedPages += 1; return 'drop'; }
            return 'retry';
        }
        if (unit.page === 1)
        {
            for (let p = 2; p <= (res.pagination?.pageCount ?? 1); p += 1) state.pages.push({ day: unit.day, page: p, attempts: 0 });
        }
        for (const e of Array.isArray(res.data) ? res.data : [])
        {
            if (seen.has(e.id)) continue;
            seen.add(e.id);
            const steps = (Array.isArray(e.steps) ? e.steps.flat() : []).filter(Boolean);
            const source = target.dataStepId !== undefined
                ? steps.find((s) => Number(s.bundleDataId) === target.dataStepId)
                : steps.reduce((min, s) => (min === null || Number(s.stepLevel) < Number(min.stepLevel) ? s : min), null);
            state.events.push({
                id: e.id,
                d: e.dateCreated,
                ...(e.version ? { v: e.version } : {}),
                ...(source ? { ds: source.id } : {}),
                st: target.stepId === undefined ? [] : steps.filter((s) => Number(s.bundleDataId) === target.stepId)
                    .map((s) => [s.status, s.error ? String(s.error).slice(0, ERROR_TEXT) : null]),
                r: source ? 0 : 1,
                a: 0,
            });
        }
        return 'done';
    };

    /** Source step data of one run → which values it contains. */
    const readEvent = async ({ job, target, scope, index, wanted }) => {
        const state = job.scan[target.bundleId];
        const e = state.events[index];
        const res = await client.call({
            verb: 'GET', path: '/bundle/events/steps/:id', params: { id: e.ds },
            query: { expand: 'data', ...(e.v ? { version: e.v } : {}) }, scope,
        });
        if (!res.ok)
        {
            e.a += 1;
            if (e.a >= MAX_ATTEMPTS) e.r = -1;
            return;
        }
        for (const token of tokensOf(res.data?.data))
        {
            if (!wanted.has(token)) continue;
            (state.matches[token] ??= []).push(index);
        }
        e.r = 1;
    };

    /**
     * How much longer to wait, ms. Scan: unread pages are runs not yet in the list
     * (their number is known from the estimate), plus the data of all unread runs; each part has its own
     * cost. Search: remaining values × cost by run history length or by the speed of this call.
     */
    const etaMs = (job, { searchDone, searchMs }) => {
        let ms = 0;
        for (const target of job.targets)
        {
            if (target.mode === 'scan')
            {
                const state = job.scan[target.bundleId];
                const listed = state.events.length;
                const expected = Math.max(target.estimate?.runs ?? 0, listed);
                const unlisted = state.pages.length ? Math.max(expected - listed, state.pages.length) : 0;
                const unread = state.events.filter((e) => e.r === 0).length + unlisted;
                ms += unlisted * LIST_MS + unread * READ_MS;
                continue;
            }
            const left = job.values.filter((value) => {
                const r = job.results[target.bundleId][value];
                return !r || (r.status === 'error' && r.attempts < MAX_ATTEMPTS);
            }).length;
            const perValue = target.estimate ? SEARCH_MS(target.estimate.runs) : (searchDone ? searchMs / searchDone : SEARCH_MS(0));
            ms += left * perValue;
        }
        return ms;
    };

    const scanLeft = (state) => state.pages.length + state.events.filter((e) => e.r === 0).length;

    /** Pass over the run history of automations in scan mode, until the deadline. Returns how many work units were done. */
    const runScan = async (job, scopes, deadline) => {
        let doneNow = 0;
        const wanted = new Set(job.values);
        const scanning = job.targets.filter((t) => t.mode === 'scan' && !job.scan[t.bundleId].done);
        const seen = new Map(scanning.map((t) => [t.bundleId, new Set(job.scan[t.bundleId].events.map((e) => e.id))]));

        while (clock() < deadline)
        {
            // While the automation has unread pages, those go first; then the run data.
            const units = scanning.flatMap((target) => {
                const state = job.scan[target.bundleId];
                if (state.pages.length) return state.pages.map((unit) => ({ target, unit }));
                return state.events.flatMap((e, index) => (e.r === 0 ? [{ target, index }] : []));
            });
            if (!units.length) break;

            let next = 0;
            const worker = async () => {
                while (next < units.length && clock() < deadline)
                {
                    const item = units[next];
                    next += 1;
                    const scope = scopes.get(item.target.bundleId);
                    if (item.unit)
                    {
                        const outcome = await listPage({ job, target: item.target, scope, unit: item.unit, seen: seen.get(item.target.bundleId) });
                        if (outcome !== 'retry')
                        {
                            const pages = job.scan[item.target.bundleId].pages;
                            pages.splice(pages.indexOf(item.unit), 1);
                        }
                    }
                    else await readEvent({ job, target: item.target, scope, index: item.index, wanted });
                    doneNow += 1;
                    if (doneNow % (SAVE_EVERY * 5) === 0) save(job);
                }
            };
            await Promise.all(Array.from({ length: Math.min(scanConcurrency, units.length) }, worker));
        }

        // The automation is fully read: the result per value from the runs found.
        for (const target of scanning)
        {
            const state = job.scan[target.bundleId];
            if (scanLeft(state)) continue;
            for (const value of job.values)
            {
                const events = (state.matches[value] ?? []).map((i) => state.events[i]).map((e) => ({
                    id: e.id, dateCreated: e.d, steps: [e.st.map(([status, error]) => ({ bundleDataId: target.stepId, status, ...(error ? { error } : {}) }))],
                }));
                job.results[target.bundleId][value] = classify(events, target.stepId);
            }
            state.done = true;
        }
        return doneNow;
    };

    const checkOne = async ({ job, target, scope, value }) => {
        const res = await client.call({
            verb: 'GET',
            path: '/bundle/events',
            query: {
                filter: {
                    dateCreated: { gte: `${job.period.dateFrom} 00:00:00`, lte: `${job.period.dateTo} 23:59:59` },
                    bundleId: target.bundleId,
                    searchText: { like: value },
                },
                expand: 'steps',
                page: 1,
                'per-page': PER_PAGE,
            },
            scope,
        });
        const prev = job.results[target.bundleId][value];
        if (!res.ok)
        {
            return { status: 'error', attempts: (prev?.attempts ?? 0) + 1, error: explain(res, { what: 'event run history' }).errors[0].slice(0, ERROR_TEXT) };
        }
        const events = Array.isArray(res.data) ? res.data : [];
        const total = res.pagination?.total ?? events.length;
        return { ...classify(events, target.stepId), ...(total > events.length ? { more: total } : {}) };
    };

    const pending = (job) => job.targets.filter((t) => t.mode !== 'scan').flatMap((target) => job.values
        .filter((value) => {
            const r = job.results[target.bundleId][value];
            return !r || (r.status === 'error' && r.attempts < MAX_ATTEMPTS);
        })
        .map((value) => ({ target, value })));

    const counts = (job, target) => {
        const out = {};
        for (const value of job.values)
        {
            const status = job.results[target.bundleId][value]?.status ?? 'pending';
            out[status] = (out[status] ?? 0) + 1;
        }
        return out;
    };

    /** What counts as "unconfirmed": with a step, everything except sent; without a step, not found and errors. */
    const unconfirmed = (job, target) => job.values.filter((value) => {
        const status = job.results[target.bundleId][value]?.status;
        return target.stepId !== undefined ? status !== 'sent' : status !== 'found';
    });

    const finish = (job) => {
        const dir = dirOf(job.jobId);
        const summary = job.targets.map((target) => {
            const bad = unconfirmed(job, target);
            const row = {
                bundleId: target.bundleId,
                ...(target.stepId !== undefined ? { stepId: target.stepId } : {}),
                counts: counts(job, target),
                unconfirmed: bad.length,
            };
            if (dir)
            {
                const unconfirmedFile = join(dir, `${target.bundleId}-unconfirmed.txt`);
                writeFileSync(unconfirmedFile, bad.length ? `${bad.join('\n')}\n` : '', 'utf8');
                const lines = ['value,status,eventId,date,events,error', ...job.values.map((value) => {
                    const r = job.results[target.bundleId][value] ?? {};
                    return [value, r.status, r.eventId, r.date, r.events, r.error].map(csvCell).join(',');
                })];
                const resultsFile = join(dir, `${target.bundleId}-results.csv`);
                writeFileSync(resultsFile, `﻿${lines.join('\n')}`, 'utf8');
                return { ...row, files: { unconfirmed: unconfirmedFile, results: resultsFile } };
            }
            return { ...row, unconfirmedValues: bad };
        });

        const errors = summary.reduce((sum, t) => sum + (t.counts.error ?? 0), 0);
        const gaps = job.targets.filter((t) => t.mode === 'scan').map((t) => {
            const state = job.scan[t.bundleId];
            return { bundleId: t.bundleId, pages: state.failedPages, runs: state.events.filter((e) => e.r === -1).length };
        }).filter((g) => g.pages || g.runs);
        const scanned = job.targets.some((t) => t.mode === 'scan');
        const searched = job.targets.some((t) => t.mode !== 'scan');
        return ok({
            jobId: job.jobId,
            done: true,
            period: job.period,
            ...(job.periodNote ? { periodNote: job.periodNote } : {}),
            checked: job.values.length,
            targets: summary.map((row, i) => ({
                ...row, mode: job.targets[i].mode, ...(job.targets[i].estimate ? { estimate: job.targets[i].estimate } : {}),
            })),
            statuses: LOOKUP_STATUS,
            ...(errors ? { warning: `${errors} checks failed because of the API even after ${MAX_ATTEMPTS} attempts: they are in unconfirmed with status error, this is not "not found"` } : {}),
            ...(gaps.length ? { scanGaps: gaps, scanWarning: 'part of the run history was not read because of the API (pages: list pages, runs: runs): not_found for these automations may be inaccurate' } : {}),
            note: [
                searched ? 'search: substring search: a value may match part of another one.' : null,
                scanned ? 'scan: exact match with a field value or a word in it, in the data of the source step (the trigger by default; another one: dataStepId).' : null,
                'Before drawing conclusions, check 2–3 values from unconfirmed via get_logs {bundleId, searchText, withSteps: true}.',
            ].filter(Boolean).join(' '),
        });
    };

    /** A portion of work: up to budgetMs, then either the result or a jobId to continue. */
    const run = async (job) => {
        const scopes = new Map();
        for (const target of job.targets)
        {
            const { scope, error } = await scopeOr({ bundleId: target.bundleId });
            if (error) return error;
            scopes.set(target.bundleId, scope);
        }

        if (!job.targets.every((t) => t.mode))
        {
            const failed = await plan(job, scopes);
            if (failed) return failed;
            save(job);
        }

        const started = clock();
        const deadline = started + budgetMs;
        let doneNow = await runScan(job, scopes, deadline);
        const searchStarted = clock();
        const scanDone = doneNow;

        // A pass over the unchecked ones; those that failed on the API go again while there is time and attempts left.
        for (let queue = pending(job); queue.length && clock() < deadline; queue = pending(job))
        {
            let next = 0;
            const worker = async () => {
                while (next < queue.length && clock() < deadline)
                {
                    const { target, value } = queue[next];
                    next += 1;
                    job.results[target.bundleId][value] = await checkOne({ job, target, scope: scopes.get(target.bundleId), value });
                    doneNow += 1;
                    if (doneNow % SAVE_EVERY === 0) save(job);
                }
            };
            await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
        }
        save(job);

        const scanStates = job.targets.filter((t) => t.mode === 'scan').map((t) => job.scan[t.bundleId]);
        const scanUnits = scanStates.reduce((sum, state) => sum + scanLeft(state), 0);
        const left = pending(job).length;
        if (!left && !scanUnits) return finish(job);

        const searchTargets = job.targets.filter((t) => t.mode !== 'scan').length;
        const total = job.values.length * searchTargets;
        const etaMin = Math.ceil(etaMs(job, { searchDone: doneNow - scanDone, searchMs: clock() - searchStarted }) / 60_000);
        return ok({
            jobId: job.jobId,
            done: false,
            modes: Object.fromEntries(job.targets.map((t) => [t.bundleId, { mode: t.mode, ...(t.estimate ? { estimate: t.estimate } : {}) }])),
            progress: {
                ...(searchTargets ? { search: { checked: total - left, total } } : {}),
                ...(scanStates.length ? {
                    scan: job.targets.filter((t) => t.mode === 'scan').map((t) => {
                        const state = job.scan[t.bundleId];
                        return { bundleId: t.bundleId, daysOrPagesLeft: state.pages.length, runsListed: state.events.length, runsRead: state.events.filter((e) => e.r !== 0).length };
                    }),
                } : {}),
                thisCall: doneNow,
            },
            eta: `≈${etaMin} min`,
            next: `call logs_report {kind: "lookup", jobId: "${job.jobId}"}: I will continue where I stopped. ` +
                'Do not start a new job on the same list and do not write your own script.',
        });
    };

    return async (args = {}) => {
        if (args.jobId)
        {
            const job = load(String(args.jobId));
            if (!job) return fail(`lookup: job ${args.jobId} does not exist (in remote mode jobs live until the server restarts)`);
            // The job is already finished: a repeated call rechecks what failed because of the API.
            if (!pending(job).length)
            {
                for (const byValue of Object.values(job.results))
                {
                    for (const r of Object.values(byValue)) if (r.status === 'error') r.attempts = 0;
                }
            }
            return run(job);
        }
        const { job, error } = create(args);
        if (error) return error;
        jobs.set(job.jobId, job);
        save(job);
        return run(job);
    };
};
