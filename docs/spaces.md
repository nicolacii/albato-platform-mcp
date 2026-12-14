# Workspaces and spaces in the automations MCP

Automations live in a space: the `bundle` controllers sit on `WorkspaceBehaviour` + `SpaceBehaviour`.

## Backend

- `WorkspaceId` without a header works only if the user **owns** exactly one workspace
  (team workspaces don't count); otherwise `400 Invalid Workspace ID`.
- `SpaceId` without a header works only if the user's access to the workspace has exactly one space;
  otherwise `400 Invalid Space ID`. A space from another
  workspace is also a 400.
- Tree: `GET /workspaces` (no headers needed) → `GET /workspaces/:id/spaces/own`.
- The raw log flag `hasAccessToRawBundleEventLogs` is at the root of the `/workspaces` record.

## How the server handles it (`mcp/src/client.mjs`)

- The tree is read once per client and keeps only what is needed (id, title, owner, time zone, flag):
  the workspace record carries extra data (payment keys), and it never reaches tool responses.
- A tool gets its context through `scopeFor`:
  1. explicit `spaceId` → its workspace from the tree (a space the user has no access to is an error listing the available ones);
  2. `bundleId` → the automation's space: a `GET /bundle?filter[id]` probe across all spaces at once; the result
     is remembered; `get_bundles` remembers the spaces of the automations it returns for free;
  3. one space → that space;
  4. otherwise an error "specify spaceId" with the list of spaces. For connections (`required: false`):
     the workspace without a space.
- `get_bundles` without `spaceId`, when there are several spaces, queries all of them and marks records with `spaceId`.
- `get_bundle_tree` checks readiness (`/bundle/check`) in the automation's space.
- 403 and `Invalid Space ID` are turned into plain text (`explain` in `tools.mjs`).

## Verified

- Offline: `mcp/test/spaces.test.mjs`: one space, several workspaces and spaces, finding an automation,
  a space of another account, 403.
- Live: an account with one workspace and one space (`npm run check`, `tools/smoke.mjs`).
- **Not verified live:** an account with several spaces.
