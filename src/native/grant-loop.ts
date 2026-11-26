// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t as tr } from '../i18n/index.ts';
/**
 * N5.4: the Host loop of a native grant.
 *
 *   grant (user, Host ingress) -> [CEO session: production preflight, reserved, investigates in its own copy, decides]
 *   -> Host validates the decision against the grant -> Host creates bound tasks -> [task: production preflight, claimed
 *   once, Worker, Host verification, optional Reviewer, bounded repair] -> Host-verified briefs go to the next CEO
 *   session -> ... -> complete | escalate | budget exhausted | waiting.
 *
 * The loop is deterministic Host code. A model never decides what the loop does next; it can only propose a decision
 * the Host validates. Every iteration consumes a bounded resource (a CEO session or a task, both capped by the grant),
 * and maxSteps bounds one call, so the loop always ends. Nothing executed is ever replayed: a task id runs at most
 * once, a CEO session key is used once, and recovery turns unknown outcomes into finished records.
 *
 * Approved planning is not authorized execution: a validated decision only creates queued tasks. Execution of each
 * task (and each CEO session) additionally needs a passed production preflight at that moment: qualified CLI, sandbox
 * conformance of its profile, toolchain, and quota for every session it may use under the grant's reserve.
 *
 * CEO unavailability follows the approved Restricted Finisher policy (docs/PHASE-2B.md): the Host itself (not a
 * substitute model) finishes the work the CEO already planned and the Host already created, then stops and waits for
 * the CEO without starting new work. Live sessions stay closed until the N5 supervised live acceptance; the only way in
 * is an N5 live-acceptance ticket (live-ticket.ts) bound to this grant, with every step live and no scripted override.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {CatalogEffort,Config} from '../config.ts';
import {SafeError,jsonSafe} from '../security.ts';
import {acquireLock} from '../store.ts';
import {modelProvider} from '../routing.ts';
import {isAntigravityProvider} from '../types.ts';
import type {NativeProvider,QuotaSnapshot} from '../types.ts';
import {isQualified,loadRegistry,observeExecutable} from '../providers/versions.ts';
import {activeSimulatedQuota,applySimulatedQuota,providerReserve,selectProviderForRole,summarizeRoleAvailability} from './quota-policy.ts';
import type {ProviderSwitchRecord,RoleProviderAvailability,UncheckedQuotaNotice,WaitingQuotaDetail} from './quota-policy.ts';
import type {RoleProviderChoice} from './run-project.ts';
import type {HostRunSessionSummary} from './host-run.ts';
import type {ScriptedTurn} from './scripted-provider.ts';
import type {NativeSessionRequest,NativeSessionResult} from './session.ts';
import {runCeoSession} from './ceo.ts';
import {buildCeoPrompt} from './ceo-prompt.ts';
import type {CeoBriefing,TaskBrief} from './ceo-prompt.ts';
import {strandedTasks} from './ceo-decision.ts';
import {assertFinisherTaskScope,buildFinisherHandoff,formatFinisherExplanationTr} from './finisher.ts';
import type {FinisherReportSummary,NativeFinisherHandoff,NativeFinisherReason,SimulateCeoUnavailableMode} from './finisher.ts';
import {grantReserve,grantedRuntimeEfforts} from './grant.ts';
import {executeGrantTask,nativeGrantReport} from './grant-runner.ts';
import type {GrantTaskOutcome,GrantTaskRuntime,NativeGrantState} from './grant-runner.ts';
import {failedPreflight,gatedInvoke,isPreflightPass,preflightQuotaRefusal,requirement} from './preflight.ts';
import type {ConformanceFact} from './preflight.ts';
import {nativeTaskRoot} from './pipeline.ts';
import {verifyReviewedTask} from './review-pipeline.ts';
import type {ReviewedReport,ReviewedRuntime} from './review-pipeline.ts';
import {
  classifyModelRuntimeError,
  disableModelOnRuntimeError,
  isModelOnProbation,
  loadModelCatalog,
  modelMaturityMap,
  recordModelLiveSuccess,
  recordExplicitModelUse,
  resolveKnownGoodModel,
} from './model-catalog.ts';
import {requireLiveTicket} from './live-ticket.ts';
import type {ProgressPayload} from './progress.ts';
import type {LiveTicket} from './live-ticket.ts';

const sha=(t:string|Buffer)=>createHash('sha256').update(t).digest('hex');
const MAX_DELIVERY_INSPECTIONS=5;

/**
 * Classifies whether a Host failure code is transient (timeout, quota wait, provider rate-limit, network).
 * Any other Host code is treated as deterministic/non-transient: two identical failures in a row stop the grant.
 */
export function isTransientFailureCode(code:string):boolean {
  return /^(?:TIMEOUT|WAITING_QUOTA|PREFLIGHT_QUOTA_INELIGIBLE|PROVIDER_RETRY_LIMIT|.*RATE_LIMIT.*|.*NETWORK.*|TRANSIENT_.*|ECONNRESET|ETIMEDOUT|EAI_AGAIN)$/.test(code);
}

export interface CeoLoopRuntime {
  /** Whether the CEO provider can be used now (Host quota/cooldown/availability view). False: Finisher behaviour. */
  available:boolean;
  providerName?:NativeProvider;
  model:string;effort:CatalogEffort;
  executable:string;
  /** Codex executable for MXC `host_run` when CEO runs on Claude or Antigravity. */
  codexExecutable?:string;
  tools:{node:string;git:string|null;gitRoot:string|null};
  /** Scripted: one script per CEO session, in order of the grant's CEO slots. */
  provider:{kind:'live'}|{kind:'scripted';scripts:ScriptedTurn[][]};
  /** The newest model-free conformance run of the native-ceo profile. */
  conformance:()=>ConformanceFact|null;
  session?:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;
  observeProcesses?:boolean;transientErrorLimit?:number|null;
  /** Rehearsal evidence only: tool status tokens of each CEO session (see ceo.ts). */
  captureToolResults?:boolean;
  onProgress?:(phase:ProgressPayload)=>void;
  /** Step 6/8: dynamic per-session CEO provider selection. */
  roleChoice?:RoleProviderChoice;
  claudeExecutable?:string;
  antigravityExecutable?:string;
  simulatedQuota?:Record<string,number>|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  /** Step 8 testing aid: simulate CEO becoming unavailable after first accepted plan (never persisted). */
  simulateUnavailable?:SimulateCeoUnavailableMode|null;
  /** Step 8: when true, Host Finisher completes admitted tasks to `completed_by_finisher` instead of stopping in `waiting_ceo`. */
  completeByFinisherOnUnavailable?:boolean;
  onProviderSwitch?:(sw:ProviderSwitchRecord)=>void;
  onWaitingQuota?:(detail:WaitingQuotaDetail)=>void;
  onUncheckedQuota?:(notice:UncheckedQuotaNotice)=>void;
  explicitModel?:string;
  onModelFallback?:(ev:{role:'ceo';provider:NativeProvider;failedModel:string;fallbackModel:string;reason:string})=>void;
  onResolvedModel?:(ev:{provider:NativeProvider;model:string;resolvedModel:string})=>void;
  codexSmokePromotion?:boolean;
}
export interface GrantLoopRuntime {
  task:GrantTaskRuntime;
  /** Scripted Worker/Reviewer turns per task key (rehearsal). Default: task.provider for every task. */
  scriptsFor?:(taskKey:string)=>ReviewedRuntime['provider'];
  ceo:CeoLoopRuntime;
  /** N5 live acceptance only: the ticket bound to this grant. Required (and only meaningful) when every provider is live. */
  live?:LiveTicket;
  baseline?:CeoBriefing['baseline'];
}
export type LoopStep=
  {kind:'task';taskId:string;key:string;state:string;preflight:'passed'|'failed';failures:string[];failureRole?:'worker'|'reviewer'|null;failureCode?:string|null}|
  {kind:'ceo';provider?:NativeProvider;sessionKey:string|null;preflight:'passed'|'failed';failures:string[];failureCode?:string|null;outcome:string|null;toolResults?:string[]|null;commands?:{total:number;failed:number};fileChanges?:number;processes?:unknown;toolUseCounts?:Record<string,number>;hostRun?:HostRunSessionSummary;readOnlyUnchanged?:boolean;decision:null|{accepted:boolean;kind:string|null;parseCode:string|null;violations:string[];tasks:number}}|
  {kind:'finisher';inherited:string[];reason?:NativeFinisherReason;simulated?:boolean}|
  {kind:'error';code:string};
export interface LoopResult {
  steps:LoopStep[];
  stopped:{kind:'wait'|'completed'|'completed_without_ceo_review'|'completed_by_finisher'|'max-steps'|'error';code:string};
  state:ReturnType<NativeGrantState['state']>;
  reportSha256:string;
  finisher?:FinisherReportSummary|null;
}

/** Host-verified briefs of every task. A task whose evidence does not verify is reported as unverifiable, with no detail. */
export function collectTaskBriefs(state:NativeGrantState,grantId:string,inspectRoot:string|null=null):{briefs:TaskBrief[];deliveries:{name:string;dir:string;key:string}[]} {
  const tasks=state.tasks(grantId),briefs:TaskBrief[]=[],deliveries:{name:string;dir:string;key:string}[]=[];
  const accepted=tasks.filter(t=>t.state==='accepted').slice(-MAX_DELIVERY_INSPECTIONS);
  accepted.forEach((t,i)=>deliveries.push({name:'delivery-'+(i+1),dir:path.join(nativeTaskRoot(state.tasksRoot,t.taskId),'delivery'),key:t.key}));
  for(const t of tasks){
    const base={key:t.key,state:t.state,followUpOf:t.task.followUpOf,dependsOn:t.task.dependsOn,objectiveSha256:sha(t.task.objective),
      scope:{paths:t.task.scope.paths,deletePaths:t.task.scope.deletePaths},worker:t.task.worker,review:t.task.review?{model:t.task.review.model,effort:t.task.review.effort}:null,
      limits:t.task.limits,sessionCap:t.task.sessionCap,sessionsSpent:t.sessionsSpent};
    const root=nativeTaskRoot(state.tasksRoot,t.taskId),file=path.join(root,'result.json');
    if(t.state==='queued'||t.state==='running'||!fs.existsSync(file)){briefs.push({...base,result:null,evidence:t.state==='queued'||t.state==='running'?'not-run':'unverifiable'});continue;}
    const text=fs.readFileSync(file);
    if(t.resultSha256!==sha(text)||!verifyReviewedTask(state.tasksRoot,t.taskId).valid){briefs.push({...base,result:null,evidence:'unverifiable'});continue;}
    const r=JSON.parse(text.toString('utf8')) as ReviewedReport,last=[...r.rounds].reverse().find(x=>x.verification)?.verification??null;
    const reviews=r.rounds.filter(x=>x.review).map((x,i)=>{
      const f=path.join(root,'review-'+(i+1)+'.json');let findings:{severity:string;path:string|null;line:number|null;title:string;detail:string}[]=[];
      if(x.review?.fileSha256&&fs.existsSync(f)){const body=fs.readFileSync(f);if(sha(body)===x.review.fileSha256)findings=(JSON.parse(body.toString('utf8')).report?.findings??[]).map((g:any)=>({severity:String(g.severity),path:g.path??null,line:g.line??null,title:String(g.title),detail:String(g.detail)}));}
      return {round:x.round,verdict:x.review?.verdict??null,blocking:(x.review?.findings.blocker??0)+(x.review?.findings.major??0),findings};});
    const d=deliveries.find(x=>x.key===t.key);
    briefs.push({...base,evidence:'verified',result:{status:r.status,reasons:r.reasons,repairsUsed:r.repairsUsed,reviewsUsed:r.reviewsUsed,
      verification:last&&{passed:last.passed,commands:last.commands.map(c=>({id:c.id,passed:c.passed,exitCode:c.exitCode})),accepted:last.accepted.map(c=>({path:c.path,kind:c.kind,bytes:c.bytes})),rejected:last.rejected},
      reviews,delivery:r.delivery?{files:r.delivery.files,deletions:r.delivery.deletions,bytes:r.delivery.bytes,inspectionDir:d&&inspectRoot?path.join(inspectRoot,d.name):null}:null}});
  }
  return {briefs,deliveries};
}

/** One CEO turn: preflight, reservation, session in its own environment, decision admitted by the Host. */
export async function runGrantCeoStep(state:NativeGrantState,grantId:string,rt:GrantLoopRuntime):Promise<LoopStep> {
  const ceo=rt.ceo,t=rt.task;
  if(ceo.provider.kind==='live'&&!rt.live)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',tr("errors.CAPABILITY_NOT_IMPLEMENTED"));
  const {grant,hash:grantHash}=state.grant(grantId),now=t.now?.().getTime()??Date.now();
  if(ceo.provider.kind==='live')requireLiveTicket(rt.live,grantId,grantHash);
  const config:Config=structuredClone(t.config);config.overnight.ceo_min_remaining_percent=grantReserve(grant,config.overnight.ceo_min_remaining_percent);
  const scratch=path.join(state.root,'host');fs.mkdirSync(scratch,{recursive:true});
  const step:LoopStep&{kind:'ceo'}={kind:'ceo',sessionKey:null,preflight:'failed',failures:[],outcome:null,decision:null};
  const release=acquireLock(state.root,'controller');
  try{
    if(!state.store.verifyAudit().valid)throw new SafeError('AUDIT_INVALID',tr("errors.AUDIT_INVALID.2"));
    const st=state.state(grantId);
    if(st.state!=='active'&&!(st.state==='waiting_quota'&&(st.notBefore===null||st.notBefore<=now)))throw new SafeError('GRANT_NOT_ACTIVE',tr("errors.GRANT_NOT_ACTIVE")+st.state);
    let ceoProvider:NativeProvider=ceo.providerName??modelProvider(ceo.model)??'codex';
    let ceoModel=ceo.model;
    let ceoEffort=ceo.effort;
    let ceoExecutable=ceo.executable;
    const codexExe=ceo.codexExecutable??t.executable;
    const claudeExe=ceo.claudeExecutable??t.claudeExecutable??config.executables.claude;
    const agyExe=ceo.antigravityExecutable??t.antigravityExecutable??config.executables.antigravity;
    const ceoRequirementFor=(provider:NativeProvider)=>{
      if(provider==='claude')return requirement('native-claude-ceo');
      if(provider==='antigravity-gemini')return requirement('native-antigravity-gemini-ceo');
      if(provider==='antigravity-claude')return requirement('native-antigravity-claude-ceo');
      return ceo.codexSmokePromotion?requirement('native-codex-smoke-ceo'):requirement('native-ceo-session');
    };
    const registry=(ceo.provider.kind!=='live'&&t.registryOverride)?t.registryOverride:loadRegistry(t.project);
    let selectedSwitch:ProviderSwitchRecord|null=null;
    let selectedUnchecked:UncheckedQuotaNotice|null=null;
    let cachedCodexCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
    let cachedClaudeCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
    let cachedAgyCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
    let preflightQuota:QuotaSnapshot[]|null=null;
    let dynamicSelection=false;
    let providerAvailability:{worker:RoleProviderAvailability;reviewer:RoleProviderAvailability}|undefined;
    const canHandOffToFinisher=ceo.completeByFinisherOnUnavailable===true&&state.tasks(grantId).length>0;

    if(ceo.roleChoice){
      dynamicSelection=true;
      const slot=state.ledgerView(grantId).ceoSessionsUsed;
      cachedCodexCli=await (t.observe??observeExecutable)(codexExe,scratch,{signal:t.signal});
      const needClaudeObs=ceo.roleChoice==='claude'||ceo.roleChoice==='auto'||t.roleProviders?.worker==='claude'||t.roleProviders?.worker==='auto'||t.roleProviders?.reviewer==='claude'||t.roleProviders?.reviewer==='auto';
      const needAgyObs=isAntigravityProvider(ceo.roleChoice)||ceo.roleChoice==='auto'||isAntigravityProvider(t.roleProviders?.worker)||t.roleProviders?.worker==='auto'||isAntigravityProvider(t.roleProviders?.reviewer)||t.roleProviders?.reviewer==='auto';
      if(needClaudeObs){
        cachedClaudeCli=await (t.observe??observeExecutable)(claudeExe,scratch,{signal:t.signal});
      }
      if(needAgyObs&&agyExe){
        cachedAgyCli=await (t.observe??observeExecutable)(agyExe,scratch,{signal:t.signal});
      }
      let realQuota:QuotaSnapshot[]=[];
      try{realQuota=await t.quota(scratch,t.signal??AbortSignal.timeout(60000));}catch{realQuota=[];}
      const codexMinLevel=ceo.codexSmokePromotion?'offline':'live';
      const codexQual=!!cachedCodexCli.version&&!!cachedCodexCli.sha256&&isQualified(registry,'codex','native-exec',cachedCodexCli.version,cachedCodexCli.sha256,codexMinLevel);
      const claudeCeoQual=!!cachedClaudeCli?.version&&!!cachedClaudeCli?.sha256&&isQualified(registry,'claude','native-worker-hosttool',cachedClaudeCli.version,cachedClaudeCli.sha256,'offline');
      const claudeRevQual=!!cachedClaudeCli?.version&&!!cachedClaudeCli?.sha256&&isQualified(registry,'claude','native-readonly',cachedClaudeCli.version,cachedClaudeCli.sha256,'offline');
      const agyCeoQual=!!cachedAgyCli?.version&&!!cachedAgyCli?.sha256&&isQualified(registry,'antigravity','native-worker-hosttool',cachedAgyCli.version,cachedAgyCli.sha256,'offline');
      const agyRevQual=!!cachedAgyCli?.version&&!!cachedAgyCli?.sha256&&isQualified(registry,'antigravity','native-readonly',cachedAgyCli.version,cachedAgyCli.sha256,'offline');
      const activeSim=activeSimulatedQuota(ceo.simulatedQuota,ceo.simulateUntil,now,ceo.simulateFrom);
      const sel=selectProviderForRole('ceo',ceo.roleChoice,realQuota,config,{
        now,stage:slot===0?'ceo-plan':'ceo-decision',requestedModel:ceo.model,requestedEffort:ceo.effort,
        samples:t.consumption?.(),realSnapshots:realQuota,simulatedQuota:activeSim,simulateFrom:ceo.simulateFrom,simulateUntil:ceo.simulateUntil,
        qualified:{codex:codexQual,claude:claudeCeoQual,'antigravity-claude':agyCeoQual,'antigravity-gemini':agyCeoQual},grant,
      });
      if(!sel.ok){
        state.store.audit(null,'native.role_preflight',failedPreflight('ceo-dispatch',sel.code,{
          message:sel.message,evaluations:sel.evaluations,
          versions:{codex:cachedCodexCli?.version??null,claude:cachedClaudeCli?.version??null,antigravity:cachedAgyCli?.version??null},
        }));
        t.onQuotaRefusal?.(sel.message);
        if(sel.waitingQuota)ceo.onWaitingQuota?.(sel.waitingQuota);
        const failCode=sel.code==='WAITING_QUOTA'?'PREFLIGHT_QUOTA_INELIGIBLE':sel.code;
        step.failures=[failCode];
        if(!(canHandOffToFinisher&&(failCode==='PREFLIGHT_QUOTA_INELIGIBLE'||failCode==='PREFLIGHT_PROVIDER_UNQUALIFIED'))){
          if(failCode==='PREFLIGHT_QUOTA_INELIGIBLE'){
            const retryAt=sel.resumeAfter?Date.parse(sel.resumeAfter):now+(t.quotaRetryMs??config.overnight.poll_interval_ms);
            state.setState(grantId,'waiting_quota','WAITING_QUOTA',retryAt);
          }else{
            state.setState(grantId,'blocked',failCode);
          }
        }
        return step;
      }
      ceoProvider=sel.provider as NativeProvider;
      ceoModel=sel.model;
      ceoEffort=sel.effort;
      ceoExecutable=isAntigravityProvider(ceoProvider)?agyExe:ceoProvider==='claude'?claudeExe:codexExe;
      selectedSwitch=sel.switchRecord;
      selectedUnchecked=sel.uncheckedNotice;
      preflightQuota=applySimulatedQuota(realQuota,activeSim);
      if(t.roleProviders){
        providerAvailability=summarizeRoleAvailability(
          {worker:t.roleProviders.worker,reviewer:t.roleProviders.reviewer},
          realQuota,config,{
            now,samples:t.consumption?.(),simulatedQuota:activeSim,simulateFrom:ceo.simulateFrom,simulateUntil:ceo.simulateUntil,
            qualifiedWorker:{codex:codexQual,claude:claudeCeoQual,'antigravity-claude':agyCeoQual,'antigravity-gemini':agyCeoQual},
            qualifiedReviewer:{codex:codexQual,claude:claudeRevQual,'antigravity-claude':agyRevQual,'antigravity-gemini':agyRevQual},
          },
        );
      }
    }

    step.provider=ceoProvider;
    const ceoReq=ceoRequirementFor(ceoProvider);
    await gatedInvoke(state.store,null,ceoReq,async()=>{
      const first=state.ledgerView(grantId).ceoSessionsUsed===0;
      if(first&&!dynamicSelection)config.overnight.ceo_min_remaining_percent=Math.max(config.overnight.ceo_min_remaining_percent,config.overnight.worker_min_remaining_percent);
      const cli=dynamicSelection
        ?(isAntigravityProvider(ceoProvider)?cachedAgyCli!:ceoProvider==='claude'?cachedClaudeCli!:cachedCodexCli!)
        :await (t.observe??observeExecutable)(ceoExecutable,scratch,{signal:t.signal});
      const codexCli=dynamicSelection
        ?cachedCodexCli!
        :(ceoProvider!=='codex'?await (t.observe??observeExecutable)(codexExe,scratch,{signal:t.signal}):cli);
      let quota:QuotaSnapshot[]|null=preflightQuota;
      if(quota===null){try{quota=await t.quota(scratch,t.signal??AbortSignal.timeout(60000));}catch{quota=null;}}
      return {now,sourceFingerprint:null,record:null,executable:{version:cli.version,sha256:cli.sha256},sandboxCliSha256:codexCli.sha256,
        registry,toolchain:t.toolchainReady,
        conformance:ceo.conformance(),quota,
        ...(dynamicSelection?{reserveOverride:providerReserve(ceoProvider,config)}:{}),
        config,plannedSessions:dynamicSelection?1:(first&&ceoProvider==='codex'?3:1),consumption:t.consumption?.()};
    },async pass=>{
      if(!isPreflightPass(pass))throw new SafeError('PREFLIGHT_FAILED',tr("errors.PREFLIGHT_FAILED"));
      step.preflight='passed';
      if(selectedUnchecked)ceo.onUncheckedQuota?.(selectedUnchecked);
      if(selectedSwitch){
        state.store.audit(null,'native.provider_switch',{grantId,...selectedSwitch});
        ceo.onProviderSwitch?.(selectedSwitch);
      }
      const catalog=ceo.provider.kind==='live'?loadModelCatalog(t.project,t.config,{registerRouting:false}):null;
      const model=catalog?.models.find(m=>m.provider===ceoProvider&&m.model===ceoModel);
      const explicit=ceo.explicitModel===ceoModel;
      if(ceo.provider.kind==='live'&&explicit)recordExplicitModelUse(t.project,t.config,ceoProvider,ceoModel,ceoEffort);
      else if(model&&model.status!=='enabled')throw new SafeError('MODEL_DISABLED',tr("errors.MODEL_DISABLED", { p0: ceoProvider, p1: ceoModel }));
      const slot=state.ledgerView(grantId).ceoSessionsUsed;
      const key=state.reserveCeoSession(grantId,ceoModel,ceoEffort);step.sessionKey=key;
      const runRoot=path.join(state.root,'ceo-runs',key),inspectRoot=path.join(runRoot,'inspect');
      const {briefs,deliveries}=collectTaskBriefs(state,grantId,inspectRoot),view=state.ledgerView(grantId);
      const maturityMap=modelMaturityMap(catalog,t.config);
      const explicitReviewer=t.explicitModels?.reviewer?.model;
      if(explicitReviewer)delete maturityMap[explicitReviewer];
      const prompt=buildCeoPrompt({grant,grantSha256:state.grant(grantId).hash,ceoSession:{slot:slot+1,max:grant.limits.maxCeoSessions},
        budgets:{tasks:{used:view.tasks.length,max:grant.limits.maxTasks},taskSessions:{committed:view.taskSessionsCommitted,max:grant.limits.maxTaskSessions}},
        tasks:briefs,decisions:state.decisions(grantId).map(({decisionId:_d,...d})=>d),
        layout:{experiment:path.join(runRoot,'experiment','workspace'),repository:path.join(inspectRoot,'repository')},userNotes:state.userNotes(grantId),
        baseline:rt.baseline,hasStandIns:!!t.privacy?.standIns?.length,ue5:t.ue5,ue5HostBuild:!!t.ue5Host,ceoProvider,providerAvailability,...(Object.keys(maturityMap).length?{modelMaturity:maturityMap}:{})});
      let retriedModelFallback=false;
      for(let attempt=0;attempt<2;attempt++){
        const attemptRunRoot=attempt===0?runRoot:path.join(state.root,'ceo-runs',key+'-fallback');
        state.store.audit(null,'native.ceo_session_started',{grantId,sessionKey:key,slot:slot+1,provider:ceoProvider,model:ceoModel,effort:ceoEffort,promptSha256:sha(prompt),
          deliveries:deliveries.map(d=>({name:d.name,taskKey:d.key})),preflight:pass.decisionSha256,...(attempt>0?{modelFallbackRetry:true}:{})});
        ceo.onProgress?.({
          kind:slot===0?'ceo-plan':'ceo-decide',
          provider:ceoProvider,
          model:ceoModel,
          effort:ceoEffort,
        });
        let out;
        try{
          out=await runCeoSession({sessionKey:key,provider:ceoProvider,source:grant.repository.source,prompt,model:ceoModel,effort:ceoEffort,timeoutMs:grant.limits.ceoTimeoutMs,
            inspections:deliveries.map(d=>({name:d.name,dir:d.dir})),forbidden:[path.join(state.root,'.state'),state.tasksRoot,scratch],realProject:t.realProject,ue5:t.ue5,ue5HostBuild:!!t.ue5Host,agentExclude:t.privacy?.patterns,standIns:t.privacy?.standIns},
            {project:t.project,runRoot:attemptRunRoot,executable:ceoExecutable,codexExecutable:codexExe,tools:ceo.tools,provider:ceo.provider.kind==='live'?{kind:'live'}:{kind:'scripted',script:ceo.provider.scripts[slot]??[]},
              live:ceo.provider.kind==='live'?{ticket:rt.live!,grantId,grantSha256:grantHash}:undefined,
              session:ceo.session,observeProcesses:ceo.observeProcesses,signal:t.signal,transientErrorLimit:ceo.transientErrorLimit,captureToolResults:ceo.captureToolResults,
              onHostRun:ceoProvider!=='codex'?entry=>state.store.audit(null,'native.host_run',{grantId,sessionKey:key,role:'ceo',...entry}):undefined});
        }catch(e){
          const code=e instanceof SafeError?e.code:'CEO_SESSION_ERROR';state.failCeoSession(grantId,key,code);step.outcome='error:'+code;step.failureCode=code;step.failures.push(code);return;
        }
        step.outcome=out.outcome;step.toolResults=out.toolResults;step.commands=out.commands;step.fileChanges=out.fileChanges;step.processes=out.processes;
        step.toolUseCounts=out.toolUseCounts;step.hostRun=out.hostRun;step.readOnlyUnchanged=out.readOnlyUnchanged;
        if(out.resolvedModel){
          ceo.onResolvedModel?.({provider:ceoProvider,model:ceoModel,resolvedModel:out.resolvedModel});
        }
        const leaked=!!out.processes&&out.processes.unexpectedUnsandboxed.length>0;
        state.store.audit(null,'native.ceo_session_finished',{grantId,sessionKey:key,provider:ceoProvider,outcome:out.outcome,reasons:out.reasons,closed:out.closed,durationMs:out.durationMs,
          commands:out.commands,fileChanges:out.fileChanges,usage:out.usage,usageReported:out.usageReported,rawSha256:out.rawSha256,runRemoved:out.runRemoved,readOnlyUnchanged:out.readOnlyUnchanged,
          ...(out.resolvedModel?{resolvedModel:out.resolvedModel}:{}),
          ...(out.toolUseCounts?{toolUseCounts:out.toolUseCounts}:{}),
          ...(out.hostRun?{hostRun:{calls:out.hostRun.calls,totalDurationMs:out.hostRun.totalDurationMs,truncatedCalls:out.hostRun.truncatedCalls}}:{}),
          processes:out.processes?{observed:out.processes.observed,sandboxed:out.processes.sandboxed,unexpectedUnsandboxed:out.processes.unexpectedUnsandboxed.length,
            ...(ceoProvider!=='codex'?{observedImages:out.processes.observedImages??[],unexpectedImages:out.processes.unexpectedUnsandboxed}:{})}:null});
        // Only a cleanly finished session can decide. On probation/model error, disable & immediately retry THE SAME CEO STEP with known-good model.
        if(out.outcome!=='completed'||!out.closed||leaked||!out.runRemoved||!out.readOnlyUnchanged){
          let failCode=leaked?(isAntigravityProvider(ceoProvider)?'ANTIGRAVITY_PROCESS_UNSANDBOXED':ceoProvider==='claude'?'CLAUDE_PROCESS_UNSANDBOXED':'CEO_PROCESS_UNSANDBOXED'):
            !out.readOnlyUnchanged?(isAntigravityProvider(ceoProvider)?'ANTIGRAVITY_READONLY_MODIFIED_WORKSPACE':'CLAUDE_READONLY_MODIFIED_WORKSPACE'):
            !out.runRemoved?'CEO_RUN_NOT_REMOVED':
            (out.reasons[0]??'CEO_SESSION_FAILED');
          if(ceo.provider.kind==='live'&&!retriedModelFallback&&out.closed&&!leaked&&out.runRemoved&&out.readOnlyUnchanged){
            const isProbation=!!model&&(isModelOnProbation(model,t.config)||explicit&&model.status!=='enabled');
            const modelErr=classifyModelRuntimeError(out.reasons,out.errorDetail,{
              isProbation,explicit,
              turnsStarted:out.turnsStarted,
              exitCode:out.exitCode,
            });
            if(modelErr){
              const knownGood=resolveKnownGoodModel(t.config,catalog,ceoProvider);
              if(isProbation||explicit)failCode=modelErr;
              const dis=disableModelOnRuntimeError(t.project,t.config,ceoProvider,ceoModel,modelErr,{
                previousModel:knownGood.model,
                requestedEffort:isProbation?knownGood.effort:ceoEffort,
                provenOnly:explicit||isProbation,
                grantEfforts:model=>grantedRuntimeEfforts(grant,'ceo',model),
              });
              if(dis.fallbackModel){
                const prevModel=ceoModel;
                ceoModel=dis.fallbackModel;
                if(dis.fallbackEffort)ceoEffort=dis.fallbackEffort;
                ceo.model=ceoModel;
                ceo.effort=ceoEffort;
                retriedModelFallback=true;
                state.store.audit(null,'native.model_fallback',{grantId,sessionKey:key,role:'ceo',provider:ceoProvider,failedModel:prevModel,fallbackModel:ceoModel,reason:modelErr,probation:isProbation});
                ceo.onModelFallback?.({role:'ceo',provider:ceoProvider,failedModel:prevModel,fallbackModel:ceoModel,reason:modelErr});
                continue;
              }
            }
          }
          step.failureCode=failCode;
          step.failures.push(failCode);
          state.failCeoSession(grantId,key,failCode);
          return;
        }
        if(ceo.provider.kind==='live'){
          try{recordModelLiveSuccess(t.project,t.config,ceoProvider,ceoModel,{effort:ceoEffort});}catch{/* best-effort */}
        }
        const a=state.admitDecision(grantId,key,out.rawFinalMessage);
        step.decision={accepted:a.accepted,kind:a.kind,parseCode:a.parseCode,violations:[...new Set(a.violations.map(v=>v.code))],tasks:a.taskIds.length};
        break;
      }
    });
  }catch(e){
    if(e instanceof SafeError&&e.code==='PREFLIGHT_FAILED'&&step.preflight==='failed'){
      const message=preflightQuotaRefusal((e as any).decision);if(message)t.onQuotaRefusal?.(message);
      step.failures=(e as any).decision?.failures??['PREFLIGHT_INPUTS_UNAVAILABLE'];
      const finisherEligibleFail=ceo.completeByFinisherOnUnavailable===true&&state.tasks(grantId).length>0&&
        step.failures.every(f=>f==='PREFLIGHT_QUOTA_INELIGIBLE'||f==='PREFLIGHT_PROVIDER_UNQUALIFIED'||f==='PREFLIGHT_QUOTA_UNREADABLE');
      if(!finisherEligibleFail){
        if(step.failures.length===1&&step.failures[0]==='PREFLIGHT_QUOTA_INELIGIBLE')state.setState(grantId,'waiting_quota','WAITING_QUOTA',now+(t.quotaRetryMs??config.overnight.poll_interval_ms));
        else state.setState(grantId,'blocked',step.failures[0]);
      }
      return step;
    }
    throw e;
  }finally{release();}
  return step;
}

/**
 * Drives a grant until it completes, waits or reaches maxSteps. Safe to call again at any time (after a restart call
 * recoverNativeGrant first): it continues from the durable ledger and never repeats executed work.
 */
export async function driveGrant(state:NativeGrantState,grantId:string,rt:GrantLoopRuntime,options:{maxSteps?:number}={}):Promise<LoopResult> {
  const liveSteps=[rt.task.provider.kind,rt.ceo.provider.kind].filter(k=>k==='live').length;
  if(liveSteps&&!rt.live)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',tr("errors.CAPABILITY_NOT_IMPLEMENTED.2"));
  if(liveSteps){
    // All or nothing: a live grant has no scripted role and no per-task provider override.
    if(liveSteps!==2||rt.scriptsFor)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',tr("errors.CAPABILITY_NOT_IMPLEMENTED.3"));
    requireLiveTicket(rt.live,grantId,state.grant(grantId).hash);
  }
  const maxSteps=options.maxSteps??64;
  if(!Number.isInteger(maxSteps)||maxSteps<1||maxSteps>256)throw new SafeError('LOOP_INVALID',tr("errors.LOOP_INVALID"));
  const steps:LoopStep[]=[];let stopped:LoopResult['stopped']|null=null;
  let finisherHandoff:NativeFinisherHandoff|null=null;
  let ceoEffectivelyAvailable=rt.ceo.available;
  const finisherCompletionMode=rt.ceo.completeByFinisherOnUnavailable===true||rt.ceo.simulateUnavailable==='after-plan';
  const buildFinisherSummary=():FinisherReportSummary|null=>{
    if(!finisherHandoff)return null;
    const acceptedTaskKeys=state.tasks(grantId).filter(t=>t.state==='accepted').map(t=>t.key);
    return {
      active:true,
      reason:finisherHandoff.reason,
      simulated:finisherHandoff.simulated,
      inheritedTaskIds:[...finisherHandoff.inheritedTaskIds],
      admittedTaskKeys:[...finisherHandoff.admittedTaskKeys],
      acceptedTaskKeys,
      explanation:formatFinisherExplanationTr({
        reason:finisherHandoff.reason,
        simulated:finisherHandoff.simulated,
        acceptedCount:acceptedTaskKeys.length,
        totalAdmitted:finisherHandoff.admittedTaskKeys.length,
      }),
    };
  };
  const activateFinisher=(reason:NativeFinisherReason,simulated=false):NativeFinisherHandoff=>{
    if(finisherHandoff)return finisherHandoff;
    const handoff=buildFinisherHandoff(state,grantId,reason,{simulated,now:rt.task.now?.().getTime()});
    finisherHandoff=handoff;
    ceoEffectivelyAvailable=false;
    state.store.audit(null,'native.finisher_active',{
      grantId,
      inherited:handoff.inheritedTaskIds,
      reason:handoff.reason,
      simulated:handoff.simulated,
      newWork:false,
      manifestSha256:handoff.manifestSha256,
    });
    steps.push({kind:'finisher',inherited:handoff.inheritedTaskIds,reason:handoff.reason,simulated:handoff.simulated});
    rt.ceo.onProgress?.(
      tr("grantLoop.2", { p0: simulated?tr("finisher.1"):'', p1: reason, p2: handoff.inheritedTaskIds.length }),
    );
    return handoff;
  };
  const closeStrandedForFinisher=()=>{
    const stranded=strandedTasks(state.ledgerView(grantId));
    if(!stranded.size)return;
    state.store.atomic(()=>{
      for(const t of state.tasks(grantId).filter(x=>stranded.has(x.key)&&x.state==='queued')){
        state.store.db.prepare("UPDATE native_task_state SET state='blocked',sessions_spent=0 WHERE task_id=? AND state='queued'").run(t.taskId);
        state.store.audit(t.taskId,'native.grant_task_finished',{grantId,state:'blocked',status:null,reasons:['DEPENDENCY_FAILED'],sessionsSpent:0,resultSha256:null,verifyValid:null});
      }
    });
  };
  // One driver per grant state at a time; each step also holds the execution lock.
  const release=acquireLock(state.root,'run');
  try{
  const finish=(s:LoopResult['stopped']):LoopResult=>{
    const report=nativeGrantReport(state,grantId),text=jsonSafe(report),st=state.state(grantId);
    const outcomeEvent=s.kind==='completed'||s.kind==='completed_without_ceo_review'||s.kind==='completed_by_finisher'?'native.grant_outcome':'native.grant_loop_stopped';
    const finisherSummary=buildFinisherSummary();
    state.store.audit(null,outcomeEvent,{grantId,stopped:s,state:st,reportSha256:sha(text),
      ...(finisherSummary?{finisher:{reason:finisherSummary.reason,simulated:finisherSummary.simulated,admittedTasks:finisherSummary.admittedTaskKeys.length,acceptedTasks:finisherSummary.acceptedTaskKeys.length}}:{}),
      accepted:report.tasks.filter(t=>t.state==='accepted').map(t=>({key:t.key,resultSha256:t.resultSha256})),steps:steps.length});
    return {steps,stopped:s,state:st,reportSha256:sha(text),...(finisherSummary?{finisher:finisherSummary}:{})};
  };
  // The CEO is back: a grant that waited only for it resumes.
  const initial=state.state(grantId);
  if(rt.ceo.available&&initial.state==='waiting_ceo')state.setState(grantId,'active',null);
  const consecutiveFailure:Partial<Record<'ceo'|'worker'|'reviewer',{code:string;count:number}>>={};
  const recordRoleOutcome=(role:'ceo'|'worker'|'reviewer',code:string|null):string|null=>{
    if(code==='MODEL_UNAVAILABLE')return null;
    if(!code||isTransientFailureCode(code)){delete consecutiveFailure[role];return null;}
    const prev=consecutiveFailure[role];
    if(prev&&prev.code===code){
      prev.count++;
      if(prev.count>=2)return code;
    }else{
      consecutiveFailure[role]={code,count:1};
    }
    return null;
  };
  for(let i=0;i<maxSteps&&!stopped;i++){
    if(!state.store.verifyAudit().valid){steps.push({kind:'error',code:'AUDIT_INVALID'});if(state.state(grantId).state!=='completed')state.setState(grantId,'blocked','AUDIT_INVALID');stopped={kind:'error',code:'AUDIT_INVALID'};break;}
    const action=state.nextAction(grantId,{ceoAvailable:ceoEffectivelyAvailable,now:rt.task.now?.().getTime()});
    if(action.kind==='wait'){
      if(action.code==='GRANT_COMPLETED'){stopped={kind:'completed',code:'GRANT_COMPLETED'};break;}
      if(state.state(grantId).state==='completed_without_ceo_review'){
        stopped={kind:'completed_without_ceo_review',code:action.code};break;
      }
      if(state.state(grantId).state==='completed_by_finisher'){
        stopped={kind:'completed_by_finisher',code:action.code};break;
      }
      const activeFinisher=finisherHandoff as NativeFinisherHandoff|null;
      if(activeFinisher&&(action.code==='CEO_UNAVAILABLE'||action.code==='CEO_BUDGET_EXHAUSTED')){
        closeStrandedForFinisher();
        const hasAcceptedWork=state.tasks(grantId).some(t=>t.state==='accepted');
        if(hasAcceptedWork&&finisherCompletionMode){
          if(state.state(grantId).state==='active')state.setState(grantId,'completed_by_finisher',activeFinisher.reason);
          stopped={kind:'completed_by_finisher',code:activeFinisher.reason};break;
        }
        if(state.state(grantId).state==='active')state.setState(grantId,'waiting_ceo',activeFinisher.reason);
        stopped={kind:'wait',code:activeFinisher.reason};break;
      }
      if(action.code==='CEO_UNAVAILABLE'){
        if(finisherCompletionMode&&state.tasks(grantId).length>0){
          activateFinisher('CEO_UNAVAILABLE',false);
          closeStrandedForFinisher();
          const hasAcceptedWork=state.tasks(grantId).some(t=>t.state==='accepted');
          if(hasAcceptedWork){
            if(state.state(grantId).state==='active')state.setState(grantId,'completed_by_finisher','CEO_UNAVAILABLE');
            stopped={kind:'completed_by_finisher',code:'CEO_UNAVAILABLE'};break;
          }
        }
        // Finisher: everything the CEO planned is done or cannot start; wait for the CEO without new work.
        if(state.state(grantId).state==='active')state.setState(grantId,'waiting_ceo','CEO_UNAVAILABLE');
      }
      if(action.code==='CEO_BUDGET_EXHAUSTED'){
        const hasAcceptedWork=state.tasks(grantId).some(t=>t.state==='accepted');
        if(hasAcceptedWork){
          if(state.state(grantId).state==='active')state.setState(grantId,'completed_without_ceo_review','CEO_BUDGET_EXHAUSTED');
          stopped={kind:'completed_without_ceo_review',code:'CEO_BUDGET_EXHAUSTED'};break;
        }
        if(state.state(grantId).state==='active')state.setState(grantId,'waiting_user_authority','CEO_BUDGET_EXHAUSTED');
      }
      stopped={kind:'wait',code:action.code};break;
    }
    if(action.kind==='task'){
      if(!ceoEffectivelyAvailable&&!finisherHandoff&&!steps.some(s=>s.kind==='finisher')){
        if(finisherCompletionMode){
          activateFinisher('CEO_UNAVAILABLE',false);
        }else{
          const inherited=state.tasks(grantId).filter(t=>t.state==='queued').map(t=>t.taskId);
          state.store.audit(null,'native.finisher_active',{grantId,inherited,reason:'CEO_UNAVAILABLE',newWork:false});steps.push({kind:'finisher',inherited,reason:'CEO_UNAVAILABLE',simulated:false});
        }
      }
      if(finisherHandoff){
        assertFinisherTaskScope(finisherHandoff,state,grantId,action.taskId);
      }
      const key=state.tasks(grantId).find(t=>t.taskId===action.taskId)!.key;
      let out:GrantTaskOutcome;
      try{out=await executeGrantTask(state,grantId,action.taskId,liveSteps?{...rt.task,live:rt.live}:rt.scriptsFor?{...rt.task,provider:rt.scriptsFor(key)}:rt.task);}
      catch(e){
        const code=e instanceof SafeError?e.code:'TASK_ERROR';steps.push({kind:'error',code});
        // A task that cannot be executed safely stops the grant for the user; it is never retried automatically.
        if(state.state(grantId).state!=='completed')state.setState(grantId,'blocked',code);
        stopped={kind:'error',code};break;
      }
      const lastRound=out.report?.rounds.at(-1);
      const taskFailRole:'worker'|'reviewer'|null=out.state==='accepted'||out.state==='waiting_quota'||out.preflight==='failed'?null
        :lastRound?.reviewSession&&(lastRound.reviewSession.outcome!=='completed'||!lastRound.review?.parse.ok||!lastRound.review?.workspaceUnchanged||(lastRound.reviewSession.processes?.unexpectedUnsandboxed.length??0)>0)?'reviewer'
        :'worker';
      const taskFailCode=taskFailRole?out.report?.reasons.find(r=>r!=='REPAIR_LIMIT'&&r!=='REVIEW_LIMIT'&&r!=='NOT_ACCEPTED')??out.report?.reasons[0]??null:null;
      steps.push({kind:'task',taskId:action.taskId,key,state:out.state,preflight:out.preflight,failures:out.failures,failureRole:taskFailRole,failureCode:taskFailCode});
      if(out.preflight==='failed'){stopped={kind:'wait',code:out.failures[0]};break;}
      if(out.state==='waiting_quota'){stopped={kind:'wait',code:'WAITING_QUOTA'};break;}
      if(taskFailRole){
        const repeated=recordRoleOutcome(taskFailRole,taskFailCode);
        if(repeated){
          state.store.audit(null,'native.grant_repeated_failure',{grantId,role:taskFailRole,code:repeated,attempts:2});
          if(state.state(grantId).state!=='completed')state.setState(grantId,'blocked',repeated);
          stopped={kind:'error',code:repeated};break;
        }
      }else{
        delete consecutiveFailure.worker;
        delete consecutiveFailure.reviewer;
      }
      continue;
    }
    let step:LoopStep;
    try{step=await runGrantCeoStep(state,grantId,rt);}
    catch(e){const code=e instanceof SafeError?e.code:'CEO_ERROR';steps.push({kind:'error',code});if(state.state(grantId).state!=='completed')state.setState(grantId,'blocked',code);stopped={kind:'error',code};break;}
    steps.push(step);
    if(step.kind==='ceo'&&step.preflight==='failed'){
      const failCode=step.failures[0]??'PREFLIGHT_FAILED';
      const canFinishOnCeoQuota=finisherCompletionMode&&state.tasks(grantId).length>0&&
        (failCode==='PREFLIGHT_QUOTA_INELIGIBLE'||failCode==='PREFLIGHT_PROVIDER_UNQUALIFIED'||failCode==='PREFLIGHT_QUOTA_UNREADABLE');
      if(canFinishOnCeoQuota){
        activateFinisher('CEO_QUOTA_UNAVAILABLE',false);
        continue;
      }
      stopped={kind:'wait',code:failCode};break;
    }
    if(step.kind==='ceo'){
      if(rt.ceo.simulateUnavailable==='after-plan'&&step.decision?.accepted&&step.decision.kind==='plan'&&state.tasks(grantId).length>0){
        activateFinisher('CEO_SIMULATED_UNAVAILABLE',true);
        continue;
      }
      const decisionFailCode=step.decision&&!step.decision.accepted
        ?(step.decision.parseCode??(step.decision.violations.length?[...step.decision.violations].sort().join('+'):'DECISION_REJECTED'))
        :null;
      const ceoFailCode=step.decision?.accepted?null:(step.failureCode??decisionFailCode);
      const repeated=recordRoleOutcome('ceo',ceoFailCode);
      if(repeated){
        state.store.audit(null,'native.grant_repeated_failure',{grantId,role:'ceo',code:repeated,attempts:2});
        if(finisherCompletionMode&&state.tasks(grantId).length>0){
          activateFinisher('CEO_REPEATED_FAILURE',false);
          continue;
        }
        const cur=state.state(grantId).state;
        if(cur!=='completed'&&cur!=='completed_without_ceo_review'&&cur!=='completed_by_finisher')state.setState(grantId,'blocked',repeated);
        stopped={kind:'error',code:repeated};break;
      }
    }
  }
  return finish(stopped??{kind:'max-steps',code:'LOOP_STEP_LIMIT'});
  }finally{release();}
}
