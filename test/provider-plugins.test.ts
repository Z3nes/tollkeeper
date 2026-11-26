// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT, defaults } from '../src/config.ts';
import {
  BUILTIN_PROVIDER_PLUGINS,
  antigravityPlugin,
  claudePlugin,
  codexPlugin,
  getBuiltinProviderPlugin,
} from '../src/providers/builtin-plugins.ts';
import {
  assertGenericProviderAdmitted,
  createGenericCliPlugin,
  loadGenericCliManifest,
  validateGenericCliManifest,
} from '../src/providers/generic-cli.ts';

test('built-in providers implement the ProviderPlugin interface with expected sandbox & tool rules', () => {
  assert.equal(BUILTIN_PROVIDER_PLUGINS.length, 3);
  assert.equal(codexPlugin.sandboxMode, 'os-sandbox');
  assert.equal(codexPlugin.toolSurface, 'native-allowed');
  assert.equal(codexPlugin.quotaSource, 'codexbar');
  assert.equal(codexPlugin.processOwnership.jobObjectRequired, true);

  assert.equal(claudePlugin.sandboxMode, 'host-only');
  assert.equal(claudePlugin.toolSurface, 'mcp-host-only');
  assert.equal(antigravityPlugin.sandboxMode, 'host-only');
  assert.equal(antigravityPlugin.toolSurface, 'mcp-host-only');

  assert.equal(getBuiltinProviderPlugin('antigravity-gemini')?.id, 'antigravity');
  assert.equal(getBuiltinProviderPlugin('codex')?.id, 'codex');
  assert.ok(codexPlugin.discoverModels(defaults).length > 0);
  assert.ok(claudePlugin.discoverModels(defaults).length > 0);
  assert.ok(antigravityPlugin.discoverModels(defaults).length > 0);
});

test('shipped community example manifests parse cleanly, are disabled by default, and marked community / not qualified', () => {
  for (const name of ['gemini-cli.example.json', 'ollama-local.example.json']) {
    const file = path.join(PROJECT, 'providers', name);
    assert.ok(fs.existsSync(file), `missing ${name}`);
    const manifest = loadGenericCliManifest(file);
    assert.equal(manifest.enabled, false, `${name} must be disabled by default`);
    assert.match(manifest.status, /community/i);
    assert.match(manifest.status, /not qualified/i);

    const plugin = createGenericCliPlugin(manifest);
    assert.equal(plugin.sandboxMode, 'host-only');
    assert.equal(plugin.toolSurface, 'mcp-host-only');
    assert.equal(plugin.processOwnership.jobObjectRequired, true);
    assert.ok(plugin.discoverModels(defaults).length > 0);
  }
});

test('generic-cli rejects invalid manifests, shell scripts, and os-sandbox claims', () => {
  const base = loadGenericCliManifest(path.join(PROJECT, 'providers', 'ollama-local.example.json'));
  assert.throws(() => validateGenericCliManifest({ ...base, command: 'ollama.cmd' }), { code: 'PROVIDER_MANIFEST_INVALID' });
  assert.throws(() => validateGenericCliManifest({ ...base, command: 'relative/agent.exe' }), { code: 'PROVIDER_MANIFEST_INVALID' });
  assert.throws(() => validateGenericCliManifest({ ...base, id: 'codex' }), { code: 'PROVIDER_MANIFEST_INVALID' });
  assert.throws(() => validateGenericCliManifest({ ...base, sandboxMode: 'os-sandbox' }), { code: 'PROVIDER_MANIFEST_INVALID' });
});

test('generic-cli refuses disabled or unqualified providers before role assignment', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-gen-'));
  try {
    const manifest = loadGenericCliManifest(path.join(PROJECT, 'providers', 'gemini-cli.example.json'));
    assert.throws(() => assertGenericProviderAdmitted(manifest, tmp, '1.0.0', 'a'.repeat(64)), { code: 'PROVIDER_DISABLED' });

    const enabled = { ...manifest, enabled: true };
    assert.throws(() => assertGenericProviderAdmitted(enabled, tmp, '1.0.0', 'a'.repeat(64)), { code: 'PREFLIGHT_PROVIDER_UNQUALIFIED' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('generic-cli streaming output parser handles jsonl and text formats and launches stdin/file prompts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-launch-'));
  try {
    const gemini = createGenericCliPlugin(loadGenericCliManifest(path.join(PROJECT, 'providers', 'gemini-cli.example.json')));
    const gLaunch = gemini.buildHeadlessLaunch({
      executable: 'C:/Tools/gemini.exe',
      cwd: tmp,
      prompt: 'Fix the bug',
      model: 'gemini-2.5-pro',
      mcpConfigPath: path.join(tmp, 'mcp.json'),
      scratchDir: tmp,
    });
    assert.ok(gLaunch.args.includes('--mcp-config'));
    assert.ok(fs.existsSync(path.join(tmp, 'prompt.txt')));
    assert.equal(gemini.parseOutputLine('{"type":"result","result":"ok"}')?.kind, 'done');
    assert.equal(gemini.parseOutputLine('{"type":"error","message":"boom"}')?.kind, 'error');

    const ollama = createGenericCliPlugin(loadGenericCliManifest(path.join(PROJECT, 'providers', 'ollama-local.example.json')));
    const oLaunch = ollama.buildHeadlessLaunch({
      executable: 'C:/Tools/ollama-agent.exe',
      cwd: tmp,
      prompt: 'Fix the bug',
      model: 'qwen2.5-coder:32b',
      mcpConfigPath: path.join(tmp, 'mcp.json'),
      scratchDir: tmp,
    });
    assert.equal(oLaunch.stdin, 'Fix the bug');
    assert.equal(oLaunch.env?.TOLLKEEPER_MCP_CONFIG, path.join(tmp, 'mcp.json'));
    assert.equal(ollama.parseOutputLine('DONE all checks passed')?.kind, 'done');
    assert.equal(ollama.parseOutputLine('ERROR: model not loaded')?.kind, 'error');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
