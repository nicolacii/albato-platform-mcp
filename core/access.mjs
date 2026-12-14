/**
 * Tokens from .env: ALBATO_TOKEN is the main one, plus any number of named ALBATO_TOKEN_<NAME>,
 * one per account. Each token sees only its own account, so there is no separate
 * write ban: other accounts' apps are simply invisible to the token.
 *
 * The tokens themselves never get into tool responses or the audit log, only the name.
 */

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
