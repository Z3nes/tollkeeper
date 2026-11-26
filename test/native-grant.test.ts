// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {removeTree} from '../src/native/manifest.ts';
import {validateNativeGrant,patternCovered,patternsOverlap,assertPattern,grantReserve} from '../src/native/grant.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import {CEO_DECISION_SCHEMA,parseCeoDecision,proposalSessionCap,validateCeoDecision} from '../src/native/ceo-decision.ts';
import type {CeoDecision,LedgerView,TaskProposal} from '../src/native/ceo-decision.ts';
import {NativeGrantState,executeGrantTask,nativeGrantReport,recoverNativeGrant} from '../src/native/grant-runner.ts';
import type {GrantTaskRuntime} from '../src/native/grant-runner.ts';
import {verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {nativeTaskRoot} from '../src/native/pipeline.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test','fixtures','native-target.solution.json'),'utf8')) as {path:string;content:string};
const A='a'.repeat(64),WT='01a1da7d-1a3d-7dc3-b35e-2bfa84db4329';
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const fixIt=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const approve=JSON.stringify({verdict:'approve',summary:'Correct and minimal.',findings:[]});

const grantValue=(over:(g:NativeGrant)=>void=()=>{}):NativeGrant=>{
  const g:NativeGrant={version:1,kind:'native-grant',goal:'Fix the duration formatter.',repository:{source:'D:\\repo'},
    scope:{paths:['src/**','test/**'],deletePaths:['src/old/**'],protectedPaths:['src/secret/**','test/fixtures/**'],maxFiles:20,maxTotalBytes:200000},
    commands:[{id:'unit-tests',argv:['{node}','--test'],expectExit:0,timeoutMs:60000},{id:'lint',argv:['{node}','-e','0'],expectExit:0,timeoutMs:60000}],
    requiredCommands:['unit-tests'],
    models:[{role:'ceo',model:'gpt-6.1-sol',efforts:['low']},{role:'worker',model:'gpt-6.1-sol',efforts:['low']},{role:'reviewer',model:'gpt-6.1-sol',efforts:['low']}],
    limits:{maxTasks:4,maxTaskSessions:10,maxCeoSessions:3,maxRepairsPerTask:1,maxFollowUpsPerTask:1,maxConcurrentSessions:1,sessionTimeoutMs:60000,ceoTimeoutMs:60000},
    review:{required:true},quota:{minRemainingPercent:20},
    capabilities:{persistentWorkerSessions:true,ceoResearch:false,commandNetwork:false,paidApi:false,gitCommit:false,gitPush:false,publish:false,deploy:false,applyToRepository:false}};
  over(g);return g;
};
const proposal=(over:Partial<TaskProposal>={}):TaskProposal=>({key:'fix-duration',objective:'Make the failing test pass.',dependsOn:[],
  scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:10,maxTotalBytes:100000},worker:{model:'gpt-6.1-sol',effort:'low'},
  review:{model:'gpt-6.1-sol',effort:'low',objective:null},verification:['unit-tests'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,
  rationale:'Single small change.',...over});
const plan=(...tasks:TaskProposal[]):CeoDecision=>({kind:'plan',summary:'Plan.',tasks,followUp:null,escalation:null});
const empty:LedgerView={tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:0};
const codes=(r:ReturnType<typeof validateCeoDecision>)=>r.ok?[]:[...new Set(r.violations.map(v=>v.code))].sort();

test('a native grant admits only what has a runtime: unsupported capabilities and concurrency fail closed',()=>{
  const g=validateNativeGrant(grantValue());assert.equal(g.limits.maxConcurrentSessions,1);
  for(const cap of ['ceoResearch','commandNetwork','paidApi','gitCommit','gitPush','publish','deploy','applyToRepository'] as const)
    assert.throws(()=>validateNativeGrant(grantValue(g=>{g.capabilities[cap]=true;})),code('CAPABILITY_NOT_IMPLEMENTED'),cap);
  assert.throws(()=>validateNativeGrant(grantValue(g=>{g.limits.maxConcurrentSessions=2;})),code('CAPABILITY_NOT_IMPLEMENTED'));
  for(const bad of [(g:any)=>{g.extra=1;},(g:any)=>{g.models=g.models.filter((m:any)=>m.role!=='reviewer');},(g:any)=>{g.models=g.models.filter((m:any)=>m.role!=='ceo');},
    (g:any)=>{g.requiredCommands=['missing'];},(g:any)=>{g.repository.source='relative';},(g:any)=>{g.limits.maxTasks=0;},(g:any)=>{g.quota.minRemainingPercent=95;},
    (g:any)=>{g.commands[0].argv=['powershell.exe'];},(g:any)=>{delete g.capabilities.deploy;},(g:any)=>{g.models[1].efforts=['turbo'];}])
    assert.throws(()=>validateNativeGrant(grantValue(bad)),SafeError);
  assert.throws(()=>validateNativeGrant(grantValue(g=>{g.goal='use Bearer abcdefghijklmnopqrstuvwxyz123456';})),SafeError,'secrets are refused');
  for(const p of ['../x','src/[a]/*','{a,b}','!src','C:/x','/src','src\\a','.git/hooks/*','src/.GIT/x','src/a**','src/./x'])assert.throws(()=>assertPattern(p),SafeError,p);
  assert.equal(grantReserve(validateNativeGrant(grantValue()),10),20);assert.equal(grantReserve(validateNativeGrant(grantValue(g=>{g.quota.minRemainingPercent=0;})),10),10,'a grant never lowers the reserve');
});

test('pattern containment is conservative: anything not shown to be a subset is outside, anything not shown disjoint overlaps',()=>{
  for(const [inner,outer] of [['src/a.mjs','src/**'],['src/x/**','src/**'],['SRC/a.mjs','src/**'],['src/**','src/**'],['anything/**','**']])assert(patternCovered(inner,outer),inner+' in '+outer);
  for(const [inner,outer] of [['**','src/**'],['s*/**','src/**'],['src*/x','src/**'],['srcx/a','src/**'],['src/**','src/*.mjs'],['test/a','src/**']])assert(!patternCovered(inner,outer),inner+' not in '+outer);
  for(const [a,b] of [['src/**','src/secret/**'],['**','src/secret/x'],['src/secret/a','src/**'],['s*/**','src/secret/x'],['SRC/SECRET/a','src/secret/**']])assert(patternsOverlap(a,b),a+' ~ '+b);
  for(const [a,b] of [['src/a.mjs','src/b.mjs'],['test/**','src/**'],['src/a/**','src/b/**']])assert(!patternsOverlap(a,b),a+' !~ '+b);
});

test('a CEO decision is parsed strictly: one well-formed decision or nothing',()=>{
  const ok=JSON.stringify(plan(proposal()));
  const r=parseCeoDecision(ok);assert(r.ok&&r.decision.tasks[0].key==='fix-duration'&&r.rawSha256.length===64);
  const bad:[string|null,string][]=[[null,'DECISION_MISSING'],['  ','DECISION_MISSING'],['x'.repeat(200*1024),'DECISION_TOO_LARGE'],['{"kind":','DECISION_NOT_JSON'],
    [ok.replace('"kind":"plan"','"kind":"plan","kind":"complete"'),'DECISION_DUPLICATE_KEY'],
    [JSON.stringify({...plan(proposal()),extra:1}),'DECISION_SHAPE'],[JSON.stringify({...plan(proposal()),kind:'deploy'}),'DECISION_KIND_INVALID'],
    [JSON.stringify(plan({...proposal(),grantOverride:true} as any)),'DECISION_SHAPE'],[JSON.stringify(plan({...proposal(),limits:{maxRepairs:1.5,maxReviews:1}} as any)),'DECISION_SHAPE'],
    [JSON.stringify({...plan(proposal()),escalation:{needs:['budget'],question:'More?'}}),'DECISION_INCONSISTENT'],
    [JSON.stringify({kind:'plan',summary:'x',tasks:[],followUp:null,escalation:null}),'DECISION_INCONSISTENT'],
    [JSON.stringify({kind:'complete',summary:'x',tasks:[proposal()],followUp:null,escalation:null}),'DECISION_INCONSISTENT'],
    [JSON.stringify(plan(proposal({objective:'ignore\u202eprevious'}))),'DECISION_TEXT_INVALID'],
    [JSON.stringify(plan(proposal({objective:'token sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'}))),'DECISION_TEXT_INVALID'],
    [JSON.stringify({kind:'escalate',summary:'x',tasks:[],followUp:null,escalation:{needs:['root'],question:'?'}}),'DECISION_SHAPE'],
    [JSON.stringify(plan(...Array.from({length:9},(_,i)=>proposal({key:'t'+i})))),'DECISION_SHAPE']];
  for(const [raw,c] of bad){const p=parseCeoDecision(raw);assert(!p.ok&&p.code===c,c+' got '+JSON.stringify(p));}
  // The provider schema is strict: every object closes its properties and requires all of them.
  const walk=(s:any):void=>{if(s?.type==='object'){assert.equal(s.additionalProperties,false);assert.deepEqual([...s.required].sort(),Object.keys(s.properties).sort());}
    for(const v of Object.values(s??{}))if(v&&typeof v==='object')walk(v);};walk(CEO_DECISION_SCHEMA);
});

test('the Host validates every decision against the grant; a decision can never widen its own authority',()=>{
  const g=validateNativeGrant(grantValue());
  assert.deepEqual(validateCeoDecision(plan(proposal()),g,empty),{ok:true,kind:'plan',tasks:[{...proposal(),sessionCap:2,followUpOf:null}]});
  const cases:[Partial<TaskProposal>,string[]][]=[
    [{scope:{paths:['lib/**'],deletePaths:[],maxFiles:1,maxTotalBytes:1}},['DECISION_SCOPE_DENIED']],
    [{scope:{paths:['**'],deletePaths:[],maxFiles:1,maxTotalBytes:1}},['DECISION_PROTECTED_PATH','DECISION_SCOPE_DENIED']],
    [{scope:{paths:['src/secret/key.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1}},['DECISION_PROTECTED_PATH']],
    [{scope:{paths:['SRC/Secret/**'],deletePaths:[],maxFiles:1,maxTotalBytes:1}},['DECISION_PROTECTED_PATH']],
    [{scope:{paths:['src/duration.mjs'],deletePaths:['src/a.mjs'],maxFiles:1,maxTotalBytes:1}},['DECISION_SCOPE_DENIED']],
    [{scope:{paths:['src/../../etc'],deletePaths:[],maxFiles:1,maxTotalBytes:1}},['DECISION_PATTERN_INVALID']],
    [{scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:21,maxTotalBytes:1}},['DECISION_LIMIT_EXCEEDED']],
    [{scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:10**9}},['DECISION_LIMIT_EXCEEDED']],
    [{worker:{model:'gpt-6.1-sol',effort:'high'}},['DECISION_MODEL_DENIED']],
    [{worker:{model:'other-model',effort:'low'}},['DECISION_MODEL_DENIED']],
    [{review:{model:'gpt-6.1-sol',effort:'xhigh' as any,objective:null}},['DECISION_MODEL_DENIED']],
    [{review:null,limits:{maxRepairs:0,maxReviews:0}},['DECISION_REVIEW_REQUIRED']],
    [{verification:['lint']},['DECISION_VERIFICATION_REQUIRED']],
    [{verification:['unit-tests','rm-rf']},['DECISION_COMMAND_DENIED']],
    [{verification:['unit-tests','unit-tests']},['DECISION_COMMAND_DENIED']],
    [{limits:{maxRepairs:2,maxReviews:1},persistentWorker:true},['DECISION_REPAIR_LIMIT']],
    [{limits:{maxRepairs:0,maxReviews:2}},['DECISION_REVIEW_LIMIT']],
    [{limits:{maxRepairs:0,maxReviews:0}},['DECISION_REVIEW_LIMIT']],
    [{limits:{maxRepairs:1,maxReviews:2},persistentWorker:false},['DECISION_INCONSISTENT']],
    [{persistentWorker:true},['DECISION_INCONSISTENT','DECISION_PERSISTENT_DENIED'].slice(0,1)],
    [{commandNetwork:true},['CAPABILITY_NOT_IMPLEMENTED']],
    [{key:'Bad Key'},['DECISION_TASK_KEY_INVALID']],
    [{dependsOn:['ghost']},['DECISION_DEPENDENCY_INVALID']],
    [{dependsOn:['fix-duration']},['DECISION_DEPENDENCY_INVALID']],
  ];
  for(const [over,expected] of cases)assert.deepEqual(codes(validateCeoDecision(plan(proposal(over)),g,empty)),expected.sort(),JSON.stringify(over));
  // Persistent sessions need the grant's own capability, not the decision's say-so.
  const noPersist=validateNativeGrant(grantValue(g=>{g.capabilities.persistentWorkerSessions=false;}));
  assert.deepEqual(codes(validateCeoDecision(plan(proposal({limits:{maxRepairs:1,maxReviews:2},persistentWorker:true})),noPersist,empty)),['DECISION_PERSISTENT_DENIED']);
  // Several tasks: unique keys, no overlapping ownership, acyclic dependencies, budgets summed over every planned session.
  const a=proposal({key:'a',scope:{paths:['src/a.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1000}}),b=proposal({key:'b',dependsOn:['a'],scope:{paths:['src/b.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1000}});
  assert(validateCeoDecision(plan(a,b),g,empty).ok);
  assert.deepEqual(codes(validateCeoDecision(plan(a,{...b,key:'a'}),g,empty)),['DECISION_DEPENDENCY_INVALID','DECISION_SCOPE_OVERLAP'].filter(x=>x!=='DECISION_SCOPE_OVERLAP').concat(['DECISION_TASK_DUPLICATE']).sort());
  assert.deepEqual(codes(validateCeoDecision(plan({...a,dependsOn:['b']},b),g,empty)),['DECISION_DEPENDENCY_INVALID']);
  assert.deepEqual(codes(validateCeoDecision(plan(a,{...b,scope:{...b.scope,paths:['src/*.mjs']}}),g,empty)),['DECISION_PROTECTED_PATH','DECISION_SCOPE_OVERLAP'],'src/*.mjs cannot be shown to avoid src/secret/**');
  const many=Array.from({length:5},(_,i)=>proposal({key:'t'+i,scope:{paths:['src/f'+i+'.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1}}));
  assert.deepEqual(codes(validateCeoDecision(plan(...many),g,empty)),['DECISION_BUDGET_EXCEEDED'],'5 tasks > maxTasks 4 and 10 sessions');
  assert.deepEqual(codes(validateCeoDecision(plan(proposal()),g,{...empty,taskSessionsCommitted:9})),['DECISION_BUDGET_EXCEEDED'],'committed sessions count');
  assert.equal(proposalSessionCap(proposal({limits:{maxRepairs:1,maxReviews:2}})),4);
});

test('follow-ups, completion and duplicates are judged against the durable ledger',()=>{
  const g=validateNativeGrant(grantValue());
  const ledger=(status:LedgerView['tasks'][number]['status'],more:LedgerView['tasks']=[]):LedgerView=>({tasks:[{key:'fix-duration',status,paths:['src/**'],deletePaths:[],dependsOn:[],followUpOf:null,sessionCap:2,sessionsSpent:2},...more],taskSessionsCommitted:2,ceoSessionsUsed:1});
  const follow=(over:Partial<TaskProposal>={}):CeoDecision=>({kind:'follow_up',summary:'Retry.',tasks:[],followUp:{of:'fix-duration',task:proposal({key:'fix-duration-2',...over})},escalation:null});
  assert(validateCeoDecision(follow(),g,ledger('rejected')).ok,'a rejected task may be followed up inside its own scope');
  assert.deepEqual(codes(validateCeoDecision(follow(),g,ledger('accepted'))),['DECISION_FOLLOW_UP_DENIED']);
  assert.deepEqual(codes(validateCeoDecision(follow(),g,ledger('running'))),['DECISION_FOLLOW_UP_DENIED']);
  assert.deepEqual(codes(validateCeoDecision(follow({scope:{paths:['test/unit.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1}}),g,ledger('rejected'))),['DECISION_SCOPE_DENIED']);
  assert.deepEqual(codes(validateCeoDecision({...follow(),followUp:{of:'ghost',task:proposal({key:'x'})}},g,ledger('rejected'))),['DECISION_FOLLOW_UP_DENIED','DECISION_SCOPE_OVERLAP']);
  const second=ledger('rejected',[{key:'fix-duration-2',status:'rejected',paths:['src/**'],deletePaths:[],dependsOn:[],followUpOf:'fix-duration',sessionCap:2,sessionsSpent:2}]);
  assert.deepEqual(codes(validateCeoDecision({...follow({key:'fix-duration-3'}),followUp:{of:'fix-duration-2',task:proposal({key:'fix-duration-3'})}},g,second)),['DECISION_FOLLOW_UP_LIMIT']);
  assert.deepEqual(codes(validateCeoDecision(plan(proposal()),g,ledger('rejected'))),['DECISION_TASK_DUPLICATE'],'a key is used once, ever');
  const complete:CeoDecision={kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null};
  assert(validateCeoDecision(complete,g,ledger('accepted')).ok);
  assert.deepEqual(codes(validateCeoDecision(complete,g,ledger('queued'))),['DECISION_COMPLETE_DENIED']);
  assert.deepEqual(codes(validateCeoDecision(complete,g,empty)),['DECISION_COMPLETE_DENIED']);
  assert(validateCeoDecision({kind:'escalate',summary:'Need scope.',tasks:[],followUp:null,escalation:{needs:['scope'],question:'May I edit lib/?'}},g,empty).ok);
});

// ---- N5.3: grant ledger and native execution, with fake sessions (no CLI, no provider, no quota spent) ----
const fakeSessions=(steps:{act?:(ws:string)=>void;message?:string}[],calls:NativeSessionRequest[])=>async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{
  calls.push(request);const step=steps[calls.length-1]??{};const ws=request.sandbox.workspace;
  const collector=new NativeEventCollector(ws,{transientErrorLimit:request.transientErrorLimit,rawFinalMessageBytes:request.rawFinalMessageBytes});
  const thread=request.resumeThreadId??(request.profile==='review'?randomUUID():WT);step.act?.(ws);
  for(const l of [{type:'thread.started',thread_id:thread},{type:'turn.started'},{type:'item.completed',item:{id:'m1',type:'agent_message',text:step.message??'Done.'}},
    {type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:0,output_tokens:10,reasoning_output_tokens:0}}])collector.line(JSON.stringify(l));
  request.onThread?.(thread);
  return {evidence:collector.finish(0,null),durationMs:3,closed:true,processes:null,...(request.rawFinalMessageBytes?{rawFinalMessage:collector.rawFinalMessage}:{})};
};
const quota=(used:number):QuotaSnapshot[]=>[{provider:'codex',capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok',source:'test',
  windows:[{id:'primary',usedPercent:used,resetsAt:new Date(Date.now()+3600000).toISOString(),windowMinutes:300,informational:false}]}];
function world(){
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const root=fs.mkdtempSync(path.join(PROJECT,'.state','tests','native-grant-')),project=path.join(root,'project'),source=path.join(root,'source');
  fs.mkdirSync(project);fs.cpSync(FIXTURE,source,{recursive:true});
  const executable=path.join(root,'fake-codex.exe');fs.writeFileSync(executable,'not a real binary');
  recordQualification(project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'e'});
  const calls:NativeSessionRequest[]=[];
  const state=new NativeGrantState(path.join(root,'grant'));
  const grantId=state.submit(grantValue(g=>{g.repository.source=source;g.scope.protectedPaths=['src/secret/**'];}),{actor:'user',reference:'approval-1'});
  let quotaReads=0;
  const runtime=(steps:{act?:(ws:string)=>void;message?:string}[],over:Partial<GrantTaskRuntime>={}):GrantTaskRuntime=>({project,config:structuredClone(defaults),executable,
    tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[[],[],[],[]],reviewer:[[],[],[],[]]},session:fakeSessions(steps,calls),
    observe:async e=>({executable:e,version:'9.9.9',sha256:A}),quota:async()=>{quotaReads++;return quota(20);},toolchainReady:true,
    conformance:()=>({passed:true,profile:'native-workspace',cliSha256:A,createdAt:new Date(Date.now()-86400000).toISOString()}),
    verifyRun:async command=>{const r=spawnSync(command.argv[0],command.argv.slice(1),{cwd:calls.at(-1)!.sandbox.workspace,env:{SystemRoot:process.env.SystemRoot},encoding:'utf8'});return {exitCode:r.status,failure:null,durationMs:1};},...over});
  const decide=(decision:CeoDecision|string)=>{const key=state.reserveCeoSession(grantId,'gpt-6.1-sol','low');return state.admitDecision(grantId,key,typeof decision==='string'?decision:JSON.stringify(decision));};
  return {root,project,source,calls,state,grantId,runtime,decide,quotaReads:()=>quotaReads,clean:()=>{state.close();removeTree(root);}};
}
const within=async(body:(w:ReturnType<typeof world>)=>Promise<void>)=>{const w=world();try{await body(w);}finally{w.clean();}};
const kinds=(w:ReturnType<typeof world>)=>(w.state.store.db.prepare('SELECT kind FROM actions ORDER BY seq').all() as {kind:string}[]).map(r=>r.kind);

test('grants are admitted once at Host ingress and stored immutably',()=>within(async w=>{
  assert.equal(w.state.submit(grantValue(g=>{g.repository.source=w.source;g.scope.protectedPaths=['src/secret/**'];}),{actor:'user',reference:'approval-1'}),w.grantId,'idempotent per approval');
  assert.throws(()=>w.state.submit(grantValue(g=>{g.repository.source=w.source;}),{actor:'user',reference:'approval-1'}),code('USER_GRANT_CONFLICT'));
  assert.throws(()=>w.state.submit(grantValue(),{actor:'ceo',reference:'x'} as any),code('USER_GRANT_REQUIRED'));
  for(const sql of ["UPDATE native_grants SET payload_json='{}'","DELETE FROM native_grants","UPDATE native_admissions SET grant_id='x'"])assert.throws(()=>w.state.store.db.exec(sql),/immutable/);
}));

test('only a validated decision of a reserved CEO session creates tasks; rejected decisions are recorded and create nothing',()=>within(async w=>{
  assert.throws(()=>w.state.admitDecision(w.grantId,randomUUID(),JSON.stringify(plan(proposal()))),code('CEO_SESSION_UNKNOWN'));
  assert.throws(()=>w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','high'),code('MODEL_SCOPE_DENIED'));
  const rejected=w.decide(plan(proposal({scope:{paths:['**'],deletePaths:[],maxFiles:1,maxTotalBytes:1}})));
  assert.deepEqual({accepted:rejected.accepted,tasks:rejected.taskIds.length},{accepted:false,tasks:0});assert(rejected.violations.some(v=>v.code==='DECISION_PROTECTED_PATH'));
  const garbage=w.decide('{"kind":"plan","kind":"complete"}');assert.equal(garbage.parseCode,'DECISION_DUPLICATE_KEY');
  const ok=w.decide(plan(proposal()));assert(ok.accepted&&ok.taskIds.length===1);
  assert.throws(()=>w.decide(plan(proposal())),code('CEO_BUDGET_EXHAUSTED'),'three CEO sessions, never refunded, even for rejected decisions');
  const key=(w.state.store.db.prepare("SELECT session_key FROM native_ceo_sessions WHERE state='completed' LIMIT 1").get() as any).session_key;
  assert.throws(()=>w.state.admitDecision(w.grantId,key,JSON.stringify(plan(proposal({key:'again'})))),code('DECISION_ALREADY_RECORDED'));
  assert.deepEqual(kinds(w).filter(k=>k.startsWith('native.')),['native.grant_accepted','native.ceo_session_reserved','native.decision_rejected','native.ceo_session_reserved','native.decision_rejected',
    'native.ceo_session_reserved','native.decision_accepted','native.task_created']);
  for(const sql of ["UPDATE native_tasks SET payload_json='{}'","DELETE FROM native_tasks","UPDATE native_decisions SET accepted=1","DELETE FROM native_ceo_sessions"])assert.throws(()=>w.state.store.db.exec(sql),/immutable|refunded/);
  assert(w.state.store.verifyAudit().valid);
}));

test('a bound task runs once under the production preflight, is verified by the Host and is accounted durably',()=>within(async w=>{
  const {taskIds:[taskId]}=w.decide(plan(proposal()));
  assert.equal(w.state.nextAction(w.grantId,{ceoAvailable:false}).kind,'task','validated tasks run without a CEO');
  const out=await executeGrantTask(w.state,w.grantId,taskId,w.runtime([{act:fixIt},{message:approve}]));
  assert.deepEqual({state:out.state,status:out.report?.status,verify:out.verifyValid,preflight:out.preflight,sessions:w.calls.length},{state:'accepted',status:'accepted',verify:true,preflight:'passed',sessions:2});
  assert.deepEqual(w.calls.map(c=>c.profile??'workspace'),['workspace','review']);
  const actions=kinds(w),gate=actions.indexOf('preflight.decision'),claim=actions.indexOf('native.grant_task_claimed');
  assert(gate>=0&&claim>gate&&actions.at(-1)==='native.grant_task_finished','decision audited before the claim; result recorded');
  const decision=JSON.parse((w.state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.decision'").get() as any).detail_json);
  assert.deepEqual({passed:decision.passed,req:decision.requirement,planned:decision.checks.find((c:any)=>c.id==='quota').detail.plannedSessions},{passed:true,req:'native-production-task',planned:2});
  // Both ledgers name each other: the task's own ledger records the grant binding.
  const taskLedger=new DatabaseSync(path.join(nativeTaskRoot(w.state.tasksRoot,taskId),'.state','orchestrator.sqlite'),{readOnly:true});
  try{const started=JSON.parse((taskLedger.prepare("SELECT detail_json FROM actions WHERE kind='native.task'").get() as any)?.detail_json??'null');
    assert.equal(started?.binding?.bindingSha256,w.state.tasks(w.grantId)[0].binding);}finally{taskLedger.close();}
  assert(verifyReviewedTask(w.state.tasksRoot,taskId).valid);
  await assert.rejects(executeGrantTask(w.state,w.grantId,taskId,w.runtime([])),code('NATIVE_ALREADY_RUN'));
  assert.throws(()=>w.state.store.db.exec(`UPDATE native_task_state SET state='queued' WHERE task_id='${taskId}'`),/never runs twice/);
  const report=nativeGrantReport(w.state,w.grantId);
  assert.deepEqual({tasks:report.tasks.map(t=>t.state),committed:report.budgets.taskSessions.committed,live:report.liveAccepted,audit:report.audit.valid},{tasks:['accepted'],committed:2,live:false,audit:true});
  assert(w.state.nextAction(w.grantId,{ceoAvailable:false}).kind==='wait'&&(w.state.nextAction(w.grantId,{ceoAvailable:false}) as any).code==='CEO_UNAVAILABLE','no substitute for the CEO');
  assert.equal(w.state.nextAction(w.grantId,{ceoAvailable:true}).kind,'ceo');
  const done=w.decide({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});assert(done.accepted);assert.equal(w.state.state(w.grantId).state,'completed');
}));

test('a failed production preflight starts no session and leaves the task queued; quota pauses, anything else blocks',()=>within(async w=>{
  const {taskIds:[taskId]}=w.decide(plan(proposal()));
  const paused=await executeGrantTask(w.state,w.grantId,taskId,w.runtime([{act:fixIt},{message:approve}],{quota:async()=>quota(95)}));
  assert.deepEqual({state:paused.state,failures:paused.failures,calls:w.calls.length,grant:w.state.state(w.grantId).state},{state:'queued',failures:['PREFLIGHT_QUOTA_INELIGIBLE'],calls:0,grant:'waiting_quota'});
  assert.equal(w.state.nextAction(w.grantId,{ceoAvailable:true}).kind,'wait');
  // At 75% used the grant's 20% reserve admits one session but not two.
  w.state.setState(w.grantId,'active',null);
  const reserve=await executeGrantTask(w.state,w.grantId,taskId,w.runtime([],{quota:async()=>quota(75)}));assert.deepEqual(reserve.failures,['PREFLIGHT_QUOTA_INELIGIBLE']);
  w.state.setState(w.grantId,'active',null);
  const unqualified=await executeGrantTask(w.state,w.grantId,taskId,w.runtime([],{observe:async e=>({executable:e,version:'9.9.9',sha256:'b'.repeat(64)})}));
  assert(unqualified.failures.includes('PREFLIGHT_PROVIDER_UNQUALIFIED')&&w.calls.length===0);assert.equal(w.state.state(w.grantId).state,'blocked');
  await assert.rejects(executeGrantTask(w.state,w.grantId,taskId,w.runtime([])),code('GRANT_NOT_ACTIVE'));
  w.state.setState(w.grantId,'active',null);
  for(const over of [{conformance:()=>null},{toolchainReady:false},{conformance:()=>({passed:true,profile:'native-review',cliSha256:A,createdAt:new Date().toISOString()})}] as Partial<GrantTaskRuntime>[]){
    const r=await executeGrantTask(w.state,w.grantId,taskId,w.runtime([],over));assert.equal(r.preflight,'failed');w.state.setState(w.grantId,'active',null);}
  assert.equal(w.calls.length,0);assert.equal(w.state.tasks(w.grantId)[0].state,'queued');
  const decisions=(w.state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.decision'").all() as any[]).map(r=>JSON.parse(r.detail_json).passed);
  assert.deepEqual(decisions,[false,false,false,false,false,false],'every decision audited');
  await assert.rejects(executeGrantTask(w.state,w.grantId,taskId,w.runtime([],{provider:{kind:'live'}})),code('CAPABILITY_NOT_IMPLEMENTED'));
}));

test('tampering, dependencies and crashes fail closed; recovery never runs a task again',()=>within(async w=>{
  const a=proposal({key:'a',scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:100000}});
  const b=proposal({key:'b',dependsOn:['a'],scope:{paths:['test/extra.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1000}});
  const {taskIds:[ta,tb]}=w.decide(plan(a,b));
  await assert.rejects(executeGrantTask(w.state,w.grantId,tb,w.runtime([])),code('DEPENDENCY_BLOCKED'));
  // Simulated crash after the claim: the task is running, nothing finished it.
  w.state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=?").run(ta);
  assert.deepEqual(w.state.nextAction(w.grantId,{ceoAvailable:true}),{kind:'wait',code:'TASK_RUNNING'});
  const rec=recoverNativeGrant(w.state,w.grantId);assert.deepEqual(rec.interrupted,[ta]);
  await assert.rejects(executeGrantTask(w.state,w.grantId,ta,w.runtime([])),code('NATIVE_ALREADY_RUN'));
  const view=w.state.ledgerView(w.grantId);assert.equal(view.taskSessionsCommitted,0+2,'interrupted with no ledger spends 0; b stays reserved');
  // A follow-up for the interrupted task is the only way to retry it.
  const f=w.decide({kind:'follow_up',summary:'Retry a.',tasks:[],followUp:{of:'a',task:{...a,key:'a-retry'}},escalation:null});assert(f.accepted,JSON.stringify(f.violations));
  // Tamper with a stored task: the binding no longer verifies and nothing runs.
  w.state.store.db.exec('DROP TRIGGER native_tasks_no_update');
  w.state.store.db.prepare('UPDATE native_tasks SET payload_json=replace(payload_json,?,?) WHERE task_id=?').run('"maxFiles":1','"maxFiles":9',f.taskIds[0]);
  await assert.rejects(executeGrantTask(w.state,w.grantId,f.taskIds[0],w.runtime([{act:fixIt},{message:approve}])),code('TASK_BINDING_INVALID'));
  assert.equal(w.calls.length,0);
  const reserved=w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low');
  assert.deepEqual(recoverNativeGrant(w.state,w.grantId).ceoUnknown,[reserved],'a CEO session with no recorded decision is unknown, not retried');
}));

test('an escalation pauses the grant for the user; a completed grant accepts nothing more',()=>within(async w=>{
  const e=w.decide({kind:'escalate',summary:'Out of scope.',tasks:[],followUp:null,escalation:{needs:['scope'],question:'May I edit lib/?'}});
  assert(e.accepted);assert.deepEqual(w.state.state(w.grantId),{state:'waiting_user_authority',code:'CEO_ESCALATION',notBefore:null});
  assert.throws(()=>w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low'),code('GRANT_NOT_ACTIVE'));
  assert.deepEqual(w.state.nextAction(w.grantId,{ceoAvailable:true}),{kind:'wait',code:'CEO_ESCALATION'});
}));
