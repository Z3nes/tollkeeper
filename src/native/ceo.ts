// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * N5.1: the native CEO's execution environment.
 *
 * The CEO is a full engineering manager, not a report writer: in its session it uses the provider's own native tools to
 * read and search the repository, run commands, build and test, and prototype changes, in a disposable experiment copy
 * of the repository that is its alone. It also reads Host-prepared inspection material (a pristine copy of the
 * repository, Worker deliveries) read-only. Its only effect on the outcome is its final message: a structured decision
 * (ceo-decision.ts) that the Host validates against the grant. Nothing it writes is delivered or applied.
 *
 * Boundaries (profile `native-ceo`, sandbox-profile.ts; witnessed by the model-free conformance run
 * `scripts/native-sandbox-conformance.ts --profile ceo`):
 *   - the original repository is not mounted at all; the CEO works on Host copies;
 *   - Host state, grant ledgers, task roots, evidence and provider login directories are forbidden roots;
 *   - command network is off; the CLI's web search is off (see CEO_CAPABILITIES.research);
 *   - the session is ephemeral (nothing persisted by the CLI) and runs under the hardened Git environment.
 *
 * Live CEO sessions stay closed until the N5 supervised live acceptance: runCeoSession refuses `live` unless the caller
 * holds an N5 live-acceptance ticket bound to this grant (live-ticket.ts); the ticket's runner then starts the session.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {SafeError,inside} from '../security.ts';
import type {CatalogEffort} from '../config.ts';
import {modelProvider} from '../routing.ts';
import type {NativeProvider} from '../types.ts';
import {isAntigravityProvider} from '../types.ts';
import {CEO_DECISION_SCHEMA,DECISION_LIMITS} from './ceo-decision.ts';
import type {HostRunLedgerEntry,HostRunSessionSummary} from './host-run.ts';
import {DEFAULT_MANIFEST_LIMITS,buildManifest,manifestClean,removeTree} from './manifest.ts';
import {SCRATCH_DIRECTORIES} from './sandbox-profile.ts';
import {ScriptedProvider} from './scripted-provider.ts';
import type {ScriptedTurn} from './scripted-provider.ts';
import {assessSessionProcesses,runNativeSession} from './session.ts';
import type {NativeSessionRequest,NativeSessionResult,ProcessAssessment} from './session.ts';
import type {ImageStandIn} from './image-stand-in.ts';
import {assertAgentVisible} from './agent-exclude.ts';
import {copyTree,prepareWorkspace} from './workspace.ts';
import {ue5ReadRoots} from './ue5.ts';
import type {Ue5Project} from './ue5.ts';
import {ticketSession} from './live-ticket.ts';
import type {LiveTicket} from './live-ticket.ts';

/** What a native CEO session can do today, stated per capability. Nothing here is claimed beyond its evidence. */
export const CEO_CAPABILITIES={
  inspectRepository:{available:true,how:'native read/search tools on its experiment copy and on a pristine read-only copy'},
  runCommands:{available:true,how:'native shell inside the native-ceo MXC profile; Node.js, npm, TypeScript and Git witnessed'},
  buildAndTest:{available:true,how:'in its own writable experiment copy; nothing from it is delivered'},
  experimentWorkspace:{available:true,how:'a Host-prepared disposable copy, removed after the session'},
  decisions:{available:true,how:'final message under --output-schema, parsed and validated by the Host against the grant'},
  research:{available:false,reason:'The CLI web search tool is provider-hosted and cannot be exercised by the model-free loopback provider, so its isolation from command network and its untrusted-content handling are not demonstrated offline. It stays disabled (web_search="disabled") until a supervised live acceptance demonstrates it.'},
  commandNetwork:{available:false,reason:'No controlled network runtime exists; the profile denies command network.'},
  live:{available:false,reason:'Closed until the N5 supervised live acceptance passes. Only the one-time N5 live acceptance harness can open it, with a ticket (live-ticket.ts) issued from the n5-live-acceptance gate and the user plan authorization.'},
} as const;

/**
 * Project paths no CEO root may touch: Host state, ledgers, evidence, qualification records, provider pins and the
 * repository's own source. The caller adds the grant's ledger and task roots, the original repository and the user's
 * provider login directory.
 */
export function hostProtectedRoots(project:string):string[] {
  const p=path.resolve(project);
  return ['.state','evidence-archive','acceptance-runs','backups','workspaces','qualification-reports','native-runs','native-review-runs','native-repair-runs',
    'preflight-records','docs','src','scripts','tools','test','authorizations','unattended-engine','.state/provider-versions.json','tollkeeper.config.json'].map(n=>path.join(p,n));
}
/** The user's provider login directories (never read; only named so no root can contain them). */
export const providerLoginRoot=()=>path.join(os.homedir(),'.codex');
export const claudeLoginRoot=()=>path.join(os.homedir(),'.claude');
export const antigravityLoginRoot=()=>path.join(os.homedir(),'.gemini');

export interface CeoSessionSpec {
  /** Unique per CEO session; one key is one session, ever (enforced by the grant ledger). */
  sessionKey:string;
  /** The original repository: copied, never mounted. */
  source:string;
  /** Host-built prompt (N5.4). Untrusted to the Host in the sense that nothing it says changes authority. */
  prompt:string;
  model:string;effort:CatalogEffort;timeoutMs:number;
  /** Provider running this CEO session (inferred from model if omitted). */
  provider?:NativeProvider;
  /** Host material copied into read-only inspection roots, e.g. Worker deliveries. Names are plain directory names. */
  inspections:{name:string;dir:string}[];
  /** Forbidden roots in addition to hostProtectedRoots(project), the source and the provider login directory. */
  forbidden:string[];
  carry?:string[];exclude?:string[];
  realProject?:boolean;
  ue5?:Ue5Project;
  ue5HostBuild?:boolean;
  agentExclude?:readonly string[];
  standIns?:readonly ImageStandIn[];
}
export interface CeoRuntime {
  project:string;
  /** Host-owned directory for this session. Must not exist; removed afterwards. */
  runRoot:string;executable:string;
  /** Codex executable for MXC `host_run` when CEO runs on Claude. */
  codexExecutable?:string;
  tools:{node:string;git:string|null;gitRoot:string|null};
  provider:{kind:'live'}|{kind:'scripted';script:ScriptedTurn[]};
  /** N5 live acceptance only: the ticket and the grant it is bound to. Without it a live provider is refused. */
  live?:{ticket:LiveTicket;grantId:string;grantSha256:string};
  observeProcesses?:boolean;signal?:AbortSignal;transientErrorLimit?:number|null;
  session?:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;
  onHostRun?:(entry:HostRunLedgerEntry)=>void;
  /** Rehearsal evidence: keep the status token of each scripted tool call (exit=N, applied, rejected); nothing else. */
  captureToolResults?:boolean;
}
export interface CeoSessionOutcome {
  provider:NativeProvider;
  outcome:string;reasons:string[];threadId:string|null;closed:boolean;durationMs:number;
  commands:{total:number;failed:number};fileChanges:number;processes:ProcessAssessment|null;
  /** Untrusted final message for parseCeoDecision; never stored as evidence (only its hash is). */
  rawFinalMessage:string|null;rawSha256:string|null;
  usage:NativeSessionResult['evidence']['usage'];usageReported:boolean;
  runRemoved:boolean;
  /** Pristine inspection copy (`inspect/repository`) unchanged before/after session. */
  readOnlyUnchanged:boolean;
  /** Claude CEO: tool-use counts and host_run summary. */
  toolUseCounts?:Record<string,number>;
  hostRun?:HostRunSessionSummary;
  /** Only with captureToolResults: one token per tool call the provider saw a result for. */
  toolResults:string[]|null;
  /** Concrete model ID reported by CLI metadata when an alias was used (e.g. Claude). */
  resolvedModel?:string|null;
  /** Scrubbed error summary for model-error classification. */
  errorDetail?:string|null;
  /** Number of turns started before session ended (0 indicates pre-turn failure). */
  turnsStarted?:number;
  /** Process exit code of the CLI session. */
  exitCode?:number|null;
}
/** The status token a scripted call printed (exit=N, applied, rejected), from the CLI's tool output; never the output itself. */
/**
 * Each provider request carries every earlier tool output again, so the captured list is cumulative (1, 1+2, 1+2+3...).
 * The results of the session are the outputs of its last request: the final k of a triangular total. Anything else is
 * returned whole, prefixed with "non-cumulative", so a reader never mistakes it for one result per call.
 */
export function latestToolResults(all:string[]):string[] {
  const k=(Math.sqrt(8*all.length+1)-1)/2;
  return Number.isInteger(k)?all.slice(all.length-k):['non-cumulative',...all];
}
export function toolResultToken(output:string):string {
  const TOKEN=/^(exit=-?[0-9]+|applied|rejected)$/;
  try{const parts=JSON.parse(output);if(Array.isArray(parts))for(const p of parts){const t=String(p?.text??'').trim();if(TOKEN.test(t))return t;}}catch{}
  const t=output.trim();return TOKEN.test(t)?t:'unparsed';
}
const NAME=/^[a-z][a-z0-9-]{0,40}$/;
const sha=(t:string)=>createHash('sha256').update(t).digest('hex');

/** One CEO session in its own disposable environment. Rehearsal only until live acceptance. */
export async function runCeoSession(spec:CeoSessionSpec,runtime:CeoRuntime):Promise<CeoSessionOutcome> {
  // Closed by default. Only an N5 live-acceptance ticket bound to this grant opens it, and its runner starts the session.
  if(runtime.provider.kind==='live'&&!runtime.live)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED"));
  const liveInvoke=runtime.provider.kind==='live'?ticketSession(runtime.live!.ticket,runtime.live!.grantId,runtime.live!.grantSha256,'ceo'):null;
  if(typeof spec.prompt!=='string'||!spec.prompt.trim()||spec.prompt.length>200000||!Number.isInteger(spec.timeoutMs)||spec.timeoutMs<5000||spec.timeoutMs>2*3600000)
    throw new SafeError('CEO_SESSION_INVALID',t("errors.CEO_SESSION_INVALID"));
  if(!Array.isArray(spec.inspections)||spec.inspections.length>6||spec.inspections.some(i=>!NAME.test(i.name))||new Set(spec.inspections.map(i=>i.name)).size!==spec.inspections.length)
    throw new SafeError('CEO_SESSION_INVALID',t("errors.CEO_SESSION_INVALID.2"));
  const runRoot=path.resolve(runtime.runRoot),source=path.resolve(spec.source);
  const ceoProvider:NativeProvider=spec.provider??modelProvider(spec.model)??'codex';
  const forbidden=[...hostProtectedRoots(runtime.project),source,providerLoginRoot(),claudeLoginRoot(),antigravityLoginRoot(),...spec.forbidden.map(f=>path.resolve(f))];
  // The run root itself must not sit inside anything forbidden (prepareWorkspace refuses overlap with the source too).
  if(forbidden.some(f=>inside(f,runRoot)||inside(runRoot,f)))throw new SafeError('CEO_SESSION_INVALID',t("errors.CEO_SESSION_INVALID.3"));
  const prepared=await prepareWorkspace({source,runRoot:path.join(runRoot,'experiment'),git:spec.realProject?null:runtime.tools.git,
    carry:spec.carry,exclude:spec.exclude,signal:runtime.signal,realProject:spec.realProject,profile:spec.ue5?'ue5':undefined});
  const inspect=path.join(runRoot,'inspect'),roots:string[]=[];
  let result:NativeSessionResult|null=null,provider:ScriptedProvider|null=null,readOnlyUnchanged=true;
  const manifestHash=(dir:string)=>{const m=buildManifest(dir);return {clean:manifestClean(m),hash:sha(JSON.stringify({files:m.files,gitState:m.gitState,dependencyState:m.dependencyState,excludedSecrets:m.excludedSecrets}))};};
  try{
    assertAgentVisible(prepared.workspace,spec.agentExclude??[],spec.standIns);
    // A pristine copy of the repository the CEO may compare its experiments with, plus Host material; all read-only.
    for(const item of [{name:'repository',dir:source},...spec.inspections]){
      const from=path.resolve(item.dir),to=path.join(inspect,item.name);
      if(!fs.lstatSync(from,{throwIfNoEntry:false})?.isDirectory())throw new SafeError('CEO_SESSION_INVALID',t("errors.CEO_SESSION_INVALID.4"));
      copyTree(from,to,rel=>item.name==='repository'&&(
        !rel.includes('/')&&rel.toLowerCase()==='.git'||!!spec.realProject&&rel.toLowerCase().split('/').includes('node_modules')
      ),DEFAULT_MANIFEST_LIMITS);
      assertAgentVisible(to,spec.agentExclude??[],item.name==='repository'?spec.standIns:[]);roots.push(to);
    }
    const inspectBefore=roots.map(r=>({dir:r,state:manifestHash(r)}));
    const scratch=path.join(runRoot,'scratch'),home=path.join(runRoot,'cli-home'),claudeConfigDir=path.join(runRoot,'claude-config');
    for(const d of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(scratch,d),{recursive:true});fs.mkdirSync(home);
    const schemaFile=path.join(runRoot,'decision-schema.json');fs.writeFileSync(schemaFile,JSON.stringify(CEO_DECISION_SCHEMA),{flag:'wx'});
    if(runtime.provider.kind==='scripted'){provider=new ScriptedProvider(runtime.provider.script,{captureToolOutputs:!!runtime.captureToolResults});}
    const port=provider?await provider.start():0;
    const readRoots=[path.dirname(runtime.tools.node),...(runtime.tools.gitRoot?[runtime.tools.gitRoot]:[]),...ue5ReadRoots(spec.ue5HostBuild?undefined:spec.ue5)];
    const pathDirectories=[path.dirname(runtime.tools.node),...(runtime.tools.git?[path.dirname(runtime.tools.git)]:[])];
    result=await (liveInvoke??runtime.session??runNativeSession)({provider:ceoProvider,executable:runtime.executable,codexExecutable:runtime.codexExecutable,model:spec.model,effort:spec.effort,
      sandbox:{workspace:prepared.workspace,scratch,readRoots,realProject:spec.realProject,ue5:!!spec.ue5,ue5HostBuild:spec.ue5HostBuild,restrictProjectAccess:!!spec.agentExclude?.length},pathDirectories,prompt:spec.prompt,timeoutMs:spec.timeoutMs,signal:runtime.signal??new AbortController().signal,
      mode:liveInvoke?{kind:'live'}:{kind:'rehearsal',port,cliHome:home},ephemeral:true,profile:'ceo',ceo:{inspect:roots,forbidden},
      transientErrorLimit:runtime.transientErrorLimit??null,outputSchemaFile:schemaFile,outputSchema:CEO_DECISION_SCHEMA as unknown as Record<string,unknown>,
      claudeConfigDir,onHostRun:runtime.onHostRun,rawFinalMessageBytes:DECISION_LIMITS.rawBytes,
      observeProcesses:runtime.observeProcesses?{script:path.join(runtime.project,'scripts','native-process-watch.ps1')}:undefined});
    readOnlyUnchanged=inspectBefore.every(({dir,state})=>{const after=manifestHash(dir);return after.clean&&after.hash===state.hash;});
  }finally{
    await provider?.close();
    try{prepared.dispose();}catch{}
    try{if(fs.existsSync(runRoot))removeTree(runRoot);}catch{}
  }
  const e=result.evidence,raw=result.rawFinalMessage??null,toolResults=runtime.captureToolResults&&provider?latestToolResults(provider.toolOutputs.map(toolResultToken)):null;
  const roCode=isAntigravityProvider(ceoProvider)?'ANTIGRAVITY_READONLY_MODIFIED_WORKSPACE':'CLAUDE_READONLY_MODIFIED_WORKSPACE';
  const reasons=[...e.reasons,...(readOnlyUnchanged?[]:[roCode])].sort();
  return {provider:ceoProvider,outcome:readOnlyUnchanged?e.outcome:'failed',reasons,threadId:e.threadId,closed:result.closed,durationMs:result.durationMs,
    commands:{total:e.commands.length,failed:e.commands.filter(c=>c.completed&&c.exitCode!==0).length},fileChanges:e.fileChanges.length,
    processes:result.processes?assessSessionProcesses(result.processes,ceoProvider,ceoProvider!=='codex',result.mcpPids,result.sawShellToolUse===true):null,rawFinalMessage:raw,rawSha256:raw?sha(raw):null,usage:e.usage,usageReported:e.usageReported,
    runRemoved:!fs.existsSync(runRoot),readOnlyUnchanged,...(result.toolUseCounts?{toolUseCounts:result.toolUseCounts}:{}),...(result.hostRun?{hostRun:result.hostRun}:{}),
    ...(result.resolvedModel?{resolvedModel:result.resolvedModel}:{}),...(e.errorDetail?{errorDetail:e.errorDetail}:{}),turnsStarted:e.turnsStarted,exitCode:e.exitCode,toolResults};
}
