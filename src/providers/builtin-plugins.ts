// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import path from 'node:path';
import type { Config, CatalogEffort } from '../config.ts';
import { antigravityQualifier, claudeQualifier, codexQualifier } from './qualification.ts';
import { observeExecutable } from './versions.ts';
import type { ProviderModelFamily, ProviderPlugin, ProviderStreamEvent } from './plugin.ts';

function groupCatalogEntries(entries: { model: string; efforts: CatalogEffort[] }[] | undefined): ProviderModelFamily[] {
  if (!entries?.length) return [];
  const byFamily = new Map<string, { efforts: Set<CatalogEffort>; models: string[] }>();
  for (const e of entries) {
    const family = e.model.replace(/-(low|medium|high|xhigh|max|ultra)$/i, '');
    const slot = byFamily.get(family) ?? { efforts: new Set<CatalogEffort>(), models: [] };
    for (const ef of e.efforts) slot.efforts.add(ef);
    slot.models.push(e.model);
    byFamily.set(family, slot);
  }
  return [...byFamily.entries()].map(([family, v]) => ({
    family,
    efforts: [...v.efforts],
    models: v.models,
  }));
}

function parseJsonlEvent(line: string): ProviderStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'error' || obj.is_error === true) {
      return { kind: 'error', text: String(obj.message ?? obj.error ?? trimmed), code: typeof obj.code === 'string' ? obj.code : undefined, raw: obj };
    }
    if (type === 'result' || type === 'turn.completed' || type === 'done') {
      return { kind: 'done', text: typeof obj.result === 'string' ? obj.result : undefined, raw: obj };
    }
    if (type.includes('tool') || type === 'item.completed') {
      return { kind: 'tool_call', raw: obj };
    }
    if (typeof obj.text === 'string' || typeof obj.message === 'string') {
      return { kind: 'message', text: String(obj.text ?? obj.message), raw: obj };
    }
    return { kind: 'progress', raw: obj };
  } catch {
    return { kind: 'progress', text: trimmed };
  }
}

export const codexPlugin: ProviderPlugin = {
  id: 'codex',
  displayName: 'OpenAI Codex CLI',
  builtin: true,
  toolSurface: 'native-allowed',
  sandboxMode: 'os-sandbox',
  quotaSource: 'codexbar',
  supportedSurfaces: ['toolless-exec', 'native-exec'],
  processOwnership: {
    jobObjectRequired: true,
    allowedChildImages: ['codex.exe', 'node.exe', 'git.exe', 'cmd.exe', 'conhost.exe'],
    coexistenceStrict: true,
  },
  detect: (config, scratch, signal) => observeExecutable(config.executables.codex, scratch, { signal }),
  buildHeadlessLaunch: ({ executable, cwd, prompt, model, effort, schemaPath }) => ({
    executable,
    cwd,
    stdin: prompt,
    args: [
      '--no-daemon',
      'exec',
      '--strict-config',
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '--skip-git-repo-check',
      '--json',
      '--color', 'never',
      '--model', model,
      ...(effort && effort !== 'n/a' ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      '--cd', cwd,
      ...(schemaPath ? ['--output-schema', schemaPath] : []),
      '-',
    ],
  }),
  parseOutputLine: parseJsonlEvent,
  discoverModels: (config) => groupCatalogEntries(config.modelCatalog.codex),
  qualification: {
    qualifier: codexQualifier,
    supportsLiveSmoke: true,
  },
};

export const claudePlugin: ProviderPlugin = {
  id: 'claude',
  displayName: 'Anthropic Claude Code',
  builtin: true,
  toolSurface: 'mcp-host-only',
  sandboxMode: 'host-only',
  quotaSource: 'codexbar',
  supportedSurfaces: ['native-readonly', 'native-worker-hosttool'],
  processOwnership: {
    jobObjectRequired: true,
    allowedChildImages: ['claude.exe', 'node.exe'],
    coexistenceStrict: true,
  },
  detect: (config, scratch, signal) => observeExecutable(config.executables.claude, scratch, { signal }),
  buildHeadlessLaunch: ({ executable, cwd, prompt, model, effort, mcpConfigPath }) => ({
    executable,
    cwd,
    stdin: prompt,
    args: [
      '--print',
      '--restricted',
      '--safe-mode',
      '--no-chrome',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--tools', '',
      '--strict-mcp-config',
      ...(mcpConfigPath ? ['--mcp-config', mcpConfigPath] : []),
      '--output-format', 'stream-json',
      '--verbose',
      '--model', model,
      ...(effort && effort !== 'n/a' ? ['--effort', effort] : []),
    ],
  }),
  parseOutputLine: parseJsonlEvent,
  discoverModels: (config) => groupCatalogEntries(config.modelCatalog.claude),
  qualification: {
    qualifier: claudeQualifier,
    supportsLiveSmoke: true,
  },
};

export const antigravityPlugin: ProviderPlugin = {
  id: 'antigravity',
  displayName: 'Google Antigravity CLI',
  builtin: true,
  toolSurface: 'mcp-host-only',
  sandboxMode: 'host-only',
  quotaSource: 'codexbar',
  supportedSurfaces: ['native-readonly', 'native-worker-hosttool'],
  processOwnership: {
    jobObjectRequired: true,
    allowedChildImages: ['agy.exe', 'node.exe'],
    coexistenceStrict: true,
  },
  detect: (config, scratch, signal) => observeExecutable(config.executables.antigravity, scratch, { signal }),
  buildHeadlessLaunch: ({ executable, cwd, prompt, model, effort, scratchDir }) => ({
    executable,
    cwd,
    stdin: prompt,
    args: [
      '--print',
      '--disable-slash-commands',
      '--output-format', 'json',
      '--model', model,
      ...(effort && effort !== 'n/a' ? ['--effort', effort] : []),
      '--add-dir', path.resolve(cwd),
      '--settings', path.join(scratchDir, 'agy-settings.json'),
    ],
  }),
  parseOutputLine: parseJsonlEvent,
  discoverModels: (config) => [
    ...groupCatalogEntries(config.modelCatalog['antigravity-gemini']),
    ...groupCatalogEntries(config.modelCatalog['antigravity-claude']),
  ],
  qualification: {
    qualifier: antigravityQualifier,
    supportsLiveSmoke: true,
  },
};

export const BUILTIN_PROVIDER_PLUGINS: readonly ProviderPlugin[] = [
  codexPlugin,
  claudePlugin,
  antigravityPlugin,
];

export function getBuiltinProviderPlugin(id: string): ProviderPlugin | null {
  const norm = id.startsWith('antigravity-') ? 'antigravity' : id;
  return BUILTIN_PROVIDER_PLUGINS.find(p => p.id === norm) ?? null;
}
