// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { ActionKind, Scope } from './types.ts';

/** Host-generated metadata only. Never put CLI text, arguments, paths or environment values here. */
export interface FailureDiagnostic {
  stage:string; category:string; exitCode:number|null; signal:NodeJS.Signals|null; durationMs:number|null;
  startupError:string|null; spawnError?:'ENOENT'|'EACCES'|'EPERM'|'other';
  /** Which local CLI home a validation rendered: an empty project-local one, or the login home the real session uses. */
  cliHome?:'isolated'|'login';
  toolSurface?:ToolSurfaceSummary;
  /** Counts only; server names stay in the host-validated profile evidence. */
  mcpInventory?:{configured:number;stillEnabled:number};
  /** Host-computed counts/flags of the offline protocol rehearsal; never CLI text. */
  protocolRehearsal?:unknown;
}
/**
 * Host-computed shape of the locally rendered tool surface: counts and fixed classifications only.
 * Never tool names, descriptions, schemas, prompt text, arguments, paths or environment values.
 */
export interface ToolSurfaceSummary {
  format:'list'|'unparsed'; items:number; unknownItems:number; toolItems:number; malformedToolItems:number;
  tools:number; mcpNamespaces:number; otherTools:number;
}
export class SafeError extends Error {
  code: string;
  retryable: boolean;
  /** Provider-reported wait before the next attempt, when one could be parsed. */
  retryAfterMs: number | null = null;
  diagnostic?:FailureDiagnostic;
  constructor(code: string, message: string, retryable = false) { super(message); this.code=code; this.retryable=retryable; }
}
export const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
export const id = () => crypto.randomUUID();
const secrets = /(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g;
export function redact(text: string): string {
  return text.replace(secrets, '[REDACTED]')
    .replace(/(\b(?:authorization|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|cookie)\b["']?\s*[:=]\s*["']?)([^\s,"'}]+)(?:[^\S\r\n]+[^\s,"'}]+)?/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]');
}
export function scrub(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) =>
    [k, /^(?:authorization|password|apiKey|api_key|access_token|refresh_token|cookie|secret|credentials)$/i.test(k) ? '[REDACTED]' : scrub(v)]));
  return value;
}
export function assertNoSecrets(text: string): void {
  if (redact(text) !== text) throw new SafeError('SECRET_DETECTED', t("errors.SECRET_DETECTED"));
}
export function jsonSafe(value: unknown): string { return JSON.stringify(scrub(value)); }

export function safeRelative(relative: string): void {
  if (!relative || relative.length > 220 || path.isAbsolute(relative) || /[\\:\x00-\x1f]/.test(relative))
    throw new SafeError('PATH_DENIED', t("errors.PATH_DENIED.7"));
  for (const segment of relative.split('/')) {
    if (!segment || segment === '.' || segment === '..' || /[. ]$/.test(segment) || /[<>"|?*]/.test(segment)
      || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment))
      throw new SafeError('PATH_DENIED', t("errors.PATH_DENIED.8"));
  }
}
export function inside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
export function assertUnlinked(target: string): void {
  let current = path.resolve(target);
  for (;;) {
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1))
        throw new SafeError('LINK_DENIED', t("errors.LINK_DENIED.6"));
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
export function confined(root: string, relative: string): string {
  safeRelative(relative);
  const resolved = path.resolve(root, relative);
  if (!inside(root, resolved)) throw new SafeError('PATH_DENIED', t("errors.PATH_DENIED.9"));
  assertUnlinked(resolved);
  return resolved;
}
export function sourcePath(relative: string): void {
  safeRelative(relative);
  if (relative.split('/').some(p => p.startsWith('.') || /^(node_modules|credentials?|secrets?|auth|id_rsa|id_ed25519)$/i.test(p))
    || !/\.(ts|js|json|md|txt)$/.test(relative) || /(^|\/)(package|tsconfig)\.json$/i.test(relative)
    || /\.(pem|key|env)$/i.test(relative))
    throw new SafeError('FILE_TYPE_DENIED', t("errors.FILE_TYPE_DENIED"));
}
export function authorize(scope: Scope, action: { kind: ActionKind; path?: string; additionalCharge?: boolean; paidApproval?: boolean }): 'allow' | 'paid_approval_required' {
  if (action.path) confined(scope.workspace, action.path);
  if (['publish', 'deploy', 'git-push'].includes(action.kind) && !scope.explicitActions.includes(action.kind))
    throw new SafeError('OUT_OF_SCOPE', t("errors.OUT_OF_SCOPE"));
  if ((action.kind === 'paid-api' || action.additionalCharge) && !action.paidApproval) return 'paid_approval_required';
  return 'allow';
}

/** Trusted native adapters retain opaque CLI login access. Agent code never receives this environment. */
export function cliEnvironment(tempDir: string): NodeJS.ProcessEnv {
  const allow = new Set(['systemroot','windir','comspec','path','pathext','userprofile','appdata','localappdata','programfiles','programfiles(x86)','programdata','homedrive','homepath','lang']);
  const env: NodeJS.ProcessEnv = {};
  for (const [k,v] of Object.entries(process.env)) if (allow.has(k.toLowerCase()) && v !== undefined) env[k] = v;
  env.TEMP = tempDir; env.TMP = tempDir; env.NO_COLOR = '1'; env.RUST_LOG = 'off';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'; env.DISABLE_AUTOUPDATER = '1';
  return env;
}
