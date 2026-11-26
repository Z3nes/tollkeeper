// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractTemplateParams,
  formatDateTimeLocale,
  formatDurationLocale,
  formatNumber,
  formatPercentLocale,
  loadCatalog,
  parseLangFromArgv,
  resolveLocale,
  setActiveLocale,
  t,
} from '../src/i18n/index.ts';
import { runInit } from '../src/init.ts';
import { defaults, loadConfig, modelRegistry, saveConfigLanguage } from '../src/config.ts';
import { formatDoctorReport, runNativeDoctor } from '../src/native/doctor.ts';
import { startDashboardServer } from '../src/native/dashboard.ts';
import { PROJECT } from '../src/config.ts';
import { formatOvernightSummary } from '../src/native/overnight.ts';
import { windowLabelOf } from '../src/native/quota-policy.ts';
import { renderProgressEvent, sanitizeDryRunProgressEvent } from '../src/native/progress.ts';
import type { ProgressEvent } from '../src/native/progress.ts';
import { formatRunSummary, createStyle } from '../scripts/launcher.ts';

test('i18n catalogs have exact key and parameter parity between en and tr', () => {
  const en = loadCatalog('en');
  const tr = loadCatalog('tr');
  const enKeys = Object.keys(en).sort();
  const trKeys = Object.keys(tr).sort();

  assert.deepEqual(enKeys, trKeys, 'en.json and tr.json must have identical keys');
  assert.ok(enKeys.length > 50, 'catalog must contain user-facing messages');

  for (const key of enKeys) {
    assert.ok(typeof en[key] === 'string' && en[key].trim().length > 0, `empty en value for ${key}`);
    assert.ok(typeof tr[key] === 'string' && tr[key].trim().length > 0, `empty tr value for ${key}`);
    assert.deepEqual(
      extractTemplateParams(en[key]),
      extractTemplateParams(tr[key]),
      `placeholder mismatch for key "${key}"`,
    );
  }
});

test('resolveLocale obeys priority: CLI --lang > env > config > OS > en', () => {
  assert.equal(resolveLocale({ cliLang: 'tr', envLang: 'en', configLanguage: 'en', osLocale: 'en-US' }), 'tr');
  assert.equal(resolveLocale({ cliLang: null, envLang: 'tr', configLanguage: 'en', osLocale: 'en-US' }), 'tr');
  assert.equal(resolveLocale({ cliLang: null, envLang: '', configLanguage: 'tr', osLocale: 'en-US' }), 'tr');
  assert.equal(resolveLocale({ cliLang: null, envLang: '', configLanguage: 'auto', osLocale: 'tr-TR' }), 'tr');
  assert.equal(resolveLocale({ cliLang: null, envLang: '', configLanguage: 'auto', osLocale: 'de-DE' }), 'en');
  assert.equal(parseLangFromArgv(['run', '--lang', 'tr', '--live']), 'tr');
  assert.equal(parseLangFromArgv(['doctor', '--lang=en']), 'en');
  assert.equal(parseLangFromArgv(['doctor']), null);
});

test('t() interpolates ICU params and Intl.PluralRules, and Intl formatters work in en and tr', () => {
  assert.equal(t('doctor.summary.counts', { errors: 1, warnings: 2 }, 'en'), 'Summary: 1 error, 2 warnings.');
  assert.equal(t('doctor.summary.counts', { errors: 0, warnings: 1 }, 'en'), 'Summary: 0 errors, 1 warning.');
  assert.equal(t('doctor.summary.counts', { errors: 2, warnings: 3 }, 'tr'), 'Özet: 2 hata, 3 uyarı.');
  assert.ok(formatNumber(1234, 'en').includes('1'));
  assert.ok(formatPercentLocale(75, 'en').includes('75'));
  assert.ok(formatPercentLocale(75, 'tr').includes('75'));
  assert.ok(formatDurationLocale(95_000, 'en').includes('1m 35s'));
  assert.ok(formatDurationLocale(95_000, 'tr').includes('1 dk 35 sn'));
  assert.ok(formatDateTimeLocale('2026-11-26T10:30:00Z', 'en').length > 4);
  assert.ok(formatDateTimeLocale('2026-11-26T10:30:00Z', 'tr').length > 4);
});

test('doctor renders cleanly in both English and Turkish', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-doc-'));
  try {
    const enReport = await runNativeDoctor({
      projectRoot: tmp,
      locale: 'en',
      checkRuntime: () => ({ ok: true, nodeExecutable: 'node.exe', nodeVersion: 'v24.14.0', nodeModulesOk: true, errorCode: null, errorTr: null }),
      inspectUpdates: async () => ({
        checkedAt: new Date().toISOString(),
        providers: {
          codex: { provider: 'codex', executable: 'C:/Program Files/Codex/codex.exe', installedVersion: '0.169.0', installedSha256: 'a'.repeat(64), brokenInstall: false, unqualifiedInstalled: true, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: [], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
          claude: { provider: 'claude', executable: 'C:/Program Files/Claude/claude.exe', installedVersion: '2.1.0', installedSha256: 'b'.repeat(64), brokenInstall: false, unqualifiedInstalled: false, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: ['native-readonly'], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
          antigravity: { provider: 'antigravity', executable: 'C:/Program Files/Antigravity/agy.exe', installedVersion: '1.5.14', installedSha256: 'c'.repeat(64), brokenInstall: false, unqualifiedInstalled: false, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: ['native-readonly'], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
        },
      } as any),
      scheduleStatus: () => ({ installed: false, taskName: 'TollkeeperOvernight', command: { executable: 'schtasks.exe', args: [], display: 'schtasks.exe' }, fields: null, xml: null, summaryLines: [] }),
      lastOvernightLog: () => null,
      probeExecutable: () => ({ exists: true, ok: true, version: '1.0.0' }),
    });
    const enText = formatDoctorReport(enReport, 'en');
    assert.ok(enText.includes('Tollkeeper System Diagnostics (doctor)'));
    assert.ok(enText.includes('[OK  ]'));
    assert.ok(enText.includes('Summary:'));

    const trReport = await runNativeDoctor({
      projectRoot: tmp,
      locale: 'tr',
      checkRuntime: () => ({ ok: true, nodeExecutable: 'node.exe', nodeVersion: 'v24.14.0', nodeModulesOk: true, errorCode: null, errorTr: null }),
      inspectUpdates: async () => ({
        checkedAt: new Date().toISOString(),
        providers: {
          codex: { provider: 'codex', executable: 'C:/Program Files/Codex/codex.exe', installedVersion: '0.169.0', installedSha256: 'a'.repeat(64), brokenInstall: false, unqualifiedInstalled: true, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: [], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
          claude: { provider: 'claude', executable: 'C:/Program Files/Claude/claude.exe', installedVersion: '2.1.0', installedSha256: 'b'.repeat(64), brokenInstall: false, unqualifiedInstalled: false, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: ['native-readonly'], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
          antigravity: { provider: 'antigravity', executable: 'C:/Program Files/Antigravity/agy.exe', installedVersion: '1.5.14', installedSha256: 'c'.repeat(64), brokenInstall: false, unqualifiedInstalled: false, needsUserRequalify: false, awaitingLiveSmoke: false, qualifiedSurfaces: ['native-readonly'], updateAvailable: false, latestVersion: null, notice: null, rollbackCommand: null, userRequalifyCommand: null } as any,
        },
      } as any),
      scheduleStatus: () => ({ installed: false, taskName: 'TollkeeperOvernight', command: { executable: 'schtasks.exe', args: [], display: 'schtasks.exe' }, fields: null, xml: null, summaryLines: [] }),
      lastOvernightLog: () => null,
      probeExecutable: () => ({ exists: true, ok: true, version: '1.0.0' }),
    });
    const trText = formatDoctorReport(trReport, 'tr');
    assert.ok(trText.includes('Tollkeeper Sistem Tanısı (doctor)'));
    assert.ok(trText.includes('[TAMAM]'));
    assert.ok(trText.includes('Özet:'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tollkeeper init creates neutral tollkeeper.config.json with auto language and empty exclusions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-init-'));
  try {
    const res = runInit({
      projectRoot: tmp,
      whereLookup: (bin) => (bin === 'codex.exe' ? ['C:\\Tools\\codex.exe'] : []),
      existsSync: (p) => p === 'C:\\Tools\\codex.exe',
    });
    assert.equal(res.written, true);
    assert.equal(res.detected.codex.detected, true);
    assert.equal(res.detected.codex.path, 'C:/Tools/codex.exe');
    assert.equal(res.detected.claude.detected, false);

    const cfg = loadConfig(tmp);
    assert.equal(cfg.language, 'auto');
    assert.deepEqual(cfg.projects, []);
    assert.deepEqual(cfg.agentExclude, {});
    assert.equal(cfg.executables.codex, 'C:/Tools/codex.exe');

    // Second run without --force refuses
    assert.throws(() => runInit({ projectRoot: tmp }), { code: 'CONFIG_EXISTS' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no hard-coded Turkish characters [çğıöşüÇĞİÖŞÜ] exist anywhere under src/, scripts/, or tools/ outside src/i18n', () => {
  const trCharRe = /[çğıöşüÇĞİÖŞÜ]/;
  // Explicitly justified allow-list only:
  const allowLine = (relFile: string, line: string): boolean => {
    // 1. SPDX legal copyright header contains the author's surname ("Akçimen").
    if (line.includes('Copyright 2026 Zekeriye Enes')) return true;
    // 2. Native language endonym "Türkçe" in language picker UI / tray menu.
    if ((relFile === 'src/native/dashboard-ui/index.html' || relFile === 'tools/windows-app/TollkeeperLauncher.cs') && line.includes('Türkçe')) return true;
    // 3. Localized Windows OS error / schtasks.exe output parser regexes (Turkish Windows installs).
    if (relFile === 'src/native/cli-update.ts' && line.includes('erişim engellendi')) return true;
    if (relFile === 'src/native/overnight-scheduler.ts' && line.includes('Next Run Time')) return true;
    // 4. Dashboard SSE progress line parser matching localized TR progress strings alongside EN.
    if (relFile === 'src/native/dashboard-render.ts' && (line.includes('swMatch=') || line.includes('ceoMatch=') || line.includes('workerMatch=') || line.includes('Bağımlılıklar'))) return true;
    return false;
  };

  const violations: string[] = [];
  const walk = (dir: string) => {
    const fullDir = path.join(PROJECT, dir);
    if (!fs.existsSync(fullDir)) return;
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (rel === 'src/i18n') continue;
        walk(rel);
      } else if (/\.(ts|js|mjs|cs|ps1|py|html)$/.test(entry.name)) {
        const lines = fs.readFileSync(path.join(PROJECT, rel), 'utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (trCharRe.test(lines[i]) && !allowLine(rel, lines[i])) {
            violations.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 120)}`);
          }
        }
      }
    }
  };
  for (const rootDir of ['src', 'scripts', 'tools']) walk(rootDir);
  assert.deepEqual(violations, [], `Unexpected Turkish characters outside src/i18n:\n${violations.join('\n')}`);
});

test('dashboard /api/i18n and POST /api/settings/language switch language live without restart and persist to config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-dash-i18n-'));
  const srv = await startDashboardServer({ projectRoot: tmp });
  try {
    const cookieRes = await fetch(srv.url, { redirect: 'manual' });
    const setCookie = cookieRes.headers.get('set-cookie') ?? '';
    const cookie = setCookie.split(';')[0];
    const origin = `http://127.0.0.1:${srv.port}`;

    const initialRes = await fetch(`${origin}/api/i18n`, { headers: { Cookie: cookie } });
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json() as { ok: boolean; locale: string; catalog: Record<string, string> };
    assert.equal(initial.ok, true);
    assert.ok(initial.catalog['dashboard.title']);

    const switchTr = await fetch(`${origin}/api/settings/language`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'tr' }),
    });
    assert.equal(switchTr.status, 200);
    const trBody = await switchTr.json() as { ok: boolean; locale: string; setting: string; catalog: Record<string, string> };
    assert.equal(trBody.ok, true);
    assert.equal(trBody.locale, 'tr');
    assert.equal(trBody.setting, 'tr');
    assert.equal(trBody.catalog['dashboard.tab.settings'], 'Ayarlar');

    const savedCfg = JSON.parse(fs.readFileSync(path.join(tmp, 'tollkeeper.config.json'), 'utf8')) as { language: string };
    assert.equal(savedCfg.language, 'tr');

    const switchEn = await fetch(`${origin}/api/settings/language`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'en' }),
    });
    const enBody = await switchEn.json() as { ok: boolean; locale: string; catalog: Record<string, string> };
    assert.equal(enBody.ok, true);
    assert.equal(enBody.locale, 'en');
    assert.equal(enBody.catalog['dashboard.tab.settings'], 'Settings');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('no stray ASCII-only Turkish UI tokens (etkilenmedi, modelsiz) exist in string or template literals under scripts/ and src/native/', () => {
  const forbidden = /['"`][^'"`]*\b(etkilenmedi|modelsiz)\b[^'"`]*['"`]/;
  const hits: string[] = [];
  for (const dir of ['scripts', 'src/native']) {
    for (const entry of fs.readdirSync(path.join(PROJECT, dir), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const rel = dir + '/' + entry.name;
      const lines = fs.readFileSync(path.join(PROJECT, rel), 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (forbidden.test(line)) hits.push(rel + ':' + (i + 1) + ': ' + line.trim());
      });
    }
  }
  assert.deepEqual(hits, []);
});

test('saveConfigLanguage creates tollkeeper.config.json on a fresh clone and preserves existing keys on update', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-lang-persist-'));
  const cfgPath = path.join(tmp, 'tollkeeper.config.json');
  try {
    // 1. Fresh clone: tollkeeper.config.json does not exist yet
    assert.equal(fs.existsSync(cfgPath), false);
    saveConfigLanguage(tmp, 'tr');
    assert.equal(fs.existsSync(cfgPath), true);

    const created = loadConfig(tmp);
    assert.equal(created.language, 'tr');
    assert.equal(created.schemaVersion, 1);

    // 2. Existing config with custom keys must never be overwritten except language
    const existingRaw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    existingRaw.projects = ['C:/Work/SampleApp'];
    existingRaw.hostBuildTimeoutMs = 45000;
    (existingRaw.executables as Record<string, string>).codex = 'C:/Custom/codex.exe';
    fs.writeFileSync(cfgPath, JSON.stringify(existingRaw, null, 2) + '\n', 'utf8');

    saveConfigLanguage(tmp, 'en');
    const updated = loadConfig(tmp);
    assert.equal(updated.language, 'en');
    assert.deepEqual(updated.projects, ['C:/Work/SampleApp']);
    assert.equal(updated.hostBuildTimeoutMs, 45000);
    assert.equal(updated.executables.codex, 'C:/Custom/codex.exe');

    // 3. Invalid language is rejected without mutating the file
    assert.throws(() => saveConfigLanguage(tmp, 'fr' as any), { code: 'CONFIG_INVALID' });
    assert.equal(loadConfig(tmp).language, 'en');

    // 4. Tray-style token auth POST /api/settings/language works on a fresh clone without config
    const trayTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-tray-lang-'));
    const srv = await startDashboardServer({ projectRoot: trayTmp });
    try {
      const origin = `http://127.0.0.1:${srv.port}`;
      assert.equal(fs.existsSync(path.join(trayTmp, 'tollkeeper.config.json')), false);
      const res = await fetch(`${origin}/api/settings/language`, {
        method: 'POST',
        headers: {
          'X-Dashboard-Token': srv.token,
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ language: 'tr' }),
      });
      assert.equal(res.status, 200);
      const body = await res.json() as { ok: boolean; locale: string; setting: string };
      assert.equal(body.ok, true);
      assert.equal(body.locale, 'tr');
      assert.equal(body.setting, 'tr');
      assert.equal(loadConfig(trayTmp).language, 'tr');
    } finally {
      await srv.close();
      fs.rmSync(trayTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('English-mode progress events, summaries, overnight reports, and child-job locale propagation contain no Turkish characters or words', () => {
  const prevLocale = resolveLocale();
  setActiveLocale('en');
  try {
    const trChars = /[çğıöşüÇĞİÖŞÜ]/;
    const trWords = /\b(Başlangıç|doğrulaması|başarısız|aktarılıyor|Kuyrukta|Kota|Onayla|saatlik|Uygulama|Durum|Hedef|Proje|Toplam|Toplamlar|Hata|Hatalar|Oturumlar|Zaman|Yama|devam|gece|prova|bekleyen|bekleme|yok)\b|(?:\b\d+\s+(?:sn|dk|sa)\b)/;
    const assertCleanEnglish = (label: string, text: string) => {
      assert.equal(trChars.test(text), false, `${label} leaked Turkish characters: ${text}`);
      assert.equal(trWords.test(text), false, `${label} leaked Turkish words: ${text}`);
    };

    // 1. All structured progress events in English
    const events: ProgressEvent[] = [
      { kind: 'ceo-plan', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
      { kind: 'worker', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low', task: 'fix-duration' },
      { kind: 'reviewer', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
      { kind: 'ceo-decide', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
      { kind: 'host-verify', detail: 'baseline' },
      { kind: 'host-verify' },
      { kind: 'deps' },
      { kind: 'deps', detail: 'retry' },
      { kind: 'provider-switch', role: 'reviewer', from: 'claude', to: 'codex', reason: 'QUOTA_RESERVE_PROTECTED' },
    ];
    for (const ev of events) {
      assertCleanEnglish(`progress event ${ev.kind}`, renderProgressEvent(ev, 'en'));
    }

    // 2. Child job launcher must propagate active locale via ENV_LANG so child progress notes stay in English
    const nativeRunSrc = fs.readFileSync(path.join(PROJECT, 'scripts', 'native-run.ts'), 'utf8');
    assert.match(
      nativeRunSrc,
      /\[ENV_LANG\]\s*:\s*getActiveLocale\(\)/,
      'scripts/native-run.ts must propagate active locale via ENV_LANG to job-child processes',
    );
    assert.equal(
      nativeRunSrc.includes("'Uygulama iptal edildi.'"),
      false,
      'scripts/native-run.ts must not contain hardcoded Turkish apply cancellation string',
    );

    // 3. Quota window labels in English
    assertCleanEnglish('quota primary window', windowLabelOf('primary', 300));
    assertCleanEnglish('quota secondary window', windowLabelOf('secondary', 10080));

    // 4. Overnight summary.md in English
    const summaryMd = formatOvernightSummary({
      date: '2026-11-26',
      startedAt: '2026-11-26T01:00:00.000Z',
      finishedAt: '2026-11-26T01:05:30.000Z',
      stopReason: 'QUEUE_EMPTY',
      reserves: { codex: 25, claude: 25 },
      keepAwakeActive: true,
      simulatedQuota: null,
      simulateFrom: null,
      simulateUntil: null,
      sessionItemIds: new Set(['q1']),
      items: [{
        id: 'q1',
        createdAt: '2026-11-26T00:55:00.000Z',
        updatedAt: '2026-11-26T01:05:30.000Z',
        status: 'completed',
        priority: 0,
        options: { project: 'test\\fixtures\\native-target', goal: 'Fix duration bug', protect: [], live: true },
        runId: '2026-11-26T01-00-00-000Z-abc123',
        lastOutcome: 'completed',
        lastCode: 'GRANT_COMPLETED',
        durationMs: 42_000,
        waits: [],
        restarts: [],
        sessions: [{ role: 'ceo', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }],
      } as any],
    });
    assertCleanEnglish('overnight summary.md', summaryMd);

    // 5. TUI launcher run summary in English
    const launcherSummary = formatRunSummary({
      runId: '2026-11-26T01-00-00-000Z-abc123',
      runDir: 'runs/native/2026-11-26T01-00-00-000Z-abc123',
      timestamp: '2026-11-26T01:00:00.000Z',
      projectLabel: 'native-target',
      goalPreview: 'Fix duration bug',
      outcome: 'completed',
      mode: 'scripted',
      durationMs: 42_000,
      hasPatch: true,
      applied: false,
      report: {
        outcome: 'completed',
        code: 'GRANT_COMPLETED',
        mode: 'scripted',
        passed: true,
        durationMs: 42_000,
        projectPath: 'test\\fixtures\\native-target',
        goal: 'Fix duration bug',
        sessions: [{ role: 'ceo', model: 'gpt-6.1-sol', effort: 'low' }],
        hostVerification: { passed: true, commands: [{ id: 'test', passed: true, exitCode: 0, failure: null }] },
        baseline: null,
        dependency: null,
        reviewerVerdict: 'approve',
        filesChanged: [{ path: 'src/duration.mjs', kind: 'modify' }],
        diffPath: 'runs/native/2026-11-26T01-00-00-000Z-abc123/delivery.patch',
        quota: { before: null, after: null },
        quotas: { codex: { before: null, after: null }, claude: { before: null, after: null } },
        quotaMode: null,
        resumeAfter: null,
        failures: [],
        quotaRefusals: [],
      },
    }, createStyle(false));
    assertCleanEnglish('launcher formatRunSummary', launcherSummary);

    // 6. Dashboard UI JS must not contain hardcoded Turkish UI phrases
    const appJs = fs.readFileSync(path.join(PROJECT, 'src', 'native', 'dashboard-ui', 'app.js'), 'utf8');
    for (const forbidden of ['Kuyrukta kalan:', 'Kota bekleyen:', "confirmLabel = 'Onayla'", "'Onayla ve uygula'", 'Veri yok.', 'uygun yok', 'Rapor yok.', 'yama yok', 'Son kontrol:', 'Kota bildirimleri:']) {
      assert.equal(appJs.includes(forbidden), false, `dashboard app.js leaked hardcoded Turkish string: ${forbidden}`);
    }
  } finally {
    setActiveLocale(prevLocale);
  }
});

test('dry run progress events and summaries never leak real configured provider or model IDs', () => {
  const realModels = new Set<string>([
    ...Object.values(defaults.models),
    ...Object.values(modelRegistry).flat(),
  ]);
  const rawEvents: ProgressEvent[] = [
    { kind: 'ceo-plan', provider: 'codex', model: defaults.models.codex, effort: 'medium' },
    { kind: 'worker', provider: 'claude', model: defaults.models.claude, effort: 'high', task: 'fix-duration' },
    { kind: 'reviewer', provider: 'antigravity-gemini', model: defaults.models['antigravity-gemini'], effort: 'low' },
    { kind: 'ceo-decide', provider: 'codex', model: defaults.models.codex, effort: 'medium' },
  ];
  for (const locale of ['en', 'tr'] as const) {
    setActiveLocale(locale);
    for (const ev of rawEvents) {
      const sanitized = sanitizeDryRunProgressEvent(ev);
      assert.equal(sanitized.provider, 'scripted');
      assert.equal(sanitized.model, 'demo');
      assert.equal(sanitized.effort, 'n/a');
      const rendered = renderProgressEvent(sanitized, locale);
      for (const m of realModels) {
        assert.equal(rendered.includes(m), false, `dry-run progress event (${locale}) leaked real model "${m}": ${rendered}`);
      }
      assert.match(rendered, locale === 'en' ? /scripted\/demo\/n\/a/ : /prova\/demo\/yok/);
    }

    const drySummary = formatRunSummary({
      runId: '2026-11-26T01-00-00-000Z-dry001',
      runDir: 'runs/native/2026-11-26T01-00-00-000Z-dry001',
      timestamp: '2026-11-26T01:00:00.000Z',
      projectLabel: 'native-target',
      goalPreview: 'Fix the bug that makes the duration tests fail.',
      outcome: 'completed',
      mode: 'scripted',
      durationMs: 12_000,
      hasPatch: true,
      applied: false,
      report: {
        outcome: 'completed',
        code: 'GRANT_COMPLETED',
        mode: 'scripted',
        passed: true,
        durationMs: 12_000,
        projectPath: 'test\\fixtures\\native-target',
        goal: 'Fix the bug that makes the duration tests fail.',
        sessions: [
          { role: 'ceo', model: defaults.models.codex, effort: 'low' },
          { role: 'worker', model: defaults.models.claude, effort: 'medium' },
          { role: 'reviewer', model: defaults.models['antigravity-gemini'], effort: 'low' },
        ],
        hostVerification: { passed: true, commands: [{ id: 'test', passed: true, exitCode: 0, failure: null }] },
        baseline: null,
        dependency: null,
        reviewerVerdict: 'approve',
        filesChanged: [{ path: 'src/duration.mjs', kind: 'modify' }],
        diffPath: 'runs/native/2026-11-26T01-00-00-000Z-dry001/delivery.patch',
        quota: { before: null, after: null },
        quotas: { codex: { before: null, after: null }, claude: { before: null, after: null } },
        quotaMode: null,
        resumeAfter: null,
        failures: [],
        quotaRefusals: [],
      },
    }, createStyle(false));
    for (const m of realModels) {
      assert.equal(drySummary.includes(m), false, `dry-run summary (${locale}) leaked real model "${m}": ${drySummary}`);
    }
    assert.match(drySummary, locale === 'en' ? /ceo\/scripted\/demo\/n\/a/ : /ceo\/prova\/demo\/yok/);
  }
  setActiveLocale('en');
});
