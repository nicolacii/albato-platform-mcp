/**
 * Automations API client: core + "workspace → space" context.
 *
 * Automations live in a space: the bundle controllers use WorkspaceBehaviour + SpaceBehaviour.
 * - WorkspaceId: without the header the backend takes the user's single OWN workspace; with two
 *   own ones it returns 400 Invalid Workspace ID.
 * - SpaceId: without the header the backend picks the space only if the user has access to a single
 *   space of the workspace; otherwise 400 Invalid Space ID.
 *
 * So the client reads the tree of accessible spaces itself and sets both headers:
 * - one workspace and one space: silently;
 * - a request about an automation (bundleId): the automation's space; probe all spaces, remember it;
 *   get_bundles learns the automations' spaces for free;
 * - an explicitly given workspaceId/spaceId takes precedence.
 * Where a space can't be chosen, the tool asks the model for it (scopeFor → an error with a list).
 */

import { AlbatoClient } from '@albato/mcp-core/client';

export const WORKSPACE_HEADER = 'WorkspaceId';
export const SPACE_HEADER = 'SpaceId';

/** Paths outside a workspace: they are how you find out which workspaces exist. */
const NO_CONTEXT = [/^\/workspaces$/, /^\/user\/profile$/];
/** Workspace paths without a space: the space tree. */
const WORKSPACE_ONLY = /^\/workspaces\/:?\w+/;

const asId = (value) => (value === undefined || value === null || value === '' ? null : Number(value));

/** The native workspace is the earliest of the user's own (for newer accounts its id doesn't match the user id). */
const nativeOf = (list, userId) => {
    const own = list.filter((w) => userId !== null && String(w.ownerId) === String(userId));
    const pool = own.length ? own : list;
    return [...pool].sort((a, b) => String(a.dateCreated).localeCompare(String(b.dateCreated)))[0];
};

export class BundleClient extends AlbatoClient
{
    constructor(options)
    {
        super(options);
        /** Tree promise: { workspaces: [{id, title, ..., spaces: [...]}], native } | null */
        this.treePromise = null;
        /** bundleId → {workspaceId, spaceId} or the lookup Promise */
        this.bundleSpaces = new Map();
    }

    /** A fresh token may be of another account: its workspaces and spaces are looked up again. */
    tokenChanged()
    {
        this.treePromise = null;
        this.bundleSpaces.clear();
    }

    /**
     * The tree of accessible workspaces and spaces, once per client. Workspace flags (raw logs)
     * come from here too: they arrive in GET /workspaces.
     */
    tree({ refresh = false } = {})
    {
        if (refresh) this.treePromise = null;

        this.treePromise ??= (async () => {
            const res = await this.callAll({ verb: 'GET', path: '/workspaces', headers: {} , noContext: true });
            if (!res.ok)
            {
                this.treePromise = null;
                return { ok: false, errors: res.errors, status: res.status };
            }

            const list = (Array.isArray(res.data) ? res.data : [])
                .filter((w) => Number.isFinite(Number(w?.id)))
                .map((w) => ({
                    id: Number(w.id),
                    title: w.title ?? null,
                    ownerId: w.ownerId ?? null,
                    dateCreated: w.dateCreated ?? null,
                    hasAccessToRawBundleEventLogs: rawLogsFlag(w),
                    ...(w.wlPartnerId ? { wlPartnerId: w.wlPartnerId } : {}),
                    // Time zone in minutes from UTC (180 is UTC+3); the backend splits statistics into days by it.
                    timezone: Number.isFinite(Number(w.timezone)) ? Number(w.timezone) : 0,
                }));

            const workspaces = await Promise.all(list.map(async (w) => {
                const spaces = await this.call({
                    verb: 'GET',
                    path: '/workspaces/:workspaceId/spaces/own',
                    params: { workspaceId: w.id },
                    noContext: true,
                    headers: { [WORKSPACE_HEADER]: w.id },
                });

                return {
                    ...w,
                    spaces: spaces.ok && Array.isArray(spaces.data)
                        ? spaces.data.filter((s) => !s.dateDeleted)
                            .map((s) => ({ id: Number(s.id), title: s.title ?? s.name ?? null }))
                        : [],
                    ...(spaces.ok ? {} : { spacesError: spaces.errors }),
                };
            }));

            let native = workspaces[0]?.id ?? null;
            if (workspaces.length > 1)
            {
                const profile = await this.call({ verb: 'GET', path: '/user/profile', noContext: true });
                native = nativeOf(workspaces, profile.ok ? profile.data?.userId ?? null : null)?.id ?? native;
            }

            return { ok: true, workspaces, native };
        })();

        return this.treePromise;
    }

    /** All spaces as a flat list: [{workspaceId, workspaceTitle, spaceId, spaceTitle}]. */
    async spaces()
    {
        const tree = await this.tree();
        if (!tree.ok) return [];

        return tree.workspaces.flatMap((w) => w.spaces.map((s) => ({
            workspaceId: w.id, workspaceTitle: w.title, spaceId: s.id, spaceTitle: s.title,
        })));
    }

    /** The workspace's time zone offset in minutes. */
    async timezoneOffset(workspaceId)
    {
        const tree = await this.tree();
        if (!tree.ok) return 0;
        return tree.workspaces.find((w) => w.id === Number(workspaceId))?.timezone ?? 0;
    }

    /** Remember where an automation is; get_bundles learns this for free. */
    rememberBundle(bundleId, scope)
    {
        this.bundleSpaces.set(String(bundleId), { workspaceId: scope.workspaceId, spaceId: scope.spaceId });
    }

    /** The automation's space: probe GET /bundle?filter[id]=… in all spaces at once. */
    async locateBundle(bundleId)
    {
        const key = String(bundleId);
        if (!this.bundleSpaces.has(key))
        {
            const search = (async () => {
                const all = await this.spaces();
                if (all.length <= 1)
                {
                    const only = all[0] ?? null;
                    return only ? { workspaceId: only.workspaceId, spaceId: only.spaceId } : null;
                }

                const found = await Promise.all(all.map(async (s) => {
                    const res = await this.call({
                        verb: 'GET',
                        path: '/bundle',
                        query: { filter: { id: bundleId }, 'per-page': 1 },
                        scope: s,
                    });
                    return res.ok && Array.isArray(res.data) && res.data.some((b) => String(b.id) === key) ? s : null;
                }));

                const hit = found.find(Boolean);
                return hit ? { workspaceId: hit.workspaceId, spaceId: hit.spaceId } : null;
            })();

            this.bundleSpaces.set(key, search);
            const result = await search;
            if (result) this.bundleSpaces.set(key, result);
            else this.bundleSpaces.delete(key);
            return result;
        }

        return this.bundleSpaces.get(key);
    }

    /**
     * Request context for a tool: {ok, workspaceId, spaceId} or {ok:false, errors, choices}.
     * Order: explicit spaceId → the automation's space → the only space → (if required: false)
     * the only workspace without a space.
     */
    async scopeFor({ spaceId, workspaceId, bundleId, required = true } = {})
    {
        const tree = await this.tree();
        if (!tree.ok)
        {
            return { ok: false, errors: [`could not read workspaces: ${tree.errors?.join('; ')}`] };
        }

        const all = await this.spaces();

        if (asId(spaceId) !== null)
        {
            const hit = all.find((s) => s.spaceId === asId(spaceId)
                && (asId(workspaceId) === null || s.workspaceId === asId(workspaceId)));
            if (!hit)
            {
                return {
                    ok: false,
                    errors: [`space ${spaceId} is not among the accessible ones. Available: ${describeSpaces(all)}`],
                    choices: all,
                };
            }
            return { ok: true, workspaceId: hit.workspaceId, spaceId: hit.spaceId };
        }

        if (asId(bundleId) !== null)
        {
            const found = await this.locateBundle(bundleId);
            if (found) return { ok: true, ...found };
            return { ok: false, errors: [`automation ${bundleId} was not found in any accessible space (${describeSpaces(all)})`] };
        }

        const pool = asId(workspaceId) === null ? all : all.filter((s) => s.workspaceId === asId(workspaceId));
        if (pool.length === 1) return { ok: true, workspaceId: pool[0].workspaceId, spaceId: pool[0].spaceId };

        if (!required)
        {
            const ws = asId(workspaceId) ?? (tree.workspaces.length === 1 ? tree.workspaces[0].id : tree.native);
            return { ok: true, workspaceId: ws, spaceId: null };
        }

        if (!pool.length)
        {
            return { ok: false, errors: ['the account has no accessible spaces: there is nowhere to look for automations'] };
        }

        return {
            ok: false,
            errors: [`there are several spaces; specify spaceId. Available: ${describeSpaces(pool)}`],
            choices: pool,
        };
    }

    /**
     * Request headers. Tools pass scope explicitly ({workspaceId, spaceId}); without it they get
     * the workspace/space if there is only one, otherwise no headers (the backend will say so itself).
     */
    async contextFor(req)
    {
        if (req.noContext || NO_CONTEXT.some((re) => re.test(req.path))) return {};
        if (req.scope) return scopeHeaders(req.scope);
        if (WORKSPACE_ONLY.test(req.path)) return {};

        const scope = await this.scopeFor({ bundleId: req.bundleId, required: false });
        return scope.ok ? scopeHeaders(scope) : {};
    }

    /** One request in every space: [{scope, res}]. */
    async inEverySpace(req, { all = true } = {})
    {
        const spaces = await this.spaces();
        const run = (s) => (all ? this.callAll({ ...req, scope: s }) : this.call({ ...req, scope: s }));

        return Promise.all(spaces.map(async (s) => ({ scope: s, res: await run(s) })));
    }
}

export const scopeHeaders = (scope) => ({
    ...(asId(scope?.workspaceId) === null ? {} : { [WORKSPACE_HEADER]: scope.workspaceId }),
    ...(asId(scope?.spaceId) === null ? {} : { [SPACE_HEADER]: scope.spaceId }),
});

export const describeSpaces = (spaces) => (spaces.length
    ? spaces.map((s) => `${s.spaceId} "${s.spaceTitle ?? '?'}" (workspace ${s.workspaceId} "${s.workspaceTitle ?? '?'}")`).join(', ')
    : 'none');

/**
 * The workspace's raw logs flag: look both at the root of the /workspaces response and in nested settings objects.
 */
export const rawLogsFlag = (workspace) => {
    const candidates = [
        workspace?.hasAccessToRawBundleEventLogs,
        workspace?.settings?.hasAccessToRawBundleEventLogs,
        workspace?.features?.hasAccessToRawBundleEventLogs,
        workspace?.permissions?.hasAccessToRawBundleEventLogs,
    ];
    const value = candidates.find((v) => v !== undefined && v !== null);
    return value === undefined ? null : Boolean(value);
};
