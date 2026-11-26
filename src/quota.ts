// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
import type { Config } from './config.ts';
import { runProcess } from './process.ts';
import { SafeError } from './security.ts';
import type { AntigravityProvider, NativeProvider, PrimaryProvider, Provider, QuotaProvider, QuotaSnapshot, QuotaWindow, Role } from './types.ts';
import { isAntigravityProvider } from './types.ts';

export const NATIVE_QUOTA_PROVIDERS:readonly NativeProvider[]=['codex','claude','antigravity-claude','antigravity-gemini'];

const finite = (v:unknown,min=0,max=Infinity):number|null => typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:null;
const date = (v:unknown):string|null => typeof v==='string'&&Number.isFinite(Date.parse(v))?v:null;
export function normalizeQuota(raw:unknown, maxAgeMs:number, now=Date.now()):QuotaSnapshot[] {
  const rows=Array.isArray(raw)?raw:[];
  return (['codex','claude'] as const).map(provider=>{
    const row=rows.find(v=>v?.provider===provider); const usage=row?.usage;
    const updatedAt=date(usage?.updated_at); const windows:QuotaWindow[]=[];
    const add=(key:string,w:any)=>{ if(w&&typeof w==='object') windows.push({id:key,usedPercent:finite(w.used_percent,0,100),resetsAt:date(w.resets_at),windowMinutes:finite(w.window_minutes,1),informational:w.is_informational===true}); };
    add('primary',usage?.primary);add('secondary',usage?.secondary);
    if(Array.isArray(usage?.extra_rate_windows))for(const extra of usage.extra_rate_windows.slice(0,30))if(typeof extra?.id==='string')add(extra.id.slice(0,100),extra.window);
    const valid=windows.some(w=>w.id==='primary'&&w.usedPercent!==null) && windows.some(w=>w.id==='secondary'&&w.usedPercent!==null);
    const stale=!updatedAt||now-Date.parse(updatedAt)>maxAgeMs||Date.parse(updatedAt)>now+60_000;
    return {provider,capturedAt:new Date(now).toISOString(),updatedAt,
      source:typeof row?.source==='string'?row.source.slice(0,30):null,
      status:!valid?'unavailable':stale?'stale':'ok',windows};
  });
}

/**
 * Normalizes `codexbar-cli usage -p antigravity --source cli -f json` into two separate pool snapshots:
 * - `antigravity-gemini` (pool `antigravity:gemini`: Gemini 5h + Gemini Weekly)
 * - `antigravity-claude` (pool `antigravity:claude-gpt`: Claude/GPT 5-hour + Claude/GPT weekly)
 *
 * Values from CodexBar are already used percent (never inverted). Both 5h and weekly windows with
 * valid `used_percent` and `resets_at` are required; missing, conflicting, stale or non-CLI data fails closed.
 */
export function normalizeAntigravityQuota(raw:unknown, maxAgeMs:number, now=Date.now()):QuotaSnapshot[] {
  const row=Array.isArray(raw)?raw.find(v=>v?.provider==='antigravity'):null;
  const u=row?.usage;
  const updatedAt=date(u?.updated_at);
  const stale=!updatedAt||now-Date.parse(updatedAt)>maxAgeMs||Date.parse(updatedAt)>now+60_000;
  const source=row?.source==='cli'?'cli':null;

  return (['antigravity-gemini','antigravity-claude'] as const satisfies readonly AntigravityProvider[]).map(provider=>{
    const candidates:{id:'primary'|'secondary';minutes:number;value:any}[]=[];
    if(provider==='antigravity-gemini'){
      if(u?.primary_label==='Gemini 5h'||u?.primary?.window_minutes===300)candidates.push({id:'primary',minutes:300,value:u?.primary});
      if(u?.secondary_label==='Gemini Weekly'||u?.secondary?.window_minutes===10080)candidates.push({id:'secondary',minutes:10080,value:u?.secondary});
    }else if(Array.isArray(u?.extra_rate_windows)){
      for(const extra of u.extra_rate_windows){
        if(extra?.id==='antigravity-quota-summary-claude-gpt-3p-5h')candidates.push({id:'primary',minutes:300,value:extra.window});
        if(extra?.id==='antigravity-quota-summary-claude-gpt-3p-weekly')candidates.push({id:'secondary',minutes:10080,value:extra.window});
      }
    }
    let invalid=source!=='cli';
    const windows:QuotaWindow[]=[];
    for(const {id,minutes,value:w} of candidates){
      const usedPercent=w?.usage_known===false?null:finite(w?.used_percent,0,100);
      const resetsAt=date(w?.resets_at);
      const windowMinutes=finite(w?.window_minutes,1);
      const win:QuotaWindow={id,usedPercent,resetsAt,windowMinutes,informational:w?.is_informational===true};
      if(usedPercent===null||!resetsAt||win.informational||windowMinutes!==minutes)invalid=true;
      const dup=windows.find(x=>x.id===id);
      if(dup){
        if(JSON.stringify(dup)!==JSON.stringify(win))invalid=true;
      }else{
        windows.push(win);
      }
    }
    const hasBoth=windows.some(w=>w.id==='primary')&&windows.some(w=>w.id==='secondary');
    return {
      provider,
      capturedAt:new Date(now).toISOString(),
      updatedAt,
      source,
      status:invalid||!hasBoth?'unavailable':stale?'stale':'ok',
      windows,
    };
  });
}

/** Observed account-wide percentage points one call may consume, per quota window. Built by consumption.ts. */
export interface CallAllowance {
  byWindow:Record<string,{points:number;samples:number}>;
  /** Multiplier for the selected effort and model (routing.ts). Applies to defaults and observations alike; never below 1. */
  factor?:number;
}
export interface GuardDetail {
  window:string; usedPercent:number|null; allowancePoints:number; allowanceBasis:'default'|'observed'|'default-floor';
  reservePercent:number; projectedRemainingPercent:number|null;
}
/**
 * Headroom a single call must leave free in a window. The conservative default is a floor until there is enough
 * comparable evidence: observations can raise the allowance at any sample size, but lower it only at minSamples.
 */
export function windowAllowance(w:QuotaWindow,config:Config,allowance?:CallAllowance):{points:number;basis:GuardDetail['allowanceBasis']} {
  const g=config.quotaGuard;
  const fallback=w.windowMinutes!==null&&w.windowMinutes>360?g.defaultLongWindowPoints:g.defaultShortWindowPoints;
  const factor=typeof allowance?.factor==='number'&&Number.isFinite(allowance.factor)?Math.max(1,allowance.factor):1;
  const scale=(points:number)=>factor===1?points:Math.min(100,Math.ceil(points*factor));
  const observed=allowance?.byWindow[w.id];
  if(!observed||!Number.isFinite(observed.points)||observed.samples<1)return {points:scale(fallback),basis:'default'};
  if(observed.samples>=g.minSamples)return {points:scale(Math.max(1,observed.points)),basis:'observed'};
  return observed.points>fallback?{points:scale(observed.points),basis:'observed'}:{points:scale(fallback),basis:'default-floor'};
}
/**
 * A call may start only if, after spending its allowance, every non-informational window still keeps MORE than the
 * role's reserve. Unknown, stale or past-reset data is never eligible. The reserve thresholds are not altered here.
 */
export function quotaEligible(snapshot:QuotaSnapshot|undefined, config:Config, now=Date.now(),role:Role='worker',allowance?:CallAllowance,
  estimate=windowAllowance):{eligible:boolean;reason:string;detail?:GuardDetail} {
  if(snapshot&&(snapshot.billing==='unknown'||snapshot.entitlement==='unknown'||snapshot.entitlement==='free'))return {eligible:false,reason:'entitlement_or_billing_unknown'};
  if(snapshot?.provider==='kimi'&&(snapshot.entitlement!=='subscription'||snapshot.billing!=='subscription-only'))return {eligible:false,reason:'entitlement_or_billing_unknown'};
  if(!snapshot||snapshot.status!=='ok'||!snapshot.updatedAt||now-Date.parse(snapshot.updatedAt)>config.quotaMaxAgeMs)return {eligible:false,reason:'quota_unknown_or_stale'};
  if(!Number.isFinite(Date.parse(snapshot.updatedAt))||Date.parse(snapshot.updatedAt)>now+60000||!snapshot.windows.some(w=>!w.informational))return {eligible:false,reason:'quota_window_unknown'};
  // Conservative: scoped model windows also count. Informational reset-credit counters never count.
  const reserve=role.startsWith('ceo')?config.overnight.ceo_min_remaining_percent:config.overnight.worker_min_remaining_percent;
  let tightest:GuardDetail|undefined;
  for(const w of snapshot.windows.filter(w=>!w.informational)){
    const a=estimate(w,config,allowance);
    const detail:GuardDetail={window:w.id,usedPercent:w.usedPercent,allowancePoints:a.points,allowanceBasis:a.basis,reservePercent:reserve,
      projectedRemainingPercent:w.usedPercent===null?null:100-w.usedPercent-a.points};
    if(w.usedPercent===null||!Number.isFinite(w.usedPercent)||w.usedPercent<0||w.usedPercent>100)return {eligible:false,reason:'quota_window_unknown',detail};
    if(w.resetsAt&&Date.parse(w.resetsAt)<=now)return {eligible:false,reason:'quota_reset_requires_refresh',detail};
    if(w.usedPercent>=Math.min(config.quotaStopPercent,100-reserve))return {eligible:false,reason:'quota_reserve_protected',detail};
    if(detail.projectedRemainingPercent!<=reserve)return {eligible:false,reason:'estimated_consumption_would_cross_reserve',detail};
    if(!tightest||detail.projectedRemainingPercent!<tightest.projectedRemainingPercent!)tightest=detail;
  }
  return {eligible:true,reason:'within_policy',detail:tightest};
}
export class QuotaWait extends SafeError {
  role:Role; snapshots:QuotaSnapshot[];
  /** Epoch ms before which no resume should be attempted (provider-stated or default rate-limit wait). */
  notBefore:number|null; detail:unknown;
  /** Effort levels the router tried before giving up (routing.ts). */
  routing:unknown=null;
  constructor(role:Role,snapshots:QuotaSnapshot[],message:string,notBefore:number|null=null,detail:unknown=null){
    super('WAITING_QUOTA',message);this.role=role;this.snapshots=snapshots;this.notBefore=notBefore;this.detail=detail;
  }
}
/** `excluded` providers are skipped as worker candidates (failed this step, or in a rate-limit cooldown). */
export function scheduleProvider(role:Role,preference:Provider|'auto',snapshots:QuotaSnapshot[],config:Config,ceoProvider:Provider,
  allowances:Partial<Record<Provider,CallAllowance>>={},excluded:Provider[]=[],ceoAllowance?:CallAllowance,independent=false):Provider {
  const ceo=quotaEligible(snapshots.find(q=>q.provider===ceoProvider),config,Date.now(),'ceo-plan',ceoAllowance??allowances[ceoProvider]);
  if(!independent&&!ceo.eligible)throw new QuotaWait(role,snapshots,t("quota.1"),null,
    {provider:ceoProvider,reason:ceo.reason,guard:ceo.detail??null});
  if(role.startsWith('ceo'))return ceoProvider;
  const first=preference==='auto'?config.defaultProvider:preference;
  const candidates:Provider[]=[first,...(['codex','claude'] as const).filter(p=>p!==first)];
  const checks=candidates.map(p=>({provider:p,excluded:excluded.includes(p),...quotaEligible(snapshots.find(q=>q.provider===p),config,Date.now(),role,allowances[p])}));
  const chosen=checks.find(c=>!c.excluded&&c.eligible);
  if(!chosen)throw new QuotaWait(role,snapshots,t("quota.2"),null,
    checks.map(c=>({provider:c.provider,excluded:c.excluded,reason:c.reason,guard:c.detail??null})));
  return chosen.provider;
}
export interface CaptureQuotaOptions {
  runner?:typeof runProcess;
  retryDelayMs?:number;
  sleep?:(ms:number,signal?:AbortSignal)=>Promise<void>;
  now?:()=>number;
  /** Optional explicit provider list (supports `antigravity-gemini` and `antigravity-claude`). Defaults to `['codex','claude']`. */
  providers?:readonly QuotaProvider[];
}

const DEFAULT_RETRY_DELAY_MS=2500;
let codexBarChain:Promise<void>=Promise.resolve();

/** Ensures two CodexBar CLI invocations never execute concurrently in this Host process. */
function serializeCodexBar<T>(fn:()=>Promise<T>):Promise<T> {
  const run=codexBarChain.then(fn,fn);
  codexBarChain=run.then(()=>{},()=>{});
  return run;
}

function cancellableSleep(ms:number,signal?:AbortSignal):Promise<void> {
  if(ms<=0)return Promise.resolve();
  if(signal?.aborted)return Promise.reject(new SafeError('CANCELLED',t("errors.CANCELLED")));
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve();},ms);
    const onAbort=()=>{clearTimeout(timer);reject(new SafeError('CANCELLED',t("errors.CANCELLED")));};
    signal?.addEventListener('abort',onAbort,{once:true});
  });
}

export function snapshotWindowResetPassed(snapshot:QuotaSnapshot|undefined,now=Date.now()):boolean {
  if(!snapshot)return false;
  return snapshot.windows.some(w=>!w.informational&&w.resetsAt!==null&&Date.parse(w.resetsAt)<=now);
}

export function isSnapshotReusable(snapshot:QuotaSnapshot|undefined,maxAgeMs:number,now=Date.now()):snapshot is QuotaSnapshot {
  if(!snapshot||snapshot.status!=='ok'||!snapshot.updatedAt)return false;
  const updated=Date.parse(snapshot.updatedAt);
  if(!Number.isFinite(updated)||now-updated>maxAgeMs||updated>now+60_000)return false;
  if(!snapshot.windows.some(w=>!w.informational))return false;
  return !snapshotWindowResetPassed(snapshot,now);
}

export async function captureQuota(
  config:Config,
  cwd:string,
  signal?:AbortSignal,
  excluded:QuotaProvider[]=[],
  options:CaptureQuotaOptions={},
):Promise<QuotaSnapshot[]> {
  const runner=options.runner??runProcess;
  const retryDelayMs=options.retryDelayMs??DEFAULT_RETRY_DELAY_MS;
  const sleep=options.sleep??cancellableSleep;
  const now=options.now??Date.now;
  const requested:readonly QuotaProvider[]=options.providers??(['codex','claude'] as const);
  const targets=requested.filter(p=>p!=='kimi'&&!excluded.includes(p));
  if(!targets.length)return [];

  return serializeCodexBar(async()=>{
    const fetchPrimary=async(provider:PrimaryProvider):Promise<QuotaSnapshot>=>{
      const attempt=async():Promise<QuotaSnapshot>=>{
        try{
          const p=await runner({executable:config.executables.codexbar,args:['usage','-p',provider,'-f','json'],cwd,timeoutMs:20000,signal});
          let raw:unknown=null;
          if(p.exitCode===0)try{raw=JSON.parse(p.stdout.replace(/^\uFEFF/,''));}catch{}
          return normalizeQuota(raw,config.quotaMaxAgeMs,now()).find(q=>q.provider===provider)!;
        }catch(e){
          if(e instanceof SafeError&&e.code==='CANCELLED')throw e;
          return normalizeQuota(null,config.quotaMaxAgeMs,now()).find(q=>q.provider===provider)!;
        }
      };
      const first=await attempt();
      if(first.status==='ok')return first;
      await sleep(retryDelayMs,signal);
      return await attempt();
    };
    const fetchAntigravity=async():Promise<QuotaSnapshot[]>=>{
      const attempt=async():Promise<QuotaSnapshot[]>=>{
        try{
          const p=await runner({executable:config.executables.codexbar,args:['usage','-p','antigravity','--source','cli','-f','json'],cwd,timeoutMs:20000,signal});
          let raw:unknown=null;
          if(p.exitCode===0)try{raw=JSON.parse(p.stdout.replace(/^\uFEFF/,''));}catch{}
          return normalizeAntigravityQuota(raw,config.quotaMaxAgeMs,now());
        }catch(e){
          if(e instanceof SafeError&&e.code==='CANCELLED')throw e;
          return normalizeAntigravityQuota(null,config.quotaMaxAgeMs,now());
        }
      };
      const first=await attempt();
      if(first.some(s=>s.status==='ok'))return first;
      await sleep(retryDelayMs,signal);
      return await attempt();
    };

    const byProvider=new Map<QuotaProvider,QuotaSnapshot>();
    const needAgy=targets.some(isAntigravityProvider);
    for(const provider of targets){
      if(provider==='codex'||provider==='claude'){
        byProvider.set(provider,await fetchPrimary(provider));
      }
    }
    if(needAgy){
      for(const snap of await fetchAntigravity()){
        byProvider.set(snap.provider,snap);
      }
    }
    return targets.map(p=>byProvider.get(p)!);
  });
}

export interface QuotaReaderOptions extends CaptureQuotaOptions {
  capture?:typeof captureQuota;
  defaultProviders?:readonly NativeProvider[];
}

/**
 * Per-run Host quota manager:
 * - Serializes CodexBar calls with one retry (2.5 s backoff) via `captureQuota`.
 * - Reuses the last good snapshot per provider while younger than `config.quotaMaxAgeMs` and no window reset has passed.
 * - Forces a fresh read whenever any window's `resetsAt` has passed (never reuses a pre-reset snapshot).
 */
export function createQuotaReader(config:Config,options:QuotaReaderOptions={}) {
  const now=options.now??Date.now;
  const defaultProviders:readonly NativeProvider[]=options.defaultProviders??['codex','claude'];
  const doCapture=options.capture??((cfg,cwd,sig,excl,opts)=>captureQuota(cfg,cwd,sig,excl,{...options,...opts}));
  const lastGood:Partial<Record<NativeProvider,QuotaSnapshot>>={};
  const lastSeen:Partial<Record<NativeProvider,QuotaSnapshot>>={};

  async function read(
    cwd:string,
    signal?:AbortSignal,
    opts:{forceFresh?:boolean;providers?:readonly NativeProvider[]}={},
  ):Promise<QuotaSnapshot[]> {
    const providers:readonly NativeProvider[]=opts.providers??defaultProviders;
    const currentNow=now();
    const result=new Map<NativeProvider,QuotaSnapshot>();
    const toFetch:NativeProvider[]=[];

    for(const p of providers){
      const cached=lastGood[p];
      const resetPassed=snapshotWindowResetPassed(cached,currentNow);
      if(!opts.forceFresh&&!resetPassed&&isSnapshotReusable(cached,config.quotaMaxAgeMs,currentNow)){
        result.set(p,cached);
      }else{
        toFetch.push(p);
      }
    }

    if(toFetch.length){
      const excluded:QuotaProvider[]=(['codex','claude','antigravity-claude','antigravity-gemini','kimi'] as const).filter(p=>!(toFetch as readonly QuotaProvider[]).includes(p));
      const fetched=await doCapture(config,cwd,signal,excluded,{providers:toFetch});
      const afterNow=now();
      for(const p of toFetch){
        const fallback=isAntigravityProvider(p)
          ?normalizeAntigravityQuota(null,config.quotaMaxAgeMs,afterNow).find(q=>q.provider===p)!
          :normalizeQuota(null,config.quotaMaxAgeMs,afterNow).find(q=>q.provider===p)!;
        const fresh=fetched.find(q=>q.provider===p)??fallback;
        lastSeen[p]=fresh;
        if(fresh.status==='ok'&&!snapshotWindowResetPassed(fresh,afterNow)){
          lastGood[p]=fresh;
          result.set(p,fresh);
        }else{
          const cached=lastGood[p];
          if(!opts.forceFresh&&isSnapshotReusable(cached,config.quotaMaxAgeMs,afterNow)){
            result.set(p,cached);
          }else{
            result.set(p,fresh);
          }
        }
      }
    }

    return providers.map(p=>result.get(p)!);
  }

  return {
    read,
    lastGood:(p:NativeProvider)=>lastGood[p],
    lastSeen:(p:NativeProvider)=>lastSeen[p],
  };
}
export function quotaDelta(before:QuotaSnapshot[],after:QuotaSnapshot[]):unknown[] {
  return before.flatMap(b=>b.windows.map(w=>{
    const a=after.find(v=>v.provider===b.provider)?.windows.find(v=>v.id===w.id);
    const comparable=a&&w.resetsAt===a.resetsAt&&w.usedPercent!==null&&a.usedPercent!==null;
    return {provider:b.provider,window:w.id,observedPercentagePointDelta:comparable?a!.usedPercent!-w.usedPercent!:null,
      resetChanged:!!a&&w.resetsAt!==a.resetsAt,attribution:'account-wide observation; not task token consumption'};
  }));
}
