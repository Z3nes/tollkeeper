// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../src/i18n/index.ts';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  addQueueItem,
  clearQueue,
  formatQueueList,
  listQueueItems,
  removeQueueItem,
} from '../src/native/overnight-queue.ts';
import {listOvernightReports, readOvernightReport} from '../src/native/overnight.ts';
import {splitModelEffortForDisplay} from '../src/native/model-catalog.ts';
import {formatPercent} from '../src/native/quota-policy.ts';

export const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NATIVE_RUNS_DIR = path.join(PROJECT, 'runs', 'native');
export const NATIVE_RUN_SCRIPT = path.join(PROJECT, 'scripts', 'native-run.ts');
export const PROJECTS_STORE = path.join(PROJECT, '.cache', 'launcher', 'projects.json');

export type RunMode = 'scripted' | 'baseline-only' | 'live';

export interface QuotaWindow {
  id: string;
  usedPercent: number | null;
  resetsAt: string | null;
  windowMinutes: number | null;
  informational: boolean;
}

export interface QuotaSnapshot {
  provider: string;
  capturedAt: string | null;
  updatedAt: string | null;
  source: string | null;
  status: string;
  windows: QuotaWindow[];
}

export interface SessionInfo {
  role: string;
  model: string;
  effort: string;
}

export interface VerificationCommand {
  id: string;
  passed: boolean;
  exitCode: number | null;
  failure: string | null;
}

export interface ChangedFileInfo {
  path: string;
  kind: string;
}

export interface ParsedReport {
  outcome: string;
  code: string | null;
  mode: string;
  passed: boolean;
  durationMs: number | null;
  projectPath: string | null;
  goal: string | null;
  sessions: SessionInfo[];
  hostVerification: {passed: boolean; commands: VerificationCommand[]};
  baseline: {passed: boolean; commands: VerificationCommand[]} | null;
  dependency: {manager: string; ok: boolean; durationMs: number | null} | null;
  reviewerVerdict: string | null;
  filesChanged: ChangedFileInfo[];
  diffPath: string | null;
  quota: {before: QuotaSnapshot | null; after: QuotaSnapshot | null};
  quotas: {
    codex: {before: QuotaSnapshot | null; after: QuotaSnapshot | null};
    claude: {before: QuotaSnapshot | null; after: QuotaSnapshot | null};
    'antigravity-claude'?: {before: QuotaSnapshot | null; after: QuotaSnapshot | null};
    'antigravity-gemini'?: {before: QuotaSnapshot | null; after: QuotaSnapshot | null};
  };
  quotaMode: string | null;
  resumeAfter: string | null;
  failures: string[];
  quotaRefusals: string[];
}

export interface RunEntry {
  runId: string;
  runDir: string;
  timestamp: string | null;
  projectLabel: string;
  goalPreview: string;
  outcome: string;
  mode: string;
  durationMs: number | null;
  hasPatch: boolean;
  applied: boolean;
  report: ParsedReport;
}

export interface BuiltCommand {
  executable: string;
  execArgs: string[];
  cliArgs: string[];
  display: string;
}

export interface Style {
  enabled: boolean;
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
}

export function detectColorSupport(stream: NodeJS.WriteStream = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0') return true;
  if (!stream.isTTY) return false;
  return typeof stream.hasColors === 'function' ? stream.hasColors() : true;
}

export function createStyle(enabled: boolean): Style {
  const wrap = (open: string, close = '\x1b[0m') => (s: string) => (enabled ? `${open}${s}${close}` : s);
  return {
    enabled,
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    red: wrap('\x1b[31m'),
    green: wrap('\x1b[32m'),
    yellow: wrap('\x1b[33m'),
    cyan: wrap('\x1b[36m'),
  };
}

export function ensureUtf8Console(): void {
  if (process.platform !== 'win32' || !process.stdout.isTTY) return;
  try {
    const chcp = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'chcp.com');
    spawnSync(chcp, ['65001'], {stdio: 'ignore'});
  } catch {
    // Ignore if chcp.com is unavailable in this environment.
  }
}

export function quoteForPowerShell(value: string): string {
  if (value.length === 0) return "''";
  if (/^[A-Za-z0-9._:\\/@+-]+$/.test(value)) return value;
  const escaped = value.replaceAll("'", "''").replaceAll('\r\n', '\n');
  return `'${escaped}'`;
}

export function normalizeGoalLines(lines: string[]): string {
  const normalized = lines.map(line => line.replace(/\r$/, ''));
  while (normalized.length > 0 && normalized[0].trim() === '') normalized.shift();
  while (normalized.length > 0 && normalized[normalized.length - 1].trim() === '') normalized.pop();
  return normalized.join('\n').trim();
}

export function buildRunCommand(
  options: {project: string; goal: string; mode: RunMode},
  scriptPath: string = NATIVE_RUN_SCRIPT,
  executable: string = process.execPath,
): BuiltCommand {
  const cliArgs = ['run', '--project', options.project];
  if (options.mode === 'baseline-only') {
    cliArgs.push('--baseline-only');
  } else {
    cliArgs.push('--goal', options.goal);
    if (options.mode === 'live') cliArgs.push('--live');
  }
  const execArgs = ['--disable-warning=ExperimentalWarning', scriptPath, ...cliArgs];
  const display = `npm start -- ${cliArgs.map(quoteForPowerShell).join(' ')}`;
  return {executable, execArgs, cliArgs, display};
}

export function buildApplyCommand(
  runId: string,
  scriptPath: string = NATIVE_RUN_SCRIPT,
  executable: string = process.execPath,
): BuiltCommand {
  const cliArgs = ['apply', runId];
  const execArgs = ['--disable-warning=ExperimentalWarning', scriptPath, ...cliArgs];
  const display = `npm start -- ${cliArgs.map(quoteForPowerShell).join(' ')}`;
  return {executable, execArgs, cliArgs, display};
}

export function buildQuotaCommand(
  scriptPath: string = NATIVE_RUN_SCRIPT,
  executable: string = process.execPath,
): BuiltCommand {
  const cliArgs = ['quota'];
  const execArgs = ['--disable-warning=ExperimentalWarning', scriptPath, ...cliArgs];
  const display = 'npm start -- quota';
  return {executable, execArgs, cliArgs, display};
}

export function buildOvernightCommand(
  options: {until?: string; maxItems?: number; maxHours?: number} = {},
  scriptPath: string = NATIVE_RUN_SCRIPT,
  executable: string = process.execPath,
): BuiltCommand {
  const cliArgs = ['overnight'];
  if (options.until) cliArgs.push('--until', options.until);
  if (options.maxItems !== undefined) cliArgs.push('--max-items', String(options.maxItems));
  if (options.maxHours !== undefined) cliArgs.push('--max-hours', String(options.maxHours));
  const execArgs = ['--disable-warning=ExperimentalWarning', scriptPath, ...cliArgs];
  const display = `npm start -- ${cliArgs.map(quoteForPowerShell).join(' ')}`;
  return {executable, execArgs, cliArgs, display};
}

function realpathSafe(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function isSamePath(a: string, b: string): boolean {
  const rel = path.relative(a, b);
  return rel === '';
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function validateProjectPath(
  rawInput: string,
  orchestratorRoot: string = PROJECT,
  runsRoot: string = NATIVE_RUNS_DIR,
): {ok: true; path: string} | {ok: false; error: string} {
  let cleaned = rawInput.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return {ok: false, error: t("dashboard.4")};

  const resolved = path.resolve(cleaned);
  let real: string;
  try {
    if (!fs.statSync(resolved).isDirectory()) {
      return {ok: false, error: t("tui.1")};
    }
    real = realpathSafe(resolved);
  } catch {
    return {ok: false, error: t("tui.2", { p0: resolved })};
  }

  if (isSamePath(real, path.parse(real).root)) {
    return {ok: false, error: t("tui.3")};
  }
  if (isSamePath(real, realpathSafe(orchestratorRoot))) {
    return {ok: false, error: t("tui.4")};
  }
  if (isSamePath(real, realpathSafe(os.homedir()))) {
    return {ok: false, error: t("tui.5")};
  }
  const realRuns = realpathSafe(runsRoot);
  if (isInsidePath(real, realRuns) || isInsidePath(realRuns, real)) {
    return {ok: false, error: t("tui.6")};
  }
  return {ok: true, path: real};
}

export function loadRecentProjects(storePath: string = PROJECTS_STORE): string[] {
  try {
    if (!fs.existsSync(storePath)) return [];
    const parsed: unknown = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveRecentProject(projectPath: string, storePath: string = PROJECTS_STORE, limit = 10): string[] {
  const existing = loadRecentProjects(storePath);
  const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const targetKey = key(projectPath);
  const next = [projectPath, ...existing.filter(p => key(p) !== targetKey)].slice(0, limit);
  fs.mkdirSync(path.dirname(storePath), {recursive: true});
  fs.writeFileSync(storePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseQuotaSnapshot(raw: unknown): QuotaSnapshot | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const windowsRaw = Array.isArray(obj.windows) ? obj.windows : [];
  const windows: QuotaWindow[] = [];
  for (const item of windowsRaw) {
    const w = asRecord(item);
    if (!w) continue;
    windows.push({
      id: asString(w.id) ?? 'unknown',
      usedPercent: asNumber(w.usedPercent),
      resetsAt: asString(w.resetsAt),
      windowMinutes: asNumber(w.windowMinutes),
      informational: w.informational === true,
    });
  }
  return {
    provider: asString(obj.provider) ?? 'unknown',
    capturedAt: asString(obj.capturedAt),
    updatedAt: asString(obj.updatedAt),
    source: asString(obj.source),
    status: asString(obj.status) ?? 'unknown',
    windows,
  };
}

function parseCommands(raw: unknown): VerificationCommand[] {
  if (!Array.isArray(raw)) return [];
  const commands: VerificationCommand[] = [];
  for (const item of raw) {
    const c = asRecord(item);
    if (!c) continue;
    commands.push({
      id: asString(c.id) ?? 'command',
      passed: c.passed === true,
      exitCode: asNumber(c.exitCode),
      failure: asString(c.failure),
    });
  }
  return commands;
}

export function parseReport(raw: unknown): ParsedReport | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const sessions: SessionInfo[] = [];
  if (Array.isArray(obj.sessions)) {
    for (const item of obj.sessions) {
      const s = asRecord(item);
      if (!s) continue;
      sessions.push({
        role: asString(s.role) ?? '?',
        model: asString(s.model) ?? '?',
        effort: asString(s.effort) ?? '?',
      });
    }
  }

  const hvObj = asRecord(obj.hostVerification);
  const hostVerification = {
    passed: hvObj?.passed === true,
    commands: parseCommands(hvObj?.commands),
  };

  const baselineObj = asRecord(obj.baseline);
  const baseline = baselineObj
    ? {passed: baselineObj.passed === true, commands: parseCommands(baselineObj.commands)}
    : null;

  const depObj = asRecord(obj.dependency);
  const dependency = depObj
    ? {
        manager: asString(depObj.manager) ?? '?',
        ok: depObj.ok === true,
        durationMs: asNumber(depObj.durationMs),
      }
    : null;

  const filesChanged: ChangedFileInfo[] = [];
  if (Array.isArray(obj.filesChanged)) {
    for (const item of obj.filesChanged) {
      const f = asRecord(item);
      if (!f) continue;
      const filePath = asString(f.path);
      if (filePath) filesChanged.push({path: filePath, kind: asString(f.kind) ?? 'modify'});
    }
  }

  const quotaObj = asRecord(obj.quota);
  const quota = {
    before: parseQuotaSnapshot(quotaObj?.before),
    after: parseQuotaSnapshot(quotaObj?.after),
  };

  const quotasObj = asRecord(obj.quotas);
  const codexQ = asRecord(quotasObj?.codex);
  const claudeQ = asRecord(quotasObj?.claude);
  const agyClaudeQ = asRecord(quotasObj?.['antigravity-claude']);
  const agyGeminiQ = asRecord(quotasObj?.['antigravity-gemini']);
  const quotas: ParsedReport['quotas'] = {
    codex: {
      before: parseQuotaSnapshot(codexQ?.before) ?? quota.before,
      after: parseQuotaSnapshot(codexQ?.after) ?? quota.after,
    },
    claude: {
      before: parseQuotaSnapshot(claudeQ?.before),
      after: parseQuotaSnapshot(claudeQ?.after),
    },
    ...(agyClaudeQ ? {
      'antigravity-claude': {
        before: parseQuotaSnapshot(agyClaudeQ.before),
        after: parseQuotaSnapshot(agyClaudeQ.after),
      },
    } : {}),
    ...(agyGeminiQ ? {
      'antigravity-gemini': {
        before: parseQuotaSnapshot(agyGeminiQ.before),
        after: parseQuotaSnapshot(agyGeminiQ.after),
      },
    } : {}),
  };

  return {
    outcome: asString(obj.outcome) ?? 'unknown',
    code: asString(obj.code),
    mode: asString(obj.mode) ?? 'unknown',
    passed: obj.passed === true,
    durationMs: asNumber(obj.durationMs),
    projectPath: asString(obj.projectPath),
    goal: asString(obj.goal),
    sessions,
    hostVerification,
    baseline,
    dependency,
    reviewerVerdict: asString(obj.reviewerVerdict),
    filesChanged,
    diffPath: asString(obj.diffPath),
    quota,
    quotas,
    quotaMode: asString(obj.quotaMode),
    resumeAfter: asString(obj.resumeAfter),
    failures: asStringArray(obj.failures),
    quotaRefusals: asStringArray(obj.quotaRefusals),
  };
}

export function extractTimestampFromRunId(runId: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/.exec(runId);
  if (!match) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : iso;
}

export function formatLocalTime(iso: string | null): string {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return '-';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return t('ui.durSec', { s: totalSec });
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return t('ui.durMinSec', { m: min, s: sec });
}

export function truncateGoal(goal: string | null, maxLen = 60): string {
  if (!goal) return t('tui.noGoal');
  const singleLine = goal.replace(/\s+/g, ' ').trim();
  if (!singleLine) return t('tui.noGoal');
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, maxLen - 1).trimEnd() + '…';
}

export function modeLabel(mode: string): string {
  if (mode === 'live') return t("ui.1");
  if (mode === 'baseline-only') return t("ui.2");
  if (mode === 'scripted') return t("ui.modeScripted");
  return mode;
}

export function listRecentRuns(runsRoot: string = NATIVE_RUNS_DIR, limit = 15): RunEntry[] {
  if (!fs.existsSync(runsRoot)) return [];
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(runsRoot, {withFileTypes: true});
  } catch {
    return [];
  }

  const dirs = dirEntries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a));

  const results: RunEntry[] = [];
  for (const runId of dirs) {
    if (limit > 0 && results.length >= limit) break;
    const runDir = path.join(runsRoot, runId);
    const reportPath = path.join(runDir, 'report.json');
    if (!fs.existsSync(reportPath)) continue;
    let parsed: ParsedReport | null = null;
    try {
      const json: unknown = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      parsed = parseReport(json);
    } catch {
      continue;
    }
    if (!parsed) continue;
    const patchPath = path.join(runDir, 'delivery.patch');
    const hasPatch = fs.existsSync(patchPath);
    const applied = fs.existsSync(path.join(runDir, 'applied.json'));
    const projectLabel = parsed.projectPath ? path.basename(parsed.projectPath) || parsed.projectPath : 'demo';

    results.push({
      runId,
      runDir,
      timestamp: extractTimestampFromRunId(runId),
      projectLabel,
      goalPreview: truncateGoal(parsed.goal, 60),
      outcome: parsed.outcome,
      mode: parsed.mode,
      durationMs: parsed.durationMs,
      hasPatch,
      applied,
      report: parsed,
    });
  }
  return results;
}

export interface LatestQuotaResult {
  runId: string;
  timestamp: string | null;
  before: QuotaSnapshot | null;
  after: QuotaSnapshot | null;
  quotas: ParsedReport['quotas'];
  quotaRefusals: string[];
}

export function findLatestLiveQuota(runsRoot: string = NATIVE_RUNS_DIR): LatestQuotaResult | null {
  const allRuns = listRecentRuns(runsRoot, 0);
  for (const run of allRuns) {
    if (run.mode !== 'live') continue;
    const {before, after} = run.report.quota;
    const {codex, claude} = run.report.quotas;
    if (before || after || codex.before || codex.after || claude.before || claude.after) {
      return {
        runId: run.runId,
        timestamp: run.timestamp,
        before: codex.before ?? before,
        after: codex.after ?? after,
        quotas: run.report.quotas,
        quotaRefusals: run.report.quotaRefusals,
      };
    }
  }
  return null;
}

function windowName(w: QuotaWindow): string {
  if (w.windowMinutes === 300) return `${w.id} (${t('quota.windowPrimary')})`;
  if (w.windowMinutes === 10080) return t("tui.7", { p0: w.id });
  return w.informational ? t('tui.infoTag', { id: w.id }) : w.id;
}

export function formatQuotaSnapshot(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) return t('common.none');
  if (snapshot.status !== 'ok' || snapshot.windows.length === 0) {
    return `${snapshot.provider} (${snapshot.status})`;
  }
  const parts = snapshot.windows.map(w => {
    const pct = w.usedPercent === null ? '?' : `%${formatPercent(w.usedPercent)}`;
    const reset = w.resetsAt ? t("quotaPolicy.13", { p0: formatLocalTime(w.resetsAt) }) : '';
    return `${windowName(w)}: ${pct}${reset}`;
  });
  return `${snapshot.provider} · ${parts.join(' | ')}`;
}

export function formatCompactQuotaTable(quotas: ParsedReport['quotas'], indent = '  '): string[] {
  const cell = (before: QuotaSnapshot | null, after: QuotaSnapshot | null, winId: string): string => {
    const bw = before?.status === 'ok' ? before.windows.find(w => w.id === winId) : null;
    const aw = after?.status === 'ok' ? after.windows.find(w => w.id === winId) : null;
    const bVal = bw && bw.usedPercent !== null ? `%${formatPercent(bw.usedPercent)}` : null;
    const aVal = aw && aw.usedPercent !== null ? `%${formatPercent(aw.usedPercent)}` : null;
    if (bVal && aVal) return `${bVal} → ${aVal}`;
    if (aVal) return aVal;
    if (bVal) return bVal;
    const st = after?.status ?? before?.status;
    return st && st !== 'ok' ? st : '-';
  };

  const rows: [string, string, string][] = [
    ['Codex', cell(quotas.codex.before, quotas.codex.after, 'primary'), cell(quotas.codex.before, quotas.codex.after, 'secondary')],
    ['Claude', cell(quotas.claude.before, quotas.claude.after, 'primary'), cell(quotas.claude.before, quotas.claude.after, 'secondary')],
  ];
  if (quotas['antigravity-claude'] && (quotas['antigravity-claude'].before || quotas['antigravity-claude'].after)) {
    rows.push(['Antigravity (Claude/GPT)', cell(quotas['antigravity-claude'].before, quotas['antigravity-claude'].after, 'primary'), cell(quotas['antigravity-claude'].before, quotas['antigravity-claude'].after, 'secondary')]);
  }
  if (quotas['antigravity-gemini'] && (quotas['antigravity-gemini'].before || quotas['antigravity-gemini'].after)) {
    rows.push(['Antigravity (Gemini)', cell(quotas['antigravity-gemini'].before, quotas['antigravity-gemini'].after, 'primary'), cell(quotas['antigravity-gemini'].before, quotas['antigravity-gemini'].after, 'secondary')]);
  }
  const headers: [string, string, string] = [t("quotaPolicy.28"), t("quota.windowPrimary"), t("tui.8")];
  const widths = [0, 1, 2].map(i => Math.max(headers[i].length, ...rows.map(r => r[i].length)));
  const fmt = (cols: [string, string, string]) => indent + cols.map((c, i) => c.padEnd(widths[i])).join(' | ');
  const sep = indent + widths.map(w => '-'.repeat(w)).join('-+-');
  return [fmt(headers), sep, ...rows.map(fmt)];
}

export function formatRunSummary(entry: RunEntry, style: Style = createStyle(false)): string {
  const r = entry.report;
  const outcomeColored =
    r.outcome === 'completed'
      ? style.green(r.outcome)
      : r.outcome === 'completed_without_ceo_review' || r.outcome === 'completed_by_finisher' || r.outcome === 'escalated' || r.outcome === 'waiting_quota'
        ? style.yellow(r.outcome)
        : style.red(r.outcome);

  const lines: string[] = [
    style.bold(t("ui.78", { p0: entry.runId })),
    t('tui.timeLine', { value: formatLocalTime(entry.timestamp) }),
    t("tui.9", { p0: modeLabel(r.mode), p1: formatDuration(r.durationMs) }),
    t("tui.10", { p0: outcomeColored, p1: r.code ? ` (${r.code})` : '' }),
    t('tui.projectLine', { value: r.projectPath ?? '(demo)' }),
    t('tui.goalLine', { value: r.goal ?? `(${t('common.none')})` }),
  ];

  const sessionText =
    r.sessions.length > 0
      ? r.sessions.map(s => {
        const prov = (s as {provider?: string}).provider;
        if (r.mode === 'scripted' || prov === 'scripted') {
          return `${s.role}/${t('dryRun.provider')}/${t('dryRun.model')}/${t('dryRun.effort')}`;
        }
        const sp = splitModelEffortForDisplay(prov ?? (s.model.startsWith('gemini-') ? 'antigravity-gemini' : s.model.startsWith('claude-') || s.model.startsWith('gpt-oss-') ? 'antigravity-claude' : ''), s.model, s.effort);
        return prov ? `${s.role}/${prov}/${sp.family}/${sp.effort}` : `${s.role}/${sp.family}/${sp.effort}`;
      }).join(' → ')
      : t('common.none');
  lines.push(t('tui.sessionsLine', { value: sessionText }));

  if (r.dependency) {
    lines.push(
      t("tui.11", { p0: r.dependency.manager, p1: r.dependency.ok ? style.green(t("progress.7")) : style.red(t("progress.8")), p2: formatDuration(r.dependency.durationMs) }),
    );
  }
  if (r.baseline) {
    const cmdText = r.baseline.commands.map(c => `${c.id}:${c.passed ? t("ui.98") : (c.failure ?? c.exitCode ?? '?')}`).join(', ');
    lines.push(
      t("tui.12", { p0: r.baseline.passed ? style.green(t("ui.98")) : style.red(t("ui.99")), p1: cmdText ? ` (${cmdText})` : '' }),
    );
  }

  const hvStatus = r.hostVerification.passed
    ? style.green(t("ui.98"))
    : r.hostVerification.commands.length > 0
      ? style.red(t("ui.99"))
      : style.dim(t("tui.13"));
  const hvCmds = r.hostVerification.commands
    .map(c => `${c.id}:${c.passed ? t("ui.98") : (c.failure ?? c.exitCode ?? '?')}`)
    .join(', ');
  lines.push(t("tui.14", { p0: hvStatus, p1: hvCmds ? ` (${hvCmds})` : '' }));

  const verdictText =
    r.reviewerVerdict === 'approve'
      ? style.green(r.reviewerVerdict)
      : r.reviewerVerdict
        ? style.yellow(r.reviewerVerdict)
        : style.dim(t('common.none'));
  lines.push(`  Reviewer     : ${verdictText}`);

  if (r.filesChanged.length > 0) {
    lines.push(t("tui.15", { p0: r.filesChanged.length }));
    for (const file of r.filesChanged) {
      lines.push(`    - [${file.kind}] ${file.path}`);
    }
  } else {
    lines.push(t("tui.16"));
  }

  if (r.quotaMode === 'simulated') {
    lines.push(t('tui.quotaModeLine', { value: style.yellow(t("tui.17")) }));
  }
  if (r.resumeAfter) {
    lines.push(t("tui.18", { p0: formatLocalTime(r.resumeAfter), p1: r.resumeAfter }));
  }
  lines.push(t('tui.quotaTableLine'));
  lines.push(...formatCompactQuotaTable(r.quotas, '    '));

  const patchLabel = r.diffPath
    ? `${r.diffPath}${entry.applied ? ` ${style.green(t("tui.19"))}` : ''}`
    : style.dim(t('common.none'));
  lines.push(t('tui.patchLine', { value: patchLabel }));

  if (r.failures.length > 0) {
    lines.push(t('tui.errorsLine', { value: style.red(r.failures.join(', ')) }));
  }
  if (r.quotaRefusals.length > 0) {
    for (const msg of r.quotaRefusals) {
      lines.push(t("tui.20", { p0: style.yellow(msg) }));
    }
  }

  return lines.join('\n');
}

export function colorizePatch(patchContent: string, style: Style): string {
  return patchContent
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        return style.bold(line);
      }
      if (line.startsWith('@@')) return style.cyan(line);
      if (line.startsWith('+')) return style.green(line);
      if (line.startsWith('-')) return style.red(line);
      return line;
    })
    .join('\n');
}

function runChildInteractive(cmd: BuiltCommand): Promise<{exitCode: number | null; interrupted: boolean}> {
  return new Promise(resolve => {
    let interrupted = false;
    const child = spawn(cmd.executable, cmd.execArgs, {
      cwd: PROJECT,
      stdio: 'inherit',
      shell: false,
    });

    const onSigint = () => {
      interrupted = true;
      if (!child.killed) {
        try {
          child.kill('SIGINT');
        } catch {
          // Child may already be exiting.
        }
      }
    };
    process.on('SIGINT', onSigint);

    child.on('error', err => {
      process.off('SIGINT', onSigint);
      console.error(t("tui.21", { p0: err.message }));
      resolve({exitCode: 1, interrupted});
    });

    child.on('close', code => {
      process.off('SIGINT', onSigint);
      resolve({exitCode: code, interrupted});
    });
  });
}

class CancelledError extends Error {
  constructor() {
    super('CANCELLED');
  }
}

class EofError extends Error {
  constructor() {
    super('EOF');
  }
}

class Prompter {
  private rl: ReturnType<typeof createInterface> | null = null;
  private queue: string[] = [];
  private eof = false;
  private waiter: {resolve: (line: string) => void; reject: (err: Error) => void} | null = null;

  private ensure(): void {
    if (this.rl) return;
    this.eof = false;
    const rl = createInterface({input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY)});
    rl.on('line', line => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.resolve(line);
      } else {
        this.queue.push(line);
      }
    });
    rl.on('SIGINT', () => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        process.stdout.write('\n');
        w.reject(new CancelledError());
      }
    });
    rl.once('close', () => {
      if (this.rl === rl) {
        this.rl = null;
        this.eof = true;
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.reject(new EofError());
        }
      }
    });
    this.rl = rl;
  }

  close(): void {
    if (!this.rl) return;
    const rl = this.rl;
    this.rl = null;
    this.queue = [];
    this.waiter = null;
    rl.close();
  }

  ask(prompt: string): Promise<string> {
    this.ensure();
    if (this.queue.length > 0) {
      process.stdout.write(prompt);
      const next = this.queue.shift()!;
      if (!process.stdin.isTTY) process.stdout.write(next + '\n');
      return Promise.resolve(next);
    }
    if (this.eof) return Promise.reject(new EofError());
    process.stdout.write(prompt);
    return new Promise<string>((resolve, reject) => {
      this.waiter = {resolve, reject};
    });
  }
}

async function askMultilineGoal(prompter: Prompter): Promise<string> {
  console.log(t("tui.22"));
  console.log(t("tui.23"));
  const lines: string[] = [];
  while (true) {
    const line = await prompter.ask(lines.length === 0 ? t('tui.goalPrompt') : '     > ');
    if (line.trim() === '') break;
    lines.push(line);
  }
  return normalizeGoalLines(lines);
}

async function chooseProject(prompter: Prompter, style: Style): Promise<string | null> {
  while (true) {
    const recent = loadRecentProjects();
    console.log('\n' + style.bold(t("tui.24")));
    if (recent.length > 0) {
      recent.forEach((p, idx) => console.log(`  ${style.cyan(String(idx + 1))}) ${p}`));
      console.log(`  ${style.cyan('y')}) ${t('tui.enterNewProject')}`);
      console.log(t("tui.25", { p0: style.dim('0') }));
      const choice = (await prompter.ask(t("tui.26"))).trim();
      if (choice === '0' || choice === '') return null;
      const num = Number(choice);
      if (Number.isInteger(num) && num >= 1 && num <= recent.length) {
        const check = validateProjectPath(recent[num - 1]);
        if (check.ok) {
          saveRecentProject(check.path);
          return check.path;
        }
        console.log(style.red(`${t('tui.errorPrefix')}${check.error}`));
        continue;
      }
      if (choice.toLowerCase() !== 'y') {
        const direct = validateProjectPath(choice);
        if (direct.ok) {
          saveRecentProject(direct.path);
          return direct.path;
        }
        console.log(style.red(t("tui.27", { p0: direct.error })));
        continue;
      }
    }

    const rawPath = await prompter.ask(t("tui.28"));
    if (!rawPath.trim()) return null;
    const check = validateProjectPath(rawPath);
    if (!check.ok) {
      console.log(style.red(`${t('tui.errorPrefix')}${check.error}`));
      continue;
    }
    saveRecentProject(check.path);
    return check.path;
  }
}

async function handleNewTask(prompter: Prompter, style: Style): Promise<void> {
  const project = await chooseProject(prompter, style);
  if (!project) return;

  let goal = await askMultilineGoal(prompter);

  console.log('\n' + style.bold(t("tui.29")));
  console.log(`  ${style.cyan('1')}) ${t('launcher.dryRunMode')}`);
  console.log(t("tui.30", { p0: style.cyan('2') }));
  console.log(t("tui.31", { p0: style.cyan('3') }));
  console.log(t("tui.32", { p0: style.dim('0') }));

  let mode: RunMode | null = null;
  while (!mode) {
    const choice = (await prompter.ask(t("tui.33"))).trim();
    if (choice === '0' || choice === '') return;
    if (choice === '1') mode = 'scripted';
    else if (choice === '2') mode = 'baseline-only';
    else if (choice === '3') mode = 'live';
    else console.log(style.yellow(t("tui.34")));
  }

  if (mode !== 'baseline-only' && !goal) {
    console.log(style.yellow(t("tui.35")));
    goal = await askMultilineGoal(prompter);
    if (!goal) {
      console.log(style.yellow(t("tui.36")));
      return;
    }
  }

  const cmd = buildRunCommand({project, goal, mode});
  console.log('\n' + style.bold(t("tui.37")));
  console.log('  ' + style.cyan(cmd.display));
  const confirm = (await prompter.ask(t("tui.38"))).trim().toLowerCase();
  if (confirm !== 'e' && confirm !== 'evet') {
    console.log(style.dim(t("tui.39")));
    return;
  }

  prompter.close();
  console.log('\n' + style.dim(t("tui.40")));
  const result = await runChildInteractive(cmd);
  console.log(style.dim(t("tui.41")));
  if (result.interrupted) {
    console.log(style.yellow(t("tui.42")));
  } else if (result.exitCode === 0) {
    console.log(style.green(t("tui.43")));
  } else {
    console.log(style.red(t("tui.44", { p0: result.exitCode ?? '?' })));
  }
}

async function handleRunDetail(prompter: Prompter, entry: RunEntry, style: Style): Promise<void> {
  while (true) {
    console.log('\n' + formatRunSummary(entry, style));
    console.log('\n' + style.bold(t("tui.45")));
    console.log(t("tui.46", { p0: style.cyan('1'), p1: entry.hasPatch ? '' : style.dim(t('tui.noPatchTag')) }));
    console.log(`  ${style.cyan('2')}) ${t('tui.applyToProject')}${entry.hasPatch ? '' : style.dim(t('tui.noPatchTag'))}`);
    console.log(t("tui.47", { p0: style.dim('0') }));

    const choice = (await prompter.ask(t("tui.26"))).trim();
    if (choice === '0' || choice === '') return;

    if (choice === '1') {
      const patchFile = path.join(entry.runDir, 'delivery.patch');
      if (!fs.existsSync(patchFile)) {
        console.log(style.yellow(t("tui.48")));
        continue;
      }
      const content = fs.readFileSync(patchFile, 'utf8');
      console.log('\n' + style.dim(`--- ${entry.report.diffPath ?? patchFile} ---`));
      console.log(colorizePatch(content, style));
      console.log(style.dim(t('tui.endOfPatch')));
      await prompter.ask(t("tui.49"));
      continue;
    }

    if (choice === '2') {
      if (!entry.hasPatch) {
        console.log(style.yellow(t("tui.50")));
        continue;
      }
      const cmd = buildApplyCommand(entry.runId);
      console.log('\n' + style.dim(t("tui.51", { p0: cmd.display })));
      prompter.close();
      const result = await runChildInteractive(cmd);
      if (result.interrupted) {
        console.log(style.yellow(t("tui.52")));
      } else if (result.exitCode !== 0) {
        console.log(style.red(t("tui.53", { p0: result.exitCode ?? '?' })));
      }
      return;
    }

    console.log(style.yellow(t("tui.54")));
  }
}

async function handleRecentRuns(prompter: Prompter, style: Style): Promise<void> {
  while (true) {
    const runs = listRecentRuns(NATIVE_RUNS_DIR, 15);
    console.log('\n' + style.bold(t("tui.55", { p0: runs.length })));
    if (runs.length === 0) {
      console.log(style.dim(t("tui.56")));
      return;
    }

    runs.forEach((run, idx) => {
      const num = String(idx + 1).padStart(2, ' ');
      const outcomeStr =
        run.outcome === 'completed'
          ? style.green(run.outcome.padEnd(9))
          : run.outcome === 'completed_without_ceo_review' || run.outcome === 'escalated' || run.outcome === 'waiting_quota'
            ? style.yellow(run.outcome.padEnd(9))
            : style.red(run.outcome.padEnd(9));
      const modeStr = modeLabel(run.mode).padEnd(9);
      const durStr = formatDuration(run.durationMs).padEnd(9);
      const timeStr = formatLocalTime(run.timestamp);
      console.log(`  ${style.cyan(num)}) ${timeStr} · ${run.projectLabel} · ${outcomeStr} · ${modeStr} · ${durStr} · ${run.goalPreview}`);
    });
    console.log(t("tui.25", { p0: style.dim(' 0') }));

    const choice = (await prompter.ask(t("tui.57"))).trim();
    if (choice === '0' || choice === '') return;
    const idx = Number(choice);
    if (!Number.isInteger(idx) || idx < 1 || idx > runs.length) {
      console.log(style.yellow(t("tui.58", { p0: runs.length })));
      continue;
    }
    await handleRunDetail(prompter, runs[idx - 1], style);
  }
}

export function runQuotaCommandSync(cmd: BuiltCommand = buildQuotaCommand()): {ok: boolean; output: string} {
  try {
    const res = spawnSync(cmd.executable, cmd.execArgs, {
      cwd: PROJECT,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    const out = (res.stdout ?? '').trim();
    return {ok: res.status === 0 && out.length > 0, output: out};
  } catch {
    return {ok: false, output: ''};
  }
}

export function renderQuotaStatus(
  style: Style,
  options: {runLive?: () => {ok: boolean; output: string}; runsRoot?: string} = {},
): string {
  const runLive = options.runLive ?? (() => runQuotaCommandSync());
  const live = runLive();
  if (live.ok && live.output.trim().length > 0) {
    return '\n' + live.output.trim();
  }

  const lines: string[] = [
    '',
    style.yellow(t("tui.59")),
    style.bold(t("tui.60")),
  ];
  const latest = findLatestLiveQuota(options.runsRoot ?? NATIVE_RUNS_DIR);
  if (!latest) {
    lines.push(style.dim(t("tui.61")));
    return lines.join('\n');
  }

  lines.push(t("tui.62", { p0: latest.runId, p1: formatLocalTime(latest.timestamp) }));
  lines.push(...formatCompactQuotaTable(latest.quotas, '  '));
  if (latest.quotaRefusals.length > 0) {
    for (const msg of latest.quotaRefusals) {
      lines.push(t("tui.63", { p0: style.yellow(msg) }));
    }
  }
  return lines.join('\n');
}

function handleQuotaStatus(style: Style): void {
  console.log(renderQuotaStatus(style));
}

async function handleOvernightQueue(prompter: Prompter, style: Style): Promise<void> {
  while (true) {
    const items = listQueueItems();
    console.log('\n' + style.bold(t("tui.64", { p0: items.length })));
    console.log(t("tui.65", { p0: style.cyan('1') }));
    console.log(t("tui.66", { p0: style.cyan('2') }));
    console.log(t("tui.67", { p0: style.cyan('3') }));
    console.log(t("tui.68", { p0: style.cyan('4') }));
    console.log(t("tui.69", { p0: style.cyan('5') }));
    console.log(t("tui.25", { p0: style.dim('0') }));

    const choice = (await prompter.ask(t("tui.70"))).trim();
    if (choice === '0' || choice === '') return;

    if (choice === '1') {
      console.log('\n' + formatQueueList(listQueueItems()));
      continue;
    }

    if (choice === '2') {
      const project = await chooseProject(prompter, style);
      if (!project) continue;
      const goal = await askMultilineGoal(prompter);
      if (!goal) {
        console.log(style.yellow(t("tui.71")));
        continue;
      }
      const prioRaw = (await prompter.ask(t("tui.72"))).trim();
      const priority = prioRaw === '' ? 0 : Number(prioRaw);
      if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
        console.log(style.yellow(t("tui.73")));
        continue;
      }
      try {
        const added = addQueueItem({project, goal, priority, live: true});
        console.log(style.green(t("tui.74", { p0: added.id, p1: added.priority })));
      } catch (err) {
        console.log(style.red(t("tui.75", { p0: err instanceof Error ? err.message : String(err) })));
      }
      continue;
    }

    if (choice === '3') {
      const current = listQueueItems();
      if (!current.length) {
        console.log(style.dim(t("tui.76")));
        continue;
      }
      console.log('\n' + formatQueueList(current));
      const idInput = (await prompter.ask(t("tui.77"))).trim();
      if (!idInput) continue;
      try {
        const removed = removeQueueItem(idInput);
        console.log(style.green(t("ui.43", { p0: removed.id })));
      } catch (err) {
        console.log(style.red(t("tui.78", { p0: err instanceof Error ? err.message : String(err) })));
      }
      continue;
    }

    if (choice === '4') {
      const untilRaw = (await prompter.ask(t("tui.79"))).trim();
      const maxItemsRaw = (await prompter.ask(t("tui.80"))).trim();
      const maxHoursRaw = (await prompter.ask(t("tui.81"))).trim();
      const maxItems = maxItemsRaw ? Number(maxItemsRaw) : undefined;
      const maxHours = maxHoursRaw ? Number(maxHoursRaw) : undefined;
      if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 1)) {
        console.log(style.yellow(t("tui.82")));
        continue;
      }
      if (maxHours !== undefined && (!Number.isFinite(maxHours) || maxHours <= 0)) {
        console.log(style.yellow(t("tui.83")));
        continue;
      }
      const cmd = buildOvernightCommand({
        ...(untilRaw ? {until: untilRaw} : {}),
        ...(maxItems !== undefined ? {maxItems} : {}),
        ...(maxHours !== undefined ? {maxHours} : {}),
      });
      console.log('\n' + style.bold(t("tui.37")));
      console.log('  ' + style.cyan(cmd.display));
      const confirm = (await prompter.ask(t("tui.84"))).trim().toLowerCase();
      if (confirm !== 'e' && confirm !== 'evet') {
        console.log(style.dim(t("tui.39")));
        continue;
      }
      prompter.close();
      console.log('\n' + style.dim(t("tui.85")));
      const result = await runChildInteractive(cmd);
      console.log(style.dim(t("tui.86")));
      if (result.interrupted) {
        console.log(style.yellow(t("tui.87")));
      } else if (result.exitCode === 0) {
        console.log(style.green(t("tui.88")));
      } else {
        console.log(style.red(t("tui.89", { p0: result.exitCode ?? '?' })));
      }
      return;
    }

    if (choice === '5') {
      const confirm = (await prompter.ask(t("tui.90"))).trim().toLowerCase();
      if (confirm !== 'e' && confirm !== 'evet') {
        console.log(style.dim(t("tui.39")));
        continue;
      }
      const {removed, keptRunning} = clearQueue();
      console.log(style.green(t('tui.queueCleared', { removed, kept: keptRunning ? t("tui.91", { p0: keptRunning }) : '' })));
      continue;
    }

    console.log(style.yellow(t("tui.54")));
  }
}

async function handleOvernightReport(prompter: Prompter, style: Style): Promise<void> {
  const reports = listOvernightReports();
  if (!reports.length) {
    console.log('\n' + style.dim(t("tui.92")));
    return;
  }
  if (reports.length === 1) {
    const rep = readOvernightReport(reports[0].date);
    if (rep) console.log('\n' + rep.content.trimEnd());
    return;
  }
  console.log('\n' + style.bold(t("tui.93")));
  reports.slice(0, 15).forEach((r, idx) => {
    console.log(`  ${style.cyan(String(idx + 1))}) ${r.date}${idx === 0 ? style.dim(t('tui.latestTag')) : ''}`);
  });
  console.log(t("tui.25", { p0: style.dim('0') }));
  const choice = (await prompter.ask(t("tui.94"))).trim();
  if (choice === '0') return;
  const idx = choice === '' ? 1 : Number(choice);
  if (!Number.isInteger(idx) || idx < 1 || idx > Math.min(reports.length, 15)) {
    console.log(style.yellow(t("tui.54")));
    return;
  }
  const rep = readOvernightReport(reports[idx - 1].date);
  if (rep) console.log('\n' + rep.content.trimEnd());
}

export async function main(): Promise<void> {
  ensureUtf8Console();
  const { PRODUCT_NAME } = await import('../src/brand.ts');
  const { configFilePath, saveConfigLanguage } = await import('../src/config.ts');
  const { getActiveLocale, initI18n, parseLangFromArgv, t } = await import('../src/i18n/index.ts');
  let configLanguage: string | null = null;
  try {
    const cfgFile = configFilePath(PROJECT);
    if (fs.existsSync(cfgFile)) {
      const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as { language?: unknown };
      if (typeof raw?.language === 'string') configLanguage = raw.language;
    }
  } catch { /* ignore unreadable config */ }
  initI18n({ cliLang: parseLangFromArgv(process.argv.slice(2)), configLanguage });
  const style = createStyle(detectColorSupport());
  const prompter = new Prompter();

  console.log(style.bold('\n' + t('launcher.title', { product: PRODUCT_NAME })));
  console.log(style.dim(`${PROJECT}`));

  try {
    while (true) {
      const currentLocale = getActiveLocale();
      console.log('\n' + style.bold(currentLocale === 'tr' ? t("tui.95") : 'Main Menu'));
      console.log(`  ${style.cyan('1')}) ${currentLocale === 'tr' ? t("ui.18") : 'New task'}`);
      console.log(`  ${style.cyan('2')}) ${currentLocale === 'tr' ? t("tui.96") : 'Recent runs'}`);
      console.log(`  ${style.cyan('3')}) ${currentLocale === 'tr' ? 'Kota durumu' : 'Quota status'}`);
      console.log(`  ${style.cyan('4')}) ${currentLocale === 'tr' ? t("ui.29") : 'Overnight queue'}`);
      console.log(`  ${style.cyan('5')}) ${currentLocale === 'tr' ? 'Gece raporu' : 'Overnight report'}`);
      console.log(`  ${style.cyan('6')}) ${t('launcher.menu.language', { current: currentLocale })}`);
      console.log(`  ${style.cyan('7')}) ${currentLocale === 'tr' ? t("windowsApp.tray.exit") : 'Exit'}`);

      let choice: string;
      try {
        choice = (await prompter.ask(currentLocale === 'tr' ? t("tui.97") : 'Choice (1-7): ')).trim();
      } catch (err) {
        if (err instanceof CancelledError || err instanceof EofError) {
          return;
        }
        throw err;
      }

      try {
        if (choice === '1') await handleNewTask(prompter, style);
        else if (choice === '2') await handleRecentRuns(prompter, style);
        else if (choice === '3') handleQuotaStatus(style);
        else if (choice === '4') await handleOvernightQueue(prompter, style);
        else if (choice === '5') await handleOvernightReport(prompter, style);
        else if (choice === '6') {
          const next = currentLocale === 'en' ? 'tr' : 'en';
          saveConfigLanguage(PROJECT, next);
          initI18n({ cliLang: null, configLanguage: next });
          console.log(style.green(t('dashboard.settings.languageSaved')));
        }
        else if (choice === '7' || choice.toLowerCase() === 'q') {
          return;
        } else {
          console.log(style.yellow('1-7'));
        }
      } catch (err) {
        if (err instanceof CancelledError) {
          continue;
        }
        if (err instanceof EofError) {
          return;
        }
        throw err;
      }
    }
  } finally {
    prompter.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
