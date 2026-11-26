// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * The Host-controlled native Worker pipeline for one task:
 *
 *   qualify the executable -> prepare a disposable workspace -> guard quota and reserve the single session ->
 *   run the native session -> wait for the process tree -> verify independently -> deliver -> report -> clean up
 *
 * State, budget and audit live in the task's own ledger. A task runs at most once: a second call for the same id is
 * refused before anything is started, so a crash or a retry cannot spend another session or apply work twice.
 * The original repository is read and never written; applying a delivery to it is not part of this pipeline.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {CatalogEffort,Config} from '../config.ts';
import {SafeError,inside} from '../security.ts';
import {Store,acquireLock} from '../store.ts';
import {captureQuota,quotaEligible,quotaDelta} from '../quota.ts';
import {emptyUsage,isAntigravityProvider} from '../types.ts';
import type {NativeProvider,QuotaSnapshot} from '../types.ts';
import {isQualified,loadRegistry,observeExecutable} from '../providers/versions.ts';
import type {QualificationLevel} from '../providers/versions.ts';
import type {ChangeScope} from './changes.ts';
import type {NativeSessionEvidence} from './exec-events.ts';
import {buildManifest} from './manifest.ts';
import {buildNativeReport,serializeNativeReport} from './report.ts';
import type {NativeReport} from './report.ts';
import {ScriptedProvider} from './scripted-provider.ts';
import type {ScriptedTurn} from './scripted-provider.ts';
import {assessProcesses,runNativeSession} from './session.ts';
import type {NativeSessionResult,ProcessAssessment} from './session.ts';
import {resolveVerificationCommands,verifyWorkspace,writeDelivery} from './verification.ts';
import type {Delivery,HostVerification,VerifyOptions} from './verification.ts';
import {prepareWorkspace} from './workspace.ts';
import type {PreparedWorkspace} from './workspace.ts';

export interface NativeTaskSpec {
  /** UUID. One id is one execution, ever. */
  taskId:string;
  /** What the Worker is asked to do. English; passed to the agent as untrusted-to-the-Host task text. */
  objective:string;
  /** The original repository. Read only. */
  source:string;scope:ChangeScope;
  /** Host-registered verification commands. argv[0] is `{node}`, `{git}` or `{cmd}`; never text from a session. */
  commands:{id:string;argv:string[];expectExit:number;timeoutMs:number}[];
  model:string;effort:CatalogEffort;timeoutMs:number;carry?:string[];exclude?:string[];
}
export interface NativeRuntime {
  project:string;
  /** Host-owned directory holding one sub-directory per task. */
  stateRoot:string;config:Config;executable:string;
  tools:{node:string;git:string|null;gitRoot:string|null};
  provider:{kind:'live'}|{kind:'scripted';script:ScriptedTurn[]};
  /** Live only. Production requires a live-proven executable; only the supervised acceptance gate passes 'offline'. */
  minimumLevel?:QualificationLevel;
  observeProcesses?:boolean;signal?:AbortSignal;
  /** Injectable for tests. */
  quota?:(cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>;session?:typeof runNativeSession;now?:()=>Date;
  observe?:typeof observeExecutable;verifyRun?:VerifyOptions['run'];
}
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const PREAMBLE=['You are a coding agent working in a disposable copy of a repository. The current directory is the repository root.',
  'Read and follow the applicable AGENTS.md instructions in this repository within the Host constraints and task scope.',
  'Use your normal tools: read and search the code, edit files, run commands, build and test, and iterate until the task is done.',
  'Constraints of this environment: only this directory is writable; commands have no network access; the .git directory is read-only, so do not stage or commit.',
  'When you are finished, reply with a short summary of what you changed and how you verified it.','','Task:'].join('\n');
/** Shared with the N4 reviewed pipeline, which starts its Worker the same way. */
export const WORKER_PREAMBLE=PREAMBLE;
export const reserveIntact=(snapshots:QuotaSnapshot[],config:Config,provider:NativeProvider='codex')=>{const q=snapshots.find(v=>v.provider===provider);
  const min=isAntigravityProvider(provider)?Math.max(30,config.overnight.worker_min_remaining_percent):config.overnight.worker_min_remaining_percent;
  return !!q&&q.status==='ok'&&q.windows.filter(w=>!w.informational).length>0&&q.windows.filter(w=>!w.informational).every(w=>w.usedPercent!==null&&100-w.usedPercent>=min);};
export const nativeTaskRoot=(stateRoot:string,taskId:string)=>{
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(taskId))throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID"));
  return path.join(path.resolve(stateRoot),taskId);
};
export async function runNativeTask(spec:NativeTaskSpec,runtime:NativeRuntime):Promise<NativeReport> {
  const taskRoot=nativeTaskRoot(runtime.stateRoot,spec.taskId),live=runtime.provider.kind==='live',now=runtime.now??(()=>new Date());
  if(typeof spec.objective!=='string'||!spec.objective.trim()||spec.objective.length>20000||!Number.isInteger(spec.timeoutMs)||spec.timeoutMs<5000||spec.timeoutMs>4*3600000)throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.2"));
  const commands=resolveVerificationCommands(spec.commands,runtime.tools);
  fs.mkdirSync(taskRoot,{recursive:true});
  const release=acquireLock(taskRoot);let store:Store;
  try{store=new Store(taskRoot);}catch(e){release();throw e;}
  const resultFile=path.join(taskRoot,'result.json');
  // Refused before anything starts: the id has already been executed, whatever its outcome was.
  if(fs.existsSync(resultFile)||(store.db.prepare('SELECT COUNT(*) n FROM attempts').get() as any).n!==0||fs.existsSync(path.join(taskRoot,'run'))){
    store.close();release();throw new SafeError('NATIVE_ALREADY_RUN',t("errors.NATIVE_ALREADY_RUN.4"));
  }
  const signal=runtime.signal??new AbortController().signal;
  let prepared:PreparedWorkspace|null=null,evidence:NativeSessionEvidence|null=null,sessionResult:NativeSessionResult|null=null,verification:HostVerification|null=null,delivery:Delivery|null=null;
  let blockedCode:string|null=null,internalError:string|null=null,attemptId:string|null=null,taskCreated=false,sessionsSpent=0,sourceBefore:string|null=null,processes:ProcessAssessment|null=null;
  let cli={version:'unknown',sha256:'unknown',qualification:'unknown'};const quota={checked:false,eligible:null as boolean|null,reserveIntact:null as boolean|null};
  let workspaceInfo:{mode:'clone'|'snapshot';sourceState:string;baselineFiles:number;hasRepository:boolean}|null=null;
  try{
    store.audit(null,'native.task',{taskId:spec.taskId,mode:live?'live':'rehearsal',model:spec.model,effort:spec.effort,timeoutMs:spec.timeoutMs,objectiveSha256:sha(spec.objective),
      scopeSha256:sha(JSON.stringify(spec.scope)),commands:commands.map(c=>c.id)});
    const hostScratch=path.join(taskRoot,'host');fs.mkdirSync(hostScratch);
    const observed=await (runtime.observe??observeExecutable)(runtime.executable,hostScratch,{signal});
    if(!observed.version||!observed.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.2"));
    const registry=loadRegistry(runtime.project),level:QualificationLevel=runtime.minimumLevel??'live';
    const liveLevel=isQualified(registry,'codex','native-exec',observed.version,observed.sha256,'live')?'live':isQualified(registry,'codex','native-exec',observed.version,observed.sha256,'offline')?'offline':null;
    cli={version:observed.version,sha256:observed.sha256,qualification:live?(liveLevel??'unqualified'):'rehearsal'};
    // A live session starts only on an executable qualified for the native surface at the required level.
    if(live&&!isQualified(registry,'codex','native-exec',observed.version,observed.sha256,level))throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED"));
    store.audit(null,'native.executable',cli);
    sourceBefore=sha(JSON.stringify(buildManifest(spec.source)));
    prepared=await prepareWorkspace({source:spec.source,runRoot:path.join(taskRoot,'run'),git:runtime.tools.git,carry:spec.carry,exclude:spec.exclude,signal});
    workspaceInfo={mode:prepared.mode,sourceState:prepared.sourceState,baselineFiles:prepared.baseline.files.length,hasRepository:prepared.hasRepository};
    store.audit(null,'native.workspace',{...workspaceInfo,baselineSha256:sha(JSON.stringify(prepared.baseline.files)),repositoryState:prepared.baseline.gitState});
    let quotaBefore:QuotaSnapshot[]=[];
    if(live){
      quotaBefore=await (runtime.quota??((cwd,s)=>captureQuota(runtime.config,cwd,s,['claude','kimi'])))(hostScratch,signal);
      const guard=quotaEligible(quotaBefore.find(q=>q.provider==='codex'),runtime.config,Date.now(),'worker');
      quota.checked=true;quota.eligible=guard.eligible;store.audit(null,'native.quota_guard',{eligible:guard.eligible,reason:guard.reason});
      if(!guard.eligible)throw new SafeError('WAITING_QUOTA',t("errors.WAITING_QUOTA"));
    }
    if(signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED"));
    const sandbox={workspace:prepared.workspace,scratch:prepared.scratch,readRoots:[path.dirname(runtime.tools.node),...(runtime.tools.gitRoot?[runtime.tools.gitRoot]:[])]};
    const pathDirectories=[path.dirname(runtime.tools.node),...(runtime.tools.git?[path.dirname(runtime.tools.git)]:[])];
    // From here a session slot is spent, whatever happens next.
    store.atomic(()=>{store.createTask(spec.taskId,'Native Worker task',live?'live':'demo',prepared!.workspace);taskCreated=true;
      attemptId=store.startAttempt(spec.taskId,'worker','native-exec',0,0,'codex',spec.model,emptyUsage());store.audit(spec.taskId,'native.session_reserved',{maxSessions:1,nonrefundable:true});});
    sessionsSpent=1;if(live)store.snapshot(spec.taskId,attemptId,'start',quotaBefore);
    const provider=runtime.provider.kind==='scripted'?new ScriptedProvider(runtime.provider.script):null,port=provider?await provider.start():0;
    try{
      sessionResult=await (runtime.session??runNativeSession)({executable:runtime.executable,model:spec.model,effort:spec.effort,sandbox,pathDirectories,prompt:PREAMBLE+'\n'+spec.objective,
        timeoutMs:spec.timeoutMs,signal,mode:provider?{kind:'rehearsal',port,cliHome:path.join(prepared.scratch,'codex-home')}:{kind:'live'},ephemeral:true,
        onThread:threadId=>store.audit(spec.taskId,'native.session_started',{threadId}),
        observeProcesses:runtime.observeProcesses?{script:path.join(runtime.project,'scripts','native-process-watch.ps1')}:undefined});
    }finally{await provider?.close();}
    evidence=sessionResult.evidence;processes=sessionResult.processes?assessProcesses(sessionResult.processes):null;
    store.audit(spec.taskId,'native.session',{outcome:evidence.outcome,reasons:evidence.reasons,threadId:evidence.threadId,closed:sessionResult.closed,durationMs:sessionResult.durationMs,
      commands:evidence.commands.length,fileChanges:evidence.fileChanges.length,events:evidence.events,unknownEvents:evidence.unknownEvents,malformedLines:evidence.malformedLines,processes});
    // A session succeeded only if its lifecycle completed, the Host saw the process close, and no tool ran outside the sandbox.
    const unsandboxed=!!processes&&processes.unexpectedUnsandboxed.length>0,sessionOk=evidence.outcome==='completed'&&sessionResult.closed&&!unsandboxed;
    store.finishAttempt(attemptId!,sessionOk?'succeeded':'failed',evidence.usage,evidence.threadId,sessionOk?null:(evidence.reasons[0]??(unsandboxed?'UNSANDBOXED_PROCESS':sessionResult.closed?'NATIVE_SESSION_FAILED':'PROCESS_NOT_CLOSED')),{model:null,effort:null,source:'none'});
    attemptId=null;
    // The workspace is read only once the Host has seen the CLI process close.
    if(sessionOk){
      verification=await verifyWorkspace({workspace:prepared.workspace,baseline:prepared.baseline,executable:runtime.executable,sandbox,pathDirectories,spec:{scope:spec.scope,commands},signal,run:runtime.verifyRun});
      store.audit(spec.taskId,'native.verification',{passed:verification.passed,reasons:verification.reasons,accepted:verification.changes.accepted.length,rejected:verification.changes.rejected.length,
        commands:verification.commands.map(c=>({id:c.id,exitCode:c.exitCode,passed:c.passed})),repositoryUnchanged:verification.repositoryUnchanged});
      if(verification.passed){delivery=writeDelivery(path.join(taskRoot,'delivery'),prepared.workspace,verification);store.audit(spec.taskId,'native.delivery',{changesSha256:delivery.changesSha256,files:delivery.files,deletions:delivery.deletions,bytes:delivery.bytes});}
    }
    if(live){
      let after:QuotaSnapshot[]=[];try{after=await (runtime.quota??((cwd,s)=>captureQuota(runtime.config,cwd,s,['claude','kimi'])))(hostScratch,AbortSignal.timeout(30000));}catch{}
      store.snapshot(spec.taskId,null,'end',after);store.audit(spec.taskId,'native.quota_delta',{delta:quotaDelta(quotaBefore,after)});quota.reserveIntact=reserveIntact(after,runtime.config);
    }
  }catch(e){
    const code=e instanceof SafeError?e.code:'NATIVE_INTERNAL_ERROR';
    if(sessionsSpent===0)blockedCode=code;else internalError=code;
    try{store.audit(taskCreated?spec.taskId:null,sessionsSpent===0?'native.blocked':'native.error',{errorCode:code});}catch{}
    if(attemptId)try{store.finishAttempt(attemptId,'failed',evidence?.usage??emptyUsage(),evidence?.threadId??null,code,{model:null,effort:null,source:'none'});}catch{}
  }
  let report!:NativeReport;
  try{
    let sourceUnchanged:boolean|null=null;
    if(sourceBefore)try{sourceUnchanged=sha(JSON.stringify(buildManifest(spec.source)))===sourceBefore;}catch{sourceUnchanged=false;}
    let workspaceRemoved=true;
    if(prepared){try{prepared.dispose();}catch{}workspaceRemoved=!fs.existsSync(prepared.runRoot);}
    report=buildNativeReport({taskId:spec.taskId,mode:live?'live':'rehearsal',createdAt:now().toISOString(),cli,model:spec.model,effort:spec.effort,workspace:workspaceInfo,
      session:evidence,sessionDurationMs:sessionResult?.durationMs??null,processClosed:sessionResult?.closed??null,processes,verification,delivery,sourceUnchanged,workspaceRemoved,quota,blockedCode,internalError,sessionsSpent});
    const serialized=serializeNativeReport(report);
    fs.writeFileSync(resultFile,serialized.text,{flag:'wx'});
    store.audit(taskCreated?spec.taskId:null,'native.result',{sha256:serialized.sha256,status:report.status,liveAccepted:report.liveAccepted});
    if(taskCreated)store.finishTask(spec.taskId,report.status==='accepted'?'completed':report.status==='interrupted'?'interrupted':'failed',report.status);
  }finally{store.close();release();}
  return report;
}
/** Independent re-check of a finished task from what is on disk: ledger integrity, the anchored report and the delivery. */
export function verifyNativeTask(stateRoot:string,taskId:string):{taskId:string;valid:boolean;status:string;liveAccepted:boolean;checks:Record<string,boolean>} {
  const taskRoot=nativeTaskRoot(stateRoot,taskId),resultFile=path.join(taskRoot,'result.json');
  if(!fs.existsSync(resultFile))return {taskId,valid:false,status:'pending',liveAccepted:false,checks:{result:false}};
  const text=fs.readFileSync(resultFile,'utf8'),report=JSON.parse(text) as NativeReport,store=new Store(taskRoot);
  try{
    const anchor=store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.result'").all() as any[],attempts=store.db.prepare('SELECT status,session_id FROM attempts').all() as any[];
    const delivery=path.join(taskRoot,'delivery');let deliveryOk=report.delivery===null&&!fs.existsSync(delivery);
    if(report.delivery&&report.verification&&fs.existsSync(path.join(delivery,'changes.json'))){
      deliveryOk=sha(fs.readFileSync(path.join(delivery,'changes.json'),'utf8'))===report.delivery.changesSha256&&report.verification.accepted.every(c=>{
        if(c.kind==='delete')return true;const file=path.join(delivery,'files',...c.path.split('/'));
        return inside(path.join(delivery,'files'),file)&&fs.existsSync(file)&&createHash('sha256').update(fs.readFileSync(file)).digest('hex')===c.afterSha256;});
    }
    const checks:Record<string,boolean>={audit:store.verifyAudit().valid,result:anchor.length===1&&JSON.parse(anchor[0].detail_json).sha256===sha(text),
      singleSession:attempts.length<=1&&report.sessionsSpent===attempts.length,sessionIdentity:attempts.length===0||attempts[0].session_id===(report.session?.threadId??null),
      delivery:deliveryOk,workspaceRemoved:!fs.existsSync(path.join(taskRoot,'run'))&&report.workspaceRemoved,
      acceptedIsConsistent:report.status!=='accepted'||(report.session?.outcome==='completed'&&report.verification?.passed===true&&report.sourceUnchanged===true&&report.delivery!==null)};
    const valid=Object.values(checks).every(Boolean);
    return {taskId,valid,status:report.status,liveAccepted:valid&&report.liveAccepted,checks};
  }finally{store.close();}
}
