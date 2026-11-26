// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * How the Host starts a native Codex session: `codex exec --json` with the provider's own coding tools.
 *
 * Nothing here narrows the coding surface: shell, unified exec, apply_patch and the CLI's own tool composition stay on.
 * What is turned off is everything that is not a coding tool or that would act outside the Host's control: plugins and
 * apps (measured: they make the unsandboxed CLI process run network git at startup), sub-agents (their sessions would
 * bypass Host budgets and audit), hooks, remote control, browser and computer use, image generation, memories and goals.
 * User configuration, rules, project docs and MCP servers are never loaded.
 */
import path from 'node:path';
import {SafeError} from '../security.ts';
import {assertEffort} from '../routing.ts';
import type {Effort} from '../types.ts';
import {CEO_PROFILE,NATIVE_PROFILES,REVIEW_PROFILE} from './sandbox-profile.ts';

export const NATIVE_DISABLED_FEATURES=['plugins','apps','remote_control','skill_search','tool_suggest','memories','multi_agent','multi_agent_v2','hooks',
  'browser_use','browser_use_external','computer_use','image_generation','goals'] as const;
export interface NativeExecRequest {
  model:string;effort:Effort;workspace:string;
  /** Output of workspaceSettings(): the sandbox profile is not optional and is checked again here. */
  sandboxSettings:string[];
  /** Resume an earlier persistent session of the same workspace. Mutually exclusive with ephemeral. */
  resumeThreadId?:string;
  /** true: nothing about the session is persisted by the CLI, so it cannot be resumed. */
  ephemeral:boolean;
  /** Rehearsal only: a host-owned loopback provider. Never set for a live session. */
  loopbackProviderPort?:number;
  /** Absolute path of a Host-written JSON Schema for the final message (`--output-schema`). The Host still parses the result itself. */
  outputSchemaFile?:string;
}
/** The profile the settings select: exactly one of the two native profiles, with root denial and no network, or an error. */
export function selectedProfile(s:string[]):typeof NATIVE_PROFILES[number] {
  const chosen=s.filter(v=>v.startsWith('default_permissions=')).map(v=>JSON.parse(v.slice('default_permissions='.length)));
  const profile=chosen.length===1?NATIVE_PROFILES.find(p=>p===chosen[0]):undefined;
  if(!profile||!s.includes('windows.sandbox="mxc"')||!s.includes('approval_policy="never"')||!s.includes('permissions.'+profile+'.network.enabled=false')||
    !s.some(v=>v.startsWith('permissions.'+profile+'.filesystem={ ":root" = "deny"'))||s.some(v=>/^(sandbox_mode|sandbox_workspace_write)[.=]/.test(v)||/danger|bypass/i.test(v)))
    throw new SafeError('SANDBOX_BACKEND_REQUIRED',t("errors.SANDBOX_BACKEND_REQUIRED"));
  return profile;
}
export function nativeExecArgs(request:NativeExecRequest):string[] {
  assertEffort('codex',request.model,request.effort);
  const s=request.sandboxSettings,profile=selectedProfile(s);
  if(!path.isAbsolute(request.workspace))throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.5"));
  // A review session must see the workspace as read-only, whatever else the settings say.
  if(profile===REVIEW_PROFILE&&!s.some(v=>v.startsWith('permissions.'+REVIEW_PROFILE+'.filesystem=')&&v.includes(JSON.stringify(path.win32.resolve(request.workspace).split(path.win32.sep).join('/'))+' = "read"')))
    throw new SafeError('SANDBOX_BACKEND_REQUIRED',t("errors.SANDBOX_BACKEND_REQUIRED.2"));
  // A CEO session works in its own experiment copy, which the profile makes writable; it never runs in a Worker workspace read-only.
  if(profile===CEO_PROFILE&&!s.some(v=>v.startsWith('permissions.'+CEO_PROFILE+'.filesystem=')&&v.includes(JSON.stringify(path.win32.resolve(request.workspace).split(path.win32.sep).join('/'))+' = "write"')))
    throw new SafeError('SANDBOX_BACKEND_REQUIRED',t("errors.SANDBOX_BACKEND_REQUIRED.3"));
  if(request.outputSchemaFile!==undefined&&(!path.isAbsolute(request.outputSchemaFile)||/["\x00-\x1f]/.test(request.outputSchemaFile)))throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.6"));
  if(request.resumeThreadId!==undefined&&(request.ephemeral||!/^[0-9a-zA-Z_-]{8,80}$/.test(request.resumeThreadId)))throw new SafeError('RESUME_INVALID',t("errors.RESUME_INVALID"));
  const port=request.loopbackProviderPort;
  if(port!==undefined&&(!Number.isInteger(port)||port<1||port>65535))throw new SafeError('PROVIDER_INVALID',t("errors.PROVIDER_INVALID"));
  const settings=[...s,'model_reasoning_effort='+JSON.stringify(request.effort),'web_search="disabled"',
    ...(port===undefined?['forced_login_method="chatgpt"','model_provider="openai"']:['openai_base_url="http://127.0.0.1:'+port+'/v1"'])];
  const resume=request.resumeThreadId!==undefined;
  // `exec resume` takes neither --cd nor --color: it runs in the process working directory, which the Host sets to the workspace.
  return ['--no-daemon','exec',...(resume?['resume',request.resumeThreadId!]:[]),'--json','--skip-git-repo-check','--ignore-user-config','--ignore-rules','--strict-config',
    ...(request.ephemeral?['--ephemeral']:[]),...(request.outputSchemaFile?['--output-schema',request.outputSchemaFile]:[]),...(resume?[]:['--color','never','--cd',request.workspace]),'--model',request.model,
    ...settings.flatMap(v=>['-c',v]),...NATIVE_DISABLED_FEATURES.flatMap(f=>['--disable',f]),'-'];
}
