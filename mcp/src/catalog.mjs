/**
 * Catalog lookups with a per-client cache: app names (partnerId → title) and
 * trigger/action names (triggerActionId → name). An automation and its steps return only ids, and without
 * names the model won't understand what automation it's looking at.
 *
 * Fetched in a batch with the {in: [...]} filter, only the missing ones; built-in tools (filter,
 * Branching…) come from /instruments: they have partnerId 1 and aren't in /partners/trigger-actions/info.
 */

const BATCH = 50;

export const createCatalog = (client) => {
    const partners = new Map();
    const triggerActions = new Map();
    let instruments = null;
    let instrumentsError = null;   // last /instruments failure: an empty Map because of it does not mean "no built-in tools"

    const fill = async (ids, cache, path, idKey, fields, pick) => {
        const missing = [...new Set(ids.filter((id) => id !== null && id !== undefined).map(Number))]
            .filter((id) => !cache.has(id));

        for (let i = 0; i < missing.length; i += BATCH)
        {
            const chunk = missing.slice(i, i + BATCH);
            const res = await client.call({
                verb: 'GET',
                path,
                query: { filter: { [idKey]: { in: chunk } }, fields, 'per-page': BATCH },
            });
            if (!res.ok) continue;
            for (const item of res.data ?? []) cache.set(Number(item[idKey]), pick(item));
        }
    };

    const loadInstruments = async () => {
        if (instruments) return instruments;
        const res = await client.callAll({ verb: 'GET', path: '/instruments' });
        if (!res.ok)
        {
            instrumentsError = `${res.status ? `HTTP ${res.status}` : 'no response'}: ${res.errors?.join('; ') || 'no text'}`;
            return new Map();
        }
        instrumentsError = null;
        instruments = new Map((res.data ?? []).map((i) => [Number(i.id), i]));
        return instruments;
    };

    return {
        /** Fetch names at once: partnerIds and triggerActionIds. */
        async warm({ partnerIds = [], triggerActionIds = [] })
        {
            const tools = await loadInstruments();
            const plain = triggerActionIds.filter((id) => !tools.has(Number(id)));

            await Promise.all([
                fill(partnerIds, partners, '/partners/info', 'partnerId', 'partnerId,title,shortName',
                    (p) => ({ title: p.title ?? null, alias: p.shortName ?? null })),
                fill(plain, triggerActions, '/partners/trigger-actions/info', 'triggerActionId',
                    'triggerActionId,name,isAction,partnerId,hasCredentialWizard,canBeTested',
                    (t) => ({ name: t.name ?? null, isAction: Boolean(t.isAction), partnerId: t.partnerId ?? null,
                        wizard: Boolean(t.hasCredentialWizard), canBeTested: Boolean(t.canBeTested) })),
            ]);
        },

        partner: (id) => partners.get(Number(id)) ?? null,

        /** Trigger/action name; a built-in tool is marked instrument: true. */
        triggerAction(id)
        {
            const tool = instruments?.get(Number(id));
            if (tool) return { name: tool.label ?? null, isAction: true, instrument: true };
            return triggerActions.get(Number(id)) ?? null;
        },

        instruments: loadInstruments,

        /** Why the built-in tools list didn't load (null if it loaded or hasn't been requested yet). */
        instrumentsError: () => instrumentsError,
    };
};

/**
 * Ambiguous app choice: search_catalog found several similar apps (two "Telegram"),
 * and the user must choose. The options are remembered for the session; create_steps doesn't create a step
 * of such an app until its appId arrives in chosenApps: the model skips hints in a response,
 * but not a server refusal.
 */
export const createAppChoices = (state) => {
    const store = state ? (state.appChoices ??= new Map()) : new Map();

    return {
        /** Options from one result set; what the user has already chosen is not reset. */
        offer(alternatives)
        {
            for (const alt of alternatives)
            {
                const id = Number(alt.appId);
                const prev = store.get(id);
                store.set(id, { alternatives, chosen: prev?.chosen ?? false });
            }
        },

        choose: (appIds = []) => { for (const id of appIds) { const e = store.get(Number(id)); if (e) e.chosen = true; } },

        /** null if allowed; otherwise the options the user hasn't chosen from yet. */
        pending: (appId) => {
            const e = store.get(Number(appId));
            return e && !e.chosen ? e.alternatives : null;
        },
    };
};
