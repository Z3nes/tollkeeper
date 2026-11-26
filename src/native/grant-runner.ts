// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * N5.3: native Worker/Reviewer execution under a user grant.
 *
 *   user grant (Host ingress, once) -> CEO session reserved against the grant -> its decision parsed and validated
 *   (ceo-decision.ts) -> the Host alone creates bound tasks -> one task at a time: production preflight (qualification,
 *   toolchain, sandbox, quota for the next two sessions) -> claimed exactly once -> runReviewedTask -> Host verification
 *   of the result -> durable accounting -> next.
 *
 * Every task row is immutable and bound by hash to the grant, the decision that created it and the audit head at its
 * creation; the binding is re-derived before execution and written into the task's own ledger. A task id executes at
 * most once: a claim is an atomic queued->running transition, a crash leaves it `running`, and recovery turns that into
 * `interrupted` without ever starting it again. A rejected or interrupted task can only be followed by a new task from a
 * new, validated CEO decision (`follow_up`), inside the grant's follow-up bound.
 *
 * Concurrency: one session at a time per grant state (grant validation requires maxConcurrentSessions = 1, and an
 * execution lock is held for the whole task). Multi-Worker concurrency is not implemented.
 *
 * Quota: before a task the gate requires eligibility for all of the task's planned sessions; runReviewedTask guards
 * again before each session. A quota stop pauses the grant (`waiting_quota`) with every finished task, delivery and
 * queued task preserved; nothing falls back to another provider or to paid API. The CEO's own unavailability never
 * substitutes another model: validated tasks keep running and the grant waits for its CEO (`CEO_UNAVAILABLE`).
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Config} from '../config.ts';
import {SafeError,assertNoSecrets,id,inside,jsonSafe} from '../security.ts';
import {Store,acquireLock} from '../store.ts';
import {modelProvider} from '../routing.ts';
import {isAntigravityProvider} from '../types.ts';
import type {NativeProvider,QuotaSnapshot} from '../types.ts';
import {isQualified,loadRegistry,observeExecutable} from '../providers/versions.ts';
import type {VersionRegistry} from '../providers/versions.ts';
import {activeSimulatedQuota,applySimulatedQuota,providerReserve,selectProviderForRole} from './quota-policy.ts';
import type {ProviderSwitchRecord,UncheckedQuotaNotice,WaitingQuotaDetail} from './quota-policy.ts';
import type {RoleProviderSelection} from './run-project.ts';
import {parseCeoDecision,strandedTasks,validateCeoDecision} from './ceo-decision.ts';
import type {LedgerView,TaskProposal,ValidatedTask,Violation} from './ceo-decision.ts';
import {grantReserve,grantedRuntimeEfforts,validateNativeGrant} from './grant.ts';
import type {NativeGrant} from './grant.ts';
import {gatedInvoke,isPreflightPass,preflightQuotaRefusal,requirement} from './preflight.ts';
import type {ConformanceFact,PreflightPass} from './preflight.ts';
import {nativeTaskRoot} from './pipeline.ts';
import {DEFAULT_MANIFEST_LIMITS,removeTree} from './manifest.ts';
import {copyTree} from './workspace.ts';
import {readTaskQuotaCheckpoint,recoverReviewedTask,runReviewedTask,verifyReviewedTask} from './review-pipeline.ts';
import type {ReviewedReport,ReviewedRuntime,ReviewedTaskSpec} from './review-pipeline.ts';
import {ticketSession} from './live-ticket.ts';
import type {LiveTicket} from './live-ticket.ts';

const sha=(t:string|Buffer)=>createHash('sha256').update(t).digest('hex');
/**
 * Decision and task payloads are stored, hashed and bound exactly as they were validated. A value that redaction would
 * change is refused (the whole admission rolls back), never silently rewritten: a rewritten task key or path would no
 * longer be the one the Host validated, and its binding could not verify. parseCeoDecision already refuses every such
 * decision; this is the persistence backstop.
 */
function canonical(value:unknown):string {
  const text=JSON.stringify(value);
  if(jsonSafe(value)!==text)throw new SafeError('DECISION_NOT_CANONICAL',t("errors.DECISION_NOT_CANONICAL"));
  return text;
}
export type GrantTaskState='queued'|'running'|'waiting_quota'|'accepted'|'rejected'|'interrupted'|'blocked';
export type GrantState='active'|'waiting_quota'|'waiting_ceo'|'waiting_user_authority'|'blocked'|'completed'|'completed_without_ceo_review'|'completed_by_finisher';
const FINISHED=new Set<GrantTaskState>(['accepted','rejected','interrupted','blocked']);
const TERMINAL_GRANT_STATES=new Set<GrantState>(['completed','completed_without_ceo_review','completed_by_finisher']);

/** A grant's Host state: its own Store (audit chain) plus native task roots under tasks/. */
export class NativeGrantState {
  readonly root:string;readonly store:Store;readonly tasksRoot:string;
  constructor(root:string){
    this.root=path.resolve(root);fs.mkdirSync(this.root,{recursive:true});this.store=new Store(this.root);this.tasksRoot=path.join(this.root,'tasks');
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS native_grants(id TEXT PRIMARY KEY,payload_json TEXT NOT NULL,hash TEXT NOT NULL,approval_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_admissions(reference TEXT PRIMARY KEY,request_hash TEXT NOT NULL,grant_id TEXT NOT NULL REFERENCES native_grants(id));
      CREATE TABLE IF NOT EXISTS native_grant_state(grant_id TEXT PRIMARY KEY REFERENCES native_grants(id),state TEXT NOT NULL,code TEXT,not_before INTEGER);
      CREATE TABLE IF NOT EXISTS native_ceo_sessions(session_key TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES native_grants(id),model TEXT NOT NULL,effort TEXT NOT NULL,state TEXT NOT NULL,raw_sha256 TEXT);
      CREATE TABLE IF NOT EXISTS native_decisions(id TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES native_grants(id),session_key TEXT NOT NULL UNIQUE REFERENCES native_ceo_sessions(session_key),
        kind TEXT,accepted INTEGER NOT NULL,payload_json TEXT,hash TEXT,result_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_tasks(task_id TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES native_grants(id),task_key TEXT NOT NULL,decision_id TEXT NOT NULL REFERENCES native_decisions(id),
        payload_json TEXT NOT NULL,hash TEXT NOT NULL,anchor TEXT NOT NULL,binding TEXT NOT NULL,UNIQUE(grant_id,task_key));
      CREATE TABLE IF NOT EXISTS native_task_state(task_id TEXT PRIMARY KEY REFERENCES native_tasks(task_id),state TEXT NOT NULL,sessions_spent INTEGER,result_sha256 TEXT,report_status TEXT,verify_valid INTEGER);
      CREATE TRIGGER IF NOT EXISTS native_grants_no_update BEFORE UPDATE ON native_grants BEGIN SELECT RAISE(ABORT,'immutable native grant');END;
      CREATE TRIGGER IF NOT EXISTS native_grants_no_delete BEFORE DELETE ON native_grants BEGIN SELECT RAISE(ABORT,'immutable native grant');END;
      CREATE TRIGGER IF NOT EXISTS native_admissions_no_update BEFORE UPDATE ON native_admissions BEGIN SELECT RAISE(ABORT,'immutable approval');END;
      CREATE TRIGGER IF NOT EXISTS native_admissions_no_delete BEFORE DELETE ON native_admissions BEGIN SELECT RAISE(ABORT,'immutable approval');END;
      CREATE TRIGGER IF NOT EXISTS native_decisions_no_update BEFORE UPDATE ON native_decisions BEGIN SELECT RAISE(ABORT,'immutable decision');END;
      CREATE TRIGGER IF NOT EXISTS native_decisions_no_delete BEFORE DELETE ON native_decisions BEGIN SELECT RAISE(ABORT,'immutable decision');END;
      CREATE TRIGGER IF NOT EXISTS native_tasks_no_update BEFORE UPDATE ON native_tasks BEGIN SELECT RAISE(ABORT,'immutable native task');END;
      CREATE TRIGGER IF NOT EXISTS native_tasks_no_delete BEFORE DELETE ON native_tasks BEGIN SELECT RAISE(ABORT,'immutable native task');END;
      CREATE TRIGGER IF NOT EXISTS native_task_state_no_delete BEFORE DELETE ON native_task_state BEGIN SELECT RAISE(ABORT,'task state is never removed');END;
      CREATE TRIGGER IF NOT EXISTS native_task_state_no_reopen BEFORE UPDATE OF state ON native_task_state
        WHEN OLD.state IN ('accepted','rejected','interrupted','blocked') OR (OLD.state='running' AND NEW.state='queued') BEGIN SELECT RAISE(ABORT,'a task never runs twice');END;
      CREATE TRIGGER IF NOT EXISTS native_ceo_no_delete BEFORE DELETE ON native_ceo_sessions BEGIN SELECT RAISE(ABORT,'CEO sessions are never refunded');END;
      CREATE TABLE IF NOT EXISTS native_resumptions(reference TEXT PRIMARY KEY,grant_id TEXT NOT NULL REFERENCES native_grants(id),from_state TEXT NOT NULL,from_code TEXT,note TEXT,at TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS native_resumptions_no_update BEFORE UPDATE ON native_resumptions BEGIN SELECT RAISE(ABORT,'immutable resumption');END;
      CREATE TRIGGER IF NOT EXISTS native_resumptions_no_delete BEFORE DELETE ON native_resumptions BEGIN SELECT RAISE(ABORT,'immutable resumption');END;`);
  }
  close():void{this.store.close();}

  /** Trusted Host ingress: the user's grant, admitted once per approval reference. Models cannot reach this. */
  submit(value:unknown,approval:{actor:'user';reference:string}):string {
    const grant=validateNativeGrant(value);
    if(!approval||Object.keys(approval).sort().join('|')!=='actor|reference'||approval.actor!=='user'||typeof approval.reference!=='string'||!approval.reference.trim()||approval.reference.length>200)
      throw new SafeError('USER_GRANT_REQUIRED',t("errors.USER_GRANT_REQUIRED"));
    assertNoSecrets(approval.reference);
    const data=jsonSafe(grant),requestHash=sha(jsonSafe({grant,approval}));
    const prior=this.store.db.prepare('SELECT request_hash,grant_id FROM native_admissions WHERE reference=?').get(approval.reference) as any;
    if(prior){if(prior.request_hash!==requestHash)throw new SafeError('USER_GRANT_CONFLICT',t("errors.USER_GRANT_CONFLICT"));return String(prior.grant_id);}
    const grantId=id();
    this.store.atomic(()=>{
      this.store.db.prepare('INSERT INTO native_grants VALUES(?,?,?,?)').run(grantId,data,sha(data),jsonSafe({...approval,approvedAt:new Date().toISOString()}));
      this.store.db.prepare('INSERT INTO native_admissions VALUES(?,?,?)').run(approval.reference,requestHash,grantId);
      this.store.db.prepare("INSERT INTO native_grant_state VALUES(?,'active',NULL,NULL)").run(grantId);
      this.store.audit(null,'native.grant_accepted',{grantId,hash:sha(data),approvalReference:approval.reference,limits:grant.limits,capabilities:grant.capabilities});
    });
    return grantId;
  }
  grantIds():string[] {
    return (this.store.db.prepare('SELECT id FROM native_grants ORDER BY rowid').all() as any[]).map(r=>String(r.id));
  }
  grant(grantId:string):{grant:NativeGrant;hash:string} {
    const row=this.store.db.prepare('SELECT payload_json,hash FROM native_grants WHERE id=?').get(grantId) as any;
    if(!row||sha(row.payload_json)!==row.hash)throw new SafeError('GRANT_INVALID',t("errors.GRANT_INVALID"));
    return {grant:validateNativeGrant(JSON.parse(row.payload_json)),hash:row.hash};
  }
  state(grantId:string):{state:GrantState;code:string|null;notBefore:number|null} {
    const r=this.store.db.prepare('SELECT state,code,not_before FROM native_grant_state WHERE grant_id=?').get(grantId) as any;
    if(!r)throw new SafeError('GRANT_INVALID','Grant durumu yok.');return {state:r.state,code:r.code,notBefore:r.not_before===null?null:Number(r.not_before)};
  }
  setState(grantId:string,state:GrantState,code:string|null,notBefore:number|null=null):void {
    const before=this.state(grantId);if(TERMINAL_GRANT_STATES.has(before.state)&&state!==before.state)throw new SafeError('STATE_TRANSITION_DENIED',t("errors.STATE_TRANSITION_DENIED"));
    if(before.state===state&&before.code===code&&before.notBefore===notBefore)return;
    this.store.atomic(()=>{this.store.db.prepare('UPDATE native_grant_state SET state=?,code=?,not_before=? WHERE grant_id=?').run(state,code,notBefore,grantId);
      this.store.audit(null,'native.grant_state',{grantId,from:before.state,to:state,code,notBefore});});
  }
  tasks(grantId:string){
    return (this.store.db.prepare('SELECT t.task_id,t.task_key,t.payload_json,t.hash,t.decision_id,t.anchor,t.binding,s.state,s.sessions_spent,s.result_sha256,s.report_status,s.verify_valid FROM native_tasks t JOIN native_task_state s ON s.task_id=t.task_id WHERE t.grant_id=? ORDER BY t.rowid').all(grantId) as any[])
      .map(r=>({taskId:String(r.task_id),key:String(r.task_key),task:JSON.parse(r.payload_json) as ValidatedTask,hash:String(r.hash),decisionId:String(r.decision_id),anchor:String(r.anchor),binding:String(r.binding),
        state:r.state as GrantTaskState,sessionsSpent:r.sessions_spent===null?null:Number(r.sessions_spent),resultSha256:r.result_sha256,reportStatus:r.report_status,verifyValid:r.verify_valid===null?null:!!r.verify_valid,payload:String(r.payload_json)}));
  }
  /** Exact count of completed CEO and task sessions recorded in the grant ledger so far. */
  completedSessionsCount(grantId:string):number {
    const ceoCompleted=Number((this.store.db.prepare("SELECT COUNT(*) n FROM native_ceo_sessions WHERE grant_id=? AND state='completed'").get(grantId) as any).n);
    const taskSessions=this.tasks(grantId).reduce((sum,t)=>sum+(t.sessionsSpent??0),0);
    return ceoCompleted+taskSessions;
  }
  /** What the grant has committed, as the decision validator sees it. Unfinished tasks count their whole session cap. */
  ledgerView(grantId:string):LedgerView {
    const tasks=this.tasks(grantId);
    return {tasks:tasks.map(t=>({key:t.key,status:t.state,paths:t.task.scope.paths,deletePaths:t.task.scope.deletePaths,dependsOn:t.task.dependsOn,followUpOf:t.task.followUpOf,sessionCap:t.task.sessionCap,sessionsSpent:t.sessionsSpent})),
      taskSessionsCommitted:tasks.reduce((n,t)=>n+(FINISHED.has(t.state)&&t.sessionsSpent!==null?t.sessionsSpent:t.task.sessionCap),0),
      ceoSessionsUsed:Number((this.store.db.prepare('SELECT COUNT(*) n FROM native_ceo_sessions WHERE grant_id=?').get(grantId) as any).n)};
  }

  /** Reserves one CEO session (never refunded) before it starts. The key is used once. */
  reserveCeoSession(grantId:string,model:string,effort:string):string {
    return this.store.atomic(()=>{
      const {grant}=this.grant(grantId),st=this.state(grantId);
      if(TERMINAL_GRANT_STATES.has(st.state)||st.state==='waiting_user_authority'||st.state==='blocked')throw new SafeError('GRANT_NOT_ACTIVE',t("errors.GRANT_NOT_ACTIVE")+st.state);
      if(!grantedRuntimeEfforts(grant,'ceo',model).includes(effort as any))throw new SafeError('MODEL_SCOPE_DENIED',t("errors.MODEL_SCOPE_DENIED"));
      const used=this.ledgerView(grantId).ceoSessionsUsed;
      if(used>=grant.limits.maxCeoSessions)throw new SafeError('CEO_BUDGET_EXHAUSTED',t("errors.CEO_BUDGET_EXHAUSTED"));
      const key=id();this.store.db.prepare("INSERT INTO native_ceo_sessions VALUES(?,?,?,?,'reserved',NULL)").run(key,grantId,model,effort);
      this.store.audit(null,'native.ceo_session_reserved',{grantId,sessionKey:key,slot:used+1,maxCeoSessions:grant.limits.maxCeoSessions,nonrefundable:true});
      return key;
    });
  }
  /** A CEO session that ended without a usable message. Spent; never retried under the same key. */
  failCeoSession(grantId:string,sessionKey:string,code:string):void {
    this.store.atomic(()=>{const r=this.store.db.prepare("UPDATE native_ceo_sessions SET state='failed' WHERE session_key=? AND grant_id=? AND state='reserved'").run(sessionKey,grantId);
      if(r.changes!==1)throw new SafeError('CEO_SESSION_UNKNOWN',t("errors.CEO_SESSION_UNKNOWN"));this.store.audit(null,'native.ceo_session_failed',{grantId,sessionKey,code});});
  }

  /**
   * The only way native tasks come to exist: the final message of a reserved CEO session, parsed and validated against
   * the grant and the ledger. A rejected decision is recorded with every violation and creates nothing.
   */
  admitDecision(grantId:string,sessionKey:string,raw:string|null):{decisionId:string;accepted:boolean;kind:string|null;violations:Violation[];parseCode:string|null;taskIds:string[]} {
    return this.store.atomic(()=>{
      if(!this.store.verifyAudit().valid)throw new SafeError('AUDIT_INVALID','Grant defteri bozuk.');
      const session=this.store.db.prepare('SELECT state FROM native_ceo_sessions WHERE session_key=? AND grant_id=?').get(sessionKey,grantId) as any;
      if(!session)throw new SafeError('CEO_SESSION_UNKNOWN',t("errors.CEO_SESSION_UNKNOWN.2"));
      if(session.state!=='reserved')throw new SafeError('DECISION_ALREADY_RECORDED',t("errors.DECISION_ALREADY_RECORDED"));
      const {grant,hash:grantHash}=this.grant(grantId),parsed=parseCeoDecision(raw,grant),decisionId=id();
      const finish=(accepted:boolean,kind:string|null,violations:Violation[],parseCode:string|null,payload:string|null)=>{
        this.store.db.prepare('INSERT INTO native_decisions VALUES(?,?,?,?,?,?,?,?)').run(decisionId,grantId,sessionKey,kind,accepted?1:0,payload,payload?sha(payload):null,jsonSafe({violations,parseCode}));
        this.store.db.prepare("UPDATE native_ceo_sessions SET state='completed',raw_sha256=? WHERE session_key=?").run(parsed.rawSha256,sessionKey);
        this.store.audit(null,accepted?'native.decision_accepted':'native.decision_rejected',{grantId,decisionId,sessionKey,kind,rawSha256:parsed.rawSha256,parseCode,violations});
      };
      if(!parsed.ok){finish(false,null,parsed.violations,parsed.code,null);return {decisionId,accepted:false,kind:null,violations:parsed.violations,parseCode:parsed.code,taskIds:[]};}
      const st=this.state(grantId);
      if(TERMINAL_GRANT_STATES.has(st.state)||st.state==='blocked'||st.state==='waiting_user_authority'){
        const v=[{code:'GRANT_NOT_ACTIVE',task:null,detail:st.state}];finish(false,parsed.decision.kind,v,null,null);return {decisionId,accepted:false,kind:parsed.decision.kind,violations:v,parseCode:null,taskIds:[]};}
      const result=validateCeoDecision(parsed.decision,grant,this.ledgerView(grantId));
      const payload=canonical(parsed.decision);
      if(!result.ok){finish(false,result.kind,result.violations,null,payload);return {decisionId,accepted:false,kind:result.kind,violations:result.violations,parseCode:null,taskIds:[]};}
      finish(true,result.kind,[],null,payload);
      const taskIds:string[]=[];
      for(const task of result.tasks){
        const taskId=id(),data=canonical(task),anchor=(this.store.db.prepare('SELECT hash FROM actions ORDER BY seq DESC LIMIT 1').get() as any).hash as string;
        const binding=bindingHash(grantHash,sha(payload),sha(data),anchor);
        this.store.db.prepare('INSERT INTO native_tasks VALUES(?,?,?,?,?,?,?,?)').run(taskId,grantId,task.key,decisionId,data,sha(data),anchor,binding);
        this.store.db.prepare("INSERT INTO native_task_state VALUES(?,'queued',NULL,NULL,NULL,NULL)").run(taskId);
        this.store.audit(taskId,'native.task_created',{grantId,decisionId,taskKey:task.key,taskSha256:sha(data),sessionCap:task.sessionCap,followUpOf:task.followUpOf,
          worker:task.worker,review:task.review?{model:task.review.model,effort:task.review.effort}:null,rationale:task.rationale,anchor,binding});
        taskIds.push(taskId);
      }
      if(result.kind==='escalate'){
        this.store.db.prepare("UPDATE native_grant_state SET state='waiting_user_authority',code='CEO_ESCALATION',not_before=NULL WHERE grant_id=?").run(grantId);
        this.store.audit(null,'native.grant_state',{grantId,from:st.state,to:'waiting_user_authority',code:'CEO_ESCALATION',needs:parsed.decision.escalation!.needs});
      }else if(result.kind==='complete'){
        // Tasks that can never start (a dependency failed for good) are closed, never left queued behind a completed grant.
        const stranded=strandedTasks(this.ledgerView(grantId));
        for(const t of this.tasks(grantId).filter(x=>stranded.has(x.key))){
          this.store.db.prepare("UPDATE native_task_state SET state='blocked',sessions_spent=0 WHERE task_id=? AND state='queued'").run(t.taskId);
          this.store.audit(t.taskId,'native.grant_task_finished',{grantId,state:'blocked',status:null,reasons:['DEPENDENCY_FAILED'],sessionsSpent:0,resultSha256:null,verifyValid:null});
        }
        this.store.db.prepare("UPDATE native_grant_state SET state='completed',code='CEO_COMPLETE',not_before=NULL WHERE grant_id=?").run(grantId);
        this.store.audit(null,'native.grant_state',{grantId,from:st.state,to:'completed',code:'CEO_COMPLETE'});
      }
      return {decisionId,accepted:true,kind:result.kind,violations:[],parseCode:null,taskIds};
    });
  }

  /**
   * Trusted Host ingress, like submit: the user resumes a grant that is blocked or waiting for them, for the CEO or for
   * quota. Resuming never changes authority (scope, models, budgets, capabilities stay the grant's); anything wider needs
   * a new grant. It never reopens a task: interrupted and blocked tasks stay finished, and only a new validated CEO
   * follow-up can retry them. One approval reference resumes once.
   */
  resume(grantId:string,approval:{actor:'user';reference:string;note?:string}):void {
    if(!approval||approval.actor!=='user'||typeof approval.reference!=='string'||!approval.reference.trim()||approval.reference.length>200||
      Object.keys(approval).some(k=>!['actor','reference','note'].includes(k))||(approval.note!==undefined&&(typeof approval.note!=='string'||approval.note.length>2000)))
      throw new SafeError('USER_GRANT_REQUIRED',t("errors.USER_GRANT_REQUIRED.2"));
    assertNoSecrets(approval.reference+' '+(approval.note??''));
    this.store.atomic(()=>{
      this.grant(grantId);const st=this.state(grantId);
      if(!['blocked','waiting_user_authority','waiting_ceo','waiting_quota'].includes(st.state))throw new SafeError('STATE_TRANSITION_DENIED',t("errors.STATE_TRANSITION_DENIED.2")+st.state);
      if(this.store.db.prepare('SELECT 1 FROM native_resumptions WHERE reference=?').get(approval.reference))throw new SafeError('USER_GRANT_CONFLICT',t("errors.USER_GRANT_CONFLICT.2"));
      this.store.db.prepare('INSERT INTO native_resumptions VALUES(?,?,?,?,?,?)').run(approval.reference,grantId,st.state,st.code,approval.note??null,new Date().toISOString());
      this.store.db.prepare("UPDATE native_grant_state SET state='active',code=NULL,not_before=NULL WHERE grant_id=?").run(grantId);
      this.store.audit(null,'native.grant_resumed',{grantId,reference:approval.reference,from:st.state,fromCode:st.code,noteSha256:approval.note?sha(approval.note):null});
    });
  }
  userNotes(grantId:string):string[] {
    return (this.store.db.prepare('SELECT note FROM native_resumptions WHERE grant_id=? AND note IS NOT NULL ORDER BY rowid').all(grantId) as any[]).map(r=>String(r.note));
  }
  decisions(grantId:string):{decisionId:string;kind:string|null;accepted:boolean;parseCode:string|null;violations:string[];violationDetails:string[]}[] {
    return (this.store.db.prepare('SELECT id,kind,accepted,result_json FROM native_decisions WHERE grant_id=? ORDER BY rowid').all(grantId) as any[]).map(d=>{
      const r=JSON.parse(d.result_json);
      const rawViolations:Violation[]=Array.isArray(r.violations)?r.violations:[];
      return {
        decisionId:String(d.id),
        kind:d.kind??null,
        accepted:d.accepted===1,
        parseCode:r.parseCode??null,
        violations:[...new Set<string>(rawViolations.map(v=>String(v.code)))],
        violationDetails:rawViolations.map(v=>`${v.code}${v.task?` (${v.task})`:''}: ${v.detail}`),
      };
    });
  }

  /** Re-derives a task's binding from the grant, its decision, its own payload and the audit chain. */
  verifyBinding(grantId:string,taskId:string):{task:ReturnType<NativeGrantState['tasks']>[number];grant:NativeGrant} {
    const fail=(why:string)=>new SafeError('TASK_BINDING_INVALID',t("errors.TASK_BINDING_INVALID")+why);
    if(!this.store.verifyAudit().valid)throw fail('audit');
    const {grant,hash}=this.grant(grantId),task=this.tasks(grantId).find(t=>t.taskId===taskId);
    if(!task)throw fail('task');
    if(sha(task.payload)!==task.hash)throw fail('payload');
    const decision=this.store.db.prepare('SELECT payload_json,hash,accepted,grant_id FROM native_decisions WHERE id=?').get(task.decisionId) as any;
    if(!decision||decision.accepted!==1||decision.grant_id!==grantId||sha(decision.payload_json)!==decision.hash)throw fail('decision');
    const proposals:TaskProposal[]=(()=>{const d=JSON.parse(decision.payload_json);return d.kind==='plan'?d.tasks:d.followUp?[d.followUp.task]:[];})();
    const own=proposals.find(p=>p.key===task.key),{sessionCap:_c,followUpOf:_f,...stored}=task.task;
    if(!own||jsonSafe(own)!==jsonSafe(stored))throw fail('decision content');
    if(!this.store.db.prepare('SELECT 1 FROM actions WHERE hash=?').get(task.anchor))throw fail('anchor');
    if(bindingHash(hash,decision.hash,task.hash,task.anchor)!==task.binding)throw fail('binding');
    const created=this.store.db.prepare("SELECT detail_json FROM actions WHERE task_id=? AND kind='native.task_created'").get(taskId) as any;
    if(!created||JSON.parse(created.detail_json).binding!==task.binding)throw fail('audit record');
    return {task,grant};
  }

  /** Whether a dependency key is satisfied: it, or a follow-up in its lineage, was accepted. */
  satisfied(grantId:string,key:string):boolean {
    const tasks=this.tasks(grantId);const lineage=new Set([key]);let grew=true;
    while(grew){grew=false;for(const t of tasks)if(t.task.followUpOf&&lineage.has(t.task.followUpOf)&&!lineage.has(t.key)){lineage.add(t.key);grew=true;}}
    return tasks.some(t=>lineage.has(t.key)&&t.state==='accepted');
  }
  /**
   * The next thing the Host should do. Validated tasks run whether or not the CEO is available; a CEO decision is needed
   * only when no task can run. The CEO is never substituted by another model.
   */
  nextAction(grantId:string,options:{ceoAvailable:boolean;now?:number}):{kind:'task';taskId:string}|{kind:'ceo'}|{kind:'wait';code:string} {
    const st=this.state(grantId),now=options.now??Date.now();
    if(st.state==='completed')return {kind:'wait',code:'GRANT_COMPLETED'};
    if(st.state==='completed_without_ceo_review')return {kind:'wait',code:st.code??'CEO_BUDGET_EXHAUSTED'};
    if(st.state==='completed_by_finisher')return {kind:'wait',code:st.code??'CEO_UNAVAILABLE'};
    if(st.state==='waiting_user_authority'||st.state==='blocked')return {kind:'wait',code:st.code??st.state.toUpperCase()};
    if(st.state==='waiting_quota'&&st.notBefore!==null&&st.notBefore>now)return {kind:'wait',code:'WAITING_QUOTA'};
    const tasks=this.tasks(grantId);
    if(tasks.some(t=>t.state==='running'))return {kind:'wait',code:'TASK_RUNNING'};
    const paused=tasks.find(t=>t.state==='waiting_quota');
    if(paused)return {kind:'task',taskId:paused.taskId};
    const ready=tasks.find(t=>t.state==='queued'&&t.task.dependsOn.every(d=>this.satisfied(grantId,d)));
    if(ready)return {kind:'task',taskId:ready.taskId};
    const {grant}=this.grant(grantId);
    // Reserve the final CEO session for the post-task final decision so plan retries cannot consume it.
    const reservedForFinal=grant.limits.maxCeoSessions>=2&&tasks.length===0?1:0;
    if(this.ledgerView(grantId).ceoSessionsUsed>=grant.limits.maxCeoSessions-reservedForFinal)return {kind:'wait',code:'CEO_BUDGET_EXHAUSTED'};
    return options.ceoAvailable?{kind:'ceo'}:{kind:'wait',code:'CEO_UNAVAILABLE'};
  }
}
export const bindingHash=(grantSha:string,decisionSha:string,taskSha:string,anchor:string)=>sha(JSON.stringify(['native-grant-task-binding/v1',grantSha,decisionSha,taskSha,anchor]));

export interface GrantTaskRuntime extends Omit<ReviewedRuntime,'stateRoot'|'binding'|'minimumLevel'|'quota'> {
  /** Host quota reader. Called by the preflight gate and by the reviewed pipeline before every live session. */
  quota:(cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>;
  /** The newest model-free conformance run of the native-workspace profile (preflight.latestConformance). */
  conformance:()=>ConformanceFact|null;
  /** Optional synthetic qualification registry for model-free scripted rehearsals (ignored in live mode). */
  registryOverride?:VersionRegistry;
  /** Host check that node and git were resolved. */
  toolchainReady:boolean;
  /** Earliest retry after a quota stop. Default: config.overnight.poll_interval_ms. */
  quotaRetryMs?:number;
  /** N5 live acceptance only: the ticket bound to this grant. Without it a live provider is refused. */
  live?:LiveTicket;
  /** Step 6: dynamic per-session provider selection. */
  roleProviders?:RoleProviderSelection;
  simulatedQuota?:Record<string,number>|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  allowTaskQuotaPause?:boolean;
  onProviderSwitch?:(sw:ProviderSwitchRecord)=>void;
  onWaitingQuota?:(detail:WaitingQuotaDetail)=>void;
  onUncheckedQuota?:(notice:UncheckedQuotaNotice)=>void;
  onModelFallback?:(ev:{role:'worker'|'reviewer';provider:NativeProvider;failedModel:string;fallbackModel:string;reason:string})=>void;
  onResolvedModel?:(ev:{provider:NativeProvider;model:string;resolvedModel:string})=>void;
  codexSmokePromotion?:boolean;
}
export interface GrantTaskOutcome {taskId:string;state:GrantTaskState;report:ReviewedReport|null;preflight:'passed'|'failed';failures:string[];verifyValid:boolean|null;}

/**
 * Executes one queued, bound task of a grant. Refuses a task that is not queued, whose dependencies are not satisfied,
 * whose binding does not verify, or whose grant is not active. Spends no session unless the production preflight passed.
 */
export async function executeGrantTask(state:NativeGrantState,grantId:string,taskId:string,runtime:GrantTaskRuntime):Promise<GrantTaskOutcome> {
  const release=acquireLock(state.root,'controller');
  try{
    const now=runtime.now?.().getTime()??Date.now(),st=state.state(grantId);
    if(st.state!=='active'&&!(st.state==='waiting_quota'&&(st.notBefore===null||st.notBefore<=now)))throw new SafeError('GRANT_NOT_ACTIVE',t("errors.GRANT_NOT_ACTIVE.2")+st.state);
    const {task,grant}=state.verifyBinding(grantId,taskId);
    const resumingPausedTask=task.state==='waiting_quota';
    if(task.state!=='queued'&&!resumingPausedTask)throw new SafeError('NATIVE_ALREADY_RUN',t("errors.NATIVE_ALREADY_RUN"));
    if(!task.task.dependsOn.every(d=>state.satisfied(grantId,d)))throw new SafeError('DEPENDENCY_BLOCKED',t("errors.DEPENDENCY_BLOCKED"));
    // Defence in depth: the decision validator already enforced these against the same grant.
    if(task.task.limits.maxRepairs>0&&!grant.capabilities.persistentWorkerSessions)throw new SafeError('DECISION_PERSISTENT_DENIED',t("errors.DECISION_PERSISTENT_DENIED"));
    if(task.task.commandNetwork)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED.4"));
    const pausedCheckpoint=resumingPausedTask?readTaskQuotaCheckpoint(state.tasksRoot,taskId):null;
    if(resumingPausedTask&&!pausedCheckpoint){
      finishTask(state,grantId,taskId,'interrupted',null,null,false);
      return {taskId,state:'interrupted',report:null,preflight:'passed',failures:['TASK_CHECKPOINT_INVALID'],verifyValid:false};
    }
    const live=runtime.provider.kind==='live';
    // Closed by default. Only an N5 live-acceptance ticket bound to this grant opens it; its runner starts every session.
    if(live&&!runtime.live)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED.2"));
    const liveSession=live?ticketSession(runtime.live,grantId,state.grant(grantId).hash,'task'):null;
    const config:Config=structuredClone(runtime.config);
    config.overnight.worker_min_remaining_percent=grantReserve(grant,config.overnight.worker_min_remaining_percent);
    config.overnight.ceo_min_remaining_percent=grantReserve(grant,config.overnight.ceo_min_remaining_percent);
    // A task with dependencies starts from the original repository plus the accepted deliveries it depends on.
    const composed=resumingPausedTask?null:composeSource(state,grantId,task,grant.repository.source);
    const spec:ReviewedTaskSpec={taskId,objective:task.task.objective,source:composed?composed.source:grant.repository.source,
      // The grant's protected paths are enforced again on the Worker's on-disk result, not only on the decision.
      scope:{paths:task.task.scope.paths,deletePaths:task.task.scope.deletePaths,protectedPaths:[...grant.scope.protectedPaths],maxFiles:task.task.scope.maxFiles,maxTotalBytes:task.task.scope.maxTotalBytes},
      commands:task.task.verification.map(cid=>{const c=grant.commands.find(x=>x.id===cid)!;return {id:c.id,argv:[...c.argv],expectExit:c.expectExit,timeoutMs:c.timeoutMs};}),
      model:task.task.worker.model,effort:task.task.worker.effort,timeoutMs:grant.limits.sessionTimeoutMs,
      review:task.task.review?{model:task.task.review.model,effort:task.task.review.effort,timeoutMs:grant.limits.sessionTimeoutMs,...(task.task.review.objective?{objective:task.task.review.objective}:{})}:null,
      limits:{maxRepairs:task.task.limits.maxRepairs,maxReviews:task.task.limits.maxReviews}};
    const scratch=path.join(state.root,'host');fs.mkdirSync(scratch,{recursive:true});
    let failures:string[]=[];
    const waitingHolder:{current:WaitingQuotaDetail|null}={current:null};
    const handleWaiting=(detail:WaitingQuotaDetail)=>{waitingHolder.current=detail;runtime.onWaitingQuota?.(detail);};
    const run=async(pass:PreflightPass)=>{
      if(!isPreflightPass(pass))throw new SafeError('PREFLIGHT_FAILED',t("errors.PREFLIGHT_FAILED"));
      if(resumingPausedTask){
        state.store.atomic(()=>{const r=state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=? AND state='waiting_quota'").run(taskId);
          if(r.changes!==1)throw new SafeError('NATIVE_ALREADY_RUN',t("errors.NATIVE_ALREADY_RUN.2"));
          state.store.audit(taskId,'native.grant_task_resumed',{grantId,taskKey:task.key,binding:task.binding,preflight:pass.decisionSha256,stage:pausedCheckpoint!.stage});});
      }else{
        // Exactly once: a queued->running transition in the same transaction as its audit record.
        state.store.atomic(()=>{const r=state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=? AND state='queued'").run(taskId);
          if(r.changes!==1)throw new SafeError('NATIVE_ALREADY_RUN',t("errors.NATIVE_ALREADY_RUN.3"));
          state.store.audit(taskId,'native.grant_task_claimed',{grantId,taskKey:task.key,binding:task.binding,preflight:pass.decisionSha256,sessionCap:task.task.sessionCap});});
      }
      return runReviewedTask(spec,{...runtime,config,stateRoot:state.tasksRoot,quota:runtime.quota,binding:{grantId,taskKey:task.key,bindingSha256:task.binding},
        allowQuotaPause:runtime.allowTaskQuotaPause,
        resumeFromCheckpoint:resumingPausedTask,
        ...(runtime.roleProviders?{roleProviders:{worker:runtime.roleProviders.worker,reviewer:runtime.roleProviders.reviewer},simulatedQuota:runtime.simulatedQuota,simulateFrom:runtime.simulateFrom,simulateUntil:runtime.simulateUntil,grant,
          onProviderSwitch:runtime.onProviderSwitch,onWaitingQuota:handleWaiting,onUncheckedQuota:runtime.onUncheckedQuota}:{}),
        // Live: the ticket's runner, live-qualified CLI and Host process observation are fixed; nothing the caller passes replaces them.
        ...(liveSession?(runtime.codexSmokePromotion?{session:liveSession,minimumLevel:'offline' as const,observeProcesses:true}:{session:liveSession,minimumLevel:'live' as const,observeProcesses:true}):{})});
    };
    let report:ReviewedReport;
    const workerProvider:NativeProvider=modelProvider(spec.model)??'codex';
    const reviewerProvider:NativeProvider|null=spec.review?(modelProvider(spec.review.model)??'codex'):null;
    const claudeExe=runtime.claudeExecutable??runtime.config.executables.claude;
    const agyExe=runtime.antigravityExecutable??runtime.config.executables.antigravity;
    const requirementFor=(provider:NativeProvider,role:'worker'|'reviewer')=>{
      if(provider==='claude')return requirement(role==='worker'?'native-claude-worker':'native-claude-readonly');
      if(provider==='antigravity-gemini')return requirement(role==='worker'?'native-antigravity-gemini-worker':'native-antigravity-gemini-readonly');
      if(provider==='antigravity-claude')return requirement(role==='worker'?'native-antigravity-claude-worker':'native-antigravity-claude-readonly');
      return runtime.codexSmokePromotion?requirement('native-codex-smoke-task'):requirement('native-production-task');
    };
    try{
      if(composed)state.store.audit(taskId,'native.task_composed',{grantId,taskKey:task.key,base:composed.base});
      let cachedCodexCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
      let cachedClaudeCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
      let cachedAgyCli:Awaited<ReturnType<typeof observeExecutable>>|null=null;
      let cachedQuota:QuotaSnapshot[]|null=null;
      const registry=(runtime.provider.kind!=='live'&&runtime.registryOverride)?runtime.registryOverride:loadRegistry(runtime.project);
      if(runtime.roleProviders){
        cachedCodexCli=await (runtime.observe??observeExecutable)(runtime.executable,scratch,{signal:runtime.signal});
        const needClaude=runtime.roleProviders.worker==='claude'||runtime.roleProviders.reviewer==='claude'||runtime.roleProviders.worker==='auto'||runtime.roleProviders.reviewer==='auto';
        const needAgy=isAntigravityProvider(runtime.roleProviders.worker)||isAntigravityProvider(runtime.roleProviders.reviewer)||runtime.roleProviders.worker==='auto'||runtime.roleProviders.reviewer==='auto';
        if(needClaude)cachedClaudeCli=await (runtime.observe??observeExecutable)(claudeExe,scratch,{signal:runtime.signal});
        if(needAgy&&agyExe)cachedAgyCli=await (runtime.observe??observeExecutable)(agyExe,scratch,{signal:runtime.signal});
        try{cachedQuota=await runtime.quota(scratch,runtime.signal??AbortSignal.timeout(60000));}catch{cachedQuota=[];}
        const codexMinLevel=runtime.codexSmokePromotion?'offline':'live';
        const codexQual=!!cachedCodexCli.version&&!!cachedCodexCli.sha256&&isQualified(registry,'codex','native-exec',cachedCodexCli.version,cachedCodexCli.sha256,codexMinLevel);
        const claudeWorkerQual=!!cachedClaudeCli?.version&&!!cachedClaudeCli?.sha256&&isQualified(registry,'claude','native-worker-hosttool',cachedClaudeCli.version,cachedClaudeCli.sha256,'offline');
        const claudeRevQual=!!cachedClaudeCli?.version&&!!cachedClaudeCli?.sha256&&isQualified(registry,'claude','native-readonly',cachedClaudeCli.version,cachedClaudeCli.sha256,'offline');
        const agyWorkerQual=!!cachedAgyCli?.version&&!!cachedAgyCli?.sha256&&isQualified(registry,'antigravity','native-worker-hosttool',cachedAgyCli.version,cachedAgyCli.sha256,'offline');
        const agyRevQual=!!cachedAgyCli?.version&&!!cachedAgyCli?.sha256&&isQualified(registry,'antigravity','native-readonly',cachedAgyCli.version,cachedAgyCli.sha256,'offline');
        const activeSim=activeSimulatedQuota(runtime.simulatedQuota,runtime.simulateUntil,now,runtime.simulateFrom);
        const needWorkerCheck=!resumingPausedTask||pausedCheckpoint?.stage==='worker'||pausedCheckpoint?.stage==='worker-repair';
        let selectedPrimaryProvider:NativeProvider='codex';
        let selectedPrimaryReq=runtime.codexSmokePromotion?requirement('native-codex-smoke-task'):requirement('native-production-task');
        if(needWorkerCheck){
          const workerSel=selectProviderForRole('worker',runtime.roleProviders.worker,cachedQuota,config,{
            now,stage:'worker-preflight',requestedModel:spec.model,requestedEffort:spec.effort,
            samples:runtime.consumption?.(),realSnapshots:cachedQuota,simulatedQuota:activeSim,simulateFrom:runtime.simulateFrom,simulateUntil:runtime.simulateUntil,
            qualified:{codex:codexQual,claude:claudeWorkerQual,'antigravity-claude':agyWorkerQual,'antigravity-gemini':agyWorkerQual},grant,
          });
          if(!workerSel.ok){
            runtime.onQuotaRefusal?.(workerSel.message);
            if(workerSel.waitingQuota)handleWaiting(workerSel.waitingQuota);
            const failCode=workerSel.code==='WAITING_QUOTA'?'PREFLIGHT_QUOTA_INELIGIBLE':workerSel.code;
            const retryAt=workerSel.resumeAfter?Date.parse(workerSel.resumeAfter):now+(runtime.quotaRetryMs??config.overnight.poll_interval_ms);
            if(failCode==='PREFLIGHT_QUOTA_INELIGIBLE')state.setState(grantId,'waiting_quota','WAITING_QUOTA',retryAt);
            else state.setState(grantId,'blocked',failCode);
            return {taskId,state:resumingPausedTask?'waiting_quota':'queued',report:null,preflight:'failed',failures:[failCode],verifyValid:null};
          }
          selectedPrimaryProvider=workerSel.provider as NativeProvider;
          selectedPrimaryReq=requirementFor(selectedPrimaryProvider,'worker');
        }
        if(spec.review&&(!resumingPausedTask||pausedCheckpoint?.stage==='reviewer'||pausedCheckpoint?.stage==='worker')){
          const revSel=selectProviderForRole('reviewer',runtime.roleProviders.reviewer,cachedQuota,config,{
            now,stage:'reviewer-preflight',requestedModel:spec.review.model,requestedEffort:spec.review.effort,
            workerProvider:resumingPausedTask?(pausedCheckpoint?.lastWorkerProvider??selectedPrimaryProvider):selectedPrimaryProvider,
            samples:runtime.consumption?.(),realSnapshots:cachedQuota,simulatedQuota:activeSim,simulateFrom:runtime.simulateFrom,simulateUntil:runtime.simulateUntil,
            qualified:{codex:codexQual,claude:claudeRevQual,'antigravity-claude':agyRevQual,'antigravity-gemini':agyRevQual},grant,
          });
          if(!revSel.ok){
            runtime.onQuotaRefusal?.(revSel.message);
            if(revSel.waitingQuota)handleWaiting(revSel.waitingQuota);
            const failCode=revSel.code==='WAITING_QUOTA'?'PREFLIGHT_QUOTA_INELIGIBLE':revSel.code;
            const retryAt=revSel.resumeAfter?Date.parse(revSel.resumeAfter):now+(runtime.quotaRetryMs??config.overnight.poll_interval_ms);
            if(failCode==='PREFLIGHT_QUOTA_INELIGIBLE')state.setState(grantId,'waiting_quota','WAITING_QUOTA',retryAt);
            else state.setState(grantId,'blocked',failCode);
            return {taskId,state:resumingPausedTask?'waiting_quota':'queued',report:null,preflight:'failed',failures:[failCode],verifyValid:null};
          }
          if(!needWorkerCheck){
            selectedPrimaryProvider=revSel.provider as NativeProvider;
            selectedPrimaryReq=requirementFor(selectedPrimaryProvider,'reviewer');
          }
        }
        const gatingQuota=applySimulatedQuota(cachedQuota,activeSim);
        const selectedCli=isAntigravityProvider(selectedPrimaryProvider)
          ?{version:cachedAgyCli?.version??null,sha256:cachedAgyCli?.sha256??null}
          :selectedPrimaryProvider==='claude'
            ?{version:cachedClaudeCli?.version??null,sha256:cachedClaudeCli?.sha256??null}
            :{version:cachedCodexCli!.version,sha256:cachedCodexCli!.sha256};
        report=await gatedInvoke(state.store,taskId,selectedPrimaryReq,async()=>({
          now,sourceFingerprint:null,record:null,
          executable:selectedCli,
          sandboxCliSha256:cachedCodexCli!.sha256,registry,toolchain:runtime.toolchainReady,
          conformance:runtime.conformance(),quota:gatingQuota,reserveOverride:providerReserve(selectedPrimaryProvider,config),config,plannedSessions:1,consumption:runtime.consumption?.(),
        }),run);
      }else{
        const primaryReq=requirementFor(workerProvider,'worker');
        const collectInputs=async(provider:NativeProvider,plannedSessions:number)=>{
          cachedCodexCli??=await (runtime.observe??observeExecutable)(runtime.executable,scratch,{signal:runtime.signal});
          if(provider==='claude')cachedClaudeCli??=await (runtime.observe??observeExecutable)(claudeExe,scratch,{signal:runtime.signal});
          if(isAntigravityProvider(provider)&&agyExe)cachedAgyCli??=await (runtime.observe??observeExecutable)(agyExe,scratch,{signal:runtime.signal});
          if(cachedQuota===null){try{cachedQuota=await runtime.quota(scratch,runtime.signal??AbortSignal.timeout(60000));}catch{cachedQuota=null;}}
          const cliObs=isAntigravityProvider(provider)
            ?{version:cachedAgyCli?.version??null,sha256:cachedAgyCli?.sha256??null}
            :provider==='claude'
              ?{version:cachedClaudeCli?.version??null,sha256:cachedClaudeCli?.sha256??null}
              :{version:cachedCodexCli.version,sha256:cachedCodexCli.sha256};
          return {now,sourceFingerprint:null,record:null,
            executable:cliObs,
            sandboxCliSha256:cachedCodexCli.sha256,registry,toolchain:runtime.toolchainReady,
            conformance:runtime.conformance(),quota:cachedQuota,config,plannedSessions,consumption:runtime.consumption?.()};
        };
        const runWithSecondary=async(pass:PreflightPass)=>{
          if(reviewerProvider&&reviewerProvider!==workerProvider){
            const secReq=requirementFor(reviewerProvider,'reviewer');
            return gatedInvoke(state.store,taskId,secReq,()=>collectInputs(reviewerProvider,1),()=>run(pass));
          }
          return run(pass);
        };
        report=await gatedInvoke(state.store,taskId,primaryReq,()=>collectInputs(workerProvider,workerProvider===reviewerProvider?2:1),runWithSecondary);
      }
    }catch(e){
      const decision=(e as any)?.decision;
      if(e instanceof SafeError&&e.code==='PREFLIGHT_FAILED'){
        const message=preflightQuotaRefusal(decision);if(message)runtime.onQuotaRefusal?.(message);
        failures=decision?.failures??['PREFLIGHT_INPUTS_UNAVAILABLE'];
        // Nothing was started: the task stays queued/waiting_quota. Quota pauses the grant; anything else blocks it for the report.
        if(failures.length===1&&failures[0]==='PREFLIGHT_QUOTA_INELIGIBLE')state.setState(grantId,'waiting_quota','WAITING_QUOTA',now+(runtime.quotaRetryMs??config.overnight.poll_interval_ms));
        else state.setState(grantId,'blocked',failures[0]);
        return {taskId,state:resumingPausedTask?'waiting_quota':'queued',report:null,preflight:'failed',failures,verifyValid:null};
      }
      // The claim happened (or failed) inside run: anything thrown after it is an interruption, never a retry.
      const claimed=(state.store.db.prepare('SELECT state FROM native_task_state WHERE task_id=?').get(taskId) as any).state==='running';
      if(claimed)finishTask(state,grantId,taskId,'interrupted',null,null,null);
      throw e;
    }finally{composed?.dispose();}
    if(report.status==='waiting_quota'){
      const retryAt=waitingHolder.current?.resumeAfter
        ?Date.parse(waitingHolder.current.resumeAfter)
        :now+(runtime.quotaRetryMs??config.overnight.poll_interval_ms);
      state.store.atomic(()=>{
        state.store.db.prepare("UPDATE native_task_state SET state='waiting_quota',sessions_spent=?,report_status='waiting_quota' WHERE task_id=?")
          .run(report.sessionsSpent,taskId);
        state.store.audit(taskId,'native.grant_task_quota_paused',{grantId,sessionsSpent:report.sessionsSpent,retryAt});
      });
      state.setState(grantId,'waiting_quota','WAITING_QUOTA',retryAt);
      return {taskId,state:'waiting_quota',report,preflight:'passed',failures:[],verifyValid:null};
    }
    const verify=verifyReviewedTask(state.tasksRoot,taskId);
    const resultFile=path.join(nativeTaskRoot(state.tasksRoot,taskId),'result.json');
    const resultSha=fs.existsSync(resultFile)?sha(fs.readFileSync(resultFile)):null;
    const mapped:GrantTaskState=report.status==='accepted'&&verify.valid?'accepted':report.status==='interrupted'?'interrupted':report.status==='blocked'?'blocked':'rejected';
    finishTask(state,grantId,taskId,mapped,report,resultSha,verify.valid);
    if(report.reasons.includes('WAITING_QUOTA')){
      const retryAt=waitingHolder.current?.resumeAfter
        ?Date.parse(waitingHolder.current.resumeAfter)
        :now+(runtime.quotaRetryMs??config.overnight.poll_interval_ms);
      state.setState(grantId,'waiting_quota','WAITING_QUOTA',retryAt);
    }else if(st.state==='waiting_quota')state.setState(grantId,'active',null);
    return {taskId,state:mapped,report,preflight:'passed',failures:[],verifyValid:verify.valid};
  }finally{release();}
}
/**
 * The source a dependent task starts from: a Host copy of the original repository (without .git) with the accepted,
 * Host-verified deliveries of its dependency closure applied in creation order. Every delivery file is checked against
 * its recorded hash and every change against the state it was made on, so a forged or stale delivery stops the task.
 * Deliveries of different tasks never overlap (the decision validator keeps write scopes disjoint).
 */
export function composeSource(state:NativeGrantState,grantId:string,task:{taskId:string;task:ValidatedTask},source:string):null|{source:string;base:{taskKey:string;taskId:string;changesSha256:string}[];dispose:()=>void} {
  if(!task.task.dependsOn.length)return null;
  const tasks=state.tasks(grantId),fail=(why:string)=>new SafeError('COMPOSE_INVALID',t("errors.COMPOSE_INVALID")+why);
  const acceptedIn=(key:string)=>{const lineage=new Set([key]);let grew=true;
    while(grew){grew=false;for(const t of tasks)if(t.task.followUpOf&&lineage.has(t.task.followUpOf)&&!lineage.has(t.key)){lineage.add(t.key);grew=true;}}
    const hits=tasks.filter(t=>lineage.has(t.key)&&t.state==='accepted');if(hits.length!==1)throw fail('dependency '+key);return hits[0];};
  const closure=new Map<string,typeof tasks[number]>(),visit=(keys:string[])=>{for(const k of keys){const t=acceptedIn(k);if(closure.has(t.taskId))continue;closure.set(t.taskId,t);visit(t.task.dependsOn);}};
  visit(task.task.dependsOn);
  const ordered=tasks.filter(t=>closure.has(t.taskId));
  const root=path.join(state.root,'compose',task.taskId),target=path.join(root,'source');
  if(fs.existsSync(root))removeTree(root);fs.mkdirSync(root,{recursive:true});
  const dispose=()=>{try{if(fs.existsSync(root))removeTree(root);}catch{}};
  try{
    copyTree(path.resolve(source),target,rel=>!rel.includes('/')&&rel.toLowerCase()==='.git',DEFAULT_MANIFEST_LIMITS);
    const base:{taskKey:string;taskId:string;changesSha256:string}[]=[];
    for(const t of ordered){
      const taskRoot=nativeTaskRoot(state.tasksRoot,t.taskId),resultFile=path.join(taskRoot,'result.json'),delivery=path.join(taskRoot,'delivery');
      if(!fs.existsSync(resultFile)||sha(fs.readFileSync(resultFile))!==t.resultSha256||!verifyReviewedTask(state.tasksRoot,t.taskId).valid)throw fail('unverified '+t.key);
      const report=JSON.parse(fs.readFileSync(resultFile,'utf8')) as ReviewedReport,record=fs.readFileSync(path.join(delivery,'changes.json'),'utf8');
      if(!report.delivery||sha(record)!==report.delivery.changesSha256)throw fail('delivery '+t.key);
      for(const c of JSON.parse(record).changes as {path:string;beforeSha256:string|null;afterSha256:string|null}[]){
        const file=path.join(target,...c.path.split('/'));if(!inside(target,file))throw fail('path');
        const current=fs.existsSync(file)?sha(fs.readFileSync(file)):null;
        if(current!==c.beforeSha256)throw fail('conflict '+c.path);
        if(c.afterSha256===null){fs.unlinkSync(file);continue;}
        const data=fs.readFileSync(path.join(delivery,'files',...c.path.split('/')));if(sha(data)!==c.afterSha256)throw fail('file '+c.path);
        fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data);
      }
      base.push({taskKey:t.key,taskId:t.taskId,changesSha256:report.delivery.changesSha256});
    }
    return {source:target,base,dispose};
  }catch(e){dispose();throw e;}
}
function finishTask(state:NativeGrantState,grantId:string,taskId:string,to:GrantTaskState,report:ReviewedReport|null,resultSha:string|null,verifyValid:boolean|null):void {
  state.store.atomic(()=>{
    state.store.db.prepare('UPDATE native_task_state SET state=?,sessions_spent=?,result_sha256=?,report_status=?,verify_valid=? WHERE task_id=?')
      .run(to,report?report.sessionsSpent:null,resultSha,report?.status??null,verifyValid===null?null:verifyValid?1:0,taskId);
    state.store.audit(taskId,'native.grant_task_finished',{grantId,state:to,status:report?.status??null,reasons:report?.reasons??[],sessionsSpent:report?.sessionsSpent??null,resultSha256:resultSha,verifyValid});
  });
}

/**
 * After a Host crash: every `running` task is finished as interrupted (its own ledger is recovered by
 * recoverReviewedTask, which counts the sessions it actually reserved); every reserved CEO session without a decision is
 * marked unknown. Nothing is resumed or started again. Refused while another process holds the execution lock.
 */
export function recoverNativeGrant(state:NativeGrantState,grantId:string):{interrupted:string[];ceoUnknown:string[]} {
  const release=acquireLock(state.root,'controller');
  try{
    state.grant(grantId);const interrupted:string[]=[],ceoUnknown:string[]=[];
    for(const t of state.tasks(grantId).filter(t=>t.state==='running')){
      const root=nativeTaskRoot(state.tasksRoot,t.taskId);let spent:number|null=0,resultSha:string|null=null,status:string|null=null;
      if(fs.existsSync(root)){recoverReviewedTask(state.tasksRoot,t.taskId);
        const file=path.join(root,'result.json');if(fs.existsSync(file)){const text=fs.readFileSync(file);const r=JSON.parse(text.toString('utf8')) as ReviewedReport;spent=r.sessionsSpent;resultSha=sha(text);status=r.status;}
        else spent=null;}
      state.store.atomic(()=>{
        // Without a readable count the whole cap stays committed (sessions_spent NULL counts as the cap).
        state.store.db.prepare("UPDATE native_task_state SET state='interrupted',sessions_spent=?,result_sha256=?,report_status=? WHERE task_id=?").run(spent,resultSha,status,t.taskId);
        state.store.audit(t.taskId,'native.grant_task_recovered',{grantId,sessionsSpent:spent,resultSha256:resultSha,reason:'HOST_RESTARTED'});});
      interrupted.push(t.taskId);
    }
    for(const r of state.store.db.prepare("SELECT session_key FROM native_ceo_sessions WHERE grant_id=? AND state='reserved'").all(grantId) as any[]){
      state.store.atomic(()=>{state.store.db.prepare("UPDATE native_ceo_sessions SET state='unknown' WHERE session_key=?").run(r.session_key);
        state.store.audit(null,'native.ceo_session_unknown',{grantId,sessionKey:r.session_key,reason:'MODEL_OUTCOME_UNKNOWN'});});
      ceoUnknown.push(String(r.session_key));
    }
    return {interrupted,ceoUnknown};
  }finally{release();}
}

/** Deterministic consolidated view of a grant: states, budgets, bindings and audit validity. No model text. */
export function nativeGrantReport(state:NativeGrantState,grantId:string){
  const {grant,hash}=state.grant(grantId),view=state.ledgerView(grantId),tasks=state.tasks(grantId);
  const decisions=(state.store.db.prepare('SELECT id,kind,accepted,result_json FROM native_decisions WHERE grant_id=? ORDER BY rowid').all(grantId) as any[])
    .map(d=>({decisionId:d.id,kind:d.kind,accepted:d.accepted===1,...JSON.parse(d.result_json)}));
  const ceo=(state.store.db.prepare('SELECT state,COUNT(*) n FROM native_ceo_sessions WHERE grant_id=? GROUP BY state').all(grantId) as any[]).reduce((a,r)=>({...a,[r.state]:Number(r.n)}),{} as Record<string,number>);
  return {kind:'native-grant-report',version:1,grantId,grantSha256:hash,state:state.state(grantId),liveAccepted:false,
    budgets:{tasks:{used:tasks.length,max:grant.limits.maxTasks},taskSessions:{committed:view.taskSessionsCommitted,max:grant.limits.maxTaskSessions},ceoSessions:{used:view.ceoSessionsUsed,max:grant.limits.maxCeoSessions,byState:ceo}},
    tasks:tasks.map(t=>({taskId:t.taskId,key:t.key,state:t.state,followUpOf:t.task.followUpOf,dependsOn:t.task.dependsOn,sessionCap:t.task.sessionCap,sessionsSpent:t.sessionsSpent,
      reportStatus:t.reportStatus,verifyValid:t.verifyValid,resultSha256:t.resultSha256,binding:t.binding})),
    decisions,audit:state.store.verifyAudit()};
}
