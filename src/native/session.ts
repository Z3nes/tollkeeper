// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * One Host-controlled native Codex session: the real CLI with its own coding tools, in a prepared disposable workspace,
 * under the verified sandbox profile, with a deadline, cancellation and an observed process-tree shutdown.
 *
 * This module starts exactly what it is given. Whether the executable is qualified, whether a session may be spent and
 * whether the result is acceptable are decided by the pipeline around it. The only two modes are a live session on the
 * provider's subscription login, and a rehearsal against a host-owned loopback provider with an empty CLI home.
 */
import fs from 'node:fs';
import path from 'node:path';
import {SafeError,cliEnvironment} from '../security.ts';
import type {CatalogEffort} from '../config.ts';
import type {Effort,NativeProvider} from '../types.ts';
import {isAntigravityProvider} from '../types.ts';
import {assessAntigravityProcesses,runAntigravitySession} from './antigravity-session.ts';
import {assessClaudeProcesses,runClaudeSession} from './claude-session.ts';
import {nativeExecArgs} from './codex-exec.ts';
import {NativeEventCollector} from './exec-events.ts';
import type {NativeSessionEvidence} from './exec-events.ts';
import type {HostRunExecutor,HostRunLedgerEntry,HostRunSessionSummary} from './host-run.ts';
import {startNativeProcess} from './process.ts';
import {startProcessWatch} from './process-watch.ts';
import type {ProcessWatch} from './process-watch.ts';
import {ceoSettings,reviewSettings,workspaceEnvironment,workspaceSettings} from './sandbox-profile.ts';
import type {WorkspaceSandboxSpec} from './sandbox-profile.ts';

export interface ProcessObservation {image:string;depth:number;firstSeenMs:number;queryOk:boolean;isAppContainer:boolean;isSandboxed:boolean;error:number;
  /** Image of the parent process; the CLI itself for a direct child. */
  parentImage:string;
  /** Optional OS PID when available (used by Claude process policy to match registered host-run-mcp PIDs). */
  pid?:number;}
export interface NativeSessionRequest {
  provider?:NativeProvider;
  executable:string;
  /** Required when provider is 'claude' or Antigravity and profile !== 'review', so host_run uses MXC. */
  codexExecutable?:string;
  model:string;effort:CatalogEffort;
  sandbox:WorkspaceSandboxSpec;
  /** Directories of the tools a session may start, in PATH order. System32 is always first. */
  pathDirectories:string[];
  prompt:string;timeoutMs:number;signal:AbortSignal;
  mode:{kind:'live'}|{kind:'rehearsal';port:number;cliHome:string};
  ephemeral:boolean;resumeThreadId?:string;
  /** Called as soon as the CLI announces the session id, before any tool runs. */
  onThread?:(threadId:string)=>void;
  /** Host observation of every process that appears under the CLI, with its kernel token flags. */
  observeProcesses?:{script:string};
  /** 'review': the N4 Reviewer profile, workspace readable only. Default: the writable workspace profile. */
  profile?:'workspace'|'review'|'ceo';
  /** profile 'ceo' only: Host-prepared read-only inspection roots and the paths no root may touch (see ceoSettings). */
  ceo?:{inspect:string[];forbidden:string[]};
  /** Host bound on announced provider reconnects (see NativeEventCollector). null or absent: not bounded. */
  transientErrorLimit?:number|null;
  /** Host-written JSON Schema for the final message. */
  outputSchemaFile?:string;
  /** Parsed JSON Schema object (used by Claude `--json-schema`). */
  outputSchema?:Record<string,unknown>;
  /** Host-owned directory for per-run Claude config files (outside workspace). */
  claudeConfigDir?:string;
  /** Ledger callback for every Claude `host_run` call. */
  onHostRun?:(entry:HostRunLedgerEntry)=>void;
  /** Test-only executor override for `host_run`. */
  hostRunExecutor?:HostRunExecutor;
  /** Keep the unredacted final agent message up to this many bytes for a Host parser. */
  rawFinalMessageBytes?:number;
}
export interface NativeSessionResult {evidence:NativeSessionEvidence;durationMs:number;
  provider?:NativeProvider;
  /** Only when rawFinalMessageBytes was requested. Untrusted; never stored as evidence. */
  rawFinalMessage?:string|null;
  /** The Host saw the CLI process close. Nothing may be read from the workspace before this is true. */
  closed:boolean;processes:ProcessObservation[]|null;
  /** Claude sessions: counts per observed tool name. */
  toolUseCounts?:Record<string,number>;
  /** Claude sessions: true if Bash or PowerShell tool_use was ever observed in stream-json. */
  sawShellToolUse?:boolean;
  /** Claude Worker/CEO sessions: host_run call summary and bounded report tails. */
  hostRun?:HostRunSessionSummary;
  /** Claude Worker/CEO sessions: OS PIDs registered by our authenticated host-run-mcp server(s). */
  mcpPids?:number[];
  /** Read-only sessions: Host manifest unchanged check. */
  readOnlyUnchanged?:boolean;
  /** Concrete model ID reported by CLI stream-json metadata (e.g. Claude alias resolved at runtime). */
  resolvedModel?:string|null;}

/** Images the CLI itself starts outside the command sandbox. Everything else under it must carry a sandboxed token. */
export const HOST_SIDE_IMAGES=new Set(['conhost.exe','codex.exe','codex-code-mode-host.exe']);
/**
 * Measured: in a workspace that is a Git repository the CLI process runs its own Git (repository metadata), unsandboxed.
 * Commands a model asks for always arrive through a sandboxed shell, so an unsandboxed git.exe is accepted only when its
 * parent is the CLI or that same Git.
 */
const CLI_OWNED_GIT_PARENTS=new Set(['codex.exe','git.exe']);
export interface ProcessAssessment {observed:number;sandboxed:number;hostSide:number;unread:number;
  /** Images seen with a readable, non-sandboxed token that are not part of the CLI itself. Must be empty. */
  unexpectedUnsandboxed:string[];
  /** Populated for Claude sessions: sorted unique observed process image names (for audit visibility). */
  observedImages?:string[];}
export function assessProcesses(processes:ProcessObservation[]):ProcessAssessment {
  const result:ProcessAssessment={observed:processes.length,sandboxed:0,hostSide:0,unread:0,unexpectedUnsandboxed:[]};
  for(const p of processes){
    const image=String(p.image).toLowerCase();
    if(!p.queryOk){result.unread++;continue;}
    if(p.isSandboxed&&p.isAppContainer){result.sandboxed++;continue;}
    if(HOST_SIDE_IMAGES.has(image)||image==='git.exe'&&CLI_OWNED_GIT_PARENTS.has(String(p.parentImage).toLowerCase())){result.hostSide++;continue;}
    if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
  }
  return result;
}
export function assessSessionProcesses(processes:ProcessObservation[],provider:NativeProvider='codex',allowMcp=false,mcpPids?:readonly number[],sawShellToolUse=false):ProcessAssessment {
  if(provider==='claude')return assessClaudeProcesses(processes,{allowMcp,mcpPids,sawShellToolUse});
  if(isAntigravityProvider(provider))return assessAntigravityProcesses(processes,{allowMcp,mcpPids,sawShellToolUse});
  return assessProcesses(processes);
}
export function sessionEnvironment(request:Pick<NativeSessionRequest,'sandbox'|'pathDirectories'|'mode'>):NodeJS.ProcessEnv {
  const tools=workspaceEnvironment(request.sandbox,request.pathDirectories);
  if(request.mode.kind==='rehearsal')return {...tools,CODEX_HOME:request.mode.cliHome};
  // Live: the CLI keeps its own subscription login (never read by the Host), but tools still get the session scratch
  // for temp and caches, the fixed PATH, and nothing else from the user's environment.
  const login=cliEnvironment(tools.TEMP!),keep:NodeJS.ProcessEnv={};
  for(const [key,value] of Object.entries(login))if(!/^(path|pathext|temp|tmp)$/i.test(key))keep[key]=value;
  const {USERPROFILE:_u,HOME:_h,APPDATA:_a,LOCALAPPDATA:_l,CODEX_HOME:_c,...rest}=tools;
  return {...keep,...rest};
}
export async function runNativeSession(request:NativeSessionRequest):Promise<NativeSessionResult> {
  if(isAntigravityProvider(request.provider)){
    const profile=request.profile??'workspace';
    const outputSchema=request.outputSchema??(request.outputSchemaFile?JSON.parse(fs.readFileSync(request.outputSchemaFile,'utf8')) as Record<string,unknown>:undefined);
    const configDir=request.claudeConfigDir??path.join(request.sandbox.scratch,'agy-config-'+Date.now());
    return runAntigravitySession({
      provider:request.provider,
      executable:request.executable,
      codexExecutable:request.codexExecutable,
      model:request.model,
      effort:request.effort,
      profile,
      sandbox:request.sandbox,
      pathDirectories:request.pathDirectories,
      prompt:request.prompt,
      timeoutMs:request.timeoutMs,
      signal:request.signal,
      configDir,
      ceo:request.ceo,
      outputSchema,
      rawFinalMessageBytes:request.rawFinalMessageBytes,
      observeProcesses:request.observeProcesses,
      onHostRun:request.onHostRun,
      onSessionId:request.onThread,
      hostRunExecutor:request.hostRunExecutor,
    });
  }
  if(request.provider==='claude'){
    const profile=request.profile??'workspace';
    const outputSchema=request.outputSchema??(request.outputSchemaFile?JSON.parse(fs.readFileSync(request.outputSchemaFile,'utf8')) as Record<string,unknown>:undefined);
    const configDir=request.claudeConfigDir??path.join(request.sandbox.scratch,'claude-config-'+Date.now());
    return runClaudeSession({
      executable:request.executable,
      codexExecutable:request.codexExecutable,
      model:request.model,
      effort:request.effort,
      profile,
      sandbox:request.sandbox,
      pathDirectories:request.pathDirectories,
      prompt:request.prompt,
      timeoutMs:request.timeoutMs,
      signal:request.signal,
      configDir,
      ceo:request.ceo,
      outputSchema,
      rawFinalMessageBytes:request.rawFinalMessageBytes,
      observeProcesses:request.observeProcesses,
      onHostRun:request.onHostRun,
      onSessionId:request.onThread,
      hostRunExecutor:request.hostRunExecutor,
    });
  }
  if(request.signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED"));
  if(!Number.isInteger(request.timeoutMs)||request.timeoutMs<1000||request.timeoutMs>4*3600000)throw new SafeError('TIMEOUT_INVALID',t("errors.TIMEOUT_INVALID"));
  const workspace=path.resolve(request.sandbox.workspace),settings=request.profile==='review'?reviewSettings(request.sandbox):
    request.profile==='ceo'?ceoSettings({...request.sandbox,inspect:request.ceo?.inspect??[],forbidden:request.ceo?.forbidden??[]}):workspaceSettings(request.sandbox);
  if(request.sandbox.ue5){
    const env=workspaceEnvironment(request.sandbox,request.pathDirectories);
    for(const name of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','UE5_BUILD_TEMP']){
      settings.push('shell_environment_policy.set.'+name+'='+JSON.stringify(env[name]));
    }
  }
  if(!fs.statSync(workspace).isDirectory())throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.2"));
  const args=nativeExecArgs({model:request.model,effort:request.effort as Effort,workspace,sandboxSettings:settings,ephemeral:request.ephemeral,resumeThreadId:request.resumeThreadId,
    loopbackProviderPort:request.mode.kind==='rehearsal'?request.mode.port:undefined,outputSchemaFile:request.outputSchemaFile});
  const collector=new NativeEventCollector(workspace,{transientErrorLimit:request.transientErrorLimit,rawFinalMessageBytes:request.rawFinalMessageBytes}),started=Date.now();let announced=false;
  const deadline=AbortSignal.timeout(request.timeoutMs),signal=AbortSignal.any([request.signal,deadline]);
  let observer:ProcessWatch|undefined,session:ReturnType<typeof startNativeProcess>|undefined;
  let observationFailure:string|null=null;
  const onDeadline=()=>session?.stop('TIMEOUT');deadline.addEventListener('abort',onDeadline,{once:true});
  try{
    // Observe the Host first: compiling or starting a wrapper is not readiness. The first verified snapshot must
    // finish before even spawning the CLI, so CLI startup commands are covered as well as the later model turn.
    if(request.observeProcesses)observer=await startProcessWatch({script:request.observeProcesses.script,scratch:request.sandbox.scratch,
      writableRoots:[request.sandbox.workspace,request.sandbox.scratch],signal,timeoutMs:request.timeoutMs});
    let release!:()=>void;const inputReady=new Promise<void>(r=>release=r);
    const mark=observer?.spawnMark()??0; // synchronously before the spawn: earlier rows cannot be this CLI
    session=startNativeProcess({executable:request.executable,args,cwd:workspace,env:sessionEnvironment(request),signal,
      input:request.prompt,deferInput:inputReady,onLine:line=>{collector.line(line);if(!announced&&collector.thread){announced=true;request.onThread?.(collector.thread);}}});
    const running=session;
    if(observer){
      void observer.failed.then(e=>{observationFailure??=e.code;running.stop(e.code);});
      try{
        if(!session.pid)throw new SafeError('PROCESS_WATCH_BIND',t("errors.PROCESS_WATCH_BIND"));
        await Promise.race([observer.bind(session.pid,mark),session.completion.then(()=>{throw new SafeError('PROCESS_WATCH_BIND',t("errors.PROCESS_WATCH_BIND.2"));})]);
      }catch(e){observationFailure=e instanceof SafeError?e.code:'PROCESS_WATCH_FAILED';session.stop(observationFailure);}
    }
    if(!observationFailure)release();
    const result=await session.completion;
    let processes:ProcessObservation[]|null=null;
    if(observer&&!observationFailure)try{
      const rows=await observer.finish(),images=new Map(rows.map(p=>[p.pid+':'+p.createdFileTime,p.image]));
      processes=rows.map(p=>({image:p.image.slice(0,80),depth:p.depth,firstSeenMs:p.firstSeenMs,queryOk:p.queryOk,isAppContainer:p.isAppContainer,isSandboxed:p.isSandboxed,error:p.error,
        parentImage:(p.parent===session!.pid?'codex.exe':images.get(p.parent+':'+p.parentCreatedFileTime)??'unknown').slice(0,80)}));
    }catch(e){observationFailure=e instanceof SafeError?e.code:'PROCESS_WATCH_FAILED';}
    return {evidence:collector.finish(result.exitCode,result.failure??observationFailure),durationMs:Date.now()-started,closed:result.closed,processes,...(request.rawFinalMessageBytes?{rawFinalMessage:collector.rawFinalMessage}:{})};
  }finally{
    deadline.removeEventListener('abort',onDeadline);
    if(session){session.stop('CANCELLED');await session.completion;}
    await observer?.dispose();
  }
}
