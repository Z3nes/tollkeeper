// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {defaults} from '../config.ts';
import type {CatalogEffort,Config,ModelCatalogEntry} from '../config.ts';
import {modelProvider} from '../routing.ts';
import {SafeError} from '../security.ts';
import type {QuotaSnapshot,QuotaWindow} from '../types.ts';
import type {NativeConsumptionSample} from './consumption.ts';
import type {NativeGrant} from './grant.ts';
import {splitModelEffortForDisplay} from './model-catalog.ts';
import {isAntigravityProvider} from '../types.ts';

export type QuotaSourceKind='codexbar'|'host-counted'|'none';
export type NativeRole='ceo'|'worker'|'reviewer';

export interface ProviderWindowDef {
  id:string;
  label:string;
  windowMinutes:number;
  defaultAllowancePoints:number;
}

export interface ProviderQuotaEntry {
  id:string;
  displayName:string;
  quotaSource:QuotaSourceKind;
  /** Optional CodexBar quota pool name when multiple provider identities share one CLI (e.g. Antigravity). */
  pool?:string;
  windows:readonly ProviderWindowDef[];
  defaultReservePercent:number;
  /** When true, every defined window must be present with a valid resetsAt (fail closed on missing windows). */
  requireAllWindows?:boolean;
  /** Default auto preference priority per role (lower = higher priority). */
  rolePreferences:Partial<Record<NativeRole,number>>;
}

export type ProviderQuotaRegistry=Readonly<Record<string,ProviderQuotaEntry>>;


export const DEFAULT_PROVIDER_REGISTRY:ProviderQuotaRegistry=Object.freeze({
  codex:Object.freeze({
    id:'codex',
    displayName:'Codex',
    quotaSource:'codexbar' as const,
    windows:Object.freeze([
      Object.freeze({id:'primary',label:'5 saatlik',windowMinutes:300,defaultAllowancePoints:3}),
      Object.freeze({id:'secondary',get label(){return t("consumption.1");},windowMinutes:10080,defaultAllowancePoints:1}),
    ]),
    defaultReservePercent:15,
    rolePreferences:Object.freeze({ceo:1,worker:1,reviewer:2}),
  }),
  claude:Object.freeze({
    id:'claude',
    displayName:'Claude',
    quotaSource:'codexbar' as const,
    windows:Object.freeze([
      Object.freeze({id:'primary',label:'5 saatlik',windowMinutes:300,defaultAllowancePoints:3}),
      Object.freeze({id:'secondary',get label(){return t("consumption.1");},windowMinutes:10080,defaultAllowancePoints:1}),
    ]),
    defaultReservePercent:15,
    rolePreferences:Object.freeze({ceo:2,worker:2,reviewer:1}),
  }),
  'antigravity-claude':Object.freeze({
    id:'antigravity-claude',
    displayName:'Antigravity (Claude/GPT)',
    quotaSource:'codexbar' as const,
    pool:'antigravity:claude-gpt',
    windows:Object.freeze([
      Object.freeze({id:'primary',label:'5 saatlik',windowMinutes:300,defaultAllowancePoints:3}),
      Object.freeze({id:'secondary',get label(){return t("consumption.1");},windowMinutes:10080,defaultAllowancePoints:1}),
    ]),
    defaultReservePercent:defaults.quotaPolicy.reserves['antigravity-gemini'],
    requireAllWindows:true,
    rolePreferences:Object.freeze({ceo:3,worker:3,reviewer:3}),
  }),
  'antigravity-gemini':Object.freeze({
    id:'antigravity-gemini',
    displayName:'Antigravity (Gemini)',
    quotaSource:'codexbar' as const,
    pool:'antigravity:gemini',
    windows:Object.freeze([
      Object.freeze({id:'primary',label:'5 saatlik',windowMinutes:300,defaultAllowancePoints:3}),
      Object.freeze({id:'secondary',get label(){return t("consumption.1");},windowMinutes:10080,defaultAllowancePoints:1}),
    ]),
    defaultReservePercent:defaults.quotaPolicy.reserves['antigravity-claude'],
    requireAllWindows:true,
    rolePreferences:Object.freeze({ceo:4,worker:4,reviewer:4}),
  }),
});

export type QuotaSimulation=Record<string,number>;

export interface BlockingWindowDetail {
  windowId:string;
  label:string;
  usedPercent:number|null;
  realUsedPercent:number|null;
  simulated:boolean;
  reservePercent:number;
  allowancePoints:number;
  allowanceBasis:'default'|'observed';
  projectedRemainingPercent:number|null;
  resetsAt:string|null;
  reason:string;
}

export interface ProviderEligibility {
  provider:string;
  displayName:string;
  quotaSource:QuotaSourceKind;
  eligible:boolean;
  quotaChecked:boolean;
  status:'eligible'|'reserve'|'unreadable'|'unqualified'|'unchecked';
  reservePercent:number;
  blockingWindows:BlockingWindowDetail[];
  /** Latest resetsAt across this provider's blocking windows (all blocking windows must clear for this provider to become eligible). */
  eligibleAfter:string|null;
  reason:string;
  simulated:boolean;
  realSnapshot:QuotaSnapshot|null;
}

export interface ProviderSwitchRecord {
  at:string;
  role:NativeRole;
  stage:string;
  from:string;
  to:string;
  window:string|null;
  windowLabel:string|null;
  usedPercent:number|null;
  realUsedPercent:number|null;
  reservePercent:number|null;
  code:string;
  reason:string;
  simulated:boolean;
  effortMapping?:{from:string;to:string}|null;
}

export interface UncheckedQuotaNotice {
  role:NativeRole;
  provider:string;
  displayName:string;
  message:string;
}

export interface WaitingQuotaDetail {
  role:NativeRole;
  forced:boolean;
  simulated:boolean;
  /** Earliest time any candidate provider becomes eligible again (ISO UTC), or null if unknown. */
  resumeAfter:string|null;
  providers:{
    provider:string;
    displayName:string;
    status:ProviderEligibility['status'];
    reservePercent:number;
    simulated:boolean;
    eligibleAfter:string|null;
    reason:string;
    blockingWindows:BlockingWindowDetail[];
  }[];
  message:string;
}

export function codexbarProviders(registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY):string[] {
  return Object.values(registry).filter(e=>e.quotaSource==='codexbar').map(e=>e.id);
}

export function autoEligibleProviders(registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY):string[] {
  return Object.values(registry).filter(e=>e.quotaSource!=='none').map(e=>e.id);
}

export function providerDisplayName(provider:string,registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY):string {
  return registry[provider]?.displayName??(provider==='codex'?'Codex':provider==='claude'?'Claude':provider);
}

export function windowLabelOf(windowId:string,windowMinutes:number|null,entry?:ProviderQuotaEntry):string {
  if(windowId==='primary'||windowMinutes===300)return t("quota.windowPrimary");
  if(windowId==='secondary'||windowMinutes===10080)return t("consumption.1");
  const fromDef=entry?.windows.find(w=>w.id===windowId);
  if(fromDef)return fromDef.label;
  return windowId;
}

export function formatLocalDateTime(iso:string|null):string {
  if(!iso)return '-';
  const date=new Date(iso);
  if(Number.isNaN(date.getTime()))return iso;
  const pad=(n:number)=>String(n).padStart(2,'0');
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Formats a percentage for human display with at most one decimal place (e.g. 73 -> "73", 35.7059 -> "35.7"). */
export function formatPercent(value:number|null|undefined):string {
  if(value===null||value===undefined||!Number.isFinite(value))return '?';
  return String(Math.round(value*10)/10);
}

export function parseSimulateQuota(raw:string,registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY):QuotaSimulation {
  const trimmed=raw.trim();
  if(!trimmed)throw new SafeError('USAGE',t("errors.USAGE.29"));
  const out:QuotaSimulation={};
  for(const part of trimmed.split(',')){
    const token=part.trim();
    const match=/^([a-z0-9-]+)=(\d+(?:\.\d+)?)$/.exec(token);
    if(!match)throw new SafeError('USAGE',t("errors.USAGE.30")+token+t("errors.USAGE.31"));
    const provider=match[1],percent=Number(match[2]);
    if(!Object.hasOwn(registry,provider))throw new SafeError('USAGE',t("errors.USAGE.32")+provider);
    if(Object.hasOwn(out,provider))throw new SafeError('USAGE',t("errors.USAGE.33")+provider);
    if(!Number.isFinite(percent)||percent<0||percent>100)throw new SafeError('USAGE',t("errors.USAGE.34")+token);
    out[provider]=percent;
  }
  return out;
}

/** Parses human durations such as `10m`, `30s`, `1h30m`, `500ms` into positive milliseconds (max 24h). */
export function parseDurationMs(raw:string):number {
  const trimmed=raw.trim().toLowerCase();
  if(!trimmed)throw new SafeError('USAGE',t("errors.USAGE.35"));
  const tokenRe=/(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total=0,consumed=0,match:RegExpExecArray|null;
  while((match=tokenRe.exec(trimmed))!==null){
    if(match.index!==consumed)throw new SafeError('USAGE',t("errors.USAGE.36")+raw+t("errors.USAGE.37"));
    consumed=tokenRe.lastIndex;
    const val=Number(match[1]);
    const unit=match[2];
    const mult=unit==='ms'?1:unit==='s'?1000:unit==='m'?60_000:3_600_000;
    total+=val*mult;
  }
  if(consumed!==trimmed.length||!Number.isFinite(total)||total<100||total>24*3_600_000){
    throw new SafeError('USAGE',t("errors.USAGE.38")+raw+t("errors.USAGE.39"));
  }
  return Math.round(total);
}

/** Returns the active simulated quota map, or `null` if simulation has not started yet or has expired at `now`. */
export function activeSimulatedQuota(
  simulatedQuota:QuotaSimulation|null|undefined,
  simulateUntil:string|null|undefined,
  now:number=Date.now(),
  simulateFrom?:string|null,
):QuotaSimulation|null {
  if(!simulatedQuota||!Object.keys(simulatedQuota).length)return null;
  if(simulateFrom){
    const fromMs=Date.parse(simulateFrom);
    if(Number.isFinite(fromMs)&&now<fromMs)return null;
  }
  if(simulateUntil){
    const untilMs=Date.parse(simulateUntil);
    if(Number.isFinite(untilMs)&&now>=untilMs)return null;
  }
  return simulatedQuota;
}

/**
 * Applies `--simulate-quota` used% overrides to a cloned copy of real snapshots for gating decisions only.
 * Real snapshots are never mutated, and real `resetsAt` / `updatedAt` / `status` are preserved.
 */
export function applySimulatedQuota(snapshots:QuotaSnapshot[],simulatedQuota?:QuotaSimulation|null):QuotaSnapshot[] {
  if(!simulatedQuota||!Object.keys(simulatedQuota).length)return snapshots;
  return snapshots.map(snap=>{
    const sim=simulatedQuota[snap.provider];
    if(sim===undefined)return snap;
    if(snap.status!=='ok')return snap;
    return {
      ...snap,
      windows:snap.windows.map(w=>w.informational?w:{...w,usedPercent:sim}),
    };
  });
}

export function formatSimulatedQuotaBanner(
  simulatedQuota:QuotaSimulation,
  registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY,
  simulateUntil?:string|null,
  simulateFrom?:string|null,
):string {
  const parts=Object.entries(simulatedQuota).map(([p,pct])=>`${providerDisplayName(p,registry)}=%${formatPercent(pct)}`);
  const fromNote=simulateFrom?t("quotaPolicy.1", { p0: formatLocalDateTime(simulateFrom) }):'';
  const untilNote=simulateUntil?t("quotaPolicy.2", { p0: formatLocalDateTime(simulateUntil) }):'';
  const windowNote=fromNote||untilNote?t("quotaPolicy.3", { p0: fromNote, p1: untilNote }):'';
  return t("quotaPolicy.4", { p0: parts.join(', '), p1: windowNote });
}

export function providerReserve(provider:string,config:Config,registry:ProviderQuotaRegistry=DEFAULT_PROVIDER_REGISTRY):number {
  const entry=registry[provider];
  const configured=config.quotaPolicy?.reserves?.[provider];
  const base=(typeof configured==='number'&&Number.isFinite(configured))?configured:(entry?.defaultReservePercent??15);
  return base;
}

/**
 * Expands a role's candidate providers in preference order.
 * - Forced role (`choice !== 'auto'`): `[choice]` only — never switches.
 * - `auto` role: expands `config.quotaPolicy.rolePreferences[role]` (supporting `different-from-worker` + fallback to any
 *   other auto-eligible provider for `reviewer`), optionally keeping `preferredFirst` first (e.g. Worker repair resume),
 *   and strictly excludes any provider whose `quotaSource === 'none'`.
 */
export function resolveRolePreferenceOrder(
  role:NativeRole,
  choice:string,
  config:Config,
  options:{workerProvider?:string;preferredFirst?:string|null;registry?:ProviderQuotaRegistry}={},
):string[] {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  if(choice!=='auto')return [choice];
  const autoProviders=autoEligibleProviders(registry).sort((a,b)=>{
    const pa=registry[a]?.rolePreferences[role]??999;
    const pb=registry[b]?.rolePreferences[role]??999;
    return pa-pb;
  });
  const configured=config.quotaPolicy?.rolePreferences?.[role]??
    (role==='reviewer'?['different-from-worker',...autoProviders]:autoProviders);
  const out:string[]=[];
  const add=(p:string)=>{
    const entry=registry[p];
    if(!entry||entry.quotaSource==='none')return;
    if(!out.includes(p))out.push(p);
  };
  if(options.preferredFirst)add(options.preferredFirst);
  let sawDifferent=false;
  for(const token of configured){
    if(token==='different-from-worker'){
      sawDifferent=true;
      for(const p of autoProviders){
        if(!options.workerProvider||p!==options.workerProvider)add(p);
      }
      continue;
    }
    add(token);
  }
  if(sawDifferent){
    for(const p of autoProviders)add(p);
  }
  return out;
}

/**
 * Estimates single-session consumption (percentage points) for one window using observed samples.
 * Matches hierarchically: (provider, window, role, effort) -> (provider, window, role) -> (provider, window) -> default.
 */
export function estimateWindowConsumption(
  provider:string,
  window:QuotaWindow,
  config:Config,
  options:{now:number;role?:NativeRole;effort?:string;samples?:NativeConsumptionSample[];plannedSessions?:number;entry?:ProviderQuotaEntry},
):{points:number;basis:'default'|'observed'} {
  const {sampleLimit,evidenceMaxAgeDays,safetyFactor}=config.quotaGuard;
  const factor=options.plannedSessions??1;
  const minAt=options.now-evidenceMaxAgeDays*86400000;
  const all=(options.samples??[]).filter(s=>s.provider===provider&&s.window===window.id&&
    Date.parse(s.at)>=minAt&&Date.parse(s.at)<=options.now);

  const expand=(subset:NativeConsumptionSample[])=>subset
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))
    .slice(0,sampleLimit)
    .flatMap(s=>Array<number>(s.sessions).fill(s.points/s.sessions))
    .slice(0,sampleLimit)
    .sort((a,b)=>a-b);

  const buckets:NativeConsumptionSample[][]=[];
  if(options.role&&options.effort)buckets.push(all.filter(s=>s.role===options.role&&s.effort===options.effort));
  if(options.role)buckets.push(all.filter(s=>s.role===options.role));
  buckets.push(all);

  for(const bucket of buckets){
    const values=expand(bucket);
    if(values.length>=3){
      const middle=Math.floor(values.length/2);
      const median=(values[middle]+values[Math.floor((values.length-1)/2)])/2;
      return {points:Math.min(100,median*safetyFactor*factor),basis:'observed'};
    }
  }
  const def=options.entry?.windows.find(w=>w.id===window.id);
  const basePoints=def?def.defaultAllowancePoints:(window.windowMinutes!==null&&window.windowMinutes>360?1:3);
  return {points:basePoints*factor,basis:'default'};
}

function formatUsedWithReal(used:number|null,real:number|null,simulated:boolean):string {
  if(used===null)return 'bilinmiyor';
  const u=formatPercent(used);
  if(simulated&&real!==null)return t("quotaPolicy.5", { p0: u, p1: formatPercent(real) });
  if(simulated)return t("quotaPolicy.6", { p0: u });
  return `%${u}`;
}

export function evaluateProviderQuota(
  provider:string,
  realSnapshots:QuotaSnapshot[],
  config:Config,
  options:{
    role:NativeRole;
    effort?:string;
    now?:number;
    samples?:NativeConsumptionSample[];
    simulatedQuota?:QuotaSimulation|null;
    simulateFrom?:string|null;
    simulateUntil?:string|null;
    reservesOverride?:Record<string,number>|null;
    qualified?:boolean;
    qualificationReason?:string;
    registry?:ProviderQuotaRegistry;
    plannedSessions?:number;
  },
):ProviderEligibility {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  const now=options.now??Date.now();
  const entry=registry[provider];
  const displayName=providerDisplayName(provider,registry);
  const overrideReserve=options.reservesOverride?.[provider];
  const reserve=typeof overrideReserve==='number'&&Number.isFinite(overrideReserve)
    ?overrideReserve:providerReserve(provider,config,registry);
  const realSnapshot=realSnapshots.find(q=>q.provider===provider)??null;
  const activeSim=activeSimulatedQuota(options.simulatedQuota,options.simulateUntil,now,options.simulateFrom);
  const simPct=activeSim?.[provider];
  const simulated=simPct!==undefined;
  const simUntilMs=simulated&&options.simulateUntil?Date.parse(options.simulateUntil):Number.NaN;
  const hasFutureSimUntil=Number.isFinite(simUntilMs)&&simUntilMs>now;

  if(!entry){
    return {provider,displayName,quotaSource:'none',eligible:false,quotaChecked:false,status:'unqualified',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:t("quotaPolicy.7", { p0: displayName }),simulated,realSnapshot};
  }
  if(options.qualified===false){
    return {provider,displayName,quotaSource:entry.quotaSource,eligible:false,quotaChecked:false,status:'unqualified',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:options.qualificationReason??t("quotaPolicy.8", { p0: displayName }),simulated,realSnapshot};
  }
  if(entry.quotaSource==='none'){
    return {provider,displayName,quotaSource:'none',eligible:true,quotaChecked:false,status:'unchecked',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:t("quotaPolicy.9", { p0: displayName }),simulated:false,realSnapshot};
  }

  // `codexbar` or `host-counted`
  if(realSnapshot&&(realSnapshot.billing==='unknown'||realSnapshot.entitlement==='unknown'||realSnapshot.entitlement==='free')){
    return {provider,displayName,quotaSource:entry.quotaSource,eligible:false,quotaChecked:true,status:'unreadable',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:t("consumption.6", { p0: displayName }),simulated,realSnapshot};
  }
  if(!realSnapshot||realSnapshot.status!=='ok'||!realSnapshot.updatedAt||
    !Number.isFinite(Date.parse(realSnapshot.updatedAt))||
    now-Date.parse(realSnapshot.updatedAt)>config.quotaMaxAgeMs||
    Date.parse(realSnapshot.updatedAt)>now+60_000){
    const isStale=realSnapshot?.status==='stale'||(realSnapshot?.status==='ok'&&!!realSnapshot.updatedAt);
    return {provider,displayName,quotaSource:entry.quotaSource,eligible:false,quotaChecked:true,status:'unreadable',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:isStale?t("quotaPolicy.10", { p0: displayName }):t("quotaPolicy.11", { p0: displayName }),
      simulated,realSnapshot};
  }

  const effectiveSnapshot=applySimulatedQuota([realSnapshot],activeSim)[0];
  const mandatoryWindows=effectiveSnapshot.windows.filter(w=>!w.informational);
  const missingRequiredWindow=entry.requireAllWindows===true&&entry.windows.some(def=>!mandatoryWindows.some(w=>w.id===def.id&&w.resetsAt!==null));
  if(!mandatoryWindows.length||missingRequiredWindow){
    return {provider,displayName,quotaSource:entry.quotaSource,eligible:false,quotaChecked:true,status:'unreadable',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,
      reason:t("quotaPolicy.12", { p0: displayName }),simulated,realSnapshot};
  }

  const blockingWindows:BlockingWindowDetail[]=[];
  for(const w of mandatoryWindows){
    const realWin=realSnapshot.windows.find(rw=>rw.id===w.id);
    const est=estimateWindowConsumption(provider,w,config,{
      now,role:options.role,effort:options.effort,samples:options.samples,plannedSessions:options.plannedSessions,entry,
    });
    const projected=w.usedPercent===null?null:100-w.usedPercent-est.points;
    let blockReason:string|null=null;
    if(w.usedPercent===null||!Number.isFinite(w.usedPercent)||w.usedPercent<0||w.usedPercent>100){
      blockReason='quota_window_unknown';
    }else if(w.resetsAt&&Date.parse(w.resetsAt)<=now){
      blockReason='quota_reset_requires_refresh';
    }else if(w.usedPercent>=100-reserve){
      blockReason='quota_reserve_protected';
    }else if(projected!==null&&projected<=reserve){
      blockReason='estimated_consumption_would_cross_reserve';
    }
    if(blockReason){
      let effectiveResetsAt=w.resetsAt;
      if(hasFutureSimUntil&&(blockReason==='quota_reserve_protected'||blockReason==='estimated_consumption_would_cross_reserve')){
        const realUsed=realWin?.usedPercent??null;
        const realProjected=realUsed===null?null:100-realUsed-est.points;
        const realBlocked=realUsed===null||!Number.isFinite(realUsed)||realUsed>=100-reserve||(realProjected!==null&&realProjected<=reserve);
        if(!realBlocked){
          effectiveResetsAt=options.simulateUntil!;
        }else if(w.resetsAt&&Number.isFinite(Date.parse(w.resetsAt))){
          effectiveResetsAt=Date.parse(w.resetsAt)>simUntilMs?w.resetsAt:options.simulateUntil!;
        }else{
          effectiveResetsAt=options.simulateUntil!;
        }
      }
      blockingWindows.push({
        windowId:w.id,
        label:windowLabelOf(w.id,w.windowMinutes,entry),
        usedPercent:w.usedPercent,
        realUsedPercent:realWin?.usedPercent??null,
        simulated,
        reservePercent:reserve,
        allowancePoints:est.points,
        allowanceBasis:est.basis,
        projectedRemainingPercent:projected,
        resetsAt:effectiveResetsAt,
        reason:blockReason,
      });
    }
  }

  if(!blockingWindows.length){
    return {provider,displayName,quotaSource:entry.quotaSource,eligible:true,quotaChecked:true,status:'eligible',
      reservePercent:reserve,blockingWindows:[],eligibleAfter:null,reason:'uygun',simulated,realSnapshot};
  }

  // All blocking windows of this provider must clear before this provider is eligible again -> latest resetsAt.
  const futureResets=blockingWindows
    .map(bw=>bw.resetsAt)
    .filter((iso):iso is string=>typeof iso==='string'&&Number.isFinite(Date.parse(iso))&&Date.parse(iso)>now);
  const eligibleAfter=futureResets.length
    ?futureResets.reduce((latest,cur)=>Date.parse(cur)>Date.parse(latest)?cur:latest)
    :null;

  const onlyUnreadable=blockingWindows.every(bw=>bw.reason==='quota_window_unknown'||bw.reason==='quota_reset_requires_refresh');
  const status:ProviderEligibility['status']=onlyUnreadable?'unreadable':'reserve';
  const summaryParts=blockingWindows.map(bw=>{
    const usedText=formatUsedWithReal(bw.usedPercent,bw.realUsedPercent,bw.simulated);
    const resetText=bw.resetsAt?t("quotaPolicy.13", { p0: formatLocalDateTime(bw.resetsAt) }):'';
    if(bw.reason==='quota_reset_requires_refresh'){
      return t("quotaPolicy.14", { p0: bw.label, p1: resetText });
    }
    if(bw.reason==='quota_window_unknown'){
      return t("quotaPolicy.15", { p0: bw.label });
    }
    return `${bw.label} pencere ${usedText} / rezerv %${bw.reservePercent}${resetText}`;
  });
  return {
    provider,displayName,quotaSource:entry.quotaSource,eligible:false,quotaChecked:true,status,
    reservePercent:reserve,blockingWindows,eligibleAfter,
    reason:`${displayName}: ${summaryParts.join('; ')}`,
    simulated,realSnapshot,
  };
}

/** Resolves model + effort on a target provider, keeping low/medium/high 1:1 and recording any effort mapping. */
export function resolveModelAndEffort(
  provider:string,
  role:NativeRole,
  config:Config,
  options:{
    requestedModel?:string;
    requestedEffort?:CatalogEffort;
    grant?:NativeGrant;
    grantedModels?:{role:string;model:string;efforts:CatalogEffort[]}[];
  }={},
):{model:string;effort:CatalogEffort;effortMapping:{from:string;to:string}|null} {
  const granted=options.grantedModels??[
    ...options.grant?.models??[],
    ...options.grant?.fallbackModels?.filter(m=>m.model===options.requestedModel)??[],
  ];
  const roleEntries=granted.filter(m=>m.role===role&&modelProvider(m.model)===provider);
  const catalog:ModelCatalogEntry[]=(config.modelCatalog as Record<string,ModelCatalogEntry[]|undefined>)[provider]??[];
  const rawDefaultModel=(config.models as Record<string,string|undefined>)[provider]??catalog[0]?.model??options.requestedModel??'';
  const reqSplit=options.requestedModel&&isAntigravityProvider(provider)
    ?splitModelEffortForDisplay(provider,options.requestedModel,options.requestedEffort)
    :null;
  const defSplit=isAntigravityProvider(provider)
    ?splitModelEffortForDisplay(provider,rawDefaultModel,options.requestedEffort)
    :null;
  const normalizedRequestedModel=reqSplit?reqSplit.family:options.requestedModel;
  const defaultModel=defSplit?defSplit.family:rawDefaultModel;

  let model=defaultModel;
  let allowedEfforts:CatalogEffort[]=['low','medium','high'];

  const desired:CatalogEffort=options.requestedEffort&&options.requestedEffort!=='n/a'
    ?options.requestedEffort
    :(reqSplit&&reqSplit.effort!=='n/a'?reqSplit.effort:(defSplit&&defSplit.effort!=='n/a'?defSplit.effort:(role==='ceo'?config.ceoEffort:'low')));
  const matchByEffortSuffix=(list:{model:string;efforts:CatalogEffort[]}[])=>{
    const suffix='-'+desired;
    return list.find(m=>m.model.endsWith(suffix));
  };

  if(roleEntries.length){
    const preferredMatch=normalizedRequestedModel
      ?(roleEntries.find(m=>m.model===normalizedRequestedModel)??roleEntries.find(m=>m.model===options.requestedModel))
      :undefined;
    const suffixMatch=!preferredMatch&&roleEntries.every(m=>m.efforts.length===1&&m.efforts[0]==='n/a')?matchByEffortSuffix(roleEntries):undefined;
    const defaultMatch=roleEntries.find(m=>m.model===defaultModel)??roleEntries.find(m=>m.model===rawDefaultModel);
    const chosen=preferredMatch??suffixMatch??defaultMatch??roleEntries[0];
    model=chosen.model;
    allowedEfforts=chosen.efforts;
  }else if(catalog.length){
    const preferredMatch=normalizedRequestedModel
      ?(catalog.find(m=>m.model===normalizedRequestedModel)??catalog.find(m=>m.model===options.requestedModel))
      :undefined;
    const suffixMatch=!preferredMatch&&catalog.every(m=>m.efforts.length===1&&m.efforts[0]==='n/a')?matchByEffortSuffix(catalog):undefined;
    const defaultMatch=catalog.find(m=>m.model===defaultModel)??catalog.find(m=>m.model===rawDefaultModel);
    const chosen=preferredMatch??suffixMatch??defaultMatch??catalog[0];
    model=chosen.model;
    allowedEfforts=chosen.efforts;
  }

  if(allowedEfforts.includes(desired)){
    return {model,effort:desired,effortMapping:null};
  }
  if(allowedEfforts.length===1&&allowedEfforts[0]==='n/a'){
    return {model,effort:'n/a',effortMapping:!model.endsWith('-'+desired)?{from:desired,to:'n/a'}:null};
  }
  const fallbackOrder:CatalogEffort[]=
    desired==='ultra'||desired==='max'||desired==='xhigh'||desired==='high'?['high','medium','low']:
    desired==='medium'?['medium','high','low']:
    desired==='low'?['low','medium','high']:
    ['medium','low','high'];
  const mapped=fallbackOrder.find(e=>allowedEfforts.includes(e))??allowedEfforts[0]??desired;
  return {model,effort:mapped,effortMapping:mapped!==desired?{from:desired,to:mapped}:null};
}

export function formatWaitingQuotaMessage(info:Omit<WaitingQuotaDetail,'message'>):string {
  const roleLabel=info.role==='ceo'?'CEO':info.role==='reviewer'?'Reviewer':'Worker';
  const simTag=info.simulated?t("overnight.54"):'';
  const lines:string[]=[
    info.forced
      ?t("quotaPolicy.16", { p0: simTag, p1: roleLabel })
      :t("quotaPolicy.17", { p0: simTag, p1: roleLabel }),
  ];
  for(const p of info.providers){
    if(p.blockingWindows.length){
      for(const bw of p.blockingWindows){
        const used=formatUsedWithReal(bw.usedPercent,bw.realUsedPercent,bw.simulated);
        const reset=bw.resetsAt?formatLocalDateTime(bw.resetsAt):'bilinmiyor';
        lines.push(t("quotaPolicy.18", { p0: p.displayName, p1: bw.label, p2: used, p3: Number(bw.allowancePoints.toFixed(2)), p4: bw.reservePercent, p5: reset }));
      }
    }else{
      lines.push(`  - ${p.displayName}: ${p.reason}`);
    }
  }
  lines.push(info.resumeAfter
    ?t("quotaPolicy.19", { p0: formatLocalDateTime(info.resumeAfter), p1: info.resumeAfter })
    :t("quotaPolicy.20"));
  return lines.join('\n');
}

export type RoleSelectionResult=
  |{
    ok:true;
    provider:string;
    model:string;
    effort:CatalogEffort;
    effortMapping:{from:string;to:string}|null;
    switchRecord:ProviderSwitchRecord|null;
    uncheckedNotice:UncheckedQuotaNotice|null;
    evaluation:ProviderEligibility;
    evaluations:ProviderEligibility[];
  }
  |{
    ok:false;
    forced:boolean;
    code:'WAITING_QUOTA'|'PREFLIGHT_PROVIDER_UNQUALIFIED'|'PROVIDER_REQUALIFY_FAILED'|'NEEDS_USER_REQUALIFY';
    message:string;
    resumeAfter:string|null;
    waitingQuota:WaitingQuotaDetail|null;
    evaluations:ProviderEligibility[];
  };

export interface SelectProviderForRoleOptions {
  now?:number;
  stage?:string;
  requestedModel?:string;
  requestedEffort?:CatalogEffort;
  workerProvider?:string;
  preferredFirst?:string|null;
  samples?:NativeConsumptionSample[];
  realSnapshots?:QuotaSnapshot[];
  simulatedQuota?:QuotaSimulation|null;
  simulateFrom?:string|null;
  simulateUntil?:string|null;
  reservesOverride?:Record<string,number>|null;
  qualified?:Record<string,boolean|undefined>;
  qualificationReasons?:Record<string,string|undefined>;
  qualificationCodes?:Record<string,'PREFLIGHT_PROVIDER_UNQUALIFIED'|'PROVIDER_REQUALIFY_FAILED'|'NEEDS_USER_REQUALIFY'|undefined>;
  grant?:NativeGrant;
  grantedModels?:{role:string;model:string;efforts:CatalogEffort[]}[];
  registry?:ProviderQuotaRegistry;
  plannedSessions?:number;
}

export function selectProviderForRole(
  role:NativeRole,
  choice:string,
  snapshots:QuotaSnapshot[],
  config:Config,
  options:SelectProviderForRoleOptions={},
):RoleSelectionResult {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  const now=options.now??Date.now();
  const stage=options.stage??role;
  const realSnapshots=options.realSnapshots??snapshots;
  const forced=choice!=='auto';
  const plannedProvider=!forced&&role!=='ceo'&&options.requestedModel?modelProvider(options.requestedModel):null;
  const honorPlanned=plannedProvider&&!(role==='reviewer'&&options.workerProvider&&plannedProvider===options.workerProvider)?plannedProvider:null;
  const effectivePreferredFirst=options.preferredFirst??honorPlanned;
  const candidates=resolveRolePreferenceOrder(role,choice,config,{
    workerProvider:options.workerProvider,
    preferredFirst:effectivePreferredFirst,
    registry,
  }).filter(provider=>!options.grant||options.grant.models.some(m=>m.role===role&&modelProvider(m.model)===provider));

  if(!candidates.length&&options.grant){
    return {ok:false,forced,code:'PREFLIGHT_PROVIDER_UNQUALIFIED',
      message:t("quotaPolicy.21", { p0: role }),
      resumeAfter:null,waitingQuota:null,evaluations:[]};
  }
  const evaluations=candidates.map(p=>evaluateProviderQuota(p,realSnapshots,config,{
    role,
    effort:options.requestedEffort,
    now,
    samples:options.samples,
    simulatedQuota:options.simulatedQuota,
    simulateFrom:options.simulateFrom,
    simulateUntil:options.simulateUntil,
    reservesOverride:options.reservesOverride,
    qualified:options.qualified?.[p],
    qualificationReason:options.qualificationReasons?.[p],
    registry,
    plannedSessions:options.plannedSessions??1,
  }));

  const chosenEval=evaluations.find(e=>e.eligible);
  if(!chosenEval){
    const allUnqualified=evaluations.length>0&&evaluations.every(e=>e.status==='unqualified');
    if(allUnqualified){
      const msg=evaluations.map(e=>e.reason).join(' ');
      const codes=evaluations.map(e=>options.qualificationCodes?.[e.provider]);
      const code=codes.includes('PROVIDER_REQUALIFY_FAILED')?'PROVIDER_REQUALIFY_FAILED'
        :codes.includes('NEEDS_USER_REQUALIFY')?'NEEDS_USER_REQUALIFY'
        :'PREFLIGHT_PROVIDER_UNQUALIFIED';
      return {ok:false,forced,code,message:msg,resumeAfter:null,waitingQuota:null,evaluations};
    }
    const readyTimes=evaluations
      .map(e=>e.eligibleAfter)
      .filter((iso):iso is string=>typeof iso==='string'&&Number.isFinite(Date.parse(iso)));
    const resumeAfter=readyTimes.length
      ?readyTimes.reduce((earliest,cur)=>Date.parse(cur)<Date.parse(earliest)?cur:earliest)
      :null;
    const anySimulated=evaluations.some(e=>e.simulated);
    const base:Omit<WaitingQuotaDetail,'message'>={
      role,
      forced,
      simulated:anySimulated,
      resumeAfter,
      providers:evaluations.map(e=>({
        provider:e.provider,
        displayName:e.displayName,
        status:e.status,
        reservePercent:e.reservePercent,
        simulated:e.simulated,
        eligibleAfter:e.eligibleAfter,
        reason:e.reason,
        blockingWindows:e.blockingWindows,
      })),
    };
    const message=formatWaitingQuotaMessage(base);
    return {ok:false,forced,code:'WAITING_QUOTA',message,resumeAfter,waitingQuota:{...base,message},evaluations};
  }

  const chosen=chosenEval.provider;
  const resolved=resolveModelAndEffort(chosen,role,config,{
    requestedModel:options.requestedModel,
    requestedEffort:options.requestedEffort,
    grant:options.grant,
    grantedModels:options.grantedModels,
  });

  let switchRecord:ProviderSwitchRecord|null=null;
  const fromCandidate=options.preferredFirst&&options.preferredFirst!==chosen
    ?options.preferredFirst
    :(candidates[0]&&candidates[0]!==chosen
      ?candidates[0]
      :(plannedProvider&&plannedProvider!==chosen?plannedProvider:null));
  if(fromCandidate){
    const fromEval=evaluations.find(e=>e.provider===fromCandidate)??evaluateProviderQuota(fromCandidate,realSnapshots,config,{
      role,effort:options.requestedEffort,now,samples:options.samples,simulatedQuota:options.simulatedQuota,
      simulateFrom:options.simulateFrom,simulateUntil:options.simulateUntil,reservesOverride:options.reservesOverride,
      qualified:options.qualified?.[fromCandidate],qualificationReason:options.qualificationReasons?.[fromCandidate],
      registry,plannedSessions:options.plannedSessions??1,
    });
    const bw=fromEval.blockingWindows[0]??null;
    const replacedEligiblePlan=fromEval.eligible&&fromCandidate===plannedProvider;
    const code=replacedEligiblePlan?'ROLE_PREFERENCE_OVERRIDE':
      fromEval.status==='unqualified'?'PROVIDER_UNQUALIFIED':
      fromEval.status==='unreadable'?'QUOTA_UNREADABLE':
      bw?.reason==='estimated_consumption_would_cross_reserve'?'QUOTA_PROJECTED_RESERVE':
      'QUOTA_RESERVE_PROTECTED';
    const reason=replacedEligiblePlan
      ?t("quotaPolicy.22", { p0: providerDisplayName(fromCandidate,registry), p1: providerDisplayName(chosen,registry) })
      :fromEval.reason;
    switchRecord={
      at:new Date(now).toISOString(),
      role,
      stage,
      from:fromCandidate,
      to:chosen,
      window:replacedEligiblePlan?null:(bw?.windowId??null),
      windowLabel:replacedEligiblePlan?null:(bw?.label??null),
      usedPercent:replacedEligiblePlan?null:(bw?.usedPercent??null),
      realUsedPercent:replacedEligiblePlan?null:(bw?.realUsedPercent??null),
      reservePercent:replacedEligiblePlan?null:(bw?.reservePercent??fromEval.reservePercent),
      code,
      reason,
      simulated:replacedEligiblePlan?false:fromEval.simulated,
      ...(resolved.effortMapping?{effortMapping:resolved.effortMapping}:{}),
    };
  }

  const uncheckedNotice=!chosenEval.quotaChecked
    ?{role,provider:chosen,displayName:chosenEval.displayName,message:chosenEval.reason}
    :null;

  return {
    ok:true,
    provider:chosen,
    model:resolved.model,
    effort:resolved.effort,
    effortMapping:resolved.effortMapping,
    switchRecord,
    uncheckedNotice,
    evaluation:chosenEval,
    evaluations,
  };
}

export interface RoleProviderAvailability {
  role:'worker'|'reviewer';
  choice:string;
  eligibleProviders:string[];
  preferredProvider:string|null;
  ineligibleProviders:{provider:string;status:ProviderEligibility['status']}[];
}

/** Summarizes currently eligible providers per role for the CEO prompt (Host quota view at planning time). */
export function summarizeRoleAvailability(
  roleChoices:{worker:string;reviewer:string},
  realSnapshots:QuotaSnapshot[],
  config:Config,
  options:{
    now?:number;
    samples?:NativeConsumptionSample[];
    simulatedQuota?:QuotaSimulation|null;
    simulateFrom?:string|null;
    simulateUntil?:string|null;
    reservesOverride?:Record<string,number>|null;
    qualifiedWorker?:Record<string,boolean|undefined>;
    qualifiedReviewer?:Record<string,boolean|undefined>;
    registry?:ProviderQuotaRegistry;
  }={},
):{worker:RoleProviderAvailability;reviewer:RoleProviderAvailability} {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  const now=options.now??Date.now();
  const build=(role:'worker'|'reviewer',choice:string,workerProvider?:string):RoleProviderAvailability=>{
    const sel=selectProviderForRole(role,choice,realSnapshots,config,{
      now,stage:`ceo-briefing-${role}`,workerProvider,samples:options.samples,realSnapshots,
      simulatedQuota:options.simulatedQuota,simulateFrom:options.simulateFrom,simulateUntil:options.simulateUntil,reservesOverride:options.reservesOverride,
      qualified:role==='worker'?options.qualifiedWorker:options.qualifiedReviewer,registry,
    });
    const eligibleProviders=sel.evaluations.filter(e=>e.eligible).map(e=>e.provider);
    const ineligibleProviders=sel.evaluations.filter(e=>!e.eligible).map(e=>({provider:e.provider,status:e.status}));
    return {role,choice,eligibleProviders,preferredProvider:sel.ok?sel.provider:null,ineligibleProviders};
  };
  const worker=build('worker',roleChoices.worker);
  const reviewer=build('reviewer',roleChoices.reviewer,worker.preferredProvider??undefined);
  return {worker,reviewer};
}

export function formatProviderSwitchesSection(switches:ProviderSwitchRecord[]):string[] {
  if(!switches.length)return [];
  const lines=[t("quotaPolicy.23")];
  for(const s of switches){
    const tag=s.simulated?t("quotaPolicy.24"):t("quotaPolicy.25");
    const detail=s.windowLabel&&s.usedPercent!==null
      ?`${s.windowLabel} ${formatUsedWithReal(s.usedPercent,s.realUsedPercent,s.simulated)}, rezerv %${s.reservePercent??'?'}`
      :s.reason;
    const effortNote=s.effortMapping?` · efor ${s.effortMapping.from} → ${s.effortMapping.to}`:'';
    lines.push(`  - ${s.role} (${s.stage}): ${s.from} → ${s.to} · ${detail} (${tag})${effortNote}`);
  }
  return lines;
}

const statusLabelTr=(s:ProviderEligibility['status']):string=>
  s==='eligible'?'uygun':s==='reserve'?'rezervde':s==='unchecked'?'denetlenmedi':t("cliUpdate.53");

export interface QuotaReportWindow {
  id:string;
  label:string;
  usedPercent:number|null;
  remainingPercent:number|null;
  reservePercent:number;
  overnightReservePercent:number;
  status:string;
  overnightStatus:string;
  resetsAt:string|null;
  resetsAtLocal:string;
}

export interface QuotaReportProvider {
  provider:string;
  displayName:string;
  quotaSource:QuotaSourceKind;
  status:ProviderEligibility['status'];
  statusLabel:string;
  overnightStatus:ProviderEligibility['status'];
  overnightStatusLabel:string;
  reservePercent:number;
  overnightReservePercent:number;
  updatedAt:string|null;
  updatedAtLocal:string;
  source:string|null;
  reason:string;
  windows:QuotaReportWindow[];
}

export interface QuotaReportRole {
  role:NativeRole;
  eligible:boolean;
  selectedProvider:string|null;
  selectedDisplayName:string|null;
  preferenceOrder:string[];
  skipped:string[];
  status:string;
  resumeAfter:string|null;
  resumeAfterLocal:string;
}

export interface StructuredQuotaReport {
  capturedAt:string;
  anyReadable:boolean;
  reserves:Record<string,number>;
  overnightReserves:Record<string,number>;
  providers:QuotaReportProvider[];
  roles:QuotaReportRole[];
  overnightRoles:QuotaReportRole[];
  text:string;
}

/** Builds structured live quota data using the exact `npm start -- quota` evaluation logic (plus overnight reserves). */
export function buildQuotaReport(
  realSnapshots:QuotaSnapshot[],
  config:Config,
  options:{now?:number;samples?:NativeConsumptionSample[];simulatedQuota?:QuotaSimulation|null;registry?:ProviderQuotaRegistry}={},
):StructuredQuotaReport {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  const now=options.now??Date.now();
  const formatted=formatQuotaCommandOutput(realSnapshots,config,options);
  const overnightReserves:Record<string,number>={...config.quotaPolicy.reserves,...config.overnight.reserves};
  const providers:QuotaReportProvider[]=[];

  for(const entry of Object.values(registry)){
    const ev=evaluateProviderQuota(entry.id,realSnapshots,config,{
      role:'worker',now,samples:options.samples,simulatedQuota:options.simulatedQuota,registry,
    });
    const ovEv=evaluateProviderQuota(entry.id,realSnapshots,config,{
      role:'worker',now,samples:options.samples,simulatedQuota:options.simulatedQuota,reservesOverride:overnightReserves,registry,
    });
    const snap=ev.realSnapshot;
    const mandatory=snap&&snap.status==='ok'?snap.windows.filter(w=>!w.informational):[];
    const windows:QuotaReportWindow[]=mandatory.map(w=>{
      const sim=options.simulatedQuota?.[entry.id];
      const effUsed=sim!==undefined?sim:w.usedPercent;
      const remaining=effUsed===null?null:Math.max(0,100-effUsed);
      const isBlocked=ev.blockingWindows.some(bw=>bw.windowId===w.id);
      const isOvBlocked=ovEv.blockingWindows.some(bw=>bw.windowId===w.id);
      return {
        id:w.id,
        label:windowLabelOf(w.id,w.windowMinutes,entry),
        usedPercent:effUsed,
        remainingPercent:remaining,
        reservePercent:ev.reservePercent,
        overnightReservePercent:ovEv.reservePercent,
        status:w.usedPercent===null?t("cliUpdate.53"):isBlocked?'rezervde':'uygun',
        overnightStatus:w.usedPercent===null?t("cliUpdate.53"):isOvBlocked?'rezervde':'uygun',
        resetsAt:w.resetsAt,
        resetsAtLocal:formatLocalDateTime(w.resetsAt),
      };
    });
    providers.push({
      provider:entry.id,
      displayName:entry.displayName,
      quotaSource:entry.quotaSource,
      status:ev.status,
      statusLabel:statusLabelTr(ev.status),
      overnightStatus:ovEv.status,
      overnightStatusLabel:statusLabelTr(ovEv.status),
      reservePercent:ev.reservePercent,
      overnightReservePercent:ovEv.reservePercent,
      updatedAt:snap?.updatedAt??null,
      updatedAtLocal:formatLocalDateTime(snap?.updatedAt??null),
      source:snap?.source??null,
      reason:ev.reason,
      windows,
    });
  }

  const evalRoles=(reservesOverride?:Record<string,number>):QuotaReportRole[]=>{
    const workerPick=selectProviderForRole('worker','auto',realSnapshots,config,{
      now,stage:'quota-check',samples:options.samples,simulatedQuota:options.simulatedQuota,reservesOverride,registry,
    });
    const chosenWorker=workerPick.ok?workerPick.provider:undefined;
    return (['ceo','worker','reviewer'] as const).map(role=>{
      const sel=selectProviderForRole(role,'auto',realSnapshots,config,{
        now,stage:'quota-check',samples:options.samples,simulatedQuota:options.simulatedQuota,reservesOverride,
        workerProvider:role==='reviewer'?chosenWorker:undefined,registry,
      });
      const preferenceOrder=[...(config.quotaPolicy?.rolePreferences?.[role]??['codex','claude'])];
      if(sel.ok){
        return {
          role,
          eligible:true,
          selectedProvider:sel.provider,
          selectedDisplayName:providerDisplayName(sel.provider,registry),
          preferenceOrder,
          skipped:sel.evaluations.filter(e=>!e.eligible).map(e=>`${e.displayName} (${statusLabelTr(e.status)})`),
          status:'uygun',
          resumeAfter:null,
          resumeAfterLocal:'-',
        };
      }
      const allUnreadable=sel.evaluations.every(e=>e.status==='unreadable');
      return {
        role,
        eligible:false,
        selectedProvider:null,
        selectedDisplayName:null,
        preferenceOrder,
        skipped:sel.evaluations.map(e=>`${e.displayName} (${statusLabelTr(e.status)})`),
        status:allUnreadable?t("cliUpdate.53"):'rezervde',
        resumeAfter:sel.resumeAfter,
        resumeAfterLocal:formatLocalDateTime(sel.resumeAfter),
      };
    });
  };

  return {
    capturedAt:new Date(now).toISOString(),
    anyReadable:formatted.anyReadable,
    reserves:{...config.quotaPolicy.reserves},
    overnightReserves,
    providers,
    roles:evalRoles(),
    overnightRoles:evalRoles(overnightReserves),
    text:formatted.text,
  };
}

/** Formats `npm start -- quota` live CodexBar view (Turkish). */
export function formatQuotaCommandOutput(
  realSnapshots:QuotaSnapshot[],
  config:Config,
  options:{now?:number;samples?:NativeConsumptionSample[];simulatedQuota?:QuotaSimulation|null;registry?:ProviderQuotaRegistry}={},
):{text:string;anyReadable:boolean} {
  const registry=options.registry??DEFAULT_PROVIDER_REGISTRY;
  const now=options.now??Date.now();
  const providers=Object.values(registry);
  const lines:string[]=[t("quotaPolicy.26")];
  if(options.simulatedQuota&&Object.keys(options.simulatedQuota).length){
    lines.push(formatSimulatedQuotaBanner(options.simulatedQuota,registry));
  }

  let anyReadable=false;
  const rows:[string,string,string,string,string,string,string][]=[];
  for(const entry of providers){
    const ev=evaluateProviderQuota(entry.id,realSnapshots,config,{
      role:'worker',now,samples:options.samples,simulatedQuota:options.simulatedQuota,registry,
    });
    const snap=ev.realSnapshot;
    const sim=options.simulatedQuota?.[entry.id];
    const mandatory=snap&&snap.status==='ok'?snap.windows.filter(w=>!w.informational):[];
    if(entry.quotaSource==='none'){
      rows.push([entry.displayName,'-','-','-','-',statusLabelTr(ev.status),'-']);
      continue;
    }
    if(!mandatory.length){
      rows.push([entry.displayName,'-','-','-',`%${ev.reservePercent}`,t("cliUpdate.53"),'-']);
      continue;
    }
    anyReadable=true;
    mandatory.forEach((w,idx)=>{
      const effUsed=sim!==undefined?sim:w.usedPercent;
      const usedStr=effUsed===null?'?':(sim!==undefined&&w.usedPercent!==null?t("quotaPolicy.27", { p0: formatPercent(effUsed), p1: formatPercent(w.usedPercent) }):`%${formatPercent(effUsed)}`);
      const remStr=effUsed===null?'?':`%${formatPercent(Math.max(0,100-effUsed))}`;
      const isBlocked=ev.blockingWindows.some(bw=>bw.windowId===w.id);
      const winStatus=w.usedPercent===null?t("cliUpdate.53"):isBlocked?'rezervde':'uygun';
      rows.push([
        idx===0?entry.displayName:'',
        windowLabelOf(w.id,w.windowMinutes,entry),
        usedStr,
        remStr,
        `%${formatPercent(ev.reservePercent)}`,
        winStatus,
        formatLocalDateTime(w.resetsAt),
      ]);
    });
  }

  const headers:string[]=[t("quotaPolicy.28"),'Pencere',t("quotaPolicy.29"),'Kalan','Rezerv','Durum',t("quotaPolicy.30")];
  const widths=headers.map((h,i)=>Math.max(h.length,...rows.map(r=>r[i].length)));
  const fmt=(cols:readonly string[])=>cols.map((c,i)=>c.padEnd(widths[i])).join('  ').trimEnd();
  lines.push('');
  lines.push(fmt(headers));
  lines.push(fmt(widths.map(w=>'-'.repeat(w))));
  for(const row of rows)lines.push(fmt(row));

  // Per-role eligibility
  lines.push('');
  lines.push(t("quotaPolicy.31"));
  const workerPick=selectProviderForRole('worker','auto',realSnapshots,config,{
    now,stage:'quota-check',samples:options.samples,simulatedQuota:options.simulatedQuota,registry,
  });
  const chosenWorker=workerPick.ok?workerPick.provider:undefined;
  for(const role of ['ceo','worker','reviewer'] as const){
    const sel=selectProviderForRole(role,'auto',realSnapshots,config,{
      now,stage:'quota-check',samples:options.samples,simulatedQuota:options.simulatedQuota,
      workerProvider:role==='reviewer'?chosenWorker:undefined,registry,
    });
    const order=(config.quotaPolicy?.rolePreferences?.[role]??['codex','claude']).join(', ');
    if(sel.ok){
      const skipped=sel.evaluations.filter(e=>!e.eligible).map(e=>`${e.displayName} ${statusLabelTr(e.status)}`);
      const note=skipped.length?` · atlanan: ${skipped.join(', ')}`:'';
      lines.push(`  ${role.padEnd(8)} : uygun -> ${providerDisplayName(sel.provider,registry)} (tercih: ${order}${note})`);
    }else{
      const allUnreadable=sel.evaluations.every(e=>e.status==='unreadable');
      const roleStatus=allUnreadable?t("cliUpdate.53"):'rezervde';
      const resumeNote=sel.resumeAfter?` · en erken ${formatLocalDateTime(sel.resumeAfter)}`:'';
      lines.push(t("quotaPolicy.32", { p0: role.padEnd(8), p1: roleStatus, p2: resumeNote }));
    }
  }
  return {text:lines.join('\n'),anyReadable};
}
