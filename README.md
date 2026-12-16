# Albato Platform MCP

An MCP server for the Albato automations API. Connect it to Claude Code, Claude Desktop or any other
MCP client, and the model works with your automations on its own: it looks at what they contain and how
they run, investigates failures in the run history, builds a new automation from a plain-language task,
tests it and starts it.

What it can do:

- **read** workspaces and spaces, automations, their steps and branches, the app catalog, connections;
- **investigate the run history**: runs, errors, a step's raw log, summaries and reports for a period, export to CSV/JSON;
- **manage** automations: start, stop, delete and restore, copy, groups, schedule, launch mode;
- **build** an automation: apps, steps, Branching, field mapping, connections, the connection wizard;
- **test**: step by step or by running the whole automation, and rerun failed runs;
- **give links**: automations in responses have a `url` that opens them in the Albato app
  (`albato.com/app/bundle/edit/<id>`); the model
  refers to automations by link, including right after it creates one;
- **billing**: the active plan, balance, transaction usage and the date limits reset, plans with prices,
  invoices, payment history and a report on it, usage per automation with the top consumers and anomalies,
  and a plan recommendation based on actual usage.

The server is designed so that the model can't break anything:

- starting, stopping and deleting automations, testing actions and rerunning only happen after
  the user confirms in the chat;
- write operations support `dryRun`: you see what would change, but nothing is sent to the API;
- automations are changed only by an explicit list of ids; the server never does "everything in the space";
- app keys and passwords never pass through the chat: a connection is created via a link;
- tokens never appear in tool responses or in the write log.

## Requirements

- **Node.js 20** or newer. If you don't have it, that's [the first step](#1-install-nodejs)
- **Git** to clone the repository (or download the ZIP from the repository page on GitHub)
- **An Albato account token** (JWT). The API address is `api.albato.com`.
  How to get a token is described [below](#how-to-get-a-token)
- **An MCP client**: Claude Code, Claude Desktop or any other client that supports stdio servers

## Quick start

### 1. Install Node.js

First check whether it's already installed:

```bash
node --version
```

If the command prints `v20.x` or newer, go to step 2. If it says "command not found" or the version
is below 20, install Node.js:

- **Windows and macOS**: download the **LTS** installer from the official site
  [nodejs.org](https://nodejs.org/) and run it with the default settings. It installs `npm`
  along with Node.js.
- **macOS with Homebrew**: `brew install node`
- **Linux**: use the package from the [nodejs.org instructions](https://nodejs.org/en/download/package-manager)
  for your distribution; the version in the standard repositories is often outdated.

After installing, **close and reopen the terminal** (on Windows you may also need to restart the
MCP client), otherwise it won't see `node`. Check again: `node --version` and `npm --version`.

### 2. Install dependencies

```bash
git clone https://github.com/nicolacii/albato-platform-mcp.git
cd albato-platform-mcp
npm install
```

Run `npm install` in the repository root: the repository uses npm workspaces, so the `core/` library and
the `mcp/` server are installed with one command.

### 3. Add your token

Copy the example settings to `mcp/.env`.

macOS, Linux, Git Bash:

```bash
cp mcp/.env.example mcp/.env
```

PowerShell:

```powershell
Copy-Item mcp/.env.example mcp/.env
```

Open `mcp/.env` and put your token after `ALBATO_TOKEN=`. How to get one is described just below.
By default the server talks to `https://api.albato.com`. If you set `ALBATO_BASE_URL`, write the address
without `/v1` at the end.

`mcp/.env` is in `.gitignore` and won't get into the repository. Never put the token in the code or in
`.env.example`.

#### Real data

The model works with your real automations. Reading is safe, and anything that changes
automations or spends transactions runs only after you say "yes". Keep in mind that an action test and
a full automation run are real: they create or change data in the connected apps.

#### How to get a token

The token is an Albato user JWT. Tokens expire,
so when `npm run check` says the token has expired, get a new one.

**The quick way: `npm run token`.** It asks for your Albato email and password (the password isn't
shown while you type), gets a fresh token, checks it with one read request and writes it into
`mcp/.env`. The password isn't saved anywhere, and the token isn't printed. A running server picks the
new token up the first time the API rejects the old one: no need to restart your MCP client. Restart
it if you add a new account name or put in a token of another Albato account.

```bash
npm run token                    # ALBATO_TOKEN
npm run token -- partner         # ALBATO_TOKEN_PARTNER, for a second account (see below)
npm run token -- --paste         # paste a token you already have (Google, SSO or two-factor sign-in)
npm run token -- --stdin         # read the token from stdin, for scripts and CI
```

If you sign in to Albato with Google, SSO or two-factor authentication, you may have no password for
the API: copy the token from the browser (Option 2 below) and use `--paste`. A pasted token is checked
the same way: one that is not a token, already expired, or rejected by the API is not saved.

The token comes from the API address in `ALBATO_BASE_URL` (for a named account,
`ALBATO_BASE_URL_<NAME>` if it's set); the command prints which address it used. If `mcp/.env` doesn't
exist yet, it is created from `mcp/.env.example`. A token set in the `"env"` block of your MCP client
config wins over `mcp/.env` and is not re-read: if you keep it there, update it there instead. The
command warns you if the token is also set in your current shell.

To refresh without typing, for example from a scheduled job, pass `ALBATO_EMAIL` and the password
through `ALBATO_PASSWORD` or on stdin. Where you keep the password is up to you; on macOS, for example,
in the Keychain:

```bash
security find-generic-password -s albato -w | ALBATO_EMAIL=you@example.com npm run token
```

If you'd rather do it by hand, there are two more ways.

**Option 1. Through the API, with your login and password.** The
[`POST /user/auth`](https://api.albato.com/docs/v1/en/index.html#api-Auth-getAccessToken)
method exchanges an email and password for a token. The token is in `data.authToken` in the response,
and its expiry is in `data.authTokenExpirationDateTime`. 
macOS, Linux, Git Bash:

```bash
curl -s -X POST https://api.albato.com/user/auth \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com", "password": "<password>"}'
```

PowerShell (prints only the token):

```powershell
$body = @{ email = "you@example.com"; password = "<password>" } | ConvertTo-Json
(Invoke-RestMethod -Method Post -Uri https://api.albato.com/user/auth -ContentType "application/json" -Body $body).data.authToken
```

A command with a password stays in your shell history. Clear the history afterwards, especially if it's
a production password.

**Option 2. From the browser.** Sign in to Albato in your browser with the account you need. Open
the developer tools (F12), then Application → Cookies (in Firefox, Storage → Cookies), select the
Albato site and copy the cookie value. The cookie is called `authToken_production`. The value starts with `eyJ`, like any JWT.

### 4. Check that everything works

```bash
npm run check
```

The check starts the server the same way an MCP client does and makes a couple of read requests to
the API. It doesn't create or change anything. If everything is fine, the output looks like this:

```
albato-bundles: checking the client → server → API chain

  ok   server responds: {"name":"albato-bundles","version":"0.1.0"}
  ok   tools available: 20
  ok   resources: 15 (albato://docs/…)
  ok   prompts: build-bundle, debug-bundle, bundle-health-report, billing-advice
  ok   workspaces: 1, spaces: 1
       12345 "My workspace": spaces 12345 "My project"
  ok   automations in the account: 42
       for example: 67890 — Website form → CRM (running (polling))

Result: all good. The server is ready to connect to an MCP client.
```

If something is wrong, the line starts with `FAIL` and tells you what to fix (see
[Troubleshooting](#troubleshooting)).

### 5. Connect it to your client

You need the **absolute path** to `mcp/src/server.mjs`. The server reads the token from `mcp/.env`
itself, so you don't need to put it in the client config.

**Claude Code:**

```bash
claude mcp add --scope user albato-bundles -- node "/absolute/path/albato-platform-mcp/mcp/src/server.mjs"
```

`--scope user` makes the server available in all projects. Without this flag it is available
only in the current folder. To check that the server is visible, run `claude mcp list`.

If you add it with `--scope project`, Claude Code writes the path to `.mcp.json` in the repository root.
That file is in `.gitignore`: everyone has their own path to the server.

**Claude Desktop** and other clients. Add the server to the client config. For Claude Desktop it's
`claude_desktop_config.json`: on Windows it's in `%APPDATA%\Claude\`, on macOS in
`~/Library/Application Support/Claude/`.

```json
{
  "mcpServers": {
    "albato-bundles": {
      "command": "node",
      "args": ["/absolute/path/albato-platform-mcp/mcp/src/server.mjs"]
    }
  }
}
```

On Windows, write the path with forward slashes: `C:/Users/me/albato-platform-mcp/mcp/src/server.mjs`.
Restart the client after editing the config.

If you'd rather keep the token in the client config, add an `"env": { "ALBATO_TOKEN": "..." }` block
next to `args`. It takes precedence over `mcp/.env`.

### 6. First request

Ask the model something like:

- "Show my Albato automations and which of them are failing"
- "Look into automation 12345: what's in it and why won't it start"
- "Build an automation: when a new lead comes in from the website form, create a contact in the CRM"
  (the model will ask which apps and accounts to use, and ask for confirmation before tests and the start)
- "Make a report on my automations for last month"
- "What plan am I on, will my transactions last until the reset, and would another plan be cheaper?"
- "Which 3 automations use the most transactions, and were there any odd spikes this month?"

For common tasks the server has ready-made prompts. In Claude Code, type `/` and the start of the name:

| Command | What it does |
|---|---|
| `build-bundle` | from a plain-language task to a working automation: apps → connections → steps → wizard → tests → mapping → start |
| `debug-bundle` | failure investigation: errors, the failed step's data, the raw log, the cause, the fix and a rerun |
| `bundle-health-report` | report for a period: volume, errors, transactions, problem automations; read-only |
| `billing-advice` | billing: plan and usage, payments and invoices, a plan recommendation with monthly and yearly prices; read-only |

The full command name is `/mcp__albato-bundles__<command>`. Anything that spends transactions or
changes automations the model didn't create, it does only after your answer.

## Multiple accounts

Each account has its own token. Add a line like `ALBATO_TOKEN_<NAME>=…` to `mcp/.env`:

```
ALBATO_TOKEN=<main account>
ALBATO_TOKEN_PARTNER=<second account>
```

Every tool then gets a `token` parameter, and the model passes the name in lowercase to it, here
`partner`. The name in `.env` can be in any case: `ALBATO_TOKEN_partner` works too. Without the
parameter, `ALBATO_TOKEN` is used. If the second account lives in another environment, add
`ALBATO_BASE_URL_PARTNER=…` (write the name the same way as for the token).

## Workspaces and spaces

Automations live in a workspace's space. If the account has one space, the server picks it on its own. If
there are several, the space of an existing automation is found by its id, and for a new automation the
model asks which space to put it in. More in [docs/spaces.md](docs/spaces.md).

## Remote mode

You can run the server over HTTP (Streamable HTTP) so that several people can connect to it:

```bash
npm run start:http -w mcp
```

Each user connects with their own Albato token in the `Authorization: Bearer <token>` header;
this mode doesn't need tokens in `.env`. By default the server listens on `127.0.0.1:8787`. To
expose it, set `MCP_HTTP_HOST` and, mandatory, `MCP_ALLOWED_HOSTS`: without it the server won't
start (DNS rebinding protection). Full check: `npm run check:http`.

## Environment variables

All variables can be set in `mcp/.env`, in the environment or in the `env` block of the client config.
The environment and the client config take precedence over the file.

| Variable | Required | What it sets |
|---|---|---|
| `ALBATO_TOKEN` | yes (except in remote mode) | main account token (JWT) |
| `ALBATO_BASE_URL` | no | API address without `/v1`. Default: `https://api.albato.com` |
| `ALBATO_TOKEN_<NAME>` | no | tokens of other accounts |
| `ALBATO_BASE_URL_<NAME>` | no | the environment of that token, if it's different |
| `ALBATO_CONNECT_URL` | no | address of the connect-by-link page. Default: `https://connect.integrations-hub.com` |
| `ALBATO_STATE_DIR` | no | where to write the write log. Default: `mcp/.state` |
| `ALBATO_EXPORT_DIR` | no | where to put run history exports. Default: `mcp/.state/exports` |
| `MCP_HTTP_HOST`, `MCP_HTTP_PORT` | no | remote mode address. Default: `127.0.0.1`, `8787` |
| `MCP_ALLOWED_HOSTS` | if the host isn't localhost | allowed `Host` values, comma-separated |

Use absolute paths: a relative path is resolved from the folder the client started the server in.

A ready-made template with the main variables is in [mcp/.env.example](mcp/.env.example).

## Tools

Similar operations share one tool with a parameter, reads go in batches, responses are compact: the
model takes only the fields it needs, and long values are truncated with a marker.

| Tool | What it does |
|---|---|
| `list_workspaces` | the account's workspaces and spaces |
| `get_bundles` | list of automations with filters, or a batch by id; groups |
| `get_bundle_tree` | automation map: branches with conditions, steps, connections, what blocks the start |
| `get_steps` | up to 50 steps at once: fields, values, samples, fields of previous steps, list options; code of JavaScript and Python steps with inputs and outputs; static custom fields by group and row section |
| `search_catalog` | apps and built-in tools; an app's triggers and actions |
| `credentials` | connections: list, check, connect by link, wizard |
| `get_logs` | run history, run steps, raw log (secrets hidden) |
| `logs_report` | summaries: runs, errors, transactions; export to CSV/JSON |
| `describe` | reference: statuses, tags, spaces, mapping, tests, errors, limits |
| `bundles_action` | start, stop, delete, restore, copy, move to a group, groups |
| `update_bundle` | name, group, schedule, launch mode |
| `create_bundle` | new automation |
| `create_steps` | a batch of up to 100 steps: validated as a whole before writing, rolled back on failure |
| `delete_steps` | delete steps |
| `manage_branches` | branches of a Branching step and their conditions |
| `update_steps` | field mapping, step settings, trigger filter; code, inputs and outputs of JavaScript and Python steps; static custom fields (the ones the user adds: request parameters, headers and response fields, row section columns, arrays of objects), with references in other steps and branches rewritten on rename; batch rollback |
| `step_options` | list items and custom fields of a step, creating new ones in the app |
| `test` | step test, samples, full automation run, test mode |
| `rerun` | rerun failed runs from the failed step |
| `billing` | the billing section, read-only: plan and balance, plans with prices, invoices, payment history, payment report, usage per automation with anomalies, plan recommendation |

The `describe` reference is also available as MCP resources: `albato://docs/<topic>`. How steps and
branches work on the API side: [docs/step-data-format.md](docs/step-data-format.md).

### Code steps and static custom fields

- **Code** is the fallback for data processing when built-in tools aren't enough: JavaScript (action
  223004) and Python (305000). Inputs and outputs are variables with their names; no `return` needed.
  JavaScript is vanilla Node.js without `require`/`import` and without `fetch`; Python 3.11 allows only modules
  from the Albato allowlist, no network, up to 10 seconds and 512 MB. Rules: `describe {topic: "code"}`.
- **Static custom fields** are fields the user adds to a step by hand ("+ Add field"), as opposed to
  dynamic ones from the app's API. The field key is computed the same way as in the frontend:
  `cf__` + md5(`<group>_<name>`), in a row section md5(`<section>_<group>_<name>`). On rename the key
  changes, and the server rewrites references to the old key in other steps' fields, row sections,
  built-in tools, duplicate handling and branch conditions in the same batch.
  Details: `describe {topic: "customFields"}`.

## Security

- **The user's confirmation** is required to start, stop and delete automations, switch to
  data migration mode, do anything to 10 or more automations at once, test an action, run an automation,
  rerun, and create items in apps. If the client supports elicitation, the server asks the user
  directly, bypassing the model. If not, the first call returns a preview, and only a repeated call
  with `confirmed: true` executes, after the model has shown you the preview.
- **Other automations.** The model freely builds automations it created in the current session;
  it changes others only with your confirmation.
- **App keys.** A connection is created via a one-time link: the user enters keys or goes through OAuth
  on an Albato page. The server deliberately can't create a connection from keys pasted in the chat.
- **Write log.** Every executed write is logged to `mcp/.state/audit.jsonl`, without tokens.

## Known limitations

- `billing` is read-only: the model can't buy or renew a plan, pay an invoice, apply a coupon or turn off
  auto-payment; that's done in the billing section of the Albato app. It needs billing permissions in
  the workspace; with several workspaces it defaults to the one you own.
- The plan recommendation (`billing recommend`) uses run statistics across all spaces of the workspace:
  the peak full month or the forecast for the current period, whichever is higher, plus overage at the plan's price.
  For automations with no working history (new, tests only) it estimates from the structure: a transaction is spent on
  every successful action step (an action or a built-in tool), the trigger doesn't count; Branching is 1 transaction per
  run, and only one branch runs, so the most expensive branch is used for the run cost; an array is 1 per 1000 items.
  Actual usage takes priority: running automations are counted by real usage, and the structure estimate is used
  only for new ones (younger than 30 days, a couple of runs) and ones not started yet. The model asks the user how
  many times an automation will run per month; until they answer, it shows scenarios for 100/500/1000/3000 runs.
  The forecast is an upper bound: filters and branches lower usage. It doesn't see coupons or individual discounts.
- Link to plans in the Albato app: `albato.com/app/balance/tariffs`.
- The run history is available for up to 2 months, less on some plans. The server trims an earlier
  period and says so.
- Connections (`credentials list`, `test`) are available only with permission to edit automations in the space.
- A step can't be moved: the API has no such method; delete the step and add it in the right place.
- Reading the run history of an automation saves the run history filter in the Albato interface. This is
  harmless, but it isn't a pure read.

## Troubleshooting

Start with `npm run check`: it tells a token problem apart from an unreachable API.

| What you see | What's wrong | What to do |
|---|---|---|
| `ALBATO_TOKEN is not set` | the server didn't find a token | check that the file is named exactly `mcp/.env` (not `.env.example` and not `.env.txt`) and the `ALBATO_TOKEN=` line isn't empty |
| `looks like the token: expired or from a different environment` | the API responded with 401 or 403 | get a fresh token: `npm run token` (see [How to get a token](#how-to-get-a-token)) and check that it's from the environment set in `ALBATO_BASE_URL` |
| `the API is unreachable from this machine` | network error or timeout | check `ALBATO_BASE_URL`: no typos and no `/v1` at the end |
| `the server did not start` | missing dependencies or an old Node version | run `npm install` in the repository root, check `node --version` |
| `no permission` in a tool response | the account has no access to the space or no permission to edit automations | check the account's role in the Albato workspace |
| no `albato-bundles` tools in the client | the client didn't start the server | check that the path in the config is absolute and points to `mcp/src/server.mjs`, and restart the client |

## Commands

Run them from the repository root.

```bash
npm run check        # check the client → server → API chain, read-only
npm run check:http   # the same for remote mode
npm test             # offline tests, no network or token needed
npm start            # start the server manually (stdio); usually the client does this
npm run measure -- [bundleId]   # roughly how many tokens responses take in typical scenarios
npm run token [-- name] [--paste|--stdin]   # fresh token into mcp/.env
```

## What's inside

```
core/                @albato/mcp-core, the shared library: API client, tokens, write log,
                     MCP server assembly, remote mode, compact responses
mcp/                 the automations MCP server
  src/               server code, tools, reference, prompts
  test/              offline tests against a fake API
  tools/             check, check-http, measure, smoke (all read tools), probe (raw GET), token (fresh token into .env)
  .env.example       settings template
docs/                how the server works with spaces and automation steps
```

## License

[MIT](LICENSE).
