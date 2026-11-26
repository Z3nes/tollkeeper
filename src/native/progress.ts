// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import type { SupportedLocale } from '../i18n/index.ts';

/**
 * Host-side structured progress events, localized text rendering, and concise dependency retry presentation.
 */

export const PROGRESS_PREFIX = '__NATIVE_PROGRESS__ ';
export const PROGRESS_EVENT_PREFIX = '__NATIVE_PROGRESS_EVENT__ ';

export type ProgressEventKind =
  | 'ceo-plan'
  | 'ceo-decide'
  | 'worker'
  | 'reviewer'
  | 'host-verify'
  | 'deps'
  | 'provider-switch';

export interface ProgressEvent {
  kind: ProgressEventKind;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  task?: string | null;
  role?: string | null;
  from?: string | null;
  to?: string | null;
  reason?: string | null;
  detail?: string | null;
}

export type ProgressPayload = string | ProgressEvent;

export function isProgressEvent(value: unknown): value is ProgressEvent {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as ProgressEvent).kind === 'string',
  );
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}]`;
}

export function formatProgress(elapsedMs: number, phase: string): string {
  return `${formatElapsed(elapsedMs)} ${phase}`;
}

export function sanitizeDryRunProgressEvent(event: ProgressEvent): ProgressEvent {
  if (event.kind === 'ceo-plan' || event.kind === 'ceo-decide' || event.kind === 'worker' || event.kind === 'reviewer') {
    return { ...event, provider: 'scripted', model: 'demo', effort: 'n/a' };
  }
  return event;
}

export function renderProgressEvent(event: ProgressEvent, locale?: SupportedLocale): string {
  const isDry = event.provider === 'scripted';
  const providerLabel = isDry ? t('dryRun.provider', {}, locale) : event.provider;
  const modelLabel = isDry ? t('dryRun.model', {}, locale) : event.model;
  const effortLabel = isDry ? t('dryRun.effort', {}, locale) : event.effort;
  const target = [providerLabel, modelLabel, effortLabel].filter(Boolean).join('/');
  switch (event.kind) {
    case 'ceo-plan':
      return t('progress.event.ceoPlan', { target }, locale);
    case 'ceo-decide':
      return t('progress.event.ceoDecide', { target }, locale);
    case 'worker':
      return event.task
        ? t('progress.event.workerTask', { target, task: event.task }, locale)
        : t('progress.event.worker', { target }, locale);
    case 'reviewer':
      return t('progress.event.reviewer', { target }, locale);
    case 'host-verify':
      return event.detail === 'baseline'
        ? t('progress.event.baselineVerify', {}, locale)
        : t('progress.event.hostVerify', {}, locale);
    case 'deps':
      return event.detail === 'retry'
        ? t('progress.event.depsRetry', {}, locale)
        : t('progress.event.deps', {}, locale);
    case 'provider-switch':
      return t('progress.event.providerSwitch', {
        role: event.role ?? '',
        from: event.from ?? '',
        to: event.to ?? '',
        reason: event.reason ?? '',
      }, locale);
  }
}

export function encodeProgressEvent(elapsedMs: number, event: ProgressEvent): string {
  return PROGRESS_EVENT_PREFIX + JSON.stringify({ elapsedMs, event });
}

export function decodeProgressEvent(line: string): { elapsedMs: number; event: ProgressEvent } | null {
  const clean = line.replace(/\r$/, '');
  if (!clean.startsWith(PROGRESS_EVENT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(clean.slice(PROGRESS_EVENT_PREFIX.length)) as { elapsedMs?: unknown; event?: unknown };
    if (typeof parsed?.elapsedMs === 'number' && isProgressEvent(parsed.event)) {
      return { elapsedMs: parsed.elapsedMs, event: parsed.event };
    }
  } catch {
    // ignore malformed event line
  }
  return null;
}

/** Formats either an encoded progress event line or a plain `[mm:ss]` line for CLI display. */
export function renderProgressOutput(line: string, locale?: SupportedLocale): string {
  const decoded = decodeProgressEvent(line);
  if (decoded) {
    return formatProgress(decoded.elapsedMs, renderProgressEvent(decoded.event, locale));
  }
  return line;
}

export function parseProgressLine(line: string): string | null {
  const clean = line.replace(/\r$/, '');
  if (clean.startsWith(PROGRESS_EVENT_PREFIX)) return clean;
  return clean.startsWith(PROGRESS_PREFIX) ? clean.slice(PROGRESS_PREFIX.length) : null;
}

export interface DependencyAttemptSummary {
  ok: boolean;
  exitCode: number | null;
  failure: string | null;
  outputTail?: string;
}

export interface DependencySummaryInput {
  manager: string;
  ok: boolean;
  durationMs: number;
  attempts?: DependencyAttemptSummary[];
  templateStatus?: 'reused' | 'created';
  hint?: string;
}

function attemptErrorLabel(attempt: DependencyAttemptSummary): string {
  const code = attempt.outputTail?.match(/\b(EEXIST|EPERM|EBUSY|ENOTEMPTY)\b/)?.[1];
  if (code) return code;
  if (attempt.failure) return attempt.failure;
  if (attempt.exitCode !== null) return t('progress.1', { p0: attempt.exitCode });
  return t('common.unknown');
}

/** Concise dependency line; reports template reuse/creation or condenses a succeeded retry on one line. */
export function formatDependencySummary(dependency: DependencySummaryInput | null | undefined): string {
  if (!dependency) return t('progress.2');
  const attempts = dependency.attempts ?? [];
  if (dependency.ok && dependency.templateStatus === 'reused') {
    return t('progress.3', { p0: dependency.manager, p1: dependency.durationMs });
  }
  if (dependency.ok && dependency.templateStatus === 'created') {
    return t('progress.4', { p0: dependency.manager, p1: Math.max(1, attempts.length), p2: dependency.durationMs });
  }
  if (dependency.ok && attempts.length > 1) {
    const first = attempts[0];
    return t('progress.5', { p0: dependency.manager, p1: attemptErrorLabel(first), p2: attempts.length, p3: dependency.durationMs });
  }
  return t('progress.6', { p0: dependency.manager, p1: dependency.ok ? t('progress.7') : t('progress.8'), p2: dependency.durationMs, p3: attempts.length });
}

/**
 * Selects dependency attempt tails to print in console diagnostics.
 * When a retry succeeds, the first attempt's 25-line tail is omitted from console output (it remains in report.json).
 */
export function dependencyDiagnosticAttempts(
  dependency: DependencySummaryInput | null | undefined,
  baselineOnly: boolean,
): { index: number; ok: boolean; outputTail: string }[] {
  if (!dependency?.attempts?.length) return [];
  if (dependency.ok && dependency.attempts.length > 1) return [];
  const out: { index: number; ok: boolean; outputTail: string }[] = [];
  dependency.attempts.forEach((attempt, index) => {
    if (attempt.outputTail && (baselineOnly || !attempt.ok)) {
      out.push({ index, ok: attempt.ok, outputTail: attempt.outputTail });
    }
  });
  return out;
}
