// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import type { Config, CatalogEffort } from '../config.ts';
import type { ProviderQualifier, CheckResult } from './qualification.ts';
import type { Candidate, Surface } from './versions.ts';

export type ProviderToolSurface = 'mcp-host-only' | 'native-allowed';
export type ProviderSandboxMode = 'os-sandbox' | 'host-only';
export type ProviderQuotaSource = 'codexbar' | 'none' | 'custom';

export interface ProviderModelFamily {
  family: string;
  efforts: CatalogEffort[];
  models: string[];
}

export interface ProviderProcessOwnership {
  /** Windows Job Object is always required for Host-managed execution. */
  jobObjectRequired: true;
  /** Child executable basenames (lowercase) permitted under this provider's Job Object. */
  allowedChildImages: readonly string[];
  /** Whether the provider must never touch unrelated user-launched sessions. */
  coexistenceStrict: true;
}

export interface ProviderStreamEvent {
  kind: 'message' | 'tool_call' | 'done' | 'error' | 'progress';
  text?: string;
  code?: string;
  raw?: unknown;
}

export interface ProviderSessionLaunch {
  executable: string;
  args: string[];
  cwd: string;
  stdin?: string;
  env?: Record<string, string>;
}

export interface ProviderPlugin {
  readonly id: string;
  readonly displayName: string;
  readonly builtin: boolean;
  readonly toolSurface: ProviderToolSurface;
  readonly sandboxMode: ProviderSandboxMode;
  readonly quotaSource: ProviderQuotaSource;
  readonly supportedSurfaces: readonly Surface[];
  readonly processOwnership: ProviderProcessOwnership;

  /** Locate executable, observe --version and SHA-256. Never mutates installations. */
  detect(config: Config, scratch: string, signal?: AbortSignal): Promise<Candidate>;

  /** Build headless command launch specification for a prompt & role. */
  buildHeadlessLaunch(input: {
    executable: string;
    cwd: string;
    prompt: string;
    model: string;
    effort?: string;
    mcpConfigPath?: string;
    schemaPath?: string;
    scratchDir: string;
  }): ProviderSessionLaunch;

  /** Streaming output line parser emitting normalized Tollkeeper events. */
  parseOutputLine(line: string): ProviderStreamEvent | null;

  /** Model discovery: returns family + effort groupings from config or CLI. */
  discoverModels(config: Config): ProviderModelFamily[];

  /** Qualification suite: offline checks + optional live smoke metadata. */
  qualification: {
    qualifier?: ProviderQualifier;
    runOfflineChecks?: (executable: string, scratch: string, signal?: AbortSignal) => Promise<CheckResult[]>;
    supportsLiveSmoke: boolean;
  };
}
