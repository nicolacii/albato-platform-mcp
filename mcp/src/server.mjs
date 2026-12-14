#!/usr/bin/env node
/**
 * stdio MCP server over the Albato automations API.
 *
 * Config via env (or mcp/.env):
 *   ALBATO_BASE_URL        default https://api.albato.com
 *   ALBATO_TOKEN           JWT / personal token
 *   ALBATO_TOKEN_<NAME>    tokens of other accounts; tools get a token parameter
 *   ALBATO_BASE_URL_<NAME> API address for that token, if it differs
 *   ALBATO_STATE_DIR       audit log of writes (default mcp/.state)
 *   ALBATO_EXPORT_DIR      where to write run history exports (default mcp/.state/exports)
 */

import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadEnvFile } from '@albato/mcp-core/env';
import { tokensFrom } from '@albato/mcp-core/access';
import { createAudit, createSessionLog, stateDir } from '@albato/mcp-core/state';

import { createBundleServer } from './app.mjs';

const here = dirname(fileURLToPath(import.meta.url));

loadEnvFile(resolve(here, '../.env'));

const tokens = tokensFrom();
if (!Object.keys(tokens).length)
{
    console.error(
        'ALBATO_TOKEN is not set. Put it in mcp/.env as the line ALBATO_TOKEN=<token> ' +
        'or set it in the MCP client env. Never put it in code or in the repository.',
    );
    process.exit(1);
}

const dir = stateDir(resolve(here, '..'));
const state = { audit: createAudit(join(dir, 'audit.jsonl')), session: createSessionLog() };

// Run history export goes to a file next to the server (in remote mode there are no files; the rows come in the response).
const exportDir = process.env.ALBATO_EXPORT_DIR ?? join(dir, 'exports');

const { server, definitions, names } = createBundleServer({ tokens, state, exportDir });

console.error(`albato-bundles MCP: ${definitions.length} tools, tokens: ${names.join(', ')}`);

await server.connect(new StdioServerTransport());
