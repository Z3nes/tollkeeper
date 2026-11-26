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
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {applyRun,inspectApplyRun,sha256} from '../src/native/apply.ts';
import {DECISION_IDENTIFIER,parseCeoDecision,validateCeoDecision} from '../src/native/ceo-decision.ts';
import type {CeoDecision,TaskProposal} from '../src/native/ceo-decision.ts';
import {buildCeoPrompt} from '../src/native/ceo-prompt.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import type {GrantLoopRuntime} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import type {GrantTaskRuntime} from '../src/native/grant-runner.ts';
import {verifyNativeGrant} from '../src/native/grant-verify.ts';
import {hashFile,removeTree} from '../src/native/manifest.ts';
import {runOvernight} from '../src/native/overnight.ts';
import {addQueueItem,listQueueItems} from '../src/native/overnight-queue.ts';
import {summarizeRoleAvailability} from '../src/native/quota-policy.ts';
import {createRunGrant} from '../src/native/run-project.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test','fixtures','native-target.solution.json'),'utf8')) as {path:string;content:string};
const A='a'.repeat(64),WT='01a1da7d-1a3d-7dc3-b35e-2bfa84db4329';
const fixIt=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const approve=JSON.stringify({verdict:'approve',summary:'Correct and minimal.',findings:[]});
const complete=JSON.stringify({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});

function multiProviderGrant(source:string,over:(g:NativeGrant)=>void=()=>{}):NativeGrant {
  const g=createRunGrant(source,'Fix the bug that makes the duration tests fail.',[],{commands:['node --test'],rule:'explicit'},{
    catalog:defaults.modelCatalog.codex,
    claudeCatalog:defaults.modelCatalog.claude,
    ceoModel:defaults.models.codex,
    claudeCeoModel:defaults.models.claude,
    ceoEffort:'medium',
    roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
  });
  over(g);
  return g;
}

function proposal(over:Partial<TaskProposal>={}):TaskProposal {
  return {
    key:'fix-duration',
    objective:'Fix the seconds remainder calculation in src/duration.mjs.',
    dependsOn:[],
    scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:4096},
    worker:{model:'gpt-6.1-sol',effort:'low'},
    review:{model:'sonnet',effort:'low',objective:'Verify the fix and tests.'},
    verification:['verify'],
    limits:{maxRepairs:0,maxReviews:1},
    persistentWorker:false,
    commandNetwork:false,
    rationale:'Single-file fix with independent cross-provider review.',
    ...over,
  };
}

const plan=(...tasks:TaskProposal[]):string=>JSON.stringify({kind:'plan',summary:'Fix duration bug.',tasks,followUp:null,escalation:null} satisfies CeoDecision);

function world(over:(g:NativeGrant)=>void=()=>{}) {
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const root=fs.mkdtempSync(path.join(PROJECT,'.state','tests','ceo-reg-')),project=path.join(root,'project'),source=path.join(root,'source');
  fs.mkdirSync(project);fs.cpSync(FIXTURE,source,{recursive:true});
  const executable=path.join(root,'fake-codex.exe');fs.writeFileSync(executable,'not a real binary');
  const claudeExecutable=path.join(root,'fake-claude.exe');fs.writeFileSync(claudeExecutable,'not a real binary');
  recordQualification(project,'codex',{version:'9.9.9',sha256:A,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'e'});
  recordQualification(project,'claude',{version:'2.1.322',sha256:A,surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'e'});
  const state=new NativeGrantState(path.join(root,'grant'));
  const grant=multiProviderGrant(source,over);
  const grantId=state.submit(grant,{actor:'user',reference:'approval-'+randomUUID()});
  const requests:NativeSessionRequest[]=[],ceo:(string|((r:NativeSessionRequest)=>string))[]=[],workers:{act?:(ws:string)=>void}[]=[],reviewers:string[]=[];
  const session=async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{
    requests.push(request);
    const kind=request.profile==='ceo'?'ceo':request.profile==='review'?'review':'worker';
    let message='Done.';
    if(kind==='ceo'){const s=ceo.shift()??complete;message=typeof s==='function'?s(request):s;}
    else if(kind==='review')message=reviewers.shift()??approve;
    else{const s=workers.shift()??{};s.act?.(request.sandbox.workspace);}
    const c=new NativeEventCollector(request.sandbox.workspace,{transientErrorLimit:request.transientErrorLimit,rawFinalMessageBytes:request.rawFinalMessageBytes});
    const thread=request.resumeThreadId??(kind==='worker'?WT:randomUUID());
    for(const l of [{type:'thread.started',thread_id:thread},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text:message}},
      {type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])c.line(JSON.stringify(l));
    request.onThread?.(thread);
    return {provider:request.provider??'codex',evidence:c.finish(0,null),durationMs:1,closed:true,processes:null,...(request.rawFinalMessageBytes?{rawFinalMessage:c.rawFinalMessage}:{})};
  };
  const quota=async():Promise<QuotaSnapshot[]>=>['codex','claude'].map(provider=>({
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:new Date().toISOString(),
    updatedAt:new Date().toISOString(),
    status:'ok' as const,
    source:'test',
    windows:[{id:'primary',usedPercent:15,resetsAt:new Date(Date.now()+3600000).toISOString(),windowMinutes:300,informational:false}],
  }));
  const task:GrantTaskRuntime={
    project,config:structuredClone(defaults),executable,claudeExecutable,
    tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[[],[],[],[]],reviewer:[[],[],[],[]]},
    session,observe:async e=>({executable:e,version:e===claudeExecutable?'2.1.322':'9.9.9',sha256:A}),
    quota,toolchainReady:true,
    conformance:()=>({passed:true,profile:'native-workspace',cliSha256:A,createdAt:new Date(Date.now()-86400000).toISOString()}),
    verifyRun:async command=>{
      const ws=[...requests].reverse().find(r=>r.profile!=='ceo')!.sandbox.workspace;
      const r=spawnSync(command.argv[0],command.argv.slice(1),{cwd:ws,env:{SystemRoot:process.env.SystemRoot},encoding:'utf8'});
      return {exitCode:r.status,failure:null,durationMs:1};
    },
  };
  const runtime=():GrantLoopRuntime=>({
    task,
    ceo:{
      available:true,providerName:'codex',model:'gpt-6.1-sol',effort:'medium',executable,
      tools:{node:process.execPath,git:null,gitRoot:null},
      provider:{kind:'scripted',scripts:[]},session,
      conformance:()=>({passed:true,profile:'native-ceo',cliSha256:A,createdAt:new Date(Date.now()-86400000).toISOString()}),
    },
  });
  let closed=false;
  const verify=()=>{if(!closed)state.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');return verifyNativeGrant(state.root,grantId);};
  return {root,project,source,grant,state,grantId,requests,ceo,workers,reviewers,runtime,verify,clean:()=>{if(!closed){state.close();closed=true;}removeTree(root);}};
}

const within=async(body:(w:ReturnType<typeof world>)=>Promise<void>,over?:(g:NativeGrant)=>void)=>{
  const w=world(over);
  try{await body(w);}finally{w.clean();}
};

// 1. Offline reproduction with fixture decisions + detailed parse violations
test('reproduces DECISION_IDENTIFIER_INVALID on provider-qualified model ids and reports field path, value and allowed list',()=>{
  const grant=multiProviderGrant(FIXTURE);

  const badReviewer=parseCeoDecision(plan(proposal({review:{model:'claude/sonnet',effort:'low',objective:null}})),grant);
  assert.equal(badReviewer.ok,false);
  if(!badReviewer.ok){
    assert.equal(badReviewer.code,'DECISION_IDENTIFIER_INVALID');
    assert.equal(badReviewer.violations.length,1);
    assert.match(badReviewer.violations[0].detail,/tasks\[0\]\.review\.model/);
    assert.match(badReviewer.violations[0].detail,/"claude\/sonnet"/);
    assert.match(badReviewer.violations[0].detail,/sonnet/);
  }

  const badWorker=parseCeoDecision(plan(proposal({worker:{model:'codex/gpt-6.1-sol',effort:'low'}})),grant);
  assert.equal(badWorker.ok,false);
  if(!badWorker.ok){
    assert.equal(badWorker.code,'DECISION_IDENTIFIER_INVALID');
    assert.match(badWorker.violations[0].detail,/tasks\[0\]\.worker\.model/);
    assert.match(badWorker.violations[0].detail,/"codex\/gpt-6\.1-sol"/);
    assert.match(badWorker.violations[0].detail,/gpt-6\.1-sol/);
  }

  const badCommand=parseCeoDecision(plan(proposal({verification:['npm test']})),grant);
  assert.equal(badCommand.ok,false);
  if(!badCommand.ok){
    assert.equal(badCommand.code,'DECISION_IDENTIFIER_INVALID');
    assert.match(badCommand.violations[0].detail,/tasks\[0\]\.verification\[0\]/);
    assert.match(badCommand.violations[0].detail,/"npm test"/);
    assert.match(badCommand.violations[0].detail,/verify/);
  }

  const badKey=parseCeoDecision(plan(proposal({key:'fix/duration'})),grant);
  assert.equal(badKey.ok,false);
  if(!badKey.ok){
    assert.equal(badKey.code,'DECISION_IDENTIFIER_INVALID');
    assert.match(badKey.violations[0].detail,/tasks\[0\]\.key/);
    assert.match(badKey.violations[0].detail,/"fix\/duration"/);
  }

  // Secret-like offending value must NOT leak the raw value or "[REDACTED]" into violations
  const badSecret=parseCeoDecision(plan(proposal({worker:{model:'sk-proj-synthetic0123456789',effort:'low'}})),grant);
  assert.equal(badSecret.ok,false);
  if(!badSecret.ok){
    assert.equal(badSecret.code,'DECISION_IDENTIFIER_INVALID');
    assert.match(badSecret.violations[0].detail,/tasks\[0\]\.worker\.model/);
    assert(!badSecret.violations[0].detail.includes('sk-proj-synthetic'));
    assert(!badSecret.violations[0].detail.includes('[REDACTED]'));
  }
});

// 2. Every identifier shown in the CEO prompt passes the decision parser and validator
test('every model, effort and verification identifier shown in the CEO prompt passes parseCeoDecision and validateCeoDecision',()=>{
  const grant=createRunGrant(FIXTURE,'Fix the bug that makes the duration tests fail.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:defaults.modelCatalog.codex,
    claudeCatalog:defaults.modelCatalog.claude,
    ceoModel:defaults.models.codex,
    claudeCeoModel:defaults.models.claude,
    ceoEffort:'medium',
    roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
  });
  const now=Date.parse('2026-11-22T10:52:46.000Z');
  const snapshots:QuotaSnapshot[]=['codex','claude'].map(provider=>({
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:new Date(now).toISOString(),
    updatedAt:new Date(now).toISOString(),
    status:'ok',
    source:'oauth',
    windows:[
      {id:'primary',usedPercent:15,resetsAt:new Date(now+3*3600_000).toISOString(),windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:70,resetsAt:new Date(now+4*86400_000).toISOString(),windowMinutes:10080,informational:false},
    ],
  }));
  const availability=summarizeRoleAvailability({worker:'auto',reviewer:'auto'},snapshots,structuredClone(defaults),{
    now,
    qualifiedWorker:{codex:true,claude:true},
    qualifiedReviewer:{codex:true,claude:true},
  });
  const prompt=buildCeoPrompt({
    grant,
    grantSha256:A,
    ceoSession:{slot:1,max:4},
    budgets:{tasks:{used:0,max:3},taskSessions:{committed:0,max:12}},
    tasks:[],
    decisions:[],
    layout:{experiment:'D:\\exp',repository:'D:\\repo'},
    userNotes:[],
    ceoProvider:'codex',
    providerAvailability:availability,
  });

  // Extract THE GRANT JSON block and CURRENTLY ELIGIBLE PROVIDERS JSON block from the prompt
  const extractJson=(heading:string)=>{
    const idx=prompt.indexOf(heading);
    assert(idx>=0,'missing heading '+heading);
    const start=prompt.indexOf('{',idx);
    let depth=0,end=-1;
    for(let i=start;i<prompt.length;i++){
      if(prompt[i]==='{')depth++;
      else if(prompt[i]==='}'){depth--;if(depth===0){end=i+1;break;}}
    }
    assert(end>start,'unclosed JSON under '+heading);
    return JSON.parse(prompt.slice(start,end));
  };

  const grantJson=extractJson('THE GRANT (authoritative');
  const availJson=extractJson('CURRENTLY ELIGIBLE PROVIDERS');

  // Verify the prompt never prints provider-qualified model names like "claude/sonnet" or "codex/gpt-6.1-sol"
  assert(!prompt.includes('claude/sonnet'));
  assert(!prompt.includes('codex/gpt-6.1-sol'));
  assert.deepEqual(availJson.worker.preferredModels,['gpt-6.1-sol']);
  assert.deepEqual(availJson.reviewer.preferredModels,['sonnet','opus']);

  const commandIds:string[]=grantJson.verificationCommands.map((c:any)=>c.id);
  const workerEntries:{model:string;efforts:string[]}[]=grantJson.models.worker;
  const reviewerEntries:{model:string;efforts:string[]}[]=grantJson.models.reviewer;
  const availModels=[...availJson.worker.preferredModels,...availJson.worker.eligibleModels,...availJson.reviewer.preferredModels,...availJson.reviewer.eligibleModels];

  // Every identifier shown in either section must match DECISION_IDENTIFIER
  for(const id of [...commandIds,...grantJson.requiredCommands,...availModels,...workerEntries.map(e=>e.model),...reviewerEntries.map(e=>e.model)]){
    assert(DECISION_IDENTIFIER.test(id),`Prompt identifier must pass DECISION_IDENTIFIER: ${id}`);
  }

  // Every worker + reviewer model/effort combination shown in the prompt must pass parseCeoDecision AND validateCeoDecision
  const emptyLedger={tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:1};
  for(const w of workerEntries){
    for(const we of w.efforts){
      for(const r of reviewerEntries){
        for(const re of r.efforts){
          const raw=plan(proposal({
            worker:{model:w.model,effort:we as any},
            review:{model:r.model,effort:re as any,objective:null},
            verification:commandIds,
          }));
          const parsed=parseCeoDecision(raw,grant);
          assert.equal(parsed.ok,true,`parseCeoDecision failed for worker=${w.model}/${we} reviewer=${r.model}/${re}`);
          if(parsed.ok){
            const validated=validateCeoDecision(parsed.decision,grant,emptyLedger);
            assert.equal(validated.ok,true,`validateCeoDecision failed for worker=${w.model}/${we} reviewer=${r.model}/${re}`);
          }
        }
      }
    }
  }
});

// 3. Parse rejection feedback appears in the next CEO prompt ("Your previous decision was rejected: ...")
test('parse rejection details appear in the next CEO prompt so the CEO fixes it on the next turn',()=>within(async w=>{
  let secondPrompt='';
  w.ceo.push(
    plan(proposal({review:{model:'claude/sonnet',effort:'low',objective:null}})),
    r=>{secondPrompt=r.prompt;return plan(proposal({review:{model:'sonnet',effort:'low',objective:null}}));},
    complete,
  );
  w.workers.push({act:fixIt});
  w.reviewers.push(approve);

  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.equal(out.stopped.kind,'completed');
  assert.equal(out.state.state,'completed');
  assert.match(secondPrompt,/Your previous decision was rejected:/);
  assert.match(secondPrompt,/tasks\[0\]\.review\.model/);
  assert.match(secondPrompt,/"claude\/sonnet"/);
  assert.match(secondPrompt,/sonnet/);
}));

// 4. Repeated identical parse and validation rejections stop after 2 attempts
test('two identical consecutive CEO parse rejections stop the grant without spending a 3rd session',()=>within(async w=>{
  const bad=plan(proposal({review:{model:'claude/sonnet',effort:'low',objective:null}}));
  w.ceo.push(bad,bad,plan(proposal()),complete);
  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.equal(w.requests.length,2,'must stop after 2 identical parse rejections');
  assert.deepEqual(out.stopped,{kind:'error',code:'DECISION_IDENTIFIER_INVALID'});
  assert.equal(out.state.state,'blocked');
  const repeated=w.state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.grant_repeated_failure'").all() as any[];
  assert.equal(repeated.length,1);
  assert.deepEqual(JSON.parse(repeated[0].detail_json),{grantId:w.grantId,role:'ceo',code:'DECISION_IDENTIFIER_INVALID',attempts:2});
}));

test('two identical consecutive CEO validation rejections stop the grant without spending a 3rd session',()=>within(async w=>{
  const bad=plan(proposal({worker:{model:'unknown-model',effort:'low'}}));
  w.ceo.push(bad,bad,plan(proposal()),complete);
  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.equal(w.requests.length,2,'must stop after 2 identical validation rejections');
  assert.deepEqual(out.stopped,{kind:'error',code:'DECISION_MODEL_DENIED'});
  assert.equal(out.state.state,'blocked');
  const repeated=w.state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.grant_repeated_failure'").all() as any[];
  assert.equal(repeated.length,1);
  assert.equal(JSON.parse(repeated[0].detail_json).code,'DECISION_MODEL_DENIED');
}));

// 5. Budget reservation: always keep 1 CEO session for the final decision; plan retries may not consume it
test('plan retries stop at maxCeoSessions - 1 so the final CEO session is reserved for post-task review',()=>within(async w=>{
  // 3 distinct invalid plans (so repeated-failure does not fire) with maxCeoSessions = 4
  w.ceo.push(
    plan(proposal({review:{model:'claude/sonnet',effort:'low',objective:null}})),
    '{"kind":"plan","kind":"complete"}',
    plan(proposal({worker:{model:'unknown-model',effort:'low'}})),
    plan(proposal()), // 4th would consume the reserved final slot -> must NOT run!
  );
  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.equal(w.requests.length,3,'plan retries must stop at maxCeoSessions - 1 (3 of 4)');
  assert.deepEqual(out.stopped,{kind:'wait',code:'CEO_BUDGET_EXHAUSTED'});
  assert.equal(out.state.state,'waiting_user_authority');
  assert.equal(w.state.tasks(w.grantId).length,0);
},g=>{g.limits.maxCeoSessions=4;}));

test('when the 3rd plan succeeds (out of 4 CEO sessions), the reserved 4th session runs for final CEO completion',()=>within(async w=>{
  w.ceo.push(
    plan(proposal({review:{model:'claude/sonnet',effort:'low',objective:null}})),
    '{"kind":"plan","kind":"complete"}',
    plan(proposal()),
    complete,
  );
  w.workers.push({act:fixIt});
  w.reviewers.push(approve);
  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.equal(out.stopped.kind,'completed');
  assert.equal(out.state.state,'completed');
  assert.equal(w.state.ledgerView(w.grantId).ceoSessionsUsed,4);
  const v=w.verify();
  assert.equal(v.valid,true,JSON.stringify(v.problems));
},g=>{g.limits.maxCeoSessions=4;}));

// 6. CEO budget exhausted AFTER accepted work -> completed_without_ceo_review + delivery stays applicable
test('when CEO budget is exhausted after accepted work, finishes with completed_without_ceo_review and passes ledger verification',()=>within(async w=>{
  // maxCeoSessions = 1: slot 1 plans, task is verified + reviewer-approved, then 0 CEO sessions remain
  w.ceo.push(plan(proposal()));
  w.workers.push({act:fixIt});
  w.reviewers.push(approve);

  const out=await driveGrant(w.state,w.grantId,w.runtime());
  assert.deepEqual(out.stopped,{kind:'completed_without_ceo_review',code:'CEO_BUDGET_EXHAUSTED'});
  assert.equal(out.state.state,'completed_without_ceo_review');
  assert.equal(out.state.code,'CEO_BUDGET_EXHAUSTED');
  assert.equal(w.state.tasks(w.grantId)[0].state,'accepted');
  const v=w.verify();
  assert.equal(v.valid,true,JSON.stringify(v.problems));

  // Calling driveGrant again on a completed_without_ceo_review grant does not start any new session
  const again=await driveGrant(w.state,w.grantId,w.runtime());
  assert.deepEqual(again.stopped,{kind:'completed_without_ceo_review',code:'CEO_BUDGET_EXHAUSTED'});
  assert.equal(w.requests.length,3,'only C, W, R ever ran');
},g=>{g.limits.maxCeoSessions=1;}));

test('apply.ts and overnight.ts keep completed_without_ceo_review deliveries available and report it in Turkish',async t=>{
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'ceo-reg-apply-'));
  t.after(()=>removeTree(root));

  const targetProj=path.join(root,'proj');
  const runsRoot=path.join(root,'runs');
  const ovRunsRoot=path.join(root,'ov-runs');
  const stateDir=path.join(root,'state');
  fs.mkdirSync(path.join(targetProj,'src'),{recursive:true});
  const targetFile=path.join(targetProj,'src','duration.mjs');
  fs.writeFileSync(targetFile,'export const s = 100;\n');
  const beforeHash=hashFile(targetFile).sha256;

  const runId='2026-11-22T12-00-00-000Z-NoCeo1';
  const runDir=path.join(runsRoot,runId);
  fs.mkdirSync(path.join(runDir,'delivery','files','src'),{recursive:true});
  const afterContent='export const s = 60;\n';
  const deliveryFile=path.join(runDir,'delivery','files','src','duration.mjs');
  fs.writeFileSync(deliveryFile,afterContent);
  const afterHash=hashFile(deliveryFile).sha256;
  const applyRecord=JSON.stringify([{path:'src/duration.mjs',kind:'modify',beforeSha256:beforeHash,afterSha256:afterHash,added:1,removed:1}])+'\n';
  fs.writeFileSync(path.join(runDir,'delivery','apply.json'),applyRecord);
  fs.writeFileSync(path.join(runDir,'delivery.patch'),'--- a/src/duration.mjs\n+++ b/src/duration.mjs\n@@ -1 +1 @@\n-export const s = 100;\n+export const s = 60;\n');
  fs.writeFileSync(path.join(runDir,'report.json'),JSON.stringify({
    outcome:'completed_without_ceo_review',
    code:'CEO_BUDGET_EXHAUSTED',
    passed:true,
    hostVerification:{passed:true,commands:[]},
    reviewerVerdict:'approve',
    projectPath:targetProj,
    deliverySha256:sha256(applyRecord),
    diffPath:`runs/native/${runId}/delivery.patch`,
  }));

  // 1) inspectApplyRun & applyRun allow completed_without_ceo_review deliveries
  const preview=inspectApplyRun(runsRoot,runId);
  assert.equal(preview.canApply,true);
  assert.equal(preview.errorCode,null);
  const applied=await applyRun(runsRoot,runId,{yes:true,show:()=>{},confirm:async()=>true});
  assert.equal(applied.applied,true);
  assert.equal(fs.readFileSync(targetFile,'utf8'),afterContent);

  // 2) overnight treats completed_without_ceo_review as completed delivery and explains in Turkish
  addQueueItem({project:targetProj,goal:'Fix duration.'},{stateDir,runsRoot,skipProjectValidation:true});
  const logs:string[]=[];
  const ov=await runOvernight({maxItems:1},new AbortController().signal,{
    stateDir,
    overnightRunsRoot:ovRunsRoot,
    config:structuredClone(defaults),
    onLog:line=>logs.push(line),
    keepAwake:async()=>({active:false,release:async()=>{}}),
    readQuota:async()=>['codex','claude'].map(provider=>({
      provider:provider as QuotaSnapshot['provider'],
      capturedAt:new Date().toISOString(),
      updatedAt:new Date().toISOString(),
      status:'ok',
      source:'test',
      windows:[{id:'primary',usedPercent:10,resetsAt:new Date(Date.now()+3600000).toISOString(),windowMinutes:300,informational:false}],
    })),
    runItem:async()=>({
      outcome:'completed_without_ceo_review',
      code:'CEO_BUDGET_EXHAUSTED',
      runDir,
      runId,
      grantId:'g-1',
      reportPath:path.join(runDir,'report.json'),
      diffPath:`runs/native/${runId}/delivery.patch`,
      resumeAfter:null,
      durationMs:1000,
      sessions:[],
      quotas:null,
    }),
  });
  assert.equal(ov.completedItems,1);
  assert.equal(ov.escalatedItems,0);
  assert.equal(listQueueItems(stateDir)[0].status,'completed');
  assert(logs.some(l=>l.includes('CEO son incelemesi olmadan')));
  const summaryMd=fs.readFileSync(ov.summaryPath,'utf8');
  assert.match(summaryMd,/completed_without_ceo_review/);
  assert.match(summaryMd,new RegExp(`npm start -- apply ${runId}`));
});
