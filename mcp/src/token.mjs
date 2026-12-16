/**
 * Getting a fresh user token: `npm run token`.
 *
 * POST <baseUrl>/user/auth exchanges an email and password for a JWT (data.authToken, expiry in
 * data.authTokenExpirationDateTime). The password goes only to the Albato API and is never kept.
 * The CLI around this lives in tools/token.mjs; here is only what can be tested offline.
 */

import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export const DEFAULT_BASE_URL = 'https://api.albato.com';

/**
 * Which variable to write and which API address to get the token from, chosen exactly the way the
 * server will read them back (core/access.mjs): the token is ALBATO_TOKEN_<spelling>, and its address
 * is looked up as ALBATO_BASE_URL_<the same spelling>, falling back to ALBATO_BASE_URL.
 * The server accepts any spelling of the name, so one is picked once and used for both: the spelling of
 * a token already in env (file keys come first), else of an existing ALBATO_BASE_URL_<name>, else upper case.
 */
export const resolveAccount = (env, account) => {
    const defaultBase = (env.ALBATO_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    if (!account) return { tokenVar: 'ALBATO_TOKEN', baseUrl: defaultBase };

    if (!/^[A-Za-z0-9_]+$/.test(account))
        throw new Error(`account name "${account}": only letters, digits and _ are allowed`);
    // The server keeps the main token under the name "default": ALBATO_TOKEN_DEFAULT would replace it.
    if (account.toLowerCase() === 'default')
        throw new Error('account name "default" is taken by the main token: run npm run token without a name');

    const wanted = account.toUpperCase();
    const spellingIn = (prefix) => Object.keys(env)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .find((name) => name.toUpperCase() === wanted);
    const spelling = spellingIn('ALBATO_TOKEN_') ?? spellingIn('ALBATO_BASE_URL_') ?? wanted;

    const own = env[`ALBATO_BASE_URL_${spelling}`];
    return { tokenVar: `ALBATO_TOKEN_${spelling}`, baseUrl: own ? own.replace(/\/+$/, '') : defaultBase };
};

/**
 * Writes the new .env through a temporary file and a rename, so an interrupted write can't leave a
 * half-empty .env. The temporary file holds the token: it is created fresh with mode 600 and never left
 * behind, even when the rename fails (Windows: .env open in an editor).
 */
export const writeEnvFile = (path, text, { rename = renameSync } = {}) => {
    const tmpPath = `${path}.tmp`;
    try
    {
        // A leftover from an earlier failed run would keep its old, looser mode: start from a new file.
        rmSync(tmpPath, { force: true });
        writeFileSync(tmpPath, text, { mode: 0o600, flag: 'wx' });
        rename(tmpPath, path);
    }
    catch (err)
    {
        try { rmSync(tmpPath, { force: true }); }
        catch { /* nothing more we can do; .env.tmp is in .gitignore */ }
        throw err;
    }

    try { chmodSync(path, 0o600); }
    catch { /* Windows: no POSIX modes, nothing to do */ }
};

/** Exchanges email and password for a token. Returns { token, expires }; throws with a readable reason. */
export const fetchToken = async ({ baseUrl, email, password, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try
    {
        res = await fetchImpl(`${baseUrl}/user/auth`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ email, password }),
            signal: controller.signal,
        });
    }
    catch (err)
    {
        const reason = err.name === 'AbortError' ? `timeout ${timeoutMs} ms` : err.message;
        throw new Error(`${baseUrl} is unreachable: ${reason}`);
    }
    finally
    {
        clearTimeout(timer);
    }

    let body = null;
    try { body = await res.json(); }
    catch { /* not JSON: reported below by status */ }

    const token = body?.data?.authToken;
    if (res.ok && body?.success !== false && typeof token === 'string' && token)
        return { token, expires: body.data.authTokenExpirationDateTime ?? null };

    const errors = Array.isArray(body?.errors) ? body.errors.map((e) => (typeof e === 'string' ? e : e?.message ?? JSON.stringify(e))) : [];
    const detail = errors.length ? errors.join('; ') : (res.ok ? 'no data.authToken in the response' : `HTTP ${res.status}`);
    throw new Error(`${baseUrl} did not give a token: ${detail}`);
};
