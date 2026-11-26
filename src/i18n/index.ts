// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_LANG } from '../brand.ts';

export type SupportedLocale = 'en' | 'tr';
export type LanguageSetting = 'auto' | SupportedLocale;

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ['en', 'tr'] as const;
export const DEFAULT_LOCALE: SupportedLocale = 'en';

export type MessageParams = Record<string, string | number | boolean | null | undefined>;
export type Catalog = Record<string, string>;

const I18N_DIR = path.dirname(fileURLToPath(import.meta.url));
const catalogCache = new Map<SupportedLocale, Catalog>();

let activeLocale: SupportedLocale = DEFAULT_LOCALE;
let cliLangOverride: string | undefined;

export function normalizeLocale(raw: string | null | undefined): SupportedLocale | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/_/g, '-');
  if (!cleaned || cleaned === 'auto') return null;
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
  if (cleaned === 'tr' || cleaned.startsWith('tr-')) return 'tr';
  return null;
}

export function isLanguageSetting(raw: unknown): raw is LanguageSetting {
  return raw === 'auto' || raw === 'en' || raw === 'tr';
}

export function detectOsLocale(): SupportedLocale | null {
  const candidates: (string | undefined)[] = [
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG,
  ];
  try {
    candidates.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    // ignore Intl environment errors
  }
  for (const c of candidates) {
    const norm = normalizeLocale(c);
    if (norm) return norm;
  }
  return null;
}

export interface ResolveLocaleOptions {
  cliLang?: string | null;
  envLang?: string | null;
  configLanguage?: string | null;
  osLocale?: string | null;
}

/**
 * Resolves active locale by priority:
 *   1) CLI --lang
 *   2) env TOLLKEEPER_LANG
 *   3) config "language" ("auto" default)
 *   4) OS UI locale
 *   5) "en"
 */
export function resolveLocale(options: ResolveLocaleOptions = {}): SupportedLocale {
  const cli = normalizeLocale(options.cliLang ?? cliLangOverride);
  if (cli) return cli;

  const envVal = options.envLang !== undefined ? options.envLang : process.env[ENV_LANG];
  const env = normalizeLocale(envVal);
  if (env) return env;

  const cfg = normalizeLocale(options.configLanguage);
  if (cfg) return cfg;

  const os = normalizeLocale(options.osLocale ?? detectOsLocale());
  if (os) return os;

  return DEFAULT_LOCALE;
}

export function setCliLangOverride(lang: string | null | undefined): void {
  cliLangOverride = lang ?? undefined;
  activeLocale = resolveLocale();
}

export function setActiveLocale(locale: SupportedLocale): SupportedLocale {
  activeLocale = locale;
  return activeLocale;
}

export function initI18n(options: ResolveLocaleOptions = {}): SupportedLocale {
  if (options.cliLang !== undefined) {
    cliLangOverride = options.cliLang ?? undefined;
  }
  activeLocale = resolveLocale(options);
  return activeLocale;
}

export function getActiveLocale(): SupportedLocale {
  return activeLocale;
}

export function loadCatalog(locale: SupportedLocale): Catalog {
  const cached = catalogCache.get(locale);
  if (cached) return cached;
  const file = path.join(I18N_DIR, `${locale}.json`);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Catalog;
  catalogCache.set(locale, parsed);
  return parsed;
}

export function clearCatalogCache(): void {
  catalogCache.clear();
}

/**
 * Parses ICU plural syntax: `{count, plural, =0 {none} one {# item} other {# items}}`.
 * Supports nested `{name}` placeholders inside plural branches.
 */
function resolveIcuPlurals(template: string, params: MessageParams, locale: SupportedLocale): string {
  const rules = new Intl.PluralRules(locale);
  let out = '';
  let i = 0;

  while (i < template.length) {
    if (template[i] !== '{') {
      out += template[i++];
      continue;
    }
    const headerMatch = template.slice(i).match(/^\{([A-Za-z0-9_]+)\s*,\s*plural\s*,/);
    if (!headerMatch) {
      out += template[i++];
      continue;
    }
    const varName = headerMatch[1];
    let pos = i + headerMatch[0].length;
    const branches = new Map<string, string>();
    let matchedEnd = -1;

    while (pos < template.length) {
      while (pos < template.length && /\s/.test(template[pos])) pos++;
      if (template[pos] === '}') {
        matchedEnd = pos + 1;
        break;
      }
      const keyMatch = template.slice(pos).match(/^(=\d+|zero|one|two|few|many|other)\s*\{/);
      if (!keyMatch) break;
      const selector = keyMatch[1];
      pos += keyMatch[0].length;
      let depth = 1;
      const start = pos;
      while (pos < template.length && depth > 0) {
        if (template[pos] === '{') depth++;
        else if (template[pos] === '}') depth--;
        pos++;
      }
      if (depth !== 0) break;
      branches.set(selector, template.slice(start, pos - 1));
    }

    if (matchedEnd === -1) {
      out += template[i++];
      continue;
    }

    const rawVal = params[varName];
    const num = typeof rawVal === 'number' ? rawVal : Number(rawVal ?? 0);
    const exactKey = `=${num}`;
    const category = Number.isFinite(num) ? rules.select(num) : 'other';
    const chosen = branches.get(exactKey) ?? branches.get(category) ?? branches.get('other') ?? '';
    const formattedNum = Number.isFinite(num) ? formatNumber(num, locale) : String(rawVal ?? '');
    out += chosen.replace(/#/g, formattedNum);
    i = matchedEnd;
  }

  return out;
}

export function interpolate(template: string, params: MessageParams = {}, locale: SupportedLocale = activeLocale): string {
  const withPlurals = template.includes(', plural,')
    ? resolveIcuPlurals(template, params, locale)
    : template;
  return withPlurals.replace(/\{([A-Za-z0-9_]+)\}/g, (full, name: string) => {
    const val = params[name];
    if (val === undefined || val === null) return full;
    return String(val);
  });
}

/**
 * Looks up a catalog key in the active (or specified) locale, falling back to English (`en.json`)
 * and finally returning the key itself if missing.
 */
export function t(key: string, params: MessageParams = {}, locale: SupportedLocale = activeLocale): string {
  const catalog = loadCatalog(locale);
  let template = catalog[key];
  if (template === undefined && locale !== DEFAULT_LOCALE) {
    template = loadCatalog(DEFAULT_LOCALE)[key];
  }
  if (template === undefined) return key;
  return interpolate(template, params, locale);
}

/**
 * Extracts placeholder variable names from an ICU message template (for catalog parity tests).
 */
export function extractTemplateParams(template: string): string[] {
  const names = new Set<string>();
  const pluralRe = /\{([A-Za-z0-9_]+)\s*,\s*plural\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = pluralRe.exec(template)) !== null) {
    names.add(m[1]);
  }
  const simpleRe = /\{([A-Za-z0-9_]+)\}/g;
  while ((m = simpleRe.exec(template)) !== null) {
    names.add(m[1]);
  }
  return [...names].sort();
}

export function formatNumber(value: number, locale: SupportedLocale = activeLocale, options?: Intl.NumberFormatOptions): string {
  if (!Number.isFinite(value)) return String(value);
  return new Intl.NumberFormat(locale, options).format(value);
}

export function formatPercentLocale(percentValue: number | null | undefined, locale: SupportedLocale = activeLocale): string {
  if (percentValue === null || percentValue === undefined || !Number.isFinite(percentValue)) {
    return t('common.unknown', {}, locale);
  }
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(percentValue / 100);
}

export function formatDateTimeLocale(
  value: string | number | Date | null | undefined,
  locale: SupportedLocale = activeLocale,
  options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  },
): string {
  if (value === null || value === undefined || value === '') return t('common.unknown', {}, locale);
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat(locale, options).format(d);
}

export function formatDurationLocale(ms: number | null | undefined, locale: SupportedLocale = activeLocale): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return t('common.unknown', {}, locale);
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) {
    return t('duration.seconds', { count: totalSec }, locale);
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0
      ? t('duration.minutesSeconds', { minutes: mins, seconds: secs }, locale)
      : t('duration.minutes', { count: mins }, locale);
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? t('duration.hoursMinutes', { hours, minutes: remMins }, locale)
    : t('duration.hours', { count: hours }, locale);
}

/**
 * Parses `--lang <value>` or `--lang=<value>` from argv without mutating the array.
 */
export function parseLangFromArgv(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--lang' && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith('--lang=')) return arg.slice('--lang='.length);
  }
  return null;
}
