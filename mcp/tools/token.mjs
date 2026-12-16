#!/usr/bin/env node
/**
 * Fresh token into mcp/.env: `npm run token` (main account) or `npm run token -- <name>`
 * (ALBATO_TOKEN_<NAME>).
 *
 * Asks for the email and password (the password is not shown while typing), exchanges them for a
 * token at <ALBATO_BASE_URL>/user/auth and writes the token into mcp/.env. The password is not saved
 * anywhere. The token is not printed.
 *
 * Without a terminal (cron, scripts) it takes ALBATO_EMAIL and ALBATO_PASSWORD from the environment;
 * the password can also be piped in on stdin (first line, waits 30 s at most). Where the password comes from is your choice: we don't
 * store it.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnv, setEnvVar } from '@albato/mcp-core/env';

import { fetchToken, resolveAccount, writeEnvFile } from '../src/token.mjs';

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

let fileText = '';
try { fileText = readFileSync(envPath, 'utf8'); }
catch (err) { if (err.code !== 'ENOENT') fail(`cannot read mcp/.env: ${err.message}`); }

const account = process.argv[2];

// The same precedence as the server: the environment over the file. File keys go first, so a name
// already spelled in mcp/.env is the one that gets updated.
const env = { ...parseEnv(fileText), ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)) };
let tokenVar;
let baseUrl;
try { ({ tokenVar, baseUrl } = resolveAccount(env, account)); }
catch (err) { fail(err.message); }

const interactive = Boolean(process.stdin.isTTY);
const email = process.env.ALBATO_EMAIL || (interactive ? await readLine(`Albato email (${baseUrl}): `) : '');
if (!email) fail('no email: type it in, or set ALBATO_EMAIL when running without a terminal');

const password = process.env.ALBATO_PASSWORD
    || (interactive ? await readLine('Password (not shown): ', { hidden: true }) : await readPipedLine());
if (!password) fail(`no password: type it in, set ALBATO_PASSWORD, or pipe it on stdin (waited ${PIPE_TIMEOUT_MS / 1000} s at most)`);

let result;
try { result = await fetchToken({ baseUrl, email, password }); }
catch (err) { fail(err.message); }

try { writeEnvFile(envPath, setEnvVar(fileText, tokenVar, result.token, { ignoreCase: Boolean(account) })); }
catch (err) { fail(`got a token but could not write mcp/.env: ${err.message}`); }

console.log(`  ok   ${tokenVar} updated in mcp/.env (token from ${baseUrl})${result.expires ? `, valid until ${result.expires}` : ''}`);

if (process.env[tokenVar])
    console.log(`  note ${tokenVar} is also set in your environment, and it wins over mcp/.env. Unset it,`
        + ' or the server will keep using the old token');

console.log('       Restart your MCP client so the server picks up the new token, then run: npm run check');
