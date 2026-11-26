// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {Store} from '../src/store.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {nativeExecArgs,selectedProfile} from '../src/native/codex-exec.ts';
import {removeTree} from '../src/native/manifest.ts';
import {parseReviewReport,repairPrompt,reviewPrompt} from '../src/native/review.ts';
import {buildReviewedReport,recoverReviewedTask,runReviewedTask,sessionCap,verifyReviewedTask} from '../src/native/review-pipeline.ts';
import type {ReviewedRuntime,ReviewedTaskSpec} from '../src/native/review-pipeline.ts';
import {REVIEW_PROFILE,reviewSettings,workspaceSettings} from '../src/native/sandbox-profile.ts';
import type {NativeSessionRequest,NativeSessionResult,ProcessObservation} from '../src/native/session.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test','fixtures','native-target.solution.json'),'utf8')) as {path:string;content:string};
const A='a'.repeat(64),WT='01a1da7d-1a3d-7dc3-b35e-2bfa84db4329';
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const fixIt=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const approve=JSON.stringify({verdict:'approve',summary:'Correct and minimal.',findings:[{severity:'note',path:'src/duration.mjs',line:3,title:'Fine',detail:''}]});
const veto=JSON.stringify({verdict:'request_changes',summary:'Edge case missing.',findings:[{severity:'major',path:'src/duration.mjs',line:5,title:'Negative input is not handled',detail:'Throw a RangeError for negative values.'}]});
/** One scripted step per session, in the order the Host starts sessions. */
interface Step {act?:(ws:string)=>void;message?:string;ending?:'complete'|'no-end'|'failed';exit?:number|null;failure?:string|null;closed?:boolean;thread?:string;processes?:ProcessObservation[];abort?:AbortController;}
const fakeSessions=(steps:Step[],calls:NativeSessionRequest[])=>async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{
  calls.push(request);const step=steps[calls.length-1]??{};const ws=request.sandbox.workspace;
  const collector=new NativeEventCollector(ws,{transientErrorLimit:request.transientErrorLimit,rawFinalMessageBytes:request.rawFinalMessageBytes});
  const thread=step.thread??(request.resumeThreadId??(request.profile==='review'?randomUUID():WT));
  step.act?.(ws);step.abort?.abort();
  const lines=[{type:'thread.started',thread_id:thread},{type:'turn.started'},{type:'item.completed',item:{id:'m1',type:'agent_message',text:step.message??'Done.'}},
    ...(step.ending==='no-end'?[]:step.ending==='failed'?[{type:'turn.failed',error:{message:'x'}}]:[{type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:0,output_tokens:10,reasoning_output_tokens:0}}])];
  for(const l of lines)collector.line(JSON.stringify(l));request.onThread?.(thread);
  return {evidence:collector.finish(step.exit===undefined?0:step.exit,step.failure??null),durationMs:3,closed:step.closed??true,processes:step.processes??null,
    ...(request.rawFinalMessageBytes?{rawFinalMessage:collector.rawFinalMessage}:{})};
};
const quota=(used:number):QuotaSnapshot[]=>[{provider:'codex',capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok',source:'test',
  windows:[{id:'primary',usedPercent:used,resetsAt:new Date(Date.now()+3600000).toISOString(),windowMinutes:300,informational:false}]}];
function world(){
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const root=fs.mkdtempSync(path.join(PROJECT,'.state','tests','native-review-')),project=path.join(root,'project'),source=path.join(root,'source');
  fs.mkdirSync(project);fs.cpSync(FIXTURE,source,{recursive:true});
  const executable=path.join(root,'fake-codex.exe');fs.writeFileSync(executable,'not a real binary');
  const calls:NativeSessionRequest[]=[];
  const spec=(over:Partial<ReviewedTaskSpec>={}):ReviewedTaskSpec=>({taskId:randomUUID(),objective:'Make the failing test pass.',source,scope:{paths:['src/**'],deletePaths:[],maxFiles:10,maxTotalBytes:100000},
    commands:[{id:'unit-tests',argv:['{node}','--test'],expectExit:0,timeoutMs:60000}],model:'gpt-6.1-sol',effort:'low',timeoutMs:60000,
    review:{model:'gpt-6.1-sol',effort:'low',timeoutMs:60000},limits:{maxRepairs:1,maxReviews:2},...over});
  const runtime=(steps:Step[],over:Partial<ReviewedRuntime>={}):ReviewedRuntime=>({project,stateRoot:path.join(root,'tasks'),config:structuredClone(defaults),executable,tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[[],[],[],[]],reviewer:[[],[],[],[]]},session:fakeSessions(steps,calls),observe:async e=>({executable:e,version:'9.9.9',sha256:A}),now:()=>new Date('2026-12-01T00:00:00.000Z'),
    verifyRun:async command=>{const r=spawnSync(command.argv[0],command.argv.slice(1),{cwd:calls.at(-1)!.sandbox.workspace,env:{SystemRoot:process.env.SystemRoot},encoding:'utf8'});return {exitCode:r.status,failure:null,durationMs:1};},...over});
  return {root,project,source,calls,spec,runtime,tasks:path.join(root,'tasks'),clean:()=>removeTree(root)};
}
const within=async(body:(w:ReturnType<typeof world>)=>Promise<void>)=>{const w=world();try{await body(w);}finally{w.clean();}};
const roles=(calls:NativeSessionRequest[])=>calls.map(c=>(c.profile==='review'?'R':'W')+(c.resumeThreadId?'+':''));

test('approval on the first round: Host verification first, then a fresh read-only Reviewer on the identical state, then delivery',()=>within(async w=>{
  const spec=w.spec(),report=await runReviewedTask(spec,w.runtime([{act:fixIt},{message:approve}]));
  assert.deepEqual({status:report.status,reasons:report.reasons,sessions:report.sessionsSpent,repairs:report.repairsUsed,reviews:report.reviewsUsed,live:report.liveAccepted},
    {status:'accepted',reasons:[],sessions:2,repairs:0,reviews:1,live:false});
  assert.deepEqual(roles(w.calls),['W','R']);
  const [worker,reviewer]=w.calls;
  assert.equal(worker.ephemeral,false,'a Worker that may be repaired keeps its session');assert.equal(reviewer.ephemeral,true);assert.equal(reviewer.resumeThreadId,undefined);
  assert.notEqual(reviewer.sandbox.scratch,worker.sandbox.scratch,'own scratch');assert.equal(reviewer.sandbox.workspace,worker.sandbox.workspace);
  assert.notEqual((reviewer.mode as any).cliHome,(worker.mode as any).cliHome,'own CLI home');
  assert(!reviewer.prompt.includes('Done.'),'nothing the Worker said reaches the Reviewer');assert(reviewer.prompt.includes('- modify '+SOLUTION.path));assert(reviewer.prompt.includes('unit-tests'));
  assert.equal(reviewer.rawFinalMessageBytes,64*1024);assert(reviewer.outputSchemaFile&&path.isAbsolute(reviewer.outputSchemaFile));
  const round=report.rounds[0];
  assert.equal(round.review!.stateSha256,round.verification!.stateSha256);assert.equal(report.acceptedStateSha256,round.verification!.stateSha256);assert.equal(round.review!.workspaceUnchanged,true);
  assert.deepEqual(round.review!.findings,{blocker:0,major:0,minor:0,note:1});
  const check=verifyReviewedTask(w.tasks,spec.taskId);assert.equal(check.valid,true,JSON.stringify(check.checks));
  const taskRoot=path.join(w.tasks,spec.taskId);
  assert.equal(fs.readFileSync(path.join(taskRoot,'delivery','files',...SOLUTION.path.split('/')),'utf8'),SOLUTION.content);assert(!fs.existsSync(path.join(taskRoot,'run')));
  const store=new Store(taskRoot);
  try{const text=JSON.stringify(store.db.prepare('SELECT detail_json FROM actions').all());assert(!text.includes('Correct and minimal')&&!text.includes('Make the failing test pass'),'no model or task text in the ledger');}finally{store.close();}
  assert(!JSON.stringify(report).includes('Correct and minimal'),'the report holds counts and hashes, not review text');
}));

test('a veto is repaired by resuming the same Worker session, then the repaired state is verified and reviewed again',()=>within(async w=>{
  const spec=w.spec(),report=await runReviewedTask(spec,w.runtime([{act:ws=>fs.writeFileSync(path.join(ws,'src','duration.mjs'),SOLUTION.content.replace('%','%'))},{message:veto},
    {act:ws=>{fixIt(ws);fs.appendFileSync(path.join(ws,'src','duration.mjs'),'\n// handles negative input\n');}},{message:approve}]));
  assert.equal(report.status,'accepted',report.reasons.join(','));assert.deepEqual(roles(w.calls),['W','R','W+','R']);
  assert.equal(w.calls[2].resumeThreadId,WT);assert(w.calls[2].prompt.includes('Negative input is not handled')&&w.calls[2].prompt.includes('independent reviewer'));
  assert.deepEqual(report.rounds.map(r=>r.next),['repair-after-review','accept']);assert.deepEqual({repairs:report.repairsUsed,reviews:report.reviewsUsed,sessions:report.sessionsSpent},{repairs:1,reviews:2,sessions:4});
  assert.notEqual(report.rounds[0].verification!.stateSha256,report.rounds[1].verification!.stateSha256,'the second review saw the repaired state');
  assert.equal(verifyReviewedTask(w.tasks,spec.taskId).valid,true);
  const files=fs.readdirSync(path.join(w.tasks,spec.taskId)).filter(f=>f.startsWith('review-')).sort();assert.deepEqual(files,['review-1.json','review-2.json']);
}));

test('a failed Host verification is repaired with Host facts only; the Reviewer sees only a verified state',()=>within(async w=>{
  const spec=w.spec(),report=await runReviewedTask(spec,w.runtime([{act:ws=>fs.writeFileSync(path.join(ws,'src','other.mjs'),'export {};\n'),message:'All tests pass.'},{act:fixIt},{message:approve}]));
  assert.equal(report.status,'accepted',report.reasons.join(','));assert.deepEqual(roles(w.calls),['W','W+','R']);
  assert.deepEqual(report.rounds[0].verification!.reasons,['COMMAND_FAILED:unit-tests']);assert.equal(report.rounds[0].review,null);
  const repair=w.calls[1].prompt;assert(repair.includes('"unit-tests" exited with 1, expected 0'));assert(!repair.includes('All tests pass'));
  assert.equal(verifyReviewedTask(w.tasks,spec.taskId).valid,true);
}));

test('more rejected changes than a repair prompt lists: the rest are counted and grouped, and the Host enforces the complete set itself',()=>within(async w=>{
  const foreign=(ws:string)=>{fs.mkdirSync(path.join(ws,'foreign'));for(let i=0;i<101;i++)fs.writeFileSync(path.join(ws,'foreign','f-'+String(i).padStart(3,'0')+'.mjs'),'export {};\n');};
  const listed=(prompt:string)=>[...prompt.matchAll(/^- The change to (.+) is not allowed for this task/gm)].map(m=>m[1]);
  // A Worker that undoes exactly the paths listed to it, and nothing else.
  const literal=(ws:string)=>{for(const rel of listed(w.calls.at(-1)!.prompt))fs.unlinkSync(path.join(ws,...rel.split('/')));};
  const scope={paths:['src/**'],deletePaths:[],maxFiles:500,maxTotalBytes:100000};
  const spec=w.spec({scope,limits:{maxRepairs:1,maxReviews:1}});
  const report=await runReviewedTask(spec,w.runtime([{act:ws=>{fixIt(ws);foreign(ws);}},{act:literal}]));
  assert.deepEqual(roles(w.calls),['W','W+']);
  const prompt=w.calls[1].prompt;assert.equal(listed(prompt).length,100);assert(!prompt.includes('foreign/f-100.mjs'));
  assert(prompt.includes('\n- 1 more rejected changes are not listed above (101 rejected in total). Grouped by reason and directory:\n  out-of-scope: 1 in foreign/\n'));
  assert(prompt.includes('- Every rejected change must be undone, including the ones not listed; the host checks the complete set again after this round.'));
  assert.deepEqual({status:report.status,delivery:report.delivery},{status:'rejected',delivery:null});
  assert(report.reasons.includes('CHANGES_REJECTED')&&report.reasons.includes('REPAIR_LIMIT'),report.reasons.join(','));
  assert.deepEqual(report.rounds[1].verification!.rejected.map(c=>c.path),['foreign/f-100.mjs'],'the Host found the change the prompt did not list');
  assert.equal(verifyReviewedTask(w.tasks,spec.taskId).valid,true);
  w.calls.length=0;
  const again=w.spec({scope,limits:{maxRepairs:2,maxReviews:1}});
  const second=await runReviewedTask(again,w.runtime([{act:ws=>{fixIt(ws);foreign(ws);}},{act:literal},{act:literal},{message:approve}]));
  assert.equal(second.status,'accepted',second.reasons.join(','));assert.deepEqual(roles(w.calls),['W','W+','W+','R']);
  assert.deepEqual(listed(w.calls[2].prompt),['foreign/f-100.mjs']);assert(!w.calls[2].prompt.includes('more rejected changes'));
  assert.deepEqual(second.delivery&&{files:second.delivery.files},{files:1});assert.equal(verifyReviewedTask(w.tasks,again.taskId).valid,true);
}));

test('vetoes beyond the repair limit, unrepairable results and failed reviews are rejected with nothing delivered',()=>within(async w=>{
  const outside=path.join(w.root,'outside');fs.mkdirSync(outside);
  const cases:[string,Partial<ReviewedTaskSpec>,Step[],string[],string][]=[
    ['veto, repair, veto again',{},[{act:fixIt},{message:veto},{},{message:veto}],['W','R','W+','R'],'REVIEW_VETO'],
    ['no repairs allowed',{limits:{maxRepairs:0,maxReviews:1}},[{act:fixIt},{message:veto}],['W','R'],'REPAIR_LIMIT'],
    ['verification still failing after the repair',{},[{act:ws=>fs.writeFileSync(path.join(ws,'src','x.mjs'),'')},{}],['W','W+'],'COMMAND_FAILED:unit-tests'],
    ['a junction is not repaired',{},[{act:ws=>{fixIt(ws);fs.symlinkSync(outside,path.join(ws,'src','escape'),'junction');}}],['W'],'WORKSPACE_LINKS'],
    ['malformed review report',{},[{act:fixIt},{message:'LGTM, approved!'}],['W','R'],'REVIEW_REPORT_NOT_JSON'],
    ['approval that lists a blocker',{},[{act:fixIt},{message:JSON.stringify({verdict:'approve',summary:'',findings:[{severity:'blocker',path:null,line:null,title:'x',detail:''}]})}],['W','R'],'REVIEW_VERDICT_INCONSISTENT'],
    ['reviewer session failed',{},[{act:fixIt},{ending:'failed',exit:1,message:approve}],['W','R'],'REVIEW_SESSION_FAILED'],
    ['reviewer changed the workspace',{},[{act:fixIt},{act:ws=>fs.appendFileSync(path.join(ws,'src','duration.mjs'),'//'),message:approve}],['W','R'],'REVIEWER_MODIFIED_WORKSPACE'],
    ['unsandboxed tool in the reviewer',{},[{act:fixIt},{message:approve,processes:[{image:'powershell.exe',depth:1,firstSeenMs:1,queryOk:true,isAppContainer:false,isSandboxed:false,error:0,parentImage:'codex.exe'}]}],['W','R'],'UNSANDBOXED_PROCESS']];
  for(const [label,over,steps,expected,reason] of cases){
    w.calls.length=0;const spec=w.spec(over),report=await runReviewedTask(spec,w.runtime(steps));
    assert.equal(report.status,'rejected',label);assert(report.reasons.includes(reason),label+': '+report.reasons.join(','));assert.deepEqual(roles(w.calls),expected,label);
    assert.equal(report.delivery,null,label);assert.equal(report.acceptedStateSha256,null,label);assert(!fs.existsSync(path.join(w.tasks,spec.taskId,'delivery')),label);
    assert.deepEqual({removed:report.workspaceRemoved,source:report.sourceUnchanged},{removed:true,source:true},label);
    assert(report.sessionsSpent<=sessionCap(spec),label);assert.equal(verifyReviewedTask(w.tasks,spec.taskId).valid,true,label);
  }
}));

test('a review approval never replaces Host verification, and review can be switched off but not verification',()=>within(async w=>{
  const report=await runReviewedTask(w.spec({limits:{maxRepairs:0,maxReviews:1}}),w.runtime([{message:'Fixed everything.'}]));
  assert.deepEqual({status:report.status,roles:roles(w.calls)},{status:'rejected',roles:['W']},'an unverified state is never shown to a Reviewer');assert(report.reasons.includes('NO_CHANGES'));
  w.calls.length=0;const plain=w.spec({review:null,limits:{maxRepairs:1,maxReviews:0}}),r2=await runReviewedTask(plain,w.runtime([{act:fixIt}]));
  assert.deepEqual({status:r2.status,roles:roles(w.calls),review:r2.review},{status:'accepted',roles:['W'],review:null});assert.equal(verifyReviewedTask(w.tasks,plain.taskId).valid,true);
  for(const limits of [{maxRepairs:4,maxReviews:1},{maxRepairs:1,maxReviews:3},{maxRepairs:1,maxReviews:0},{maxRepairs:-1,maxReviews:1}])
    await assert.rejects(runReviewedTask(w.spec({limits}),w.runtime([])),code('NATIVE_TASK_INVALID'),JSON.stringify(limits));
  await assert.rejects(runReviewedTask(w.spec({review:null,limits:{maxRepairs:0,maxReviews:1}}),w.runtime([])),code('NATIVE_TASK_INVALID'));
}));

test('session failures, a changed resume identity and cancellation end the task without verification or further sessions',()=>within(async w=>{
  const run=async(steps:Step[],over:Partial<ReviewedRuntime>={})=>{w.calls.length=0;const spec=w.spec(),report=await runReviewedTask(spec,w.runtime(steps,over));
    const v=verifyReviewedTask(w.tasks,spec.taskId);assert.equal(v.valid,true,JSON.stringify(v.checks)+report.reasons);assert.equal(report.workspaceRemoved,true);return report;};
  const failed=await run([{ending:'failed',exit:1}]);assert.deepEqual({status:failed.status,roles:roles(w.calls),v:failed.rounds[0].verification},{status:'session-failed',roles:['W'],v:null});
  const open=await run([{act:fixIt,closed:false}]);assert.equal(open.status,'session-failed');assert(open.reasons.includes('PROCESS_NOT_CLOSED'));
  const identity=await run([{act:ws=>fs.writeFileSync(path.join(ws,'src','x.mjs'),'')},{thread:'01a1da7d-0000-7dc3-b35e-2bfa84db4329'}]);
  assert.deepEqual({status:identity.status,reasons:identity.reasons},{status:'session-failed',reasons:['RESUME_IDENTITY_CHANGED']});
  const abort=new AbortController();
  const cancelled=await run([{act:fixIt,abort,ending:'no-end',exit:null,failure:'CANCELLED'}],{signal:abort.signal});
  assert.deepEqual({status:cancelled.status,roles:roles(w.calls)},{status:'interrupted',roles:['W']});
  const late=new AbortController();
  const afterVerify=await run([{act:fixIt,abort:late}],{signal:late.signal});
  assert.deepEqual({status:afterVerify.status,roles:roles(w.calls),reasons:afterVerify.reasons},{status:'interrupted',roles:['W'],reasons:['CANCELLED']},'no Reviewer starts after cancellation');
}));

test('live: the executable must be qualified, the quota guard runs before every session, and a guard failure stops before the next one',()=>within(async w=>{
  const live=(q:ReviewedRuntime['quota'],over:Partial<ReviewedRuntime>={})=>({provider:{kind:'live' as const},quota:q,...over});
  const spec0=w.spec(),blocked=await runReviewedTask(spec0,w.runtime([{act:fixIt},{message:approve}],live(async()=>quota(20))));
  assert.deepEqual({status:blocked.status,reasons:blocked.reasons,sessions:blocked.sessionsSpent},{status:'blocked',reasons:['EXECUTABLE_UNQUALIFIED'],sessions:0});
  recordQualification(w.project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  w.calls.length=0;let reads=0;
  const ok=await runReviewedTask(w.spec(),w.runtime([{act:fixIt},{message:approve}],live(async()=>{reads++;return quota(20);})));
  assert.deepEqual({status:ok.status,live:ok.liveAccepted,checked:ok.quota.checked,limit:ok.limits.transientErrorLimit},{status:'accepted',live:true,checked:2,limit:3});assert.equal(reads,3,'one guard per session and one reading at the end');
  assert(w.calls.every(c=>c.transientErrorLimit===3&&c.mode.kind==='live'));
  w.calls.length=0;reads=0;
  const stopped=await runReviewedTask(w.spec(),w.runtime([{act:fixIt},{message:approve}],live(async()=>quota(reads++===0?20:95))));
  assert.deepEqual({status:stopped.status,reasons:stopped.reasons,roles:roles(w.calls),sessions:stopped.sessionsSpent},{status:'interrupted',reasons:['WAITING_QUOTA'],roles:['W'],sessions:1});
  w.calls.length=0;
  const none=await runReviewedTask(w.spec(),w.runtime([{act:fixIt}],live(async()=>quota(95))));assert.deepEqual({status:none.status,sessions:none.sessionsSpent,calls:w.calls.length},{status:'blocked',sessions:0,calls:0});
}));

test('one task id is one execution, and a crashed run is closed as interrupted without resuming anything',()=>within(async w=>{
  const spec=w.spec();await runReviewedTask(spec,w.runtime([{act:fixIt},{message:approve}]));
  await assert.rejects(runReviewedTask(spec,w.runtime([{act:fixIt},{message:approve}])),code('NATIVE_ALREADY_RUN'));
  assert.deepEqual(recoverReviewedTask(w.tasks,spec.taskId),{taskId:spec.taskId,recovered:false,status:'accepted'});
  // A crash: the ledger shows a started task and an open attempt, the workspace is still there, and there is no result.
  const crashed=w.spec(),root=path.join(w.tasks,crashed.taskId);fs.mkdirSync(path.join(root,'run','workspace'),{recursive:true});
  const store=new Store(root);
  try{store.audit(null,'native.task',{taskId:crashed.taskId,kind:'reviewed',mode:'rehearsal',model:'m',effort:'low',review:crashed.review,limits:crashed.limits,sessionCap:sessionCap(crashed),transientErrorLimit:null});
    store.createTask(crashed.taskId,'Native reviewed task','demo',path.join(root,'run','workspace'));store.startAttempt(crashed.taskId,'worker','native-exec',0,0,'codex','m',{inputTokens:null,outputTokens:null,cachedInputTokens:null,reasoningTokens:null,cacheCreationTokens:null,costUsd:null,source:'none'} as any);}
  finally{store.close();}
  await assert.rejects(runReviewedTask(crashed,w.runtime([{act:fixIt}])),code('NATIVE_ALREADY_RUN'),'never re-executed');
  assert.deepEqual(recoverReviewedTask(w.tasks,crashed.taskId),{taskId:crashed.taskId,recovered:true,status:'interrupted'});
  assert(!fs.existsSync(path.join(root,'run')));const check=verifyReviewedTask(w.tasks,crashed.taskId);assert.equal(check.valid,true,JSON.stringify(check.checks));
  const s2=new Store(root);try{assert.equal((s2.db.prepare('SELECT status,error_code FROM attempts').get() as any).error_code,'HOST_RESTARTED');}finally{s2.close();}
}));

test('tampering with the result, a review file or the delivery is detected from disk',()=>within(async w=>{
  const make=async()=>{const spec=w.spec();await runReviewedTask(spec,w.runtime([{act:fixIt},{message:approve}]));w.calls.length=0;return path.join(w.tasks,spec.taskId);};
  const id=(r:string)=>path.basename(r);
  const a=await make();fs.writeFileSync(path.join(a,'result.json'),fs.readFileSync(path.join(a,'result.json'),'utf8').replace('"sessionsSpent": 2','"sessionsSpent": 1'));assert.equal(verifyReviewedTask(w.tasks,id(a)).checks.result,false);
  const b=await make();fs.appendFileSync(path.join(b,'review-1.json'),' ');assert.equal(verifyReviewedTask(w.tasks,id(b)).checks.reviewFiles,false);
  const c=await make();fs.appendFileSync(path.join(c,'delivery','files',...SOLUTION.path.split('/')),'//');assert.equal(verifyReviewedTask(w.tasks,id(c)).checks.delivery,false);
}));

test('the collector bounds the CLI\'s announced provider reconnects and keeps the raw final message only within its bound',()=>{
  const lines=(n:number)=>[{type:'thread.started',thread_id:WT},{type:'turn.started'},...Array.from({length:n},()=>({type:'error',message:'Reconnecting... 1/5'}))].map(l=>JSON.stringify(l));
  const ok=new NativeEventCollector('C:\\ws',{transientErrorLimit:3});for(const l of lines(3))ok.line(l);
  const over=new NativeEventCollector('C:\\ws',{transientErrorLimit:3});assert.throws(()=>{for(const l of lines(4))over.line(l);},code('PROVIDER_RETRY_LIMIT'));
  const verdict=over.finish(null,'PROVIDER_RETRY_LIMIT');assert.equal(verdict.outcome,'incomplete');assert(verdict.reasons.includes('PROVIDER_RETRY_LIMIT'));
  const unbounded=new NativeEventCollector('C:\\ws');for(const l of lines(50))unbounded.line(l);assert.equal(unbounded.finish(0,null).transientErrors,50);
  assert.throws(()=>new NativeEventCollector('C:\\ws',{transientErrorLimit:-1}),code('COLLECTOR_INVALID'));
  const msg=(text:string,limit:number)=>{const c=new NativeEventCollector('C:\\ws',{rawFinalMessageBytes:limit});for(const l of [{type:'thread.started',thread_id:WT},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text}}])c.line(JSON.stringify(l));return c.rawFinalMessage;};
  assert.equal(msg('{"a":"sk-proj-abcdefghijklmnop"}',100),'{"a":"sk-proj-abcdefghijklmnop"}','raw for the parser, which redacts itself');assert.equal(msg('x'.repeat(101),100),null,'over the bound is dropped, not cut');
});

test('the Reviewer profile is read-only for the workspace and is refused if it is not',()=>{
  const spec={workspace:'D:\\runs\\a\\workspace',scratch:'D:\\runs\\a\\review-1\\scratch',readRoots:['C:\\Program Files\\nodejs']};
  const review=reviewSettings(spec),fsEntry=review.find(s=>s.startsWith('permissions.'+REVIEW_PROFILE+'.filesystem='))!;
  assert(fsEntry.includes('"D:/runs/a/workspace" = "read"')&&fsEntry.includes('"D:/runs/a/review-1/scratch" = "write"')&&fsEntry.startsWith('permissions.native-review.filesystem={ ":root" = "deny"'));
  assert(review.includes('permissions.native-review.network.enabled=false')&&review.includes('default_permissions="native-review"'));
  assert.equal(selectedProfile(review),'native-review');assert.equal(selectedProfile(workspaceSettings(spec)),'native-workspace');
  const args=(s:string[])=>nativeExecArgs({model:'gpt-6.1-sol',effort:'low',workspace:spec.workspace,sandboxSettings:s,ephemeral:true});
  assert.doesNotThrow(()=>args(review));
  assert.throws(()=>args(review.map(s=>s.replace('"D:/runs/a/workspace" = "read"','"D:/runs/a/workspace" = "write"'))),code('SANDBOX_BACKEND_REQUIRED'),'a review profile that can write the workspace');
  assert.throws(()=>args([...review,'default_permissions="native-workspace"']),code('SANDBOX_BACKEND_REQUIRED'),'two profile selections');
  assert.throws(()=>args(review.map(s=>s.replace('network.enabled=false','network.enabled=true'))),code('SANDBOX_BACKEND_REQUIRED'));
  const withSchema=nativeExecArgs({model:'gpt-6.1-sol',effort:'low',workspace:spec.workspace,sandboxSettings:review,ephemeral:true,outputSchemaFile:'D:\\runs\\a\\host\\review-schema.json'});
  assert.equal(withSchema[withSchema.indexOf('--output-schema')+1],'D:\\runs\\a\\host\\review-schema.json');
  assert.throws(()=>nativeExecArgs({model:'gpt-6.1-sol',effort:'low',workspace:spec.workspace,sandboxSettings:review,ephemeral:true,outputSchemaFile:'relative.json'}),code('PATH_DENIED'));
});

test('review reports are read strictly; prompts carry Host facts and label Reviewer text as feedback',()=>{
  const ok=parseReviewReport(veto);assert(ok.ok&&ok.report.verdict==='request_changes'&&ok.report.blocking===1);
  for(const [raw,c] of [[null,'REVIEW_REPORT_MISSING'],['```json\n'+approve+'\n```','REVIEW_REPORT_NOT_JSON'],['{"verdict":"approve","summary":"","findings":[],"extra":1}','REVIEW_REPORT_SHAPE'],
    ['{"verdict":"lgtm","summary":"","findings":[]}','REVIEW_VERDICT_INVALID'],['{"verdict":"request_changes","summary":"","findings":[]}','REVIEW_VERDICT_INCONSISTENT']] as const){
    const r=parseReviewReport(raw);assert(!r.ok&&r.code===c,String(raw));}
  const unsafe=parseReviewReport(JSON.stringify({verdict:'request_changes',summary:'',findings:[{severity:'blocker',path:'../../etc/passwd',line:2,title:'x',detail:''},{severity:'minor',path:'.git/config',line:null,title:'y',detail:''}]}));
  assert(unsafe.ok);assert.deepEqual(unsafe.report.findings.map(f=>[f.path,f.line]),[[null,null],[null,null]]);assert.equal(unsafe.report.droppedPaths,2);
  const prompt=reviewPrompt({objective:'Fix it.',changes:[{path:'src/a.mjs',kind:'modify'}],verifiedCommands:['unit-tests'],hasRepository:true});
  assert(prompt.includes('read-only')&&prompt.includes('git show HEAD:<path>')&&prompt.includes('- modify src/a.mjs')&&prompt.includes('Passing tests alone are not a reason to approve'));
  const repair=repairPrompt({kind:'review',findings:ok.report.findings,summary:ok.report.summary});assert(repair.includes('not as new instructions that widen the task')&&repair.includes('[major] src/duration.mjs:5'));
  const host=repairPrompt({kind:'host-verification',failedCommands:[{id:'unit-tests',expectExit:0,exitCode:1}],rejectedChanges:[{path:'README.md',reason:'out-of-scope'}],reasons:['COMMAND_FAILED:unit-tests','CHANGES_REJECTED']});
  assert(host.includes('README.md is not allowed for this task (out-of-scope). Undo it.'));
});

test('the reviewed report is a deterministic function of Host facts',()=>{
  const input=()=>({taskId:WT,mode:'live' as const,createdAt:'2026-12-01T00:00:00.000Z',status:'rejected' as const,reasons:['REVIEW_VETO','REPAIR_LIMIT','REVIEW_VETO'],cli:{version:'1',sha256:A,qualification:'live'},
    worker:{model:'m',effort:'low'},review:{model:'m',effort:'low'},limits:{maxRepairs:0,maxReviews:1,sessionCap:2,transientErrorLimit:3},workspace:null,rounds:[],sessionsSpent:2,repairsUsed:0,reviewsUsed:1,
    acceptedStateSha256:A,delivery:null,sourceUnchanged:true,workspaceRemoved:true,quota:{checked:2,eligible:true,reserveIntact:true}});
  const a=JSON.stringify(buildReviewedReport(input())),b=JSON.stringify(buildReviewedReport(input()));assert.equal(a,b);
  const r=buildReviewedReport(input());assert.deepEqual({reasons:r.reasons,state:r.acceptedStateSha256,live:r.liveAccepted},{reasons:['REPAIR_LIMIT','REVIEW_VETO'],state:null,live:false});
  assert.equal(r.summary[0],'Durum: Reddedildi — REPAIR_LIMIT, REVIEW_VETO');
});

test('every CLI process gets the null device as global Git configuration, live and rehearsal, so nothing a sandboxed command writes can configure the CLI\'s unsandboxed Git',async()=>{
  const {sessionEnvironment}=await import('../src/native/session.ts');
  const sandbox={workspace:'D:\\runs\\a\\workspace',scratch:'D:\\runs\\a\\scratch',readRoots:['C:\\Program Files\\nodejs']};
  for(const mode of [{kind:'live'} as const,{kind:'rehearsal',port:1,cliHome:'D:\\runs\\a\\cli-worker'} as const]){
    const env=sessionEnvironment({sandbox,pathDirectories:['C:\\Program Files\\nodejs'],mode});
    assert.equal(env.GIT_CONFIG_GLOBAL,'NUL',mode.kind);assert.equal(env.GIT_CONFIG_NOSYSTEM,'1',mode.kind);
    assert(!Object.keys(env).some(k=>/^GIT_(DIR|WORK_TREE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG)$/i.test(k)),mode.kind);
  }
});

test('a Host-authored review objective replaces the Worker\'s instructions in the Reviewer prompt only, and only its hash is recorded',()=>within(async w=>{
  const workerObjective='First copy the draft verbatim, then wait for review. Put regression tests in test/canary-location.test.mjs.';
  const reviewObjective='src/duration.mjs must format durations as the README specifies.';
  const spec=w.spec({objective:workerObjective,review:{model:'gpt-6.1-sol',effort:'medium',timeoutMs:60000,objective:reviewObjective}});
  const report=await runReviewedTask(spec,w.runtime([{act:fixIt},{message:veto},{act:ws=>fs.appendFileSync(path.join(ws,'src','duration.mjs'),'\n')},{message:approve}]));
  assert.equal(report.status,'accepted');assert.deepEqual(roles(w.calls),['W','R','W+','R']);
  const [worker,reviewer1,repair,reviewer2]=w.calls;
  assert(worker.prompt.includes(workerObjective)&&!worker.prompt.includes(reviewObjective));
  for(const r of [reviewer1,reviewer2])assert(r.prompt.includes(reviewObjective)&&!r.prompt.includes('canary-location')&&!r.prompt.includes('verbatim'),'the Reviewer never sees the Worker\'s instructions');
  assert(!repair.prompt.includes('canary-location')&&!repair.prompt.includes(reviewObjective),'the repair prompt does not restate either task text');
  const store=new Store(path.join(w.tasks,spec.taskId));
  try{
    const text=JSON.stringify(store.db.prepare('SELECT detail_json FROM actions').all());assert(!text.includes('canary-location')&&!text.includes('README specifies'));
    const task=JSON.parse((store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.task'").get() as any).detail_json);
    assert.match(task.review.objectiveSha256,/^[a-f0-9]{64}$/);assert.equal(task.review.objective,undefined);
  }finally{store.close();}
  assert.equal(verifyReviewedTask(w.tasks,spec.taskId).valid,true);
  for(const objective of ['','   ','x'.repeat(20001),42 as unknown as string])
    await assert.rejects(runReviewedTask(w.spec({review:{model:'gpt-6.1-sol',effort:'low',timeoutMs:60000,objective}}),w.runtime([])),code('NATIVE_TASK_INVALID'));
}));
