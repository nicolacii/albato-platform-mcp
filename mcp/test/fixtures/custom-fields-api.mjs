/**
 * Fake of writing a step with static custom fields — like the backend:
 * customFields {v, rs} replaces the fields entirely and is parsed before data; a value for an unknown key — 400.
 * GET response — like the API: fields are variables with isCustomized and field.group, an array of objects is a row section.
 */

export const cfVar = (group, name, code, value = null, valueType = 1) =>
    ({ name: code, label: name, type: valueType, value, isCustomized: true, field: { code, name, valueType, formatCfg: {}, children: [], group } });

export const cfArray = (group, name, code, children) => ({
    name: code, label: name, isCustomized: true,
    field: { code, name, valueType: 99, formatCfg: {}, group, children: children.map((c) => ({ code: c.code, name: c.name, valueType: c.valueType ?? 1, formatCfg: {}, children: [] })) },
    variables: children.map((c) => cfVar(group, c.name, c.code, c.value ?? null, c.valueType ?? 1)),
});

const allVars = (ta) => [...(ta.variables ?? []), ...(ta.rowSections ?? []).flatMap((s) => s.variables ?? [])];

/** Apply PUT /bundle/data/:id to a step. Returns an error text or null. */
export const applyStepPut = (step, body) => {
    const ta = step.triggerAction;
    if (body.customFields)
    {
        const { v, rs } = body.customFields;
        if (!v || !rs) return 'customFields: the old format without v and rs will erase row sections';
        const values = new Map(allVars(ta).map((x) => [x.name, x.value]));
        const keep = (ta.variables ?? []).filter((x) => !x.field);
        const sections = (ta.rowSections ?? []).filter((s) => !s.field);

        ta.variables = [...keep];
        const arrays = [];
        for (const [group, list] of Object.entries(v))
        {
            for (const f of list)
            {
                if (f.valueType === 99) arrays.push(cfArray(group, f.name, f.code, f.children.map((c) => ({ ...c, value: values.get(c.code) ?? null }))));
                else ta.variables.push(cfVar(group, f.name, f.code, values.get(f.code) ?? null, f.valueType));
            }
        }
        for (const s of sections)
        {
            if (!s.customFieldGroups?.length) continue;
            const groups = rs[s.name]?.v ?? {};
            s.variables = [
                ...(s.variables ?? []).filter((x) => !x.field),
                ...Object.entries(groups).flatMap(([group, list]) => list.map((f) => cfVar(group, f.name, f.code, values.get(f.code) ?? null, f.valueType))),
            ];
        }
        ta.rowSections = [...sections, ...arrays];
    }
    for (const [k, val] of Object.entries(body.data ?? {}))
    {
        // Built-in tool: its fields live in data entirely.
        if (k === 'code' || Number(step.partnerId) === 1) { step.data = { ...(step.data ?? {}), [k]: val }; continue; }
        const target = allVars(ta).find((x) => x.name === k);
        if (!target) return `unknown ${k}`;
        target.value = val;
    }
    if (body.data3 !== undefined) ta.dupData = body.data3;
    if (body.title !== undefined) step.title = body.title;
    return null;
};
