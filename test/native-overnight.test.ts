// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import type {TestContext} from 'node:test';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import type {NativeProvider,QuotaSnapshot} from '../src/types.ts';
import {buildCeoPrompt} from '../src/native/ceo-prompt.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {acquireKeepAwake} from '../src/native/keep-awake.ts';
import {removeTree} from '../src/native/manifest.ts';
import {verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {
  MAX_WAIT_RECHECK_MS,
  computeUntilDeadline,
  readOvernightReport,
  runOvernight,
} from '../src/native/overnight.ts';
import type {OvernightRunContext,OvernightRunResult} from '../src/native/overnight.ts';
import {
  addQueueItem,
  clearQueue,
  formatQueueList,
  inspectGrantLedger,
  listQueueItems,
  loadOvernightQueue,
  removeQueueItem,
  updateQueueItem,
} from '../src/native/overnight-queue.ts';
import {
  OVERNIGHT_TASK_NAME,
  buildInstallSchtasksCommand,
  buildStatusSchtasksCommand,
  buildUninstallSchtasksCommand,
  installOvernightSchedule,
  renderScheduledRunnerCmd,
  statusOvernightSchedule,
  uninstallOvernightSchedule,
  validateHHMM,
} from '../src/native/overnight-scheduler.ts';
import {
  activeSimulatedQuota,
  evaluateProviderQuota,
  formatProviderSwitchesSection,
  formatSimulatedQuotaBanner,
  parseDurationMs,
  selectProviderForRole,
  summarizeRoleAvailability,
} from '../src/native/quota-policy.ts';
import {createRunGrant,parseNativeRunArgs} from '../src/native/run-project.ts';
import type {NativeSessionResult} from '../src/native/session.ts';
import {loadRegistry} from '../src/providers/versions.ts';
import {buildOvernightCommand} from '../scripts/launcher.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const BASE_NOW=Date.parse('2026-11-22T20:00:00.000Z');

function scratch(t:TestContext):string {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'native-overnight-test-'));
  t.after(()=>removeTree(root));
  return root;
}

function snap(
  provider:string,
  primaryUsed:number,
  secondaryUsed:number,
  nowMs:number,
  resets:{primary?:string|null;secondary?:string|null}={},
):QuotaSnapshot {
  const iso=new Date(nowMs).toISOString();
  return {
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:iso,
    updatedAt:iso,
    status:'ok',
    source:'oauth',
    windows:[
      {id:'primary',usedPercent:primaryUsed,resetsAt:resets.primary===undefined?new Date(nowMs+4*3600_000).toISOString():resets.primary,windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:secondaryUsed,resetsAt:resets.secondary===undefined?new Date(nowMs+5*86400_000).toISOString():resets.secondary,windowMinutes:10080,informational:false},
    ],
  };
}

function fakeSessionResult(provider:NativeProvider,threadId:string,rawFinalMessage:string|null=null):NativeSessionResult {
  return {
    provider,
    durationMs:20,
    closed:true,
    rawFinalMessage,
    processes:null,
    evidence:{
      outcome:'completed',reasons:[],threadId,turnsStarted:1,turnsCompleted:1,turnsFailed:0,
      usage:{inputTokens:80,outputTokens:30,cachedInputTokens:0,cacheCreationTokens:0,reasoningTokens:null,costUsd:0,source:'cli'},
      usageReported:true,commands:[],fileChanges:[],agentMessages:1,finalMessage:rawFinalMessage??'done',
      events:2,eventCounts:{},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null,
    },
  };
}

function makeConsistentRunDir(root:string,runId:string,source:string,goal:string):{runDir:string;grantId:string} {
  const runDir=path.join(root,runId);
  fs.mkdirSync(path.join(runDir,'project'),{recursive:true});
  fs.writeFileSync(path.join(runDir,'request.json'),JSON.stringify({goal,protect:[],verification:{commands:['node --test'],rule:'explicit'}}));
  const grant=createRunGrant(source,goal,[],{commands:['node --test'],rule:'explicit'},{roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'}});
  const state=new NativeGrantState(path.join(runDir,'ledger'));
  try{
    const grantId=state.submit(grant,{actor:'user',reference:'test-ref-'+runId});
    state.setState(grantId,'waiting_quota','WAITING_QUOTA',BASE_NOW+600_000);
    return {runDir,grantId};
  }finally{
    state.close();
  }
}

// ---------------------------------------------------------------- 1. Queue CRUD, persistence & CLI arg parsing

test('queue CRUD persists atomically, sorts by priority then FIFO, and CLI parses queue/overnight/simulate-for args',t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  let clock=BASE_NOW;
  const now=()=>clock;

  assert.deepEqual(listQueueItems(stateDir),[]);

  const a=addQueueItem({project:FIXTURE,goal:'Task A',priority:0},{stateDir,now});
  clock+=1000;
  const b=addQueueItem({project:FIXTURE,goal:'Task B high',priority:5,ceo:'claude',verify:'npm test'},{stateDir,now});
  clock+=1000;
  const c=addQueueItem({project:FIXTURE,goal:'Task C',priority:0},{stateDir,now});

  const listed=listQueueItems(stateDir);
  assert.deepEqual(listed.map(i=>i.id),[b.id,a.id,c.id],'higher priority first, then FIFO');
  assert.equal(listed[0].options.ceo,'claude');
  assert.equal(listed[0].options.verify,'npm test');
  assert.equal(listed[0].options.live,true);

  const formatted=formatQueueList(listed);
  assert.match(formatted,/Task B high/);
  assert.match(formatted,/öncelik=5/);

  // Remove one
  const removed=removeQueueItem(a.id,{stateDir,now});
  assert.equal(removed.id,a.id);
  assert.deepEqual(listQueueItems(stateDir).map(i=>i.id),[b.id,c.id]);

  // Refuses removing a running item
  updateQueueItem(b.id,it=>{it.status='running';},{stateDir,now});
  assert.throws(()=>removeQueueItem(b.id,{stateDir,now}),(e:unknown)=>e instanceof SafeError&&e.code==='QUEUE_ITEM_RUNNING');

  // Clear preserves running item by default
  const cleared=clearQueue({stateDir,now});
  assert.equal(cleared.removed,1);
  assert.equal(cleared.keptRunning,1);

  // CLI parsing for queue, overnight, simulate-for
  const qAdd=parseNativeRunArgs(['queue','add','--project',FIXTURE,'--goal','Fix bug','--priority','3','--worker','claude']);
  assert.equal(qAdd.kind,'queue');
  if(qAdd.kind==='queue'&&qAdd.action==='add'){
    assert.equal(qAdd.priority,3);
    assert.equal(qAdd.worker,'claude');
  }
  assert.deepEqual(parseNativeRunArgs(['queue','list']),{kind:'queue',action:'list'});
  assert.deepEqual(parseNativeRunArgs(['queue','remove','q-1234']),{kind:'queue',action:'remove',id:'q-1234'});
  assert.deepEqual(parseNativeRunArgs(['queue','clear']),{kind:'queue',action:'clear'});

  const ov=parseNativeRunArgs(['overnight','--until','07:00','--max-items','3','--max-hours','8','--simulate-quota','codex=95,claude=95','--simulate-for','10m']);
  assert.equal(ov.kind,'overnight');
  if(ov.kind==='overnight'&&ov.action==='run'){
    assert.equal(ov.until,'07:00');
    assert.equal(ov.maxItems,3);
    assert.equal(ov.maxHours,8);
    assert.equal(ov.allowReorder,true);
    assert.deepEqual(ov.simulateQuota,{codex:95,claude:95});
    assert.equal(ov.simulateForMs,10*60_000);
  }
  assert.deepEqual(parseNativeRunArgs(['overnight','report']),{kind:'overnight',action:'report',target:'latest'});
  assert.deepEqual(parseNativeRunArgs(['overnight','report','2026-11-22']),{kind:'overnight',action:'report',target:'2026-11-22'});
  assert.deepEqual(parseNativeRunArgs(['overnight','install','--at','23:00','--until','07:00']),{kind:'overnight',action:'install',at:'23:00',until:'07:00'});
  assert.deepEqual(parseNativeRunArgs(['overnight','install','--at','23:00']),{kind:'overnight',action:'install',at:'23:00'});
  assert.deepEqual(parseNativeRunArgs(['overnight','install','--at','23:00','--max-hours','8','--max-items','5']),{kind:'overnight',action:'install',at:'23:00',maxHours:8,maxItems:5});
  assert.deepEqual(parseNativeRunArgs(['overnight','uninstall']),{kind:'overnight',action:'uninstall'});
  assert.deepEqual(parseNativeRunArgs(['overnight','status']),{kind:'overnight',action:'status'});
  assert.throws(()=>parseNativeRunArgs(['overnight','--simulate-for','10m']),{code:'USAGE'});
  assert.throws(()=>parseNativeRunArgs(['run','--project',FIXTURE,'--goal','x','--simulate-for','10m']),{code:'USAGE'});

  assert.equal(parseDurationMs('10m'),600_000);
  assert.equal(parseDurationMs('1h30m'),5_400_000);
  assert.equal(parseDurationMs('45s'),45_000);
  assert.throws(()=>parseDurationMs('0s'),{code:'USAGE'});
  assert.throws(()=>parseDurationMs('abc'),{code:'USAGE'});

  const launcherCmd=buildOvernightCommand({until:'07:00',maxItems:3,maxHours:6});
  assert.deepEqual(launcherCmd.cliArgs,['overnight','--until','07:00','--max-items','3','--max-hours','6']);
});

// ---------------------------------------------------------------- 2. Sequential processing & morning summary

test('overnight processes items sequentially and writes Turkish morning summary and unattended log',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;

  const i1=addQueueItem({project:FIXTURE,goal:'First task',priority:1},{stateDir,now});
  clock+=1000;
  const i2=addQueueItem({project:FIXTURE,goal:'Second task',priority:2},{stateDir,now});
  clock+=1000;
  const i3=addQueueItem({project:FIXTURE,goal:'Third task',priority:1},{stateDir,now});

  const order:string[]=[];
  const res=await runOvernight({},{signal:new AbortController().signal}.signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(opts)=>{
      order.push(opts.goal);
      clock+=60_000;
      const runId='2026-11-22T20-00-00-000Z-r'+order.length;
      return {
        outcome:'completed',code:'GRANT_COMPLETED',runDir:path.join(root,'runs',runId),runId,grantId:'g-'+order.length,
        reportPath:path.join(root,'runs',runId,'report.json'),
        diffPath:`runs/native/${runId}/delivery.patch`,
        resumeAfter:null,durationMs:60_000,
        sessions:[
          {role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
          {role:'worker',provider:'codex',model:'gpt-6.1-sol',effort:'low'},
          {role:'reviewer',provider:'claude',model:'sonnet',effort:'low'},
        ],
        quotas:{
          codex:{before:snap('codex',10,15,clock-60_000),after:snap('codex',14,16,clock)},
          claude:{before:snap('claude',8,12,clock-60_000),after:snap('claude',10,12,clock)},
        },
      };
    },
  });

  assert.equal(res.stopReason,'QUEUE_EMPTY');
  assert.deepEqual(order,['Second task','First task','Third task']);
  assert.equal(res.completedItems,3);
  assert.equal(res.keepAwakeActive,true);
  assert.ok(fs.existsSync(res.summaryPath));
  assert.ok(fs.existsSync(res.logPath));

  const report=readOvernightReport('latest',overnightRuns);
  assert.ok(report);
  assert.match(report.content,/Gece Çalışması Özeti/);
  assert.match(report.content,/Second task/);
  assert.match(report.content,/First task/);
  assert.match(report.content,/Third task/);
  assert.match(report.content,/codex\/gpt-6\.1-sol\/medium/);
  assert.match(report.content,/claude\/sonnet\/low/);
  assert.match(report.content,/npm start -- apply 2026-11-22T20-00-00-000Z-r1/);
  assert.match(report.content,/npm start -- apply 2026-11-22T20-00-00-000Z-r2/);
  assert.match(report.content,/npm start -- apply 2026-11-22T20-00-00-000Z-r3/);
  assert.match(report.content,/Toplamlar/);
  assert.match(report.content,/codex %25, claude %25/);
  assert.equal(listQueueItems(stateDir).every(i=>i.status==='completed'),true);
  assert.equal([i1.id,i2.id,i3.id].every(id=>res.itemIds.includes(id)),true);
});

// ---------------------------------------------------------------- 3. waiting_quota -> sleep -> resume SAME grant without repeating sessions

test('waiting_quota sleeps in <=15m chunks with jitter and resumes the SAME grant from ledger without repeating completed sessions',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  const repo=path.join(root,'repo');
  fs.mkdirSync(path.join(repo,'src'),{recursive:true});
  fs.writeFileSync(path.join(repo,'src','duration.mjs'),'export const s = (n) => n % 100;\n');

  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));
  const codexQ=reg.providers.codex!.qualified.find(q=>q.surfaces.includes('native-exec'))!;
  const claudeQ=reg.providers.claude!.qualified[0];
  const fakeClaude=path.join(root,'fake-claude');

  let clock=BASE_NOW;
  const now=()=>clock;
  const sleepCalls:number[]=[];
  const quotaResetAt=BASE_NOW+25*60_000; // 25 minutes away -> forces 15m chunk + remaining chunk!
  const resetIso=new Date(quotaResetAt).toISOString();

  const item=addQueueItem({project:FIXTURE,goal:'Resume same grant test'},{stateDir,now});

  // Real NativeGrantState shared across Attempt 1 (CEO plans -> Worker blocked by quota -> waiting_quota)
  // and Attempt 2 (resumes SAME grant -> Worker + Reviewer + CEO complete; CEO slot 0 is NEVER repeated!).
  const runId='2026-11-22T20-00-00-000Z-same01';
  const runDir=path.join(root,'runs','native',runId);
  fs.mkdirSync(path.join(runDir,'project'),{recursive:true});
  fs.writeFileSync(path.join(runDir,'request.json'),JSON.stringify({goal:item.options.goal,protect:[],verification:{commands:['node --test'],rule:'explicit'}}));
  const grant=createRunGrant(repo,item.options.goal,[],{commands:['node --test'],rule:'explicit'},{roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'}});

  let ceoPlanCalls=0,ceoFinalCalls=0,workerCalls=0,reviewerCalls=0;
  const seenResumeDirs:(string|null)[]=[];
  const planDecision=JSON.stringify({
    kind:'plan',summary:'Plan fix.',tasks:[{
      key:'fix-duration',objective:'Fix modulo in src/duration.mjs.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'sonnet',effort:'low',objective:null},
      verification:['verify'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,
      rationale:'Small fix.',
    }],followUp:null,escalation:null,
  });
  const completeDecision=JSON.stringify({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});

  const currentQuota=()=>clock<quotaResetAt
    ?[snap('codex',90,10,clock,{primary:resetIso}),snap('claude',90,10,clock,{primary:resetIso})]
    :[snap('codex',10,10,clock,{primary:new Date(clock+4*3600_000).toISOString()}),snap('claude',10,10,clock,{primary:new Date(clock+4*3600_000).toISOString()})];

  const ovRes=await runOvernight({},new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    jitterMs:()=>90_000, // 1.5 min jitter
    sleep:async ms=>{sleepCalls.push(ms);clock+=ms;},
    readQuota:async()=>currentQuota(),
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(_opts,_sig,ctx:OvernightRunContext):Promise<OvernightRunResult>=>{
      seenResumeDirs.push(ctx.resumeRunDir);
      // Verify overnight 25% reserves were passed in context!
      assert.equal(ctx.reservesOverride.codex,25);
      assert.equal(ctx.reservesOverride.claude,25);

      const ledger=new NativeGrantState(path.join(runDir,'ledger'));
      try{
        let gid:string;
        if(ctx.resumeRunDir){
          gid=ledger.grantIds()[0];
          if(ledger.state(gid).state==='waiting_quota'){
            ledger.resume(gid,{actor:'user',reference:ctx.resumeReference??'res-1'});
          }
        }else{
          gid=ledger.submit(grant,{actor:'user',reference:'initial-grant'});
        }
        const cfg=structuredClone(defaults);
        cfg.quotaPolicy.reserves=ctx.reservesOverride;
        // On Attempt 1, let CEO plan succeed (quota ok), then deplete quota before Worker starts!
        let quotaCall=0;
        const loop=await driveGrant(ledger,gid,{
          task:{
            project:regDir,config:cfg,executable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
            now:()=>new Date(clock),
            quota:async()=>{
              quotaCall++;
              // First call on attempt 1 (CEO slot 0) succeeds; subsequent calls on attempt 1 hit quota exhaustion
              if(!ctx.resumeRunDir&&quotaCall===1){
                return [snap('codex',10,10,clock),snap('claude',10,10,clock)];
              }
              return currentQuota();
            },
            observe:async exe=>exe===fakeClaude
              ?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}
              :{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
            conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            verifyRun:async()=>({exitCode:0,failure:null,durationMs:5}),
            toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
            session:async req=>{
              if(req.profile==='workspace'){
                workerCalls++;
                fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
                return fakeSessionResult(req.provider??'codex','w-'+workerCalls);
              }
              reviewerCalls++;
              return fakeSessionResult(req.provider??'claude','r-'+reviewerCalls,JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
            },
          },
          ceo:{
            available:true,roleChoice:'auto',model:defaults.models.codex,effort:'medium',
            executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[]]},
            conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            session:async req=>{
              const used=ledger.ledgerView(gid).ceoSessionsUsed;
              if(used===1){ceoPlanCalls++;return fakeSessionResult(req.provider??'codex','ceo-plan',planDecision);}
              ceoFinalCalls++;
              return fakeSessionResult(req.provider??'codex','ceo-final',completeDecision);
            },
          },
        },{maxSteps:8});

        if(loop.state.state==='waiting_quota'){
          return {
            outcome:'waiting_quota',code:'WAITING_QUOTA',runDir,runId,grantId:gid,
            reportPath:path.join(runDir,'report.json'),diffPath:null,
            resumeAfter:loop.state.notBefore?new Date(loop.state.notBefore).toISOString():resetIso,
            durationMs:5000,sessions:[{role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'}],quotas:null,
          };
        }
        return {
          outcome:'completed',code:'GRANT_COMPLETED',runDir,runId,grantId:gid,
          reportPath:path.join(runDir,'report.json'),diffPath:`runs/native/${runId}/delivery.patch`,
          resumeAfter:null,durationMs:10_000,
          sessions:[
            {role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
            {role:'worker',provider:'codex',model:'gpt-6.1-sol',effort:'low'},
            {role:'reviewer',provider:'claude',model:'sonnet',effort:'low'},
            {role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
          ],
          quotas:null,
        };
      }finally{
        ledger.close();
      }
    },
  });

  assert.equal(ovRes.stopReason,'QUEUE_EMPTY');
  assert.equal(ovRes.completedItems,1);
  // First attempt was fresh (null), second attempt resumed the exact SAME runDir!
  assert.deepEqual(seenResumeDirs,[null,runDir]);
  // Sleep chunks respected <= 15 min max re-check cap!
  assert.ok(sleepCalls.length>=2,'25 min wait split into at least 2 chunks');
  assert.ok(sleepCalls.every(ms=>ms<=MAX_WAIT_RECHECK_MS),'no sleep chunk exceeds 15 minutes');
  // CEO plan session ran ONCE (never repeated on resume!), worker ONCE, reviewer ONCE, CEO final ONCE!
  assert.equal(ceoPlanCalls,1,'completed CEO planning session must not be repeated on resume');
  assert.equal(workerCalls,1);
  assert.equal(reviewerCalls,1);
  assert.equal(ceoFinalCalls,1);

  const finalItem=listQueueItems(stateDir)[0];
  assert.equal(finalItem.status,'completed');
  assert.equal(finalItem.waits.length,1);
  assert.ok(finalItem.waits[0].from&&finalItem.waits[0].to,'wait window recorded from -> to');
  const md=fs.readFileSync(ovRes.summaryPath,'utf8');
  assert.match(md,/Kota beklemeleri:.*→/);
});

// ---------------------------------------------------------------- 4. Restart fallback when clean resume is impossible

test('restart fallback starts from scratch and records reason when grant ledger cannot be resumed',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;

  const item=addQueueItem({project:FIXTURE,goal:'Broken ledger fallback'},{stateDir,now});
  const missingDir=path.join(root,'runs','native','2026-11-22T19-00-00-000Z-gone01');
  // Put item in waiting_quota pointing to a missing/deleted run directory
  updateQueueItem(item.id,it=>{
    it.status='waiting_quota';
    it.runDir=missingDir;
    it.runId='2026-11-22T19-00-00-000Z-gone01';
    it.grantId='g-old';
    it.resumeAfter=new Date(BASE_NOW-1000).toISOString();
  },{stateDir,now});

  const resumeDirs:(string|null)[]=[];
  const res=await runOvernight({},new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    readQuota:async()=>[snap('codex',10,10,clock),snap('claude',10,10,clock)],
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(_opts,_sig,ctx)=>{
      resumeDirs.push(ctx.resumeRunDir);
      const runId='2026-11-22T20-00-00-000Z-fresh1';
      return {
        outcome:'completed',code:'GRANT_COMPLETED',runDir:path.join(root,'runs','native',runId),runId,grantId:'g-new',
        reportPath:null,diffPath:`runs/native/${runId}/delivery.patch`,resumeAfter:null,durationMs:1000,sessions:[],quotas:null,
      };
    },
  });

  assert.equal(res.completedItems,1);
  assert.deepEqual(resumeDirs,[null],'fell back to fresh run');
  const saved=listQueueItems(stateDir)[0];
  assert.equal(saved.status,'completed');
  assert.equal(saved.restarts.length,1);
  assert.equal(saved.restarts[0].previousRunId,'2026-11-22T19-00-00-000Z-gone01');
  assert.match(saved.restarts[0].reason,/bulunamadı/);
  const md=fs.readFileSync(res.summaryPath,'utf8');
  assert.match(md,/Sıfırdan yeniden başlatma/);
});

// ---------------------------------------------------------------- 5. Crash recovery

test('crash recovery resumes consistent running grant, and marks corrupt running item interrupted + requeues once only',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;

  // Item A: left in `running` with a consistent ledger -> should resume same grant
  const itemA=addQueueItem({project:FIXTURE,goal:'Crash consistent',priority:2},{stateDir,now});
  const consistent=makeConsistentRunDir(path.join(root,'runs','native'),'2026-11-22T19-10-00-000Z-okrun1',FIXTURE,'Crash consistent');
  assert.equal(inspectGrantLedger(consistent.runDir).resumable,true);
  updateQueueItem(itemA.id,it=>{
    it.status='running';
    it.runDir=consistent.runDir;
    it.runId='2026-11-22T19-10-00-000Z-okrun1';
    it.grantId=consistent.grantId;
  },{stateDir,now});

  // Item B: left in `running` with NO/corrupt ledger, crashRequeues=0 -> interrupted + requeued once
  const itemB=addQueueItem({project:FIXTURE,goal:'Crash corrupt first',priority:1},{stateDir,now});
  updateQueueItem(itemB.id,it=>{
    it.status='running';
    it.runDir=path.join(root,'runs','native','2026-11-22T19-11-00-000Z-bad001');
    it.runId='2026-11-22T19-11-00-000Z-bad001';
    it.crashRequeues=0;
  },{stateDir,now});

  // Item C: left in `running` with corrupt ledger, already crashRequeues=1 -> stays interrupted, NOT requeued again
  const itemC=addQueueItem({project:FIXTURE,goal:'Crash corrupt second',priority:0},{stateDir,now});
  updateQueueItem(itemC.id,it=>{
    it.status='running';
    it.runDir=path.join(root,'runs','native','2026-11-22T19-12-00-000Z-bad002');
    it.runId='2026-11-22T19-12-00-000Z-bad002';
    it.crashRequeues=1;
  },{stateDir,now});

  const executed:{goal:string;resumeRunDir:string|null}[]=[];
  const res=await runOvernight({},new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(opts,_sig,ctx)=>{
      executed.push({goal:opts.goal,resumeRunDir:ctx.resumeRunDir});
      const runId='2026-11-22T20-00-00-000Z-ok'+executed.length;
      return {
        outcome:'completed',code:'GRANT_COMPLETED',runDir:ctx.resumeRunDir??path.join(root,'runs','native',runId),runId,grantId:'g-x',
        reportPath:null,diffPath:`runs/native/${runId}/delivery.patch`,resumeAfter:null,durationMs:1000,sessions:[],quotas:null,
      };
    },
  });

  assert.equal(res.stopReason,'QUEUE_EMPTY');
  assert.deepEqual(executed,[
    {goal:'Crash consistent',resumeRunDir:consistent.runDir},
    {goal:'Crash corrupt first',resumeRunDir:null},
  ]);

  const items=loadOvernightQueue(stateDir).items;
  assert.equal(items.find(i=>i.id===itemA.id)!.status,'completed');
  assert.equal(items.find(i=>i.id===itemB.id)!.status,'completed');
  assert.equal(items.find(i=>i.id===itemB.id)!.crashRequeues,1);
  assert.equal(items.find(i=>i.id===itemC.id)!.status,'interrupted');
  assert.equal(res.interruptedItems,1);
});

// ---------------------------------------------------------------- 6. Reordering while waiting (--allow-reorder)

test('while an item waits for Codex quota, another queued item needing only Claude runs when allowReorder is on',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;
  const codexReset=BASE_NOW+20*60_000;

  // High-priority item forces codex -> blocked until codexReset
  addQueueItem({project:FIXTURE,goal:'Codex-only task',priority:10,ceo:'codex',worker:'codex',reviewer:'codex'},{stateDir,now});
  // Lower-priority item uses claude -> eligible immediately!
  addQueueItem({project:FIXTURE,goal:'Claude-only task',priority:1,ceo:'claude',worker:'claude',reviewer:'claude'},{stateDir,now});

  const ran:string[]=[];
  const res=await runOvernight({allowReorder:true},new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    jitterMs:()=>1000,
    sleep:async ms=>{clock+=ms;},
    readQuota:async()=>clock<codexReset
      ?[snap('codex',90,10,clock,{primary:new Date(codexReset).toISOString()}),snap('claude',10,10,clock)]
      :[snap('codex',10,10,clock),snap('claude',10,10,clock)],
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(opts)=>{
      ran.push(opts.goal);
      if(opts.goal==='Codex-only task'&&clock<codexReset){
        const runId='2026-11-22T20-00-00-000Z-cxwait';
        const made=makeConsistentRunDir(path.join(root,'runs','native'),runId,FIXTURE,opts.goal);
        return {
          outcome:'waiting_quota',code:'WAITING_QUOTA',runDir:made.runDir,runId,grantId:made.grantId,
          reportPath:null,diffPath:null,resumeAfter:new Date(codexReset).toISOString(),durationMs:100,sessions:[],quotas:null,
        };
      }
      const runId='2026-11-22T20-00-00-000Z-ok'+ran.length;
      return {
        outcome:'completed',code:'GRANT_COMPLETED',runDir:path.join(root,'runs','native',runId),runId,grantId:'g-ok',
        reportPath:null,diffPath:`runs/native/${runId}/delivery.patch`,resumeAfter:null,durationMs:1000,sessions:[],quotas:null,
      };
    },
  });

  assert.equal(res.completedItems,2);
  // Codex-only attempted first -> waiting_quota -> Claude-only ran immediately -> sleep -> Codex-only resumed & completed!
  assert.deepEqual(ran,['Codex-only task','Claude-only task','Codex-only task']);
});

// ---------------------------------------------------------------- 7. Circuit breaker (3 consecutive failures)

test('circuit breaker stops overnight after 3 consecutive failed items, and a completed item resets the counter',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;

  // 6 items: fail, fail, pass (resets!), fail, fail, fail (trips!), 7th never runs
  const outcomes:('failed'|'completed')[]=['failed','failed','completed','failed','failed','failed','failed','failed','completed'];
  for(let i=0;i<outcomes.length;i++){
    addQueueItem({project:FIXTURE,goal:`Item ${i+1}`},{stateDir,now:()=>clock+i*1000});
  }

  let idx=0;
  const res=await runOvernight({},new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async()=>{
      const outcome=outcomes[idx++];
      const runId='2026-11-22T20-00-00-000Z-cb'+idx;
      return {
        outcome,code:outcome==='completed'?'GRANT_COMPLETED':idx===5?'PREFLIGHT_PROVIDER_UNQUALIFIED':idx===6?'MODEL_DISABLED':'TASK_FAILED',
        ...(idx===5?{failureReason:'Claude 2.1.331: Doğrula (cli-surface).'}:{}),
        runDir:path.join(root,'runs','native',runId),runId,grantId:null,reportPath:null,
        diffPath:outcome==='completed'?`runs/native/${runId}/delivery.patch`:null,
        resumeAfter:null,durationMs:500,sessions:[],quotas:null,
      };
    },
  });

  assert.equal(res.stopReason,'CIRCUIT_BREAKER');
  assert.equal(idx,8,'configuration failures did not count toward the breaker');
  assert.equal(res.consecutiveFailures,3);
  assert.equal(res.completedItems,1);
  assert.equal(res.failedItems,7);
  assert.match(fs.readFileSync(res.summaryPath,'utf8'),/Claude 2.1.331: Doğrula/);
  assert.equal(listQueueItems(stateDir).filter(i=>i.status==='queued').length,1);
});

// ---------------------------------------------------------------- 8. --until, --max-hours, --max-items

test('--until, --max-hours, and --max-items stop overnight cleanly',async t=>{
  // computeUntilDeadline wraps to next day when HH:MM <= now
  const local23=new Date(2026,10,22,23,30,0,0).getTime();
  const next07=computeUntilDeadline('07:00',local23);
  assert.equal(new Date(next07).getDate(),23);
  assert.equal(new Date(next07).getHours(),7);
  const local01=new Date(2026,10,23,1,15,0,0).getTime();
  const same07=computeUntilDeadline('07:00',local01);
  assert.equal(new Date(same07).getDate(),23);
  assert.equal(new Date(same07).getHours(),7);

  // --max-hours stops after elapsed hours
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;
  for(let i=1;i<=4;i++)addQueueItem({project:FIXTURE,goal:'H'+i},{stateDir,now:()=>BASE_NOW+i*1000});

  const resHours=await runOvernight({maxHours:1},new AbortController().signal,{
    projectRoot:root,stateDir,overnightRunsRoot:overnightRuns,config:defaults,now,
    keepAwake:async()=>({active:true,release:async()=>{}}),onLog:()=>{},
    runItem:async()=>{
      clock+=40*60_000; // each item takes 40 min -> after 2 items (80 min >= 60 min) stops!
      const runId='2026-11-22T20-00-00-000Z-mh'+clock;
      return {outcome:'completed',code:'GRANT_COMPLETED',runDir:path.join(root,'runs',runId),runId,grantId:null,reportPath:null,diffPath:'runs/native/x/delivery.patch',resumeAfter:null,durationMs:40*60_000,sessions:[],quotas:null};
    },
  });
  assert.equal(resHours.stopReason,'DEADLINE_REACHED');
  assert.equal(resHours.completedItems,2);

  // --max-items stops after 1 more item
  const resMax=await runOvernight({maxItems:1},new AbortController().signal,{
    projectRoot:root,stateDir,overnightRunsRoot:overnightRuns,config:defaults,now,
    keepAwake:async()=>({active:true,release:async()=>{}}),onLog:()=>{},
    runItem:async()=>{
      clock+=1000;
      const runId='2026-11-22T20-00-00-000Z-mi'+clock;
      return {outcome:'completed',code:'GRANT_COMPLETED',runDir:path.join(root,'runs',runId),runId,grantId:null,reportPath:null,diffPath:'runs/native/y/delivery.patch',resumeAfter:null,durationMs:1000,sessions:[],quotas:null};
    },
  });
  assert.equal(resMax.stopReason,'MAX_ITEMS_REACHED');
  assert.equal(resMax.completedItems,1);
});

// ---------------------------------------------------------------- 9. Overnight reserves (25% default for 5h & weekly)

test('overnight.reserves defaults to 25% for both 5-hour and weekly windows and overrides normal 15% reserves',()=>{
  const cfg=loadConfig(PROJECT);
  assert.deepEqual(cfg.quotaPolicy.reserves,{codex:15,claude:15,'antigravity-claude':10,'antigravity-gemini':10});
  assert.deepEqual(cfg.overnight.reserves,{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15});

  // At 77% used (23% remaining): eligible under normal 15% reserve, BLOCKED under overnight 25% reserve!
  const snaps5h=[snap('codex',77,10,BASE_NOW)];
  assert.equal(evaluateProviderQuota('codex',snaps5h,cfg,{role:'worker',now:BASE_NOW}).eligible,true);
  assert.equal(evaluateProviderQuota('codex',snaps5h,cfg,{role:'worker',now:BASE_NOW,reservesOverride:cfg.overnight.reserves}).eligible,false);

  // Weekly window at 76% used (24% remaining): eligible under normal 15%, BLOCKED under overnight 25%!
  const snapsWeekly=[snap('codex',10,76,BASE_NOW)];
  assert.equal(evaluateProviderQuota('codex',snapsWeekly,cfg,{role:'worker',now:BASE_NOW}).eligible,true);
  const ovWeekly=evaluateProviderQuota('codex',snapsWeekly,cfg,{role:'worker',now:BASE_NOW,reservesOverride:cfg.overnight.reserves});
  assert.equal(ovWeekly.eligible,false);
  assert.equal(ovWeekly.blockingWindows[0].windowId,'secondary');
  assert.equal(ovWeekly.blockingWindows[0].reservePercent,25);
});

// ---------------------------------------------------------------- 10. --simulate-for expiry & SİMÜLE marking

test('--simulate-quota with --simulate-for sets resumeAfter to simulation expiry and clears after duration',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  let clock=BASE_NOW;
  const now=()=>clock;
  const tenMin=10*60_000;
  const simUntil=new Date(BASE_NOW+tenMin).toISOString();

  // Pure unit check on evaluateProviderQuota + activeSimulatedQuota
  const realLow=[snap('codex',10,10,BASE_NOW),snap('claude',10,10,BASE_NOW)];
  const blockedSel=selectProviderForRole('ceo','auto',realLow,defaults,{
    now:BASE_NOW,simulatedQuota:{codex:95,claude:95},simulateUntil:simUntil,
  });
  assert.equal(blockedSel.ok,false);
  if(!blockedSel.ok){
    assert.equal(blockedSel.resumeAfter,simUntil,'simulated block expires at simulateUntil, not real 5h/weekly reset');
    assert.equal(blockedSel.waitingQuota?.simulated,true);
  }
  assert.notEqual(activeSimulatedQuota({codex:95},simUntil,BASE_NOW+tenMin-1),null);
  assert.equal(activeSimulatedQuota({codex:95},simUntil,BASE_NOW+tenMin),null);
  assert.match(formatSimulatedQuotaBanner({codex:95},undefined,simUntil),/SİMÜLE/);

  // End-to-end overnight wait -> simulation expiry -> resume & complete!
  addQueueItem({project:FIXTURE,goal:'Sim expiry task'},{stateDir,now});
  const seenSims:(Record<string,number>|null)[]=[];
  const logs:string[]=[];
  const ovRes=await runOvernight({simulateQuota:{codex:95,claude:95},simulateForMs:tenMin},new AbortController().signal,{
    projectRoot:root,stateDir,overnightRunsRoot:overnightRuns,config:defaults,now,
    sleep:async ms=>{clock+=ms;},
    readQuota:async()=>[snap('codex',10,10,clock),snap('claude',10,10,clock)],
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:line=>logs.push(line),
    runItem:async(opts,_sig,ctx)=>{
      seenSims.push(ctx.simulateQuota);
      const runId='2026-11-22T20-00-00-000Z-sim001';
      if(ctx.simulateQuota){
        const made=makeConsistentRunDir(path.join(root,'runs','native'),runId,FIXTURE,opts.goal);
        return {
          outcome:'waiting_quota',code:'WAITING_QUOTA',runDir:made.runDir,runId,grantId:made.grantId,
          reportPath:null,diffPath:null,resumeAfter:ctx.simulateUntil,durationMs:200,sessions:[],quotas:null,simulated:true,
        };
      }
      return {
        outcome:'completed',code:'GRANT_COMPLETED',runDir:ctx.resumeRunDir!,runId,grantId:'g-sim',
        reportPath:null,diffPath:`runs/native/${runId}/delivery.patch`,resumeAfter:null,durationMs:1000,sessions:[],quotas:null,simulated:false,
      };
    },
  });

  assert.equal(ovRes.stopReason,'QUEUE_EMPTY');
  assert.equal(ovRes.completedItems,1);
  assert.deepEqual(seenSims,[{codex:95,claude:95},null]);
  assert.ok(clock>=BASE_NOW+tenMin,'waited until simulation expired');
  // SİMÜLE KOTA banner printed ONCE in overnight logs!
  const bannerLogs=logs.filter(l=>l.includes('Geçit kararlarında simüle kullanım etkin'));
  assert.equal(bannerLogs.length,1,'SİMÜLE KOTA banner printed exactly once');
  const md=fs.readFileSync(ovRes.summaryPath,'utf8');
  assert.match(md,/SİMÜLE KOTA/);
  assert.match(md,/\[SİMÜLE\]/);
});

// ---------------------------------------------------------------- 11. Windows Task Scheduler (schtasks) command generation

test('scheduler command uses per-user LIMITED privileges, Interactive logon, no wake timers, restart on failure (10m x 3), and optional --at-logon',t=>{
  const root=scratch(t);
  assert.equal(validateHHMM('23:00'),'23:00');
  assert.equal(validateHHMM('7:05'),'07:05');
  assert.throws(()=>validateHHMM('25:00'),{code:'USAGE'});
  assert.throws(()=>validateHHMM('not-a-time'),{code:'USAGE'});

  const parsedLogon=parseNativeRunArgs(['overnight','install','--at','23:00','--at-logon','--max-hours','6']);
  assert.deepEqual(parsedLogon,{kind:'overnight',action:'install',at:'23:00',atLogon:true,maxHours:6});

  const cmdText=renderScheduledRunnerCmd({
    projectRoot:'C:\\Projects\\tollkeeper',
    nodeExecutable:'C:\\Program Files\\nodejs\\node.exe',
    entryScript:'C:\\Projects\\tollkeeper\\scripts\\native-run.ts',
    until:'07:00',
    maxItems:5,
    maxHours:8,
  });
  assert.match(cmdText,/cd \/d "C:\\Projects\\tollkeeper"/);
  assert.match(cmdText,/overnight --until 07:00 --max-items 5 --max-hours 8/);

  const cmdDefault=renderScheduledRunnerCmd({
    projectRoot:'C:\\Projects\\tollkeeper',
    nodeExecutable:'C:\\Program Files\\nodejs\\node.exe',
    entryScript:'C:\\Projects\\tollkeeper\\scripts\\native-run.ts',
  });
  assert.match(cmdDefault,/scripts\\native-run\.ts" overnight\r\n/);

  const installCmd=buildInstallSchtasksCommand({at:'23:00',runnerCmdPath:'C:\\Projects\\tollkeeper\\.state\\overnight\\scheduled-overnight.cmd'});
  const script=installCmd.args.join(' ');
  assert.match(script,/New-ScheduledTaskTrigger -Daily -At '23:00'/);
  assert.doesNotMatch(script,/-AtLogOn/,'no logon trigger unless requested');
  assert.match(script,/-RunLevel Limited/,'must use LIMITED privileges');
  assert.doesNotMatch(script,/-RunLevel Highest/i,'never requests admin privileges');
  assert.match(script,/-LogonType Interactive/,'interactive logged-on only');
  assert.match(script,/-WakeToRun:\$false/,'no wake timers');
  assert.match(script,/-RestartInterval \(New-TimeSpan -Minutes 10\)/,'restart on failure every 10 minutes');
  assert.match(script,/-RestartCount 3/,'restart max 3 times');
  assert.match(script,new RegExp(`-TaskName '${OVERNIGHT_TASK_NAME}'`));

  const installWithLogon=buildInstallSchtasksCommand({at:'23:00',atLogon:true,runnerCmdPath:'C:\\Projects\\tollkeeper\\.state\\overnight\\scheduled-overnight.cmd'});
  const logonScript=installWithLogon.args.join(' ');
  assert.match(logonScript,/New-ScheduledTaskTrigger -AtLogOn -User \$u/,'optional --at-logon trigger');
  assert.match(logonScript,/-RunLevel Limited/);
  assert.match(logonScript,/-WakeToRun:\$false/);

  const uninstallCmd=buildUninstallSchtasksCommand();
  assert.deepEqual(uninstallCmd.args,['/Delete','/F','/TN',OVERNIGHT_TASK_NAME]);

  const statusCmd=buildStatusSchtasksCommand();
  assert.deepEqual(statusCmd.args,['/Query','/TN',OVERNIGHT_TASK_NAME,'/FO','LIST','/V']);

  // Mocked executor verifies install/status/uninstall workflow end-to-end without touching real Windows Task Scheduler
  const invoked:string[][]=[];
  const inst=installOvernightSchedule({
    at:'23:30',until:'06:30',maxHours:7,maxItems:4,atLogon:true,projectRoot:root,nodeExecutable:process.execPath,
    exec:c=>{invoked.push(c.args);return {status:0,stdout:'SUCCESS',stderr:''};},
  });
  assert.equal(inst.ok,true);
  assert.ok(fs.existsSync(inst.runnerCmdPath));
  const writtenCmd=fs.readFileSync(inst.runnerCmdPath,'utf8');
  assert.match(writtenCmd,/--until 06:30 --max-items 4 --max-hours 7/);
  assert.match(inst.summaryLines.join('\n'),/LIMITED/);
  assert.match(inst.summaryLines.join('\n'),/Interactive/);
  assert.match(inst.summaryLines.join('\n'),/WakeToRun=false/i);
  assert.match(inst.summaryLines.join('\n'),/Her 10 dakikada bir, en fazla 3 kez/);
  assert.match(inst.summaryLines.join('\n'),/--at-logon/);

  const instDefault=installOvernightSchedule({
    at:'23:30',projectRoot:root,nodeExecutable:process.execPath,
    exec:c=>{invoked.push(c.args);return {status:0,stdout:'SUCCESS',stderr:''};},
  });
  assert.match(instDefault.summaryLines.join('\n'),/kuyruk boşalana kadar/);

  const st=statusOvernightSchedule({
    projectRoot:root,
    exec:c=>{
      invoked.push(c.args);
      return {
        status:0,
        stdout:'TaskName: \\AgentOrchestrator-Overnight\nNext Run Time: 23.11.2026 23:30:00\nStatus: Ready\nLast Run Time: 22.11.2026 23:30:00\nLast Result: 0',
        stderr:'',
      };
    },
  });
  assert.equal(st.installed,true);
  assert.equal(st.fields?.status,'Ready');
  assert.equal(st.fields?.nextRunTime,'23.11.2026 23:30:00');
  assert.equal(st.fields?.lastRunTime,'22.11.2026 23:30:00');
  assert.equal(st.fields?.lastResult,'0');

  const un=uninstallOvernightSchedule({
    projectRoot:root,
    exec:c=>{invoked.push(c.args);return {status:0,stdout:'SUCCESS',stderr:''};},
  });
  assert.equal(un.ok,true);
  assert.equal(fs.existsSync(inst.runnerCmdPath),false);
  assert.equal(invoked.length,5);
  assert.ok(invoked.some(a=>a.includes('/XML')));
});

// ---------------------------------------------------------------- 12. Step 6 small fixes: CEO prompt eligible providers + planned-provider switch record

test('CEO prompt lists currently eligible providers per role and planned provider replacement appears under Sağlayıcı geçişleri',()=>{
  const snaps=[snap('codex',95,10,BASE_NOW),snap('claude',10,10,BASE_NOW)];
  const availability=summarizeRoleAvailability({worker:'auto',reviewer:'auto'},snaps,defaults,{now:BASE_NOW});
  assert.deepEqual(availability.worker.eligibleProviders,['claude']);
  assert.equal(availability.worker.preferredProvider,'claude');
  assert.deepEqual(availability.reviewer.eligibleProviders,['claude']);

  const grant=createRunGrant(FIXTURE,'Fix bug',[],{commands:['node --test'],rule:'explicit'},{roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'}});
  const prompt=buildCeoPrompt({
    grant,grantSha256:'a'.repeat(64),ceoSession:{slot:1,max:4},
    budgets:{tasks:{used:0,max:3},taskSessions:{committed:0,max:12}},
    tasks:[],decisions:[],layout:{experiment:'D:\\exp',repository:'D:\\repo'},userNotes:[],
    ceoProvider:'claude',providerAvailability:availability,
  });
  assert.match(prompt,/CURRENTLY ELIGIBLE PROVIDERS/);
  assert.match(prompt,/"eligibleProviders": \[\s*"claude"\s*\]/);
  assert.match(prompt,/"preferredProvider": "claude"/);

  // When CEO plans `sonnet` (claude) for worker and claude is eligible, Host honors the CEO's choice without switching.
  const bothOk=[snap('codex',10,10,BASE_NOW),snap('claude',10,10,BASE_NOW)];
  const honored=selectProviderForRole('worker','auto',bothOk,defaults,{
    now:BASE_NOW,stage:'worker-round-0',requestedModel:'sonnet',requestedEffort:'low',
  });
  assert.equal(honored.ok,true);
  if(honored.ok){
    assert.equal(honored.provider,'claude');
    assert.equal(honored.switchRecord,null,'eligible CEO choice must be honored without override');
  }

  // When CEO's planned provider (`claude`) is ineligible, Host falls back via role preference order (`codex`)
  // and records the genuine switch in switchRecord -> "Sağlayıcı geçişleri"!
  const claudeBlocked=[snap('codex',10,10,BASE_NOW),snap('claude',92,10,BASE_NOW)];
  const sel=selectProviderForRole('worker','auto',claudeBlocked,defaults,{
    now:BASE_NOW,stage:'worker-round-0',requestedModel:'sonnet',requestedEffort:'low',
  });
  assert.equal(sel.ok,true);
  if(sel.ok){
    assert.equal(sel.provider,'codex');
    assert.ok(sel.switchRecord,'fallback from ineligible CEO planned provider must be recorded');
    assert.equal(sel.switchRecord.from,'claude');
    assert.equal(sel.switchRecord.to,'codex');
    assert.equal(sel.switchRecord.code,'QUOTA_RESERVE_PROTECTED');
    const section=formatProviderSwitchesSection([sel.switchRecord]);
    assert.equal(section[0],'Sağlayıcı geçişleri:');
    assert.match(section[1],/claude → codex/);
  }
});

// ---------------------------------------------------------------- 13. Clean process exit & unsettled top-level await regression

test('overnight runner settles its promise cleanly, releases keep-awake child/timers, and exits with code 0 under top-level await',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');

  // Direct keep-awake lifecycle: active -> released -> helper PID is gone
  const awake=await acquireKeepAwake();
  assert.equal(awake.active,true);
  assert.ok(awake.pid&&awake.pid>0);
  await awake.release();
  await awake.release(); // idempotent
  let alive=true;
  try{process.kill(awake.pid!,0);}catch{alive=false;}
  assert.equal(alive,false,'keep-awake helper process must exit on release');

  // Top-level await child Node script running real runOvernight + real acquireKeepAwake:
  // must exit 0 with NO "unsettled top-level await" warning!
  addQueueItem({project:FIXTURE,goal:'Exit code 0 check'},{stateDir,now:()=>BASE_NOW});
  const runnerScript=path.join(root,'exit-check.ts');
  const overnightUrl=new URL('../src/native/overnight.ts',import.meta.url).href;
  const configUrl=new URL('../src/config.ts',import.meta.url).href;
  fs.writeFileSync(runnerScript,[
    `import {runOvernight} from ${JSON.stringify(overnightUrl)};`,
    `import {defaults} from ${JSON.stringify(configUrl)};`,
    `const ac=new AbortController();`,
    `const res=await runOvernight({maxItems:1},ac.signal,{`,
    `  projectRoot:${JSON.stringify(root)},`,
    `  stateDir:${JSON.stringify(stateDir)},`,
    `  overnightRunsRoot:${JSON.stringify(overnightRuns)},`,
    `  config:defaults,`,
    `  onLog:()=>{},`,
    `  runItem:async()=>({`,
    `    outcome:'completed',code:'GRANT_COMPLETED',runDir:${JSON.stringify(path.join(root,'r1'))},runId:'2026-11-22T20-00-00-000Z-ok0001',`,
    `    grantId:'g1',reportPath:null,diffPath:'runs/native/x/delivery.patch',resumeAfter:null,durationMs:10,sessions:[],quotas:null,`,
    `  }),`,
    `});`,
    `if(res.completedItems!==1||!res.keepAwakeActive)process.exitCode=9;`,
  ].join('\n'));
  const proc=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',runnerScript],{
    cwd:PROJECT,encoding:'utf8',timeout:20_000,windowsHide:true,
  });
  assert.equal(proc.status,0,`expected exit code 0, got ${proc.status}; stderr=${proc.stderr}`);
  assert.doesNotMatch(proc.stderr,/unsettled top-level await/i);
});

// ---------------------------------------------------------------- 14. --simulate-quota-after + mid-task pause/resume before Reviewer without repeating CEO or Worker

test('--simulate-quota-after delays simulation so wait starts mid-task after Worker, resumes at Reviewer without repeating completed sessions, and reports skipped count',{skip:process.platform!=='win32'},async t=>{
  // CLI parsing & activeSimulatedQuota window
  const parsed=parseNativeRunArgs(['overnight','--max-items','1','--simulate-quota','codex=95,claude=95','--simulate-quota-after','1m','--simulate-for','5m']);
  assert.equal(parsed.kind,'overnight');
  if(parsed.kind==='overnight'&&parsed.action==='run'){
    assert.equal(parsed.simulateAfterMs,60_000);
    assert.equal(parsed.simulateForMs,5*60_000);
  }
  assert.throws(()=>parseNativeRunArgs(['overnight','--simulate-quota-after','1m']),{code:'USAGE'});
  assert.throws(()=>parseNativeRunArgs(['run','--project',FIXTURE,'--goal','x','--simulate-quota-after','1m']),{code:'USAGE'});

  const fromIso=new Date(BASE_NOW+60_000).toISOString();
  const untilIso=new Date(BASE_NOW+6*60_000).toISOString();
  assert.equal(activeSimulatedQuota({codex:95},untilIso,BASE_NOW+30_000,fromIso),null,'inactive before simulateFrom');
  assert.deepEqual(activeSimulatedQuota({codex:95},untilIso,BASE_NOW+60_000,fromIso),{codex:95},'active at simulateFrom');
  assert.deepEqual(activeSimulatedQuota({codex:95},untilIso,BASE_NOW+5*60_000,fromIso),{codex:95},'active before simulateUntil');
  assert.equal(activeSimulatedQuota({codex:95},untilIso,BASE_NOW+6*60_000,fromIso),null,'expired at simulateUntil');

  // End-to-end mid-task pause right after Worker (before Reviewer) -> sleep 5m -> resume at Reviewer -> verifyReviewedTask valid!
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  const repo=path.join(root,'repo');
  fs.mkdirSync(path.join(repo,'src'),{recursive:true});
  fs.writeFileSync(path.join(repo,'src','duration.mjs'),'export const s = (n) => n % 100;\n');

  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));
  const codexQ=reg.providers.codex!.qualified.find(q=>q.surfaces.includes('native-exec'))!;
  const claudeQ=reg.providers.claude!.qualified[0];
  const fakeClaude=path.join(root,'fake-claude');

  let clock=BASE_NOW;
  const now=()=>clock;
  const item=addQueueItem({project:FIXTURE,goal:'Mid-task resume test'},{stateDir,now});

  const runId='2026-11-22T20-00-00-000Z-mid001';
  const runDir=path.join(root,'runs','native',runId);
  fs.mkdirSync(path.join(runDir,'project'),{recursive:true});
  fs.writeFileSync(path.join(runDir,'request.json'),JSON.stringify({goal:item.options.goal,protect:[],verification:{commands:['node --test'],rule:'explicit'}}));
  const grant=createRunGrant(repo,item.options.goal,[],{commands:['node --test'],rule:'explicit'},{roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'}});

  const planDecision=JSON.stringify({
    kind:'plan',summary:'Plan fix.',tasks:[{
      key:'fix-duration',objective:'Fix modulo in src/duration.mjs.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'sonnet',effort:'low',objective:null},
      verification:['verify'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,
      rationale:'Small fix.',
    }],followUp:null,escalation:null,
  });
  const completeDecision=JSON.stringify({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});

  let ceoPlanCalls=0,ceoFinalCalls=0,workerCalls=0,reviewerCalls=0;
  let taskIdSeen='';
  const logs:string[]=[];
  const seenResumeDirs:(string|null)[]=[];

  const ovRes=await runOvernight({
    maxItems:1,
    simulateQuota:{codex:95,claude:95},
    simulateAfterMs:60_000,
    simulateForMs:5*60_000,
  },new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    sleep:async ms=>{clock+=ms;},
    readQuota:async()=>[snap('codex',10,10,clock),snap('claude',10,10,clock)],
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:line=>logs.push(line),
    runItem:async(_opts,_sig,ctx:OvernightRunContext):Promise<OvernightRunResult>=>{
      seenResumeDirs.push(ctx.resumeRunDir);
      const ledger=new NativeGrantState(path.join(runDir,'ledger'));
      try{
        let gid:string;
        let skipped=0;
        if(ctx.resumeRunDir){
          gid=ledger.grantIds()[0];
          if(ledger.state(gid).state==='waiting_quota'){
            ledger.resume(gid,{actor:'user',reference:ctx.resumeReference??'mid-res'});
          }
          skipped=ledger.completedSessionsCount(gid);
        }else{
          gid=ledger.submit(grant,{actor:'user',reference:'mid-initial'});
        }
        const cfg=structuredClone(defaults);
        cfg.quotaPolicy.reserves=ctx.reservesOverride;
        let waitingDetail:any=null;
        const loop=await driveGrant(ledger,gid,{
          task:{
            project:regDir,config:cfg,executable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
            now:()=>new Date(clock),
            quota:async()=>[snap('codex',10,10,clock),snap('claude',10,10,clock)],
            observe:async exe=>exe===fakeClaude
              ?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}
              :{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
            conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            verifyRun:async()=>({exitCode:0,failure:null,durationMs:5}),
            toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
            simulatedQuota:ctx.simulateQuota,simulateFrom:ctx.simulateFrom,simulateUntil:ctx.simulateUntil,
            allowTaskQuotaPause:true,
            onWaitingQuota:d=>{waitingDetail=d;},
            session:async req=>{
              if(req.profile==='workspace'){
                workerCalls++;
                fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
                // Advance clock past simulateAfter (1m) right after Worker completes, BEFORE Reviewer runs!
                clock=BASE_NOW+70_000;
                return fakeSessionResult(req.provider??'codex','w-'+workerCalls);
              }
              reviewerCalls++;
              return fakeSessionResult(req.provider??'claude','r-'+reviewerCalls,JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
            },
          },
          ceo:{
            available:true,roleChoice:'auto',model:defaults.models.codex,effort:'medium',
            executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[]]},
            conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            simulatedQuota:ctx.simulateQuota,simulateFrom:ctx.simulateFrom,simulateUntil:ctx.simulateUntil,
            onWaitingQuota:d=>{waitingDetail=d;},
            session:async req=>{
              const used=ledger.ledgerView(gid).ceoSessionsUsed;
              if(used===1){
                ceoPlanCalls++;
                clock=BASE_NOW+25_000; // still before 1m -> Worker starts normally
                return fakeSessionResult(req.provider??'codex','ceo-plan',planDecision);
              }
              ceoFinalCalls++;
              return fakeSessionResult(req.provider??'codex','ceo-final',completeDecision);
            },
          },
        },{maxSteps:8});
        const tasks=ledger.tasks(gid);
        if(tasks.length)taskIdSeen=tasks[0].taskId;
        if(loop.state.state==='waiting_quota'){
          return {
            outcome:'waiting_quota',code:'WAITING_QUOTA',runDir,runId,grantId:gid,
            reportPath:path.join(runDir,'report.json'),diffPath:null,
            resumeAfter:waitingDetail?.resumeAfter??(loop.state.notBefore?new Date(loop.state.notBefore).toISOString():ctx.simulateUntil),
            durationMs:70_000,sessions:[{role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},{role:'worker',provider:'codex',model:'gpt-6.1-sol',effort:'low'}],
            quotas:null,simulated:true,skippedCompletedSessions:skipped,
          };
        }
        return {
          outcome:'completed',code:'GRANT_COMPLETED',runDir,runId,grantId:gid,
          reportPath:path.join(runDir,'report.json'),diffPath:`runs/native/${runId}/delivery.patch`,
          resumeAfter:null,durationMs:15_000,
          sessions:[
            {role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
            {role:'worker',provider:'codex',model:'gpt-6.1-sol',effort:'low'},
            {role:'reviewer',provider:'claude',model:'sonnet',effort:'low'},
            {role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
          ],
          quotas:null,simulated:true,skippedCompletedSessions:skipped,
        };
      }finally{
        ledger.close();
      }
    },
  });

  assert.equal(ovRes.completedItems,1);
  assert.deepEqual(seenResumeDirs,[null,runDir]);
  // Zero repeated sessions: CEO plan once, Worker once, Reviewer once (after resume!), CEO final once!
  assert.equal(ceoPlanCalls,1,'CEO plan must not repeat on resume');
  assert.equal(workerCalls,1,'verified Worker round must not repeat on resume');
  assert.equal(reviewerCalls,1,'Reviewer runs on resume');
  assert.equal(ceoFinalCalls,1,'CEO final runs after Reviewer approval');
  assert.ok(clock>=BASE_NOW+6*60_000,'waited until simulateFrom + simulateFor (1m + 5m)');

  // Task ledger & delivery verify cleanly after checkpoint resume!
  const verified=verifyReviewedTask(path.join(runDir,'ledger','tasks'),taskIdSeen);
  assert.equal(verified.valid,true,JSON.stringify(verified.checks));

  // Both log and summary report "atlanan tamamlanmış oturumlar: 2" (CEO plan + Worker)
  assert.ok(logs.some(l=>l.includes('atlanan tamamlanmış oturumlar: 2')),'log must report skipped completed sessions');
  const md=fs.readFileSync(ovRes.summaryPath,'utf8');
  assert.match(md,/atlanan tamamlanmış oturumlar: 2/);
  assert.match(md,/Sürdürmede atlanan tamamlanmış oturumlar:\*\* 2/);
});

// ---------------------------------------------------------------- 15. Step 9 fix (a): Mid-item resume after CEO plan before Worker starts (no extra CEO session)

test('resuming from quota checkpoint after CEO plan when planned task has not started runs Worker directly without extra CEO session',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightRuns=path.join(root,'runs','overnight');
  const repo=path.join(root,'repo');
  fs.mkdirSync(path.join(repo,'src'),{recursive:true});
  fs.writeFileSync(path.join(repo,'src','duration.mjs'),'export const s = (n) => n % 100;\n');

  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));
  const codexQ=reg.providers.codex!.qualified.find(q=>q.surfaces.includes('native-exec'))!;
  const claudeQ=reg.providers.claude!.qualified[0];
  const fakeClaude=path.join(root,'fake-claude');

  let clock=BASE_NOW;
  const now=()=>clock;
  const item=addQueueItem({project:FIXTURE,goal:'Resume before worker starts'},{stateDir,now});

  const runId='2026-11-22T20-00-00-000Z-fdupiu';
  const runDir=path.join(root,'runs','native',runId);
  fs.mkdirSync(path.join(runDir,'project'),{recursive:true});
  fs.writeFileSync(path.join(runDir,'request.json'),JSON.stringify({goal:item.options.goal,protect:[],verification:{commands:['node --test'],rule:'explicit'}}));
  const grant=createRunGrant(repo,item.options.goal,[],{commands:['node --test'],rule:'explicit'},{roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'}});

  const planDecision=JSON.stringify({
    kind:'plan',summary:'Plan fix.',tasks:[{
      key:'duration-hours',objective:'Fix modulo in src/duration.mjs.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'sonnet',effort:'low',objective:null},
      verification:['verify'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,
      rationale:'Small fix.',
    }],followUp:null,escalation:null,
  });
  const completeDecision=JSON.stringify({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});

  let ceoCalls=0,workerCalls=0,reviewerCalls=0;
  let quotaCallsInAttempt1=0;
  let taskIdSeen='';
  let pausedTaskState='';

  const ovRes=await runOvernight({
    maxItems:1,
    simulateQuota:{codex:95,claude:95},
    simulateAfterMs:60_000,
    simulateForMs:5*60_000,
  },new AbortController().signal,{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightRuns,
    config:defaults,
    now,
    sleep:async ms=>{clock+=ms;},
    readQuota:async()=>[snap('codex',10,10,clock),snap('claude',10,10,clock)],
    keepAwake:async()=>({active:true,release:async()=>{}}),
    onLog:()=>{},
    runItem:async(_opts,_sig,ctx:OvernightRunContext):Promise<OvernightRunResult>=>{
      const ledger=new NativeGrantState(path.join(runDir,'ledger'));
      try{
        let gid:string;
        let skipped=0;
        if(ctx.resumeRunDir){
          gid=ledger.grantIds()[0];
          if(ledger.state(gid).state==='waiting_quota'){
            ledger.resume(gid,{actor:'user',reference:ctx.resumeReference??'fdupiu-res'});
          }
          skipped=ledger.completedSessionsCount(gid);
        }else{
          gid=ledger.submit(grant,{actor:'user',reference:'fdupiu-initial'});
        }
        const cfg=structuredClone(defaults);
        cfg.quotaPolicy.reserves=ctx.reservesOverride;
        let waitingDetail:any=null;
        const loop=await driveGrant(ledger,gid,{
          task:{
            project:regDir,config:cfg,executable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
            now:()=>new Date(clock),
            quota:async()=>{
              // Replicate FdupiU: CEO passes + executeGrantTask preflight passes (quota call 2),
              // then right before Worker round 0 starts inside runReviewedTask (quota call 3), clock crosses simulateFrom (1m)!
              if(!ctx.resumeRunDir){
                quotaCallsInAttempt1++;
                if(quotaCallsInAttempt1>=3&&clock<BASE_NOW+65_000){
                  clock=BASE_NOW+65_000;
                }
              }
              return [snap('codex',10,10,clock),snap('claude',10,10,clock)];
            },
            observe:async exe=>exe===fakeClaude
              ?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}
              :{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
            conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            verifyRun:async()=>({exitCode:0,failure:null,durationMs:5}),
            toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
            simulatedQuota:ctx.simulateQuota,simulateFrom:ctx.simulateFrom,simulateUntil:ctx.simulateUntil,
            allowTaskQuotaPause:true,
            onWaitingQuota:d=>{waitingDetail=d;},
            session:async req=>{
              if(req.profile==='workspace'){
                workerCalls++;
                fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
                return fakeSessionResult(req.provider??'codex','w-'+workerCalls);
              }
              reviewerCalls++;
              return fakeSessionResult(req.provider??'claude','r-'+reviewerCalls,JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
            },
          },
          ceo:{
            available:true,roleChoice:'auto',model:defaults.models.codex,effort:'medium',
            executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:fakeClaude,
            tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[]]},
            conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(clock).toISOString()}),
            simulatedQuota:ctx.simulateQuota,simulateFrom:ctx.simulateFrom,simulateUntil:ctx.simulateUntil,
            onWaitingQuota:d=>{waitingDetail=d;},
            session:async req=>{
              ceoCalls++;
              if(ceoCalls===1){
                clock=BASE_NOW+55_000;
                return fakeSessionResult(req.provider??'codex','ceo-plan',planDecision);
              }
              return fakeSessionResult(req.provider??'codex','ceo-final',completeDecision);
            },
          },
        },{maxSteps:8});
        const tasks=ledger.tasks(gid);
        if(tasks.length){
          taskIdSeen=tasks[0].taskId;
          if(!ctx.resumeRunDir)pausedTaskState=tasks[0].state;
        }
        if(loop.state.state==='waiting_quota'){
          return {
            outcome:'waiting_quota',code:'WAITING_QUOTA',runDir,runId,grantId:gid,
            reportPath:path.join(runDir,'report.json'),diffPath:null,
            resumeAfter:waitingDetail?.resumeAfter??ctx.simulateUntil,
            durationMs:65_000,sessions:[{role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'}],
            quotas:null,simulated:true,skippedCompletedSessions:skipped,
          };
        }
        return {
          outcome:'completed',code:'GRANT_COMPLETED',runDir,runId,grantId:gid,
          reportPath:path.join(runDir,'report.json'),diffPath:`runs/native/${runId}/delivery.patch`,
          resumeAfter:null,durationMs:15_000,sessions:[],quotas:null,simulated:true,skippedCompletedSessions:skipped,
        };
      }finally{
        ledger.close();
      }
    },
  });

  assert.equal(ovRes.completedItems,1);
  assert.equal(pausedTaskState,'waiting_quota','unstarted task must pause as waiting_quota instead of blocked');
  assert.equal(ceoCalls,2,'only initial CEO plan + final CEO complete (NO extra CEO session on resume!)');
  assert.equal(workerCalls,1,'Worker runs directly on the originally planned task');
  assert.equal(reviewerCalls,1,'Reviewer runs once after Worker');

  // Verify ledger has only the original task (no retry task created!)
  const checkLedger=new NativeGrantState(path.join(runDir,'ledger'));
  try{
    const gid=checkLedger.grantIds()[0];
    const allTasks=checkLedger.tasks(gid);
    assert.equal(allTasks.length,1,'no retry task created');
    assert.equal(allTasks[0].key,'duration-hours');
    assert.equal(allTasks[0].state,'accepted');
  }finally{
    checkLedger.close();
  }
  const verified=verifyReviewedTask(path.join(runDir,'ledger','tasks'),taskIdSeen);
  assert.equal(verified.valid,true,JSON.stringify(verified.checks));
});
