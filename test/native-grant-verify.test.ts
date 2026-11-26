// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {PROJECT,defaults} from '../src/config.ts';
import {Store} from '../src/store.ts';
import {inside} from '../src/security.ts';
import {emptyUsage} from '../src/types.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {removeTree} from '../src/native/manifest.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import type {TaskProposal} from '../src/native/ceo-decision.ts';
import {NativeGrantState,bindingHash,recoverNativeGrant} from '../src/native/grant-runner.ts';
import type {GrantTaskRuntime} from '../src/native/grant-runner.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import type {GrantLoopRuntime} from '../src/native/grant-loop.ts';
import {nativeTaskRoot} from '../src/native/pipeline.ts';
import {verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {verifyNativeGrant} from '../src/native/grant-verify.ts';
import type {NativeGrantVerification} from '../src/native/grant-verify.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

// These helpers are local: no test imports another test and no real CLI/model/quota service is used.
const NOW=new Date('2026-11-19T12:00:00.000Z'),A='a'.repeat(64),ZERO='0'.repeat(64);
const sha=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
const FIXTURE=path.join(PROJECT,'test/fixtures/native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test/fixtures/native-target.solution.json'),'utf8')) as {path:string;content:string};
const fix=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const approve=JSON.stringify({verdict:'approve',summary:'MODEL_TEXT_NOT_HOST_EVIDENCE',findings:[]});
const veto=JSON.stringify({verdict:'request_changes',summary:'MODEL_TEXT_NOT_HOST_EVIDENCE',findings:[{severity:'major',path:'src/duration.mjs',line:1,title:'RAW_REVIEWER_TEXT',detail:'SENSITIVE_PROCESS_OUTPUT'}]});
const proposal=(over:Partial<TaskProposal>={}):TaskProposal=>({key:'a',objective:'Fix duration.',dependsOn:[],scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:2,maxTotalBytes:100000},
  worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'gpt-6.1-sol',effort:'low',objective:null},verification:['unit-tests'],limits:{maxRepairs:0,maxReviews:1},
  persistentWorker:false,commandNetwork:false,rationale:'One task.',...over});
const plan=(...tasks:TaskProposal[])=>JSON.stringify({kind:'plan',summary:'UNTRUSTED_CEO_SUMMARY',tasks,followUp:null,escalation:null});
const complete=JSON.stringify({kind:'complete',summary:'UNTRUSTED_CEO_SUMMARY',tasks:[],followUp:null,escalation:null});
const follow=(of:string,key:string)=>JSON.stringify({kind:'follow_up',summary:'Retry.',tasks:[],followUp:{of,task:proposal({key})},escalation:null});
const grantValue=(source:string):NativeGrant=>({version:1,kind:'native-grant',goal:'Fix duration.',repository:{source},
  scope:{paths:['src/**','test/**'],deletePaths:[],protectedPaths:['src/secret/**'],maxFiles:10,maxTotalBytes:100000},
  commands:[{id:'unit-tests',argv:['{node}','--test'],expectExit:0,timeoutMs:60000}],requiredCommands:['unit-tests'],
  models:['ceo','worker','reviewer'].map(role=>({role:role as 'ceo'|'worker'|'reviewer',model:'gpt-6.1-sol',efforts:['low']})),
  limits:{maxTasks:4,maxTaskSessions:12,maxCeoSessions:5,maxRepairsPerTask:1,maxFollowUpsPerTask:1,maxConcurrentSessions:1,sessionTimeoutMs:60000,ceoTimeoutMs:60000},
  review:{required:true},quota:{minRemainingPercent:15},capabilities:{persistentWorkerSessions:true,ceoResearch:false,commandNetwork:false,paidApi:false,
    gitCommit:false,gitPush:false,publish:false,deploy:false,applyToRepository:false}});

function world(){
  const scratch=path.join(PROJECT,'.state/tests');fs.mkdirSync(scratch,{recursive:true});
  const root=fs.mkdtempSync(path.join(scratch,'sol-n5c-')),source=path.join(root,'source'),project=path.join(root,'project');
  fs.cpSync(FIXTURE,source,{recursive:true});fs.mkdirSync(project);
  recordQualification(project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:NOW.toISOString(),evidence:'synthetic'});
  const state=new NativeGrantState(path.join(root,'grant')),grant=grantValue(source),grantId=state.submit(grant,{actor:'user',reference:'user-approved-task'});
  const requests:NativeSessionRequest[]=[],ceo:string[]=[],workers:((ws:string)=>void)[]=[],reviewers:string[]=[];
  let used=20,closed=false;
  const session=async(r:NativeSessionRequest):Promise<NativeSessionResult>=>{
    requests.push(r);let message='SENSITIVE_PROCESS_OUTPUT';
    if(r.profile==='ceo')message=ceo.shift()??complete;
    else if(r.profile==='review')message=reviewers.shift()??approve;
    else workers.shift()?.(r.sandbox.workspace);
    const c=new NativeEventCollector(r.sandbox.workspace,{transientErrorLimit:r.transientErrorLimit,rawFinalMessageBytes:r.rawFinalMessageBytes});
    const thread=r.resumeThreadId??randomUUID();
    for(const line of [{type:'thread.started',thread_id:thread},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text:message}},
      {type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])c.line(JSON.stringify(line));
    r.onThread?.(thread);
    return {evidence:c.finish(0,null),durationMs:1,closed:true,processes:null,...(r.rawFinalMessageBytes?{rawFinalMessage:c.rawFinalMessage}:{})};
  };
  const quota=async():Promise<QuotaSnapshot[]>=>[{provider:'codex',capturedAt:NOW.toISOString(),updatedAt:NOW.toISOString(),status:'ok',source:'synthetic',
    windows:[{id:'primary',usedPercent:used,resetsAt:new Date(NOW.getTime()+3600000).toISOString(),windowMinutes:300,informational:false}]}];
  const task:GrantTaskRuntime={project,config:structuredClone(defaults),executable:path.join(root,'fake-codex.exe'),tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[[],[],[],[]],reviewer:[[],[],[],[]]},session,observe:async executable=>({executable,version:'9.9.9',sha256:A}),quota,
    now:()=>NOW,toolchainReady:true,conformance:()=>({passed:true,profile:'native-workspace',cliSha256:A,createdAt:NOW.toISOString()}),
    verifyRun:async()=>{const ws=[...requests].reverse().find(r=>r.profile!=='ceo')!.sandbox.workspace;
      return {exitCode:fs.readFileSync(path.join(ws,...SOLUTION.path.split('/')),'utf8')===SOLUTION.content?0:1,failure:null,durationMs:1};}};
  const runtime=(available=true):GrantLoopRuntime=>({task,ceo:{available,model:'gpt-6.1-sol',effort:'low',executable:task.executable,tools:task.tools,
    provider:{kind:'scripted',scripts:[]},session,conformance:()=>({passed:true,profile:'native-ceo',cliSha256:A,createdAt:NOW.toISOString()})}});
  const decide=(raw:string)=>state.admitDecision(grantId,state.reserveCeoSession(grantId,'gpt-6.1-sol','low'),raw);
  return {root,state,source,grant,grantId,ceo,workers,reviewers,requests,runtime,decide,setQuota:(v:number)=>{used=v;},
    // Test-fixture preparation, outside the verifier: freeze the writer's current image for offline inspection.
    verify:()=>{if(!closed)state.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');return verifyNativeGrant(state.root,grantId);},
    close:()=>{if(!closed){state.close();closed=true;}},
    clean:()=>{if(!closed)state.close();assert(inside(scratch,root)&&path.resolve(root)!==path.resolve(scratch));removeTree(root);}};
}
type World=ReturnType<typeof world>;
const within=async(body:(w:World)=>void|Promise<void>)=>{const w=world();try{await body(w);}finally{w.clean();}};
const good=(r:NativeGrantVerification)=>{assert.equal(r.valid,true,JSON.stringify(r.problems));assert(Object.values(r.checks).every(Boolean));};
const problem=(r:NativeGrantVerification,code:string)=>{assert.equal(r.valid,false);assert(r.problems.some(p=>p.code===code),JSON.stringify(r.problems));assert.equal(r.report.completion.successful,false);};
const success=async(w:World)=>{w.ceo.push(plan(proposal()),complete);w.workers.push(fix);await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());return w.state.tasks(w.grantId)[0];};
const pair=async(w:World)=>{
  w.ceo.push(plan(proposal(),proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}})),complete);
  w.workers.push(fix,ws=>fs.appendFileSync(path.join(ws,'src/padding.mjs'),'\n'));
  await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());return w.state.tasks(w.grantId);
};
function editAudit(db:DatabaseSync,predicate:(r:any)=>boolean,change:(d:any)=>void){
  const rows=db.prepare('SELECT * FROM actions ORDER BY seq').all() as any[];let prev='';
  for(const r of rows){let data=r.detail_json;if(predicate(r)){const d=JSON.parse(data);change(d);data=JSON.stringify(d);}
    const hash=sha(JSON.stringify([r.task_id,r.created_at,r.kind,data,prev]));
    db.prepare('UPDATE actions SET detail_json=?,previous_hash=?,hash=? WHERE seq=?').run(data,prev,hash,r.seq);prev=hash;}
}
const taskDb=(w:World,id:string)=>new DatabaseSync(path.join(nativeTaskRoot(w.state.tasksRoot,id),'.state/orchestrator.sqlite'));
const taskRoot=(w:World,id:string)=>nativeTaskRoot(w.state.tasksRoot,id);
const stateRow=(r:NativeGrantVerification)=>r.report.tasks as any[];

test('N5.C accepted grant: Host authorization, decisions, Worker, verification, Reviewer and budgets remain distinct',()=>within(async w=>{
  await success(w);const r=w.verify();good(r);
  assert.deepEqual(r.report.completion,{recorded:true,verified:true,successful:true});assert.equal(r.report.liveAccepted,false);
  assert.equal((r.report.grantAuthorization as any).verified,true);assert.equal((r.report.budgets as any).ceoSessions.used,2);
  assert.equal((r.report.budgets as any).taskSessions.spent,2);assert.equal(stateRow(r)[0].hostVerification[0].commands[0].passed,true);
  assert.equal(stateRow(r)[0].reviewerDecisions[0].source,'model-claim');assert.equal(stateRow(r)[0].evidence,'verified');
  assert.equal(verifyReviewedTask(w.state.tasksRoot,w.state.tasks(w.grantId)[0].taskId).valid,true,'existing verifier parity');
  assert.deepEqual(w.verify(),r,'deterministic; no current time or provider reads');
}));

test('N5.C reports rejected work as verified rejection; lifecycle completion is not successful delivery',()=>within(async w=>{
  w.ceo.push(plan(proposal()),complete);await driveGrant(w.state,w.grantId,w.runtime());
  const r=w.verify();good(r);assert.deepEqual(r.report.completion,{recorded:true,verified:true,successful:false});
  assert.equal(stateRow(r)[0].state,'rejected');assert.equal(stateRow(r)[0].evidence,'verified');
  assert.equal(verifyReviewedTask(w.state.tasksRoot,w.state.tasks(w.grantId)[0].taskId).valid,true);
}));

test('N5.C failed dependency closes as blocked without invented task evidence or success',()=>within(async w=>{
  w.ceo.push(plan(proposal(),proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}})),complete);
  await driveGrant(w.state,w.grantId,w.runtime());const r=w.verify();good(r);
  assert.deepEqual(stateRow(r).map(t=>t.state),['rejected','blocked']);assert.equal(stateRow(r)[1].evidence,'not-run');assert.equal(r.report.completion.successful,false);
}));

test('N5.C bounded repair: Reviewer veto, same Worker resume, Host verification and fresh Reviewer approval',()=>within(async w=>{
  w.ceo.push(plan(proposal({limits:{maxRepairs:1,maxReviews:2},persistentWorker:true})),complete);
  w.workers.push(fix,fix);w.reviewers.push(veto,approve);await driveGrant(w.state,w.grantId,w.runtime());
  const r=w.verify();good(r);const t=stateRow(r)[0];assert.equal(t.repairs.used,1);assert.deepEqual(t.workerRounds.map((x:any)=>x.resumed),[false,true]);
  assert.deepEqual(t.reviewerDecisions.map((x:any)=>x.verdict),['request_changes','approve']);assert.equal((r.report.budgets as any).taskSessions.spent,4);
  assert.equal(verifyReviewedTask(w.state.tasksRoot,t.taskId).valid,true);
}));

test('N5.C repair triggered by failed Host verification is reported separately from Reviewer veto',()=>within(async w=>{
  w.ceo.push(plan(proposal({limits:{maxRepairs:1,maxReviews:2},persistentWorker:true})),complete);w.workers.push(()=>{},fix);
  await driveGrant(w.state,w.grantId,w.runtime());const r=w.verify();good(r);
  assert.equal(stateRow(r)[0].repairs.rounds[0].trigger,'repair-after-verification');
}));

test('N5.C follow-up lineage can resolve a verified rejected task without refunding its sessions',()=>within(async w=>{
  w.ceo.push(plan(proposal()),follow('a','retry'),complete);w.workers.push(fix,fix);w.reviewers.push(veto,approve);
  await driveGrant(w.state,w.grantId,w.runtime());const r=w.verify();good(r);assert.equal(r.report.completion.successful,true);
  assert.deepEqual(stateRow(r).map(t=>t.followUpOf),[null,'a']);assert.equal((r.report.budgets as any).taskSessions.spent,4);
  assert.equal((r.report.budgets as any).followUps[0].used,1);
}));

test('N5.C dependency composition verifies both deliveries and their closure order',()=>within(async w=>{await pair(w);good(w.verify());}));

test('N5.C restricted finisher freezes only accepted-decision tasks and waits for the CEO',()=>within(async w=>{
  w.ceo.push(plan(proposal(),proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}})));
  w.workers.push(fix,ws=>fs.appendFileSync(path.join(ws,'src/padding.mjs'),'\n'));
  await driveGrant(w.state,w.grantId,w.runtime(),{maxSteps:1});
  await driveGrant(w.state,w.grantId,w.runtime(false));const r=w.verify();good(r);
  assert.equal(r.report.state.recorded,'waiting_ceo');assert.deepEqual(r.report.completion,{recorded:false,verified:false,successful:false});
  const fin=r.report.finisher as any[];assert.equal(fin.length,1);assert.deepEqual(fin[0].manifest.map((x:any)=>x.key),['a','b']);
  assert.equal(fin[0].newWork,false);assert.equal(fin[0].manifestSha256,sha(JSON.stringify(fin[0].manifest)));
  w.ceo.push(complete);await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());assert.equal(w.verify().report.completion.successful,true);
}));

test('N5.C pending task and quota wait preserve full commitments; verifier never queries quota',()=>within(async w=>{
  w.ceo.push(plan(proposal()));await driveGrant(w.state,w.grantId,w.runtime(),{maxSteps:1});w.setQuota(99);
  await driveGrant(w.state,w.grantId,w.runtime());const before=w.requests.length,r=w.verify();good(r);
  assert.equal(r.report.state.recorded,'waiting_quota');assert.equal((r.report.budgets as any).taskSessions.committed,2);
  assert.equal((r.report.quota as any).currentEligibility,'not-queried');assert.equal(w.requests.length,before);assert.equal(stateRow(r)[0].state,'queued');
}));

for(const from of ['blocked','waiting_quota','waiting_ceo','waiting_user_authority'] as const)test('N5.C valid user resumption from '+from,()=>within(w=>{
  w.state.setState(w.grantId,from,from==='waiting_quota'?'WAITING_QUOTA':'CEO_UNAVAILABLE');
  w.state.resume(w.grantId,{actor:'user',reference:'resume-once',note:'SENSITIVE_USER_NOTE'});const r=w.verify();good(r);
  assert.equal(r.report.resumptions.length,1);assert.equal(JSON.stringify(r).includes('SENSITIVE_USER_NOTE'),false);
}));

test('N5.C rejected CEO decisions and unknown sessions are accounted for without model claims',()=>within(w=>{
  w.decide('{bad json');w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low');recoverNativeGrant(w.state,w.grantId);
  const r=w.verify();good(r);assert.equal((r.report.budgets as any).ceoSessions.used,2);assert.equal((r.report.ceoSessions[1] as any).state,'unknown');
  assert.equal((r.report.decisions[0] as any).accepted,false);
}));

test('N5.C missing ledger and forged grant ids fail closed without creating directories',()=>within(w=>{
  const absent=path.join(w.root,'absent');problem(verifyNativeGrant(absent,w.grantId),'GRANT_LEDGER_UNAVAILABLE');assert(!fs.existsSync(absent));
  problem(verifyNativeGrant(w.state.root,'../secrets'),'GRANT_LEDGER_UNAVAILABLE');assert(!JSON.stringify(verifyNativeGrant(absent,'password=synthetic-secret')).includes('synthetic-secret'));
  w.verify();problem(verifyNativeGrant(w.state.root,randomUUID()),'GRANT_AUTHORIZATION_INVALID');
}));

for(const [label,sql,code] of [
  ['grant approval',"UPDATE native_grants SET approval_json='{}'",'GRANT_AUTHORIZATION_INVALID'],
  ['admission request hash',"UPDATE native_admissions SET request_hash='forged'",'GRANT_AUTHORIZATION_INVALID'],
  ['task payload',"UPDATE native_tasks SET payload_json=replace(payload_json,'Fix duration.','Forged intent.')",'TASK_BINDING_INVALID'],
  ['task binding',"UPDATE native_tasks SET binding='forged'",'TASK_BINDING_INVALID'],
  ['task anchor',"UPDATE native_tasks SET anchor='forged'",'TASK_BINDING_INVALID'],
  ['accepted decision hash',"UPDATE native_decisions SET hash='forged' WHERE kind='plan'",'GRANT_DECISION_INVALID'],
  ['accepted decision session reference',"UPDATE native_decisions SET session_key='forged' WHERE kind='plan'",'GRANT_DECISION_INVALID'],
  ['task decision reference',"UPDATE native_tasks SET decision_id='forged'",'TASK_BINDING_INVALID'],
  ['task missing state',"DELETE FROM native_task_state",'TASK_BINDING_INVALID'],
  ['task wrong result digest',"UPDATE native_task_state SET result_sha256='forged'",'TASK_RESULT_INCONSISTENT'],
  ['task accounting overflow',"UPDATE native_task_state SET sessions_spent=999",'GRANT_BUDGET_EXCEEDED'],
  ['task false rejected status',"UPDATE native_task_state SET state='rejected'",'TASK_RESULT_INCONSISTENT'],
  ['completed grant reopened',"UPDATE native_grant_state SET state='active'",'GRANT_STATE_INVALID'],
] as const)test('N5.C ledger tamper: '+label,()=>within(async w=>{
  await success(w);const triggers=w.state.store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[];
  for(const t of triggers)w.state.store.db.exec('DROP TRIGGER "'+t.name+'"');w.state.store.db.exec('PRAGMA foreign_keys=OFF');
  w.state.store.db.exec(sql);problem(w.verify(),code);
}));

test('N5.C audit row tampering is a grant integrity failure even if all task evidence verifies',()=>within(async w=>{
  await success(w);w.state.store.db.prepare("UPDATE actions SET detail_json='{}' WHERE kind='native.grant_accepted'").run();
  problem(w.verify(),'GRANT_AUDIT_INVALID');
}));

test('N5.C missing terminal task root is never a successful completion',()=>within(async w=>{
  const t=await success(w);removeTree(taskRoot(w,t.taskId));problem(w.verify(),'TASK_EVIDENCE_MISSING');
}));

for(const [label,file,code] of [
  ['delivery file','delivery/files/src/duration.mjs','TASK_DELIVERY_INVALID'],
  ['delivery change manifest','delivery/changes.json','TASK_DELIVERY_INVALID'],
  ['Reviewer file','review-1.json','TASK_REVIEW_INVALID'],
  ['result bytes','result.json','TASK_EVIDENCE_INVALID'],
] as const)test('N5.C evidence tamper: '+label,()=>within(async w=>{
  const t=await success(w);fs.appendFileSync(path.join(taskRoot(w,t.taskId),file),' ');problem(w.verify(),code);
}));

test('N5.C forged start binding is refused even when the task audit chain is internally valid',()=>within(async w=>{
  const t=await success(w),db=taskDb(w,t.taskId);try{editAudit(db,r=>r.kind==='native.task',d=>{d.binding.bindingSha256=ZERO;});}finally{db.close();}
  assert.equal(verifyReviewedTask(w.state.tasksRoot,t.taskId).valid,true,'task-local validity alone is insufficient');problem(w.verify(),'TASK_START_BINDING_INVALID');
}));

for(const label of ['digest','foreign task','missing base','duplicate base','out-of-order'] as const)test('N5.C composed base tamper: '+label,()=>within(async w=>{
  await pair(w);
  editAudit(w.state.store.db,r=>r.kind==='native.task_composed',d=>{
    if(label==='digest')d.base[0].changesSha256=ZERO;
    if(label==='foreign task')d.base[0].taskId=randomUUID();
    if(label==='missing base')d.base=[];
    if(label==='duplicate base')d.base.push(d.base[0]);
    if(label==='out-of-order')d.base=[{taskKey:'b',taskId:w.state.tasks(w.grantId)[1].taskId,changesSha256:A},...d.base];
  });
  assert(w.state.store.verifyAudit().valid);problem(w.verify(),'TASK_COMPOSITION_INVALID');
}));

test('N5.C duplicate claim inserted in a disposable copy is detected independently of the audit chain',()=>within(async w=>{
  const t=await success(w),source=w.state.root;w.close();const copy=path.join(w.root,'copy');fs.cpSync(source,copy,{recursive:true});
  const s=new Store(copy);try{
    for(const r of s.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[])s.db.exec('DROP TRIGGER "'+r.name+'"');
    s.audit(t.taskId,'native.grant_task_claimed',{grantId:w.grantId,taskKey:t.key,binding:t.binding,sessionCap:t.task.sessionCap,preflight:A});
    assert(s.verifyAudit().valid);
  }finally{s.close();}
  problem(verifyNativeGrant(copy,w.grantId),'TASK_CLAIM_DUPLICATE');
}));

test('N5.C missing Host outcome cannot be replaced by the accepted CEO complete claim',()=>within(async w=>{
  await success(w);w.state.store.db.prepare("DELETE FROM actions WHERE kind='native.grant_outcome'").run();assert(w.state.store.verifyAudit().valid);
  problem(w.verify(),'GRANT_OUTCOME_MISSING');
}));

for(const label of ['digest','accepted list','completion state'] as const)test('N5.C inconsistent Host outcome: '+label,()=>within(async w=>{
  await success(w);editAudit(w.state.store.db,r=>r.kind==='native.grant_outcome',d=>{
    if(label==='digest')d.reportSha256=ZERO;if(label==='accepted list')d.accepted=[];if(label==='completion state')d.state.state='active';
  });problem(w.verify(),label==='completion state'?'GRANT_STATE_INVALID':'GRANT_OUTCOME_INVALID');
}));

for(const label of ['duplicate reference','forbidden state','missing row'] as const)test('N5.C resumption tamper: '+label,()=>within(w=>{
  w.state.setState(w.grantId,'waiting_ceo','CEO_UNAVAILABLE');w.state.resume(w.grantId,{actor:'user',reference:'resume'});
  if(label==='duplicate reference')w.state.store.audit(null,'native.grant_resumed',{grantId:w.grantId,reference:'resume',from:'waiting_ceo',fromCode:'CEO_UNAVAILABLE',noteSha256:null});
  if(label==='forbidden state')editAudit(w.state.store.db,r=>r.kind==='native.grant_resumed',d=>{d.from='active';});
  if(label==='missing row'){w.state.store.db.exec('DROP TRIGGER native_resumptions_no_delete');w.state.store.db.exec('DELETE FROM native_resumptions');}
  problem(w.verify(),'GRANT_RESUMPTION_INVALID');
}));

for(const label of ['unknown inherited task','new work flag','duplicate inherited task'] as const)test('N5.C finisher handoff tamper: '+label,()=>within(async w=>{
  w.decide(plan(proposal()));w.workers.push(fix);await driveGrant(w.state,w.grantId,w.runtime(false));good(w.verify());
  editAudit(w.state.store.db,r=>r.kind==='native.finisher_active',d=>{
    if(label==='unknown inherited task')d.inherited=[randomUUID()];if(label==='new work flag')d.newWork=true;if(label==='duplicate inherited task')d.inherited.push(d.inherited[0]);
  });problem(w.verify(),'GRANT_FINISHER_INVALID');
}));

test('N5.C no model summaries, finding text, credentials, commands, notes or process output enter the consolidated report',()=>within(async w=>{
  w.ceo.push(plan(proposal()),follow('a','retry'),complete);w.workers.push(fix,fix);w.reviewers.push(veto,approve);await driveGrant(w.state,w.grantId,w.runtime());
  const text=JSON.stringify(w.verify());
  for(const hidden of ['MODEL_TEXT_NOT_HOST_EVIDENCE','SENSITIVE_PROCESS_OUTPUT','RAW_REVIEWER_TEXT','UNTRUSTED_CEO_SUMMARY',w.source,'{node}'])assert(!text.includes(hidden),hidden);
  w.state.store.audit(null,'unrelated',{grantId:w.grantId,password:'synthetic',stdout:'SENSITIVE_PROCESS_OUTPUT'});
  assert(!JSON.stringify(w.verify()).includes('SENSITIVE_PROCESS_OUTPUT'));
}));

function tree(root:string):unknown {
  return fs.readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(e=>{
    const p=path.join(root,e.name),s=fs.lstatSync(p);return [e.name,s.mtimeMs,s.mode,e.isDirectory()?tree(p):sha(fs.readFileSync(p))];
  });
}
test('N5.C verification leaves every closed evidence file, timestamp, schema and directory unchanged',()=>within(async w=>{
  await success(w);const root=w.state.root;w.close();const before=tree(root);good(verifyNativeGrant(root,w.grantId));good(verifyNativeGrant(root,w.grantId));
  assert.deepEqual(tree(root),before);
}));

test('N5.C read-only SQLite connections never run constructors, migrations, audit appends or recovery',()=>within(async w=>{
  await success(w);const original=Store.prototype.audit,repair=NativeGrantState.prototype.resume;
  Store.prototype.audit=()=>{throw new Error('writes forbidden');};NativeGrantState.prototype.resume=()=>{throw new Error('writes forbidden');};
  try{good(w.verify());}finally{Store.prototype.audit=original;NativeGrantState.prototype.resume=repair;}
}));

// CLI test for deleted legacy scripts/n5-grant-verify.ts removed in OSS edition; verifyNativeGrant is covered directly above.

test('N5.C nonempty WAL is explicitly unsupported and neither checkpointed nor ignored',()=>within(w=>{
  const root=w.state.root,before=tree(root),r=verifyNativeGrant(root,w.grantId);
  problem(r,'GRANT_LEDGER_UNCHECKPOINTED');assert.deepEqual(tree(root),before);
  good(w.verify());
}));

test('N5.C task WAL cannot be ignored in favour of older accepted evidence',()=>within(async w=>{
  const t=await success(w),db=taskDb(w,t.taskId);
  try{db.prepare("UPDATE actions SET detail_json='{}' WHERE kind='native.verification'").run();const before=tree(taskRoot(w,t.taskId));
    problem(w.verify(),'TASK_EVIDENCE_INVALID');assert.deepEqual(tree(taskRoot(w,t.taskId)),before);
  }finally{db.close();}
}));

test('N5.C repeated completed loop outcomes verify at their own pre-outcome audit counts',()=>within(async w=>{
  await success(w);await driveGrant(w.state,w.grantId,w.runtime());await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());
}));

test('N5.C three-task dependency closure rejects a reversed pair of genuine accepted deliveries',()=>within(async w=>{
  w.ceo.push(plan(proposal(),proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}}),
    proposal({key:'c',dependsOn:['b'],scope:{paths:['test/result.txt'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}})),complete);
  w.workers.push(fix,ws=>fs.appendFileSync(path.join(ws,'src/padding.mjs'),'\n'),ws=>fs.writeFileSync(path.join(ws,'test/result.txt'),'checked'));
  await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());
  const c=w.state.tasks(w.grantId).find(t=>t.key==='c')!;
  editAudit(w.state.store.db,r=>r.kind==='native.task_composed'&&r.task_id===c.taskId,d=>{assert.equal(d.base.length,2);d.base.reverse();});
  problem(w.verify(),'TASK_COMPOSITION_INVALID');
}));

test('N5.C a dependency may be satisfied by an accepted follow-up in the same grant',()=>within(async w=>{
  w.ceo.push(plan(proposal(),proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}})),follow('a','retry'),complete);
  w.workers.push(fix,fix,ws=>fs.appendFileSync(path.join(ws,'src/padding.mjs'),'\n'));w.reviewers.push(veto,approve,approve);
  await driveGrant(w.state,w.grantId,w.runtime());const r=w.verify();good(r);assert.equal(r.report.completion.successful,true);
}));

test('N5.C forged decision reference to a real session of another grant is not authorization',()=>within(w=>{
  w.decide(plan(proposal()));const other=w.state.submit(w.grant,{actor:'user',reference:'second-grant'});
  const session=w.state.reserveCeoSession(other,'gpt-6.1-sol','low');w.state.store.db.exec('DROP TRIGGER native_decisions_no_update');
  w.state.store.db.prepare('UPDATE native_decisions SET session_key=? WHERE grant_id=?').run(session,w.grantId);
  problem(w.verify(),'GRANT_DECISION_INVALID');
}));

test('N5.C a missing task row is detected from its accepted Host decision',()=>within(w=>{
  const t=w.decide(plan(proposal())).taskIds[0];
  w.state.store.db.exec('DROP TRIGGER native_tasks_no_delete; PRAGMA foreign_keys=OFF');
  w.state.store.db.prepare('DELETE FROM native_tasks WHERE task_id=?').run(t);problem(w.verify(),'TASK_BINDING_INVALID');
}));

test('N5.C CEO sessions beyond the grant are counted even if none has produced a decision',()=>within(w=>{
  for(let i=0;i<=w.grant.limits.maxCeoSessions;i++){
    const key=randomUUID();w.state.store.db.prepare("INSERT INTO native_ceo_sessions VALUES(?,?,?,?,'reserved',NULL)").run(key,w.grantId,'gpt-6.1-sol','low');
    w.state.store.audit(null,'native.ceo_session_reserved',{grantId:w.grantId,sessionKey:key,slot:i+1,maxCeoSessions:w.grant.limits.maxCeoSessions,nonrefundable:true});
  }
  problem(w.verify(),'GRANT_BUDGET_EXCEEDED');
}));

test('N5.C task count, committed sessions and follow-up lineage each retain their grant limits',()=>within(w=>{
  const id=w.decide(plan(proposal())).taskIds[0],row=w.state.store.db.prepare('SELECT * FROM native_tasks WHERE task_id=?').get(id) as any;
  for(let i=1;i<7;i++){
    const t={...JSON.parse(row.payload_json),key:'forged-'+i,followUpOf:'a'},taskId=randomUUID(),data=JSON.stringify(t);
    w.state.store.db.prepare('INSERT INTO native_tasks VALUES(?,?,?,?,?,?,?,?)').run(taskId,w.grantId,t.key,row.decision_id,data,sha(data),row.anchor,row.binding);
    w.state.store.db.prepare("INSERT INTO native_task_state VALUES(?,'queued',NULL,NULL,NULL,NULL)").run(taskId);
  }
  const r=w.verify();problem(r,'GRANT_BUDGET_EXCEEDED');assert.equal(r.checks.budgets,false);
  assert.equal((r.report.budgets as any).tasks.used,7);assert.equal((r.report.budgets as any).taskSessions.committed,14);
}));

for(const label of ['duplicate task creation','duplicate decision','duplicate terminal transition'] as const)test('N5.C duplicate record: '+label,()=>within(async w=>{
  const t=await success(w),kind=label==='duplicate task creation'?'native.task_created':label==='duplicate decision'?'native.decision_accepted':'native.grant_task_finished';
  const row=w.state.store.db.prepare('SELECT task_id,detail_json FROM actions WHERE kind=? ORDER BY seq LIMIT 1').get(kind) as any;
  w.state.store.audit(row.task_id,kind,JSON.parse(row.detail_json));
  problem(w.verify(),label==='duplicate task creation'?'TASK_BINDING_INVALID':label==='duplicate decision'?'GRANT_DECISION_INVALID':'TASK_STATE_INVALID');
  assert.equal(t.state,'accepted');
}));

test('N5.C missing mandatory Host verification audit cannot be supplied by a model approval',()=>within(async w=>{
  const t=await success(w),db=taskDb(w,t.taskId);
  try{db.exec("DELETE FROM actions WHERE kind='native.verification'");editAudit(db,()=>false,()=>{});}finally{db.close();}
  problem(w.verify(),'TASK_EVIDENCE_INVALID');assert.equal(w.verify().report.completion.verified,false);
}));

test('N5.C repair and command accounting are cross-checked against task audit facts',()=>within(async w=>{
  const t=await success(w),db=taskDb(w,t.taskId);
  try{editAudit(db,r=>r.kind==='native.verification',d=>{d.commands[0].passed=false;});}finally{db.close();}
  problem(w.verify(),'TASK_EVIDENCE_INVALID');
}));

test('N5.C malformed result fails closed without returning injected sensitive fields',()=>within(async w=>{
  const t=await success(w),file=path.join(taskRoot(w,t.taskId),'result.json');
  fs.writeFileSync(file,JSON.stringify({rounds:'SENSITIVE_PROCESS_OUTPUT',password:'sk-proj-synthetic0123456789'}));
  const r=w.verify();problem(r,'TASK_EVIDENCE_INVALID');assert(!JSON.stringify(r).includes('SENSITIVE_PROCESS_OUTPUT'));assert(!JSON.stringify(r).includes('synthetic0123456789'));
}));

test('N5.C interrupted task recovery remains interrupted; sessions are counted and no task is restarted',()=>within(w=>{
  const taskId=w.decide(plan(proposal())).taskIds[0],t=w.state.tasks(w.grantId)[0],task=t.task;
  w.state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=?").run(taskId);
  const preflight={requirement:'native-production-task',passed:true,checks:[{id:'synthetic-fixture',passed:true}],failures:[]},preflightHash=sha(JSON.stringify(preflight));
  w.state.store.audit(taskId,'preflight.decision',{...preflight,decisionSha256:preflightHash});
  w.state.store.audit(taskId,'native.grant_task_claimed',{grantId:w.grantId,taskKey:t.key,binding:t.binding,sessionCap:task.sessionCap,preflight:preflightHash});
  const s=new Store(taskRoot(w,taskId));
  try{
    s.audit(null,'native.task',{taskId,kind:'reviewed',mode:'rehearsal',model:task.worker.model,effort:task.worker.effort,review:task.review,limits:task.limits,
      sessionCap:task.sessionCap,transientErrorLimit:null,objectiveSha256:sha(task.objective),commands:task.verification,
      scopeSha256:sha(JSON.stringify({paths:task.scope.paths,deletePaths:task.scope.deletePaths,protectedPaths:w.grant.scope.protectedPaths,maxFiles:task.scope.maxFiles,maxTotalBytes:task.scope.maxTotalBytes})),
      binding:{grantId:w.grantId,taskKey:t.key,bindingSha256:t.binding}});
    s.createTask(taskId,'synthetic interrupted task','demo',taskRoot(w,taskId));
    s.startAttempt(taskId,'worker','native-exec',0,0,'codex',task.worker.model,emptyUsage());
    s.audit(taskId,'native.session_reserved',{role:'worker',round:0,sessionsSpent:1,sessionCap:task.sessionCap,nonrefundable:true,resumed:false});
  }finally{s.close();}
  recoverNativeGrant(w.state,w.grantId);assert.equal(verifyReviewedTask(w.state.tasksRoot,taskId).valid,true);
  const r=w.verify();good(r);assert.equal(stateRow(r)[0].state,'interrupted');assert.equal((r.report.budgets as any).taskSessions.spent,1);
  assert.equal(w.requests.length,0);assert.equal(r.report.completion.successful,false);
}));

test('N5.C creation order stays authoritative when a valid CEO plan lists dependents first',()=>within(async w=>{
  const a=proposal(),b=proposal({key:'b',dependsOn:['a'],scope:{paths:['src/padding.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}}),
    c=proposal({key:'c',dependsOn:['b'],scope:{paths:['test/result.txt'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}});
  w.ceo.push(plan(c,b,a),complete);w.workers.push(fix,ws=>fs.appendFileSync(path.join(ws,'src/padding.mjs'),'\n'),ws=>fs.writeFileSync(path.join(ws,'test/result.txt'),'checked'));
  await driveGrant(w.state,w.grantId,w.runtime());good(w.verify());
}));

test('N5.C forged preflight reference is not proof of authorized execution',()=>within(async w=>{
  await success(w);editAudit(w.state.store.db,r=>r.kind==='native.grant_task_claimed',d=>{d.preflight=ZERO;});problem(w.verify(),'TASK_CLAIM_INVALID');
}));

test('N5.C concurrent writer activity invalidates the immutable snapshot without repairing it',()=>within(async w=>{
  await success(w);const original=Store.prototype.verifyAudit;let changed=false;
  Store.prototype.verifyAudit=function(){if(!changed){changed=true;w.state.store.audit(null,'synthetic.concurrent_change',{count:1});}return original.call(this);};
  try{problem(w.verify(),'GRANT_EVIDENCE_CHANGED');}finally{Store.prototype.verifyAudit=original;}
}));

// Opus review of SOL-N5.C. An accepted decision is replayed through the Host's own pure validator at its audit position:
// a recorded "accepted" flag and recomputed hashes are not grant authorization.
function forgeAcceptedTask(w:World,change:(p:any)=>void){
  const db=w.state.store.db;for(const t of ['native_decisions_no_update','native_tasks_no_update'])db.exec('DROP TRIGGER '+t);
  const d=db.prepare("SELECT * FROM native_decisions WHERE kind='plan'").get() as any,decision=JSON.parse(d.payload_json);change(decision.tasks[0]);
  const payload=JSON.stringify(decision);db.prepare('UPDATE native_decisions SET payload_json=?,hash=? WHERE id=?').run(payload,sha(payload),d.id);
  const row=db.prepare('SELECT * FROM native_tasks WHERE decision_id=?').get(d.id) as any,task=JSON.parse(row.payload_json);change(task);
  task.sessionCap=1+task.limits.maxRepairs+task.limits.maxReviews;
  const data=JSON.stringify(task),binding=bindingHash(w.state.grant(w.grantId).hash,sha(payload),sha(data),row.anchor);
  db.prepare('UPDATE native_tasks SET payload_json=?,hash=?,binding=? WHERE task_id=?').run(data,sha(data),binding,row.task_id);
  editAudit(db,r=>r.kind==='native.task_created'&&r.task_id===row.task_id,x=>{x.taskSha256=sha(data);x.binding=binding;x.sessionCap=task.sessionCap;});
  assert(w.state.store.verifyAudit().valid);w.state.verifyBinding(w.grantId,row.task_id);
}
for(const [label,change] of [
  ['scope outside the grant',(p:any)=>{p.scope.paths=['docs/notes.md'];}],
  ['protected path',(p:any)=>{p.scope.paths=['src/secret/key.mjs'];}],
  ['ungranted Worker effort',(p:any)=>{p.worker.effort='high';}],
  ['required review removed',(p:any)=>{p.review=null;p.limits.maxReviews=0;}],
  ['repairs beyond the grant',(p:any)=>{p.limits={maxRepairs:2,maxReviews:1};p.persistentWorker=true;}],
  ['unregistered verification command',(p:any)=>{p.verification=['unit-tests','forged-command'];}],
] as const)test('N5.C review: consistently rehashed accepted decision outside the grant is unauthorized ('+label+')',()=>within(w=>{
  w.decide(plan(proposal()));good(w.verify());forgeAcceptedTask(w,change);problem(w.verify(),'GRANT_DECISION_UNAUTHORIZED');
}));

test('N5.C review: a complete decision replayed while bound work was still open is unauthorized',()=>within(w=>{
  w.decide(plan(proposal()));const db=w.state.store.db;
  // Forge a fully rehashed history in which the CEO "completed" the grant with a task still queued.
  const session=w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low');
  for(const t of ['native_decisions_no_update'])db.exec('DROP TRIGGER '+t);
  db.prepare("UPDATE native_ceo_sessions SET state='completed',raw_sha256=? WHERE session_key=?").run(sha(complete),session);
  const decisionId=randomUUID(),payload=JSON.stringify(JSON.parse(complete));
  db.prepare('INSERT INTO native_decisions VALUES(?,?,?,?,?,?,?,?)').run(decisionId,w.grantId,session,'complete',1,payload,sha(payload),JSON.stringify({violations:[],parseCode:null}));
  w.state.store.audit(null,'native.decision_accepted',{grantId:w.grantId,decisionId,sessionKey:session,kind:'complete',rawSha256:sha(complete),parseCode:null,violations:[]});
  const verified=w.verify();assert.equal(verified.problems.some(p=>p.code==='GRANT_DECISION_UNAUTHORIZED'),true,JSON.stringify(verified.problems));
}));

test('N5.C review: a hot rollback journal beside a closed ledger is refused, never ignored',()=>within(async w=>{
  await success(w);const root=w.state.root;w.close();const journal=path.join(root,'.state/orchestrator.sqlite-journal');
  fs.writeFileSync(journal,'synthetic hot journal');const before=tree(root);
  problem(verifyNativeGrant(root,w.grantId),'GRANT_LEDGER_UNCHECKPOINTED');assert.deepEqual(tree(root),before);
  fs.rmSync(journal);good(verifyNativeGrant(root,w.grantId));
}));

test('N5.C review: a hot rollback journal beside a task ledger invalidates that task evidence',()=>within(async w=>{
  const t=await success(w);const root=w.state.root;w.close();fs.writeFileSync(path.join(taskRoot(w,t.taskId),'.state/orchestrator.sqlite-journal'),'synthetic hot journal');
  problem(verifyNativeGrant(root,w.grantId),'TASK_EVIDENCE_INVALID');
}));

test('N5.C review: truncated and non-SQLite ledgers fail closed and stay byte-identical',()=>within(async w=>{
  await success(w);const root=w.state.root;w.close();const file=path.join(root,'.state/orchestrator.sqlite'),original=fs.readFileSync(file);
  for(const bytes of [original.subarray(0,100),Buffer.from('not a database'),Buffer.alloc(0)]){
    fs.writeFileSync(file,bytes);const before=tree(root),r=verifyNativeGrant(root,w.grantId);
    assert.equal(r.valid,false);assert.equal(r.report.completion.successful,false);assert.equal(r.report.integrityVerified,false);assert.deepEqual(tree(root),before);
  }
  fs.writeFileSync(file,original);good(verifyNativeGrant(root,w.grantId));
}));

test('N5.C review: verification of a closed ledger creates no SQLite sidecar files anywhere in the grant tree',()=>within(async w=>{
  await pair(w);const root=w.state.root;w.close();
  const sidecars=(dir:string):string[]=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?sidecars(path.join(dir,e.name)):/-(wal|shm|journal)$/.test(e.name)?[path.join(dir,e.name)]:[]);
  assert.deepEqual(sidecars(root),[]);good(verifyNativeGrant(root,w.grantId));assert.deepEqual(sidecars(root),[]);
}));
