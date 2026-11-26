// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Provider CLI version qualification, checked by the Host before a session is dispatched.
 *
 * Qualified versions are data (provider-versions.json), not constants in code. A version counts only when both its
 * version string and the SHA-256 of the executable match a non-revoked entry for the adapter surface being started.
 * Nothing here installs, downloads or activates anything, and no model, CEO or Worker can add an entry: the registry
 * is written only by a Host qualification run. An unknown or failed update check never blocks a qualified version.
 *
 * Kept apart on purpose: CLI version and qualification live here; models and efforts stay in routing.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {SafeError} from '../security.ts';
import {runProcess} from '../process.ts';

export const VERSIONED_PROVIDERS=['codex','claude','antigravity'] as const;
export type VersionedProvider=typeof VERSIONED_PROVIDERS[number];
/** An adapter surface is qualified separately: passing one says nothing about another. */
export const SURFACES=['toolless-exec','r0-dynamic-tools','native-exec','native-readonly','native-worker-hosttool'] as const;
export type Surface=typeof SURFACES[number];
/** offline: passed the model-free qualification checks. live: additionally proven by an accepted live run. */
export type QualificationLevel='offline'|'live';
export interface QualifiedVersion {version:string;sha256:string;surfaces:Surface[];level:QualificationLevel;qualifiedAt:string;evidence:string;revoked?:{at:string;reason:string};
  /** Surfaces of an offline entry that a later accepted live run proved, each with its own evidence. */
  liveSurfaces?:{surface:Surface;acceptedAt:string;evidence:string}[];}
export interface RejectedVersion {version:string;sha256:string;rejectedAt:string;reason:string;}
export interface VersionRegistry {schemaVersion:1;providers:Partial<Record<VersionedProvider,{qualified:QualifiedVersion[];rejected:RejectedVersion[]}>>;}
/** auto-qualified: the Host may prepare and activate versions that pass qualification. notify: report only. frozen: no checks. */
export type UpdatePolicy='auto-qualified'|'notify'|'frozen';
export interface Candidate {executable:string;version:string|null;sha256:string|null;}
export interface UpdateInfo {provider:VersionedProvider;ok:boolean;latestVersion:string|null;checkedAt:string;}
export type NoticeCode='unqualified-version-installed'|'newer-version-released'|'newer-version-rejected'|'update-check-failed';
export interface Notice {code:NoticeCode;version:string|null;}
export type BlockReason='EXECUTABLE_UNAVAILABLE'|'VERSION_UNQUALIFIED'|'VERSION_REJECTED'|'VERSION_REVOKED'|'HASH_MISMATCH'|'SURFACE_NOT_QUALIFIED'|'LEVEL_INSUFFICIENT';
/** Out-of-band work for the Host. Never performed inside the dispatch that reports it. */
export type PendingWork={kind:'qualify-installed'|'prepare-release'|'await-decision';version:string}|null;
export interface DispatchDecision {
  provider:VersionedProvider;surface:Surface;action:'start'|'blocked';reason:'QUALIFIED'|BlockReason;
  executable:string|null;version:string|null;sha256:string|null;
  notices:Notice[];pending:PendingWork;updateCheckDue:boolean;
}

const VERSION=/^\d{1,5}\.\d{1,5}\.\d{1,5}$/,SHA=/^[a-f0-9]{64}$/;
const invalid=(detail:string)=>new SafeError('VERSION_REGISTRY_INVALID',t("errors.VERSION_REGISTRY_INVALID")+detail);
export function compareVersions(a:string,b:string):number {
  const x=a.split('.').map(Number),y=b.split('.').map(Number);
  for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]<y[i]?-1:1;
  return 0;
}
const isDate=(v:unknown)=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const isText=(v:unknown,max:number)=>typeof v==='string'&&v.length>0&&v.length<=max;
/** Strict: an unknown provider, surface, field shape or duplicate version rejects the whole registry. */
export function parseRegistry(value:unknown):VersionRegistry {
  const v=value as any;
  if(!v||typeof v!=='object'||v.schemaVersion!==1||!v.providers||typeof v.providers!=='object'||Array.isArray(v.providers))throw invalid(t("versions.1"));
  const providers:VersionRegistry['providers']={};
  for(const [name,entry] of Object.entries(v.providers) as [string,any][]){
    if(!(VERSIONED_PROVIDERS as readonly string[]).includes(name)||!entry||!Array.isArray(entry.qualified)||!Array.isArray(entry.rejected))throw invalid(t("versions.2"));
    const seen=new Set<string>();
    const identity=(e:any)=>{
      if(!e||typeof e!=='object'||typeof e.version!=='string'||!VERSION.test(e.version)||typeof e.sha256!=='string'||!SHA.test(e.sha256))throw invalid(t("versions.3"));
      const key=e.version+'@'+e.sha256;if(seen.has(key))throw invalid(t("versions.4"));seen.add(key);
    };
    const qualified:QualifiedVersion[]=entry.qualified.map((e:any)=>{
      identity(e);
      if(!Array.isArray(e.surfaces)||!e.surfaces.length||new Set(e.surfaces).size!==e.surfaces.length||e.surfaces.some((s:unknown)=>!(SURFACES as readonly unknown[]).includes(s))||
        !['offline','live'].includes(e.level)||!isDate(e.qualifiedAt)||!isText(e.evidence,300))throw invalid(t("versions.5"));
      if(e.revoked!==undefined&&(!e.revoked||!isDate(e.revoked.at)||!isText(e.revoked.reason,300)))throw invalid(t("versions.6"));
      if(e.liveSurfaces!==undefined&&(!Array.isArray(e.liveSurfaces)||e.liveSurfaces.some((l:any)=>!l||!e.surfaces.includes(l.surface)||!isDate(l.acceptedAt)||!isText(l.evidence,300))||
        new Set(e.liveSurfaces.map((l:any)=>l.surface)).size!==e.liveSurfaces.length))throw invalid(t("versions.7"));
      return {version:e.version,sha256:e.sha256,surfaces:[...e.surfaces],level:e.level,qualifiedAt:e.qualifiedAt,evidence:e.evidence,...(e.revoked?{revoked:{at:e.revoked.at,reason:e.revoked.reason}}:{}),
        ...(e.liveSurfaces?.length?{liveSurfaces:e.liveSurfaces.map((l:any)=>({surface:l.surface,acceptedAt:l.acceptedAt,evidence:l.evidence}))}:{})};
    });
    const rejected:RejectedVersion[]=entry.rejected.map((e:any)=>{
      identity(e);if(!isDate(e.rejectedAt)||!isText(e.reason,300))throw invalid(t("versions.8"));
      return {version:e.version,sha256:e.sha256,rejectedAt:e.rejectedAt,reason:e.reason};
    });
    providers[name as VersionedProvider]={qualified,rejected};
  }
  return {schemaVersion:1,providers};
}
export const REGISTRY_FILE=path.join('.state','provider-versions.json');
export function registryFilePath(project:string):string {
  return path.join(project,REGISTRY_FILE);
}
/** A missing registry means nothing is qualified. It is never treated as "anything goes". */
export function loadRegistry(project:string):VersionRegistry {
  const file=registryFilePath(project);
  if(!fs.existsSync(file))return {schemaVersion:1,providers:{}};
  let value:unknown;try{value=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw invalid('JSON');}
  return parseRegistry(value);
}

export function hashExecutable(file:string,signal?:AbortSignal):Promise<string> {
  return new Promise((resolve,reject)=>{
    const hash=createHash('sha256'),stream=fs.createReadStream(file,{signal});
    stream.on('data',chunk=>hash.update(chunk));stream.on('error',reject);stream.on('end',()=>resolve(hash.digest('hex')));
  });
}
/**
 * What is actually installed at a path: `--version` plus the executable's own hash. CLI output is untrusted, so only a
 * strict version number is kept. A missing, unreadable or unparseable executable yields nulls, never an exception.
 */
export async function observeExecutable(executable:string,scratch:string,options:{signal?:AbortSignal;runner?:typeof runProcess}={}):Promise<Candidate> {
  const none:Candidate={executable,version:null,sha256:null};
  try{
    if(!path.isAbsolute(executable)||!fs.statSync(executable).isFile()||fs.lstatSync(executable).isSymbolicLink())return none;
    const sha256=await hashExecutable(executable,options.signal);
    const result=await (options.runner??runProcess)({executable,args:['--version'],cwd:scratch,timeoutMs:10000,signal:options.signal,maxOutputBytes:65536});
    const version=result.exitCode===0?(result.stdout+' '+result.stderr).match(/(?<![\d.])\d{1,5}\.\d{1,5}\.\d{1,5}(?!\.?\d)/)?.[0]??null:null;
    // The binary may have been replaced while it was being inspected; report it only if it is still the hashed file.
    return version&&await hashExecutable(executable,options.signal)===sha256?{executable,version,sha256}:{executable,version:null,sha256};
  }catch{return none;}
}

export interface DispatchInput {
  provider:VersionedProvider;surface:Surface;registry:VersionRegistry;candidates:Candidate[];
  update:UpdateInfo|null;policy:UpdatePolicy;now:number;freshnessMs:number;
  /** Defaults to offline: a version that passed model-free qualification may start. */
  minimumLevel?:QualificationLevel;
}
const levelOk=(q:QualifiedVersion,minimum:QualificationLevel,surface:Surface)=>minimum==='offline'||q.level==='live'||!!q.liveSurfaces?.some(l=>l.surface===surface);
/** The single admission rule shared by every caller: exact version, exact bytes, this surface, not revoked. */
export function isQualified(registry:VersionRegistry,provider:VersionedProvider|string,surface:Surface,version:string,sha256:string,minimumLevel:QualificationLevel='offline'):boolean {
  const entry=registry.providers[provider as VersionedProvider];
  return !!entry&&entry.qualified.some(q=>q.version===version&&q.sha256===sha256&&!q.revoked&&q.surfaces.includes(surface)&&levelOk(q,minimumLevel,surface));
}
/**
 * Pure pre-dispatch decision. A session may start only on an installed executable whose version and hash are qualified
 * for the surface; the newest such candidate wins. Update information only produces notices and out-of-band work.
 */
export function decideDispatch(input:DispatchInput):DispatchDecision {
  const {provider,surface,registry,policy}=input,minimum=input.minimumLevel??'offline',entry=registry.providers[provider]??{qualified:[],rejected:[]};
  const find=(c:Candidate)=>entry.qualified.find(q=>q.version===c.version&&q.sha256===c.sha256);
  const usable=input.candidates.filter(c=>{const q=c.version&&c.sha256?find(c):undefined;return !!q&&!q.revoked&&q.surfaces.includes(surface)&&levelOk(q,minimum,surface);})
    .sort((a,b)=>compareVersions(b.version!,a.version!));
  const chosen=usable[0]??null;
  const classify=(c:Candidate):BlockReason=>{
    if(!c.version||!c.sha256)return 'EXECUTABLE_UNAVAILABLE';
    const exact=find(c);
    if(exact)return exact.revoked?'VERSION_REVOKED':exact.surfaces.includes(surface)?'LEVEL_INSUFFICIENT':'SURFACE_NOT_QUALIFIED';
    if(entry.rejected.some(r=>r.version===c.version&&r.sha256===c.sha256))return 'VERSION_REJECTED';
    return entry.qualified.some(q=>q.version===c.version)?'HASH_MISMATCH':'VERSION_UNQUALIFIED';
  };
  // Most informative reason first when nothing is usable.
  const order:BlockReason[]=['HASH_MISMATCH','VERSION_REVOKED','VERSION_REJECTED','LEVEL_INSUFFICIENT','SURFACE_NOT_QUALIFIED','VERSION_UNQUALIFIED','EXECUTABLE_UNAVAILABLE'];
  const reasons=input.candidates.map(classify),blocked=order.find(r=>reasons.includes(r))??'EXECUTABLE_UNAVAILABLE';
  const notices:Notice[]=[];let pending:PendingWork=null,updateCheckDue=false;
  if(policy!=='frozen'){
    const newer=(v:string)=>!chosen||compareVersions(v,chosen.version!)>0;
    const installed=input.candidates.filter((c,i)=>reasons[i]==='VERSION_UNQUALIFIED'&&newer(c.version!)).sort((a,b)=>compareVersions(b.version!,a.version!))[0];
    if(installed){notices.push({code:'unqualified-version-installed',version:installed.version});pending={kind:policy==='notify'?'await-decision':'qualify-installed',version:installed.version!};}
    const update=input.update&&input.update.provider===provider?input.update:null,latest=update?.latestVersion&&VERSION.test(update.latestVersion)?update.latestVersion:null;
    if(update&&!update.ok)notices.push({code:'update-check-failed',version:null});
    if(update?.ok&&latest&&newer(latest)&&!input.candidates.some(c=>c.version===latest)){
      const known=entry.qualified.some(q=>q.version===latest&&!q.revoked);
      if(entry.rejected.some(r=>r.version===latest))notices.push({code:'newer-version-rejected',version:latest});
      else if(!known){notices.push({code:'newer-version-released',version:latest});pending??={kind:policy==='notify'?'await-decision':'prepare-release',version:latest};}
    }
    const checkedAt=update?Date.parse(update.checkedAt):NaN;
    updateCheckDue=!Number.isFinite(checkedAt)||input.now-checkedAt>=input.freshnessMs||checkedAt>input.now+60000;
  }
  return {provider,surface,action:chosen?'start':'blocked',reason:chosen?'QUALIFIED':blocked,
    executable:chosen?.executable??null,version:chosen?.version??null,sha256:chosen?.sha256??null,notices,pending,updateCheckDue};
}
/** Compact, source-free facts for the CEO's next already-scheduled call and for reports. Opens no session by itself. */
export function summarizeForCeo(decision:DispatchDecision) {
  return {provider:decision.provider,surface:decision.surface,status:decision.action==='start'?'ready':'blocked',reason:decision.reason,
    activeVersion:decision.version,notices:decision.notices,pending:decision.pending};
}

/** Registry writes happen only here, from a Host qualification run or an explicit revocation. Atomic and re-validated. */
function writeRegistry(project:string,registry:VersionRegistry):void {
  const checked=parseRegistry(JSON.parse(JSON.stringify(registry))),file=registryFilePath(project),temp=file+'.'+process.pid+'.tmp';
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(temp,JSON.stringify(checked,null,2)+'\n');fs.renameSync(temp,file);
}
const slot=(registry:VersionRegistry,provider:VersionedProvider)=>registry.providers[provider]??={qualified:[],rejected:[]};
/** Adds surfaces to an identical executable or creates its entry. A revoked entry is never revived by re-qualification. */
export function recordQualification(project:string,provider:VersionedProvider,record:{version:string;sha256:string;surfaces:Surface[];level:QualificationLevel;qualifiedAt:string;evidence:string}):VersionRegistry {
  const registry=loadRegistry(project),entry=slot(registry,provider);
  if(!record.surfaces.length)throw invalid(t("versions.9"));
  const existing=entry.qualified.find(q=>q.version===record.version&&q.sha256===record.sha256);
  if(existing?.revoked)throw new SafeError('VERSION_REVOKED',t("errors.VERSION_REVOKED"));
  if(existing){
    // One entry carries one level: surfaces proven at a different level are refused rather than silently merged.
    const added=record.surfaces.filter(s=>!existing.surfaces.includes(s));
    if(added.length&&existing.level!==record.level)throw new SafeError('VERSION_LEVEL_CONFLICT',t("errors.VERSION_LEVEL_CONFLICT"));
    if(added.length){existing.surfaces.push(...added);existing.qualifiedAt=record.qualifiedAt;existing.evidence=record.evidence;}
  }else entry.qualified.push({...record,surfaces:[...record.surfaces]});
  entry.rejected=entry.rejected.filter(r=>!(r.version===record.version&&r.sha256===record.sha256));
  writeRegistry(project,registry);return registry;
}
/**
 * Records that an accepted supervised live run proved one surface of an already qualified executable. It can only add
 * proof to an existing, non-revoked entry that already lists the surface: a live run never qualifies an unknown binary.
 */
export function recordLiveAcceptance(project:string,provider:VersionedProvider,record:{version:string;sha256:string;surface:Surface;acceptedAt:string;evidence:string}):VersionRegistry {
  const registry=loadRegistry(project),entry=registry.providers[provider]?.qualified.find(q=>q.version===record.version&&q.sha256===record.sha256);
  if(!entry||entry.revoked||!entry.surfaces.includes(record.surface))throw new SafeError('VERSION_NOT_FOUND',t("errors.VERSION_NOT_FOUND"));
  if(entry.level==='live'||entry.liveSurfaces?.some(l=>l.surface===record.surface))return registry;
  entry.liveSurfaces=[...(entry.liveSurfaces??[]),{surface:record.surface,acceptedAt:record.acceptedAt,evidence:record.evidence}];
  writeRegistry(project,registry);return registry;
}
export function recordRejection(project:string,provider:VersionedProvider,record:RejectedVersion):VersionRegistry {
  const registry=loadRegistry(project),entry=slot(registry,provider);
  // A binary that is already qualified for some surface is not turned into a rejection by a later failed run.
  if(entry.qualified.some(q=>q.version===record.version&&q.sha256===record.sha256))return registry;
  entry.rejected=[...entry.rejected.filter(r=>!(r.version===record.version&&r.sha256===record.sha256)),{...record}];
  writeRegistry(project,registry);return registry;
}
/** Revocation applies to every recorded binary of that version. It is data only: no file is deleted. */
export function revokeVersion(project:string,provider:VersionedProvider,version:string,reason:string,at:string):number {
  const registry=loadRegistry(project),hits=(registry.providers[provider]?.qualified??[]).filter(q=>q.version===version&&!q.revoked);
  if(!hits.length)throw new SafeError('VERSION_NOT_FOUND',t("errors.VERSION_NOT_FOUND.2"));
  for(const q of hits)q.revoked={at,reason};
  writeRegistry(project,registry);return hits.length;
}

/**
 * Where a provider's executables may be found. The configured path is the provider's own (possibly self-updating)
 * installation; project-local installs are immutable per-version directories that a later install step creates, each
 * described by an install.json naming its executable. Nothing here creates, downloads or changes an installation.
 */
export const LOCAL_INSTALLS='.tools';
export function localInstallations(project:string,provider:VersionedProvider):string[] {
  const root=path.join(project,LOCAL_INSTALLS,provider),found:string[]=[];
  let names:fs.Dirent[];try{names=fs.readdirSync(root,{withFileTypes:true});}catch{return found;}
  for(const e of names.sort((a,b)=>a.name<b.name?-1:1)){
    if(!e.isDirectory()||e.isSymbolicLink()||!/^[A-Za-z0-9._-]{1,60}$/.test(e.name))continue;
    try{
      const dir=path.join(root,e.name),manifest=JSON.parse(fs.readFileSync(path.join(dir,'install.json'),'utf8'));
      if(typeof manifest?.executable!=='string'||path.isAbsolute(manifest.executable)||manifest.executable.length>300)continue;
      const executable=path.resolve(dir,manifest.executable),relative=path.relative(dir,executable);
      if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||!/\.exe$/i.test(executable))continue;
      found.push(executable.replaceAll('\\','/'));
    }catch{}
  }
  return found;
}
export interface ResolveOptions {
  project:string;provider:VersionedProvider;surface:Surface;configured:string|null;scratch:string;
  policy:UpdatePolicy;freshnessMs:number;checks?:UpdateChecks;now?:number;minimumLevel?:QualificationLevel;
  signal?:AbortSignal;runner?:typeof runProcess;
}
/**
 * The pre-dispatch check: local only. Observes what is installed, reads the registry and the cached update result, and
 * decides. It never contacts a network, installs anything or waits for an update.
 */
export async function resolveProvider(options:ResolveOptions):Promise<DispatchDecision&{candidates:Candidate[]}> {
  const paths=[...new Set([...(options.configured?[options.configured.replaceAll('\\','/')]:[]),...localInstallations(options.project,options.provider)])];
  const candidates:Candidate[]=[];
  for(const p of paths)candidates.push(await observeExecutable(p,options.scratch,{signal:options.signal,runner:options.runner}));
  const decision=decideDispatch({provider:options.provider,surface:options.surface,registry:loadRegistry(options.project),candidates,
    update:options.checks?.read(options.provider)??null,policy:options.policy,now:options.now??Date.now(),freshnessMs:options.freshnessMs,minimumLevel:options.minimumLevel});
  return {...decision,candidates};
}

export type ReleaseSource=(signal:AbortSignal)=>Promise<string>;
export interface UpdateCheckOptions {freshnessMs:number;retryMs?:number;timeoutMs?:number;signal?:AbortSignal;}
/**
 * Cached "latest released version" lookups. A lookup runs at most once per freshness interval per provider, concurrent
 * callers in one process share it, and another process holding the lock makes this one use the cache. With no source
 * configured nothing is contacted. Failures are cached briefly and keep the last known version.
 */
export class UpdateChecks {
  private dir:string;private sources:Partial<Record<VersionedProvider,ReleaseSource>>;private clock:()=>number;
  private running=new Map<VersionedProvider,Promise<UpdateInfo|null>>();
  constructor(dir:string,sources:Partial<Record<VersionedProvider,ReleaseSource>>={},clock:()=>number=Date.now){this.dir=dir;this.sources=sources;this.clock=clock;}
  private file(provider:VersionedProvider){return path.join(this.dir,provider+'.json');}
  read(provider:VersionedProvider):UpdateInfo|null {
    try{
      const v=JSON.parse(fs.readFileSync(this.file(provider),'utf8'));
      if(v?.provider!==provider||typeof v.ok!=='boolean'||!isDate(v.checkedAt)||v.latestVersion!==null&&(typeof v.latestVersion!=='string'||!VERSION.test(v.latestVersion)))return null;
      return {provider,ok:v.ok,latestVersion:v.latestVersion,checkedAt:v.checkedAt};
    }catch{return null;}
  }
  private fresh(info:UpdateInfo|null,options:UpdateCheckOptions):boolean {
    if(!info)return false;
    const age=this.clock()-Date.parse(info.checkedAt);
    return age>=-60000&&age<(info.ok?options.freshnessMs:Math.min(options.freshnessMs,options.retryMs??900000));
  }
  refresh(provider:VersionedProvider,options:UpdateCheckOptions):Promise<UpdateInfo|null> {
    const cached=this.read(provider),source=this.sources[provider];
    if(!source||this.fresh(cached,options)||options.signal?.aborted)return Promise.resolve(cached);
    const active=this.running.get(provider);if(active)return active;
    const work=this.lookup(provider,source,cached,options).finally(()=>this.running.delete(provider));
    this.running.set(provider,work);return work;
  }
  private async lookup(provider:VersionedProvider,source:ReleaseSource,cached:UpdateInfo|null,options:UpdateCheckOptions):Promise<UpdateInfo|null> {
    fs.mkdirSync(this.dir,{recursive:true});
    const lock=this.file(provider)+'.lock';
    const acquire=()=>{try{fs.closeSync(fs.openSync(lock,'wx'));return true;}catch{return false;}};
    if(!acquire()){
      // Another process is checking. A lock left by a dead process is taken over after two minutes.
      let stale=false;try{stale=Date.now()-fs.statSync(lock).mtimeMs>120000;}catch{}
      if(!stale)return cached;
      try{fs.unlinkSync(lock);}catch{}
      if(!acquire())return cached;
    }
    try{
      let info:UpdateInfo;
      try{
        const raw=await source(AbortSignal.any([AbortSignal.timeout(options.timeoutMs??10000),...(options.signal?[options.signal]:[])]));
        const version=typeof raw==='string'?raw.trim():'';
        info=VERSION.test(version)?{provider,ok:true,latestVersion:version,checkedAt:new Date(this.clock()).toISOString()}:
          {provider,ok:false,latestVersion:cached?.latestVersion??null,checkedAt:new Date(this.clock()).toISOString()};
      }catch{info={provider,ok:false,latestVersion:cached?.latestVersion??null,checkedAt:new Date(this.clock()).toISOString()};}
      const temp=this.file(provider)+'.'+process.pid+'.tmp';
      fs.writeFileSync(temp,JSON.stringify(info)+'\n');fs.renameSync(temp,this.file(provider));
      return info;
    }finally{try{fs.unlinkSync(lock);}catch{}}
  }
}
