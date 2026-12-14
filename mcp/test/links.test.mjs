/**
 * Links to automations and plans in the Albato app.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bundleUrl, tariffsUrl, withBundleLinks } from '../src/links.mjs';
import { createTools } from '../src/tools.mjs';
import { fakeApi } from './fixtures/fake-api.mjs';

test('addresses: albato.com/app', () => {
    assert.equal(bundleUrl('https://api.albato.com', '7'), 'https://albato.com/app/bundle/edit/7');
    assert.equal(bundleUrl('https://api.albato.com', 519948), 'https://albato.com/app/bundle/edit/519948');
    assert.equal(bundleUrl('https://api.albato.com', null), null);
    assert.equal(tariffsUrl('https://api.albato.com'), 'https://albato.com/app/balance/tariffs');
});

test('withBundleLinks: automations, report rows, root, copies — yes; run history events without a name — no', () => {
    const base = 'https://api.albato.com';
    const out = withBundleLinks({
        bundleId: 5,                                              // root (create_bundle, create_steps)
        bundles: [{ id: 1, title: 'A' }],
        bundle: { id: 2, title: 'B' },
        top: [{ bundleId: 3, title: 'C' }],
        rows: [{ bundleId: 4, bundleTitle: 'D' }],
        events: [{ id: 9, bundleId: 6, status: 'error' }],        // run history — no link
        steps: [{ id: 100, title: 'step' }],                      // a step is not an automation
        done: [{ id: 1, title: 'A', copyId: 8 }],
    }, base);

    assert.equal(out.url, 'https://albato.com/app/bundle/edit/5');
    assert.equal(out.bundles[0].url, 'https://albato.com/app/bundle/edit/1');
    assert.equal(out.bundle.url, 'https://albato.com/app/bundle/edit/2');
    assert.equal(out.top[0].url, 'https://albato.com/app/bundle/edit/3');
    assert.equal(out.rows[0].url, 'https://albato.com/app/bundle/edit/4');
    assert.equal(out.events[0].url, undefined);
    assert.equal(out.steps[0].url, undefined);
    assert.equal(out.done[0].copyUrl, 'https://albato.com/app/bundle/edit/8');

    // Root as an automation — only for get_bundle_tree.
    assert.equal(withBundleLinks({ id: 7, title: 'T' }, base).url, undefined);
    assert.equal(withBundleLinks({ id: 7, title: 'T' }, base, { rootIsBundle: true }).url, 'https://albato.com/app/bundle/edit/7');
});

test('tools: get_bundles returns links to automations', async () => {
    const api = fakeApi({
        workspaces: [{ id: 7, title: 'W', ownerId: 1, dateCreated: '2020', timezone: 0, spaces: [{ id: 70, title: 'S', bundles: [{ id: 519948, title: 'Leads', status: 1, steps: [] }] }] }],
    });
    const { handlers } = createTools({ client: api.client, state: null, baseUrl: 'https://api.albato.com' });
    const res = await handlers.get_bundles({});
    assert.equal(res.data.bundles[0].url, 'https://albato.com/app/bundle/edit/519948');
});
