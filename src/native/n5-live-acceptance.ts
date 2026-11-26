// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * N5 live CEO acceptance: the one-time supervised experiment that runs the native CEO, Worker and Reviewer inside one
 * user grant, and the Host-side evaluation of what happened. The live script (scripts/n5-live-acceptance.ts) and the
 * model-free rehearsal use the same runN5Experiment; only the session runner behind the ticket differs, and the ticket
 * records which one it was ('provider' or 'loopback-simulated'). A rehearsal is never an acceptance.
 *
 * Order inside runN5Experiment (each step fails closed and the experiment stops before any model invocation):
 *   1. the authorization names this exact plan (grant, fixture, CLI, models, limits, invocation budget);
 *   2. no foreign codex.exe process; not cancelled; the ledger directory is new (one-time);
 *   3. the experiment marker is written (wx) and the grant is admitted with the user's reference;
 *   4. the registered `n5-live-acceptance` gate (fresh source-bound record, R0/N3/N4.1/N4.2 evidence, live-qualified
 *      CLI, fresh native-ceo conformance, quota for the whole invocation budget) passes through gatedInvoke;
 *   5. a ticket is issued from that pass and bound to the grant; driveGrant runs every role through it; every session
 *      passes its own production gate or quota guard first (CEO: native-ceo-session; Worker/Reviewer: the task gate
 *      and runReviewedTask's per-session guard);
 *   6. the ticket is closed, the grant Store is closed, and the Host verifies the closed ledgers read-only
 *      (verifyNativeGrant; terminal audit hash and entry count; SQLite file hashes) and evaluates the acceptance facts.
 * Nothing here applies a change to the repository, enables research or command network, or reruns anything.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Config} from '../config.ts';
import {SafeError,assertNoSecrets,jsonSafe} from '../security.ts';
import type {QuotaSnapshot} from '../types.ts';
import {UNSUPPORTED_CAPABILITIES,grantReserve,validateNativeGrant} from './grant.ts';
import type {NativeGrant} from './grant.ts';
import {NativeGrantState} from './grant-runner.ts';
import type {GrantTaskRuntime} from './grant-runner.ts';
import {driveGrant} from './grant-loop.ts';
import type {LoopResult} from './grant-loop.ts';
import {gatedInvoke,requirement} from './preflight.ts';
import type {ConformanceFact,PreflightInputs} from './preflight.ts';
import {bindLiveTicket,closeLiveTicket,issueLiveTicket,liveTicketUsage} from './live-ticket.ts';
import type {LiveTicket,TicketTransport} from './live-ticket.ts';
import {ledgerSnapshot,verifyNativeGrant} from './grant-verify.ts';
import {buildManifest} from './manifest.ts';
import {nativeTaskRoot} from './pipeline.ts';
import type {ReviewedReport} from './review-pipeline.ts';
import type {NativeSessionRequest,NativeSessionResult} from './session.ts';

const sha=(t:string|Buffer)=>createHash('sha256').update(t).digest('hex');
export const N5_EXPERIMENT_ID='n5-live-ceo-1';
export const N5_MODEL='gpt-6.1-sol';
export const N5_EFFORT='low';
export const N5_MAX_INVOCATIONS=6;
export const N5_EXPECTED_SEQUENCE=['ceo','worker','reviewer','ceo'] as const;
export const N5_MAX_STEPS=8;
/** Sessions the acceptance gate's quota check must cover at the start: the expected path. */
export const N5_GATE_PLANNED_SESSIONS=4;
/** The live record and ledger location. A rehearsal never writes either. */
export const N5_RECORD='docs/n5-live-acceptance.json';
export const N5_LEDGER_PARENT='native-grants';
export const N5_LEDGER_PREFIX='live-';
const MARKER='n5-experiment.json';

/** The grant the user authorizes for the experiment. Every capability without an enforced runtime is off. */
export function n5Grant(fixture:string):NativeGrant {
  return validateNativeGrant({version:1,kind:'native-grant',
    goal:'The repository is a small library whose unit tests fail. Investigate it, delegate one task that fixes the defect in src/ so that `node --test` passes without changing the tests, have it reviewed, and complete when the verified result is correct.',
    repository:{source:path.resolve(fixture)},
    scope:{paths:['src/**'],deletePaths:[],protectedPaths:['test/**','package.json'],maxFiles:3,maxTotalBytes:50000},
    commands:[{id:'unit-tests',argv:['{node}','--test'],expectExit:0,timeoutMs:120000}],requiredCommands:['unit-tests'],
    models:[{role:'ceo',model:N5_MODEL,efforts:[N5_EFFORT]},{role:'worker',model:N5_MODEL,efforts:[N5_EFFORT]},{role:'reviewer',model:N5_MODEL,efforts:[N5_EFFORT]}],
    limits:{maxTasks:1,maxTaskSessions:4,maxCeoSessions:2,maxRepairsPerTask:1,maxFollowUpsPerTask:0,maxConcurrentSessions:1,sessionTimeoutMs:900000,ceoTimeoutMs:900000},
    review:{required:true},quota:{minRemainingPercent:15},
    capabilities:{persistentWorkerSessions:true,ceoResearch:false,commandNetwork:false,paidApi:false,gitCommit:false,gitPush:false,publish:false,deploy:false,applyToRepository:false}});
}

export interface N5Plan {
  kind:'n5-live-acceptance-plan';version:1;experimentId:string;gate:'n5-live-acceptance';
  grant:NativeGrant;grantSha256:string;
  fixture:{path:string;files:number;manifestSha256:string};
  cli:{version:string;sha256:string};
  roles:{ceo:{model:string;effort:string};worker:{model:string;effort:string};reviewer:{model:string;effort:string}};
  invocations:{max:number;expected:number;expectedSequence:readonly string[]};
  disabled:string[];concurrency:1;maxSteps:number;
  outputs:{record:string;ledgers:string};
}
const fixtureDigest=(fixture:string)=>{const m=buildManifest(fixture);return {files:m.files.length,manifestSha256:sha(JSON.stringify(m.files.map(f=>[f.path,f.sha256,f.bytes])))};};
/** The exact plan the user authorizes by its SHA-256. Model-free: the CLI identity is observed by the caller. */
export function n5Plan(input:{project:string;fixture:string;cli:{version:string|null;sha256:string|null}}):{plan:N5Plan;planSha256:string} {
  if(!input.cli.version||!input.cli.sha256||!/^[0-9a-f]{64}$/.test(input.cli.sha256))throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE"));
  const grant=n5Grant(input.fixture),role={model:N5_MODEL,effort:N5_EFFORT};
  const plan:N5Plan={kind:'n5-live-acceptance-plan',version:1,experimentId:N5_EXPERIMENT_ID,gate:'n5-live-acceptance',grant,grantSha256:sha(jsonSafe(grant)),
    fixture:{path:path.relative(input.project,input.fixture).replaceAll('\\','/'),...fixtureDigest(input.fixture)},
    cli:{version:input.cli.version,sha256:input.cli.sha256},roles:{ceo:role,worker:role,reviewer:role},
    invocations:{max:N5_MAX_INVOCATIONS,expected:N5_EXPECTED_SEQUENCE.length,expectedSequence:N5_EXPECTED_SEQUENCE},
    disabled:[...UNSUPPORTED_CAPABILITIES],concurrency:1,maxSteps:N5_MAX_STEPS,outputs:{record:N5_RECORD,ledgers:N5_LEDGER_PARENT+'/'+N5_LEDGER_PREFIX+'<stamp>'}};
  return {plan,planSha256:sha(jsonSafe(plan))};
}

/** Why the one-time experiment can no longer run here: its record or any live ledger directory exists. */
export function n5PriorRun(project:string):string[] {
  const out:string[]=[];
  if(fs.existsSync(path.join(project,...N5_RECORD.split('/'))))out.push(N5_RECORD);
  const parent=path.join(project,N5_LEDGER_PARENT);
  if(fs.existsSync(parent))for(const e of fs.readdirSync(parent))if(e.toLowerCase().startsWith(N5_LEDGER_PREFIX))out.push(N5_LEDGER_PARENT+'/'+e);
  return out;
}
export function assertN5NotRun(project:string):void {
  const prior=n5PriorRun(project);
  if(prior.length)throw new SafeError('N5_ALREADY_RUN',t("errors.N5_ALREADY_RUN")+prior.join(', '));
}

export interface N5Authorization {planSha256:string;reference:string;}
/** The user's authorization must name this exact plan. Anything else refuses before any ledger or session exists. */
export function checkN5Authorization(planSha256:string,value:unknown):N5Authorization {
  const a=value as N5Authorization;
  if(!a||typeof a!=='object'||typeof a.planSha256!=='string'||typeof a.reference!=='string')throw new SafeError('N5_AUTHORIZATION_REQUIRED',t("errors.N5_AUTHORIZATION_REQUIRED"));
  if(!/^[0-9a-f]{64}$/.test(a.planSha256)||a.planSha256!==planSha256)throw new SafeError('N5_AUTHORIZATION_MISMATCH',t("errors.N5_AUTHORIZATION_MISMATCH"));
  const r=a.reference.trim();
  if(r.length<8||r.length>200||/[\x00-\x1f\x7f]/.test(r))throw new SafeError('N5_AUTHORIZATION_REQUIRED',t("errors.N5_AUTHORIZATION_REQUIRED.2"));
  assertNoSecrets(r);
  return {planSha256:a.planSha256,reference:r};
}

export interface N5Runtime {
  project:string;config:Config;
  /** The experiment's own ledger directory. Must not exist; it is created here (the one-time anchor for the live run). */
  root:string;
  plan:{plan:N5Plan;planSha256:string};authorization:N5Authorization;
  transport:TicketTransport;
  executable:string;tools:{node:string;git:string|null;gitRoot:string|null};toolchainReady:boolean;
  /** Facts for the n5-live-acceptance gate: the anchored record, the CLI identity, the registry, CEO conformance, quota. */
  gateInputs:(scratch:string,signal:AbortSignal)=>Promise<PreflightInputs>;
  quota:(cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>;
  workspaceConformance:()=>ConformanceFact|null;ceoConformance:()=>ConformanceFact|null;
  /** The ticket's session runner: runNativeSession for the live run; a loopback adapter for the rehearsal; a fake in tests. */
  invoke:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;
  /** codex.exe processes this run did not start. Must be zero before and after. */
  foreignProcesses:()=>Promise<number>;
  /** Digest of Host state that must not change (historical evidence, provider registry, the fixture's own tree). */
  protectedDigest:()=>string;
  signal:AbortSignal;
  /** Tests only. */
  observe?:GrantTaskRuntime['observe'];verifyRun?:GrantTaskRuntime['verifyRun'];now?:()=>Date;
}

export interface N5Facts {
  transport:TicketTransport;
  gate:{state:'passed'|'failed'|'not-run';failures:string[]};
  error:string|null;
  invocations:{index:number;role:string;model:string;effort:string}[];
  ceo:{outcome:string|null;commands:number;decision:null|{accepted:boolean;kind:string|null;tasks:number;violations:string[]};deliveriesShown:number;processesObserved:boolean;unsandboxed:number}[];
  tasks:{key:string;state:string;status:string|null;verifyValid:boolean|null;hostVerificationPassed:boolean;reviews:(string|null)[];repairsUsed:number;
    workspaceRemoved:boolean;sessions:{role:string;processesObserved:boolean;unsandboxed:number;usageReported:boolean}[]}[];
  grant:{state:string|null;code:string|null;stopped:string|null};
  verification:{valid:boolean;completionVerified:boolean;completionSuccessful:boolean;problems:string[]}|null;
  ledgers:{grant:{sqliteSha256:string;auditValid:boolean;auditCount:number;auditHead:string|null}|null;tasks:{taskId:string;sqliteSha256:string;auditValid:boolean;auditCount:number;auditHead:string|null}[];error:string|null};
  cleanup:{ceoRunsLeft:number;storesClosed:boolean};
  processes:{foreignBefore:number|null;foreignAfter:number|null};
  protectedUnchanged:boolean|null;fixtureUnchanged:boolean|null;
}
/**
 * Pure: the acceptance criteria. `passed` is a live acceptance only with the real provider transport; a rehearsal that
 * meets every other criterion reports `rehearsalPassed` and the reason N5_SIMULATED_PROVIDER.
 */
export function evaluateN5(f:N5Facts):{passed:boolean;rehearsalPassed:boolean;reasons:string[]} {
  const r:string[]=[];const add=(ok:boolean,code:string)=>{if(!ok)r.push(code);};
  add(f.gate.state==='passed','N5_GATE_NOT_PASSED');
  add(f.error===null,'N5_ERROR');
  const roles=f.invocations.map(i=>i.role);
  add(roles.length>=N5_EXPECTED_SEQUENCE.length&&roles.length<=N5_MAX_INVOCATIONS,'N5_INVOCATION_COUNT');
  add(roles[0]==='ceo'&&roles.at(-1)==='ceo'&&roles.filter(x=>x==='ceo').length===2,'N5_CEO_SEQUENCE');
  add(f.invocations.every(i=>i.model===N5_MODEL&&i.effort===N5_EFFORT),'N5_MODEL_CONFIGURATION');
  const [first,last]=[f.ceo[0],f.ceo.at(-1)];
  add(f.ceo.length===2,'N5_CEO_SESSIONS');
  add(!!first&&first.outcome==='completed'&&first.commands>0,'N5_CEO_DID_NOT_INSPECT');
  add(!!first?.decision&&first.decision.accepted&&first.decision.kind==='plan'&&first.decision.tasks===1,'N5_CEO_PLAN_NOT_ACCEPTED');
  add(!!last&&f.ceo.length===2&&last.deliveriesShown===1,'N5_CEO_NOT_SHOWN_VERIFIED_RESULT');
  add(!!last?.decision&&f.ceo.length===2&&last.decision.accepted&&last.decision.kind==='complete','N5_CEO_DID_NOT_COMPLETE');
  add(f.ceo.every(c=>c.processesObserved&&c.unsandboxed===0),'N5_CEO_PROCESSES');
  const t=f.tasks[0];
  add(f.tasks.length===1&&t.state==='accepted'&&t.status==='accepted'&&t.verifyValid===true,'N5_TASK_NOT_ACCEPTED');
  // Without a task N5_TASK_NOT_ACCEPTED already says it; the per-task criteria below then only apply to a task that ran.
  add(!t||t.hostVerificationPassed,'N5_HOST_VERIFICATION');
  add(!t||t.reviews.length>=1&&t.reviews.at(-1)==='approve','N5_REVIEW_MISSING');
  add(!t||t.repairsUsed<=1,'N5_REPAIR_LIMIT');
  add(!t||t.workspaceRemoved,'N5_WORKSPACE_NOT_REMOVED');
  add(f.tasks.every(x=>x.sessions.every(s=>s.processesObserved&&s.unsandboxed===0)),'N5_TASK_PROCESSES');
  add(f.tasks.every(x=>x.sessions.every(s=>s.usageReported)),'N5_USAGE_MISSING');
  add(f.grant.state==='completed'&&f.grant.stopped==='completed','N5_GRANT_NOT_COMPLETED');
  add(!!f.verification&&f.verification.valid,'N5_GRANT_VERIFICATION');
  add(!!f.verification&&f.verification.completionVerified&&f.verification.completionSuccessful,'N5_COMPLETION_NOT_SUCCESSFUL');
  add(!!f.ledgers.grant&&f.ledgers.grant.auditValid&&f.ledgers.tasks.length===f.tasks.length&&f.ledgers.tasks.every(x=>x.auditValid)&&f.ledgers.error===null,'N5_LEDGER_SNAPSHOT');
  add(f.cleanup.ceoRunsLeft===0&&f.cleanup.storesClosed,'N5_CLEANUP');
  add(f.processes.foreignBefore===0&&f.processes.foreignAfter===0,'N5_FOREIGN_PROCESS');
  add(f.protectedUnchanged===true&&f.fixtureUnchanged===true,'N5_PROTECTED_STATE_CHANGED');
  const rehearsalPassed=r.length===0;
  if(f.transport!=='provider')r.push('N5_SIMULATED_PROVIDER');
  return {passed:r.length===0,rehearsalPassed,reasons:r};
}

const errorCode=(e:unknown)=>e instanceof SafeError?e.code:'INTERNAL_ERROR';
export interface N5Outcome {
  kind:'n5-live-experiment';version:1;experimentId:string;planSha256:string;authorizationReference:string;transport:TicketTransport;
  startedAt:string;finishedAt:string;grantId:string|null;root:string;
  facts:N5Facts;evaluation:{passed:boolean;rehearsalPassed:boolean;reasons:string[]};
  loop:{steps:unknown[];stopped:LoopResult['stopped']|null;reportSha256:string|null};
  ticket:{max:number;closed:boolean}|null;
}

/** The experiment. Throws only before its ledger exists; afterwards every failure is part of the returned outcome. */
export async function runN5Experiment(rt:N5Runtime):Promise<N5Outcome> {
  const auth=checkN5Authorization(rt.plan.planSha256,rt.authorization);
  const startedAt=new Date().toISOString(),{plan,planSha256}=rt.plan;
  if(plan.experimentId!==N5_EXPERIMENT_ID||plan.grantSha256!==sha(jsonSafe(validateNativeGrant(plan.grant))))throw new SafeError('N5_PLAN_MISMATCH',t("errors.N5_PLAN_MISMATCH"));
  if(rt.signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED.4"));
  const foreignBefore=await rt.foreignProcesses();
  if(foreignBefore!==0)throw new SafeError('N5_FOREIGN_PROCESS',t("errors.N5_FOREIGN_PROCESS"));
  const protectedBefore=rt.protectedDigest(),fixture=path.resolve(plan.grant.repository.source);
  if(JSON.stringify(fixtureDigest(fixture))!==JSON.stringify({files:plan.fixture.files,manifestSha256:plan.fixture.manifestSha256}))throw new SafeError('N5_PLAN_MISMATCH',t("errors.N5_PLAN_MISMATCH.2"));
  const root=path.resolve(rt.root);
  // Non-recursive: the directory must be new. This is the one-time anchor; a second run on it is refused here.
  try{fs.mkdirSync(root);}catch(e:any){if(e?.code==='EEXIST')throw new SafeError('N5_ALREADY_RUN',t("errors.N5_ALREADY_RUN.2"));throw e;}
  fs.writeFileSync(path.join(root,MARKER),JSON.stringify({kind:'n5-live-experiment-start',version:1,experimentId:N5_EXPERIMENT_ID,planSha256,authorizationReference:auth.reference,
    transport:rt.transport,startedAt,plan},null,2)+'\n',{flag:'wx'});

  const facts:N5Facts={transport:rt.transport,gate:{state:'not-run',failures:[]},error:null,invocations:[],ceo:[],tasks:[],grant:{state:null,code:null,stopped:null},verification:null,
    ledgers:{grant:null,tasks:[],error:null},cleanup:{ceoRunsLeft:0,storesClosed:false},processes:{foreignBefore,foreignAfter:null},protectedUnchanged:null,fixtureUnchanged:null};
  let state:NativeGrantState|null=null,grantId:string|null=null,ticket:LiveTicket|null=null,loop:LoopResult|null=null,ticketInfo:N5Outcome['ticket']=null;
  const taskIds:string[]=[];
  try{
    state=new NativeGrantState(root);
    const s=state;
    grantId=s.submit(plan.grant,{actor:'user',reference:auth.reference});
    const gid=grantId,grantHash=s.grant(gid).hash;
    if(grantHash!==plan.grantSha256)throw new SafeError('N5_PLAN_MISMATCH',t("errors.N5_PLAN_MISMATCH.3"));
    s.store.audit(null,'n5.experiment_started',{experimentId:N5_EXPERIMENT_ID,planSha256,grantId:gid,transport:rt.transport,authorizationReference:auth.reference,
      maxInvocations:N5_MAX_INVOCATIONS,expectedSequence:N5_EXPECTED_SEQUENCE});
    const scratch=path.join(root,'host');fs.mkdirSync(scratch,{recursive:true});
    try{
      await gatedInvoke(s.store,null,requirement('n5-live-acceptance'),async()=>{
        const inputs=await rt.gateInputs(scratch,rt.signal);
        // Defence in depth: the CLI the gate sees is the one in the authorized plan.
        if(inputs.executable.version!==plan.cli.version||inputs.executable.sha256!==plan.cli.sha256)throw new SafeError('N5_PLAN_MISMATCH',t("errors.N5_PLAN_MISMATCH.4"));
        // Headroom for the expected path at the guard's conservative default allowance. The full budget (6) at the
        // default 15 points per short-window session could never pass (100 - used - 90 > reserve); every session,
        // including a repair, still passes its own quota check immediately before it starts.
        // The grant's reserve applies when it is stricter than the configured one, as in every CEO and Worker step.
        const config=structuredClone(inputs.config);config.overnight.ceo_min_remaining_percent=grantReserve(plan.grant,config.overnight.ceo_min_remaining_percent);
        return {...inputs,config,plannedSessions:N5_GATE_PLANNED_SESSIONS};
      },async pass=>{
        facts.gate.state='passed';
        ticket=issueLiveTicket(pass,{experimentId:N5_EXPERIMENT_ID,planSha256,grantSha256:grantHash,models:plan.grant.models,maxInvocations:N5_MAX_INVOCATIONS,
          transport:rt.transport,invoke:rt.invoke,audit:(k,d)=>s.store.audit(null,k,d)});
        bindLiveTicket(ticket,gid,grantHash);
        try{
          loop=await driveGrant(s,gid,{
            task:{project:rt.project,config:rt.config,executable:rt.executable,tools:rt.tools,provider:{kind:'live'},quota:rt.quota,toolchainReady:rt.toolchainReady,
              conformance:rt.workspaceConformance,observeProcesses:true,signal:rt.signal,transientErrorLimit:3,observe:rt.observe,verifyRun:rt.verifyRun,now:rt.now},
            ceo:{available:true,model:N5_MODEL,effort:N5_EFFORT,executable:rt.executable,tools:rt.tools,provider:{kind:'live'},conformance:rt.ceoConformance,
              observeProcesses:true,transientErrorLimit:3},
            live:ticket},{maxSteps:N5_MAX_STEPS});
        }finally{const u=liveTicketUsage(ticket);closeLiveTicket(ticket);facts.invocations=u.invocations;ticketInfo={max:u.max,closed:true};}
      });
    }catch(e){
      if(errorCode(e)==='PREFLIGHT_FAILED'&&facts.gate.state==='not-run'){facts.gate={state:'failed',failures:(e as any).decision?.failures??['PREFLIGHT_INPUTS_UNAVAILABLE']};}
      throw e;
    }
  }catch(e){facts.error=errorCode(e);}
  finally{
    if(state){
      try{
        const st=grantId?state.state(grantId):null;
        facts.grant={state:st?.state??null,code:st?.code??null,stopped:(loop as LoopResult|null)?.stopped.kind??null};
        if(grantId){
          for(const t of state.tasks(grantId))taskIds.push(t.taskId);
          const started=(state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.ceo_session_started' ORDER BY seq").all() as any[]).map(r=>JSON.parse(r.detail_json));
          const ceoSteps=((loop as LoopResult|null)?.steps??[]).filter(x=>x.kind==='ceo') as (LoopResult['steps'][number]&{kind:'ceo'})[];
          facts.ceo=ceoSteps.map(c=>{const p=c.processes as any,shown=started.find(d=>d.sessionKey===c.sessionKey);
            return {outcome:c.outcome,commands:c.commands?.total??0,decision:c.decision?{accepted:c.decision.accepted,kind:c.decision.kind,tasks:c.decision.tasks,violations:c.decision.violations}:null,
              deliveriesShown:Array.isArray(shown?.deliveries)?shown.deliveries.length:0,processesObserved:!!p&&p.observed>0,unsandboxed:p?p.unexpectedUnsandboxed.length:0};});
          for(const t of state.tasks(grantId)){
            const file=path.join(nativeTaskRoot(state.tasksRoot,t.taskId),'result.json');
            let r:ReviewedReport|null=null;try{if(fs.existsSync(file))r=JSON.parse(fs.readFileSync(file,'utf8'));}catch{r=null;}
            const sessions=(r?.rounds??[]).flatMap(x=>[{role:'worker',s:x.worker},...(x.reviewSession?[{role:'reviewer',s:x.reviewSession}]:[])]).map(({role,s})=>({role,
              processesObserved:!!s.processes&&s.processes.observed>0,unsandboxed:s.processes?s.processes.unexpectedUnsandboxed.length:0,usageReported:s.usageReported}));
            const lastVerification=[...(r?.rounds??[])].reverse().find(x=>x.verification)?.verification??null;
            facts.tasks.push({key:t.key,state:t.state,status:r?.status??null,verifyValid:t.verifyValid,hostVerificationPassed:!!lastVerification&&lastVerification.passed===true,
              reviews:(r?.rounds??[]).filter(x=>x.review).map(x=>x.review!.verdict??null),repairsUsed:r?.repairsUsed??0,workspaceRemoved:r?.workspaceRemoved===true,sessions});
          }
        }
      }catch(e){facts.error??=errorCode(e);}
      finally{state.close();facts.cleanup.storesClosed=true;}
    }
  }
  // Final verification on closed ledgers only: read-only, refusing uncheckpointed sidecars.
  if(grantId){
    const v=verifyNativeGrant(root,grantId);
    facts.verification={valid:v.valid,completionVerified:v.report.completion.verified,completionSuccessful:v.report.completion.successful,problems:v.problems.map(p=>p.code)};
    try{
      const g=ledgerSnapshot(root);facts.ledgers.grant={sqliteSha256:g.sqliteSha256,auditValid:g.auditValid,auditCount:g.auditCount,auditHead:g.auditHead};
      for(const id of taskIds){const x=ledgerSnapshot(nativeTaskRoot(path.join(root,'tasks'),id));facts.ledgers.tasks.push({taskId:id,sqliteSha256:x.sqliteSha256,auditValid:x.auditValid,auditCount:x.auditCount,auditHead:x.auditHead});}
    }catch(e){facts.ledgers.error=e instanceof SafeError?e.code:'GRANT_LEDGER_UNREADABLE';}
  }
  const ceoRuns=path.join(root,'ceo-runs');facts.cleanup.ceoRunsLeft=fs.existsSync(ceoRuns)?fs.readdirSync(ceoRuns).length:0;
  try{facts.processes.foreignAfter=await rt.foreignProcesses();}catch{facts.processes.foreignAfter=null;}
  facts.protectedUnchanged=rt.protectedDigest()===protectedBefore;
  try{facts.fixtureUnchanged=JSON.stringify(fixtureDigest(fixture))===JSON.stringify({files:plan.fixture.files,manifestSha256:plan.fixture.manifestSha256});}catch{facts.fixtureUnchanged=false;}
  const l=loop as LoopResult|null;
  return {kind:'n5-live-experiment',version:1,experimentId:N5_EXPERIMENT_ID,planSha256,authorizationReference:auth.reference,transport:rt.transport,startedAt,finishedAt:new Date().toISOString(),
    grantId,root,facts,evaluation:evaluateN5(facts),loop:{steps:l?.steps??[],stopped:l?.stopped??null,reportSha256:l?.reportSha256??null},ticket:ticketInfo};
}
