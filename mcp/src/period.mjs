/**
 * Run history period. Automation history is kept for a limited time (the server cuts at 2 months;
 * depending on the plan it can be less). An earlier dateFrom is clamped, and
 * we say so, so that the model doesn't conclude the automation wasn't working then.
 */

export const HISTORY_DAYS = 60;
const DEFAULT_DAYS = 7;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (d) => d.toISOString().slice(0, 10);

export const clampPeriod = ({ dateFrom, dateTo, now = new Date() } = {}) => {
    for (const [name, value] of [['dateFrom', dateFrom], ['dateTo', dateTo]])
    {
        if (value !== undefined && !DATE.test(String(value))) return { ok: false, errors: [`${name}: expected format YYYY-MM-DD, got "${value}"`] };
    }

    const today = day(now);
    const limit = day(new Date(now.getTime() - HISTORY_DAYS * 86_400_000));
    const to = dateTo && dateTo < today ? dateTo : today;
    let from = dateFrom ?? day(new Date(now.getTime() - DEFAULT_DAYS * 86_400_000));
    let note = null;

    if (from < limit)
    {
        note = `run history is kept for no more than ${HISTORY_DAYS} days: the period start was moved from ${from} to ${limit}, ` +
            'there is no earlier data (this doesn\'t mean the automation wasn\'t working then)';
        from = limit;
    }
    if (from > to) return { ok: false, errors: [`dateFrom ${from} is later than dateTo ${to}`] };

    return { ok: true, dateFrom: from, dateTo: to, note };
};
