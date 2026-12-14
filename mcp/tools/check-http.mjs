#!/usr/bin/env node
/**
 * Remote mode check: `npm run check:http`.
 *
 * Starts src/http.mjs on a free local port, connects a real MCP client over
 * Streamable HTTP with the token from mcp/.env in Authorization: Bearer and walks the whole path:
 * initialize → tool and prompt list → list_workspaces → get_bundles. Read-only.
 * The token goes only to localhost, to the server itself, which passes it on to the Albato API.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { loadEnvFile } from '@albato/mcp-core/env';

const here = dirname(fileURLToPath(import.meta.url));
loadEnvFile(resolve(here, '../.env'));

const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg) => { console.log(`  FAIL ${msg}`); process.exitCode = 1; };

const token = process.env.ALBATO_TOKEN;
if (!token) { bad('no ALBATO_TOKEN in mcp/.env'); process.exit(1); }

const port = await new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => done(p)); });
});

console.log(`albato-bundles: checking remote mode at http://127.0.0.1:${port}/mcp\n`);

const child = spawn(process.execPath, [resolve(here, '../src/http.mjs')], {
    env: { ...process.env, MCP_HTTP_HOST: '127.0.0.1', MCP_HTTP_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
});
let notes = '';
child.stderr.on('data', (chunk) => { notes += chunk.toString(); });

const stop = () => new Promise((done) => { child.once('exit', done); child.kill(); });

try
{
    // Wait until the server says it is listening: its startup line contains the /mcp address.
    const listening = (text) => text.includes(`http://127.0.0.1:${port}/mcp`);
    const deadline = Date.now() + 10_000;
    while (!listening(notes) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (!listening(notes)) throw new Error(`the server did not start: ${notes.trim() || 'no output'}`);
    ok(notes.trim().split('\n').find(listening));

    const url = new URL(`http://127.0.0.1:${port}/mcp`);

    const anon = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (anon.status === 401) ok('without a token: 401');
    else bad(`without a token the response is ${anon.status}, expected 401`);

    const client = new Client({ name: 'albato-bundles-check-http', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await client.connect(transport);
    ok(`session ${transport.sessionId?.slice(0, 8)}…, server ${JSON.stringify(client.getServerVersion())}`);

    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    ok(`tools: ${tools.length}, no token parameter: ${tools.every((t) => !('token' in (t.inputSchema.properties ?? {})))}; prompts: ${prompts.map((p) => p.name).join(', ')}`);

    const text = async (name, args) => {
        const res = await client.callTool({ name, arguments: args });
        const body = (res.content ?? []).map((c) => c.text ?? '').join('\n');
        if (res.isError) throw new Error(`${name}: ${body.split('\n')[0]}`);
        return JSON.parse(body);
    };

    const ws = await text('list_workspaces', {});
    ok(`workspaces: ${ws.workspaces.length}, spaces: ${ws.workspaces.reduce((n, w) => n + w.spaces.length, 0)}`);

    const bundles = await text('get_bundles', { perPage: 1 });
    ok(`automations: ${bundles.total}`);

    await transport.terminateSession();
    await client.close();
    ok('session closed');
}
catch (err)
{
    bad(err.message);
}
finally
{
    await stop();
}

console.log(process.exitCode ? '\nResult: remote mode does not work, see above.' : '\nResult: remote mode works.');
