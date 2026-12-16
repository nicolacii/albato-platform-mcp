import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AlbatoClient, flattenQuery, normalizeErrors } from '../client.mjs';
import { redact } from '../state.mjs';
import { parseEnv, setEnvVar } from '../env.mjs';
import { tokensFrom, tokensFromEnvFile, withFileReload } from '../access.mjs';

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

/** Fake API: accepts only the token `good`; records which token each request went with. */
const authApi = (seen) => async (url, init) => {
    const token = init.headers.Authorization.replace('Bearer ', '');
    seen.push(token);
    return token === 'good'
        ? new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 })
        : new Response(JSON.stringify({ success: false, errors: ['Invalid authorization token'] }), { status: 401 });
};

test('reloadToken: after a 401 a fresh token from the file is taken and the request repeated once', async () => {
    const seen = [];
    let changed = 0;
    class Watched extends AlbatoClient { tokenChanged() { changed += 1; } }
    const client = new Watched({ baseUrl: 'https://api.test', token: 'old', fetchImpl: authApi(seen), reloadToken: () => 'good' });

    const res = await client.call({ verb: 'POST', path: '/x', body: { a: 1 } });
    assert.equal(res.ok, true);
    assert.deepEqual(seen, ['old', 'good']);
    assert.equal(client.token, 'good');
    assert.equal(changed, 1);
});

test('reloadToken: the same token or none in the file means the 401 is returned as is', async () => {
    for (const reloadToken of [() => 'old', () => null, () => { throw new Error('unreadable'); }, null])
    {
        const seen = [];
        const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 'old', fetchImpl: authApi(seen), reloadToken });
        const res = await client.call({ verb: 'GET', path: '/x' });
        assert.equal(res.status, 401);
        assert.deepEqual(seen, ['old']);
    }
});

test('reloadToken: a fresh token that is rejected too is not retried in a loop', async () => {
    const seen = [];
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 'old', fetchImpl: authApi(seen), reloadToken: () => 'also-bad' });
    const res = await client.call({ verb: 'GET', path: '/x' });
    assert.equal(res.status, 401);
    assert.deepEqual(seen, ['old', 'also-bad']);
});

test('reloadToken: parallel requests that went with the old token all repeat with the new one', async () => {
    const seen = [];
    let changed = 0;
    class Watched extends AlbatoClient { tokenChanged() { changed += 1; } }
    const client = new Watched({ baseUrl: 'https://api.test', token: 'old', fetchImpl: authApi(seen), reloadToken: () => 'good' });

    const results = await Promise.all([1, 2, 3].map(() => client.call({ verb: 'GET', path: '/x' })));
    assert.ok(results.every((r) => r.ok));
    assert.equal(seen.filter((t) => t === 'good').length, 3);
    assert.equal(changed, 1);
});

test('reloadToken: the context is looked up again with the new token', async () => {
    const contexts = [];
    class Scoped extends AlbatoClient
    {
        async contextFor() { contexts.push(this.token); return { SpaceId: this.token === 'good' ? 2 : 1 }; }
    }
    const headers = [];
    const fetchImpl = async (url, init) => { headers.push(init.headers.SpaceId); return authApi([])(url, init); };
    const client = new Scoped({ baseUrl: 'https://api.test', token: 'old', fetchImpl, reloadToken: () => 'good' });

    await client.call({ verb: 'GET', path: '/x' });
    assert.deepEqual(contexts, ['old', 'good']);
    assert.deepEqual(headers, ['1', '2']);
});

test('withFileReload: only tokens that came from the file are re-read', () => {
    const tokens = tokensFrom({ ALBATO_TOKEN: 'a', ALBATO_TOKEN_partner: 'b', ALBATO_TOKEN_CFG: 'c' });
    let file = { ALBATO_TOKEN: 'a2', ALBATO_TOKEN_partner: 'b2', ALBATO_TOKEN_CFG: 'from-file' };
    const out = withFileReload(tokens, { fromFile: ['ALBATO_TOKEN', 'ALBATO_TOKEN_partner', 'ALBATO_BASE_URL'], readFile: () => file });

    assert.equal(out.default.reloadToken(), 'a2');
    assert.equal(out.partner.reloadToken(), 'b2');
    assert.equal(out.cfg.reloadToken, undefined);
    assert.equal(tokens.default.reloadToken, undefined, 'the input is not changed');

    file = {};
    assert.equal(out.default.reloadToken(), null);
});

test('reloadToken: a file that keeps changing to bad tokens still gets one repeat, not a loop', async () => {
    const seen = [];
    let n = 0;
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 'old', fetchImpl: authApi(seen), reloadToken: () => `bad${n++}` });
    const res = await client.call({ verb: 'GET', path: '/x' });
    assert.equal(res.status, 401);
    assert.deepEqual(seen, ['old', 'bad0']);
});

test('tokensFromEnvFile: the stdio startup re-reads file tokens, not the ones from the client config', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'envfile-'));
    try
    {
        const path = join(dir, '.env');
        writeFileSync(path, 'ALBATO_TOKEN=old\nALBATO_TOKEN_CFG=file-value\n');
        const env = { ALBATO_TOKEN_CFG: 'from-config' };
        const tokens = tokensFromEnvFile(path, env);

        assert.equal(tokens.default.token, 'old');
        assert.equal(tokens.cfg.token, 'from-config');
        writeFileSync(path, 'ALBATO_TOKEN=new\nALBATO_TOKEN_CFG=file-new\n');
        assert.equal(tokens.default.reloadToken(), 'new');
        assert.equal(tokens.cfg.reloadToken, undefined);
    }
    finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reloadToken: a request that waited in the queue and left with the new token is not repeated with it', async () => {
    // More calls than MAX_IN_FLIGHT: the last ones leave the queue after the token was swapped.
    const seen = [];
    const slow = async (url, init) => { await new Promise((r) => { setTimeout(r, 5); }); return authApi(seen)(url, init); };
    const client = new AlbatoClient({ baseUrl: 'https://api.test', token: 'old', fetchImpl: slow, reloadToken: () => 'bad' });

    const calls = 12;
    const results = await Promise.all(Array.from({ length: calls }, () => client.call({ verb: 'GET', path: '/x' })));
    assert.ok(results.every((r) => r.status === 401));
    assert.ok(seen.filter((t) => t === 'bad').length <= calls, `each call goes with the new token at most once: ${JSON.stringify(seen)}`);
});
