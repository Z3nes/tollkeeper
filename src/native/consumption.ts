// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {assertUnlinked} from '../security.ts';
import {quotaEligible} from '../quota.ts';
import type {Config} from '../config.ts';
import type {NativeProvider,QuotaSnapshot,Role} from '../types.ts';
import {isNativeProvider} from '../types.ts';
import type {LiveRole} from './live-ticket.ts';

type Session={model:string;effort:string;role:LiveRole;provider?:NativeProvider};
export interface NativeConsumptionSample {
  id:string;provider:NativeProvider;model:string|null;effort:string|null;role:LiveRole|null;
  window:string;points:number;sessions:number;at:string;
}

const isTrackedProvider=(p:unknown):p is NativeProvider=>isNativeProvider(p);

export function consumptionDelta(id:string,before:QuotaSnapshot|undefined,after:QuotaSnapshot|undefined,sessions:Session[]):NativeConsumptionSample[] {
  if(!before||!after||!isTrackedProvider(before.provider)||after.provider!==before.provider||before.status!=='ok'||after.status!=='ok'||!sessions.length||
    !(Date.parse(after.updatedAt??'')>Date.parse(before.updatedAt??'')))return [];
  const provider=before.provider;
  const matching=sessions.filter(s=>(s.provider??'codex')===provider);
  if(!matching.length)return [];
  const common=(field:'model'|'effort'|'role')=>matching.every(s=>s[field]===matching[0][field])?matching[0][field]:null;
  return before.windows.flatMap(w=>{
    const next=after.windows.find(a=>a.id===w.id);
    if(w.informational||!next||next.informational||next.resetsAt!==w.resetsAt||w.usedPercent===null||next.usedPercent===null||
      !Number.isFinite(w.usedPercent)||!Number.isFinite(next.usedPercent)||next.usedPercent<w.usedPercent||next.usedPercent>100||w.usedPercent<0)return [];
    return [{id:(provider==='codex'?id:id+':'+provider)+':'+w.id,provider,model:common('model'),effort:common('effort'),role:common('role') as LiveRole|null,
      window:w.id,points:next.usedPercent-w.usedPercent,sessions:matching.length,at:after.updatedAt!}];
  });
}

export function nativeQuota(snapshot:QuotaSnapshot|undefined,config:Config,now:number,role:Role,samples:NativeConsumptionSample[]=[],factor=1,reserveOverride?:number,effort?:string) {
  const {sampleLimit,evidenceMaxAgeDays,safetyFactor}=config.quotaGuard;
  const effectiveConfig=typeof reserveOverride==='number'&&Number.isFinite(reserveOverride)
    ?{...config,quotaStopPercent:Math.max(config.quotaStopPercent,100-reserveOverride),
      overnight:{...config.overnight,ceo_min_remaining_percent:reserveOverride,worker_min_remaining_percent:reserveOverride}}
    :config;
  const liveRole:LiveRole=role.startsWith('ceo')?'ceo':role==='reviewer'?'reviewer':'worker';
  return quotaEligible(snapshot,effectiveConfig,now,role,undefined,w=>{
    const minAt=now-evidenceMaxAgeDays*86400000;
    const all=samples.filter(s=>s.provider===snapshot?.provider&&s.window===w.id&&
      Date.parse(s.at)>=minAt&&Date.parse(s.at)<=now);
    const expand=(subset:NativeConsumptionSample[])=>subset
      .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))
      .slice(0,sampleLimit).flatMap(s=>Array<number>(s.sessions).fill(s.points/s.sessions)).slice(0,sampleLimit).sort((a,b)=>a-b);
    const buckets:NativeConsumptionSample[][]=[];
    if(effort)buckets.push(all.filter(s=>s.role===liveRole&&s.effort===effort));
    buckets.push(all.filter(s=>s.role===liveRole));
    buckets.push(all);
    for(const bucket of buckets){
      const values=expand(bucket);
      if(values.length>=3){
        const middle=Math.floor(values.length/2),median=(values[middle]+values[Math.floor((values.length-1)/2)])/2;
        return {points:Math.min(100,median*safetyFactor*factor),basis:'observed'};
      }
    }
    return {points:(w.windowMinutes!==null&&w.windowMinutes>360?1:3)*factor,basis:'default'};
  });
}

export function quotaRefusal(guard:ReturnType<typeof nativeQuota>,snapshot?:QuotaSnapshot,provider?:NativeProvider):string|null {
  if(guard.eligible)return null;
  const p:NativeProvider=provider??(isNativeProvider(snapshot?.provider)?snapshot!.provider:'codex');
  const name=p==='claude'?'Claude':p==='antigravity-gemini'?'Antigravity (Gemini)':p==='antigravity-claude'?'Antigravity (Claude/GPT)':'Codex';
  const detail=guard.detail;
  const label=detail?.window==='primary'?t("quota.windowPrimary"):detail?.window==='secondary'?t("consumption.1"):(detail?.window??'');
  const reset=detail?snapshot?.windows.find(w=>w.id===detail.window)?.resetsAt:null;

  if(guard.reason==='quota_reset_requires_refresh'){
    return t("consumption.2", { p0: name, p1: label, p2: reset??'bilinmiyor' });
  }
  if(guard.reason==='quota_unknown_or_stale'){
    const isStale=snapshot?.status==='stale'||(snapshot?.status==='ok'&&!!snapshot.updatedAt);
    return isStale
      ?t("consumption.3", { p0: name })
      :t("consumption.4", { p0: name });
  }
  if(guard.reason==='quota_window_unknown'){
    return t("consumption.5", { p0: name });
  }
  if(guard.reason==='entitlement_or_billing_unknown'){
    return t("consumption.6", { p0: name });
  }
  if(!detail){
    return t("consumption.4", { p0: name });
  }
  const fmtPct=(v:number)=>String(Math.round(v*10)/10);
  const used=detail.usedPercent===null?'bilinmiyor':'%'+fmtPct(detail.usedPercent);
  return t("consumption.7", { p0: name, p1: label, p2: used, p3: fmtPct(detail.allowancePoints), p4: fmtPct(detail.reservePercent), p5: reset??'bilinmiyor' });
}

/** Appends only normalized measurements. Reports made by tracked runs are never imported as a second sample. */
export function openNativeConsumption(root:string) {
  const file=path.join(root,'consumption.jsonl');
  assertUnlinked(file);
  const rows=new Map<string,NativeConsumptionSample>();
  if(fs.existsSync(file))for(const line of fs.readFileSync(file,'utf8').split('\n')){
    try{
      const s=JSON.parse(line) as NativeConsumptionSample;
      if(isTrackedProvider(s?.provider)&&typeof s.id==='string'&&typeof s.window==='string'&&Number.isFinite(Date.parse(s.at))&&
        Number.isFinite(s.points)&&s.points>=0&&s.points<=100&&Number.isInteger(s.sessions)&&s.sessions>=1&&s.sessions<=120)rows.set(s.id,s);
    }catch{/* Ignore incomplete rows. */}
  }
  const add=(batch:NativeConsumptionSample[])=>{
    const fresh=batch.filter(s=>!rows.has(s.id));
    if(!fresh.length)return;
    fs.appendFileSync(file,'\n'+fresh.map(s=>JSON.stringify(s)).join('\n')+'\n');
    for(const s of fresh)rows.set(s.id,s);
  };
  for(const entry of fs.readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory())continue;
    const report=path.join(root,entry.name,'report.json');
    try{
      const stat=fs.lstatSync(report);
      if(!stat.isFile()||stat.nlink!==1||stat.size>1_000_000)continue;
      const r=JSON.parse(fs.readFileSync(report,'utf8'));
      if(r.mode==='live'&&!r.consumptionTracked&&Array.isArray(r.sessions)&&r.sessions.length<=120&&
        r.sessions.every((s:Session)=>['ceo','worker','reviewer'].includes(s?.role)&&/^[a-z0-9.-]{1,60}$/.test(s.model)&&/^(low|medium|high|xhigh|max|n\/a)$/.test(s.effort))){
        add(consumptionDelta('report:'+entry.name,r.quota?.before,r.quota?.after,r.sessions));
        if(r.quotas?.claude)add(consumptionDelta('report:'+entry.name,r.quotas.claude.before,r.quotas.claude.after,r.sessions));
        if(r.quotas?.['antigravity-claude'])add(consumptionDelta('report:'+entry.name,r.quotas['antigravity-claude'].before,r.quotas['antigravity-claude'].after,r.sessions));
        if(r.quotas?.['antigravity-gemini'])add(consumptionDelta('report:'+entry.name,r.quotas['antigravity-gemini'].before,r.quotas['antigravity-gemini'].after,r.sessions));
      }
    }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'&&!(e instanceof SyntaxError)&&!(e instanceof TypeError))throw e;}
  }
  return {samples:()=>[...rows.values()],add};
}
