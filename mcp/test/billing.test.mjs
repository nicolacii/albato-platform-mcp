/**
 * The "Finance" section: current plan, plans, invoices, payment history, report, plan selection.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { costOf, monthOf, paymentsReport, planTiers, projectPeriod } from '../src/billing.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

const respond = (data, headers = {}) => new Response(JSON.stringify({ success: true, data }), {
    status: 200, headers: { 'x-pagination-page-count': '1', 'x-pagination-total-count': String(Array.isArray(data) ? data.length : 1), ...headers },
});

const FEATURES = { canUseFilter: true, canUseWebhookTriggers: true, canUseRouter: true, logStorageDays: 30, bundleFrequencyLimit: 5 };

const SERVICES = [
    { id: 101, type: 1, currency: 'USD', title: 'Basic', price: 2200, monthlyPrice: 2200, yearlyDiscountRatio: 0.2, transactionsLimit: 1530, monthlyTrx: 1530, trx: 1, bundlesLimit: 10, trxOverheadPrice: 0, forbiddenPartnerIds: [500], months: [{ months: 1, amount: 2200, discountedAmount: 2200 }, { months: 12, amount: 26400, discountedAmount: 26400 }], ...FEATURES, canUseRouter: false },
    { id: 102, type: 1, currency: 'USD', title: 'Standard', price: 6250, monthlyPrice: 6250, yearlyDiscountRatio: 0.2, transactionsLimit: 5000, monthlyTrx: 5000, trx: 1, bundlesLimit: 0, trxOverheadPrice: 1.5, trxAutoExpandCount: 500, forbiddenPartnerIds: [], ...FEATURES, logStorageDays: 60 },
    { id: 103, type: 1, currency: 'USD', title: 'Premium', price: 14900, monthlyPrice: 14900, yearlyDiscountRatio: 0.2, transactionsLimit: 20000, monthlyTrx: 20000, trx: 1, bundlesLimit: 0, trxOverheadPrice: 1, forbiddenPartnerIds: [], ...FEATURES, logStorageDays: 60 },
    { id: 3, type: 3, currency: 'USD', trx: 1, counts: [{ count: 1000 }, { count: 5000 }] },
];

const WORKSPACE = {
    id: 7, title: 'W', currency: 'USD', balance: 0, debt: 0,
    plan: {
        id: 102, name: 'Standard', trx: 1, transactions: 3000, transactionsLimit: 5000, planTransactionsLimit: 5000, availableTransactions: 2000,
        operations: 9000, extraCredentials: 2, planCredentials: 0, trxPacketPrice: 6250, trxPacketOverheadPrice: 1.5,
        dateCurrentEnd: '2026-12-19', datePaidPeriodEnd: '2027-08-19', ...FEATURES, logStorageDays: 60,
    },
    autoPayment: { bankCard: { number: '**** 4242', type: 'Visa', issuerName: 'Bank' } }, enableAutoPayment: true,
};

// Start of the month k months ago — statistics relative to today.
const ago = (k) => {
    const d = new Date();
    return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - k, 1) / 1000);
};
const STATS = [
    { timestamp: ago(3), bundleId: 10, trxCount: 1100, operationCount: 3000 },
    { timestamp: ago(2), bundleId: 10, trxCount: 1200, operationCount: 3000 },
    { timestamp: ago(1), bundleId: 10, trxCount: 1000, operationCount: 3000 },
    { timestamp: ago(1), bundleId: 11, trxCount: 300, operationCount: 900 },
    { timestamp: ago(0), bundleId: 10, trxCount: 200, operationCount: 600 },
];

const PAYMENTS = [
    { id: 5, amount: -6250, description: 'Scheduled payment', dateCreated: '2026-11-19 10:00:00' },
    { id: 4, amount: 6250, description: 'Payment via YooKassa', dateCreated: '2026-11-19 09:59:00' },
    { id: 3, amount: 2200, description: 'Charge failed, declined by the bank', dateCreated: '2026-10-18 10:00:00' },
    { id: 2, amount: -2200, description: 'Scheduled payment', dateCreated: '2026-10-19 10:00:00' },
    { id: 1, amount: 2200, description: 'Payment via YooKassa', dateCreated: '2026-10-19 09:00:00', orderId: 77 },
];

const setup = ({ workspace = WORKSPACE, stats = STATS } = {}) => {
    const seen = [];
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [] }] }],
        partners: { 500: 'Albato AI' },
        extra: ({ path, u }) => {
            seen.push({ path, query: Object.fromEntries(u.searchParams) });
            if (path === '/user/profile' && u.searchParams.get('expand') === 'transactions') return respond({ userId: 1, ...workspace });
            if (path === '/billing/services') return respond(SERVICES);
            if (path === '/billing/bank-invoices') return respond([{ id: 430, status: 4, orderId: 77, filePath: 'https://s3/inv430.pdf', dateCreated: '2026-03-01 12:02:00' }, { id: 429, status: 5, dateCreated: '2026-03-01 11:39:00' }]);
            if (path === '/billing/order/details/77') return respond({ id: 77, status: 1, services: { 102: { title: 'Standard', months: 12, amount: 75000, discountedAmount: 60000 } } });
            if (path === '/user/balance/history') return respond(PAYMENTS);
            if (path === '/bundle/stats/runs') return respond(stats);
            if (path === '/bundle') return respond([{ id: 10, status: 1, steps: [{ partnerId: 500 }, { partnerId: 1 }] }, { id: 11, status: 2, steps: [{ partnerId: 23 }] }]);
            return null;
        },
    });
    const { handlers } = createTools({ client: api.client, state: null });
    return { handlers, seen, api };
};

test('overview: plan, paid until, limits reset, transactions, extensions, auto-payment', async () => {
    const { handlers, api } = setup();
    const res = await handlers.billing({ kind: 'overview' });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const d = res.data;
    assert.equal(d.plan.name, 'Standard');
    assert.equal(d.plan.paidUntil, '2027-08-19');
    assert.equal(d.plan.limitsResetOn, '2026-12-19');
    assert.deepEqual([d.usage.used, d.usage.limit, d.usage.available, d.usage.usedPercent], [3000, 5000, 2000, 60]);
    assert.equal(d.extensions.extraCredentials, 2);
    assert.equal(d.autoPayment.on, true);
    // Billing is per workspace, with expand=transactions.
    const call = api.seen.find((s) => s.path === '/user/profile' && s.query.expand);
    assert.equal(call.ws, '7');
    assert.equal(call.query.expand, 'transactions');
});

test('plans: plans with the yearly price, limits and what they lack; extensions separately', async () => {
    const { handlers } = setup();
    const { data } = await handlers.billing({ kind: 'plans' });
    assert.equal(data.plans.length, 3);
    const base = data.plans[0];
    assert.equal(base.tiers[0].monthly, 2200);
    assert.equal(base.tiers[0].annualPerMonth, 1760); // −20%, as in the Albato app
    assert.ok(base.features.no.includes('Branching'));
    assert.equal(data.plans[1].bundles, 'unlimited');
    assert.equal(data.extensions[0].kind, 'extra transactions');
});

test('invoices: status in words, amount and contents from the order, PDF', async () => {
    const { handlers } = setup();
    const { data } = await handlers.billing({ kind: 'invoices' });
    assert.equal(data.invoices[0].status, 'paid');
    assert.equal(data.invoices[0].amount, 60000);
    assert.equal(data.invoices[0].services[0].months, 12);
    assert.equal(data.invoices[0].pdf, 'https://s3/inv430.pdf');
    assert.equal(data.invoices[1].status, 'rejected');
    assert.equal(data.invoices[1].amount, undefined);
});

test('payments and payments_report: period filter, totals by month and kind, bank declines', async () => {
    const { handlers, seen } = setup();
    const list = await handlers.billing({ kind: 'payments', dateFrom: '2026-10-01' });
    assert.equal(list.data.payments.length, 5);
    // The backend does not accept a date filter — the period is cut on the MCP side.
    assert.equal(seen.find((s) => s.path === '/user/balance/history').query['filter[dateCreated][gte]'], undefined);
    assert.equal((await handlers.billing({ kind: 'payments', dateFrom: '2026-11-01' })).data.payments.length, 2);

    const { data } = await handlers.billing({ kind: 'payments_report', dateFrom: '2026-10-01', dateTo: '2026-11-30' });
    assert.deepEqual(data.total, { topUps: 8450, charges: 8450, operations: 5, failedPayments: 1 });
    assert.equal(data.byMonth.find((m) => m.month === '2026-10').failed, 1);
    assert.equal(data.failed[0].description, 'Charge failed, declined by the bank');
    assert.equal(data.now.paidUntil, '2027-08-19');

    assert.match((await handlers.billing({ kind: 'payments', dateFrom: '01.10.2026' })).errors[0], /YYYY-MM-DD/);
});

test('recommend: usage ~1300 a month → Standard is not needed, but Basic is unavailable because of an app; recommends by price', async () => {
    const { handlers } = setup({ workspace: { ...WORKSPACE, plan: { ...WORKSPACE.plan, transactions: 600 } } });
    const res = await handlers.billing({ kind: 'recommend' });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const d = res.data;

    assert.equal(d.usage.peak.transactions, 1300);
    assert.equal(d.usage.activeBundles, 2);
    const base = d.options.find((o) => o.name === 'Basic');
    assert.ok(base.blockers.some((b) => /Albato AI/.test(b)));   // an app forbidden by the plan is used in an automation
    assert.ok(base.loses.includes('Branching'));
    assert.equal(d.recommendation.plan, 'Standard');
    assert.equal(d.recommendation.same, true);
});

test('recommend: usage above the limit — computes overage and picks the cheaper one with headroom', async () => {
    const big = STATS.map((r) => ({ ...r, trxCount: r.trxCount * 5 }));      // peak 6500
    const { handlers } = setup({ stats: big, workspace: { ...WORKSPACE, plan: { ...WORKSPACE.plan, transactions: 1000 } } });
    const { data } = await handlers.billing({ kind: 'recommend' });

    const std = data.options.find((o) => o.name === 'Standard');
    assert.deepEqual(std.overage, { extra: 1500, cost: 2250 });               // 3 × 500 × 1.5
    assert.equal(std.totalMonthly, 8500);
    assert.equal(std.annualTotalPerMonth, 7250);                              // 5000 yearly per month + overage
    assert.equal(std.fits, false);
    assert.equal(data.recommendation.plan, 'Standard');                      // 8500 vs Premium 14900
    assert.equal(data.recommendation.alternative.plan, 'Premium');
});

test('pure functions: period forecast, cost, packages, month from date', () => {
    const p = projectPeriod({ used: 1000, limit: 1500, periodEnd: '2026-12-19', now: new Date('2026-11-29T12:00:00Z') });
    assert.equal(p.periodStart, '2026-11-19');
    assert.equal(p.projected, 2727);
    assert.ok(p.limitRunsOutAbout);

    assert.deepEqual(costOf({ limit: 1000, monthly: 100, overheadPrice: 0 }, 1200), { total: 100, extra: 200, overageCost: null, stops: true });
    const tiers = planTiers({ id: 1, title: 'T', price: 1000, yearlyDiscountRatio: 0.2, trxPackets: [{ count: 1000, price: 0 }, { count: 5000, price: 3000 }, { count: 9, hide: true }] });
    assert.deepEqual(tiers.map((t) => [t.limit, t.monthly, t.annualPerMonth]), [[1000, 1000, 800], [5000, 4000, 3200]]);
    assert.equal(monthOf('18.06.2026'), '2026-06');
    assert.equal(paymentsReport([]).total.operations, 0);
    assert.equal(paymentsReport([{ amount: 100, description: 'Charge declined by the bank' }]).total.failedPayments, 1);
});

test('recommend for a new account: no history — structural forecast, scenarios and a question about volume', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [] }] }],
        extra: ({ path, u }) => {
            if (path === '/user/profile' && u.searchParams.get('expand')) return respond({ userId: 1, ...WORKSPACE, plan: { ...WORKSPACE.plan, transactions: 3 } });
            if (path === '/billing/services') return respond(SERVICES);
            // A couple of test runs is not history.
            if (path === '/bundle/stats/runs') return respond([{ timestamp: ago(0), bundleId: 10, trxCount: 2, operationCount: 3 }]);
            if (path === '/bundle')
            {
                const wanted = u.searchParams.getAll('filter[id][in][]');
                const all = [
                    // trigger (odd id) + 2 actions + a built-in tool = 3 transactions per run
                    { id: 10, title: 'Leads', status: 1, steps: [{ triggerActionId: 1001, partnerId: 23 }, { triggerActionId: 1002, partnerId: 23 }, { triggerActionId: 1004, partnerId: 23 }, { triggerActionId: 1012, partnerId: 1 }] },
                    { id: 11, title: 'Deals', status: 0, steps: [{ triggerActionId: 2001, partnerId: 23 }, { triggerActionId: 2002, partnerId: 23 }] },
                ];
                return respond(wanted.length ? all.filter((b) => wanted.includes(String(b.id))) : all.filter((b) => b.status === 1));
            }
            return null;
        },
    });
    const { handlers } = createTools({ client: api.client, state: null, baseUrl: 'https://api.albato.com' });

    const first = await handlers.billing({ kind: 'recommend', bundleIds: [11] });
    assert.equal(first.ok, true, JSON.stringify(first.errors));
    const f = first.data.forecast;
    assert.match(first.data.basis, /not enough data/);
    assert.deepEqual(f.withoutHistory.map((b) => [b.bundleId, b.transactionsPerRun, b.operationsPerRun]), [[10, 3, 4], [11, 1, 2]]);
    assert.deepEqual(f.perRunAll, { transactions: 4, operations: 6 });
    assert.deepEqual(f.scenarios.map((s) => s.need), [400, 2000, 4000, 12000]);
    assert.match(f.ask, /expectedRuns/);
    assert.equal(first.data.tariffsUrl, 'https://albato.com/app/balance/tariffs');

    // The user named the volume: 1000 runs of "Leads", 500 of "Deals" → 3500 transactions.
    const second = await handlers.billing({ kind: 'recommend', bundleIds: [11], expectedRuns: { 10: 1000, 11: 500 } });
    assert.equal(second.data.forecast.expected.transactions, 3500);
    assert.equal(second.data.forecast.scenarios, undefined);
    assert.equal(second.data.options.find((o) => o.name === 'Standard').need, 3500);
});

test('plans link: albato.com/app', async () => {
    const { tariffsUrl } = await import('../src/billing.mjs');
    assert.equal(tariffsUrl('https://api.albato.com'), 'https://albato.com/app/balance/tariffs');
});

test('run cost: Branching costs 1, only one branch runs — the most expensive', async () => {
    const { runCost } = await import('../src/billing.mjs');
    // Without branches: trigger + 2 actions + formatter = 3 transactions, 4 operations.
    assert.deepEqual(runCost([{ triggerActionId: 1 }, { triggerActionId: 2 }, { triggerActionId: 4 }, { triggerActionId: 1012 }]), { actions: 3, steps: 4 });

    // Like automation 388954 on mcptest: trigger → Branching → 9 branches with one Sheets step each. A run = 2 transactions.
    const branches = Array.from({ length: 9 }, (_, i) => ({ id: 10 + i, branchId: 200 + i, parentDataId: 2, triggerActionId: 21002 }));
    assert.deepEqual(runCost([{ id: 1, branchId: 100, triggerActionId: 10025623 }, { id: 2, branchId: 100, triggerActionId: 1068 }, ...branches]),
        { actions: 2, steps: 3, branched: true });

    // Branches of different cost and nested Branching: main (trigger, action, Branching) + the most expensive branch.
    const nested = [
        { id: 1, branchId: 1, triggerActionId: 1 }, { id: 2, branchId: 1, triggerActionId: 2 }, { id: 3, branchId: 1, triggerActionId: 1068 },
        { id: 4, branchId: 2, parentDataId: 3, triggerActionId: 4 },                                         // branch A: 1
        { id: 5, branchId: 3, parentDataId: 3, triggerActionId: 6 }, { id: 6, branchId: 3, parentDataId: 3, triggerActionId: 1068 }, // branch B: 2 + nested
        { id: 7, branchId: 4, parentDataId: 6, triggerActionId: 8 }, { id: 8, branchId: 4, parentDataId: 6, triggerActionId: 10 },  // B1: 2
        { id: 9, branchId: 5, parentDataId: 6, triggerActionId: 12 },                                        // B2: 1
    ];
    assert.deepEqual(runCost(nested), { actions: 6, steps: 7, branched: true });                           // 2 + (2 + 2)
});

test('priority: an old rare automation — by actual usage, a new and a not-started one — by structure', async () => {
    const { bundleProfiles } = await import('../src/billing.mjs');

    const today = new Date(Date.UTC(2026, 11, 15));
    const lastMonth = Date.UTC(2026, 10, 1) / 1000;
    const steps = [{ triggerActionId: 1 }, { triggerActionId: 2 }];
    const profiles = bundleProfiles({
        today,
        statRows: [
            { timestamp: lastMonth, bundleId: 1, trxCount: 5, operationCount: 10 },   // 5 runs in a month
            { timestamp: lastMonth, bundleId: 2, trxCount: 2, operationCount: 4 },    // 2 test runs
        ],
        bundles: [
            { id: 1, dateCreated: '2025-01-01 10:00:00', steps },   // old, rare, but real
            { id: 2, dateCreated: '2026-11-28 10:00:00', steps },   // new, tests only
            { id: 3, dateCreated: '2024-01-01 10:00:00', steps },   // not started yet
        ],
        planned: new Set(['3']),
    });
    assert.deepEqual(profiles.map((p) => [p.bundleId, p.thin, p.trxPerMonth]), [[1, false, 5], [2, true, 2], [3, true, 0]]);
    assert.equal(profiles[2].planned, true);
});

test('usage: top and shares, comparison with the previous period, anomalies', async () => {
    const dayTs = (d) => Date.UTC(2026, 10, d) / 1000;
    const row = (bundleId, d, trx, ops, extra = {}) => ({ timestamp: dayTs(d), bundleId, bundleTitle: `Automation ${bundleId}`, trxCount: trx, operationCount: ops, errorsCount: 0, isHistoric: 0, ...extra });
    const cur = [
        // 1: exactly 20 a day, on the 15th a spike of 400; 1 action, 1 transaction per run
        ...Array.from({ length: 10 }, (_, i) => row(1, i + 1, 20, 40)),
        row(1, 15, 400, 800),
        // 2: arrays — 50 runs, 500 transactions with 1 action
        row(2, 3, 500, 550),
        // 3: many errors — 5 successful actions, 40 errors
        row(3, 4, 5, 305, { errorsCount: 40 }),
        // 4: data migration export
        row(4, 5, 900, 1000, { isHistoric: 1 }),
    ];
    const prev = [row(1, 1, 300, 600), row(3, 1, 50, 350)];

    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [] }] }],
        extra: ({ path, u }) => {
            if (path === '/user/profile' && u.searchParams.get('expand')) return respond({ userId: 1, ...WORKSPACE });
            if (path === '/bundle/stats/runs') return respond(u.searchParams.get('groupBy') === 'month' ? prev : cur);
            if (path === '/bundle') return respond([1, 2].map((id) => ({ id, steps: [{ triggerActionId: 1 }, { triggerActionId: 2 }] })));
            return null;
        },
    });
    const { handlers } = createTools({ client: api.client, state: null });
    const res = await handlers.billing({ kind: 'usage', dateFrom: '2026-11-01', dateTo: '2026-11-30', top: 2 });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const d = res.data;

    assert.deepEqual(d.previousPeriod, { dateFrom: '2026-10-02', dateTo: '2026-10-31' });
    assert.equal(d.total.transactions, 1105);                 // 600 + 500 + 5, without data migration
    assert.equal(d.total.historicTransactions, 900);
    assert.deepEqual(d.top.map((b) => [b.bundleId, b.transactions, b.share]), [[1, 600, 54.3], [2, 500, 45.2]]);
    assert.equal(d.top[0].changePercent, 100);                 // 300 → 600
    assert.deepEqual(d.rest, { bundles: 1, transactions: 5 });
    assert.equal(d.movers.started[0].bundleId, 2);
    assert.equal(d.movers.dropped[0].bundleId, 3);

    assert.deepEqual(d.anomalies.spikes.map((x) => [x.bundleId, x.date, x.transactions, x.typical]), [[1, '2026-11-15', 400, 20]]);
    assert.deepEqual(d.anomalies.expensiveRuns.map((x) => [x.bundleId, x.transactionsPerRunAtLeast, x.actionsPerRun]), [[2, 10, 1]]);
    assert.equal(d.anomalies.manyErrors[0].bundleId, 3);
    assert.equal(d.anomalies.manyErrors.length, 1);
    // Polls without data are not an anomaly: bundle 3 has 300 executions, but in the report that is just triggerExecutions.
    assert.equal(d.top[0].triggerExecutions, 600);
    assert.deepEqual(d.anomalies.historicExports, [{ bundleId: 4, title: 'Automation 4', transactions: 900, url: 'https://albato.com/app/bundle/edit/4' }]);
    assert.equal(d.top[0].url, 'https://albato.com/app/bundle/edit/1');
});
