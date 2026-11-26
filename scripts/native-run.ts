// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline/promises';
import {StringDecoder} from 'node:string_decoder';
import {pathToFileURL} from 'node:url';
import {ENV_LANG,PRODUCT_NAME} from '../src/brand.ts';
import {PROJECT,configFilePath,loadConfig} from '../src/config.ts';
import {getActiveLocale,initI18n,parseLangFromArgv,t} from '../src/i18n/index.ts';
import {runInit} from '../src/init.ts';
import {formatDoctorReport,runNativeDoctor} from '../src/native/doctor.ts';
import {SafeError,assertUnlinked,cliEnvironment,inside,jsonSafe} from '../src/security.ts';
import {NATIVE_QUOTA_PROVIDERS,captureQuota,createQuotaReader} from '../src/quota.ts';
import {modelProvider,supportedEfforts} from '../src/routing.ts';
import {isAntigravityProvider} from '../src/types.ts';
import type {NativeProvider,QuotaSnapshot} from '../src/types.ts';
import {isQualified,loadRegistry,observeExecutable} from '../src/providers/versions.ts';
import type {VersionedProvider} from '../src/providers/versions.ts';
import {resolveNativeToolchain} from '../src/providers/qualification.ts';
import {
  addUserModel,
  effectiveProviderCatalogEntries,
  formatModelFallbackTr,
  formatModelsListTr,
  listAutoEnabledModels,
  loadModelCatalog,
  probationModelSet,
  recordResolvedModel,
  resolveKnownGoodModel,
  setCatalogModelStatus,
  splitModelEffortForDisplay,
  validateForcedRoleSettings,
} from '../src/native/model-catalog.ts';
import type {RoleModelSelection} from '../src/native/model-catalog.ts';
import {autoQualifyInstalledPatchDetailed,formatUpdateStatusTr,inspectUpdateStatusLocal,runUpdateCheck} from '../src/native/updates.ts';
import {
  applyAssistedCliUpdate,
  repairBrokenCli,
  rollbackCommandFor,
  runSupervisedLiveSmokePromotion,
  syncCodexExecutableConfig,
  updateCommandFor,
  verifyInstalledCli,
} from '../src/native/cli-update.ts';
import {sameProcess,validIdentity} from '../src/native/process-watch.ts';
import type {ProcessIdentity} from '../src/native/process-watch.ts';
import {consumptionDelta,openNativeConsumption} from '../src/native/consumption.ts';
import {activeSimulatedQuota,applySimulatedQuota,formatLocalDateTime,formatPercent,formatProviderSwitchesSection,formatQuotaCommandOutput,formatSimulatedQuotaBanner,providerReserve,selectProviderForRole} from '../src/native/quota-policy.ts';
import type {ProviderSwitchRecord,UncheckedQuotaNotice,WaitingQuotaDetail} from '../src/native/quota-policy.ts';
import {formatSimulatedCeoBanner} from '../src/native/finisher.ts';
import type {FinisherReportSummary,SimulateCeoUnavailableMode} from '../src/native/finisher.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import type {CeoLoopRuntime,LoopResult} from '../src/native/grant-loop.ts';
import {NativeGrantState,recoverNativeGrant} from '../src/native/grant-runner.ts';
import type {GrantTaskState} from '../src/native/grant-runner.ts';
import {addQueueItem,atomicWriteJson,clearQueue,formatQueueList,listQueueItems,removeQueueItem,repairCompletedQueueItem} from '../src/native/overnight-queue.ts';
import {readOvernightReport,runOvernight} from '../src/native/overnight.ts';
import {installOvernightSchedule,repairOvernightSchedule,statusOvernightSchedule,uninstallOvernightSchedule} from '../src/native/overnight-scheduler.ts';
import {clearDependencyTemplates} from '../src/native/deps-template.ts';
import {grantedRuntimeEfforts,grantReserve} from '../src/native/grant.ts';
import type {CatalogEffort} from '../src/config.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import type {HostRunReportRecord} from '../src/native/host-run.ts';
import {bindLiveTicket,closeLiveTicket,issueNativeRunTicket} from '../src/native/live-ticket.ts';
import type {LiveRole} from '../src/native/live-ticket.ts';
import {DEFAULT_MANIFEST_LIMITS,hashFile,removeTree} from '../src/native/manifest.ts';
import type {WorkspaceManifest} from '../src/native/manifest.ts';
import {n5Grant} from '../src/native/n5-live-acceptance.ts';
import {nativeTaskRoot} from '../src/native/pipeline.ts';
import {failedPreflight,formatPreflightFailureTr,gatedInvoke,latestConformance,preflightQuotaRefusal,requirement} from '../src/native/preflight.ts';
import type {PreflightDecision} from '../src/native/preflight.ts';
import {runNativeProcess} from '../src/native/process.ts';
import type {ReviewedReport} from '../src/native/review-pipeline.ts';
import {RUN_EFFORT,RUN_MODEL,copyRunProjectWithStandIns,createRunGrant,effectiveRoleSelection,parseNativeRunArgs,resolveRunProject,
  selectDependencies,selectRunVerification} from '../src/native/run-project.ts';
import type {CopyStats,DependencyPlan,ProviderFallback,RoleProviderSelection,RunOptions,RunVerification} from '../src/native/run-project.ts';
import {installRunDependencies,prepareRunProject} from '../src/native/project-preparation.ts';
import type {ProjectPreparation} from '../src/native/project-preparation.ts';
import {PROGRESS_PREFIX,dependencyDiagnosticAttempts,encodeProgressEvent,formatDependencySummary,formatProgress,isProgressEvent,parseProgressLine,renderProgressOutput,sanitizeDryRunProgressEvent} from '../src/native/progress.ts';
import type {ProgressPayload} from '../src/native/progress.ts';
import type {ImageStandIn} from '../src/native/image-stand-in.ts';
import {agentExclusions,assertAgentVisible,excludedPathError,isAgentExcluded} from '../src/native/agent-exclude.ts';
import {isCompletedOutcome,verifiedRunPassed} from '../src/native/run-outcome.ts';
import {applyRun,deliveryCounts,RUN_ID,sha256} from '../src/native/apply.ts';
import type {ApplyFile} from '../src/native/apply.ts';
import type {ChangeKind} from '../src/native/changes.ts';
import {SCRATCH_DIRECTORIES} from '../src/native/sandbox-profile.ts';
import {applyPatchCall,patchEnvelope} from '../src/native/scripted-provider.ts';
import {runNativeSession} from '../src/native/session.ts';
import type {NativeSessionRequest} from '../src/native/session.ts';
import {resolveVerificationCommands,verifyWorkspace} from '../src/native/verification.ts';
import type {VerifyOptions} from '../src/native/verification.ts';
import {runUe5HostBuild} from '../src/native/ue5-host-build.ts';
import {formatUe5DiagnoseSummary,runUe5Diagnose} from '../src/native/ue5-diagnose.ts';
import {UE5_HOST_BUILD_NOTICE} from '../src/native/ue5-host-policy.ts';
import {copyTree,prepareWorkspace} from '../src/native/workspace.ts';
import {detectProjectProfile,resolveUe5Project,ue5ReadRoots} from '../src/native/ue5.ts';
import type {ProjectProfile,Ue5Project} from '../src/native/ue5.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const JOB_SCRIPT=path.join(PROJECT,'scripts','native-run-job.ps1');
const EXECUTABLE=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const nativeRuns=path.join(PROJECT,'runs','native');
const errorCode=(e:unknown)=>e instanceof Error
  ?(typeof (e as NodeJS.ErrnoException).code==='string'?(e as NodeJS.ErrnoException).code!:e.name)
  :'UNKNOWN_ERROR';
const errorMessage=(e:unknown)=>e instanceof Error?e.message:String(e);
const writeJson=(file:string,value:unknown)=>fs.writeFileSync(file,jsonSafe(value)+'\n',{flag:'wx'});
const readJson=<T,>(file:string):T=>JSON.parse(fs.readFileSync(file,'utf8')) as T;

const decision=(kind:string,tasks:unknown[]=[])=>({message:JSON.stringify({kind,summary:kind,tasks,followUp:null,escalation:null})});
const fix=patchEnvelope('*** Update File: src/duration.mjs\n@@\n-    seconds: totalSeconds % 100,\n+    seconds: totalSeconds % 60,');
const task={key:'fix-duration',objective:'Fix the seconds computation in src/duration.mjs so node --test passes. Do not change tests.',
  dependsOn:[],scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
  worker:{model:RUN_MODEL,effort:RUN_EFFORT},review:{model:RUN_MODEL,effort:RUN_EFFORT,objective:null},
  verification:['unit-tests'],limits:{maxRepairs:1,maxReviews:2},persistentWorker:true,commandNetwork:false,rationale:'One small, test-covered fix.'};
const scriptedCeo={kind:'scripted' as const,scripts:[
  [decision('plan',[task])],
  [decision('complete')],
]};
const scriptedTask={kind:'scripted' as const,worker:[[{exec:applyPatchCall(fix)}]],
  reviewer:[[{message:JSON.stringify({verdict:'approve',summary:'Correct and minimal.',findings:[]})}]]};
const scriptedRunCeo={kind:'scripted' as const,scripts:[[{message:JSON.stringify({
  kind:'escalate',summary:'Scripted run wiring check completed.',tasks:[],followUp:null,
  escalation:{needs:['capability'],question:'Run in live mode to plan work for this objective.'},
})}]]};

type Verification=NonNullable<ReviewedReport['rounds'][number]['verification']>;
type ChangedFile=Pick<Verification['accepted'][number],'path'|'kind'>;
type DeliveredFile=ChangedFile&{delivery:string;afterSha256:string|null};
interface RunSessionRecord {
  role:LiveRole;provider:NativeProvider|'scripted';model:string;resolvedModel?:string|null;effort:string;
  toolUses?:Record<string,number>;
  hostRun?:{calls:number;totalDurationMs:number;truncatedCalls:number};
}
interface ModelFallbackRecord {
  role:'ceo'|'worker'|'reviewer';
  provider:NativeProvider;
  failedModel:string;
  fallbackModel:string;
  reason:string;
}
interface ProviderQuotaPair {before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number;}
interface RunWorkflow {
  ue5BuildMode?:'sandbox'|'host-build';
  ue5HostBuild?:boolean;
  grantId:string|null;
  resumedGrant?:boolean;
  skippedCompletedSessions?:number;
  outcome:'completed'|'completed_without_ceo_review'|'completed_by_finisher'|'escalated'|'waiting_quota'|'failed';
  code:string|null;
  failures:string[];
  preflight:PreflightDecision|null;
  preflightDecisions:PreflightDecision[];
  quotaMode:'real'|'simulated';
  simulatedQuota:Record<string,number>|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  simulateCeoUnavailable?:SimulateCeoUnavailableMode|null;
  finisher:FinisherReportSummary|null;
  quotaNotice:string|null;
  resumeAfter:string|null;
  waitingQuota:WaitingQuotaDetail|null;
  quotaRefusals:string[];
  providerFallbacks:ProviderFallback[];
  providerSwitches:ProviderSwitchRecord[];
  modelFallbacks:ModelFallbackRecord[];
  autoEnabledModels:string[];
  uncheckedQuotaNotices:UncheckedQuotaNotice[];
  sessions:RunSessionRecord[];
  claudeToolUses:Record<string,number>;
  antigravityToolUses:Record<string,number>;
  hostRun:{calls:number;totalDurationMs:number;truncatedCalls:number;records:HostRunReportRecord[]};
  readOnlyChecks:{role:'ceo'|'reviewer';provider:NativeProvider|'scripted';workspaceUnchanged:boolean}[];
  hostVerification:{passed:boolean;commands:Verification['commands']};
  reviewerVerdict:NonNullable<ReviewedReport['rounds'][number]['review']>['verdict'];
  diffPath:string|null;
  deliverySha256:string|null;
  dependency:ProjectPreparation['dependency']|null;
  baseline:ProjectPreparation['baseline'];
  protectedFilesTouched:string[];
  tasks:{key:string;objective:string;outcome:GrantTaskState;
    worker:{provider:NativeProvider|'scripted';model:string;effort:string};reviewer:{provider:NativeProvider|'scripted';model:string;effort:string}|null;reason:string;followUpOf:string|null;
    hostVerification:RunWorkflow['hostVerification'];
    reviewerVerdict:RunWorkflow['reviewerVerdict'];verificationRounds?:Verification[]}[];
  filesChanged:ChangedFile[];
  quota:{before:QuotaSnapshot|null;after:QuotaSnapshot|null};
  quotas:{codex:ProviderQuotaPair;claude:ProviderQuotaPair;'antigravity-claude':ProviderQuotaPair;'antigravity-gemini':ProviderQuotaPair};
}
interface JobResult {exitCode:number;leftoverOwnProcesses:number;remainingAfterCleanup:number;}
const emptyWorkflow=():RunWorkflow=>({grantId:null,skippedCompletedSessions:0,outcome:'failed',code:null,failures:[],preflight:null,preflightDecisions:[],quotaMode:'real',simulatedQuota:null,simulateFrom:null,simulateUntil:null,simulateCeoUnavailable:null,finisher:null,quotaNotice:null,
  resumeAfter:null,waitingQuota:null,quotaRefusals:[],providerFallbacks:[],providerSwitches:[],modelFallbacks:[],autoEnabledModels:[],uncheckedQuotaNotices:[],sessions:[],
  claudeToolUses:{},antigravityToolUses:{},hostRun:{calls:0,totalDurationMs:0,truncatedCalls:0,records:[]},readOnlyChecks:[],
  hostVerification:{passed:false,commands:[]},
  reviewerVerdict:null,diffPath:null,deliverySha256:null,dependency:null,baseline:null,protectedFilesTouched:[],
  tasks:[],filesChanged:[],quota:{before:null,after:null},
  quotas:{codex:{before:null,after:null},claude:{before:null,after:null},'antigravity-claude':{before:null,after:null},'antigravity-gemini':{before:null,after:null}}});
interface RunProjectReport {goal:string;projectPath:string;profile:ProjectProfile;copy:CopyStats;standIns?:ImageStandIn[];verification:RunVerification;secretWarning:string|null;providers?:RoleProviderSelection;roleModels?:RoleModelSelection;simulatedQuota?:Record<string,number>|null;simulateCeoUnavailable?:SimulateCeoUnavailableMode|null;}
type ProjectRequest=Pick<RunOptions,'goal'|'protect'|'fixBaseline'|'baselineOnly'|'roleModels'|'simulateQuota'|'simulateFrom'|'simulateUntil'|'simulateCeoUnavailable'|'codexSmokePromotion'|'ue5HostBuild'>&{agentExclude?:string[];standIns?:ImageStandIn[];originalProject?:string;initial:WorkspaceManifest;verification:RunVerification;install:DependencyPlan|null;roleProviders?:RoleProviderSelection};
interface RuntimeOverride {
  reservesOverride?:Record<string,number>;
  simulateQuota?:Record<string,number>|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  resumeReference?:string;
}
type Toolchain=NonNullable<Awaited<ReturnType<typeof resolveNativeToolchain>>>;

/** Build one patch from the Host-verified deliveries and the unchanged input snapshot. */
async function deliveryPatch(run:string,source:string,accepted:DeliveredFile[],
  git:string,signal:AbortSignal,initial?:WorkspaceManifest) {
  const staging=path.join(run,'diff-input');
  fs.mkdirSync(path.join(staging,'a'),{recursive:true});fs.mkdirSync(path.join(staging,'b'));
  try{
    for(const change of accepted){
      const copy=(from:string,side:string)=>{
        const target=path.join(staging,side,change.path);
        fs.mkdirSync(path.dirname(target),{recursive:true});
        fs.copyFileSync(path.join(from,change.path),target,fs.constants.COPYFILE_EXCL);
      };
      if(change.kind!=='create')copy(source,'a');
      if(change.kind!=='delete')copy(change.delivery,'b');
    }
    const file=path.join(run,'delivery.patch');
    const diff=(args:string[],keepStdout=false)=>runNativeProcess({executable:git,
      args:['--no-pager','-c','color.ui=false','-c','core.autocrlf=false','diff','--no-index','--no-renames',
        '--no-ext-diff','--no-textconv',...args,'--','a','b'],cwd:staging,keepStdout,
      env:{...cliEnvironment(staging),GIT_CONFIG_GLOBAL:'NUL',GIT_CONFIG_NOSYSTEM:'1'},signal,timeoutMs:30000});
    const result=await diff(['--binary','--no-prefix','--output='+file]);
    if(!result.closed||result.failure||result.exitCode!==1||!fs.statSync(file,{throwIfNoEntry:false})?.size){
      if(fs.existsSync(file))fs.unlinkSync(file);
      throw new SafeError('NATIVE_DEMO_DIFF_FAILED',t("errors.NATIVE_DEMO_DIFF_FAILED"));
    }
    let deliverySha256:string|null=null;
    if(initial){
      const stats=await diff(['--numstat','-z'],true);
      if(!stats.closed||stats.failure||stats.exitCode!==1)throw new SafeError('NATIVE_RUN_DIFF_FAILED',t("errors.NATIVE_RUN_DIFF_FAILED"));
      const counts=deliveryCounts(stats.stdout),before=new Map(initial.files.map(file=>[file.path,file.sha256]));
      const hashes=(side:string,name:string)=>hashFile(path.join(staging,side,name)).sha256;
      const files:ApplyFile[]=accepted.map(change=>{
        const {path:name,kind,afterSha256}=change,beforeSha256=before.get(name)??null,count=counts.get(name);
        if(!count||(kind==='create'?beforeSha256!==null:hashes('a',name)!==beforeSha256)||
          (kind==='delete'?afterSha256!==null:hashes('b',name)!==afterSha256))
          throw new SafeError('NATIVE_RUN_DELIVERY_CHANGED',t("errors.NATIVE_RUN_DELIVERY_CHANGED"));
        if(!['create','modify','delete'].includes(kind))throw new SafeError('NATIVE_RUN_DELIVERY_CHANGED',t("errors.NATIVE_RUN_DELIVERY_CHANGED.2"));
        return {path:name,kind:kind as ChangeKind,beforeSha256,afterSha256,...count};
      });
      const delivery=path.join(run,'delivery');
      if(fs.existsSync(delivery))removeTree(delivery);
      fs.mkdirSync(delivery);fs.renameSync(path.join(staging,'b'),path.join(delivery,'files'));
      const record=JSON.stringify(files)+'\n';fs.writeFileSync(path.join(delivery,'apply.json'),record,{flag:'wx'});
      deliverySha256=sha256(record);
    }
    return {diffPath:path.relative(PROJECT,file).replaceAll('\\','/'),deliverySha256};
  }finally{removeTree(staging);}
}

async function verifyCombined(run:string,grant:NativeGrant,accepted:DeliveredFile[],tools:Toolchain,executable:string,signal:AbortSignal,realProject:boolean,ue5?:Ue5Project,ue5Host?:VerifyOptions['ue5Host'],privacy?:VerifyOptions['privacy']){
  const ws=await prepareWorkspace({source:grant.repository.source,runRoot:path.join(run,'combined'),git:realProject?null:tools.git,signal,realProject,
    profile:ue5?'ue5':undefined});
  try{
    for(const change of accepted){
      const target=path.join(ws.workspace,change.path);
      if(change.kind==='delete'){fs.unlinkSync(target);continue;}
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.copyFileSync(path.join(change.delivery,change.path),target);
    }
    const pathDirectories=[path.dirname(tools.node),path.dirname(tools.git)],scope={...grant.scope,
      maxFiles:grant.scope.maxFiles*grant.limits.maxTasks,maxTotalBytes:grant.scope.maxTotalBytes*grant.limits.maxTasks};
    return await verifyWorkspace({workspace:ws.workspace,baseline:ws.baseline,executable,pathDirectories,signal,realProject,
      sandbox:{workspace:ws.workspace,scratch:ws.scratch,readRoots:[path.dirname(tools.node),tools.gitRoot,...ue5ReadRoots(ue5)],ue5:!!ue5},
      spec:{scope,commands:resolveVerificationCommands(grant.commands,tools)},ue5Host,privacy});
  }finally{ws.dispose();}
}

async function workflow(run:string,live:boolean,signal:AbortSignal):Promise<RunWorkflow> {
  const report=emptyWorkflow(),scratch=path.join(run,'host'),started=Date.now();
  const emitProgress=(phase:ProgressPayload)=>{
    const elapsed=Date.now()-started;
    if(isProgressEvent(phase)){
      const safePhase=live?phase:sanitizeDryRunProgressEvent(phase);
      process.stderr.write(encodeProgressEvent(elapsed,safePhase)+'\n');
    }else{
      process.stderr.write(PROGRESS_PREFIX+formatProgress(elapsed,phase)+'\n');
    }
  };
  let state:NativeGrantState|undefined,readQuota:((cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>)|undefined;
  let quotaManager:ReturnType<typeof createQuotaReader>|null=null;
  try{
    fs.mkdirSync(scratch,{recursive:true});
    const config=loadConfig(PROJECT);
    await syncCodexExecutableConfig(PROJECT,config,{scratch,signal}).catch(()=>null);
    const executable=config.executables.codex,claudeExecutable=config.executables.claude,antigravityExecutable=config.executables.antigravity;
    const modelCatalog=loadModelCatalog(PROJECT,config);
    report.autoEnabledModels=listAutoEnabledModels(modelCatalog).map(m=>`${m.provider}/${m.model}`);
    const codexEnabledCatalog=effectiveProviderCatalogEntries(config,modelCatalog,'codex');
    const claudeEnabledCatalog=effectiveProviderCatalogEntries(config,modelCatalog,'claude');
    const agyClaudeEnabledCatalog=effectiveProviderCatalogEntries(config,modelCatalog,'antigravity-claude');
    const agyGeminiEnabledCatalog=effectiveProviderCatalogEntries(config,modelCatalog,'antigravity-gemini');
    const overrideFile=path.join(run,'runtime-override.json');
    const runtimeOverride:RuntimeOverride|null=fs.existsSync(overrideFile)?readJson<RuntimeOverride>(overrideFile):null;
    if(runtimeOverride?.reservesOverride){
      config.quotaPolicy.reserves={...config.quotaPolicy.reserves,...runtimeOverride.reservesOverride};
    }
    const request=path.join(run,'request.json'),demo=!fs.existsSync(request),mode=demo?'demo':'run';
    const source=path.join(run,demo?'fixture':'project');
    const journal=live?openNativeConsumption(path.dirname(run)):null;
    quotaManager=live?createQuotaReader(config,{defaultProviders:NATIVE_QUOTA_PROVIDERS}):null;
    const latestQuota:Partial<Record<NativeProvider,QuotaSnapshot>>={};
    const recordLatest=(snapshots:QuotaSnapshot[])=>{
      for(const provider of NATIVE_QUOTA_PROVIDERS){
        const hit=snapshots.find(q=>q.provider===provider);
        if(hit)latestQuota[provider]=hit;
      }
      return snapshots;
    };
    const quotaReader:NonNullable<typeof readQuota>=live?async(cwd,sg)=>{
      return recordLatest(await quotaManager!.read(cwd,sg));
    }:async()=>{
      const at=new Date().toISOString();
      return NATIVE_QUOTA_PROVIDERS.map(provider=>({provider,capturedAt:at,updatedAt:at,status:'ok' as const,source:'synthetic',
        windows:[
          {id:'session',usedPercent:0,resetsAt:null,windowMinutes:300,informational:false},
          {id:'weekly',usedPercent:0,resetsAt:null,windowMinutes:10080,informational:false},
        ]}));
    };
    readQuota=quotaReader;
    let grant:NativeGrant,projectRequest:ProjectRequest|null=null;
    const modelSubstitutions=new Map<string,{model:string;effort:CatalogEffort}>();
    let privacy:VerifyOptions['privacy'];
    let roleProviders:RoleProviderSelection={ceo:'codex',worker:'codex',reviewer:'codex'};
    let scheduledSimQuota:Record<string,number>|null=null;
    let simulateQuota:Record<string,number>|null=null;
    let simulateFrom:string|null=null;
    let simulateUntil:string|null=null;
    let simulateCeoUnavailable:SimulateCeoUnavailableMode|null=null;
    let initialQuota:QuotaSnapshot[]|null=null;
    let initialCeoProvider:NativeProvider='codex';
    let initialCeoModel:string=config.models.codex;
    let initialCeoEffort:string=config.ceoEffort;
    const ledgerDir=path.join(run,'ledger');
    const ledgerExists=fs.existsSync(path.join(ledgerDir,'.state','orchestrator.sqlite'));
    let existingGrantId:string|null=null;
    if(demo){
      fs.mkdirSync(source);
      assertUnlinked(FIXTURE);
      copyTree(FIXTURE,source,()=>false,DEFAULT_MANIFEST_LIMITS);
      grant=n5Grant(source);
    }else{
      assertUnlinked(request);
      projectRequest=readJson<ProjectRequest>(request);
      if(projectRequest.agentExclude?.length){
        privacy={patterns:projectRequest.agentExclude,standIns:projectRequest.standIns,privateInputs:path.join(run,'private-inputs')};
        assertAgentVisible(source,privacy.patterns,privacy.standIns);
      }
      const {goal,protect,verification}=projectRequest;
      roleProviders=projectRequest.roleProviders??effectiveRoleSelection();
      simulateCeoUnavailable=projectRequest.simulateCeoUnavailable??null;
      if(simulateCeoUnavailable)report.simulateCeoUnavailable=simulateCeoUnavailable;
      scheduledSimQuota=runtimeOverride&&Object.hasOwn(runtimeOverride,'simulateQuota')
        ?(runtimeOverride.simulateQuota??null)
        :(projectRequest.simulateQuota??null);
      simulateFrom=runtimeOverride&&Object.hasOwn(runtimeOverride,'simulateFrom')
        ?(runtimeOverride.simulateFrom??null)
        :(projectRequest.simulateFrom??null);
      simulateUntil=runtimeOverride&&Object.hasOwn(runtimeOverride,'simulateUntil')
        ?(runtimeOverride.simulateUntil??null)
        :(projectRequest.simulateUntil??null);
      simulateQuota=activeSimulatedQuota(scheduledSimQuota,simulateUntil,Date.now(),simulateFrom);
      if(scheduledSimQuota&&(!simulateUntil||Date.now()<Date.parse(simulateUntil))){
        report.quotaMode='simulated';
        report.simulatedQuota=scheduledSimQuota;
        report.simulateFrom=simulateFrom;
        report.simulateUntil=simulateUntil;
        report.quotaNotice=formatSimulatedQuotaBanner(scheduledSimQuota,undefined,simulateUntil,simulateFrom);
        for(const provider of NATIVE_QUOTA_PROVIDERS){
          if(Object.hasOwn(scheduledSimQuota,provider))report.quotas[provider].simulatedUsedPercent=scheduledSimQuota[provider];
        }
      }
      if(ledgerExists){
        state=new NativeGrantState(ledgerDir);
        if(!state.store.verifyAudit().valid)throw new SafeError('GRANT_RESUME_INVALID',t("errors.GRANT_RESUME_INVALID"));
        const ids=state.grantIds();
        if(ids.length!==1)throw new SafeError('GRANT_RESUME_INVALID',t("errors.GRANT_RESUME_INVALID.2"));
        existingGrantId=ids[0];
        grant=state.grant(existingGrantId).grant;
        report.grantId=existingGrantId;
        report.resumedGrant=true;
        const rows=state.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.model_fallback' ORDER BY seq").all() as {detail_json:string}[];
        for(const row of rows){
          const fallback=JSON.parse(row.detail_json) as ModelFallbackRecord;
          if(projectRequest.roleModels?.[fallback.role]?.model!==fallback.failedModel)continue;
          const effort=grantedRuntimeEfforts(grant,fallback.role,fallback.fallbackModel)[0];
          if(effort)modelSubstitutions.set(`${fallback.role}/${fallback.provider}/${fallback.failedModel}`,{model:fallback.fallbackModel,effort});
        }
      }else{
        const reserveValues=Object.values(config.quotaPolicy.reserves);
        const grantMinReserve=reserveValues.length?Math.min(...reserveValues):15;
        grant=createRunGrant(source,goal,protect,verification,{
          catalog:codexEnabledCatalog,
          claudeCatalog:claudeEnabledCatalog,
          antigravityClaudeCatalog:agyClaudeEnabledCatalog,
          antigravityGeminiCatalog:agyGeminiEnabledCatalog,
          ceoModel:resolveKnownGoodModel(config,modelCatalog,'codex').model,
          claudeCeoModel:resolveKnownGoodModel(config,modelCatalog,'claude').model,
          antigravityClaudeCeoModel:resolveKnownGoodModel(config,modelCatalog,'antigravity-claude').model,
          antigravityGeminiCeoModel:resolveKnownGoodModel(config,modelCatalog,'antigravity-gemini').model,
          ceoEffort:config.ceoEffort,
          roleProviders,
          roleModels:projectRequest.roleModels,
          probationModels:probationModelSet(modelCatalog,config),
          knownGoodModels:Object.fromEntries(NATIVE_QUOTA_PROVIDERS.map(p=>[p,resolveKnownGoodModel(config,modelCatalog,p)])),
          quotaMinRemainingPercent:grantMinReserve,
        });
      }
      if(live&&!projectRequest.baselineOnly){
        initialQuota=await quotaReader(scratch,signal);
        for(const provider of NATIVE_QUOTA_PROVIDERS){
          report.quotas[provider].before=initialQuota.find(q=>q.provider===provider)??null;
        }
        report.quota.before=report.quotas.codex.before;
        const codexObs=await observeExecutable(executable,scratch,{signal});
        const claudeObs=await observeExecutable(claudeExecutable,scratch,{signal});
        const agyObs=antigravityExecutable?await observeExecutable(antigravityExecutable,scratch,{signal}):{executable:'',version:null,sha256:null};
        const requalifyOutcomes:Partial<Record<VersionedProvider,Awaited<ReturnType<typeof autoQualifyInstalledPatchDetailed>>>>={};
        for(const [provider,observed] of [['claude',claudeObs],['antigravity',agyObs]] as const){
          const outcome=await autoQualifyInstalledPatchDetailed(PROJECT,config,provider,observed,{signal,onProgress:emitProgress});
          requalifyOutcomes[provider]=outcome;
          if(outcome.message)emitProgress(outcome.message);
        }
        const registry=loadRegistry(PROJECT);
        const qualificationReasons:Record<string,string|undefined>={};
        const qualificationCodes:Record<string,'PREFLIGHT_PROVIDER_UNQUALIFIED'|'PROVIDER_REQUALIFY_FAILED'|'NEEDS_USER_REQUALIFY'|undefined>={};
        for(const provider of NATIVE_QUOTA_PROVIDERS){
          const cliProvider=isAntigravityProvider(provider)?'antigravity':provider;
          const observed=cliProvider==='antigravity'?agyObs:cliProvider==='claude'?claudeObs:codexObs;
          const reqOutcome=requalifyOutcomes[cliProvider];
          if(reqOutcome&&(reqOutcome.status==='failed'||reqOutcome.status==='needs-user-requalify')){
            qualificationReasons[provider]=reqOutcome.message??t("cliRun.1", { p0: provider, p1: observed.version });
            qualificationCodes[provider]=reqOutcome.code??'PROVIDER_REQUALIFY_FAILED';
            continue;
          }
          const reject=registry.providers[cliProvider]?.rejected.find(q=>q.version===observed.version&&q.sha256===observed.sha256);
          if(reject){
            qualificationReasons[provider]=t("updates.5", { p0: provider, p1: observed.version, p2: reject.reason });
            qualificationCodes[provider]='PROVIDER_REQUALIFY_FAILED';
          }else if(cliProvider==='codex'&&observed.version&&observed.sha256&&!isQualified(registry,'codex','native-exec',observed.version,observed.sha256,projectRequest.codexSmokePromotion?'offline':'live')){
            qualificationReasons[provider]=t("cliRun.2", { p0: observed.version });
            qualificationCodes[provider]='NEEDS_USER_REQUALIFY';
          }
        }
        const observedCli={codex:codexObs,claude:claudeObs,'antigravity-claude':agyObs,'antigravity-gemini':agyObs};
        const codexReqLevel=projectRequest.codexSmokePromotion?'offline':'live';
        const codexQual=!!codexObs.version&&!!codexObs.sha256&&isQualified(registry,'codex','native-exec',codexObs.version,codexObs.sha256,codexReqLevel);
        const claudeReadonlyQual=!!claudeObs.version&&!!claudeObs.sha256&&isQualified(registry,'claude','native-readonly',claudeObs.version,claudeObs.sha256,'offline');
        const claudeWorkerQual=!!claudeObs.version&&!!claudeObs.sha256&&isQualified(registry,'claude','native-worker-hosttool',claudeObs.version,claudeObs.sha256,'offline');
        const agyReadonlyQual=!!agyObs.version&&!!agyObs.sha256&&isQualified(registry,'antigravity','native-readonly',agyObs.version,agyObs.sha256,'offline');
        const agyWorkerQual=!!agyObs.version&&!!agyObs.sha256&&isQualified(registry,'antigravity','native-worker-hosttool',agyObs.version,agyObs.sha256,'offline');
        const now=Date.now();
        const forcedCeo=projectRequest.roleModels?.ceo;
        const requestedCeoProvider:NativeProvider=roleProviders.ceo==='auto'
          ?(forcedCeo?.model&&forcedCeo.model!=='auto'?(modelProvider(forcedCeo.model)??'codex'):'codex')
          :roleProviders.ceo;
        const originalCeoModel=forcedCeo?.model&&forcedCeo.model!=='auto'?forcedCeo.model:config.models[requestedCeoProvider];
        const substitution=modelSubstitutions.get(`ceo/${requestedCeoProvider}/${originalCeoModel}`);
        const requestedCeoModel=substitution?.model??originalCeoModel;
        const requestedCeoEffort=substitution?.effort??(forcedCeo?.effort&&forcedCeo.effort!=='auto'
          ?forcedCeo.effort
          :(supportedEfforts(requestedCeoProvider,requestedCeoModel).length?config.ceoEffort:'n/a'));
        const ceoPrecheck=selectProviderForRole('ceo',roleProviders.ceo,initialQuota,config,{
          now,stage:'ceo-preflight',requestedModel:requestedCeoModel,
          requestedEffort:requestedCeoEffort,
          samples:journal?.samples(),realSnapshots:initialQuota,simulatedQuota:simulateQuota,simulateFrom,simulateUntil,
          qualificationReasons,qualificationCodes,qualified:{codex:codexQual,claude:claudeWorkerQual,'antigravity-claude':agyWorkerQual,'antigravity-gemini':agyWorkerQual},grant,
        });
        const recordRolePreflight=(role:string,selection:ReturnType<typeof selectProviderForRole>)=>{
          const detail={role,evaluations:selection.evaluations.map(ev=>{
            const observed=observedCli[ev.provider as NativeProvider];
            return {...ev,version:observed?.version??null,sha256:observed?.sha256??null};
          })};
          const id=`${role}-preflight`;
          const decision:PreflightDecision=selection.ok?{
            requirement:id,profile:'production',at:new Date(now).toISOString(),passed:true,
            checks:[{id,passed:true,code:null,detail}],exceptionsApplied:[],authorizationReference:null,failures:[],
          }:failedPreflight(id,selection.code,{...detail,message:selection.message});
          report.preflightDecisions.push(decision);
          report.preflight=decision;
        };
        const stopEarly=(blocked:Extract<ReturnType<typeof selectProviderForRole>,{ok:false}>)=>{
          const isWait=blocked.code==='WAITING_QUOTA';
          if(isWait){
            state??=new NativeGrantState(ledgerDir);
            const gid=existingGrantId??state.submit(grant,{actor:'user',reference:'native-'+mode+'-cli'});
            const retryAt=blocked.resumeAfter?Date.parse(blocked.resumeAfter):now+config.overnight.poll_interval_ms;
            state.setState(gid,'waiting_quota','WAITING_QUOTA',retryAt);
            report.grantId=gid;
          }
          report.outcome=isWait?'waiting_quota':'failed';
          report.code=isWait?'WAITING_QUOTA':blocked.code;
          report.failures.push(blocked.code);
          report.quotaRefusals.push(blocked.message);
          report.resumeAfter=blocked.resumeAfter;
          report.waitingQuota=blocked.waitingQuota;
          return report;
        };
        recordRolePreflight('ceo',ceoPrecheck);
        if(!ceoPrecheck.ok)return stopEarly(ceoPrecheck);
        initialCeoProvider=ceoPrecheck.provider as NativeProvider;
        initialCeoModel=ceoPrecheck.model;
        initialCeoEffort=ceoPrecheck.effort;
        // Also fail fast before spending any CEO session if a forced Worker or Reviewer role is already ineligible.
        if(roleProviders.worker!=='auto'){
          const workerPrecheck=selectProviderForRole('worker',roleProviders.worker,initialQuota,config,{
            now,stage:'worker-preflight',samples:journal?.samples(),realSnapshots:initialQuota,simulatedQuota:simulateQuota,simulateFrom,simulateUntil,
            qualificationReasons,qualificationCodes,qualified:{codex:codexQual,claude:claudeWorkerQual,'antigravity-claude':agyWorkerQual,'antigravity-gemini':agyWorkerQual},grant,
          });
          recordRolePreflight('worker',workerPrecheck);
          if(!workerPrecheck.ok)return stopEarly(workerPrecheck);
        }
        if(roleProviders.reviewer!=='auto'){
          const revPrecheck=selectProviderForRole('reviewer',roleProviders.reviewer,initialQuota,config,{
            now,stage:'reviewer-preflight',samples:journal?.samples(),realSnapshots:initialQuota,simulatedQuota:simulateQuota,simulateFrom,simulateUntil,
            qualificationReasons,qualificationCodes,qualified:{codex:codexQual,claude:claudeReadonlyQual,'antigravity-claude':agyReadonlyQual,'antigravity-gemini':agyReadonlyQual},grant,
          });
          recordRolePreflight('reviewer',revPrecheck);
          if(!revPrecheck.ok)return stopEarly(revPrecheck);
        }
      }
    }
    const tools=await resolveNativeToolchain(PROJECT,scratch);
    if(!tools)throw new SafeError('PREFLIGHT_TOOLCHAIN_UNAVAILABLE',t('preflight.21',{p0:'toolchain'}));
    const ue5=projectRequest?.verification.rule==='ue5'?projectRequest.verification.ue5:undefined;
    if(privacy){
      const privateRoots=[privacy.privateInputs,projectRequest!.originalProject!];
      const reads=[path.dirname(tools.node),tools.gitRoot,...ue5ReadRoots(ue5)];
      if(reads.some(read=>privateRoots.some(root=>inside(read,root)||inside(root,read))))throw excludedPathError();
    }
    const ue5HostBuild=!!ue5&&projectRequest?.ue5HostBuild===true;
    if(ue5){
      report.ue5BuildMode='sandbox';
      report.ue5HostBuild=ue5HostBuild;
    }
    const ue5Host=ue5&&projectRequest&&ue5HostBuild?{
      project:ue5,baseline:projectRequest.initial,node:tools.node,run:runUe5HostBuild,
      onStart:()=>{
        report.ue5BuildMode='host-build';
        emitProgress(t("cliRun.3"));
      },
    }:undefined;
    const hostAttempt=(phase:string)=>ue5Host?{...ue5Host,onStart:()=>{
      state??=new NativeGrantState(ledgerDir);
      state.store.audit(null,'native.ue5_build',{mode:'host-build',phase});
      ue5Host.onStart();
    }}:undefined;
    if(projectRequest){
      const prepFile=path.join(run,'preparation.json');
      if(fs.existsSync(prepFile)){
        const savedPrep=readJson<{dependency:ProjectPreparation['dependency']|null;baseline:ProjectPreparation['baseline']}>(prepFile);
        report.dependency=savedPrep.dependency;
        report.baseline=savedPrep.baseline;
        if(savedPrep.baseline?.commands.some(command=>command.mode==='host-build'))report.ue5BuildMode='host-build';
      }else{
        const {initial,install,fixBaseline}=projectRequest,baselineScratch=path.join(scratch,'baseline');
        if(fs.existsSync(baselineScratch))removeTree(baselineScratch);
        for(const directory of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(baselineScratch,directory),{recursive:true});
        const preparation=await prepareRunProject(source,initial,install,fixBaseline===true,{
          ...(install?{install:()=>installRunDependencies(install,source,path.join(scratch,'install'),executable,tools,signal,{projectPath:projectRequest?.originalProject})}:{}),
          verify:baseline=>verifyWorkspace({workspace:source,baseline,executable,signal,realProject:true,baselineOnly:true,
            pathDirectories:[path.dirname(tools.node),path.dirname(tools.git)],
            sandbox:{workspace:source,scratch:baselineScratch,readRoots:[path.dirname(tools.node),tools.gitRoot,...ue5ReadRoots(ue5)],ue5:!!ue5},
            spec:{scope:grant.scope,commands:resolveVerificationCommands(grant.commands,tools)},ue5Host:hostAttempt('baseline'),privacy}),
          onProgress:emitProgress,
        });
        report.dependency=preparation.dependency;report.baseline=preparation.baseline;
        report.protectedFilesTouched.push(...preparation.baseline?.protectedFilesTouched??[]);
        if(preparation.blocked){
          report.failures.push(...preparation.baseline?.reasons??[]);
          report.code=report.failures.includes('HOST_BUILD_TIMEOUT')?'HOST_BUILD_TIMEOUT':preparation.blocked;
          return report;
        }
        atomicWriteJson(prepFile,{dependency:preparation.dependency,baseline:preparation.baseline});
        if(projectRequest.baselineOnly){
          if(!preparation.baseline?.passed){report.code='PROJECT_BASELINE_FAILED';return report;}
          report.outcome='completed';report.code='PROJECT_BASELINE_PASSED';
          return report;
        }
        if(preparation.baseline&&!preparation.baseline.passed){
          emitProgress(t("cliRun.4"));
        }
      }
    }
    const workspace=()=>latestConformance(path.join(PROJECT,'qualification-reports','workspace-sandbox'),'native-workspace');
    const ceo=()=>latestConformance(path.join(PROJECT,'qualification-reports','ceo-sandbox'),'native-ceo');
    // A fixed command-line grant has a local audit reference. The user supplies no hash or reference.
    state??=new NativeGrantState(ledgerDir);
    const ledger=state;
    const grantId=existingGrantId??ledger.submit(grant,{actor:'user',reference:'native-'+mode+'-cli'});
    report.grantId=grantId;
    if(existingGrantId){
      recoverNativeGrant(ledger,grantId);
      const curState=ledger.state(grantId);
      if(['waiting_quota','waiting_ceo','blocked'].includes(curState.state)){
        const ref=runtimeOverride?.resumeReference??('native-resume-'+Date.now());
        ledger.resume(grantId,{actor:'user',reference:ref,note:'Automatic resume after quota wait or recovery.'});
      }
      report.skippedCompletedSessions=ledger.completedSessionsCount(grantId);
      emitProgress(t("cliRun.5", { p0: report.skippedCompletedSessions }));
    }
    const grantSha256=ledger.grant(grantId).hash;
    const invoke=async(request:NativeSessionRequest)=>{
      const role:LiveRole=request.profile==='ceo'?'ceo':request.profile==='review'?'reviewer':'worker';
      const provider:NativeProvider=request.provider??modelProvider(request.model)??'codex';
      const session:RunSessionRecord=live
        ?{role,provider,model:request.model,effort:request.effort}
        :{role,provider:'scripted',model:'demo',effort:'n/a'};
      report.sessions.push(session);
      const before=latestQuota[provider];
      try{
        const res=await runNativeSession(request);
        if(res.resolvedModel&&live){
          session.resolvedModel=res.resolvedModel;
          try{recordResolvedModel(PROJECT,config,provider,request.model,res.resolvedModel);}catch{/* best-effort */}
        }
        if(res.toolUseCounts&&Object.keys(res.toolUseCounts).length){
          session.toolUses=res.toolUseCounts;
          const bucket=isAntigravityProvider(provider)?report.antigravityToolUses:report.claudeToolUses;
          for(const [tool,count] of Object.entries(res.toolUseCounts)){
            bucket[tool]=(bucket[tool]??0)+count;
          }
        }
        if(res.hostRun){
          session.hostRun={calls:res.hostRun.calls,totalDurationMs:res.hostRun.totalDurationMs,truncatedCalls:res.hostRun.truncatedCalls};
          report.hostRun.calls+=res.hostRun.calls;
          report.hostRun.totalDurationMs+=res.hostRun.totalDurationMs;
          report.hostRun.truncatedCalls+=res.hostRun.truncatedCalls;
          const hostRole:'ceo'|'worker'=role==='ceo'?'ceo':'worker';
          report.hostRun.records.push(...res.hostRun.records.map(r=>({...r,role:hostRole})));
        }
        return res;
      }finally{
        if(journal&&quotaManager)try{
          const fresh=await quotaManager.read(scratch,AbortSignal.timeout(50000),{forceFresh:true,providers:[provider]});
          const afterSnap=fresh.find(q=>q.provider===provider);
          if(afterSnap?.status==='ok')latestQuota[provider]=afterSnap;
          journal.add(consumptionDelta(path.basename(run)+':'+report.sessions.length,before,afterSnap,[{...session,provider}]));
        }catch{report.failures.push('NATIVE_CONSUMPTION_UNAVAILABLE');}
      }
    };
    const onProviderSwitch=(sw:ProviderSwitchRecord)=>{
      report.providerSwitches.push(sw);
      report.providerFallbacks.push({role:sw.role,requested:sw.from as any,actual:sw.to as NativeProvider,code:sw.code,reason:sw.reason});
      emitProgress({kind:'provider-switch',role:sw.role,from:sw.from,to:sw.to,reason:sw.code});
      if(sw.simulated&&scheduledSimQuota){
        report.quotaMode='simulated';
        report.simulatedQuota=scheduledSimQuota;
      }
    };
    const onWaitingQuota=(detail:WaitingQuotaDetail)=>{
      report.waitingQuota=detail;
      report.resumeAfter=detail.resumeAfter;
      if(detail.simulated&&scheduledSimQuota){
        report.quotaMode='simulated';
        report.simulatedQuota=scheduledSimQuota;
      }
    };
    const onUncheckedQuota=(notice:UncheckedQuotaNotice)=>{
      report.uncheckedQuotaNotices.push(notice);
    };
    const onModelFallback=(ev:ModelFallbackRecord)=>{
      report.modelFallbacks.push(ev);
      emitProgress(formatModelFallbackTr(ev));
    };
    const onResolvedModel=(ev:{provider:NativeProvider;model:string;resolvedModel:string})=>{
      if(live){
        try{recordResolvedModel(PROJECT,config,ev.provider,ev.model,ev.resolvedModel);}catch{/* best-effort */}
      }
    };
    const codexSmokePromotion=projectRequest?.codexSmokePromotion===true;
    const taskRuntime={project:PROJECT,config,executable,claudeExecutable,antigravityExecutable,tools,quota:quotaReader,consumption:journal?.samples,
      onQuotaRefusal:(message:string)=>report.quotaRefusals.push(message),onProgress:emitProgress,toolchainReady:true,conformance:workspace,observeProcesses:true,signal,realProject:!demo,
      allowTaskQuotaPause:!demo&&live,ue5,ue5Host,privacy,
      ...(codexSmokePromotion?{codexSmokePromotion:true}:{}),
      onModelFallback,onResolvedModel,explicitModels:projectRequest?.roleModels,modelSubstitutions,
      ...(!demo&&live?{roleProviders,simulatedQuota:scheduledSimQuota,simulateFrom,simulateUntil,onProviderSwitch,onWaitingQuota,onUncheckedQuota}:{})};
    const baseline=report.baseline??undefined;
    const ceoProvider:NativeProvider=demo?'codex':(live?initialCeoProvider:(roleProviders.ceo==='auto'?'codex':roleProviders.ceo));
    const ceoModelResolved=demo?RUN_MODEL:(live?initialCeoModel:(projectRequest?.roleModels?.ceo?.model??config.models[ceoProvider]));
    const ceoEffortResolved=(demo?RUN_EFFORT:(live?initialCeoEffort:(projectRequest?.roleModels?.ceo?.effort&&projectRequest.roleModels.ceo.effort!=='auto'?projectRequest.roleModels.ceo.effort:(supportedEfforts(ceoProvider,ceoModelResolved).length?config.ceoEffort:'n/a')))) as CeoLoopRuntime['effort'];
    const ceoExeResolved=isAntigravityProvider(ceoProvider)?antigravityExecutable:ceoProvider==='claude'?claudeExecutable:executable;
    const ceoRuntime:Omit<CeoLoopRuntime,'provider'>={available:true,providerName:ceoProvider,
      model:ceoModelResolved,
      effort:ceoEffortResolved,
      executable:ceoExeResolved,codexExecutable:executable,claudeExecutable,antigravityExecutable,
      tools,conformance:ceo,observeProcesses:true,onProgress:emitProgress,
      completeByFinisherOnUnavailable:!demo,
      ...(codexSmokePromotion?{codexSmokePromotion:true}:{}),
      onModelFallback,onResolvedModel,explicitModel:projectRequest?.roleModels?.ceo?.model,
      ...(simulateCeoUnavailable?{simulateUnavailable:simulateCeoUnavailable}:{}),
      ...(!demo&&live?{roleChoice:roleProviders.ceo,simulatedQuota:scheduledSimQuota,simulateFrom,simulateUntil,onProviderSwitch,onWaitingQuota,onUncheckedQuota}:{})};
    let loop:LoopResult;
    if(live){
      const liveProvider={kind:'live' as const};
      const runReq=codexSmokePromotion?requirement('native-codex-smoke'):requirement('native-run');
      loop=await gatedInvoke(ledger.store,null,runReq,async()=>{
        const cli=await observeExecutable(executable,scratch,{signal});
        const quota=initialQuota??await quotaReader(scratch,signal);
        for(const provider of NATIVE_QUOTA_PROVIDERS){
          report.quotas[provider].before=quota.find(q=>q.provider===provider)??null;
        }
        report.quota.before=report.quotas.codex.before;
        const gateConfig=structuredClone(config);
        gateConfig.overnight.ceo_min_remaining_percent=grantReserve(grant,Math.max(
          config.overnight.ceo_min_remaining_percent,config.overnight.worker_min_remaining_percent));
        const gatingQuota=applySimulatedQuota(quota,simulateQuota);
        return {now:Date.now(),sourceFingerprint:null,record:null,executable:{version:cli.version,sha256:cli.sha256},registry:loadRegistry(PROJECT),
          toolchain:true,conformance:ceo(),additionalConformance:workspace(),quota:gatingQuota,quotaProvider:initialCeoProvider,
          reserveOverride:providerReserve(initialCeoProvider,config),config:gateConfig,plannedSessions:1,consumption:journal?.samples()};
      },async pass=>{
        const ticket=issueNativeRunTicket(pass,{experimentId:'native-'+mode+'-'+path.basename(run).toLowerCase(),grantSha256,
          models:[...grant.models,...grant.fallbackModels??[]],limits:grant.limits,probationModels:probationModelSet(modelCatalog,config),
          explicitModels:new Set(grant.models.filter(m=>m.model===projectRequest?.roleModels?.[m.role]?.model&&
            grant.fallbackModels?.some(f=>f.role===m.role&&modelProvider(f.model)===modelProvider(m.model))).map(m=>m.model)),
          invoke,audit:(kind,detail)=>ledger.store.audit(null,kind,detail)});
        try{
          bindLiveTicket(ticket,grantId,grantSha256);
          return await driveGrant(ledger,grantId,{task:{...taskRuntime,provider:liveProvider,transientErrorLimit:3},
            ceo:{...ceoRuntime,provider:liveProvider,transientErrorLimit:3},live:ticket,baseline},{maxSteps:8});
        }finally{closeLiveTicket(ticket);}
      });
    }else{
      // Model-free scripted dry run / demo: keeps project=PROJECT (so scripts/native-process-watch.ps1 resolves)
      // while supplying a synthetic in-memory qualification registry + conformance so clean checkouts work with no .state.
      const scriptedSha='0'.repeat(64);
      const scriptedAt=new Date().toISOString();
      const scriptedRegistry={
        schemaVersion:1 as const,
        providers:{
          codex:{qualified:[{version:'0.0.0',sha256:scriptedSha,surfaces:['native-exec' as const],level:'live' as const,qualifiedAt:scriptedAt,evidence:'scripted-dry-run'}],rejected:[]},
        },
      };
      const scriptedObserve=async(exe:string)=>({executable:exe,version:'0.0.0',sha256:scriptedSha});
      const scriptedCeoConf=()=>({profile:'native-ceo',passed:true,cliSha256:scriptedSha,createdAt:scriptedAt});
      const scriptedWsConf=()=>({profile:'native-workspace',passed:true,cliSha256:scriptedSha,createdAt:scriptedAt});
      const captureDelayMs=Math.min(10000,Math.max(0,Number(process.env.TOLLKEEPER_CAPTURE_STEP_DELAY_MS)||0));
      const scriptedInvoke:typeof invoke=captureDelayMs>0
        ?async(req)=>{await new Promise(r=>setTimeout(r,captureDelayMs));return invoke(req);}
        :invoke;
      const isDemoFixture=demo||(typeof projectRequest?.originalProject==='string'&&
        path.resolve(projectRequest.originalProject).toLowerCase()===path.resolve(FIXTURE).toLowerCase());
      const demoCeoForGrant={kind:'scripted' as const,scripts:[
        [decision('plan',[{...task,verification:[...grant.requiredCommands]}])],
        [decision('complete')],
      ]};
      loop=await driveGrant(ledger,grantId,{
        task:{...taskRuntime,project:PROJECT,registryOverride:scriptedRegistry,observe:scriptedObserve,conformance:scriptedWsConf,provider:scriptedTask,session:scriptedInvoke},
        ceo:{...ceoRuntime,conformance:scriptedCeoConf,provider:isDemoFixture?demoCeoForGrant:scriptedRunCeo,session:scriptedInvoke},
        baseline,
      },{maxSteps:8});
    }
    report.code=loop.stopped.code;
    report.finisher=loop.finisher??null;
    report.failures.push(...loop.steps.flatMap(step=>step.kind==='ceo'?
      [...step.failures,...new Set([...(step.decision?.violations??[]),...(step.decision?.parseCode?[step.decision.parseCode]:[])])]:step.kind==='task'?step.failures:[]));
    for(const step of loop.steps){
      if(step.kind==='ceo'&&step.readOnlyUnchanged!==undefined){
        report.readOnlyChecks.push({role:'ceo',provider:live?(step.provider??ceoProvider):'scripted',workspaceUnchanged:step.readOnlyUnchanged});
      }
    }
    const accepted:DeliveredFile[]=[];
    let acceptedTasks=0;
    for(const t of ledger.tasks(grantId)){
      const taskRoot=nativeTaskRoot(ledger.tasksRoot,t.taskId),resultFile=path.join(taskRoot,'result.json');
      const result=fs.existsSync(resultFile)?readJson<ReviewedReport>(resultFile):null,last=result?.rounds.at(-1);
      const verification=last?.verification,reviewerVerdict=last?.review?.verdict??null;
      const hostVerification={passed:verification?.passed===true,commands:verification?.commands??[]};
      const wp=live?(last?.worker.provider??modelProvider(t.task.worker.model)??'codex'):'scripted';
      const wModel=live?(last?.worker.model??t.task.worker.model):'demo';
      const wEffort=live?(last?.worker.effort??t.task.worker.effort):'n/a';
      const rp=t.task.review?(live?(last?.reviewSession?.provider??modelProvider(t.task.review.model)??'codex'):'scripted'):null;
      const rModel=t.task.review?(live?(last?.reviewSession?.model??t.task.review.model):'demo'):null;
      const rEffort=t.task.review?(live?(last?.reviewSession?.effort??t.task.review.effort):'n/a'):null;
      report.tasks.push({key:t.key,objective:t.task.objective,outcome:t.state,
        worker:{provider:wp,model:wModel,effort:wEffort},
        reviewer:t.task.review?{provider:rp!,model:rModel!,effort:rEffort!}:null,
        reason:t.task.rationale.trim(),
        followUpOf:t.task.followUpOf,
        hostVerification,reviewerVerdict,
        ...(!demo?{verificationRounds:result?.rounds.flatMap(round=>round.verification?[round.verification]:[])??[]}: {})});
      report.failures.push(...(result?.reasons??[]));
      for(const round of result?.rounds??[]){
        report.protectedFilesTouched.push(...round.verification?.protectedFilesTouched??[]);
        if(round.review){
          report.readOnlyChecks.push({role:'reviewer',provider:live?(round.reviewSession?.provider??rp??'codex'):'scripted',workspaceUnchanged:round.review.workspaceUnchanged});
        }
      }
      if(demo||acceptedTasks===0&&verification){report.hostVerification=hostVerification;report.reviewerVerdict=reviewerVerdict;}
      if(t.state==='accepted'&&t.verifyValid&&verification?.passed&&reviewerVerdict==='approve'&&result?.delivery){
        acceptedTasks++;
        for(const {path:file,kind,afterSha256} of verification.accepted)accepted.push({path:file,kind,afterSha256,delivery:path.join(taskRoot,'delivery','files')});
        report.hostVerification=hostVerification;
        report.reviewerVerdict=reviewerVerdict;
      }
    }
    if(report.failures.includes('AGENT_EXCLUDED_PATH'))throw excludedPathError();
    report.filesChanged=accepted.map(({path:file,kind})=>({path:file,kind}));
    if(acceptedTasks>1){
      emitProgress({kind:'host-verify'});
      const combined=await verifyCombined(run,grant,accepted,tools,executable,signal,!demo,ue5,hostAttempt('combined'),privacy);
      report.hostVerification={passed:combined.passed,commands:combined.commands};
      report.failures.push(...combined.reasons);
      report.protectedFilesTouched.push(...combined.protectedFilesTouched);
    }
    if(privacy&&accepted.some(change=>isAgentExcluded(change.path,privacy!.patterns)))throw excludedPathError();
    if(accepted.length&&report.hostVerification.passed)Object.assign(report,await deliveryPatch(run,source,accepted,tools.git,signal,projectRequest?.initial));
    const hasVerifiedDelivery=Boolean(report.diffPath&&report.hostVerification.passed&&report.reviewerVerdict==='approve');
    report.outcome=loop.stopped.kind==='completed'&&hasVerifiedDelivery?'completed':
      loop.stopped.kind==='completed_without_ceo_review'&&hasVerifiedDelivery?'completed_without_ceo_review':
      loop.stopped.kind==='completed_by_finisher'&&hasVerifiedDelivery?'completed_by_finisher':
      loop.state.state==='waiting_quota'?'waiting_quota':
      loop.state.state==='waiting_user_authority'?'escalated':'failed';
    if(report.outcome==='waiting_quota'){
      report.code='WAITING_QUOTA';
      if(!report.resumeAfter&&loop.state.notBefore)report.resumeAfter=new Date(loop.state.notBefore).toISOString();
    }
    if((loop.stopped.kind==='completed'||loop.stopped.kind==='completed_without_ceo_review'||loop.stopped.kind==='completed_by_finisher')&&report.outcome==='failed')
      report.code=demo?'NATIVE_DEMO_NO_VERIFIED_DELIVERY':'NATIVE_RUN_NO_VERIFIED_DELIVERY';
    if((report.outcome==='failed'||report.outcome==='escalated')&&report.failures.includes('HOST_BUILD_TIMEOUT'))
      report.code='HOST_BUILD_TIMEOUT';
  }catch(e){
    report.code=errorCode(e);
    if(e instanceof SafeError&&e.code==='PREFLIGHT_FAILED'){
      const decision=(e as SafeError&{decision?:PreflightDecision}).decision;
      if(decision)report.preflight=decision;
      report.failures=decision?.failures??['PREFLIGHT_INPUTS_UNAVAILABLE'];
      const message=preflightQuotaRefusal(decision);if(message)report.quotaRefusals.push(message);
    }
  }finally{
    if(state){
      try{
        const rows=state.store.db.prepare("SELECT detail_json FROM actions WHERE kind IN ('preflight.decision','native.role_preflight') ORDER BY seq ASC").all() as {detail_json:string}[];
        const decisions:PreflightDecision[]=[];
        for(const row of rows){
          try{
            const parsed=JSON.parse(row.detail_json) as Record<string,unknown>;
            if(parsed&&typeof parsed==='object'&&typeof parsed.requirement==='string'&&Array.isArray(parsed.checks)){
              const {decisionSha256:_omit,...clean}=parsed;
              decisions.push(clean as unknown as PreflightDecision);
            }
          }catch{/* ignore malformed audit detail */}
        }
        if(decisions.length){
          report.preflightDecisions.push(...decisions);
          const failedDecision=[...decisions].reverse().find(d=>!d.passed)??null;
          report.preflight=failedDecision??decisions.at(-1)??report.preflight;
        }
      }catch{/* best-effort preflight persistence */}
    }
    if(report.code==='AGENT_EXCLUDED_PATH'){
      report.preflight=failedPreflight('agent-exclusion',report.code,{excludedPathPresent:true});
      report.preflightDecisions.push(report.preflight);
    }else if(!report.preflight&&report.code){
      report.preflight=failedPreflight('run-setup',report.code);
      report.preflightDecisions.push(report.preflight);
    }
    const hasAnyBefore=NATIVE_QUOTA_PROVIDERS.some(p=>report.quotas[p].before!==null);
    if(live&&quotaManager&&report.sessions.length>0&&hasAnyBefore){
      try{
        const afterAll=await quotaManager.read(scratch,AbortSignal.timeout(90000),{forceFresh:true});
        for(const provider of NATIVE_QUOTA_PROVIDERS){
          report.quotas[provider].after=afterAll.find(q=>q.provider===provider)??null;
        }
        report.quota.after=report.quotas.codex.after;
      }catch{/* A missing final observation stays null in the report. */}
    }
    state?.close();
  }
  return report;
}

function supportScript(run:string,args:string[],signal:AbortSignal,timeoutMs:number,onStderr?:(chunk:Buffer)=>void){
  const env:NodeJS.ProcessEnv={...cliEnvironment(run),[ENV_LANG]:getActiveLocale()};
  if(process.env.TOLLKEEPER_CAPTURE_STEP_DELAY_MS){
    env.TOLLKEEPER_CAPTURE_STEP_DELAY_MS=process.env.TOLLKEEPER_CAPTURE_STEP_DELAY_MS;
  }
  return runNativeProcess({executable:EXECUTABLE,args:['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',JOB_SCRIPT,...args],
    cwd:PROJECT,env,signal,timeoutMs,keepStdout:true,maxBytes:1024*1024,onStderr});
}
interface ProviderProcessSnapshot {codex:ProcessIdentity[];claude:ProcessIdentity[];agy:ProcessIdentity[];}
async function snapshot(run:string):Promise<ProviderProcessSnapshot> {
  const result=await supportScript(run,['-Snapshot'],AbortSignal.timeout(30000),30000);
  if(result.failure||result.exitCode!==0)throw new SafeError('NATIVE_DEMO_SNAPSHOT_FAILED',t("errors.NATIVE_DEMO_SNAPSHOT_FAILED"));
  const parsed:unknown=JSON.parse(result.stdout);
  const parseList=(rows:unknown):ProcessIdentity[]=>{
    if(!Array.isArray(rows)||!rows.every(validIdentity))throw new SafeError('NATIVE_DEMO_SNAPSHOT_FAILED',t("errors.NATIVE_DEMO_SNAPSHOT_FAILED.2"));
    return [...rows].sort((a,b)=>a.pid-b.pid);
  };
  if(Array.isArray(parsed))return {codex:parseList(parsed),claude:[],agy:[]};
  if(!parsed||typeof parsed!=='object')throw new SafeError('NATIVE_DEMO_SNAPSHOT_FAILED',t("errors.NATIVE_DEMO_SNAPSHOT_FAILED.3"));
  const obj=parsed as Record<string,unknown>;
  return {codex:parseList(obj.codex??[]),claude:parseList(obj.claude??[]),agy:parseList(obj.agy??[])};
}
const quotaText=(q:QuotaSnapshot|null)=>q?.status==='ok'&&q.windows.length?
  q.windows.map(w=>w.id+' '+(w.usedPercent===null?'?':'%'+formatPercent(w.usedPercent))).join(', '):t("overnight.1");

async function launch(live:boolean,signal:AbortSignal,root:string,options?:RunOptions,warn?:(message:string)=>void,progress?:(line:string)=>void){
  if(process.platform!=='win32')throw new SafeError('NATIVE_DEMO_PLATFORM',t("errors.NATIVE_DEMO_PLATFORM"));
  const started=Date.now();
  const baselineOnly=options?.baselineOnly===true;
  if(baselineOnly&&(live||options?.fixBaseline))throw new SafeError('USAGE',t("errors.USAGE.40"));
  root=path.resolve(root);
  if(path.relative(PROJECT,root)===''||!inside(PROJECT,root))throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.10"));
  const projectPath=options?resolveRunProject(options.project,root):null;
  assertUnlinked(root);fs.mkdirSync(root,{recursive:true});assertUnlinked(root);
  const resuming=!!options?.resumeRunDir;
  let run:string;
  if(resuming){
    run=path.resolve(options!.resumeRunDir!);
    if(!inside(PROJECT,run)||!RUN_ID.test(path.basename(run))||!fs.existsSync(run))
      throw new SafeError('GRANT_RESUME_INVALID',t("errors.GRANT_RESUME_INVALID.3"));
    assertUnlinked(run);
  }else{
    run=fs.mkdtempSync(path.join(root,new Date().toISOString().replace(/[:.]/g,'-')+'-'));
  }
  const effectiveSimFrom=options?.simulateFrom??(options?.simulateQuota&&options?.simulateAfterMs
    ?new Date(started+options.simulateAfterMs).toISOString()
    :undefined);
  const simBaseMs=effectiveSimFrom?Date.parse(effectiveSimFrom):started;
  const effectiveSimUntil=options?.simulateUntil??(options?.simulateQuota&&options?.simulateForMs
    ?new Date(simBaseMs+options.simulateForMs).toISOString()
    :undefined);
  let warnedSimulated=false;
  let projectReport:RunProjectReport|null=null,timeoutMs=2*3600000;
  let preparationError:unknown;
  let priorReport:Record<string,any>|null=null;
  if(resuming&&options&&projectPath){
    const priorPath=path.join(run,'report.json');
    if(fs.existsSync(priorPath)){
      try{priorReport=readJson<Record<string,any>>(priorPath);}catch{priorReport=null;}
    }
    const req=readJson<ProjectRequest>(path.join(run,'request.json'));
    const config=loadConfig(PROJECT);
    const currentExclusions=agentExclusions(projectPath,config);
    if(currentExclusions.some(pattern=>!req.agentExclude?.includes(pattern)))throw excludedPathError();
    if(options.reservesOverride){
      config.quotaPolicy.reserves={...config.quotaPolicy.reserves,...options.reservesOverride};
    }
    const roleProviders=req.roleProviders??effectiveRoleSelection(options);
    const {limits,commands}=createRunGrant(path.join(run,'project'),req.goal,req.protect,req.verification,{
      catalog:config.modelCatalog.codex,claudeCatalog:config.modelCatalog.claude,
      antigravityClaudeCatalog:config.modelCatalog['antigravity-claude'],
      antigravityGeminiCatalog:config.modelCatalog['antigravity-gemini'],
      ceoModel:config.models.codex,claudeCeoModel:config.models.claude,
      antigravityClaudeCeoModel:config.models['antigravity-claude'],
      antigravityGeminiCeoModel:config.models['antigravity-gemini'],
      ceoEffort:config.ceoEffort,roleProviders,
    });
    const verificationBudget=commands.reduce((sum,command)=>sum+command.timeoutMs,0)*(2+limits.maxTasks*(1+limits.maxRepairsPerTask));
    timeoutMs=limits.maxCeoSessions*limits.ceoTimeoutMs+limits.maxTaskSessions*limits.sessionTimeoutMs+verificationBudget+30*60000;
    const override:RuntimeOverride={
      ...(options.reservesOverride?{reservesOverride:options.reservesOverride}:{}),
      simulateQuota:options.simulateQuota??null,
      simulateFrom:effectiveSimFrom??null,
      simulateUntil:effectiveSimUntil??null,
      ...(options.resumeReference?{resumeReference:options.resumeReference}:{}),
    };
    atomicWriteJson(path.join(run,'runtime-override.json'),override);
    if(options.simulateQuota&&warn){
      warn(formatSimulatedQuotaBanner(options.simulateQuota,undefined,effectiveSimUntil,effectiveSimFrom));
      warnedSimulated=true;
    }
    if(priorReport?.copy&&priorReport?.verification){
      projectReport={
        goal:priorReport.goal??req.goal,
        projectPath:priorReport.projectPath??projectPath,
        profile:req.verification.rule==='ue5'?'ue5':'npm',
        copy:priorReport.copy,
        ...(req.standIns?.length?{standIns:req.standIns}:{}),
        verification:req.verification,
        secretWarning:priorReport.secretWarning??null,
        providers:roleProviders,
        simulatedQuota:options.simulateQuota??null,
      };
    }else{
      projectReport={
        goal:req.goal,
        projectPath,
        profile:req.verification.rule==='ue5'?'ue5':'npm',
        copy:{files:req.initial.files.length,bytes:0,protectedFiles:req.initial.protectedFiles?.length??0,skipped:{total:0,directories:0,secretNames:[],linksOrSpecial:0,topLevelNames:[]}},
        ...(req.standIns?.length?{standIns:req.standIns}:{}),
        verification:req.verification,
        secretWarning:null,
        providers:roleProviders,
        simulatedQuota:options.simulateQuota??null,
      };
    }
  }else if(options&&projectPath){
    try{
      const config=loadConfig(PROJECT);
      if(options.reservesOverride){
        config.quotaPolicy.reserves={...config.quotaPolicy.reserves,...options.reservesOverride};
      }
      if(live&&!options.codexSmokePromotion){
        try{
          const upd=await runUpdateCheck(PROJECT,config,{force:false,signal,onProgress:warn});
          for(const notice of upd.notices){
            warn?.(notice);
          }
        }catch{/* Update check failures never block a run. */}
      }
      const catalog=loadModelCatalog(PROJECT,config);
      const roleProviders=effectiveRoleSelection(options);
      const validatedRoleModels=options.roleModels
        ?validateForcedRoleSettings({ceo:roleProviders.ceo,worker:roleProviders.worker,reviewer:roleProviders.reviewer,roleModels:options.roleModels},config,catalog)
        :undefined;
      const profile=detectProjectProfile(projectPath,options.profile);
      if(options.ue5HostBuild===true&&profile!=='ue5')throw new SafeError('USAGE',t("errors.USAGE.41"));
      const ue5HostBuild=profile==='ue5'&&(options.ue5HostBuild??config.ue5?.hostBuild??false);
      if(ue5HostBuild)warn?.(UE5_HOST_BUILD_NOTICE);
      const source=path.join(run,'project'),agentExclude=agentExclusions(projectPath,config);
      const {stats,files,manifest:initial,standIns}=await copyRunProjectWithStandIns(projectPath,source,profile,agentExclude.length
        ?{patterns:agentExclude,privateInputs:path.join(run,'private-inputs')}:undefined);
      const secretWarning=stats.skipped.secretNames.length?t("cliRun.7"):null;
      if(secretWarning)warn?.(t("cliRun.8")+JSON.stringify(stats.skipped.secretNames)+'. '+secretWarning);
      const ue5=profile==='ue5'?resolveUe5Project(source,projectPath,config.ue5?.engineRoots):undefined;
      const install=ue5?null:selectDependencies(files);
      const verification=selectRunVerification(source,files,options.verify,ue5);
      if(verification.rule!=='ue5'&&verification.commands.includes('npm run build')&&config.hostBuildTimeoutMs!==undefined)
        verification.buildTimeoutMs=config.hostBuildTimeoutMs;
      if(options.simulateQuota&&warn){
        warn(formatSimulatedQuotaBanner(options.simulateQuota,undefined,effectiveSimUntil,effectiveSimFrom));
        warnedSimulated=true;
      }
      if(options.simulateCeoUnavailable&&warn){
        warn(formatSimulatedCeoBanner(options.simulateCeoUnavailable));
      }
      const reserveValues=Object.values(config.quotaPolicy.reserves);
      const grantMinReserve=reserveValues.length?Math.min(...reserveValues):15;
      const {limits,commands}=createRunGrant(source,options.goal,options.protect,verification,{
        catalog:effectiveProviderCatalogEntries(config,catalog,'codex'),
        claudeCatalog:effectiveProviderCatalogEntries(config,catalog,'claude'),
        antigravityClaudeCatalog:effectiveProviderCatalogEntries(config,catalog,'antigravity-claude'),
        antigravityGeminiCatalog:effectiveProviderCatalogEntries(config,catalog,'antigravity-gemini'),
        ceoModel:config.models.codex,claudeCeoModel:config.models.claude,
        antigravityClaudeCeoModel:config.models['antigravity-claude'],
        antigravityGeminiCeoModel:config.models['antigravity-gemini'],
        ceoEffort:config.ceoEffort,roleProviders,
        roleModels:validatedRoleModels,
        probationModels:probationModelSet(catalog,config),
        knownGoodModels:Object.fromEntries(NATIVE_QUOTA_PROVIDERS.map(p=>[p,resolveKnownGoodModel(config,catalog,p)])),
        quotaMinRemainingPercent:grantMinReserve,
      });
      const verificationBudget=commands.reduce((sum,command)=>sum+command.timeoutMs,0)*(2+limits.maxTasks*(1+limits.maxRepairsPerTask));
      timeoutMs=limits.maxCeoSessions*limits.ceoTimeoutMs+limits.maxTaskSessions*limits.sessionTimeoutMs+verificationBudget+30*60000;
      writeJson(path.join(run,'request.json'),{goal:options.goal,protect:options.protect,fixBaseline:options.fixBaseline,baselineOnly,verification,install,initial,roleProviders,originalProject:projectPath,
        ...(ue5HostBuild?{ue5HostBuild}:{}),
        ...(agentExclude.length?{agentExclude,standIns}:{}),
        ...(validatedRoleModels&&Object.keys(validatedRoleModels).length?{roleModels:validatedRoleModels}:{}),
        ...(options.codexSmokePromotion?{codexSmokePromotion:true}:{}),
        ...(options.simulateQuota?{simulateQuota:options.simulateQuota}:{}),
        ...(effectiveSimFrom?{simulateFrom:effectiveSimFrom}:{}),
        ...(effectiveSimUntil?{simulateUntil:effectiveSimUntil}:{}),
        ...(options.simulateCeoUnavailable?{simulateCeoUnavailable:options.simulateCeoUnavailable}:{})});
      if(options.reservesOverride||effectiveSimFrom){
        atomicWriteJson(path.join(run,'runtime-override.json'),{
          ...(options.reservesOverride?{reservesOverride:options.reservesOverride}:{}),
          simulateQuota:options.simulateQuota??null,
          simulateFrom:effectiveSimFrom??null,
          simulateUntil:effectiveSimUntil??null,
        } satisfies RuntimeOverride);
      }
      projectReport={goal:options.goal,projectPath,profile,copy:stats,...(standIns.length?{standIns}:{}),verification,secretWarning,providers:roleProviders,...(validatedRoleModels&&Object.keys(validatedRoleModels).length?{roleModels:validatedRoleModels}:{}),simulatedQuota:options.simulateQuota??null,simulateCeoUnavailable:options.simulateCeoUnavailable??null};
    }catch(e){
      preparationError=e instanceof SafeError?e:new SafeError('PROJECT_COPY_FAILED',t("errors.PROJECT_COPY_FAILED"));
    }
  }
  let before:ProviderProcessSnapshot|null=null,after:ProviderProcessSnapshot|null=null;
  let job:JobResult|null=null;
  let result=emptyWorkflow(),launcherError:string|null=null;
  const stderrDecoder=new StringDecoder('utf8');
  let stderrPending='';
  const handleStderr=(chunk:Buffer)=>{
    stderrPending+=stderrDecoder.write(chunk);
    let idx:number;
    while((idx=stderrPending.indexOf('\n'))>=0){
      const line=stderrPending.slice(0,idx);stderrPending=stderrPending.slice(idx+1);
      const message=parseProgressLine(line);
      if(message)progress?.(message);
    }
  };
  try{
    if(preparationError)throw preparationError;
    if(!baselineOnly)before=await snapshot(run);
    const launched=await supportScript(run,['-Node',process.execPath,'-Entry',path.join(PROJECT,'scripts','native-run.ts'),'-Run',run,'-Mode',live?'live':'scripted'],
      signal,timeoutMs,progress?handleStderr:undefined);
    const tail=stderrPending+stderrDecoder.end();
    if(tail){const message=parseProgressLine(tail);if(message)progress?.(message);}
    if(launched.failure||launched.exitCode!==0)throw new SafeError('NATIVE_DEMO_JOB_FAILED',t("errors.NATIVE_DEMO_JOB_FAILED"));
    job=JSON.parse(launched.stdout) as JobResult;
    if(!job||![job.exitCode,job.leftoverOwnProcesses,job.remainingAfterCleanup].every(n=>Number.isSafeInteger(n)&&n>=0))
      throw new SafeError('NATIVE_DEMO_JOB_FAILED',t("errors.NATIVE_DEMO_JOB_FAILED.2"));
    if(job.exitCode!==0)throw new SafeError('NATIVE_DEMO_CHILD_FAILED',t("errors.NATIVE_DEMO_CHILD_FAILED"));
    result=readJson<RunWorkflow>(path.join(run,'workflow.json'));
  }catch(e){
    launcherError=errorCode(e);
    result.code=launcherError;
    result.preflight=failedPreflight('run-setup',launcherError,e instanceof SafeError?{message:e.message}:{});
    result.preflightDecisions.push(result.preflight);
  }
  finally{
    if(!baselineOnly&&!preparationError)try{after=await snapshot(run);}catch(e){launcherError??=errorCode(e);}
  }
  const compare=(b:ProcessIdentity[]|null,a:ProcessIdentity[]|null)=>{
    const remaining=b&&a?b.filter(p=>a.some(q=>sameProcess(p,q))):null;
    const unaffected=remaining&&b?remaining.length===b.length:null;
    return {before:b,after:a,remaining,unaffected};
  };
  const userCodex=compare(before?.codex??null,after?.codex??null);
  const userClaude=compare(before?.claude??null,after?.claude??null);
  const userAgy=compare(before?.agy??null,after?.agy??null);
  const unaffected=userCodex.unaffected===null||userClaude.unaffected===null||userAgy.unaffected===null
    ?null
    :userCodex.unaffected&&userClaude.unaffected&&userAgy.unaffected;
  const coexistenceError=job&&(job.leftoverOwnProcesses!==0||job.remainingAfterCleanup!==0)
    ?'NATIVE_DEMO_OWN_PROCESS_LEFTOVER':unaffected===false?'NATIVE_DEMO_USER_PROCESS_CHANGED':null;
  const deliveredOutcome=isCompletedOutcome(result.outcome);
  const passed=verifiedRunPassed(result.outcome,baselineOnly?result.baseline?.passed===true:result.hostVerification.passed,
    job,launcherError,baselineOnly||unaffected!==null);
  const protectedFilesTouched=[...new Set(result.protectedFilesTouched)].sort();
  if(resuming&&priorReport){
    if(Array.isArray(priorReport.sessions)&&priorReport.sessions.length){
      result.sessions=[...priorReport.sessions,...result.sessions];
    }
    if(Array.isArray(priorReport.modelFallbacks)&&priorReport.modelFallbacks.length){
      result.modelFallbacks=[...priorReport.modelFallbacks,...result.modelFallbacks];
    }
    if(Array.isArray(priorReport.providerSwitches)&&priorReport.providerSwitches.length){
      result.providerSwitches=[...priorReport.providerSwitches,...result.providerSwitches];
    }
    if(priorReport.quotaMode==='simulated'&&result.quotaMode==='real'){
      result.quotaMode='simulated';
      result.simulatedQuota??=priorReport.simulatedQuota??null;
    }
    for(const provider of NATIVE_QUOTA_PROVIDERS){
      if(!result.quotas[provider].before&&priorReport.quotas?.[provider]?.before){
        result.quotas[provider].before=priorReport.quotas[provider].before;
        if(provider==='codex')result.quota.before=priorReport.quotas.codex.before;
      }
    }
  }
  const ledgerFile=path.join(run,'ledger','.state','orchestrator.sqlite');
  const ledgerPath=fs.existsSync(ledgerFile)?path.relative(PROJECT,ledgerFile).replaceAll('\\','/'):null;
  const report={...result,...projectReport,protectedFilesTouched,protectedFilesTouchedCount:protectedFilesTouched.length,
    outcome:!passed&&deliveredOutcome?'failed' as const:result.outcome,
    code:!passed&&deliveredOutcome?(launcherError??coexistenceError??'NATIVE_RUN_OBSERVATION_FAILED'):result.code,launcherError,coexistenceError,mode:baselineOnly?'baseline-only':live?'live':'scripted',passed,consumptionTracked:live,
    durationMs:Date.now()-started,ledgerPath,userCodex,userClaude,userAgy,job};
  const reportPath=path.join(run,'report.json');
  if(fs.existsSync(reportPath)){
    let attempt=1;
    while(fs.existsSync(path.join(run,`report.attempt-${attempt}.json`)))attempt++;
    try{fs.copyFileSync(reportPath,path.join(run,`report.attempt-${attempt}.json`));}catch{/* ignore */}
  }
  atomicWriteJson(reportPath,report);
  const statusLabel=(u:boolean|null)=>u===null?t("overnight.1"):u?t("cliRun.unaffected"):t("cliRun.9");
  const output=(label:string,ok:boolean,tail?:string)=>tail&&(baselineOnly||!ok)?
    [t("cliRun.10", { p0: label, p1: Math.min(tail.split('\n').length,25), p2: tail.split('\n').slice(-25).join('\n') })]:[];
  const diagnostic=[
    ...dependencyDiagnosticAttempts(result.dependency,baselineOnly).flatMap(attempt=>output(
      t("cliRun.11", { p0: result.dependency!.manager, p1: attempt.index+1 }),attempt.ok,attempt.outputTail)),
    // On a completed run, omit the baseline-failure tail from console output (it stays in report.json).
    ...(baselineOnly||(report.outcome!=='completed'&&report.outcome!=='completed_without_ceo_review'&&report.outcome!=='completed_by_finisher')
      ?(result.baseline?.commands.flatMap(c=>output(t("cliRun.12")+c.id,c.passed,c.outputTail))??[])
      :[]),
    ...result.tasks.flatMap(task=>task.verificationRounds?.flatMap((round,index)=>
      round.commands.flatMap(c=>output(t("cliRun.13", { p0: task.key, p1: index+1, p2: c.id }),c.passed,c.outputTail)))??[]),
    ...(!result.tasks.length||result.tasks.filter(task=>task.outcome==='accepted').length>1?
      result.hostVerification.commands.flatMap(c=>output(t("cliRun.14")+c.id,c.passed,c.outputTail)):[]),
  ];
  const taskLines=report.tasks.map(tk=>{
    const fmtRole=(prefix:string,r:{provider:NativeProvider|'scripted';model:string;effort:string})=>{
      if(r.provider==='scripted')return `${prefix} ${t('dryRun.provider')}/${t('dryRun.model')}/${t('dryRun.effort')}`;
      const sp=splitModelEffortForDisplay(r.provider,r.model,r.effort);
      return `${prefix} ${r.provider}/${sp.family}/${sp.effort}`;
    };
    const worker=fmtRole('worker',tk.worker);
    const reviewer=tk.reviewer?fmtRole('reviewer',tk.reviewer):'reviewer none';
    const reason=tk.reason?` · reason: ${tk.reason.replace(/\s+/g,' ').trim()}`:'';
    return t("cliRun.15", { p0: tk.key, p1: tk.outcome, p2: worker, p3: reviewer, p4: reason });
  });
  const claudeToolsLine=Object.keys(report.claudeToolUses).length
    ?[t("cliRun.16")+Object.entries(report.claudeToolUses).sort(([a],[b])=>a<b?-1:1).map(([k,v])=>`${k}=${v}`).join(', ')]
    :[];
  const antigravityToolsLine=Object.keys(report.antigravityToolUses).length
    ?[t("cliRun.17")+Object.entries(report.antigravityToolUses).sort(([a],[b])=>a<b?-1:1).map(([k,v])=>`${k}=${v}`).join(', ')]
    :[];
  const hostRunLine=report.hostRun.calls>0
    ?[t("cliRun.18", { p0: report.hostRun.calls, p1: (report.hostRun.totalDurationMs/1000).toFixed(1), p2: report.hostRun.truncatedCalls?t("cliRun.19", { p0: report.hostRun.truncatedCalls }):'' })]
    :[];
  const readOnlyLine=report.readOnlyChecks.length
    ?[t("cliRun.20")+report.readOnlyChecks.map(c=>`${c.role}/${c.provider==='scripted'?t('dryRun.provider'):c.provider}=${c.workspaceUnchanged?t("common.yes"):t("common.no").toUpperCase()}`).join(', ')]
    :[];
  const switchLines=formatProviderSwitchesSection(report.providerSwitches);
  const simSuffix=(p:NativeProvider)=>report.simulatedQuota&&Object.hasOwn(report.simulatedQuota,p)?t("overnight.3", { p0: formatPercent(report.simulatedQuota[p]) }):'';
  const quotaLine=live
    ?t("cliRun.21", { p0: quotaText(report.quotas.codex.before), p1: quotaText(report.quotas.codex.after), p2: simSuffix('codex'), p3: quotaText(report.quotas.claude.before), p4: quotaText(report.quotas.claude.after), p5: simSuffix('claude'), p6: quotaText(report.quotas['antigravity-claude'].before), p7: quotaText(report.quotas['antigravity-claude'].after), p8: simSuffix('antigravity-claude'), p9: quotaText(report.quotas['antigravity-gemini'].before), p10: quotaText(report.quotas['antigravity-gemini'].after), p11: simSuffix('antigravity-gemini') })
    :t("cliRun.22");
  const waitingQuotaLines=report.outcome==='waiting_quota'||report.waitingQuota?[
    ...(report.waitingQuota?[
      `Kota beklemesi (waiting_quota · rol ${report.waitingQuota.role}${report.waitingQuota.simulated?t("overnight.60"):''}):`,
      ...report.waitingQuota.providers.map(p=>{
        const detail=p.blockingWindows.length
          ?p.blockingWindows.map(w=>`${w.label} %${formatPercent(w.usedPercent)}${p.simulated&&w.realUsedPercent!==null?t("cliRun.23", { p0: formatPercent(w.realUsedPercent) }):''} / rezerv %${formatPercent(w.reservePercent)}${w.resetsAt?t("cliRun.24", { p0: formatLocalDateTime(w.resetsAt) }):''}`).join(', ')
          :`${p.status==='unreadable'?t("cliUpdate.53"):t("cliRun.25")} (${p.reason}, rezerv %${formatPercent(p.reservePercent)})`;
        return `  - ${p.displayName}: ${detail}`;
      }),
      t("cliRun.26", { p0: report.resumeAfter?`${formatLocalDateTime(report.resumeAfter)} (${report.resumeAfter})`:'bilinmiyor' }),
    ]:report.resumeAfter?[t("cliRun.27", { p0: formatLocalDateTime(report.resumeAfter), p1: report.resumeAfter })]:[]),
  ]:[];
  const uncheckedLines=report.uncheckedQuotaNotices.map(n=>t("cliRun.28", { p0: n.role, p1: n.provider, p2: n.message }));
  const preflightFailureLine=formatPreflightFailureTr(report.preflight);
  const summary=[
    ...(report.quotaNotice&&!warnedSimulated?[report.quotaNotice]:[]),
    t("cliRun.29", { p0: report.outcome, p1: report.quotaMode==='simulated'?t("overnight.54"):'', p2: report.finisher?.simulated||report.simulateCeoUnavailable?t("ui.86"):'', p3: live?t("ui.1"):t("cliRun.dryRun"), p4: Math.round(report.durationMs/1000), p5: report.outcome==='completed'?'':' · '+(launcherError??coexistenceError??report.code??'NATIVE_DEMO_FAILED') }),
    ...(preflightFailureLine?[preflightFailureLine]:[]),
    ...(report.outcome==='completed_without_ceo_review'
      ?[t("cliRun.30")]
      :[]),
    ...(report.finisher
      ?[`Finisher: ${report.finisher.explanation}`]
      :[]),
    ...(projectReport?[
      t("cliRun.projectLine", { project: projectReport.projectPath, profile: projectReport.profile, files: projectReport.copy.files, bytes: projectReport.copy.bytes, skipped: projectReport.copy.skipped.total }),
      ...(projectReport.verification.rule==='ue5'?[
        `UE ${projectReport.verification.ue5.engineVersion} · ${projectReport.verification.ue5.engineRoot} · VS ${projectReport.verification.ue5.vsVersion} · MSVC ${projectReport.verification.ue5.msvcVersion} · SDK ${projectReport.verification.ue5.sdkVersion}`,
        t("cliRun.31", { p0: projectReport.copy.skipped.profilePaths?.join(', ')||t('common.none') }),
        `UE5 derleme modu ${report.ue5BuildMode??'sandbox'}${report.ue5HostBuild?t("cliRun.32"):''}`,
      ]:[]),
      t("cliRun.33", { p0: projectReport.verification.commands.join(' → ') }),
      projectReport.profile==='ue5'?t("cliRun.34"):formatDependencySummary(report.dependency),
      ...(report.dependency?.hint?[report.dependency.hint]:[]),
      t("cliRun.35", { p0: report.baseline?report.baseline.passed?t("ui.98"):t("ui.99"):t("tui.13"), p1: report.baseline?.commands.length?' · '+report.baseline.commands.map(c=>c.id+'/'+(c.failure??(c.exitCode??'?'))).join(', '):'' }),
      ...(!baselineOnly&&report.baseline&&!report.baseline.passed&&report.code!=='PROJECT_BASELINE_FAILED'?
        [t("cliRun.36")]:[]),
      ...(report.code==='PROJECT_MANAGER_UNSUPPORTED'?[t("cliRun.37")]:[]),
      t("cliRun.38", { p0: report.protectedFilesTouchedCount }),
      t("cliRun.39", { p0: report.tasks.map(t=>t.key+'/'+t.outcome).join(', ')||t('common.none'), p1: report.filesChanged.length }),
      ...(report.outcome==='escalated'&&!live&&report.code==='CEO_ESCALATION'?[t("cliRun.40")]:[]),
    ]:[]),
    t("cliRun.sessionsLine", { sessions: report.sessions.map(s=>{
      if(s.provider==='scripted'){
        return `${s.role}/${t('dryRun.provider')}/${t('dryRun.model')}/${t('dryRun.effort')}`;
      }
      const sp=splitModelEffortForDisplay(s.provider,s.model,s.effort);
      return `${s.role}/${s.provider}/${sp.family}${s.resolvedModel&&s.resolvedModel!==sp.family?`(${s.resolvedModel})`:''}/${sp.effort}`;
    }).join(' → ')||t('common.none') }),
    ...(report.autoEnabledModels?.length?[t("overnight.41", { p0: report.autoEnabledModels.join(', ') })]:[]),
    ...(report.modelFallbacks?.length?[t("cliRun.41", { p0: report.modelFallbacks.map(f=>`${formatModelFallbackTr(f)}`).join('; ') })]:[]),
    ...taskLines,
    ...claudeToolsLine,
    ...antigravityToolsLine,
    ...hostRunLine,
    ...readOnlyLine,
    ...switchLines,
    ...uncheckedLines,
    ...waitingQuotaLines,
    t("cliRun.42", { p0: report.hostVerification.passed?t("ui.98"):report.hostVerification.commands.length?t("ui.99"):t("tui.13"), p1: report.reviewerVerdict??t('common.none'), p2: report.diffPath??t('common.none') }),
    t("cliRun.43", { p0: quotaLine, p1: userCodex.before?.length??'?', p2: userCodex.remaining?.length??'?', p3: statusLabel(userCodex.unaffected), p4: userClaude.before?.length??'?', p5: userClaude.remaining?.length??'?', p6: statusLabel(userClaude.unaffected), p7: userAgy.before?.length??'?', p8: userAgy.remaining?.length??'?', p9: statusLabel(userAgy.unaffected), p10: job?.leftoverOwnProcesses??'?' }),
    ...new Set(report.quotaRefusals.filter(m=>!report.waitingQuota||m!==report.waitingQuota.message)),
    ...diagnostic,
    t('cliRun.reportLine', { path: path.relative(PROJECT,reportPath).replaceAll('\\','/'), failures: report.failures.length?' · '+report.failures.join(', '):'' }),
  ];
  return {report,summary,reportPath,runDir:run,runId:path.basename(run)};
}

export function runNativeDemo(live:boolean,signal:AbortSignal,root=nativeRuns,progress?:(line:string)=>void){
  return launch(live,signal,root,undefined,undefined,progress);
}
export function runNativeProject(options:RunOptions,signal:AbortSignal,root=nativeRuns,warn?:(message:string)=>void,progress?:(line:string)=>void){
  return launch(options.live,signal,root,options,warn,progress);
}
/**
 * Builds RunOptions for a supervised live smoke run: pins EVERY role (CEO, Worker, Reviewer) to the provider's
 * known-good default model & effort so live smoke tests the CLI version itself, never unproven models.
 */
export function buildPinnedSmokeOptions(
  projectRoot:string,
  provider:VersionedProvider,
  config=loadConfig(projectRoot),
):RunOptions {
  const catalog=loadModelCatalog(projectRoot,config,{registerRouting:true});
  const roleProvider=provider==='antigravity'?'antigravity-gemini':provider;
  const knownGood=resolveKnownGoodModel(config,catalog,roleProvider);
  return {
    project:FIXTURE,
    goal:'Fix the bug that makes the duration tests fail.',
    protect:[],
    live:true,
    ceo:roleProvider,
    worker:roleProvider,
    reviewer:roleProvider,
    roleModels:{
      ceo:{...knownGood},
      worker:{...knownGood},
      reviewer:{...knownGood},
    },
    ...(provider==='codex'?{codexSmokePromotion:true}:{}),
  };
}
export async function runSupervisedSmokeForProvider(
  provider:VersionedProvider,
  signal:AbortSignal,
  progress?:(line:string)=>void,
  root=nativeRuns,
):Promise<{passed:boolean;runId:string|null;reportPath:string|null;code:string|null;message?:string;preflight?:PreflightDecision|null}> {
  const smokeOpts=buildPinnedSmokeOptions(PROJECT,provider);
  const launched=await runNativeProject(smokeOpts,signal,root,undefined,progress);
  const preflight=launched.report.preflight??null;
  return {
    passed:launched.report.passed===true,
    runId:launched.runId,
    reportPath:path.relative(PROJECT,launched.reportPath).replaceAll('\\','/'),
    code:launched.report.code??null,
    preflight,
    message:formatPreflightFailureTr(preflight)??launched.summary[0],
  };
}
export async function runQuotaCommand(signal?:AbortSignal,root=PROJECT){
  const config=loadConfig(root);
  const snapshots=await captureQuota(config,root,signal,['kimi'],{providers:NATIVE_QUOTA_PROVIDERS});
  const journal=fs.existsSync(nativeRuns)?openNativeConsumption(nativeRuns):null;
  return formatQuotaCommandOutput(snapshots,config,{samples:journal?.samples()});
}

const HELP=t("cliRun.44");

function readConfigLanguage(projectRoot:string):string|null {
  try{
    const file=configFilePath(projectRoot);
    if(!fs.existsSync(file))return null;
    const raw=JSON.parse(fs.readFileSync(file,'utf8')) as {language?:unknown};
    return typeof raw?.language==='string'?raw.language:null;
  }catch{return null;}
}

async function main(){
  const args=process.argv.slice(2),abort=new AbortController(),cancel=()=>abort.abort();
  const locale=initI18n({cliLang:parseLangFromArgv(args),configLanguage:readConfigLanguage(PROJECT)});
  process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
  try{
    if(args[0]==='--job-child'&&args.length===3&&['scripted','live'].includes(args[2])){
      const input=createInterface({input:process.stdin});
      try{
        const {value:line}=await input[Symbol.asyncIterator]().next();
        if(line!=='RUN')throw new SafeError('NATIVE_DEMO_JOB_REQUIRED','Demo must be started inside Host Job Object.');
      }finally{input.close();process.stdin.pause();}
      const run=path.resolve(args[1]);
      if(!inside(PROJECT,run)||!RUN_ID.test(path.basename(run)))
        throw new SafeError('PATH_DENIED','Demo run directory is invalid.');
      assertUnlinked(run);
      atomicWriteJson(path.join(run,'workflow.json'),await workflow(run,args[2]==='live',abort.signal));
    }else{
      const command=parseNativeRunArgs(args);
      if(command.kind==='help'){
        console.log(`${t('cli.help.header',{product:PRODUCT_NAME},locale)}\n\n${t('cli.help.usage',{},locale)}`);
        return;
      }
      if(command.kind==='init'){
        const res=runInit({projectRoot:PROJECT,force:command.force});
        console.log(res.lines.join('\n'));
        return;
      }
      if(command.kind==='doctor'){
        const report=await runNativeDoctor({projectRoot:PROJECT,locale});
        console.log(formatDoctorReport(report,locale));
        if(!report.ok)process.exitCode=1;
        return;
      }
      if(command.kind==='quota'){
        const out=await runQuotaCommand(abort.signal);
        console.log(out.text);
        if(!out.anyReadable)process.exitCode=1;
        return;
      }
      if(command.kind==='deps'){
        const res=clearDependencyTemplates({project:command.project});
        console.log(command.project
          ?t("cliRun.45", { p0: command.project, p1: res.removed, p2: res.kept })
          :t("cliRun.46", { p0: res.removed }));
        return;
      }
      if(command.kind==='models'){
        const config=loadConfig(PROJECT);
        if(command.action==='list'){
          const catalog=loadModelCatalog(PROJECT,config);
          console.log(formatModelsListTr(catalog));
          return;
        }
        if(command.action==='enable'||command.action==='disable'){
          const rec=setCatalogModelStatus(PROJECT,config,command.provider,command.model,command.action==='enable'?'enabled':'disabled');
          console.log(t("cliRun.47", { p0: rec.provider, p1: rec.model, p2: rec.status }));
          return;
        }
        if(command.action==='add'){
          const rec=addUserModel(PROJECT,config,{provider:command.provider,model:command.model,efforts:command.efforts});
          console.log(t("cliRun.48", { p0: rec.provider, p1: rec.model, p2: rec.efforts.join(','), p3: rec.status }));
          return;
        }
      }
      if(command.kind==='updates'){
        const config=loadConfig(PROJECT);
        if(command.action==='check'){
          const res=await runUpdateCheck(PROJECT,config,{force:true,signal:abort.signal});
          console.log(formatUpdateStatusTr(res.state,res.catalog));
          return;
        }
        if(command.action==='status'){
          const state=await inspectUpdateStatusLocal(PROJECT,config,{signal:abort.signal});
          const catalog=loadModelCatalog(PROJECT,config);
          console.log(formatUpdateStatusTr(state,catalog));
          return;
        }
        if(command.action==='smoke'){
          if(!process.stdin.isTTY){
            throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.6"));
          }
          const provider=command.provider;
          if(provider==='codex'){
            await syncCodexExecutableConfig(PROJECT,config,{signal:abort.signal}).catch(()=>null);
          }
          const status=await inspectUpdateStatusLocal(PROJECT,config,{signal:abort.signal});
          const pInfo=status.providers[provider];
          if(!pInfo||pInfo.brokenInstall){
            console.log(t("cliRun.49", { p0: provider, p1: provider }));
            process.exitCode=2;
            return;
          }
          if(pInfo.unqualifiedInstalled){
            console.log(t("cliRun.50", { p0: provider, p1: pInfo.installedVersion, p2: provider }));
            process.exitCode=2;
            return;
          }
          const input=createInterface({input:process.stdin,output:process.stdout});
          try{
            console.log(t("cliRun.51", { p0: provider, p1: pInfo.installedVersion, p2: pInfo.installedSha256?.slice(0,12)??'?' }));
            console.log(t("cliRun.52"));
            const ans=await input.question(t("cliRun.53"),{signal:abort.signal});
            if(!/^\s*(?:e|evet|y|yes)\s*$/i.test(ans)){console.log(t("cliRun.54"));return;}
            const smokeRes=await runSupervisedLiveSmokePromotion(PROJECT,config,provider,{
              confirmed:true,
              signal:abort.signal,
              onProgress:console.log,
              runSmoke:p=>runSupervisedSmokeForProvider(p,abort.signal,console.log),
            });
            for(const step of smokeRes.steps){
              console.log(`  [${step.passed?t("ue5Diagnose.5"):t("ue5Diagnose.6")}] ${step.step}: ${step.detail}`);
            }
            if(smokeRes.blockers.length){
              for(const b of smokeRes.blockers){
                console.log(`  Engel: ${b.messageTr}${b.reportPath?` (${b.reportPath})`:''} — ${b.nextActionTr}`);
              }
            }
            console.log(smokeRes.message);
            if(!smokeRes.ok){
              console.log(t("cliRun.55", { p0: smokeRes.rollbackCommand }));
              process.exitCode=2;
            }
          }finally{input.close();}
          return;
        }
        if(command.action==='apply'||command.action==='verify'||command.action==='repair'){
          if(!process.stdin.isTTY){
            throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.7", { p0: command.action }));
          }
          const provider=command.provider;
          const exe=provider==='codex'?config.executables.codex:provider==='claude'?config.executables.claude:config.executables.antigravity;
          const status=await inspectUpdateStatusLocal(PROJECT,config,{signal:abort.signal});
          const pInfo=status.providers[provider];
          const targetVersion=pInfo?.latestVersion??undefined;
          const cmdSpec=updateCommandFor(provider,exe,targetVersion);
          const rbCmd=pInfo?.rollbackCommand??rollbackCommandFor(provider,exe,pInfo?.installedVersion??pInfo?.rollbackVersion??null);
          const input=createInterface({input:process.stdin,output:process.stdout});
          try{
            let acknowledgeNoRollbackPin=false;
            if(command.action==='apply'){
              console.log(t("cliRun.56", { p0: provider, p1: cmdSpec.display }));
              console.log(t("cliRun.57", { p0: pInfo?.installedVersion??'bilinmiyor', p1: rbCmd }));
              if(provider==='antigravity'){
                console.log(t("cliRun.58"));
                const extraAns=await input.question(t("cliRun.59"),{signal:abort.signal});
                if(!/^\s*(?:e|evet|y|yes)\s*$/i.test(extraAns)){console.log(t("cliRun.60"));return;}
                acknowledgeNoRollbackPin=true;
              }
              const ans=await input.question(t("cliRun.61"),{signal:abort.signal});
              if(!/^\s*(?:e|evet|y|yes)\s*$/i.test(ans)){console.log(t("cliRun.60"));return;}
            }else if(command.action==='repair'){
              console.log(t("cliRun.62", { p0: provider, p1: rbCmd }));
              const ans=await input.question(t("cliRun.63"),{signal:abort.signal});
              if(!/^\s*(?:e|evet|y|yes)\s*$/i.test(ans)){console.log(t("cliRun.64"));return;}
            }else{
              console.log(t("cliRun.65", { p0: provider, p1: pInfo?.installedVersion??'bilinmiyor' }));
              const ans=await input.question(t("cliRun.66"),{signal:abort.signal});
              if(!/^\s*(?:e|evet|y|yes)\s*$/i.test(ans)){console.log(t("cliRun.67"));return;}
            }
            const res=command.action==='apply'
              ?await applyAssistedCliUpdate(PROJECT,config,provider,{confirmed:true,acknowledgeNoRollbackPin,targetVersion,signal:abort.signal,onProgress:console.log})
              :command.action==='repair'
                ?await repairBrokenCli(PROJECT,config,provider,{confirmed:true,signal:abort.signal,onProgress:console.log})
                :await verifyInstalledCli(PROJECT,config,provider,{confirmed:true,signal:abort.signal,onProgress:console.log});
            for(const step of res.steps){
              console.log(`  [${step.passed?t("ue5Diagnose.5"):t("ue5Diagnose.6")}] ${step.step}: ${step.detail}`);
            }
            if(res.blockers.length){
              for(const b of res.blockers){
                console.log(`  Engel: ${b.messageTr}${b.reportPath?` (${b.reportPath})`:''} — ${b.nextActionTr}`);
              }
            }
            console.log(res.message);
            if(res.newlyEnabledModels.length){
              console.log(t("cliRun.68", { p0: res.newlyEnabledModels.join(', ') }));
            }
            if(!res.ok){
              console.log(t("cliRun.55", { p0: res.rollbackCommand }));
              process.exitCode=2;
              return;
            }
            if(res.readyForSmoke){
              const smokeAns=await input.question(t("cliRun.69"),{signal:abort.signal});
              if(/^\s*(?:e|evet|y|yes)\s*$/i.test(smokeAns)){
                const smokeRes=await runSupervisedLiveSmokePromotion(PROJECT,config,provider,{
                  confirmed:true,
                  signal:abort.signal,
                  onProgress:console.log,
                  runSmoke:p=>runSupervisedSmokeForProvider(p,abort.signal,console.log),
                });
                console.log(smokeRes.message);
                if(!smokeRes.ok){
                  console.log(t("cliRun.55", { p0: smokeRes.rollbackCommand }));
                  process.exitCode=2;
                }
              }else{
                console.log(t("cliRun.70"));
              }
            }
          }finally{input.close();}
          return;
        }
      }
      if(command.kind==='queue'){
        if(command.action==='add'){
          if(command.roleModels){
            const config=loadConfig(PROJECT);
            command.roleModels=validateForcedRoleSettings(command,config,loadModelCatalog(PROJECT,config));
          }
          const item=addQueueItem(command);
          console.log(t("cliRun.71", { p0: item.id, p1: item.priority, p2: item.options.project }));
          return;
        }
        if(command.action==='list'){
          console.log(formatQueueList(listQueueItems()));
          return;
        }
        if(command.action==='repair'){
          const repaired=repairCompletedQueueItem(command.id,nativeRuns);
          console.log(t("cliRun.72", { p0: repaired.id, p1: repaired.runId }));
          return;
        }
        if(command.action==='remove'){
          const removed=removeQueueItem(command.id);
          console.log(t("cliRun.73", { p0: removed.id }));
          return;
        }
        if(command.action==='clear'){
          const {removed,keptRunning}=clearQueue();
          console.log(t("cliRun.74", { p0: removed, p1: keptRunning?t("cliRun.75", { p0: keptRunning }):'' }));
          return;
        }
      }
      if(command.kind==='overnight'){
        if(command.action==='report'){
          const found=readOvernightReport(command.target);
          if(!found){
            console.log(command.target==='latest'
              ?t("cliRun.76")
              :t("cliRun.77", { p0: command.target }));
            process.exitCode=1;
            return;
          }
          console.log(found.content.trimEnd());
          return;
        }
        if(command.action==='install'){
          const res=command.repair
            ?repairOvernightSchedule({at:command.at,until:command.until,maxItems:command.maxItems,maxHours:command.maxHours,atLogon:command.atLogon})
            :installOvernightSchedule({at:command.at!,until:command.until,maxItems:command.maxItems,maxHours:command.maxHours,atLogon:command.atLogon});
          console.log(res.summaryLines.join('\n'));
          return;
        }
        if(command.action==='uninstall'){
          const res=uninstallOvernightSchedule();
          console.log(res.summaryLines.join('\n'));
          if(!res.ok)process.exitCode=1;
          return;
        }
        if(command.action==='status'){
          const res=statusOvernightSchedule();
          console.log(res.summaryLines.join('\n'));
          if(!res.installed)process.exitCode=1;
          return;
        }
        const session=await runOvernight(command,abort.signal,{
          checkUpdates:()=>runUpdateCheck(PROJECT,loadConfig(PROJECT),{force:false,signal:abort.signal,onProgress:console.log}).catch(()=>null),
          runItem:async(itemOpts,sig,ctx)=>{
            const runOpts:RunOptions={
              ...itemOpts,
              live:true,
              reservesOverride:ctx.reservesOverride,
              ...(ctx.resumeRunDir?{resumeRunDir:ctx.resumeRunDir}:{}),
              ...(ctx.resumeReference?{resumeReference:ctx.resumeReference}:{}),
              ...(ctx.simulateQuota?{simulateQuota:ctx.simulateQuota}:{}),
              ...(ctx.simulateFrom?{simulateFrom:ctx.simulateFrom}:{}),
              ...(ctx.simulateUntil?{simulateUntil:ctx.simulateUntil}:{}),
            };
            const launched=await runNativeProject(runOpts,sig,nativeRuns,console.log,console.log);
            return {
              outcome:launched.report.outcome,
              code:launched.report.preflight?.failures.find(f=>f==='PROVIDER_REQUALIFY_FAILED'||f==='NEEDS_USER_REQUALIFY'||f==='PREFLIGHT_PROVIDER_UNQUALIFIED')??launched.report.code,
              runDir:launched.runDir,
              runId:launched.runId,
              grantId:launched.report.grantId??null,
              reportPath:launched.reportPath,
              diffPath:launched.report.diffPath,
              resumeAfter:launched.report.resumeAfter,
              durationMs:launched.report.durationMs,
              sessions:launched.report.sessions.map(s=>({role:s.role,provider:s.provider,model:s.model,effort:s.effort})),
              quotas:launched.report.quotas,
              simulated:launched.report.quotaMode==='simulated',
              waitReason:launched.report.waitingQuota?.message??null,
              failureReason:launched.report.quotaRefusals[0]??formatPreflightFailureTr(launched.report.preflight)??undefined,
              modelFallbacks:launched.report.modelFallbacks.map(formatModelFallbackTr),
              skippedCompletedSessions:launched.report.skippedCompletedSessions??0,
            };
          },
        });
        if(session.stopReason==='CIRCUIT_BREAKER'||session.stopReason==='ABORTED')process.exitCode=2;
        return;
      }
      if(command.kind==='ue5'){
        const report=await runUe5Diagnose(command.project,abort.signal,nativeRuns,console.log);
        console.log(formatUe5DiagnoseSummary(report).join('\n'));
        if(!report.passed)process.exitCode=2;
        return;
      }
      if(command.kind==='apply'){
        const result=await applyRun(nativeRuns,command.runId,{yes:command.yes,show:console.log,confirm:async()=>{
          if(!process.stdin.isTTY)throw new SafeError('APPLY_CONFIRM_REQUIRED',t("errors.APPLY_CONFIRM_REQUIRED"));
          const input=createInterface({input:process.stdin,output:process.stdout});
          try{return /^\s*(?:e|evet)\s*$/i.test(await input.question(t("cliRun.78"),{signal:abort.signal}));}finally{input.close();}
        }});
        console.log(result.applied?t("cliRun.79")+result.runId:t("cliRun.applyCancelled"));
        return;
      }
      const {report,summary}=await (command.kind==='demo'?runNativeDemo(command.live,abort.signal,nativeRuns,l=>console.log(renderProgressOutput(l))):runNativeProject(command,abort.signal,nativeRuns,console.warn,l=>console.log(renderProgressOutput(l))));
      console.log(summary.join('\n'));
      if(!report.passed)process.exitCode=2;
    }
  }finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  await main().catch(e=>{console.error(errorCode(e)+' · '+errorMessage(e));process.exitCode=2;});
