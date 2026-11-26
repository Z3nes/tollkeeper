// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * In-process capability for live native sessions inside a grant.
 *
 * The N5 entry points (ceo.ts, grant-loop.ts, grant-runner.ts) refuse `provider:{kind:'live'}` with
 * CAPABILITY_NOT_IMPLEMENTED unless they receive a ticket from an audited preflight pass. The historical
 * N5 entry also binds the authorized plan hash. A normal run binds only its admitted grant.
 * It is bound once to exactly one grant (by id and grant hash). Every live session goes through `ticketSession`, which
 * counts the invocation before it starts, refuses one over the budget, a non-live mode, an ungranted model/effort, a
 * profile that does not match the role, or a session without Host process observation, and writes every invocation to
 * the experiment ledger before it is made. A closed ticket refuses everything.
 *
 * This is a procedural guard inside one Host process, like PreflightPass: it keeps the live path closed to every caller
 * that does not go through the gate. It is not a defence against code that is already
 * running with the Host's privileges.
 */
import {SafeError} from '../security.ts';
import type {CatalogEffort} from '../config.ts';
import type {NativeProvider} from '../types.ts';
import {isPreflightPass} from './preflight.ts';
import type {PreflightPass} from './preflight.ts';
import type {NativeSessionRequest,NativeSessionResult} from './session.ts';
import {classifyModelRuntimeError} from './model-catalog.ts';

export type LiveRole='ceo'|'worker'|'reviewer';
/**
 * What the ticket's runner reaches. 'provider' is the real provider through the CLI's own login; 'loopback-simulated' is a
 * Host-owned scripted loopback used only by the model-free rehearsal. Recorded on every invocation, so a rehearsal
 * ledger can never be mistaken for a live one.
 */
export type TicketTransport='provider'|'loopback-simulated';
export interface LiveTicket {readonly experimentId:string;readonly planSha256:string|null;}
interface TicketState {
  auditPrefix:'n5'|'native.run';grantSha256:string;grantId:string|null;max:number;closed:boolean;transport:TicketTransport;
  allowed:Record<LiveRole,{model:string;efforts:readonly string[]}[]>;
  invocations:{index:number;role:LiveRole;model:string;effort:string}[];
  probationModels:Set<string>;
  explicitModels:Set<string>;
  probationFailures:number;
  invoke:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;
  audit:(kind:string,detail:Record<string,unknown>)=>void;
}
const TICKETS=new WeakMap<object,TicketState>();
const SPENT_PASSES=new WeakSet<object>();
const closed=(why:string)=>new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED.7")+why);

export interface TicketRequest {
  experimentId:string;planSha256:string;grantSha256:string;
  /** The grant's models per role (NativeGrant.models). */
  models:{role:string;model:string;efforts:string[]}[];
  maxInvocations:number;
  transport:TicketTransport;
  /** The real session runner (runNativeSession) in the live script; an injected simulation only in offline tests. */
  invoke:(request:NativeSessionRequest)=>Promise<NativeSessionResult>;
  /** Experiment-ledger audit; must write synchronously and throw on failure. */
  audit:(kind:string,detail:Record<string,unknown>)=>void;
}
export function issueLiveTicket(pass:PreflightPass,request:TicketRequest):LiveTicket {
  return issueTicket(pass,'n5-live-acceptance','n5',request);
}
export function issueNativeRunTicket(pass:PreflightPass,request:Omit<TicketRequest,'planSha256'|'maxInvocations'|'transport'>&{
  limits:{maxTaskSessions:number;maxCeoSessions:number};
  probationModels?:ReadonlySet<string>;
  explicitModels?:ReadonlySet<string>;
}):LiveTicket {
  const {maxTaskSessions,maxCeoSessions}=request.limits;
  if(!Number.isInteger(maxTaskSessions)||maxTaskSessions<1||maxTaskSessions>100||
    !Number.isInteger(maxCeoSessions)||maxCeoSessions<1||maxCeoSessions>20)throw closed(t("liveTicket.1"));
  const reqName=pass.requirement==='native-codex-smoke'?'native-codex-smoke':'native-run';
  return issueTicket(pass,reqName,'native.run',{...request,planSha256:null,maxInvocations:maxTaskSessions+maxCeoSessions,transport:'provider'});
}
function issueTicket(pass:PreflightPass,requirement:'n5-live-acceptance'|'native-run'|'native-codex-smoke',auditPrefix:TicketState['auditPrefix'],
  request:Omit<TicketRequest,'planSha256'>&{planSha256:string|null;probationModels?:ReadonlySet<string>;explicitModels?:ReadonlySet<string>}):LiveTicket {
  if(!isPreflightPass(pass)||pass.requirement!==requirement)throw closed(t("liveTicket.2"));
  if(SPENT_PASSES.has(pass))throw closed(t("liveTicket.3"));
  const hex=/^[0-9a-f]{64}$/;
  if((auditPrefix==='n5'&&(request.planSha256===null||!hex.test(request.planSha256)))||!hex.test(request.grantSha256)||!/^[a-z0-9-]{1,64}$/.test(request.experimentId)||
    !Number.isInteger(request.maxInvocations)||request.maxInvocations<1||request.maxInvocations>(auditPrefix==='n5'?8:120)||typeof request.invoke!=='function'||typeof request.audit!=='function'||
    (request.transport!=='provider'&&request.transport!=='loopback-simulated'))throw closed(t("liveTicket.4"));
  SPENT_PASSES.add(pass);
  const allowed:TicketState['allowed']={ceo:[],worker:[],reviewer:[]};
  for(const m of request.models)if(m.role==='ceo'||m.role==='worker'||m.role==='reviewer')allowed[m.role].push({model:m.model,efforts:[...m.efforts]});
  const ticket:LiveTicket=Object.freeze({experimentId:request.experimentId,planSha256:request.planSha256});
  TICKETS.set(ticket,{auditPrefix,grantSha256:request.grantSha256,grantId:null,max:request.maxInvocations,closed:false,transport:request.transport,
    allowed,invocations:[],probationModels:new Set(request.probationModels),explicitModels:new Set(request.explicitModels),probationFailures:0,invoke:request.invoke,audit:request.audit});
  request.audit(auditPrefix+'.ticket_issued',{experimentId:request.experimentId,...(request.planSha256===null?{}:{planSha256:request.planSha256}),grantSha256:request.grantSha256,maxInvocations:request.maxInvocations,transport:request.transport,preflight:pass.decisionSha256});
  return ticket;
}
/** Binds the ticket to the grant the Host just admitted. Once; the grant hash must be the planned one. */
export function bindLiveTicket(ticket:LiveTicket,grantId:string,grantSha256:string):void {
  const s=TICKETS.get(ticket as object);
  if(!s||s.closed)throw closed(t("liveTicket.5"));
  if(s.grantId!==null)throw closed(t("liveTicket.6"));
  if(grantSha256!==s.grantSha256)throw closed(t("liveTicket.7"));
  s.grantId=grantId;s.audit(s.auditPrefix+'.ticket_bound',{grantId,grantSha256});
}
/** Throws unless `ticket` is an open ticket bound to this grant and grant hash. */
export function requireLiveTicket(ticket:unknown,grantId:string,grantSha256:string):void {
  const s=ticket&&typeof ticket==='object'?TICKETS.get(ticket):undefined;
  if(!s)throw closed('bilet yok');
  if(s.closed)throw closed(t("liveTicket.8"));
  if(s.grantId===null||s.grantId!==grantId||s.grantSha256!==grantSha256)throw closed(t("liveTicket.9"));
}
export function closeLiveTicket(ticket:LiveTicket):void {
  const s=TICKETS.get(ticket as object);if(!s||s.closed)return;s.closed=true;
  s.audit(s.auditPrefix+'.ticket_closed',{invocations:s.invocations.length,max:s.max});
}
export function liveTicketUsage(ticket:LiveTicket):{max:number;transport:TicketTransport;invocations:{index:number;role:LiveRole;model:string;effort:string}[];closed:boolean} {
  const s=TICKETS.get(ticket as object);if(!s)throw closed('bilet yok');
  return {max:s.max,transport:s.transport,invocations:s.invocations.map(i=>({...i})),closed:s.closed};
}
const roleOf=(profile:NativeSessionRequest['profile']):LiveRole=>profile==='ceo'?'ceo':profile==='review'?'reviewer':'worker';
/**
 * The session runner for one live grant step. `scope` is what the caller is: the CEO step ('ceo') or a Worker/Reviewer
 * task ('task'); a request from a different profile is refused.
 */
export function ticketSession(ticket:unknown,grantId:string,grantSha256:string,scope:'ceo'|'task'):(request:NativeSessionRequest)=>Promise<NativeSessionResult> {
  requireLiveTicket(ticket,grantId,grantSha256);
  const s=TICKETS.get(ticket as object)!;
  return async request=>{
    requireLiveTicket(ticket,grantId,grantSha256);
    const role=roleOf(request.profile);
    if((scope==='ceo')!==(role==='ceo'))throw closed(t("liveTicket.10"));
    if(request.mode?.kind!=='live')throw closed(t("liveTicket.11"));
    if(!request.observeProcesses)throw closed(t("liveTicket.12"));
    if(request.signal?.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED.3"));
    if(!s.allowed[role].some(m=>m.model===request.model&&m.efforts.includes(request.effort as CatalogEffort)))throw closed(t("liveTicket.13"));
    if(s.invocations.length-s.probationFailures>=s.max)throw new SafeError(s.auditPrefix==='n5'?'N5_INVOCATION_BUDGET':'NATIVE_RUN_INVOCATION_BUDGET',t("liveTicket.14"));
    const provider:NativeProvider=request.provider??'codex';
    const entry={index:s.invocations.length+1,role,model:request.model,effort:request.effort};
    // Counted and recorded before the provider is reached: a crash after this line still counts the invocation.
    s.invocations.push(entry);s.audit(s.auditPrefix+'.session_invoked',{...entry,provider,max:s.max,grantId,transport:s.transport,resumed:!!request.resumeThreadId});
    const result=await s.invoke(request);
    const evidence=result.evidence;
    const isProbation=s.probationModels.has(request.model),explicit=s.explicitModels.has(request.model);
    if(result.closed&&(isProbation||explicit)){
      const failed=evidence.outcome!=='completed'&&classifyModelRuntimeError(evidence.reasons,evidence.errorDetail,{
        isProbation,explicit,turnsStarted:evidence.turnsStarted,exitCode:evidence.exitCode,
      });
      if(evidence.outcome==='completed'||failed)s.probationModels.delete(request.model);
      if(failed){
        s.explicitModels.delete(request.model);
        s.probationFailures++;
      }
    }
    s.audit(s.auditPrefix+'.session_returned',{index:entry.index,role,outcome:result.evidence.outcome,closed:result.closed,usageReported:result.evidence.usageReported,
      processesObserved:Array.isArray(result.processes)?result.processes.length:null});
    return result;
  };
}
