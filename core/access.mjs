/**
 * Tokens from .env: ALBATO_TOKEN is the main one, plus any number of named ALBATO_TOKEN_<NAME>,
 * one per account. Each token sees only its own account, so there is no separate
 * write ban: other accounts' apps are simply invisible to the token.
 *
 * The tokens themselves never get into tool responses or the audit log, only the name.
 */

import { readFileSync } from 'node:fs';

import { loadEnvFile, parseEnv } from './env.mjs';

export const DEFAULT_TOKEN = 'default';

// The name after ALBATO_TOKEN_ can be in any case: ALBATO_TOKEN_PARTNER and ALBATO_TOKEN_partner are the same.
const TOKEN_VAR = /^ALBATO_TOKEN_([A-Za-z0-9_]+)$/;

/** Tokens from the environment: { default: {token, baseUrl}, second: {...} }. */
export const tokensFrom = (env = process.env) => {
    const tokens = {};
    // Default: https://api.albato.com.
    const defaultBase = env.ALBATO_BASE_URL ?? 'https://api.albato.com';

    if (env.ALBATO_TOKEN) tokens[DEFAULT_TOKEN] = { token: env.ALBATO_TOKEN, baseUrl: defaultBase };

    for (const [key, value] of Object.entries(env))
    {
        const match = TOKEN_VAR.exec(key);
        if (!match || !value) continue;

        const name = match[1].toLowerCase();
        tokens[name] = { token: value, baseUrl: env[`ALBATO_BASE_URL_${match[1]}`] ?? defaultBase };
    }

    return tokens;
};

/**
 * Lets the server pick up a token refreshed in mcp/.env without a restart (npm run token).
 * Only tokens that came from the file get a reloadToken: one set in the MCP client config or the shell
 * wins over the file, and a re-read must not quietly change that. fromFile: the variable names
 * loadEnvFile applied; readFile: () => the file parsed now ({} if it can't be read).
 */
export const withFileReload = (tokens, { fromFile, readFile }) => {
    const out = { ...tokens };

    for (const key of fromFile)
    {
        const match = TOKEN_VAR.exec(key);
        const name = key === 'ALBATO_TOKEN' ? DEFAULT_TOKEN : match?.[1].toLowerCase();
        if (!out[name]) continue;

        out[name] = { ...out[name], reloadToken: () => readFile()[key] || null };
    }

    return out;
};

/**
 * Startup of the stdio server: mcp/.env into env, tokens from env, and file tokens re-readable after a
 * refresh. A new token name added to the file later is not picked up: that needs a restart.
 */
export const tokensFromEnvFile = (envPath, env = process.env) => {
    const fromFile = loadEnvFile(envPath, env);
    const readFile = () => {
        try { return parseEnv(readFileSync(envPath, 'utf8')); }
        catch { return {}; }
    };
    return withFileReload(tokensFrom(env), { fromFile, readFile });
};
