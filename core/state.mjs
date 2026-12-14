/**
 * Server state that outlives a single call, shared by the Builder MCP and the automations MCP.
 *
 * - Audit log of writes in JSON Lines next to the server: who changed what and when.
 *   It holds no tokens, only the token name from .env.
 * - Session log, in process memory: what this server has written so far. The automations MCP
 *   uses it to tell which automations are "its own" (created by the agent in this session).
 * - Shelf with a time to live, for short-lived things: runs, plans, pending items.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** How long short-lived items live. */
export const TTL_MS = 30 * 60 * 1000;

/** Keys whose values never get into the audit log. */
const SECRET_KEY = /token|secret|password|passwd|authorization|api[_-]?key|access[_-]?key|private/i;

/** A copy without secrets: people read the audit log, tokens don't belong there. */
export const redact = (value, depth = 0) => {
    if (depth > 8 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
        [k, SECRET_KEY.test(k) && v !== null && typeof v !== 'object' ? '***' : redact(v, depth + 1)]));
};

export const createAudit = (path) => ({
    write: (entry) => {
        if (!path) return;
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...redact(entry) })}\n`);
    },
});

/** Writes of this session: {kind, id, ...}. A sequence number, not a time. */
export const createSessionLog = () => {
    const writes = [];
    let seq = 0;

    return {
        record: (entry) => { seq += 1; writes.push({ at: Date.now(), ...entry, seq }); },
        mark: () => seq,
        /** ids of entities of the given kind touched in the session. */
        touched: (kind) => new Set(writes.filter((w) => w.kind === kind && w.id !== undefined)
            .map((w) => String(w.id))),
        size: () => writes.length,
    };
};

/** A store with a time to live. */
export const createShelf = (prefix, { ttl = TTL_MS, now = () => Date.now() } = {}) => {
    const items = new Map();
    let counter = 0;

    const sweep = () => {
        for (const [id, item] of items) if (item.expiresAt < now()) items.delete(id);
    };

    return {
        put: (value) => {
            sweep();
            counter += 1;
            const id = `${prefix}_${now().toString(36)}${counter.toString(36)}`;
            items.set(id, { ...value, id, expiresAt: now() + ttl });
            return items.get(id);
        },
        get: (id) => {
            sweep();
            return items.get(id) ?? null;
        },
        values: () => {
            sweep();
            return [...items.values()];
        },
    };
};

export const stateDir = (base, env = process.env) => env.ALBATO_STATE_DIR ?? join(base, '.state');
