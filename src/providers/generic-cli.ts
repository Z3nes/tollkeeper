// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import path from 'node:path';
import type { CatalogEffort } from '../config.ts';
import { t } from '../i18n/index.ts';
import { runProcess } from '../process.ts';
import { SafeError } from '../security.ts';
import type { CheckResult } from './qualification.ts';
import { isQualified, loadRegistry, observeExecutable } from './versions.ts';
import type { ProviderModelFamily, ProviderPlugin, ProviderStreamEvent } from './plugin.ts';

export interface GenericCliManifest {
  schemaVersion: 1;
  kind: 'generic-cli';
  id: string;
  displayName: string;
  /** Disabled by default for community examples; must be explicitly enabled AND qualified before taking a role. */
  enabled: boolean;
  /** Human-readable status banner (e.g. "community / not qualified"). */
  status: string;
  command: string;
  /** Template tokens supported: {model}, {effort}, {promptFile}, {mcpConfig}, {cwd}. */
  argsTemplate: string[];
  promptDelivery: 'stdin' | 'file';
  outputFormat: 'jsonl' | 'text';
  mcpConfigInjection: {
    method: 'flag' | 'env' | 'none';
    flag?: string;
    envVar?: string;
  };
  modelFlag?: string;
  effortFlag?: string;
  donePattern?: string;
  errorPattern?: string;
  versionArgs?: string[];
  helpArgs?: string[];
  requiredHelpFlags?: string[];
  quotaSource?: 'none' | 'custom';
  allowedChildImages?: string[];
  models: { family: string; efforts: CatalogEffort[]; models: string[] }[];
}

const SAFE_ID = /^[a-z][a-z0-9-]{1,40}$/;
const RESERVED_IDS = new Set(['codex', 'claude', 'antigravity', 'antigravity-claude', 'antigravity-gemini', 'auto']);

export function validateGenericCliManifest(raw: unknown): GenericCliManifest {
  const fail = (detail: string): never => {
    throw new SafeError('PROVIDER_MANIFEST_INVALID', t('provider.generic.invalidManifest', { detail }));
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('root must be an object');
  const m = raw as Record<string, unknown>;
  if (m.schemaVersion !== 1 || m.kind !== 'generic-cli') fail('schemaVersion=1 and kind="generic-cli" required');
  if (typeof m.id !== 'string' || !SAFE_ID.test(m.id) || RESERVED_IDS.has(m.id)) fail('invalid or reserved provider id');
  if (typeof m.displayName !== 'string' || !m.displayName.trim()) fail('displayName required');
  if (typeof m.enabled !== 'boolean') fail('enabled must be boolean');
  if (typeof m.status !== 'string' || !m.status.trim()) fail('status required');
  if (typeof m.command !== 'string' || !path.isAbsolute(m.command) || !/\.exe$/i.test(m.command)) {
    fail('command must be an absolute .exe path (shell scripts are refused)');
  }
  if (!Array.isArray(m.argsTemplate) || m.argsTemplate.some(a => typeof a !== 'string')) {
    fail('argsTemplate must be a string array');
  }
  if (m.promptDelivery !== 'stdin' && m.promptDelivery !== 'file') fail('promptDelivery must be "stdin" or "file"');
  if (m.outputFormat !== 'jsonl' && m.outputFormat !== 'text') fail('outputFormat must be "jsonl" or "text"');
  const mcp = m.mcpConfigInjection as Record<string, unknown> | undefined;
  if (!mcp || typeof mcp !== 'object' || !['flag', 'env', 'none'].includes(String(mcp.method))) {
    throw new SafeError('PROVIDER_MANIFEST_INVALID', t('provider.generic.invalidManifest', { detail: 'mcpConfigInjection.method must be "flag", "env", or "none"' }));
  }
  if (mcp.method === 'flag' && (typeof mcp.flag !== 'string' || !mcp.flag.startsWith('-'))) {
    fail('mcpConfigInjection.flag is required when method is "flag"');
  }
  if (mcp.method === 'env' && (typeof mcp.envVar !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(mcp.envVar))) {
    fail('mcpConfigInjection.envVar is required when method is "env"');
  }
  if (!Array.isArray(m.models) || !m.models.length) fail('models must be a non-empty array');
  for (const fam of m.models as Record<string, unknown>[]) {
    if (!fam || typeof fam.family !== 'string' || !Array.isArray(fam.efforts) || !Array.isArray(fam.models) || !fam.models.length) {
      fail('each model family requires family, efforts, and models');
    }
  }
  // Security invariant: generic-cli providers can NEVER claim os-sandbox mode.
  if ('sandboxMode' in m && m.sandboxMode !== 'host-only') {
    fail('generic-cli providers must run in host-only sandbox mode');
  }
  return m as unknown as GenericCliManifest;
}

export function loadGenericCliManifest(manifestPath: string): GenericCliManifest {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  return validateGenericCliManifest(parsed);
}

/**
 * Gate check before a generic-cli provider may be assigned to any role (CEO, Worker, Reviewer).
 * Enforces: manifest enabled AND binary hash qualified in `.state/provider-versions.json`.
 */
export function assertGenericProviderAdmitted(
  manifest: GenericCliManifest,
  projectRoot: string,
  version: string | null,
  sha256: string | null,
): void {
  if (!manifest.enabled) {
    throw new SafeError('PROVIDER_DISABLED', t('provider.generic.disabled', { id: manifest.id }));
  }
  const registry = loadRegistry(projectRoot);
  if (!version || !sha256 || !isQualified(registry, manifest.id, 'native-worker-hosttool', version, sha256, 'offline')) {
    throw new SafeError('PREFLIGHT_PROVIDER_UNQUALIFIED', t('provider.generic.notQualified', { id: manifest.id }));
  }
}

export function createGenericCliPlugin(manifest: GenericCliManifest): ProviderPlugin {
  const doneRe = manifest.donePattern ? new RegExp(manifest.donePattern, 'i') : null;
  const errRe = manifest.errorPattern ? new RegExp(manifest.errorPattern, 'i') : null;
  const exeBase = path.basename(manifest.command).toLowerCase();
  const allowedChildImages = [...new Set([exeBase, 'node.exe', ...(manifest.allowedChildImages ?? []).map(s => s.toLowerCase())])];

  return {
    id: manifest.id,
    displayName: manifest.displayName,
    builtin: false,
    // Generic CLI providers always obey host-only sandbox and MCP host-tools-only surface.
    toolSurface: 'mcp-host-only',
    sandboxMode: 'host-only',
    quotaSource: manifest.quotaSource ?? 'none',
    supportedSurfaces: ['native-readonly', 'native-worker-hosttool'],
    processOwnership: {
      jobObjectRequired: true,
      allowedChildImages,
      coexistenceStrict: true,
    },

    async detect(_config, scratch, signal) {
      return observeExecutable(manifest.command, scratch, { signal });
    },

    buildHeadlessLaunch({ executable, cwd, prompt, model, effort, mcpConfigPath, scratchDir }) {
      let promptFile = '';
      if (manifest.promptDelivery === 'file') {
        fs.mkdirSync(scratchDir, { recursive: true });
        promptFile = path.join(scratchDir, 'prompt.txt');
        fs.writeFileSync(promptFile, prompt, 'utf8');
      }

      const args: string[] = [];
      for (const rawArg of manifest.argsTemplate) {
        const expanded = rawArg
          .replaceAll('{model}', model)
          .replaceAll('{effort}', effort ?? '')
          .replaceAll('{promptFile}', promptFile)
          .replaceAll('{mcpConfig}', mcpConfigPath ?? '')
          .replaceAll('{cwd}', cwd);
        if (expanded.length > 0) args.push(expanded);
      }

      if (manifest.modelFlag && !manifest.argsTemplate.some(a => a.includes('{model}'))) {
        args.push(manifest.modelFlag, model);
      }
      if (manifest.effortFlag && effort && effort !== 'n/a' && !manifest.argsTemplate.some(a => a.includes('{effort}'))) {
        args.push(manifest.effortFlag, effort);
      }
      const env: Record<string, string> = {};
      if (mcpConfigPath) {
        if (manifest.mcpConfigInjection.method === 'flag' && manifest.mcpConfigInjection.flag && !manifest.argsTemplate.some(a => a.includes('{mcpConfig}'))) {
          args.push(manifest.mcpConfigInjection.flag, mcpConfigPath);
        } else if (manifest.mcpConfigInjection.method === 'env' && manifest.mcpConfigInjection.envVar) {
          env[manifest.mcpConfigInjection.envVar] = mcpConfigPath;
        }
      }

      return {
        executable,
        args,
        cwd,
        ...(manifest.promptDelivery === 'stdin' ? { stdin: prompt } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };
    },

    parseOutputLine(line: string): ProviderStreamEvent | null {
      const trimmed = line.trim();
      if (!trimmed) return null;
      if (manifest.outputFormat === 'jsonl') {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const text = typeof obj.text === 'string'
            ? obj.text
            : typeof obj.message === 'string'
              ? obj.message
              : typeof obj.result === 'string'
                ? obj.result
                : undefined;
          if (obj.type === 'error' || obj.is_error === true || (errRe && text && errRe.test(text))) {
            return { kind: 'error', text: text ?? trimmed, raw: obj };
          }
          if (obj.type === 'done' || obj.type === 'result' || (doneRe && text && doneRe.test(text))) {
            return { kind: 'done', text, raw: obj };
          }
          if (obj.type === 'tool_call') {
            return { kind: 'tool_call', raw: obj };
          }
          return { kind: 'message', text: text ?? trimmed, raw: obj };
        } catch {
          if (errRe?.test(trimmed)) return { kind: 'error', text: trimmed };
          if (doneRe?.test(trimmed)) return { kind: 'done', text: trimmed };
          return { kind: 'progress', text: trimmed };
        }
      }
      // Text output mode
      if (errRe?.test(trimmed)) return { kind: 'error', text: trimmed };
      if (doneRe?.test(trimmed)) return { kind: 'done', text: trimmed };
      return { kind: 'message', text: trimmed };
    },

    discoverModels(): ProviderModelFamily[] {
      return manifest.models.map(f => ({
        family: f.family,
        efforts: [...f.efforts],
        models: [...f.models],
      }));
    },

    qualification: {
      supportsLiveSmoke: true,
      async runOfflineChecks(executable, scratch, signal): Promise<CheckResult[]> {
        const results: CheckResult[] = [];
        const obs = await observeExecutable(executable, scratch, { signal });
        results.push({
          id: 'identity',
          passed: Boolean(obs.version && obs.sha256),
          code: obs.version && obs.sha256 ? null : 'EXECUTABLE_UNAVAILABLE',
          detail: { hasVersion: Boolean(obs.version), hasSha256: Boolean(obs.sha256) },
        });
        const required = manifest.requiredHelpFlags ?? [];
        if (required.length) {
          const helpRes = await runProcess({
            executable,
            args: manifest.helpArgs ?? ['--help'],
            cwd: scratch,
            timeoutMs: 15_000,
            signal,
            maxOutputBytes: 1024 * 1024,
          });
          const text = helpRes.stdout + '\n' + helpRes.stderr;
          const missing = required.filter(f => !text.includes(f)).length;
          results.push({
            id: 'cli-surface',
            passed: helpRes.exitCode === 0 && missing === 0,
            code: helpRes.exitCode !== 0 ? 'HELP_FAILED' : missing > 0 ? 'CAPABILITY_MISSING' : null,
            detail: { required: required.length, missing },
          });
        }
        return results;
      },
    },
  };
}
