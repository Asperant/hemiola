# Hemiola

**Local-first AI coding orchestration with multi-provider routing, DAG execution, task recovery, and Git integration.**

Hemiola turns your existing **Claude Code**, **Codex** and **Antigravity (`agy`)** subscription logins into one local task queue. You describe a change in chat; the orchestrator plans it as a dependency graph, routes each step to a suitable provider and model, runs the steps in a sandbox, verifies the result with your project's own tests, and commits only what the task changed. Everything runs on your machine; SQLite is the single source of truth.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node >= 24](https://img.shields.io/badge/node-%E2%89%A5%2024-339933)
![Platform: Linux](https://img.shields.io/badge/platform-Linux-lightgrey)

[![Demo: a four-step plan executed by Codex and Antigravity, then verified and committed](docs/media/demo-preview.gif)](https://asperant.github.io/hemiola/)

<sub>Real run, not a mock-up: one chat request on a small Node project, planned as a four-step DAG and executed by two providers (Codex and Antigravity, three models), then verified and committed. Waiting time is sped up and labelled. [Watch the full 45 s video](https://asperant.github.io/hemiola/).</sub>

**Jump to:** [Overview](#overview) · [How it works](#how-it-works) · [Architecture](#architecture) · [Screenshots & Demo](#screenshots--demo) · [Getting started](#getting-started) · [Limitations](#limitations)

```sh
# Quick start (Linux, Node 24+, at least one logged-in provider CLI; full steps and one-time safety setup below)
git clone https://github.com/Asperant/hemiola.git ~/hemiola && cd ~/hemiola
npm ci --legacy-peer-deps && npm run build
sh scripts/install-service.sh && sh scripts/install-panel.sh
~/.local/bin/orchestrator panel     # prints the console login link
```

> **Notes:** the web console is currently in **Turkish** only; the screenshots show the real UI. The name *hemiola* is the musical figure of three beats against two — three providers playing in one rhythm. For compatibility the CLI, the systemd units and the data directory keep the generic names `orchestrator` / `ai-orchestrator`.

## Overview

- **Chat first.** Pick a project and a model, ask for a change. When the request needs code work, the chat proposes a task that you confirm before anything runs.
- **Plan as a DAG.** A task is split into steps with explicit dependencies and write scopes. Independent steps run in parallel; dependent ones wait.
- **Economical multi-provider routing.** Each step is classified by kind and complexity, and the cheapest sufficient provider/model/effort is chosen from capability, observed quota and success history.
- **Quota and resource aware.** Providers are not called when quota is low or unknown; tasks wait durably (`WAITING_FOR_QUOTA`, `WAITING_FOR_RESOURCES`) and continue on their own.
- **Recoverable.** Tasks, events and checkpoints are persisted. A crashed or restarted worker resumes instead of starting over.
- **Verified and committed.** Your tests run independently of the agents. Only the task's own files are committed, using a separate Git index, so your uncommitted work is untouched. There is no automatic push and no automatic rollback.

## Features

| Area | What it does |
| --- | --- |
| Providers | Claude Code, Codex and Antigravity through their own CLI logins; the orchestrator never asks for or stores your passwords/tokens and has no API-key billing fallback. |
| Planning | LLM-planned DAG with plan validation and repair, per-step write scopes, priorities and retry budgets. |
| Routing | Capability-, quota- and history-based selection with fallback; optional `adaptive` scheduler (event-driven agent pool, see [docs/adaptive-orchestration.md](docs/adaptive-orchestration.md)). |
| Quota | Inference-free quota polling every two minutes; stops new calls below `quotaStopPercent` (default 5 %). |
| Isolation | Agent and provider processes run inside Bubblewrap (writable task directory, read-only `.git`, empty `$HOME`, `no_new_privs`); optional PID-namespace process containment. See [docs/provider-sandbox.md](docs/provider-sandbox.md). |
| Recovery | SQLite (WAL) task store with append-only events and checkpoints; recovery verified after a forced `SIGKILL` of the worker. |
| Git | Per-task commit with its own index, dirty-tree protection, safe revert of the task commit, refusal to run in a broken `.git`. |
| Chat | Per-project chat, attachments, task proposals, task progress and result messages in the conversation. |
| Console | Dependency-free web UI served on `127.0.0.1`: tasks, DAG/Gantt view, runs, providers, quotas, resources, security posture, events, settings. |
| CLI | `orchestrator "<prompt>"`, `status`, `tasks`, `logs`, `retry`, `doctor`, `panel`, memory and tool commands. |

## How It Works

1. **Request.** You send a request from the chat (or `orchestrator "…"` from a project directory).
2. **Plan.** The coordinator asks a planner model for a DAG, validates it (dependencies, scopes, protected paths) and repairs it if needed.
3. **Schedule.** The scheduler starts every step whose dependencies are done, subject to project file locks, provider concurrency, RAM/CPU and quota.
4. **Route.** For each step the router picks a provider, model and effort and records *why* (visible in the console).
5. **Execute.** The step runs in a sandboxed provider worker process. Results are checkpointed.
6. **Verify.** After all steps, the project's tests and configured verification commands run independently of the agents.
7. **Commit.** The task's changes are committed locally on a separate index. The chat and task page show files, diff, tests and the commit.

## Architecture

```mermaid
flowchart TB
  UI["Web console<br/>(src/panel/console)"] <--> API["Panel server, 127.0.0.1<br/>REST + SSE (src/panel/server.ts)"]
  CLI["CLI: orchestrator"] --> DB
  API <--> DB[("SQLite (WAL)<br/>tasks · events · checkpoints<br/>chat · quota · usage")]
  DB <--> W

  subgraph W["Worker service (src/service.ts)"]
    direction TB
    COORD["Coordinator"] --> PLAN["Planner + plan validation"]
    PLAN --> SCHED["Scheduler / adaptive pool"]
    SCHED --> ROUTE["Router + selection<br/>quota guard · resource monitor"]
    COORD --> VERIFY["Verifier"] --> GIT["GitManager<br/>separate-index commit"]
    CHAT["Chat runner"]
    QUOTA["Quota poller"]
  end

  ROUTE --> PW["Provider worker in a Bubblewrap sandbox<br/>(src/claw/provider-worker.ts)"]
  PW --> PROV["Claude Code · Codex · agy<br/>(your own CLI logins)"]
```

The panel and the worker are separate systemd user services that communicate only through the database. The panel is a thin, authenticated HTTP layer (session cookie, Origin/Host and CSRF checks); it has no shell endpoint and no second task manager. A code map is in [docs/project-map.md](docs/project-map.md).

## Screenshots & Demo

All images were captured from a real run of this code against a small demo project (one chat request, real providers).

**Task execution: plan and dependency graph.** Three independent modules were written in parallel by Codex and Antigravity; a fourth step that depends on them ran afterwards on a different Codex model.

![Plan and DAG of a completed task](docs/media/dag-execution.png)

**Chat.** A request, the proposed task, progress and the final result in one conversation.

![Chat with a task proposal and result](docs/media/chat.png)

**Git.** Changed files and the commit diff, with a safe-revert action.

![Changed files and commit diff](docs/media/git-diff.png)

**Runs.** Every provider call of the task: provider and model chosen by the router, duration, tokens and sandbox protection.

![Provider calls of the task](docs/media/runs.png)

<details>
<summary>Settings page</summary>

![Settings](docs/media/settings.png)

</details>

**Demo video** (45 s, real run with sped-up waiting): [watch it in the browser](https://asperant.github.io/hemiola/) · [download demo.webm](docs/media/demo.webm)

## Tech Stack

TypeScript (ESM, strict) on Node.js 24 · SQLite via `better-sqlite3` · [Claw Orchestrator](https://www.npmjs.com/package/@enderfga/claw-orchestrator) SDK sessions for the provider CLIs · `zod` for configuration/schemas · `pino` for logs · Model Context Protocol SDK for browsing tools · vanilla ES-module web console (no framework, no build step, no CDN) · Bubblewrap for sandboxing · systemd user services.

## Getting Started

**Requirements:** Linux with systemd user services, **Node 24+**, Git, Python 3, `bubblewrap` (`bwrap`), and at least one **logged-in** provider CLI (`claude`, `codex` or `agy`; log in with each CLI's own command). GTK3 (`python3-gi`) is optional and only used by the native folder picker. Verified with Node 24.18, Claude Code 2.1.312, Codex 0.167, bubblewrap 0.6.1 on Ubuntu.

1. **Install and build**
   ```sh
   git clone https://github.com/Asperant/hemiola.git ~/hemiola && cd ~/hemiola
   npm ci --legacy-peer-deps      # "allow-scripts" warnings are harmless
   npm run build
   ```
2. **Install the services** (two user services, no root needed). Run `loginctl enable-linger "$USER"` once so they start without a login session.
   ```sh
   sh scripts/install-service.sh    # worker: ai-orchestrator.service
   sh scripts/install-panel.sh      # panel:  ai-orchestrator-panel.service (127.0.0.1:7878, override with ORCHESTRATOR_PANEL_PORT)
   ```
3. **Open the console.** `~/.local/bin/orchestrator panel` prints a login link; open it in a browser on the same machine.
4. **Configure safety once.** On a fresh install agent protection is off and no provider call starts:
   - *Settings › Advanced › Security*: set *Process containment* to **Required** and save, then set *Agent file protection* to **All agents**.
   - Accepting provider risk is a deliberate owner decision and cannot be granted from the panel. Add it to `~/.config/ai-orchestrator/config.json` and restart the worker:
     ```json
     { "acceptedProviderRisk": ["claude", "codex", "antigravity"] }
     ```
     ```sh
     systemctl --user restart ai-orchestrator.service
     ```
     This acceptance does **not** remove the risk: a provider's own process can read that provider's session credentials and network egress is shared ([docs/provider-sandbox.md](docs/provider-sandbox.md)).
5. **Add a project** (*Projects › Add project*), then pick the project and a model in *Chat* and describe a change. Confirm the proposed task; tests and the Git commit appear on the task page.
6. **Check health:** `orchestrator doctor` and `./scripts/health-check.sh`.

Restart both services after every rebuild (`systemctl --user restart ai-orchestrator.service ai-orchestrator-panel.service`) and do not restart while a task is running.

### CLI

```sh
cd /path/to/project && orchestrator "Review the project, find gaps and fix them."
orchestrator "Do the task" --detach          # leave it running in the background
orchestrator status | tasks | logs <id> | retry <id> | doctor
orchestrator panel                           # console login link
```

Options: `--policy <json>`, `--max-calls N`, `--max-minutes N`, `--max-agents N`, `--agents auto|N`, `--providers claude,codex`.

### Configuration

Optional `~/.config/ai-orchestrator/config.json`. Common keys: `schedulerMode` (`batch` default, or `adaptive`), `maxAgents`, `providerConcurrency`, `minFreeMemoryMb`, `agentMemoryMb`, `maxCpuRatio`, `quotaStopPercent`, `providers`, `verification` (e.g. `[{"cmd":"npm","args":["test"]}]`), `sandboxMode`, `processContainment`, `acceptedProviderRisk`, `autoUpdate`. All keys and limits are in [config/schema.ts](config/schema.ts). Data lives in `~/.local/share/ai-orchestrator` (`ORCHESTRATOR_DATA_DIR`); the config path can be overridden with `ORCHESTRATOR_CONFIG`.

## Testing

```sh
npm run typecheck && npm run build
npm test                 # unit + isolated (offline) suites; makes no provider calls
npm run test:browser     # Chromium console suite (BROWSER_SUITE=console-firefox for Firefox)
npm run verify-dist
```

The default suite never calls a real provider. The browser suite is guarded against resource pressure and exits with code **75** (not completed) instead of failing when the machine is short on memory, and with **1** on a real test failure. Real-provider smoke scripts live in `scripts/` (`capability-smoke.mjs`, `browser-provider-smoke.mjs`, `recovery-smoke.mjs`) and need logged-in CLIs.

## Limitations

- **Linux only**, developed and verified on Ubuntu with systemd user services. Other distributions and Node versions are not verified.
- **The console UI is Turkish.** Documentation and code are English; there is no UI localisation yet.
- **Single machine, single user, loopback only.** Remote or multi-user access is not designed.
- **Provider subscriptions are required**, and their quotas and rate limits apply. Running a second orchestrator instance with the same accounts doubles quota reads and causes rate-limit errors.
- **No credential broker and no network egress control.** The sandbox protects your files and `$HOME`, not a provider's own credentials or its network access. Provider-risk acceptance is a manual owner step.
- The prompt risk heuristic is conservative and can ask for confirmation on harmless requests that mention sensitive-sounding words.
- Recovery was verified for service restarts and forced worker kills; a **full machine reboot** with automatic start-up was not tested.
- Task commits are local only; the orchestrator never pushes or opens pull requests.

## License

[MIT](LICENSE). Dependencies use permissive licenses (MIT, ISC, Apache-2.0, BSD, BlueOak). The files in `tests/fixtures/help/` are captured `--help` output of third-party CLIs, kept only as test data; they remain the property of their respective vendors.

Contributions and issues are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).
