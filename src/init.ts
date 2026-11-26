// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE_NAME, PRODUCT_NAME } from './brand.ts';
import { PROJECT, defaults } from './config.ts';
import type { Config } from './config.ts';
import { t } from './i18n/index.ts';
import { SafeError, confined } from './security.ts';

export type DetectableExecutable = 'codex' | 'claude' | 'codexbar' | 'antigravity';

export interface DetectedExecutable {
  id: DetectableExecutable;
  detected: boolean;
  path: string;
  source: 'where' | 'known-location' | 'placeholder';
}

export interface InitOptions {
  projectRoot?: string;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  whereLookup?: (binary: string) => string[];
}

export interface InitResult {
  configPath: string;
  written: boolean;
  detected: Record<DetectableExecutable, DetectedExecutable>;
  lines: string[];
}

function normalizeExePath(raw: string): string {
  return path.resolve(raw).replaceAll('\\', '/');
}

export function defaultWhereLookup(binary: string): string[] {
  if (process.platform !== 'win32') return [];
  const whereExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe');
  if (!fs.existsSync(whereExe)) return [];
  try {
    const res = spawnSync(whereExe, [binary], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status !== 0 || !res.stdout) return [];
    return res.stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(s => s.length > 0 && /\.exe$/i.test(s));
  } catch {
    return [];
  }
}

export function knownInstallLocations(id: DetectableExecutable, env: NodeJS.ProcessEnv = process.env): string[] {
  const userProfile = env.USERPROFILE ?? '';
  const localAppData = env.LOCALAPPDATA ?? (userProfile ? path.join(userProfile, 'AppData', 'Local') : '');
  const appData = env.APPDATA ?? (userProfile ? path.join(userProfile, 'AppData', 'Roaming') : '');
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';

  const candidates: string[] = [];
  if (id === 'codex') {
    if (appData) {
      candidates.push(
        path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
        path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      );
    }
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'Codex', 'codex.exe'));
    }
    candidates.push(path.join(programFiles, 'Codex', 'codex.exe'));
  } else if (id === 'claude') {
    if (userProfile) {
      candidates.push(path.join(userProfile, '.local', 'bin', 'claude.exe'));
    }
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'Claude', 'claude.exe'));
    }
    candidates.push(path.join(programFiles, 'Claude', 'claude.exe'));
  } else if (id === 'codexbar') {
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'CodexBar', 'codexbar-cli.exe'));
    }
    candidates.push(path.join(programFiles, 'CodexBar', 'codexbar-cli.exe'));
  } else if (id === 'antigravity') {
    if (localAppData) {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'Antigravity', 'agy.exe'),
      );
    }
    candidates.push(path.join(programFiles, 'Antigravity', 'agy.exe'));
  }

  return candidates.filter(Boolean);
}

const BINARY_NAMES: Record<DetectableExecutable, string> = {
  codex: 'codex.exe',
  claude: 'claude.exe',
  codexbar: 'codexbar-cli.exe',
  antigravity: 'agy.exe',
};

export function detectExecutable(
  id: DetectableExecutable,
  options: Pick<InitOptions, 'env' | 'existsSync' | 'whereLookup'> = {},
): DetectedExecutable {
  const exists = options.existsSync ?? fs.existsSync;
  const where = options.whereLookup ?? defaultWhereLookup;

  for (const candidate of where(BINARY_NAMES[id])) {
    if (exists(candidate)) {
      return { id, detected: true, path: normalizeExePath(candidate), source: 'where' };
    }
  }
  for (const candidate of knownInstallLocations(id, options.env)) {
    if (exists(candidate)) {
      return { id, detected: true, path: normalizeExePath(candidate), source: 'known-location' };
    }
  }
  return {
    id,
    detected: false,
    path: defaults.executables[id],
    source: 'placeholder',
  };
}

export function buildInitialConfig(detected: Record<DetectableExecutable, DetectedExecutable>): Config {
  return {
    ...structuredClone(defaults),
    language: 'auto',
    projects: [],
    agentExclude: {},
    customProviders: [],
    executables: {
      codex: detected.codex.path,
      claude: detected.claude.path,
      codexbar: detected.codexbar.path,
      antigravity: detected.antigravity.path,
    },
  };
}

export function runInit(options: InitOptions = {}): InitResult {
  const root = path.resolve(options.projectRoot ?? PROJECT);
  const configPath = confined(root, CONFIG_FILE_NAME);
  const exists = options.existsSync ?? fs.existsSync;

  if (exists(configPath) && !options.force) {
    throw new SafeError('CONFIG_EXISTS', t('init.configExists', { path: configPath }));
  }

  const ids: DetectableExecutable[] = ['codex', 'claude', 'codexbar', 'antigravity'];
  const detected = {} as Record<DetectableExecutable, DetectedExecutable>;
  const lines: string[] = [t('init.title', { product: PRODUCT_NAME })];

  for (const id of ids) {
    const d = detectExecutable(id, options);
    detected[id] = d;
    lines.push(
      d.detected
        ? t('init.detected', { provider: id, path: d.path })
        : t('init.notDetected', { provider: id, path: d.path }),
    );
  }

  const config = buildInitialConfig(detected);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, configPath);

  lines.push(t('init.written', { path: configPath }));
  lines.push(t('init.nextSteps', { configFile: CONFIG_FILE_NAME }));

  return { configPath, written: true, detected, lines };
}
