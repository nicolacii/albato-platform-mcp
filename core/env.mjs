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

/**
 * Sets one variable in .env text and returns the new text. Everything else stays as it was:
 * comments, other variables, line endings. Every line that defines the variable (in either syntax)
 * is replaced by one line in place of the first; the rest are dropped, because parseEnv takes the
 * last one and a leftover duplicate would quietly win. An `export ` prefix is kept.
 * ignoreCase: match the name in any case and keep the spelling already in the file (the server reads
 * ALBATO_TOKEN_<name> in any case and looks up ALBATO_BASE_URL_<name> by that same spelling).
 * If the variable isn't there, the line is appended at the end.
 */
export const setEnvVar = (text, name, value, { ignoreCase = false } = {}) => {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text === '' ? [] : text.split(/\r?\n/);
    const same = (other) => (ignoreCase ? other.toUpperCase() === name.toUpperCase() : other === name);

    let placed = false;
    const out = [];
    for (const current of lines)
    {
        const match = !current.trim().startsWith('#') && LINE.exec(current);
        if (match && same(match[1]))
        {
            if (!placed)
            {
                const exported = /^\s*export\s+/.test(current) ? 'export ' : '';
                out.push(`${exported}${match[1]}=${value}`);
            }
            placed = true;
            continue;
        }
        out.push(current);
    }

    if (!placed)
    {
        const line = `${name}=${value}`;
        // Keep the file's trailing newline where it was: append before it, not after.
        if (out.length && out[out.length - 1] === '') out.splice(out.length - 1, 0, line);
        else out.push(line);
    }

    let result = out.join(eol);
    if (!result.endsWith(eol)) result += eol;
    return result;
};
