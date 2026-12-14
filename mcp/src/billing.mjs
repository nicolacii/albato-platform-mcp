/**
 * The workspace "Finance" section (billing), read-only. One tool, billing; the mode is kind:
 *
 *   overview:  active plan, paid until, limits reset, balance and debt, transactions
 *               (spent / limit / left), extensions (extra connections and packages bought), auto-payment.
 *               GET /user/profile?expand=transactions with WorkspaceId, like the Albato app.
 *   plans:     plans available to the workspace, and extensions: monthly price and price when paying yearly, limits,
 *               features. GET /billing/services (the workspace's currency and plan generation).
 *   invoices:  status, date, amount and contents (from the order), PDF link.
 *               GET /billing/bank-invoices + GET /billing/order/details/:orderId?expand=services.
 *   payments:  payment history with top-ups, scheduled payments, bank declines. GET /user/balance/history.
 *   payments_report: payments report for a period, by month and by kind, with failed charges.
 *   usage:     usage report showing how much each automation spent in the period (across all spaces), share,
 *               top, comparison with the previous period of the same length, anomalies (daily spikes, expensive runs,
 *               many errors, one-time data migration exports). /bundle/stats/runs.
 *   recommend: plan selection based on transaction usage by month (/bundle/stats/runs in all spaces),
 *               current period forecast, active automations and their apps → cost of each plan
 *               with overage, what blocks it and what is lost when switching.
 *
 * Billing lives in the workspace (WorkspaceId header) and requires the BILLING_ACCESS permission: in someone else's
 * workspace without the permission, the response is 403. No space needed, except for the statistics used by recommend.
 *
 * Buying, renewing, coupons and turning off auto-payment are deliberately not implemented here: it is the user's
 * money, so they do it themselves in the Albato app; responses give a link to the plans in the Albato app (tariffsUrl).
 *
 * How transactions are spent: each successful step whose triggerActionId is even
 * (actions and built-in tools, including Branching) costs 1 transaction; an array costs 1 per
 * every started 1000 elements. The trigger and failed steps cost nothing. Branching costs
 * 1 transaction per run, no matter how many branches it checks, and only one branch runs (checked on an automation with 9
 * branches: 3 runs = 6 transactions). Operations count all steps, including the trigger.
 * So for new automations (history is a couple of tests) usage is forecast from the structure: actions per run ×
 * runs per month as named by the user (expectedRuns), or with scenarios.
 */

import { periodLabel } from './projections.mjs';
import { tariffsUrl } from './links.mjs';

export { tariffsUrl };
import { RUNNING_STATUSES } from './statuses.mjs';

const ok = (data) => ({ ok: true, data });
const fail = (...errors) => ({ ok: false, errors });
const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });

export const KINDS = ['overview', 'plans', 'invoices', 'payments', 'payments_report', 'recommend', 'usage'];

/** Service type of a billing record. */
export const SERVICE_TYPE = { 1: 'plan', 2: 'extra connections', 3: 'extra transactions', 4: 'one-time service', 5: 'balance top-up' };

/** Invoice status. */
export const INVOICE_STATUS = { 1: 'new', 2: 'processed', 3: 'delivered', 4: 'paid', 5: 'rejected' };

/** What the plan counts as a "transaction". */
export const TRX_METRIC = {
    // bundle/stats/runs: trxCount counts successful action executions, the trigger does not count;
    // operationCount counts all steps, including the trigger.
    1: { name: 'transactions', note: 'successful executions of actions; the trigger does not count', stat: 'trxCount' },
    2: { name: 'operations', note: 'executions of all automation steps, including the trigger', stat: 'operationCount' },
};

/** Headroom above the needed volume at which a plan counts as "fits". */
export const HEADROOM = 0.1;
/**
 * A new automation (younger than NEW_DAYS) is judged by actual usage only if it has already spent this many transactions;
 * otherwise these are tests and first runs, and we ask the user for its volume.
 */
export const NEW_ENOUGH_TRX = 300;
/** An automation younger than this is "new": its rare runs say nothing yet. */
export const NEW_DAYS = 30;
/** Branching (built-in tool 1068): for an automation with it, the run cost is computed by branches. */
export const BRANCHING = 1068;
/** Scenarios of "runs per month per automation" for automations without history, if the user has not named the volume. */
export const SCENARIO_RUNS = [100, 500, 1000, 3000];
/** At most this many automations without history in the response. */
const MAX_PROFILES = 30;
/**
 * Large accounts. Statistics come as one row per automation × month, the backend returns 15 rows per page: up to 300 pages
 * (4500 rows). Active automations are read without steps, 50 per page: up to 100 pages. Steps are read only for those that need them:
 * automations without history (run cost) and, if the catalog forbids some apps, all active ones.
 */
const STATS_MAX_PAGES = 300;
const BUNDLES_MAX_PAGES = 100;
const MAX_STEPS_THIN = 300;
const MAX_STEPS_ALL = 1000;
const ID_CHUNK = 50;
/** Automations with Branching whose branches we read additionally (one request per automation). */
const MAX_BRANCHED = 50;

/** How many full months of statistics we take for plan selection. */
const USAGE_MONTHS = 6;
/** Invoices for which we read the order amount and contents additionally. */
const MAX_INVOICE_DETAILS = 30;
const PAYMENTS_MAX_PAGES = 20;

/** Plan features: Plan key → label; numeric: 'more' means more is better, 'less' means less is better. */
const FEATURES = [
    ['canUseFilter', 'filters'],
    ['canUseWebhookTriggers', 'webhook triggers'],
    ['isHistoricalAllowed', 'data migration'],
    ['canUseBuilder', 'own apps (Builder)'],
    ['canUseRouter', 'Branching'],
    ['canAutoRerunErrors', 'auto-rerun of errors'],
    ['canUseCustomApiRequest', 'custom API request'],
    ['canDownloadLogs', 'log export'],
    ['canUsePremiumService', 'premium apps'],
    ['isTeamsEnabled', 'team'],
    ['dedicatedManager', 'dedicated manager'],
    ['agreementSign', 'contract and SLA'],
    ['liveChatSupport', 'support chat'],
    ['canUseAlbatoAi', 'Albato AI'],
];
const NUMERIC = [
    ['logStorageDays', 'log retention, days', 'more'],
    ['bundleFrequencyLimit', 'minimum polling interval, min', 'less'],
    ['countBundleSteps', 'steps per automation', 'more'],
    ['teamSizeLimit', 'team size', 'more'],
];

const n = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round2 = (v) => Math.round(v * 100) / 100;
/** 0 in plan limits means "unlimited". */
const limitText = (v) => (n(v) === 0 ? 'unlimited' : n(v) === -1 ? 'none' : n(v));
const unlimited = (v) => n(v) === 0 || n(v) === null;

const day = (d) => d.toISOString().slice(0, 10);
const addMonths = (date, k) => {
    const d = new Date(date);
    d.setUTCMonth(d.getUTCMonth() + k);
    return d;
};

/** API date "Y-m-d H:i:s" or "d.m.Y" → "YYYY-MM". */
export const monthOf = (value) => {
    const s = String(value ?? '');
    let m = /^(\d{4})-(\d{2})/.exec(s);
    if (m) return `${m[1]}-${m[2]}`;
    m = /^\d{2}\.(\d{2})\.(\d{4})/.exec(s);
    return m ? `${m[2]}-${m[1]}` : null;
};

/* ───────────────────────── projections ───────────────────────── */

/** The workspace plan from /workspaces/:id?expand=transactions. */
export const overviewOf = (w) => {
    const p = w?.plan ?? {};
    const metric = TRX_METRIC[n(p.trx)] ?? TRX_METRIC[1];
    const limit = n(p.transactionsLimit);
    const planLimit = n(p.planTransactionsLimit);
    const used = n(p.transactions);

    return {
        workspace: { id: w?.id, title: w?.title ?? null, currency: w?.currency ?? null },
        plan: {
            id: p.id ?? null,
            name: p.name ?? null,
            ...(p.isTrial ? { trial: true, trialDays: p.trialPeriodDays ?? null } : {}),
            ...(p.isFinishedTrial ? { trialFinished: true } : {}),
            ...(p.isFree ? { free: true } : {}),
            ...(p.isInfinite ? { infinite: true } : {}),
            paidUntil: p.datePaidPeriodEnd ?? null,
            limitsResetOn: p.dateCurrentEnd ?? null,
            monthlyPrice: n(p.trxPacketPrice) ?? n(p.price),
        },
        balance: n(w?.balance),
        ...(n(w?.debt) ? { debt: n(w.debt) } : {}),
        usage: {
            metric: metric.name,
            used,
            limit,
            available: n(p.availableTransactions),
            ...(limit && used !== null ? { usedPercent: Math.round((used / limit) * 1000) / 10 } : {}),
            ...(n(p.operations) !== null && metric.stat !== 'operationCount' ? { operations: n(p.operations) } : {}),
            ...(p.trxLimitSoon ? { warning: 'the limit will run out soon' } : {}),
            ...(p.trxLimited ? { warning: 'the limit is used up: automations are stopped until the reset or an extra purchase' } : {}),
        },
        extensions: {
            planTransactions: planLimit,
            boughtTransactions: limit !== null && planLimit !== null && limit > planLimit ? limit - planLimit : 0,
            planCredentials: limitText(p.planCredentials),
            extraCredentials: n(p.extraCredentials) ?? 0,
            overage: n(p.trxPacketOverheadPrice)
                ? { pricePerTransaction: n(p.trxPacketOverheadPrice), autoBuy: n(p.trxAutoExpandCount) ?? null }
                : 'none: automations stop at the limit',
        },
        autoPayment: w?.autoPayment?.bankCard
            ? { on: true, card: [w.autoPayment.bankCard.type, w.autoPayment.bankCard.number].filter(Boolean).join(' '), bank: w.autoPayment.bankCard.issuerName ?? null }
            : { on: Boolean(w?.enableAutoPayment) },
    };
};

/** Monthly price when paying for k months (with the discount, if the backend gives one). */
const perMonth = (months, k) => {
    const m = (months ?? []).find((x) => n(x.months) === k);
    return m && n(m.discountedAmount) !== null ? round2(n(m.discountedAmount) / k) : null;
};

/**
 * Plan variants: without packages there is one; with packages (trxPackets), one variant per package:
 * price = plan price + package price, limit = package count, overage is the package's own.
 */
export const planTiers = (s) => {
    const ratio = n(s.yearlyDiscountRatio) ?? 0;
    const yearly = (monthly) => (ratio > 0 ? Math.ceil(monthly * (1 - ratio)) : null);
    const base = {
        planId: s.id,
        name: s.title ?? s.name ?? `plan ${s.id}`,
        trx: n(s.trx) ?? 1,
        bundles: n(s.bundlesLimit ?? s.countBundles),
        credentials: n(s.credentialsLimit ?? s.countCredentials),
        forbiddenPartnerIds: (s.forbiddenPartnerIds ?? []).map(Number),
        isInfinite: Boolean(s.isInfinite),
        raw: s,
    };

    const packets = Array.isArray(s.trxPackets) ? s.trxPackets.filter((p) => !p?.hide) : [];
    if (!packets.length)
    {
        const monthly = n(s.monthlyPrice) ?? n(s.price) ?? 0;
        // The yearly discount comes from months (12), otherwise from yearlyDiscountRatio, as the Albato app shows it.
        const year = perMonth(s.months, 12);
        return [{
            ...base,
            limit: n(s.transactionsLimit ?? s.monthlyTrx),
            monthly,
            annualPerMonth: year !== null && year < monthly ? year : yearly(monthly),
            overheadPrice: n(s.trxOverheadPrice ?? s.extraTransactionPrice) ?? 0,
            autoExpand: n(s.trxAutoExpandCount) ?? 500,
        }];
    }

    return packets.map((p) => {
        const monthly = (n(s.price) ?? 0) + (n(p.price) ?? 0);
        return {
            ...base,
            tier: n(p.count),
            limit: n(p.count),
            monthly,
            annualPerMonth: yearly(monthly),
            overheadPrice: n(p.overheadPrice) ?? n(s.trxOverheadPrice) ?? 0,
            autoExpand: n(p.autoExpandCount) ?? n(s.trxAutoExpandCount) ?? 500,
        };
    });
};

const featuresOf = (s) => ({
    yes: FEATURES.filter(([k]) => s[k] === true).map(([, t]) => t),
    no: FEATURES.filter(([k]) => s[k] === false).map(([, t]) => t),
    ...Object.fromEntries(NUMERIC.filter(([k]) => n(s[k]) !== null).map(([k]) => [k, n(s[k])])),
});

/** Catalog /billing/services → plans and extensions. */
export const catalogOf = (services) => {
    const list = Array.isArray(services) ? services : [];
    const plans = list.filter((s) => n(s.type) === 1);
    const extras = list.filter((s) => n(s.type) !== 1);

    return {
        currency: list[0]?.currency ?? null,
        plans: plans.map((s) => ({
            id: s.id,
            name: s.title ?? s.name ?? `plan ${s.id}`,
            counts: (TRX_METRIC[n(s.trx)] ?? TRX_METRIC[1]).name,
            tiers: planTiers(s).map((t) => ({
                ...(t.tier !== undefined ? { packet: t.tier } : {}),
                limit: t.limit,
                monthly: t.monthly,
                ...(t.annualPerMonth !== null ? { annualPerMonth: t.annualPerMonth } : {}),
                overage: t.overheadPrice ? `${t.overheadPrice} per unit, bought in blocks of ${t.autoExpand}` : 'none',
            })),
            ...(Array.isArray(s.months) && s.months.length > 1
                ? { terms: s.months.map((m) => ({ months: m.months, amount: m.amount, discounted: m.discountedAmount })) }
                : {}),
            bundles: limitText(s.bundlesLimit ?? s.countBundles),
            credentials: limitText(s.credentialsLimit ?? s.countCredentials),
            ...(n(s.trialPeriodDays) ? { trialDays: n(s.trialPeriodDays) } : {}),
            ...(s.isInfinite ? { infinite: true } : {}),
            features: featuresOf(s),
        })),
        extensions: extras.map((s) => ({
            id: s.id,
            kind: SERVICE_TYPE[n(s.type)] ?? `type ${s.type}`,
            ...(Array.isArray(s.counts) ? { counts: s.counts.map((c) => c.count) } : {}),
        })),
    };
};

/** Invoice + order details. */
export const invoiceOf = (inv, order, titles = new Map()) => {
    const raw = order?.services ?? null;
    const items = raw && typeof raw === 'object'
        ? Object.entries(raw).flatMap(([key, v]) => (Array.isArray(v) ? v.map((x) => [key, x]) : [[key, v]]))
            .filter(([, v]) => v && typeof v === 'object')
        : [];
    const services = items.map(([key, v]) => ({
        title: v.title ?? titles.get(Number(v.serviceId ?? key)) ?? `service ${v.serviceId ?? key}`,
        ...(n(v.months) ? { months: n(v.months) } : {}),
        ...(n(v.amountToBuy ?? v.count) ? { count: n(v.amountToBuy ?? v.count) } : {}),
        amount: n(v.discountedAmount) ?? n(v.amount),
    }));
    const amount = services.reduce((acc, s) => acc + (s.amount ?? 0), 0);

    return {
        id: inv.id,
        status: INVOICE_STATUS[n(inv.status)] ?? `status ${inv.status}`,
        date: inv.dateCreated,
        ...(inv.invoiceNumberIn1c ? { number: inv.invoiceNumberIn1c } : {}),
        ...(order ? { amount: round2(amount), services } : {}),
        ...(inv.orderId ? { orderId: inv.orderId } : {}),
        ...(inv.filePath ? { pdf: inv.filePath } : {}),
    };
};

/** A payment history row. */
export const paymentOf = (p) => ({
    id: p.id,
    date: p.dateCreated,
    description: p.description ?? null,
    amount: n(p.amount),
    ...(p.orderId ? { orderId: p.orderId } : {}),
    ...(p.invoiceId ? { invoiceId: p.invoiceId } : {}),
});

/** "Charge failed": a row from the payment queue with a decline (type −1). */
const isFailed = (p) => /fail|declin/i.test(String(p.description ?? ''));

/** Payments report: totals, by month, by kind, failed charges. */
export const paymentsReport = (rows) => {
    const list = rows.map(paymentOf);
    const ok = list.filter((p) => !isFailed(p));
    const failed = list.filter(isFailed);
    const sum = (xs) => round2(xs.reduce((a, p) => a + (p.amount ?? 0), 0));

    const months = new Map();
    for (const p of list)
    {
        const k = monthOf(p.date) ?? '?';
        if (!months.has(k)) months.set(k, { month: k, topUps: 0, charges: 0, failed: 0 });
        const m = months.get(k);
        if (isFailed(p)) m.failed += 1;
        else if ((p.amount ?? 0) >= 0) m.topUps = round2(m.topUps + p.amount);
        else m.charges = round2(m.charges - p.amount);
    }

    const kinds = new Map();
    for (const p of ok)
    {
        const k = p.description ?? '—';
        if (!kinds.has(k)) kinds.set(k, { description: k, count: 0, amount: 0 });
        const x = kinds.get(k);
        x.count += 1;
        x.amount = round2(x.amount + (p.amount ?? 0));
    }

    const charges = ok.filter((p) => (p.amount ?? 0) < 0);
    return {
        total: {
            topUps: sum(ok.filter((p) => (p.amount ?? 0) > 0)),
            charges: round2(-sum(charges)),
            operations: list.length,
            failedPayments: failed.length,
        },
        byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
        byKind: [...kinds.values()].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
        ...(failed.length ? { failed: failed.map(({ date, description, amount }) => ({ date, description, amount })) } : {}),
        ...(charges.length ? { lastCharge: { date: charges[0].date, description: charges[0].description, amount: charges[0].amount } } : {}),
    };
};

/* ───────────────────────── plan selection ───────────────────────── */

/**
 * Usage by month from /bundle/stats/runs rows (groupBy month): { 'YYYY-MM': {trxCount, operationCount} }.
 */
export const monthlyUsage = (rows, offset = 0) => {
    const out = new Map();
    for (const r of rows)
    {
        const k = (periodLabel(r.timestamp, offset, 'month') ?? '').slice(0, 7);
        if (!k) continue;
        if (!out.has(k)) out.set(k, { month: k, trxCount: 0, operationCount: 0 });
        const m = out.get(k);
        m.trxCount += Number(r.trxCount) || 0;
        m.operationCount += Number(r.operationCount) || 0;
    }
    return [...out.values()].sort((a, b) => a.month.localeCompare(b.month));
};

/** Forecast of the current limits period: spent / days elapsed × period length. */
export const projectPeriod = ({ used, limit, periodEnd, now }) => {
    if (used === null || !periodEnd) return null;
    const end = new Date(`${periodEnd}T00:00:00Z`);
    const start = addMonths(end, -1);
    const total = Math.max(1, Math.round((end - start) / 86_400_000));
    const elapsed = Math.min(total, Math.max(1, Math.ceil((now - start) / 86_400_000)));
    const projected = Math.round((used / elapsed) * total);
    const perDay = used / elapsed;
    const runsOutOn = limit && perDay > 0 && projected > limit
        ? day(new Date(start.getTime() + Math.ceil(limit / perDay) * 86_400_000))
        : null;

    return {
        periodStart: day(start), periodEnd, daysElapsed: elapsed, daysInPeriod: total,
        used, projected, ...(runsOutOn ? { limitRunsOutAbout: runsOutOn } : {}),
    };
};

/** Monthly cost on a plan variant at usage need. */
export const costOf = (tier, need) => {
    if (tier.limit === null || tier.limit === 0 || need <= tier.limit) return { total: tier.monthly, extra: 0, overageCost: 0, stops: false };
    const extra = need - tier.limit;
    if (!tier.overheadPrice) return { total: tier.monthly, extra, overageCost: null, stops: true };
    const chunk = Math.max(1, tier.autoExpand || 1);
    const bought = Math.ceil(extra / chunk) * chunk;
    const overageCost = round2(bought * tier.overheadPrice);
    return { total: round2(tier.monthly + overageCost), extra, overageCost, stops: false };
};

/**
 * Comparison of plan variants: need is the volume we size for (in plan units),
 * activeBundles and usedPartnerIds are what already runs in the account, current is the catalog entry of the current plan.
 */
export const compareTiers = ({ tiers, needFor, activeBundles, usedPartnerIds, current, partnerTitle = (id) => `app ${id}` }) => {
    const options = tiers.filter((t) => !t.raw.isFinishedTrial && !(n(t.raw.trialPeriodDays) && !t.monthly)).map((t) => {
        const need = needFor(t.trx);
        const cost = costOf(t, need);
        const blockers = [];
        if (!unlimited(t.bundles) && activeBundles !== null && activeBundles > t.bundles)
        {
            blockers.push(`${activeBundles} active automations, but the plan allows ${t.bundles}`);
        }
        const forbidden = usedPartnerIds.filter((id) => t.forbiddenPartnerIds.includes(id));
        if (forbidden.length) blockers.push(`apps already used in automations are not available: ${forbidden.map(partnerTitle).join(', ')}`);
        if (cost.stops) blockers.push(`limit ${t.limit} is less than the needed ${need}, and the plan has no extra purchase, so automations will stop`);

        const loses = current
            ? [
                ...FEATURES.filter(([k]) => current[k] === true && t.raw[k] === false).map(([, x]) => x),
                ...NUMERIC.filter(([k, , dir]) => n(current[k]) !== null && n(t.raw[k]) !== null
                    && (dir === 'more' ? (n(t.raw[k]) < n(current[k]) && n(t.raw[k]) !== 0) || (n(current[k]) === 0 && n(t.raw[k]) > 0)
                        : n(t.raw[k]) > n(current[k])))
                    .map(([k, x]) => `${x}: ${n(current[k]) === 0 ? 'unlimited' : n(current[k])} → ${n(t.raw[k])}`),
            ]
            : [];

        return {
            planId: t.planId,
            name: t.name,
            ...(t.tier !== undefined ? { packet: t.tier } : {}),
            limit: t.limit === 0 ? 'unlimited' : t.limit,
            need,
            headroom: t.limit ? `${Math.round(((t.limit - need) / t.limit) * 100)}%` : null,
            monthly: t.monthly,
            ...(t.annualPerMonth !== null ? { annualPerMonth: t.annualPerMonth } : {}),
            ...(t.annualPerMonth !== null && cost.overageCost ? { annualTotalPerMonth: round2(t.annualPerMonth + cost.overageCost) } : {}),
            ...(cost.extra && !cost.stops ? { overage: { extra: cost.extra, cost: cost.overageCost } } : {}),
            totalMonthly: cost.stops ? null : cost.total,
            fits: !blockers.length && (t.limit === 0 || t.limit === null || need * (1 + HEADROOM) <= t.limit),
            ...(blockers.length ? { blockers } : {}),
            ...(loses.length ? { loses } : {}),
        };
    });

    return options.sort((a, b) => (a.totalMonthly ?? Infinity) - (b.totalMonthly ?? Infinity));
};

/** Choice: the cheapest without blockers; at equal price, the one with more headroom. */
export const pickBest = (options) => {
    const usable = options.filter((o) => !o.blockers && o.totalMonthly !== null);
    if (!usable.length) return null;
    const fitting = usable.filter((o) => o.fits);
    const cheapestFit = fitting[0] ?? null;
    const cheapest = usable[0];
    // With overage it is cheaper than with headroom: show both, pick the one with headroom if the difference is < 10%.
    if (cheapestFit && cheapest !== cheapestFit && cheapest.totalMonthly < cheapestFit.totalMonthly * 0.9)
    {
        return { best: cheapest, alternative: cheapestFit, reason: 'with overage it is noticeably cheaper than a plan with headroom' };
    }
    return { best: cheapestFit ?? cheapest, alternative: cheapestFit && cheapest !== cheapestFit ? cheapest : null, reason: cheapestFit ? 'the cheapest one that fits the usage with headroom' : 'none has headroom, so the cheapest including overage' };
};

/* ───────────────────────── usage report ───────────────────────── */

/** Anomaly thresholds are chosen so that noise from small automations does not get into the report. */
export const ANOMALY = {
    /** Spike: a day SPIKE_RATIO times higher than the automation's typical day (median of active days) and at least SPIKE_MIN. */
    SPIKE_RATIO: 4,
    SPIKE_MIN: 50,
    /** How many active days are needed to have something to compare with. */
    SPIKE_DAYS: 5,
    /** Expensive run: transactions per run exceed actions EXPENSIVE_RATIO times, at usage from EXPENSIVE_MIN. */
    EXPENSIVE_RATIO: 1.5,
    EXPENSIVE_MIN: 100,
    /** Many errors: from ERRORS_MIN step errors and at least ERRORS_RATIO of successful actions. */
    ERRORS_MIN: 20,
    ERRORS_RATIO: 0.3,
};
const LIST_MAX = 10;

const median = (xs) => {
    if (!xs.length) return 0;
    const a = [...xs].sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const change = (now_, before) => (before ? Math.round(((now_ - before) / before) * 1000) / 10 : null);

/** Statistics rows → by automation: totals, a daily series (without data migration exports) and data migration separately. */
export const byBundle = (rows, { offset = 0, groupBy = 'day' } = {}) => {
    const out = new Map();
    for (const r of rows)
    {
        const key = String(r.bundleId);
        if (!out.has(key))
        {
            out.set(key, {
                bundleId: Number(r.bundleId) || r.bundleId, title: r.bundleTitle ?? null, spaceId: r.spaceId ?? null,
                transactions: 0, operations: 0, errors: 0, historicTransactions: 0, series: new Map(),
            });
        }
        const b = out.get(key);
        const trx = Number(r.trxCount) || 0;
        const ops = Number(r.operationCount) || 0;
        b.errors += Number(r.errorsCount) || 0;
        if (Number(r.isHistoric))
        {
            b.historicTransactions += trx;
            continue;
        }
        b.transactions += trx;
        b.operations += ops;
        const label = periodLabel(r.timestamp, offset, groupBy) ?? '?';
        b.series.set(label, (b.series.get(label) ?? 0) + trx);
    }
    // Trigger executions = operations − transactions: all trigger executions, including empty polls.
    // Real runs with data are as many or fewer; the statistics do not have them, and the automation's run history
    // must not be touched: a request with filter[bundleId] overwrites the automation's run history filter in the interface.
    for (const b of out.values()) b.triggerExecutions = Math.max(0, b.operations - b.transactions);
    return out;
};

/**
 * Usage report. cur and prev are Maps from byBundle; actions is a Map bundleId → actions per run (for
 * "expensive runs", not available for all); limit is the plan limit for the period (for the share).
 */
export const usageReport = ({ cur, prev = new Map(), actions = new Map(), top = 10, limit = null, groupBy = 'day' }) => {
    const list = [...cur.values()];
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const total = {
        transactions: sum(list, (b) => b.transactions),
        operations: sum(list, (b) => b.operations),
        triggerExecutions: sum(list, (b) => b.triggerExecutions),
        errors: sum(list, (b) => b.errors),
        historicTransactions: sum(list, (b) => b.historicTransactions),
        bundles: list.filter((b) => b.transactions || b.operations || b.historicTransactions).length,
    };
    const prevTotal = sum([...prev.values()], (b) => b.transactions);
    const prevOf = (b) => prev.get(String(b.bundleId))?.transactions ?? 0;

    const row = (b) => ({
        bundleId: b.bundleId,
        title: b.title,
        ...(b.spaceId !== null ? { spaceId: b.spaceId } : {}),
        transactions: b.transactions,
        share: pct(b.transactions, total.transactions),
        operations: b.operations,
        triggerExecutions: b.triggerExecutions,
        ...(b.errors ? { errors: b.errors } : {}),
        ...(b.historicTransactions ? { historicTransactions: b.historicTransactions } : {}),
        previous: prevOf(b),
        ...(prevOf(b) ? { changePercent: change(b.transactions, prevOf(b)) } : {}),
    });

    const ranked = list.filter((b) => b.transactions > 0).sort((a, b) => b.transactions - a.transactions);
    const deltas = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => {
        const c = cur.get(k);
        const p = prev.get(k);
        return {
            bundleId: (c ?? p).bundleId, title: (c ?? p).title,
            transactions: c?.transactions ?? 0, previous: p?.transactions ?? 0,
            delta: (c?.transactions ?? 0) - (p?.transactions ?? 0),
        };
    });

    // Spikes: a day much higher than this automation's typical day.
    const spikes = list.flatMap((b) => {
        const days = [...b.series.entries()].filter(([, v]) => v > 0);
        if (days.length < ANOMALY.SPIKE_DAYS) return [];
        const typical = median(days.map(([, v]) => v));
        return days
            .filter(([, v]) => v >= ANOMALY.SPIKE_MIN && v >= typical * ANOMALY.SPIKE_RATIO)
            .map(([date, v]) => ({ bundleId: b.bundleId, title: b.title, [groupBy === 'day' ? 'date' : 'period']: date, transactions: v, typical: Math.round(typical), times: Math.round((v / Math.max(1, typical)) * 10) / 10 }));
    }).sort((a, b) => (b.transactions - b.typical) - (a.transactions - a.typical)).slice(0, LIST_MAX);

    // Expensive runs: more transactions per trigger execution than actions on the run path: arrays
    // (1 transaction per 1000 elements). Executions are no fewer than real runs, so this is a lower
    // bound of the run cost: if an automation got here, it definitely spends more than its actions.
    const expensive = list.flatMap((b) => {
        const a = actions.get(String(b.bundleId));
        if (!a || !b.triggerExecutions || b.transactions < ANOMALY.EXPENSIVE_MIN) return [];
        const perRun = b.transactions / b.triggerExecutions;
        return perRun > a * ANOMALY.EXPENSIVE_RATIO
            ? [{ bundleId: b.bundleId, title: b.title, transactionsPerRunAtLeast: Math.round(perRun * 100) / 100, actionsPerRun: a, transactions: b.transactions, why: 'a run spends more transactions than actions: steps receive arrays (rows, products), which cost 1 transaction per every 1000 elements' }]
            : [];
    }).sort((a, b) => b.transactions - a.transactions).slice(0, LIST_MAX);

    // Many errors: steps fail often relative to successful actions; no transactions are spent on them, but data is lost.
    const errorsHeavy = list.filter((b) => b.errors >= ANOMALY.ERRORS_MIN && b.errors >= b.transactions * ANOMALY.ERRORS_RATIO)
        .map((b) => ({
            bundleId: b.bundleId, title: b.title, errors: b.errors, transactions: b.transactions,
            why: 'steps fail often; see logs_report {kind: "errors", bundleId}',
        }))
        .sort((a, b) => b.errors - a.errors).slice(0, LIST_MAX);

    const historic = list.filter((b) => b.historicTransactions > 0)
        .map((b) => ({ bundleId: b.bundleId, title: b.title, transactions: b.historicTransactions }))
        .sort((a, b) => b.transactions - a.transactions).slice(0, LIST_MAX);

    return {
        total: {
            ...total,
            ...(limit ? { shareOfPlanLimit: pct(total.transactions + total.historicTransactions, limit) } : {}),
            previous: prevTotal,
            ...(prevTotal ? { changePercent: change(total.transactions, prevTotal) } : {}),
        },
        top: ranked.slice(0, top).map(row),
        ...(ranked.length > top ? { rest: { bundles: ranked.length - top, transactions: sum(ranked.slice(top), (b) => b.transactions) } } : {}),
        movers: {
            grew: deltas.filter((d) => d.delta > 0 && d.previous > 0).sort((a, b) => b.delta - a.delta).slice(0, 5),
            dropped: deltas.filter((d) => d.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 5),
            started: deltas.filter((d) => d.previous === 0 && d.transactions > 0).sort((a, b) => b.transactions - a.transactions).slice(0, 5),
        },
        anomalies: {
            spikes,
            expensiveRuns: expensive,
            manyErrors: errorsHeavy,
            historicExports: historic,
        },
    };
};

/* ───────────────────────── structural forecast ───────────────────────── */

/** A step spends a transaction on success: even triggerActionId (an action or a built-in tool, Branching too); the trigger does not. */
export const isBilledStep = (st) => {
    const id = n(st?.triggerActionId);
    return id !== null ? id % 2 === 0 : n(st?.type) === 2;
};

export const hasBranching = (steps) => (steps ?? []).some((st) => n(st?.triggerActionId) === BRANCHING);

/**
 * Cost of one successful automation run: actions (transactions) and steps (operations, including the trigger).
 * Without branches, all active steps. With branches (steps have branchId, from /bundle/data), along the run path:
 * the branch's steps + the most expensive of its child branches (only one runs), recursively. This is an upper estimate.
 */
export const runCost = (steps) => {
    const list = (steps ?? []).filter((st) => st?.isActive !== false && st?.isActive !== 0 && n(st?.isActive) !== 0);
    const flat = { actions: list.filter(isBilledStep).length, steps: list.length };
    if (!list.some((st) => st?.branchId !== undefined && st?.branchId !== null)) return flat;

    const byBranch = new Map();
    const branchOfStep = new Map();
    for (const st of list)
    {
        const b = String(st.branchId);
        if (!byBranch.has(b)) byBranch.set(b, []);
        byBranch.get(b).push(st);
        branchOfStep.set(String(st.id), b);
    }
    // A branch is a child of the branch of the step it starts from (parentDataId is the Branching step).
    const parentOf = new Map();
    for (const [b, xs] of byBranch)
    {
        const from = xs.find((st) => st.parentDataId)?.parentDataId;
        const parent = from !== undefined ? branchOfStep.get(String(from)) : undefined;
        if (parent !== undefined && parent !== b) parentOf.set(b, parent);
    }
    const main = [...byBranch.entries()].find(([, xs]) => xs.some((st) => !isBilledStep(st)))?.[0]
        ?? [...byBranch.keys()].find((b) => !parentOf.has(b));
    if (main === undefined) return flat;
    // Branches without a found parent are attached to the main one: this way the estimate is not understated.
    for (const b of byBranch.keys()) if (b !== main && !parentOf.has(b)) parentOf.set(b, main);

    const cost = (b, seen = new Set()) => {
        if (seen.has(b)) return { actions: 0, steps: 0 };
        seen.add(b);
        const xs = byBranch.get(b) ?? [];
        const kids = [...parentOf.entries()].filter(([, p]) => p === b).map(([k]) => cost(k, seen));
        return {
            actions: xs.filter(isBilledStep).length + Math.max(0, ...kids.map((k) => k.actions)),
            steps: xs.length + Math.max(0, ...kids.map((k) => k.steps)),
        };
    };
    return { ...cost(main), branched: true };
};

/**
 * Automation profiles: run cost from the structure and observed usage, for the previous month or the current one
 * scaled to a full month (whichever is greater; for one created this month, by days since its creation).
 * Data migration exports are one-time and do not count toward the working volume.
 *
 * Real data comes first, and we judge by transactions, not by trigger executions (those include empty
 * polls). An automation "with history" (we take its actual usage, no guessing) if it is running and either:
 * older than NEW_DAYS days and spent transactions in the previous month (rare but real), or has already spent
 * at least NEW_ENOUGH_TRX. "Without history" means a new one with a couple of runs, an old one with no usage in the previous month (started
 * recently), or one not started yet (planned): only these are computed from the structure.
 */
export const bundleProfiles = ({ bundles, statRows, offset = 0, today, planned = new Set() }) => {
    const thisMonth = day(today).slice(0, 7);
    const lastMonth = day(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1))).slice(0, 7);
    const daysInMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();

    const by = new Map();
    for (const r of statRows)
    {
        if (Number(r.isHistoric)) continue;
        const month = (periodLabel(r.timestamp, offset, 'month') ?? '').slice(0, 7);
        if (month !== thisMonth && month !== lastMonth) continue;
        const key = String(r.bundleId);
        if (!by.has(key)) by.set(key, { [thisMonth]: { trx: 0, ops: 0 }, [lastMonth]: { trx: 0, ops: 0 } });
        const m = by.get(key)[month];
        m.trx += Number(r.trxCount) || 0;
        m.ops += Number(r.operationCount) || 0;
    }

    return bundles.map((b) => {
        const cost = runCost(b.steps);
        const s = by.get(String(b.id));
        const created = b.dateCreated ? new Date(`${String(b.dateCreated).slice(0, 10)}T00:00:00Z`) : null;
        const ageDays = created ? Math.floor((today - created) / 86_400_000) + 1 : Infinity;
        // Current month scaled to a full month: by the days the automation existed in it.
        const monthScale = daysInMonth / Math.max(1, Math.min(today.getUTCDate(), ageDays));
        const pick = (f) => (s ? Math.max(f(s[lastMonth]), Math.round(f(s[thisMonth]) * monthScale)) : 0);
        const seen = s ? s[lastMonth].trx + s[thisMonth].trx : 0;
        const spentLastMonth = s ? s[lastMonth].trx > 0 : false;
        const isPlanned = planned.has(String(b.id));
        return {
            bundleId: b.id,
            title: b.title ?? null,
            ...cost,
            transactionsSeen: seen,
            trxPerMonth: pick((m) => m.trx),
            opsPerMonth: pick((m) => m.ops),
            thin: isPlanned || !((ageDays >= NEW_DAYS && spentLastMonth) || seen >= NEW_ENOUGH_TRX),
            ...(isPlanned ? { planned: true } : {}),
        };
    });
};

/**
 * Structural forecast. Automations with history use their observed volume; those without history use runs × run
 * cost, if the user has named the runs (expectedRuns: a number for each, or {bundleId: number}).
 */
export const structuralForecast = ({ profiles, expectedRuns = null }) => {
    const known = profiles.filter((p) => !p.thin);
    const unknown = profiles.filter((p) => p.thin);
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const base = { trx: sum(known, (p) => p.trxPerMonth), ops: sum(known, (p) => p.opsPerMonth) };
    const perRun = { trx: sum(unknown, (p) => p.actions), ops: sum(unknown, (p) => p.steps) };

    const runsOf = (p) => (typeof expectedRuns === 'number'
        ? expectedRuns
        : expectedRuns && typeof expectedRuns === 'object' ? n(expectedRuns[p.bundleId] ?? expectedRuns[String(p.bundleId)]) : null);
    const given = expectedRuns !== null && expectedRuns !== undefined;
    const missing = given ? unknown.filter((p) => runsOf(p) === null).map((p) => p.bundleId) : [];
    const expected = given
        ? {
            trx: base.trx + sum(unknown, (p) => (runsOf(p) ?? 0) * p.actions),
            ops: base.ops + sum(unknown, (p) => (runsOf(p) ?? 0) * p.steps),
        }
        : null;

    return {
        known: { bundles: known.length, ...base },
        unknown,
        perRun,
        expected,
        missing,
        at: (runs) => ({ trx: base.trx + runs * perRun.trx, ops: base.ops + runs * perRun.ops }),
    };
};

/* ───────────────────────── tool ───────────────────────── */

export const createBillingTools = ({ client, explain, appTitle = () => null, warm = async () => {}, baseUrl = client?.baseUrl, now = () => new Date() }) => {
    /** Billing workspace: explicit → the only one → own (native). */
    const workspaceOf = async (workspaceId) => {
        const tree = await client.tree();
        if (!tree.ok) return { error: fail(`could not read workspaces: ${(tree.errors ?? []).join('; ')}`) };
        const list = tree.workspaces;
        if (workspaceId !== undefined && workspaceId !== null)
        {
            const hit = list.find((w) => w.id === Number(workspaceId));
            return hit ? { ws: hit } : { error: fail(`workspace ${workspaceId} is not among the available ones: ${list.map((w) => `${w.id} "${w.title}"`).join(', ')}`) };
        }
        const ws = list.length === 1 ? list[0] : list.find((w) => w.id === tree.native) ?? list[0];
        if (!ws) return { error: fail('the account has no workspaces') };
        return {
            ws,
            ...(list.length > 1 ? { note: `took own workspace ${ws.id} "${ws.title}"; others: ${list.filter((w) => w !== ws).map((w) => `${w.id} "${w.title}"`).join(', ')}; pass workspaceId` } : {}),
        };
    };

    const scope = (ws) => ({ workspaceId: ws.id });
    const link = { tariffsUrl: tariffsUrl(baseUrl), linkNote: 'the user changes the plan, pays and buys extensions themselves in the Albato app via this link' };
    const what = (x) => `${x} (the "Finance" section: requires billing permissions in the workspace)`;

    // Like the Albato app: the profile with expand=transactions in the workspace context. /workspaces/:id?expand=transactions
    // returns 500 on production, and the client sends /user/profile without context, so we set the header explicitly.
    const workspaceData = (ws) => client.call({
        verb: 'GET', path: '/user/profile', query: { expand: 'transactions' }, headers: { WorkspaceId: ws.id },
    });
    const services = (ws) => client.call({ verb: 'GET', path: '/billing/services', scope: scope(ws) });

    /**
     * Payment history. The backend does not accept a date filter (Unknown filter attribute "dateCreated"),
     * so the period is cut here: the list comes from newest to oldest, we page through all of it.
     */
    const paymentRows = async (ws, { dateFrom, dateTo, page, perPage, all }) => {
        const headers = { WorkspaceId: ws.id };
        if (!all && !dateFrom && !dateTo)
        {
            return client.call({ verb: 'GET', path: '/user/balance/history', query: { page, 'per-page': perPage }, headers });
        }

        const res = await client.callAll({ verb: 'GET', path: '/user/balance/history', headers, maxPages: PAYMENTS_MAX_PAGES });
        if (!res.ok) return res;
        const inPeriod = (p) => {
            const d = String(p.dateCreated ?? '').slice(0, 10);
            return (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo);
        };
        const rows = (res.data ?? []).filter(inPeriod);
        if (all) return { ...res, data: rows };

        const start = (page - 1) * perPage;
        return {
            ...res,
            data: rows.slice(start, start + perPage),
            pagination: { page, perPage, pageCount: Math.max(1, Math.ceil(rows.length / perPage)), total: rows.length },
        };
    };

    /** Automation steps in batches of ID_CHUNK in their spaces: Map bundleId → steps. */
    const stepsOf = async (rows) => {
        const bySpace = new Map();
        for (const b of rows)
        {
            const key = String(b.space?.spaceId);
            if (!bySpace.has(key)) bySpace.set(key, { scope: b.space, ids: [] });
            bySpace.get(key).ids.push(Number(b.id));
        }
        const calls = [...bySpace.values()].flatMap(({ scope: sc, ids }) => Array.from(
            { length: Math.ceil(ids.length / ID_CHUNK) },
            (_, i) => client.call({
                verb: 'GET', path: '/bundle',
                query: { expand: 'steps', filter: { id: { in: ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK) } }, 'per-page': ID_CHUNK },
                scope: sc,
            }),
        ));
        const out = new Map();
        for (const res of await Promise.all(calls))
        {
            for (const b of res.ok ? res.data ?? [] : []) out.set(String(b.id), b.steps ?? []);
        }

        // With Branching, steps with branches from /bundle/data (branchId, parentDataId): run cost along one branch.
        const spaceOf = new Map(rows.map((b) => [String(b.id), b.space]));
        const branched = [...out.entries()].filter(([, st]) => hasBranching(st)).slice(0, MAX_BRANCHED);
        await Promise.all(branched.map(async ([id]) => {
            const res = await client.callAll({
                verb: 'GET', path: '/bundle/data', query: { filter: { bundleId: Number(id) } }, scope: spaceOf.get(id), perPage: 50, maxPages: 4,
            });
            if (res.ok && Array.isArray(res.data) && res.data.length) out.set(id, res.data);
        }));
        return out;
    };

    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    const badDate = (dateFrom, dateTo) => [['dateFrom', dateFrom], ['dateTo', dateTo]]
        .find(([, v]) => v !== undefined && !DATE.test(String(v)));

    const kinds = {
        async overview(ws)
        {
            const res = await workspaceData(ws);
            if (!res.ok) return explain(res, { what: what('plan and balance') });
            return ok({ ...overviewOf(res.data), ...link });
        },

        async plans(ws)
        {
            const res = await services(ws);
            if (!res.ok) return explain(res, { what: what('plans') });
            const cat = catalogOf(res.data);
            return ok({ ...cat, ...link, note: 'annualPerMonth: monthly price when paying yearly; features.no: what the plan lacks; a limit of 0 means unlimited' });
        },

        async invoices(ws, { status, page = 1, perPage = 20 })
        {
            const res = await client.call({
                verb: 'GET', path: '/billing/bank-invoices',
                query: { ...(status !== undefined ? { filter: { status } } : {}), sort: '-id', page, 'per-page': Math.min(50, Math.max(1, perPage)) },
                scope: scope(ws),
            });
            if (!res.ok) return explain(res, { what: what('invoices') });

            const list = Array.isArray(res.data) ? res.data : [];
            const cat = await services(ws);
            const titles = new Map((cat.ok && Array.isArray(cat.data) ? cat.data : []).map((s) => [Number(s.id), s.title ?? s.name ?? SERVICE_TYPE[n(s.type)]]));
            const withOrder = list.slice(0, MAX_INVOICE_DETAILS);
            const orders = await Promise.all(withOrder.map((inv) => (inv.orderId
                ? client.call({ verb: 'GET', path: '/billing/order/details/:id', params: { id: inv.orderId }, query: { expand: 'services' }, scope: scope(ws) })
                : null)));

            return ok({
                page: res.pagination?.page ?? page,
                pageCount: res.pagination?.pageCount ?? null,
                total: res.pagination?.total ?? list.length,
                invoices: list.map((inv, i) => invoiceOf(inv, orders[i]?.ok ? orders[i].data : null, titles)),
                statuses: INVOICE_STATUS,
                ...link,
            });
        },

        async payments(ws, { dateFrom, dateTo, page = 1, perPage = 20 })
        {
            const res = await paymentRows(ws, { dateFrom, dateTo, page, perPage: Math.min(50, Math.max(1, perPage)) });
            if (!res.ok) return explain(res, { what: what('payment history') });
            return ok({
                page: res.pagination?.page ?? page,
                pageCount: res.pagination?.pageCount ?? null,
                total: res.pagination?.total ?? null,
                payments: (res.data ?? []).map(paymentOf),
                note: 'minus: a charge from the balance (scheduled payment, overage); plus: a top-up; "Charge failed": declined by the bank, no money was charged',
            });
        },

        async payments_report(ws, { dateFrom, dateTo })
        {
            const from = dateFrom ?? day(addMonths(now(), -12));
            const to = dateTo ?? day(now());
            const [res, info] = await Promise.all([paymentRows(ws, { dateFrom: from, dateTo: to, all: true }), workspaceData(ws)]);
            if (!res.ok) return explain(res, { what: what('payment history') });
            const o = info.ok ? overviewOf(info.data) : null;

            return ok({
                period: { dateFrom: from, dateTo: to },
                currency: o?.workspace.currency ?? null,
                ...paymentsReport(res.data ?? []),
                ...(o ? { now: { plan: o.plan.name, paidUntil: o.plan.paidUntil, balance: o.balance, ...(o.debt ? { debt: o.debt } : {}), autoPayment: o.autoPayment } } : {}),
                ...(res.truncated ? { truncated: `read ${PAYMENTS_MAX_PAGES} pages; narrow the period` } : {}),
            });
        },

        async recommend(ws, { months = USAGE_MONTHS, expectedRuns = null, bundleIds = [] })
        {
            const k = Math.min(12, Math.max(1, Number(months) || USAGE_MONTHS));
            const today = now();
            const firstMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - k, 1));

            const spaces = (await client.spaces()).filter((s) => s.workspaceId === ws.id);
            const wanted = (Array.isArray(bundleIds) ? bundleIds : [bundleIds]).map(Number).filter(Number.isFinite).slice(0, 50);
            const [info, cat, stats, bundles, planned] = await Promise.all([
                workspaceData(ws),
                services(ws),
                Promise.all(spaces.map(async (s) => ({
                    s,
                    res: await client.callAll({
                        verb: 'GET', path: '/bundle/stats/runs',
                        query: { dateFrom: day(firstMonth), dateTo: day(today), groupBy: 'month' },
                        scope: s, perPage: 15, maxPages: STATS_MAX_PAGES,
                    }),
                }))),
                // Active ones are read without steps: id, creation date, status. Steps are read below, only for those that need them.
                Promise.all(spaces.map(async (s) => ({
                    s,
                    res: await client.callAll({
                        verb: 'GET', path: '/bundle',
                        query: { filter: { dateDeleted: { NULL: '' }, status: { in: [...RUNNING_STATUSES] } } },
                        scope: s, perPage: 50, maxPages: BUNDLES_MAX_PAGES,
                    }),
                }))),
                // Automations the user is going to start (built, but still stopped).
                wanted.length
                    ? Promise.all(spaces.map(async (s) => client.call({
                        verb: 'GET', path: '/bundle',
                        query: { expand: 'steps', filter: { dateDeleted: { NULL: '' }, id: { in: wanted } }, 'per-page': 50 },
                        scope: s,
                    })))
                    : [],
            ]);
            if (!info.ok) return explain(info, { what: what('plan') });
            if (!cat.ok) return explain(cat, { what: what('plans') });

            const o = overviewOf(info.data);
            const offset = await client.timezoneOffset(ws.id);
            const statRows = stats.flatMap(({ res }) => (res.ok ? res.data ?? [] : []));
            const usage = monthlyUsage(statRows, offset);
            const thisMonth = day(today).slice(0, 7);
            const full = usage.filter((m) => m.month < thisMonth);

            const activeRows = bundles.flatMap(({ s, res }) => (res.ok ? (res.data ?? []).map((b) => ({ ...b, space: s })) : []));
            const bundlesOk = bundles.every(({ res }) => res.ok);
            const activeBundles = bundlesOk
                ? bundles.reduce((acc, { res }) => acc + (res.pagination?.total ?? (res.data ?? []).length), 0)
                : null;
            const services0 = Array.isArray(cat.data) ? cat.data : [];
            const anyForbidden = services0.some((x) => n(x.type) === 1 && Array.isArray(x.forbiddenPartnerIds) && x.forbiddenPartnerIds.length);

            // Who needs steps: automations without history, for the run cost; all active ones, if the plans forbid something.
            const draft = bundleProfiles({ bundles: activeRows, statRows, offset, today });
            const thinIds = new Set(draft.filter((p) => p.thin).map((p) => String(p.bundleId)));
            const needSteps = activeRows.filter((b) => anyForbidden || thinIds.has(String(b.id)));
            const cap = anyForbidden ? MAX_STEPS_ALL : MAX_STEPS_THIN;
            const stepsMap = await stepsOf(needSteps.slice(0, cap));
            const withSteps = activeRows.map((b) => (stepsMap.has(String(b.id)) ? { ...b, steps: stepsMap.get(String(b.id)) } : b));
            const usedPartnerIds = [...new Set(withSteps.flatMap((b) => (b.steps ?? []).map((st) => Number(st.partnerId))).filter((id) => id > 1))];
            const bundlesTruncated = bundles.some(({ res }) => res.truncated) || (anyForbidden && needSteps.length > cap);
            const thinTruncated = !anyForbidden && needSteps.length > cap ? needSteps.length - cap : 0;

            const currentMetric = TRX_METRIC[n(info.data?.plan?.trx)] ?? TRX_METRIC[1];
            const projection = projectPeriod({ used: o.usage.used, limit: o.usage.limit, periodEnd: o.plan.limitsResetOn, now: today });

            /** Volume from history: the peak of full months and the current period forecast. */
            const historyNeed = (trx) => {
                const metric = TRX_METRIC[trx] ?? TRX_METRIC[1];
                const peak = Math.max(0, ...full.map((m) => m[metric.stat]));
                const projected = metric === currentMetric && projection ? projection.projected : 0;
                return Math.max(peak, projected);
            };

            // Structural forecast: active automations and those named by the user (bundleIds).
            const plannedRows = planned.flatMap((res) => (res.ok ? res.data ?? [] : []))
                .filter((b) => !activeRows.some((a) => String(a.id) === String(b.id)));
            const profiles = bundleProfiles({
                bundles: [...withSteps, ...plannedRows], statRows, offset, today,
                planned: new Set(plannedRows.filter((b) => !RUNNING_STATUSES.has(Number(b.status))).map((b) => String(b.id))),
            });
            const forecast = structuralForecast({ profiles, expectedRuns });
            const unitOf = (trx) => ((TRX_METRIC[trx] ?? TRX_METRIC[1]).stat === 'trxCount' ? 'trx' : 'ops');

            /** Needed volume in plan units: history and, if the user named the volume, the structural forecast. */
            const needFor = (trx) => Math.max(historyNeed(trx), forecast.expected ? forecast.expected[unitOf(trx)] : 0);

            const services_ = services0;
            const currentRaw = services_.find((s) => String(s.id) === String(o.plan.id)) ?? info.data?.plan ?? null;
            const tiers = services_.filter((s) => n(s.type) === 1).flatMap(planTiers);
            if (tiers.some((t) => t.forbiddenPartnerIds.some((id) => usedPartnerIds.includes(id)))) await warm(usedPartnerIds).catch(() => null);
            const options = compareTiers({
                tiers, needFor, activeBundles, usedPartnerIds, current: currentRaw,
                partnerTitle: (id) => appTitle(id) ?? `app ${id}`,
            });
            const choice = pickBest(options);

            // Automations without history and no volume named get scenarios: which plan at N runs per month per automation.
            const scenarios = forecast.unknown.length && !forecast.expected
                ? SCENARIO_RUNS.map((runs) => {
                    const at = forecast.at(runs);
                    const need = (trx) => Math.max(historyNeed(trx), at[unitOf(trx)]);
                    const best = pickBest(compareTiers({ tiers, needFor: need, activeBundles, usedPartnerIds, current: currentRaw }))?.best ?? null;
                    return {
                        runsPerBundle: runs,
                        need: need(n(currentRaw?.trx) ?? 1),
                        plan: best ? `${best.name}${best.packet !== undefined ? ` (${best.packet})` : ''}` : 'none fits; a custom plan is needed',
                        ...(best ? { totalMonthly: best.totalMonthly, ...(best.annualPerMonth !== undefined ? { annualPerMonth: best.annualTotalPerMonth ?? best.annualPerMonth } : {}) } : {}),
                    };
                })
                : null;
            const basis = forecast.expected ? 'history + structural forecast with the volume from the user'
                : scenarios && !forecast.known.bundles ? 'not enough data: no working history; see forecast.scenarios and ask for the volume'
                    : 'run history';

            const currentCost = (() => {
                const own = options.filter((x) => String(x.planId) === String(o.plan.id));
                const byLimit = own.find((x) => x.limit === o.extensions.planTransactions) ?? own[0];
                return byLimit?.totalMonthly ?? o.plan.monthlyPrice;
            })();

            const avg = (key) => (full.length ? Math.round(full.reduce((a, m) => a + m[key], 0) / full.length) : null);
            const failedStats = stats.filter(({ res }) => !res.ok).map(({ s, res }) => ({ spaceId: s.spaceId, error: explain(res).errors[0] }));

            return ok({
                workspace: o.workspace,
                current: {
                    plan: o.plan.name,
                    planId: o.plan.id,
                    counts: currentMetric.name,
                    limit: o.usage.limit,
                    monthlyCost: currentCost,
                    paidUntil: o.plan.paidUntil,
                    ...(projection ? { period: projection } : {}),
                },
                usage: {
                    months: usage.map((m) => ({ month: m.month, transactions: m.trxCount, operations: m.operationCount, ...(m.month === thisMonth ? { partial: true } : {}) })),
                    average: { transactions: avg('trxCount'), operations: avg('operationCount') },
                    peak: { transactions: Math.max(0, ...full.map((m) => m.trxCount)), operations: Math.max(0, ...full.map((m) => m.operationCount)) },
                    activeBundles,
                    // Steps of all active automations are read only if the plans forbid something; otherwise the count would be incomplete.
                    ...(anyForbidden ? { appsInUse: usedPartnerIds.length } : {}),
                    sizing: `the sizing volume is the peak full month or the current period forecast, whichever is greater; "fits" means with ${HEADROOM * 100}% headroom`,
                },
                basis,
                forecast: {
                    rule: 'a transaction is a successful action step (an action or a built-in tool, Branching too, at 1 per run), the trigger does not count; ' +
                        'only one of the branches runs, so the most expensive one goes into the run cost; an array costs 1 per every 1000 elements',
                    priority: 'the recommendation is based on actual usage; automations with working history are taken as is; from the structure ' +
                        'only new and not yet started ones are computed, and they enter the recommendation only when the user has named the volume (expectedRuns); ' +
                        'scenarios are "what if" and do not change the recommendation',
                    withHistory: forecast.known,
                    ...(forecast.unknown.length
                        ? {
                            withoutHistory: forecast.unknown.slice(0, MAX_PROFILES).map((p) => ({
                                bundleId: p.bundleId, title: p.title, transactionsPerRun: p.actions, operationsPerRun: p.steps,
                                ...(p.planned ? { notRunningYet: true } : {}),
                                ...(p.transactionsSeen ? { transactionsSeen: p.transactionsSeen } : {}),
                            })),
                            ...(forecast.unknown.length > MAX_PROFILES ? { withoutHistoryMore: forecast.unknown.length - MAX_PROFILES } : {}),
                            perRunAll: { transactions: forecast.perRun.trx, operations: forecast.perRun.ops },
                        }
                        : {}),
                    ...(forecast.expected ? { expected: { transactions: forecast.expected.trx, operations: forecast.expected.ops } } : {}),
                    ...(forecast.missing.length ? { missingRuns: forecast.missing } : {}),
                    ...(scenarios ? {
                        scenarios,
                        ask: 'For automations without history (withoutHistory) the volume is not visible: ask the user how many times a month each one fires ' +
                            '(leads, deals, rows, messages), and call recommend with expectedRuns: one number for all or {bundleId: runs}. ' +
                            'Automations that are built but not started yet go into bundleIds.',
                    } : {}),
                },
                recommendation: choice
                    ? {
                        plan: choice.best.name,
                        planId: choice.best.planId,
                        ...(choice.best.packet !== undefined ? { packet: choice.best.packet } : {}),
                        totalMonthly: choice.best.totalMonthly,
                        ...(choice.best.annualPerMonth !== undefined
                            ? { annualPerMonth: choice.best.annualTotalPerMonth ?? choice.best.annualPerMonth } : {}),
                        why: choice.reason,
                        ...(currentCost !== null && choice.best.totalMonthly !== null
                            ? { vsCurrentPerMonth: round2(choice.best.totalMonthly - currentCost) } : {}),
                        same: String(choice.best.planId) === String(o.plan.id),
                        ...(choice.best.loses ? { loses: choice.best.loses } : {}),
                        ...(choice.alternative ? { alternative: { plan: choice.alternative.name, ...(choice.alternative.packet !== undefined ? { packet: choice.alternative.packet } : {}), totalMonthly: choice.alternative.totalMonthly } } : {}),
                    }
                    : { none: 'no plan in the catalog fits without blockers; a custom plan is needed (account manager)' },
                options,
                currency: o.workspace.currency,
                ...link,
                caveats: [
                    'The structural forecast is an upper estimate: all actions succeed, Branching takes the most expensive branch, filters are not accounted for (they reduce usage); arrays (rows, products) cost 1 transaction per 1000 elements.',
                    'loses lists what the current plan has and will be lost; ask whether the user uses it before recommending a switch.',
                    ...(services_.some((s) => String(s.id) === String(o.plan.id)) ? [] : [
                        `The current plan "${o.plan.name}" is not in the public catalog (custom, test or archived), so the price comparison with it is approximate.`,
                    ]),
                    'Catalog prices exclude coupons and individual discounts; for yearly payment see annualPerMonth.',
                    ...(full.length < 2 ? ['Fewer than two full months of statistics, so the forecast is rough.'] : []),
                    ...(failedStats.length ? [`Statistics could not be read in spaces: ${failedStats.map((f) => `${f.spaceId} (${f.error})`).join('; ')} , so usage is understated.`] : []),
                    ...(stats.some(({ res }) => res.truncated) ? ['Statistics were cut by the page limit, so usage may be understated.'] : []),
                    ...(bundlesTruncated ? ['Apps were collected not from all active automations (there are many), so plan app restrictions were checked partially.'] : []),
                    ...(thinTruncated ? [`Steps were not read for all automations without history (${thinTruncated} more), so their run cost is not computed.`] : []),
                    ...(activeBundles === null ? ['Could not count active automations, so the automation limit was not checked.'] : []),
                ],
            });
        },

        async usage(ws, { dateFrom, dateTo, top = 10 })
        {
            const today = now();
            const to = dateTo ?? day(today);
            const from = dateFrom ?? day(new Date(new Date(`${to}T00:00:00Z`).getTime() - 29 * 86_400_000));
            if (from > to) return fail(`dateFrom ${from} is later than dateTo ${to}`);
            const length = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86_400_000) + 1;
            const prevTo = day(new Date(new Date(`${from}T00:00:00Z`).getTime() - 86_400_000));
            const prevFrom = day(new Date(new Date(`${from}T00:00:00Z`).getTime() - length * 86_400_000));
            // Spikes are searched by day; for a long period, by week, otherwise there are too many rows.
            const groupBy = length <= 92 ? 'day' : 'week';
            const n_ = Math.min(50, Math.max(1, Number(top) || 10));

            const spaces = (await client.spaces()).filter((x) => x.workspaceId === ws.id);
            const statsIn = (dFrom, dTo, g) => Promise.all(spaces.map(async (sp) => ({
                sp,
                res: await client.callAll({
                    verb: 'GET', path: '/bundle/stats/runs',
                    query: { dateFrom: dFrom, dateTo: dTo, groupBy: g },
                    scope: sp, perPage: 15, maxPages: STATS_MAX_PAGES,
                }),
            })));
            // For the previous period, only totals per automation: monthly grouping gives the fewest rows.
            const [cur, prev, info] = await Promise.all([statsIn(from, to, groupBy), statsIn(prevFrom, prevTo, 'month'), workspaceData(ws)]);
            if (cur.every(({ res }) => !res.ok)) return explain(cur[0].res, { what: 'run statistics' });

            const offset = await client.timezoneOffset(ws.id);
            const rowsOf = (parts) => parts.flatMap(({ sp, res }) => (res.ok ? (res.data ?? []).map((r) => ({ ...r, spaceId: spaces.length > 1 ? sp.spaceId : null })) : []));
            const curMap = byBundle(rowsOf(cur), { offset, groupBy });
            const prevMap = byBundle(rowsOf(prev), { offset, groupBy: 'month' });

            // Actions per run, for "expensive runs": steps only for automations with noticeable usage.
            const candidates = [...curMap.values()].filter((b) => b.transactions >= ANOMALY.EXPENSIVE_MIN && b.triggerExecutions)
                .sort((a, b) => b.transactions - a.transactions).slice(0, 100)
                .map((b) => ({ id: b.bundleId, space: spaces.find((x) => x.spaceId === b.spaceId) ?? spaces[0] }));
            const steps = await stepsOf(candidates);
            const actions = new Map([...steps.entries()].map(([id, st]) => [id, runCost(st).actions]).filter(([, a]) => a > 0));

            const o = info.ok ? overviewOf(info.data) : null;
            const failed = [...cur, ...prev].filter(({ res }) => !res.ok);
            return ok({
                period: { dateFrom: from, dateTo: to, days: length, groupBy },
                previousPeriod: { dateFrom: prevFrom, dateTo: prevTo },
                ...(o ? { plan: { name: o.plan.name, counts: o.usage.metric, limit: o.usage.limit, limitsResetOn: o.plan.limitsResetOn } } : {}),
                ...usageReport({ cur: curMap, prev: prevMap, actions, top: n_, limit: o?.usage.limit ?? null, groupBy }),
                notes: [
                    'transactions: successful actions (Branching counts 1 per run, the trigger does not count); operations: all steps; ' +
                        'triggerExecutions: trigger executions, including empty polls (runs with data are as many or fewer).',
                    'Data migration exports (historicTransactions) are one-time, not included in the top and the comparison, but they spend the limit.',
                    ...(o && o.usage.metric !== 'transactions' ? [`The plan counts ${o.usage.metric}: operations matter more for the limit.`] : []),
                    ...(failed.length ? [`Statistics could not be read in spaces: ${[...new Set(failed.map(({ sp }) => sp.spaceId))].join(', ')} , so usage is understated.`] : []),
                    ...([...cur, ...prev].some(({ res }) => res.truncated) ? ['Statistics were cut by the page limit; narrow the period.'] : []),
                ],
                ...link,
            });
        },
    };

    const definitions = [
        {
            name: 'billing',
            description:
                'The workspace "Finance" section, read-only. kind: "overview": plan, paid until, limits reset, ' +
                'balance, transactions (spent/limit/left), extensions, auto-payment; "plans": available plans and ' +
                'extensions: monthly price and price when paying yearly, limits, features; "invoices": invoices (status, ' +
                'amount, contents, PDF); "payments": payment history; "payments_report": payments report for a period (by month, ' +
                'by kind, bank declines; 12 months by default); "recommend": plan selection by transaction usage over ' +
                'the last `months` months, the period forecast, active automations and apps; for automations without history (new, tests only), it goes by ' +
                'structure: actions per run × expectedRuns; "usage": usage report for a period (30 days by default, all spaces): ' +
                'how much each automation spent, share, top, growth and decline vs the previous period, anomalies (daily spikes, expensive ' +
                'runs with arrays, many errors, data migration exports). Does not buy or pay; it gives a link to the plans in the Albato app (tariffsUrl).',
            inputSchema: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: KINDS },
                    workspaceId: num('Workspace (list_workspaces); defaults to own'),
                    dateFrom: str('payments, payments_report, usage: YYYY-MM-DD'),
                    dateTo: str('payments, payments_report, usage: YYYY-MM-DD'),
                    top: num('usage: how many automations in the top (10 by default, up to 50)'),
                    status: num('invoices: 1 new, 2 processed, 3 delivered, 4 paid, 5 rejected'),
                    months: num('recommend: how many full months of statistics to take (1–12, 6 by default)'),
                    expectedRuns: {
                        description: 'recommend: runs per month for automations without history, as the user says; one number for each or {"<bundleId>": runs}',
                        anyOf: [{ type: 'number' }, { type: 'object', additionalProperties: { type: 'number' } }],
                    },
                    bundleIds: { type: 'array', items: { type: 'number' }, description: 'recommend: also these automations (built but not started), included in the forecast' },
                    page: num('invoices, payments: page, starting from 1'),
                    perPage: num('invoices, payments: up to 50, 20 by default'),
                },
                required: ['kind'],
            },
        },
    ];

    const handlers = {
        async billing({ kind, workspaceId, ...args } = {})
        {
            if (!kinds[kind]) return fail(`kind: ${KINDS.join(', ')}`);
            const bad = badDate(args.dateFrom, args.dateTo);
            if (bad) return fail(`${bad[0]}: expected format YYYY-MM-DD, got "${bad[1]}"`);

            const { ws, note, error } = await workspaceOf(workspaceId);
            if (error) return error;

            const res = await kinds[kind](ws, args);
            return res.ok && note ? ok({ ...res.data, workspaceNote: note }) : res;
        },
    };

    return { definitions, handlers };
};
