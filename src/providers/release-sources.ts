// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * Where "latest released version" comes from, per provider. Only a provider's official distribution channel belongs
 * here, and only a bare version number is ever taken from it (UpdateChecks validates and caches the answer).
 * A provider without a verified channel has no source: its update check is simply unknown, which blocks nothing.
 * These lookups read public metadata; they download no binary and send no project or account information.
 */
import type {ReleaseSource,VersionedProvider} from './versions.ts';

/** The npm registry's own "latest" dist-tag document for one package. */
export function npmLatest(packageName:string,fetcher:typeof fetch=fetch):ReleaseSource {
  if(!/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(packageName))throw new Error('invalid package name');
  return async signal=>{
    const response=await fetcher('https://registry.npmjs.org/'+packageName.replace('/','%2f')+'/latest',{signal,redirect:'error',headers:{accept:'application/json'}});
    if(!response.ok)throw new Error('registry status');
    const body=await response.json() as {version?:unknown};
    if(typeof body?.version!=='string')throw new Error('registry shape');
    return body.version;
  };
}
/**
 * Codex CLI is distributed as @openai/codex and Claude Code is published on npm as @anthropic-ai/claude-code.
 * Antigravity CLI (`agy`) has its own updater without a documented check-only latest endpoint, so it has no source yet.
 */
export const RELEASE_SOURCES:Partial<Record<VersionedProvider,ReleaseSource>>={
  codex:npmLatest('@openai/codex'),
  claude:npmLatest('@anthropic-ai/claude-code'),
};
