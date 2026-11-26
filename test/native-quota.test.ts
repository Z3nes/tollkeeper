// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import type {NativeProvider,QuotaSnapshot} from '../src/types.ts';
import type {NativeConsumptionSample} from '../src/native/consumption.ts';
import {
  DEFAULT_PROVIDER_REGISTRY,
  applySimulatedQuota,
  evaluateProviderQuota,
  formatProviderSwitchesSection,
  formatQuotaCommandOutput,
  formatSimulatedQuotaBanner,
  parseSimulateQuota,
  resolveRolePreferenceOrder,
  selectProviderForRole,
} from '../src/native/quota-policy.ts';
import type {ProviderQuotaRegistry,ProviderSwitchRecord,WaitingQuotaDetail} from '../src/native/quota-policy.ts';
import {createRunGrant,effectiveRoleSelection,parseNativeRunArgs} from '../src/native/run-project.ts';
import {runReviewedTask,verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import {loadRegistry} from '../src/providers/versions.ts';
import {removeTree} from '../src/native/manifest.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const NOW=Date.parse('2026-11-22T01:00:00.000Z');

function scratch(t:TestContext) {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'native-quota-test-'));
  t.after(()=>removeTree(root));
  return root;
}

function snap(
  provider:string,
  primaryUsed:number,
  secondaryUsed:number,
  resets:{primary?:string|null;secondary?:string|null}={},
  extra:Partial<QuotaSnapshot>={},
):QuotaSnapshot {
  const iso=new Date(NOW).toISOString();
  return {
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:iso,
    updatedAt:iso,
    status:'ok',
    source:'oauth',
    windows:[
      {id:'primary',usedPercent:primaryUsed,resetsAt:resets.primary===undefined?'2026-11-22T05:00:00.000Z':resets.primary,windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:secondaryUsed,resetsAt:resets.secondary===undefined?'2026-11-27T18:00:00.000Z':resets.secondary,windowMinutes:10080,informational:false},
    ],
    ...extra,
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
      usage:{inputTokens:100,outputTokens:40,cachedInputTokens:0,cacheCreationTokens:0,reasoningTokens:null,costUsd:0,source:'cli'},
      usageReported:true,commands:[],fileChanges:[],agentMessages:1,finalMessage:rawFinalMessage??'done',
      events:2,eventCounts:{},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null,
    },
  };
}

// ---------------------------------------------------------------- 1. Config, defaults & preference order

test('config loads per-provider reserves and role preferences, and preference order expands different-from-worker',t=>{
  const cfg=loadConfig(PROJECT);
  assert.deepEqual(cfg.quotaPolicy.reserves,{codex:15,claude:15,'antigravity-claude':10,'antigravity-gemini':10});
  assert.deepEqual(cfg.quotaPolicy.rolePreferences,{
    ceo:['codex','claude','antigravity-claude','antigravity-gemini'],
    worker:['codex','claude','antigravity-claude','antigravity-gemini'],
    reviewer:['different-from-worker','codex','claude','antigravity-claude','antigravity-gemini'],
  });
  assert.deepEqual(effectiveRoleSelection(),{ceo:'auto',worker:'auto',reviewer:'auto'});

  assert.deepEqual(resolveRolePreferenceOrder('ceo','auto',cfg),['codex','claude','antigravity-claude','antigravity-gemini']);
  assert.deepEqual(resolveRolePreferenceOrder('worker','auto',cfg),['codex','claude','antigravity-claude','antigravity-gemini']);
  assert.deepEqual(resolveRolePreferenceOrder('reviewer','auto',cfg,{workerProvider:'codex'}),['claude','antigravity-claude','antigravity-gemini','codex']);
  assert.deepEqual(resolveRolePreferenceOrder('reviewer','auto',cfg,{workerProvider:'claude'}),['codex','antigravity-claude','antigravity-gemini','claude']);
  assert.deepEqual(resolveRolePreferenceOrder('worker','claude',cfg),['claude'],'forced role never adds fallbacks');

  // Custom config with reviewer = ['different-from-worker'] still falls back to "then any"
  const custom=structuredClone(cfg);
  custom.quotaPolicy.rolePreferences.ceo=['claude','codex'];
  custom.quotaPolicy.rolePreferences.reviewer=['different-from-worker'];
  assert.deepEqual(resolveRolePreferenceOrder('ceo','auto',custom),['claude','codex']);
  assert.deepEqual(resolveRolePreferenceOrder('reviewer','auto',custom,{workerProvider:'codex'}),['claude','antigravity-claude','antigravity-gemini','codex']);

  // Invalid config rejected
  const dir=scratch(t);
  const raw=JSON.parse(fs.readFileSync(path.join(PROJECT,'tollkeeper.config.example.json'),'utf8'));
  fs.writeFileSync(path.join(dir,'tollkeeper.config.json'),JSON.stringify({...raw,quotaPolicy:{reserves:{codex:0},rolePreferences:raw.quotaPolicy.rolePreferences}}));
  assert.throws(()=>loadConfig(dir),(e:unknown)=>e instanceof SafeError&&e.code==='CONFIG_INVALID');
  fs.writeFileSync(path.join(dir,'tollkeeper.config.json'),JSON.stringify({...raw,quotaPolicy:{reserves:{codex:15},rolePreferences:{...raw.quotaPolicy.rolePreferences,worker:['different-from-worker','codex']}}}));
  assert.throws(()=>loadConfig(dir),(e:unknown)=>e instanceof SafeError&&e.code==='CONFIG_INVALID');
});

// ---------------------------------------------------------------- 2. Both windows (5h AND weekly) + per-provider reserves + observed estimator + effort mapping

test('both 5-hour and weekly windows are enforced with per-provider reserves, observed consumption, and effort mapping',()=>{
  const cfg=structuredClone(defaults);
  cfg.quotaPolicy.reserves={codex:20,claude:15};

  // Weekly window blocks Codex (used 80% >= 100 - 20) even though 5-hour is low (10%)
  const weeklyBlocked=[snap('codex',10,80),snap('claude',20,20)];
  const selWeekly=selectProviderForRole('worker','auto',weeklyBlocked,cfg,{now:NOW,stage:'worker-round-0',requestedEffort:'medium'});
  assert.equal(selWeekly.ok,true);
  if(selWeekly.ok){
    assert.equal(selWeekly.provider,'claude');
    assert.equal(selWeekly.effort,'medium','1:1 effort mapping keeps medium');
    assert.equal(selWeekly.effortMapping,null);
    assert.equal(selWeekly.switchRecord?.from,'codex');
    assert.equal(selWeekly.switchRecord?.to,'claude');
    assert.equal(selWeekly.switchRecord?.window,'secondary');
    assert.equal(selWeekly.switchRecord?.windowLabel,'haftalık');
    assert.equal(selWeekly.switchRecord?.reservePercent,20);
    assert.equal(selWeekly.switchRecord?.simulated,false);
  }

  // Informational window at 100% must NOT block
  const infoSnap=snap('codex',10,10);
  infoSnap.windows.push({id:'credit_note',usedPercent:100,resetsAt:null,windowMinutes:10080,informational:true});
  const selInfo=selectProviderForRole('ceo','auto',[infoSnap,snap('claude',10,10)],cfg,{now:NOW});
  assert.equal(selInfo.ok,true);
  if(selInfo.ok)assert.equal(selInfo.provider,'codex');

  // Observed per-(provider, role, effort) consumption: 3 high-effort samples of 12 points each -> median 12 * 1.25 = 15 points
  const samples:NativeConsumptionSample[]=[1,2,3].map(i=>({
    id:'s'+i,provider:'codex',model:'gpt-6.1-sol',effort:'high',role:'worker',window:'primary',
    points:12,sessions:1,at:new Date(NOW-i*60_000).toISOString(),
  }));
  // Codex used 68% + 15 est = 83% -> remaining 17% <= 20% reserve -> switches to Claude for high effort
  const selHigh=selectProviderForRole('worker','auto',[snap('codex',68,10),snap('claude',10,10)],cfg,{
    now:NOW,requestedEffort:'high',samples,
  });
  assert.equal(selHigh.ok,true);
  if(selHigh.ok){
    assert.equal(selHigh.provider,'claude');
    assert.equal(selHigh.switchRecord?.code,'QUOTA_PROJECTED_RESERVE');
  }

  // Unsupported effort on substitute provider (e.g. 'ultra' requested -> mapped to 'high' on Claude and recorded)
  const selMap=selectProviderForRole('worker','auto',[snap('codex',90,10),snap('claude',10,10)],cfg,{
    now:NOW,requestedModel:'gpt-6.1-sol',requestedEffort:'ultra',
  });
  assert.equal(selMap.ok,true);
  if(selMap.ok){
    assert.equal(selMap.provider,'claude');
    assert.equal(selMap.effort,'high');
    assert.deepEqual(selMap.effortMapping,{from:'ultra',to:'high'});
    assert.deepEqual(selMap.switchRecord?.effortMapping,{from:'ultra',to:'high'});
  }
});

// ---------------------------------------------------------------- 3. Forced role refusal & both-ineligible waiting_quota with exact earliest resumeAfter

test('forced role never switches and both-ineligible waiting_quota computes exact earliest resumeAfter',()=>{
  const cfg=structuredClone(defaults);
  const snaps=[
    snap('codex',92,20,{primary:'2026-11-22T05:00:00.000Z',secondary:'2026-11-27T18:00:00.000Z'}),
    snap('claude',10,10,{primary:'2026-11-22T03:30:00.000Z',secondary:'2026-11-26T20:00:00.000Z'}),
  ];
  // Forced codex refuses even though claude is wide open
  const forced=selectProviderForRole('worker','codex',snaps,cfg,{now:NOW});
  assert.equal(forced.ok,false);
  if(!forced.ok){
    assert.equal(forced.forced,true);
    assert.equal(forced.code,'WAITING_QUOTA');
    assert.equal(forced.resumeAfter,'2026-11-22T05:00:00.000Z');
    assert.match(forced.message,/Zorunlu Worker/);
    assert.match(forced.message,/Codex/);
  }

  // Both ineligible:
  // Codex blocked by primary (05:00) AND secondary (Nov 27 18:00) -> Codex ready at Nov 27 18:00 (max)
  // Claude blocked ONLY by primary (03:30) (secondary is 30%) -> Claude ready at 03:30
  // Earliest across providers -> min(Nov 27 18:00, 03:30) = 03:30!
  const bothMixed=[
    snap('codex',95,90,{primary:'2026-11-22T05:00:00.000Z',secondary:'2026-11-27T18:00:00.000Z'}),
    snap('claude',92,30,{primary:'2026-11-22T03:30:00.000Z',secondary:'2026-11-26T20:00:00.000Z'}),
  ];
  const waitMixed=selectProviderForRole('ceo','auto',bothMixed,cfg,{now:NOW});
  assert.equal(waitMixed.ok,false);
  if(!waitMixed.ok){
    assert.equal(waitMixed.code,'WAITING_QUOTA');
    assert.equal(waitMixed.resumeAfter,'2026-11-22T03:30:00.000Z');
    assert.equal(waitMixed.waitingQuota?.providers.length,4);
    assert.equal(waitMixed.waitingQuota?.providers[0].blockingWindows.length,2,'both Codex windows reported');
    assert.equal(waitMixed.waitingQuota?.providers[1].blockingWindows.length,1,'Claude primary window reported');
    assert.match(waitMixed.message,/resumeAfter/);
  }

  // Both blocked on both windows (like --simulate-quota codex=95,claude=95):
  // Codex ready at Nov 27 18:00, Claude ready at Nov 26 20:00 -> earliest is Nov 26 20:00
  const bothFull=[
    snap('codex',10,10,{primary:'2026-11-22T05:00:00.000Z',secondary:'2026-11-27T18:00:00.000Z'}),
    snap('claude',10,10,{primary:'2026-11-22T03:30:00.000Z',secondary:'2026-11-26T20:00:00.000Z'}),
  ];
  const waitSim=selectProviderForRole('ceo','auto',bothFull,cfg,{now:NOW,simulatedQuota:{codex:95,claude:95}});
  assert.equal(waitSim.ok,false);
  if(!waitSim.ok){
    assert.equal(waitSim.resumeAfter,'2026-11-26T20:00:00.000Z');
    assert.equal(waitSim.waitingQuota?.simulated,true);
    assert.match(waitSim.message,/SİMÜLE KOTA/);
    assert.match(waitSim.message,/gerçek %10/);
  }
});

// ---------------------------------------------------------------- 4. --simulate-quota parsing, non-mutation & marking

test('--simulate-quota parses, validates, overlays gating only without mutating real snapshots or config, and marks SİMÜLE KOTA',()=>{
  assert.deepEqual(parseSimulateQuota('codex=95'),{codex:95});
  assert.deepEqual(parseSimulateQuota('codex=95,claude=88.5'),{codex:95,claude:88.5});
  for(const bad of ['','codex=101','codex=-1','unknown=50','codex=50,codex=60','codex','=50']){
    assert.throws(()=>parseSimulateQuota(bad),{code:'USAGE'},bad);
  }

  const parsed=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Fix bug','--simulate-quota','codex=95,claude=95','--live']);
  assert.equal(parsed.kind,'run');
  if(parsed.kind==='run')assert.deepEqual(parsed.simulateQuota,{codex:95,claude:95});
  assert.throws(()=>parseNativeRunArgs(['run','--project',FIXTURE,'--baseline-only','--simulate-quota','codex=95']),{code:'USAGE'});

  const real=[snap('codex',12,24),snap('claude',8,19)];
  const overlaid=applySimulatedQuota(real,{codex:95});
  // Real snapshots remain completely untouched
  assert.equal(real[0].windows[0].usedPercent,12);
  assert.equal(real[0].windows[1].usedPercent,24);
  // Overlaid snapshot overrides all non-informational windows while preserving real resetsAt
  assert.equal(overlaid[0].windows[0].usedPercent,95);
  assert.equal(overlaid[0].windows[1].usedPercent,95);
  assert.equal(overlaid[0].windows[0].resetsAt,real[0].windows[0].resetsAt);
  assert.equal(overlaid[1].windows[0].usedPercent,8);

  const banner=formatSimulatedQuotaBanner({codex:95});
  assert.match(banner,/SİMÜLE KOTA/);
  assert.match(banner,/Codex=%95/);
  assert.match(banner,/yapılandırmaya yazılmaz/);

  // Simulated switch record clearly shows SİMÜLE and real %
  const sel=selectProviderForRole('ceo','auto',real,defaults,{now:NOW,stage:'ceo-plan',simulatedQuota:{codex:95}});
  assert.equal(sel.ok,true);
  if(sel.ok){
    assert.equal(sel.provider,'claude');
    assert.equal(sel.switchRecord?.simulated,true);
    assert.equal(sel.switchRecord?.usedPercent,95);
    assert.equal(sel.switchRecord?.realUsedPercent,12);
    const lines=formatProviderSwitchesSection([sel.switchRecord!]);
    assert.equal(lines[0],'Sağlayıcı geçişleri:');
    assert.match(lines[1],/ceo \(ceo-plan\): codex → claude/);
    assert.match(lines[1],/SİMÜLE/);
    assert.match(lines[1],/gerçek %12/);
  }
});

// ---------------------------------------------------------------- 5. `npm start -- quota` output formatting

test('quota command parses and formats windows, reserves, local resetsAt, and per-role statuses',()=>{
  assert.deepEqual(parseNativeRunArgs(['quota']),{kind:'quota'});
  assert.throws(()=>parseNativeRunArgs(['quota','--live']),{code:'USAGE'});

  const snaps=[
    snap('codex',18,42,{primary:'2026-11-22T05:00:00.000Z',secondary:'2026-11-27T18:00:00.000Z'}),
    snap('claude',88,30,{primary:'2026-11-22T04:15:00.000Z',secondary:'2026-11-26T20:00:00.000Z'}),
  ];
  const out=formatQuotaCommandOutput(snaps,defaults,{now:NOW});
  assert.equal(out.anyReadable,true);
  assert.match(out.text,/Codex/);
  assert.match(out.text,/Claude/);
  assert.match(out.text,/5 saatlik/);
  assert.match(out.text,/haftalık/);
  assert.match(out.text,/%15/);
  assert.match(out.text,/uygun/);
  assert.match(out.text,/rezervde/);
  assert.match(out.text,/Rol uygunluğu:/);
  assert.match(out.text,/ceo\s+:\s+uygun -> Codex/);
  assert.match(out.text,/reviewer\s+:\s+uygun -> Codex/);

  const unavail=formatQuotaCommandOutput([
    {provider:'codex',capturedAt:new Date(NOW).toISOString(),updatedAt:null,status:'unavailable',source:null,windows:[]},
    {provider:'claude',capturedAt:new Date(NOW).toISOString(),updatedAt:null,status:'unavailable',source:null,windows:[]},
  ],defaults,{now:NOW});
  assert.equal(unavail.anyReadable,false);
  assert.match(unavail.text,/okunamadı/);
});

// ---------------------------------------------------------------- 6. Provider-agnostic registry (`host-counted` & `none`)

test('provider-agnostic registry supports host-counted providers and never auto-selects quotaSource=none',()=>{
  const extendedRegistry:ProviderQuotaRegistry={
    ...DEFAULT_PROVIDER_REGISTRY,
    'future-counted':{
      id:'future-counted',displayName:'FutureCounted',quotaSource:'host-counted',
      windows:[{id:'daily',label:'günlük',windowMinutes:1440,defaultAllowancePoints:2}],
      defaultReservePercent:10,rolePreferences:{ceo:3,worker:3,reviewer:3},
    },
    'future-none':{
      id:'future-none',displayName:'FutureNone',quotaSource:'none',
      windows:[],defaultReservePercent:15,rolePreferences:{ceo:0,worker:0,reviewer:0},
    },
  };
  const cfg=structuredClone(defaults);
  cfg.quotaPolicy.rolePreferences.worker=['future-none','codex','future-counted'];
  cfg.quotaPolicy.reserves['future-counted']=10;

  // Auto order MUST skip `future-none` even though it is listed first in rolePreferences
  assert.deepEqual(
    resolveRolePreferenceOrder('worker','auto',cfg,{registry:extendedRegistry}),
    ['codex','future-counted'],
  );

  // When codex is blocked, auto switches to `future-counted` (host-counted) using the exact same gating logic
  const snaps:QuotaSnapshot[]=[
    snap('codex',95,20),
    {
      provider:'future-counted' as any,
      capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),status:'ok',source:'host-counted',
      windows:[{id:'daily',usedPercent:25,resetsAt:'2026-11-23T00:00:00.000Z',windowMinutes:1440,informational:false}],
    },
  ];
  const autoRes=selectProviderForRole('worker','auto',snaps,cfg,{now:NOW,registry:extendedRegistry});
  assert.equal(autoRes.ok,true);
  if(autoRes.ok){
    assert.equal(autoRes.provider,'future-counted');
    assert.equal(autoRes.uncheckedNotice,null);
  }

  // When `future-none` is explicitly forced, it runs and emits an uncheckedNotice stating quota was not checked
  const forcedNone=selectProviderForRole('worker','future-none',snaps,cfg,{now:NOW,registry:extendedRegistry});
  assert.equal(forcedNone.ok,true);
  if(forcedNone.ok){
    assert.equal(forcedNone.provider,'future-none');
    assert.notEqual(forcedNone.uncheckedNotice,null);
    assert.equal(forcedNone.uncheckedNotice?.provider,'future-none');
    assert.match(forcedNone.uncheckedNotice!.message,/kota denetimi yapılmadı/);
  }
  const evNone=evaluateProviderQuota('future-none',snaps,cfg,{role:'worker',now:NOW,registry:extendedRegistry});
  assert.equal(evNone.quotaChecked,false);
  assert.equal(evNone.status,'unchecked');
});

// ---------------------------------------------------------------- 7. Mid-run Worker switch with fresh session & per-session re-selection

test('mid-run Worker switch runs repair on substitute provider as a fresh session with verification output and workspace state',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t),stateRoot=path.join(root,'tasks'),source=path.join(root,'repo');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','duration.mjs'),'export const s = (n) => n % 100;\n');

  // Quota changes between sessions:
  // Call 1 (worker round 0): Codex 10%, Claude 10% -> picks Codex
  // Call 2 (worker repair round 1): Codex 94%, Claude 12% -> switches Codex -> Claude (fresh session!)
  // Call 3 (reviewer round 1): Codex 94%, Claude 14% -> worker was Claude, reviewer prefers Codex, switches Codex -> Claude
  let quotaStep=0;
  const quotaReads=[
    [snap('codex',10,10),snap('claude',10,10)],
    [snap('codex',94,10),snap('claude',12,10)],
    [snap('codex',94,10),snap('claude',14,10)],
  ];
  const seenRequests:NativeSessionRequest[]=[];
  const switches:ProviderSwitchRecord[]=[];
  const grant=createRunGrant(source,'Fix modulo bug.',[],{commands:['node --test'],rule:'explicit'},{
    roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
  });

  const taskId='22222222-3333-4444-8555-666666666666';
  let verifyRound=0;
  const report=await runReviewedTask({
    taskId,objective:'Fix totalSeconds % 100 to % 60 in src/duration.mjs.',source,
    scope:{paths:['src/**'],deletePaths:[],protectedPaths:[],maxFiles:2,maxTotalBytes:20000},
    commands:[{id:'verify',argv:['{node}','-e','process.exit(0)'],expectExit:0,timeoutMs:10000}],
    model:'gpt-6.1-sol',effort:'low',timeoutMs:30000,
    review:{model:'sonnet',effort:'low',timeoutMs:30000},
    limits:{maxRepairs:1,maxReviews:2},
  },{
    project:PROJECT,stateRoot,config:defaults,executable:process.execPath,claudeExecutable:process.execPath,
    tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[],reviewer:[]},
    now:()=>new Date(NOW),
    quota:async()=>quotaReads[Math.min(quotaStep++,quotaReads.length-1)],
    observe:async exe=>({executable:exe,version:'0.169.0',sha256:'a'.repeat(64)}),
    verifyRun:async()=>{
      verifyRound++;
      if(verifyRound===1){
        return {exitCode:1,failure:null,durationMs:5,outputTail:'AssertionError: expected 5 to equal 65 at duration.test.mjs:14'};
      }
      return {exitCode:0,failure:null,durationMs:5,outputTail:'all tests passed'};
    },
    roleProviders:{worker:'auto',reviewer:'auto'},
    grant,
    onProviderSwitch:sw=>switches.push(sw),
    session:async req=>{
      seenRequests.push(req);
      if(req.profile==='workspace'){
        if(seenRequests.length===1){
          // Round 0 (Codex): writes a buggy intermediate edit
          fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 80;\n');
          return fakeSessionResult('codex','codex-thread-1');
        }
        // Round 1 repair (switched to Claude fresh session): fixes it cleanly
        fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
        return fakeSessionResult('claude','claude-repair-1');
      }
      return fakeSessionResult('claude','claude-review-1',JSON.stringify({verdict:'approve',summary:'Looks right.',findings:[]}));
    },
  });

  assert.equal(report.status,'accepted',JSON.stringify(report.reasons));
  assert.equal(seenRequests.length,3);
  // Round 0: Codex worker
  assert.equal(seenRequests[0].provider,'codex');
  assert.equal(seenRequests[0].model,'gpt-6.1-sol');
  // Round 1 repair: switched to Claude as a FRESH session (no resumeThreadId) with verification output & workspace state
  assert.equal(seenRequests[1].provider,'claude');
  assert.equal(seenRequests[1].model,'sonnet');
  assert.equal(seenRequests[1].effort,'low');
  assert.equal(seenRequests[1].resumeThreadId,undefined,'mid-run switched repair must be a fresh session');
  assert.equal(seenRequests[1].ephemeral,true);
  assert.match(seenRequests[1].prompt,/fresh repair session/i);
  assert.match(seenRequests[1].prompt,/Current workspace state/);
  assert.match(seenRequests[1].prompt,/src\/duration\.mjs/);
  assert.match(seenRequests[1].prompt,/AssertionError: expected 5 to equal 65/);
  assert.equal(report.rounds[1].worker.resumed,false);
  assert.equal(report.rounds[1].worker.provider,'claude');
  // Round 1 reviewer: Claude (switched from preferred codex because codex is 94%)
  assert.equal(seenRequests[2].provider,'claude');
  assert.equal(report.rounds[1].reviewSession?.provider,'claude');

  // Two switches recorded: worker repair (codex -> claude) and reviewer (codex -> claude)
  assert.equal(switches.length,2);
  assert.equal(switches[0].role,'worker');
  assert.equal(switches[0].from,'codex');
  assert.equal(switches[0].to,'claude');
  assert.equal(switches[1].role,'reviewer');
  assert.equal(switches[1].from,'codex');
  assert.equal(switches[1].to,'claude');

  const verified=verifyReviewedTask(stateRoot,taskId);
  assert.equal(verified.valid,true,JSON.stringify(verified.checks));
});

// ---------------------------------------------------------------- 8. Mid-run CEO final decision switch + both-ineligible grant stop in waiting_quota

test('driveGrant switches CEO on final decision when primary becomes ineligible, and stops in waiting_quota when both are ineligible',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t),source=path.join(root,'repo');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','duration.mjs'),'export const s = (n) => n % 100;\n');
  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));
  const codexQ=reg.providers.codex?.qualified.find(q=>q.surfaces.includes('native-exec'))??{version:'0.169.0',sha256:'a'.repeat(64)};
  const claudeQ=reg.providers.claude?.qualified[0]??{version:'2.1.0',sha256:'b'.repeat(64)};
  const nowIso=new Date(NOW).toISOString();
  const grant=createRunGrant(source,'Fix duration bug.',[],{commands:['node --test'],rule:'explicit'},{
    roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
  });

  // 8a. Both ineligible before CEO slot 0 -> grant stops in waiting_quota, 0 sessions started, resumeAfter persisted
  const ledgerWait=new NativeGrantState(path.join(root,'ledger-wait'));
  try{
    const gid=ledgerWait.submit(grant,{actor:'user',reference:'wait-test'});
    let ceoCalls=0;
    let waiting:WaitingQuotaDetail|null=null;
    const loop=await driveGrant(ledgerWait,gid,{
      task:{
        project:regDir,config:defaults,executable:process.execPath,claudeExecutable:process.execPath,
        tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
        now:()=>new Date(NOW),
        quota:async()=>[
          snap('codex',95,20,{primary:'2026-11-22T06:00:00.000Z'}),
          snap('claude',92,20,{primary:'2026-11-22T04:00:00.000Z'}),
        ],
        observe:async exe=>exe.endsWith('claude')
          ?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}
          :{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
        conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:nowIso}),
        toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
      },
      ceo:{
        available:true,roleChoice:'auto',model:defaults.models.codex,effort:'medium',
        executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),
        tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[]]},
        conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:nowIso}),
        onWaitingQuota:d=>{waiting=d;},
        session:async()=>{ceoCalls++;return fakeSessionResult('codex','never');},
      },
    },{maxSteps:4});

    assert.equal(ceoCalls,0,'no session started when both providers are ineligible');
    assert.equal(loop.state.state,'waiting_quota');
    assert.equal(loop.state.notBefore,Date.parse('2026-11-22T04:00:00.000Z'));
    assert.equal((waiting as WaitingQuotaDetail|null)?.resumeAfter,'2026-11-22T04:00:00.000Z');
  }finally{ledgerWait.close();}

  // 8b. CEO slot 0 on Codex -> Codex becomes ineligible -> CEO slot 1 final decision switches to Claude!
  const ledgerSwitch=new NativeGrantState(path.join(root,'ledger-switch'));
  try{
    const gid=ledgerSwitch.submit(grant,{actor:'user',reference:'ceo-switch-test'});
    let codexDepleted=false;
    const ceoProviders:NativeProvider[]=[];
    const switches:ProviderSwitchRecord[]=[];
    const fakeClaudePath=path.join(root,'fake-claude');
    const planDecision=JSON.stringify({
      kind:'plan',summary:'Fix duration.',tasks:[{
        key:'fix-duration',objective:'Fix modulo in src/duration.mjs.',dependsOn:[],
        scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
        worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'sonnet',effort:'low',objective:null},
        verification:['verify'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,
        rationale:'Simple fix.',
      }],followUp:null,escalation:null,
    });
    const completeDecision=JSON.stringify({kind:'complete',summary:'Done.',tasks:[],followUp:null,escalation:null});

    const loop=await driveGrant(ledgerSwitch,gid,{
      task:{
        project:regDir,config:defaults,executable:process.execPath,claudeExecutable:fakeClaudePath,
        tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
        now:()=>new Date(NOW),
        quota:async()=>codexDepleted
          ?[snap('codex',93,10),snap('claude',10,10)]
          :[snap('codex',10,10),snap('claude',10,10)],
        observe:async exe=>exe===fakeClaudePath
          ?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}
          :{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
        conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:nowIso}),
        verifyRun:async()=>({exitCode:0,failure:null,durationMs:5}),
        toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
        onProviderSwitch:sw=>switches.push(sw),
        session:async req=>{
          if(req.profile==='workspace'){
            fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
            // Deplete Codex right after Worker finishes so CEO final decision must switch to Claude
            codexDepleted=true;
            return fakeSessionResult(req.provider??'codex','w-1');
          }
          return fakeSessionResult(req.provider??'claude','r-1',JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
        },
      },
      ceo:{
        available:true,roleChoice:'auto',model:defaults.models.codex,effort:'medium',
        executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:fakeClaudePath,
        tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[]]},
        conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:nowIso}),
        onProviderSwitch:sw=>switches.push(sw),
        session:async req=>{
          const p=req.provider??'codex';
          ceoProviders.push(p);
          return fakeSessionResult(p,'ceo-'+ceoProviders.length,ceoProviders.length===1?planDecision:completeDecision);
        },
      },
    },{maxSteps:6});

    assert.equal(loop.state.state,'completed',JSON.stringify(loop.stopped));
    assert.deepEqual(ceoProviders,['codex','claude'],'CEO slot 0 on Codex, final decision switched to Claude');
    const ceoSwitch=switches.find(s=>s.role==='ceo');
    assert.ok(ceoSwitch);
    assert.equal(ceoSwitch.stage,'ceo-decision');
    assert.equal(ceoSwitch.from,'codex');
    assert.equal(ceoSwitch.to,'claude');
  }finally{ledgerSwitch.close();}
});
