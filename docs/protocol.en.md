# Protocol Layer (L2)
English | [中文](./protocol.md)

The protocol layer is the **single source of truth** for this repository: who may change task state and how, which errors should be retried, and how long to back off are all defined here; the control plane and execution nodes only call into it and never copy the rules.

## Composition

| File | Purpose |
| --- | --- |
| `schemas/task.schema.json` | Task unit: `task_id` / `runtime` / `prompt` / `timeout_s` / `depends_on` / `isolate` / `expect` … closed (`additionalProperties:false`) |
| `schemas/plan.schema.json` | Plan: `plan_id` / `max_concurrency` / `max_runtime_s` / `tasks[]`, with tasks referencing `task` inside |
| `schemas/execution.schema.json` | One execution: `execution_id` / `task_id` / `attempt` / `status` / timestamps |
| `schemas/event.schema.json` | Event: `event_id` (of the form `node_id#seq`) / `type` / `ts` / `payload` |
| `schemas/result.schema.json` | Result: `status` / `output` / `error_class` / `retryable` / `duration_ms` |
| `semantics.json` | State machine, 18 event types, four error classes, retry parameters |
| `semantic.mjs` / `semantic.py` | Dual implementations: `parse` / `validateValue` / `classifyError` / `canTransition` / `backoffMs` |
| `boundaries.json` | Six-layer ownership + 28 boundary rules (which layer may reference which, including "verification decisions live only in the control plane", "SSE frames are defined in exactly one place", "`git worktree` appears in exactly one place") |

A schema's `$id` is the **protocol namespace** (`dsh://agent-protocol/task/1.0.0`) and does not follow changes in the repository layout; implementations resolve `$ref` through `dsh://agent-protocol/<kind>/<version>`.

## State machine

```
PENDING → QUEUED → RUNNING → (VERIFYING) → SUCCEEDED
                      │  ↘ SUSPECT (heartbeat lost, which is not a failure)
                      ↘ FAILED → RETRYING → QUEUED
any non-terminal state → CANCELLED
```

### VERIFYING has two owners

`VERIFYING` is entered by the **node** (the work has finished) and left after a decision by the **control plane** (verification passes/fails):

```
node:          running ──(finished, and expect declared)──▶ verifying           entered by: node
control plane: verifying ──(predicate evaluation)──▶ POST /resolve_verification  left by: control plane
node:          verifying ──(conclusion received)──▶ completed | failed          executor: still the node
```

- `verifying.owner = control` (what the semantics define is **who has the right to move it out**, not who wrote this state).
- `verifying.terminal = false`: it is not a terminal state, so downstream is not released because of it.
- `verifying.next = [completed, failed]`: no other state is accepted.
- Tasks that declare no `expect` / `expect_regex` go directly `running → completed` without passing through this state (saving one round trip).
- A failed decision is recorded as `semantic` / `retryable=0`; whether to retry depends only on the plan's `retry_on_validation`.
- Duplicate write-backs do not overturn the result: a node returns `already_resolved` for a task that is not `verifying`.

Corresponding events: `task.verifying` (sent by the node, payload carrying `duration_ms` / `awaiting:"control"`) and the subsequent `task.completed` / `task.failed` (carrying `verified:true` / `reason`).

## Event transport

Events are delivered to the control plane via `GET /events?since=<seq>` as `text/event-stream`.

- The `id` field = the event's `seq` (monotonically increasing within a node); the client deduplicates and resumes from it.
- The `event` field = the event `type`.
- The `data` field = the complete event object (`seq` / `task_id` / `ts` / `type` / `payload` / `event_id`).
- `since=latest` means subscribing only to events from now on; a number means "only those whose seq is greater than it".
- The server sends a `: hb` comment every 15s as a heartbeat; if the client receives no bytes at all for 45s it considers the stream dead.
- The stream carries two control frames (not delivered to business callbacks): `stream.open` (handshake, carrying the starting cursor resolved by the server) and `stream.error` (replay failure).

## The task `isolate` field

`isolate: boolean` (default `false`) declares "this execution must run in a separate worktree". The protocol defines only this **intent**, not the implementation—creating, naming, and reclaiming the worktree all live in L4 (`core/worktree.mjs`), shared by the control plane and the nodes.

Three contracts:

- `isolate` is only `true` / `false`. The string `"true"` is rejected by the schema (`task-isolate-not-bool` case); silent interpretation is not allowed—"believing it is isolated when it is not" is more dangerous than not isolating at all.
- When a worktree cannot be created, the task **fails** with `worktree_unavailable`. The protocol classes it as `semantic` and non-retryable: retrying with the same input yields the same result.
- Isolated artifacts are **not merged automatically**. There is no merge action and no Integration state in the protocol; the branch is left to humans.

## Error classes (determining whether to retry)

| error_class | Example | Retried by default |
| --- | --- | --- |
| `timeout` | Run timeout, ACP turn timeout | Yes |
| `network` | Connection refused, TLS failure, gateway 5xx | Yes |
| `tool` | Command exit code non-zero, file does not exist | Yes |
| `semantic` | Parameter/plan validation failure, model answers off-topic | **No** (a plan may override with `retry_on_validation:true`) |
| `unknown` | Cannot be attributed | Yes |

## Backoff

`delay = min(max_ms, base_ms × 2^(attempt-1)) × (1 + jitter)`, defaulting to `base_ms=2000`, `max_ms=20000`, `max_attempts=3`, `jitter=0.5`.

## Consistency requirements

`semantic.mjs` and `semantic.py` must produce **byte-for-byte identical** results. `test/parity.mjs` cross-checks both with 31 cases + 1 cold-start reference (including cold-start `$ref` resolution):

```bash
node protocol/test/parity.mjs     # expects 32/32 identical across JS and Python, cold-ref ok
node protocol/check-boundaries.mjs # expects 104 assertions hold / 0 violation
node orchestrator/test/verifying.mjs # expects 8 assertions hold (verification-state regression)
```

The correct way to change the protocol: first change `schemas/` and `semantics.json`, then sync both implementations, and finally run the two commands above.