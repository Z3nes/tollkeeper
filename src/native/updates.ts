// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Periodic (48 h default) and on-demand CLI version + model discovery checks.
 *
 * Host-owned state: `.state/update-check.json`.
 * - Reads installed executable version + SHA-256, compares against `provider-versions.json` and MXC sandbox
 *   conformance reports bound to that executable SHA, checks latest released versions via official package
 *   registries (network allowed ONLY during this Host check step), and refreshes `.state/catalog.json`.
 * - Checks installed patch releases with model-free qualification when policy permits. Never installs a CLI.
 * - Overnight calls `runUpdateCheck` at start when due and includes notices in `summary.md`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {Config} from '../config.ts';
import {PROJECT} from '../config.ts';
import {runProcess} from '../process.ts';
import {QUALIFIERS,qualifyProvider} from '../providers/qualification.ts';
import {RELEASE_SOURCES} from '../providers/release-sources.ts';
import {
  UpdateChecks,
  VERSIONED_PROVIDERS,
  compareVersions,
  isQualified,
  loadRegistry,
  observeExecutable,
} from '../providers/versions.ts';
import type {Candidate,QualificationLevel,ReleaseSource,Surface,VersionRegistry,VersionedProvider} from '../providers/versions.ts';
import {
  discoverAllProviderModels,
  listAutoEnabledModels,
  loadModelCatalog,
  syncDiscoveredModels,
} from './model-catalog.ts';
import type {ModelCatalogFile,ProviderDiscoveryResult} from './model-catalog.ts';
import {atomicWriteJson} from './overnight-queue.ts';
import {latestConformance} from './preflight.ts';
import {formatLocalDateTime} from './quota-policy.ts';

import {detectRunningProviderProcesses,isTempNpmPath,loadRollbackTargets,providerDisplayNameTr,resolveCodexExecutableFromNpm,rollbackCommandFor} from './cli-update.ts';

export interface AutoRequalifyResult {
  provider:VersionedProvider;
  version:string|null;
  sha256:string|null;
  status:'not-needed'|'qualified'|'failed'|'needs-user-requalify';
  code:'PROVIDER_REQUALIFY_FAILED'|'NEEDS_USER_REQUALIFY'|null;
  reason:string|null;
  message:string|null;
  command:string|null;
}

export interface SandboxConformanceSummary {
  profile:'native-workspace'|'native-ceo'|'native-review';
  passed:boolean;
  sameExecutable:boolean;
  createdAt:string|null;
}

export interface ProviderUpdateStatus {
  provider:VersionedProvider;
  executable:string;
  installedVersion:string|null;
  installedSha256:string|null;
  latestVersion:string|null;
  latestCheckOk:boolean;
  latestSource:string|null;
  checkedAt:string;
  updateAvailable:boolean;
  /** True when installed version or SHA-256 cannot be read (corrupted/broken CLI install); provider is unusable until repaired. */
  brokenInstall:boolean;
  /** True when the on-disk executable SHA is not qualified for required surfaces or lacks passing conformance. */
  unqualifiedInstalled:boolean;
  /** True when re-qualification requires a step only the user can run from their own terminal (e.g. MXC). */
  needsUserRequalify?:boolean;
  /** Exact command the user can run in their own terminal when `needsUserRequalify` is true. */
  userRequalifyCommand?:string|null;
  /** True when offline qualification + conformance passed for the installed SHA, waiting only for live smoke promotion. */
  awaitingLiveSmoke:boolean;
  /** Known rollback version from `.state/update-rollback.json` or latest qualified registry entry. */
  rollbackVersion:string|null;
  /** Exact documented rollback reinstall command (or manual guidance for Antigravity). */
  rollbackCommand:string|null;
  /** False for Antigravity (`agy` has no version-pinned rollback). */
  supportsVersionPin:boolean;
  qualifiedSurfaces:Surface[];
  requiredSurfaces:Surface[];
  liveSurfaces:Surface[];
  requiredLevel:QualificationLevel;
  sandboxConformance:SandboxConformanceSummary[];
  notice:string|null;
}

export interface UpdateCheckState {
  version:1;
  lastCheckedAt:string|null;
  nextCheckAt:string|null;
  intervalHours:number;
  providers:Partial<Record<VersionedProvider,ProviderUpdateStatus>>;
}

export function updateCheckFilePath(projectRoot:string=PROJECT):string {
  return path.join(path.resolve(projectRoot),'.state','update-check.json');
}

export const REQUIRED_NATIVE_SURFACES:Record<VersionedProvider,{surfaces:Surface[];level:QualificationLevel}>={
  codex:{surfaces:['native-exec'],level:'live'},
  claude:{surfaces:['native-readonly','native-worker-hosttool'],level:'offline'},
  antigravity:{surfaces:['native-readonly','native-worker-hosttool'],level:'offline'},
};

export const CODEX_SANDBOX_PROFILES:readonly {profile:'native-workspace'|'native-ceo'|'native-review';dir:string;requiredForPreflight:boolean}[]=[
  {profile:'native-workspace',dir:'workspace-sandbox',requiredForPreflight:true},
  {profile:'native-ceo',dir:'ceo-sandbox',requiredForPreflight:true},
  {profile:'native-review',dir:'review-sandbox',requiredForPreflight:false},
];

export function executableForVersionedProvider(config:Config,provider:VersionedProvider):string {
  if(provider==='codex')return config.executables.codex;
  if(provider==='claude')return config.executables.claude;
  return config.executables.antigravity;
}

export function releaseSourceLabel(provider:VersionedProvider):string|null {
  if(provider==='codex')return 'npm:@openai/codex';
  if(provider==='claude')return 'npm:@anthropic-ai/claude-code';
  return null;
}

export function loadUpdateCheckState(projectRoot:string=PROJECT,intervalHours=48):UpdateCheckState {
  const file=updateCheckFilePath(projectRoot);
  if(!fs.existsSync(file)){
    return {version:1,lastCheckedAt:null,nextCheckAt:null,intervalHours,providers:{}};
  }
  try{
    const parsed=JSON.parse(fs.readFileSync(file,'utf8')) as UpdateCheckState;
    if(parsed?.version===1&&parsed.providers&&typeof parsed.providers==='object'){
      return {
        version:1,
        lastCheckedAt:typeof parsed.lastCheckedAt==='string'&&Number.isFinite(Date.parse(parsed.lastCheckedAt))?parsed.lastCheckedAt:null,
        nextCheckAt:typeof parsed.nextCheckAt==='string'?parsed.nextCheckAt:null,
        intervalHours:typeof parsed.intervalHours==='number'&&Number.isFinite(parsed.intervalHours)?parsed.intervalHours:intervalHours,
        providers:parsed.providers,
      };
    }
  }catch{/* ignore corrupt cache */}
  return {version:1,lastCheckedAt:null,nextCheckAt:null,intervalHours,providers:{}};
}

export function saveUpdateCheckState(projectRoot:string,state:UpdateCheckState):void {
  atomicWriteJson(updateCheckFilePath(projectRoot),state);
}

export function isUpdateCheckDue(state:Pick<UpdateCheckState,'lastCheckedAt'>,intervalHours:number,nowMs:number=Date.now()):boolean {
  if(!state.lastCheckedAt)return true;
  const lastMs=Date.parse(state.lastCheckedAt);
  if(!Number.isFinite(lastMs))return true;
  if(lastMs>nowMs+60_000)return true;
  return nowMs-lastMs>=intervalHours*3_600_000;
}

export function inspectSandboxConformanceForSha(projectRoot:string,codexSha256:string|null):SandboxConformanceSummary[] {
  const qualRoot=path.join(projectRoot,'qualification-reports');
  return CODEX_SANDBOX_PROFILES.map(({profile,dir})=>{
    const fact=latestConformance(path.join(qualRoot,dir),profile);
    if(!fact){
      return {profile,passed:false,sameExecutable:false,createdAt:null};
    }
    return {
      profile,
      passed:fact.passed===true,
      sameExecutable:!!codexSha256&&fact.cliSha256===codexSha256,
      createdAt:fact.createdAt,
    };
  });
}

const USER_ONLY_REQUALIFY_RE=/SANDBOX_BACKEND_UNVERIFIED|SANDBOX_PROFILE_UNSUPPORTED|0xc0000142|STATUS_DLL_INIT_FAILED/i;

function isSameMajorMinorPatchSeries(previousVersion:string,observedVersion:string):boolean {
  const series=(v:string)=>/^(\d+\.\d+)\.\d+$/.exec(v)?.[1];
  return !!series(observedVersion)&&series(previousVersion)===series(observedVersion)&&compareVersions(observedVersion,previousVersion)>=0;
}

export function patchQualificationPending(config:Config,registry:VersionRegistry,provider:VersionedProvider,observed:Candidate):boolean {
  if(provider==='codex'||config.providerVersions.policy!=='auto-qualified'||!observed.version||!observed.sha256)return false;
  const version=observed.version,sha256=observed.sha256;
  const slot=registry.providers[provider];
  const required=REQUIRED_NATIVE_SURFACES[provider].surfaces;
  if(!slot||slot.rejected.some(q=>q.version===version&&q.sha256===sha256)||
    slot.qualified.some(q=>q.version===version&&q.sha256===sha256))return false;
  const previous=slot.qualified.filter(q=>!q.revoked&&required.every(s=>q.surfaces.includes(s)))
    .sort((a,b)=>compareVersions(b.version,a.version))[0];
  return !!previous&&isSameMajorMinorPatchSeries(previous.version,version);
}

function rejectedPatchReason(registry:VersionRegistry,provider:VersionedProvider,observed:Candidate):string|null {
  if(provider==='codex'||!observed.version||!observed.sha256)return null;
  const slot=registry.providers[provider];
  const rejected=slot?.rejected.find(q=>q.version===observed.version&&q.sha256===observed.sha256);
  return rejected?.reason??null;
}

export async function autoQualifyInstalledPatchDetailed(
  project:string,config:Config,provider:VersionedProvider,observed:Candidate,
  options:{now?:()=>number;signal?:AbortSignal;runner?:typeof runProcess;onProgress?:(message:string)=>void}={},
):Promise<AutoRequalifyResult> {
  const base={provider,version:observed.version,sha256:observed.sha256};
  const registry=loadRegistry(project);
  const label=providerDisplayNameTr(provider);

  if(!patchQualificationPending(config,registry,provider,observed)){
    const priorRejection=rejectedPatchReason(registry,provider,observed);
    if(priorRejection){
      return {
        ...base,
        status:'failed',
        code:'PROVIDER_REQUALIFY_FAILED',
        reason:priorRejection,
        message:t("updates.1", { p0: label, p1: observed.version, p2: priorRejection }),
        command:`npm start -- updates verify ${provider}`,
      };
    }
    return {...base,status:'not-needed',code:null,reason:null,message:null,command:null};
  }

  options.onProgress?.(t("updates.2", { p0: label, p1: observed.version }));
  const report=await qualifyProvider({
    project,config,qualifier:QUALIFIERS[provider],executable:observed.executable,expected:observed,
    record:true,now:new Date(options.now?.()??Date.now()),signal:options.signal,runner:options.runner,
  });
  if(report.outcome==='qualified'){
    return {
      ...base,
      status:'qualified',
      code:null,
      reason:null,
      message:t("updates.3", { p0: label, p1: observed.version }),
      command:null,
    };
  }
  const failed=report.checks.filter(c=>!c.passed).map(c=>[c.id,c.code].filter(Boolean).join('/'));
  const reason=failed.join(', ')||report.outcome;
  const verifyCmd=`npm start -- updates verify ${provider}`;
  if(USER_ONLY_REQUALIFY_RE.test(reason)){
    return {
      ...base,
      status:'needs-user-requalify',
      code:'NEEDS_USER_REQUALIFY',
      reason,
      message:t("updates.4", { p0: label, p1: observed.version, p2: verifyCmd }),
      command:verifyCmd,
    };
  }
  return {
    ...base,
    status:'failed',
    code:'PROVIDER_REQUALIFY_FAILED',
    reason,
    message:t("updates.1", { p0: label, p1: observed.version, p2: reason }),
    command:verifyCmd,
  };
}

export async function autoQualifyInstalledPatch(
  project:string,config:Config,provider:VersionedProvider,observed:Candidate,
  options:{now?:()=>number;signal?:AbortSignal;runner?:typeof runProcess;onProgress?:(message:string)=>void}={},
):Promise<string|null> {
  const res=await autoQualifyInstalledPatchDetailed(project,config,provider,observed,options);
  if(res.status==='not-needed')return null;
  if(res.status==='qualified')return res.message;
  if(res.status==='needs-user-requalify')return res.message;
  return t("updates.5", { p0: provider, p1: observed.version, p2: res.reason??'PROVIDER_REQUALIFY_FAILED' });
}

export async function requalifyInstalledPatches(
  project:string,
  config:Config,
  options:{now?:()=>number;signal?:AbortSignal;runner?:typeof runProcess;onProgress?:(message:string)=>void;scratch?:string}={},
):Promise<Record<'claude'|'antigravity',AutoRequalifyResult>> {
  const ownedScratch=!options.scratch;
  const cacheDir=path.join(project,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=options.scratch??fs.mkdtempSync(path.join(cacheDir,'patch-requalify-'));
  try{
    const claudeObs=await observeExecutable(config.executables.claude,scratch,{runner:options.runner,signal:options.signal});
    const agyObs=config.executables.antigravity
      ?await observeExecutable(config.executables.antigravity,scratch,{runner:options.runner,signal:options.signal})
      :{executable:'',version:null,sha256:null};
    const claude=await autoQualifyInstalledPatchDetailed(project,config,'claude',claudeObs,options);
    const antigravity=await autoQualifyInstalledPatchDetailed(project,config,'antigravity',agyObs,options);
    return {claude,antigravity};
  }finally{
    if(ownedScratch)fs.rmSync(scratch,{recursive:true,force:true});
  }
}

function buildProviderStatus(
  projectRoot:string,
  provider:VersionedProvider,
  executable:string,
  observed:{version:string|null;sha256:string|null},
  registry:VersionRegistry,
  latest:{version:string|null;ok:boolean;checkedAt:string}|null,
  checkedAt:string,
  config:Config,
):ProviderUpdateStatus {
  const req=REQUIRED_NATIVE_SURFACES[provider];
  const entry=observed.version&&observed.sha256
    ?registry.providers[provider]?.qualified.find(q=>q.version===observed.version&&q.sha256===observed.sha256&&!q.revoked)
    :undefined;
  const qualifiedSurfaces:Surface[]=entry?[...entry.surfaces]:[];
  const liveSurfaces:Surface[]=entry
    ?(entry.level==='live'?[...entry.surfaces]:(entry.liveSurfaces??[]).map(l=>l.surface))
    :[];

  const sandboxConformance=provider==='codex'
    ?inspectSandboxConformanceForSha(projectRoot,observed.sha256)
    :[];

  const hasOfflineSurfaces=!!observed.version&&!!observed.sha256&&
    req.surfaces.every(s=>isQualified(registry,provider,s,observed.version!,observed.sha256!,'offline'));
  const hasRequiredSurfaces=!!observed.version&&!!observed.sha256&&
    req.surfaces.every(s=>isQualified(registry,provider,s,observed.version!,observed.sha256!,req.level));
  const requiredSandboxOk=provider!=='codex'||CODEX_SANDBOX_PROFILES
    .filter(p=>p.requiredForPreflight)
    .every(p=>{
      const hit=sandboxConformance.find(c=>c.profile===p.profile);
      return !!hit&&hit.passed&&hit.sameExecutable;
    });

  const brokenInstall=!observed.version||!observed.sha256;
  const savedRollback=loadRollbackTargets(projectRoot)[provider]??null;
  const latestQualifiedPrev=registry.providers[provider]?.qualified
    .filter(q=>!q.revoked)
    .at(-1);
  const rollbackVersion=savedRollback?.previousVersion??latestQualifiedPrev?.version??null;
  const supportsVersionPin=provider!=='antigravity';
  const rollbackCommand=savedRollback?.rollbackCommand??(rollbackVersion?rollbackCommandFor(provider,executable,rollbackVersion):null);

  const awaitingLiveSmoke=provider==='codex'&&!brokenInstall&&
    hasOfflineSurfaces&&requiredSandboxOk&&!hasRequiredSurfaces;
  const unqualifiedInstalled=brokenInstall||(!hasOfflineSurfaces||!requiredSandboxOk);
  const needsUserRequalify=provider==='codex'&&!brokenInstall&&unqualifiedInstalled;
  const userRequalifyCommand=needsUserRequalify?'npm start -- updates verify codex':null;

  const latestVersion=latest?.version??null;
  const latestCheckOk=latest?.ok??false;
  const updateAvailable=!brokenInstall&&!!latestVersion&&compareVersions(latestVersion,observed.version!)>0;

  let notice:string|null=null;
  if(brokenInstall){
    notice=t('updates.brokenInstall',{provider,rollback:rollbackCommand?` (${rollbackCommand})`:''});
  }else if(needsUserRequalify){
    notice=t("updates.6", { p0: provider, p1: observed.version, p2: userRequalifyCommand });
  }else if(unqualifiedInstalled){
    const rejected=registry.providers[provider]?.rejected.find(q=>q.version===observed.version&&q.sha256===observed.sha256);
    notice=patchQualificationPending(config,registry,provider,{executable,...observed})
      ?t("updates.7", { p0: provider, p1: observed.version })
      :t("updates.8", { p0: provider, p1: observed.version, p2: rejected?' ('+rejected.reason+')':'' });
  }else if(awaitingLiveSmoke){
    notice=t("updates.9", { p0: provider, p1: observed.version });
  }else if(updateAvailable){
    notice=t("updates.10", { p0: provider, p1: observed.version, p2: latestVersion });
  }else if(latest&&!latest.ok&&releaseSourceLabel(provider)){
    notice=t("updates.11", { p0: provider, p1: observed.version });
  }

  return {
    provider,
    executable,
    installedVersion:observed.version,
    installedSha256:observed.sha256,
    latestVersion,
    latestCheckOk,
    latestSource:releaseSourceLabel(provider),
    checkedAt:latest?.checkedAt??checkedAt,
    updateAvailable,
    brokenInstall,
    unqualifiedInstalled,
    needsUserRequalify,
    userRequalifyCommand,
    awaitingLiveSmoke,
    rollbackVersion,
    rollbackCommand,
    supportsVersionPin,
    qualifiedSurfaces,
    requiredSurfaces:[...req.surfaces],
    liveSurfaces,
    requiredLevel:req.level,
    sandboxConformance,
    notice,
  };
}

/**
 * Local-only inspection (zero network, zero disk writes).
 * Used by `GET /api/updates` and `updates status` so GET never has side effects.
 */
export async function inspectUpdateStatusLocal(
  projectRoot:string,
  config:Config,
  options:{runner?:typeof runProcess;now?:()=>number;signal?:AbortSignal;scratch?:string}={},
):Promise<UpdateCheckState> {
  const nowMs=options.now?options.now():Date.now();
  const nowIso=new Date(nowMs).toISOString();
  const intervalHours=config.updateCheck?.intervalHours??48;
  const cached=loadUpdateCheckState(projectRoot,intervalHours);
  const registry=loadRegistry(projectRoot);

  const ownedScratch=!options.scratch;
  const cacheDir=path.join(projectRoot,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=options.scratch??fs.mkdtempSync(path.join(cacheDir,'update-status-'));
  const providers:Partial<Record<VersionedProvider,ProviderUpdateStatus>>={};
  try{
    for(const provider of VERSIONED_PROVIDERS){
      const configuredExe=executableForVersionedProvider(config,provider);
      const exe=provider==='codex'&&(isTempNpmPath(configuredExe)||!fs.existsSync(configuredExe))
        ?(resolveCodexExecutableFromNpm(configuredExe)??configuredExe)
        :configuredExe;
      const observed=await observeExecutable(exe,scratch,{runner:options.runner,signal:options.signal});
      const prev=cached.providers[provider];
      const latest=prev
        ?{version:prev.latestVersion,ok:prev.latestCheckOk,checkedAt:prev.checkedAt}
        :null;
      providers[provider]=buildProviderStatus(projectRoot,provider,exe,observed,registry,latest,nowIso,config);
    }
  }finally{
    if(ownedScratch)fs.rmSync(scratch,{recursive:true,force:true});
  }

  return {
    version:1,
    lastCheckedAt:cached.lastCheckedAt,
    nextCheckAt:cached.lastCheckedAt
      ?new Date(Date.parse(cached.lastCheckedAt)+intervalHours*3_600_000).toISOString()
      :null,
    intervalHours,
    providers,
  };
}

export interface RunUpdateCheckOptions {
  force?:boolean;
  now?:()=>number;
  runner?:typeof runProcess;
  sources?:Partial<Record<VersionedProvider,ReleaseSource>>;
  discover?:(config:Config,opts:{scratch:string;signal?:AbortSignal;runner?:typeof runProcess})=>Promise<Record<'codex'|'claude'|'antigravity',ProviderDiscoveryResult>>;
  signal?:AbortSignal;
  checksCacheDir?:string;
  onProgress?:(message:string)=>void;
}

export interface RunUpdateCheckResult {
  ran:boolean;
  due:boolean;
  state:UpdateCheckState;
  catalog:ModelCatalogFile;
  notices:string[];
  autoEnabledModels:string[];
  unqualifiedProviders:VersionedProvider[];
}

/**
 * Runs the 48 h periodic (or forced) Host update + model discovery check.
 * Network is contacted ONLY for public release metadata in `sources`; no CLI is ever installed, updated or enabled.
 */
export async function runUpdateCheck(
  projectRoot:string,
  config:Config,
  options:RunUpdateCheckOptions={},
):Promise<RunUpdateCheckResult> {
  const nowMs=options.now?options.now():Date.now();
  const nowIso=new Date(nowMs).toISOString();
  const intervalHours=config.updateCheck?.intervalHours??48;
  const cached=loadUpdateCheckState(projectRoot,intervalHours);
  const due=isUpdateCheckDue(cached,intervalHours,nowMs);

  const refreshMetadata=options.force||due;
  if(!refreshMetadata&&config.providerVersions.policy!=='auto-qualified'){
    const catalog=loadModelCatalog(projectRoot,config,{now:options.now});
    const notices=Object.values(cached.providers)
      .map(p=>p?.notice)
      .filter((n):n is string=>typeof n==='string'&&n.length>0);
    const unqualifiedProviders=VERSIONED_PROVIDERS.filter(p=>cached.providers[p]?.unqualifiedInstalled===true);
    return {
      ran:false,
      due:false,
      state:cached,
      catalog,
      notices,
      autoEnabledModels:listAutoEnabledModels(catalog).map(m=>`${m.provider}/${m.model}`),
      unqualifiedProviders,
    };
  }

  const cacheDir=path.join(projectRoot,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=fs.mkdtempSync(path.join(cacheDir,'update-check-'));
  const checksDir=options.checksCacheDir??path.join(cacheDir,'provider-versions');
  const sources=options.sources??RELEASE_SOURCES;
  const checker=new UpdateChecks(checksDir,sources,()=>nowMs);
  const providers:Partial<Record<VersionedProvider,ProviderUpdateStatus>>={};

  try{
    for(const provider of VERSIONED_PROVIDERS){
      const configuredExe=executableForVersionedProvider(config,provider);
      const exe=provider==='codex'&&(isTempNpmPath(configuredExe)||!fs.existsSync(configuredExe))
        ?(resolveCodexExecutableFromNpm(configuredExe)??configuredExe)
        :configuredExe;
      const observed=await observeExecutable(exe,scratch,{runner:options.runner,signal:options.signal});
      const requalify=await autoQualifyInstalledPatchDetailed(projectRoot,config,provider,observed,options);
      const qualification=requalify.status==='not-needed'?null
        :requalify.status==='qualified'||requalify.status==='needs-user-requalify'?requalify.message
        :t("updates.5", { p0: provider, p1: observed.version, p2: requalify.reason??'PROVIDER_REQUALIFY_FAILED' });
      const previous=cached.providers[provider];
      // When forced, use freshnessMs=0 so we fetch fresh metadata; otherwise use intervalHours.
      const info=refreshMetadata&&sources[provider]
        ?await checker.refresh(provider,{freshnessMs:options.force?0:intervalHours*3_600_000,retryMs:0,signal:options.signal})
        :null;
      providers[provider]=buildProviderStatus(
        projectRoot,
        provider,
        exe,
        observed,
        loadRegistry(projectRoot),
        info?{version:info.latestVersion,ok:info.ok,checkedAt:info.checkedAt}:
          previous?{version:previous.latestVersion,ok:previous.latestCheckOk,checkedAt:previous.checkedAt}:null,
        nowIso,
        config,
      );
      if(requalify.status==='needs-user-requalify'){
        providers[provider]!.needsUserRequalify=true;
        providers[provider]!.userRequalifyCommand=requalify.command;
      }
      if(qualification)providers[provider]!.notice=qualification;
    }

    if(!refreshMetadata){
      const catalog=loadModelCatalog(projectRoot,config,{now:options.now});
      const state={...cached,providers};
      saveUpdateCheckState(projectRoot,state);
      return {ran:false,due:false,state,catalog,
        notices:Object.values(providers).flatMap(p=>p.notice?[p.notice]:[]),
        autoEnabledModels:listAutoEnabledModels(catalog).map(m=>`${m.provider}/${m.model}`),
        unqualifiedProviders:VERSIONED_PROVIDERS.filter(p=>providers[p]?.unqualifiedInstalled===true)};
    }

    const discovered=await (options.discover??discoverAllProviderModels)(config,{
      scratch,
      signal:options.signal,
      runner:options.runner,
    });
    const syncRes=syncDiscoveredModels(projectRoot,config,{
      codex:{ok:discovered.codex.ok,models:discovered.codex.models,note:discovered.codex.note},
      claude:{ok:discovered.claude.ok,models:discovered.claude.models,note:discovered.claude.note},
      'antigravity-gemini':{
        ok:discovered.antigravity.ok,
        models:discovered.antigravity.models.filter(m=>m.provider==='antigravity-gemini'),
        note:discovered.antigravity.note,
      },
      'antigravity-claude':{
        ok:discovered.antigravity.ok,
        models:discovered.antigravity.models.filter(m=>m.provider==='antigravity-claude'),
        note:discovered.antigravity.note,
      },
    },{now:options.now,persist:true});

    const nextCheckAt=new Date(nowMs+intervalHours*3_600_000).toISOString();
    const state:UpdateCheckState={
      version:1,
      lastCheckedAt:nowIso,
      nextCheckAt,
      intervalHours,
      providers,
    };
    saveUpdateCheckState(projectRoot,state);

    const notices:string[]=[];
    for(const provider of VERSIONED_PROVIDERS){
      const n=providers[provider]?.notice;
      if(n)notices.push(n);
    }
    const autoEnabledModels=listAutoEnabledModels(syncRes.catalog).map(m=>`${m.provider}/${m.model}`);
    const unqualifiedProviders=VERSIONED_PROVIDERS.filter(p=>providers[p]?.unqualifiedInstalled===true);

    return {
      ran:true,
      due,
      state,
      catalog:syncRes.catalog,
      notices,
      autoEnabledModels,
      unqualifiedProviders,
    };
  }finally{
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}

export function formatUpdateStatusTr(state:UpdateCheckState,catalog?:ModelCatalogFile):string {
  const lines:string[]=[
    t("updates.12", { p0: state.intervalHours, p1: formatLocalDateTime(state.lastCheckedAt), p2: formatLocalDateTime(state.nextCheckAt) }),
  ];
  for(const provider of VERSIONED_PROVIDERS){
    const p=state.providers[provider];
    if(!p){
      lines.push(t("updates.13", { p0: provider }));
      continue;
    }
    const shaShort=p.installedSha256?p.installedSha256.slice(0,12):t('common.none');
    const latest=p.latestVersion??(p.latestSource?t("cliUpdate.53"):t('common.unknown'));
    const surfText=p.qualifiedSurfaces.length?p.qualifiedSurfaces.join(','):t('common.none');
    const liveText=p.liveSurfaces.length?t("updates.14", { p0: p.liveSurfaces.join(',') }):'';
    const sbText=p.sandboxConformance.length
      ?' · sandbox: '+p.sandboxConformance.map(s=>`${s.profile}=${s.passed&&s.sameExecutable?t("ui.98"):t('updates.missing')}`).join(', ')
      :'';
    lines.push(t("updates.15", { p0: provider, p1: p.installedVersion??t('common.none'), p2: shaShort, p3: latest, p4: surfText, p5: liveText, p6: sbText }));
    if(p.notice)lines.push(t("updates.16", { p0: p.notice }));
  }
  if(catalog){
    const autoList=listAutoEnabledModels(catalog);
    if(autoList.length){
      lines.push(t("updates.17", { p0: autoList.map(m=>`${m.provider}/${m.model}`).join(', ') }));
    }
  }
  return lines.join('\n');
}

export function formatOvernightUpdateNoticesMd(state:UpdateCheckState|null,catalog:ModelCatalogFile|null):string[] {
  const lines:string[]=[];
  const cliNotices=state
    ?VERSIONED_PROVIDERS.map(p=>state.providers[p]?.notice).filter((n):n is string=>typeof n==='string'&&n.length>0)
    :[];
  const autoModels=listAutoEnabledModels(catalog);
  if(!cliNotices.length&&!autoModels.length)return [];
  lines.push(t("updates.18"), '');
  if(state?.lastCheckedAt){
    lines.push(t("updates.19", { p0: formatLocalDateTime(state.lastCheckedAt) }));
  }
  for(const n of cliNotices){
    lines.push(`- **CLI bildirimi:** ${n}`);
  }
  if(autoModels.length){
    lines.push(t("updates.20", { p0: autoModels.map(m=>`\`${m.provider}/${m.model}\``).join(', ') }));
  }
  lines.push('');
  return lines;
}
