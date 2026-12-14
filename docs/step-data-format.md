# Automation steps: creation, order, branches

Notes on API behavior that the API reference doesn't cover: automation structure,
step editing (`data`, `data2`, `data3`, duplicates), lists and custom fields.

## Automation

`POST /bundle`: body `{title, groupId, createByMCP}`. The API accepts `title, groupId, solutionId, createByCopilot`;
it doesn't know `createByMCP` yet and silently ignores it. The main branch (`mainBranch`, `parentBranchId = null`)
is created together with the automation. A new automation has status 3 "setup incomplete".

## Step: `POST /bundle/data`

Body: `bundleId`, `type` (ID of a trigger/action or a built-in tool), `branchId`, `prevDataId`,
`credentialId`, `title`. We work only through `branchId + prevDataId` (the `branch-router` feature flag
is on for everyone) and never send the deprecated `level`.

- Empty/0 `prevDataId`: the step goes to the **start** of branch `branchId`. In the main branch the level =
  `isAction(type) ? 1 : 0`: a trigger goes to 0, an action right after the trigger. In a child branch: 0.
- `prevDataId` set: the step goes **after** it, `level = prev.level + 1`; the backend takes `branchId` from
  `prevData` (if the one sent doesn't match, it normalizes it and writes a warning).
- The following steps of the branch are shifted (`shiftNextData`).
- A branch has one trigger: a second one gives `Bundle already has a trigger`.
- The router with branches (`type` **1068** "Branching", `ALBATO_BRANCH_ROUTER`) can only be last in a branch.
  1030 "Router" is a **different**, old built-in tool (`ALBATO_ROUTER`, fields `gotoSuccess`/`gotoFailure`):
  it has no branches, and the backend won't add a branch to it (`Branches can only be added to a router`). A step after router 1068 gives
  `Only a router can be at the last position in a branch.` If the router is inserted not at the end,
  the backend itself moves the tail of the branch into a new child branch and creates two branches, "Branch 1" and "Branch 2".
- The connection is checked: it must belong to the same app, be in this workspace and be available to the space;
  otherwise `Invalid credentials`.
- Response: `{id}`.

## Deletion: `POST /bundle/data/delete/:id`

Deleting a step shifts the following steps. Deleting **Branching** deletes its
child branches; the steps of the first non-empty branch move into the parent branch in place of the Branching step,
and the other branches are deleted together with their steps. There is no restore.

## Step copy: `POST /bundle/data/copy/:id`

Actions only (not a trigger, not Branching). The copy goes right after the original.

## Branching branches

| Request | Body | Notes |
|---|---|---|
| `POST /bundle/:bundleId/branches` | `parentDataId` (router), `title`, `condition`, `prevBranchId` | a branch can only be added to a router; `prevBranchId` is the branch to go after |
| `PUT /bundle/:bundleId/branches/:id` | `title`, `condition` | |
| `DELETE /bundle/:bundleId/branches/:id` | — | the main branch can't be deleted; the branch's steps are deleted |
| `COPY /bundle/:bundleId/branches/:id` | `title`, `condition` | non-standard verb |

Permission: `BUNDLE_EDIT`. Branches are read through `GET /bundle?expand=mainBranch.childBranches`.

## Branch condition (filter format)

```json
{ "type": "group", "op": 1, "fields": [
  { "type": "cond", "field": "{1324146}:email", "cond": 11, "value": "" },
  { "type": "group", "op": 0, "fields": [ … ] }
] }
```

- `type: "group"` at the root is **required**: without it the API responds with
  `Invalid field value "condition"` (verified live). The run-time check reads the same
  `{op, fields}` object.
- `op`: 0 is OR, 1 is AND (at the root and in a `group`).
- `cond` (`ConditionOperator`): 1 equals, 2 does not equal, 3 contains, 4 does not contain, 5 starts with,
  6 greater than, 7 greater than or equal, 8 less than, 9 less than or equal, 10 is empty, 11 is not empty,
  12 is in, 13 is not in.
- `field` of a **branch** is the key `{<step>}:<field>`, **not** the tag
  `{%<step>:<field>%}`: the backend accepts the tag on save but doesn't recognize it at run time, so the condition silently
  never fires. Row section fields (`step:section:field`) are not recognized in this key.
- `field` of a **trigger filter** (`data2`) is the bare field name: the filter checks the raw
  trigger record by the key `$item[field]`.
- The MCP accepts a tag, a key or a name in `field` and converts it to the right form (`buildCondition`, `target`).
- `value` may contain tags `{%<step>:<field>%}`. For a list field, use the
  item key (`NEW`), not the label.
- An empty condition is `[]` (the "otherwise" branch).

## Step editing: `PUT /bundle/data/:id`

Only for a **stopped** automation (status 0); otherwise `You can not edit a step in a running bundle`.
Body keys are processed in alphabetical order.

| Key | Trigger | Action |
|---|---|---|
| `data` | `{field_name: value}`, **merged** with the current values (only what is sent is written); to clear, send `""` | same |
| `data2` | filter, in the condition format above (`Filter`) | duplicate search fields `{field_name: true}` |
| `data3` | trigger response fields | what to write into the found duplicate, `{field_name: value}` |
| `dupAction` | — | 1 don't search, 2 found: do nothing, 3 update or create, 4 update only; 2–4 need at least one search field with a value |
| `credentialId`, `isActive`, `title`, `errorHandlingType`, `errorGoToStepDataId`, `activeSampleId` | | |

Field values are strings; tags are `{%<step>:<field>%}`, for row sections `{%<step>:<section>:<field>%}`, system ones
`{%_year_%}` and so on. Wizard fields are `__cw__<name>`; the wizard writes them (`/bundle/credentials-wizard/save`), not `data`.
List field: options in `data: [{key, label}]` (empty means dynamic, `GET /bundle/data/var-enum-items/:id?varName=`),
`dataReplace: false` allows custom text, `keyAppendComma` means multi-select, comma-separated.

Duplicate search can be set up only for actions with `isDupActionApplicable`; "create or update" actions
handle it themselves. Current settings: `triggerAction.dupSearch` / `dupData` and the step's `dupAction`.

## Lists and custom fields ("+" next to a field)

| Request | Body | Notes |
|---|---|---|
| `POST /bundle/data/create-var-enum-item/:id` | `varName`, `rowSectionName`, `item: {…}` | `item` fields are the field's `creator.variables`; response `result`: 0 not created, 1 created but the list was not refreshed, 2 created |
| `POST /bundle/data/update-var-enum/:id` | `varName` | if the field has `canBeUpdated` |
| `POST /bundle/data/create-custom-field/:id` | `name` (set), `item: {…}` | sets: `expand=triggerAction.customVariablesSets`: `{name, title, variables, creator}` |
| `POST /bundle/data/update-custom-vars/:id` | `name` | re-read the set from the app |
