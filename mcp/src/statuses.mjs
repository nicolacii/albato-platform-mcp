/**
 * Human-readable statuses instead of the numeric codes the API returns for automations (status, launch mode,
 * source), steps (status, error handling) and data migrations (status, type).
 */

export const BUNDLE_STATUS = {
    0: 'stopped',
    1: 'running (polling)',
    2: 'running (waiting for incoming events)',
    3: 'setup incomplete',
    4: 'data migration',
    6: 'test mode',
};

/** Whether an automation is running, for "how many are running" summaries. */
export const RUNNING_STATUSES = new Set([1, 2, 4, 6]);

export const LAUNCH_MODE = { 0: 'regular', 1: 'data migration' };

export const BUNDLE_SOURCE = {
    0: 'manually',
    1: 'lite interface',
    3: 'via API (Solution)',
    4: 'trigger/action run via API',
    5: 'AI Copilot',
    6: 'MCP',
};

export const STEP_STATUS = { 0: 'ok', 1: 'starting', 2: 'stopping' };

/** Step type in an automation (Data.type): trigger or action. */
export const STEP_TYPE = { 1: 'trigger', 2: 'action' };

export const ERROR_HANDLING = {
    0: 'stop the automation with an error',
    1: 'ignore the error and continue',
    2: 'go to step',
};

export const HISTORIC_RUN_STATUS = { 0: 'waiting', 1: 'in progress', 2: 'finished', 3: 'cancelled', 4: 'paused' };
export const HISTORIC_RUN_TYPE = { 1: 'all data', 2: 'for a period' };

/** Run history filter (filter[status]). */
export const HISTORY_STATUS = {
    0: 'everything non-empty (data, errors, system)',
    1: 'with data',
    2: 'with errors',
    3: 'data or errors',
    4: 'system (start, stop, blocks)',
    5: 'successful (data without errors)',
};

/** What happened (event). */
export const EVENT_KIND = {
    1: 'automation started',
    2: 'automation stopped',
    3: 'blocked: cannot start',
    4: 'blocked: data limit',
    5: 'blocked: automation limit',
    6: 'automation run',
    7: 'switched to data migration mode',
    8: 'switched to regular mode',
    9: 'polling interval increased',
    10: 'polling interval decreased',
    11: 'stopped due to errors',
    12: 'data migration finished',
    13: 'data migration finished with errors',
    14: 'blocked: connection limit',
};

/** Event status is a bit mask. */
export const eventStatus = (mask) => {
    const m = Number(mask) || 0;
    if (!m) return 'empty';
    return [m & 1 ? 'data' : null, m & 2 ? 'error' : null, m & 4 ? 'data rejected' : null]
        .filter(Boolean).join(' + ');
};

export const label = (table, code) => {
    if (code === undefined || code === null) return null;
    return table[code] ?? `code ${code}`;
};

/** The whole reference: resource albato://docs/statuses. */
export const STATUS_REFERENCE = {
    bundle: { status: BUNDLE_STATUS, launchMode: LAUNCH_MODE, source: BUNDLE_SOURCE },
    step: { status: STEP_STATUS, type: STEP_TYPE, errorHandlingType: ERROR_HANDLING },
    historicRun: { status: HISTORIC_RUN_STATUS, type: HISTORIC_RUN_TYPE },
    events: { filterStatus: HISTORY_STATUS, event: EVENT_KIND, statusMask: { 1: 'data', 2: 'error', 4: 'data rejected' } },
};
