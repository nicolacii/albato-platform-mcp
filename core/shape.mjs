/**
 * Small responses: helpers shared by the Builder MCP and the automations MCP.
 *
 * - pick: projection by paths ("steps.app", "fields.name"), so the model takes only what it needs;
 * - trim: long strings and large arrays are cut with a note of how much there was, so that
 *   the model knows it isn't seeing everything and doesn't draw conclusions from the cut;
 * - mask: secrets in raw logs (headers, bodies, query) don't get into the context.
 */

/** Projection by paths: {id} is always kept, arrays are projected element by element. */
export const selectPaths = (item, paths) => {
    const tree = {};

    for (const path of paths)
    {
        let node = tree;
        const parts = String(path).split('.').filter(Boolean);

        parts.forEach((part, i) => {
            if (i === parts.length - 1) node[part] = true;
            else if (node[part] === true) return;
            else node = node[part] ??= {};
        });
    }

    const cut = (value, node) => {
        if (Array.isArray(value)) return value.map((entry) => cut(entry, node));
        if (!value || typeof value !== 'object') return value;

        const out = 'id' in value ? { id: value.id } : {};
        for (const [key, sub] of Object.entries(node))
        {
            if (key in value) out[key] = sub === true ? value[key] : cut(value[key], sub);
        }
        return out;
    };

    return cut(item, tree);
};

/** pick if given, otherwise as is. */
export const applyPick = (item, pick) => (Array.isArray(pick) && pick.length ? selectPaths(item, pick) : item);

/**
 * Trimming: strings longer than maxString keep the beginning and a "truncated, N chars" note; arrays longer
 * than maxItems keep the first elements and {"…": "N more"}. Deeper than maxDepth, a note replaces the contents.
 */
export const trim = (value, { maxString = 300, maxItems = 20, maxDepth = 8 } = {}, depth = 0) => {
    if (typeof value === 'string')
    {
        return value.length > maxString ? `${value.slice(0, maxString)}… [truncated, ${value.length} chars]` : value;
    }
    if (value === null || typeof value !== 'object') return value;
    if (depth >= maxDepth) return Array.isArray(value) ? `[array: ${value.length}]` : '{…}';

    const opts = { maxString, maxItems, maxDepth };
    if (Array.isArray(value))
    {
        const head = value.slice(0, maxItems).map((v) => trim(v, opts, depth + 1));
        return value.length > maxItems ? [...head, { '…': `${value.length - maxItems} more` }] : head;
    }

    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, opts, depth + 1)]));
};

const SECRET_NAME = /(authorization|token|secret|password|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|signature|cookie|session|bearer|x-api-key)/i;
const MASK = '***';

/** "Authorization: Bearer abc" → "Authorization: ***". */
export const maskHeaderLine = (line) => {
    const match = /^([^:]+):\s*(.*)$/.exec(String(line));
    if (!match) return line;
    return SECRET_NAME.test(match[1]) ? `${match[1]}: ${MASK}` : line;
};

/** Secrets in the URL query string. */
export const maskUrl = (url) => String(url ?? '').replace(/([?&])([^=&#]+)=([^&#]*)/g,
    (all, sep, name) => (SECRET_NAME.test(decodeURIComponent(name)) ? `${sep}${name}=${MASK}` : all));

/** Secrets in the body: JSON by keys, form by names, otherwise by the key=value pattern. */
export const maskBody = (body) => {
    if (body === null || body === undefined || body === '') return body;

    const walk = (value) => {
        if (Array.isArray(value)) return value.map(walk);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([k, v]) =>
            [k, SECRET_NAME.test(k) && (typeof v !== 'object' || v === null) ? MASK : walk(v)]));
    };

    if (typeof body === 'object') return walk(body);

    const text = String(body);
    try
    {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return JSON.stringify(walk(parsed));
    }
    catch { /* not JSON */ }

    return text
        .replace(/([?&]|^)([^=&\s]+)=([^&\s]*)/g, (all, sep, name) => (SECRET_NAME.test(name) ? `${sep}${name}=${MASK}` : all))
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${MASK}`);
};
