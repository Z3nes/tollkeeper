# Engine Map

Tollkeeper's production engine is the Windows-native N-series engine under [`src/native/`](../src/native/).

## Core Native Modules (`src/native/`)

| Area | Modules |
| --- | --- |
| Core execution, grants, and CEO loop | `ceo.ts`, `ceo-prompt.ts`, `ceo-decision.ts`, `grant.ts`, `grant-loop.ts`, `grant-runner.ts`, `grant-verify.ts`, `finisher.ts`, `live-ticket.ts`, `pipeline.ts`, `review.ts`, `review-pipeline.ts`, `run-project.ts`, `run-outcome.ts`, `report.ts`, `apply.ts` |
| Session adapters and process ownership | `session.ts`, `codex-exec.ts`, `claude-session.ts`, `antigravity-session.ts`, `scripted-provider.ts`, `exec-events.ts`, `host-run.ts`, `host-run-mcp.ts`, `process.ts`, `process-watch.ts`, `windows-job.ts`, `watcher-temp.ts`, `toolchain.ts` |
| Workspace, sandbox, privacy, and verification | `workspace.ts`, `manifest.ts`, `changes.ts`, `path-policy.ts`, `agent-exclude.ts`, `image-stand-in.ts`, `project-preparation.ts`, `project-output.ts`, `build-output-encoding.ts`, `verification.ts`, `sandbox-profile.ts`, `sandbox-conformance.ts`, `exec-rehearsal.ts`, `preflight.ts`, `progress.ts` |
| Quota, model catalog, updates, and overnight | `consumption.ts`, `quota-policy.ts`, `model-catalog.ts`, `updates.ts`, `cli-update.ts`, `overnight.ts`, `overnight-queue.ts`, `overnight-scheduler.ts`, `keep-awake.ts` |
| UE5 C++ profile | `ue5.ts`, `ue5-mxc.ts`, `ue5-host-build.ts`, `ue5-host-policy.ts`, `ue5-diagnose.ts` |
| Local web dashboard, Windows launcher, diagnostics | `dashboard.ts`, `dashboard-render.ts`, `dashboard-ui/` (`index.html`, `app.js`), `windows-app.ts`, `doctor.ts` |
| Coexistence and evidence contract | `coexistence-broker.ts`, `coexistence-config.ts`, `coexistence-evidence.ts`, `coexistence-host.ts`, `coexistence-policy.ts`, `coexistence-recovery.ts`, `coexistence-state.ts`, `native-evidence-contract.ts`, `n5-live-acceptance.ts` |

## Shared Core Modules (`src/`)

- `brand.ts`, `config.ts`, `init.ts`, `types.ts`, `security.ts`, `process.ts`, `store.ts`, `routing.ts`, `quota.ts`
- `i18n/index.ts`, `i18n/en.json`, `i18n/tr.json`
- `providers/plugin.ts`, `providers/builtin-plugins.ts`, `providers/generic-cli.ts`, `providers/versions.ts`, `providers/qualification.ts`, `providers/registry.ts`, `providers/release-sources.ts`

## Entry Scripts (`scripts/` & `tools/`)

- `scripts/native-run.ts` (`npm start` / `tollkeeper`)
- `scripts/dashboard.ts` (`npm run dashboard`)
- `scripts/launcher.ts` (`npm run ui`)
- `scripts/native-doctor.ts` (`npm run doctor`)
- `scripts/build-windows-app.ts` (`npm run app:build`) & `scripts/shortcut-windows-app.ts` (`npm run app:shortcut`)
- `tools/windows-app/TollkeeperLauncher.cs` (Windows system-tray launcher)
- `scripts/native-sandbox-conformance.ts` (MXC sandbox conformance suite)
