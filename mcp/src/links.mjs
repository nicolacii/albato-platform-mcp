/**
 * Links into the Albato app, so the user gets from the chat to an automation or a section in one click.
 *
 * Links point to the Albato app at albato.com/app/….
 * The link doesn't need the workspace and space: the Albato app takes them from the user's session.
 *
 * withBundleLinks adds url to automations in a tool response in one pass, not in every tool:
 *  - an object with bundleId and a name (title / bundleTitle), as in report rows and top lists;
 *  - an object {id, title} under the bundle key or in the bundles list;
 *  - the response root with bundleId (create_bundle, create_steps…) or the root itself being an automation (get_bundle_tree);
 *  - copyId (a copy of the automation) → copyUrl.
 * Run history (events without the automation's name) is left alone: it has hundreds of rows for one automation, and links would bloat the response.
 */

const site = () => 'https://albato.com/app';

const validId = (id) => id !== null && id !== undefined && id !== '' && Number.isFinite(Number(id));

export const bundleUrl = (baseUrl, id) => (validId(id) ? `${site(baseUrl)}/bundle/edit/${Number(id)}` : null);

export const tariffsUrl = (baseUrl) => `${site(baseUrl)}/balance/tariffs`;

/** Tools whose responses contain automations. */
export const LINKED_TOOLS = new Set([
    'get_bundles', 'get_bundle_tree', 'create_bundle', 'update_bundle', 'bundles_action',
    'create_steps', 'delete_steps', 'update_steps', 'manage_branches', 'test', 'logs_report', 'billing',
]);

export const withBundleLinks = (data, baseUrl, { rootIsBundle = false } = {}) => {
    const visit = (node, parentKey, isRoot) => {
        if (Array.isArray(node)) return node.map((x) => visit(x, parentKey, false));
        if (!node || typeof node !== 'object') return node;

        const out = {};
        for (const [k, v] of Object.entries(node)) out[k] = visit(v, k, false);

        const named = 'title' in node || 'bundleTitle' in node;
        let id = null;
        if (validId(node.bundleId) && (named || isRoot)) id = node.bundleId;
        else if (validId(node.id) && named && (parentKey === 'bundle' || parentKey === 'bundles' || (isRoot && rootIsBundle))) id = node.id;

        if (id !== null && out.url === undefined) out.url = bundleUrl(baseUrl, id);
        if (validId(node.copyId) && out.copyUrl === undefined) out.copyUrl = bundleUrl(baseUrl, node.copyId);
        return out;
    };

    return visit(data, null, true);
};
