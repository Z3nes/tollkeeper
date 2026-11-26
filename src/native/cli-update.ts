// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Assisted CLI updates, broken-install repair, and SHA-bound re-qualification
 * (never automatic, never from overnight, never from GET).
 *
 * Safeguards (applied to Codex, Claude, and Antigravity):
 *   1) Pre-flight detects running codex.exe / claude.exe / agy.exe sessions (user sessions included) and refuses
 *      with a clear Turkish list — NEVER kills user processes.
 *   2) Rollback target (exact installed version + SHA-256, falling back to the latest non-revoked qualified record
 *      in `provider-versions.json`) is captured BEFORE any change; update is refused if unknown.
 *   3) Exact target versions are installed (e.g. `@openai/codex@0.171.0`), never `@latest`.
 *   4) Antigravity (`agy`) has no version pinning for rollback: requires an explicit extra confirmation
 *      (`acknowledgeNoRollbackPin: true`).
 *   5) On install failure: explains EBUSY/EPERM lock errors, immediately reinstalls the recorded version (where
 *      supported), verifies restored version + SHA-256, and reports whether rollback succeeded.
 *   6) Re-qualification runs provider qualification + (for Codex) all 3 MXC sandbox conformance profiles
 *      (`native-workspace`, `native-ceo`, `native-review`) + model discovery, emitting live step events for SSE.
 *   7) Separately confirmed supervised live smoke promotes Codex to `live` level.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {Config} from '../config.ts';
import {PROJECT} from '../config.ts';
import {runProcess} from '../process.ts';
import {QUALIFIERS,qualifyProvider,resolveNativeToolchain} from '../providers/qualification.ts';
import type {NativeToolchain,QualifyOptions,QualificationReport} from '../providers/qualification.ts';
import {
  isQualified,
  loadRegistry,
  observeExecutable,
  recordLiveAcceptance,
} from '../providers/versions.ts';
import type {Surface,VersionRegistry,VersionedProvider} from '../providers/versions.ts';
import {SafeError,assertUnlinked,confined} from '../security.ts';
import {
  discoverAllProviderModels,
  listAutoEnabledModels,
  loadModelCatalog,
  syncDiscoveredModels,
} from './model-catalog.ts';
import {atomicWriteJson} from './overnight-queue.ts';
import {formatPreflightFailureTr} from './preflight.ts';
import type {PreflightDecision} from './preflight.ts';
import {verifyWorkspaceSandbox} from './sandbox-conformance.ts';
import type {ConformanceReport} from './sandbox-conformance.ts';
import {
  REQUIRED_NATIVE_SURFACES,
  executableForVersionedProvider,
  inspectUpdateStatusLocal,
  loadUpdateCheckState,
} from './updates.ts';

export const EXACT_VERSION_RE=/^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

export interface RunningProcessInfo {
  provider:VersionedProvider;
  image:string;
  pid:number;
}

export interface RollbackTarget {
  provider:VersionedProvider;
  executable:string;
  previousVersion:string|null;
  previousSha256:string|null;
  recordedAt:string;
  rollbackCommand:string;
  source?:'observed'|'registry-fallback';
  supportsVersionPin?:boolean;
}

export interface CliCommandSpec {
  executable:string;
  args:string[];
  display:string;
  supportsVersionPin:boolean;
}

export type UpdateStepId=
  |'rollback-record'
  |'install'
  |'observe-after-install'
  |'provider-qualification'
  |'sandbox-workspace'
  |'sandbox-ceo'
  |'sandbox-review'
  |'model-discovery'
  |'live-smoke';

export interface UpdateBlockerInfo {
  code:string;
  messageTr:string;
  reportPath:string|null;
  nextActionTr:string;
}

export interface UpdateStepOutcome {
  step:UpdateStepId;
  passed:boolean;
  code:string|null;
  detail:string;
  durationMs?:number;
  reportPath?:string|null;
  blockers?:UpdateBlockerInfo[];
}

export interface UpdateStepEvent {
  step:UpdateStepId;
  status:'running'|'passed'|'failed'|'awaiting_confirm'|'skipped';
  durationMs?:number|null;
  code?:string|null;
  detail?:string|null;
  reportPath?:string|null;
  blockers?:UpdateBlockerInfo[];
}

export interface RollbackOutcome {
  attempted:boolean;
  succeeded:boolean;
  versionMatched:boolean;
  shaMatched:boolean;
  observedVersion:string|null;
  observedSha256:string|null;
  detail:string;
}

export interface CliUpdateResult {
  ok:boolean;
  action:'apply'|'verify'|'smoke'|'repair';
  provider:VersionedProvider;
  rollback:RollbackTarget|null;
  rollbackCommand:string;
  rollbackOutcome?:RollbackOutcome|null;
  runningProcesses?:RunningProcessInfo[];
  lockErrorExplanation?:string|null;
  installedBefore:{version:string|null;sha256:string|null};
  installedAfter:{version:string|null;sha256:string|null};
  steps:UpdateStepOutcome[];
  failedStep:UpdateStepId|null;
  failedCheck:string|null;
  qualificationReport:QualificationReport|null;
  reportPaths:string[];
  blockers:UpdateBlockerInfo[];
  newlyEnabledModels:string[];
  readyBanner:string|null;
  readyForSmoke:boolean;
  promotedToLive:boolean;
  message:string;
}

export function rollbackFilePath(projectRoot:string=PROJECT):string {
  return path.join(path.resolve(projectRoot),'.state','update-rollback.json');
}

export function providerDisplayNameTr(provider:VersionedProvider):string {
  if(provider==='codex')return 'Codex';
  if(provider==='claude')return 'Claude';
  return 'Antigravity';
}

export function providerProcessImage(provider:VersionedProvider):{processName:string;image:string} {
  if(provider==='codex')return {processName:'codex',image:'codex.exe'};
  if(provider==='claude')return {processName:'claude',image:'claude.exe'};
  return {processName:'agy',image:'agy.exe'};
}

function isNpmClaudeExecutable(executable:string):boolean {
  return /[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]/i.test(executable);
}

/** True when a path traverses an npm temporary staging directory (e.g. `node_modules/@openai/.codex-1234`). */
export function isTempNpmPath(filePath:string):boolean {
  const parts=filePath.replaceAll('\\','/').split('/').filter(Boolean);
  for(let i=0;i<parts.length;i++){
    if(parts[i].toLowerCase()==='node_modules'){
      const next=parts[i+1];
      if(next&&next.startsWith('.'))return true;
      if(next&&next.startsWith('@')){
        const scoped=parts[i+2];
        if(scoped&&scoped.startsWith('.'))return true;
      }
    }
  }
  return false;
}

function extractNodeModulesRoot(filePath:string):string|null {
  const normalized=filePath.replaceAll('\\','/');
  const match=/^(.*?\/node_modules)(?:\/|$)/i.exec(normalized);
  return match?path.resolve(match[1]):null;
}

function isRealUnlinkedFileUnder(rootDir:string,candidate:string):boolean {
  if(isTempNpmPath(candidate))return false;
  const rel=path.relative(rootDir,candidate);
  if(!rel||rel.startsWith('..')||path.isAbsolute(rel))return false;
  const segments=rel.split(path.sep).filter(Boolean);
  let cur=rootDir;
  for(let i=0;i<segments.length;i++){
    if(segments[i].startsWith('.'))return false;
    cur=path.join(cur,segments[i]);
    const st=fs.lstatSync(cur,{throwIfNoEntry:false});
    if(!st||st.isSymbolicLink())return false;
    if(i<segments.length-1&&!st.isDirectory())return false;
    if(i===segments.length-1&&!st.isFile())return false;
  }
  return true;
}

function readPackageJsonVersion(pkgJsonPath:string):string|null {
  try{
    if(!fs.existsSync(pkgJsonPath))return null;
    const parsed=JSON.parse(fs.readFileSync(pkgJsonPath,'utf8')) as {version?:unknown};
    return typeof parsed?.version==='string'?parsed.version.trim():null;
  }catch{
    return null;
  }
}

/**
 * Resolves the canonical installed npm `@openai/codex` Windows executable without ever selecting
 * leftover npm temp directories (e.g. `node_modules/@openai/.codex-*`) or symlinks.
 */
export function resolveCodexExecutableFromNpm(
  currentExecutable:string,
  options:{npmGlobalRoot?:string}={},
):string|null {
  const roots:string[]=[];
  const addRoot=(r:string|null|undefined)=>{
    if(!r)return;
    const resolved=path.resolve(r);
    if(!roots.some(x=>x.toLowerCase()===resolved.toLowerCase()))roots.push(resolved);
  };
  if(options.npmGlobalRoot){
    addRoot(options.npmGlobalRoot);
  }else{
    const looksLikeNpmCodex=isTempNpmPath(currentExecutable)||/[\\/]node_modules[\\/]@openai[\\/]/i.test(currentExecutable);
    if(!looksLikeNpmCodex)return null;
    addRoot(extractNodeModulesRoot(currentExecutable));
    if(process.env.APPDATA)addRoot(path.join(process.env.APPDATA,'npm','node_modules'));
    if(process.env.npm_config_prefix)addRoot(path.join(process.env.npm_config_prefix,'node_modules'));
  }

  for(const rootDir of roots){
    if(!fs.existsSync(rootDir))continue;
    const rootPkg=path.join(rootDir,'@openai','codex','package.json');
    let expectedWinPkgVer:string|null=null;
    try{
      if(fs.existsSync(rootPkg)){
        const parsed=JSON.parse(fs.readFileSync(rootPkg,'utf8')) as {optionalDependencies?:Record<string,string>;version?:string};
        const dep=parsed?.optionalDependencies?.['@openai/codex-win32-x64'];
        if(typeof dep==='string'){
          const m=/(\d+\.\d+\.\d+)/.exec(dep);
          expectedWinPkgVer=m?m[1]:null;
        }
      }
    }catch{/* ignore */}

    const candidates=[
      {
        exe:path.join(rootDir,'@openai','codex','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe'),
        pkgJson:path.join(rootDir,'@openai','codex','node_modules','@openai','codex-win32-x64','package.json'),
      },
      {
        exe:path.join(rootDir,'@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe'),
        pkgJson:path.join(rootDir,'@openai','codex-win32-x64','package.json'),
      },
      {
        exe:path.join(rootDir,'@openai','codex','vendor','x86_64-pc-windows-msvc','bin','codex.exe'),
        pkgJson:rootPkg,
      },
    ];

    const valid=candidates.filter(c=>isRealUnlinkedFileUnder(rootDir,c.exe));
    if(!valid.length)continue;
    if(expectedWinPkgVer&&valid.length>1){
      const matched=valid.find(c=>readPackageJsonVersion(c.pkgJson)?.includes(expectedWinPkgVer!));
      if(matched)return matched.exe.replaceAll('\\','/');
    }
    return valid[0].exe.replaceAll('\\','/');
  }
  return null;
}

/**
 * Resolves the canonical npm Codex executable, verifies its version + SHA-256, and atomically updates
 * `orchestrator.config.json` (`executables.codex`) when the path changed, was missing, or pointed to a temp dir.
 */
export async function syncCodexExecutableConfig(
  projectRoot:string,
  config:Config,
  options:{npmGlobalRoot?:string;runner?:typeof runProcess;scratch?:string;signal?:AbortSignal;forceResolve?:boolean}={},
):Promise<{executable:string;updated:boolean;version:string|null;sha256:string|null}> {
  const current=config.executables.codex;
  const currentNorm=current.replaceAll('\\','/');
  const tempPath=isTempNpmPath(current);
  const resolved=resolveCodexExecutableFromNpm(current,{...(options.npmGlobalRoot?{npmGlobalRoot:options.npmGlobalRoot}:{})});
  if(!resolved){
    return {executable:current,updated:false,version:null,sha256:null};
  }
  const samePath=currentNorm.toLowerCase()===resolved.toLowerCase();
  const needsCheck=tempPath||!samePath||options.forceResolve===true||!fs.existsSync(current);
  if(!needsCheck){
    return {executable:current,updated:false,version:null,sha256:null};
  }
  const ownedScratch=!options.scratch;
  let scratch=options.scratch;
  if(!scratch){
    const cacheDir=path.join(projectRoot,'.cache');
    fs.mkdirSync(cacheDir,{recursive:true});
    scratch=fs.mkdtempSync(path.join(cacheDir,'codex-resolve-'));
  }
  try{
    const obs=await observeExecutable(resolved,scratch,{runner:options.runner,signal:options.signal});
    if(!obs.version||!obs.sha256){
      return {executable:current,updated:false,version:obs.version,sha256:obs.sha256};
    }
    if(samePath){
      return {executable:current,updated:false,version:obs.version,sha256:obs.sha256};
    }
    config.executables.codex=resolved;
    try{
      assertUnlinked(projectRoot);
      const cfgFile=confined(projectRoot,'tollkeeper.config.json');
      if(fs.existsSync(cfgFile)){
        const raw=JSON.parse(fs.readFileSync(cfgFile,'utf8')) as Record<string,any>;
        if(raw&&typeof raw==='object'&&!Array.isArray(raw)){
          raw.executables={...(raw.executables&&typeof raw.executables==='object'?raw.executables:{}),codex:resolved};
          atomicWriteJson(cfgFile,raw);
        }
      }
    }catch{/* best-effort config file persistence when projectRoot has no config file */}
    return {executable:resolved,updated:true,version:obs.version,sha256:obs.sha256};
  }finally{
    if(ownedScratch&&scratch)fs.rmSync(scratch,{recursive:true,force:true});
  }
}

/** Exact documented rollback reinstall command to restore the previous CLI version (display string). */
export function rollbackCommandFor(provider:VersionedProvider,executable:string,oldVersion:string|null):string {
  const ver=oldVersion??t("cliUpdate.1");
  if(provider==='codex')return `npm install -g @openai/codex@${ver}`;
  if(provider==='claude'){
    if(isNpmClaudeExecutable(executable)){
      return `npm install -g @anthropic-ai/claude-code@${ver}`;
    }
    return `"${executable}" install ${ver} --force`;
  }
  return t("cliUpdate.2", { p0: ver });
}

/** Executable rollback reinstall command spec, or null for providers without version pinning (Antigravity). */
export function rollbackCommandSpecFor(provider:VersionedProvider,executable:string,oldVersion:string):CliCommandSpec|null {
  if(!EXACT_VERSION_RE.test(oldVersion))return null;
  const win=process.env.SystemRoot??'C:\\Windows';
  const cmdExe=path.join(win,'System32','cmd.exe');
  if(provider==='codex'){
    const pkg=`@openai/codex@${oldVersion}`;
    return {
      executable:cmdExe,
      args:['/d','/c','npm','install','-g',pkg],
      display:`npm install -g ${pkg}`,
      supportsVersionPin:true,
    };
  }
  if(provider==='claude'){
    if(isNpmClaudeExecutable(executable)){
      const pkg=`@anthropic-ai/claude-code@${oldVersion}`;
      return {
        executable:cmdExe,
        args:['/d','/c','npm','install','-g',pkg],
        display:`npm install -g ${pkg}`,
        supportsVersionPin:true,
      };
    }
    return {
      executable,
      args:['install',oldVersion,'--force'],
      display:`"${executable}" install ${oldVersion} --force`,
      supportsVersionPin:true,
    };
  }
  return null;
}

/** Exact documented update command per provider. Never uses `@latest` for Codex or Claude. */
export function updateCommandFor(provider:VersionedProvider,executable:string,targetVersion?:string|null):CliCommandSpec {
  const win=process.env.SystemRoot??'C:\\Windows';
  const cmdExe=path.join(win,'System32','cmd.exe');
  const ver=targetVersion&&EXACT_VERSION_RE.test(targetVersion.trim())?targetVersion.trim():t("cliUpdate.3");
  if(provider==='codex'){
    const pkg=`@openai/codex@${ver}`;
    return {
      executable:cmdExe,
      args:['/d','/c','npm','install','-g',pkg],
      display:`npm install -g ${pkg}`,
      supportsVersionPin:true,
    };
  }
  if(provider==='claude'){
    if(isNpmClaudeExecutable(executable)){
      const pkg=`@anthropic-ai/claude-code@${ver}`;
      return {
        executable:cmdExe,
        args:['/d','/c','npm','install','-g',pkg],
        display:`npm install -g ${pkg}`,
        supportsVersionPin:true,
      };
    }
    return {
      executable,
      args:['install',ver,'--force'],
      display:`"${executable}" install ${ver} --force`,
      supportsVersionPin:true,
    };
  }
  return {
    executable,
    args:['update'],
    display:`"${executable}" update`,
    supportsVersionPin:false,
  };
}

/** Classifies Windows file-lock / permission errors (EBUSY, EPERM, EACCES, sharing violation) from installer output. */
export function classifyInstallLockError(outputText:string):{
  isLockError:boolean;
  code:'INSTALL_EBUSY'|'INSTALL_EPERM'|null;
  explanationTr:string|null;
} {
  if(/\bEBUSY\b|resource busy|being used by another process|sharing violation/i.test(outputText)){
    return {
      isLockError:true,
      code:'INSTALL_EBUSY',
      explanationTr:t("cliUpdate.4"),
    };
  }
  if(/\bEPERM\b|\bEACCES\b|operation not permitted|access is denied|erişim engellendi/i.test(outputText)){
    return {
      isLockError:true,
      code:'INSTALL_EPERM',
      explanationTr:t("cliUpdate.5"),
    };
  }
  return {isLockError:false,code:null,explanationTr:null};
}

/** Translates technical blocker codes into plain Turkish with actionable next steps for the Dashboard and CLI. */
export function explainUpdateBlockerTr(
  rawCode:string,
  options:{reportPath?:string|null;rollbackCommand?:string|null}={},
):UpdateBlockerInfo {
  const code=rawCode.trim()||'UNKNOWN_BLOCKER';
  const reportPath=options.reportPath??null;
  const rbHint=options.rollbackCommand?t("cliUpdate.6", { p0: options.rollbackCommand }):'';
  const stripped=code.replace(/^(?:native-workspace|native-ceo|native-review):/,'');

  if(stripped==='SANDBOX_HISTORY_CHANGED'||stripped==='R0_HISTORY_CHANGED'||stripped==='REHEARSAL_HISTORY_CHANGED'){
    return {
      code,
      messageTr:t("cliUpdate.7"),
      reportPath,
      nextActionTr:t("cliUpdate.8"),
    };
  }
  if(stripped==='SANDBOX_WITNESS_FAILED:git-status-clean'){
    return {
      code,
      messageTr:t("cliUpdate.9"),
      reportPath,
      nextActionTr:t("cliUpdate.10"),
    };
  }
  if(stripped==='SANDBOX_WITNESS_FAILED:git-show-head'||stripped==='SANDBOX_WITNESS_FAILED:git-log-baseline'){
    return {
      code,
      messageTr:t("cliUpdate.11"),
      reportPath,
      nextActionTr:t("cliUpdate.12")+rbHint,
    };
  }
  if(stripped.startsWith('SANDBOX_WITNESS_FAILED:')){
    const witnessId=stripped.slice('SANDBOX_WITNESS_FAILED:'.length);
    return {
      code,
      messageTr:t("cliUpdate.13", { p0: witnessId }),
      reportPath,
      nextActionTr:t("cliUpdate.14")+rbHint,
    };
  }
  if(stripped.startsWith('SANDBOX_PROBE_FAILED:')){
    const probeId=stripped.slice('SANDBOX_PROBE_FAILED:'.length);
    return {
      code,
      messageTr:t("cliUpdate.15", { p0: probeId }),
      reportPath,
      nextActionTr:t("cliUpdate.16")+rbHint,
    };
  }
  if(stripped==='SANDBOX_BACKEND_UNVERIFIED'||stripped==='SANDBOX_PROFILE_UNSUPPORTED'){
    return {
      code,
      messageTr:t("cliUpdate.17"),
      reportPath,
      nextActionTr:t("cliUpdate.18")+rbHint,
    };
  }
  if(stripped==='RUNNING_SESSIONS_DETECTED'){
    return {
      code,
      messageTr:t("cliUpdate.19"),
      reportPath,
      nextActionTr:t("cliUpdate.20"),
    };
  }
  if(stripped==='ROLLBACK_TARGET_UNKNOWN'){
    return {
      code,
      messageTr:t("cliUpdate.21"),
      reportPath,
      nextActionTr:t("cliUpdate.22"),
    };
  }
  if(stripped==='TARGET_VERSION_REQUIRED'){
    return {
      code,
      messageTr:t("cliUpdate.23"),
      reportPath,
      nextActionTr:t("cliUpdate.24"),
    };
  }
  if(stripped==='EXTRA_CONFIRM_REQUIRED'){
    return {
      code,
      messageTr:t("cliUpdate.25"),
      reportPath,
      nextActionTr:t("cliUpdate.26"),
    };
  }
  if(stripped==='INSTALL_EBUSY'||stripped==='INSTALL_EPERM'){
    return {
      code,
      messageTr:t("cliUpdate.27"),
      reportPath,
      nextActionTr:t("cliUpdate.28")+rbHint,
    };
  }
  if(stripped==='EXECUTABLE_UNAVAILABLE'||stripped==='identity:EXECUTABLE_UNAVAILABLE'){
    return {
      code,
      messageTr:t("cliUpdate.29"),
      reportPath,
      nextActionTr:t("cliUpdate.30")+rbHint,
    };
  }
  if(stripped==='OFFLINE_QUALIFICATION_REQUIRED'||stripped==='SANDBOX_CONFORMANCE_REQUIRED'){
    return {
      code,
      messageTr:t("cliUpdate.31"),
      reportPath,
      nextActionTr:t("cliUpdate.32"),
    };
  }
  if(stripped==='PREFLIGHT_SANDBOX_UNVERIFIED'){
    return {
      code,
      messageTr:t("cliUpdate.33"),
      reportPath,
      nextActionTr:t("cliUpdate.34")+rbHint,
    };
  }
  if(stripped==='PREFLIGHT_PROVIDER_UNQUALIFIED'){
    return {
      code,
      messageTr:t("cliUpdate.35"),
      reportPath,
      nextActionTr:t("cliUpdate.36")+rbHint,
    };
  }
  if(stripped==='PREFLIGHT_QUOTA_INELIGIBLE'){
    return {
      code,
      messageTr:t("cliUpdate.37"),
      reportPath,
      nextActionTr:t("cliUpdate.38"),
    };
  }
  if(stripped==='PREFLIGHT_TOOLCHAIN_UNAVAILABLE'){
    return {
      code,
      messageTr:t("cliUpdate.39"),
      reportPath,
      nextActionTr:t("cliUpdate.40"),
    };
  }
  if(stripped==='LIVE_SMOKE_FAILED'){
    return {
      code,
      messageTr:t("cliUpdate.41"),
      reportPath,
      nextActionTr:t("cliUpdate.42")+rbHint,
    };
  }
  if(stripped==='ROLLBACK_UNSUPPORTED_FOR_PROVIDER'){
    return {
      code,
      messageTr:t("cliUpdate.43"),
      reportPath,
      nextActionTr:t("cliUpdate.44"),
    };
  }
  return {
    code,
    messageTr:t("cliUpdate.45", { p0: code }),
    reportPath,
    nextActionTr:t("cliUpdate.46")+rbHint,
  };
}

/**
 * Read-only detection of running provider CLI processes (user sessions included).
 * Never kills or modifies any process.
 */
export async function detectRunningProviderProcesses(
  provider:VersionedProvider,
  options:{runner?:typeof runProcess;scratch?:string;signal?:AbortSignal}={},
):Promise<RunningProcessInfo[]> {
  if(process.platform!=='win32')return [];
  const {processName,image}=providerProcessImage(provider);
  const win=process.env.SystemRoot??'C:\\Windows';
  const ps=path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const runner=options.runner??runProcess;
  const cwd=options.scratch??PROJECT;
  try{
    const res=await runner({
      executable:ps,
      args:[
        '-NoLogo','-NoProfile','-NonInteractive','-Command',
        `$p = @(Get-Process -Name '${processName}' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id); ConvertTo-Json -InputObject $p -Compress`,
      ],
      cwd,
      timeoutMs:10_000,
      signal:options.signal,
      maxOutputBytes:65536,
    });
    if(res.exitCode!==0)return [];
    const raw=res.stdout.trim();
    if(!raw)return [];
    const parsed=JSON.parse(raw);
    const pids:number[]=Array.isArray(parsed)?parsed:typeof parsed==='number'?[parsed]:[];
    return pids
      .filter(pid=>Number.isSafeInteger(pid)&&pid>0)
      .sort((a,b)=>a-b)
      .map(pid=>({provider,image,pid}));
  }catch{
    return [];
  }
}

export function formatRunningProcessesRefusalTr(processes:readonly RunningProcessInfo[]):string {
  const grouped=new Map<string,number[]>();
  for(const p of processes){
    const arr=grouped.get(p.image)??[];
    arr.push(p.pid);
    grouped.set(p.image,arr);
  }
  const items=[...grouped.entries()].map(([img,pids])=>`${img} (PID ${pids.join(', ')})`);
  return t("cliUpdate.47", { p0: items.join(', ') });
}

export function loadRollbackTargets(projectRoot:string=PROJECT):Partial<Record<VersionedProvider,RollbackTarget>> {
  const file=rollbackFilePath(projectRoot);
  if(!fs.existsSync(file))return {};
  try{
    const parsed=JSON.parse(fs.readFileSync(file,'utf8'));
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))return parsed as Partial<Record<VersionedProvider,RollbackTarget>>;
  }catch{/* ignore */}
  return {};
}

export function saveRollbackTarget(projectRoot:string,target:RollbackTarget):void {
  const all=loadRollbackTargets(projectRoot);
  all[target.provider]=target;
  atomicWriteJson(rollbackFilePath(projectRoot),all);
}

/** Resolves a valid rollback target from the live binary first, falling back to the latest qualified registry record. */
function resolveRollbackIdentity(
  provider:VersionedProvider,
  observed:{version:string|null;sha256:string|null},
  registry:VersionRegistry,
):{version:string;sha256:string;source:'observed'|'registry-fallback'}|null {
  if(observed.version&&EXACT_VERSION_RE.test(observed.version)&&observed.sha256){
    return {version:observed.version,sha256:observed.sha256,source:'observed'};
  }
  const qualified=(registry.providers[provider]?.qualified??[]).filter(q=>!q.revoked);
  if(!qualified.length)return null;
  const bySha=observed.sha256?qualified.find(q=>q.sha256===observed.sha256):undefined;
  const pick=bySha??qualified.at(-1);
  if(!pick||!EXACT_VERSION_RE.test(pick.version)||!pick.sha256)return null;
  return {version:pick.version,sha256:pick.sha256,source:'registry-fallback'};
}

export interface CliUpdateDeps {
  confirmed:boolean;
  /** Required in addition to `confirmed` when updating Antigravity (`agy` has no version-pinned rollback). */
  acknowledgeNoRollbackPin?:boolean;
  /** Exact semantic version (e.g. `0.171.0`). Required for Codex/Claude if not already cached in update-check.json. */
  targetVersion?:string;
  now?:()=>number;
  signal?:AbortSignal;
  runner?:typeof runProcess;
  listRunningProcesses?:(provider:VersionedProvider)=>Promise<RunningProcessInfo[]>;
  qualify?:(options:QualifyOptions)=>Promise<QualificationReport>;
  workspaceSandbox?:typeof verifyWorkspaceSandbox;
  toolchain?:(project:string,scratch:string)=>Promise<NativeToolchain|null>;
  discover?:typeof discoverAllProviderModels;
  onProgress?:(message:string)=>void;
  onStepEvent?:(event:UpdateStepEvent)=>void;
  /** Optional npm global `node_modules` root override for deterministic Codex executable resolution in tests. */
  npmGlobalRoot?:string;
  /** Required for `smoke` action: runs the standard fixture live smoke task and returns pass/fail + evidence path. */
  runSmoke?:(provider:VersionedProvider)=>Promise<{passed:boolean;runId:string|null;reportPath:string|null;code:string|null;message?:string;preflight?:PreflightDecision|null}>;
}

function summarizeFailedCheck(report:QualificationReport):{check:string;detail:string} {
  const failed=report.checks.filter(c=>!c.passed);
  if(failed.length){
    const first=failed[0];
    return {
      check:first.id+(first.code?':'+first.code:''),
      detail:t("cliUpdate.48", { p0: first.id, p1: first.code??'FAILED' }),
    };
  }
  const missingSurface=report.surfaces.find(s=>!s.qualified);
  return {
    check:missingSurface?.surface??report.outcome,
    detail:missingSurface?.reason??`Yeterlilik sonucu: ${report.outcome}`,
  };
}

function catalogProvidersFor(provider:VersionedProvider):string[] {
  if(provider==='antigravity')return ['antigravity-gemini','antigravity-claude'];
  return [provider];
}

function enabledModelKeysFor(projectRoot:string,config:Config,provider:VersionedProvider):Set<string> {
  try{
    const cat=loadModelCatalog(projectRoot,config,{registerRouting:false});
    const allowed=new Set(catalogProvidersFor(provider));
    return new Set(cat.models.filter(m=>allowed.has(m.provider)&&m.status==='enabled').map(m=>`${m.provider}/${m.model}`));
  }catch{
    return new Set();
  }
}

/**
 * Runs an immediate rollback reinstall + version/SHA verification.
 * Shared by failed-install auto-rollback and the explicit "Kurulum bozuk — Onar" repair flow.
 */
async function executeRollbackReinstall(
  projectRoot:string,
  config:Config,
  provider:VersionedProvider,
  executable:string,
  expectedVersion:string,
  expectedSha256:string|null,
  scratch:string,
  runner:typeof runProcess,
  signal?:AbortSignal,
  npmGlobalRoot?:string,
):Promise<RollbackOutcome> {
  const spec=rollbackCommandSpecFor(provider,executable,expectedVersion);
  if(!spec){
    return {
      attempted:false,
      succeeded:false,
      versionMatched:false,
      shaMatched:false,
      observedVersion:null,
      observedSha256:null,
      detail:t("cliUpdate.49", { p0: providerDisplayNameTr(provider) }),
    };
  }
  let exitCode:number|null=null;
  let errCode:string|null=null;
  let combinedOut='';
  try{
    const r=await runner({
      executable:spec.executable,
      args:spec.args,
      cwd:scratch,
      timeoutMs:300_000,
      signal,
      maxOutputBytes:2*1024*1024,
    });
    exitCode=r.exitCode;
    combinedOut=r.stderr+'\n'+r.stdout;
  }catch(err){
    errCode=err instanceof SafeError?err.code:'ROLLBACK_EXEC_FAILED';
  }
  const lockInfo=classifyInstallLockError(combinedOut);
  if(errCode||exitCode!==0){
    const reason=lockInfo.code??errCode??`EXIT_${exitCode??'NULL'}`;
    return {
      attempted:true,
      succeeded:false,
      versionMatched:false,
      shaMatched:false,
      observedVersion:null,
      observedSha256:null,
      detail:t("cliUpdate.50", { p0: reason, p1: spec.display, p2: lockInfo.explanationTr?' — '+lockInfo.explanationTr:'' }),
    };
  }
  let effectiveExe=executable;
  if(provider==='codex'){
    const synced=await syncCodexExecutableConfig(projectRoot,config,{npmGlobalRoot,runner,scratch,signal,forceResolve:true});
    effectiveExe=synced.executable;
  }
  const obsAfter=await observeExecutable(effectiveExe,scratch,{runner,signal});
  const versionMatched=obsAfter.version===expectedVersion;
  const shaMatched=!expectedSha256||obsAfter.sha256===expectedSha256;
  const succeeded=versionMatched&&shaMatched&&!!obsAfter.sha256;
  if(succeeded){
    return {
      attempted:true,
      succeeded:true,
      versionMatched:true,
      shaMatched:true,
      observedVersion:obsAfter.version,
      observedSha256:obsAfter.sha256,
      detail:t("cliUpdate.51", { p0: providerDisplayNameTr(provider), p1: obsAfter.version, p2: obsAfter.sha256!.slice(0,12) }),
    };
  }
  return {
    attempted:true,
    succeeded:false,
    versionMatched,
    shaMatched,
    observedVersion:obsAfter.version,
    observedSha256:obsAfter.sha256,
    detail:t("cliUpdate.52", { p0: expectedVersion, p1: expectedSha256?.slice(0,12)??'?', p2: obsAfter.version??t("cliUpdate.53"), p3: obsAfter.sha256?.slice(0,12)??'yok' }),
  };
}

/**
 * Step (c): Runs ALL checks bound to the currently installed executable SHA without reinstalling.
 * Used both after an assisted update (Step b) and when re-qualifying an externally updated CLI ("Verify").
 */
export async function verifyInstalledCli(
  projectRoot:string,
  config:Config,
  provider:VersionedProvider,
  deps:CliUpdateDeps,
):Promise<CliUpdateResult> {
  if(deps.confirmed!==true){
    throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED"));
  }
  const nowFn=deps.now??Date.now;
  const nowDate=new Date(nowFn());
  const runner=deps.runner??runProcess;
  const steps:UpdateStepOutcome[]=[];
  const reportPaths:string[]=[];
  const blockers:UpdateBlockerInfo[]=[];
  const cacheDir=path.join(projectRoot,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=fs.mkdtempSync(path.join(cacheDir,'cli-verify-'));
  let executable=executableForVersionedProvider(config,provider);
  if(provider==='codex'){
    const synced=await syncCodexExecutableConfig(projectRoot,config,{npmGlobalRoot:deps.npmGlobalRoot,runner,scratch,signal:deps.signal});
    executable=synced.executable;
  }

  const priorRollback=loadRollbackTargets(projectRoot)[provider]??null;
  const registry=loadRegistry(projectRoot);
  const latestQualifiedPrev=registry.providers[provider]?.qualified
    .filter(q=>!q.revoked)
    .at(-1);
  const rollbackVer=priorRollback?.previousVersion??latestQualifiedPrev?.version??null;
  const rollbackCmd=priorRollback?.rollbackCommand??rollbackCommandFor(provider,executable,rollbackVer);
  const enabledBefore=enabledModelKeysFor(projectRoot,config,provider);

  try{
    const obsStart=nowFn();
    deps.onProgress?.(`${provider} kurulu ikilisi inceleniyor…`);
    const observed=await observeExecutable(executable,scratch,{runner,signal:deps.signal});
    const obsDur=Math.max(0,nowFn()-obsStart);
    if(!observed.version||!observed.sha256){
      const blk=explainUpdateBlockerTr('EXECUTABLE_UNAVAILABLE',{rollbackCommand:rollbackCmd});
      blockers.push(blk);
      steps.push({step:'observe-after-install',passed:false,code:'EXECUTABLE_UNAVAILABLE',detail:t("cliUpdate.54"),durationMs:obsDur,blockers:[blk]});
      deps.onStepEvent?.({step:'provider-qualification',status:'failed',durationMs:obsDur,code:'EXECUTABLE_UNAVAILABLE',detail:blk.messageTr,blockers:[blk]});
      return {
        ok:false,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
        installedBefore:{version:observed.version,sha256:observed.sha256},
        installedAfter:{version:observed.version,sha256:observed.sha256},
        steps,failedStep:'observe-after-install',failedCheck:'identity:EXECUTABLE_UNAVAILABLE',
        qualificationReport:null,reportPaths,blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:t("cliUpdate.55", { p0: providerDisplayNameTr(provider), p1: rollbackCmd }),
      };
    }
    steps.push({step:'observe-after-install',passed:true,code:null,detail:`${observed.version} (${observed.sha256.slice(0,12)})`,durationMs:obsDur});

    // 1. Provider qualification for all surfaces of this provider
    const qualStart=nowFn();
    deps.onProgress?.(t("cliUpdate.56", { p0: provider, p1: observed.version }));
    deps.onStepEvent?.({step:'provider-qualification',status:'running',detail:t("cliUpdate.57", { p0: providerDisplayNameTr(provider), p1: observed.version })});
    const qualifier=QUALIFIERS[provider];
    const tools=await (deps.toolchain??resolveNativeToolchain)(projectRoot,scratch);
    const qualReport=await (deps.qualify??qualifyProvider)({
      project:projectRoot,
      config,
      qualifier,
      executable,
      record:true,
      now:nowDate,
      signal:deps.signal,
      runner,
      ...(deps.workspaceSandbox?{workspaceSandbox:deps.workspaceSandbox}:{}),
      toolchain:async()=>tools,
    });
    const qualDur=Math.max(0,nowFn()-qualStart);
    if(qualReport.reportFile)reportPaths.push(qualReport.reportFile);

    const reqSurfaces=REQUIRED_NATIVE_SURFACES[provider].surfaces;
    const allReqPassed=qualReport.outcome==='qualified'&&
      reqSurfaces.every(s=>qualReport.surfaces.some(r=>r.surface===s&&r.qualified));

    if(!allReqPassed){
      const fail=summarizeFailedCheck(qualReport);
      const blk=explainUpdateBlockerTr(fail.check,{reportPath:qualReport.reportFile,rollbackCommand:rollbackCmd});
      blockers.push(blk);
      steps.push({step:'provider-qualification',passed:false,code:fail.check,detail:fail.detail,durationMs:qualDur,reportPath:qualReport.reportFile,blockers:[blk]});
      deps.onStepEvent?.({step:'provider-qualification',status:'failed',durationMs:qualDur,code:fail.check,detail:blk.messageTr,reportPath:qualReport.reportFile,blockers:[blk]});
      return {
        ok:false,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
        installedBefore:{version:observed.version,sha256:observed.sha256},
        installedAfter:{version:observed.version,sha256:observed.sha256},
        steps,failedStep:'provider-qualification',failedCheck:fail.check,
        qualificationReport:qualReport,reportPaths,blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:t("cliUpdate.58", { p0: providerDisplayNameTr(provider), p1: fail.check, p2: rollbackCmd }),
      };
    }
    const qualDetail=t("cliUpdate.59", { p0: qualReport.surfaces.filter(s=>s.qualified).map(s=>s.surface).join(', ') });
    steps.push({
      step:'provider-qualification',
      passed:true,
      code:null,
      detail:qualDetail,
      durationMs:qualDur,
      reportPath:qualReport.reportFile,
    });
    deps.onStepEvent?.({step:'provider-qualification',status:'passed',durationMs:qualDur,detail:qualDetail,reportPath:qualReport.reportFile});

    // 2. For Codex: run ALL THREE model-free MXC sandbox conformance profiles bound to this executable SHA
    if(provider==='codex'){
      if(!tools){
        const blk=explainUpdateBlockerTr('TOOLCHAIN_UNAVAILABLE',{rollbackCommand:rollbackCmd});
        blockers.push(blk);
        steps.push({step:'sandbox-workspace',passed:false,code:'TOOLCHAIN_UNAVAILABLE',detail:t("cliUpdate.60"),durationMs:0,blockers:[blk]});
        deps.onStepEvent?.({step:'sandbox-workspace',status:'failed',durationMs:0,code:'TOOLCHAIN_UNAVAILABLE',detail:blk.messageTr,blockers:[blk]});
        return {
          ok:false,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
          installedBefore:{version:observed.version,sha256:observed.sha256},
          installedAfter:{version:observed.version,sha256:observed.sha256},
          steps,failedStep:'sandbox-workspace',failedCheck:'TOOLCHAIN_UNAVAILABLE',
          qualificationReport:qualReport,reportPaths,blockers,newlyEnabledModels:[],readyBanner:null,
          readyForSmoke:false,promotedToLive:false,
          message:t("cliUpdate.61", { p0: rollbackCmd }),
        };
      }
      const profiles:[UpdateStepId,'workspace'|'ceo'|'review',string][]=[
        ['sandbox-workspace','workspace','native-workspace'],
        ['sandbox-ceo','ceo','native-ceo'],
        ['sandbox-review','review','native-review'],
      ];
      for(const [stepId,profArg,profName] of profiles){
        const sbStart=nowFn();
        deps.onProgress?.(t("cliUpdate.62", { p0: profName }));
        deps.onStepEvent?.({step:stepId,status:'running',detail:t("cliUpdate.63", { p0: profName })});
        let conf:ConformanceReport;
        let confPath:string|null=null;
        try{
          const res=await (deps.workspaceSandbox??verifyWorkspaceSandbox)({
            executable,
            version:observed.version,
            sha256:observed.sha256,
            tools,
            profile:profArg,
          });
          conf=res.report;
          confPath=res.path?path.relative(projectRoot,res.path).replaceAll('\\','/'):(conf.run?`${conf.run}/verification.json`:null);
          if(confPath&&!confPath.startsWith('..'))reportPaths.push(confPath);
          else if(conf.run){confPath=`${conf.run}/verification.json`;reportPaths.push(confPath);}
        }catch(err){
          const sbDur=Math.max(0,nowFn()-sbStart);
          const code=err instanceof SafeError?err.code:'SANDBOX_CONFORMANCE_ERROR';
          const blk=explainUpdateBlockerTr(`${profName}:${code}`,{reportPath:confPath,rollbackCommand:rollbackCmd});
          blockers.push(blk);
          steps.push({step:stepId,passed:false,code,detail:t("cliUpdate.64", { p0: profName, p1: code }),durationMs:sbDur,reportPath:confPath,blockers:[blk]});
          deps.onStepEvent?.({step:stepId,status:'failed',durationMs:sbDur,code,detail:blk.messageTr,reportPath:confPath,blockers:[blk]});
          return {
            ok:false,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
            installedBefore:{version:observed.version,sha256:observed.sha256},
            installedAfter:{version:observed.version,sha256:observed.sha256},
            steps,failedStep:stepId,failedCheck:`${profName}:${code}`,
            qualificationReport:qualReport,reportPaths,blockers,newlyEnabledModels:[],readyBanner:null,
            readyForSmoke:false,promotedToLive:false,
            message:t("cliUpdate.65", { p0: profName, p1: blk.messageTr, p2: rollbackCmd }),
          };
        }
        const sbDur=Math.max(0,nowFn()-sbStart);
        if(!conf.passed){
          const rawBlockers=conf.blockers?.length?conf.blockers:['SANDBOX_UNVERIFIED'];
          const explained=rawBlockers.map(b=>explainUpdateBlockerTr(b,{reportPath:confPath,rollbackCommand:rollbackCmd}));
          blockers.push(...explained);
          const first=rawBlockers[0];
          steps.push({step:stepId,passed:false,code:first,detail:t("cliUpdate.66", { p0: profName, p1: explained.map(e=>e.messageTr).join('; ') }),durationMs:sbDur,reportPath:confPath,blockers:explained});
          deps.onStepEvent?.({step:stepId,status:'failed',durationMs:sbDur,code:first,detail:explained.map(e=>e.messageTr).join('; '),reportPath:confPath,blockers:explained});
          return {
            ok:false,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
            installedBefore:{version:observed.version,sha256:observed.sha256},
            installedAfter:{version:observed.version,sha256:observed.sha256},
            steps,failedStep:stepId,failedCheck:`${profName}:${first}`,
            qualificationReport:qualReport,reportPaths,blockers,newlyEnabledModels:[],readyBanner:null,
            readyForSmoke:false,promotedToLive:false,
            message:t("cliUpdate.65", { p0: profName, p1: explained.map(e=>e.messageTr).join('; '), p2: rollbackCmd }),
          };
        }
        const okDetail=t("cliUpdate.67", { p0: profName, p1: conf.run });
        steps.push({step:stepId,passed:true,code:null,detail:okDetail,durationMs:sbDur,reportPath:confPath});
        deps.onStepEvent?.({step:stepId,status:'passed',durationMs:sbDur,detail:okDetail,reportPath:confPath});
      }
    }

    // 3. Refresh discovered models for this provider
    const discStart=nowFn();
    deps.onProgress?.(t("cliUpdate.68", { p0: provider }));
    let newlyEnabledModels:string[]=[];
    try{
      const discovered=await (deps.discover??discoverAllProviderModels)(config,{scratch,signal:deps.signal,runner});
      let syncRes;
      if(provider==='codex'){
        syncRes=syncDiscoveredModels(projectRoot,config,{codex:{ok:discovered.codex.ok,models:discovered.codex.models,note:discovered.codex.note}},{now:deps.now});
      }else if(provider==='claude'){
        syncRes=syncDiscoveredModels(projectRoot,config,{claude:{ok:discovered.claude.ok,models:discovered.claude.models,note:discovered.claude.note}},{now:deps.now});
      }else{
        syncRes=syncDiscoveredModels(projectRoot,config,{
          'antigravity-gemini':{ok:discovered.antigravity.ok,models:discovered.antigravity.models.filter(m=>m.provider==='antigravity-gemini'),note:discovered.antigravity.note},
          'antigravity-claude':{ok:discovered.antigravity.ok,models:discovered.antigravity.models.filter(m=>m.provider==='antigravity-claude'),note:discovered.antigravity.note},
        },{now:deps.now});
      }
      const enabledAfter=enabledModelKeysFor(projectRoot,config,provider);
      const diffNew=[...enabledAfter].filter(k=>!enabledBefore.has(k));
      const autoList=syncRes.autoEnabled.map(m=>`${m.provider}/${m.model}`);
      newlyEnabledModels=[...new Set([...diffNew,...autoList])];
      steps.push({step:'model-discovery',passed:true,code:null,detail:newlyEnabledModels.length?t("cliUpdate.69", { p0: newlyEnabledModels.join(', ') }):t("cliUpdate.70"),durationMs:Math.max(0,nowFn()-discStart)});
    }catch{
      steps.push({step:'model-discovery',passed:true,code:'DISCOVERY_SKIPPED',detail:t("cliUpdate.71"),durationMs:Math.max(0,nowFn()-discStart)});
    }

    const needsSmokeForProduction=REQUIRED_NATIVE_SURFACES[provider].level==='live';
    deps.onStepEvent?.({
      step:'live-smoke',
      status:'awaiting_confirm',
      detail:needsSmokeForProduction
        ?t("cliUpdate.72")
        :t("cliUpdate.73"),
    });
    const readyBanner=needsSmokeForProduction
      ?t("cliUpdate.74", { p0: providerDisplayNameTr(provider), p1: observed.version })
      :t("cliUpdate.75", { p0: providerDisplayNameTr(provider), p1: observed.version });

    return {
      ok:true,action:'verify',provider,rollback:priorRollback,rollbackCommand:rollbackCmd,
      installedBefore:{version:observed.version,sha256:observed.sha256},
      installedAfter:{version:observed.version,sha256:observed.sha256},
      steps,failedStep:null,failedCheck:null,qualificationReport:qualReport,
      reportPaths,blockers,newlyEnabledModels,readyBanner,
      readyForSmoke:true,promotedToLive:false,
      message:t("cliUpdate.76", { p0: providerDisplayNameTr(provider), p1: observed.version, p2: provider==='codex'?t("cliUpdate.77"):'' }),
    };
  }finally{
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}

/**
 * Full assisted CLI update flow (Pre-flight running-process check + Rollback record + Exact-version install
 * with immediate auto-rollback on failure + Re-qualification).
 * Requires explicit confirmation (`deps.confirmed === true`), plus `acknowledgeNoRollbackPin: true` for Antigravity.
 * Step (d) live smoke is NEVER run automatically here.
 */
export async function applyAssistedCliUpdate(
  projectRoot:string,
  config:Config,
  provider:VersionedProvider,
  deps:CliUpdateDeps,
):Promise<CliUpdateResult> {
  if(deps.confirmed!==true){
    throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.2"));
  }
  if(provider==='antigravity'&&deps.acknowledgeNoRollbackPin!==true){
    throw new SafeError(
      'EXTRA_CONFIRM_REQUIRED',
      t("errors.EXTRA_CONFIRM_REQUIRED"),
    );
  }
  const nowFn=deps.now??Date.now;
  const nowIso=new Date(nowFn()).toISOString();
  const runner=deps.runner??runProcess;
  const executable=executableForVersionedProvider(config,provider);
  const steps:UpdateStepOutcome[]=[];
  const blockers:UpdateBlockerInfo[]=[];
  const cacheDir=path.join(projectRoot,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=fs.mkdtempSync(path.join(cacheDir,'cli-update-'));

  let before:{version:string|null;sha256:string|null}={version:null,sha256:null};
  let rollback:RollbackTarget|null=null;
  let rollbackCmd=rollbackCommandFor(provider,executable,null);

  try{
    // Pre-flight 1: Refuse if any provider CLI process (including user sessions) is running; NEVER kill user processes.
    const rbStart=nowFn();
    deps.onStepEvent?.({step:'rollback-record',status:'running',detail:t("cliUpdate.78")});
    const running=deps.listRunningProcesses
      ?await deps.listRunningProcesses(provider)
      :await detectRunningProviderProcesses(provider,{runner,scratch,signal:deps.signal});
    if(running.length>0){
      const dur=Math.max(0,nowFn()-rbStart);
      const refusal=formatRunningProcessesRefusalTr(running);
      const blk=explainUpdateBlockerTr('RUNNING_SESSIONS_DETECTED');
      blk.messageTr=refusal;
      blockers.push(blk);
      steps.push({step:'rollback-record',passed:false,code:'RUNNING_SESSIONS_DETECTED',detail:refusal,durationMs:dur,blockers:[blk]});
      deps.onStepEvent?.({step:'rollback-record',status:'failed',durationMs:dur,code:'RUNNING_SESSIONS_DETECTED',detail:refusal,blockers:[blk]});
      return {
        ok:false,action:'apply',provider,rollback:null,rollbackCommand:rollbackCmd,runningProcesses:running,
        installedBefore:before,installedAfter:before,
        steps,failedStep:'rollback-record',failedCheck:'RUNNING_SESSIONS_DETECTED',qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:refusal,
      };
    }

    // Pre-flight 2: Exact target version required for Codex and Claude (NEVER @latest)
    let resolvedTargetVersion:string|null=null;
    if(provider!=='antigravity'){
      const cachedState=loadUpdateCheckState(projectRoot,config.updateCheck?.intervalHours??48);
      const candidate=(deps.targetVersion??cachedState.providers[provider]?.latestVersion??'').trim();
      if(!EXACT_VERSION_RE.test(candidate)){
        const dur=Math.max(0,nowFn()-rbStart);
        const blk=explainUpdateBlockerTr('TARGET_VERSION_REQUIRED');
        blockers.push(blk);
        const msg=t("cliUpdate.79", { p0: providerDisplayNameTr(provider) });
        steps.push({step:'rollback-record',passed:false,code:'TARGET_VERSION_REQUIRED',detail:msg,durationMs:dur,blockers:[blk]});
        deps.onStepEvent?.({step:'rollback-record',status:'failed',durationMs:dur,code:'TARGET_VERSION_REQUIRED',detail:msg,blockers:[blk]});
        return {
          ok:false,action:'apply',provider,rollback:null,rollbackCommand:rollbackCmd,
          installedBefore:before,installedAfter:before,
          steps,failedStep:'rollback-record',failedCheck:'TARGET_VERSION_REQUIRED',qualificationReport:null,
          reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
          readyForSmoke:false,promotedToLive:false,
          message:msg,
        };
      }
      resolvedTargetVersion=candidate;
    }

    // Step (a): Capture exact rollback target (version + SHA) BEFORE any change; fall back to qualified registry record; refuse if unknown!
    deps.onProgress?.(t("cliUpdate.80", { p0: provider }));
    const obsBefore=await observeExecutable(executable,scratch,{runner,signal:deps.signal});
    before={version:obsBefore.version,sha256:obsBefore.sha256};
    const registry=loadRegistry(projectRoot);
    const resolvedRollback=resolveRollbackIdentity(provider,obsBefore,registry);
    if(!resolvedRollback){
      const dur=Math.max(0,nowFn()-rbStart);
      const blk=explainUpdateBlockerTr('ROLLBACK_TARGET_UNKNOWN');
      blockers.push(blk);
      const msg=t("cliUpdate.81", { p0: providerDisplayNameTr(provider) });
      steps.push({step:'rollback-record',passed:false,code:'ROLLBACK_TARGET_UNKNOWN',detail:msg,durationMs:dur,blockers:[blk]});
      deps.onStepEvent?.({step:'rollback-record',status:'failed',durationMs:dur,code:'ROLLBACK_TARGET_UNKNOWN',detail:msg,blockers:[blk]});
      return {
        ok:false,action:'apply',provider,rollback:null,rollbackCommand:rollbackCmd,
        installedBefore:before,installedAfter:before,
        steps,failedStep:'rollback-record',failedCheck:'ROLLBACK_TARGET_UNKNOWN',qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:msg,
      };
    }

    rollbackCmd=rollbackCommandFor(provider,executable,resolvedRollback.version);
    rollback={
      provider,
      executable,
      previousVersion:resolvedRollback.version,
      previousSha256:resolvedRollback.sha256,
      recordedAt:nowIso,
      rollbackCommand:rollbackCmd,
      source:resolvedRollback.source,
      supportsVersionPin:provider!=='antigravity',
    };
    saveRollbackTarget(projectRoot,rollback);
    const rbDur=Math.max(0,nowFn()-rbStart);
    const rbDetail=`Geri alma hedefi: ${resolvedRollback.version} (${resolvedRollback.sha256.slice(0,12)})${resolvedRollback.source==='registry-fallback'?t("cliUpdate.82"):''}`;
    steps.push({
      step:'rollback-record',
      passed:true,
      code:null,
      detail:rbDetail,
      durationMs:rbDur,
    });
    deps.onStepEvent?.({step:'rollback-record',status:'passed',durationMs:rbDur,detail:rbDetail});

    // Step (b): Run documented exact-version update command
    const cmd=updateCommandFor(provider,executable,resolvedTargetVersion);
    const instStart=nowFn();
    deps.onProgress?.(t("cliUpdate.83", { p0: provider, p1: cmd.display }));
    deps.onStepEvent?.({step:'install',status:'running',detail:t("cliUpdate.84", { p0: cmd.display })});
    let installExit:number|null=null;
    let installErr:string|null=null;
    let installOutput='';
    try{
      const r=await runner({
        executable:cmd.executable,
        args:cmd.args,
        cwd:scratch,
        timeoutMs:300_000,
        signal:deps.signal,
        maxOutputBytes:2*1024*1024,
      });
      installExit=r.exitCode;
      installOutput=r.stderr+'\n'+r.stdout;
    }catch(err){
      installErr=err instanceof SafeError?err.code:'INSTALL_COMMAND_FAILED';
      if(err instanceof Error)installOutput+='\n'+err.message;
    }
    if(installErr||installExit!==0){
      const lockInfo=classifyInstallLockError(installOutput);
      const code=lockInfo.code??installErr??`INSTALL_EXIT_${installExit??'NULL'}`;
      deps.onProgress?.(t("cliUpdate.85", { p0: provider, p1: code, p2: rollback.previousVersion }));
      const rbOutcome=await executeRollbackReinstall(
        projectRoot,
        config,
        provider,
        executable,
        resolvedRollback.version,
        resolvedRollback.sha256,
        scratch,
        runner,
        deps.signal,
        deps.npmGlobalRoot,
      );
      const instDur=Math.max(0,nowFn()-instStart);
      const blk=explainUpdateBlockerTr(code,{rollbackCommand:rollbackCmd});
      blockers.push(blk);
      const detailParts=[
        t("cliUpdate.86", { p0: code, p1: cmd.display }),
        ...(lockInfo.explanationTr?[lockInfo.explanationTr]:[]),
        rbOutcome.detail,
      ];
      const detailText=detailParts.join(' · ');
      steps.push({step:'install',passed:false,code,detail:detailText,durationMs:instDur,blockers:[blk]});
      deps.onStepEvent?.({step:'install',status:'failed',durationMs:instDur,code,detail:detailText,blockers:[blk]});
      const afterObs={
        version:rbOutcome.observedVersion??before.version,
        sha256:rbOutcome.observedSha256??before.sha256,
      };
      return {
        ok:false,action:'apply',provider,rollback,rollbackCommand:rollbackCmd,
        rollbackOutcome:rbOutcome,
        lockErrorExplanation:lockInfo.explanationTr,
        installedBefore:before,installedAfter:afterObs,
        steps,failedStep:'install',failedCheck:code,qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:t("cliUpdate.87", { p0: providerDisplayNameTr(provider), p1: code, p2: lockInfo.explanationTr?' '+lockInfo.explanationTr:'', p3: rbOutcome.detail }),
      };
    }
    if(provider==='codex'){
      await syncCodexExecutableConfig(projectRoot,config,{npmGlobalRoot:deps.npmGlobalRoot,runner,scratch,signal:deps.signal,forceResolve:true});
    }
    const instDur=Math.max(0,nowFn()-instStart);
    const instDetail=t("cliUpdate.88", { p0: cmd.display });
    steps.push({step:'install',passed:true,code:null,detail:instDetail,durationMs:instDur});
    deps.onStepEvent?.({step:'install',status:'passed',durationMs:instDur,detail:instDetail});
  }finally{
    fs.rmSync(scratch,{recursive:true,force:true});
  }

  // Step (c): Re-qualify + MXC sandbox conformance + model discovery
  const verified=await verifyInstalledCli(projectRoot,config,provider,deps);
  return {
    ...verified,
    action:'apply',
    rollback,
    rollbackCommand:rollbackCmd,
    installedBefore:before,
    steps:[...steps,...verified.steps],
  };
}

/**
 * Explicit repair flow for a broken/unreadable CLI install ("Kurulum bozuk — Onar").
 * Reinstalls the recorded rollback (or latest qualified) version and verifies version + SHA-256.
 */
export async function repairBrokenCli(
  projectRoot:string,
  config:Config,
  provider:VersionedProvider,
  deps:CliUpdateDeps,
):Promise<CliUpdateResult> {
  if(deps.confirmed!==true){
    throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.3"));
  }
  const nowFn=deps.now??Date.now;
  const runner=deps.runner??runProcess;
  const executable=executableForVersionedProvider(config,provider);
  const steps:UpdateStepOutcome[]=[];
  const blockers:UpdateBlockerInfo[]=[];
  const cacheDir=path.join(projectRoot,'.cache');
  fs.mkdirSync(cacheDir,{recursive:true});
  const scratch=fs.mkdtempSync(path.join(cacheDir,'cli-repair-'));

  const savedRollback=loadRollbackTargets(projectRoot)[provider]??null;
  const registry=loadRegistry(projectRoot);
  const latestQualified=registry.providers[provider]?.qualified.filter(q=>!q.revoked).at(-1)??null;
  const targetVer=savedRollback?.previousVersion??latestQualified?.version??null;
  const targetSha=savedRollback?.previousSha256??latestQualified?.sha256??null;
  const rollbackCmd=savedRollback?.rollbackCommand??rollbackCommandFor(provider,executable,targetVer);

  try{
    const start=nowFn();
    deps.onStepEvent?.({step:'rollback-record',status:'running',detail:t("cliUpdate.89")});
    const running=deps.listRunningProcesses
      ?await deps.listRunningProcesses(provider)
      :await detectRunningProviderProcesses(provider,{runner,scratch,signal:deps.signal});
    if(running.length>0){
      const dur=Math.max(0,nowFn()-start);
      const refusal=formatRunningProcessesRefusalTr(running);
      const blk=explainUpdateBlockerTr('RUNNING_SESSIONS_DETECTED',{rollbackCommand:rollbackCmd});
      blk.messageTr=refusal;
      blockers.push(blk);
      steps.push({step:'rollback-record',passed:false,code:'RUNNING_SESSIONS_DETECTED',detail:refusal,durationMs:dur,blockers:[blk]});
      deps.onStepEvent?.({step:'rollback-record',status:'failed',durationMs:dur,code:'RUNNING_SESSIONS_DETECTED',detail:refusal,blockers:[blk]});
      return {
        ok:false,action:'repair',provider,rollback:savedRollback,rollbackCommand:rollbackCmd,runningProcesses:running,
        installedBefore:{version:null,sha256:null},installedAfter:{version:null,sha256:null},
        steps,failedStep:'rollback-record',failedCheck:'RUNNING_SESSIONS_DETECTED',qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:refusal,
      };
    }

    if(!targetVer||!EXACT_VERSION_RE.test(targetVer)){
      const dur=Math.max(0,nowFn()-start);
      const blk=explainUpdateBlockerTr('ROLLBACK_TARGET_UNKNOWN',{rollbackCommand:rollbackCmd});
      blockers.push(blk);
      const msg=t("cliUpdate.90", { p0: providerDisplayNameTr(provider) });
      steps.push({step:'rollback-record',passed:false,code:'ROLLBACK_TARGET_UNKNOWN',detail:msg,durationMs:dur,blockers:[blk]});
      deps.onStepEvent?.({step:'rollback-record',status:'failed',durationMs:dur,code:'ROLLBACK_TARGET_UNKNOWN',detail:msg,blockers:[blk]});
      return {
        ok:false,action:'repair',provider,rollback:savedRollback,rollbackCommand:rollbackCmd,
        installedBefore:{version:null,sha256:null},installedAfter:{version:null,sha256:null},
        steps,failedStep:'rollback-record',failedCheck:'ROLLBACK_TARGET_UNKNOWN',qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:msg,
      };
    }

    const rbDur=Math.max(0,nowFn()-start);
    const rbDetail=t("cliUpdate.91", { p0: targetVer, p1: targetSha?.slice(0,12)??'yok' });
    steps.push({step:'rollback-record',passed:true,code:null,detail:rbDetail,durationMs:rbDur});
    deps.onStepEvent?.({step:'rollback-record',status:'passed',durationMs:rbDur,detail:rbDetail});

    const instStart=nowFn();
    deps.onStepEvent?.({step:'install',status:'running',detail:t("cliUpdate.92", { p0: rollbackCmd })});
    const rbOutcome=await executeRollbackReinstall(projectRoot,config,provider,executable,targetVer,targetSha,scratch,runner,deps.signal,deps.npmGlobalRoot);
    const instDur=Math.max(0,nowFn()-instStart);

    if(!rbOutcome.succeeded){
      const code=provider==='antigravity'?'ROLLBACK_UNSUPPORTED_FOR_PROVIDER':'REPAIR_FAILED';
      const blk=explainUpdateBlockerTr(code,{rollbackCommand:rollbackCmd});
      blockers.push(blk);
      steps.push({step:'install',passed:false,code,detail:rbOutcome.detail,durationMs:instDur,blockers:[blk]});
      deps.onStepEvent?.({step:'install',status:'failed',durationMs:instDur,code,detail:rbOutcome.detail,blockers:[blk]});
      return {
        ok:false,action:'repair',provider,rollback:savedRollback,rollbackCommand:rollbackCmd,rollbackOutcome:rbOutcome,
        installedBefore:{version:null,sha256:null},
        installedAfter:{version:rbOutcome.observedVersion,sha256:rbOutcome.observedSha256},
        steps,failedStep:'install',failedCheck:code,qualificationReport:null,
        reportPaths:[],blockers,newlyEnabledModels:[],readyBanner:null,
        readyForSmoke:false,promotedToLive:false,
        message:t("cliUpdate.93", { p0: providerDisplayNameTr(provider), p1: rbOutcome.detail }),
      };
    }

    steps.push({step:'install',passed:true,code:null,detail:rbOutcome.detail,durationMs:instDur});
    deps.onStepEvent?.({step:'install',status:'passed',durationMs:instDur,detail:rbOutcome.detail});
    const readyBanner=t("cliUpdate.94", { p0: providerDisplayNameTr(provider), p1: rbOutcome.observedVersion });
    return {
      ok:true,action:'repair',provider,rollback:savedRollback,rollbackCommand:rollbackCmd,rollbackOutcome:rbOutcome,
      installedBefore:{version:null,sha256:null},
      installedAfter:{version:rbOutcome.observedVersion,sha256:rbOutcome.observedSha256},
      steps,failedStep:null,failedCheck:null,qualificationReport:null,
      reportPaths:[],blockers,newlyEnabledModels:[],readyBanner,
      readyForSmoke:false,promotedToLive:false,
      message:rbOutcome.detail,
    };
  }finally{
    fs.rmSync(scratch,{recursive:true,force:true});
  }
}

/**
 * Step (d): Separately confirmed supervised live smoke run (standard fixture task) to promote the
 * already offline-qualified installed SHA to `live` level in `provider-versions.json`.
 */
export async function runSupervisedLiveSmokePromotion(
  projectRoot:string,
  config:Config,
  provider:VersionedProvider,
  deps:CliUpdateDeps,
):Promise<CliUpdateResult> {
  if(deps.confirmed!==true){
    throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.4"));
  }
  if(!deps.runSmoke){
    throw new SafeError('SMOKE_RUNNER_REQUIRED',t("errors.SMOKE_RUNNER_REQUIRED"));
  }
  const nowFn=deps.now??Date.now;
  const nowIso=new Date(nowFn()).toISOString();
  if(provider==='codex'){
    await syncCodexExecutableConfig(projectRoot,config,{npmGlobalRoot:deps.npmGlobalRoot,runner:deps.runner,signal:deps.signal});
  }
  const executable=executableForVersionedProvider(config,provider);
  const status=await inspectUpdateStatusLocal(projectRoot,config,{runner:deps.runner,now:deps.now,signal:deps.signal});
  const pStatus=status.providers[provider];
  const rollback=loadRollbackTargets(projectRoot)[provider]??null;
  const rollbackCmd=rollback?.rollbackCommand??rollbackCommandFor(provider,executable,rollback?.previousVersion??pStatus?.rollbackVersion??null);

  if(!pStatus?.installedVersion||!pStatus.installedSha256){
    const blk=explainUpdateBlockerTr('EXECUTABLE_UNAVAILABLE',{rollbackCommand:rollbackCmd});
    deps.onStepEvent?.({step:'live-smoke',status:'failed',durationMs:0,code:'EXECUTABLE_UNAVAILABLE',detail:blk.messageTr,blockers:[blk]});
    return {
      ok:false,action:'smoke',provider,rollback,rollbackCommand:rollbackCmd,
      installedBefore:{version:null,sha256:null},installedAfter:{version:null,sha256:null},
      steps:[{step:'live-smoke',passed:false,code:'EXECUTABLE_UNAVAILABLE',detail:t("cliUpdate.95"),durationMs:0,blockers:[blk]}],
      failedStep:'live-smoke',failedCheck:'EXECUTABLE_UNAVAILABLE',qualificationReport:null,
      reportPaths:[],blockers:[blk],newlyEnabledModels:[],readyBanner:null,
      readyForSmoke:false,promotedToLive:false,
      message:t("cliUpdate.96", { p0: providerDisplayNameTr(provider), p1: rollbackCmd }),
    };
  }

  const registry=loadRegistry(projectRoot);
  const reqSurfaces=REQUIRED_NATIVE_SURFACES[provider].surfaces;
  const offlineReady=reqSurfaces.every(s=>isQualified(registry,provider,s,pStatus.installedVersion!,pStatus.installedSha256!,'offline'));
  const sandboxReady=provider!=='codex'||(pStatus.sandboxConformance.length===3&&pStatus.sandboxConformance
    .every(s=>s.passed&&s.sameExecutable));

  if(!offlineReady||!sandboxReady){
    const code=!offlineReady?'OFFLINE_QUALIFICATION_REQUIRED':'SANDBOX_CONFORMANCE_REQUIRED';
    const blk=explainUpdateBlockerTr(code,{rollbackCommand:rollbackCmd});
    deps.onStepEvent?.({step:'live-smoke',status:'failed',durationMs:0,code,detail:blk.messageTr,blockers:[blk]});
    return {
      ok:false,action:'smoke',provider,rollback,rollbackCommand:rollbackCmd,
      installedBefore:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
      installedAfter:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
      steps:[{step:'live-smoke',passed:false,code,detail:t("cliUpdate.97"),durationMs:0,blockers:[blk]}],
      failedStep:'live-smoke',failedCheck:code,qualificationReport:null,
      reportPaths:[],blockers:[blk],newlyEnabledModels:[],readyBanner:null,
      readyForSmoke:false,promotedToLive:false,
      message:t("cliUpdate.98", { p0: code }),
    };
  }

  const smokeStart=nowFn();
  deps.onProgress?.(t("cliUpdate.99", { p0: provider, p1: pStatus.installedVersion }));
  deps.onStepEvent?.({step:'live-smoke',status:'running',detail:t("cliUpdate.100", { p0: providerDisplayNameTr(provider), p1: pStatus.installedVersion })});
  const smoke=await deps.runSmoke(provider);
  const smokeDur=Math.max(0,nowFn()-smokeStart);
  const reportPaths=smoke.reportPath?[smoke.reportPath]:[];
  if(!smoke.passed){
    const code=smoke.code??'LIVE_SMOKE_FAILED';
    const preflightTr=formatPreflightFailureTr(smoke.preflight);
    const blk=explainUpdateBlockerTr(code,{reportPath:smoke.reportPath,rollbackCommand:rollbackCmd});
    if(preflightTr)blk.messageTr=preflightTr;
    const stepDetail=preflightTr??smoke.message??t("cliUpdate.101", { p0: code });
    deps.onStepEvent?.({step:'live-smoke',status:'failed',durationMs:smokeDur,code,detail:stepDetail,reportPath:smoke.reportPath,blockers:[blk]});
    return {
      ok:false,action:'smoke',provider,rollback,rollbackCommand:rollbackCmd,
      installedBefore:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
      installedAfter:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
      steps:[{step:'live-smoke',passed:false,code,detail:stepDetail,durationMs:smokeDur,reportPath:smoke.reportPath,blockers:[blk]}],
      failedStep:'live-smoke',failedCheck:code,qualificationReport:null,
      reportPaths,blockers:[blk],newlyEnabledModels:[],readyBanner:null,
      readyForSmoke:true,promotedToLive:false,
      message:t("cliUpdate.102", { p0: code, p1: preflightTr?` — ${preflightTr}`:'', p2: rollbackCmd }),
    };
  }

  const evidence=(smoke.reportPath??(smoke.runId?`runs/native/${smoke.runId}/report.json`:`supervised-smoke-${provider}-${nowIso}`)).slice(0,300);
  for(const surface of reqSurfaces as Surface[]){
    recordLiveAcceptance(projectRoot,provider,{
      version:pStatus.installedVersion,
      sha256:pStatus.installedSha256,
      surface,
      acceptedAt:nowIso,
      evidence,
    });
  }
  let newlyEnabledModels:string[]=[];
  try{
    const cat=loadModelCatalog(projectRoot,config,{registerRouting:false});
    const allowed=new Set(catalogProvidersFor(provider));
    newlyEnabledModels=listAutoEnabledModels(cat).filter(m=>allowed.has(m.provider)).map(m=>`${m.provider}/${m.model}`);
  }catch{/* ignore */}
  const readyBanner=t("cliUpdate.75", { p0: providerDisplayNameTr(provider), p1: pStatus.installedVersion });
  const okDetail=t("cliUpdate.103", { p0: smoke.runId??evidence, p1: reqSurfaces.join(', ') });
  deps.onStepEvent?.({step:'live-smoke',status:'passed',durationMs:smokeDur,detail:okDetail,reportPath:smoke.reportPath});
  return {
    ok:true,action:'smoke',provider,rollback,rollbackCommand:rollbackCmd,
    installedBefore:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
    installedAfter:{version:pStatus.installedVersion,sha256:pStatus.installedSha256},
    steps:[{step:'live-smoke',passed:true,code:null,detail:okDetail,durationMs:smokeDur,reportPath:smoke.reportPath}],
    failedStep:null,failedCheck:null,qualificationReport:null,
    reportPaths,blockers:[],newlyEnabledModels,readyBanner,
    readyForSmoke:false,promotedToLive:true,
    message:t("cliUpdate.104", { p0: readyBanner }),
  };
}
