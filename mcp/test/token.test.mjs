import assert from 'node:assert/strict';
import { test } from 'node:test';

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { tokensFrom } from '@albato/mcp-core/access';
import { parseEnv, setEnvVar } from '@albato/mcp-core/env';

import { checkToken, cleanPastedToken, decodeJwt, fetchToken, jwtExpiry, resolveAccount, writeEnvFile } from '../src/token.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What the server will use for the account after the CLI writes the token: the round trip. */
const serverSees = (fileText, account) => {
    const env = parseEnv(fileText);
    const { tokenVar, baseUrl } = resolveAccount(env, account);
    const written = parseEnv(setEnvVar(fileText, tokenVar, 'NEW', { ignoreCase: Boolean(account) }));
    const tokens = tokensFrom(written);
    const entry = tokens[account ? account.toLowerCase() : 'default'];
    return { cliBase: baseUrl, serverBase: entry?.baseUrl, serverToken: entry?.token, tokenVar };
};

test('resolveAccount: main account and a named one, default address', () => {
    assert.deepEqual(resolveAccount({}, undefined), { tokenVar: 'ALBATO_TOKEN', baseUrl: 'https://api.albato.com' });
    assert.deepEqual(resolveAccount({ ALBATO_BASE_URL: 'https://api.albato.ru/' }, 'partner'),
        { tokenVar: 'ALBATO_TOKEN_PARTNER', baseUrl: 'https://api.albato.ru' });
    assert.throws(() => resolveAccount({}, 'bad-name'), /only letters/);
    assert.throws(() => resolveAccount({}, 'Default'), /taken by the main token/);
});

test('round trip: the server reads the new token and goes to the address the token came from', () => {
    const cases = [
        ['', undefined],
        ['ALBATO_BASE_URL=https://a\n', 'partner'],
        ['ALBATO_BASE_URL=https://a\nALBATO_BASE_URL_PARTNER=https://p\n', 'partner'],
        // Lower case in the file: the server looks the address up by that spelling.
        ['ALBATO_BASE_URL=https://a\nALBATO_BASE_URL_partner=https://p\n', 'partner'],
        ['ALBATO_BASE_URL=https://a\nALBATO_TOKEN_partner=old\nALBATO_BASE_URL_partner=https://p\n', 'PARTNER'],
        // Token spelled one way, address another: the server ignores that address, so must we.
        ['ALBATO_BASE_URL=https://a\nALBATO_TOKEN_partner=old\nALBATO_BASE_URL_PARTNER=https://p\n', 'partner'],
    ];
    for (const [file, account] of cases)
    {
        const seen = serverSees(file, account);
        assert.equal(seen.serverToken, 'NEW', `token not read back: ${JSON.stringify(file)}`);
        assert.equal(seen.serverBase, seen.cliBase, `address differs: ${JSON.stringify(file)}`);
    }
    assert.equal(serverSees('ALBATO_BASE_URL_partner=https://p\n', 'partner').cliBase, 'https://p');
    assert.equal(serverSees('ALBATO_TOKEN_partner=old\n', 'PARTNER').tokenVar, 'ALBATO_TOKEN_partner');
});

test('writeEnvFile: writes the file with mode 600 even over a stale 644 leftover', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'token-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, '.env');
    writeFileSync(`${path}.tmp`, 'OLD', { mode: 0o644 });

    writeEnvFile(path, 'ALBATO_TOKEN=t\n');
    assert.equal(readFileSync(path, 'utf8'), 'ALBATO_TOKEN=t\n');
    assert.equal(existsSync(`${path}.tmp`), false);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('writeEnvFile: a failed rename leaves .env as it was and no token in .env.tmp', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'token-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, '.env');
    writeFileSync(path, 'ALBATO_TOKEN=old\n');

    const rename = () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); };
    assert.throws(() => writeEnvFile(path, 'ALBATO_TOKEN=new\n', { rename }), /EPERM/);
    assert.equal(readFileSync(path, 'utf8'), 'ALBATO_TOKEN=old\n');
    assert.equal(existsSync(`${path}.tmp`), false);
});

test('fetchToken: posts email and password to /user/auth and returns the token with expiry', async () => {
    let seen;
    const fetchImpl = async (url, init) => {
        seen = { url, init };
        return json(200, { success: true, data: { authToken: 'eyJ.t', authTokenExpirationDateTime: '2027-01-01 00:00:00' } });
    };
    const res = await fetchToken({ baseUrl: 'https://api.test', email: 'a@b.c', password: 'p', fetchImpl });
    assert.deepEqual(res, { token: 'eyJ.t', expires: '2027-01-01 00:00:00' });
    assert.equal(seen.url, 'https://api.test/user/auth');
    assert.equal(seen.init.method, 'POST');
    assert.deepEqual(JSON.parse(seen.init.body), { email: 'a@b.c', password: 'p' });
});

test('fetchToken: wrong password gives the API message and never the password', async () => {
    // The real answer of api.albato.com for wrong credentials (checked 16.12.2026).
    const fetchImpl = async () => json(401, { success: false, errors: ['Email or password are incorrect'], data: null });
    await assert.rejects(fetchToken({ baseUrl: 'https://api.test', email: 'a@b.c', password: 'secret-p', fetchImpl }),
        (err) => /Email or password are incorrect/.test(err.message) && !err.message.includes('secret-p'));
});

test('fetchToken: 200 without a token is an error, not an empty token in .env', async () => {
    const fetchImpl = async () => json(200, { success: true, data: {} });
    await assert.rejects(fetchToken({ baseUrl: 'https://api.test', email: 'a', password: 'p', fetchImpl }), /no data.authToken/);
});

test('fetchToken: not JSON and network failure are readable', async () => {
    await assert.rejects(fetchToken({ baseUrl: 'https://api.test', email: 'a', password: 'p',
        fetchImpl: async () => new Response('<html>502</html>', { status: 502 }) }), /HTTP 502/);
    await assert.rejects(fetchToken({ baseUrl: 'https://api.test', email: 'a', password: 'p',
        fetchImpl: async () => { throw new TypeError('fetch failed'); } }), /unreachable: fetch failed/);
});

const jwt = (payload) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

test('decodeJwt and jwtExpiry: Albato puts the expiry in expirationDateTime, exp works too', () => {
    assert.equal(jwtExpiry(decodeJwt(jwt({ expirationDateTime: 1800000000 }))).toISOString(), '2027-01-15T08:00:00.000Z');
    assert.equal(jwtExpiry(decodeJwt(jwt({ exp: 1800000000 }))).getTime(), 1800000000 * 1000);
    assert.equal(jwtExpiry(decodeJwt(jwt({ id: 1 }))), null);
    for (const bad of ['', 'abc', 'a.b', 'a.!!!.c', 'eyJ.e30x.c', 'a..c']) assert.equal(decodeJwt(bad), null, bad);
});

test('checkToken: 401/403 reject the token, other failures only mean it could not be checked', async () => {
    let seen;
    const ok = await checkToken({ baseUrl: 'https://api.test', token: 'T', fetchImpl: async (url, init) => { seen = { url, init }; return json(200, { success: true }); } });
    assert.deepEqual(ok, { ok: true });
    assert.equal(seen.url, 'https://api.test/user/profile');
    assert.equal(seen.init.headers.Authorization, 'Bearer T');

    for (const status of [401, 403])
        assert.deepEqual(await checkToken({ baseUrl: 'https://api.test', token: 'T', fetchImpl: async () => json(status, {}) }),
            { ok: false, rejected: true, reason: `HTTP ${status}` });
    assert.equal((await checkToken({ baseUrl: 'https://api.test', token: 'T', fetchImpl: async () => json(500, {}) })).rejected, false);
    assert.equal((await checkToken({ baseUrl: 'https://api.test', token: 'T', fetchImpl: async () => { throw new TypeError('fetch failed'); } })).rejected, false);
});

test('cleanPastedToken: quotes, Bearer and Authorization prefixes, in any order', () => {
    for (const raw of ['eyJ.a.b', ' eyJ.a.b \n', '"eyJ.a.b"', "'eyJ.a.b'", 'Bearer eyJ.a.b', '"Bearer eyJ.a.b"',
        'Bearer "eyJ.a.b"', 'Authorization: Bearer eyJ.a.b', '"Authorization: Bearer eyJ.a.b"'])
        assert.equal(cleanPastedToken(raw), 'eyJ.a.b', raw);
    assert.equal(cleanPastedToken(''), '');
    assert.equal(cleanPastedToken(undefined), '');
});
