# Tollkeeper

*Read in [Türkçe](README.tr.md).*

**Tollkeeper** is a local, subscription-first **CEO → Worker → Reviewer → CEO** coding orchestrator for Windows. It runs your own installed AI coding CLIs (Codex, Claude Code, Antigravity, or custom MCP-capable CLIs) inside strict Host-gatekept workspaces, enforces quota reserves, verifies every build/test locally, and delivers changes only as reviewable patches that you explicitly apply.

> **Disclaimer:** Tollkeeper is **not affiliated with OpenAI, Anthropic, or Google**. It invokes each user's own locally installed CLIs and existing subscriptions — there is no built-in API billing proxy or paid API fallback.

---

## Screenshots

### New Task Dashboard
![Tollkeeper Local Dashboard — New Task screen with demo project shortcut](docs/images/new-task.png)

### Live Run (In Progress)
![Tollkeeper Live Run dashboard showing CEO, Worker, and Reviewer progress phases](docs/images/dashboard-running.png)

### Live Run (Completed & Verified)
![Tollkeeper completed run summary with Host verification, Reviewer approval, and delivery patch](docs/images/dashboard-complete.png)

### Cross-Provider Role Selection (CEO / Worker / Reviewer)
![Tollkeeper CEO, Worker, and Reviewer provider, model, and effort selectors](docs/images/providers.png)

---

## Why Tollkeeper?

Single-agent CLIs and in-tool multi-agent modes usually share one provider, one quota bucket, and direct write access to your working repository. Tollkeeper separates **planning**, **implementation**, **review**, and **host gatekeeping**:

- **Cross-provider roles:** Assign different providers and models to CEO, Worker, and Reviewer (`codex`, `claude`, `antigravity-claude`, `antigravity-gemini`, or `auto`).
- **Cross-provider review:** Configure `different-from-worker` so a model from another vendor reviews the Worker's diff before delivery.
- **Quota-aware scheduling with reserves:** Protects 5-hour and weekly subscription windows via CodexBar with configurable per-provider reserves (separate daytime and overnight reserves) and automatic pause/resume checkpoints.
- **OS sandbox + Host gatekeeping:** Codex runs inside a network-disabled Windows **MXC AppContainer** sandbox; providers without a native Windows OS sandbox (`claude`, `antigravity`, `generic-cli`) run in **host-only** mode with native tools disabled and MCP host-tools gatekeeping.
- **Patch-only delivery:** Agents never write to your original repository. Work happens on a disposable copy, is verified by the Host, and is applied to your repository only when you run `tollkeeper apply` (with drift detection).
- **Private-asset stand-ins (`agentExclude`):** Excluded images (PNG, JPG, WebP, AVIF, GIF) enter the agent copy as neutral gray stand-ins preserving exact dimensions and alpha; other excluded files are omitted. The Host uses your real files for verification builds and rejects any delivery that touches an excluded path (`AGENT_EXCLUDED_PATH`).
- **Overnight queue & Task Scheduler:** Queue tasks to run sequentially overnight with keep-awake support, quota pause/resume on the same grant, and a localized morning `summary.md`.
- **In-run provider re-qualification:** Every CLI binary is pinned by `(version, sha256)` in `.state/provider-versions.json`. Patch updates for `claude` and `agy` can re-qualify offline automatically before CEO preflight; Codex updates require explicit user confirmation and MXC conformance.
- **Strict coexistence:** Tollkeeper tracks only its own child processes via Windows Job Objects and never kills your own open `codex.exe`, `claude.exe`, or `agy.exe` sessions.

---

## Architecture

```mermaid
flowchart LR
  User["User (CLI / Dashboard / Tray)"] --> Host["Tollkeeper Host Gatekeeper"]
  Host --> Ledger["Hash-Chained Grant Ledger (.state/)"]
  Host --> Quota["Quota Guard (CodexBar)"]
  Host --> Copy["Disposable Workspace Copy + Stand-ins"]
  Host --> CEO["CEO Session (Plan & Complete)"]
  Host --> Worker["Worker Session (MXC Sandbox or Host MCP)"]
  Host --> Reviewer["Reviewer Session (Read-Only Cross-Provider)"]
  Worker --> Copy
  Copy --> Verify["Host Build & Test Verification"]
  Verify --> Reviewer
  Reviewer --> Patch["Verified Delivery Patch"]
  Patch -->|"tollkeeper apply (drift check)"| Repo["Original Repository"]
```

---

## Requirements

- **OS:** Windows 11 (x64)
- **Node.js:** `>=24.0.0 <25` (`node --version`)
- **Git:** Windows Git (`git.exe`)
- **Provider CLIs** (authenticated with your own subscriptions):
  - OpenAI Codex CLI (`codex.exe`)
  - Anthropic Claude Code (`claude.exe`)
  - Google Antigravity CLI (`agy.exe`) — optional, with separate `antigravity-gemini` and `antigravity-claude` quota pools
- **CodexBar CLI** (`codexbar-cli.exe`): **Optional** for scripted dry runs, **required** for live subscription quota guards and overnight pause/resume.

---

## Quick Start

### 1. Install and Initialize

```powershell
npm ci
npm start -- init
```

`tollkeeper init` (`npm start -- init`) auto-detects installed CLIs via `where.exe` and known Windows install locations, sets `"language": "auto"`, leaves `agentExclude` and `projects` empty, and writes a gitignored `tollkeeper.config.json`. (A neutral reference file is committed as `tollkeeper.config.example.json`.)

### 2. Run Diagnostics (`doctor`)

```powershell
npm run doctor
# Override language anytime:
npm run doctor -- --lang en
npm run doctor -- --lang tr
```

On a clean machine, `doctor` checks Node.js, dependencies, `tollkeeper.config.json`, provider binaries, qualification records in `.state/provider-versions.json`, CodexBar, Windows Task Scheduler, keep-awake, dashboard status, and `Tollkeeper.exe`, printing exact fix commands for any warnings or errors.

### 3. Qualify Installed Providers

Qualification records live in `.state/provider-versions.json` (gitignored, machine-local). From a normal Windows PowerShell terminal:

```powershell
# Codex (runs offline checks + Windows MXC sandbox conformance):
npm start -- updates verify codex
# Or run MXC conformance directly:
node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts --profile all

# Claude Code / Antigravity:
npm start -- updates verify claude
npm start -- updates verify antigravity
```

### 4. First Run (Dry Run → Live Run → Apply)

```powershell
# 1) Model-free scripted dry run on the bundled fixture:
npm start -- run --project test\fixtures\native-target --goal "Fix the bug that makes the duration tests fail."

# 2) Live run:
npm start -- run --project C:\Projects\my-site --goal "Add aria-label to the header navigation link." --live

# 3) Inspect and apply the verified patch to your repository:
npm start -- apply latest
```

---

## Local Web Dashboard, TUI Launcher & Desktop App (`Tollkeeper.exe`)

```powershell
npm run dashboard   # Browser dashboard on 127.0.0.1 (random port, HttpOnly session token, CORS off)
npm run ui          # Interactive terminal (TUI) launcher
```

Build the standalone Windows system-tray launcher (no admin rights required):

```powershell
npm run app:build
npm run app:shortcut
```

- Output: `dist-app/Tollkeeper.exe` (with `dist-app/i18n/en.json` and `tr.json` copied beside it).
- Single-instance: double-clicking opens the existing dashboard tab instead of spawning a second server.
- System tray menu includes **Open Dashboard**, **Language** (English / Türkçe), **Stop Server**, and **Exit**.
- **Unsigned executable (SmartScreen):** On first launch, Windows SmartScreen may show *"Windows protected your PC"*. Choose **More info → Run anyway** (or build from source with `npm run app:build`).

---

## Internationalisation (i18n)

English (`en`) is the default; Turkish (`tr`) is included. Language resolution priority (highest first):

1. CLI flag `--lang <en|tr|auto>`
2. Environment variable `TOLLKEEPER_LANG`
3. `tollkeeper.config.json` → `"language"` (`"auto"` default)
4. OS UI locale
5. Fallback: `"en"`

Change language live without restart from **Dashboard → Updates & Models → Settings**, the **TUI Launcher** menu, or the **Tollkeeper.exe** system-tray menu. Agent prompts (CEO / Worker / Reviewer) and error codes always stay English.

---

## CLI Reference

| Command | Description |
| --- | --- |
| `npm start -- init [--force]` | Auto-detect CLIs and create `tollkeeper.config.json`. |
| `npm run doctor [-- --lang en\|tr]` | Check environment, providers, qualification, and scheduler. |
| `npm start -- run --project <dir> --goal "<text>" [--live]` | Run a single task (dry run unless `--live` is set). |
| `--ceo <p> --worker <p> --reviewer <p>` | Assign role providers (`auto`, `codex`, `claude`, `antigravity-claude`, `antigravity-gemini`, or `provider/model`). |
| `--verify "<cmd>"`, `--protect "<glob>"`, `--fix-baseline`, `--baseline-only` | Custom verification command, protected path globs, baseline repair, or baseline check only. |
| `npm start -- apply <latest\|runId> [--yes]` | Apply a verified delivery patch with drift detection. |
| `npm start -- quota` | Show 5-hour and weekly quota usage and reserves. |
| `npm start -- models [list\|enable\|disable\|add]` | Manage discovered and custom model families. |
| `npm start -- updates <check\|status\|apply\|verify\|smoke\|repair>` | Check versions and run assisted CLI updates/qualification. |
| `npm start -- queue <add\|list\|remove\|repair\|clear>` | Manage the overnight task queue (`.state/overnight/queue.json`). |
| `npm start -- overnight [--until HH:MM] [--max-hours N] [--max-items N]` | Run queued tasks sequentially overnight. |
| `npm start -- overnight <install\|uninstall\|status\|report>` | Manage Windows Task Scheduler (`/RL LIMITED /IT`, no admin) and view morning `summary.md`. |
| `npm start -- ue5 diagnose --project <dir>` | Diagnose a Windows UE5 C++ `.uproject`. |

---

## Model Catalog & Adding Providers

- **Model catalog:** `.state/catalog.json` groups models by family and supported reasoning efforts (`low`, `medium`, `high`, `xhigh`, `n/a`) and tracks maturity per full model ID.
- **Provider plugin API & `generic-cli`:** See [docs/providers.md](docs/providers.md) to write a TypeScript `ProviderPlugin` or add any MCP-capable headless CLI via JSON manifest. Two disabled community starter manifests are shipped under `providers/` (`gemini-cli.example.json` and `ollama-local.example.json`).

---

## Privacy Exclusions (`agentExclude`)

Configure per-project exclusion globs in `tollkeeper.config.json`:

```json
"agentExclude": {
  "C:/Projects/my-site": ["src/assets/private-*", "**/*portrait*.png"]
}
```

- Excluded image files (PNG, JPG, JPEG, WebP, AVIF, GIF) are replaced in the agent workspace copy with neutral gray stand-ins of identical dimensions and alpha channel.
- Non-image excluded files are omitted from the agent copy.
- The Host uses the real files during verification builds and rejects any patch touching an excluded path (`AGENT_EXCLUDED_PATH`).

---

## Security Model & Limits

- **Defense in depth:** Disposable workspace copies + Windows MXC AppContainer (Codex) or Host-only MCP tool surface (Claude / Antigravity / `generic-cli`) + Windows Job Objects + hash-chained grant ledger + Host verification + explicit `apply` with drift checks.
- **Limits:**
  - `host-only` providers do not have an OS-level AppContainer around the provider CLI process itself; safety relies on disabling native tools, routing mutations through Host MCP, and verifying the resulting diff before `apply`.
  - Do not run MXC sandbox tests from inside another sandboxed terminal (nested AppContainers fail with `0xc0000142`).
  - See [SECURITY.md](SECURITY.md) for vulnerability reporting and scope.

---

## Troubleshooting by Error Code

| Error Code | Meaning & Fix |
| --- | --- |
| `PREFLIGHT_PROVIDER_UNQUALIFIED` | Installed CLI version/SHA is not qualified in `.state/provider-versions.json`. Run `npm start -- updates verify <provider>`. |
| `PROVIDER_REQUALIFY_FAILED` | Automatic offline patch re-qualification failed for `claude` or `agy`. Check missing flags in output or run `npm start -- updates verify <provider>`. |
| `NEEDS_USER_REQUALIFY` | Qualification requires a normal user terminal (e.g. Codex MXC sandbox). Run the printed command in standard Windows PowerShell. |
| `PREFLIGHT_SANDBOX_UNVERIFIED` | Codex MXC conformance record is missing or stale. Run `node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts --profile all` in normal PowerShell. |
| `0xc0000142` (`STATUS_DLL_INIT_FAILED`) | Nested Windows AppContainer sandbox. Run MXC tests from a normal Windows PowerShell window. |
| `AGENT_EXCLUDED_PATH` | Agent attempted to touch an `agentExclude` path or stand-in. Delivery is rejected; narrow the goal. |
| `HOST_BUILD_TIMEOUT` | Host verification build exceeded `hostBuildTimeoutMs` (default 600,000 ms). Check `outputTail` in `report.json` or increase the timeout. |
| `APPLY_DRIFT` | Original repository changed since the workspace copy was taken. Review conflicting files and re-run. |
| `WAITING_QUOTA` | Eligible providers are at reserve or quota could not be read. Check `npm start -- quota` (overnight mode waits automatically). |
| `CEO_ESCALATION` | CEO determined the goal exceeds grant scope or needs a user decision. Read the question in `report.json`. |

---

## Related Projects

Several open-source and local tools explore multi-agent coding workflows:

- **Orkestra:** Multi-agent orchestration workspace focused on coordinating parallel coding agents across tasks.
- **CodeyBox:** Isolated container/sandbox environment for running coding agents safely against repositories.
- **Vibe Kanban:** Visual Kanban board for tracking and dispatching coding agent tasks across branches and worktrees.
- **Conductor:** Desktop workspace manager for running parallel Claude Code / Codex sessions on git worktrees.
- **Claude Squad:** Terminal manager (`tmux` + git worktrees) for supervising multiple Claude Code / agent sessions side by side.

**How Tollkeeper differs:** Tollkeeper is built specifically around **Windows-native MXC AppContainer sandboxing** (for Codex), **host-only MCP gatekeeping** for providers without an OS sandbox (Claude Code, Antigravity, and `generic-cli`), **private-asset image stand-ins** (`agentExclude`), **in-run SHA-256 provider re-qualification**, **patch-only delivery with drift checks**, and **cross-provider CEO / Worker / Reviewer role separation** with subscription quota reserves.

---

## FAQ

- **Does Tollkeeper use API keys or pay-per-token billing?** No. It invokes your locally authenticated subscription CLIs and explicitly blocks paid API fallbacks.
- **Will Tollkeeper kill my own open Claude/Codex terminal?** No. It binds only its own child processes to Windows Job Objects and verifies process ownership before cleanup.
- **Can I use it on macOS or Linux?** Currently Windows 11 x64 only (`os: ["win32"]`), because of Windows MXC AppContainer, Job Objects, Task Scheduler, and the WinForms tray launcher.

## Roadmap

- Additional qualified community `generic-cli` provider manifests.
- Additional UI locales contributed via `src/i18n/`.
- Signed Windows launcher releases.

---

## License & Attribution

Licensed under the **Apache License 2.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
Redistributions and derivative works **must retain both `LICENSE` and `NOTICE`** in accordance with Apache-2.0 §4.
