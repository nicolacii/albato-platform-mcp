/**
 * Assembling the MCP server without a transport, shared by the Builder MCP and the automations MCP.
 *
 * The server knows about tokens (several accounts from .env or one from Bearer), about
 * elicitation (the user's confirmation, bypassing the model) and about turning a tool response into
 * an MCP message. Which tools there are is up to the caller: makeToolset(tokenName, ctx) returns
 * {definitions, handlers} for one account.
 *
 * Handler response: {ok: true, data} or {ok: false, errors: [...]}.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
    CallToolRequestSchema,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { DEFAULT_TOKEN } from './access.mjs';

/** How long to wait for the user's answer in the host's window: by default the SDK waits a minute. */
const ELICIT_TIMEOUT_MS = 10 * 60 * 1000;

/** The tool call the handler runs inside: elicitation must know its request. */
const currentCall = new AsyncLocalStorage();

/**
 * tokens: { name: {token, baseUrl, reloadToken?} } (reloadToken: see AlbatoClient);
 * makeClient({token, baseUrl, reloadToken?}): the account's HTTP client;
 * makeToolset(name, {client, tokenName, elicit}): {definitions, handlers};
 * resources: [{uri, name, description, mimeType, read: () => text}];
 * prompts: {list: () => [...], get: (name, args) => {...}} or null.
 */
export const createMcpServer = ({
    info,
    instructions = '',
    tokens,
    makeClient,
    makeToolset,
    resources = [],
    prompts = null,
}) => {
    const names = Object.keys(tokens);
    if (!names.length) throw new Error('createMcpServer: at least one token is required');

    const primary = names.includes(DEFAULT_TOKEN) ? DEFAULT_TOKEN : names[0];

    // Token names go once into the instructions, not as an enum in every schema.
    const fullInstructions = names.length > 1
        ? `${instructions}\n\nTokens (the token parameter of any tool): ${names.join(', ')}; default ${primary}.`
        : instructions;

    const capabilities = { tools: {}, ...(resources.length ? { resources: {} } : {}), ...(prompts ? { prompts: {} } : {}) };
    const server = new Server(info, { capabilities, instructions: fullInstructions });

    /**
     * The user's confirmation. null means the host doesn't support elicitation, and the tool then goes by confirmed.
     * Bound to the tool call (relatedRequestId), otherwise the request can get lost over HTTP.
     */
    const elicit = async ({ message, title = 'Confirm' }) => {
        if (!server.getClientCapabilities()?.elicitation) return null;

        const answer = await server.elicitInput({
            message,
            requestedSchema: {
                type: 'object',
                properties: { confirm: { type: 'boolean', title } },
                required: ['confirm'],
            },
        }, { relatedRequestId: currentCall.getStore()?.requestId, timeout: ELICIT_TIMEOUT_MS });

        return answer.action === 'accept' && answer.content?.confirm ? 'accept' : 'decline';
    };

    const toolsets = new Map();
    const toolsetFor = (name) => {
        if (!toolsets.has(name))
        {
            const { token, baseUrl, reloadToken } = tokens[name];
            toolsets.set(name, makeToolset(name, {
                client: makeClient({ baseUrl, token, ...(reloadToken ? { reloadToken } : {}) }),
                tokenName: name,
                baseUrl,
                elicit,
            }));
        }
        return toolsets.get(name);
    };

    // The token parameter appears only when there is more than one token.
    const definitions = toolsetFor(primary).definitions.map((tool) => (names.length > 1
        ? {
            ...tool,
            inputSchema: {
                ...tool.inputSchema,
                properties: {
                    ...tool.inputSchema.properties,
                    token: { type: 'string', description: `Token from .env (account), default ${primary}` },
                },
            },
        }
        : tool));

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions }));

    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => currentCall.run(extra, async () => {
        const { token: wanted, ...args } = req.params.arguments ?? {};
        const name = wanted === undefined ? primary : String(wanted).toLowerCase();

        if (!tokens[name])
        {
            return { isError: true, content: [{ type: 'text', text: `no token "${name}". Available: ${names.join(', ')}` }] };
        }

        const handler = toolsetFor(name).handlers[req.params.name];
        if (!handler)
        {
            return { isError: true, content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }] };
        }

        let result;
        try
        {
            result = await handler(args);
        }
        catch (err)
        {
            result = { ok: false, errors: [`exception in tool: ${err.message}`] };
        }

        return toToolResult(result);
    }));

    if (prompts)
    {
        server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: prompts.list() }));
        server.setRequestHandler(GetPromptRequestSchema, async (req) => prompts.get(req.params.name, req.params.arguments ?? {}));
    }

    if (resources.length)
    {
        server.setRequestHandler(ListResourcesRequestSchema, async () => ({
            resources: resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
        }));

        server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
            const resource = resources.find((r) => r.uri === req.params.uri);
            if (!resource) throw new Error(`no resource ${req.params.uri}`);

            return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: await resource.read() }] };
        });
    }

    return { server, definitions, names, primary, toolsetFor };
};

/** Handler response → MCP tool result. No indentation: the model reads the response. */
export const toToolResult = (result) => {
    if (!result?.ok)
    {
        const errors = (result?.errors ?? ['unknown error'])
            .map((e) => (typeof e === 'string' ? e : JSON.stringify(e)))
            .join('\n');

        return { isError: true, content: [{ type: 'text', text: errors }] };
    }

    return { content: [{ type: 'text', text: JSON.stringify(result.data) }] };
};
