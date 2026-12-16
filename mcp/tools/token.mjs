#!/usr/bin/env node
/**
 * Fresh token into mcp/.env: `npm run token [-- <name>] [--paste | --stdin]`.
 *
 * Default: asks for the email and password (the password is not shown while typing), exchanges them
 * for a token at <ALBATO_BASE_URL>/user/auth. The password is not saved anywhere.
 * --paste: paste a token you already have (not shown), for accounts that sign in with Google, SSO
 * or two-factor and have no password for /user/auth. --stdin: the token is the first line of stdin.
 * <name> writes ALBATO_TOKEN_<NAME> instead of ALBATO_TOKEN.
 *
 * Before saving, the token is checked with one read request (GET /user/profile): a token the API
 * rejects is not saved. The token is never printed. A running server switches to the new token the
 * first time the API rejects the old one (core/access.mjs withFileReload): no restart.
 *
 * Without a terminal (cron, scripts) it takes ALBATO_EMAIL and ALBATO_PASSWORD from the environment;
 * the password can also be piped in on stdin (first line, waits 30 s at most). Where the password
 * comes from is your choice: we don't store it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnv, setEnvVar } from '@albato/mcp-core/env';

import { checkToken, cleanPastedToken, decodeJwt, fetchToken, jwtExpiry, resolveAccount, writeEnvFile } from '../src/token.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(here, '../.env');

const fail = (msg) => {
    console.error(`  FAIL ${msg}`);
    process.exit(1);
};

/**
 * One line from the terminal in raw mode, shown or hidden. Input that arrives in one piece
 * (pasted email and password, typed ahead) is kept in `pending` for the next line instead of lost.
 */
let pending = '';
const readLine = (question, { hidden = false } = {}) => new Promise((done) => {
    const { stdin, stdout } = process;
    // Raw mode before the prompt: otherwise what is typed right after the prompt appears is echoed
    // by the terminal itself, password included.
    stdin.setRawMode(true);
    stdout.write(question);

    let value = '';
    const finish = () => {
        stdin.off('data', onData);
        stdin.setRawMode(false);
        stdin.pause();
        stdout.write('\n');
    };
    // Returns true when the line is complete.
    const take = (text) => {
        for (let i = 0; i < text.length; i++)
        {
            const ch = text[i];
            if (ch === '\u0003') { finish(); process.exit(130); }                  // Ctrl+C
            if (ch === '\r' || ch === '\n' || ch === '\u0004')
            {
                let rest = text.slice(i + 1);
                if (ch === '\r' && rest.startsWith('\n')) rest = rest.slice(1);   // \r\n is one Enter
                pending = rest;
                return true;
            }
            if (ch === '\u007f' || ch === '\b')
            {
                if (value && !hidden) stdout.write('\b \b');
                value = value.slice(0, -1);
                continue;
            }
            value += ch;
            if (!hidden) stdout.write(ch);
        }
        return false;
    };
    const onData = (chunk) => { if (take(chunk)) { finish(); done(value.trim()); } };

    const buffered = pending;
    pending = '';
    if (take(buffered)) { stdin.setRawMode(false); stdout.write('\n'); done(value.trim()); return; }

    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
});

/** The first line of piped stdin. A pipe that never closes would hang a scheduled job: give up after a while. */
const PIPE_TIMEOUT_MS = 30_000;
const readPipedLine = () => new Promise((done) => {
    let text = '';
    const timer = setTimeout(() => { process.stdin.destroy(); done(''); }, PIPE_TIMEOUT_MS);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
        text += chunk;
        if (/\r?\n/.test(text)) { clearTimeout(timer); process.stdin.destroy(); done(text.split(/\r?\n/)[0]); }
    });
    process.stdin.on('end', () => { clearTimeout(timer); done(text.split(/\r?\n/)[0]); });
});

const USAGE = 'usage: npm run token [-- <name>] [--paste | --stdin]';
// `npm run token --stdin` (without --) is taken by npm itself: the flag never reaches us, and the token
// on stdin would go to /user/auth as a password. npm leaves a trace in npm_config_<flag>.
for (const flag of ['stdin', 'paste'])
    if (process.env[`npm_config_${flag}`]) fail(`npm took --${flag} for itself: run npm run token -- --${flag} (with -- before it)`);

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const names = args.filter((a) => !a.startsWith('-'));
for (const flag of flags) if (flag !== '--paste' && flag !== '--stdin') fail(`unknown option ${flag}. ${USAGE}`);
if (flags.size > 1 || names.length > 1) fail(USAGE);
const account = names[0];
const mode = flags.has('--paste') ? 'paste' : flags.has('--stdin') ? 'stdin' : 'login';

// No mcp/.env yet: start from the template, so its comments and defaults are there too.
const examplePath = resolve(here, '../.env.example');
let fileText = '';
try { fileText = readFileSync(envPath, 'utf8'); }
catch (err)
{
    if (err.code !== 'ENOENT') fail(`cannot read mcp/.env: ${err.message}`);
    if (existsSync(examplePath)) fileText = readFileSync(examplePath, 'utf8');
}

// The same precedence as the server: the environment over the file. File keys go first, so a name
// already spelled in mcp/.env is the one that gets updated.
const env = { ...parseEnv(fileText), ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)) };
let tokenVar;
let baseUrl;
try { ({ tokenVar, baseUrl } = resolveAccount(env, account)); }
catch (err) { fail(err.message); }

const interactive = Boolean(process.stdin.isTTY);
let token;
let expires = null;

if (mode === 'login')
{
    const email = process.env.ALBATO_EMAIL || (interactive ? await readLine(`Albato email (${baseUrl}): `) : '');
    if (!email) fail('no email: type it in, or set ALBATO_EMAIL when running without a terminal');

    const password = process.env.ALBATO_PASSWORD
        || (interactive ? await readLine('Password (not shown): ', { hidden: true }) : await readPipedLine());
    if (!password) fail(`no password: type it in, set ALBATO_PASSWORD, or pipe it on stdin (waited ${PIPE_TIMEOUT_MS / 1000} s at most)`);

    try { ({ token, expires } = await fetchToken({ baseUrl, email, password })); }
    catch (err) { fail(err.message); }
}
else
{
    if (mode === 'paste' && !interactive) fail('--paste needs a terminal; without one use --stdin');
    token = mode === 'paste'
        ? await readLine(`Paste the token for ${baseUrl} (not shown): `, { hidden: true })
        : await readPipedLine();
    token = cleanPastedToken(token);
    if (!token) fail(mode === 'paste' ? 'nothing was pasted' : `no token on stdin (waited ${PIPE_TIMEOUT_MS / 1000} s at most)`);

    const payload = decodeJwt(token);
    if (!payload) fail('this does not look like an Albato token: a token has three parts separated by dots and starts with eyJ');
    const expiry = jwtExpiry(payload);
    if (expiry && expiry.getTime() <= Date.now()) fail(`this token already expired (${expiry.toISOString()}): get a fresh one`);
    expires = expiry?.toISOString() ?? null;
}

const check = await checkToken({ baseUrl, token });
if (!check.ok && check.rejected)
    fail(`${baseUrl} rejected the token (${check.reason}): expired, or from another environment. mcp/.env is not changed`);

try { writeEnvFile(envPath, setEnvVar(fileText, tokenVar, token, { ignoreCase: Boolean(account) })); }
catch (err) { fail(`got a token but could not write mcp/.env: ${err.message}`); }

console.log(`  ok   ${tokenVar} updated in mcp/.env (token for ${baseUrl})${expires ? `, valid until ${expires}` : ''}`);
if (!check.ok)
    console.log(`  note could not check the token with the API right now (${check.reason}); saved anyway. Run npm run check later`);

if (process.env[tokenVar])
{
    console.log(`  note ${tokenVar} is also set in your environment, and it wins over mcp/.env. Unset it,`
        + ' or the server will keep using the old token');
}
else
{
    console.log('       A running server switches to the new token the first time the API rejects the old one,'
        + ' no restart needed. Restart your MCP client if this is a new account name or another Albato account,'
        + ' or if the client config sets the token in its "env" block (then update it there)');
}
