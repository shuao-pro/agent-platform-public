# Agent Platform
English | [中文](./README.md)
> Sample output below was captured with `--lang en`. The tool speaks Chinese by default (`--lang zh`).

[![node](https://img.shields.io/badge/node-%E2%89%A524-3c873a)](https://nodejs.org)
[![version](https://img.shields.io/badge/version-2.0.0-2563eb)](./package.json)
[![ci](https://github.com/shuao-pro/agent-platform-public/actions/workflows/ci.yml/badge.svg)](https://github.com/shuao-pro/agent-platform-public/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-6b7280)](./LICENSE)
[![runtime deps](https://img.shields.io/badge/runtime%20deps-0-success)](./package.json)

Cross-machine multi-agent orchestration: **Windows is the control plane, Mac is the execution node**. Tasks are submitted as DAG plans and scheduled by ordinary code (not an LLM deciding whether dependencies are met); failures are retried with exponential backoff, artifacts can be pulled back, and logs can be synthesized into a timeline.

One language for the whole repository (Node.js); the control plane and the node share `core/`, and no Python is needed on the Mac.

```mermaid
flowchart LR
  subgraph W["Windows · control plane"]
    O["orchestrator/<br/>scheduling · verification · observation<br/>nodes/win/ local runtime"]
  end
  subgraph M["Mac · execution node"]
    A["nodes/mac/agent.mjs<br/>:8800 API · :8767 direct<br/>:8765 local execution"]
  end
  O -->|HTTP + Bearer| A
  S["core/ shared by both ends<br/>protocol/ single source of truth"] -.-> O
  S -.-> A
```

## Design Principles

1. **The LLM does not decide structure.** The task graph, readiness determination, routing, and retries are all ordinary code; the LLM only produces content inside a `runtime`.
2. **The control plane never touches node processes.** Everything goes through the node's HTTP contract; the node only answers passively.
3. **Protocol before implementation.** The schema, state machine, and error taxonomy in `protocol/` are the single source of truth; inlining a copy is forbidden (machine assertions guard this).
4. **One implementation, reused by both ends.** The ACP driver, LLM bridge, HTTP, and path derivation all live in `core/`; platform differences exist only in `nodes/*/`.
5. **Observation over guesswork.** Every task has a ledger, an event stream, timings, and artifacts.

## Quick Start

Both ends need **Node ≥ 24** (the node uses the built-in `node:sqlite`, so no native modules need compiling); the Mac side needs DSH to provide the `dsh_next` runtime.

```bash
./deploy/mac/install.sh          # ① Mac: first install (idempotent; run it in an unsandboxed terminal)
node nodes/win/llm-bridge.mjs    # ② Windows: start the LLM bridge (the orchestrator starts it too)
node deploy/check.mjs            # ③ Windows: end-to-end self-check
```

After that, every day-to-day action goes through one entry point, `ap` ([docs/CLI.md](docs/CLI.md)):

```bash
node bin/ap.mjs plans            # what plans exist, whether they ran, how far they got
node bin/ap.mjs run verifying-e2e
node bin/ap.mjs watch verifying-e2e        # or debug: wall clock · parallelism · critical path
node bin/ap.mjs doctor                     # health check: node / dirs / plans / ledgers / node / ports
```

After `npm i -g .` you can write `ap plans` directly. It is only a shell: scheduling, statistics, and verification are all delegated to the scripts below, not written a second time.

Want to just look at the UI (one command: pick a port → wait until it really answers → open a browser):

```bash
./start.sh                     # macOS / Linux; double-click start.cmd on Windows
node bin/ap.mjs start          # a taken port walks forward, and says who holds it
node bin/ap.mjs start --check  # preflight only, do not serve
```

Pass a plan name (`node bin/ap.mjs start verifying-e2e`) and it starts that plan as soon as the console is ready.

Running tasks day to day (`node bin/ap.mjs` can also be replaced directly with `ap`):

```bash
node bin/ap.mjs validate                     # validate the plan first; do not discover typos through a real run
node bin/ap.mjs run demo-pipeline            # runs in the foreground; the log is the orchestrator output
node bin/ap.mjs progress demo-pipeline --watch
node bin/ap.mjs debug parallel-mixed         # parallelism · critical path · cascading failure
node bin/ap.mjs pull demo-pipeline           # collect artifacts
node bin/ap.mjs selfcheck                    # run all 9 plans and verify their expectations
```

After changing code, push it up from Windows with one command (package → upload → unpack → precheck → hot swap → health check, measured at 3.4s):

```bash
node deploy/push-mac.mjs           # --check preflight only; --no-swap deliver without switching
```

> **First install and routine upgrades are two different things.** `install.sh` does `bootout`+`bootstrap`, and is used to change the plist/token;
> `swap.sh` only swaps `app/`, touching neither launchd nor the ledger, so it can be triggered from the node's own execution channel — `install.sh` cannot, it kills the process group carrying the command along with it.

## Three Ways to Get It

| Form | Command | Who should use it |
| --- | --- | --- |
| Source | `git clone` → `node bin/ap.mjs` | Changing code, running CI |
| npm | `npm i -g .` → `ap plans` | Just want to use it, not memorize script paths |
| uv / Python | `uv run protocol/cli.py check` | Validate plans with the Python ecosystem, zero dependencies (PEP 723 inline) |

JS and Python are **two independent implementations**; byte-for-byte alignment of the protocol layer (`protocol/`) is pinned by the parity tests;
pure-contract work such as plan validation can be done on either side, while execution and scheduling exist only once (`orchestrator/`).

Environment variables, the direct ethernet cable, tailscale serve, and the troubleshooting table are in [docs/deploy.md](docs/deploy.md).

## Web Console

```bash
node orchestrator/console/server.mjs                              # http://127.0.0.1:8790
node orchestrator/console/server.mjs --host 0.0.0.0 --port 8792   # view from the LAN
```

Zero dependencies, zero build: one `server.mjs` plus three static files, and events reuse `core/sse.mjs` to push to `/api/stream`.
When the default port 8790 is taken, startup names who holds it (`core/ports.mjs`) and asks you to change `--port`, instead of throwing an `EADDRINUSE`.

![Console (English UI)](docs/console-01.en.png)

- **Look**: the plan DAG (critical path drawn in blue), the task table, ledger readings, critical path and parallelism; a lost connection is marked "unknown ≠ failed".
- **Inspect**: three docks — logs / timeline / artifacts; artifacts preview in place when opened, and can be pulled to disk in one click.
- **Act**: run (spawns the orchestrator; the console itself does not execute user commands), stop, refresh.

The console is the L1 observation entry point: read-only ledger + talking to nodes through the gateway, never parsing the node's SQLite. When listening on a non-loopback address it automatically disables "run/stop" (`CONSOLE_ALLOW_RUN=0` also turns it off); setting `CONSOLE_TOKEN` requires `?token=` or `X-Console-Token`.

## SDK and MCP

The entry point for *another agent*: no shelling out, no URL building, no hand-rolled polling.

```js
import { Platform } from './sdk/index.mjs';

const ap = await Platform.discover();                       // finds the console that is alive
const run = await ap.run('verifying-e2e', { wait: true });   // waits until it finishes
console.log(run.detail.progress, run.detail.critical_path);  // statistics come from the console
```

`sdk/mcp.mjs` is the MCP adapter over the same layer (stdio), where **every tool is one SDK call**, so any MCP host can attach it:

```json
{ "mcpServers": { "agent-platform": { "command": "node", "args": ["D:/src/agent-platform/sdk/mcp.mjs"] } } }
```

Three boundaries (machine-checked by R26 / R27): it never schedules by itself (running a plan is `POST /api/plan/:id/run`), never reads the ledger, never recomputes critical path or parallelism; and the MCP adapter's stdout carries JSON-RPC frames only. Full API, error codes and tool table: [docs/SDK.en.md](docs/SDK.en.md).

## Five Deliberate Design Choices

| Mechanism | What it solves | Key trade-off |
| --- | --- | --- |
| **The `verifying` state** | Finishing ≠ finishing correctly | The node only marks the raw output as `verifying`; the verdict belongs to the control plane (`verifying.owner = control`) and is written back via `POST /resolve_verification`. Non-terminal, does not release downstream, is not re-run on restart |
| **SSE event stream** | Detection latency of polling | An event is only a hint that "you should take a look", not authoritative state; the cursor is `seq` and is backfilled after a disconnect; if it breaks it degrades to polling only (10 serial tasks: 7.5s → 0.5s) |
| **Leases and `suspect`** | Still running, or never hearing from it again | Three-way split `ok` / `suspect(unreachable)` / `suspect(lease_stalled)`, **never failed** — retrying it as a failure means replaying the side effects |
| **Git worktree isolation** | Concurrent edits of same-named files overwriting each other | `isolate: true` gives one tree and one branch per task; if the tree cannot be built the task does not run; **no automatic merge**, just a merge command |
| **Hot-swap upgrade** | Changing the service of the process you are running in | Detach first → really run the new code on a spare port → `kickstart` (no `bootout`) → automatic rollback if the health check fails |

Details are in [ARCHITECTURE.md](ARCHITECTURE.md) (every boundary has a `check-boundaries` assertion) and [docs/protocol.md](docs/protocol.md).

## Runtimes

| runtime | Runs on | Purpose |
| --- | --- | --- |
| `local_shell` | Windows | Local commands, file operations, assertions |
| `local_dsh` | Windows | Local DSH agent (ACP) |
| `shell` | Mac | Remote commands (`zsh -lc`) |
| `dsh_next` | Mac | Remote DSH agent (ACP) |
| `cli:<name>` | Either side | External CLI agent (codex / claude / anything in the declaration table) |

Routing is a pure function and prints its reasoning: explicit `affinity` → explicit `runtime` → platform keyword count → a tie stays on Windows (one hop fewer).

### Who Runs It: `agents.json`

"Which machine a task lands on" and "which assistant the task is handed to" are two separate things. The latter is decided by a declaration table, likewise a pure function:

```json
{
  "default_agent": "coder",
  "agents": {
    "coder":    { "profile": "acp", "capabilities": ["read", "write", "shell", "git", "web"] },
    "reviewer": { "profile": "acp", "patch": "deploy/profiles/review.yml",
                  "capabilities": ["read", "shell", "git"] }
  },
  "rules": [{ "name": "review", "agent": "reviewer", "prompt": "^(?:review|audit|\u5ba1\u67e5|\u8bc4\u5ba1)" }]
}
```

- Selection order: the task's explicit `agent` → the first matching rule → `default_agent`; tasks with `isolate` / `require_artifacts` must have the `write` capability, otherwise the plan is rejected before dispatch.
- `patch` is a permission overlay. Review uses `sandbox: read-only`: it can read and run read-only commands, and write operations are refused outright — **the boundary lives in the permissions, not in the prompt**.
- Misconfiguration fails immediately: a profile that does not exist, a patch that does not exist, a preset declared in the patch that did not take effect (`profile_not_activated`) — all fail before the prompt is sent, and never fall back to the default full-privilege session.
- See the current assignment: `node bin/ap.mjs agents`; add `--plan verifying-e2e` to see who each task in a plan will be dispatched to.

### External CLI agents: `cli-agents.json`

The previous section is about **DSH sessions**. Codex, Claude Code and friends are a different shape: the CLI *is* the executor, so there is no profile to layer on. They go through a declaration table:

```json
{
  "agents": {
    "codex": {
      "bin": ["codex"],
      "args": ["exec", "--json", "-o", "{last_message}", "-", "--skip-git-repo-check", "-s", "{sandbox}"],
      "optional": [{ "when": "model", "args": ["-m", "{model}"] }],
      "prompt": "stdin",
      "env_required": ["FREELLMAPI_API_KEY"],
      "defaults": { "sandbox": "workspace-write" },
      "output": { "kind": "jsonl", "text_file": "last_message", "session_path": "thread_id" }
    }
  }
}
```

- A plan writes `"runtime": "cli:codex"` (or `cli:claude`). The name *is* the runtime, so adding one never touches the schema or the code.
- **How to launch it is data; how to run it exists once.** Timeouts, cancellation, output truncation, the Windows `.cmd` shim, a login shell that cannot see `~/.local/bin` — each solved once in `core/cli-agents.mjs`. A new agent is a JSON block.
- The permission boundary still lives in config: codex's `-s` and claude's `--permission-mode` come from `defaults`, and there is **no** "skip every confirmation" switch (R39 asserts it).
- A missing environment variable, an uninstalled binary, or the CLI reporting `turn.failed` all fail immediately and name what is missing; `ap doctor` prints a separate `adapters` row.
- Placement: local by default (the binary lives on the control plane); only an explicit `affinity: "mac"` sends it to the node.

## What a Plan Looks Like

```json
{
  "plan_id": "demo-pipeline",
  "max_concurrency": 4,
  "tasks": [
    { "task_id": "mac-write", "runtime": "dsh_next", "prompt": "…", "expect": "OK", "timeout_s": 300 },
    { "task_id": "win-verify", "runtime": "local_shell", "prompt": "type build\\x.txt",
      "expect": "OK", "depends_on": ["mac-write"] }
  ]
}
```

Fields are closed-validated by `protocol/schemas/plan.schema.json`; a wrong field name exits 2 outright. `orchestrator/plans/` has 13 directly runnable examples (negative samples included).

## Verification Baseline

```bash
node protocol/check-boundaries.mjs   # 492 assertions
node protocol/test/parity.mjs        # 32/32 JS ≡ Python
node orchestrator/selfcheck.mjs      # 9/9 plans match expectation
node deploy/check.mjs                # 8/8 PASS (really runs one cross-machine task)
```

Thirty regression suites in total (`protocol/test` · `core/test` · `nodes/mac/test` · `orchestrator/test` · `sdk/test` · …); after changing the protocol / control plane / node they must all be green. CI runs twenty-nine of them; `selfcheck` and `deploy/check.mjs` are run manually, and the latter needs a real Mac node.

## Language

Both the CLI and the console are bilingual: `ap --lang en …` or `AP_LANG=en` (Chinese by default). Every string is written twice as `t(Chinese, English)` in one place, `core/i18n.mjs`; data returned by the server and the regexes inside a plan are never translated.

The docs have Chinese versions: [`README.md`](./README.md), [`ARCHITECTURE.md`](./ARCHITECTURE.md), [`docs/CLI.md`](./docs/CLI.md), [`docs/SDK.md`](./docs/SDK.md).

## Transport and the Node Manifest

Where a node lives, where its token comes from, and whether the wire is encrypted — each has exactly one home, so changing it means changing one thing.

| | Single source | Notes |
|---|---|---|
| Address · token · allowlist | `nodes.json` (default `$DSH_AGENT_HOME/nodes.json`) | Precedence: env `GW_URL`/`GW_TOKEN` > manifest entry > built-in `127.0.0.1:8800`. Put only `token_env` in the file — never commit a token |
| Certificates and TLS knobs | `core/tls.mjs` | One set shared by the two external listeners (8800 API / 8767 direct); `DSH_TLS_REQUIRE=1` without a certificate fails immediately instead of silently falling back to plaintext. 8765 binds 127.0.0.1 only and stays plaintext on the loopback hop (tailscale serve terminates TLS in front of it) |
| Where certificates come from | `deploy/certs.mjs` | Generates a local CA plus a leaf cert with openssl (SANs collected from this host automatically) and prints the snippets both sides need |
| Which channel deploys | `deploy/ssh.mjs` + the `ssh` block in `nodes.json` | ssh first (it still works when the node process is down), falling back to `/exec` on 8767 and printing why. `--ssh` / `--http` force one |

```bash
node deploy/certs.mjs          # writes to $DSH_AGENT_HOME/certs
node deploy/certs.mjs --check  # read back subject / SAN / validity / sha256
ap nodes                       # which node you talk to, where its token comes from, which CA is trusted, where ssh points
ap deploy push                 # ssh first, falls back to the execution port (first log line says which won)
ap deploy push --check         # only pre-flight the new code, no switch
node deploy/check.mjs          # prints TLS on that line when the wire is encrypted
```

The allowlist contains only `127.0.0.1` and `::1` by default: the first cross-machine call gets a 403 `peer_not_allowed`. That is deliberate — add the peer to `allow` (or set `DSH_GATEWAY_ALLOW`) and it works. Over the tailnet, use the hostname rather than the IP so the certificate SAN matches.

## Security and contributing

- The execution port runs shell by design: its boundary is an **IP allowlist plus a Bearer token**, not a sandbox. If a non-loopback peer is allowed while no token is set, the node prints a clear warning at startup. See [SECURITY.md](./SECURITY.md).
- Tokens are compared in constant time; every response carries `nosniff` / `no-referrer`, and the console HTML adds a CSP.
- Want to help? Start with the five hard constraints and the pre-commit checklist in [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE).
