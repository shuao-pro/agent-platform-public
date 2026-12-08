# SDK and MCP: let another agent call this thing

The platform already has three entry points: the plan JSON (L0), the `ap` CLI, and the web console.
All three are for humans. **An agent wants a fourth thing: a function call** — no URL building,
no parsing console responses, no hand-rolled polling.

```js
import { Platform } from './sdk/index.mjs';

const ap = await Platform.discover();          // finds the console that is actually running
const run = await ap.run('verifying-e2e', { wait: true });
console.log(run.detail.progress, run.detail.critical_path);
```

## Why this is not "one more scheduler"

Because scheduling already has an owner. The SDK does exactly two things: it **wraps the console's
`/api/*` and the node's `/tasks` as functions**, and it **writes plan files into L0**. It adds no
judgment of its own, for three reasons (machine-checked by R26 / R27):

| Does not | Because | Who does |
|----------|---------|----------|
| spawn the orchestrator, import `orchestrator` | the moment the SDK schedules, there is a third ledger writer and "who wrote this run" stops being answerable | `POST /api/plan/:id/run` → the console spawns the orchestrator |
| read the `runtime/state` ledger | state must have exactly one reader; reading the disk directly bypasses the console's cache and merge logic | the console |
| recompute critical path / speedup | two implementations of the same statistic always drift, and then nobody knows which number is true | `observe.mjs` (called by the console) |

One line: **the SDK is the remote control, not a second engine.**

## Quick start

```bash
# 1. bring the console up (one-click start; a taken port walks forward on its own)
ap start --no-open

# 2. use the SDK
node --input-type=module -e '
import { Platform } from "./sdk/index.mjs";
const ap = await Platform.discover();
for (const p of await ap.plans()) console.log(p.id, p.counts, p.running ? "running" : "");
'
```

Inside the repo, import it by relative path; as an installed dependency, `package.json` already
declares `exports`, so `import { Platform } from 'agent-platform'` works.

## Finding the console: `Platform.discover()`

The port is not a constant. 8790 is permanently taken by a reverse proxy on this machine, so
`ap start` walks forward to 8791/8792 — a caller with a hard-coded port can only be told by a human.
`discover()` probes 20 ports from 8790 and **only accepts the one whose `/api/meta` reports
`name === "agent-platform console"`**, so it will not mistake someone else's service for the platform.

```js
const ap = await Platform.discover();                 // 127.0.0.1:8790..8809
const ap2 = await Platform.discover({ from: 9000 }); // a different range
const ap3 = new Platform({ url: 'http://127.0.0.1:8792', token: '...' });
```

Environment variable names match the CLI and the console: `CONSOLE_URL`, `CONSOLE_PORT`,
`CONSOLE_TOKEN`, `GW_URL`, `GW_TOKEN`. Setting `CONSOLE_URL` disables probing.

## Plans: look and run

| Call | Maps to | Notes |
|------|---------|-------|
| `meta()` | `GET /api/meta` | service identity, protocol, dirs, `allow_run`, node address |
| `plans()` | `GET /api/plans` | id / task count / status counts / running / percent |
| `plan(id)` | `GET /api/plan/:id` | **authoritative state**: task rows, counts, progress, wall clock, critical path, failures |
| `run(id, {wait})` | `POST /api/plan/:id/run` | start a run; with `wait: true` polls until every task is terminal |
| `wait(id)` | polls `GET /api/plan/:id` | waits without starting |
| `stop(id)` | `POST /api/plan/:id/stop` | stops the orchestrator process the console spawned; it succeeds while that process is still winding down after the ledger reaches a terminal state, and returns `not_running` for a plan that was never started |
| `logs(id, {since})` | `GET /api/plan/:id/log` | orchestrator output lines + `last_seq` cursor (use it to tail) |
| `timeline(id)` | `GET /api/plan/:id/timeline` | ledger + node events merged: `{ events, window, node_errors }` |

Two semantics you must remember:

1. **`run` resumes, it does not restart.** Tasks already terminal in the ledger are not executed
   again — that is what makes reconnect-and-continue work. To start over, drop the ledger or use a
   different `--state` directory (`ap run --reset` archives it, it does not delete).
2. **`wait` throws `SdkError('timeout')` and attaches the last detail as `err.body`.**
   Use it to decide whether to keep waiting, stop, or read `err.body.diagnosis`.

```js
const r = await ap.run('e2e-app', { wait: true, timeoutMs: 5 * 60_000 });
if (r.detail.progress.bad) {
  console.log(r.detail.diagnosis.failures);  // [{id, error}]
}
```

## Artifacts

The console stores artifacts as `<plan>/<task_id>/<relative path>`. `artifacts(id)` lists what is
already pulled, `pullArtifacts(id)` fetches from the node, `artifact(id, path)` reads one:

```js
const files = await ap.artifacts('e2e-app');       // [{ task_id, rel, ... }]
const one = await ap.artifact('e2e-app', files[0]); // passing the object works too
if (one.text !== undefined) console.log(one.text);
else console.log('binary', one.bytes, 'bytes');
```

Text vs binary is decided by Content-Type, **not by guessing from the extension**; binaries come back
as `{ buffer }` instead of being stuffed into a string. The default cap is 8MB (`{ maxBytes }`), and
exceeding it throws `code: 'too_large'` — an agent's context should not be blown up by a disk image.

## Event stream: a hint, not a state

```js
const sub = ap.subscribe((ev) => {
  // ev = { id, event, data }; e.g. ev.event === 'run.end'
  if (ev.event === 'run.end') refreshed = ap.plan(ev.data.plan_id);
});
// ...
sub.close();
```

Events tell you *when to look*; the authoritative state always comes from `plan(id)`
(see ARCHITECTURE 1.45). That is why the SDK offers no "assemble the final state from events" helper —
that would be treating a hint as a source.

## Node: run one thing without a plan

```js
await ap.health();                                     // is the node there, how many workers
const t = await ap.submitTask({ prompt: 'sw_vers', runtime: 'shell', timeout_s: 60 });
const done = await ap.waitTask(t.task_id);              // { status, task, result }
console.log(done.status, done.result.text);
```

Good for one-off probes; anything with dependencies belongs in a plan — dependencies, retries and
verification live there, and the node knows nothing about them.

## Writing plans: L0 input only

```js
const doc = {
  plan_id: 'nightly',
  max_concurrency: 2,
  tasks: [
    { task_id: 'build', runtime: 'local_shell', prompt: 'npm run build' },
    { task_id: 'test', depends_on: ['build'], runtime: 'local_shell', prompt: 'npm test' },
  ],
};

await ap.validate(doc);                     // { ok, errors, warnings } — the protocol layer's schema
await ap.writePlan(doc, { overwrite: true }); // writes into plans/, returns { id, file }
await ap.run('nightly', { wait: true });
```

`validate` uses the one schema in `protocol/` (not a copy), so **cycles and dangling dependencies are
rejected here** instead of deadlocking the orchestrator halfway through. `writePlan` only writes the
file and never triggers a run: keeping "write" and "run" apart is what prevents both "submitted but
never ran" and "ran, but not this version".

## MCP: no code needed at all

`sdk/mcp.mjs` is a stdio MCP server where **every tool is one SDK call** — no second business decision.

Any MCP host can attach it; the config is one block:

```json
{
  "mcpServers": {
    "agent-platform": {
      "command": "node",
      "args": ["D:/src/agent-platform/sdk/mcp.mjs"],
      "env": { "CONSOLE_URL": "http://127.0.0.1:8792" }
    }
  }
}
```

`CONSOLE_URL` may be omitted — the adapter then calls `discover()` itself.

| Tool | Does |
|------|------|
| `plans_list` | list plans (progress, running or not) |
| `plan_get` | authoritative detail of one plan |
| `plan_run` | start a run; `wait: true` blocks until it finishes |
| `plan_stop` | stop the orchestrator the console spawned |
| `plan_logs` | orchestrator output lines (with a `since` cursor) |
| `plan_timeline` | merged timeline |
| `plan_artifacts` | list already-pulled artifacts |
| `plan_artifact` | read one artifact (text as text, binary as size) |
| `node_health` | node health |
| `node_submit` | submit one task straight to the node |
| `node_task` | get a task; `wait: true` blocks until terminal and returns the result |
| `node_cancel` | cancel a task |

Two implementation constraints (machine-checked by R27):

1. **stdout carries JSON-RPC frames only**; all logging goes to stderr — a single `console.log` is
   enough for the host to fail parsing and drop the whole connection.
2. **A failing tool is not a protocol error**: business failures return `isError: true` plus a
   human-readable reason so the model can fix its arguments and retry.

## Error model

Every failure throws `SdkError` with `status` / `code` / `body`:

| `code` | When | What to do |
|---------|------|------------|
| `unreachable` | console not running / wrong port | `ap start`, or use `Platform.discover()` |
| `unauthorized` | `CONSOLE_TOKEN` set but not supplied | pass `{ token }` or set `CONSOLE_TOKEN` |
| `unknown_plan` | no such plan file | check `plans()` for ids |
| `run_disabled` | console is read-only (non-loopback bind or `CONSOLE_ALLOW_RUN=0`) | run it on a loopback address |
| `already_running` | that plan is already running | read `plan(id)` or `stop` it |
| `not_running` | `stop` on a plan that is not running | nothing — it is a fact, not a fault |
| `timeout` | `wait` exceeded its budget | inspect `err.body.progress` |
| `aborted` | the `AbortSignal` you passed fired | — |
| `invalid_plan` / `exists` | `writePlan` rejected it / the file is already there | read `err.body`; pass `overwrite: true` |
| `too_large` | artifact exceeds `maxBytes` | raise the cap, or pull it with `ap pull` |

**Messages are English.** A library's exceptions are part of its API, not UI copy: the same code path
must return the same string under `--lang en` and under Chinese, otherwise the caller's branch logic
changes with the UI language. UI text still goes through `core/i18n.mjs`.

## Who owns what

| Entry | For | Owns | Does not own |
|-------|-----|------|--------------|
| `plans/*.json` (L0) | humans / agents | what to do, dependencies and acceptance per task | scheduling, state |
| `ap` | a terminal | action table, plan-name resolution, exit codes | business logic (delegates everything) |
| web console | a browser | the observation UI, Run/Stop buttons | picking ports, opening browsers |
| `sdk/` | another agent | the client wrapper, the MCP projection | scheduling, statistics, the ledger |
| `orchestrator/` | — | readiness, dispatch, verification, retries, ledger writes | running user commands or runtimes |

## Troubleshooting

- **`unreachable` while the console is clearly up**: the port drifted (8790 taken → 8792). Use
  `Platform.discover()`. To see the port, `ap doctor` prints the console port together with its owner.
- **`401`**: the console has `CONSOLE_TOKEN` set. The SDK and `ap` read the same variable name —
  do not configure only one side.
- **`run` returns immediately and nothing runs**: every task is already terminal. That is the resume
  semantic, not a bug.
- **`plan_artifact` 404**: the artifact has not been pulled from the node yet — call
  `pullArtifacts(id)` first (the "Pull artifacts" button in the UI).
- **The MCP host cannot connect / shows nothing**: run `node sdk/mcp.mjs` by hand — printing nothing
  is normal (a stdio server is waiting for input). Point `CONSOLE_URL` correctly, or verify with
  `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node sdk/mcp.mjs`.

## Tests

```bash
node sdk/test/sdk.mjs   # 13 assertions: starts a real console, runs a real shell plan
node sdk/test/mcp.mjs   # 10 assertions: stdio handshake, tool table, isError, stdout is frames only
```

Both bind temporary ports and temporary directories and never touch this machine's ledger.
The `run({wait})` case in `sdk.mjs` is the only one that spawns a child process — and the only one
that can prove "wait" is not spinning.
