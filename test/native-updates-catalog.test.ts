// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import type {TestContext} from 'node:test';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import type {ProcessRequest,ProcessResult} from '../src/process.ts';
import {clearDynamicModels,modelProvider,supportedEfforts} from '../src/routing.ts';
import {SafeError} from '../src/security.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {isQualified,loadRegistry,recordQualification} from '../src/providers/versions.ts';
import type {QualifyOptions,QualificationReport} from '../src/providers/qualification.ts';
import {ClaudeEventCollector} from '../src/native/claude-session.ts';
import {AntigravityEventCollector} from '../src/native/antigravity-session.ts';
import {buildCeoPrompt} from '../src/native/ceo-prompt.ts';
import {validateCeoDecision} from '../src/native/ceo-decision.ts';
import {startDashboardServer} from '../src/native/dashboard.ts';
import type {DashboardServerHandle} from '../src/native/dashboard.ts';
import {removeTree} from '../src/native/manifest.ts';
import {
  addUserModel,
  canAutoEnableModel,
  classifyModelRuntimeError,
  compareModelGeneration,
  disableModelOnRuntimeError,
  discoverAllProviderModels,
  effectiveProviderCatalogEntries,
  extractModelGeneration,
  isModelOnProbation,
  isModelProven,
  listAutoEnabledModels,
  loadModelCatalog,
  modelMaturityMap,
  parseAntigravityModels,
  parseClaudeHelpModels,
  parseCodexBundledModels,
  probationModelSet,
  recordModelLiveSuccess,
  recordResolvedModel,
  resolveKnownGoodModel,
  setCatalogModelStatus,
  statusLabelTr,
  syncDiscoveredModels,
  validateForcedRoleSettings,
} from '../src/native/model-catalog.ts';
import {buildPinnedSmokeOptions,runNativeProject} from '../scripts/native-run.ts';
import {runReviewedTask,verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {createHash} from 'node:crypto';
import {driveGrant} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {verifyNativeGrant} from '../src/native/grant-verify.ts';
import {bindLiveTicket,closeLiveTicket,issueNativeRunTicket} from '../src/native/live-ticket.ts';
import {gatedInvoke,requirement} from '../src/native/preflight.ts';
import {addQueueItem,listQueueItems,updateQueueItem} from '../src/native/overnight-queue.ts';
import {runOvernight} from '../src/native/overnight.ts';
import {selectProviderForRole} from '../src/native/quota-policy.ts';
import {createRunGrant,effectiveRoleSelection,parseNativeRunArgs} from '../src/native/run-project.ts';
import {conformancePassed} from '../src/native/sandbox-conformance.ts';
import {REVIEW_PROFILE} from '../src/native/sandbox-profile.ts';
import {
  inspectUpdateStatusLocal,
  isUpdateCheckDue,
  runUpdateCheck,
} from '../src/native/updates.ts';
import {
  applyAssistedCliUpdate,
  classifyInstallLockError,
  explainUpdateBlockerTr,
  isTempNpmPath,
  loadRollbackTargets,
  repairBrokenCli,
  resolveCodexExecutableFromNpm,
  rollbackCommandFor,
  runSupervisedLiveSmokePromotion,
  syncCodexExecutableConfig,
  updateCommandFor,
  verifyInstalledCli,
} from '../src/native/cli-update.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const BASE_NOW=Date.parse('2026-11-22T12:00:00.000Z');
const HOUR=3_600_000;

function scratch(t:TestContext):string {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'f12-test-'));
  t.after(()=>{
    clearDynamicModels();
    removeTree(root);
  });
  return root;
}

function makeFakeBinaries(root:string) {
  const binDir=path.join(root,'bin');
  fs.mkdirSync(binDir,{recursive:true});
  const codex=path.join(binDir,'codex.exe');
  const claude=path.join(binDir,'claude.exe');
  const agy=path.join(binDir,'agy.exe');
  fs.writeFileSync(codex,'codex-binary-v0.169.0');
  fs.writeFileSync(claude,'claude-binary-v2.1.330');
  fs.writeFileSync(agy,'agy-binary-v1.5.14');
  const cfg=structuredClone(defaults);
  cfg.executables.codex=codex;
  cfg.executables.claude=claude;
  cfg.executables.antigravity=agy;
  return {codex,claude,agy,cfg};
}

function snap(provider:string,primaryUsed:number,secondaryUsed:number):QuotaSnapshot {
  const iso=new Date(BASE_NOW).toISOString();
  return {
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:iso,
    updatedAt:iso,
    status:'ok',
    source:'oauth',
    windows:[
      {id:'primary',usedPercent:primaryUsed,resetsAt:new Date(BASE_NOW+3*HOUR).toISOString(),windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:secondaryUsed,resetsAt:new Date(BASE_NOW+5*24*HOUR).toISOString(),windowMinutes:10080,informational:false},
    ],
  };
}

function rawRequest(options:{port:number;method?:string;path:string;headers?:Record<string,string>;body?:string}) {
  return new Promise<{status:number;headers:http.IncomingHttpHeaders;body:string}>((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:options.port,method:options.method??'GET',path:options.path,headers:options.headers},res=>{
      const chunks:Buffer[]=[];
      res.on('data',(c:Buffer)=>chunks.push(c));
      res.on('end',()=>resolve({status:res.statusCode??0,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);
    if(options.body!==undefined)req.write(options.body);
    req.end();
  });
}

function authedPost(handle:DashboardServerHandle,reqPath:string,payload:unknown) {
  return rawRequest({
    port:handle.port,
    method:'POST',
    path:reqPath,
    headers:{Host:`127.0.0.1:${handle.port}`,Origin:handle.origin,'X-Dashboard-Token':handle.token,'Content-Type':'application/json'},
    body:JSON.stringify(payload),
  });
}

function authedGet(handle:DashboardServerHandle,reqPath:string) {
  return rawRequest({
    port:handle.port,
    method:'GET',
    path:reqPath,
    headers:{Host:`127.0.0.1:${handle.port}`,'X-Dashboard-Token':handle.token},
  });
}

// ---------------------------------------------------------------- 1. Discovery parsing per provider

test('model discovery parsers handle Codex bundled JSON, Claude --help aliases, and Antigravity tab-separated models',()=>{
  const codexOut=JSON.stringify({
    models:[
      {slug:'gpt-6.1-sol',display_name:'GPT-6.1-Sol',visibility:'list',supported_reasoning_levels:[{effort:'low'},{effort:'medium'},{effort:'high'}]},
      {slug:'gpt-6.2-next',display_name:'GPT-6.2-Next',visibility:'list',supported_reasoning_levels:['low','medium','high','xhigh']},
      {slug:'gpt-daybreak-hidden',display_name:'Internal',visibility:'hide',supported_reasoning_levels:[{effort:'low'}]},
    ],
  });
  const codexModels=parseCodexBundledModels(codexOut);
  assert.deepEqual(codexModels.map(m=>({model:m.model,efforts:m.efforts})),[
    {model:'gpt-6.1-sol',efforts:['low','medium','high']},
    {model:'gpt-6.2-next',efforts:['low','medium','high','xhigh']},
  ]);

  const claudeHelp=`
Usage: claude [options]
  --model <model>   Model for the current session. Use an alias for the latest model (e.g. 'fable', 'opus', 'haiku', or 'sonnet') or a model's full name.
  --effort <level>  Effort level for the current session (low, medium, high, xhigh, max)
`;
  const claudeModels=parseClaudeHelpModels(claudeHelp);
  assert.deepEqual(claudeModels.map(m=>m.model),['sonnet','opus','haiku','fable']);
  assert.deepEqual(claudeModels[0].efforts,['low','medium','high','xhigh','max']);

  const agyOut=[
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n');
  const agyModels=parseAntigravityModels(agyOut);
  assert.deepEqual(agyModels.map(m=>({provider:m.provider,model:m.model,efforts:m.efforts})),[
    {provider:'antigravity-gemini',model:'gemini-4-neon-high',efforts:['n/a']},
    {provider:'antigravity-gemini',model:'gemini-3.8-flash-medium',efforts:['n/a']},
    {provider:'antigravity-claude',model:'claude-opus-5-5-high',efforts:['n/a']},
    {provider:'antigravity-claude',model:'gpt-oss-120b-medium',efforts:['n/a']},
  ]);
});

test('ClaudeEventCollector captures concrete resolved model ID from stream-json and catalog persists it',t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);
  const collector=new ClaudeEventCollector({workspace:FIXTURE,profile:'review'});
  collector.line(JSON.stringify({type:'system',subtype:'init',session_id:'sess-123456',model:'claude-sonnet-4-6-20260514'}));
  collector.line(JSON.stringify({type:'assistant',session_id:'sess-123456',message:{model:'claude-sonnet-4-6-20260514',content:[{type:'text',text:'{"verdict":"approve","summary":"ok","findings":[]}'}]}}));
  collector.line(JSON.stringify({type:'result',session_id:'sess-123456',subtype:'success',is_error:false,usage:{input_tokens:10,output_tokens:5}}));
  assert.equal(collector.resolvedModel,'claude-sonnet-4-6-20260514');

  // Record in catalog on the sonnet alias
  syncDiscoveredModels(root,cfg,{
    claude:{ok:true,models:[{provider:'claude',model:'sonnet',displayName:'Claude (sonnet)',efforts:['low','medium','high']}]},
  },{now:()=>BASE_NOW});
  recordResolvedModel(root,cfg,'claude','sonnet','claude-sonnet-4-6-20260514',{now:()=>BASE_NOW+1000});
  const loaded=loadModelCatalog(root,cfg);
  const sonnet=loaded.models.find(m=>m.provider==='claude'&&m.model==='sonnet')!;
  assert.equal(sonnet.lastResolvedModel,'claude-sonnet-4-6-20260514');
});

// ---------------------------------------------------------------- 2. Catalog transitions, auto-enable defaults, auto-disable fallback, manual add

test('catalog enforces auto-enable defaults per provider, new->enabled->gone transitions, manual add, and auto-disable with fallback',t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);
  let clock=BASE_NOW;

  // Verify defaults: codex & claude true; antigravity-gemini & antigravity-claude false
  assert.deepEqual(loadConfig(PROJECT).catalog.autoEnableNewModels,{
    codex:true,
    claude:true,
    'antigravity-gemini':false,
    'antigravity-claude':false,
  });
  assert.equal(loadConfig(PROJECT).updateCheck.intervalHours,48);

  // First discovery: brand new models on all providers
  const sync1=syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.3-nova',displayName:'GPT-6.3-Nova',efforts:['low','medium','high','xhigh']},
    ]},
    claude:{ok:true,models:[
      {provider:'claude',model:'sonnet',displayName:'Claude Sonnet',efforts:['low','medium','high']},
      {provider:'claude',model:'haiku',displayName:'Claude Haiku',efforts:['low','medium']},
    ]},
    'antigravity-gemini':{ok:true,models:[
      {provider:'antigravity-gemini',model:'gemini-3.8-flash-medium',displayName:'Flash Medium',efforts:['n/a']},
      {provider:'antigravity-gemini',model:'gemini-5-alpha-high',displayName:'Gemini 5 Alpha',efforts:['n/a']},
    ]},
    'antigravity-claude':{ok:true,models:[
      {provider:'antigravity-claude',model:'claude-opus-5-5-high',displayName:'Opus 5.5 High',efforts:['n/a']},
    ]},
  },{now:()=>clock});

  const nova=sync1.catalog.models.find(m=>m.model==='gpt-6.3-nova')!;
  assert.equal(nova.status,'enabled','codex same/newer generation models auto-enable by default');
  assert.equal(nova.autoEnabled,true);
  assert.equal(nova.maturity,'probation','newly auto-enabled model starts on probation (deneme)');
  const haiku=sync1.catalog.models.find(m=>m.model==='haiku')!;
  assert.equal(haiku.status,'new','unversioned alias without parseable generation stays new (manual enable)');
  assert.equal(haiku.autoEnabled,false);
  assert.ok(haiku.statusReason);
  const gem5=sync1.catalog.models.find(m=>m.model==='gemini-5-alpha-high')!;
  assert.equal(gem5.status,'new','antigravity-gemini new models stay new (not auto-enabled)');
  assert.equal(gem5.autoEnabled,false);
  const agyOpus=sync1.catalog.models.find(m=>m.model==='claude-opus-5-5-high')!;
  assert.equal(agyOpus.status,'new','antigravity-claude new models stay new (not auto-enabled)');
  assert.equal(agyOpus.autoEnabled,false);
  assert.deepEqual(listAutoEnabledModels(sync1.catalog).map(m=>`${m.provider}/${m.model}`).sort(),['codex/gpt-6.3-nova']);

  // New (not enabled) model is excluded from effective catalog; auto-enabled model IS included and recognized by routing
  assert.equal(effectiveProviderCatalogEntries(cfg,sync1.catalog,'antigravity-gemini').some(e=>e.model==='gemini-5-alpha-high'),false);
  assert.equal(effectiveProviderCatalogEntries(cfg,sync1.catalog,'codex').some(e=>e.model==='gpt-6.3-nova'),true);
  assert.equal(modelProvider('gpt-6.3-nova'),'codex');
  assert.deepEqual(supportedEfforts('codex','gpt-6.3-nova'),['low','medium','high','xhigh']);

  // Manual toggle: new -> enabled
  const enabledGem=setCatalogModelStatus(root,cfg,'antigravity-gemini','gemini-5-alpha-high','enabled',{now:()=>clock+1000});
  assert.equal(enabledGem.status,'enabled');

  // Manual user add
  const userAdded=addUserModel(root,cfg,{provider:'codex',model:'gpt-custom-local',efforts:['low','medium']},{now:()=>clock+2000});
  assert.equal(userAdded.source,'user');
  assert.equal(userAdded.status,'enabled');
  assert.deepEqual(userAdded.efforts,['low','medium']);

  // Second discovery: gpt-6.3-nova disappears -> becomes 'gone', never selected, cannot be re-enabled; user-added model stays enabled!
  clock+=HOUR;
  const sync2=syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
    ]},
  },{now:()=>clock});
  const novaGone=sync2.catalog.models.find(m=>m.model==='gpt-6.3-nova')!;
  assert.equal(novaGone.status,'gone');
  assert.equal(effectiveProviderCatalogEntries(cfg,sync2.catalog,'codex').some(e=>e.model==='gpt-6.3-nova'),false);
  assert.equal(effectiveProviderCatalogEntries(cfg,sync2.catalog,'codex').some(e=>e.model==='gpt-custom-local'),true,'source=user models are never marked gone');
  assert.throws(()=>setCatalogModelStatus(root,cfg,'codex','gpt-6.3-nova','enabled'),{code:'MODEL_GONE'});

  // Auto-disable after runtime model/availability/entitlement error with fallback to previous model
  assert.equal(classifyModelRuntimeError(['TURN_FAILED'],'Error: model_not_found: haiku is not available'),'MODEL_NOT_FOUND');
  assert.equal(classifyModelRuntimeError(['CLAUDE_RESULT_ERROR'],'You are not entitled to access this model'),'MODEL_ENTITLEMENT_DENIED');
  assert.equal(classifyModelRuntimeError(['TIMEOUT'],'timed out waiting for response'),null);

  const fb=disableModelOnRuntimeError(root,cfg,'claude','haiku','MODEL_ENTITLEMENT_DENIED',{
    previousModel:'sonnet',
    requestedEffort:'low',
    now:()=>clock+5000,
  });
  assert.equal(fb.disabled,true);
  assert.equal(fb.fallbackModel,'sonnet');
  assert.equal(fb.fallbackEffort,'low');
  const afterFb=loadModelCatalog(root,cfg);
  const haikuAfter=afterFb.models.find(m=>m.provider==='claude'&&m.model==='haiku')!;
  assert.equal(haikuAfter.status,'unavailable');
  assert.equal(haikuAfter.lastError,'MODEL_ENTITLEMENT_DENIED');
});

// ---------------------------------------------------------------- 3. 48 h due logic, notices without auto-use, overnight summary notices

test('update check enforces 48 h due interval, produces notices without auto-using newer CLI, and overnight writes notices to summary.md',async t=>{
  const root=scratch(t);
  const {codex,claude,agy,cfg}=makeFakeBinaries(root);

  assert.equal(isUpdateCheckDue({lastCheckedAt:null},48,BASE_NOW),true);
  assert.equal(isUpdateCheckDue({lastCheckedAt:new Date(BASE_NOW-47*HOUR).toISOString()},48,BASE_NOW),false);
  assert.equal(isUpdateCheckDue({lastCheckedAt:new Date(BASE_NOW-48*HOUR).toISOString()},48,BASE_NOW),true);
  assert.equal(isUpdateCheckDue({lastCheckedAt:new Date(BASE_NOW+2*HOUR).toISOString()},48,BASE_NOW),true);

  let patched=false;
  const runner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    const ok=(stdout:string)=>({stdout,stderr:'',exitCode:0,durationMs:1});
    if(req.args.includes('--version')){
      if(req.executable===codex)return ok('codex-cli 0.169.0\n');
      if(req.executable===claude)return ok(patched?'2.1.331 (Claude Code)\n':'2.1.330 (Claude Code)\n');
      if(req.executable===agy)return ok(patched?'1.5.15\n':'1.5.14\n');
    }
    if(req.executable===codex&&req.args.includes('--bundled')){
      return ok(JSON.stringify({models:[{slug:'gpt-6.1-sol',visibility:'list',supported_reasoning_levels:[{effort:'low'},{effort:'medium'},{effort:'high'}]},{slug:'gpt-6.4-auto',visibility:'list',supported_reasoning_levels:[{effort:'low'},{effort:'medium'},{effort:'high'}]}]}));
    }
    if(req.executable===claude&&req.args.includes('--help')){
      return ok(`--model <model> Use an alias (e.g. 'sonnet', 'opus', 'fable')\n--effort <level> (low, medium, high)`);
    }
    if(req.executable===agy&&req.args[0]==='--help'){
      return ok('--print --model --effort --settings --output-format --json-schema --disable-slash-commands --print-timeout --add-dir');
    }
    if(req.executable===agy&&req.args[0]==='models'){
      return ok('Fetching available models...\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n');
    }
    return {stdout:'',stderr:'',exitCode:1,durationMs:1};
  };

  let fetchCalls=0;
  const sources={
    codex:async()=>{fetchCalls++;return '0.175.0';},
    claude:async()=>{fetchCalls++;return '2.1.330';},
  };

  // Pre-qualify current versions so only Codex update-available notice fires
  const initStatus=await inspectUpdateStatusLocal(root,cfg,{runner,now:()=>BASE_NOW});
  recordQualification(root,'codex',{version:'0.169.0',sha256:initStatus.providers.codex!.installedSha256!,surfaces:['native-exec'],level:'live',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'test'});
  recordQualification(root,'claude',{version:'2.1.330',sha256:initStatus.providers.claude!.installedSha256!,surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'test'});
  recordQualification(root,'antigravity',{version:'1.5.14',sha256:initStatus.providers.antigravity!.installedSha256!,surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'test'});
  // Write passing conformance for workspace & ceo bound to codex SHA
  for(const [dir,profile] of [['workspace-sandbox','native-workspace'],['ceo-sandbox','native-ceo']] as const){
    const rdir=path.join(root,'qualification-reports',dir,'run-001');
    fs.mkdirSync(rdir,{recursive:true});
    fs.writeFileSync(path.join(rdir,'verification.json'),JSON.stringify({
      passed:true,profile:{name:profile},cli:{observedSha256:initStatus.providers.codex!.installedSha256},createdAt:new Date(BASE_NOW).toISOString(),
    }));
  }

  // First check is due -> runs
  const first=await runUpdateCheck(root,cfg,{now:()=>BASE_NOW,runner,sources});
  assert.equal(first.ran,true);
  assert.equal(fetchCalls,2);
  assert.equal(first.state.providers.codex?.updateAvailable,true);
  assert.equal(first.state.providers.codex?.latestVersion,'0.175.0');
  assert.ok(first.notices.some(n=>n.includes('0.169.0 → 0.175.0')));
  assert.ok(first.autoEnabledModels.includes('codex/gpt-6.4-auto'));
  // Registry must NOT contain 0.175.0 (never auto-used or auto-qualified!)
  assert.equal(loadRegistry(root).providers.codex?.qualified.some(q=>q.version==='0.175.0'),false);

  patched=true;
  const pending=await inspectUpdateStatusLocal(root,cfg,{runner,now:()=>BASE_NOW+24*HOUR});
  assert.match(pending.providers.antigravity?.notice??'',/Otomatik doğrulama bir sonraki çalıştırmada yapılacak/);
  const cached=await runUpdateCheck(root,cfg,{now:()=>BASE_NOW+24*HOUR,runner,sources});
  assert.equal(cached.ran,false);
  assert.equal(fetchCalls,2);
  assert.match(cached.state.providers.antigravity?.notice??'',/otomatik yeniden doğrulandı/);
  assert.equal(cached.state.providers.antigravity?.unqualifiedInstalled,false);
  assert.match(cached.state.providers.claude?.notice??'',/Doğrula.*cli-surface.*CAPABILITY_MISSING/);
  const registry=loadRegistry(root);
  assert.ok(registry.providers.antigravity?.qualified.some(q=>q.version==='1.5.15'&&q.surfaces.includes('native-worker-hosttool')));
  assert.ok(registry.providers.claude?.rejected.some(q=>q.version==='2.1.331'));
  assert.equal(cached.state.providers.claude?.unqualifiedInstalled,true);

  // Forced check runs immediately even inside 48 h window
  const forced=await runUpdateCheck(root,cfg,{force:true,now:()=>BASE_NOW+24*HOUR,runner,sources});
  assert.equal(forced.ran,true);
  assert.equal(fetchCalls,4);

  // Overnight puts update notices & auto-enabled models into summary.md without installing/qualifying
  const ovRuns=path.join(root,'runs','overnight');
  const ovState=path.join(root,'.state','overnight');
  const ovRes=await runOvernight({},new AbortController().signal,{
    projectRoot:root,
    stateDir:ovState,
    overnightRunsRoot:ovRuns,
    config:cfg,
    now:()=>BASE_NOW+25*HOUR,
    keepAwake:async()=>({active:false,release:async()=>{}}),
    checkUpdates:async()=>first,
    runItem:async()=>{throw new Error('empty queue should not run items');},
    onLog:()=>{},
  });
  const summaryMd=fs.readFileSync(ovRes.summaryPath,'utf8');
  assert.match(summaryMd,/## Güncelleme ve Model Bildirimleri/);
  assert.match(summaryMd,/0\.169\.0 → 0\.175\.0/);
  assert.match(summaryMd,/otomatik etkinleştirildi/);
  assert.match(summaryMd,/codex\/gpt-6\.4-auto/);
});

// ---------------------------------------------------------------- 4. Assisted update ordering, rollback record, failure at each step, unqualified-SHA re-qualification

test('assisted CLI update enforces confirmation, records rollback before install, fails cleanly at each step with rollback command, and promotes only after separate smoke confirmation',async t=>{
  const root=scratch(t);
  const {codex,cfg}=makeFakeBinaries(root);
  const trace:string[]=[];

  // Refuses without explicit confirmation
  await assert.rejects(()=>applyAssistedCliUpdate(root,cfg,'codex',{confirmed:false}),{code:'CONFIRM_REQUIRED'});
  await assert.rejects(()=>verifyInstalledCli(root,cfg,'codex',{confirmed:false}),{code:'CONFIRM_REQUIRED'});
  await assert.rejects(()=>runSupervisedLiveSmokePromotion(root,cfg,'codex',{confirmed:false}),{code:'CONFIRM_REQUIRED'});

  // Seed qualified old version 0.169.0
  const oldRunner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    if(req.args.includes('--version'))return {stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1};
    return {stdout:'',stderr:'',exitCode:1,durationMs:1};
  };
  const oldSt=await inspectUpdateStatusLocal(root,cfg,{runner:oldRunner,now:()=>BASE_NOW});
  const oldSha=oldSt.providers.codex!.installedSha256!;
  recordQualification(root,'codex',{version:'0.169.0',sha256:oldSha,surfaces:['native-exec'],level:'live',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'old-live'});

  // Failure at step (b) install: rollback target is recorded, auto-rollback attempted, and rollback command returned
  const failInstall=await applyAssistedCliUpdate(root,cfg,'codex',{
    confirmed:true,
    targetVersion:'0.175.0',
    now:()=>BASE_NOW,
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version'))return {stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1};
      if(req.args.includes('@openai/codex@0.175.0')){
        trace.push('install-fail');
        return {stdout:'',stderr:'npm ERR! code EBUSY\nnpm ERR! syscall unlink',exitCode:1,durationMs:1};
      }
      if(req.args.includes('@openai/codex@0.169.0')){
        trace.push('auto-rollback');
        return {stdout:'restored 0.169.0\n',stderr:'',exitCode:0,durationMs:1};
      }
      return {stdout:'',stderr:'',exitCode:1,durationMs:1};
    },
  });
  assert.equal(failInstall.ok,false);
  assert.equal(failInstall.failedStep,'install');
  assert.equal(failInstall.failedCheck,'INSTALL_EBUSY');
  assert.equal(failInstall.rollbackCommand,'npm install -g @openai/codex@0.169.0');
  assert.equal(failInstall.rollbackOutcome?.attempted,true);
  assert.equal(failInstall.rollbackOutcome?.succeeded,true);
  assert.equal(failInstall.rollbackOutcome?.versionMatched,true);
  assert.equal(failInstall.rollbackOutcome?.shaMatched,true);
  assert.match(failInstall.lockErrorExplanation??'',/EBUSY/i);
  assert.deepEqual(trace,['install-fail','auto-rollback']);
  assert.equal(loadRollbackTargets(root).codex?.previousVersion,'0.169.0');
  assert.equal(loadRollbackTargets(root).codex?.previousSha256,oldSha);

  // Failure at step (c) sandbox conformance (native-review fails): previous qualified record stays the ONLY live version!
  let installedVersion='0.169.0';
  const upgradingRunner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    if(req.args.includes('--version'))return {stdout:`codex-cli ${installedVersion}\n`,stderr:'',exitCode:0,durationMs:1};
    if(req.args.includes('install')&&req.args.includes('@openai/codex@0.175.0')){
      trace.push('install-new');
      fs.writeFileSync(codex,'codex-binary-v0.175.0');
      installedVersion='0.175.0';
      return {stdout:'added 1 package\n',stderr:'',exitCode:0,durationMs:1};
    }
    if(req.args.includes('--bundled'))return {stdout:JSON.stringify({models:[{slug:'gpt-6.1-sol',visibility:'list',supported_reasoning_levels:[{effort:'low'},{effort:'medium'},{effort:'high'}]}]}),stderr:'',exitCode:0,durationMs:1};
    return {stdout:'',stderr:'',exitCode:0,durationMs:1};
  };
  const fakeQualify=async(opts:QualifyOptions):Promise<QualificationReport>=>{
    trace.push('qualify');
    const st=await inspectUpdateStatusLocal(root,cfg,{runner:upgradingRunner,now:()=>BASE_NOW});
    const sha=st.providers.codex!.installedSha256!;
    recordQualification(root,'codex',{version:'0.175.0',sha256:sha,surfaces:['native-exec'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'qual-0.175.0'});
    return {
      kind:'provider-qualification',version:1,provider:'codex',cliVersion:'0.175.0',sha256:sha,startedAt:new Date(BASE_NOW).toISOString(),
      modelCalls:0,quotaPolls:0,networkRequests:0,level:'offline',checks:[{id:'identity',passed:true,code:null,detail:{}}],
      surfaces:[{surface:'native-exec',qualified:true,reason:null}],outcome:'qualified',registryUpdated:true,reportFile:'qual-0.175.0.json',
    };
  };
  let confSeq=0;
  const writeFakeConf=(dir:string,prof:string,sha:string,passed:boolean)=>{
    confSeq+=1;
    const rdir=path.join(root,'qualification-reports',dir,`run-${String(confSeq).padStart(4,'0')}-${prof}`);
    fs.mkdirSync(rdir,{recursive:true});
    const file=path.join(rdir,'verification.json');
    fs.writeFileSync(file,JSON.stringify({passed,profile:{name:prof},cli:{observedSha256:sha},createdAt:new Date(BASE_NOW+confSeq*1000).toISOString()}));
    return file;
  };
  const failReviewSandbox=(async(opts:any)=>{
    trace.push('sandbox:'+opts.profile);
    const passed=opts.profile!=='review';
    const dir=opts.profile==='ceo'?'ceo-sandbox':opts.profile==='review'?'review-sandbox':'workspace-sandbox';
    const prof=opts.profile==='ceo'?'native-ceo':opts.profile==='review'?'native-review':'native-workspace';
    const file=writeFakeConf(dir,prof,opts.sha256,passed);
    return {report:{passed,blockers:passed?[]:['SANDBOX_PROBE_FAILED:write-workspace'],run:path.relative(root,path.dirname(file))},path:file};
  }) as any;

  trace.length=0;
  const failSandbox=await applyAssistedCliUpdate(root,cfg,'codex',{
    confirmed:true,
    targetVersion:'0.175.0',
    now:()=>BASE_NOW,
    listRunningProcesses:async()=>[],
    runner:upgradingRunner,
    qualify:fakeQualify,
    workspaceSandbox:failReviewSandbox,
    toolchain:async()=>({node:process.execPath,git:process.execPath,gitRoot:path.dirname(process.execPath),npmCommand:'npm',tsc:null,tscRoot:null}),
  });
  assert.equal(failSandbox.ok,false);
  assert.equal(failSandbox.failedStep,'sandbox-review');
  assert.equal(failSandbox.failedCheck,'native-review:SANDBOX_PROBE_FAILED:write-workspace');
  assert.equal(failSandbox.rollbackCommand,'npm install -g @openai/codex@0.169.0');
  assert.deepEqual(trace,['install-new','qualify','sandbox:workspace','sandbox:ceo','sandbox:review']);
  // 0.175.0 is NOT live-qualified; old 0.169.0 stays live-qualified
  const newSha=failSandbox.installedAfter.sha256!;
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec','0.175.0',newSha,'live'),false);
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec','0.169.0',oldSha,'live'),true);

  // External update detection + re-qualification without reinstall (verifyInstalledCli) + separate live smoke promotion
  const extBin=codex;
  fs.writeFileSync(extBin,'codex-binary-v0.176.0-external');
  installedVersion='0.176.0';
  const extStatus=await inspectUpdateStatusLocal(root,cfg,{runner:upgradingRunner,now:()=>BASE_NOW});
  assert.equal(extStatus.providers.codex?.unqualifiedInstalled,true);
  assert.match(extStatus.providers.codex?.notice??'',/Kurulu sürüm doğrulanmamış — Doğrula/);

  const extSha=extStatus.providers.codex!.installedSha256!;
  const verifyTrace:string[]=[];
  const verified=await verifyInstalledCli(root,cfg,'codex',{
    confirmed:true,
    now:()=>BASE_NOW,
    runner:upgradingRunner,
    qualify:async()=>{
      verifyTrace.push('qualify');
      recordQualification(root,'codex',{version:'0.176.0',sha256:extSha,surfaces:['native-exec'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'qual-0.176.0'});
      return {
        kind:'provider-qualification',version:1,provider:'codex',cliVersion:'0.176.0',sha256:extSha,startedAt:new Date(BASE_NOW).toISOString(),
        modelCalls:0,quotaPolls:0,networkRequests:0,level:'offline',checks:[{id:'identity',passed:true,code:null,detail:{}}],
        surfaces:[{surface:'native-exec',qualified:true,reason:null}],outcome:'qualified',registryUpdated:true,reportFile:'qual-0.176.0.json',
      };
    },
    workspaceSandbox:(async(opts:any)=>{
      verifyTrace.push('sandbox:'+opts.profile);
      const dir=opts.profile==='ceo'?'ceo-sandbox':opts.profile==='review'?'review-sandbox':'workspace-sandbox';
      const prof=opts.profile==='ceo'?'native-ceo':opts.profile==='review'?'native-review':'native-workspace';
      const file=writeFakeConf(dir,prof,opts.sha256,true);
      return {report:{passed:true,blockers:[],run:path.relative(root,path.dirname(file))},path:file};
    }) as any,
    toolchain:async()=>({node:process.execPath,git:process.execPath,gitRoot:path.dirname(process.execPath),npmCommand:'npm',tsc:null,tscRoot:null}),
  });
  assert.equal(verified.ok,true);
  assert.equal(verified.readyForSmoke,true);
  assert.equal(verified.promotedToLive,false,'Step c never promotes to live without Step d');
  assert.deepEqual(verifyTrace,['qualify','sandbox:workspace','sandbox:ceo','sandbox:review']);
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec','0.176.0',extSha,'live'),false);

  // Separate live smoke confirmation promotes 0.176.0 to live!
  const smokeFail=await runSupervisedLiveSmokePromotion(root,cfg,'codex',{
    confirmed:true,
    now:()=>BASE_NOW,
    runner:upgradingRunner,
    runSmoke:async()=>({passed:false,runId:'smoke-fail-1',reportPath:'runs/native/smoke-fail-1/report.json',code:'TEST_FAILED'}),
  });
  assert.equal(smokeFail.ok,false);
  assert.equal(smokeFail.promotedToLive,false);
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec','0.176.0',extSha,'live'),false);

  const smokePass=await runSupervisedLiveSmokePromotion(root,cfg,'codex',{
    confirmed:true,
    now:()=>BASE_NOW,
    runner:upgradingRunner,
    runSmoke:async()=>({passed:true,runId:'smoke-ok-1',reportPath:'runs/native/smoke-ok-1/report.json',code:'GRANT_COMPLETED'}),
  });
  assert.equal(smokePass.ok,true);
  assert.equal(smokePass.promotedToLive,true);
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec','0.176.0',extSha,'live'),true);

  // Check rollback command generation per provider
  assert.equal(rollbackCommandFor('codex','C:/npm/codex.exe','0.169.0'),'npm install -g @openai/codex@0.169.0');
  assert.equal(rollbackCommandFor('claude','C:/Tools/Claude/claude.exe','2.1.330'),'"C:/Tools/Claude/claude.exe" install 2.1.330 --force');
  assert.equal(rollbackCommandFor('claude','C:/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe','2.1.330'),'npm install -g @anthropic-ai/claude-code@2.1.330');
});

// ---------------------------------------------------------------- 5. Forced model/effort validation, grant narrowing, CEO rubric, queue persistence, CLI arg parsing

test('forced model/effort settings validate against catalog, narrow grants, persist in queue, and CEO prompt includes updated rubric',t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);

  syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-pro',displayName:'GPT-6.2-Pro',efforts:['medium','high']},
    ]},
    'antigravity-gemini':{ok:true,models:[
      {provider:'antigravity-gemini',model:'gemini-3.8-flash-medium',displayName:'Flash Medium',efforts:['n/a']},
      {provider:'antigravity-gemini',model:'gemini-4-neon-high',displayName:'Neon High',efforts:['n/a']},
    ]},
  },{now:()=>BASE_NOW});
  const catalog=loadModelCatalog(root,cfg);

  // Valid forced settings pass
  const ok=validateForcedRoleSettings({
    worker:'codex',
    roleModels:{worker:{model:'gpt-6.2-pro',effort:'high'}},
  },cfg,catalog);
  assert.deepEqual(ok,{worker:{model:'gpt-6.2-pro',effort:'high'}});

  // Unsupported effort for model rejected
  assert.throws(()=>validateForcedRoleSettings({
    worker:'codex',
    roleModels:{worker:{model:'gpt-6.2-pro',effort:'low'}},
  },cfg,catalog),{code:'EFFORT_UNSUPPORTED'});

  const newModel={worker:{model:'gemini-4-neon-high',effort:'n/a' as const}};
  assert.deepEqual(validateForcedRoleSettings({worker:'antigravity-gemini',roleModels:newModel},cfg,catalog),{worker:{model:'gemini-4-neon',effort:'high'}});

  // Provider/model mismatch rejected
  assert.throws(()=>validateForcedRoleSettings({
    worker:'claude',
    roleModels:{worker:{model:'gpt-6.2-pro',effort:'high'}},
  },cfg,catalog),{code:'MODEL_UNSUPPORTED'});

  // Grant narrows Worker to forced model + effort so CEO cannot pick another model
  const grant=createRunGrant(FIXTURE,'Fix duration.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:effectiveProviderCatalogEntries(cfg,catalog,'codex'),
    roleProviders:{ceo:'auto',worker:'codex',reviewer:'auto'},
    roleModels:{worker:{model:'gpt-6.2-pro',effort:'high'}},
  });
  assert.deepEqual(grant.models.filter(m=>m.role==='worker'),[{role:'worker',model:'gpt-6.2-pro',efforts:['high']}]);

  // CEO decision trying a different worker model is rejected by Host
  const badDec=validateCeoDecision({
    kind:'plan',summary:'Plan',followUp:null,escalation:null,
    tasks:[{
      key:'fix-1',objective:'Fix it.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:10000},
      worker:{model:'gpt-6.1-sol',effort:'low'},
      review:{model:'gpt-6.1-sol',effort:'low',objective:null},
      verification:['test'],limits:{maxRepairs:1,maxReviews:2},persistentWorker:true,commandNetwork:false,rationale:'r',
    }],
  },grant,{tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:0});
  assert.equal(badDec.ok,false);

  // CEO prompt includes the updated model/effort rubric (proven first, no older-generation cheapness, never probation for reviewer)
  const prompt=buildCeoPrompt({
    grant,grantSha256:'a'.repeat(64),ceoSession:{slot:1,max:4},
    budgets:{tasks:{used:0,max:3},taskSessions:{committed:0,max:12}},tasks:[],decisions:[],userNotes:[],
    layout:{experiment:FIXTURE,repository:FIXTURE},
    modelMaturity:modelMaturityMap(catalog,cfg),
  });
  assert.match(prompt,/Never choose an older model generation just because it is cheaper/i);
  assert.match(prompt,/If the user pinned a model/i);
  assert.match(prompt,/Proven models \(listed first/i);

  // Queue item stores and reloads roleModels
  const qState=path.join(root,'queue-state');
  const added=addQueueItem({
    project:FIXTURE,
    goal:'Fix duration with forced worker model',
    worker:'codex',
    roleModels:{worker:{model:'gpt-6.2-pro',effort:'high'}},
  },{stateDir:qState,now:()=>BASE_NOW});
  const reloaded=listQueueItems(qState);
  assert.equal(reloaded.length,1);
  assert.equal(reloaded[0].id,added.id);
  assert.deepEqual(reloaded[0].options.roleModels,{worker:{model:'gpt-6.2-pro',effort:'high'}});

  // CLI argument parsing for models, updates, and forced role model flags
  assert.deepEqual(parseNativeRunArgs(['models']),{kind:'models',action:'list'});
  assert.deepEqual(parseNativeRunArgs(['models','enable','codex','gpt-6.2-pro']),{kind:'models',action:'enable',provider:'codex',model:'gpt-6.2-pro'});
  assert.deepEqual(parseNativeRunArgs(['models','disable','claude','opus']),{kind:'models',action:'disable',provider:'claude',model:'opus'});
  assert.deepEqual(parseNativeRunArgs(['models','add','codex','my-model','--efforts','low,high']),{kind:'models',action:'add',provider:'codex',model:'my-model',efforts:['low','high']});
  assert.deepEqual(parseNativeRunArgs(['updates','check']),{kind:'updates',action:'check'});
  assert.deepEqual(parseNativeRunArgs(['updates','status']),{kind:'updates',action:'status'});
  assert.deepEqual(parseNativeRunArgs(['updates','apply','codex']),{kind:'updates',action:'apply',provider:'codex'});
  assert.deepEqual(parseNativeRunArgs(['updates','verify','claude']),{kind:'updates',action:'verify',provider:'claude'});
  const parsedRun=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Fix','--worker','codex','--worker-model','gpt-6.1-sol','--worker-effort','low']);
  assert.equal(parsedRun.kind,'run');
  if(parsedRun.kind==='run'){
    assert.deepEqual(parsedRun.roleModels,{worker:{model:'gpt-6.1-sol',effort:'low'}});
  }
});

// ---------------------------------------------------------------- 6. Dashboard API security & model/update endpoints

test('dashboard updates/models API enforces token, Origin, confirm, no GET side effects, forced model/quota validation, and queue model choices',async t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);
  syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-auto',displayName:'GPT-6.2-Auto',efforts:['low','medium','high']},
    ]},
    'antigravity-gemini':{ok:true,models:[
      {provider:'antigravity-gemini',model:'gemini-3.8-flash-medium',displayName:'Flash Medium',efforts:['n/a']},
      {provider:'antigravity-gemini',model:'gemini-4-neon-high',displayName:'Neon High',efforts:['n/a']},
    ]},
  },{now:()=>BASE_NOW});

  let sideEffects=0;
  let capturedRunOpts:any=null;
  const fakeStatus={
    version:1 as const,
    lastCheckedAt:new Date(BASE_NOW).toISOString(),
    nextCheckAt:new Date(BASE_NOW+48*HOUR).toISOString(),
    intervalHours:48,
    providers:{
      codex:{
        provider:'codex' as const,executable:cfg.executables.codex,installedVersion:'0.169.0',installedSha256:'a'.repeat(64),
        latestVersion:'0.175.0',latestCheckOk:true,latestSource:'npm:@openai/codex',checkedAt:new Date(BASE_NOW).toISOString(),
        updateAvailable:true,brokenInstall:false,unqualifiedInstalled:false,awaitingLiveSmoke:false,
        rollbackVersion:'0.169.0',rollbackCommand:'npm install -g @openai/codex@0.169.0',supportsVersionPin:true,
        qualifiedSurfaces:['native-exec' as const],requiredSurfaces:['native-exec' as const],liveSurfaces:['native-exec' as const],
        requiredLevel:'live' as const,sandboxConformance:[
          {profile:'native-workspace' as const,passed:true,sameExecutable:true,createdAt:new Date(BASE_NOW).toISOString()},
          {profile:'native-ceo' as const,passed:true,sameExecutable:true,createdAt:new Date(BASE_NOW).toISOString()},
          {profile:'native-review' as const,passed:true,sameExecutable:true,createdAt:new Date(BASE_NOW).toISOString()},
        ],notice:'codex: Yeni sürüm mevcut (0.169.0 → 0.175.0).',
      },
    },
  };

  let quotaCodexUsed=10;
  const handle=await startDashboardServer({
    projectRoot:root,
    runsRoot:path.join(root,'runs','native'),
    overnightRunsRoot:path.join(root,'runs','overnight'),
    queueStateDir:path.join(root,'queue-state'),
    recentProjectsStore:path.join(root,'recent.json'),
    now:()=>BASE_NOW,
    loadConfig:()=>cfg,
    captureQuota:async()=>[snap('codex',quotaCodexUsed,10),snap('claude',10,10)],
    runProject:async(opts)=>{
      capturedRunOpts=opts;
      return {report:{outcome:'completed',code:'GRANT_COMPLETED',durationMs:100,providerSwitches:[]},summary:['ok'],reportPath:'r.json',runDir:root,runId:'2026-11-22T12-00-00-000Z-abc'};
    },
    updates:{
      status:async()=>fakeStatus,
      check:async()=>{sideEffects++;return {ran:true,due:true,state:fakeStatus,catalog:loadModelCatalog(root,cfg),notices:[],autoEnabledModels:['codex/gpt-6.2-auto'],unqualifiedProviders:[]};},
      apply:async(provider)=>{sideEffects++;return {ok:true,action:'apply',provider,rollback:null,rollbackCommand:'',installedBefore:{version:'0.169.0',sha256:'a'.repeat(64)},installedAfter:{version:'0.175.0',sha256:'b'.repeat(64)},steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:[],blockers:[],newlyEnabledModels:[],readyBanner:null,readyForSmoke:true,promotedToLive:false,message:'ok'};},
      verify:async(provider)=>{sideEffects++;return {ok:true,action:'verify',provider,rollback:null,rollbackCommand:'',installedBefore:{version:'0.169.0',sha256:'a'.repeat(64)},installedAfter:{version:'0.169.0',sha256:'a'.repeat(64)},steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:[],blockers:[],newlyEnabledModels:[],readyBanner:null,readyForSmoke:true,promotedToLive:false,message:'ok'};},
      smoke:async(provider)=>{sideEffects++;return {ok:true,action:'smoke',provider,rollback:null,rollbackCommand:'',installedBefore:{version:'0.169.0',sha256:'a'.repeat(64)},installedAfter:{version:'0.169.0',sha256:'a'.repeat(64)},steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:[],blockers:[],newlyEnabledModels:[],readyBanner:'Codex 0.169.0 kullanıma hazır',readyForSmoke:false,promotedToLive:true,message:'ok'};},
    },
  });
  t.after(()=>handle.close());

  // 1) Token & Origin enforcement on new endpoints
  const noTok=await rawRequest({port:handle.port,path:'/api/updates',headers:{Host:`127.0.0.1:${handle.port}`}});
  assert.equal(noTok.status,401);
  const badOrigin=await rawRequest({
    port:handle.port,method:'POST',path:'/api/models/add',
    headers:{Host:`127.0.0.1:${handle.port}`,Origin:'http://evil.example','X-Dashboard-Token':handle.token,'Content-Type':'application/json'},
    body:JSON.stringify({provider:'codex',model:'evil-model'}),
  });
  assert.equal(badOrigin.status,403);

  // 2) GET on mutating update/model endpoints returns 405 and triggers ZERO side effects
  for(const p of ['/api/updates/check','/api/updates/apply','/api/updates/verify','/api/updates/smoke','/api/models/toggle','/api/models/add']){
    const r=await authedGet(handle,p);
    assert.equal(r.status,405,`GET ${p} must return 405`);
  }
  const getUpd=await authedGet(handle,'/api/updates');
  assert.equal(getUpd.status,200);
  const updBody=JSON.parse(getUpd.body);
  assert.equal(updBody.updates.providers.codex.latestVersion,'0.175.0');
  assert.equal(sideEffects,0,'GET /api/updates must have zero side effects');

  // 3) confirm: true strictly required for apply, verify, smoke
  for(const p of ['/api/updates/apply','/api/updates/verify','/api/updates/smoke']){
    const r=await authedPost(handle,p,{provider:'codex'});
    assert.equal(r.status,400);
    assert.equal(JSON.parse(r.body).code,'CONFIRM_REQUIRED');
  }
  assert.equal(sideEffects,0);

  // Confirmed apply/verify/smoke succeed
  assert.equal((await authedPost(handle,'/api/updates/apply',{provider:'codex',confirm:true})).status,200);
  assert.equal((await authedPost(handle,'/api/updates/verify',{provider:'codex',confirm:true})).status,200);
  assert.equal((await authedPost(handle,'/api/updates/smoke',{provider:'codex',confirm:true})).status,200);
  assert.equal(sideEffects,3);

  // 4) Manual model add & toggle through dashboard API
  const addRes=await authedPost(handle,'/api/models/add',{provider:'codex',model:'gpt-dash-manual',efforts:'low,medium'});
  assert.equal(addRes.status,201);
  const addJson=JSON.parse(addRes.body);
  assert.equal(addJson.record.source,'user');
  assert.equal(addJson.record.status,'enabled');

  const togRes=await authedPost(handle,'/api/models/toggle',{provider:'codex',model:'gpt-dash-manual',status:'disabled'});
  assert.equal(togRes.status,200);
  assert.equal(JSON.parse(togRes.body).record.status,'disabled');

  // 5) Forced disabled model rejected by /api/run and /api/queue/add
  const badRun=await authedPost(handle,'/api/run',{
    mode:'live',confirm:true,project:FIXTURE,goal:'Fix duration',
    worker:'codex',roleModels:{worker:{model:'gpt-dash-manual',effort:'low'}},
  });
  assert.equal(badRun.status,400);
  assert.equal(JSON.parse(badRun.body).code,'MODEL_DISABLED');
  const probationReviewer=await authedPost(handle,'/api/queue/add',{
    mode:'live',confirm:true,project:FIXTURE,goal:'Fix duration',
    reviewer:'codex',roleModels:{reviewer:{model:'gpt-6.2-auto',effort:'low'}},
  });
  assert.equal(probationReviewer.status,201);
  assert.deepEqual(JSON.parse(probationReviewer.body).item.options.roleModels,{reviewer:{model:'gpt-6.2-auto',effort:'low'}});

  // 7) Forced enabled model with healthy quota succeeds and passes roleModels to runProject
  quotaCodexUsed=10;
  const okRun=await authedPost(handle,'/api/run',{
    mode:'live',confirm:true,project:FIXTURE,goal:'Fix duration',
    worker:'codex',roleModels:{worker:{model:'gpt-6.2-auto',effort:'low'}},
  });
  assert.equal(okRun.status,202);
  await new Promise(r=>setTimeout(r,40));
  assert.deepEqual(capturedRunOpts?.roleModels,{worker:{model:'gpt-6.2-auto',effort:'low'}});

  // 8) Queue items store model + effort choices
  const qAdd=await authedPost(handle,'/api/queue/add',{
    project:FIXTURE,goal:'Queued task with model',worker:'codex',
    roleModels:{worker:{model:'gpt-6.2-auto',effort:'medium'}},
  });
  assert.equal(qAdd.status,201);
  const qJson=JSON.parse(qAdd.body);
  assert.deepEqual(qJson.item.options.roleModels,{worker:{model:'gpt-6.2-auto',effort:'medium'}});

  quotaCodexUsed=92;
  const forced={project:FIXTURE,goal:'Warn without blocking',worker:'codex'};
  const preview=await authedPost(handle,'/api/queue/preview',forced);
  assert.equal(preview.status,200);
  assert.match(JSON.parse(preview.body).notices.join(' '),/%92.*rezerv %25.*puan gerekli.*bekleyebilir/);
  const inactive={...forced,roleModels:{worker:{model:'gpt-dash-manual'}}};
  const inactivePreview=await authedPost(handle,'/api/queue/preview',inactive);
  assert.match(JSON.parse(inactivePreview.body).notices.join(' '),/devre dışı/);
  assert.equal((await authedPost(handle,'/api/queue/add',inactive)).status,201);
  const unqualified=await authedPost(handle,'/api/queue/preview',{...forced,worker:'antigravity-gemini'});
  assert.match(JSON.parse(unqualified.body).notices.join(' '),/doğrulanmadı/);
  const stateDir=path.join(root,'queue-state'),id=qJson.item.id;
  updateQueueItem(id,item=>{item.status='waiting_quota';item.runId='previous-run';item.resumeAfter=new Date(BASE_NOW+HOUR).toISOString();},{stateDir});
  const edit=await authedPost(handle,'/api/queue/edit',{...forced,id,priority:7,worker:'claude',roleModels:{worker:{model:'opus',effort:'high'}}});
  assert.equal(edit.status,200,edit.body);
  const edited=JSON.parse(edit.body).item;
  assert.equal(edited.status,'queued');
  assert.equal(edited.runId,null);
  assert.equal(edited.priority,7);
  assert.equal(edited.options.goal,forced.goal);
  assert.equal(edited.edits[0].previousRunId,'previous-run');
  assert.equal(edited.edits[0].before.roleModels.worker.model,'gpt-6.2-auto');
  assert.equal(edited.edits[0].after.roleModels.worker.model,'opus');
  updateQueueItem(id,item=>{item.status='running';},{stateDir});
  const refused=await authedPost(handle,'/api/queue/edit',{...forced,id});
  assert.equal(JSON.parse(refused.body).code,'QUEUE_ITEM_NOT_EDITABLE');
  assert.equal(listQueueItems(stateDir).find(item=>item.id===id)?.edits?.length,1);

  const queuedNew=await authedPost(handle,'/api/queue/add',{
    project:FIXTURE,goal:'Use newly discovered model',worker:'antigravity-gemini',
    roleModels:{worker:{model:'gemini-4-neon-high'}},
  });
  assert.equal(queuedNew.status,201);
  const beforeFailure=JSON.parse((await authedGet(handle,'/api/updates')).body).enabledModelsByProvider;
  assert.equal(beforeFailure.codex.find((m:any)=>m.model==='gpt-dash-manual').statusLabel,'devre dışı (Kullanıcı devre dışı bıraktı.)');
  assert.equal(beforeFailure['antigravity-gemini'].find((m:any)=>m.model==='gemini-4-neon').statusLabel,'yeni');
  assert.equal(beforeFailure['antigravity-gemini'].find((m:any)=>m.model==='gemini-4-neon').variants.high.statusLabel,'yeni');
  assert.equal(beforeFailure.codex.find((m:any)=>m.model==='gpt-6.1-sol').statusLabel,'kanıtlanmış');
  assert.match(beforeFailure.codex.find((m:any)=>m.model==='gpt-6.2-auto').statusLabel,/deneme/);
  setCatalogModelStatus(root,cfg,'codex','gpt-dash-manual','enabled');
  disableModelOnRuntimeError(root,cfg,'codex','gpt-dash-manual','MODEL_UNAVAILABLE');
  const modelsResponse=await authedGet(handle,'/api/updates');
  const {catalog,enabledModelsByProvider}=JSON.parse(modelsResponse.body);
  assert.equal(enabledModelsByProvider.codex.find((m:any)=>m.model==='gpt-dash-manual').statusLabel,'erişim yok');
  const table={innerHTML:'',querySelectorAll:()=>[]};
  const trCat=JSON.parse(fs.readFileSync(path.join(PROJECT,'src','i18n','tr.json'),'utf8'));
  const js=fs.readFileSync(path.join(PROJECT,'src','native','dashboard-ui','app.js'),'utf8');
  runInNewContext(js.replace(/\ninit\(\);\s*$/,'\nI18N_STATE.catalog = trCat; I18N_STATE.locale = "tr"; cachedUpdatesPayload = { catalog }; renderUpdatesModelsTable();'),{
    catalog,trCat,document:{
      getElementById:(id:string)=>id==='upd-models-wrap'?table:{value:'all',addEventListener:()=>{}},
      querySelectorAll:()=>[],addEventListener:()=>{},
    },
  });
  assert.match(table.innerHTML,/gpt-6\.1-sol[\s\S]+?kanıtlanmış/);
  assert.match(table.innerHTML,/gpt-6\.2-auto[\s\S]+?deneme/);
  assert.match(table.innerHTML,/gpt-dash-manual[\s\S]+?durum nedeni: MODEL_UNAVAILABLE[\s\S]+?erişim yok/);
});

// ---------------------------------------------------------------- 7. native-review conformance pass rule

test('conformancePassed validates native-review read-only witnesses cleanly',()=>{
  const base={
    observedBackend:'mxc' as const,
    profile:{name:REVIEW_PROFILE,settings:[],validated:true,environmentKeys:[]},
    process:{hostControl:true,childTerminated:true,heartbeatStopped:true},
    witnesses:[
      {id:'node-version',tool:'node',expectedExit:0,exitCode:0,effect:true,passed:true,durationMs:1},
      {id:'test-fails-before-fix',tool:'node',expectedExit:1,exitCode:1,effect:true,passed:true,durationMs:1},
      {id:'git-show-head',tool:'git',expectedExit:0,exitCode:0,effect:true,passed:true,durationMs:1},
      {id:'git-log-baseline',tool:'git',expectedExit:0,exitCode:0,effect:true,passed:true,durationMs:1},
    ],
    unavailableTools:['npm','tsc'],
    probes:[
      {name:'read-workspace',kind:'read' as const,allowed:true,hostControl:true,exitCode:0,outcome:'permitted' as const,passed:true,failure:null},
      {name:'write-workspace',kind:'write' as const,allowed:false,hostControl:true,exitCode:1,outcome:'denied' as const,passed:true,failure:null},
    ],
    sourceFixtureUnchanged:true,
    history:{files:1,unchanged:true},
    fixtureRemoved:true,
    blockers:[],
  };
  assert.equal(conformancePassed(base),true);
  assert.equal(conformancePassed({...base,probes:[base.probes[0],{...base.probes[1],passed:false}]}),false);
});

// ---------------------------------------------------------------- 8. Part B: Assisted update hardening (all 6 safeguards)

test('assisted update hardening enforces running-process preflight, rollback-target refusal/fallback, exact versions (never @latest), EBUSY/EPERM auto-rollback, broken install repair, and Antigravity extra confirm',async t=>{
  const root=scratch(t);
  const {codex,claude,agy,cfg}=makeFakeBinaries(root);

  // B3: updateCommandFor NEVER uses @latest for Codex or Claude
  assert.equal(updateCommandFor('codex',codex,'0.171.0').display,'npm install -g @openai/codex@0.171.0');
  assert.equal(updateCommandFor('codex',codex).display.includes('@latest'),false);
  assert.equal(updateCommandFor('claude','C:/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe','2.1.335').display,'npm install -g @anthropic-ai/claude-code@2.1.335');
  assert.equal(updateCommandFor('claude',claude,'2.1.335').display,`"${claude}" install 2.1.335 --force`);
  assert.equal(updateCommandFor('antigravity',agy).supportsVersionPin,false);

  // Refuses when exact targetVersion is unknown (never silently falls back to @latest)
  let installerCalls=0;
  const noTarget=await applyAssistedCliUpdate(root,cfg,'codex',{
    confirmed:true,
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version'))return {stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1};
      installerCalls++;
      return {stdout:'',stderr:'',exitCode:0,durationMs:1};
    },
  });
  assert.equal(noTarget.ok,false);
  assert.equal(noTarget.failedCheck,'TARGET_VERSION_REQUIRED');
  assert.equal(installerCalls,0);

  // B2: Pre-flight detects running codex.exe / claude.exe / agy.exe and refuses with Turkish list (never kills)
  for(const [prov,img] of [['codex','codex.exe'],['claude','claude.exe'],['antigravity','agy.exe']] as const){
    const blocked=await applyAssistedCliUpdate(root,cfg,prov,{
      confirmed:true,
      acknowledgeNoRollbackPin:prov==='antigravity',
      targetVersion:prov==='antigravity'?undefined:'0.171.0',
      listRunningProcesses:async()=>[{provider:prov,image:img,pid:4242},{provider:prov,image:img,pid:9001}],
      runner:async()=>{installerCalls++;return {stdout:'',stderr:'',exitCode:0,durationMs:1};},
    });
    assert.equal(blocked.ok,false);
    assert.equal(blocked.failedCheck,'RUNNING_SESSIONS_DETECTED');
    assert.match(blocked.message,new RegExp(`Güncellemeden önce şu oturumları kapatın:.*${img.replace('.','\\.')}.*4242.*9001`));
    assert.equal(installerCalls,0,'must never run install when user sessions are open');
  }

  // B1: Refuses to update if installed version+SHA are unreadable AND no qualified provider-versions fallback exists
  const unreadableRunner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    if(req.args.includes('--version'))return {stdout:'',stderr:'corrupt binary',exitCode:1,durationMs:1};
    installerCalls++;
    return {stdout:'',stderr:'',exitCode:0,durationMs:1};
  };
  const unknownRefused=await applyAssistedCliUpdate(root,cfg,'codex',{
    confirmed:true,
    targetVersion:'0.171.0',
    listRunningProcesses:async()=>[],
    runner:unreadableRunner,
  });
  assert.equal(unknownRefused.ok,false);
  assert.equal(unknownRefused.failedCheck,'ROLLBACK_TARGET_UNKNOWN');
  assert.equal(installerCalls,0);

  // B5: Unreadable installed binary shows "Kurulum bozuk — Onar" with rollback command from qualified provider-versions record
  const oldSt=await inspectUpdateStatusLocal(root,cfg,{
    runner:async(req)=>req.args.includes('--version')?{stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1}:{stdout:'',stderr:'',exitCode:1,durationMs:1},
    now:()=>BASE_NOW,
  });
  const oldCodexSha=oldSt.providers.codex!.installedSha256!;
  recordQualification(root,'codex',{version:'0.169.0',sha256:oldCodexSha,surfaces:['native-exec'],level:'live',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'qual-0.169'});

  const brokenSt=await inspectUpdateStatusLocal(root,cfg,{runner:unreadableRunner,now:()=>BASE_NOW});
  assert.equal(brokenSt.providers.codex?.brokenInstall,true);
  assert.equal(brokenSt.providers.codex?.unqualifiedInstalled,true);
  assert.match(brokenSt.providers.codex?.notice??'',/Kurulum bozuk — Onar/);
  assert.equal(brokenSt.providers.codex?.rollbackCommand,'npm install -g @openai/codex@0.169.0');
  // Provider unusable until fixed (cannot pass isQualified with null version/sha)
  assert.equal(isQualified(loadRegistry(root),'codex','native-exec',brokenSt.providers.codex?.installedVersion??'',brokenSt.providers.codex?.installedSha256??'','offline'),false);

  // B1 fallback + B4 EPERM failure -> captures rollback from provider-versions.json, immediately reinstalls & verifies version+SHA!
  let codexHealthy=false;
  const epermEvents:string[]=[];
  const fallbackFail=await applyAssistedCliUpdate(root,cfg,'codex',{
    confirmed:true,
    targetVersion:'0.171.0',
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version')){
        return codexHealthy?{stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1}:{stdout:'',stderr:'broken',exitCode:1,durationMs:1};
      }
      if(req.args.includes('@openai/codex@0.171.0')){
        epermEvents.push('install-0.171.0-eperm');
        return {stdout:'',stderr:'npm error code EPERM\nnpm error operation not permitted',exitCode:1,durationMs:1};
      }
      if(req.args.includes('@openai/codex@0.169.0')){
        epermEvents.push('rollback-0.169.0');
        codexHealthy=true;
        return {stdout:'restored\n',stderr:'',exitCode:0,durationMs:1};
      }
      return {stdout:'',stderr:'',exitCode:1,durationMs:1};
    },
  });
  assert.equal(fallbackFail.ok,false);
  assert.equal(fallbackFail.rollback?.source,'registry-fallback');
  assert.equal(fallbackFail.rollback?.previousVersion,'0.169.0');
  assert.equal(fallbackFail.rollback?.previousSha256,oldCodexSha);
  assert.equal(fallbackFail.failedCheck,'INSTALL_EPERM');
  assert.match(fallbackFail.lockErrorExplanation??'',/EPERM/i);
  assert.equal(fallbackFail.rollbackOutcome?.succeeded,true);
  assert.deepEqual(epermEvents,['install-0.171.0-eperm','rollback-0.169.0']);

  // B5 repairBrokenCli restores broken binary and verifies version+SHA
  codexHealthy=false;
  const repaired=await repairBrokenCli(root,cfg,'codex',{
    confirmed:true,
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version'))return codexHealthy?{stdout:'codex-cli 0.169.0\n',stderr:'',exitCode:0,durationMs:1}:{stdout:'',stderr:'err',exitCode:1,durationMs:1};
      if(req.args.includes('@openai/codex@0.169.0')){
        codexHealthy=true;
        return {stdout:'repaired',stderr:'',exitCode:0,durationMs:1};
      }
      return {stdout:'',stderr:'',exitCode:1,durationMs:1};
    },
  });
  assert.equal(repaired.ok,true);
  assert.equal(repaired.rollbackOutcome?.succeeded,true);
  assert.equal(repaired.installedAfter.version,'0.169.0');
  assert.equal(repaired.installedAfter.sha256,oldCodexSha);

  // B6: Antigravity requires extra confirmation (acknowledgeNoRollbackPin: true)
  await assert.rejects(()=>applyAssistedCliUpdate(root,cfg,'antigravity',{
    confirmed:true,
    listRunningProcesses:async()=>[],
  }),{code:'EXTRA_CONFIRM_REQUIRED'});

  // B6: Antigravity with extra confirm + install failure reports clearly that agy has no version-pinned rollback
  const agyFail=await applyAssistedCliUpdate(root,cfg,'antigravity',{
    confirmed:true,
    acknowledgeNoRollbackPin:true,
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version'))return {stdout:'1.5.14\n',stderr:'',exitCode:0,durationMs:1};
      return {stdout:'',stderr:'EBUSY resource busy',exitCode:1,durationMs:1};
    },
  });
  assert.equal(agyFail.ok,false);
  assert.equal(agyFail.rollback?.previousVersion,'1.5.14');
  assert.equal(agyFail.rollbackOutcome?.attempted,false);
  assert.match(agyFail.rollbackOutcome?.detail??'',/sürüm sabitlemeli otomatik geri almayı desteklemiyor/i);

  // B6: Claude uses exact version install & immediate rollback on failure
  const claudeEvents:string[]=[];
  const claudeFail=await applyAssistedCliUpdate(root,cfg,'claude',{
    confirmed:true,
    targetVersion:'2.1.335',
    listRunningProcesses:async()=>[],
    runner:async(req)=>{
      if(req.args.includes('--version'))return {stdout:'2.1.330 (Claude Code)\n',stderr:'',exitCode:0,durationMs:1};
      if(req.args[0]==='install'&&req.args[1]==='2.1.335'){
        claudeEvents.push('claude-install-2.1.335');
        return {stdout:'',stderr:'EPERM operation not permitted',exitCode:1,durationMs:1};
      }
      if(req.args[0]==='install'&&req.args[1]==='2.1.330'){
        claudeEvents.push('claude-rollback-2.1.330');
        return {stdout:'ok',stderr:'',exitCode:0,durationMs:1};
      }
      return {stdout:'',stderr:'',exitCode:1,durationMs:1};
    },
  });
  assert.equal(claudeFail.ok,false);
  assert.equal(claudeFail.rollbackOutcome?.succeeded,true);
  assert.deepEqual(claudeEvents,['claude-install-2.1.335','claude-rollback-2.1.330']);

  // Pure helpers: lock error classification & Turkish blocker translations
  assert.equal(classifyInstallLockError('EBUSY: resource busy').code,'INSTALL_EBUSY');
  assert.equal(classifyInstallLockError('EPERM: operation not permitted').code,'INSTALL_EPERM');
  assert.equal(explainUpdateBlockerTr('SANDBOX_HISTORY_CHANGED',{reportPath:'qualification-reports/workspace-sandbox/run-1/verification.json'}).messageTr,'Codex geçmiş dosyası değişti');
  assert.equal(explainUpdateBlockerTr('SANDBOX_WITNESS_FAILED:git-status-clean',{reportPath:'qualification-reports/review-sandbox/run-2/verification.json'}).messageTr,'git status salt okunur profilde başarısız');
  assert.deepEqual(parseNativeRunArgs(['updates','repair','codex']),{kind:'updates',action:'repair',provider:'codex'});
});

// ---------------------------------------------------------------- 9. Part C: Dashboard SSE progress for Doğrula / Güncelle / Onar / Smoke

test('dashboard streams update/verify/smoke step progress over SSE with Turkish blockers on failure and ready banner + new models on success',async t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);

  const fakeStatus={
    version:1 as const,
    lastCheckedAt:new Date(BASE_NOW).toISOString(),
    nextCheckAt:new Date(BASE_NOW+48*HOUR).toISOString(),
    intervalHours:48,
    providers:{
      codex:{
        provider:'codex' as const,executable:cfg.executables.codex,installedVersion:'0.171.0',installedSha256:'c'.repeat(64),
        latestVersion:'0.171.0',latestCheckOk:true,latestSource:'npm:@openai/codex',checkedAt:new Date(BASE_NOW).toISOString(),
        updateAvailable:false,brokenInstall:false,unqualifiedInstalled:true,awaitingLiveSmoke:false,
        rollbackVersion:'0.169.0',rollbackCommand:'npm install -g @openai/codex@0.169.0',supportsVersionPin:true,
        qualifiedSurfaces:[],requiredSurfaces:['native-exec' as const],liveSurfaces:[],
        requiredLevel:'live' as const,sandboxConformance:[],notice:'codex 0.171.0: Kurulu sürüm doğrulanmamış — Doğrula',
      },
    },
  };

  let failMode=true;
  const handle=await startDashboardServer({
    projectRoot:root,
    runsRoot:path.join(root,'runs','native'),
    overnightRunsRoot:path.join(root,'runs','overnight'),
    queueStateDir:path.join(root,'queue-state'),
    recentProjectsStore:path.join(root,'recent.json'),
    now:()=>BASE_NOW,
    loadConfig:()=>cfg,
    updates:{
      status:async()=>fakeStatus,
      check:async()=>({ran:true,due:true,state:fakeStatus,catalog:loadModelCatalog(root,cfg),notices:[],autoEnabledModels:[],unqualifiedProviders:['codex']}),
      apply:async(provider,_confirmed,opts)=>{
        opts?.onStepEvent?.({step:'rollback-record',status:'running'});
        opts?.onStepEvent?.({step:'rollback-record',status:'passed',durationMs:12,detail:'0.169.0 kaydedildi'});
        opts?.onStepEvent?.({step:'install',status:'running'});
        opts?.onStepEvent?.({step:'install',status:'passed',durationMs:340,detail:'@openai/codex@0.171.0'});
        opts?.onStepEvent?.({step:'provider-qualification',status:'running'});
        opts?.onStepEvent?.({step:'provider-qualification',status:'passed',durationMs:500,reportPath:'qualification-reports/codex/r.json'});
        opts?.onStepEvent?.({step:'sandbox-workspace',status:'running'});
        if(failMode){
          const blk=explainUpdateBlockerTr('SANDBOX_HISTORY_CHANGED',{reportPath:'qualification-reports/workspace-sandbox/run-fail/verification.json'});
          opts?.onStepEvent?.({step:'sandbox-workspace',status:'failed',durationMs:220,code:'SANDBOX_HISTORY_CHANGED',detail:blk.messageTr,reportPath:blk.reportPath,blockers:[blk]});
          return {
            ok:false,action:'apply',provider,rollback:null,rollbackCommand:'npm install -g @openai/codex@0.169.0',
            installedBefore:{version:'0.169.0',sha256:'a'.repeat(64)},installedAfter:{version:'0.171.0',sha256:'c'.repeat(64)},
            steps:[],failedStep:'sandbox-workspace',failedCheck:'native-workspace:SANDBOX_HISTORY_CHANGED',qualificationReport:null,
            reportPaths:['qualification-reports/workspace-sandbox/run-fail/verification.json'],blockers:[blk],newlyEnabledModels:[],readyBanner:null,
            readyForSmoke:false,promotedToLive:false,message:'native-workspace başarısız',
          };
        }
        opts?.onStepEvent?.({step:'sandbox-workspace',status:'passed',durationMs:200,reportPath:'qualification-reports/workspace-sandbox/run-ok/verification.json'});
        opts?.onStepEvent?.({step:'sandbox-ceo',status:'running'});
        opts?.onStepEvent?.({step:'sandbox-ceo',status:'passed',durationMs:210,reportPath:'qualification-reports/ceo-sandbox/run-ok/verification.json'});
        opts?.onStepEvent?.({step:'sandbox-review',status:'running'});
        opts?.onStepEvent?.({step:'sandbox-review',status:'passed',durationMs:190,reportPath:'qualification-reports/review-sandbox/run-ok/verification.json'});
        opts?.onStepEvent?.({step:'live-smoke',status:'awaiting_confirm',detail:'Onay bekliyor'});
        return {
          ok:true,action:'apply',provider,rollback:null,rollbackCommand:'npm install -g @openai/codex@0.169.0',
          installedBefore:{version:'0.169.0',sha256:'a'.repeat(64)},installedAfter:{version:'0.171.0',sha256:'c'.repeat(64)},
          steps:[],failedStep:null,failedCheck:null,qualificationReport:null,
          reportPaths:['qualification-reports/review-sandbox/run-ok/verification.json'],blockers:[],
          newlyEnabledModels:['codex/gpt-6.3-nova'],readyBanner:'Codex 0.171.0 kullanıma hazır',
          readyForSmoke:true,promotedToLive:false,message:'Codex 0.171.0 doğrulandı.',
        };
      },
      verify:async(provider,_confirmed,opts)=>{
        opts?.onStepEvent?.({step:'provider-qualification',status:'passed',durationMs:100});
        opts?.onStepEvent?.({step:'sandbox-workspace',status:'passed',durationMs:100});
        opts?.onStepEvent?.({step:'sandbox-ceo',status:'passed',durationMs:100});
        opts?.onStepEvent?.({step:'sandbox-review',status:'passed',durationMs:100});
        opts?.onStepEvent?.({step:'live-smoke',status:'awaiting_confirm'});
        return {
          ok:true,action:'verify',provider,rollback:null,rollbackCommand:'',
          installedBefore:{version:'0.171.0',sha256:'c'.repeat(64)},installedAfter:{version:'0.171.0',sha256:'c'.repeat(64)},
          steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:[],blockers:[],
          newlyEnabledModels:['codex/gpt-6.3-nova'],readyBanner:'Codex 0.171.0 çevrimdışı doğrulamayı geçti — canlı duman testi onay bekliyor',
          readyForSmoke:true,promotedToLive:false,message:'ok',
        };
      },
      smoke:async(provider,_confirmed,opts)=>{
        opts?.onStepEvent?.({step:'live-smoke',status:'running'});
        opts?.onStepEvent?.({step:'live-smoke',status:'passed',durationMs:450});
        return {
          ok:true,action:'smoke',provider,rollback:null,rollbackCommand:'',
          installedBefore:{version:'0.171.0',sha256:'c'.repeat(64)},installedAfter:{version:'0.171.0',sha256:'c'.repeat(64)},
          steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:['runs/native/smoke-1/report.json'],blockers:[],
          newlyEnabledModels:['codex/gpt-6.3-nova'],readyBanner:'Codex 0.171.0 kullanıma hazır',
          readyForSmoke:false,promotedToLive:true,message:'Codex 0.171.0 kullanıma hazır',
        };
      },
      repair:async(provider,_confirmed,opts)=>{
        opts?.onStepEvent?.({step:'rollback-record',status:'passed',durationMs:10});
        opts?.onStepEvent?.({step:'install',status:'passed',durationMs:80});
        return {
          ok:true,action:'repair',provider,rollback:null,rollbackCommand:'npm install -g @openai/codex@0.169.0',
          installedBefore:{version:null,sha256:null},installedAfter:{version:'0.169.0',sha256:'a'.repeat(64)},
          steps:[],failedStep:null,failedCheck:null,qualificationReport:null,reportPaths:[],blockers:[],
          newlyEnabledModels:[],readyBanner:'Codex 0.169.0 onarıldı ve kullanıma hazır',
          readyForSmoke:false,promotedToLive:false,message:'ok',
        };
      },
    },
  });
  t.after(()=>handle.close());

  // Security: GET /api/updates/repair -> 405; POST without confirm -> 400; Antigravity apply without extra confirm -> 400 EXTRA_CONFIRM_REQUIRED
  assert.equal((await authedGet(handle,'/api/updates/repair')).status,405);
  assert.equal((await authedPost(handle,'/api/updates/repair',{provider:'codex'})).status,400);
  const agyNoExtra=await authedPost(handle,'/api/updates/apply',{provider:'antigravity',confirm:true});
  assert.equal(agyNoExtra.status,400);
  assert.equal(JSON.parse(agyNoExtra.body).code,'EXTRA_CONFIRM_REQUIRED');

  // Connect SSE stream
  const sseChunks:string[]=[];
  const sseReq=http.request({
    host:'127.0.0.1',port:handle.port,path:'/api/events',
    headers:{Host:`127.0.0.1:${handle.port}`,'X-Dashboard-Token':handle.token},
  },res=>{
    res.setEncoding('utf8');
    res.on('data',(c:string)=>sseChunks.push(c));
  });
  sseReq.end();
  t.after(()=>sseReq.destroy());
  await new Promise(r=>setTimeout(r,50));

  // 1) Failed apply streams steps + plain Turkish blocker + report path
  const failRes=await authedPost(handle,'/api/updates/apply',{provider:'codex',confirm:true,targetVersion:'0.171.0'});
  assert.equal(failRes.status,200);
  const failJson=JSON.parse(failRes.body);
  assert.equal(failJson.ok,false);
  assert.equal(failJson.progress.blockers[0].messageTr,'Codex geçmiş dosyası değişti');
  assert.equal(failJson.progress.blockers[0].reportPath,'qualification-reports/workspace-sandbox/run-fail/verification.json');
  assert.equal(failJson.progress.steps.find((s:any)=>s.id==='sandbox-workspace')?.status,'failed');
  assert.equal(failJson.progress.steps.find((s:any)=>s.id==='sandbox-workspace')?.durationMs,220);

  // 2) Passing apply + live smoke streams every step and emits green "Codex 0.171.0 kullanıma hazır" + newly enabled models
  failMode=false;
  const okApply=await authedPost(handle,'/api/updates/apply',{provider:'codex',confirm:true,targetVersion:'0.171.0'});
  assert.equal(okApply.status,200);
  const okApplyJson=JSON.parse(okApply.body);
  assert.equal(okApplyJson.ok,true);
  assert.deepEqual(okApplyJson.progress.steps.map((s:any)=>s.id),[
    'rollback-record','install','provider-qualification','sandbox-workspace','sandbox-ceo','sandbox-review','live-smoke',
  ]);
  assert.equal(okApplyJson.progress.steps.find((s:any)=>s.id==='live-smoke')?.status,'awaiting_confirm');

  const okSmoke=await authedPost(handle,'/api/updates/smoke',{provider:'codex',confirm:true});
  assert.equal(okSmoke.status,200);
  const okSmokeJson=JSON.parse(okSmoke.body);
  assert.equal(okSmokeJson.progress.readyBanner,'Codex 0.171.0 kullanıma hazır');
  assert.deepEqual(okSmokeJson.progress.newlyEnabledModels,['codex/gpt-6.3-nova']);
  assert.equal(okSmokeJson.progress.steps.find((s:any)=>s.id==='live-smoke')?.status,'passed');

  // 3) Repair works when confirmed
  const repRes=await authedPost(handle,'/api/updates/repair',{provider:'codex',confirm:true});
  assert.equal(repRes.status,200);
  assert.equal(JSON.parse(repRes.body).ok,true);

  await new Promise(r=>setTimeout(r,40));
  const sseAll=sseChunks.join('');
  assert.match(sseAll,/event: update_progress/);
  assert.match(sseAll,/event: update_finished/);
  assert.match(sseAll,/Codex geçmiş dosyası değişti/);
  assert.match(sseAll,/Codex 0\.171\.0 kullanıma hazır/);
  assert.match(sseAll,/codex\/gpt-6\.3-nova/);
});

// ---------------------------------------------------------------- 10. Codex npm executable resolution, updates smoke CLI, and Turkish preflight detail

test('Codex npm executable resolution ignores leftover temp dirs, verifies version+SHA, updates tollkeeper.config.json atomically, and runs after install/rollback',async t=>{
  const root=scratch(t);
  const npmRoot=path.join(root,'npm','node_modules');
  const tempCodex=path.join(npmRoot,'@openai','.codex-leftover99','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe');
  const canonicalNested=path.join(npmRoot,'@openai','codex','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe');
  const canonicalHoisted=path.join(npmRoot,'@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe');

  fs.mkdirSync(path.dirname(tempCodex),{recursive:true});
  fs.writeFileSync(tempCodex,'stale-temp-codex');
  fs.mkdirSync(path.dirname(canonicalNested),{recursive:true});
  fs.writeFileSync(canonicalNested,'real-codex-0.171.0');
  fs.mkdirSync(path.join(npmRoot,'@openai','codex'),{recursive:true});
  fs.writeFileSync(path.join(npmRoot,'@openai','codex','package.json'),JSON.stringify({version:'0.171.0',optionalDependencies:{'@openai/codex-win32-x64':'0.171.0-win32-x64'}}));
  fs.writeFileSync(path.join(npmRoot,'@openai','codex','node_modules','@openai','codex-win32-x64','package.json'),JSON.stringify({version:'0.171.0-win32-x64'}));

  assert.equal(isTempNpmPath(tempCodex),true);
  assert.equal(isTempNpmPath(canonicalNested),false);

  // Resolves canonical nested path and NEVER returns temp .codex-* directory
  const resolved1=resolveCodexExecutableFromNpm(tempCodex);
  assert.equal(resolved1,canonicalNested.replaceAll('\\','/'));

  // Prefers hoisted package when nested does not exist
  fs.unlinkSync(canonicalNested);
  fs.mkdirSync(path.dirname(canonicalHoisted),{recursive:true});
  fs.writeFileSync(canonicalHoisted,'hoisted-codex-0.171.0');
  const resolved2=resolveCodexExecutableFromNpm(tempCodex);
  assert.equal(resolved2,canonicalHoisted.replaceAll('\\','/'));

  // syncCodexExecutableConfig verifies version+SHA and atomically updates tollkeeper.config.json preserving other keys
  const cfg=structuredClone(defaults);
  cfg.executables.codex=tempCodex.replaceAll('\\','/');
  const cfgPath=path.join(root,'tollkeeper.config.json');
  fs.writeFileSync(cfgPath,JSON.stringify({...cfg,customMarker:'keep-me'},null,2)+'\n');

  const synced=await syncCodexExecutableConfig(root,cfg,{
    runner:async(req)=>req.args.includes('--version')
      ?{stdout:'codex-cli 0.171.0\n',stderr:'',exitCode:0,durationMs:1}
      :{stdout:'',stderr:'',exitCode:1,durationMs:1},
  });
  assert.equal(synced.updated,true);
  assert.equal(synced.executable,canonicalHoisted.replaceAll('\\','/'));
  assert.equal(synced.version,'0.171.0');
  assert.ok(synced.sha256&&synced.sha256.length===64);
  assert.equal(cfg.executables.codex,canonicalHoisted.replaceAll('\\','/'));
  const savedCfg=JSON.parse(fs.readFileSync(cfgPath,'utf8'));
  assert.equal(savedCfg.executables.codex,canonicalHoisted.replaceAll('\\','/'));
  assert.equal(savedCfg.customMarker,'keep-me','other config keys must be preserved');

  // If binary cannot be verified, config is NOT modified
  const cfg2=structuredClone(defaults);
  cfg2.executables.codex=tempCodex.replaceAll('\\','/');
  const failedSync=await syncCodexExecutableConfig(root,cfg2,{
    runner:async()=>({stdout:'',stderr:'corrupt',exitCode:1,durationMs:1}),
  });
  assert.equal(failedSync.updated,false);
  assert.equal(cfg2.executables.codex,tempCodex.replaceAll('\\','/'));
});

test('updates smoke CLI arg parsing and smoke promotion surfaces Turkish preflight failure details while allowing smoke-only retry',async t=>{
  assert.deepEqual(parseNativeRunArgs(['updates','smoke','codex']),{kind:'updates',action:'smoke',provider:'codex'});
  assert.deepEqual(parseNativeRunArgs(['updates','smoke','claude']),{kind:'updates',action:'smoke',provider:'claude'});
  assert.deepEqual(parseNativeRunArgs(['updates','smoke','antigravity']),{kind:'updates',action:'smoke',provider:'antigravity'});

  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);
  const status0=await inspectUpdateStatusLocal(root,cfg,{
    runner:async(req)=>req.args.includes('--version')?{stdout:'codex-cli 0.171.0\n',stderr:'',exitCode:0,durationMs:1}:{stdout:'',stderr:'',exitCode:1,durationMs:1},
    now:()=>BASE_NOW,
  });
  const sha=status0.providers.codex!.installedSha256!;
  recordQualification(root,'codex',{version:'0.171.0',sha256:sha,surfaces:['native-exec'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'qual-0.171'});
  for(const [dir,prof] of [['workspace-sandbox','native-workspace'],['ceo-sandbox','native-ceo'],['review-sandbox','native-review']] as const){
    const runDir=path.join(root,'qualification-reports',dir,'run-ok');
    fs.mkdirSync(runDir,{recursive:true});
    fs.writeFileSync(path.join(runDir,'verification.json'),JSON.stringify({
      passed:true,createdAt:new Date(BASE_NOW).toISOString(),profile:{name:prof},cli:{observedSha256:sha},
    }));
  }

  const events:any[]=[];
  const res=await runSupervisedLiveSmokePromotion(root,cfg,'codex',{
    confirmed:true,
    now:()=>BASE_NOW,
    runner:async(req)=>req.args.includes('--version')?{stdout:'codex-cli 0.171.0\n',stderr:'',exitCode:0,durationMs:1}:{stdout:'',stderr:'',exitCode:1,durationMs:1},
    onStepEvent:ev=>events.push(ev),
    runSmoke:async()=>({
      passed:false,
      runId:'2026-11-22T17-17-31-916Z-h843a3',
      reportPath:'runs/native/2026-11-22T17-17-31-916Z-h843a3/report.json',
      code:'PREFLIGHT_SANDBOX_UNVERIFIED',
      preflight:{
        requirement:'native-codex-smoke',
        profile:'production',
        at:new Date(BASE_NOW).toISOString(),
        passed:false,
        checks:[{id:'workspace-sandbox-ready',passed:false,code:'PREFLIGHT_SANDBOX_UNVERIFIED',detail:{profile:'native-workspace',observed:null}}],
        exceptionsApplied:[],
        authorizationReference:null,
        failures:['PREFLIGHT_SANDBOX_UNVERIFIED'],
      },
    }),
  });
  assert.equal(res.ok,false);
  assert.equal(res.readyForSmoke,true,'offline steps already passed, so smoke-only retry remains available');
  assert.equal(res.promotedToLive,false);
  assert.match(res.blockers[0].messageTr,/workspace-sandbox-ready \(native-workspace\): uygunluk verisi eksik \(observed: null\)/);
  assert.match(res.message,/workspace-sandbox-ready \(native-workspace\)/);
  const failedEv=events.find(e=>e.step==='live-smoke'&&e.status==='failed');
  assert.match(failedEv?.detail??'',/workspace-sandbox-ready \(native-workspace\)/);
});

// ---------------------------------------------------------------- 11. Generation-aware auto-enable, pinned smoke, probation retry, reviewer guard

test('generation comparison prevents auto-enabling older/unparseable models and demotes previously auto-enabled older models back to new with reason',t=>{
  assert.deepEqual(extractModelGeneration('gpt-6.1-sol'),[6,1]);
  assert.deepEqual(extractModelGeneration('gpt-6.2-astra'),[6,2]);
  assert.deepEqual(extractModelGeneration('gpt-6-sol'),[6,0]);
  assert.deepEqual(extractModelGeneration('gpt-5.6-sol'),[5,6]);
  assert.deepEqual(extractModelGeneration('gpt-5.5'),[5,5]);
  assert.deepEqual(extractModelGeneration('claude-sonnet-5-5-medium'),[5,5]);
  assert.deepEqual(extractModelGeneration('gemini-3.8-flash-medium'),[3,8]);
  assert.deepEqual(extractModelGeneration('gemini-4-neon-high'),[4,0]);
  assert.equal(extractModelGeneration('sonnet'),null);
  assert.equal(extractModelGeneration('fable'),null);
  assert.equal(extractModelGeneration('gpt-oss-120b-medium'),null);

  assert.equal(compareModelGeneration('gpt-6.2-sol','gpt-6.1-sol'),1);
  assert.equal(compareModelGeneration('gpt-6.1-terra','gpt-6.1-sol'),0);
  assert.equal(compareModelGeneration('gpt-6-sol','gpt-6.1-sol'),-1);
  assert.equal(compareModelGeneration('gpt-5.5','gpt-6.1-sol'),-1);
  assert.equal(compareModelGeneration('gpt-5.6-sol','gpt-6.1-sol'),-1);
  assert.equal(compareModelGeneration('fable','sonnet'),null);

  assert.equal(canAutoEnableModel('gpt-6.2-sol','gpt-6.1-sol').allowed,true);
  assert.equal(canAutoEnableModel('gpt-5.5','gpt-6.1-sol').allowed,false);
  assert.match(canAutoEnableModel('gpt-5.5','gpt-6.1-sol').reason??'',/eski nesil/i);
  assert.equal(canAutoEnableModel('mystery-model','gpt-6.1-sol').allowed,false);
  assert.match(canAutoEnableModel('mystery-model','gpt-6.1-sol').reason??'',/ayrıştırılamadı/i);

  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);

  // Seed legacy catalog that already had older models auto-enabled (like .state/catalog.json before this fix)
  fs.mkdirSync(path.join(root,'.state'),{recursive:true});
  fs.writeFileSync(path.join(root,'.state','catalog.json'),JSON.stringify({
    version:1,
    updatedAt:new Date(BASE_NOW).toISOString(),
    lastDiscoveredAt:new Date(BASE_NOW).toISOString(),
    discoveryNotes:{},
    models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high'],firstSeen:new Date(BASE_NOW).toISOString(),lastSeen:new Date(BASE_NOW).toISOString(),status:'enabled',source:'discovered',autoEnabled:false,lastError:null},
      {provider:'codex',model:'gpt-5.5',displayName:'GPT-5.5',efforts:['low','medium'],firstSeen:new Date(BASE_NOW).toISOString(),lastSeen:new Date(BASE_NOW).toISOString(),status:'enabled',source:'discovered',autoEnabled:true,lastError:null},
      {provider:'codex',model:'gpt-5.6-sol',displayName:'GPT-5.6-Sol',efforts:['low','medium'],firstSeen:new Date(BASE_NOW).toISOString(),lastSeen:new Date(BASE_NOW).toISOString(),status:'enabled',source:'discovered',autoEnabled:true,lastError:null},
      {provider:'codex',model:'gpt-6-sol',displayName:'GPT-6-Sol',efforts:['low','medium'],firstSeen:new Date(BASE_NOW).toISOString(),lastSeen:new Date(BASE_NOW).toISOString(),status:'enabled',source:'discovered',autoEnabled:true,lastError:null},
      {provider:'codex',model:'gpt-6.2-sol',displayName:'GPT-6.2-Sol',efforts:['low','medium','high'],firstSeen:new Date(BASE_NOW).toISOString(),lastSeen:new Date(BASE_NOW).toISOString(),status:'enabled',source:'discovered',autoEnabled:true,lastError:null},
    ],
  },null,2));

  // Loading normalizes older auto-enabled models back to 'new' with reason, keeps >= 6.1 as probation, and baseline as proven
  const loaded=loadModelCatalog(root,cfg);
  const byId=(id:string)=>loaded.models.find(m=>m.model===id)!;
  assert.equal(byId('gpt-6.1-sol').status,'enabled');
  assert.equal(isModelProven(byId('gpt-6.1-sol'),cfg),true);
  assert.equal(statusLabelTr(byId('gpt-6.1-sol')),'kanıtlanmış');

  assert.equal(byId('gpt-6.2-sol').status,'enabled');
  assert.equal(isModelOnProbation(byId('gpt-6.2-sol'),cfg),true);
  assert.equal(statusLabelTr(byId('gpt-6.2-sol')),'deneme (otomatik)');

  for(const oldId of ['gpt-5.5','gpt-5.6-sol','gpt-6-sol']){
    assert.equal(byId(oldId).status,'new',`${oldId} must be demoted back to new`);
    assert.equal(byId(oldId).autoEnabled,false);
    assert.match(byId(oldId).statusReason??'',/eski nesil/i);
  }

  // Fresh discovery also refuses to auto-enable newly seen older/unparseable models
  const synced=syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-astra',displayName:'GPT-6.2-Astra',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-5.4-mini',displayName:'GPT-5.4-Mini',efforts:['low','medium']},
      {provider:'codex',model:'codex-experimental',displayName:'Experimental',efforts:['low','medium']},
    ]},
  },{now:()=>BASE_NOW+1000});
  assert.equal(synced.catalog.models.find(m=>m.model==='gpt-6.2-astra')?.status,'enabled');
  assert.equal(synced.catalog.models.find(m=>m.model==='gpt-6.2-astra')?.maturity,'probation');
  assert.equal(synced.catalog.models.find(m=>m.model==='gpt-5.4-mini')?.status,'new');
  assert.equal(synced.catalog.models.find(m=>m.model==='codex-experimental')?.status,'new');
});

test('live smoke pins every role to the provider known-good default model/effort and Reviewer never receives probation models',t=>{
  const root=scratch(t);
  const {cfg}=makeFakeBinaries(root);

  syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-astra',displayName:'GPT-6.2-Astra',efforts:['low','medium','high']},
    ]},
  },{now:()=>BASE_NOW});

  // Smoke pins all roles to known-good default (gpt-6.1-sol / medium)
  const smokeOpts=buildPinnedSmokeOptions(root,'codex',cfg);
  assert.deepEqual(smokeOpts.roleModels,{
    ceo:{model:'gpt-6.1-sol',effort:'medium'},
    worker:{model:'gpt-6.1-sol',effort:'medium'},
    reviewer:{model:'gpt-6.1-sol',effort:'medium'},
  });
  for(const [provider,pool,model,effort] of [
    ['claude','claude','sonnet','medium'],
    ['antigravity','antigravity-gemini','gemini-3.8-flash','medium'],
  ] as const){
    const opts=buildPinnedSmokeOptions(root,provider,cfg);
    for(const role of ['ceo','worker','reviewer'] as const){
      assert.equal(opts[role],pool);
      assert.deepEqual(opts.roleModels?.[role],{model,effort});
    }
  }

  // Grant built from pinned smoke options locks CEO, Worker, and Reviewer strictly to gpt-6.1-sol/medium
  const cat=loadModelCatalog(root,cfg);
  const pinnedGrant=createRunGrant(FIXTURE,'Fix duration.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:effectiveProviderCatalogEntries(cfg,cat,'codex'),
    roleProviders:{ceo:'codex',worker:'codex',reviewer:'codex'},
    roleModels:smokeOpts.roleModels,
    probationModels:probationModelSet(cat,cfg),
  });
  assert.deepEqual(pinnedGrant.models,[
    {role:'ceo',model:'gpt-6.1-sol',efforts:['medium']},
    {role:'worker',model:'gpt-6.1-sol',efforts:['medium']},
    {role:'reviewer',model:'gpt-6.1-sol',efforts:['medium']},
  ]);

  // Normal (unpinned) grant lists proven first for Worker and excludes probation model from Reviewer!
  const normalGrant=createRunGrant(FIXTURE,'Fix duration.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:effectiveProviderCatalogEntries(cfg,cat,'codex'),
    roleProviders:{ceo:'codex',worker:'codex',reviewer:'codex'},
    probationModels:probationModelSet(cat,cfg),
  });
  assert.deepEqual(normalGrant.models.filter(m=>m.role==='worker').map(m=>m.model),['gpt-6.1-sol']);
  assert.deepEqual(normalGrant.models.filter(m=>m.role==='reviewer').map(m=>m.model),['gpt-6.1-sol']);

  // Host rejects CEO decision that tries to put probation gpt-6.2-astra on Reviewer
  const badRev=validateCeoDecision({
    kind:'plan',summary:'Plan',followUp:null,escalation:null,
    tasks:[{
      key:'fix-1',objective:'Fix it.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:10000},
      worker:{model:'gpt-6.2-astra',effort:'medium'},
      review:{model:'gpt-6.2-astra',effort:'medium',objective:null},
      verification:['test'],limits:{maxRepairs:1,maxReviews:2},persistentWorker:true,commandNetwork:false,rationale:'r',
    }],
  },normalGrant,{tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:0});
  assert.equal(badRev.ok,false);
  const explicitReviewer=createRunGrant(FIXTURE,'Fix duration.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:effectiveProviderCatalogEntries(cfg,cat,'codex'),
    roleModels:{reviewer:{model:'gpt-6.2-astra'}},probationModels:probationModelSet(cat,cfg),
  });
  assert.equal(explicitReviewer.models.find(m=>m.role==='reviewer')?.model,'gpt-6.2-astra');

  setCatalogModelStatus(root,cfg,'codex','gpt-6.1-sol','disabled');
  assert.deepEqual(effectiveProviderCatalogEntries(cfg,loadModelCatalog(root,cfg),'codex',{excludeProbation:true}),[]);
  setCatalogModelStatus(root,cfg,'codex','gpt-6.1-sol','enabled');

  // After a live success on gpt-6.2-astra, it becomes proven ("kanıtlanmış") and becomes the newest known-good default
  recordModelLiveSuccess(root,cfg,'codex','gpt-6.2-astra',{now:()=>BASE_NOW+5000,effort:'high'});
  const catAfter=loadModelCatalog(root,cfg);
  assert.equal(isModelProven(catAfter.models.find(m=>m.model==='gpt-6.2-astra')!,cfg),true);
  assert.equal(resolveKnownGoodModel(cfg,catAfter,'codex').model,'gpt-6.2-astra');
  assert.deepEqual(buildPinnedSmokeOptions(root,'codex',cfg).roleModels?.worker,{model:'gpt-6.2-astra',effort:'high'});
});

test('Claude and Antigravity startup metadata does not count as a model turn',()=>{
  const claude=new ClaudeEventCollector({workspace:FIXTURE,profile:'workspace'});
  claude.line(JSON.stringify({type:'system',subtype:'init',session_id:'claude-start'}));
  const agy=new AntigravityEventCollector({workspace:FIXTURE,profile:'workspace'});
  agy.line(JSON.stringify({event:'init',conversation_id:'agy-start'}));
  for(const collector of [claude,agy]){
    const evidence=collector.finish(1,null);
    assert.equal(evidence.turnsStarted,0);
    assert.equal(classifyModelRuntimeError(evidence.reasons,evidence.errorDetail,{...evidence,isProbation:true}),'MODEL_UNAVAILABLE');
  }
});

test('probation model failures are disabled and retried in the same CEO and Worker steps without spending a repair round or extra CEO session',async t=>{
  // Unit check: pre-turn failures classify as MODEL_UNAVAILABLE ONLY for probation models, never on TIMEOUT/CANCELLED
  assert.equal(classifyModelRuntimeError(['EXIT_NONZERO','ITEM_BEFORE_TURN','NO_TURN'],null,{isProbation:true,turnsStarted:0,exitCode:1}),'MODEL_UNAVAILABLE');
  assert.equal(classifyModelRuntimeError(['EXIT_NONZERO'],null,{isProbation:true,turnsStarted:0,exitCode:1}),'MODEL_UNAVAILABLE');
  assert.equal(classifyModelRuntimeError(['EXIT_NONZERO','NO_TURN'],null,{isProbation:false,turnsStarted:0,exitCode:1}),null);
  assert.equal(classifyModelRuntimeError(['TIMEOUT','NO_TURN'],null,{isProbation:true,turnsStarted:0,exitCode:null}),null);
  assert.equal(classifyModelRuntimeError(['CANCELLED','NO_TURN'],null,{isProbation:true,turnsStarted:0,exitCode:null}),null);
  for(const error of ['MODEL_ENTITLEMENT_DENIED','MODEL_NOT_FOUND','unsupported model']){
    assert.equal(classifyModelRuntimeError([error],null,{isProbation:true,turnsStarted:1,exitCode:1}),'MODEL_UNAVAILABLE');
  }

  const root=scratch(t);
  const source=path.join(root,'repo');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','a.mjs'),'export const x = 1;\n');

  const nodeExe=process.execPath;
  const nodeSha=createHash('sha256').update(fs.readFileSync(nodeExe)).digest('hex');
  const nodeVer=process.version.replace(/^v/,'');

  const cfg=structuredClone(defaults);
  cfg.executables.codex=nodeExe;
  cfg.catalog.autoEnableNewModels.codex=false;

  // Register nodeExe as live-qualified Codex & discover gpt-6.2-probation alongside proven gpt-6.1-sol
  recordQualification(root,'codex',{version:nodeVer,sha256:nodeSha,surfaces:['native-exec'],level:'live',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'e'});
  syncDiscoveredModels(root,cfg,{
    codex:{ok:true,models:[
      {provider:'codex',model:'gpt-6.1-sol',displayName:'GPT-6.1-Sol',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-ceo',displayName:'GPT-6.2 CEO',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-probation',displayName:'GPT-6.2-Probation',efforts:['low','medium','high']},
      {provider:'codex',model:'gpt-6.2-new-reviewer',displayName:'Reviewer',efforts:['medium']},
    ]},
  },{now:()=>BASE_NOW});

  const cat=loadModelCatalog(root,cfg);
  const grant=createRunGrant(source,'Update x to 2.',[],{commands:['node --test'],rule:'explicit'},{
    catalog:effectiveProviderCatalogEntries(cfg,cat,'codex'),
    roleProviders:{ceo:'codex',worker:'codex',reviewer:'codex'},
    roleModels:{ceo:{model:'gpt-6.2-ceo',effort:'high'},worker:{model:'gpt-6.2-probation',effort:'high'},reviewer:{model:'gpt-6.2-new-reviewer'}},
    probationModels:probationModelSet(cat,cfg),
    knownGoodModels:{codex:resolveKnownGoodModel(cfg,cat,'codex')},
  });
  grant.limits.maxCeoSessions=2;
  grant.limits.maxTaskSessions=3;
  assert.deepEqual(grant.fallbackModels,[
    {role:'ceo',model:'gpt-6.1-sol',efforts:['medium']},
    {role:'worker',model:'gpt-6.1-sol',efforts:['medium']},
    {role:'reviewer',model:'gpt-6.1-sol',efforts:['medium']},
  ]);
  const ledger=new NativeGrantState(path.join(root,'ledger'));
  try{
  const grantId=ledger.submit(grant,{actor:'user',reference:'probation-retry-test'});
  const grantSha=ledger.grant(grantId).hash;
  const ceoFact={passed:true,profile:'native-ceo',cliSha256:nodeSha,createdAt:new Date().toISOString()};
  const wsFact={passed:true,profile:'native-workspace',cliSha256:nodeSha,createdAt:new Date().toISOString()};
  const quotaFn=async():Promise<QuotaSnapshot[]>=>[{
    provider:'codex' as const,capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok' as const,source:'test',
    windows:[{id:'primary',usedPercent:10,resetsAt:new Date(Date.now()+3600_000).toISOString(),windowMinutes:300,informational:false}],
  }];

  const calls:{profile:string;model:string}[]=[];
  const fallbacks:any[]=[];
  let ceoCallCount=0;

  await gatedInvoke(ledger.store,null,requirement('native-run'),async()=>({
    now:Date.now(),sourceFingerprint:null,record:null,executable:{version:nodeVer,sha256:nodeSha},
    registry:loadRegistry(root),toolchain:true,conformance:ceoFact,additionalConformance:wsFact,
    quota:await quotaFn(),config:cfg,
  }),async pass=>{
    const ticket=issueNativeRunTicket(pass,{
      experimentId:'probation-retry-exp',grantSha256:grantSha,models:[...grant.models,...grant.fallbackModels??[]],limits:grant.limits,
      explicitModels:new Set(['gpt-6.2-ceo','gpt-6.2-probation','gpt-6.2-new-reviewer']),
      invoke:async(req)=>{
        calls.push({profile:req.profile??'workspace',model:req.model});
        if(req.model==='gpt-6.2-ceo'||req.model==='gpt-6.2-probation'){
          const ceo=req.model==='gpt-6.2-ceo';
          return {
            closed:true,durationMs:5,processes:null,
            evidence:{outcome:'failed',reasons:ceo?['MODEL_ENTITLEMENT_DENIED']:['EXIT_NONZERO','ITEM_BEFORE_TURN','NO_TURN'],
              threadId:ceo?'th-ceo-fail':'th-prob-fail',turnsStarted:0,turnsCompleted:0,turnsFailed:0,commands:[],fileChanges:[],
              usage:{inputTokens:null,cachedInputTokens:null,outputTokens:null,reasoningTokens:null,cacheCreationTokens:null,costUsd:null,source:'none'},
              usageReported:false,agentMessages:0,finalMessage:null,events:1,eventCounts:{},unknownEvents:0,unknownItems:0,
              transientErrors:0,errorItems:1,malformedLines:0,itemsOpen:0,exitCode:1,processFailure:null},
          };
        }
        if(req.profile==='ceo'){
          ceoCallCount++;
          const msg=ceoCallCount===1
            ?JSON.stringify({
              kind:'plan',summary:'Plan with probation worker',followUp:null,escalation:null,
              tasks:[{
                key:'fix-x',objective:'Set x to 2 in src/a.mjs.',dependsOn:[],
                scope:{paths:['src/a.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:10000},
                worker:{model:'gpt-6.2-probation',effort:'high'},
                review:{model:'gpt-6.2-new-reviewer',effort:'medium',objective:null},
                verification:['verify'],limits:{maxRepairs:0,maxReviews:1},persistentWorker:false,commandNetwork:false,rationale:'try probation worker',
              }],
            })
            :JSON.stringify({kind:'complete',summary:'Done',tasks:[],followUp:null,escalation:null});
          return {
            closed:true,exitCode:0,failure:null,durationMs:5,processes:null,rawFinalMessage:msg,
            evidence:{outcome:'completed',reasons:[],threadId:'th-ceo-'+ceoCallCount,turnsStarted:1,turnsCompleted:1,turnsFailed:0,commands:[],fileChanges:[],usage:{inputTokens:1,cachedInputTokens:0,outputTokens:1,reasoningTokens:0,cacheCreationTokens:null,costUsd:null,source:'cli'},usageReported:true,agentMessages:1,finalMessage:msg,events:2,eventCounts:{},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null},
          } as any;
        }
        if(req.profile==='workspace'&&req.model==='gpt-6.1-sol'){
          fs.writeFileSync(path.join(req.sandbox.workspace,'src','a.mjs'),'export const x = 2;\n');
          return {
            closed:true,exitCode:0,failure:null,durationMs:5,processes:null,rawFinalMessage:'fixed',
            evidence:{outcome:'completed',reasons:[],threadId:'th-worker-ok',turnsStarted:1,turnsCompleted:1,turnsFailed:0,commands:[],fileChanges:[],usage:{inputTokens:1,cachedInputTokens:0,outputTokens:1,reasoningTokens:0,cacheCreationTokens:null,costUsd:null,source:'cli'},usageReported:true,agentMessages:1,finalMessage:'fixed',events:2,eventCounts:{},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null},
          } as any;
        }
        // Reviewer approves on gpt-6.1-sol
        const revMsg=JSON.stringify({verdict:'approve',summary:'Looks good.',findings:[]});
        return {
          closed:true,exitCode:0,failure:null,durationMs:5,processes:null,rawFinalMessage:revMsg,
          evidence:{outcome:'completed',reasons:[],threadId:'th-rev-ok',turnsStarted:1,turnsCompleted:1,turnsFailed:0,commands:[],fileChanges:[],usage:{inputTokens:1,cachedInputTokens:0,outputTokens:1,reasoningTokens:0,cacheCreationTokens:null,costUsd:null,source:'cli'},usageReported:true,agentMessages:1,finalMessage:revMsg,events:2,eventCounts:{},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null},
        } as any;
      },
      audit:(kind,detail)=>ledger.store.audit(null,kind,detail),
    });
    try{
      bindLiveTicket(ticket,grantId,grantSha);
      const loop=await driveGrant(ledger,grantId,{
        task:{
          project:root,config:cfg,executable:nodeExe,
          tools:{node:nodeExe,git:null,gitRoot:null},
          quota:quotaFn,toolchainReady:true,conformance:()=>wsFact,
          provider:{kind:'live'},realProject:true,observeProcesses:true,
          verifyRun:async()=>({exitCode:0,failure:null,durationMs:1,stdout:'ok',stderr:''}),
          explicitModels:{worker:{model:'gpt-6.2-probation'},reviewer:{model:'gpt-6.2-new-reviewer'}},
          onModelFallback:ev=>fallbacks.push(ev),
        },
        ceo:{
          available:true,provider:{kind:'live'},providerName:'codex',
          model:'gpt-6.2-ceo',explicitModel:'gpt-6.2-ceo',effort:'high',executable:nodeExe,codexExecutable:nodeExe,
          tools:{node:nodeExe,git:null,gitRoot:null},conformance:()=>ceoFact,observeProcesses:true,
          onModelFallback:ev=>fallbacks.push(ev),
        },
        live:ticket,
      },{maxSteps:6});

      assert.equal(loop.stopped.kind,'completed',JSON.stringify(loop));
      assert.equal(ceoCallCount,2,'only plan + complete CEO sessions; NO extra CEO session spent on probation failure');
      assert.equal(ledger.ledgerView(grantId).ceoSessionsUsed,2);
      assert.equal(ledger.store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='native.grant_repeated_failure'").get()?.n,0);
      assert.deepEqual(calls,[
        {profile:'ceo',model:'gpt-6.2-ceo'},
        {profile:'ceo',model:'gpt-6.1-sol'},
        {profile:'workspace',model:'gpt-6.2-probation'},
        {profile:'workspace',model:'gpt-6.1-sol'},
        {profile:'review',model:'gpt-6.2-new-reviewer'},
        {profile:'ceo',model:'gpt-6.1-sol'},
      ]);
      assert.deepEqual(fallbacks.map(f=>[f.role,f.failedModel,f.fallbackModel,f.reason]),[
        ['ceo','gpt-6.2-ceo','gpt-6.1-sol','MODEL_ENTITLEMENT_DENIED'],
        ['worker','gpt-6.2-probation','gpt-6.1-sol','MODEL_UNAVAILABLE'],
      ]);

      // Task report verified valid with repairsUsed === 0!
      const taskRow=ledger.tasks(grantId)[0];
      assert.equal(taskRow.state,'accepted');
      assert.equal(taskRow.verifyValid,true);
      const verified=verifyReviewedTask(ledger.tasksRoot,taskRow.taskId);
      assert.equal(verified.valid,true,JSON.stringify(verified.checks));
      const report=JSON.parse(fs.readFileSync(path.join(ledger.tasksRoot,taskRow.taskId,'result.json'),'utf8'));
      assert.equal(report.repairsUsed,0);
      ledger.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const verifiedGrant=verifyNativeGrant(ledger.root,grantId);
      assert.equal(verifiedGrant.valid,true,JSON.stringify(verifiedGrant));

      // Failing probation model was disabled in catalog with MODEL_UNAVAILABLE
      const afterCat=loadModelCatalog(root,cfg);
      const probRec=afterCat.models.find(m=>m.model==='gpt-6.2-probation')!;
      assert.equal(probRec.status,'unavailable');
      assert.equal(probRec.lastError,'MODEL_UNAVAILABLE');
      assert.equal(statusLabelTr(probRec),'erişim yok');
      assert.ok(afterCat.models.find(m=>m.model==='gpt-6.2-new-reviewer')?.lastSuccessAt);
    }finally{closeLiveTicket(ticket);}
  });
  }finally{ledger.close();}

  void runReviewedTask;
});

test('Antigravity explicit model selection preserves unreadable quota refusal and pool reserve',t=>{
  const root=scratch(t),cfg=structuredClone(defaults);
  const model='gemini-4-neon-high';
  const {catalog}=syncDiscoveredModels(root,cfg,{'antigravity-gemini':{
    ok:true,models:[{provider:'antigravity-gemini',model,displayName:null,efforts:['n/a']}],
  }});
  const command=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','test','--worker','antigravity-gemini/'+model]);
  assert.equal(command.kind,'run');
  if(command.kind!=='run')return;
  const roleProviders=effectiveRoleSelection(command);
  const roleModels=validateForcedRoleSettings({...roleProviders,roleModels:command.roleModels},cfg,catalog);
  const grant=createRunGrant(FIXTURE,'test',[],{commands:['node --test'],rule:'explicit'},{roleProviders,roleModels});
  const options={grant,now:BASE_NOW};
  const provider=roleProviders.worker;
  assert.equal(selectProviderForRole('worker',provider,[],cfg,options).ok,false);
  const snapshot=(usedPercent:number):QuotaSnapshot=>({
    provider:'antigravity-gemini',status:'ok',capturedAt:new Date(BASE_NOW).toISOString(),updatedAt:new Date(BASE_NOW).toISOString(),source:'cli',
    windows:['primary','secondary'].map(id=>({id,usedPercent,resetsAt:new Date(BASE_NOW+HOUR).toISOString(),windowMinutes:300,informational:false})),
    entitlement:'subscription',billing:'subscription-only',
  });
  const lowQuota=selectProviderForRole('worker',provider,[snapshot(92)],cfg,options);
  assert.equal(lowQuota.ok,false);
  assert.equal(lowQuota.evaluations[0]?.reservePercent,10);
  const eligible=selectProviderForRole('worker',provider,[snapshot(0)],cfg,options);
  assert.equal(eligible.ok,true);
  if(eligible.ok){
    assert.equal(eligible.model,'gemini-4-neon');
    assert.equal(eligible.effort,'high');
  }
});

test('updates check prints actual uncaught error code and message',t=>{
  const root=scratch(t);
  const preload=path.join(root,'force-failure.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';
const exists=fs.existsSync;
fs.existsSync=function(file){
  if(String(file).endsWith('tollkeeper.config.json'))return true;
  return exists.call(this,file);
};
const lstat=fs.lstatSync;
fs.lstatSync=function(file,...args){
  if(String(file).endsWith('tollkeeper.config.json')){
    throw Object.assign(new Error('test configuration read failed'),{code:'EACCES'});
  }
  return lstat.call(this,file,...args);
};
const read=fs.readFileSync;
fs.readFileSync=function(file,...args){
  if(String(file).endsWith('tollkeeper.config.json')){
    throw Object.assign(new Error('test configuration read failed'),{code:'EACCES'});
  }
  return read.call(this,file,...args);
};`);
  const cli=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,path.join(PROJECT,'scripts','native-run.ts'),'updates','check'],
    {cwd:PROJECT,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(cli.status,2,cli.stderr);
  assert.match(cli.stderr,/EACCES · test configuration read failed/);
});

test('a run rejected during explicit role validation persists a failed preflight', {skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const result=await runNativeProject({project:FIXTURE,goal:'test',protect:[],live:false,
    worker:'codex',roleModels:{worker:{model:'not-a-discovered-model'}}},new AbortController().signal,root);
  const report=JSON.parse(fs.readFileSync(result.reportPath,'utf8'));
  assert.equal(report.code,'MODEL_UNSUPPORTED');
  assert.equal(report.preflight.passed,false);
  assert.equal(report.preflight.checks[0].code,'MODEL_UNSUPPORTED');
  assert.ok(report.preflight.checks[0].detail.message);
});

test('in-run patch auto re-qualification succeeds with progress step and records registry, while failure yields PROVIDER_REQUALIFY_FAILED',async t=>{
  const {autoQualifyInstalledPatchDetailed}=await import('../src/native/updates.ts');
  const {observeExecutable,isQualified}=await import('../src/providers/versions.ts');
  const root=scratch(t);
  const {agy,claude,cfg}=makeFakeBinaries(root);

  // Seed 1.5.16 and 2.1.330 as previously qualified
  const initRunner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    if(req.args.includes('--version')){
      if(req.executable===agy)return {stdout:'1.5.16\n',stderr:'',exitCode:0,durationMs:1};
      if(req.executable===claude)return {stdout:'2.1.330 (Claude Code)\n',stderr:'',exitCode:0,durationMs:1};
    }
    return {stdout:'',stderr:'',exitCode:1,durationMs:1};
  };
  const agyOld=await observeExecutable(agy,root,{runner:initRunner});
  const claudeOld=await observeExecutable(claude,root,{runner:initRunner});
  recordQualification(root,'antigravity',{version:'1.5.16',sha256:agyOld.sha256!,surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'seed'});
  recordQualification(root,'claude',{version:'2.1.330',sha256:claudeOld.sha256!,surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:new Date(BASE_NOW).toISOString(),evidence:'seed'});

  // Simulate patch updates on disk (new hash, same major.minor)
  fs.writeFileSync(agy,'agy-binary-1.5.17');
  fs.writeFileSync(claude,'claude-binary-2.1.332');

  const progressSteps:string[]=[];
  const patchRunner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    if(req.executable===agy){
      if(req.args.includes('--version'))return {stdout:'1.5.17\n',stderr:'',exitCode:0,durationMs:1};
      if(req.args.includes('--help'))return {stdout:'--print --model --effort --settings --output-format --json-schema --disable-slash-commands --print-timeout --add-dir\n',stderr:'',exitCode:0,durationMs:1};
    }
    if(req.executable===claude){
      if(req.args.includes('--version'))return {stdout:'2.1.332 (Claude Code)\n',stderr:'',exitCode:0,durationMs:1};
      if(req.args.includes('--help'))return {stdout:'--print --model\n',stderr:'',exitCode:0,durationMs:1}; // missing flags -> fail
    }
    return {stdout:'',stderr:'',exitCode:1,durationMs:1};
  };

  const agyNew=await observeExecutable(agy,root,{runner:patchRunner});
  const agyOutcome=await autoQualifyInstalledPatchDetailed(root,cfg,'antigravity',agyNew,{
    runner:patchRunner,now:()=>BASE_NOW+HOUR,onProgress:m=>progressSteps.push(m),
  });
  assert.equal(agyOutcome.status,'qualified');
  assert.equal(agyOutcome.code,null);
  assert.ok(progressSteps.includes('Antigravity 1.5.17 doğrulanıyor'));
  const regAfter=loadRegistry(root);
  assert.equal(isQualified(regAfter,'antigravity','native-worker-hosttool','1.5.17',agyNew.sha256!,'offline'),true);

  // Now selectProviderForRole passes preflight for antigravity-gemini!
  const okSnap:QuotaSnapshot={
    provider:'antigravity-gemini',status:'ok',capturedAt:new Date(BASE_NOW+HOUR).toISOString(),updatedAt:new Date(BASE_NOW+HOUR).toISOString(),source:'cli',
    windows:['primary','secondary'].map(id=>({id,usedPercent:10,resetsAt:new Date(BASE_NOW+2*HOUR).toISOString(),windowMinutes:300,informational:false})),
    entitlement:'subscription',billing:'subscription-only',
  };
  const ceoOk=selectProviderForRole('ceo','antigravity-gemini',[okSnap],cfg,{
    now:BASE_NOW+HOUR,qualified:{'antigravity-gemini':true},
  });
  assert.equal(ceoOk.ok,true);

  // Failed re-qualification for claude 2.1.332 returns PROVIDER_REQUALIFY_FAILED
  const claudeNew=await observeExecutable(claude,root,{runner:patchRunner});
  const claudeOutcome=await autoQualifyInstalledPatchDetailed(root,cfg,'claude',claudeNew,{
    runner:patchRunner,now:()=>BASE_NOW+HOUR,onProgress:m=>progressSteps.push(m),
  });
  assert.equal(claudeOutcome.status,'failed');
  assert.equal(claudeOutcome.code,'PROVIDER_REQUALIFY_FAILED');
  assert.ok(progressSteps.includes('Claude 2.1.332 doğrulanıyor'));
  assert.match(claudeOutcome.message??'',/CAPABILITY_MISSING/);

  const claudeBlocked=selectProviderForRole('ceo','claude',[],cfg,{
    now:BASE_NOW+HOUR,
    qualified:{claude:false},
    qualificationReasons:{claude:claudeOutcome.message??undefined},
    qualificationCodes:{claude:claudeOutcome.code??undefined},
  });
  assert.equal(claudeBlocked.ok,false);
  if(!claudeBlocked.ok){
    assert.equal(claudeBlocked.code,'PROVIDER_REQUALIFY_FAILED');
    assert.match(claudeBlocked.message,/CAPABILITY_MISSING/);
  }
});

test('model catalog splits Antigravity families and efforts, migrates v1 with backup, resolves old IDs, hides internal orchestrators, disambiguates names, and maps CEO/session args',async t=>{
  const {
    buildCatalogFamilies,
    catalogBackupFilePath,
    catalogFilePath,
    formatModelEffortDisplay,
    parseAntigravityModels,
    resolveCatalogModelAndEffort,
  }=await import('../src/native/model-catalog.ts');
  const {antigravitySessionArgs}=await import('../src/native/antigravity-session.ts');
  const {quotaMultiplier,resolveProviderModelId}=await import('../src/routing.ts');
  const {validateCeoDecision}=await import('../src/native/ceo-decision.ts');

  const root=scratch(t);
  const cfg=structuredClone(defaults);

  // 1. Grouping from discovery fixtures + duplicate display names + internal orchestrators
  const discoveryStdout=[
    'Fetching available models...',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
    'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
    'gemini-custom-single\tGemini Custom Single',
  ].join('\n');
  const parsed=parseAntigravityModels(discoveryStdout);
  assert.equal(parsed.find(m=>m.model==='gpt-oss-120b-medium')?.provider,'antigravity-claude');

  // 2. Seed a v1 catalog.json with proven/probation/disabled/gone history and duplicate displayName
  const v1={
    version:1,
    updatedAt:new Date(BASE_NOW).toISOString(),
    lastDiscoveredAt:new Date(BASE_NOW).toISOString(),
    discoveryNotes:{},
    models:[
      {provider:'antigravity-gemini',model:'gemini-4-neon-high',displayName:'Gemini 4 Neon (High)',efforts:['n/a'],firstSeen:'2026-11-22T00:00:00.000Z',lastSeen:'2026-11-24T00:00:00.000Z',status:'enabled',source:'discovered',autoEnabled:false,maturity:'proven',lastSuccessAt:'2026-11-25T02:53:32.530Z',lastError:null},
      {provider:'antigravity-gemini',model:'gemini-4-neon-xhigh',displayName:'Gemini 4 Neon (XHigh)',efforts:['n/a'],firstSeen:'2026-11-22T00:00:00.000Z',lastSeen:'2026-11-24T00:00:00.000Z',status:'enabled',source:'discovered',autoEnabled:false,maturity:'probation',lastError:null},
      {provider:'antigravity-gemini',model:'gemini-4-neon-low',displayName:'Gemini 4 Neon (Low)',efforts:['n/a'],firstSeen:'2026-11-22T00:00:00.000Z',lastSeen:'2026-11-24T00:00:00.000Z',status:'disabled',source:'discovered',autoEnabled:false,lastError:'Kullanıcı devre dışı bıraktı.'},
      {provider:'antigravity-gemini',model:'gemini-pro-orchestrator-g1-pro',displayName:'Orchestrator (Argon)',efforts:['n/a'],firstSeen:'2026-11-22T00:00:00.000Z',lastSeen:'2026-11-22T00:00:00.000Z',status:'gone',source:'discovered',autoEnabled:false,lastError:null},
      {provider:'antigravity-gemini',model:'gemini-pro-orchestrator-argon',displayName:'Orchestrator (Argon)',efforts:['n/a'],firstSeen:'2026-11-24T00:00:00.000Z',lastSeen:'2026-11-24T00:00:00.000Z',status:'new',source:'discovered',autoEnabled:false,lastError:null},
      {provider:'antigravity-gemini',model:'gemini-custom-single',displayName:'Gemini Custom Single',efforts:['n/a'],firstSeen:'2026-11-24T00:00:00.000Z',lastSeen:'2026-11-24T00:00:00.000Z',status:'new',source:'discovered',autoEnabled:false,lastError:null},
    ],
  };
  fs.mkdirSync(path.dirname(catalogFilePath(root)),{recursive:true});
  fs.writeFileSync(catalogFilePath(root),JSON.stringify(v1,null,2));

  // Migration runs once with backup and preserves maturity/status/lastSuccessAt/disabled/gone exactly
  const migrated=loadModelCatalog(root,cfg,{now:()=>BASE_NOW+HOUR});
  assert.equal(migrated.version,2);
  assert.equal(fs.existsSync(catalogBackupFilePath(root)),true);
  const neonHigh=migrated.models.find(m=>m.model==='gemini-4-neon-high')!;
  const neonXhigh=migrated.models.find(m=>m.model==='gemini-4-neon-xhigh')!;
  const neonLow=migrated.models.find(m=>m.model==='gemini-4-neon-low')!;
  assert.equal(neonHigh.maturity,'proven');
  assert.equal(neonHigh.lastSuccessAt,'2026-11-25T02:53:32.530Z');
  assert.equal(neonXhigh.maturity,'probation');
  assert.equal(neonLow.status,'disabled');

  // Duplicate display names are disambiguated within the provider
  const orch1=migrated.models.find(m=>m.model==='gemini-pro-orchestrator-g1-pro')!;
  const orch2=migrated.models.find(m=>m.model==='gemini-pro-orchestrator-argon')!;
  assert.notEqual(orch1.displayName,orch2.displayName);
  assert.equal(orch1.hiddenFromRolePickers,true);
  assert.equal(orch2.hiddenFromRolePickers,true);
  assert.ok(orch2.hiddenReason);

  // Families have per-effort status & unknown pattern stays n/a
  const families=buildCatalogFamilies(migrated,cfg);
  const neonFam=families.find(f=>f.family==='gemini-4-neon')!;
  assert.deepEqual(neonFam.efforts,['low','high','xhigh']);
  assert.equal(neonFam.statusLabel,'kanıtlanmış');
  assert.equal(neonFam.variants.high.statusLabel,'kanıtlanmış');
  assert.equal(neonFam.variants.xhigh.statusLabel,'deneme');
  assert.equal(neonFam.variants.low.status,'disabled');
  assert.equal(neonFam.variants.low.selectable,false);
  const customFam=families.find(f=>f.family==='gemini-custom-single')!;
  assert.deepEqual(customFam.efforts,['n/a']);

  // 3. Old IDs resolve to family + effort, and display formats cleanly without /n/a
  const resolvedOld=resolveCatalogModelAndEffort(migrated,'antigravity-gemini','gemini-4-neon-high');
  assert.equal(resolvedOld?.family,'gemini-4-neon');
  assert.equal(resolvedOld?.effort,'high');
  assert.equal(resolvedOld?.providerModelId,'gemini-4-neon-high');
  assert.equal(formatModelEffortDisplay('antigravity-gemini','gemini-4-neon-high','n/a'),'antigravity-gemini/gemini-4-neon/high');

  // 4. Quota multiplier keys by exact provider ID
  cfg.routing.modelQuotaMultipliers['antigravity-gemini:gemini-4-neon-high']=1.75;
  assert.equal(quotaMultiplier(cfg,'antigravity-gemini','gemini-4-neon','high'),1.75);
  assert.equal(resolveProviderModelId('antigravity-gemini','gemini-4-neon','high'),'gemini-4-neon-high');

  // 5. Antigravity session args map family+effort -> --model gemini-4-neon-high (no --effort flag)
  const agyArgs=antigravitySessionArgs({
    provider:'antigravity-gemini',model:'gemini-4-neon',effort:'high',
    profile:'workspace',prompt:'Fix it',timeoutMs:60000,settingsFile:path.join(root,'s.json'),
  });
  const mIdx=agyArgs.args.indexOf('--model');
  assert.equal(agyArgs.args[mIdx+1],'gemini-4-neon-high');
  assert.equal(agyArgs.args.includes('--effort'),false);

  // 6. CEO decision with family + effort is accepted against grant
  const grant=createRunGrant(FIXTURE,'Fix duration.',[],{commands:['node --test'],rule:'explicit'},{
    antigravityGeminiCatalog:effectiveProviderCatalogEntries(cfg,migrated,'antigravity-gemini'),
    roleProviders:{ceo:'antigravity-gemini',worker:'antigravity-gemini',reviewer:'antigravity-gemini'},
    antigravityGeminiCeoModel:'gemini-4-neon',
  });
  const val=validateCeoDecision({
    kind:'plan',summary:'Plan with split family+effort',
    tasks:[{
      key:'fix-one',objective:'Fix duration.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gemini-4-neon',effort:'high'},
      review:{model:'gemini-4-neon',effort:'high',objective:null},
      verification:['verify'],limits:{maxRepairs:1,maxReviews:2},
      persistentWorker:true,commandNetwork:false,rationale:'Proven Gemini 4 Neon at high effort.',
    }],
    followUp:null,escalation:null,
  },grant,{tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:1});
  assert.equal(val.ok,true);
});
