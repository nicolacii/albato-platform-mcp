#!/usr/bin/env node
/**
 * Health check: `npm run check`.
 *
 * Starts the server with a real MCP client over stdio and walks the whole path:
 * handshake, tool list, token and environment, workspace and space tree, automation count.
 * Read-only. Safe to run as often as you like.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const server = resolve(here, '../src/server.mjs');

const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg, hint) => {
    console.log(`  FAIL ${msg}`);
    if (hint) console.log(`       ${hint}`);
};

// Matches the network-failure messages of core/client.mjs.
const hintFor = (text) => (/401|403|token|Unauthorized/i.test(text)
    ? 'looks like the token: expired or from a different environment. Update ALBATO_TOKEN in mcp/.env'
    : /network error/i.test(text)
        ? `the API is unreachable from this machine. Check ALBATO_BASE_URL (now ${process.env.ALBATO_BASE_URL ?? 'default'})`
        : null);

const client = new Client({ name: 'albato-bundles-check', version: '1.0.0' }, { capabilities: {} });
const transport = new StdioClientTransport({ command: process.execPath, args: [server], env: process.env, stderr: 'pipe' });

let notes = '';
console.log('albato-bundles: checking the client → server → API chain\n');

try
{
    await client.connect(transport);
    transport.stderr?.on('data', (chunk) => { notes += chunk.toString(); });
}
catch (err)
{
    bad('the server did not start', err.message);
    console.log('\nServer output:\n' + (notes.trim() || '(empty)'));
    process.exit(1);
}

ok(`server responds: ${JSON.stringify(client.getServerVersion())}`);

const { tools } = await client.listTools();
ok(`tools available: ${tools.length}`);

const { resources } = await client.listResources();
ok(`resources: ${resources.length} (albato://docs/…)`);

const { prompts } = await client.listPrompts();
ok(`prompts: ${prompts.map((p) => p.name).join(', ')}`);

const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    return { error: Boolean(res.isError), text, data: res.isError ? null : JSON.parse(text) };
};

let failed = false;

const ws = await call('list_workspaces');
if (ws.error)
{
    failed = true;
    bad('list_workspaces failed: ' + ws.text.split('\n')[0], hintFor(ws.text));
}
else
{
    const spaces = ws.data.workspaces.flatMap((w) => w.spaces.map((s) => ({ ...s, workspace: w.title })));
    ok(`workspaces: ${ws.data.workspaces.length}, spaces: ${spaces.length}`);
    for (const w of ws.data.workspaces)
    {
        console.log(`       ${w.id} "${w.title}": spaces ${w.spaces.map((s) => `${s.id} "${s.title}"`).join(', ') || 'none'}` +
            `${w.rawLogs ? ', raw logs enabled' : ''}`);
    }

    const bundles = await call('get_bundles', { perPage: 1 });
    if (bundles.error)
    {
        failed = true;
        bad('get_bundles failed: ' + bundles.text.split('\n')[0], hintFor(bundles.text));
    }
    else
    {
        ok(`automations in the account: ${bundles.data.total ?? bundles.data.bundles.length}`);
        const first = bundles.data.bundles[0];
        if (first) console.log(`       for example: ${first.id} — ${first.title} (${first.status})`);
    }
}

await client.close();

if (notes.trim()) console.log('\nThe server reported:\n  ' + notes.trim().split('\n').join('\n  '));

console.log(failed ? '\nResult: the chain is broken, see above.' : '\nResult: all good. The server is ready to connect to an MCP client.');
process.exit(failed ? 1 : 0);
