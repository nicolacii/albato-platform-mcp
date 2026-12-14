#!/usr/bin/env node
/**
 * Automations MCP over Streamable HTTP: remote mode. Each user comes with their own
 * Albato token in Authorization: Bearer, so this mode needs no tokens in .env.
 *
 * Config via env:
 *   ALBATO_BASE_URL     API address (default https://api.albato.com)
 *   MCP_HTTP_HOST       address (default 127.0.0.1)
 *   MCP_HTTP_PORT       port (default 8787)
 *   MCP_ALLOWED_HOSTS   allowed Host values, comma-separated; required when not listening on localhost
 *   ALBATO_STATE_DIR    audit log of writes (default mcp/.state)
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { loadEnvFile } from '@albato/mcp-core/env';
import { createAudit, createSessionLog, stateDir } from '@albato/mcp-core/state';
import { createRemoteApp, httpSettings } from '@albato/mcp-core/remote';

import { createBundleServer } from './app.mjs';

const here = dirname(fileURLToPath(import.meta.url));

loadEnvFile(resolve(here, '../.env'));

// Default: https://api.albato.com.
const baseUrl = process.env.ALBATO_BASE_URL ?? 'https://api.albato.com';
const { host, port, allowedHosts, unsafe } = httpSettings();

if (unsafe)
{
    console.error(`MCP_HTTP_HOST=${host} without MCP_ALLOWED_HOSTS: the server is open to DNS rebinding. ` +
        'List in MCP_ALLOWED_HOSTS the host names clients use to reach it, comma-separated.');
    process.exit(1);
}

const audit = createAudit(join(stateDir(resolve(here, '..')), 'audit.jsonl'));

const { app, sweep, closeAll } = createRemoteApp({
    baseUrl,
    host,
    allowedHosts,
    openServer: ({ tokens }) => createBundleServer({ tokens, state: { audit, session: createSessionLog() } }),
});

const timer = setInterval(() => { sweep().catch((err) => console.error(`session cleanup: ${err.message}`)); }, 60_000);
timer.unref();

const listener = app.listen(port, host, () => {
    console.error(`albato-bundles MCP over HTTP: http://${host}:${port}/mcp, API ${baseUrl}`);
});

const stop = async () => {
    clearInterval(timer);
    await closeAll();
    listener.close(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
