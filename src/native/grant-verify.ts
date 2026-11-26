// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * N5.6: offline, read-only verification. Authority comes exclusively from the Host's grant ledger and task bindings.
 * No constructors that initialize/migrate a Store, recovery routines, provider calls or command execution belong here.
 * A hash chain proves local consistency, not authenticity against an attacker who can replace all Host evidence.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {assertUnlinked,confined,jsonSafe} from '../security.ts';
import {Store} from '../store.ts';
import {NativeGrantState,nativeGrantReport} from './grant-runner.ts';
import {grantedRuntimeEfforts} from './grant.ts';
import type {NativeGrant} from './grant.ts';
import {parseCeoDecision,strandedTasks,validateCeoDecision} from './ceo-decision.ts';
import type {LedgerView,ValidatedTask} from './ceo-decision.ts';
import {nativeTaskRoot} from './pipeline.ts';
import type {ReviewedReport} from './review-pipeline.ts';

const sha=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH=/^[a-f0-9]{64}$/;
const TERMINAL=new Set(['accepted','rejected','interrupted','blocked']);
const TASK_STATES=new Set(['queued','running','waiting_quota',...TERMINAL]);
const GRANT_STATES=new Set(['active','waiting_quota','waiting_ceo','waiting_user_authority','blocked','completed','completed_without_ceo_review','completed_by_finisher']);
const RESUMABLE=new Set(['blocked','waiting_quota','waiting_ceo','waiting_user_authority']);
// admitDecision refuses every decision in these grant states.
const NOT_ADMITTING=new Set(['completed','completed_without_ceo_review','completed_by_finisher','blocked','waiting_user_authority']);
const FINISHER_REASONS=new Set(['CEO_UNAVAILABLE','CEO_QUOTA_UNAVAILABLE','CEO_REPEATED_FAILURE','CEO_SIMULATED_UNAVAILABLE']);
const CEO_PREFLIGHT_REQS=new Set(['native-ceo-session','native-claude-ceo','native-antigravity-gemini-ceo','native-antigravity-claude-ceo']);
const TASK_PREFLIGHT_REQS=new Set(['native-production-task','native-claude-worker','native-claude-readonly','native-antigravity-gemini-worker','native-antigravity-gemini-readonly','native-antigravity-claude-worker','native-antigravity-claude-readonly']);
// Immutable SQLite ignores both WAL frames and a hot rollback journal; either would hide part of the ledger.
const PENDING=['-wal','-journal'];
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const count=(v:unknown)=>integer(v)?v:null;
const hashValue=(v:unknown)=>typeof v==='string'&&HASH.test(v)?v:null;
const boolean=(v:unknown)=>typeof v==='boolean'?v:null;
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
// Do not echo unknown text, even when it occupies a field normally used for a Host error code.
const code=(v:unknown)=>typeof v==='string'&&/^(?:PREFLIGHT_[A-Z_]+|CEO_(?:UNAVAILABLE|QUOTA_UNAVAILABLE|REPEATED_FAILURE|SIMULATED_UNAVAILABLE|COMPLETE|ESCALATION|BUDGET_EXHAUSTED)|WAITING_QUOTA|HOST_RESTARTED|AUDIT_INVALID|GRANT_COMPLETED|LOOP_STEP_LIMIT)$/.test(v)?v:null;
type Row=Record<string,any>;
class Uncheckpointed extends Error {}
interface Event extends Row {seq:number;task_id:string|null;kind:string;hash:string;previous_hash:string;detail:Row;}
interface Task extends Row {task_id:string;task_key:string;task:ValidatedTask;}
interface Evidence {report:ReviewedReport|null;valid:boolean;checks:Record<string,boolean>;attempts:Row[];events:Event[];}

export interface NativeGrantVerification {
  valid:boolean;
  checks:Record<string,boolean>;
  problems:{code:string;detail:string}[];
  report:{
    kind:'native-grant-verification';version:1;grantId:string|null;liveAccepted:false;integrityVerified:boolean;
    state:{recorded:string|null;code:string|null;notBefore:number|null};
    completion:{recorded:boolean;verified:boolean;successful:boolean};
    grantAuthorization:unknown;budgets:unknown;ceoSessions:unknown[];decisions:unknown[];tasks:unknown[];
    resumptions:unknown[];finisher:unknown[];quota:unknown;audit:unknown;outcome:unknown;limitations:string[];
  };
}

/** Only SELECT/transaction reads. Missing databases and sidecars must never be created to make a report possible. */
function open(root:string):DatabaseSync {
  assertUnlinked(root);
  const file=confined(root,'.state/orchestrator.sqlite');
  for(const suffix of ['-wal','-shm','-journal'])assertUnlinked(file+suffix);
  // SQLITE_OPEN_READONLY alone can CREATE a WAL/SHM and update shared-memory read marks. Immutable mode cannot.
  // Immutable SQLite ignores WAL frames and hot journals: refuse them rather than silently verifying another database image.
  if(!quiescent(file))throw new Uncheckpointed();
  const db=new DatabaseSync(pathToFileURL(file).href+'?mode=ro&immutable=1',{readOnly:true});
  try{db.exec('PRAGMA query_only=ON; BEGIN');return db;}catch(error){db.close();throw error;}
}
function events(db:DatabaseSync):Event[] {
  return (db.prepare('SELECT * FROM actions ORDER BY seq').all() as Row[]).map(r=>{
    const detail=JSON.parse(r.detail_json);
    if(!detail||typeof detail!=='object'||Array.isArray(detail))throw new Error('audit-shape');
    return {...r,detail} as Event;
  });
}
function audit(db:DatabaseSync):{valid:boolean;count:number} {
  // Reuse the actual Host algorithm without calling the Store constructor (which writes schema/WAL settings).
  return Store.prototype.verifyAudit.call({db} as Store);
}
function reader(root:string,db:DatabaseSync):NativeGrantState {
  // Read-only facade for the existing binding/report methods. No constructor, migration, repair or mutation is called.
  return Object.assign(Object.create(NativeGrantState.prototype),{
    root,tasksRoot:path.join(root,'tasks'),store:Object.assign(Object.create(Store.prototype),{root,db})
  }) as NativeGrantState;
}
const read=(root:string,relative:string)=>fs.readFileSync(confined(root,relative));
function quiescent(file:string):boolean {return PENDING.every(s=>(fs.statSync(file+s,{throwIfNoEntry:false})?.size??0)===0);}
const checkpointed=(root:string)=>quiescent(confined(root,'.state/orchestrator.sqlite'));

/**
 * Read-only counterpart of verifyReviewedTask. That helper constructs a writable Store, so it cannot be called on the
 * evidence here. Keep all its checks, then cross-check reservations, report rounds and start facts with the grant.
 * Parity with the existing helper is exercised by the tests on accepted, rejected, repaired and recovered tasks.
 */
function reviewed(root:string,taskId:string):Evidence {
  const empty:Evidence={report:null,valid:false,checks:{result:false},attempts:[],events:[]};
  let db:DatabaseSync|undefined;
  try{
    const text=read(root,'result.json').toString('utf8'),r=JSON.parse(text) as ReviewedReport;
    db=open(root);const image=sha(read(root,'.state/orchestrator.sqlite'));
    const ev=events(db),attempts=db.prepare('SELECT * FROM attempts ORDER BY rowid').all() as Row[];
    const anchors=ev.filter(e=>e.kind==='native.result'),reviews=ev.filter(e=>e.kind==='native.review');
    const workers=attempts.filter(a=>a.role==='worker'),reviewers=attempts.filter(a=>a.role==='reviewer');
    const fallbacks=ev.filter(e=>e.kind==='native.model_fallback');
    const workerFallbacks=fallbacks.filter(e=>e.detail.role==='worker').length;
    const reviewerFallbacks=fallbacks.filter(e=>e.detail.role==='reviewer').length;
    const ids=new Set(workers.map(a=>a.session_id).filter(Boolean)),last=r.rounds.at(-1);
    let delivery=r.delivery===null&&!fs.existsSync(path.join(root,'delivery'));
    if(r.delivery&&last?.verification){
      const data=read(root,'delivery/changes.json'),record=JSON.parse(data.toString('utf8'));
      const listed=record.changes as Row[],accepted=last.verification.accepted;
      const names=new Set(listed.map(c=>c.path));
      delivery=sha(data)===r.delivery.changesSha256&&record.version===1&&names.size===listed.length&&listed.every(c=>integer(c.bytes))&&
        listed.length===accepted.length&&accepted.every(c=>listed.some(x=>x.path===c.path&&x.kind===c.kind&&x.afterSha256===c.afterSha256&&x.bytes===c.bytes))&&
        accepted.every(c=>{if(c.kind==='delete')return c.afterSha256===null;const data=read(root,'delivery/files/'+c.path);return data.length===c.bytes&&sha(data)===c.afterSha256;})&&
        r.delivery.files===listed.filter(c=>c.kind!=='delete').length&&r.delivery.deletions===listed.filter(c=>c.kind==='delete').length&&
        r.delivery.bytes===listed.filter(c=>c.kind!=='delete').reduce((n,c)=>n+c.bytes,0);
    }
    const reviewFiles=reviews.every((e,i)=>e.detail.fileSha256===null?!fs.existsSync(path.join(root,'review-'+(i+1)+'.json')):
      sha(read(root,'review-'+(i+1)+'.json'))===e.detail.fileSha256);
    const reserved=ev.filter(e=>e.kind==='native.session_reserved'),verifications=ev.filter(e=>e.kind==='native.verification'),repairs=ev.filter(e=>e.kind==='native.repair');
    const checks:Record<string,boolean>={
      audit:audit(db).valid,result:r.version===1&&r.kind==='native-reviewed-run'&&r.taskId===taskId&&anchors.length===1&&anchors[0].detail.sha256===sha(text)&&anchors[0].detail.status===r.status,
      sessionCap:attempts.length===r.sessionsSpent&&integer(r.sessionsSpent)&&r.sessionsSpent<=r.limits.sessionCap+fallbacks.length&&
        workers.length<=1+r.limits.maxRepairs+workerFallbacks&&reviewers.length<=r.limits.maxReviews+reviewerFallbacks,
      workerIdentity:(ids.size<=1||workerFallbacks>0||(r.status==='session-failed'&&r.reasons.includes('RESUME_IDENTITY_CHANGED')))&&workers.every(a=>a.status!=='succeeded'||a.session_id!==null),
      reviewerSeparate:reviewers.every(a=>a.session_id===null||!ids.has(a.session_id))&&new Set(reviewers.map(a=>a.session_id).filter(Boolean)).size===reviewers.filter(a=>a.session_id).length,
      reviewFiles:reviewFiles&&reviews.length===r.reviewsUsed,delivery,
      workspaceRemoved:!fs.existsSync(path.join(root,'run'))&&r.workspaceRemoved===true,
      acceptedIsConsistent:r.status!=='accepted'||(!!last&&last.worker.outcome==='completed'&&last.verification?.passed===true&&r.acceptedStateSha256===last.verification.stateSha256&&
        (r.review===null||(last.review?.verdict==='approve'&&last.review.workspaceUnchanged&&last.review.stateSha256===last.verification.stateSha256))&&r.sourceUnchanged===true&&r.delivery!==null),
      reservations:reserved.length===attempts.length&&reserved.every((e,i)=>e.detail.sessionsSpent===i+1&&e.detail.nonrefundable===true&&
        e.detail.sessionCap===r.limits.sessionCap&&e.detail.role===attempts[i].role&&e.detail.round===attempts[i].round),
      rounds:r.rounds.every((x,i)=>x.round===i&&x.worker.role==='worker'&&x.worker.round===i&&
        workers.some(a=>a.round===i&&a.session_id===x.worker.threadId)&&
        (x.reviewSession===null||reviewers.some(a=>a.round===i&&a.session_id===x.reviewSession!.threadId)))&&
        // Recovery deliberately has no round records; it is evidence of interruption, never acceptance.
        (r.reasons.includes('HOST_RESTARTED')||r.rounds.length===workers.length-workerFallbacks),
      reviews:reviews.length===r.rounds.filter(x=>x.review).length&&reviews.every(e=>{
        const x=r.rounds.find(x=>x.round===e.detail.round);return !!x?.review&&Object.entries(x.review).every(([k,v])=>equal(e.detail[k],v));
      }),
      hostVerification:verifications.length===r.rounds.filter(x=>x.verification).length&&verifications.every(e=>{
        const v=r.rounds.find(x=>x.round===e.detail.round)?.verification;
        return !!v&&v.passed===e.detail.passed&&v.stateSha256===e.detail.stateSha256&&v.accepted.length===e.detail.accepted&&v.rejected.length===e.detail.rejected&&
          equal(v.commands.map(c=>({id:c.id,exitCode:c.exitCode,passed:c.passed})),e.detail.commands)&&v.removedAfterVerification===e.detail.removedAfterVerification;
      }),
      repairAccounting:integer(r.repairsUsed)&&r.repairsUsed<=r.limits.maxRepairs&&repairs.length===r.repairsUsed&&integer(r.reviewsUsed)&&r.reviewsUsed<=r.limits.maxReviews&&
        repairs.every((e,i)=>e.detail.round===i+1&&['host-verification','review'].includes(e.detail.trigger)),
      snapshot:checkpointed(root)&&sha(read(root,'.state/orchestrator.sqlite'))===image&&read(root,'result.json').toString('utf8')===text
    };
    return {report:r,valid:Object.values(checks).every(Boolean),checks,attempts,events:ev};
  }catch{return empty;}finally{db?.close();}
}

export function verifyNativeGrant(root:string,grantId:string):NativeGrantVerification {
  const checks:Record<string,boolean>=Object.fromEntries(['ledger','audit','grantAuthorization','decisions','bindings','budgets','tasks','composition','states','claims','resumptions','finisher','outcome'].map(k=>[k,true]));
  const problems:NativeGrantVerification['problems']=[];
  const evaluated=new Set<string>();
  const report:NativeGrantVerification['report']={kind:'native-grant-verification',version:1,grantId:UUID.test(grantId)?grantId:null,liveAccepted:false,integrityVerified:false,
    state:{recorded:null,code:null,notBefore:null},completion:{recorded:false,verified:false,successful:false},grantAuthorization:null,budgets:null,ceoSessions:[],decisions:[],tasks:[],resumptions:[],finisher:[],quota:null,audit:null,outcome:null,
    limitations:[
      'Offline evidence verification only; no provider, quota or verification command is invoked.',
      'Live native CEO and grant execution, CEO web research, command network, paid API, Git commit/push, publishing, deployment and repository application remain unsupported.',
      'Only Codex, one concurrent session and the qualified native path are represented; this report grants no execution authority.',
      'Reviewer verdicts and token usage are model/provider claims; Host command results and delivery hashes are checked separately. No semantic proof of the user goal is implied.',
      'Audit consistency uses the local hash chain; no external authenticity anchor or general sandbox isolation proof is provided.',
      'Finisher manifests are derived from audited bound tasks; no new durable handoff manifest is written. Current quota eligibility is not measured.',
      'Only quiescent, checkpointed SQLite evidence is supported. Nonempty WAL files and rollback journals are refused, never checkpointed or rolled back by this verifier.'
    ]};
  const bad=(check:string,c:string,detail:string)=>{evaluated.add(check);checks[check]=false;if(!problems.some(p=>p.code===c&&p.detail===detail))problems.push({code:c,detail});};
  let db:DatabaseSync|undefined;
  let tasks:Task[]=[],grant:NativeGrant|undefined;
  try{
    if(!UUID.test(grantId))throw new Error('grant-id');
    root=path.resolve(root);db=open(root);const image=sha(read(root,'.state/orchestrator.sqlite'));
    const state=reader(root,db),a=audit(db);report.audit={...a,authenticity:'local-hash-chain'};
    evaluated.add('audit');
    if(!a.valid)bad('audit','GRANT_AUDIT_INVALID','Grant audit chain does not verify.');
    let ev:Event[]=[];
    try{ev=events(db);}catch{bad('audit','GRANT_AUDIT_INVALID','Grant audit records are malformed.');}
    const own=(kind:string)=>ev.filter(e=>e.kind===kind&&e.detail.grantId===grantId);
    const one=(kind:string,predicate:(e:Event)=>boolean)=>ev.filter(e=>e.kind===kind&&predicate(e));
    const preflight=(reference:unknown,wanted:string|Set<string>,taskId:string|null,before:number)=>{
      const hits=ev.filter(e=>e.kind==='preflight.decision'&&e.task_id===taskId&&e.detail.decisionSha256===reference&&e.seq<before);
      // Equal Host facts can legitimately produce the same digest on separate CEO turns; a digest is not a session id.
      const latest=hits.at(-1);if(!latest)return false;
      const {decisionSha256,...decision}=latest.detail;
      const reqMatch=typeof wanted==='string'?decision.requirement===wanted:wanted.has(String(decision.requirement));
      return reqMatch&&decision.passed===true&&Array.isArray(decision.checks)&&decision.checks.every((c:Row)=>c.passed===true)&&
        equal(decision.failures,[])&&sha(jsonSafe(decision))===decisionSha256;
    };
    const {grant:g,hash:grantHash}=state.grant(grantId);grant=g;
    const row=db.prepare('SELECT * FROM native_grants WHERE id=?').get(grantId) as Row;
    const approval=JSON.parse(row.approval_json),admissions=db.prepare('SELECT * FROM native_admissions WHERE grant_id=?').all(grantId) as Row[];
    const accepted=own('native.grant_accepted');
    if(approval.actor!=='user'||typeof approval.reference!=='string'||!approval.reference.trim()||admissions.length!==1||
      admissions[0]?.reference!==approval.reference||admissions[0]?.request_hash!==sha(jsonSafe({grant:g,approval:{actor:'user',reference:approval.reference}}))||
      accepted.length!==1||accepted[0]?.detail.hash!==grantHash||accepted[0]?.detail.approvalReference!==approval.reference||
      !equal(accepted[0]?.detail.limits,g.limits)||!equal(accepted[0]?.detail.capabilities,g.capabilities))bad('grantAuthorization','GRANT_AUTHORIZATION_INVALID','Host grant, user admission and acceptance anchor disagree.');
    report.grantAuthorization={verified:false,grantSha256:grantHash,approvalReferenceSha256:typeof approval.reference==='string'?sha(approval.reference):null,
      sourceSha256:sha(g.repository.source),goalSha256:sha(g.goal),scope:g.scope,models:g.models,review:g.review,limits:g.limits,capabilities:g.capabilities,
      commands:g.commands.map(c=>({id:c.id,argvSha256:sha(JSON.stringify(c.argv)),expectExit:c.expectExit,timeoutMs:c.timeoutMs})),requiredCommands:g.requiredCommands};
    evaluated.add('grantAuthorization');
    const rawTasks=db.prepare('SELECT t.*,s.state,s.sessions_spent,s.result_sha256,s.report_status,s.verify_valid FROM native_tasks t LEFT JOIN native_task_state s ON s.task_id=t.task_id WHERE t.grant_id=? ORDER BY t.rowid').all(grantId) as Row[];
    const bound=new Set<string>();
    for(const t of rawTasks){
      try{
        const task=JSON.parse(t.payload_json) as ValidatedTask;
        if(!UUID.test(t.task_id)||task.key!==t.task_key||!Array.isArray(task.dependsOn)||!integer(task.sessionCap)||!TASK_STATES.has(t.state))throw new Error('shape');
        tasks.push({...t,task} as Task);
        state.verifyBinding(grantId,t.task_id);
        bound.add(t.task_id);
      }catch{bad('bindings','TASK_BINDING_INVALID','Task '+(UUID.test(t.task_id)?t.task_id:'[invalid-id]')+' has an invalid Host binding or state record.');}
    }
    const ceo=db.prepare('SELECT * FROM native_ceo_sessions WHERE grant_id=? ORDER BY rowid').all(grantId) as Row[];
    const decisions=db.prepare('SELECT * FROM native_decisions WHERE grant_id=? ORDER BY rowid').all(grantId) as Row[];
    const decisionEvents=new Map<string,Event>();
    for(const c of ceo){
      const reserved=own('native.ceo_session_reserved').filter(e=>e.detail.sessionKey===c.session_key);
      const ds=decisions.filter(d=>d.session_key===c.session_key),started=own('native.ceo_session_started').filter(e=>e.detail.sessionKey===c.session_key);
      const ended=own('native.ceo_session_finished').filter(e=>e.detail.sessionKey===c.session_key);
      const failed=own('native.ceo_session_failed').filter(e=>e.detail.sessionKey===c.session_key),unknown=own('native.ceo_session_unknown').filter(e=>e.detail.sessionKey===c.session_key);
      const fallback=own('native.model_fallback').filter(e=>e.detail.sessionKey===c.session_key);
      const retry=started[1],final=ended.at(-1);
      const validRetry=started.length===2&&ended.length>=1&&fallback.length===1&&retry.detail.modelFallbackRetry===true&&
        fallback[0].detail.role==='ceo'&&fallback[0].detail.failedModel===c.model&&fallback[0].detail.fallbackModel===retry.detail.model&&
        ended[0].detail.outcome!=='completed'&&ended[0].seq<fallback[0].seq&&fallback[0].seq<retry.seq&&
        grantedRuntimeEfforts(g,'ceo',retry.detail.model).includes(retry.detail.effort);
      if(reserved.length!==1||reserved[0]?.detail.nonrefundable!==true||reserved[0]?.detail.slot!==ceo.indexOf(c)+1||reserved[0]?.detail.maxCeoSessions!==g.limits.maxCeoSessions||
        !grantedRuntimeEfforts(g,'ceo',c.model).includes(c.effort)||!['reserved','completed','failed','unknown'].includes(c.state)||
        (c.state==='completed'?ds.length!==1:ds.length!==0)||(c.state==='failed'?failed.length!==1:failed.length!==0)||(c.state==='unknown'?unknown.length!==1:unknown.length!==0)||
        (started.length>1&&!validRetry)||ended.length>started.length||ended.some((e,i)=>e.seq<started[i].seq)||
        started.some((e,i)=>e.seq<=reserved[0]?.seq||(i===0&&(e.detail.model!==c.model||e.detail.effort!==c.effort))||!preflight(e.detail.preflight,CEO_PREFLIGHT_REQS,null,reserved[0]?.seq))||
        (c.state==='completed'&&started.length>0&&(!final||ended.length!==started.length||final.detail.outcome!=='completed'||final.detail.closed!==true||final.detail.runRemoved!==true)))
        bad('decisions','GRANT_CEO_SESSION_INVALID','CEO reservation and lifecycle records disagree.');
      report.ceoSessions.push({sessionKey:UUID.test(c.session_key)?c.session_key:null,state:['reserved','completed','failed','unknown'].includes(c.state)?c.state:null,
        model:grantedRuntimeEfforts(g,'ceo',c.model).includes(c.effort)?c.model:null,effort:grantedRuntimeEfforts(g,'ceo',c.model).includes(c.effort)?c.effort:null,
        started:started.length>0,finished:ended.length>0&&ended.length===started.length,rawSha256:HASH.test(c.raw_sha256)?c.raw_sha256:null});
    }
    if(own('native.ceo_session_reserved').length!==ceo.length)bad('decisions','GRANT_CEO_SESSION_INVALID','CEO reservation has no ledger row.');
    for(const d of decisions){
      const anchors=own(d.accepted===1?'native.decision_accepted':'native.decision_rejected').filter(e=>e.detail.decisionId===d.id);
      const c=ceo.find(c=>c.session_key===d.session_key),reserved=own('native.ceo_session_reserved').find(e=>e.detail.sessionKey===d.session_key);
      let parsed:ReturnType<typeof parseCeoDecision>|null=null,result:Row={};
      try{result=JSON.parse(d.result_json);if(d.payload_json!==null)parsed=parseCeoDecision(d.payload_json);}catch{}
      if(!c||c.state!=='completed'||anchors.length!==1||anchors[0]?.detail.sessionKey!==d.session_key||anchors[0]?.detail.kind!==d.kind||
        anchors[0]?.detail.rawSha256!==c?.raw_sha256||!reserved||anchors[0]?.seq<=reserved.seq||![0,1].includes(d.accepted)||
        (d.payload_json!==null&&(sha(d.payload_json)!==d.hash||!parsed?.ok||parsed.decision.kind!==d.kind))||
        !equal(anchors[0]?.detail.parseCode,result.parseCode)||!equal(anchors[0]?.detail.violations,result.violations)||
        (d.accepted===1&&(!parsed?.ok||result.parseCode!==null||!equal(result.violations,[]))))
        bad('decisions','GRANT_DECISION_INVALID','Decision '+(UUID.test(d.id)?d.id:'[invalid-id]')+' is not anchored to a reserved CEO session.');
      if(anchors.length===1)decisionEvents.set(d.id,anchors[0]);
      const delegated=tasks.filter(t=>t.decision_id===d.id);
      if(d.accepted===1&&parsed?.ok){
        const proposals=parsed.decision.kind==='plan'?parsed.decision.tasks:parsed.decision.followUp?[parsed.decision.followUp.task]:[];
        if(delegated.length!==proposals.length||proposals.some(p=>delegated.filter(t=>t.task_key===p.key).length!==1))bad('bindings','TASK_BINDING_INVALID','Accepted decision tasks are missing or duplicated.');
        for(const t of delegated){
          const follow=parsed.decision.kind==='follow_up'?parsed.decision.followUp!.of:null;
          if(t.task.followUpOf!==follow||t.task.sessionCap!==1+t.task.limits.maxRepairs+t.task.limits.maxReviews)bad('bindings','TASK_BINDING_INVALID','Derived task session cap or follow-up differs from its accepted decision.');
        }
      }else if(delegated.length)bad('bindings','TASK_BINDING_INVALID','Rejected decision created tasks.');
      report.decisions.push({decisionId:UUID.test(d.id)?d.id:null,sessionKey:UUID.test(d.session_key)?d.session_key:null,
        kind:['plan','follow_up','complete','escalate'].includes(d.kind)?d.kind:null,accepted:d.accepted===1,
        payloadSha256:HASH.test(d.hash)?d.hash:null,parseCode:typeof result.parseCode==='string'&&/^DECISION_[A-Z_]+$/.test(result.parseCode)?result.parseCode:null,
        violations:Array.isArray(result.violations)?result.violations.length:null,delegated:delegated.map(t=>t.task_id),modelTextIncluded:false});
    }
    if(own('native.decision_accepted').length+own('native.decision_rejected').length!==decisions.length)bad('decisions','GRANT_DECISION_INVALID','Decision audit and ledger counts disagree.');
    evaluated.add('decisions');evaluated.add('bindings');

    const evidence=new Map<string,Evidence>();
    let spent=0,committed=0;
    for(const t of tasks){
      const label='Task '+t.task_id,created=one('native.task_created',e=>e.task_id===t.task_id),de=decisionEvents.get(t.decision_id);
      if(created.length!==1||!de||created[0]?.detail.grantId!==grantId||created[0]?.detail.decisionId!==t.decision_id||created[0]?.seq<=de.seq||
        created[0]?.detail.taskKey!==t.task_key||created[0]?.detail.taskSha256!==t.hash||created[0]?.detail.anchor!==t.anchor||
        created[0]?.previous_hash!==t.anchor||created[0]?.detail.sessionCap!==t.task.sessionCap||created[0]?.detail.followUpOf!==t.task.followUpOf)
        bad('bindings','TASK_BINDING_INVALID',label+' creation does not match its accepted decision.');
      const claims=one('native.grant_task_claimed',e=>e.task_id===t.task_id);
      if(claims.length>1)bad('claims','TASK_CLAIM_DUPLICATE',label+' was claimed more than once.');
      if(claims.some(e=>e.detail.grantId!==grantId||e.detail.taskKey!==t.task_key||e.detail.binding!==t.binding||e.detail.sessionCap!==t.task.sessionCap||e.seq<=created[0]?.seq||
        !preflight(e.detail.preflight,TASK_PREFLIGHT_REQS,t.task_id,e.seq))||
        (t.state==='queued'&&claims.length!==0)||(t.state!=='queued'&&t.state!=='blocked'&&claims.length!==1))bad('claims','TASK_CLAIM_INVALID',label+' claim does not match its bound task state.');
      let e:Evidence|undefined;
      const taskRoot=nativeTaskRoot(state.tasksRoot,t.task_id),hasResult=fs.existsSync(path.join(taskRoot,'result.json'));
      if((TERMINAL.has(t.state)&&t.state!=='blocked')||hasResult){
        if(!hasResult)bad('tasks','TASK_EVIDENCE_MISSING',label+' terminal result is missing.');
        else{
          e=reviewed(taskRoot,t.task_id);evidence.set(t.task_id,e);
          if(!e.valid)bad('tasks','TASK_EVIDENCE_INVALID',label+' reviewed evidence does not verify.');
          if(e.checks.delivery===false)bad('tasks','TASK_DELIVERY_INVALID',label+' delivery hash, files or change list do not verify.');
          if(e.checks.reviewFiles===false||e.checks.reviews===false)bad('tasks','TASK_REVIEW_INVALID',label+' Reviewer evidence does not verify.');
          const starts=e.events.filter(x=>x.kind==='native.task'),start=starts[0]?.detail;
          const expectedBinding={grantId,taskKey:t.task_key,bindingSha256:t.binding};
          if(starts.length!==1||!equal(start?.binding,expectedBinding)||start?.taskId!==t.task_id)bad('tasks','TASK_START_BINDING_INVALID',label+' task ledger names a different grant binding.');
          const r=e.report;
          if(r){
            const mapped=r.status==='accepted'&&e.valid?'accepted':r.status==='interrupted'?'interrupted':r.status==='blocked'?'blocked':'rejected';
            const recovered=one('native.grant_task_recovered',x=>x.task_id===t.task_id).length===1;
            if(sha(read(taskRoot,'result.json'))!==t.result_sha256||r.sessionsSpent!==t.sessions_spent||r.status!==t.report_status||
              (recovered?t.state!=='interrupted':mapped!==t.state)||(!recovered&&t.verify_valid!==(e.valid?1:0))||
              r.worker.model!==t.task.worker.model||r.worker.effort!==t.task.worker.effort||
              !equal(r.review,t.task.review?{model:t.task.review.model,effort:t.task.review.effort}:null)||
              r.limits.maxRepairs!==t.task.limits.maxRepairs||r.limits.maxReviews!==t.task.limits.maxReviews||r.limits.sessionCap!==t.task.sessionCap||
              start?.objectiveSha256!==sha(t.task.objective)||!equal(start?.commands,t.task.verification))bad('tasks','TASK_RESULT_INCONSISTENT',label+' grant state and Host result disagree.');
            const scope={paths:t.task.scope.paths,deletePaths:t.task.scope.deletePaths,protectedPaths:[...g.scope.protectedPaths],maxFiles:t.task.scope.maxFiles,maxTotalBytes:t.task.scope.maxTotalBytes};
            if(start?.scopeSha256!==sha(JSON.stringify(scope)))bad('tasks','TASK_RESULT_INCONSISTENT',label+' execution scope differs from the Host task.');
            for(const round of r.rounds){
              if(round.verification){
                const commands=round.verification.commands,required=t.task.verification.map(id=>g.commands.find(c=>c.id===id)!);
                if((round.verification.passed&&commands.length!==required.length)||(commands.length!==0&&commands.length!==required.length)||
                  commands.some((c,i)=>!required[i]||c.id!==required[i].id||c.expectExit!==required[i].expectExit||(c.passed&&c.exitCode!==c.expectExit))||
                  (round.verification.passed&&commands.some(c=>!c.passed)))bad('tasks','TASK_RESULT_INCONSISTENT',label+' Host command results do not match registered verification.');
              }
            }
          }
        }
      }
      if(t.state==='queued'&&(hasResult||t.sessions_spent!==null||t.result_sha256!==null||t.verify_valid!==null))bad('states','TASK_STATE_INVALID',label+' queued state contains a finished result.');
      const fallbackCount=e?.valid?e.events.filter(event=>event.kind==='native.model_fallback').length:0;
      if(t.sessions_spent!==null&&(!integer(t.sessions_spent)||t.sessions_spent>t.task.sessionCap+fallbackCount))bad('budgets','GRANT_BUDGET_EXCEEDED',label+' session count is invalid.');
      spent+=integer(t.sessions_spent)?t.sessions_spent:0;
      committed+=TERMINAL.has(t.state)&&integer(t.sessions_spent)?t.sessions_spent:t.task.sessionCap;
      const trusted=bound.has(t.task_id),r=e?.valid&&trusted?e.report:null;
      report.tasks.push({taskId:t.task_id,key:trusted?t.task.key:null,decisionId:UUID.test(t.decision_id)?t.decision_id:null,bindingSha256:hashValue(t.binding),bindingVerified:trusted,state:t.state,
        dependsOn:trusted?t.task.dependsOn:[],followUpOf:trusted?t.task.followUpOf:null,scope:trusted?t.task.scope:null,worker:trusted?t.task.worker:null,
        review:trusted&&t.task.review?{model:t.task.review.model,effort:t.task.review.effort}:null,sessionCap:count(t.task.sessionCap),sessionsSpent:count(t.sessions_spent),
        resultSha256:HASH.test(t.result_sha256)?t.result_sha256:null,recordedVerifyValid:t.verify_valid===null?null:t.verify_valid===1,
        evidence:e?.valid?'verified':hasResult?'invalid':TERMINAL.has(t.state)&&t.state!=='blocked'?'missing':'not-run',
        workerRounds:r?.rounds.map(x=>({round:x.round,resumed:x.worker.resumed,outcome:['completed','interrupted','failed','session-failed'].includes(x.worker.outcome)?x.worker.outcome:'other',
          usage:Object.fromEntries(['inputTokens','cachedInputTokens','outputTokens','reasoningTokens'].map(k=>[k,count(x.worker.usage[k as keyof typeof x.worker.usage])])),usageSource:'provider-reported',processClosed:boolean(x.worker.processClosed)}))??[],
        hostVerification:r?.rounds.map(x=>({round:count(x.round),passed:boolean(x.verification?.passed),stateSha256:hashValue(x.verification?.stateSha256),
          commands:x.verification?.commands.map(c=>({id:g.commands.find(k=>k.id===c.id)?.id??null,passed:boolean(c.passed),exitCode:Number.isSafeInteger(c.exitCode)?c.exitCode:null}))??[]}))??[],
        reviewerDecisions:r?.rounds.filter(x=>x.review).map(x=>({round:count(x.round),verdict:['approve','request_changes'].includes(x.review!.verdict??'')?x.review!.verdict:null,
          findings:Object.fromEntries(['blocker','major','minor','note'].map(k=>[k,count(x.review!.findings[k as 'blocker'|'major'|'minor'|'note'])])),
          stateSha256:hashValue(x.review!.stateSha256),workspaceUnchanged:boolean(x.review!.workspaceUnchanged),source:'model-claim',evidenceVerified:e?.valid??false}))??[],
        repairs:r?{used:r.repairsUsed,max:t.task.limits.maxRepairs,rounds:r.rounds.filter(x=>x.next.startsWith('repair-')).map(x=>({round:x.round,trigger:x.next}))}:null,
        delivery:r?.delivery??null});
    }
    evaluated.add('tasks');evaluated.add('claims');
    const keyMap=new Map(tasks.map(t=>[t.task.key,t]));
    const lineage=(key:string)=>{
      const set=new Set([key]);let grew=true;
      while(grew){grew=false;for(const t of tasks)if(t.task.followUpOf&&set.has(t.task.followUpOf)&&!set.has(t.task.key)){set.add(t.task.key);grew=true;}}
      return tasks.filter(t=>set.has(t.task.key));
    };
    for(const t of tasks){
      let x:Task|undefined=t;const seen=new Set<string>();
      while(x?.task.followUpOf){if(seen.has(x.task_id)){bad('budgets','GRANT_FOLLOW_UP_INVALID','Follow-up lineage is cyclic.');break;}seen.add(x.task_id);x=keyMap.get(x.task.followUpOf);if(!x)bad('budgets','GRANT_FOLLOW_UP_INVALID','Follow-up target is missing.');}
      if(!t.task.followUpOf&&lineage(t.task.key).length-1>g.limits.maxFollowUpsPerTask)bad('budgets','GRANT_BUDGET_EXCEEDED','Follow-up lineage exceeds the grant.');
    }
    if(ceo.length>g.limits.maxCeoSessions||rawTasks.length>g.limits.maxTasks||spent>g.limits.maxTaskSessions||committed>g.limits.maxTaskSessions)bad('budgets','GRANT_BUDGET_EXCEEDED','Grant task, CEO or committed session budget is exceeded.');
    report.budgets={tasks:{used:rawTasks.length,max:g.limits.maxTasks},ceoSessions:{used:ceo.length,max:g.limits.maxCeoSessions,nonrefundable:true},
      taskSessions:{spent,committed,max:g.limits.maxTaskSessions,unknown:tasks.filter(t=>TERMINAL.has(t.state)&&t.sessions_spent===null).length},
      followUps:tasks.filter(t=>!t.task.followUpOf).map(t=>({root:bound.has(t.task_id)?t.task.key:null,used:lineage(t.task.key).length-1,max:g.limits.maxFollowUpsPerTask}))};
    evaluated.add('budgets');
    report.quota={minRemainingPercent:g.quota.minRemainingPercent,currentEligibility:'not-queried',
      taskObservations:[...evidence].map(([taskId,e])=>({taskId,checked:count(e.report?.quota.checked),eligible:boolean(e.report?.quota.eligible),reserveIntact:boolean(e.report?.quota.reserveIntact)})),
      preflight:ev.filter(e=>e.kind==='preflight.decision'&&(tasks.some(t=>t.task_id===e.task_id)||e.task_id===null)).map(e=>({seq:e.seq,passed:e.detail.passed===true}))};

    // Replay task/grant transitions instead of trusting mutable state tables. Freeze finisher handoffs at audit time.
    let gs='active',gc:string|null=null,nb:number|null=null,finisher:{ids:Set<string>;seq:number}|null=null;
    const ts=new Map<string,string>(),spentAt=new Map<string,number|null>();
    const terminalAt=new Map<string,number>();
    for(const e of ev){
      const d=e.detail,t=tasks.find(t=>t.task_id===e.task_id),belongs=d.grantId===grantId;
      if(!belongs&&!t)continue;
      if((belongs&&e.task_id!==null&&!t)||(t&&d.grantId!==grantId&&e.kind.startsWith('native.grant_task_')))bad('states','TASK_STATE_INVALID','Grant audit references a task outside this grant.');
      if(e.kind==='native.grant_state'&&belongs){
        if(d.from!==gs||!GRANT_STATES.has(d.to)||((gs==='completed'||gs==='completed_without_ceo_review'||gs==='completed_by_finisher')&&d.to!==gs))bad('states','GRANT_STATE_INVALID','Grant state transition is invalid.');
        if(d.to==='completed'&&!own('native.decision_accepted').some(x=>x.detail.kind==='complete'&&x.seq<e.seq))bad('states','GRANT_STATE_INVALID','Completion has no accepted CEO decision.');
        if(d.to==='completed_without_ceo_review'&&(d.code!=='CEO_BUDGET_EXHAUSTED'||![...ts.values()].includes('accepted')))bad('states','GRANT_STATE_INVALID','Completion without CEO review requires CEO_BUDGET_EXHAUSTED and accepted work.');
        if(d.to==='completed_by_finisher'&&(!finisher||!FINISHER_REASONS.has(String(d.code))||![...ts.values()].includes('accepted')))bad('states','GRANT_STATE_INVALID','Completion by finisher requires an active finisher handoff and accepted work.');
        gs=d.to;gc=d.code??null;nb=d.notBefore??null;
      }
      if(e.kind==='native.decision_accepted'&&belongs){
        // Replay the Host's pure grant validation against the ledger exactly as audited at this position. The stored
        // "accepted" flag, the payload hash and the task binding are Host records, not proof that the grant allowed it.
        let authorized=false;
        try{
          const row=decisions.find(x=>x.id===d.decisionId),parsed=row&&row.payload_json!==null?parseCeoDecision(row.payload_json):null;
          if(row&&parsed?.ok&&!NOT_ADMITTING.has(gs)){
            const known=tasks.filter(x=>ts.has(x.task_id)),spentOf=(x:Task)=>spentAt.get(x.task_id)??null;
            const view:LedgerView={tasks:known.map(x=>({key:x.task.key,status:ts.get(x.task_id) as LedgerView['tasks'][number]['status'],paths:x.task.scope.paths,
                deletePaths:x.task.scope.deletePaths,dependsOn:x.task.dependsOn,followUpOf:x.task.followUpOf,sessionCap:x.task.sessionCap,sessionsSpent:spentOf(x)})),
              taskSessionsCommitted:known.reduce((n,x)=>{const s=spentOf(x);return n+(TERMINAL.has(ts.get(x.task_id)!)&&integer(s)?s:x.task.sessionCap);},0),
              ceoSessionsUsed:own('native.ceo_session_reserved').filter(x=>x.seq<e.seq).length};
            const result=validateCeoDecision(parsed.decision,g,view),delegated=tasks.filter(x=>x.decision_id===row.id);
            authorized=result.ok&&result.kind===row.kind&&result.tasks.length===delegated.length&&
              result.tasks.every(v=>delegated.filter(x=>x.task_key===v.key&&x.payload_json===JSON.stringify(v)).length===1);
          }
        }catch{authorized=false;}
        if(!authorized)bad('decisions','GRANT_DECISION_UNAUTHORIZED','An accepted CEO decision fails the Host grant validation replayed at its audit position.');
      }
      if(e.kind==='native.grant_resumed'&&belongs){
        const rows=db.prepare('SELECT * FROM native_resumptions WHERE reference=?').all(d.reference) as Row[];
        if(!RESUMABLE.has(gs)||d.from!==gs||d.fromCode!==gc||rows.length!==1||rows[0]?.grant_id!==grantId||rows[0]?.from_state!==gs||rows[0]?.from_code!==gc||
          (rows[0]?.note?sha(rows[0].note):null)!==d.noteSha256)bad('resumptions','GRANT_RESUMPTION_INVALID','Resumption reference or prior state does not match.');
        gs='active';gc=null;nb=null;
      }
      if(e.kind==='native.task_created'&&t){
        if(ts.has(t.task_id)||finisher||gs==='completed')bad(finisher?'finisher':'states',finisher?'GRANT_FINISHER_INVALID':'TASK_STATE_INVALID','Task was created outside an active planning step.');
        ts.set(t.task_id,'queued');
      }
      if(e.kind==='native.grant_task_claimed'&&t){
        if(ts.get(t.task_id)!=='queued'||!['active','waiting_quota'].includes(gs))bad('states','TASK_STATE_INVALID','Task claim is not a queued-to-running transition.');
        if(finisher&&!finisher.ids.has(t.task_id))bad('finisher','GRANT_FINISHER_INVALID','Finisher claimed a task outside its frozen handoff.');
        if(t.task.dependsOn.some(k=>!lineage(k).some(x=>ts.get(x.task_id)==='accepted')))bad('composition','TASK_COMPOSITION_INVALID','Claim preceded accepted dependencies.');
        ts.set(t.task_id,'running');
      }
      if((e.kind==='native.grant_task_finished'||e.kind==='native.grant_task_recovered')&&t){
        const to=e.kind==='native.grant_task_recovered'?'interrupted':d.state,from=ts.get(t.task_id);
        if(!TERMINAL.has(to)||(from!=='running'&&!(from==='queued'&&to==='blocked'&&d.sessionsSpent===0))||terminalAt.has(t.task_id))bad('states','TASK_STATE_INVALID','Task terminal transition is invalid or duplicated.');
        if(from==='queued'&&to==='blocked'){
          const stranded=strandedTasks({tasks:tasks.filter(x=>ts.has(x.task_id)).map(x=>({key:x.task.key,status:ts.get(x.task_id) as any,
            paths:x.task.scope.paths,deletePaths:x.task.scope.deletePaths,dependsOn:x.task.dependsOn,followUpOf:x.task.followUpOf,sessionCap:x.task.sessionCap,sessionsSpent:x.sessions_spent})),taskSessionsCommitted:committed,ceoSessionsUsed:ceo.length});
          if(!stranded.has(t.task.key)||!Array.isArray(d.reasons)||!d.reasons.includes('DEPENDENCY_FAILED'))bad('states','TASK_STATE_INVALID','Queued task was blocked without failed dependencies.');
        }
        if(d.sessionsSpent!==t.sessions_spent||d.resultSha256!==t.result_sha256||(e.kind==='native.grant_task_finished'&&(d.status!==t.report_status||d.verifyValid!==(t.verify_valid===null?null:t.verify_valid===1))))bad('states','TASK_RESULT_INCONSISTENT','Task finish audit and state row disagree.');
        ts.set(t.task_id,to);terminalAt.set(t.task_id,e.seq);spentAt.set(t.task_id,integer(d.sessionsSpent)?d.sessionsSpent:null);
      }
      if(e.kind==='native.task_composed'&&t){
        const closure=new Set<string>(),stack=[...t.task.dependsOn];let valid=true;
        while(stack.length){const k=stack.pop()!,hits=lineage(k).filter(x=>ts.get(x.task_id)==='accepted');
          if(hits.length!==1){valid=false;continue;}const x=hits[0];if(closure.has(x.task_id))continue;closure.add(x.task_id);stack.push(...x.task.dependsOn);}
        const ordered=tasks.filter(x=>closure.has(x.task_id));
        const expected=ordered.map(x=>({taskKey:x.task.key,taskId:x.task_id,changesSha256:evidence.get(x.task_id)?.report?.delivery?.changesSha256}));
        if(!t.task.dependsOn.length||!valid||!equal(d.base,expected)||ordered.some(x=>!evidence.get(x.task_id)?.valid))bad('composition','TASK_COMPOSITION_INVALID','Composed base is not the verified dependency closure in creation order.');
      }
      if(e.kind==='native.finisher_active'&&belongs){
        const pending=tasks.filter(t=>ts.get(t.task_id)==='queued'||ts.get(t.task_id)==='waiting_quota'),ids=pending.map(t=>t.task_id);
        const admittedCount=tasks.filter(t=>ts.has(t.task_id)).length;
        const reasonValid=FINISHER_REASONS.has(String(d.reason));
        const hasPendingOrStep8=ids.length>0||(d.manifestSha256!==undefined&&admittedCount>0);
        if(finisher||!reasonValid||d.newWork!==false||!equal(d.inherited,ids)||!hasPendingOrStep8)bad('finisher','GRANT_FINISHER_INVALID','Finisher handoff is not exactly the already-bound queued tasks.');
        const manifest=pending.map(t=>({taskId:t.task_id,key:bound.has(t.task_id)?t.task.key:null,decisionId:t.decision_id,bindingSha256:t.binding,taskSha256:t.hash,
          scopeSha256:sha(JSON.stringify(t.task.scope)),sessionCap:t.task.sessionCap,dependsOn:t.task.dependsOn,followUpOf:t.task.followUpOf}));
        report.finisher.push({auditSeq:e.seq,reason:reasonValid?String(d.reason):null,simulated:d.simulated===true,newWork:false,authority:'existing-bound-tasks-only',manifest,manifestSha256:sha(JSON.stringify(manifest))});
        finisher={ids:new Set(ids),seq:e.seq};
      }
      if(finisher&&belongs&&['native.ceo_session_reserved','native.ceo_session_started','native.decision_accepted'].includes(e.kind))bad('finisher','GRANT_FINISHER_INVALID','New CEO planning appeared inside a finisher episode.');
      if(belongs&&(e.kind==='native.grant_outcome'||e.kind==='native.grant_loop_stopped')){
        if(d.state?.state!==gs||d.state?.code!==gc||d.state?.notBefore!==nb)bad('states','GRANT_STATE_INVALID','Loop stop names a different grant state.');
        finisher=null;
      }
    }
    for(const t of tasks){
      if(ts.get(t.task_id)!==t.state)bad('states','TASK_STATE_INVALID','Task state row differs from audited transitions.');
      if(t.task.dependsOn.length&&one('native.grant_task_claimed',e=>e.task_id===t.task_id).some(c=>!one('native.task_composed',e=>e.task_id===t.task_id).some(e=>e.seq<c.seq)))bad('composition','TASK_COMPOSITION_INVALID','Dependent task has no composed base before its claim.');
    }
    const st=state.state(grantId);
    if(!GRANT_STATES.has(st.state)||st.state!==gs||st.code!==gc||st.notBefore!==nb||(st.notBefore!==null&&!integer(st.notBefore)))bad('states','GRANT_STATE_INVALID','Grant state row differs from audited transitions.');
    report.state={recorded:GRANT_STATES.has(st.state)?st.state:null,code:code(st.code),notBefore:integer(st.notBefore)?st.notBefore:null};
    const resumptions=db.prepare('SELECT * FROM native_resumptions WHERE grant_id=? ORDER BY rowid').all(grantId) as Row[];
    for(const r of resumptions){
      if(!RESUMABLE.has(r.from_state)||own('native.grant_resumed').filter(e=>e.detail.reference===r.reference).length!==1)bad('resumptions','GRANT_RESUMPTION_INVALID','Resumption is duplicated, unanchored or from a forbidden state.');
      report.resumptions.push({referenceSha256:sha(r.reference),from:RESUMABLE.has(r.from_state)?r.from_state:null,noteSha256:r.note?sha(r.note):null});
    }
    const refs=own('native.grant_resumed').map(e=>e.detail.reference);
    if(new Set(refs).size!==refs.length||refs.length!==resumptions.length)bad('resumptions','GRANT_RESUMPTION_INVALID','Resumption references are not unique and one-to-one.');
    for(const k of ['states','resumptions','finisher','composition'])evaluated.add(k);
    const outcomes=own('native.grant_outcome');
    if(st.state==='completed'||st.state==='completed_without_ceo_review'||st.state==='completed_by_finisher'){
      const withoutCeo=st.state==='completed_without_ceo_review';
      const byFinisher=st.state==='completed_by_finisher';
      report.completion.recorded=true;
      if(!outcomes.length)bad('outcome','GRANT_OUTCOME_MISSING','Completed grant has no Host outcome audit.');
      if(!tasks.length||tasks.some(t=>t.state==='running'||(!withoutCeo&&t.state==='queued'))||ceo.some(c=>c.state==='reserved'))bad('outcome','GRANT_OUTCOME_INVALID','Completed grant still has unfinished work.');
      for(const o of outcomes){
        try{
          const snapshot=nativeGrantReport(state,grantId);snapshot.audit={valid:a.valid,count:ev.indexOf(o)};
          const acceptedTasks=tasks.filter(t=>t.state==='accepted').map(t=>({key:t.task.key,resultSha256:t.result_sha256}));
          const expectedKind=byFinisher?'completed_by_finisher':withoutCeo?'completed_without_ceo_review':'completed';
          const expectedCode=byFinisher?st.code:withoutCeo?'CEO_BUDGET_EXHAUSTED':'GRANT_COMPLETED';
          if(o.detail.stopped?.kind!==expectedKind||o.detail.stopped?.code!==expectedCode||o.detail.reportSha256!==sha(jsonSafe(snapshot))||!equal(o.detail.accepted,acceptedTasks)||
            o.detail.state?.state!==st.state||tasks.some(t=>t.state!=='queued'&&(terminalAt.get(t.task_id)??Infinity)>o.seq))bad('outcome','GRANT_OUTCOME_INVALID','Host outcome digest or accepted task list does not match the verified ledger.');
        }catch{bad('outcome','GRANT_OUTCOME_INVALID','Host outcome cannot be reconstructed.');}
      }
    }else if(outcomes.length)bad('outcome','GRANT_OUTCOME_INVALID','Non-completed grant has a completion outcome.');
    const lastStop=ev.filter(e=>e.detail.grantId===grantId&&['native.grant_outcome','native.grant_loop_stopped'].includes(e.kind)).at(-1);
    report.outcome=lastStop?{kind:lastStop.kind==='native.grant_outcome'?(st.state==='completed_by_finisher'?'completed_by_finisher':st.state==='completed_without_ceo_review'?'completed_without_ceo_review':'completed'):'stopped',code:code(lastStop.detail.stopped?.code),
      reportSha256:HASH.test(lastStop.detail.reportSha256)?lastStop.detail.reportSha256:null,digestVerified:lastStop.kind==='native.grant_outcome'&&checks.outcome}:null;
    evaluated.add('outcome');evaluated.add('ledger');
    if(!checkpointed(root)||sha(read(root,'.state/orchestrator.sqlite'))!==image)bad('ledger','GRANT_EVIDENCE_CHANGED','Grant database changed during verification; the snapshot is unverified.');
  }catch(error){
    if(error instanceof Uncheckpointed)bad('ledger','GRANT_LEDGER_UNCHECKPOINTED','Verification of uncheckpointed WAL or rollback-journal evidence is unsupported; no checkpoint, rollback or repair was attempted.');
    else if(!grant)bad(db?'grantAuthorization':'ledger',db?'GRANT_AUTHORIZATION_INVALID':'GRANT_LEDGER_UNAVAILABLE','Grant ledger or Host authorization is missing, inaccessible or malformed.');
    else bad('ledger','GRANT_RECORD_INVALID','A required grant record is missing or malformed; no repair was attempted.');
  }finally{db?.close();}
  // A check that could not run is never presented as a pass after an early failure.
  for(const k of Object.keys(checks))if(!evaluated.has(k))checks[k]=false;
  const valid=Object.values(checks).every(Boolean);
  report.integrityVerified=valid;
  if(report.grantAuthorization)(report.grantAuthorization as {verified:boolean}).verified=checks.grantAuthorization&&checks.audit;
  report.completion.verified=valid&&report.completion.recorded;
  report.completion.successful=report.completion.verified&&tasks.length>0&&tasks.every(t=>{
    const line=new Set([t.task.key]);let grew=true;while(grew){grew=false;for(const x of tasks)if(x.task.followUpOf&&line.has(x.task.followUpOf)&&!line.has(x.task.key)){line.add(x.task.key);grew=true;}}
    return tasks.some(x=>line.has(x.task.key)&&x.state==='accepted');
  });
  // Defence in depth: arbitrary ledger/model strings are never returned wholesale; redact the selected facts too.
  return JSON.parse(jsonSafe({valid,checks,problems,report})) as NativeGrantVerification;
}

/**
 * Read-only facts of one closed ledger for an acceptance record: the SQLite file hash, the audit chain's validity, entry
 * count and terminal hash, and (optionally) the audit rows of the named kinds. Same immutable, uncheckpointed-refusing
 * open as verifyNativeGrant; it never writes. A consistent local chain is not independent authentication.
 */
export function ledgerSnapshot(root:string,kinds:readonly string[]=[]):{sqliteSha256:string;auditValid:boolean;auditCount:number;auditHead:string|null;
  events:{seq:number;taskId:string|null;kind:string;detail:Record<string,any>}[]} {
  root=path.resolve(root);const db=open(root);
  try{
    const image=sha(read(root,'.state/orchestrator.sqlite')),a=audit(db),ev=events(db);
    const out={sqliteSha256:image,auditValid:a.valid,auditCount:a.count,auditHead:ev.at(-1)?.hash??null,
      events:ev.filter(e=>kinds.includes(e.kind)).map(e=>({seq:e.seq,taskId:e.task_id,kind:e.kind,detail:e.detail}))};
    if(!checkpointed(root)||sha(read(root,'.state/orchestrator.sqlite'))!==image)throw new Uncheckpointed();
    return out;
  }finally{db.close();}
}
