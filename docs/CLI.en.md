# ap · Command Line
English | [中文](./CLI.md)
> Sample output below was captured with `--lang en`. The tool speaks Chinese by default (`--lang zh`).

`ap` is the single entry point to this platform: write a plan → run → inspect → collect artifacts → deploy, all in one command.

```bash
ap plans                     # what plans exist, whether they ran, how far they got
ap run verifying-e2e         # run a plan (give the plan name directly)
ap watch verifying-e2e       # keep watching this run
ap debug verifying-e2e       # why it is slow, and which chain is slow
ap console                   # start the web console
```

## Why it exists

Before this, every action was its own separate script: the orchestrator, `observe.mjs`, `cli.mjs`, `validate-plans.mjs`, `deploy/*`.
Each took different arguments, paths had to be written out in full, nobody could remember them, and they were awkward to chain in scripts.

`ap` does only three things:

1. **Collapses them into one table** — `ap <action>`, with a uniform `--help` and exit codes;
2. **Resolves plan names** — `ap run demo-pipeline` is enough; no need to memorize the `orchestrator/plans/` prefix;
3. **Delegates, never reimplements** — scheduling lives in `orchestrator.mjs`, statistics in `observe.mjs`, the node interface in `cli.mjs`.

> Item 3 is a hard constraint, not politeness. Two entry points each computing "parallelism" is worse than having no entry point at all: the same run would produce two answers.
> Boundary rules R3 and R10 now cover `bin/ap.mjs` too — it likewise may not spawn acp itself, nor assemble SSE itself.

## How to invoke it

```bash
node bin/ap.mjs help          # no install needed; usable straight from the repo
npm i -g .                    # install an `ap` onto PATH (bin/ap.mjs)
ap help                       # afterwards it works from any directory
```

`npm run ap -- plans` in the repository is equivalent to `node bin/ap.mjs plans`.

## Command reference

| Command | What it does | Equivalent to |
| --- | --- | --- |
| `ap run <plan> [--reset]` | Runs a plan from the start; foreground output is the orchestrator log itself; the old ledger is archived automatically | `node orchestrator/orchestrator.mjs run <file>` |
| `ap resume <plan>` | Continues from the ledger without re-running what is finished | `… orchestrator.mjs resume <file>` |
| `ap status <plan>` | Status of every task in the ledger | `… orchestrator.mjs status <file>` |
| `ap plans` | Plan overview: task count, ledger progress, validation result | none (reads files and ledgers) |
| `ap validate [plans…]` | Validates plans; with no arguments, validates all of them plus the negative samples | `node orchestrator/validate-plans.mjs` |
| `ap progress <plan>` | Progress bar plus per-task status | `node orchestrator/observe.mjs progress <file>` |
| `ap watch <plan>` | Same as above, refreshing continuously | `… observe.mjs progress <file> --watch` |
| `ap debug <plan>` | Timeline · wall clock · parallelism · critical path | `… observe.mjs debug <file>` |
| `ap pull <plan>` | Pulls node artifacts back to the local machine | `… observe.mjs pull <file>` |
| `ap artifacts <plan>` | Lists artifacts already written to disk | `… observe.mjs artifacts <file>` |
| `ap start [--port] [--no-open] [plan]` | One-click console: pick a port → wait until it answers → open a browser | `node bin/start.mjs` |
| `ap console` | Starts the Web console | `node orchestrator/console/server.mjs` |
| `ap node <subcommand>` | Node client (submit / wait / logs / artifacts / verification…) | `node orchestrator/cli.mjs …` |
| `ap agents [--plan <plan>]` | Agent declaration table and rules; with `--plan`, shows who each task is assigned to | none (reads `agents.json`; selection logic lives in `core/agents.mjs`) |
| `ap nodes` | Show which node you talk to, where the token and CA come from, who is allowed | `--json` |
| `ap doctor` | Health check: node, directories, plans, ledgers, node, ports | none |
| `ap deploy check` | End-to-end four-layer health check | `node deploy/check.mjs` |
| `ap deploy push` | Packages, uploads and hot-swaps the Mac node (ssh first) | `node deploy/push-mac.mjs` |
| `ap selfcheck [plan name]` | Runs every plan and checks the EXPECT table | `node orchestrator/selfcheck.mjs` |
| `ap test [filter]` | Runs `test:all` (the same chain as CI) | `npm run test:all` |
| `ap version` | Version, protocol version, node, repository path | none |

## How to supply a plan name

All three forms are accepted, and they are equivalent:

```bash
ap run demo-pipeline                              # plans/demo-pipeline.json
ap run demo-pipeline.json                         # this name in the current directory
ap run orchestrator/plans/demo-pipeline.json      # full path
```

When it cannot find one, it does not stay quiet:

```text
$ ap run nope
ap: no such plan nope
    usage: ap run <plan>
    plans: artifact-e2e, auto-route, demo-pipeline, e2e-app, fail-propagation, hybrid-local-remote, mixed-runtimes, parallel-mixed, resume-demo, retry-demo, sse-latency, verifying-e2e, worktree-demo
```

## Command by command

### ap run / resume / status

```bash
ap run demo-pipeline                 # Ctrl+C stops it; the ledger is runtime/state/<plan_id>.json
ap resume demo-pipeline              # resume from the ledger: finished tasks are not re-run
ap run demo-pipeline --reset         # the ledger still has unfinished tasks, but you really want to start over
ap status demo-pipeline
```

`run` is foreground and blocking: the orchestrator output is wired straight into your terminal, so "why is this task stuck" is visible directly.
For an always-on background process, use `ap console` — it spawns the same orchestrator.

`run` and `resume` divide the work between them by means of the ledger (`runtime/state/<plan_id>.json`), so `run` looks at the ledger before it acts:

| Ledger state | What `ap run` does |
| --- | --- |
| No ledger | Runs directly |
| All tasks finished (completed / failed / cancelled) | Archives the old ledger as `<plan_id>.prev.json`, then runs from the start |
| Tasks still unfinished (pending / submitted / running / suspect) | Refuses, exit code 2, and points at `ap resume <plan>` |
| With `--reset` | Archives unconditionally, then runs from the start (giving up on tracking those unfinished tasks) |

Without this step, running `ap run` again on an already-finished plan would be read by the orchestrator as "all complete" and it would exit immediately —
a 0.4 s success that actually dispatched no task at all. Archiving rather than deleting, because the previous ledger is troubleshooting evidence.

```text
$ ap run demo-pipeline
ap: ledger archived as demo-pipeline.prev.json, running from the top (previous round completed 4/4; use ap resume to continue)
```

The output of `status`:

```text
plan verifying-e2e state=D:\src\agent-platform\runtime\state\verifying-e2e.json
{"completed":2,"failed":1}
  mac-pass      completed  gw=mac-pass  agent=coder (acp)
  mac-fail      failed     gw=mac-fail  agent=coder (acp)
  win-pass      completed  gw=-  agent=-
```

### ap plans

```text
  Plan                    Tasks Ledger
  artifact-e2e            2     not run
  auto-route              3     3/3
  demo-pipeline           4     4/4
  e2e-app                 3     not run
  fail-propagation        3     3/3 · 1 failed · 1 cancelled
  hybrid-local-remote     4     4/4
  mixed-runtimes          4     4/4
  parallel-mixed          4     4/4
  resume-demo             2     2/2
  retry-demo              2     2/2
  sse-latency             10    not run
  verifying-e2e           3     3/3 · 1 failed
  worktree-demo           4     not run

  13 plans, all pass protocol validation
```

"Not run" and "half-run" are displayed separately: the former has no ledger, while the latter writes fields such as `ran 2 · awaiting verification 1`.
`--json` emits the same rows, for scripts.

### ap validate

```bash
ap validate                          # all plans + plans/invalid/ negative samples (negative samples must be rejected)
ap validate verifying-e2e            # validate only one
ap validate verifying-e2e --verbose
```

With no arguments it delegates to `validate-plans.mjs`, checking both directions — "every positive sample passes, every negative sample is rejected" —
because if only the positive direction were run, a validator that always returns ok would fool CI too.

### ap progress / watch / debug

```text
$ ap progress verifying-e2e
plan verifying-e2e  [###################.........] 2/3  1 bad
wall 3.1s (final)

  completed mac-pass mac    2.9s x1  deps=-            contains "VERIFY_MAC_PASS_7f3a"
  failed    mac-fail mac    3.0s x1  deps=-            validation failed | missing "expected_but_absent_9c1e"
  completed win-pass win    98ms x1  deps=-            contains "VERIFY_WIN_PASS_2b8d"

critical path mac-fail  (3.0s)
```

`debug` is the entry point for "why is it slow": the timeline gives event ordering, wall clock and parallelism give efficiency, and the critical path gives the chain that actually determines total duration.
It shares the same statistics implementation as the Web console (`runStats` / `criticalPath` in `core/plan.mjs`), so the numbers on both sides always agree.

> Disconnection (`suspect`) is shown in the UI as "unknown", not "failed" — those are two different things, and conflating them replays side effects.

### ap pull / artifacts

```bash
ap pull verifying-e2e            # pull back from the node into runtime/artifacts/<plan_id>/<task_id>/…
ap artifacts verifying-e2e       # only look at what has already been pulled
```

Writing artifacts to disk has exactly one implementation (`orchestrator/artifact-pull.mjs`), and both the CLI and the console call it — boundary rule R21 pins this down.

### ap start

`ap console` only listens. It does not care what happens when the port is taken, when "started" is true, or whether to open a browser. `ap start` adds exactly those four things:

```bash
ap start                        # serve on 8790 (walks forward when taken) and open a browser
ap start --port 8791 --no-open  # another port, no browser
ap start --check                # preflight only: node / port / plans / node health
ap start verifying-e2e          # start that plan as soon as the console is ready
```

Three wrappers, pick any (they are equivalent):

```bash
node bin/start.mjs     # same everywhere
./start.sh             # macOS / Linux
start.cmd              # double-click on Windows (pure ASCII, survives legacy code pages)
```

A taken port is not a stack trace — it is one line with the owner, then **the next free port** (only a fully occupied span of 20 exits 1):

```text
! 8790 is taken (38176 C:\nvm4w\nodejs\node.exe C:\Users\…\proxy.mjs), using 8791
```

On success it prints six lines; the plan count is what the console actually scanned:

```text
  console ready · 2.0.0

  url     http://127.0.0.1:8792/
  state   D:\src\agent-platform\runtime\state
  plans   13 · D:\src\agent-platform\orchestrator\plans
  node    http://192.168.1.2:8800
  run     enabled (Run / Stop in the UI work)
  log     D:\src\agent-platform\runtime\logs\start-2026-12-07T17-41-16.log
```

It **does not run plans by itself**: even with a plan name it only does `POST /api/plan/<id>/run`, the same path as the Run button. So there is exactly one scheduler writing the ledger (`boundaries.json` rule R25 machine-checks this).

`Ctrl+C` shuts down and frees the port. Exit codes: 0 clean shutdown / 1 could not start / 2 bad arguments.

### ap console

```bash
ap console                                  # http://127.0.0.1:8790
ap console --port 8791
ap console --host 0.0.0.0 --port 8792       # visible on the LAN (run/stop is disabled automatically)
ap console --no-run                         # read-only mode
```

Default port is 8790. When it is taken you do not get an EADDRINUSE stack; instead it **says clearly who took it** and exits 1:

```text
$ ap console
console: port 8790 is in use (3012 C:\Program Files\nodejs\node.exe C:\src\proxy.mjs)
console: pick another port — ap console --port 8791 — or stop the process holding it
```

The occupant lookup lives in `core/ports.mjs` (argv fully hard-coded, accepting only one integer port),
and the "console port" check in `ap doctor` uses the same copy — one question asked once, with only one wording.

For details see the "Web console" section of the README.

### ap nodes

`ap node` bypasses the orchestrator to talk to a node directly; `ap nodes` answers "which node am I actually talking to, and why do I trust it". Two different questions.

```text
$ ap nodes
清单 D:\src\agent-platform\runtime\nodes.json（不存在，用默认值）
  节点        （未指定）
  地址        http://127.0.0.1:8800
  令牌        没有
  CA          （未配置）
  pin         （未配置）
  监听        0.0.0.0:8800
  放行        127.0.0.1, ::1
  ssh         （未配置，部署只能走执行口）
```

With a manifest in place (`$DSH_AGENT_HOME/nodes.json`):

```text
$ ap nodes
清单 D:\src\.tmp-nodes-demo\nodes.json
  节点        mac-mini
  地址        https://mac-mini.local:8800
  直连        https://mac-mini.local:8767
  令牌        没有
  CA          D:\src\.tmp-nodes-demo\certs\ca.pem
  pin         3f9a…c0503
  监听        0.0.0.0:8800
  放行        100.64.0.10, 192.168.1.2
  ssh         you@<mac-host>:22  私钥 C:\Users\you\.ssh\id_ed25519
  ! 没有令牌（GW_TOKEN 或 nodes.json 的 token_env 都没给）
```

(The field labels are Chinese because the screen was captured in the default language; `AP_LANG=en` renders them in English.)

The manifest looks like this (relative paths resolve against its own directory, so certificates can live next to it):

```json
{
  "version": 1,
  "self": "mac-mini",
  "nodes": {
    "mac-mini": {
      "url": "https://mac-mini.local:8800",
      "wire": "https://mac-mini.local:8767",
      "ca": "certs/ca.pem",
      "pin": "<sha256 hex>",
      "token_env": "GW_TOKEN",
      "bind": "0.0.0.0",
      "port": 8800,
      "allow": ["<control-plane-ip>"],
      "ssh": { "host": "<mac-host>", "user": "you", "key": "C:/Users/you/.ssh/id_ed25519" }
    }
  }
}
```

Precedence is "environment variable > manifest entry > built-in default" (`127.0.0.1:8800`, loopback-only allowlist). Three things that bite:

- **Do not put the token in the file** — write `token_env` naming an environment variable. A literal `token` still works but raises a warning (the file may end up committed).
- **A broken manifest is an error, not "unconfigured"**: malformed JSON is a `✗` because silently falling back to the default makes you believe you are talking to A while it is B.
- **`https` with neither CA nor pin** warns: those requests will fail with `cert_untrusted` rather than silently being accepted.

`--json` is for scripts (the token is masked as `***`, the CA as `<set>`). `ap doctor`'s "node address" row reads the same conclusion, so the two never disagree.

### ap deploy check / push

`ap deploy push` packages this code, sends it to the Mac node and hot-swaps it. There are two transports:
**ssh** (preferred) and the **execution port** (chunked HTTP upload).

```bash
ap deploy check              # end-to-end check (local bridge -> node -> direct channel -> ssh -> protocol)
ap deploy push               # default auto: try ssh when configured, fall back to the port
ap deploy push --ssh         # ssh only; fail loudly when unset or unreachable
ap deploy push --http        # execution port only
ap deploy push --check       # run check after pushing
ap deploy push --no-swap     # upload without hot-swapping
```

The first line says which transport was used, and why:

```text
$ ap deploy push --check
通道 ssh（nodes.json 配了 ssh，优先试它）
PACKED   128 个文件 4211 KB
UPLOADED app.tgz 182331 B sha256 6f1c… → /Users/you/AgentPlatform/staging
UNPACKED → app/
SWAP_OK  3.4s
```

When auto falls back to the port it prints the reason (`ssh 连不上：Permission denied (publickey,password,keyboard-interactive)`) —
a silent transport switch is harder to debug than the switch itself.

Configure ssh in the manifest (relative paths resolve against its own directory):

```json
"ssh": {
  "host": "<mac-host>",
  "user": "you",
  "port": 22,
  "key": "C:/Users/you/.ssh/id_ed25519",
  "remoteShellKind": "posix"
}
```

Four things that bite:

- A passphrase-protected key makes ssh wait for interactive input, which hangs a CI or agent session. Strip it (`ssh-keygen -p -f <key> -N ''`) or run an ssh-agent and point `SSH_AUTH_SOCK` at it.
- `remoteShellKind: "cmd"` is for nodes whose default shell is cmd.exe; the remote command then may not contain a double quote — `deploy/ssh.mjs` fails instead of guessing cmd's escaping rules.
- The node itself needs `curl` (the health probe runs remotely: `curl -sS -m 8 http://127.0.0.1:8800/health`, with `-k` under TLS — that is a liveness probe, not a trust decision).
- The ssh shell is sshd's **non-login shell**, whose `PATH` normally has no `node` (the Mac we tested had only `/usr/bin:/bin:/usr/sbin:/sbin`). `find_node()` in `deploy/mac/swap.sh` and `install.sh` looks itself: `AP_NODE` → `~/.local/bin` → `/opt/homebrew/bin` → `~/.volta/bin` → the nvm / fnm / asdf version directories → and only then `command -v node`. If node lives elsewhere, point at it with `AP_NODE=/path/to/node ap deploy push`. The message says "node not found", never "not installed": keeping those apart is what stops someone reinstalling node for nothing.

On Windows, pick the ssh client carefully: the built-in `C:\Windows\System32\OpenSSH\ssh.exe` exits 255 with no output for every argument;
the working one is `C:\Program Files\Git\usr\bin\ssh.exe`. `deploy/ssh.mjs` tries Git -> Program Files -> System32 -> PATH,
and accepts a candidate only when `ssh -V` actually prints a version, not merely when the file exists.

### ap node

```bash
ap node                      # print the subcommand table
ap node health               # node health, lease parameters, protocol version
ap node submit "<prompt>"    # submit a task straight to the node (bypassing the plan graph)
ap node wait <task_id>       # wait for it to finish
ap node logs <task_id> 50
ap node list 20
```

`ap node` is `orchestrator/cli.mjs`, unchanged down to the last character. It is the back door for talking to a node directly, bypassing the orchestrator;
it is very useful when troubleshooting, but please do not use it for normal scheduling.

### ap agents

"Which machine a task lands on" is decided by `runtime`; "which assistant it is handed to" is decided by `agents.json`. This command shows only the latter:

```text
$ ap agents
  registry D:\src\agent-platform\agents.json
  default  coder

  * coder     profile=acp     capabilities=read,write,shell,git,web
    patch     -
    about     Default executor: may modify the repo and run commands
    reviewer  profile=acp     capabilities=read,shell,git
    patch     D:\src\agent-platform\deploy\profiles\review.yml
    about     Read-only reviewer: can read files and run tests; writes are denied by the profile

  rule review      -> reviewer  prompt=/^(?:review|audit|\u5ba1\u67e5|\u8bc4\u5ba1|\u68c0\u67e5\u4ee3\u7801|\u8bc4\u4f30\u4e00\u4e0b)/i
```

`*` marks the default agent. `patch` shows the expanded absolute path; a file that does not exist is flagged separately (that is a configuration error, not a warning).

`--plan` walks the real selection logic and tells you who each task in a given plan ultimately goes to:

```text
$ ap agents --plan verifying-e2e
  …
  assignment for plan verifying-e2e:
    mac-pass        coder     runtime=dsh_next  (default_agent)
    mac-fail        coder     runtime=dsh_next  (default_agent)
    win-pass        -         runtime=local_shell(shell runtime (no agent))
```

The parentheses hold the reason, with four possible values: `explicit` (the task declares its own `agent`), `rule <name>` (a rule matched),
`default_agent` (fallback), `shell runtime (no agent)` (`shell` starts no ACP session, and recording an agent there would only make the ledger lie).

`--json` is for scripts and includes each agent's `profile` / `patch` / `patch_exists` / `capabilities`.

This command **does not** recompute keyword routing or keep a second rule table: `runtime` calls `routeTask` from `core/plan.mjs`, and
agent selection calls `selectAgent` from `core/agents.mjs` — if we copied that here, `ap agents` saying coder while the actual dispatch is reviewer would be
worse than not having the command at all. With a `✗` (invalid declaration table, missing patch) the exit code is 1; a profile that merely does not exist on this machine is only a reminder.

### ap doctor

```text
$ ap doctor
  ✓ node          v24.21.0
  ✓ code dir      D:\src\agent-platform · v2.0.0
  ✓ data dir      D:\src\agent-platform\runtime\state
  ✓ plans         13 plans · protocol 1.0.0 validated
  ✓ ledgers       9 files · 0 in flight
  ✓ agents        2 · default coder · 1 rule
  ! adapters      2 · codex, claude · codex is missing FREELLMAPI_API_KEY
  ✓ node          http://192.168.1.2:8800 · 2 worker
  ! console port  8790 in use (3012 C:\Program Files\nodejs\node.exe C:\src\proxy.mjs)

doctor: all checks passed
```

`✓` passes, `!` is a reminder, `✗` fails; only `✗` turns the exit code into 1.
An unreachable node is only a reminder: local plans (`local_*`) still run as usual, only remote tasks will wait.

The "agents" row checks `agents.json`: an invalid declaration table, or a `patch` pointing at a nonexistent file, is a `✗` (dispatch would be guaranteed to fail);
a `profile` that does not exist on this machine is only a `!` — this machine may only run local tasks, and the remote node verifies things for itself.
The "adapters" row checks `cli-agents.json`: nothing declared is `✓` (built-in runtimes only); declared but the binary cannot be found is `!` (only the built-in runtimes work here — actually using that runtime fails hard with `cli_agent_not_installed`);
installed but missing an environment variable it declares (say codex's `FREELLMAPI_API_KEY`) is only a `!` — that is this machine's environment, not a config error.

An occupied port is printed together with the occupant (`core/ports.mjs`), so you no longer have to dig through `netstat` yourself.

### ap test

```bash
ap test                  # run all 30 steps of test:all, stopping at the first failure
ap test console          # run only the step whose name contains console (substring match)
ap test lease
```

It uses `test:all` from `package.json`, the same chain as CI, without keeping a second list of its own.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The run failed (red tests, failed validation, a failed task in the orchestrator) |
| 2 | Usage error (unknown action, plan name not found, missing subcommand) |

Delegated commands pass their exit codes through unchanged — that is what lets `ap run … && ap pull …` short-circuit as expected in scripts.
`Ctrl+C` is forwarded to the child process, and no orphan processes are left behind.

## External CLI agents (`cli:<name>`)

Besides the four built-in runtimes, a plan's `runtime` may be `cli:<name>`, where `name` is a key in `cli-agents.json`:

```json
{ "task_id": "review", "runtime": "cli:claude", "prompt": "Read-only review of docs/CLI.md; list inconsistencies",
  "model": "claude-sonnet-4-5", "expect": "REVIEW_DONE", "timeout_s": 600 }
```

- How to launch is **data** (`cli-agents.json`); how to run it has exactly one implementation (`core/cli-agents.mjs`). Adding a CLI is a JSON block.
- Local by default (the binary lives on the control plane); an explicit `"affinity": "mac"` sends it to the node.
- `model` only means something to an external CLI (codex `-m` / claude `--model`); built-in runtimes ignore it.
- A broken table, a missing binary, or a missing declared environment variable fails **before** dispatch and names what is missing; once running, the CLI reporting `turn.failed` / `is_error` counts as failure too (even with exit code 0).
- Check the "adapters" row of `ap doctor`, or `ap agents` for built-in assistants — those are two different sets, and CLI agents do not go through `agents.json`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `AP_NODE` | Path to the real node. It must be set when running `ap` inside an Electron host (`process.execPath` points at the Electron binary), otherwise execution is refused — spawning a `.mjs` with Electron would pull up another Electron |
| `AP_CLI_AGENTS_FILE` | Use a different external CLI agent declaration table; default `<repo>/cli-agents.json`. A plan's `runtime: "cli:codex"` reads it |
| `GW_URL` / `GW_TOKEN` | Override the node address and token (the default reads `nodes.json`, see `ap nodes`); with neither set nor a manifest, `http://127.0.0.1:8800` |
| `DSH_NODES_FILE` | Use a different node manifest; default `$DSH_AGENT_HOME/nodes.json` |
| `GW_CA` / `DSH_TLS_CA` | Which CA to trust (for a server or a self-signed CA). Unset uses the system trust store |
| `GW_PIN` | Certificate fingerprint (sha256, colons and uppercase accepted). A pin without a CA still fails with `cert_untrusted` first — a pin is not a "skip certificate validation" switch |
| `GW_INSECURE` | `1` disables client certificate validation. Temporary debugging only |
| `DSH_TLS_CERT` / `DSH_TLS_KEY` | Server certificate and key (shared by all three listeners; only `core/tls.mjs` reads them) |
| `DSH_TLS_REQUIRE` | `1` means startup fails without a certificate instead of silently falling back to plaintext |
| `DSH_TLS_CLIENT_CA` | When set, enables mutual TLS (clients must present a certificate) |
| `DSH_TLS_MIN_VERSION` | Minimum TLS version, default `TLSv1.2` |
| `GW_TIMEOUT_MS` | Timeout of a single node request, default 60000 |
| `DSH_AGENT_HOME` | Changes the data directory (ledgers / artifacts / work trees all live under it), default `<repo>/runtime` |
| `CONSOLE_HOST` / `CONSOLE_PORT` | Console listen address and port, default `127.0.0.1:8790` |
| `CONSOLE_ALLOW_RUN` | When `0`, the console is read-only (it becomes read-only automatically when listening on a non-loopback address) |
| `CONSOLE_GW_TIMEOUT_MS` / `CONSOLE_GW_HEALTH_MS` | The console's two bounds when asking the node, in ms: normal requests default to 5000; the health probe defaults to 2000 |
| `AP_LANG` | Output language `zh` / `en`, equivalent to adding `--lang en` to every command. Precedence: `--lang` > `AP_LANG` > `LC_ALL`/`LC_MESSAGES`/`LANG` > `zh` |
| `ORCHESTRATOR_SUSPECT_POLICY` | What happens after contact is lost. `auto` (default) escalates on evidence: requeue when the node forgot the task, ask the node to cancel when the budget is spent, record `orphaned` when even cancellation cannot be delivered; `off` restores the old behaviour (mark suspect, wait forever) for A/B or "I want a human watching this plan" |
| `ORCHESTRATOR_SUSPECT_AFTER_MS` | How long without a heartbeat counts as unreachable (default 45000). It only affects when suspicion starts, not the verdict; the heartbeat itself is node-side, `DSH_HEARTBEAT_MS` (default 10000) |
| `ORCHESTRATOR_SUSPECT_GRACE_MS` / `ORCHESTRATOR_SUSPECT_MIN_MS` | The post-loss budget: `max(started + timeout_s + grace_ms, lost + min_ms)`, defaults 60000 / 300000. The later of the two constraints wins |
| `ORCHESTRATOR_RECLAIM_RETRY_MS` / `ORCHESTRATOR_MAX_RECLAIM` | Retry interval (default 30000) and attempt cap (default 3) for asking the node to cancel; past that it records `orphaned` — unknown, never disguised as failure |
| `CONSOLE_TOKEN` | When set, requires `?token=` or `X-Console-Token` |

## A common end-to-end flow

```bash
# 1. write a plan (JSON produced in a DSH session is enough)
#    minimal shape: plan_id + tasks[]; each task has task_id / prompt / depends_on

# 2. validate first, then run; do not discover typos through a real run
ap validate demo-pipeline

# 3. run; watch it in the foreground, Ctrl+C is a clean stop
ap run demo-pipeline

# 4. inspect the result: progress, timeline, critical path
ap progress demo-pipeline
ap debug demo-pipeline

# 5. collect artifacts
ap pull demo-pipeline
ap artifacts demo-pipeline
```

If it breaks halfway, run `ap resume demo-pipeline`; completed tasks are not re-run.

## Wiring into scripts / CI

```bash
# do not deploy unless validation passes (exit codes 2 and 1 are both non-zero)
ap validate && ap deploy push --check
```

```powershell
# PowerShell 5.1 has no &&; check step by step
node bin/ap.mjs validate; if ($LASTEXITCODE -ne 0) { exit 1 }
node bin/ap.mjs deploy push --check
```

Machine-readable output always comes with `--json`: `ap plans --json`, `ap doctor --json`, `ap version --json`, `ap progress --json`.

## Who owns what (and why ap does not do the work itself)

| Layer | Location | How ap relates to it |
| --- | --- | --- |
| Decision (L0) | `orchestrator/plans/*.json` | ap only reads them, to list plans and resolve names |
| Control plane (L1) | `orchestrator.mjs` / `observe.mjs` / `console/` / `bin/ap.mjs` | ap itself is the entry point of L1; every action is delegated |
| Protocol (L2) | `protocol/` | ap only calls `validatePlan` / `parse`, and does not touch field definitions |
| Execution node (L3) | Mac `nodes/mac/agent.mjs` | ap uses it indirectly through the gateway; `ap node` is the direct back door |

So when `ap` misbehaves, first look at what it translated your arguments into (every entry in `ap help` states its equivalent original command),
then go and look at that original command's own tests.

The entry point for *another agent* is not `ap` but the SDK and MCP adapter in [`docs/SDK.en.md`](./SDK.en.md):
they wrap the same HTTP surfaces (the console's `/api/*` plus the node's `/tasks`) as functions, without going through a shell.


## Python side: one command with uv

The protocol layer has always had two implementations (`semantic.mjs` / `semantic.py`, parity aligned byte for byte). Previously the Python one could only be called from tests,
which amounted to "implemented but unusable". Now it has an entry point, with zero dependencies (it imports only `json/os/re`) and no Node installation required:

```bash
uv run protocol/cli.py version
uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
uv run protocol/cli.py classify "gateway 502 bad gateway"
uv run protocol/cli.py transition running verifying
```

The PEP 723 header sits at the top of `cli.py` (`requires-python = ">=3.9"`, `dependencies = []`), so `uv` picks an interpreter for itself,
without writing a `pyproject.toml` or creating a virtual environment. If you want to skip `uv`, the system python works too: `python protocol/cli.py check <file>`.

`npm run py -- check <file>` is a shortcut for the same thing.

The Python side is bilingual too: `uv run protocol/cli.py --lang en help`, or `AP_LANG=en`. The precedence is exactly the same as `ap` (`--lang` > `AP_LANG` > `LC_ALL`/`LC_MESSAGES`/`LANG` > `zh`).

```text
$ uv run protocol/cli.py --lang en check orchestrator/plans/demo-pipeline.json
ok    orchestrator/plans/demo-pipeline.json  (plan)
      (topology not judged: for cycles / dangling dependencies use node bin/ap.mjs validate orchestrator/plans/demo-pipeline.json)
```

**It only does L2.** Structural validation, normalization, error classification and the state machine all live in the protocol layer;
plan topology (duplicate ids / dangling dependencies / cycles) is judged by the control plane in `core/plan.mjs`, and is deliberately not done here —
two implementations of the same question would give two answers, which is far more expensive than one missing command. That is why the output always carries that "topology not judged" line.

The agreement of the two sides is pinned by `protocol/test/python_cli.mjs`: the repository's 13 plans, one bad sample, one cycle sample,
and the classification result of the same error text — Python and Node must hand down the same judgement.


## Language

The output of `ap` is bilingual; switch language on the same command, no second install.

```bash
ap --lang en doctor        # this one command speaks English
AP_LANG=en ap plans        # the whole shell session speaks English
ap --lang zh help          # switch explicitly back to Chinese
```

Precedence: `--lang <zh|en>` / `--lang=<zh|en>` > `AP_LANG` > `LC_ALL` / `LC_MESSAGES` / `LANG` > `zh` by default.

`ap` writes the selected language back to `AP_LANG`, so delegated child processes (the orchestrator, `observe.mjs`, the console, node clients) automatically speak the same language — no script has to parse `--lang` again.

The implementation lives in exactly one place: `core/i18n.mjs`. Strings are **written twice at the call site**, as `t('未跑', 'not run')`, with no keyed catalog: missing one side is a syntax error, caught at compile time; a keyed table that misses an entry silently falls back to Chinese at runtime or prints the key at the user.

Two boundaries:

- **Data returned by the server is not translated**: plan names, task ids, the orchestrator's original error text all pass through verbatim — translating them would be forging evidence.
- **The rule regexes in `agents.json` are data and are not translated** (`^(?:review|audit|审查|评审)`); in English mode only non-ASCII is *displayed* as `\uXXXX`, the source is unchanged.

The Web console has its own switch (the `EN` / `中` button in the top bar), with the state kept in the browser's `localStorage`; data returned by the server is likewise not translated.

The docs are two files rather than a switch: `README.md` / `ARCHITECTURE.md` / `docs/*.md` come in pairs with the same-named `.en.md`, linking to each other from the first line.

## Troubleshooting

**`ap: the current process is Electron, AP_NODE must be set`**

That means you are running `ap` inside DSH / Electron rather than in a terminal. Find the real node:

```powershell
# where the local DSH-bundled runtime lives (the version number changes)
Get-ChildItem "$env:USERPROFILE\.dsh\dsh-runtimes\*\dependencies\node\bin\node.exe"
```

```powershell
$env:AP_NODE = "C:\Users\<you>\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
ap plans
```

**The console port is taken**

`ap doctor` will point it out. Change the port: `ap console --port 8791`.
Note that something else may be running on 8790 — the first version of this document wasted time on exactly that; requests returned `not found` instead of the console.

**The node is unreachable but the plan is all `local_*`**

Run as usual. That is exactly why `ap doctor` marks it as a reminder rather than a failure.

**Plan validation reports `unknown field: id`**

Every task in a plan uses `task_id`; do not write `id` — the schema is `additionalProperties: false`.
The internal ledger indexes by id, and that is filled in by `core/plan.mjs` itself; you do not write it.

**`ap deploy push` says "no ssh config"**

The manifest has no ssh block. Add one, or pass `--http` explicitly.

**`ap deploy push --ssh` reports Permission denied**

Your public key is not on the Mac. Run `ssh-copy-id -i ~/.ssh/id_ed25519.pub you@<host>`, or append it to
`~/.ssh/authorized_keys` by hand (`chmod 700 ~/.ssh`, `chmod 600 ~/.ssh/authorized_keys`).

**Pushing code to GitHub fails with `could not read Username for 'https://github.com'`**

Unrelated to `ap deploy push` (that path does not use git). git over HTTPS needs credentials, and with no tty
(an agent session, say) `credential.helper=manager` fails outright — run one command with a GitHub token in a header instead.
