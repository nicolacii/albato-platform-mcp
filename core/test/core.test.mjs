import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AlbatoClient, flattenQuery, normalizeErrors } from '../client.mjs';
import { redact } from '../state.mjs';
import { parseEnv, setEnvVar } from '../env.mjs';
import { tokensFrom } from '../access.mjs';

const page = (data, pageCount = 1) => new Response(JSON.stringify({ success: true, data }),
    { status: 200, headers: { 'x-pagination-page-count': String(pageCount), 'x-pagination-total-count': '3' } });

test('flattenQuery: nested objects in PHP notation', () => {
    assert.deepEqual(flattenQuery({ filter: { title: { like: 'a' }, id: [1, 2] }, page: 1, skip: null }), [
        ['filter[title][like]', 'a'],
        ['filter[id][]', '1'],
        ['filter[id][]', '2'],
        ['page', '1'],
    ]);
});

test('callAll: fetches all pages and keeps the context headers', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
        const u = new URL(url);
        seen.push({ page: u.searchParams.get('page'), header: init.headers.SpaceId });
        return page([{ id: Number(u.searchParams.get('page')) }], 3);
    };

    class Scoped extends AlbatoClient
    {
        async contextFor() { return { SpaceId: 7 }; }
    }

    const client = new Scoped({ baseUrl: 'https://api.test/', token: 't', fetchImpl });
    const res = await client.callAll({ verb: 'GET', path: '/bundle' });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data.map((d) => d.id), [1, 2, 3]);
    assert.ok(seen.every((s) => s.header === '7'));
});

test('send: an API error is an array of strings, success:false is an error too', async () => {
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 't',
        fetchImpl: async () => new Response(JSON.stringify({ success: false, errors: { title: ['required'] } }), { status: 422 }) });

    const res = await client.call({ verb: 'POST', path: '/bundle', body: {} });
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors, ['title: required']);
    assert.deepEqual(normalizeErrors('x'), ['x']);
});

test('redact: secrets never get into the audit log', () => {
    assert.deepEqual(redact({ token: 'abc', nested: { apiKey: 'k', title: 'ok' }, list: [{ password: 'p' }] }),
        { token: '***', nested: { apiKey: '***', title: 'ok' }, list: [{ password: '***' }] });
});

test('env and tokens: PowerShell syntax and named tokens', () => {
    assert.deepEqual(parseEnv('$env:ALBATO_TOKEN="x"\n# c\nALBATO_TOKEN_TWO=y'), { ALBATO_TOKEN: 'x', ALBATO_TOKEN_TWO: 'y' });
    const tokens = tokensFrom({ ALBATO_TOKEN: 'x', ALBATO_TOKEN_TWO: 'y', ALBATO_BASE_URL_TWO: 'https://b' });
    assert.deepEqual(Object.keys(tokens), ['default', 'two']);
    assert.equal(tokens.two.baseUrl, 'https://b');
});

test('call: 429 and 5xx on GET are retried with a pause, Retry-After is respected; POST is not retried on 5xx', async () => {
    const waits = [];
    const replies = [
        new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
        new Response('{}', { status: 503 }),
        page([{ id: 1 }]),
    ];
    let n = 0;
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', retryBaseMs: 10,
        sleep: async (ms) => { waits.push(ms); }, fetchImpl: async () => replies[n++] });

    const res = await client.call({ verb: 'GET', path: '/bundle/events' });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 3);
    assert.equal(waits[0], 2000);
    assert.ok(waits[1] >= 20 && waits[1] < 30);

    let posts = 0;
    const writer = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', sleep: async () => {},
        fetchImpl: async () => { posts += 1; return new Response('{}', { status: 502 }); } });
    const failed = await writer.call({ verb: 'POST', path: '/bundle', body: {} });
    assert.equal(failed.ok, false);
    assert.equal(posts, 1);

    let gets = 0;
    const down = new AlbatoClient({ baseUrl: 'https://api.test', token: 't', retries: 2, sleep: async () => {},
        fetchImpl: async () => { gets += 1; throw new Error('ECONNRESET'); } });
    const gone = await down.call({ verb: 'GET', path: '/bundle' });
    assert.equal(gone.status, 0);
    assert.equal(gone.attempts, 3);
    assert.equal(gets, 3);
});

test('setEnvVar: replaces the value in place, keeps comments and other lines', () => {
    const before = '# main token\nALBATO_TOKEN=old\nALBATO_BASE_URL=https://api.albato.com\n';
    const after = setEnvVar(before, 'ALBATO_TOKEN', 'new');
    assert.equal(after, '# main token\nALBATO_TOKEN=new\nALBATO_BASE_URL=https://api.albato.com\n');
    assert.equal(parseEnv(after).ALBATO_TOKEN, 'new');
});

test('setEnvVar: a duplicate further down would win in parseEnv, so it is dropped', () => {
    const after = setEnvVar('ALBATO_TOKEN=a\nX=1\nALBATO_TOKEN=b\n', 'ALBATO_TOKEN', 'new');
    assert.equal(after, 'ALBATO_TOKEN=new\nX=1\n');
});

test('setEnvVar: PowerShell syntax and CRLF, commented lines are left alone', () => {
    const before = '# ALBATO_TOKEN=commented\r\n$env:ALBATO_TOKEN="old"\r\n';
    const after = setEnvVar(before, 'ALBATO_TOKEN', 'new');
    assert.equal(after, '# ALBATO_TOKEN=commented\r\nALBATO_TOKEN=new\r\n');
});

test('setEnvVar: missing variable is appended; empty or new file works', () => {
    assert.equal(setEnvVar('A=1\n', 'ALBATO_TOKEN_PARTNER', 't'), 'A=1\nALBATO_TOKEN_PARTNER=t\n');
    assert.equal(setEnvVar('A=1', 'B', '2'), 'A=1\nB=2\n');
    assert.equal(setEnvVar('', 'ALBATO_TOKEN', 't'), 'ALBATO_TOKEN=t\n');
});

test('setEnvVar: a similar name is not touched', () => {
    assert.equal(setEnvVar('ALBATO_TOKEN_X=keep\n', 'ALBATO_TOKEN', 't'), 'ALBATO_TOKEN_X=keep\nALBATO_TOKEN=t\n');
});

test('setEnvVar: export prefix is kept', () => {
    assert.equal(setEnvVar('export ALBATO_TOKEN=old\n', 'ALBATO_TOKEN', 'new'), 'export ALBATO_TOKEN=new\n');
});

test('setEnvVar ignoreCase: another spelling is replaced, the spelling in the file is kept', () => {
    // The server reads ALBATO_TOKEN_partner and looks up ALBATO_BASE_URL_partner by that spelling.
    const before = 'ALBATO_TOKEN_partner=old\nALBATO_BASE_URL_partner=https://ru\n';
    assert.equal(setEnvVar(before, 'ALBATO_TOKEN_PARTNER', 'new', { ignoreCase: true }),
        'ALBATO_TOKEN_partner=new\nALBATO_BASE_URL_partner=https://ru\n');
    // Without ignoreCase the old spelling stays: names are case-sensitive in general.
    assert.equal(setEnvVar('albato_token=x\n', 'ALBATO_TOKEN', 'y'), 'albato_token=x\nALBATO_TOKEN=y\n');
});
