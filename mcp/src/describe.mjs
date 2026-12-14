/**
 * Reference via the describe tool: what would otherwise ride as paragraphs in every tool description
 * (and into the context on every request). The model asks for a topic when it needs it.
 */

import { ERROR_HANDLING, STATUS_REFERENCE } from './statuses.mjs';
import { HISTORY_DAYS } from './period.mjs';
import { FIND_OR_CREATE_STEPS as FIND_OR_CREATE_TEXT, VAR_TYPE } from './mapping.mjs';
import { RUN_STATUS as RUN_STATUS_TEXT, STEP_RESULT as STEP_RESULT_TEXT } from './testing.mjs';

const VAR_TYPE_TEXT = VAR_TYPE;

const TEXTS = {
    statuses: () => STATUS_REFERENCE,

    tags: () => ({
        format: '{%<step id>:<field name>%}',
        meaning: 'A step field value is a string; tags in it insert the values of fields of previous steps at run time.',
        examples: {
            'one field': '{%1321580:email%}',
            'concatenation': 'Name: {%1321580:first_name%} {%1321580:last_name%}',
            'constant': 'New lead',
        },
        where: 'Ready tags for fields of previous steps with example values: get_steps with expand ["prevFields"].',
        wizard: 'Fields __cw__<name> are connection wizard answers (account, pipeline, table), not mapping fields; get_steps shows them separately in wizard.',
    }),

    spaces: () => ({
        model: 'account → workspaces → spaces → automations',
        rules: [
            'One space: the server selects it automatically.',
            'Tools with bundleId find the automation\'s space themselves.',
            'Without bundleId and with several spaces, spaceId is required (list_workspaces); get_bundles without spaceId collects automations from all spaces.',
            'Connections (credentials list/test) live in the workspace: spaceId is not required for them.',
        ],
    }),

    logs: () => ({
        retention: `Run history is kept for no more than ${HISTORY_DAYS} days (less on some plans). An earlier dateFrom is cut, and the response says so.`,
        filterStatus: STATUS_REFERENCE.events.filterStatus,
        eventStatusMask: STATUS_REFERENCE.events.statusMask,
        order: 'get_logs (status 2: errors) → withSteps → eventStepId (step data) → raw (raw log, if rawLogs are enabled).',
        reports: 'Summaries: logs_report: runs (operations/transactions/errors by period), errors (errors by text and by automation), transactions; export: events in CSV/JSON (columns: id, date, bundleId, bundle, event, status, error, stepId, stepError, version), locally as a file; lookup: a list of values (values or valuesFile) checked against the run history: whether found and whether step stepId succeeded; mode: auto picks search (API search per value, by substring) or scan (a pass over the run history with an exact match in the trigger data or dataStepId, for long lists) by itself; targets: several automations; in portions by jobId, files go to the job folder, earlier ones are not overwritten.',
        rerun: 'rerun: rerun failed runs from the failed step (actions that already succeeded are not repeated): events [{id, version}] from get_logs, or bundleIds + period. A step with rerunning: true is already rerun: do not repeat it. Only runs with data and an error; always a preview and the user\'s confirmation, since it spends transactions. Fix the cause first (connection, field), then rerun.',
        sideEffect: 'Run history with bundleId remembers the selected status filter on the automation (as in the interface); this does not change the automation data.',
    }),

    actions: () => ({
        bundles_action: {
            play: 'First /bundle/check: automations that are not ready, already running or with setup incomplete are not started; the reason is in skipped. After starting, the automation spends operations and transactions on schedule.',
            pause: 'Stops running ones; the rest go to skipped.',
            delete: 'To the trash; restore brings it back. The backend does not delete Solution automations.',
            copy: 'The copy is created stopped; title only for a single automation.',
            move_to_group: 'groupId 0: remove from the group.',
            cancel_historic_run: 'Only a paused data migration of a stopped automation.',
            groups: 'create_group {name}, rename_group {groupId, name}, delete_group {groupId, withBundles}: with automations only with the user\'s confirmation.',
        },
        update_bundle: {
            schedule: {
                mode: '0 custom schedule, 1 once, 2 once a day, 3 daily, 4 on days of the month, 5 on days of the week',
                frequency: 'minutes, only from those available to the automation (dryRun shows availableFrequency)',
                timeIntervalFrom: 'hh:mm:ss', timeIntervalTo: 'hh:mm:ss',
                daysOfWeek: '[1..7]', daysOfMonth: '[1..31]', startDate: 'yyyy-mm-dd', endDate: 'yyyy-mm-dd',
            },
            launchMode: '0 regular, 1 data migration: a one-time export of history, spends transactions; needs historicRunType (1 all data, 2 for a period) and, for a period, historicRunConfig {timeFrom, timeTo, interval, includeToday}. Not every trigger supports it: the server checks.',
        },
        confirmation: 'If the host can ask the user itself (elicitation), the server asks the user directly. Otherwise the first call returns needsConfirmation and a preview: show the preview to the user, and after their explicit "yes" repeat the call with confirmed: true. Do not confirm on your own.',
        scope: 'Work only with automations the user named or that you created in this session. Never pass ids collected by an "everything" query.',
        dryRun: 'For writes to automations, steps, connections and lists: a preview without writing. Tests and rerun always ask for confirmation with a preview instead of dryRun.',
    }),

    build: () => ({
        order: 'search_catalog → the user\'s choice, if there are several options → create_bundle → create_steps (trigger, then actions and built-in tools) → credentials (connections, wizard) → get_steps with expand prevFields → update_steps (mapping).',
        choose: 'If several apps, triggers or actions fit and the user did not name one exactly, show the options with descriptions and ask before create_steps. Do not pick the first one found or the "best" one by your own check; "any account" is about the connection, not the app. An app from apps.choose is accepted by create_steps only with chosenApps: [appId], after the user answers.',
        positions: {
            default: 'without after: at the end of the branch (the main one, if branchId is not set)',
            after: 'after: a step id or a step ref from the same batch: placed right after it, in its branch',
            start: 'after: "start": at the start of the branch; in the main branch the action goes right after the trigger',
            trigger: 'one trigger, only in the main branch, always first',
        },
        branching: 'Branches are the "Branching" built-in tool (id 1068). "Router" (1030) is an old built-in tool for gotoSuccess/gotoFailure jumps: it has no branches, do not use it for branching. Branching goes only last in a branch; if inserted not at the end, it takes the tail of the branch into a new branch itself and creates "Branch 1", "Branch 2". Branches: manage_branches; steps into a branch: create_steps with branchId.',
        conditions: {
            format: '[{field: "{%step:field%}", cond, value}], match: "all" (AND) | "any" (OR); nested group: {match, fields: [...]}',
            stored: 'A branch field goes to the backend as the key {<step>}:<field> (this is how the interface stores and shows it), a trigger filter field as the field name; the server converts. In value, tags {%step:field%} go as they are. A list field is compared by the item key (NEW), not by its name.',
            cond: 'equals, not_equals, contains, not_contains, begins_with, gt, gte, lt, lte, empty, not_empty, in, not_in',
            otherwise: 'conditions: []: the "otherwise" branch',
        },
        batches: 'create_steps up to 100 steps: the whole batch is checked before writing; if the write fails midway, what the batch created is deleted.',
        copy: 'create_steps {steps: [{copyOf: id}]}: a copy of an action with all its settings, placed right after the original. In a separate batch; the trigger and Branching are not copied.',
        consent: 'Automations you created in this session are changed without asking. Others only with the user\'s confirmation (preview → confirmed: true).',
        deletion: 'delete_steps and branch deletion cannot be undone; deleting Branching deletes its branches (steps of the first non-empty one move to its place).',
    }),

    mapping: () => ({
        values: {
            constant: '"New lead", 42, true: as is; null: clear the field',
            reference: '"{123.email}": the email field of step 123; by label too: "{123.Email}"; "{trigger.email}": a trigger field',
            concat: '"Name: {123.first_name} {123.last_name}": concatenation',
            literal: 'a reference is only {<step id>.field} and {trigger.field}; other text in braces ({order.id}, JSON) stays as is',
            rowSection: '"{123.rows.price}": a row section field (existence is not checked)',
            tags: 'ready tags {%123:email%} and system tags {%_year_%}, {%_month_%}…: as is',
            list: 'list field: the item key or label; multi-select: comma-separated. The server loads a dynamic list itself',
        },
        checks: 'Before writing: the field exists and is not read-only; the source is a previous step and its field; the list value is allowed; the constant fits the type (integer, decimal, boolean: true/false or 1/0). If a check fails, nothing is written.',
        where: 'Step fields: get_steps (allFields); ready references to fields of previous steps with examples: get_steps expand ["prevFields"].',
        settings: 'title, isActive, credentialId (of the same app), onError: stop | ignore | goto (+ onErrorGoTo), filter on the trigger: [{field: trigger field name, cond, value}] + filterMatch.',
        state: 'The backend edits steps only of a stopped automation.',
        rollback: 'If a write fails midway through a batch, what was written is reverted. A successful batch is rolled back by update_steps {bundleId, revert: applyId} (30 minutes).',
        duplicates: {
            builtIn: 'Built-in duplicate search exists in far from all actions: in search_catalog such actions have duplicateSearch: true, in get_steps a duplicates block. Settings: onDuplicate: none (do not search), skip (found: do nothing), update_or_create (update or create), update_only (only update); duplicateSearch: search fields (must be mapped); duplicateUpdate: what to write into the found record.',
            withoutBuiltIn: FIND_OR_CREATE_TEXT,
            upsertActions: '"Create or update" actions handle this themselves: they need no settings.',
        },
        dryRun: 'dryRun shows the changes and missingRequiredAfter: required fields that stay empty after writing.',
        lists: 'Choices for list fields and what can be created ("+"): get_steps {expand: ["options"]}; to create an item (stage, tag) or a custom field in the app: step_options, with the user\'s confirmation.',
        types: VAR_TYPE_TEXT,
    }),

    connections: () => ({
        order: 'Find the connection (credentials list, appId) → none, or expired (test): link → the user authorizes via the link → link_status: credentialId appeared → update_steps {credentialId} → step wizard (wizard, wizard_save).',
        link: {
            create: 'link {appId, title}: a new connection; link {appId, credentialId}: renew an expired one',
            url: 'give the url to the user: they enter keys or go through OAuth themselves, without logging in to Albato. Secrets do not go through the chat: do not ask the user for them in the chat.',
            lifetime: 'single-use, 48 hours; a repeated link for the same credentialId issues a new token',
            status: { 0: 'waiting to be opened', 2: 'waiting for OAuth to finish', 1: 'access granted: credentialId is available', 3: 'revoked' },
            cancel: 'link_cancel: the link stops working; a connection created through it stays',
        },
        wizard: {
            what: 'Choosing an account, pipeline, table and so on for a step. Wizard step 0 is usually the connection itself.',
            read: 'wizard: steps, what is selected (value, valueLabel), what is allowed (values); wizard_items {index, search}: items of a long list',
            save: 'wizard_save {bundleStepId, answers: {index: value or label}}: answers merge with the current ones, the backend checks them before writing; if rejected, notValid with the allowed values',
            saveMany: 'wizard_save {bundleId, answers: shared, steps: [{bundleStepId, answers}]}: all steps in one call (for example, one table and its own sheet in each branch); all are checked first, if one fails nothing is saved',
            refresh: 'wizard_refresh {index}: re-read the step values from the app',
            create: 'wizard_create_item {index, item} or {index, items: [...]}: create one or several items (a table, sheets, a pipeline) if the step supports it (creator). The created item is selected only in the response (value): wizard_save saves it in the step; items of the next wizard step based on it: wizard_items {answers: {index: value}}',
            prefer: 'Create tables, sheets, pipelines, folders for a step here (wizard_create_item, step_options create_item): with the same Albato connection as the step. Third-party host connectors (other MCP servers) may look at a different account: use them only if the step has no creator',
            after: 'after wizard_save the step fields may change: re-read get_steps',
        },
        noKeysInChat: 'The server deliberately cannot create a connection from keys sent in the chat: the key would stay in the context and logs. Only a link.',
    }),

    testing: () => ({
        priority: 'Step by step first: test {mode: "step"} in order: the trigger, then each action. An action is tested on the active sample of the previous step, so the data chain and mapping are checked end to end. A run of the whole automation only if the user asked for it.',
        step: {
            trigger: 'gets data from the app → samples; 0: no data (create a record in the app), 3: the webhook subscribed itself: ask the user to trigger an event, 4: the webhook URL (webhookUrl) must be set in the app; then samples with wait',
            action: 'runs for real (creates a contact and so on): only with the user\'s confirmation; spends no transactions',
            order: 'a step that takes data from the previous one is tested after it, otherwise the backend refuses; the server says which steps go first',
            untestable: 'the backend does not test some triggers (the generic "Incoming webhook"): the response is testable: false + webhookUrl; check by running the automation and get_logs',
        },
        samples: 'samples {stepId}: what data the test uses; select: make a sample active; wait: wait until the hook arrives',
        run: 'run: one live run on real trigger data, the server waits for the result up to wait seconds (40 by default); not finished: run_check, changed your mind: run_cancel. Only with confirmation: actions run, a completed run spends transactions. The automation must be stopped. A webhook trigger cannot be run this way: test it step by step.',
        test_mode: 'only Facebook Lead Ads: a test lead is created in the form, and the automation runs on it (actions run for real)',
        statuses: { step: STEP_RESULT_TEXT, run: RUN_STATUS_TEXT },
    }),

    errors: () => ({
        onError: {
            options: ERROR_HANDLING,
            how: 'update_steps {steps: [{id, onError: "stop" | "ignore" | "goto", onErrorGoTo}]}. stop: the run stops with an error (default); ignore: the step is skipped, the automation continues; goto: jump to step onErrorGoTo.',
            when: 'ignore: for optional steps (a notification must not break deal creation); goto: a separate path for the error (for example, post to a chat).',
        },
        causes: {
            connection: '401/403, "token", "unauthorized": the connection expired or lacks permissions: credentials test → credentials link {appId, credentialId}',
            data: '422, "validation", "required", an empty value: mapping or data: get_steps of the failed step, get_logs {eventStepId}',
            app: 'timeout, 5xx, "internal error": the app side: check whether it is widespread and since when',
            limits: 'system events (get_logs status 4): blocks by plan limits, stops due to errors',
        },
        rerun: 'After the fix: rerun the failed runs: continues from the failed step, with confirmation (spends transactions).',
        scenario: 'The full investigation order: the debug-bundle scenario.',
    }),

    customFields: () => ({
        what: 'Static custom fields are fields the user adds in a step themselves ("+ Add field"): parameters and headers of a custom request, response fields, code inputs and outputs, JSON parsing fields, row section columns. The action declares the groups: requestParameters, requestHeaders, responseParameters, fieldsIn, fieldsOut, fields…',
        notDynamic: 'Do not confuse them with dynamic custom fields, the fields that come from the app API (custom deal fields in a CRM and so on; in get_steps they have customFieldsSet): those are regular mapping fields (fields), and their set is defined by the app, not by the user.',
        read: 'get_steps → staticCustomFields: {group: {label, mappable, fields: [{name, type, key, value | tag, children?}]}}; row sections: staticCustomFieldsInSections: {section: {label, groups: {…}}}. mappable: true: the field is given a value (a request parameter); false: the field is only declared, the value comes from the response (a response field, an output): it has a tag for the next steps. A code step shows fieldsIn/fieldsOut in codeStep (inputs, outputs).',
        name: 'name is the field label and what the action applies it by: a parameter or header key, a path in the response (data.id), a variable name in the code. key (cf__…) is the internal key: tags reference the field by it {%<step>:<key>%}, a section field {%<step>:<section>:<key>%}, a field of an array element {%<step>:<array key>:<key>%} (ready ones are in tag).',
        edit: 'update_steps {steps: [{id, staticCustomFields: {group: [{name, type?, from?, value?, children?}]}, staticCustomFieldsInSections: {section: {group: [...]}}}]}: the full desired list of the group: anything not named is deleted. Rename: {name: "new", from: "old"}: the key is recomputed from the new name (as in the frontend: the name is the field), and references to the old key in other steps (fields, row sections, built-in tools, duplicate handling) and in branch conditions are rewritten by the server in the same batch: rewired in the response. Without from, a new name is a new field and the old one is deleted. A field that is referenced cannot be deleted. Other groups and sections are not touched (the server sends them as they are: the backend replaces the step custom fields entirely). value is the same as for a regular field: a constant or "{123.email}"; only for mappable groups.',
        arrays: 'Array of objects: {name, type: "arrayOfObjects", children: [{name, type?, value?}]}: only a top-level field of a regular step (not code, not a section); child fields are also a full list.',
        key: 'The key of a new field is as in the frontend: cf__ + md5("<group>_<name>"), in a row section md5("<section>_<group>_<name>"); child fields of an array use the same group. The key always matches the current name: on rename it is new, and references are rewritten. The server does not accept two fields with the same key.',
        types: 'type: string, int, decimal, boolean, date, datetime, phone, file, stringArray, intArray, decimalArray, booleanArray, arrayOfObjects.',
    }),

    code: () => ({
        steps: 'Code steps: JavaScript: app 223, action 223004 "Run JavaScript code" (the old 223002 is read-only for code); Python: app 305, action 305000.',
        read: 'get_steps → codeStep block: language, the full code, inputs [{name, type, key, value}], outputs [{name, type, key, tag}], outputsNotAssigned: outputs the code apparently does not assign.',
        inputs: 'An input is a variable named name, already declared before the code: write dateStart = new Date(dateStart), not params.dateStart. The value comes from previous steps (value: "{123.email}") or is a constant. An empty input is not passed: in JavaScript accessing it is a ReferenceError, so check typeof x !== "undefined".',
        outputs: 'An output is a top-level variable named name: const finalMessage = "…" (let/var/assignment too). return is not needed: after the code the backend collects {name: value} by the list of outputs. JavaScript: an unassigned output → null. Python: an unassigned output fails the step. Next steps reference an output with the tag {%<step id>:<key>%} (the tag field) or "{<step id>.<name>}" in update_steps.',
        types: 'input and output type: string, int, decimal, boolean, date, datetime, phone, file, stringArray, intArray, decimalArray, booleanArray.',
        edit: 'update_steps {steps: [{id, code?, inputs?, outputs?}]}: code replaces the whole text; inputs and outputs are the full desired list of the group (anything not named is deleted). Rename: {name: "new", from: "old"}: the cf__ key is new, and the server rewrites references of next steps and branches to the output itself. An output that is referenced cannot be deleted: remap those steps first. The automation must be stopped. Inputs and outputs are static custom fields of the groups fieldsIn and fieldsOut (describe {topic: "customFields"}).',
        when: 'Code is a fallback when nothing ready-made exists: first built-in tools (search_catalog instruments: formatters, math, parser, date, concatenation, iterator…) and the fields of the actions themselves. Use code for data processing that built-in tools cannot do, or can do only as a chain of many steps: non-standard parsing of a string or JSON, calculations, conditional text assembly, array transformations. Not for network requests: for those, use the app\'s custom API request or HTTP.',
        python: 'Python 3.11, UTC, up to 10 seconds and 512 MB per step. You cannot install your own packages; imports only from the allowlist: string, re, math, cmath, statistics, random, datetime, calendar, collections, functools, itertools, operator, heapq, bisect, array, copy, json, numpy, csv, base64, binascii, hashlib, hmac, pprint, textwrap, uuid, typing, dataclasses, traceback, decimal, fractions; there are no others. No network: requests, urllib, socket are unavailable.',
        javascript: 'JavaScript is vanilla Node.js: no require and no import (neither built-in Node modules nor packages), fetch is disabled, no network. Only what is built into the language: Date, Math, JSON, RegExp, Intl, string, array and object methods.',
        sandbox: 'A code error is a step error with the exception text in the run history. Outputs are collected right after the code: assign them synchronously, not in callbacks and not after await. The sandbox time zone is UTC: convert dates from steps explicitly.',
        check: 'After an edit: test {mode: "step", stepId} (with confirmation: the step will run) and check the output sample; a sandbox error comes as text.',
        style: 'Write the code in full, readable, with comments where they matter. Before writing, show the user the code and the list of inputs/outputs if the automation is not yours.',
    }),

    limits: () => ({
        get_steps: 'up to 50 steps per call',
        search_catalog: 'appIds: up to 10 per call',
        get_bundles: 'perPage up to 50',
        bundles_action: 'up to 50 ids per call; 10 or more only with the user\'s confirmation',
        create_steps: 'up to 100 steps per call',
        update_steps: 'up to 100 steps per call',
        get_logs: 'perPage 10–100',
        trimming: 'Long strings and arrays in responses are cut with a marker "truncated, N chars" / {"…": "N more"}.',
        pick: 'pick: ["path.to.field"]: keep only these fields in the response (id is always kept).',
    }),
};

export const TOPICS = Object.keys(TEXTS);

export const describeTopic = (topic) => (TEXTS[topic] ? TEXTS[topic]() : null);
