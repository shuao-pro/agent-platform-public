# Deployment Manual
English | [中文](./deploy.md)

Two machines, two long-running services: the control plane on Windows (no resident process, started on demand), the execution node on a Mac mini (managed by launchd).
The execution node is a **pure Node** implementation; it needs no Python and no native module compilation.

## Topology

```
Windows                                         Mac mini
────────                                        ─────────
orchestrator.mjs ──HTTP+Bearer──▶ :8800         nodes/mac/agent.mjs
   │  (task API / ledger / events / artifacts)  ├─▶ dsh --profile acp   (dsh_next)
   │                                            └─▶ /bin/zsh -lc        (shell)
   ├── local_shell / local_dsh                  :8767 direct execution (cable, whitelist)
   └── nodes/win/llm-bridge.mjs :8899           :8765 local execution (tailscale serve 8443 forward)
                                                nodes/mac/llm-bridge.mjs :8899 (LLM egress)

Direct cable: Windows 192.168.1.2  ←→  Mac 192.168.1.3 (2.5G, ICMP p50 0–1ms, exec p50 13ms)
```

By default the control plane goes over the **direct cable** (`GW_URL=http://192.168.1.3:8800`): millisecond latency, no tailnet traffic.
If the cable goes down, just switch `GW_URL` to the tailnet-side address; nothing else changes.

> `192.168.1.1` / `192.168.1.2` throughout this document are example addresses; substitute your own subnet.

## Deploying from Scratch (Three Steps)

### 1. Mac: Install the Execution Node

Put the repository on the Mac, then:

```bash
git clone https://github.com/shuao-pro/agent-platform-public.git ~/src/agent-platform
cd ~/src/agent-platform        # wherever the repository sits; any path works
DSH_GATEWAY_ALLOW=192.168.1.1 ./deploy/mac/install.sh   # admit the control plane (example address)
```

Both tokens (gateway / execution channel) have **no default value**: if you do not supply one, the script generates a random one, prints it at the end, and you paste it on the Windows side. Re-running `install.sh` reuses the installed plist, so the tokens do not change.

Offline, or when the intranet is unreachable, copying the whole repository directory (`tar`/`scp`/Taildrop) to the Mac works just as well; the script only requires the four directories `deploy/`, `nodes/`, `core/`, and `protocol/` to be complete.

The script is **idempotent**; re-running it performs an upgrade. In order, it does the following:

1. **Preflight checks**: `node ≥ 24` and `import('node:sqlite')` actually usable (the script probes capability rather than trusting the version number — on 22.5~22.x that module requires `--experimental-sqlite`); only a warning when `dsh` is not on PATH (the node installs, but every `dsh_next` task will fail); repository structure integrity.
2. Create `$AGENT_HOME/{state,logs,workspaces,artifacts}`, defaulting to `~/AgentPlatform`.
3. **Install the code**: after `rm -rf $AGENT_HOME/app`, copy `core/` `nodes/` `protocol/` `package.json` into `app/`.
   `app/` is the installation package, `state/` is the data — an upgrade replaces only `app/`, leaving the ledger and logs untouched.
4. **Full `node --check`** + protocol-layer self-test (it really imports `semantic.mjs` once and parses one task).
5. Use `sed` to render `deploy/plists/local.dsh.{agent,llmbridge}.plist` into `~/Library/LaunchAgents/`, then `plutil -lint` each one.
6. **Transport encryption**: `DSH_TLS=1` by default; if certificates are missing it calls `deploy/certs.mjs` to generate a CA plus leaf certificate into `$AGENT_HOME/certs`, and writes `DSH_TLS_CERT` / `DSH_TLS_KEY` / `DSH_TLS_REQUIRE=1` into the plist (8800 and 8767 share this one set; 8765 binds 127.0.0.1 only and stays plaintext on the loopback hop).
7. `bootout` the legacy Python services (`gateway` / `wirecmd` / `cmdserver`, if present) and delete their plists, then `bootstrap` the two new services.
8. Four health checks (over https with `--cacert` when TLS is on) + print `INSTALL_OK`, then print a snippet you can paste straight into the control plane's `nodes.json`.

Overridable environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `REPO` | three levels up from the script itself | Repository location, derived automatically |
| `DSH_AGENT_HOME` | `~/AgentPlatform` | Node root directory (`app/`, `state/`, `logs/` all live under it) |
| `DSH_GATEWAY_TOKEN` | none (generated on first install) | `X-DSH-Token` for the 8800 API |
| `DSH_BRIDGE_TOKEN` | none (generated on first install) | Bearer for the 8767 / 8765 execution ports |
| `DSH_NODE_ID` | lowercase `hostname -s` | Event id prefix (`<node_id>#<seq>`) |
| `DSH_GATEWAY_ALLOW` | the installed plist's current value, else `127.0.0.1,::1` | IP whitelist for 8800. Cross-machine use must pass it explicitly; omitting it yields 403 `peer_not_allowed`; re-running `install.sh` reuses the installed value instead of quietly narrowing it back to loopback |
| `DSH_WIRE_ALLOW` | same as `DSH_GATEWAY_ALLOW` | IP whitelist for 8767 |
| `DSH_TLS` | `1` | Set `0` to fall back to plain HTTP explicitly (it warns). When certificates are missing it calls `deploy/certs.mjs` by default |
| `DSH_TLS_SAN` | host name and addresses | Extra SANs (comma separated); add the tailnet name when going over tailnet |
| `DSH_LEASE_TTL_S` | protocol layer 60 | Validity of a single execution lease; lower it only when troubleshooting |
| `DSH_HEARTBEAT_MS` | protocol layer 10000 | Node lease-renewal interval |
| `DSH_SUSPECT_AFTER_MS` | protocol layer 45000 | Node-side `alive` threshold of `/list_workers` (must carry the same value as the control-plane criterion) |
| `ORCHESTRATOR_SUSPECT_AFTER_MS` | protocol layer 45000 | Threshold at which the control plane declares a node unreachable; lower it when troubleshooting to reproduce `suspect` quickly |
| `ORCHESTRATOR_SAFETY_POLL_MS` | 10000 | Interval of the fallback full reconciliation over the event stream |
| `ORCHESTRATOR_EVENTS` | `on` | Set `off` to force polling (troubleshooting / A-B) |
| `DSH_WORKTREE_HOME` | `<DSH_AGENT_HOME>/worktrees` | Parent directory for isolated worktrees. Deliberately outside the repository, otherwise every task directory would show up in the user's `git status` |

Both tokens have **no default**: when not passed they are generated on the spot with `crypto.randomBytes(16)`, written to `$AGENT_HOME/tokens.env` (0600), and printed at the end; re-running `install.sh` reuses the values in the installed plist, so it never swaps out a token you are already using.

Example (cross-machine deployment, explicitly allowing the control plane):

```bash
DSH_GATEWAY_ALLOW=192.168.1.2 DSH_AGENT_HOME=$HOME/AgentPlatform ./deploy/mac/install.sh
```

> The whitelist has three sources, in this order: **environment variable > the installed plist's current value > loopback**.
> `install.sh` prints which one it used (`== allow      : 100.64.0.1,127.0.0.1,::1  （沿用已装 plist）`), so "it worked yesterday and 403s today"
> is never something a reinstall did behind your back. With no prior install only loopback is allowed: that is deliberate,
> a default configuration should not decide whom to trust on the user's behalf. Forgetting it shows up as the control plane
> getting 403 `peer_not_allowed` — treat that as a missing configuration step, not a fault.

> **It must run in a shell without a sandbox**: Terminal.app, SSH, and launchd-managed processes all work.
> Some IDE built-in terminals (such as WorkBuddy) carry a sandbox, where `launchctl bootstrap` reports
> `Bootstrap failed: 5: Input/output error`, and `install.sh` warns about exactly this.
>
> **Do not run it through the node's own channels (8767 / 8765)**: the script restarts both services, which amounts to
> killing the very process carrying the command, so the command result is guaranteed to be lost. If remote execution really is the
> only option, use a detached approach (`spawn` a `setsid` child process that writes a log, then poll the log).

### 2. Windows: Write the Node Manifest, Start the Control Plane

First tell the control plane where the Mac is and why it should trust it. `install.sh` prints a snippet at the end that you can paste straight into `$DSH_AGENT_HOME/nodes.json` (default `runtime/nodes.json`):

```json
{
  "version": 1,
  "self": "mac-mini",
  "nodes": {
    "mac-mini": {
      "url": "https://mac-mini.local:8800",
      "wire": "https://mac-mini.local:8767",
      "ca": "C:/Users/<you>/AgentPlatform/certs/ca.pem",
      "token_env": "GW_TOKEN",
      "allow": ["<this-pc-ip>"]
    }
  }
}
```

`GW_TOKEN` holds the gateway token printed by the node. It also runs without a manifest (defaulting to `http://127.0.0.1:8800`), but that means the node is on this machine — for a cross-machine setup the first question should be "is the manifest written?", not "is the token wrong again".

```powershell
$env:GW_TOKEN="<gateway token>"   # or set it as a user environment variable; don't put it in a file
node nodes/win/llm-bridge.mjs     # optional; the orchestrator starts it automatically
node orchestrator/orchestrator.mjs --plan orchestrator/plans/demo-pipeline.json
```

Run `node bin/ap.mjs nodes` first and check the three lines — address, token source, CA — before running a plan. A mistake then surfaces immediately as `cert_untrusted` or a 403 instead of a task waiting to time out.

Node ≥ 24 (`node:sqlite` usable without flags), repository at any path (all paths are derived from the script's own location, see `core/paths.mjs`).
The LLM egress `nodes/win/llm-bridge.mjs` listens on `127.0.0.1:8899`, reads the account token from `%USERPROFILE%\.dsh\.credentials.yaml`,
injects `x-dsh-auth-token`, and forwards to `api.deepseek.com` (DSH's baseURL already includes `/anthropic`).

Windows does not allow registering anything to start at boot (HKCU Run / Startup folder / schtasks are all rejected by policy),
so on startup the orchestrator first probes 8899 over TCP and, if it is not up, launches the LLM bridge detached — self-healing within 1s of a cold start.

### 3. Windows: End-to-End Self-Check

```powershell
node deploy/check.mjs
```

It checks each link: local LLM bridge → node `/health` (including `workers>0` and `tls`) → direct channel `/ping` →
actually submit a shell task and poll it to a terminal state → protocol boundary assertions → dual-implementation parity. Any failure gives `exit 1`, so it can hang straight off CI.
It also prints one dedicated line for **whether transport is encrypted**: `https` shows PASS, plaintext shows INFO and points at `deploy/certs.mjs`.

Addresses come from `nodes.json` (see `ap nodes`); `GW_URL` / `GW_TOKEN` / `WIRE_URL` / `DSH_BRIDGE_TOKEN` are temporary overrides only, and `LOCAL_LLM_URL` overrides the local LLM bridge.

## Updating (Use swap.sh for Routine Upgrades, Not install.sh)

`install.sh` is only for the first install, changing a plist, or rotating a token; **use `swap.sh` for routine upgrades**.

```bash
# On the Windows side, one command (recommended)
node deploy/push-mac.mjs             # pack → upload → unpack → preflight → switch → health check
node deploy/push-mac.mjs --check     # preflight only, no switch
node deploy/push-mac.mjs --no-swap   # only deliver to ~/src/agent-platform
node deploy/push-mac.mjs --ssh       # ssh only (fail when unset or unreachable)
node deploy/push-mac.mjs --http      # execution port only

# On the Mac side, run it directly
zsh deploy/mac/swap.sh               # --check / --status / --drop-prev
```

Why not upgrade with `install.sh`: it does `bootout` and then `bootstrap`, killing the process group carrying the command.
When triggered from the node's own execution ports (8767 / 8765 / tailscale 8443), the script kills itself together with the services at
the "== switching services" step, and the node stops at "the old service has stopped, the new one never started". That trap has been hit three times.

The six steps of `swap.sh`, each of which corresponds to one real incident:

| Step | Why |
| --- | --- |
| detach into an independent session | restarting the service cannot kill you |
| copy into `.swap-<ts>/app` as staging | only `mv` on the same filesystem is atomic |
| syntax self-check + protocol-layer self-check | a badly written import should not wait for the service to die to be found |
| start a real process on the spare ports 8900/8967/8965 + `/health` | passing syntax does not mean it starts |
| `kickstart -k` (no bootout) | keeps the launchd registration and the plist |
| automatic rollback when the health check fails | a bad swap must be able to back itself out |

Environment variables: `DSH_SWAP_PORTS` (the three spare ports, default `8900,8967,8965`), `DSH_SWAP_LOG` (default `/tmp/dsh-swap.log`), `REPO`, `DSH_AGENT_HOME`.

There are only four outcomes: `CHECK_OK` (preflight passed, services untouched), `SWAP_OK` (switched), `SWAP_ROLLED_BACK` (rolled back, the bad copy is in `app.failed-<ts>`), `ROLLBACK_FAILED` (a human has to get on the machine).

Measured: a 270 KB package completes pack → upload → unpack → preflight → switch → health check in **3.4 seconds**; the preflight alone takes 1.4 seconds.

### Which Channel a Deploy Takes (ssh first, port as fallback)

There are two ways to get code onto the Mac; the default is auto:

| Channel | What it uses | What it needs | What dies first |
| --- | --- | --- | --- |
| ssh | bytes through `ssh`'s stdin/stdout, then `curl /health` on the node itself | an `ssh` block in the manifest and your public key in the Mac's `~/.ssh/authorized_keys` | only when sshd is down or the network is gone |
| execution port | HTTP on the node: `/ping` → `/upload` → `/exec` | the control plane can reach 8767 (or 8800's `/upload`) | when the node process is half-dead (alive, port closed) |

When both work, ssh wins, because it lives **outside** the node: the execution port *is* an HTTP service on the node,
so it is exactly what becomes unavailable in the ugliest failures (service never started, old version still running, a broken plist).

Add ssh to the manifest (full fields in the [CLI document](./CLI.en.md#ap-deploy-check--push)):

```json
"ssh": { "host": "<mac-host>", "user": "you", "key": "C:/Users/you/.ssh/id_ed25519" }
```

Install the key once (it survives restarts):

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub you@<mac-host>
```

Deliberately not done: **auto always prints why it fell back to the port**, and `--ssh` is never allowed to downgrade silently.
"Switched channels and nobody knew" is harder to debug than the switch itself — you end up explaining a new channel's behaviour with the old channel's logs.

On Windows, pick the ssh client carefully: the built-in `C:\Windows\System32\OpenSSH\ssh.exe` exits 255 with no output for every argument;
the working one is `C:\Program Files\Git\usr\bin\ssh.exe`. `deploy/ssh.mjs` tries them in order and accepts only one whose `ssh -V` prints a version.

The other end has a trap too: ssh gives you sshd's non-login shell, whose `PATH` normally has **no node** (measured `PATH=/usr/bin:/bin:/usr/sbin:/sbin`), so `swap.sh` / `install.sh` carry a `find_node()` that looks itself: `AP_NODE` → `~/.local/bin` → `/opt/homebrew/bin` → `~/.volta/bin` → the nvm / fnm / asdf version directories → and only then `command -v node`. The message reads "node not found (set AP_NODE)" rather than "node is not installed" — mixing those up gets you a pointless reinstall.

A trap that only appears under zsh: a local variable must **not** be called `path`. zsh ties `path` to `PATH`, so assigning `/health` in the health check swaps that function's whole `PATH` for `/health`; `curl` and `sleep` then become unfindable and the check can never pass (the same code is correct under bash). R35 machine-checks it.

### How the Upload Gets Across (POST /upload)

The node execution port gained `POST /upload?path=<absolute path>`, a single streaming write to disk that returns `{ok,path,bytes,sha256}`.

- Previously it was sent in base64 fragments: one 270 KB package needed more than 300 `/exec` round trips, and any mid-way failure left half a package; Taildrop has also been seen to "return 0 while the file never landed".
- The write goes through `nodes/mac/upload.mjs`: write `.part` first, then rename, so a mid-way failure leaves no partial file.
- **Whitelist**: writes are allowed only under `DSH_AGENT_HOME`, `/tmp`, `/private/tmp`, and `~/src` (`DSH_UPLOAD_MAX` defaults to 64 MB).
  The check compares "directory + separator" rather than a string prefix — otherwise `~/AgentPlatform2` would be let through by `~/AgentPlatform`.
- Upload escalates no privilege: the execution port can already run arbitrary shells; what is restricted here is "where it writes".

- **Windows control plane**: no resident process, so a change is usable immediately.
- **Protocol-layer changes**: both ends must be synced — the Mac side is copied by `swap.sh`, while the Windows side reads `protocol/` from the repository directly. After a change, parity must still be 32/32.

## Re-Running a Plan: Resume by Default, Not Restart

`orchestrator.mjs run` loads existing progress from `runtime/state/<plan_id>.json`; **tasks already in a terminal state are not executed again** —
that is how "recovery after a disconnect" is implemented, but it also means that "change the code and run it again" shows you last run's conclusions.

To truly start over, delete the ledger or use a different state directory:

```bash
rm runtime/state/<plan_id>.json
node orchestrator/orchestrator.mjs run plans/x.json

# or leave the existing ledger completely untouched
node orchestrator/orchestrator.mjs run plans/x.json --state /tmp/x
```

A `task_id` of the same name is reused across different plans (it is normal for both plans to have a `verify`): when a node re-runs one it resets `cwd` and other
execution parameters to "the values of this request", and does not inherit the previous directory — otherwise a new task would run inside the workspace left behind by the previous plan.


## Distribution Shapes: One Codebase, Three Ways to Get It

The control plane is **zero-dependency** pure Node (there are no dependencies in `package.json`), so distribution is only "how to get it onto the machine",
with no compilation, native modules, or lockfiles involved. All three routes point at the same `bin/ap.mjs`:

| Shape | Command | Suited to |
| --- | --- | --- |
| Source / install script | `git clone` + `./deploy/mac/install.sh` | Everyday use on the node machine (Mac), the current main path |
| npm | `npm pack` → `npm i -g <tgz>`; or `npm i -g <git-url>` | People who only want the `ap` command; install once in CI and just run |
| uv / Python | `uv run protocol/cli.py check <plan>` | Scenarios where you only want to validate the protocol and would rather not install Node |

### npm: Packing and Installing

```bash
npm pack                      # produces agent-platform-2.0.0.tgz (about 350 KB, 99 files)
npm i -g ./agent-platform-2.0.0.tgz
ap version
```

Package contents are decided by the `files` whitelist in `package.json`: `bin/ core/ deploy/ docs/ nodes/ orchestrator/ protocol/`,
plus README / ARCHITECTURE / LICENSE. **`runtime/` never goes into the package** — the ledger, artifacts, and worktrees all live there,
and one package built with `runtime/` included explains why (hundreds of historical state files go out with it, and whoever receives it will think this is a data repository).

Two pitfalls:

1. **This is a control plane, not a general-purpose library.** The repository ships no default tokens (tokens are generated at install time, or read from `token_env` in `nodes.json`), but before publishing to public npm you should still think about who installs it and which machine it will connect to — the moment it is installed it starts talking to a node.
   `npm pack` / `npm i -g <path or tgz>` have nothing to do with `private`; in-team distribution works as usual.
2. **With a global install the data directory sits inside `node_modules`**: the ledger gets deleted along with the package. After installing, set
   `DSH_AGENT_HOME` first (for example `~/.agent-platform`); `ap doctor` prints a `!` reminder when it detects this situation.

```bash
export DSH_AGENT_HOME=$HOME/.agent-platform   # Windows: $env:DSH_AGENT_HOME="$env:USERPROFILE\.agent-platform"
```

### uv: Just Validate the Protocol

`protocol/cli.py` carries a PEP 723 header and has zero dependencies, so `uv run` picks an interpreter for itself:

```bash
uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
uv run protocol/cli.py classify "gateway 502 bad gateway"
```

It only performs protocol-layer (L2) validation and makes no topology judgments — cycles and dangling dependencies are the control plane's business, via `ap validate`.
See [CLI.md](CLI.md#python-%E4%BE%A7uv-%E8%B7%91%E4%B8%80%E6%9D%A1%E5%91%BD%E4%BB%A4) for details.

### Why Not "Rewrite the Control Plane in Python"

Because it is unnecessary, and the cost is not "writing one more copy":

- The protocol layer is **already** a dual implementation (`semantic.mjs` 257 lines / `semantic.py` 259 lines) with byte-for-byte parity, which is itself the evidence that cross-language work is feasible;
- The genuinely hard part of the control plane is the state machine and concurrency semantics (verification states, the three-way lease classification, worktree isolation); changing languages will not make it easier, it will only make the two implementations start to diverge;
- And this code makes **no** language-related functional concessions: `node:sqlite` pins the floor at Node ≥24, which is the only real version cost, not a missing feature.

If it really must be changed, the correct order is: first let the dual protocol-layer implementations keep converging (parity already exists), then make the execution node replaceable (L3 is already an HTTP contract),
and only then the control plane. Doing it in reverse yields two things that are both incomplete.

## Uninstall / Rollback

```bash
./deploy/mac/uninstall.sh     # stop both services + delete plists + delete app/, keeping state/ and logs/
rm -rf ~/AgentPlatform        # delete the data along with it
```

## Node Internals

```
~/AgentPlatform/
  app/        installation package: core/ · nodes/ · protocol/ · deploy/profiles/ · cli-agents.json · package.json (replaced wholesale on upgrade)
  state/      agent.db (node:sqlite ledger: tasks / events / artifacts)
  logs/       agent.log · agent.err.log · llmbridge.log · llmbridge.err.log
  workspaces/ task working directories (the plan's cwd)
  artifacts/  where artifacts land
```

Two launchd services (`~/Library/LaunchAgents/local.dsh.*.plist`, all with `RunAtLoad`+`KeepAlive`+
`ThrottleInterval=10`; all configuration goes through the plist's `EnvironmentVariables`, and there are no hard-coded paths or ports in the source):

| Label | Entry point | Ports | Purpose |
| --- | --- | --- | --- |
| `local.dsh.agent` | `app/nodes/mac/agent.mjs` | 8800 / 8767 / 8765 | Task API + ledger + artifacts + direct execution + local execution (one process, three listening ports) |
| `local.dsh.llmbridge` | `app/nodes/mac/llm-bridge.mjs` | 8899 | LLM egress (127.0.0.1 only) |

> The four Python services of v1 (gateway / wirecmd / cmdserver / llmbridge) have been merged into the single process `agent.mjs`:
> the three listening ports share one ledger and one worker pool, so cancellation and recovery no longer need cross-process coordination. `install.sh` cleans up the old plists automatically.

Two things in `app/` are easy to miss: `deploy/profiles/` (permission overlays such as the read-only reviewer)
and `cli-agents.json` (the declaration table for external CLI agents). If the first is missing the symptom is
`422 agent_patch_missing`; if the second is missing, a plan writing `runtime: "cli:codex"` comes back as
`unknown runtime` — both look like "the control plane has it, the node says it does not".
A CLI agent must also be **installed on the machine that runs it**: local by default, so `affinity: "mac"`
means installing codex / claude on the Mac and putting the variables it needs (such as codex's
`FREELLMAPI_API_KEY`) into the plist's `EnvironmentVariables`.

## The Direct Cable

Just give both ends fixed addresses: Windows static `192.168.1.2/24`, and the Mac takes `192.168.1.3/24` by DHCP or statically.
The project does not depend on it for business logic; it only compresses the path from the control plane to the node down to a single hop: measured ICMP p50 0ms, TCP handshake p50 2ms,
`/exec` p50 13ms, two orders of magnitude faster than relaying through Tailscale DERP (800ms+).

**Be careful not to let this link steal the default route** — if you hand it a router/DNS, the Mac's default gateway will point at 88.1, which has no egress,
and Tailscale drops offline immediately (measured: curl times out at 21s, peer online=false).

## Transport Encryption (TLS)

The two external ports (8800 task API, 8767 direct execution) can both serve HTTPS from one shared certificate.
The 8765 local execution port **deliberately stays plaintext**: it binds `127.0.0.1` only, and `tailscale serve` terminates TLS in front of it before forwarding plaintext in — a loopback hop is not a cable, and wrapping it in another certificate only makes the tailscale setup more fragile.

```bash
node deploy/certs.mjs                      # CA + leaf certificate → $DSH_AGENT_HOME/certs
node deploy/certs.mjs --check              # read back subject / SAN / validity / sha256
node deploy/certs.mjs --san DNS:mac.tailnet.ts.net   # add a SAN
```

On the node side (`install.sh` already does this by default):

```bash
export DSH_TLS_CERT=$HOME/AgentPlatform/certs/node.pem
export DSH_TLS_KEY=$HOME/AgentPlatform/certs/node-key.pem
export DSH_TLS_REQUIRE=1        # no certificate means no start; never silently fall back to plaintext
```

On the control plane, tell the client what to trust — pick one of three:

| Approach | How | When to use it |
| --- | --- | --- |
| Trust the whole CA | `GW_CA=certs/ca.pem` or `ca` in `nodes.json` | The node rotates certificates, or one control plane talks to several nodes |
| Pin the fingerprint only | `pin` / `GW_PIN` (sha256) | You do not want to distribute a CA file and can accept editing one line when the certificate rotates |
| Mutual TLS | server `DSH_TLS_CLIENT_CA=<ca>`, client `GW_CLIENT_CERT`/`GW_CLIENT_KEY` | You want more than encryption: only machines presenting a certificate may connect |

Five counter-intuitive points, up front:

- **A pin is not "skip certificate validation".** With a pin but no CA, the connection fails during the trust phase (`cert_untrusted`) and never reaches the fingerprint comparison. Either provide the CA, or set `GW_INSECURE=1` explicitly (troubleshooting only).
- **The certificate SAN must contain the name you actually connect with.** Connecting by IP needs an IP SAN; connecting by host name needs a DNS SAN. `deploy/certs.mjs` collects the host name and every non-loopback IPv4 by default — re-run it after a network change.
- **`DSH_TLS_REQUIRE=1` with unreadable certificates is a startup failure.** That is deliberate: half-open TLS is more dangerous than plainly saying it is off.
- **Regenerating certificates rotates the pin.** `deploy/certs.mjs --force` rewrites the CA too, so the `pin` line on the control plane must change with it (`ap nodes` shows the stale value and connections fail with `cert_pin_mismatch`). If you only need another name (the tailnet name, say), pass `DSH_TLS_SAN` when re-running `install.sh`; it only generates when certificates are missing.
- **Pinning disables TLS session resumption.** A resumed session reuses a ticket, so a new socket has no full handshake and `getPeerCertificate()` comes back empty. A single keep-alive connection never shows it; the moment `max_concurrency>1` you get a wall of `cert_missing`. Pinned connections therefore use `pinnedAgent()` from `core/tls.mjs` (`maxCachedSessions: 0`), at the cost of one extra full handshake per new connection.

Troubleshooting: `ap nodes` shows whom the control plane thinks it should trust; `curl --cacert <ca> https://<host>:8800/health` shows the node self-reported
`tls` block (`enabled` / `min_version` / `subject` / `san` / `sha256`).

## Tailscale Service (Optional)

```bash
tailscale serve status
# https://<host>:8443  → 127.0.0.1:8765   (local execution port, over TLS + tailnet identity)
```

## Health Checks

```powershell
node deploy/check.mjs                                                            # full chain
curl.exe -s -H "X-DSH-Token: <token>" http://192.168.1.3:8800/health            # node only
curl.exe -s -H "X-DSH-Token: <token>" http://192.168.1.3:8800/protocol          # whether the protocol layer is loaded
node orchestrator/cli.mjs health                                                 # same, through the client
```

## Verification Baseline

This should hold both before and after a change:

```powershell
node orchestrator/selfcheck.mjs         # 9/9 plans match expectation
node orchestrator/test/verifying.mjs    # 8 assertions hold (verification-state regression)
node nodes/mac/test/lease.mjs           # 10 assertions hold (leases and registry)
node orchestrator/test/lease.mjs        # 27 assertions hold (three-way unreachable classification + escalation ladder)
node orchestrator/test/lease-e2e.mjs    # 6 assertions hold (end to end: submitted only once)
node orchestrator/test/suspect-policy-e2e.mjs # 14 assertions hold (four loss-of-contact scenarios: forgotten / within budget / cannot cancel / already finished)
node core/test/cli-agents.mjs           # 19/19 assertions passed (table validation, placeholders, output parsing, timeout)
node orchestrator/test/cli-agents-e2e.mjs # 6 assertions hold (cli:<name> really runs, including undeclared and failing)
node core/test/sse.mjs                  # 11 assertions hold (event frames)
node nodes/mac/test/events.mjs          # 7 assertions hold (database write and push stay consistent)
node orchestrator/test/events-connect.mjs # 5 assertions hold (dedupe / reconnect / degradation)
node core/test/worktree.mjs             # 14 assertions hold (real git: idempotency / subdirectories / dirty baseline)
node orchestrator/test/worktree-e2e.mjs # 7 assertions hold (two tasks writing one file do not overwrite each other)
node orchestrator/validate-plans.mjs    # 13/13 valid + 1/1 negative samples rejected
node bin/test/start.mjs               # 12 assertions hold (one-click start: port fallback / ready / signals)
node sdk/test/sdk.mjs                  # 13 assertions hold (SDK: runs a real plan, error shapes, artifacts)
node sdk/test/mcp.mjs                  # 10 assertions hold (MCP: stdout frames only, tools are a projection)
node protocol/check-boundaries.mjs      # 492 assertions hold / 0 violation
node protocol/test/parity.mjs           # 32/32 identical across JS and Python
node deploy/check.mjs                   # 8/8 PASS
```

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| `Bootstrap failed: 5` | The current shell carries a sandbox (IDE built-in terminal) | Switch to Terminal.app, or let launchd start it itself |
| `install.sh` reports an insufficient node version | `node:sqlite` must be usable without flags (Node ≥ 24) | `brew install node` or `nvm install 24`, then re-run |
| `install.sh` loses the connection halfway through | The script restarted the service carrying the command | Run it detached, or execute it directly on the Mac itself |
| A task hits `acp timeout: initialize` after 60s | The DSH entry resolved to a relative path (`APPDATA` is null in a minimal environment) | Candidate probing and early-`exit` detection have been added in `core/acp.mjs#resolveDshEntry()`; verify `DSH_ENTRY` when moving machines |
| `events: 0 received` in the control-plane log | The event stream never connected (403 whitelist / port unreachable) and it degraded to polling automatically | Affects speed only, not correctness; to restore the event stream, add the control plane's egress IP to the node's `DSH_GATEWAY_ALLOW` |
| `GET /events` returns `403 peer_not_allowed` | The node API's IP whitelist does not contain the source address (by default only the cable address 192.168.1.2 and 127.0.0.1) | Add the source IP to `DSH_GATEWAY_ALLOW` in the plist, then restart `local.dsh.agent` |
| A task stays at `verifying` forever | The control plane never wrote the verdict back (process killed, network dropped), or a manual submission never called `/resolve_verification` | The node will **not** re-run it by itself (re-running would duplicate side effects); restarting the control plane re-adopts that task_id and fills in the verdict, or do it manually with `POST /resolve_verification {task_id, verdict:"failed", reason}` |
| Submitting a task returns 422 `protocol_violation` | The request body does not conform to `protocol/schemas` | Fix the field names according to the returned `path + message` |
| Submitting a task returns 400 `prompt_required` | The client sent no `Content-Length`, so the chunked body was ignored by the node | Set `Content-Length` explicitly (`fetchJson` in `core/http.mjs` already handles this) |
| Re-submitting the same task_id returns `already_terminal` | The task is already terminal and this is not a rerun | To re-run, pass `rerun:true` and the node does `attempt+1` |
| The attempt of `/submit_task` does not match expectations | The node code is too old (hard-coded attempt) | Re-run `install.sh` to sync `app/` |
| Artifacts are empty | The file's mtime falls outside the collection window | Artifacts are collected by mtime after `started`, so they must be written to disk before the task finishes |
| 8800 returns 403 `peer_not_allowed` | The source IP is not in `DSH_GATEWAY_ALLOW` | Add the control-plane IP to the whitelist, then restart the service |
| The orchestration log spams `suspect <task> — suspect(unreachable)` | The control plane has not reached the node for 45s (service stopped / cable unplugged / whitelist changed) | **Do not re-submit manually**: the control plane keeps `adopt`ing the same `task_id` and returns to `recovered` automatically once contact is back. First check the node's `/health` and 8767 `/ping` |
| The node is reachable but reports `suspect(lease_stalled)` | The node process is alive but the task heartbeat stopped (runtime stuck / just restarted and not yet beating) | Look at the last event from `get_logs` and the runtime child process in `ps`; restarting the node makes `recoverOnBoot` re-queue that task |
| The task fails with an error starting with `worktree_unavailable` | `isolate: true` but `cwd` is not a git repository, or a directory of the same name already exists without being registered with git | Confirm `cwd` points at the repository (a subdirectory is fine; it is translated by prefix automatically), or delete that unregistered directory |
| The task finishes but the artifacts contain someone else's files | `isolate` was not passed (or the string `"true"` was passed and rejected by the schema) | It is a boolean in the protocol; the end of an `observe progress` line should carry `wt:dsh/<task-id>` |
| You changed the code, re-ran the plan, and still see the previous conclusions | `run` loads `runtime/state/<plan_id>.json` (recovery after a disconnect works exactly this way) | Delete that file or use `--state /tmp/x` to switch directories |
| A same-named task runs inside someone else's workspace (`test -f` clearly sees the file, yet exit=1) | An old node inherited the previous execution's `cwd` on re-run; ids like `verify` present in both plans get crossed | Fixed (`doc.cwd || WORKSPACE_DIR`); just upgrade the node, `nodes/mac/test/rerun.mjs` pins this down |
| `POST /upload` returns 403 `path_not_allowed` | The target path is not under `DSH_AGENT_HOME`, `/tmp`, or `~/src` | Use a path inside the whitelist; the check is "directory + separator" and does not honor a string prefix |
| `POST /upload` returns 413 `file_too_large` | It exceeds `DSH_UPLOAD_MAX` (default 64 MB) | Raise the environment variable in the plist, or split the package |
| `push-mac.mjs` reports `tar: Cannot connect to D: resolve failed` | The `tar` on PATH is the MSYS build, which treats `D:\` as a remote host | Fixed (it uses `%SystemRoot%\System32\tar.exe` automatically); when typing by hand, call the system tar by absolute path |
| `swap.sh` prints `SWAP_ROLLED_BACK` | The new code did not pass the 8800/8767/8765/8899 health checks | The bad copy is in `app.failed-<ts>`; check `logs/*.err.log`; the old version has already been restored automatically |
| The `count` of `/list_workers` is larger than the actual number of services | Every restart produces a new `worker_id` (pids get reused and cannot serve as identity), and keeping historical rows in the table is intentional | Look at the `alive` field: only rows with `alive:true` are currently alive; rows older than 7 days are cleared by `pruneWorkers()` at startup |
