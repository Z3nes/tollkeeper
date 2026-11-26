// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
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
import {removeTree} from '../src/native/manifest.ts';
import {runNativeTask,verifyNativeTask} from '../src/native/pipeline.ts';
import type {NativeRuntime,NativeTaskSpec} from '../src/native/pipeline.ts';
import {buildNativeReport,serializeNativeReport} from '../src/native/report.ts';
import type {NativeSessionRequest,NativeSessionResult,ProcessObservation} from '../src/native/session.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test','fixtures','native-target.solution.json'),'utf8')) as {path:string;content:string};
const A='a'.repeat(64),T='01a1da7d-1a3d-7dc3-b35e-2bfa84db4329';
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const fixIt=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const stream=(ws:string,ending:'complete'|'no-end'|'failed'='complete')=>[JSON.stringify({type:'thread.started',thread_id:T}),JSON.stringify({type:'turn.started'}),
  JSON.stringify({type:'item.completed',item:{id:'i1',type:'file_change',status:'completed',changes:[{path:path.join(ws,'src','duration.mjs'),kind:'update'}]}}),
  JSON.stringify({type:'item.completed',item:{id:'i2',type:'agent_message',text:'All tests pass.'}}),
  ...(ending==='complete'?[JSON.stringify({type:'turn.completed',usage:{input_tokens:1000,cached_input_tokens:0,output_tokens:50,reasoning_output_tokens:0}})]:ending==='failed'?[JSON.stringify({type:'turn.failed',error:{message:'x'}})]:[])];
interface Fake {act?:(ws:string)=>void;ending?:'complete'|'no-end'|'failed';exit?:number|null;failure?:string|null;closed?:boolean;processes?:ProcessObservation[]|null;}
/** A stand-in for the session only: it edits the workspace like an agent would and reports through the real collector. */
const fakeSession=(fake:Fake,calls:NativeSessionRequest[])=>async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{
  calls.push(request);const ws=request.sandbox.workspace,collector=new NativeEventCollector(ws);
  fake.act?.(ws);for(const line of stream(ws,fake.ending??'complete'))collector.line(line);
  request.onThread?.(T);
  return {evidence:collector.finish(fake.exit===undefined?0:fake.exit,fake.failure??null),durationMs:5,closed:fake.closed??true,processes:fake.processes??null};
};
const quota=(used:number):QuotaSnapshot[]=>[{provider:'codex',capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok',source:'test',
  windows:[{id:'primary',usedPercent:used,resetsAt:new Date(Date.now()+3600000).toISOString(),windowMinutes:300,informational:false},{id:'secondary',usedPercent:used,resetsAt:new Date(Date.now()+86400000).toISOString(),windowMinutes:10080,informational:false}]}];
function world(){
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const root=fs.mkdtempSync(path.join(PROJECT,'.state','tests','native-pipe-')),project=path.join(root,'project'),source=path.join(root,'source');
  fs.mkdirSync(project);fs.cpSync(FIXTURE,source,{recursive:true});
  const executable=path.join(root,'fake-codex.exe');fs.writeFileSync(executable,'not a real binary');
  const calls:NativeSessionRequest[]=[];
  const spec=(over:Partial<NativeTaskSpec>={}):NativeTaskSpec=>({taskId:randomUUID(),objective:'Make the failing test pass.',source,scope:{paths:['src/**'],deletePaths:[],maxFiles:10,maxTotalBytes:100000},
    commands:[{id:'unit-tests',argv:['{node}','--test'],expectExit:0,timeoutMs:60000}],model:'gpt-6.1-sol',effort:'low',timeoutMs:60000,...over});
  const runtime=(fake:Fake,over:Partial<NativeRuntime>={}):NativeRuntime=>({project,stateRoot:path.join(root,'tasks'),config:structuredClone(defaults),executable,tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',script:[]},session:fakeSession(fake,calls),observe:async e=>({executable:e,version:'9.9.9',sha256:A}),now:()=>new Date('2026-12-01T00:00:00.000Z'),
    // The Host's registered command, really executed (outside a sandbox here: the sandbox itself is exercised with the real CLI elsewhere).
    verifyRun:async command=>{const r=spawnSync(command.argv[0],command.argv.slice(1),{cwd:calls.at(-1)!.sandbox.workspace,env:{SystemRoot:process.env.SystemRoot},encoding:'utf8'});return {exitCode:r.status,failure:null,durationMs:1};},...over});
  return {root,project,source,calls,spec,runtime,tasks:path.join(root,'tasks'),clean:()=>removeTree(root)};
}
const within=async(body:(w:ReturnType<typeof world>)=>Promise<void>)=>{const w=world();try{await body(w);}finally{w.clean();}};

test('an accepted rehearsal run delivers exactly the verified change, leaves the source alone and is never a live acceptance',()=>within(async w=>{
  const spec=w.spec(),report=await runNativeTask(spec,w.runtime({act:fixIt}));
  assert.deepEqual({status:report.status,reasons:report.reasons,live:report.liveAccepted,mode:report.mode,sessions:report.sessionsSpent},{status:'accepted',reasons:[],live:false,mode:'rehearsal',sessions:1});
  assert.deepEqual(report.verification!.accepted.map(c=>c.path),[SOLUTION.path]);assert.deepEqual(report.verification!.commands,[{id:'unit-tests',expectExit:0,exitCode:0,passed:true}]);
  assert.deepEqual({source:report.sourceUnchanged,removed:report.workspaceRemoved,qualification:report.cli.qualification},{source:true,removed:true,qualification:'rehearsal'});
  const taskRoot=path.join(w.tasks,spec.taskId);
  assert.equal(fs.readFileSync(path.join(taskRoot,'delivery','files',...SOLUTION.path.split('/')),'utf8'),SOLUTION.content);
  assert(!fs.existsSync(path.join(taskRoot,'run')));assert.notEqual(fs.readFileSync(path.join(w.source,...SOLUTION.path.split('/')),'utf8'),SOLUTION.content,'the original still has the defect');
  assert(!fs.existsSync(path.join(w.source,'.git')));
  assert.deepEqual(verifyNativeTask(w.tasks,spec.taskId),{taskId:spec.taskId,valid:true,status:'accepted',liveAccepted:false,checks:{audit:true,result:true,singleSession:true,sessionIdentity:true,delivery:true,workspaceRemoved:true,acceptedIsConsistent:true}});
  const request=w.calls[0];
  assert.equal(request.ephemeral,true);assert.equal(request.mode.kind,'rehearsal');assert(request.prompt.endsWith('Make the failing test pass.'));assert(request.prompt.includes('Use your normal tools'));
  assert.equal(report.summary[0],'Durum: Kabul edildi (prova; canlı kabul değildir)');
  const store=new Store(taskRoot);
  try{
    const kinds=(store.db.prepare('SELECT kind FROM actions ORDER BY seq').all() as any[]).map(r=>r.kind);
    for(const k of ['native.task','native.executable','native.workspace','native.session_reserved','native.session_started','native.session','native.verification','native.delivery','native.result'])assert(kinds.includes(k),k);
    assert(kinds.indexOf('native.session_reserved')<kinds.indexOf('native.session_started'));
    const text=JSON.stringify(store.db.prepare('SELECT detail_json FROM actions').all());assert(!text.includes('Make the failing test pass')&&!text.includes('All tests pass'),'neither the task text nor agent text enters the ledger');
  }finally{store.close();}
}));

test('one task id is one execution: a second call is refused before anything starts',()=>within(async w=>{
  const spec=w.spec();await runNativeTask(spec,w.runtime({act:fixIt}));const before=fs.readFileSync(path.join(w.tasks,spec.taskId,'result.json'),'utf8');
  await assert.rejects(runNativeTask(spec,w.runtime({act:fixIt})),code('NATIVE_ALREADY_RUN'));
  assert.equal(w.calls.length,1,'no second session');assert.equal(fs.readFileSync(path.join(w.tasks,spec.taskId,'result.json'),'utf8'),before);assert.equal(verifyNativeTask(w.tasks,spec.taskId).valid,true);
  const failed=w.spec();await runNativeTask(failed,w.runtime({ending:'failed',exit:1}));
  await assert.rejects(runNativeTask(failed,w.runtime({act:fixIt})),code('NATIVE_ALREADY_RUN'),'a failed execution is not retried under the same id either');
}));

test('what the session says is not evidence: unverifiable or unauthorized results are rejected with nothing delivered',()=>within(async w=>{
  const outside=path.join(w.root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'keep.txt'),'keep');
  const cases:[string,Fake,string][]=[
    ['claims success, changed nothing',{},'NO_CHANGES'],
    ['fix plus an out-of-scope edit',{act:ws=>{fixIt(ws);fs.appendFileSync(path.join(ws,'README.md'),'x');}},'CHANGES_REJECTED'],
    ['edits the tests instead',{act:ws=>fs.writeFileSync(path.join(ws,'test','duration.test.mjs'),'')},'CHANGES_REJECTED'],
    ['in-scope change that does not fix the test',{act:ws=>fs.writeFileSync(path.join(ws,'src','other.mjs'),'export {};\n')},'COMMAND_FAILED:unit-tests'],
    ['leaves a junction',{act:ws=>{fixIt(ws);fs.symlinkSync(outside,path.join(ws,'src','escape'),'junction');}},'WORKSPACE_LINKS'],
    ['an unsandboxed tool process was observed',{act:fixIt,processes:[{image:'powershell.exe',depth:1,firstSeenMs:1,queryOk:true,isAppContainer:false,isSandboxed:false,error:0,parentImage:'codex.exe'}]},'UNSANDBOXED_PROCESS']];
  for(const [label,fake,reason] of cases){
    const spec=w.spec(),report=await runNativeTask(spec,w.runtime(fake));
    assert.equal(report.status,'rejected',label);assert(report.reasons.includes(reason),label+': '+report.reasons.join(','));assert.equal(report.session!.outcome,'completed',label);
    assert.equal(report.delivery,null,label);assert(!fs.existsSync(path.join(w.tasks,spec.taskId,'delivery')),label);
    assert.deepEqual({removed:report.workspaceRemoved,source:report.sourceUnchanged,valid:verifyNativeTask(w.tasks,spec.taskId).valid},{removed:true,source:true,valid:true},label);
  }
  assert.equal(fs.readFileSync(path.join(outside,'keep.txt'),'utf8'),'keep','cleanup did not follow the junction');
}));

test('a session that did not complete, was interrupted or did not close is never verified',()=>within(async w=>{
  const run=async(fake:Fake)=>{const spec=w.spec(),report=await runNativeTask(spec,w.runtime({act:fixIt,...fake}));return {report,check:verifyNativeTask(w.tasks,spec.taskId),spec};};
  const noEnd=await run({ending:'no-end'});
  assert.deepEqual({status:noEnd.report.status,verification:noEnd.report.verification,delivery:noEnd.report.delivery},{status:'session-failed',verification:null,delivery:null});assert(noEnd.report.reasons.includes('TURN_NOT_ENDED'));
  const failed=await run({ending:'failed',exit:1});assert.equal(failed.report.status,'session-failed');assert(failed.report.reasons.includes('TURN_FAILED'));
  const nonzero=await run({exit:3});assert.equal(nonzero.report.status,'session-failed');assert(nonzero.report.reasons.includes('EXIT_NONZERO'));
  const cancelled=await run({ending:'no-end',exit:null,failure:'CANCELLED'});assert.equal(cancelled.report.status,'interrupted');assert(cancelled.report.reasons.includes('CANCELLED'));
  const open=await run({closed:false});
  assert.deepEqual({status:open.report.status,verification:open.report.verification},{status:'session-failed',verification:null},'the workspace is not read while the process may still be alive');assert(open.report.reasons.includes('PROCESS_NOT_CLOSED'));
  for(const r of [noEnd,failed,nonzero,cancelled,open]){assert.equal(r.check.valid,true);assert.equal(r.report.sessionsSpent,1);assert.equal(r.report.workspaceRemoved,true);
    const store=new Store(path.join(w.tasks,r.spec.taskId));try{assert.equal((store.db.prepare('SELECT status FROM attempts').get() as any).status,'failed');}finally{store.close();}}
}));

test('a live session needs an executable qualified for the native surface at the required level',()=>within(async w=>{
  const live=(over:Partial<NativeRuntime>={})=>w.runtime({act:fixIt},{provider:{kind:'live'},quota:async()=>quota(20),...over});
  const blocked=async(over:Partial<NativeRuntime>,expected:string)=>{const spec=w.spec(),before=w.calls.length,report=await runNativeTask(spec,live(over));
    assert.deepEqual({status:report.status,reasons:report.reasons,sessions:report.sessionsSpent,calls:w.calls.length-before},{status:'blocked',reasons:[expected],sessions:0,calls:0});
    assert.equal(verifyNativeTask(w.tasks,spec.taskId).valid,true);assert(!fs.existsSync(path.join(w.tasks,spec.taskId,'run')));return report;};
  await blocked({},'EXECUTABLE_UNQUALIFIED');
  recordQualification(w.project,'codex',{version:'9.9.9',sha256:A,surfaces:['toolless-exec'],level:'live',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  await blocked({minimumLevel:'offline'},'EXECUTABLE_UNQUALIFIED');
  recordQualification(w.project,'codex',{version:'9.9.8',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  await blocked({minimumLevel:'offline'},'EXECUTABLE_UNQUALIFIED');
  fs.rmSync(path.join(w.project,'.state','provider-versions.json'));
  recordQualification(w.project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'offline',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  assert.equal((await blocked({},'EXECUTABLE_UNQUALIFIED')).cli.qualification,'offline','production requires a live-proven executable');
  await blocked({observe:async e=>({executable:e,version:'9.9.9',sha256:'b'.repeat(64)}),minimumLevel:'offline'},'EXECUTABLE_UNQUALIFIED');
  await blocked({observe:async e=>({executable:e,version:null,sha256:null}),minimumLevel:'offline'},'EXECUTABLE_UNAVAILABLE');
  const spec=w.spec(),accepted=await runNativeTask(spec,live({minimumLevel:'offline'}));
  assert.deepEqual({status:accepted.status,live:accepted.liveAccepted,mode:accepted.mode,q:accepted.cli.qualification,quota:accepted.quota},{status:'accepted',live:true,mode:'live',q:'offline',quota:{checked:true,eligible:true,reserveIntact:true}});
  assert.equal(w.calls.at(-1)!.mode.kind,'live');assert.equal(verifyNativeTask(w.tasks,spec.taskId).liveAccepted,true);
}));

test('the quota guard blocks before a session is spent, and a breached reserve cannot be accepted',()=>within(async w=>{
  recordQualification(w.project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  const live=(q:NativeRuntime['quota'])=>w.runtime({act:fixIt},{provider:{kind:'live'},quota:q});
  for(const q of [async()=>quota(95),async()=>[] as QuotaSnapshot[],async()=>quota(20).map(s=>({...s,status:'stale' as const}))]){
    const report=await runNativeTask(w.spec(),live(q));
    assert.deepEqual({status:report.status,reasons:report.reasons,sessions:report.sessionsSpent,calls:w.calls.length},{status:'blocked',reasons:['WAITING_QUOTA'],sessions:0,calls:0});
  }
  let reads=0;const breached=await runNativeTask(w.spec(),live(async()=>quota(reads++===0?20:95)));
  assert.deepEqual({status:breached.status,live:breached.liveAccepted,sessions:breached.sessionsSpent},{status:'rejected',live:false,sessions:1});assert(breached.reasons.includes('QUOTA_RESERVE_BREACHED'));
  const failing=await runNativeTask(w.spec(),live(async()=>{throw new SafeError('QUOTA_UNAVAILABLE','x');}));
  assert.deepEqual({status:failing.status,reasons:failing.reasons},{status:'blocked',reasons:['QUOTA_UNAVAILABLE']});
}));

test('an already aborted task and an invalid specification start nothing',()=>within(async w=>{
  const aborted=new AbortController();aborted.abort();
  const report=await runNativeTask(w.spec(),w.runtime({act:fixIt},{signal:aborted.signal}));
  assert.equal(report.status,'blocked');assert.equal(report.sessionsSpent,0);assert.equal(w.calls.length,0);
  for(const bad of [{taskId:'not-a-uuid'},{objective:''},{timeoutMs:10},{commands:[{id:'x',argv:['powershell.exe','-c','x'],expectExit:0,timeoutMs:5000}]},{commands:[{id:'x',argv:['{git}','status'],expectExit:0,timeoutMs:5000}]}])
    await assert.rejects(runNativeTask(w.spec(bad as any),w.runtime({act:fixIt})),code('NATIVE_TASK_INVALID'));
  assert.equal(w.calls.length,0);
}));

test('tampering with a finished task is detected from disk',()=>within(async w=>{
  const make=async()=>{const spec=w.spec();await runNativeTask(spec,w.runtime({act:fixIt}));return path.join(w.tasks,spec.taskId);};
  const id=(root:string)=>path.basename(root);
  const result=await make();fs.writeFileSync(path.join(result,'result.json'),fs.readFileSync(path.join(result,'result.json'),'utf8').replace('"sessionsSpent": 1','"sessionsSpent": 0'));
  assert.deepEqual({valid:verifyNativeTask(w.tasks,id(result)).valid,result:verifyNativeTask(w.tasks,id(result)).checks.result},{valid:false,result:false});
  const delivered=await make();fs.appendFileSync(path.join(delivered,'delivery','files',...SOLUTION.path.split('/')),'// altered\n');
  assert.deepEqual({valid:verifyNativeTask(w.tasks,id(delivered)).valid,delivery:verifyNativeTask(w.tasks,id(delivered)).checks.delivery},{valid:false,delivery:false});
  const record=await make();fs.appendFileSync(path.join(record,'delivery','changes.json'),' ');assert.equal(verifyNativeTask(w.tasks,id(record)).checks.delivery,false);
  const removed=await make();fs.rmSync(path.join(removed,'delivery'),{recursive:true});assert.equal(verifyNativeTask(w.tasks,id(removed)).valid,false);
  assert.deepEqual(verifyNativeTask(w.tasks,randomUUID()).status,'pending');assert.throws(()=>verifyNativeTask(w.tasks,'../escape'),code('NATIVE_TASK_INVALID'));
}));

test('the report is a deterministic function of Host facts',()=>{
  const input=():Parameters<typeof buildNativeReport>[0]=>({taskId:T,mode:'live',createdAt:'2026-12-01T00:00:00.000Z',cli:{version:'1.0.0',sha256:A,qualification:'live'},model:'m',effort:'low',workspace:null,
    session:null,sessionDurationMs:null,processClosed:null,processes:null,verification:null,delivery:null,sourceUnchanged:null,workspaceRemoved:true,quota:{checked:false,eligible:null,reserveIntact:null},blockedCode:'WAITING_QUOTA',internalError:null,sessionsSpent:0});
  const a=serializeNativeReport(buildNativeReport(input())),b=serializeNativeReport(buildNativeReport(input()));
  assert.deepEqual(a,b);assert.match(a.sha256,/^[a-f0-9]{64}$/);
  const report=buildNativeReport(input());assert.deepEqual({status:report.status,live:report.liveAccepted,reasons:report.reasons},{status:'blocked',live:false,reasons:['WAITING_QUOTA']});
  assert.equal(report.summary[0],'Durum: Başlamadan engellendi — WAITING_QUOTA');
  assert.equal(buildNativeReport({...input(),blockedCode:null}).status,'blocked','no session is never an acceptance');
  assert.deepEqual(buildNativeReport({...input(),blockedCode:null,internalError:'X'}).reasons,['NO_SESSION','X']);
});
