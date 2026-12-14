/**
 * Reading mcp/.env.
 *
 * The file is created by hand, and on Windows people write it in PowerShell syntax
 * (`$env:ALBATO_TOKEN="..."`), while on POSIX it's plain `KEY=value`. We understand both:
 * the user shouldn't have to guess which one is right.
 *
 * Whatever is already set in the environment is left alone: the MCP client config and `export`
 * in the shell take precedence over the file, otherwise you couldn't switch the API host temporarily.
 */

import { readFileSync } from 'node:fs';

const LINE = /^\s*(?:export\s+)?(?:\$env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

/** Parses .env text into an object. Comments and junk lines are silently skipped. */
export const parseEnv = (text) => {
    const out = {};

    for (const line of text.split(/\r?\n/))
    {
        if (!line.trim() || line.trim().startsWith('#')) continue;

        const match = LINE.exec(line);
        if (!match) continue;

        const [, name, raw] = match;
        const quoted = /^(["'])(.*)\1$/s.exec(raw);
        out[name] = quoted ? quoted[2] : raw;
    }

    return out;
};

/**
 * Merges .env into process.env. Returns the names of the applied variables;
 * they show where the server got its token when something doesn't add up.
 */
export const loadEnvFile = (path, env = process.env) => {
    let text;
    try
    {
        text = readFileSync(path, 'utf8');
    }
    catch
    {
        return [];
    }

    const applied = [];
    for (const [name, value] of Object.entries(parseEnv(text)))
    {
        if (env[name] !== undefined && env[name] !== '') continue;

        env[name] = value;
        applied.push(name);
    }

    return applied;
};
