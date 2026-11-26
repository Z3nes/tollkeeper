// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import {parseNativeRunArgs} from '../src/native/run-project.ts';
import {
  buildApplyCommand,
  buildQuotaCommand,
  buildRunCommand,
  colorizePatch,
  createStyle,
  detectColorSupport,
  extractTimestampFromRunId,
  findLatestLiveQuota,
  formatCompactQuotaTable,
  formatRunSummary,
  listRecentRuns,
  loadRecentProjects,
  normalizeGoalLines,
  parseReport,
  quoteForPowerShell,
  renderQuotaStatus,
  saveRecentProject,
  truncateGoal,
  validateProjectPath,
} from '../scripts/launcher.ts';

test('quoteForPowerShell handles plain tokens, quotes, and parentheses safely', () => {
  assert.equal(quoteForPowerShell('C:\\Work\\app'), 'C:\\Work\\app');
  assert.equal(quoteForPowerShell(''), "''");
  assert.equal(
    quoteForPowerShell('Fix "foo" (bar) and it\'s ok'),
    "'Fix \"foo\" (bar) and it''s ok'",
  );
  assert.equal(
    quoteForPowerShell('C:\\Projects\\My App (v2)'),
    "'C:\\Projects\\My App (v2)'",
  );
});

test('buildRunCommand builds valid args and quoted display for all modes', () => {
  const goal = 'Add hours (e.g. "3725 s" -> 1 h) and don\'t break formatDuration()';
  const project = 'C:\\Projects\\My Projects\\demo (1)';

  const scripted = buildRunCommand({project, goal, mode: 'scripted'});
  assert.deepEqual(scripted.cliArgs, ['run', '--project', project, '--goal', goal]);
  assert.equal(
    scripted.display,
    "npm start -- run --project 'C:\\Projects\\My Projects\\demo (1)' --goal 'Add hours (e.g. \"3725 s\" -> 1 h) and don''t break formatDuration()'",
  );
  const parsedScripted = parseNativeRunArgs(scripted.cliArgs);
  assert.equal(parsedScripted.kind, 'run');
  if (parsedScripted.kind === 'run') {
    assert.equal(parsedScripted.project, project);
    assert.equal(parsedScripted.goal, goal);
    assert.equal(parsedScripted.live, false);
    assert.equal(parsedScripted.baselineOnly, undefined);
  }

  const live = buildRunCommand({project, goal, mode: 'live'});
  assert.deepEqual(live.cliArgs, ['run', '--project', project, '--goal', goal, '--live']);
  assert.ok(live.display.endsWith(' --live'));
  const parsedLive = parseNativeRunArgs(live.cliArgs);
  assert.equal(parsedLive.kind, 'run');
  if (parsedLive.kind === 'run') {
    assert.equal(parsedLive.live, true);
    assert.equal(parsedLive.goal, goal);
  }

  const baseline = buildRunCommand({project, goal: '', mode: 'baseline-only'});
  assert.deepEqual(baseline.cliArgs, ['run', '--project', project, '--baseline-only']);
  assert.equal(
    baseline.display,
    "npm start -- run --project 'C:\\Projects\\My Projects\\demo (1)' --baseline-only",
  );
  const parsedBaseline = parseNativeRunArgs(baseline.cliArgs);
  assert.equal(parsedBaseline.kind, 'run');
  if (parsedBaseline.kind === 'run') {
    assert.equal(parsedBaseline.baselineOnly, true);
    assert.equal(parsedBaseline.live, false);
  }

  const apply = buildApplyCommand('2026-11-21T16-48-53-129Z-h4vKoz');
  assert.deepEqual(apply.cliArgs, ['apply', '2026-11-21T16-48-53-129Z-h4vKoz']);
  assert.equal(apply.display, 'npm start -- apply 2026-11-21T16-48-53-129Z-h4vKoz');
});

test('normalizeGoalLines trims outer blank lines and preserves internal lines', () => {
  assert.equal(normalizeGoalLines(['', '  Birinci satır\r', 'İkinci satır', '']), 'Birinci satır\nİkinci satır');
  assert.equal(normalizeGoalLines(['', '   ']), '');
});

test('parseReport and formatRunSummary handle complete and partial reports', () => {
  const sample = {
    outcome: 'completed',
    code: 'GRANT_COMPLETED',
    mode: 'live',
    passed: true,
    durationMs: 125_000,
    projectPath: 'C:\\Projects\\my-site',
    goal: 'Başlık metnini güncelle ve derlemeyi doğrula.',
    sessions: [
      {role: 'ceo', model: 'gpt-6.1-sol', effort: 'low'},
      {role: 'worker', model: 'gpt-6.1-sol', effort: 'low'},
      {role: 'reviewer', model: 'gpt-6.1-sol', effort: 'low'},
    ],
    hostVerification: {passed: true, commands: [{id: 'build', passed: true, exitCode: 0, failure: null}]},
    reviewerVerdict: 'approve',
    filesChanged: [{path: 'src/index.astro', kind: 'modify'}],
    diffPath: 'runs/native/2026-11-21T16-48-53-129Z-h4vKoz/delivery.patch',
    quota: {
      before: {
        provider: 'codex',
        capturedAt: '2026-11-21T16:48:57.000Z',
        updatedAt: '2026-11-21T16:48:56.000Z',
        source: 'oauth',
        status: 'ok',
        windows: [{id: 'primary', usedPercent: 45, resetsAt: '2026-11-21T19:26:24Z', windowMinutes: 300, informational: false}],
      },
      after: {
        provider: 'codex',
        capturedAt: '2026-11-21T16:52:04.000Z',
        updatedAt: '2026-11-21T16:52:03.000Z',
        source: 'oauth',
        status: 'ok',
        windows: [{id: 'primary', usedPercent: 48, resetsAt: '2026-11-21T19:26:24Z', windowMinutes: 300, informational: false}],
      },
    },
    failures: [],
    quotaRefusals: [],
  };

  const parsed = parseReport(sample);
  assert.ok(parsed);
  assert.equal(parsed.outcome, 'completed');
  assert.equal(parsed.sessions.length, 3);
  assert.equal(parsed.filesChanged[0].path, 'src/index.astro');
  assert.equal(parsed.quota.before?.windows[0].usedPercent, 45);
  assert.equal(parsed.quota.after?.windows[0].usedPercent, 48);

  const summary = formatRunSummary(
    {
      runId: '2026-11-21T16-48-53-129Z-h4vKoz',
      runDir: 'C:\\Projects\\tollkeeper\\runs\\native\\2026-11-21T16-48-53-129Z-h4vKoz',
      timestamp: extractTimestampFromRunId('2026-11-21T16-48-53-129Z-h4vKoz'),
      projectLabel: 'my-site',
      goalPreview: truncateGoal(parsed.goal, 60),
      outcome: parsed.outcome,
      mode: parsed.mode,
      durationMs: parsed.durationMs,
      hasPatch: true,
      applied: false,
      report: parsed,
    },
    createStyle(false),
  );
  assert.match(summary, /ceo\/gpt-6\.1-sol\/low → worker\/gpt-6\.1-sol\/low → reviewer\/gpt-6\.1-sol\/low/);
  assert.match(summary, /Reviewer\s+: approve/);
  assert.match(summary, /\[modify\] src\/index\.astro/);
  assert.match(summary, /%45/);
  assert.match(summary, /%48/);
  assert.match(summary, /delivery\.patch/);

  assert.equal(parseReport(null), null);
  assert.equal(parseReport('bad'), null);
});

test('listRecentRuns sorts newest first, respects limit, skips invalid entries, and findLatestLiveQuota finds latest live quota', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-runs-'));
  try {
    fs.writeFileSync(path.join(tmp, 'consumption.jsonl'), '{}\n');

    const makeRun = (name: string, report: unknown | null, extras?: {patch?: boolean; applied?: boolean}) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      if (report !== null) {
        fs.writeFileSync(path.join(dir, 'report.json'), typeof report === 'string' ? report : JSON.stringify(report));
      }
      if (extras?.patch) fs.writeFileSync(path.join(dir, 'delivery.patch'), '--- a/x\n+++ b/x\n+ok\n');
      if (extras?.applied) fs.writeFileSync(path.join(dir, 'applied.json'), '{}');
    };

    makeRun('2026-11-21T10-00-00-000Z-older1', {
      outcome: 'completed',
      mode: 'live',
      durationMs: 90_000,
      projectPath: 'D:\\proj\\alpha',
      goal: 'A'.repeat(80),
      quota: {
        before: {provider: 'codex', status: 'ok', windows: [{id: 'primary', usedPercent: 30, resetsAt: null, windowMinutes: 300, informational: false}]},
        after: {provider: 'codex', status: 'ok', windows: [{id: 'primary', usedPercent: 35, resetsAt: null, windowMinutes: 300, informational: false}]},
      },
    }, {patch: true, applied: true});

    makeRun('2026-11-21T11-00-00-000Z-noquot', {
      outcome: 'failed',
      mode: 'live',
      durationMs: 12_000,
      projectPath: 'D:\\proj\\beta',
      goal: 'Failed before quota',
      quota: {before: null, after: null},
    });

    makeRun('2026-11-21T12-00-00-000Z-script', {
      outcome: 'escalated',
      mode: 'scripted',
      durationMs: 5_000,
      projectPath: 'D:\\proj\\gamma',
      goal: 'Scripted check',
    });

    makeRun('2026-11-21T13-00-00-000Z-broken', '{not valid json');
    makeRun('2026-11-21T14-00-00-000Z-empty0', null);

    const listed = listRecentRuns(tmp, 2);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].runId, '2026-11-21T12-00-00-000Z-script');
    assert.equal(listed[1].runId, '2026-11-21T11-00-00-000Z-noquot');

    const all = listRecentRuns(tmp, 15);
    assert.equal(all.length, 3);
    assert.equal(all[2].goalPreview.length, 60);
    assert.ok(all[2].goalPreview.endsWith('…'));
    assert.equal(all[2].hasPatch, true);
    assert.equal(all[2].applied, true);

    const latestQuota = findLatestLiveQuota(tmp);
    assert.ok(latestQuota);
    assert.equal(latestQuota.runId, '2026-11-21T10-00-00-000Z-older1');
    assert.equal(latestQuota.after?.windows[0].usedPercent, 35);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('validateProjectPath and recent projects store validate and persist safely', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-proj-'));
  try {
    const orch = path.join(tmp, 'orch');
    const runs = path.join(orch, 'runs', 'native');
    const target = path.join(tmp, 'my-app');
    const file = path.join(tmp, 'not-a-dir.txt');
    fs.mkdirSync(runs, {recursive: true});
    fs.mkdirSync(target);
    fs.writeFileSync(file, 'hi');

    assert.equal(validateProjectPath(orch, orch, runs).ok, false);
    assert.equal(validateProjectPath(runs, orch, runs).ok, false);
    assert.equal(validateProjectPath(file, orch, runs).ok, false);
    assert.equal(validateProjectPath(path.join(tmp, 'missing'), orch, runs).ok, false);

    const ok = validateProjectPath(`"${target}"`, orch, runs);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(path.basename(ok.path), 'my-app');

    const store = path.join(tmp, '.cache', 'launcher', 'projects.json');
    assert.deepEqual(loadRecentProjects(store), []);
    saveRecentProject('D:\\a', store);
    saveRecentProject('D:\\b', store);
    saveRecentProject('D:\\a', store);
    assert.deepEqual(loadRecentProjects(store), ['D:\\a', 'D:\\b']);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('colorizePatch and detectColorSupport degrade cleanly without color', () => {
  const patch = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n ctx';
  assert.equal(colorizePatch(patch, createStyle(false)), patch);
  const colored = colorizePatch(patch, createStyle(true));
  assert.ok(colored.includes('\x1b[32m+new\x1b[0m'));
  assert.ok(colored.includes('\x1b[31m-old\x1b[0m'));
  assert.ok(colored.includes('\x1b[36m@@ -1 +1 @@\x1b[0m'));

  const fakeStream = {isTTY: true, hasColors: () => true} as unknown as NodeJS.WriteStream;
  assert.equal(detectColorSupport(fakeStream, {NO_COLOR: '1'}), false);
  assert.equal(detectColorSupport(fakeStream, {TERM: 'dumb'}), false);
  assert.equal(detectColorSupport({isTTY: false} as NodeJS.WriteStream, {}), false);
  assert.equal(detectColorSupport({isTTY: false} as NodeJS.WriteStream, {FORCE_COLOR: '1'}), true);
});

test('launcher quota menu uses live quota command, falls back to last report, and renders compact two-provider table', () => {
  const qCmd = buildQuotaCommand();
  assert.deepEqual(qCmd.cliArgs, ['quota']);
  assert.equal(qCmd.display, 'npm start -- quota');

  const style = createStyle(false);
  const liveOut = renderQuotaStatus(style, {
    runLive: () => ({ok: true, output: 'Kota durumu (canlı CodexBar okuması)\nCodex 5 saatlik %10'}),
  });
  assert.match(liveOut, /canlı CodexBar okuması/);
  assert.doesNotMatch(liveOut, /son canlı rapordan/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-quota-fb-'));
  try {
    const dir = path.join(tmp, '2026-11-22T00-10-00-000Z-abc123');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
      outcome: 'completed',
      mode: 'live',
      quotas: {
        codex: {
          before: {provider: 'codex', status: 'ok', windows: [
            {id: 'primary', usedPercent: 18, resetsAt: null, windowMinutes: 300, informational: false},
            {id: 'secondary', usedPercent: 40, resetsAt: null, windowMinutes: 10080, informational: false},
          ]},
          after: {provider: 'codex', status: 'ok', windows: [
            {id: 'primary', usedPercent: 20, resetsAt: null, windowMinutes: 300, informational: false},
            {id: 'secondary', usedPercent: 41, resetsAt: null, windowMinutes: 10080, informational: false},
          ]},
        },
        claude: {
          before: {provider: 'claude', status: 'ok', windows: [
            {id: 'primary', usedPercent: 12, resetsAt: null, windowMinutes: 300, informational: false},
            {id: 'secondary', usedPercent: 30, resetsAt: null, windowMinutes: 10080, informational: false},
          ]},
          after: {provider: 'claude', status: 'ok', windows: [
            {id: 'primary', usedPercent: 15, resetsAt: null, windowMinutes: 300, informational: false},
            {id: 'secondary', usedPercent: 31, resetsAt: null, windowMinutes: 10080, informational: false},
          ]},
        },
      },
    }));

    const fallbackOut = renderQuotaStatus(style, {
      runLive: () => ({ok: false, output: ''}),
      runsRoot: tmp,
    });
    assert.match(fallbackOut, /Canlı CodexBar okuması başarısız/);
    assert.match(fallbackOut, /Sağlayıcı/);
    assert.match(fallbackOut, /Codex\s+\|\s+%18 → %20\s+\|\s+%40 → %41/);
    assert.match(fallbackOut, /Claude\s+\|\s+%12 → %15\s+\|\s+%30 → %31/);
    assert.doesNotMatch(fallbackOut, /Önce → Sonra:/);

    const table = formatCompactQuotaTable(findLatestLiveQuota(tmp)!.quotas);
    assert.equal(table.length, 4);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
