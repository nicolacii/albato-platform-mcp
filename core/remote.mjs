/**
 * Remote mode: MCP over Streamable HTTP, the server acts on behalf of whoever's token came in.
 * Shared by the Builder MCP and the automations MCP; openServer decides which server it is.
 *
 * The Albato token comes in Authorization: Bearer. We identify the user by it through
 * /user/profile: the same call answers 401 to an expired or invalid token. The answer is cached
 * briefly.
 *
 * Each connection gets its own MCP session: its own server (elicitation goes through it) and
 * its own state. Another user's session is invisible: 404, as if it didn't exist.
 */

import { createHash, randomUUID } from 'node:crypto';

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { AlbatoClient } from './client.mjs';
import { TTL_MS } from './state.mjs';

const IDENTITY_TTL_MS = 5 * 60 * 1000;
const BODY_LIMIT = '4mb';
const LOCALHOST = ['127.0.0.1', 'localhost', '::1'];

const fingerprint = (token) => createHash('sha256').update(token).digest('hex');

/** Identification by token through the API: {userId} or null if the token is not accepted. */
export const identifyByProfile = ({ baseUrl, makeClient = (account) => new AlbatoClient(account) }) =>
    async (token) => {
        const res = await makeClient({ baseUrl, token }).call({ verb: 'GET', path: '/user/profile' });
        const userId = res.ok ? res.data?.userId : undefined;

        return userId === undefined || userId === null ? null : { userId: String(userId) };
    };

const rpcError = (res, status, message, headers = {}) => {
    res.status(status).set(headers).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
};

/**
 * openServer({tokens, identity}) → { server }: an MCP server for one session.
 * identify(token) → {userId} | null: identification; replaced in tests.
 */
export const createRemoteApp = ({
    baseUrl,
    openServer,
    identify = identifyByProfile({ baseUrl }),
    host = '127.0.0.1',
    allowedHosts,
    sessionTtl = TTL_MS,
    now = () => Date.now(),
    log = console.error,
}) => {
    const app = express();
    app.use(express.json({ limit: BODY_LIMIT }));

    if (allowedHosts?.length) app.use(hostHeaderValidation(allowedHosts));
    else if (LOCALHOST.includes(host)) app.use(localhostHostValidation());

    const sessions = new Map();
    const identities = new Map();

    const whoIs = async (token) => {
        const key = fingerprint(token);
        const cached = identities.get(key);
        if (cached && cached.until > now()) return cached.identity;

        const identity = await identify(token);
        if (identity) identities.set(key, { identity, until: now() + IDENTITY_TTL_MS });
        else identities.delete(key);

        return identity;
    };

    const open = async (token, identity) => {
        const tokens = { [`user-${identity.userId}`]: { token, baseUrl } };
        const { server } = openServer({ tokens, identity });

        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
                sessions.set(id, { transport, server, userId: identity.userId, lastSeen: now() });
                log(`session ${id.slice(0, 8)} opened: user ${identity.userId}`);
            },
        });

        transport.onclose = () => {
            if (transport.sessionId && sessions.delete(transport.sessionId))
            {
                log(`session ${transport.sessionId.slice(0, 8)} closed`);
            }
        };

        await server.connect(transport);
        return transport;
    };

    app.all('/mcp', async (req, res) => {
        const [scheme, token] = String(req.headers.authorization ?? '').split(' ');

        if (scheme?.toLowerCase() !== 'bearer' || !token)
        {
            rpcError(res, 401, 'an Albato token is required in the Authorization header: Bearer <token>',
                { 'WWW-Authenticate': 'Bearer' });
            return;
        }

        let identity;
        try
        {
            identity = await whoIs(token);
        }
        catch (err)
        {
            rpcError(res, 502, `could not verify the token with the Albato API: ${err.message}`);
            return;
        }

        if (!identity)
        {
            rpcError(res, 401, 'the token was not accepted by the Albato API: expired or from another API host',
                { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
            return;
        }

        const sessionId = req.headers['mcp-session-id'];

        try
        {
            if (sessionId)
            {
                const session = sessions.get(sessionId);
                if (!session || session.userId !== identity.userId)
                {
                    rpcError(res, 404, 'session not found: start a new one');
                    return;
                }

                session.lastSeen = now();
                await session.transport.handleRequest(req, res, req.body);
                return;
            }

            if (req.method !== 'POST' || !isInitializeRequest(req.body))
            {
                rpcError(res, 400, 'no Mcp-Session-Id header: call initialize first');
                return;
            }

            const transport = await open(token, identity);
            await transport.handleRequest(req, res, req.body);
        }
        catch (err)
        {
            log(`error handling an MCP request: ${err.message}`);
            if (!res.headersSent) rpcError(res, 500, 'internal server error');
        }
    });

    app.get('/health', (req, res) => {
        res.json({ ok: true, sessions: sessions.size });
    });

    const sweep = async () => {
        const stale = [...sessions.values()].filter((s) => now() - s.lastSeen > sessionTtl);
        await Promise.all(stale.map((s) => s.transport.close()));
        return stale.length;
    };

    const closeAll = () => Promise.all([...sessions.values()].map((s) => s.transport.close()));

    return { app, sessions, sweep, closeAll };
};

/** Host check at startup: an external address without a host list is open to DNS rebinding. */
export const httpSettings = (env = process.env) => {
    const host = env.MCP_HTTP_HOST ?? '127.0.0.1';
    const port = Number(env.MCP_HTTP_PORT ?? 8787);
    const allowedHosts = env.MCP_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean);
    const unsafe = !LOCALHOST.includes(host) && !allowedHosts?.length;

    return { host, port, allowedHosts, unsafe };
};
