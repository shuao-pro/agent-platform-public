# Architecture and Responsibility Boundaries (v2.0.0)
English | [中文](./ARCHITECTURE.md)

This file is an **executable architecture agreement**, not explanatory prose: every clause can be asserted with `node protocol/check-boundaries.mjs`.
Read it before touching code, and run the assertion once after the change — violating a boundary prints `FAIL R<n>` and exits with a non-zero code.

## 1. Six layers, one-line responsibility

| Layer | Location | One line | Typical sign of a crossed boundary |
|----|------|--------|--------------------|
| L0 Decision layer | `orchestrator/plans/*.json` (written by DSH sessions or people) | Decides **what to do**: split the task graph, write prompts, declare verification conditions | Using an LLM to judge "are the dependencies met?"; editing the ledger directly; POSTing to the gateway directly; deciding which machine a task lands on |
| L1 Control plane | `orchestrator/orchestrator.mjs`, `observe.mjs`, `lease.mjs`, `events.mjs`, `cli.mjs`, `validate-plans.mjs`, `console/`, `bin/ap.mjs` | Judges readiness, picks nodes, dispatches tasks, collects results, **judges the verification predicate on `verifying`**, **judges contact loss (suspect)**, retries with backoff, writes the ledger | Spawning runtime processes directly; parsing a node's SQLite; running user commands itself (except `local_shell`); judging "are the dependencies met" itself (handed to `core/plan.mjs`) |
| L2 Protocol layer | `protocol/` (schemas + semantics + semantic.mjs/semantic.py) | The **common language** of both ends: fields, state machine, error classification | Doing IO; doing routing; advancing state; knowing that any machine exists |
| L3 Execution node | Mac `nodes/mac/agent.mjs` (+ `store.mjs` / `artifacts.mjs`) | Takes tasks, queues them, runs the runtime, emits events, registers artifacts, survives crashes; **mints and renews the lease at execution time**; when a predicate is declared, hangs the finished work as `verifying` for the control plane to judge | Deciding whether a task should be its own; reading plan files; **judging the verification predicate itself**; editing another node's ledger; pushing to the control plane (currently a pull model) |
| L4 Adaptation layer | `core/acp.mjs` (shared by both ends) + `nodes/win/local-dsh.mjs`, `nodes/mac/runtime-acp.mjs`, `runtime-shell.mjs` | Packages "run an agent once" into a single call: spawn→handshake→prompt→collect the stream→cancel→destroy | Deciding whether the task succeeded or failed (verification is L1); understanding prompt content |
| L5 Worker | `dsh --profile acp` subprocess, `/bin/zsh` | Does the actual work | Editing the ledger; emitting protocol events itself (L4 emits on its behalf) |

```
L0 writes plan ──▶ L1 judges readiness/routes ──HTTP──▶ L3 node ──▶ L4 adapt ──▶ L5 worker
                    │                          │
                    └──── L2 protocol layer (both ends import it, it belongs to neither) ────┘
```

## 1.4 Who owns the verification state (`verifying`)

The `running → verifying → completed|failed` split in the state machine is deliberate, because **executing successfully** and **being correct** are two different things.

| Who | Does | Does not do |
|----|--------|----------|
| L3 node | After the runtime finishes, if the task declared `expect`/`expect_regex`, hangs the state truthfully as `verifying` together with the raw output; keeps the result and artifacts | Does not evaluate the predicate, does not score, does not overrule on its own |
| L1 control plane | Pulls `verifying` tasks, runs the predicate judgment, writes the conclusion back through `POST /resolve_verification` | Does not re-run the task itself, does not bypass the ledger |
| L2 protocol layer | Defines `verifying.owner = control`, `terminal = false`, and the allowed successor states | Takes no part in judging, does not know machines exist |

Three hard constraints (`orchestrator/test/verifying.mjs` guards them):

1. `verifying` is not a terminal state; downstream tasks are not released.
2. On node restart a `verifying` row is not re-run (re-running would duplicate side effects); it waits for the control plane to supply the verdict.
3. A predicate that does not hold is accounted as `semantic` and is not retried by default; whether to retry depends only on the plan's `retry_on_validation`.

## 1.45 Who owns the event stream (push)

`GET /events` is a **one-way hint channel**, not a state source. Once this boundary loosens, the control plane starts trusting the fields inside the push — and the push is written at "the moment the event happened", with no guarantee that it is the latest state.

| Who | Does | Does not do |
|----|--------|----------|
| L3 node | Broadcasts an event after the write succeeds; offers `?since=` replay and live subscription | Does not judge "should this be completed"; does not stuff conclusions into events |
| L1 control plane | Subscribes to events to decide "when to go look", then pulls `get_task` as usual | Does not treat the event payload as authoritative state; does not assemble SSE frames itself |
| L4 Adaptation layer | `core/sse.mjs` defines the one and only frame format and both connection ends | Mixes in no business semantics |

Two hard constraints (R10 / R11):

1. `text/event-stream` appears only in `core/sse.mjs` — two hand-written frame formats at the two ends are bound to drift.
2. Nodes must not carry verdict-type conclusions in events — the judgment authority sits in the control plane (see 1.4).

## 1.47 Who owns the lease and the contact-loss judgment

This answers "is this task still running, or will I never hear from it again". The verdict has exactly one source, otherwise you get the deadlock where "the control plane thinks it is unreachable and the node thinks it is fine".

| Who | Does | Does not do |
|----|--------|----------|
| L3 node | Mints `lease_token` at execution time, renews it every `HEARTBEAT_MS`, returns it at wrap-up; reports `heartbeat_at` in `/get_task` | Does not judge itself unreachable, does not treat an expired lease as a failure |
| L1 control plane | Uses `assessContact()` to derive `ok` / `suspect`, writes it to the ledger and makes it visible | **Does not mint or renew leases itself** (R12); does not treat `suspect` as a failure and retry |
| L2 protocol | The `lease` section of `semantics.json` gives TTL / heartbeat / unreachable threshold; `suspect` is non-terminal | Does not prescribe the assessment algorithm |

The judgment is three-way: `ok` / `suspect(unreachable)` / `suspect(lease_stalled)`, and **no `failed`**. The reason is written in the code too: the work may still be running on the node, so retrying it as a failure replays the same side effect once more.

Two hard constraints (R12 / R13):

1. Leases are minted only by nodes — the control plane "judges", the node "proves it is still alive", and the duties must not be mixed.
2. `suspect` enters no terminal set — otherwise "unknown" is taken for "finished" and the ledger is no longer trustworthy.

### The escalation ladder after losing contact

What happens after `suspect` used to be a blank: the script waited forever until the plan's wall clock ran out, and a human had to read `observe` to find out. There is now a default answer, but it is not "a timeout means failure" — that would replay side effects.

| Evidence | Action | Who decides |
| --- | --- | --- |
| The node answers `404 task_not_found` | Requeue immediately | The node is the witness; the control plane executes |
| Budget not reached | Wait | The pure function `decideSuspect`, no side effects |
| Budget reached + `retry_on_suspect:true` | Requeue (replays side effects) | **Whoever wrote the plan** must declare it |
| Budget reached (default) | Ask the node to cancel → `cancelled` | Control plane; cancellation is idempotent, so the state is "known" again |
| Cancellation cannot be delivered either | `orphaned` | Control plane records "unknown" truthfully, never `failed` |

Budget = `max(started + timeout_s + grace_ms, lost + min_ms)`. Judgment is separate from execution: `decideSuspect` in `orchestrator/lease.mjs` is a pure function (given evidence it only produces a conclusion; 27 assertions in `test/lease.mjs` pin it down), while actually sending requests, writing the ledger and computing backoff all live in `orchestrator.mjs`. That makes "when do we act" unit-testable, and "what the world looks like after we act" is pinned end-to-end by the four fake-node scenarios in `test/suspect-policy-e2e.mjs`.

`orphaned` is a new terminal state: like `failed` / `cancelled` it blocks downstream tasks, but the semantics differ — failed claims we know the outcome, orphaned only says we do not. Plan settlement therefore changed from "is there any failed task" to "is every task completed": previously a plan that timed out, or whose tasks were all cancelled, still printed SUCCEEDED, which treated "did not finish" as a pass.

## 1.48 Who owns worktree isolation

This answers "when two concurrent tasks edit the same file, where did whose change go". Isolation solves only "not overwriting each other", not "merging" — merging is a human decision.

| Who | Does | Does not do |
|----|--------|----------|
| L4 `core/worktree.mjs` | The single entry point: `createWorktree` / `removeWorktree` / `listOwn`, resolving the repo and subdirectory prefix | Does not merge, does not detect conflicts, does not prune other people's trees |
| L3 node | When the task carries `isolate`, creates the tree under its own `runtime/worktrees`, points cwd there, scans artifacts relative to the tree root | Does not assemble `git worktree` commands itself (R15); does not silently fall back to the shared directory when tree creation fails |
| L1 control plane | For remote tasks passes `isolate` through to the node; locally creates the tree and records it; `observe`/`cli` show the branch | Does not merge across tasks, does not decide for a human whose changes to keep |

Two hard constraints:

1. **No tree, no run** (R16: `worktree_unavailable` must appear in the code). Silently falling back to the shared workspace quietly swaps the promise "isolated" for "not isolated" — worse than never isolating, because callers have already designed around isolation.
2. **Merging can only be decided by a human or an agent**. The tool outputs the command `git -C <repo> merge --no-ff dsh/<task>`, not an execution result. A machine merging hard will either conflict or silently drop changes, and the latter goes unnoticed by anyone in unattended orchestration.

This also explains "why there is no Integration Agent": first make "who changed which tree" clear, then merging becomes a discussable question; talking about automatic integration before that only pushes the conflict downstream.

## 1.49 Who owns deployment and upgrade

This answers "after changing code, how do we safely get nodes running the new code". There is one exclusive constraint here: **you cannot change the service of the very process you live in by a method that kills you**.

| Who | Does | Does not do |
|----|--------|----------|
| L3 node `POST /upload` | Receives the deployment package and writes it to disk (`nodes/mac/upload.mjs` is the only disk-write entry point) | Does not decide where to install (the path comes from the request but must hit the `UPLOAD_ROOTS` allowlist); does not unpack/replace/restart |
| Deployment script `deploy/mac/swap.sh` | Prechecks (syntax + protocol + a real run on a spare port) → atomically swaps `app/` → `kickstart` → health check → rollback on failure | Does not edit the plist, does not touch `state/` (the ledger), does not `bootout` (that would kill the process group carrying the command) |
| `deploy/mac/install.sh` | Used **only** for first-time install, plist changes, token changes; it does `bootout`+`bootstrap` | Not used for routine upgrades (triggering it from the node's own execution port is suicide) |
| Control plane `deploy/push-mac.mjs` | Packages → `POST /upload` → unpacks remotely → calls `swap.sh` → reads the log and `/health` | Does not parse the node SQLite, does not judge "installed" for the node — the conclusion accepts only `SWAP_OK` + the health check |

Two hard constraints:

1. **Disk writes happen in exactly one place** (R17: `createWriteStream` must not appear inside `agent.mjs`). Partial files, size caps and the `.part` rename leak the moment each one is implemented separately.
2. **The allowlist is not a prefix comparison** (R18: `path.sep` must appear in `upload.mjs`). `~/AgentPlatform2` would be let through by the string-prefix version of `~/AgentPlatform` — this is the line most easily written to "look right".

This also explains "why upgrades do not use `install.sh`": its correctness depends on "the shell running it will not be taken down by the service it is about to restart". When triggered from 8767/8765/tailscale 8443 that premise does not hold (hit three times), so the routine path became detach + `kickstart` + automatic rollback.
## 1.55 Who owns the Web console

`orchestrator/console/` is the **human-facing entry point** of L1, not a new layer. It exposes three things that already belong to L1 as HTTP: read the ledger, ask nodes through `GatewayClient`, spawn the orchestrator.

| Who | Does | Does not do |
|----|--------|----------|
| Console | Reads `runtime/state/*.json` and plan files, forwards gateway queries, pushes events to the browser with `sseStream` from `core/sse.mjs`, `spawn`s the orchestrator | Does not parse the node SQLite; does not assemble SSE frames itself; does not `exec` user commands; does not implement a second scoring/contact-loss logic (reuses `core/plan.mjs`, `artifact-pull.mjs`) |
| Frontend (`static/`) | Rendering, interaction, `EventSource` subscription | Pulls in no CDN, does no build, holds no credentials |

Two boundary rules guard it: **R10** (the `text/event-stream` literal may appear only in `core/sse.mjs`, and must appear nowhere in the console directory) and **R20** (the console must not exec commands itself). In addition R21 keeps artifact disk writes in one place, `artifact-pull.mjs`, and R22 forbids CDN dependencies in the frontend.

After the console is up, `orchestrator/observe.mjs` is still useful: it gives line-by-line output that can be grepped and fed into CI, while the console is for humans. Both share the same statistics implementation, so a single run never reports two "parallelism" numbers.

## 1.58 Who owns the unified entry point `ap`

`bin/ap.mjs` is the **command-line facade** of L1: it translates an action name into an existing script and carries the exit code back unchanged.

| Who | Does | Does not do |
|----|--------|----------|
| `ap` | Resolves the plan name (bare name → `orchestrator/plans/*.json`), forwards SIGINT, passes the exit code through, runs a health check (`doctor`), lists plans (`plans`) | Implements no scheduling, no statistics, no verification, no disk writes, no SSE assembly, no acp spawn |
| The delegated scripts | Do the real work and own their tests | Do not know that `ap` exists |

Three constraints:

1. **Delegation only.** A second "parallelism" algorithm would already be a failure — `runStats` / `criticalPath` exist only once, in `core/plan.mjs`.
2. **Exit codes pass through unchanged.** `ap validate && ap deploy push --check` in scripts depends on it; swallowing the exit code is the same as closing that gate.
3. **Boundary rules still apply to it.** R3 (no acp spawn) and R10 (no SSE assembly) have both been extended to `bin/ap.mjs`; R1/R2/R5 and the like split files per layer, and it is not among them.

`ap node` is the exception among exceptions: it talks to a node directly, bypassing the plan graph, and is only for troubleshooting. Normal scheduling does not take that path, otherwise "who decides which machine a task lands on" scatters again.

## 1.60 Who owns "who runs it"

Which **assistant** executes a task is an L1 decision, and it must be a pure-function decision.

| Who | Does | Does not do |
|----|--------|----------|
| `core/agents.mjs` (L1) | Reads the `agents.json` declaration table, selects by "explicit → rule → default", checks whether the capabilities suffice (`isolate`/`require_artifacts` need write) | Does not judge whether the task should run, does not decide retries |
| Control plane (`orchestrator.mjs`) | Resolves once up front, pins `agent / agent_profile / agent_patch` onto the task and sends them with the submission; the ledger records these three fields | Does not invent default assistants or rule tables itself; does not pass absolute paths to other machines |
| Node (`nodes/mac/`) | Pass-through only: `dsh --profile <p> --patch <relative path>`; a missing profile/patch yields 422 **before enqueueing** | Does not re-decide who should be used (it has no plan, and judging twice necessarily forks) |

Three hard agreements:

1. **The decision must be replayable.** Like keyword routing, use a declaration table + regex, not an LLM — otherwise the same plan dispatched twice lands on different assistants.
2. **A configuration error must fail immediately.** A missing profile, a missing patch, or an overlay in the patch that failed to take effect must all be failed tasks; there is no falling back to the default session. For a mistyped patch, dsh only prints one line `warning: 1 entry did not activate` and keeps starting, with the default permissions — so the node verifies, after `session/new` and before sending the prompt, whether `--patch` actually activated (`profile_not_activated`).
3. **Only relative paths cross machines.** The declaration table says `deploy/profiles/review.yml`; the control plane uses an absolute path to run local tasks, and sends the relative path to the node, which resolves it against its own repo root.

`review.yml` is an instance of this mechanism: it explicitly declares a `sandbox: read-only` preset and points `defaultPreset` at it. If you wrote `defaultPreset: read-only` without declaring the preset, dsh has only the two built-in names `workspace-write` / `danger-full-access` — startup only warns, and the review agent happily writes files out (measured).

## 1.62 Who owns the UI language

The language of **runtime output** (CLI and console) is decided in one place, `core/i18n.mjs`; **documentation** is two independent files, not the same switch.

| Who | Does | Does not do |
|----|--------|----------|
| `core/i18n.mjs` (L1 base) | `t(中文, English)` written twice at the call site, the language precedence (`--lang` > `AP_LANG` > `LC_ALL/LC_MESSAGES/LANG` > `zh`), `stripLangArgs` to pull the switch out | No keyed catalog, does not read config files, knows no business vocabulary |
| `bin/ap.mjs` · `deploy/check.mjs` · `orchestrator/console/static/app.js` | Every user-visible string goes through `t()`; ap writes the language back to `AP_LANG` so delegated child processes speak the same language | Does not parse `--lang` itself, does not translate server-returned data (plan names, task ids, the orchestrator's original error text) |
| Documentation | `README.md` / `ARCHITECTURE.md` / `docs/*.md` come in pairs with `*.en.md`, linking to each other from the first lines | Not generated automatically (translation must preserve structure; machine translation destroys tables and code blocks) |

Three hard agreements:

1. **No keyed catalog.** `t('未跑', 'not run')` is written twice on the same line: missing one side is a syntax error, caught at compile time; a keyed table that misses an entry silently falls back to Chinese or prints the key at the user.
2. **Data is not translated.** The rule regex `^(?:review|audit|审查|评审)` in agents.json is **data** — it has to match Chinese prompts. In English mode only non-ASCII is *displayed* as `\uXXXX` (`promptText()`); the source is unchanged.
3. **The invariant is machine-checked.** `core/test/i18n.mjs` uses a character scanner that erases comments, remembers string ranges, then erases whole `t(...)` calls; no Han characters may remain in the source. This assertion lives in the test, not in `boundaries.json`: the latter is a per-file regex and cannot tell whether the Han characters on a line are inside `t()`.

## 1.64 Who owns one-click start

One command brings the console up: `bin/start.mjs` (double-click `start.cmd` on Windows, `./start.sh` on macOS / Linux, or `ap start`).

| Who | Does | Does not |
|-----|------|----------|
| `bin/start.mjs` (L1 facade) | Pick a port (walk forward when taken and print the owner) → start the console → **confirm it really answers via `/api/meta`** → print six lines → optionally open a browser → shut down | Spawn the orchestrator (running a plan is `POST /api/plan/:id/run`), touch ACP, build SSE frames, or read the ledger |
| `orchestrator/console/server.mjs` | Actually listen, serve `/api/*` and the static page | Pick its own port, open a browser, or decide how the process exits |
| `core/ports.mjs` | Port-owner lookup, one implementation | Decide which port to fall back to |

Four hard conventions:

1. **"Started" means the API answers, not that listen succeeded.** The `app.listen` callback fires before routes are ready and well before the ledger scan; the launcher always probes `/api/meta` for a real answer, and otherwise exits 1 with the log path.
2. **A taken port is not an error.** Walk forward up to `PORT_SPAN` (20) and `warn` with the owner; only a fully occupied span exits 1 — 8790 is permanently taken by a reverse proxy on this machine, so treating "taken" as failure would make the command useless here.
3. **The launcher must not grow a second scheduler.** Running a plan goes through the console's HTTP API (machine-checked by R25): the moment the launcher spawns `orchestrator.mjs` itself, there are two ledger writers — one from the UI, one from the CLI.
4. **Every probe of an external service must be bounded, and it must really cancel the request.** Racing a "fail after 3 s" timer is not enough — the underlying socket lives until the global timeout (`GW_TIMEOUT_MS`, 60000 by default), so the command looks finished while the process stays alive. The launcher and the console each have a shorter probe bound (`CONSOLE_GW_HEALTH_MS`, 2000 by default), and the tests assert "must exit within a few seconds".

## 1.66 Who owns the SDK and MCP

This answers "where does an agent enter". The answer is a **read-only remote control**: `sdk/index.mjs`
wraps the console's `/api/*` and the node's `/tasks` as functions, and `sdk/mcp.mjs` projects
them as MCP tools.

| Who | Does | Does not |
|-----|------|----------|
| `sdk/index.mjs` (L1 facade) | Wrap HTTP (URL / token / timeout / error shape), poll until done, read artifacts, validate against the protocol schema and write plan files | Spawn the orchestrator, read the ledger, recompute critical path or parallelism, touch ACP |
| `sdk/mcp.mjs` (projection) | stdio JSON-RPC: `tools/list` and `tools/call`, where **each tool is one SDK call** | Implement a second business decision; write anything but frames to stdout |
| `core/http.mjs` | `fetchBytes` is the single request outlet; `fetchJson` is built on it | Apply retry policy or understand business state |

Three hard conventions:

1. **A remote control, not a second engine (R26).** Running a plan always goes through
   `POST /api/plan/:id/run`. The moment the SDK spawns the orchestrator itself there is a third
   ledger writer, and "who wrote this run" stops being answerable.
2. **Statistics have exactly one home.** Critical path, parallelism and suspect counts come back with
   `GET /api/plan/:id`; the SDK only carries them. R26 lists `criticalPath(` as a forbidden
   token — two implementations would give one run two different parallelism numbers.
3. **Library exceptions are English and do not follow `--lang`.** Codes and messages are part of the
   API: the same code path must return the same string, otherwise the caller's branches change with the
   UI language. R24 covers `sdk/` too (no reading `LANG`).

Why an MCP adapter at all: a model consumes a tool table, not an SDK's documentation. With it, "let an
agent drive the platform" needs no per-host glue and no re-teaching of the platform in every conversation.

## 1.68 Who owns plan loading

| Job | Owner | How everyone else does it |
|-----|-------|---------------------------|
| Decide "can this plan run at all" | `loadPlan(file)` / `checkPlanDoc(doc)` in `core/plan.mjs` | Call it. All five call sites — `ap`, the console, the orchestrator, `validate-plans.mjs`, the SDK — delegate; one assertion (R28) guards this |
| Read a ledger | `readLedgerFile(stateDir, id)` in `core/ledger.mjs` | "Never ran" and "unreadable" get the same answer; `ap`, the console and `observe` share it |
| Terminal column width | `dw` / `pad` in `core/text.mjs` | CJK counts as two cells; R29 forbids any call site from defining its own `dw`/`pad`/`width` |

Three hard rules:

1. **The order is the contract.** Protocol strict validation must run **before** internal ids are attached: the schema is `additionalProperties:false`, so an `id` inserted early is honestly reported as `unknown field` (this bit us for real — the first `ap plans` run reported "13 plans, 13 invalid"). Graph validation must run **after** the schema: cycles and dangling dependencies are invisible to the schema, only the graph layer sees them. The console once validated only the schema — a cyclic plan looked fine in the list and deadlocked when someone clicked Run.
2. **Do not throw; return `stage`.** `'read' | 'schema' | 'graph' | 'ok'`. Each caller exits in its own language: CLI exit 2, HTTP 4xx, a red row in the console. One shared `throw` would make "file not found" and "plan has a cycle" the same error.
3. **Machine-checked on two levels.** R28/R29 stop "a second copy"; `core/test/plan.mjs` (17 assertions) stops "the only copy is wrong" — including the counter-proof that reversing the order gets rejected, and that a bare `parse` function and a `{parse}` object must reach the same verdict. That last one bit us during this refactor: passing the wrong shape does not throw, it silently degrades to a structural check and "protocol strict validation" becomes an empty phrase.

## 1.70 Who owns transport and the node manifest

Three things, each with exactly one home; nobody writes them a second time:

| Who | Only does | Must not |
|------|---------|-----------|
| `core/nodes.mjs` | Parses `nodes.json` (default `$DSH_AGENT_HOME/nodes.json`, overridable with `DSH_NODES_FILE`) and answers "which node, which token, which CA, who is allowed"; environment variables always beat the file | Connect, retry, judge whether a node is alive |
| `core/tls.mjs` | Reads certificates and switches, produces server/client options; `describeServerTls` lets `/health` describe itself; `checkPin` verifies a fingerprint | Open connections, know anything about the business |
| `deploy/certs.mjs` | Generates a CA plus a leaf certificate with openssl, collects SANs, prints the snippets both sides need | Edit your config, read tokens |
| `deploy/ssh.mjs` | Finds a usable ssh (judged by `ssh -V` printing a version, not by the file existing), builds the remote command, uploads, probes health from the node itself | Read config (`DSH_SSH_*` is parsed only in `core/nodes.mjs`, R33), choose a transport (that is `push-mac.mjs`'s job) |

Seven hard agreements:

1. **Declaring TLS means TLS.** With `DSH_TLS_REQUIRE=1` and no certificate, startup throws `tls_required` instead of silently falling back to plaintext — "looks encrypted" is worse than "said plainly it is not".
2. **The two external listeners compute TLS parameters once.** `nodes/mac/agent.mjs` computes `serverTls()` once at startup and 8800 / 8767 both use it. 8765 binds `127.0.0.1` only and stays plaintext: cross-machine traffic is TLS-terminated by `tailscale serve`, and a loopback hop is not a cable. Reading the environment once per listener eventually produces the half-broken state where the API is https and the event stream is still plaintext (R32 exists for that).
3. **Addresses are not hardcoded.** The built-in default is loopback only; cross-machine is explicit configuration. R30 treats "a `192.168.x.x` literal or a `gw-xxxxxxxx` token in source" as a violation, because a baked-in LAN address means shipping one person's network as the product default.

4. **Scripts find node themselves instead of trusting PATH.** `swap.sh` / `install.sh` carry a `find_node()`: `AP_NODE`, `~/.local/bin`, brew, `~/.volta`, then the nvm / fnm / asdf version directories, and only then `command -v node`. Through the execution port the node's own PATH (which has node) is inherited; through ssh the shell is sshd's non-login shell (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`) — "not found" must not be reported as "not installed", or someone reinstalls node for nothing. The same scripts hit a zsh trap: **a local variable may not be called `path`** (R35), because zsh ties it to `PATH`; assigning `/health` makes `curl` and `sleep` unfindable inside that function.

5. **A reinstall may not silently change the trust boundary.** `install.sh` resolves the allow-list as "environment variable > the installed plist's current value > loopback" and prints which source it used. The old form was `${DSH_GATEWAY_ALLOW:-127.0.0.1,::1}`: re-running the script for an unrelated reason (say, rotating a token) narrowed the whitelist back to loopback, which showed up as "it connected yesterday and 403s today" while nobody suspected the reinstall (R36 blocks this). Nor may it widen silently: only an explicit environment variable changes it.

6. **A deploy has two possible transports, and the chosen one must be stated.** `deploy/push-mac.mjs` defaults to auto: try ssh when configured, fall back to the execution port and print why; `--ssh` fails rather than silently downgrading. The reason is that the execution port *is* an HTTP service on the node — a half-dead node (process alive, port closed) takes it out first, and ssh is then the only way in.

7. **Under zsh there is no such thing as splitting one expansion into several arguments.** `install.sh` passes extra SANs by writing `--san <value>` explicitly (two branches in `gen_certs`) instead of a conditional expansion: zsh keeps `SH_WORD_SPLIT` off, so the whole string becomes one argument, and the error looks like `certs.mjs` mis-parsing its flags. The same line is correct in bash, so `bash -n` on another machine cannot catch it (R37 guards this).

One trap worth remembering: `checkPin` runs only when `socket.authorized !== false`. A request with a pin but no CA fails at the trust step first, and comparing the fingerprint there would report "certificate missing" when the truth is "I do not trust this certificate".

## 1.72 Who owns external CLI agents

This answers "how do Codex / Claude Code plug in". The answer is **a declaration table plus one runner**:
differences go into `cli-agents.json`, shared pitfalls get solved once.

| Who | Only does | Must not |
|-----|-----------|----------|
| `cli-agents.json` (L4 data) | Declares each CLI: how to build argv, whether the prompt goes through argv or stdin, how to read output, which env var it needs, its default permission level | Hold logic; hold tokens; describe orchestration (that is the plan's job) |
| `core/cli-agents.mjs` (L4) | Validate the table, resolve the binary (PATHEXT-aware), expand placeholders and optional groups, spawn, time out/cancel, extract text and errors per `output`, shape the result exactly like `runtime-shell`/`runtime-acp` | Know any one CLI's semantics; decide whether the task passed (that is the orchestrator and the acceptance predicate) |
| `orchestrator/orchestrator.mjs` / `nodes/mac/agent.mjs` | On `cli:<name>`, call the runner — **the same line on both ends** | Write `spawn codex`-style branches (R38) |

Three hard agreements:

1. **The name is the runtime.** A plan writes `"runtime": "cli:codex"`; there is no enum entry per CLI —
   `task.schema.json` changed `runtime` from an enum to `anyOf: [enum, /^cli:[a-z][a-z0-9_]{1,31}$/]`.
   A misspelled name is rejected at load time (`stage: 'runtime'`) instead of reaching a node that answers `unknown runtime`.
2. **A CLI's flag names are its dialect; the runner should not be taught them.** Placeholders such as
   `{sandbox}` and `{permission_mode}` work as soon as `defaults` declares them. The first implementation
   only knew four built-in placeholders, so the whole table failed to load — a new key in a data file had
   turned into a code change, which is exactly what this design exists to avoid.
3. **CLI agents do not go through `agents.json`.** They have no profile, and layering a dsh session on top
   would be self-deception: `_agent = null`, `agent_profile` empty in the ledger, output shows `agent=-`.
   The permission boundary still exists, it just lives elsewhere — codex's `-s` and claude's
   `--permission-mode` come from `defaults`, and no "skip every confirmation" switch may appear in the
   table or the runner (R39).

Two easy-to-miss trade-offs: **local by default** (the binary is installed on the control plane) and only an
explicit `affinity: "mac"` sends it to the node — "codex exists on this machine" and "this task belongs on
that machine" are different questions. And **the CLI calling itself failed counts as failure**: `turn.failed`
/ `is_error` fails even with exit code 0, because it is closer to the truth than the exit code.

## 1.5 What layer `core/` is

`core/` is not a seventh layer; it is the **cross-layer reusable implementation base**: any layer may import it, but it carries no business judgment itself.
The rule is simple — what **both platforms need and that contains no business decision** goes into `core/`; what only one platform needs goes into `nodes/<platform>/`.

| Module | Used by | Does exactly one thing |
|------|--------|-----------|
| `core/paths.mjs` | Everything | All path derivation (`REPO` / `AGENT_HOME` / `STATE_DIR` …); scripts must not compute their own `HERE` / `ROOT` any more |
| `core/http.mjs` | Nodes + control plane | A minimal HTTP server (enforcing `Content-Length`, `TCP_NODELAY`) and `fetchJson` (does not throw on failure) |
| `core/config.mjs` · `core/log.mjs` | Everything | Environment variable reading; structured logs of one JSON per line |
| `core/args.mjs` · `core/plan.mjs` · `core/ledger.mjs` | L1 | CLI parsing; the **single loading point** for a plan (`loadPlan` / `checkPlanDoc`: read → protocol strict → attach internal ids → graph → id) and graph algorithms/routing; the single implementation of ledger reads and writes |
| `core/text.mjs` | Terminal entry points (`ap`, `bin/start.mjs`) | Display width and padding (CJK counts as two cells); column widths are computed here only — two copies make the same table off by one column |
| `core/gateway-client.mjs` | L1 | Node API client (its only callers must be the control plane) |
| `core/acp.mjs` · `core/llm-bridge.mjs` | L4 | ACP driver and the Anthropic bridge; **both ends run the same file** |
| `core/worktree.mjs` | L4 | Create/remove an isolated worktree; `git worktree` appears only here |
| `core/nodes.mjs` | L1 + L3 | The single parser of the node manifest (`nodes.json`): address, token, allowlist, certificate paths; precedence "env > manifest > local default". Nothing else may assemble an address or a token |
| `core/tls.mjs` | Everything | The single source of TLS parameters: server options, client CA/cert, fingerprint normalisation and verification; `attachPinCheck` is the pin check shared by http and sse, and `pinnedAgent` supplies a pool that never resumes TLS sessions. Nothing else may call `https.createServer` or assemble `rejectUnauthorized` itself |
| `core/i18n.mjs` | Everything | The single resolution point for UI language (`--lang` / `AP_LANG` / locale), and the only file allowed to read them |

This rule solves a real v1 problem: the same ACP driver used to be written twice, once in Windows'
`localruntime.mjs` and once in Mac's
`gateway.py#AcpRuntime`; fix one and forget the other and the two ends drift. Now there is only `core/acp.mjs`.

## 2. Why L0 does not judge "dependencies met"

This is not fastidiousness, it is a reliability conclusion:

1. **The judgment must be deterministic.** Whether dependencies are met is a pure function on the graph (whether all predecessors are terminal and completed).
   Handing it to an LLM yields three failure modes: missing a predecessor, ordering hallucination, and two different answers for the same input. The first two cause tasks to run early or to hang forever.
2. **Replayability.** `resume-demo` (crash recovery) rebuilds scheduling state from the ledger; an LLM judgment cannot be replayed, graph logic can.
3. **Cost.** A 40-task plan needs 40 readiness judgments per scheduling round; going through an LLM means tens of seconds of latency and real money.
4. **Failures must be attributable.** After a failure `observe.mjs debug` prints "who failed first, which ones were cascade cancellations"; only graph logic knows the cascade relations, an LLM can only guess.

Likewise, **routing is not handed to an LLM either**: explicit `affinity` → keyword table hit → otherwise stay local (one hop fewer).
The reason is written into the log (`route win-a -> windows (explicit runtime in plan)`), which is auditable.

## 3. Ownership table (who may write what)

| Object | Owner | Rule |
|------|--------|------|
| `plan` | L0 writes, L1 reads | Other layers must not touch it; L2 only validates the format |
| `task.status` | L1 / L3 each hold their own view | Neither may change the other's names; across machines there is only HTTP |
| `route` | **L1 only** | Once nodes take part in routing, scaling out horizontally fights itself |
| `execution_id` | **L3 only** | A new one per attempt; task_id stays unchanged |
| `event.seq` | The node that produces the event | `event_id = node_id#seq` (e.g. `mac-mini-01#42`), globally unique, naturally sortable |
| `error_class` | **Only L2's classifyError/classify_error** | No side may classify inline (the R4 assertion turns this into a machine check) |
| `artifacts` | L3 registers, L1 pulls | L2 only describes the format (path/size/sha256) |

## 4. Protocol contract (L2's four hard agreements)

1. **Closed fields**: all five schemas are `additionalProperties:false`. Outbound is `strict=true` (an unknown field is an error), inbound is `strict=false` (an unknown field only logs a warning, everything else is still rejected) — an old node does not crash immediately because of a new field, and a new control plane exposes a wrong field at once.
2. **State machine**: `pending → queued → running → (verifying) → completed | failed | cancelled`, plus the recoverable `suspect` (heartbeat lost, **not equal to failure**). Illegal transitions are rejected by `canTransition`.
3. **Four error classes**: `timeout`(retryable) / `network`(retryable) / `tool`(retryable) / `semantic`(not retryable) / everything else `unknown`(no retry). The rules are **ordered**, first match wins; both implementations must be byte-identical.
4. **Retry**: `base_ms 2000`, `max_ms 20000`, `max_attempts 3`, `jitter 0.5`, exponential backoff `min(max_ms, base_ms * 2^(attempt-1))`. `semantic` is not retried by default unless the plan explicitly sets `retry_on_validation: true` (assertion-type failures may be rewritten once).

**Dual-implementation parity**: `semantic.mjs` and `semantic.py` must produce byte-identical output. Verify with `node protocol/test/parity.mjs` (currently 32/32 identical, including cold-start `$ref` cases).

## 5. One task through all six layers

```
L0  plans/x.json  {"tasks":[{"task_id":"mac-a","prompt":"...","runtime":"dsh_next"}]}
 │
L1  loadPlan()  → L2 parse("plan", raw, strict:true) → normalize/validate/defaults
 │  readyTasks()  graph logic judges readiness (no LLM call)
 │  route()       affinity → keywords → stay local, log it
 │  POST 192.168.1.2:8800/submit_task   {task_id,prompt,runtime,timeout_s,attempt,rerun}
 │
L3  /submit_task → L2 parse("task", doc, strict:false) → INSERT into ledger → enqueue
 │  worker takes the task → L4 AcpRuntime.spawn("dsh --profile acp")
 │
L4  spawn → initialize → session/new{cwd} → session/prompt → collect session/update
 │  timeout/crash → kill the process group → report truthfully
 │
L5  agent does the work, writes files to cwd; L3 wraps up with snapshot_artifacts() (full sha256)
 │
L3  emit("task.completed") → event_id = mac-mini-01#<seq>, classify_error writes error_class
 │
L1  poll /get_result → Validator judges expect/expect_regex ("finished running" ≠ "ran correctly")
 │  L2 canTransition + classifyError → decide retry or terminate → write ledger
 └  observe.mjs progress/pull/debug handles progress, artifact pull-back, log analysis
```

## 6. How boundaries are verified

`protocol/check-boundaries.mjs` compiles the 38 rules of `boundaries.json` into 492 assertions (supporting `a{b,c}d` expansion, directory recursion, `must: present|absent`), and exits non-zero on failure.

| Rule | What the assertion checks |
|------|---------|
| R1 | Routing lives only in the control plane: no platform marker table may appear inside `nodes/mac/agent.mjs` |
| R2 | Plans belong only to the decision layer: only `plans/` holds plan JSON |
| R3 | The runtime may only be launched by the adaptation layer: the control plane and `ap` must not contain `AcpSession` / `runAcpOnce` / `spawnEntry` / `--profile` |
| R4 | Error classification must go through the semantic layer: both `nodes/mac/agent.mjs` and `orchestrator.mjs` must call classify |
| R5 | Nodes are passive: `nodes/mac/agent.mjs` must not issue requests to the control plane |
| R6 | Credentials must not enter the protocol layer: no token/Bearer inside `protocol/` |
| R7 | The semantic engine must declare `PROTOCOL_VERSION` |
| R8 | Every schema must carry the internal id `dsh://protocol/<kind>/1.0.0` |
| R9 | Nodes must not judge verification themselves: no `validate`/`validatePlan` inside `nodes/mac/agent.mjs` |
| R10 | The SSE frame format lives in one place: the control plane must not assemble `text/event-stream` itself |
| R11 | Nodes must not conclude on the control plane's behalf: no `verdict:` inside `nodes/mac/agent.mjs` |
| R12 | The control plane must not mint/renew leases: no `startLease(` or `lease_until =` may appear |
| R13 | `suspect` must not enter any terminal set: the TERMINAL lists of `core/plan.mjs` and `store.mjs` |
| R14 | Contact loss must be made visible: `observe.mjs` must mention `suspect` |
| R15 | `git worktree` may appear only in `core/worktree.mjs`: layers must not assemble git commands themselves |
| R16 | Tree creation failure must report `worktree_unavailable`: no silent fallback to the shared workspace |
| R17 | Disk writes happen in one place: no `createWriteStream` inside `nodes/mac/agent.mjs` |
| R18 | The upload allowlist must compare directory + separator: `path.sep` must appear in `nodes/mac/upload.mjs` |
| R23 | "Who runs it" is decided in one place: the control plane and nodes must not contain `default_agent` / `agents.json` (comments included) |
| R24 | Language resolution has one place: nobody may read `LANG` / `AP_LANG` themselves — always go through `core/i18n.mjs` |
| R25 | One-click start only does the four things the console cannot: `bin/start.mjs` must not mention `orchestrator.mjs` / `AcpSession` / `text/event-stream` |
| R26 | The SDK is a client only: `sdk/` must not contain `orchestrator.mjs` / `core/ledger.mjs` / `AcpSession` / `criticalPath(` |
| R27 | The MCP adapter writes frames to stdout only: `sdk/mcp.mjs` must not contain `console.log(` |
| R28 | Plan loading has one decision point: the five call sites must not call `validatePlan(` / `checkGraph(` themselves (miss one layer or reverse the order and a broken plan looks runnable) |
| R29 | Terminal width has one implementation: `bin/ap.mjs` and `bin/start.mjs` must not define their own `dw` / `pad` / `width` |
| R30 | The node address and token have one source: no layer may contain a `192.168.x.x` literal or a hardcoded token shaped like `gw-xxxxxxxx` (examples in comments are caught too — the rule grants no exemption, so "only a comment" cannot become a back door) |
| R31 | TLS is implemented only in `core/http.mjs` / `core/tls.mjs`: nothing else may call `https.createServer(` or assemble `rejectUnauthorized:` |
| R32 | The two external listeners share one set of TLS parameters: `nodes/mac/agent.mjs` must not read `DSH_TLS_CERT` / `DSH_TLS_KEY` itself |
| R33 | ssh config has one source: no layer may read `DSH_SSH_*` itself (`core/nodes.mjs` excepted) |
| R34 | The ssh executable path appears only in `deploy/ssh.mjs`: nothing else may hardcode `ssh.exe` / `/usr/bin/ssh` |
| R35 | Mac-side scripts run under zsh, so `path` may not be a local variable name: in zsh `path` and `PATH` are the same thing, and assigning `/health` makes `curl` and `sleep` unfindable inside that function (the same code is correct under bash, so a local run cannot catch it) |
| R36 | Re-running `install.sh` may not quietly narrow the allow-list back to loopback: the whitelist resolves as "environment variable > the installed plist's current value > loopback" and prints which source it used. Otherwise "it worked yesterday and 403s today" gets debugged as a network fault when a reinstall caused it |
| R37 | Mac-side scripts run under zsh, which does not word-split by default: never build several arguments with a "expand only if set" construct (that is bash habit). `${DSH_TLS_SAN:+--san "$DSH_TLS_SAN"}` becomes a single argument in zsh, so `certs.mjs` reports `unknown option --san DNS:...` — it looks like broken argument parsing but is a shell difference |
| R38 | External CLI agents have exactly one implementation: the orchestrator, the node, `ap`, the launcher and `deploy/` may not spawn `codex` / `claude` themselves (timeouts, cancellation, output truncation and the Windows `.cmd` shim written three times means two of them are wrong) |
| R39 | CLI agents may not bypass the permission boundary: neither the table nor the runner may contain `dangerously-skip-permissions`, `bypassPermissions` or `--yolo` — that turns a read-only review into full access |

R4 was once written as absent ("must not inline the four-class list"), and the semantic layer itself ended up flagged as a violation — **rules must be checked for self-consistency too**; it has been changed to present.

## 7. Extension actions (follow this order and boundaries survive)

- **Add an execution node**: copy `~/AgentPlatform/app` on a Mac (including `core/` and `protocol/`) → change `DSH_NODE_ID` and the listen port → add the node address to the L1 ledger → **leave L0/L2 alone**. Nodes carry no routing logic, which is why they scale out horizontally.
- **Swap the runtime**: write a new L4 adapter (`nodes/*/runtime-*.mjs`) implementing "spawn→handshake→prompt→collect the stream→cancel→destroy"; L1's verification and retry logic stays unchanged. If the other side is a command-line program (Codex, Claude Code and friends), **do not write a sixth adapter** — add an entry to `cli-agents.json` and write `runtime: "cli:<name>"` in the plan; come back to the adapter only when it is not "start a process".
- **Add an assistant**: add an entry in `agents.json` (profile + optional permission overlay + capabilities), and add a regex to `rules` if automatic dispatch is wanted; **leave the control plane and nodes alone**. If the overlay writes `defaultPreset`, the same file must define that preset (`core/test/agents.mjs` checks it).
- **Add a field**: change `schemas/*.json` + both `semantic` mirrors + add a corpus case → `parity.mjs` must still be all green → then touch L1/L3.
- **Add a state**: change only the status table in `semantics.json` and `canTransition`; other layers read from the semantic layer and must not hardcode the enum.

## 8. Known boundaries and undone items (do not take them for bugs)

- **Isolation is not merging**: `isolate` makes a task run on its own worktree, but there is no automatic merge or conflict detection; changes stay on the `dsh/<task>` branch, and merging is decided by a human or an agent.
- **Worktrees are not reclaimed automatically**: the directory is still there after the task ends (deleting the directory and losing the branch's commits is worse), so collect it manually with `cli.mjs worktree <task> --remove` or `listOwn`+prune.
- **A re-run does not inherit the previous execution parameters**: the same `task_id` is reused across plans (it is normal for two plans to both have `verify`), and the node resets fields such as `cwd` to "the values of this request", never carrying over the previous row. This once caused "the file is clearly there, yet `test -f` stably exits 1".
- **`run` resumes by default rather than starting over**: tasks already terminal in the ledger `runtime/state/<plan_id>.json` are not executed again (reconnect recovery relies on it); to start over, delete the ledger or point `--state` at another directory.
- **`suspect` now has a default disposition, but it is not "a timeout means failed"**: by default it escalates on evidence (forgotten → requeue, budget spent → ask the node to cancel, cancellation undeliverable → `orphaned`), see 1.47. There is still no policy "mark `failed` after N minutes unreachable" — `failed` claims we know the outcome, which does not hold while side effects are unknown. Use `ORCHESTRATOR_SUSPECT_POLICY=off` to go back to pure human observation.
- **TLS is optional but mandatory once declared**: 8800 and 8767 can serve HTTPS (generate a local CA with `deploy/certs.mjs`), and `DSH_TLS_REQUIRE=1` fails immediately when the certificate is missing. The default is still plaintext HTTP limited to loopback — because a default configuration should not decide whom to trust on your behalf.
- **The Planner is deliberately not done**: given the user's repositioning of the scheduling layer (multi-task progress, artifact transfer, log analysis), automatic decomposition and re-planning are out of this layer's scope.
