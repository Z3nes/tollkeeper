// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import type {ProgressPayload} from './progress.ts';
/**
 * N4.1–N4.2: a native Worker task with an independent read-only Reviewer and a bounded repair loop.
 *
 *   qualify -> prepare workspace -> [ worker session (round 0: new; later rounds: `exec resume` of the same session)
 *     -> Host verification -> (failed and repairable: repair round)
 *     -> Reviewer session, fresh and read-only, on exactly the verified state
 *     -> (veto: repair round) ]  -> deliver -> report -> clean up
 *
 * What decides acceptance is the Host: its own manifests, its own sandboxed commands, its own comparison of the state the
 * Reviewer saw with the state it verified. The Reviewer's approval is one more condition, never a substitute: no path
 * here accepts a state that the Host did not verify, and a Reviewer can only withhold acceptance.
 *
 * Every number that bounds spending is the Host's: the session cap is fixed before the first session, each session is
 * reserved (and never refunded) before it starts, the quota guard runs before every session of a live task, and the
 * CLI's own provider reconnects are bounded by the collector. A task id still executes once.
 *
 * Separation of Worker and Reviewer: the Reviewer is a new ephemeral CLI session (never a resume or fork of the Worker's),
 * with its own scratch directory, its own CLI home in rehearsal, the read-only profile, and a prompt the Host builds from
 * the task text and its own list of changed files. Nothing the Worker wrote as a message reaches the Reviewer; what the
 * Reviewer sees of the Worker is the repository content itself, which it must judge.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {CatalogEffort,Config} from '../config.ts';
import {SafeError,inside} from '../security.ts';
import {Store,acquireLock} from '../store.ts';
import {captureQuota,quotaDelta} from '../quota.ts';
import {modelProvider} from '../routing.ts';
import {nativeQuota,quotaRefusal} from './consumption.ts';
import type {NativeConsumptionSample} from './consumption.ts';
import {emptyUsage,isAntigravityProvider} from '../types.ts';
import type {NativeProvider,QuotaSnapshot} from '../types.ts';
import {isQualified,loadRegistry,observeExecutable} from '../providers/versions.ts';
import type {QualificationLevel} from '../providers/versions.ts';
import type {NativeSessionEvidence} from './exec-events.ts';
import type {HostRunExecutor,HostRunSessionSummary} from './host-run.ts';
import {buildManifest,manifestClean,removeTree} from './manifest.ts';
import type {WorkspaceManifest} from './manifest.ts';
import {assertAgentVisible,STAND_IN_PROMPT} from './agent-exclude.ts';
import {failedPreflight} from './preflight.ts';
import {WORKER_PREAMBLE,nativeTaskRoot,reserveIntact} from './pipeline.ts';
import type {NativeTaskSpec} from './pipeline.ts';
import {REVIEW_LIMITS,REVIEW_OUTPUT_SCHEMA,antigravityReviewPrompt,claudeRepairPrompt,claudeReviewPrompt,freshRepairPrompt,parseReviewReport,repairPrompt,reviewPrompt} from './review.ts';
import type {FreshRepairContext,RepairTrigger,ReviewReport} from './review.ts';
import {activeSimulatedQuota,providerReserve,selectProviderForRole} from './quota-policy.ts';
import type {ProviderSwitchRecord,UncheckedQuotaNotice,WaitingQuotaDetail} from './quota-policy.ts';
import {grantedRuntimeEfforts} from './grant.ts';
import type {NativeGrant} from './grant.ts';
import type {RoleProviderChoice} from './run-project.ts';
import {SCRATCH_DIRECTORIES} from './sandbox-profile.ts';
import {ScriptedProvider} from './scripted-provider.ts';
import type {ScriptedTurn} from './scripted-provider.ts';
import {assessSessionProcesses,runNativeSession} from './session.ts';
import type {NativeSessionRequest,NativeSessionResult,ProcessAssessment} from './session.ts';
import {resolveVerificationCommands,verifyWorkspace,writeDelivery} from './verification.ts';
import {UE5_HOST_SOURCE_DENIED} from './ue5-host-policy.ts';
import type {Delivery,HostVerification,VerifyOptions} from './verification.ts';
import {
  classifyModelRuntimeError,
  disableModelOnRuntimeError,
  isModelOnProbation,
  loadModelCatalog,
  recordModelLiveSuccess,
  recordExplicitModelUse,
  resolveKnownGoodModel,
} from './model-catalog.ts';
import {prepareWorkspace} from './workspace.ts';
import {buildRunManifest} from './run-project.ts';
import {ue5Prompt,ue5ReadRoots} from './ue5.ts';
import type {Ue5Project} from './ue5.ts';
import type {PreparedWorkspace} from './workspace.ts';

export interface ReviewedTaskSpec extends NativeTaskSpec {
  /**
   * null: no Reviewer; acceptance rests on Host verification alone (repairs still possible after a failed verification).
   * objective: what the Reviewer is told the task is; Host-authored, default the Worker's objective. It lets the Host
   * state the goal to judge without the Worker's procedural instructions (for example "land this draft first"), so the
   * Reviewer's judgment is not primed by how the Worker was told to proceed. Only its hash enters the ledger.
   */
  review:{model:string;effort:CatalogEffort;timeoutMs:number;objective?:string}|null;
  /** maxRepairs: resumed Worker sessions after the first (0–3). maxReviews: Reviewer sessions (1 to maxRepairs+1; 0 without review). */
  limits:{maxRepairs:number;maxReviews:number};
}
export interface ReviewedRuntime {
  project:string;stateRoot:string;config:Config;executable:string;
  /** Claude executable path when Worker or Reviewer runs on Claude (defaults to config.executables.claude). */
  claudeExecutable?:string;
  /** Antigravity CLI executable path when Worker or Reviewer runs on Antigravity (defaults to config.executables.antigravity). */
  antigravityExecutable?:string;
  tools:{node:string;git:string|null;gitRoot:string|null};
  /** Scripted: one script per Worker session (in order) and one per Reviewer session. */
  provider:{kind:'live'}|{kind:'scripted';worker:ScriptedTurn[][];reviewer:ScriptedTurn[][]};
  minimumLevel?:QualificationLevel;observeProcesses?:boolean;signal?:AbortSignal;
  /** Bound on the CLI's announced provider reconnects per session. Default: 3 live, none in rehearsal (the scripted transport declines WebSockets, which the CLI announces). */
  transientErrorLimit?:number|null;
  quota?:(cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>;session?:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;now?:()=>Date;
  consumption?:()=>NativeConsumptionSample[];
  onQuotaRefusal?:(message:string)=>void;
  onProgress?:(phase:ProgressPayload)=>void;
  observe?:typeof observeExecutable;verifyRun?:VerifyOptions['run'];
  hostRunExecutor?:HostRunExecutor;
  realProject?:boolean;
  ue5?:Ue5Project;
  ue5Host?:VerifyOptions['ue5Host'];
  privacy?:VerifyOptions['privacy'];
  /** N5.3: the grant task this run executes. Recorded in the task's own ledger so both ledgers name each other. */
  binding?:{grantId:string;taskKey:string;bindingSha256:string};
  /** Step 6: per-session dynamic provider selection & mid-run switching. */
  roleProviders?:{worker:RoleProviderChoice;reviewer:RoleProviderChoice};
  simulatedQuota?:Record<string,number>|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  allowQuotaPause?:boolean;
  resumeFromCheckpoint?:boolean;
  grant?:NativeGrant;
  onProviderSwitch?:(sw:ProviderSwitchRecord)=>void;
  onWaitingQuota?:(detail:WaitingQuotaDetail)=>void;
  onUncheckedQuota?:(notice:UncheckedQuotaNotice)=>void;
  explicitModels?:import('./model-catalog.ts').RoleModelSelection;
  modelSubstitutions?:Map<string,{model:string;effort:CatalogEffort}>;
  onModelFallback?:(ev:{role:'worker'|'reviewer';provider:NativeProvider;failedModel:string;fallbackModel:string;reason:string})=>void;
  onResolvedModel?:(ev:{provider:NativeProvider;model:string;resolvedModel:string})=>void;
}
export type ReviewedStatus='accepted'|'rejected'|'session-failed'|'interrupted'|'blocked'|'waiting_quota';
export interface SessionSummary {
  role:'worker'|'reviewer';provider?:NativeProvider;model?:string;resolvedModel?:string|null;effort?:string;round:number;resumed:boolean;threadId:string|null;outcome:string;reasons:string[];durationMs:number;processClosed:boolean;
  usage:{inputTokens:number|null;cachedInputTokens:number|null;outputTokens:number|null;reasoningTokens:number|null};usageReported:boolean;
  commands:{total:number;failed:number};fileChanges:{completed:number;failed:number;reportedOutsideWorkspace:number};transientErrors:number;unknownEvents:number;
  processes:ProcessAssessment|null;
  toolUseCounts?:Record<string,number>;
  hostRun?:HostRunSessionSummary;
}
export interface VerificationSummary {passed:boolean;reasons:string[];stateSha256:string;accepted:{path:string;kind:string;afterSha256:string|null;bytes:number}[];
  rejected:{path:string;kind:string;reason:string}[];commands:{id:string;expectExit:number;exitCode:number|null;passed:boolean;failure?:string|null;durationMs?:number;outputTail?:string}[];removedAfterVerification:number;
  protectedFilesTouched?:string[];}
export interface ReviewSummary {
  /** The state the Reviewer was given; must equal the verified state. */
  stateSha256:string;workspaceUnchanged:boolean;
  parse:{ok:boolean;code:string|null;rawSha256:string|null};verdict:'approve'|'request_changes'|null;
  findings:{blocker:number;major:number;minor:number;note:number};droppedPaths:number;
  /** Hash of the stored review file (findings are model text; they are kept in review-<n>.json, not in the report). */
  fileSha256:string|null;
}
export interface RoundRecord {round:number;worker:SessionSummary;verification:VerificationSummary|null;reviewSession:SessionSummary|null;review:ReviewSummary|null;
  /** What the Host did after this round. */
  next:'repair-after-verification'|'repair-after-review'|'accept'|'stop';}
export interface ReviewedReport {
  version:1;kind:'native-reviewed-run';taskId:string;mode:'live'|'rehearsal';createdAt:string;status:ReviewedStatus;liveAccepted:boolean;reasons:string[];
  cli:{version:string;sha256:string;qualification:string};worker:{model:string;effort:string};review:{model:string;effort:string}|null;
  limits:{maxRepairs:number;maxReviews:number;sessionCap:number;transientErrorLimit:number|null};
  workspace:{mode:'clone'|'snapshot';sourceState:string;baselineFiles:number;hasRepository:boolean}|null;
  rounds:RoundRecord[];sessionsSpent:number;repairsUsed:number;reviewsUsed:number;
  /** The accepted state: verified by the Host and, when review is on, approved on the identical state. */
  acceptedStateSha256:string|null;
  delivery:null|{changesSha256:string;files:number;deletions:number;bytes:number};
  sourceUnchanged:boolean|null;workspaceRemoved:boolean;quota:{checked:number;eligible:boolean|null;reserveIntact:boolean|null};
  summary:string[];
}
const sha=(text:string|Buffer)=>createHash('sha256').update(text).digest('hex');
const stateHash=(m:WorkspaceManifest)=>sha(JSON.stringify({files:m.files,gitState:m.gitState,dependencyState:m.dependencyState,excludedSecrets:m.excludedSecrets}));
/** Verification failures a Worker can act on. Anything else (links, special files, repository metadata, instability) ends the task. */
const REPAIRABLE=(reason:string)=>reason.startsWith('COMMAND_FAILED:')||reason==='CHANGES_REJECTED'||reason==='NO_CHANGES'||reason==='CHANGE_LIMIT'||reason===UE5_HOST_SOURCE_DENIED;
const summarize=(role:'worker'|'reviewer',provider:NativeProvider,round:number,resumed:boolean,r:NativeSessionResult,processes:ProcessAssessment|null,model?:string,effort?:string):SessionSummary=>{const e=r.evidence;
  return {role,provider,...(model?{model}:{}),...(r.resolvedModel?{resolvedModel:r.resolvedModel}:{}),...(effort?{effort}:{}),round,resumed,threadId:e.threadId,outcome:e.outcome,reasons:[...e.reasons].sort(),durationMs:r.durationMs,processClosed:r.closed,
    usage:{inputTokens:e.usage.inputTokens,cachedInputTokens:e.usage.cachedInputTokens,outputTokens:e.usage.outputTokens,reasoningTokens:e.usage.reasoningTokens},usageReported:e.usageReported,
    commands:{total:e.commands.length,failed:e.commands.filter(c=>c.completed&&c.exitCode!==0).length},
    fileChanges:{completed:e.fileChanges.filter(f=>f.status==='completed').length,failed:e.fileChanges.filter(f=>f.status==='failed').length,reportedOutsideWorkspace:e.fileChanges.reduce((n,f)=>n+f.outsideWorkspace,0)},
    transientErrors:e.transientErrors,unknownEvents:e.unknownEvents,processes,
    ...(r.toolUseCounts?{toolUseCounts:r.toolUseCounts}:{}),...(r.hostRun?{hostRun:r.hostRun}:{})};};
export function validateReviewedSpec(spec:ReviewedTaskSpec):void {
  const l=spec.limits;
  if(!l||!Number.isInteger(l.maxRepairs)||l.maxRepairs<0||l.maxRepairs>3||!Number.isInteger(l.maxReviews)||
    (spec.review===null?l.maxReviews!==0:l.maxReviews<1||l.maxReviews>l.maxRepairs+1)||
    (spec.review!==null&&(typeof spec.review.model!=='string'||!spec.review.model||!Number.isInteger(spec.review.timeoutMs)||spec.review.timeoutMs<5000||spec.review.timeoutMs>2*3600000||
      (spec.review.objective!==undefined&&(typeof spec.review.objective!=='string'||!spec.review.objective.trim()||spec.review.objective.length>20000)))))
    throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.3"));
}
export const sessionCap=(spec:Pick<ReviewedTaskSpec,'limits'>)=>1+spec.limits.maxRepairs+spec.limits.maxReviews;

interface TaskQuotaCheckpoint {
  version:1;
  stage:'worker'|'reviewer'|'worker-repair';
  round:number;
  sessionsSpent:number;
  modelFallbackCount?:number;
  repairsUsed:number;
  reviewsUsed:number;
  rounds:RoundRecord[];
  cli:{version:string;sha256:string;qualification:string};
  sourceBefore:string|null;
  workspaceInfo:ReviewedReport['workspace'];
  quota:{checked:number;eligible:boolean|null;reserveIntact:boolean|null};
  quotaBefore:QuotaSnapshot[];
  usedProviders:NativeProvider[];
  switchedAwayProviders:string[];
  lastWorkerProvider:NativeProvider|null;
  workerThread:string|null;
  verifiedState:string|null;
  lastVerification:HostVerification|null;
  trigger:RepairTrigger|null;
  freshRepairContext?:FreshRepairContext;
  ws:Omit<PreparedWorkspace,'dispose'>;
}

const CHECKPOINT_FILE='quota-checkpoint.json';
export function readTaskQuotaCheckpoint(stateRoot:string,taskId:string):TaskQuotaCheckpoint|null {
  const file=path.join(nativeTaskRoot(stateRoot,taskId),CHECKPOINT_FILE);
  if(!fs.existsSync(file))return null;
  try{
    const parsed=JSON.parse(fs.readFileSync(file,'utf8')) as TaskQuotaCheckpoint;
    if(parsed?.version!==1||(parsed.stage!=='worker'&&parsed.stage!=='reviewer'&&parsed.stage!=='worker-repair'))return null;
    return parsed;
  }catch{return null;}
}

export async function runReviewedTask(spec:ReviewedTaskSpec,runtime:ReviewedRuntime):Promise<ReviewedReport> {
  const taskRoot=nativeTaskRoot(runtime.stateRoot,spec.taskId),live=runtime.provider.kind==='live',now=runtime.now??(()=>new Date());
  if(typeof spec.objective!=='string'||!spec.objective.trim()||spec.objective.length>20000||!Number.isInteger(spec.timeoutMs)||spec.timeoutMs<5000||spec.timeoutMs>4*3600000)throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.2"));
  validateReviewedSpec(spec);
  const cap=sessionCap(spec),transientLimit=runtime.transientErrorLimit!==undefined?runtime.transientErrorLimit:live?3:null;
  const commands=resolveVerificationCommands(spec.commands,runtime.tools);
  const workerProviderEarly:NativeProvider=modelProvider(spec.model)??'codex';
  if(runtime.provider.kind==='scripted'&&workerProviderEarly==='codex'&&!runtime.session&&(runtime.provider.worker.length<1))throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.4"));
  fs.mkdirSync(taskRoot,{recursive:true});
  const release=acquireLock(taskRoot);let store:Store;
  try{store=new Store(taskRoot);}catch(e){release();throw e;}
  const resultFile=path.join(taskRoot,'result.json');
  const checkpointFile=path.join(taskRoot,CHECKPOINT_FILE);
  const resumingCheckpoint=runtime.resumeFromCheckpoint===true;
  if(resumingCheckpoint){
    if(fs.existsSync(resultFile)||!fs.existsSync(checkpointFile)||!store.verifyAudit().valid){
      store.close();release();throw new SafeError('TASK_CHECKPOINT_INVALID',t("errors.TASK_CHECKPOINT_INVALID"));
    }
  }else if(fs.existsSync(resultFile)||(store.db.prepare('SELECT COUNT(*) n FROM attempts').get() as any).n!==0||fs.existsSync(path.join(taskRoot,'run'))||
    (store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='native.task'").get() as any).n!==0){
    store.close();release();throw new SafeError('NATIVE_ALREADY_RUN',t("errors.NATIVE_ALREADY_RUN.4"));
  }
  const signal=runtime.signal??new AbortController().signal;
  const rounds:RoundRecord[]=[],reasons:string[]=[];
  let status:ReviewedStatus|null=null,prepared:PreparedWorkspace|null=null,delivery:Delivery|null=null,acceptedState:string|null=null,lastVerification:HostVerification|null=null;
  let sessionsSpent=0,modelFallbackCount=0,repairsUsed=0,reviewsUsed=0,taskCreated=false,sourceBefore:string|null=null,openAttempt:string|null=null,workerThread:string|null=null;
  let cli={version:'unknown',sha256:'unknown',qualification:'unknown'};const quota={checked:0,eligible:null as boolean|null,reserveIntact:null as boolean|null};
  let workspaceInfo:ReviewedReport['workspace']=null,quotaBefore:QuotaSnapshot[]=[];
  const workerProvider:NativeProvider=modelProvider(spec.model)??'codex';
  const reviewerProvider:NativeProvider|null=spec.review?(modelProvider(spec.review.model)??'codex'):null;
  const claudeExecutable=runtime.claudeExecutable??runtime.config.executables.claude;
  const antigravityExecutable=runtime.antigravityExecutable??runtime.config.executables.antigravity;
  const usedProviders=new Set<NativeProvider>();
  const switchedAwayProviders=new Set<string>();
  const workerScripts=runtime.provider.kind==='scripted'?runtime.provider.worker:[],reviewerScripts=runtime.provider.kind==='scripted'?runtime.provider.reviewer:[];
  const readQuota=(s:AbortSignal)=>(runtime.quota??((cwd,sg)=>captureQuota(runtime.config,cwd,sg,['kimi'])))(path.join(taskRoot,'host'),s);
  const stop=(s:ReviewedStatus,...why:string[])=>{status=s;reasons.push(...why);};
  const executableFor=(p:NativeProvider)=>p==='claude'?claudeExecutable:isAntigravityProvider(p)?antigravityExecutable:runtime.executable;
  /** Reserves one session (never refunded) after the live quota guard, and starts the provider for a rehearsal. */
  const runSession=async(
    role:'worker'|'reviewer',
    round:number,
    request:Omit<NativeSessionRequest,'mode'|'signal'|'executable'|'observeProcesses'|'provider'|'codexExecutable'|'onHostRun'|'hostRunExecutor'>&{cliHome:string},
    script:ScriptedTurn[]|undefined,
    sessionOverride?:{provider:NativeProvider;alreadyQuotaChecked?:boolean;isModelFallback?:boolean;fallbackPrompt?:string},
  ):Promise<{result:NativeSessionResult;processes:ProcessAssessment|null;provider:NativeProvider;model:string;effort:CatalogEffort;resumed:boolean}|null>=>{
    assertAgentVisible(request.sandbox.workspace,runtime.privacy?.patterns??[],runtime.privacy?.standIns);
    if(sessionsSpent>=cap+modelFallbackCount)throw new SafeError('SESSION_CAP',t("errors.SESSION_CAP"));
    if(signal.aborted){stop(sessionsSpent===0?'blocked':'interrupted','CANCELLED');return null;}
    const sessionProvider:NativeProvider=sessionOverride?.provider??(role==='worker'?workerProvider:reviewerProvider!);
    const usesHostRun=sessionProvider==='claude'||isAntigravityProvider(sessionProvider);
    if(live&&!sessionOverride?.alreadyQuotaChecked){
      const snapshots=await readQuota(signal),snapshot=snapshots.find(q=>q.provider===sessionProvider);
      const guard=nativeQuota(snapshot,runtime.config,Date.now(),role==='worker'?'worker':'reviewer',runtime.consumption?.(),1,providerReserve(sessionProvider,runtime.config));
      quota.checked++;quota.eligible=guard.eligible;store.audit(spec.taskId,'native.quota_guard',{role,provider:sessionProvider,round,eligible:guard.eligible,reason:guard.reason});
      if(quotaBefore.length===0)quotaBefore=snapshots;
      if(!guard.eligible){const message=quotaRefusal(guard,snapshot,sessionProvider);if(message)runtime.onQuotaRefusal?.(message);stop(sessionsSpent===0?'blocked':'interrupted','WAITING_QUOTA');return null;}
    }else if(!live&&!script&&sessionProvider==='codex'&&!runtime.session){throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.4"));}
    const substitutionKey=`${role}/${sessionProvider}/${request.model}`;
    const substitution=runtime.modelSubstitutions?.get(substitutionKey);
    if(substitution)request={...request,...substitution,resumeThreadId:undefined};
    const model=request.model;
    const catalog=live?loadModelCatalog(runtime.project,runtime.config,{registerRouting:false}):null;
    const modelRecord=catalog?.models.find(m=>m.provider===sessionProvider&&m.model===model);
    const explicit=runtime.explicitModels?.[role]?.model===model;
    if(live&&explicit)recordExplicitModelUse(runtime.project,runtime.config,sessionProvider,model,request.effort);
    else if(modelRecord&&modelRecord.status!=='enabled'){
      throw new SafeError('MODEL_DISABLED',t("errors.MODEL_DISABLED.5", { p0: sessionProvider, p1: model }));
    }
    const isProbation=!!modelRecord&&(isModelOnProbation(modelRecord,runtime.config)||explicit&&modelRecord.status!=='enabled');
    if(role==='reviewer'&&isProbation&&!explicit)throw new SafeError('MODEL_PROBATION',t("errors.MODEL_PROBATION"));
    const surface=usesHostRun?(role==='worker'?'native-worker-hosttool':'native-readonly'):(role==='worker'?'native-exec':'native-review');
    store.atomic(()=>{openAttempt=store.startAttempt(spec.taskId,role==='worker'?'worker':'reviewer',surface,round,0,sessionProvider,model,emptyUsage());
      sessionsSpent++;usedProviders.add(sessionProvider);store.audit(spec.taskId,'native.session_reserved',{role,provider:sessionProvider,round,sessionsSpent,sessionCap:cap,nonrefundable:true,resumed:!!request.resumeThreadId});});
    const provider=script&&sessionProvider==='codex'?new ScriptedProvider(script):null,port=provider?await provider.start():0;
    let result:NativeSessionResult;
    const sessionPrompt=runtime.privacy?.standIns?.length?STAND_IN_PROMPT+'\n\n'+request.prompt:request.prompt;
    try{
      result=await (runtime.session??runNativeSession)({...request,prompt:sessionPrompt,provider:sessionProvider,
        sandbox:{...request.sandbox,restrictProjectAccess:!!runtime.privacy},
        executable:executableFor(sessionProvider),
        codexExecutable:runtime.executable,signal,
        mode:live?{kind:'live'}:{kind:'rehearsal',port,cliHome:request.cliHome},
        onHostRun:usesHostRun&&role==='worker'?entry=>store.audit(spec.taskId,'native.host_run',{role,round,...entry}):undefined,
        hostRunExecutor:runtime.hostRunExecutor,
        observeProcesses:runtime.observeProcesses?{script:path.join(runtime.project,'scripts','native-process-watch.ps1')}:undefined});
    }finally{await provider?.close();}
    if(result.resolvedModel){
      runtime.onResolvedModel?.({provider:sessionProvider,model,resolvedModel:result.resolvedModel});
    }
    const processes=result.processes?assessSessionProcesses(result.processes,sessionProvider,usesHostRun&&role==='worker',result.mcpPids,result.sawShellToolUse===true):null,e=result.evidence;
    const unsandboxedCode=sessionProvider==='claude'?'CLAUDE_PROCESS_UNSANDBOXED':isAntigravityProvider(sessionProvider)?'ANTIGRAVITY_PROCESS_UNSANDBOXED':'UNSANDBOXED_PROCESS';
    const unsandboxed=!!processes&&processes.unexpectedUnsandboxed.length>0,ok=e.outcome==='completed'&&result.closed&&!unsandboxed;
    store.finishAttempt(openAttempt!,ok?'succeeded':'failed',e.usage,e.threadId,ok?null:(e.reasons[0]??(unsandboxed?unsandboxedCode:result.closed?'NATIVE_SESSION_FAILED':'PROCESS_NOT_CLOSED')),{model:result.resolvedModel??null,effort:null,source:result.resolvedModel?'cli-metadata':'none'});
    openAttempt=null;
    store.audit(spec.taskId,'native.session',{role,provider:sessionProvider,round,outcome:e.outcome,reasons:e.reasons,threadId:e.threadId,closed:result.closed,durationMs:result.durationMs,commands:e.commands.length,
      fileChanges:e.fileChanges.length,transientErrors:e.transientErrors,unknownEvents:e.unknownEvents,processes,
      ...(result.resolvedModel?{resolvedModel:result.resolvedModel}:{}),
      ...(usesHostRun&&processes?.observedImages?{observedProcessImages:processes.observedImages}:{}),
      ...(result.toolUseCounts?{toolUseCounts:result.toolUseCounts}:{}),
      ...(result.hostRun?{hostRun:{calls:result.hostRun.calls,totalDurationMs:result.hostRun.totalDurationMs,truncatedCalls:result.hostRun.truncatedCalls}}:{})});
    if(live&&ok){
      try{recordModelLiveSuccess(runtime.project,runtime.config,sessionProvider,model,{now:()=>now().getTime(),effort:request.effort});}catch{/* best-effort */}
    }
    if(live&&!ok&&result.closed&&!unsandboxed&&!sessionOverride?.isModelFallback&&!substitution){
      const modelErr=classifyModelRuntimeError(e.reasons,e.errorDetail,{
        isProbation,explicit,
        turnsStarted:e.turnsStarted,
        exitCode:e.exitCode,
      });
      if(modelErr){
        const knownGood=resolveKnownGoodModel(runtime.config,catalog,sessionProvider);
        const disabledRes=disableModelOnRuntimeError(runtime.project,runtime.config,sessionProvider,model,modelErr,{
          previousModel:knownGood.model,
          requestedEffort:isProbation?knownGood.effort:request.effort,
          provenOnly:explicit||isProbation||role==='reviewer',
          grantEfforts:runtime.grant?candidate=>grantedRuntimeEfforts(runtime.grant!,role,candidate):undefined,
          now:()=>now().getTime(),
        });
        if(disabledRes.fallbackModel&&disabledRes.fallbackModel!==model){
          if(explicit)runtime.modelSubstitutions?.set(substitutionKey,{model:disabledRes.fallbackModel,effort:disabledRes.fallbackEffort??request.effort});
          modelFallbackCount++;
          store.audit(spec.taskId,'native.model_fallback',{role,provider:sessionProvider,failedModel:model,fallbackModel:disabledRes.fallbackModel,reason:modelErr,probation:isProbation});
          runtime.onModelFallback?.({role,provider:sessionProvider,failedModel:model,fallbackModel:disabledRes.fallbackModel,reason:modelErr});
          return runSession(role,round,{...request,model:disabledRes.fallbackModel,effort:disabledRes.fallbackEffort??request.effort,
            prompt:sessionOverride?.fallbackPrompt??request.prompt,resumeThreadId:undefined},script,{
            provider:sessionProvider,
            alreadyQuotaChecked:true,
            isModelFallback:true,
          });
        }
        if(isProbation||explicit)e.reasons=[modelErr,...e.reasons.filter(r=>r!==modelErr)];
      }
    }
    return {result,processes,provider:sessionProvider,model,effort:request.effort,resumed:!!request.resumeThreadId};
  };
  let pausedForQuota=false;
  const ue5=runtime.ue5,manifest=runtime.realProject?(root:string)=>buildRunManifest(root,ue5?'ue5':'npm'):buildManifest;
  try{
    const hostScratch=path.join(taskRoot,'host');
    const schemaFile=path.join(hostScratch,'review-schema.json');
    const registry=loadRegistry(runtime.project),level:QualificationLevel=runtime.minimumLevel??'live';
    let codexQualified=!live;
    let claudeObsCache:Awaited<ReturnType<typeof observeExecutable>>|null=null;
    let claudeAudited=false;
    const isClaudeSurfaceQualified=async(surface:'native-worker-hosttool'|'native-readonly')=>{
      if(!live)return true;
      claudeObsCache??=await (runtime.observe??observeExecutable)(claudeExecutable,hostScratch,{signal});
      if(!claudeObsCache.version||!claudeObsCache.sha256)return false;
      const ok=isQualified(registry,'claude',surface,claudeObsCache.version,claudeObsCache.sha256,'offline');
      if(ok&&!claudeAudited){claudeAudited=true;store.audit(null,'native.claude_executable',{version:claudeObsCache.version,sha256:claudeObsCache.sha256});}
      return ok;
    };
    let agyObsCache:Awaited<ReturnType<typeof observeExecutable>>|null=null;
    let agyAudited=false;
    const isAntigravitySurfaceQualified=async(surface:'native-worker-hosttool'|'native-readonly')=>{
      if(!live)return true;
      agyObsCache??=await (runtime.observe??observeExecutable)(antigravityExecutable,hostScratch,{signal});
      if(!agyObsCache.version||!agyObsCache.sha256)return false;
      const ok=isQualified(registry,'antigravity',surface,agyObsCache.version,agyObsCache.sha256,'offline');
      if(ok&&!agyAudited){agyAudited=true;store.audit(null,'native.antigravity_executable',{version:agyObsCache.version,sha256:agyObsCache.sha256});}
      return ok;
    };
    let startRound=0;
    let resumeStage:'worker'|'reviewer'|'worker-repair'|null=null;
    let resumeVerifiedState:string|null=null;
    let trigger:RepairTrigger|null=null;
    let freshRepairContext:FreshRepairContext|undefined;
    let lastWorkerProvider:NativeProvider|null=null;

    if(resumingCheckpoint){
      fs.mkdirSync(hostScratch,{recursive:true});
      const cp=readTaskQuotaCheckpoint(runtime.stateRoot,spec.taskId);
      if(!cp)throw new SafeError('TASK_CHECKPOINT_INVALID',t("errors.TASK_CHECKPOINT_INVALID.2"));
      const observed=await (runtime.observe??observeExecutable)(runtime.executable,hostScratch,{signal});
      if(!observed.version||!observed.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.2"));
      codexQualified=!live||isQualified(registry,'codex','native-exec',observed.version,observed.sha256,level);
      cli=cp.cli;
      sourceBefore=cp.sourceBefore;
      workspaceInfo=cp.workspaceInfo;
      quota.checked=cp.quota.checked;quota.eligible=cp.quota.eligible;quota.reserveIntact=cp.quota.reserveIntact;
      quotaBefore=cp.quotaBefore;
      for(const p of cp.usedProviders)usedProviders.add(p);
      for(const p of cp.switchedAwayProviders)switchedAwayProviders.add(p);
      rounds.push(...cp.rounds);
      sessionsSpent=cp.sessionsSpent;
      modelFallbackCount=cp.modelFallbackCount??0;
      repairsUsed=cp.repairsUsed;
      reviewsUsed=cp.reviewsUsed;
      lastWorkerProvider=cp.lastWorkerProvider;
      workerThread=cp.workerThread;
      lastVerification=cp.lastVerification;
      trigger=cp.trigger;
      freshRepairContext=cp.freshRepairContext;
      taskCreated=true;
      startRound=cp.round;
      resumeStage=cp.stage;
      resumeVerifiedState=cp.verifiedState;
      if(!fs.existsSync(cp.ws.workspace))throw new SafeError('TASK_CHECKPOINT_INVALID',t("errors.TASK_CHECKPOINT_INVALID.3"));
      prepared={...cp.ws,dispose:()=>{if(fs.existsSync(cp.ws.runRoot))removeTree(cp.ws.runRoot);}};
      if(!fs.existsSync(schemaFile))fs.writeFileSync(schemaFile,JSON.stringify(REVIEW_OUTPUT_SCHEMA),{flag:'wx'});
      if(resumeStage==='reviewer'){
        const cur=manifest(prepared.workspace);
        if(!manifestClean(cur)||!resumeVerifiedState||stateHash(cur)!==resumeVerifiedState){
          throw new SafeError('TASK_CHECKPOINT_INVALID',t("errors.TASK_CHECKPOINT_INVALID.4"));
        }
      }
      try{fs.unlinkSync(checkpointFile);}catch{/* ignore */}
      store.audit(spec.taskId,'native.task_quota_resumed',{stage:resumeStage,round:startRound,sessionsSpent});
    }else{
      store.audit(null,'native.task',{taskId:spec.taskId,kind:'reviewed',mode:live?'live':'rehearsal',provider:workerProvider,model:spec.model,effort:spec.effort,
        review:spec.review?{provider:reviewerProvider,model:spec.review.model,effort:spec.review.effort,timeoutMs:spec.review.timeoutMs,...(spec.review.objective!==undefined?{objectiveSha256:sha(spec.review.objective)}:{})}:null,limits:spec.limits,sessionCap:cap,transientErrorLimit:transientLimit,
        timeoutMs:spec.timeoutMs,objectiveSha256:sha(spec.objective),scopeSha256:sha(JSON.stringify(spec.scope)),commands:commands.map(c=>c.id),...(runtime.binding?{binding:runtime.binding}:{})});
      fs.mkdirSync(hostScratch);
      const observed=await (runtime.observe??observeExecutable)(runtime.executable,hostScratch,{signal});
      if(!observed.version||!observed.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.2"));
      const liveLevel=isQualified(registry,'codex','native-exec',observed.version,observed.sha256,'live')?'live':isQualified(registry,'codex','native-exec',observed.version,observed.sha256,'offline')?'offline':null;
      codexQualified=!live||isQualified(registry,'codex','native-exec',observed.version,observed.sha256,level);
      cli={version:observed.version,sha256:observed.sha256,qualification:live?(liveLevel??'unqualified'):'rehearsal'};
      if(live&&!runtime.roleProviders&&!codexQualified)throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED"));
      if(live&&!runtime.roleProviders&&(workerProvider==='claude'||reviewerProvider==='claude')){
        const claudeObs=await (runtime.observe??observeExecutable)(claudeExecutable,hostScratch,{signal});
        claudeObsCache=claudeObs;
        if(!claudeObs.version||!claudeObs.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.3"));
        if(workerProvider==='claude'&&!isQualified(registry,'claude','native-worker-hosttool',claudeObs.version,claudeObs.sha256,'offline'))
          throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED.2"));
        if(reviewerProvider==='claude'&&!isQualified(registry,'claude','native-readonly',claudeObs.version,claudeObs.sha256,'offline'))
          throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED.3"));
        claudeAudited=true;
        store.audit(null,'native.claude_executable',{version:claudeObs.version,sha256:claudeObs.sha256});
      }
      if(live&&!runtime.roleProviders&&(isAntigravityProvider(workerProvider)||isAntigravityProvider(reviewerProvider))){
        const agyObs=await (runtime.observe??observeExecutable)(antigravityExecutable,hostScratch,{signal});
        agyObsCache=agyObs;
        if(!agyObs.version||!agyObs.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.4"));
        if(isAntigravityProvider(workerProvider)&&!isQualified(registry,'antigravity','native-worker-hosttool',agyObs.version,agyObs.sha256,'offline'))
          throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED.4"));
        if(isAntigravityProvider(reviewerProvider)&&!isQualified(registry,'antigravity','native-readonly',agyObs.version,agyObs.sha256,'offline'))
          throw new SafeError('EXECUTABLE_UNQUALIFIED',t("errors.EXECUTABLE_UNQUALIFIED.5"));
        agyAudited=true;
        store.audit(null,'native.antigravity_executable',{version:agyObs.version,sha256:agyObs.sha256});
      }
      store.audit(null,'native.executable',cli);
      fs.writeFileSync(schemaFile,JSON.stringify(REVIEW_OUTPUT_SCHEMA),{flag:'wx'});
      sourceBefore=sha(JSON.stringify(manifest(spec.source)));
      prepared=await prepareWorkspace({source:spec.source,runRoot:path.join(taskRoot,'run'),git:runtime.realProject?null:runtime.tools.git,
        carry:spec.carry,exclude:spec.exclude,signal,realProject:runtime.realProject,profile:ue5?'ue5':undefined});
      workspaceInfo={mode:prepared.mode,sourceState:prepared.sourceState,baselineFiles:prepared.baseline.files.length,hasRepository:prepared.hasRepository};
      store.audit(null,'native.workspace',{...workspaceInfo,baselineSha256:sha(JSON.stringify(prepared.baseline.files)),repositoryState:prepared.baseline.gitState});
      store.atomic(()=>{store.createTask(spec.taskId,'Native reviewed task',live?'live':'demo',prepared!.workspace);taskCreated=true;});
    }
    const ws=prepared!;
    const readRoots=[path.dirname(runtime.tools.node),...(runtime.tools.gitRoot?[runtime.tools.gitRoot]:[])];
    const workerRoots=[...readRoots,...ue5ReadRoots(ue5)];
    const pathDirectories=[path.dirname(runtime.tools.node),...(runtime.tools.git?[path.dirname(runtime.tools.git)]:[])];
    // The Worker's rehearsal CLI home lives beside the workspace, outside anything a sandboxed process may write.
    const workerHome=path.join(ws.runRoot,'cli-worker');fs.mkdirSync(workerHome,{recursive:true});

    const saveQuotaCheckpoint=(stage:'worker'|'reviewer'|'worker-repair',round:number,verifiedState:string|null)=>{
      const {dispose:_dispose,...wsData}=ws;
      const cp:TaskQuotaCheckpoint={
        version:1,stage,round,sessionsSpent,modelFallbackCount,repairsUsed,reviewsUsed,rounds,cli,sourceBefore,workspaceInfo,
        quota:{...quota},quotaBefore,usedProviders:[...usedProviders],switchedAwayProviders:[...switchedAwayProviders],
        lastWorkerProvider,workerThread,verifiedState,lastVerification,trigger,freshRepairContext,ws:wsData,
      };
      fs.writeFileSync(checkpointFile,JSON.stringify(cp,null,2)+'\n','utf8');
      store.audit(spec.taskId,'native.task_quota_paused',{stage,round,sessionsSpent,verifiedState});
      pausedForQuota=true;
      stop('waiting_quota','WAITING_QUOTA');
    };

    for(let round=startRound;status===null;round++){
      const skippingWorkerToReviewer=resumeStage==='reviewer'&&round===startRound;
      let roundWorkerProvider:NativeProvider=lastWorkerProvider??workerProvider;
      let record:RoundRecord;
      let v:HostVerification;
      let verifiedState:string;
      if(skippingWorkerToReviewer){
        resumeStage=null;
        record=rounds[rounds.length-1];
        v=lastVerification!;
        verifiedState=resumeVerifiedState!;
      }else{
        resumeStage=null;
        // ---- Worker: per-session provider selection (Step 6) or static spec provider (legacy).
        const resumed=round>0;
        roundWorkerProvider=workerProvider;
        const lastWorker=rounds.at(-1)?.worker;
        let roundWorkerModel=lastWorker?.model??spec.model;
        let roundWorkerEffort=(lastWorker?.effort as CatalogEffort|undefined)??spec.effort;
        let workerAlreadyQuotaChecked=false;
        if(runtime.roleProviders){
          if(signal.aborted){stop(sessionsSpent===0?'blocked':'interrupted','CANCELLED');break;}
          const realSnapshots=await readQuota(signal);
          if(quotaBefore.length===0)quotaBefore=realSnapshots;
          const needClaudeW=runtime.roleProviders.worker==='auto'||runtime.roleProviders.worker==='claude';
          const needAgyW=runtime.roleProviders.worker==='auto'||isAntigravityProvider(runtime.roleProviders.worker);
          const claudeWorkerOk=needClaudeW?await isClaudeSurfaceQualified('native-worker-hosttool'):false;
          const agyWorkerOk=needAgyW?await isAntigravitySurfaceQualified('native-worker-hosttool'):false;
          const activeSim=activeSimulatedQuota(runtime.simulatedQuota,runtime.simulateUntil,now().getTime(),runtime.simulateFrom);
          const sel=selectProviderForRole('worker',runtime.roleProviders.worker,realSnapshots,runtime.config,{
            now:now().getTime(),
            stage:resumed?'worker-repair-'+round:'worker-round-0',
            requestedModel:roundWorkerModel,
            requestedEffort:roundWorkerEffort,
            preferredFirst:resumed?lastWorkerProvider:null,
            samples:runtime.consumption?.(),
            realSnapshots,
            simulatedQuota:activeSim,
            simulateFrom:runtime.simulateFrom,
            simulateUntil:runtime.simulateUntil,
            qualified:{codex:codexQualified,claude:claudeWorkerOk,'antigravity-claude':agyWorkerOk,'antigravity-gemini':agyWorkerOk},
            grant:runtime.grant,
          });
          quota.checked++;quota.eligible=sel.ok;
          store.audit(spec.taskId,'native.quota_guard',{role:'worker',round,eligible:sel.ok,provider:sel.ok?sel.provider:null,code:sel.ok?'OK':sel.code});
          if(!sel.ok){
            store.audit(spec.taskId,'native.role_preflight',failedPreflight('worker-dispatch',sel.code,{message:sel.message,evaluations:sel.evaluations}));
            runtime.onQuotaRefusal?.(sel.message);
            if(sel.waitingQuota)runtime.onWaitingQuota?.(sel.waitingQuota);
            store.audit(spec.taskId,'native.quota_wait',{role:'worker',round,code:sel.code,resumeAfter:sel.resumeAfter});
            if(runtime.allowQuotaPause&&sel.code==='WAITING_QUOTA'){
              saveQuotaCheckpoint(resumed?'worker-repair':'worker',round,null);
              break;
            }
            stop(sessionsSpent===0?'blocked':'interrupted',sel.code==='WAITING_QUOTA'?'WAITING_QUOTA':sel.code);
            break;
          }
          if(sel.uncheckedNotice)runtime.onUncheckedQuota?.(sel.uncheckedNotice);
          if(sel.switchRecord){
            switchedAwayProviders.add(sel.switchRecord.from);
            store.audit(spec.taskId,'native.provider_switch',{...sel.switchRecord});
            runtime.onProviderSwitch?.(sel.switchRecord);
          }
          roundWorkerProvider=sel.provider as NativeProvider;
          roundWorkerModel=sel.model;
          roundWorkerEffort=sel.effort;
          workerAlreadyQuotaChecked=true;
        }
        const switchedWorker=resumed&&lastWorkerProvider!==null&&roundWorkerProvider!==lastWorkerProvider;
        const canResumeCodex=resumed&&roundWorkerProvider==='codex'&&!!workerThread&&!switchedWorker&&lastWorker?.model===roundWorkerModel;
        const workerToolNote=runtime.ue5Host?'':roundWorkerProvider==='claude'
          ?'\nTool rules for this Claude Worker session: use Read, Grep, Glob, Edit, and Write for files in the workspace. To run tests, builds, or any commands, use the `host_run` MCP tool (Bash is disabled).'
          :isAntigravityProvider(roundWorkerProvider)
            ?'\nTool rules for this Antigravity Worker session: use your workspace file read/search/edit tools for files in this workspace. To run tests, builds, or any commands, use the `host_run` MCP tool (`mcp_host_host_run`; shell commands are disabled).'
            :'';
        const taskPrompt=resumed
          ?(canResumeCodex?repairPrompt(trigger!):freshRepairPrompt(trigger!,spec.objective,roundWorkerProvider,freshRepairContext))
          :WORKER_PREAMBLE+workerToolNote+'\n'+spec.objective;
        const prompt=ue5?taskPrompt+'\n\n'+ue5Prompt(ue5,!!runtime.ue5Host):taskPrompt;
        if(resumed){repairsUsed++;store.audit(spec.taskId,'native.repair',{round,provider:roundWorkerProvider,mode:canResumeCodex?'exec-resume':'fresh-session',switchedFrom:switchedWorker?lastWorkerProvider:null,trigger:trigger!.kind,promptSha256:sha(prompt)});}
        runtime.onProgress?.({
          kind:'worker',
          provider:roundWorkerProvider,
          model:roundWorkerModel,
          effort:roundWorkerEffort,
          task:runtime.binding?.taskKey??spec.taskId,
        });
        const worker=await runSession('worker',round,{model:roundWorkerModel,effort:roundWorkerEffort,sandbox:{workspace:ws.workspace,scratch:ws.scratch,
          readRoots:runtime.ue5Host?readRoots:workerRoots,realProject:runtime.realProject,ue5:!!ue5,ue5HostBuild:!!runtime.ue5Host},pathDirectories,prompt,timeoutMs:spec.timeoutMs,
          ephemeral:roundWorkerProvider!=='codex'||spec.limits.maxRepairs===0||switchedWorker,resumeThreadId:canResumeCodex?workerThread!:undefined,profile:'workspace',transientErrorLimit:transientLimit,cliHome:workerHome,
          claudeConfigDir:path.join(ws.runRoot,'provider-worker-'+round),
          onThread:threadId=>store.audit(spec.taskId,'native.session_started',{role:'worker',provider:roundWorkerProvider,round,threadId})},workerScripts[round],{
          provider:roundWorkerProvider,alreadyQuotaChecked:workerAlreadyQuotaChecked,
          ...(canResumeCodex?{fallbackPrompt:freshRepairPrompt(trigger!,spec.objective,roundWorkerProvider,freshRepairContext)}:{}),
        });
        if(!worker)break;
        lastWorkerProvider=roundWorkerProvider;
        const workerSummary=summarize('worker',worker.provider,round,worker.resumed,worker.result,worker.processes,worker.model,worker.effort);
        record={round,worker:workerSummary,verification:null,reviewSession:null,review:null,next:'stop'};
        rounds.push(record);const e:NativeSessionEvidence=worker.result.evidence;
        if(worker.resumed&&e.threadId!==workerThread){stop('session-failed','RESUME_IDENTITY_CHANGED');break;}
        if(roundWorkerProvider==='codex'&&!worker.resumed)workerThread=e.threadId;
        if(e.outcome==='interrupted'){stop('interrupted',...e.reasons);break;}
        if(e.outcome!=='completed'||!worker.result.closed){stop('session-failed',...e.reasons,...(worker.result.closed?[]:['PROCESS_NOT_CLOSED']));break;}
        if(worker.processes&&worker.processes.unexpectedUnsandboxed.length){stop('rejected',roundWorkerProvider==='claude'?'CLAUDE_PROCESS_UNSANDBOXED':isAntigravityProvider(roundWorkerProvider)?'ANTIGRAVITY_PROCESS_UNSANDBOXED':'UNSANDBOXED_PROCESS');break;}
        // ---- Host verification of what is on disk, after the process tree is gone.
        runtime.onProgress?.({kind:'host-verify'});
        v=await verifyWorkspace({workspace:ws.workspace,baseline:ws.baseline,executable:runtime.executable,sandbox:{workspace:ws.workspace,scratch:ws.scratch,readRoots:workerRoots,ue5:!!ue5},pathDirectories,
          spec:{scope:spec.scope,commands},signal,run:runtime.verifyRun,realProject:runtime.realProject,privacy:runtime.privacy,
          ue5Host:runtime.ue5Host?{...runtime.ue5Host,onStart:()=>{
            store.audit(spec.taskId,'native.ue5_build',{mode:'host-build',phase:'worker-verification',round});
            runtime.ue5Host!.onStart();
          }}:undefined});
        lastVerification=v;
        // What the Host's own commands added (caches, reports) is removed so the next step sees exactly the verified state.
        let removed=0;
        for(const rel of v.addedByVerification){const file=path.join(ws.workspace,...rel.split('/'));
          if(inside(ws.workspace,file)&&rel.split('/')[0].toLowerCase()!=='.git'&&fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()){fs.unlinkSync(file);removed++;}}
        verifiedState=stateHash(v.after);
        record.verification={passed:v.passed,reasons:[...v.reasons].sort(),stateSha256:verifiedState,accepted:v.changes.accepted.map(c=>({path:c.path,kind:c.kind,afterSha256:c.afterSha256,bytes:c.bytes})),
          rejected:v.changes.rejected.map(c=>({path:c.path,kind:c.kind,reason:c.reason})),commands:runtime.realProject?v.commands:
            v.commands.map(c=>({id:c.id,expectExit:c.expectExit,exitCode:c.exitCode,passed:c.passed})),removedAfterVerification:removed};
        if(runtime.realProject)record.verification.protectedFilesTouched=v.protectedFilesTouched;
        store.audit(spec.taskId,'native.verification',{round,passed:v.passed,reasons:v.reasons,stateSha256:verifiedState,accepted:v.changes.accepted.length,rejected:v.changes.rejected.length,
          commands:v.commands.map(c=>({id:c.id,exitCode:c.exitCode,passed:c.passed,...(c.mode?{mode:c.mode}:{})})),removedAfterVerification:removed});
        if(signal.aborted){stop('interrupted','CANCELLED');break;}
        if(!v.passed){
          if(!v.reasons.every(REPAIRABLE)){stop('rejected',...v.reasons);break;}
          if(repairsUsed>=spec.limits.maxRepairs){stop('rejected',...v.reasons,'REPAIR_LIMIT');break;}
          const currentChanges=[
            ...v.changes.accepted.map(c=>({path:c.path,kind:c.kind})),
            ...v.changes.rejected.map(c=>({path:c.path,kind:c.kind})),
          ];
          freshRepairContext={
            failedCommandOutputs:v.commands.filter(c=>!c.passed&&typeof c.outputTail==='string'&&c.outputTail.trim().length>0).map(c=>({id:c.id,outputTail:c.outputTail!})),
            currentChanges,
          };
          trigger={kind:'host-verification',failedCommands:v.commands.filter(c=>!c.passed).map(c=>({id:c.id,expectExit:c.expectExit,exitCode:c.exitCode})),
            rejectedChanges:v.changes.rejected.map(c=>({path:c.path,reason:c.reason})),reasons:v.reasons};
          record.next='repair-after-verification';continue;
        }
        // The workspace must still be exactly what was verified before anyone else looks at it or it is delivered.
        const current=manifest(ws.workspace);
        if(!manifestClean(current)||stateHash(current)!==verifiedState){stop('rejected','WORKSPACE_CHANGED_AFTER_VERIFICATION');break;}
        if(!spec.review){acceptedState=verifiedState;record.next='accept';break;}
        if(reviewsUsed>=spec.limits.maxReviews){stop('rejected','REVIEW_LIMIT');break;}
      }
      // ---- Reviewer: fresh, ephemeral, read-only, own scratch and own CLI home; per-session provider selection.
      let roundReviewerProvider:NativeProvider=reviewerProvider!;
      let roundReviewerModel=spec.review!.model;
      let roundReviewerEffort=spec.review!.effort;
      let reviewerAlreadyQuotaChecked=false;
      if(runtime.roleProviders){
        if(signal.aborted){stop('interrupted','CANCELLED');break;}
        const realSnapshots=await readQuota(signal);
        const needClaudeR=runtime.roleProviders.reviewer==='auto'||runtime.roleProviders.reviewer==='claude';
        const needAgyR=runtime.roleProviders.reviewer==='auto'||isAntigravityProvider(runtime.roleProviders.reviewer);
        const claudeRevOk=needClaudeR?await isClaudeSurfaceQualified('native-readonly'):false;
        const agyRevOk=needAgyR?await isAntigravitySurfaceQualified('native-readonly'):false;
        const activeSim=activeSimulatedQuota(runtime.simulatedQuota,runtime.simulateUntil,now().getTime(),runtime.simulateFrom);
        const sel=selectProviderForRole('reviewer',runtime.roleProviders.reviewer,realSnapshots,runtime.config,{
          now:now().getTime(),
          stage:'reviewer-round-'+round,
          requestedModel:spec.review!.model,
          requestedEffort:spec.review!.effort,
          workerProvider:roundWorkerProvider,
          samples:runtime.consumption?.(),
          realSnapshots,
          simulatedQuota:activeSim,
          simulateFrom:runtime.simulateFrom,
          simulateUntil:runtime.simulateUntil,
          qualified:{codex:codexQualified,claude:claudeRevOk,'antigravity-claude':agyRevOk,'antigravity-gemini':agyRevOk},
          grant:runtime.grant,
        });
        quota.checked++;quota.eligible=sel.ok;
        store.audit(spec.taskId,'native.quota_guard',{role:'reviewer',round,eligible:sel.ok,provider:sel.ok?sel.provider:null,code:sel.ok?'OK':sel.code});
        if(!sel.ok){
          store.audit(spec.taskId,'native.role_preflight',failedPreflight('reviewer-dispatch',sel.code,{message:sel.message,evaluations:sel.evaluations}));
          runtime.onQuotaRefusal?.(sel.message);
          if(sel.waitingQuota)runtime.onWaitingQuota?.(sel.waitingQuota);
          store.audit(spec.taskId,'native.quota_wait',{role:'reviewer',round,code:sel.code,resumeAfter:sel.resumeAfter});
          if(runtime.allowQuotaPause&&sel.code==='WAITING_QUOTA'){
            saveQuotaCheckpoint('reviewer',round,verifiedState);
            break;
          }
          stop('interrupted',sel.code==='WAITING_QUOTA'?'WAITING_QUOTA':sel.code);
          break;
        }
        if(sel.uncheckedNotice)runtime.onUncheckedQuota?.(sel.uncheckedNotice);
        if(sel.switchRecord){
          switchedAwayProviders.add(sel.switchRecord.from);
          store.audit(spec.taskId,'native.provider_switch',{...sel.switchRecord});
          runtime.onProviderSwitch?.(sel.switchRecord);
        }
        roundReviewerProvider=sel.provider as NativeProvider;
        roundReviewerModel=sel.model;
        roundReviewerEffort=sel.effort;
        reviewerAlreadyQuotaChecked=true;
      }
      reviewsUsed++;
      const reviewRoot=path.join(ws.runRoot,'review-'+reviewsUsed),reviewScratch=path.join(reviewRoot,'scratch'),reviewHome=path.join(reviewRoot,'cli-home');
      for(const d of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(reviewScratch,d),{recursive:true});fs.mkdirSync(reviewHome);
      const rInput={objective:spec.review!.objective??spec.objective,changes:v.changes.accepted.map(c=>({path:c.path,kind:c.kind})),verifiedCommands:v.commands.filter(c=>c.passed).map(c=>c.id),hasRepository:ws.hasRepository};
      const rPrompt=roundReviewerProvider==='claude'?claudeReviewPrompt(rInput):isAntigravityProvider(roundReviewerProvider)?antigravityReviewPrompt(rInput):reviewPrompt(rInput);
      runtime.onProgress?.({
        kind:'reviewer',
        provider:roundReviewerProvider,
        model:roundReviewerModel,
        effort:roundReviewerEffort,
      });
      const reviewer=await runSession('reviewer',round,{model:roundReviewerModel,effort:roundReviewerEffort,sandbox:{workspace:ws.workspace,scratch:reviewScratch,readRoots,realProject:runtime.realProject},pathDirectories,prompt:rPrompt,
        timeoutMs:spec.review!.timeoutMs,ephemeral:true,profile:'review',transientErrorLimit:transientLimit,cliHome:reviewHome,outputSchemaFile:schemaFile,
        outputSchema:REVIEW_OUTPUT_SCHEMA as unknown as Record<string,unknown>,claudeConfigDir:path.join(reviewRoot,'provider-config'),rawFinalMessageBytes:REVIEW_LIMITS.rawBytes,
        onThread:threadId=>store.audit(spec.taskId,'native.session_started',{role:'reviewer',provider:roundReviewerProvider,round,threadId})},reviewerScripts[reviewsUsed-1],{provider:roundReviewerProvider,alreadyQuotaChecked:reviewerAlreadyQuotaChecked});
      if(!reviewer)break;
      record.reviewSession=summarize('reviewer',reviewer.provider,round,false,reviewer.result,reviewer.processes,reviewer.model,reviewer.effort);
      const afterReview=manifest(ws.workspace),unchanged=manifestClean(afterReview)&&stateHash(afterReview)===verifiedState;
      const re=reviewer.result.evidence;
      const parsed=re.outcome==='completed'&&reviewer.result.closed?parseReviewReport(reviewer.result.rawFinalMessage):{ok:false as const,code:'REVIEW_SESSION_FAILED' as const,rawSha256:null};
      let fileSha256:string|null=null,report:ReviewReport|null=null;
      if(parsed.ok){report=parsed.report;const text=JSON.stringify({version:1,taskId:spec.taskId,round,stateSha256:verifiedState,report},null,2)+'\n';
        fs.writeFileSync(path.join(taskRoot,'review-'+reviewsUsed+'.json'),text,{flag:'wx'});fileSha256=sha(text);}
      const count=(s:string)=>report?report.findings.filter(f=>f.severity===s).length:0;
      record.review={stateSha256:verifiedState,workspaceUnchanged:unchanged,parse:{ok:parsed.ok,code:parsed.ok?null:parsed.code,rawSha256:parsed.rawSha256},verdict:report?.verdict??null,
        findings:{blocker:count('blocker'),major:count('major'),minor:count('minor'),note:count('note')},droppedPaths:report?.droppedPaths??0,fileSha256};
      store.audit(spec.taskId,'native.review',{round,review:reviewsUsed,threadId:re.threadId,...record.review});
      // A Reviewer that changed the workspace (it cannot, by profile; this is the Host's own check) ends the task.
      if(!unchanged){stop('rejected','REVIEWER_MODIFIED_WORKSPACE');break;}
      if(reviewer.processes&&reviewer.processes.unexpectedUnsandboxed.length){stop('rejected',roundReviewerProvider==='claude'?'CLAUDE_PROCESS_UNSANDBOXED':isAntigravityProvider(roundReviewerProvider)?'ANTIGRAVITY_PROCESS_UNSANDBOXED':'UNSANDBOXED_PROCESS');break;}
      if(re.outcome==='interrupted'){stop('interrupted',...re.reasons);break;}
      if(!report){stop('rejected',parsed.ok?'REVIEW_REPORT_MISSING':parsed.code,...(re.outcome==='completed'?[]:re.reasons));break;}
      if(report.verdict==='approve'){acceptedState=verifiedState;record.next='accept';break;}
      if(repairsUsed>=spec.limits.maxRepairs){stop('rejected','REVIEW_VETO','REPAIR_LIMIT');break;}
      freshRepairContext={currentChanges:v.changes.accepted.map(c=>({path:c.path,kind:c.kind}))};
      trigger={kind:'review',findings:report.findings,summary:report.summary};record.next='repair-after-review';
    }
    if(!pausedForQuota&&status===null&&acceptedState&&lastVerification){
      delivery=writeDelivery(path.join(taskRoot,'delivery'),ws.workspace,lastVerification);
      store.audit(spec.taskId,'native.delivery',{stateSha256:acceptedState,changesSha256:delivery.changesSha256,files:delivery.files,deletions:delivery.deletions,bytes:delivery.bytes});
    }
    if(!pausedForQuota&&live&&sessionsSpent>0){
      let after:QuotaSnapshot[]=[];try{after=await readQuota(AbortSignal.timeout(30000));}catch{}
      store.snapshot(spec.taskId,null,'end',after);store.audit(spec.taskId,'native.quota_delta',{delta:quotaDelta(quotaBefore,after)});
      const allUsed=[...(usedProviders.size?usedProviders:['codex' as const])];
      const activeUsed=allUsed.filter(p=>!switchedAwayProviders.has(p));
      const checkProviders=activeUsed.length?activeUsed:allUsed;
      quota.reserveIntact=checkProviders.every(p=>{
        if(!runtime.roleProviders)return reserveIntact(after,runtime.config,p);
        const snap=after.find(q=>q.provider===p);
        const res=providerReserve(p,runtime.config);
        return !!snap&&snap.status==='ok'&&snap.windows.some(w=>!w.informational)&&
          snap.windows.filter(w=>!w.informational).every(w=>w.usedPercent!==null&&100-w.usedPercent>=res);
      });
    }
  }catch(e){
    const code=e instanceof SafeError?e.code:'NATIVE_INTERNAL_ERROR';
    if(sessionsSpent===0&&status===null)stop('blocked',code);else{if(status==='accepted'||status===null)status='rejected';reasons.push(code);}
    try{store.audit(taskCreated?spec.taskId:null,sessionsSpent===0?'native.blocked':'native.error',{errorCode:code});}catch{}
    if(openAttempt)try{store.finishAttempt(openAttempt,'failed',emptyUsage(),null,code,{model:null,effort:null,source:'none'});}catch{}
    acceptedState=null;
  }
  let report!:ReviewedReport;
  try{
    if(pausedForQuota&&(status as ReviewedStatus|null)==='waiting_quota'){
      // Keep workspace intact and do NOT write final result.json until resumed and finished.
      report=buildReviewedReport({taskId:spec.taskId,mode:live?'live':'rehearsal',createdAt:now().toISOString(),status:'waiting_quota',reasons,cli,worker:{model:spec.model,effort:spec.effort},
        review:spec.review?{model:spec.review.model,effort:spec.review.effort}:null,limits:{...spec.limits,sessionCap:cap,transientErrorLimit:transientLimit},workspace:workspaceInfo,rounds,
        sessionsSpent,repairsUsed,reviewsUsed,acceptedStateSha256:null,delivery:null,sourceUnchanged:null,workspaceRemoved:false,quota});
    }else{
      let sourceUnchanged:boolean|null=null;
      if(sourceBefore)try{sourceUnchanged=sha(JSON.stringify(manifest(spec.source)))===sourceBefore;}catch{sourceUnchanged=false;}
      let workspaceRemoved=true;
      if(prepared){try{prepared.dispose();}catch{}workspaceRemoved=!fs.existsSync(prepared.runRoot);}
      if(status===null){
        if(!acceptedState||!delivery){status='rejected';reasons.push('NOT_ACCEPTED');}
        else if(sourceUnchanged!==true){status='rejected';reasons.push('SOURCE_CHANGED');}
        else if(live&&quota.reserveIntact===false){status='rejected';reasons.push('QUOTA_RESERVE_BREACHED');}
        else status='accepted';
      }
      if(sessionsSpent===0&&(status as ReviewedStatus)!=='blocked'){status='blocked';reasons.push('NO_SESSION');}
      report=buildReviewedReport({taskId:spec.taskId,mode:live?'live':'rehearsal',createdAt:now().toISOString(),status,reasons,cli,worker:{model:spec.model,effort:spec.effort},
        review:spec.review?{model:spec.review.model,effort:spec.review.effort}:null,limits:{...spec.limits,sessionCap:cap,transientErrorLimit:transientLimit},workspace:workspaceInfo,rounds,
        sessionsSpent,repairsUsed,reviewsUsed,acceptedStateSha256:status==='accepted'?acceptedState:null,delivery,sourceUnchanged,workspaceRemoved,quota});
      const text=JSON.stringify(report,null,2)+'\n';
      fs.writeFileSync(resultFile,text,{flag:'wx'});
      store.audit(taskCreated?spec.taskId:null,'native.result',{sha256:sha(text),status:report.status,liveAccepted:report.liveAccepted});
      if(taskCreated)store.finishTask(spec.taskId,report.status==='accepted'?'completed':report.status==='interrupted'?'interrupted':'failed',report.status);
    }
  }finally{store.close();release();}
  return report;
}

type ReportInput=Omit<ReviewedReport,'version'|'kind'|'liveAccepted'|'summary'|'reasons'|'status'>&{status:ReviewedStatus;reasons:string[]};
/** Deterministic: the same Host facts always give the same bytes. No model text appears in it. */
export function buildReviewedReport(input:ReportInput):ReviewedReport {
  const reasons=[...new Set(input.reasons)].sort(),status=input.status;
  const report:ReviewedReport={version:1,kind:'native-reviewed-run',taskId:input.taskId,mode:input.mode,createdAt:input.createdAt,status,liveAccepted:status==='accepted'&&input.mode==='live',reasons,
    cli:input.cli,worker:input.worker,review:input.review,limits:input.limits,workspace:input.workspace,rounds:input.rounds,sessionsSpent:input.sessionsSpent,repairsUsed:input.repairsUsed,reviewsUsed:input.reviewsUsed,
    acceptedStateSha256:status==='accepted'?input.acceptedStateSha256:null,delivery:input.delivery?{changesSha256:input.delivery.changesSha256,files:input.delivery.files,deletions:input.delivery.deletions,bytes:input.delivery.bytes}:null,
    sourceUnchanged:input.sourceUnchanged,workspaceRemoved:input.workspaceRemoved,quota:input.quota,summary:[]};
  const label:Record<ReviewedStatus,string>={accepted:'Kabul edildi',rejected:'Reddedildi','session-failed':t("report.1"),interrupted:'Kesildi',blocked:t("report.2"),waiting_quota:'Kota beklemesi'};
  const verdict=(r:RoundRecord)=>r.review?(r.review.verdict==='approve'?'onay':r.review.verdict==='request_changes'?'veto ('+(r.review.findings.blocker+r.review.findings.major)+' engelleyici bulgu)':t("reviewPipeline.3")+r.review.parse.code+')'):'inceleme yok';
  report.summary=[
    'Durum: '+label[status]+(input.mode==='rehearsal'?t("report.3"):'')+(reasons.length?' — '+reasons.join(', '):''),
    'CLI: Codex '+input.cli.version+' ('+input.cli.qualification+'); Worker '+input.worker.model+' / '+input.worker.effort+(input.review?'; Reviewer '+input.review.model+' / '+input.review.effort:'; Reviewer yok'),
    'Oturum: '+input.sessionsSpent+' / tavan '+input.limits.sessionCap+t("reviewPipeline.4")+input.repairsUsed+' / '+input.limits.maxRepairs+'; inceleme '+input.reviewsUsed+' / '+input.limits.maxReviews,
    ...input.rounds.map(r=>'Tur '+r.round+': Worker '+r.worker.outcome+(r.worker.resumed?' (resume)':'')+t("reviewPipeline.5")+(r.verification?(r.verification.passed?t("ui.98"):t("reviewPipeline.6")+r.verification.reasons.join(', ')+')'):t("reviewPipeline.7"))+'; '+verdict(r)),
    ...(report.delivery?['Teslim: '+report.delivery.files+' dosya, '+report.delivery.deletions+' silme, '+report.delivery.bytes+' bayt']:[]),
    t("report.8")+(input.sourceUnchanged===null?t("report.9"):input.sourceUnchanged?'evet':'HAYIR')+t("report.10")+(input.workspaceRemoved?'evet':t("overnight.15"))];
  return report;
}

/** Independent re-check of a finished reviewed task from disk. */
export function verifyReviewedTask(stateRoot:string,taskId:string):{taskId:string;valid:boolean;status:string;liveAccepted:boolean;checks:Record<string,boolean>} {
  const taskRoot=nativeTaskRoot(stateRoot,taskId),resultFile=path.join(taskRoot,'result.json');
  if(!fs.existsSync(resultFile))return {taskId,valid:false,status:'pending',liveAccepted:false,checks:{result:false}};
  const text=fs.readFileSync(resultFile,'utf8'),report=JSON.parse(text) as ReviewedReport,store=new Store(taskRoot);
  try{
    const anchor=store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.result'").all() as any[];
    const attempts=store.db.prepare('SELECT role,provider,status,session_id,round FROM attempts ORDER BY started_at').all() as any[];
    const reviews=(store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.review' ORDER BY seq").all() as any[]).map(r=>JSON.parse(r.detail_json));
    const workers=attempts.filter(a=>a.role==='worker'),reviewers=attempts.filter(a=>a.role==='reviewer');
    const codexWorkerIds=new Set(workers.filter(a=>a.provider==='codex').map(a=>a.session_id).filter(Boolean));
    const workerIds=new Set(workers.map(a=>a.session_id).filter(Boolean));
    const hadWorkerSwitch=(store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='native.provider_switch'").get() as any).n>0;
    const fallbackRows=(store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.model_fallback'").all() as any[]).map(r=>JSON.parse(r.detail_json));
    const totalFallbacks=fallbackRows.length;
    const workerFallbacks=fallbackRows.filter(f=>f.role==='worker').length;
    const reviewerFallbacks=fallbackRows.filter(f=>f.role==='reviewer').length;
    const delivery=path.join(taskRoot,'delivery'),last=report.rounds.at(-1);
    let deliveryOk=report.delivery===null&&!fs.existsSync(delivery);
    if(report.delivery&&last?.verification&&fs.existsSync(path.join(delivery,'changes.json'))){
      deliveryOk=sha(fs.readFileSync(path.join(delivery,'changes.json'),'utf8'))===report.delivery.changesSha256&&last.verification.accepted.every(c=>{
        if(c.kind==='delete')return true;const file=path.join(delivery,'files',...c.path.split('/'));
        return inside(path.join(delivery,'files'),file)&&fs.existsSync(file)&&sha(fs.readFileSync(file))===c.afterSha256;});
    }
    const reviewFilesOk=reviews.every((r,i)=>r.fileSha256===null?!fs.existsSync(path.join(taskRoot,'review-'+(i+1)+'.json')):
      fs.existsSync(path.join(taskRoot,'review-'+(i+1)+'.json'))&&sha(fs.readFileSync(path.join(taskRoot,'review-'+(i+1)+'.json'),'utf8'))===r.fileSha256);
    const checks:Record<string,boolean>={audit:store.verifyAudit().valid,result:anchor.length===1&&JSON.parse(anchor[0].detail_json).sha256===sha(text),
      sessionCap:attempts.length===report.sessionsSpent&&report.sessionsSpent<=report.limits.sessionCap+totalFallbacks&&workers.length<=1+report.limits.maxRepairs+workerFallbacks&&reviewers.length<=report.limits.maxReviews+reviewerFallbacks,
      // Codex Worker rounds resume the same CLI session unless a mid-run provider switch or probation model fallback occurred; Claude Worker rounds run fresh ephemeral sessions.
      workerIdentity:(codexWorkerIds.size<=1||hadWorkerSwitch||workerFallbacks>0||(report.status==='session-failed'&&report.reasons.includes('RESUME_IDENTITY_CHANGED')))&&workers.every(a=>a.status!=='succeeded'||a.session_id!==null),
      reviewerSeparate:reviewers.every(a=>a.session_id===null||!workerIds.has(a.session_id))&&new Set(reviewers.map(a=>a.session_id).filter(Boolean)).size===reviewers.filter(a=>a.session_id).length,
      reviewFiles:reviewFilesOk&&reviews.length===report.reviewsUsed,delivery:deliveryOk,workspaceRemoved:!fs.existsSync(path.join(taskRoot,'run'))&&report.workspaceRemoved,
      acceptedIsConsistent:report.status!=='accepted'||(!!last&&last.worker.outcome==='completed'&&last.verification?.passed===true&&report.acceptedStateSha256===last.verification.stateSha256&&
        (report.review===null||(last.review?.verdict==='approve'&&last.review.workspaceUnchanged&&last.review.stateSha256===last.verification.stateSha256))&&report.sourceUnchanged===true&&report.delivery!==null)};
    const valid=Object.values(checks).every(Boolean);
    return {taskId,valid,status:report.status,liveAccepted:valid&&report.liveAccepted,checks};
  }finally{store.close();}
}

/**
 * Finishes a reviewed task whose Host process died before it wrote a result. Nothing is resumed or retried: open attempts
 * are closed as failed, the workspace is removed, and the task is recorded as interrupted with HOST_RESTARTED. Refused
 * while the task's lock is held by a living process.
 */
export function recoverReviewedTask(stateRoot:string,taskId:string,now:()=>Date=()=>new Date()):{taskId:string;recovered:boolean;status:string} {
  const taskRoot=nativeTaskRoot(stateRoot,taskId),resultFile=path.join(taskRoot,'result.json');
  if(!fs.existsSync(taskRoot))throw new SafeError('NATIVE_TASK_UNKNOWN',t("errors.NATIVE_TASK_UNKNOWN"));
  const release=acquireLock(taskRoot);const store=new Store(taskRoot);
  try{
    if(fs.existsSync(resultFile))return {taskId,recovered:false,status:(JSON.parse(fs.readFileSync(resultFile,'utf8')) as ReviewedReport).status};
    const task=store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.task'").get() as any;
    if(!task)throw new SafeError('NATIVE_TASK_UNKNOWN',t("errors.NATIVE_TASK_UNKNOWN.2"));
    const detail=JSON.parse(task.detail_json),open=store.db.prepare("SELECT id FROM attempts WHERE status='running'").all() as any[];
    for(const a of open)store.finishAttempt(a.id,'failed',emptyUsage(),null,'HOST_RESTARTED',{model:null,effort:null,source:'none'});
    const spent=(store.db.prepare('SELECT COUNT(*) n FROM attempts').get() as any).n as number;
    const run=path.join(taskRoot,'run');if(fs.existsSync(run))removeTree(run);
    const created=!!store.db.prepare('SELECT id FROM tasks WHERE id=?').get(taskId);
    const report=buildReviewedReport({taskId,mode:detail.mode,createdAt:now().toISOString(),status:spent===0?'blocked':'interrupted',reasons:['HOST_RESTARTED'],
      cli:{version:'unknown',sha256:'unknown',qualification:'unknown'},worker:{model:detail.model,effort:detail.effort},review:detail.review?{model:detail.review.model,effort:detail.review.effort}:null,
      limits:{...detail.limits,sessionCap:detail.sessionCap,transientErrorLimit:detail.transientErrorLimit},workspace:null,rounds:[],sessionsSpent:spent,repairsUsed:0,reviewsUsed:0,
      acceptedStateSha256:null,delivery:null,sourceUnchanged:null,workspaceRemoved:!fs.existsSync(run),quota:{checked:0,eligible:null,reserveIntact:null}});
    const text=JSON.stringify(report,null,2)+'\n';
    store.audit(created?taskId:null,'native.recovered',{openAttempts:open.length,sessionsSpent:spent});
    fs.writeFileSync(resultFile,text,{flag:'wx'});
    store.audit(created?taskId:null,'native.result',{sha256:sha(text),status:report.status,liveAccepted:false});
    if(created)store.finishTask(taskId,'interrupted',report.status);
    return {taskId,recovered:true,status:report.status};
  }finally{store.close();release();}
}
