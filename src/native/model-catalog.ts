// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Host-owned model discovery and dynamic model catalog (.state/catalog.json).
 *
 * Discovery uses ONLY documented, model-free commands of the installed CLIs:
 * - Codex: `codex --no-daemon debug models --bundled` (local bundled JSON metadata; zero model or network calls)
 * - Claude: `claude --help` (documented aliases such as sonnet/opus/fable/haiku + --effort levels; concrete model IDs are
 *   captured per session when stream-json reports them)
 * - Antigravity: `agy models` (tab-separated list mapped to antigravity-gemini / antigravity-claude quota pools)
 *
 * No model, CEO, Worker, or Reviewer can modify `.state/catalog.json`. Models marked `gone`, `disabled`, or `new`
 * are never selected or admitted into grants.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {CatalogEffort,Config,ModelCatalogEntry} from '../config.ts';
import {PROJECT} from '../config.ts';
import {runProcess} from '../process.ts';
import {EFFORT_ORDER,isEffort,modelProvider,registerDynamicModels} from '../routing.ts';
import {SafeError} from '../security.ts';
import {isAntigravityProvider,isNativeProvider} from '../types.ts';
import type {Effort,NativeProvider} from '../types.ts';
import {MODEL_ID} from './grant.ts';
import {atomicWriteJson} from './overnight-queue.ts';

export const NATIVE_PROVIDERS:readonly NativeProvider[]=['codex','claude','antigravity-claude','antigravity-gemini'];

export type CatalogModelStatus='new'|'enabled'|'unavailable'|'disabled'|'gone';
export type CatalogModelSource='discovered'|'user';
export type CatalogModelMaturity='proven'|'probation';

export interface CatalogModelRecord {
  provider:NativeProvider;
  model:string;
  displayName:string|null;
  /** Logical model family ID (e.g. `gemini-4-neon` for `gemini-4-neon-high`). Defaults to `model`. */
  family?:string;
  /** Display name of the model family without the trailing effort label (e.g. `Gemini 4 Neon`). */
  familyDisplayName?:string|null;
  /** Concrete effort tier represented by this provider ID (for Antigravity suffixed slugs). */
  variantEffort?:CatalogEffort;
  /** True for internal provider models (e.g. Antigravity orchestrator meta-models) hidden from role pickers. */
  hiddenFromRolePickers?:boolean;
  /** Plain Turkish reason explaining why this model is hidden from role pickers. */
  hiddenReason?:string|null;
  efforts:CatalogEffort[];
  firstSeen:string;
  lastSeen:string;
  status:CatalogModelStatus;
  source:CatalogModelSource;
  autoEnabled:boolean;
  /** Verification maturity for enabled models: 'proven' or 'probation'. */
  maturity?:CatalogModelMaturity;
  /** ISO timestamp of the most recent completed live session on this model. */
  lastSuccessAt?:string|null;
  lastSuccessEffort?:CatalogEffort;
  /** Optional plain Turkish reason explaining why an older/unparseable model stayed or returned to 'new'. */
  statusReason?:string|null;
  lastError:string|null;
  lastResolvedModel?:string|null;
  lastResolvedAt?:string|null;
}

export interface CatalogVariantSummary {
  effort:CatalogEffort;
  providerModelId:string;
  status:CatalogModelStatus;
  statusLabel:string;
  maturity:CatalogModelMaturity|null;
  autoEnabled:boolean;
  lastSuccessAt:string|null;
  lastError:string|null;
  selectable:boolean;
}

export interface CatalogModelFamily {
  provider:NativeProvider;
  family:string;
  displayName:string|null;
  efforts:CatalogEffort[];
  variants:Record<string,CatalogVariantSummary>;
  status:CatalogModelStatus;
  statusLabel:string;
  maturity:CatalogModelMaturity|null;
  autoEnabled:boolean;
  resolvedModel:string|null;
  hiddenFromRolePickers:boolean;
  hiddenReason:string|null;
  selectable:boolean;
}

export interface ModelCatalogFile {
  version:1|2;
  updatedAt:string;
  lastDiscoveredAt:string|null;
  discoveryNotes:Partial<Record<NativeProvider,string>>;
  models:CatalogModelRecord[];
}

export interface DiscoveredModel {
  provider:NativeProvider;
  model:string;
  displayName:string|null;
  efforts:CatalogEffort[];
}

export interface ProviderDiscoveryResult {
  ok:boolean;
  models:DiscoveredModel[];
  note:string;
  error:string|null;
}

export interface RoleModelOverride {
  model?:string;
  effort?:CatalogEffort|'auto';
}

export interface RoleModelSelection {
  ceo?:RoleModelOverride;
  worker?:RoleModelOverride;
  reviewer?:RoleModelOverride;
}

export function catalogFilePath(projectRoot:string=PROJECT):string {
  return path.join(path.resolve(projectRoot),'.state','catalog.json');
}

const VALID_STATUSES=new Set<CatalogModelStatus>(['new','enabled','unavailable','disabled','gone']);
const VALID_SOURCES=new Set<CatalogModelSource>(['discovered','user']);
const VALID_MATURITIES=new Set<CatalogModelMaturity>(['proven','probation']);
const VALID_CATALOG_EFFORTS=new Set<CatalogEffort>([...EFFORT_ORDER,'n/a']);

// ---------------------------------------------------------------- Family + effort derivation & display helpers

const EFFORT_SUFFIX_RE=/^(.*?)-(low|medium|high|xhigh|max|ultra)$/i;
const DISPLAY_EFFORT_PAREN_RE=/\s*\((low|medium|high|xhigh|max|ultra)\)\s*$/i;
const INTERNAL_ORCHESTRATOR_RE=/^gemini-pro-orchestrator(?:$|-)/i;
export const INTERNAL_ORCHESTRATOR_HIDDEN_REASON=t("modelCatalog.1");

export function isAntigravityInternalOrchestrator(modelId:string):boolean {
  return INTERNAL_ORCHESTRATOR_RE.test(modelId.trim());
}

/**
 * Derives logical family ID, effort tier, and family display name from Antigravity discovery data
 * (slug suffix like `-high`/`-xhigh` and display label like `"Gemini 4 Neon (High)"`).
 * Unknown patterns stay single models with effort `n/a`. No hard-coded model table.
 */
export function deriveAntigravityFamilyAndEffort(
  modelId:string,
  displayName?:string|null,
):{family:string;effort:CatalogEffort;familyDisplayName:string|null} {
  const cleanId=modelId.trim();
  const cleanDisplay=displayName?.trim()||null;
  const suffixMatch=EFFORT_SUFFIX_RE.exec(cleanId);
  if(suffixMatch){
    const base=suffixMatch[1];
    const eff=suffixMatch[2].toLowerCase() as Effort;
    if(base&&MODEL_ID.test(base)&&isEffort(eff)){
      const strippedDisplay=cleanDisplay?cleanDisplay.replace(DISPLAY_EFFORT_PAREN_RE,'').trim()||cleanDisplay:null;
      return {family:base,effort:eff,familyDisplayName:strippedDisplay};
    }
  }
  return {family:cleanId,effort:'n/a',familyDisplayName:cleanDisplay};
}

/**
 * Splits a `(provider, model, effort)` triple into canonical `(family, effort)` for display, reports, and summaries.
 * Converts legacy Antigravity suffixed IDs (e.g. `gemini-4-neon-high` + `n/a`) into `gemini-4-neon` + `high`.
 */
export function splitModelEffortForDisplay(
  provider:string,
  model:string,
  effort?:string|null,
):{family:string;effort:CatalogEffort} {
  if(isAntigravityProvider(provider)){
    const derived=deriveAntigravityFamilyAndEffort(model,null);
    if(derived.effort!=='n/a'){
      return {family:derived.family,effort:derived.effort};
    }
  }
  const cleanEff=(effort&&VALID_CATALOG_EFFORTS.has(effort as CatalogEffort)?effort:'n/a') as CatalogEffort;
  return {family:model,effort:cleanEff};
}

export function formatModelEffortDisplay(provider:string,model:string,effort?:string|null):string {
  const split=splitModelEffortForDisplay(provider,model,effort);
  return `${provider}/${split.family}/${split.effort}`;
}

export function sortCatalogEfforts(efforts:readonly CatalogEffort[]):CatalogEffort[] {
  const uniq=[...new Set(efforts)];
  return uniq.sort((a,b)=>{
    if(a==='n/a'&&b==='n/a')return 0;
    if(a==='n/a')return 1;
    if(b==='n/a')return -1;
    return EFFORT_ORDER.indexOf(a)-EFFORT_ORDER.indexOf(b);
  });
}

function enrichRecordFamilyMetadata(rec:CatalogModelRecord):boolean {
  let changed=false;
  if(isAntigravityProvider(rec.provider)){
    const derived=deriveAntigravityFamilyAndEffort(rec.model,rec.displayName);
    if(rec.family!==derived.family){rec.family=derived.family;changed=true;}
    if(rec.variantEffort!==derived.effort){rec.variantEffort=derived.effort;changed=true;}
    if(derived.familyDisplayName&&rec.familyDisplayName!==derived.familyDisplayName){
      rec.familyDisplayName=derived.familyDisplayName;changed=true;
    }else if(rec.familyDisplayName===undefined){
      rec.familyDisplayName=derived.familyDisplayName;changed=true;
    }
    if(isAntigravityInternalOrchestrator(rec.model)){
      if(!rec.hiddenFromRolePickers){rec.hiddenFromRolePickers=true;changed=true;}
      if(!rec.hiddenReason){rec.hiddenReason=INTERNAL_ORCHESTRATOR_HIDDEN_REASON;changed=true;}
    }
  }else{
    if(rec.family!==rec.model){rec.family=rec.model;changed=true;}
    if(rec.familyDisplayName===undefined){rec.familyDisplayName=rec.displayName;changed=true;}
  }
  return changed;
}

/**
 * Ensures display names are unique within each provider. When two models in the same provider share
 * an identical displayName (e.g. a gone model and a newer model both named "Orchestrator (Argon)"),
 * disambiguates them deterministically by appending ` [modelId]`.
 */
export function disambiguateCatalogDisplayNames(models:CatalogModelRecord[]):boolean {
  let changed=false;
  const groups=new Map<string,CatalogModelRecord[]>();
  for(const rec of models){
    const raw=rec.displayName?.trim();
    if(!raw)continue;
    const base=raw.replace(/\s+\[[^\]]+\]$/,'').trim();
    const key=`${rec.provider}::${base.toLowerCase()}`;
    const list=groups.get(key)??[];
    list.push(rec);
    groups.set(key,list);
  }
  for(const list of groups.values()){
    if(list.length<2)continue;
    for(const rec of list){
      const base=(rec.displayName??'').replace(/\s+\[[^\]]+\]$/,'').trim();
      const target=`${base} [${rec.model}]`;
      if(rec.displayName!==target){
        rec.displayName=target;
        changed=true;
      }
      if(isAntigravityProvider(rec.provider)&&rec.variantEffort==='n/a'){
        if(rec.familyDisplayName!==target){
          rec.familyDisplayName=target;
          changed=true;
        }
      }
    }
  }
  return changed;
}

const STATUS_PRIORITY:Record<string,number>={
  'enabled:proven':6,
  'enabled:probation':5,
  'new':4,
  'unavailable':3,
  'disabled':2,
  'gone':1,
};

function variantRank(rec:CatalogModelRecord,config?:Config):number {
  if(rec.status==='enabled')return isModelProven(rec,config)?STATUS_PRIORITY['enabled:proven']:STATUS_PRIORITY['enabled:probation'];
  return STATUS_PRIORITY[rec.status]??0;
}

/**
 * Groups catalog records into logical model families with per-variant status, maturity, and provider ID mapping.
 * Codex and Claude models remain 1:1 families with their native effort arrays; Antigravity suffixed models
 * collapse into one family per base slug with real efforts mapped to exact provider IDs.
 */
export function buildCatalogFamilies(catalog:ModelCatalogFile,config?:Config):CatalogModelFamily[] {
  const byKey=new Map<string,CatalogModelRecord[]>();
  const order:string[]=[];
  for(const rec of catalog.models){
    enrichRecordFamilyMetadata(rec);
    const family=rec.family??rec.model;
    const key=`${rec.provider}::${family}`;
    if(!byKey.has(key)){byKey.set(key,[]);order.push(key);}
    byKey.get(key)!.push(rec);
  }
  const families:CatalogModelFamily[]=[];
  for(const key of order){
    const recs=byKey.get(key)!;
    const first=recs[0];
    const provider=first.provider;
    const family=first.family??first.model;
    const hiddenFromRolePickers=recs.every(r=>r.hiddenFromRolePickers===true);
    const hiddenReason=recs.find(r=>r.hiddenReason)?.hiddenReason??null;

    if(isAntigravityProvider(provider)){
      const variants:Record<string,CatalogVariantSummary>={};
      const efforts:CatalogEffort[]=[];
      let bestRec=recs[0];
      for(const rec of recs){
        const eff=rec.variantEffort??deriveAntigravityFamilyAndEffort(rec.model,rec.displayName).effort;
        const maturity=rec.status==='enabled'?(isModelProven(rec,config)?'proven':'probation'):null;
        const selectable=!hiddenFromRolePickers&&rec.status!=='disabled'&&rec.status!=='gone';
        variants[eff]={
          effort:eff,
          providerModelId:rec.model,
          status:rec.status,
          statusLabel:statusLabelTr(rec),
          maturity,
          autoEnabled:rec.autoEnabled,
          lastSuccessAt:rec.lastSuccessAt??null,
          lastError:rec.lastError??null,
          selectable,
        };
        if(!efforts.includes(eff))efforts.push(eff);
        if(variantRank(rec,config)>variantRank(bestRec,config))bestRec=rec;
      }
      const sortedEfforts=sortCatalogEfforts(efforts);
      const bestMaturity=bestRec.status==='enabled'?(isModelProven(bestRec,config)?'proven':'probation'):null;
      const displayName=recs.find(r=>r.familyDisplayName)?.familyDisplayName??first.displayName??null;
      const selectable=!hiddenFromRolePickers&&Object.values(variants).some(v=>v.selectable);
      families.push({
        provider,
        family,
        displayName,
        efforts:sortedEfforts,
        variants,
        status:bestRec.status,
        statusLabel:statusLabelTr(bestRec),
        maturity:bestMaturity,
        autoEnabled:recs.some(r=>r.autoEnabled),
        resolvedModel:bestRec.lastResolvedModel??null,
        hiddenFromRolePickers,
        hiddenReason,
        selectable,
      });
    }else{
      const rec=first;
      const maturity=rec.status==='enabled'?(isModelProven(rec,config)?'proven':'probation'):null;
      const selectable=!hiddenFromRolePickers&&rec.status!=='disabled'&&rec.status!=='gone';
      const sortedEfforts=sortCatalogEfforts(rec.efforts);
      const variants:Record<string,CatalogVariantSummary>={};
      for(const eff of sortedEfforts){
        variants[eff]={
          effort:eff,
          providerModelId:rec.model,
          status:rec.status,
          statusLabel:statusLabelTr(rec),
          maturity,
          autoEnabled:rec.autoEnabled,
          lastSuccessAt:rec.lastSuccessAt??null,
          lastError:rec.lastError??null,
          selectable,
        };
      }
      families.push({
        provider,
        family,
        displayName:rec.displayName,
        efforts:sortedEfforts,
        variants,
        status:rec.status,
        statusLabel:statusLabelTr(rec),
        maturity,
        autoEnabled:rec.autoEnabled,
        resolvedModel:rec.lastResolvedModel??null,
        hiddenFromRolePickers,
        hiddenReason,
        selectable,
      });
    }
  }
  return families;
}

export interface ResolvedCatalogVariant {
  provider:NativeProvider;
  family:string;
  effort:CatalogEffort;
  providerModelId:string;
  record:CatalogModelRecord|null;
}

/**
 * Resolves either a new split `(family, effort)` pair OR a legacy full provider ID (e.g. `gemini-4-neon-high`)
 * to its canonical family, effort, exact provider ID, and underlying catalog record.
 */
export function resolveCatalogModelAndEffort(
  catalog:ModelCatalogFile|null|undefined,
  provider:NativeProvider,
  modelOrFamily:string,
  effort?:CatalogEffort|'auto'|null,
):ResolvedCatalogVariant|null {
  const models=(catalog?.models??[]).filter(m=>m.provider===provider);
  const desiredEffort=effort&&effort!=='auto'?effort:undefined;

  // 1. Exact concrete record match (covers codex/claude AND legacy full Antigravity IDs like `gemini-4-neon-high`)
  const exact=models.find(m=>m.model===modelOrFamily);
  if(exact){
    enrichRecordFamilyMetadata(exact);
    if(isAntigravityProvider(provider)){
      const varEff=exact.variantEffort??deriveAntigravityFamilyAndEffort(exact.model,exact.displayName).effort;
      const fam=exact.family??exact.model;
      // If caller passed a different concrete effort on a legacy ID (unlikely), try that variant in the same family
      if(desiredEffort&&desiredEffort!=='n/a'&&desiredEffort!==varEff){
        const sibling=models.find(m=>(m.family??deriveAntigravityFamilyAndEffort(m.model,m.displayName).family)===fam
          &&(m.variantEffort??deriveAntigravityFamilyAndEffort(m.model,m.displayName).effort)===desiredEffort);
        if(sibling)return {provider,family:fam,effort:desiredEffort,providerModelId:sibling.model,record:sibling};
      }
      return {provider,family:fam,effort:varEff,providerModelId:exact.model,record:exact};
    }
    const eff=desiredEffort??exact.efforts[0]??'medium';
    return {provider,family:exact.model,effort:eff,providerModelId:exact.model,record:exact};
  }

  // 2. Family match (for Antigravity split form like `gemini-4-neon` + `high`)
  if(isAntigravityProvider(provider)){
    const familyRecs=models.filter(m=>{
      enrichRecordFamilyMetadata(m);
      return m.family===modelOrFamily;
    });
    if(familyRecs.length){
      if(desiredEffort){
        const hit=familyRecs.find(m=>m.variantEffort===desiredEffort);
        if(hit)return {provider,family:modelOrFamily,effort:desiredEffort,providerModelId:hit.model,record:hit};
        return null;
      }
      // No effort specified -> pick best variant (prefer medium if enabled, else highest-ranked variant)
      const best=[...familyRecs].sort((a,b)=>{
        const rDiff=variantRank(b)-variantRank(a);
        if(rDiff!==0)return rDiff;
        if(a.variantEffort==='medium')return -1;
        if(b.variantEffort==='medium')return 1;
        return 0;
      })[0];
      return {provider,family:modelOrFamily,effort:best.variantEffort??'n/a',providerModelId:best.model,record:best};
    }
    // 3. Fallback when catalog has no entry yet (e.g. unit test with unseeded catalog)
    const derived=deriveAntigravityFamilyAndEffort(modelOrFamily,null);
    if(derived.effort!=='n/a'){
      return {provider,family:derived.family,effort:derived.effort,providerModelId:modelOrFamily,record:null};
    }
  }
  return null;
}

// ---------------------------------------------------------------- Generation comparison & probation helpers

/**
 * Extracts a numeric generation tuple from a model identifier (e.g. `gpt-6.2-sol` -> `[6, 2]`,
 * `gpt-6-sol` -> `[6, 0]`, `gpt-5.5` -> `[5, 5]`, `claude-sonnet-5-5-medium` -> `[5, 5]`,
 * `gemini-3.8-flash-medium` -> `[3, 8]`, `gemini-4-neon-high` -> `[4, 0]`).
 * Parameter sizes (`120b`), dates (`20260514`), and unversioned aliases (`sonnet`, `fable`, `haiku`) return `null`.
 */
export function extractModelGeneration(modelId:string):number[]|null {
  const tokens=modelId.trim().toLowerCase().split(/[-_]+/).filter(Boolean);
  if(tokens.length<2)return null;
  // 1. Prefer an explicit dotted version token such as "6.1", "6.2", "5.5", "3.8"
  for(let i=1;i<tokens.length;i++){
    const m=/^(\d{1,3})\.(\d{1,3})(?:\.(\d{1,3}))?$/.exec(tokens[i]);
    if(m){
      const nums=[Number(m[1]),Number(m[2])];
      if(m[3]!==undefined)nums.push(Number(m[3]));
      return nums;
    }
  }
  // 2. Otherwise accept standalone 1-3 digit version token(s) after the model family (e.g. gpt-6-sol, claude-sonnet-5-5-medium)
  for(let i=1;i<tokens.length;i++){
    if(/^\d{1,3}$/.test(tokens[i])){
      const major=Number(tokens[i]);
      const next=tokens[i+1];
      if(next&&/^\d{1,3}$/.test(next)){
        return [major,Number(next)];
      }
      return [major,0];
    }
  }
  return null;
}

/**
 * Compares generation versions of two model IDs.
 * Returns `-1` if candidate < baseline, `0` if same generation, `1` if candidate > baseline, or `null` if either cannot be parsed.
 */
export function compareModelGeneration(candidate:string,baseline:string):number|null {
  const a=extractModelGeneration(candidate);
  const b=extractModelGeneration(baseline);
  if(!a||!b)return null;
  const len=Math.max(a.length,b.length);
  for(let i=0;i<len;i++){
    const av=a[i]??0;
    const bv=b[i]??0;
    if(av!==bv)return av<bv?-1:1;
  }
  return 0;
}

/**
 * Generation gate for automatic model enabling:
 * Auto-enables ONLY when both candidate and known-good default have parseable generation numbers AND candidate >= baseline.
 * Older or unparseable models stay `new` (manual enable only) with a plain Turkish reason.
 */
export function canAutoEnableModel(candidate:string,knownGoodDefault:string):{allowed:boolean;reason:string|null} {
  const cmp=compareModelGeneration(candidate,knownGoodDefault);
  if(cmp===null){
    return {
      allowed:false,
      reason:t("modelCatalog.2", { p0: knownGoodDefault }),
    };
  }
  if(cmp<0){
    return {
      allowed:false,
      reason:t("modelCatalog.3", { p0: knownGoodDefault }),
    };
  }
  return {allowed:true,reason:null};
}

function baselineModelsForProvider(config:Config|undefined,provider:NativeProvider):Set<string> {
  const set=new Set<string>();
  if(!config)return set;
  if(config.models[provider])set.add(config.models[provider]);
  for(const e of config.modelCatalog[provider]??[])set.add(e.model);
  return set;
}

export function isModelProven(record:CatalogModelRecord,config?:Config):boolean {
  if(record.status!=='enabled')return false;
  return (!!record.lastSuccessAt&&Number.isFinite(Date.parse(record.lastSuccessAt)))||
    (config?record.model===config.models[record.provider]&&record.maturity!=='probation':record.maturity==='proven');
}

export function isModelOnProbation(record:CatalogModelRecord,config?:Config):boolean {
  return record.status==='enabled'&&!isModelProven(record,config);
}

/**
 * Resolves the provider's current known-good default model & effort:
 * prefers the enabled model that most recently completed a live session successfully (`lastSuccessAt`),
 * falling back to `config.models[provider]`.
 */
export function resolveKnownGoodModel(
  config:Config,
  catalog:ModelCatalogFile|null|undefined,
  provider:NativeProvider,
):{model:string;effort:CatalogEffort} {
  const enabled=(catalog?.models??[]).filter(m=>m.provider===provider&&m.status==='enabled'&&!m.hiddenFromRolePickers);
  const withSuccess=enabled
    .filter(m=>typeof m.lastSuccessAt==='string'&&Number.isFinite(Date.parse(m.lastSuccessAt)))
    .sort((a,b)=>Date.parse(b.lastSuccessAt!)-Date.parse(a.lastSuccessAt!));
  const picked=withSuccess[0]??enabled.find(m=>m.model===config.models[provider])??null;
  const rawModel=picked?.model??config.models[provider];
  if(isAntigravityProvider(provider)){
    const split=splitModelEffortForDisplay(provider,rawModel,picked?.variantEffort);
    return {model:split.family,effort:split.effort};
  }
  const efforts:CatalogEffort[]=picked?.efforts.length
    ?picked.efforts
    :(config.modelCatalog[provider]?.find(e=>e.model===rawModel)?.efforts??['low','medium','high']);
  const preferred=picked?.lastSuccessEffort&&efforts.includes(picked.lastSuccessEffort)
    ?picked.lastSuccessEffort
    :efforts.includes(config.ceoEffort)
    ?config.ceoEffort
    :efforts.includes('medium')
      ?'medium'
      :efforts[0]??'medium';
  return {model:rawModel,effort:preferred};
}

export function modelMaturityMap(catalog:ModelCatalogFile|null|undefined,config?:Config):Record<string,CatalogModelMaturity> {
  const map:Record<string,CatalogModelMaturity>={};
  if(!catalog)return map;
  for(const m of catalog.models){
    if(m.status!=='enabled')continue;
    const mat:CatalogModelMaturity=isModelOnProbation(m,config)?'probation':'proven';
    map[m.model]=mat;
    const fam=m.family??(isAntigravityProvider(m.provider)?deriveAntigravityFamilyAndEffort(m.model,m.displayName).family:m.model);
    if(fam!==m.model){
      if(map[fam]!=='proven')map[fam]=mat;
    }
  }
  return map;
}

export function probationModelSet(catalog:ModelCatalogFile|null|undefined,config?:Config):Set<string> {
  const set=new Set<string>();
  if(!catalog)return set;
  const provenFamilies=new Set<string>();
  const probationFamilies=new Set<string>();
  for(const m of catalog.models){
    if(m.status!=='enabled')continue;
    const fam=m.family??(isAntigravityProvider(m.provider)?deriveAntigravityFamilyAndEffort(m.model,m.displayName).family:m.model);
    if(isModelOnProbation(m,config)){
      set.add(m.model);
      probationFamilies.add(fam);
    }else{
      provenFamilies.add(fam);
    }
  }
  for(const fam of probationFamilies){
    if(!provenFamilies.has(fam))set.add(fam);
  }
  return set;
}

/**
 * Normalizes maturity and demotes already auto-enabled older/unparseable models back to `new` with a clear reason.
 * The configured provider default serves as the initial known-good model until a live success is recorded.
 */
export function sanitizeCatalogMaturityAndGeneration(catalog:ModelCatalogFile,config:Config):boolean {
  let changed=false;
  for(const provider of NATIVE_PROVIDERS){
    const knownGood=resolveKnownGoodModel(config,catalog,provider).model;
    const knownGoodGeneration=catalog.models.find(m=>m.provider===provider&&m.model===knownGood)?.lastResolvedModel??knownGood;
    for(const rec of catalog.models){
      if(rec.provider!==provider)continue;
      if(rec.status!=='enabled')continue;
      if(rec.autoEnabled&&rec.model!==knownGood){
        const gate=canAutoEnableModel(rec.lastResolvedModel??rec.model,knownGoodGeneration);
        if(!gate.allowed){
          rec.status='new';
          rec.autoEnabled=false;
          delete rec.maturity;
          rec.statusReason=gate.reason;
          changed=true;
          continue;
        }
      }
      const maturity=isModelProven(rec,config)?'proven':'probation';
      if(rec.maturity!==maturity){
        rec.maturity=maturity;
        changed=true;
      }
    }
  }
  return changed;
}

function normalizeEfforts(provider:NativeProvider,efforts:readonly unknown[]):CatalogEffort[] {
  if(isAntigravityProvider(provider))return ['n/a'];
  const out:CatalogEffort[]=[];
  for(const raw of efforts){
    if(typeof raw==='string'&&VALID_CATALOG_EFFORTS.has(raw as CatalogEffort)&&!out.includes(raw as CatalogEffort)){
      out.push(raw as CatalogEffort);
    }
  }
  return out.length?out:['low','medium','high'];
}

// ---------------------------------------------------------------- Pure model-free discovery parsers

/**
 * Parses `codex --no-daemon debug models --bundled` JSON output.
 * Excludes hidden internal models (`visibility === "hide"`).
 */
export function parseCodexBundledModels(stdout:string):DiscoveredModel[] {
  let parsed:any;
  try{parsed=JSON.parse(stdout);}catch{
    throw new SafeError('CATALOG_PARSE_FAILED',t("errors.CATALOG_PARSE_FAILED"));
  }
  if(!parsed||typeof parsed!=='object'||!Array.isArray(parsed.models)){
    throw new SafeError('CATALOG_PARSE_FAILED',t("errors.CATALOG_PARSE_FAILED.2"));
  }
  const seen=new Set<string>();
  const out:DiscoveredModel[]=[];
  for(const m of parsed.models){
    if(!m||typeof m!=='object')continue;
    if(m.visibility==='hide')continue;
    const slug=typeof m.slug==='string'?m.slug.trim():'';
    if(!slug||!MODEL_ID.test(slug)||seen.has(slug))continue;
    seen.add(slug);
    const rawLevels=Array.isArray(m.supported_reasoning_levels)?m.supported_reasoning_levels:[];
    const efforts:CatalogEffort[]=[];
    for(const item of rawLevels){
      const eff=typeof item==='string'?item:typeof item?.effort==='string'?item.effort:'';
      if(isEffort(eff)&&!efforts.includes(eff))efforts.push(eff);
    }
    out.push({
      provider:'codex',
      model:slug,
      displayName:typeof m.display_name==='string'&&m.display_name.trim()?m.display_name.trim():null,
      efforts:efforts.length?efforts:['low','medium','high'],
    });
  }
  return out;
}

const KNOWN_CLAUDE_ALIASES=['sonnet','opus','haiku','fable'] as const;

/**
 * Parses documented model aliases and `--effort` levels from `claude --help`.
 * Claude Code CLI does not expose a model-listing subcommand without a model call; aliases resolve inside the CLI
 * and concrete resolved model IDs are recorded per session when `stream-json` reports them.
 */
export function parseClaudeHelpModels(helpText:string):DiscoveredModel[] {
  const normalized=helpText.replace(/\r\n/g,'\n');
  // Extract `--effort <level>` parenthesized list if present, e.g. `(low, medium, high, xhigh, max)`
  let efforts:CatalogEffort[]=['low','medium','high'];
  const effortBlock=/--effort\b[\s\S]{0,260}?\(([^)\n]{3,120})\)/.exec(normalized);
  if(effortBlock){
    const found=effortBlock[1]
      .split(/[,|/\s]+/)
      .map(s=>s.trim().toLowerCase())
      .filter((s):s is Effort=>isEffort(s));
    if(found.length)efforts=[...new Set(found)];
  }
  // Extract quoted aliases in the `--model` help block (e.g. 'fable', 'opus', or 'sonnet' or 'haiku')
  const aliases:string[]=[];
  const modelBlock=/--model\b[\s\S]{0,360}?(?=\n\s{2,}-|\n\n|$)/.exec(normalized);
  if(modelBlock){
    const quoteRe=/['"]([a-z][a-z0-9._-]{1,32})['"]/g;
    let m:RegExpExecArray|null;
    while((m=quoteRe.exec(modelBlock[0]))!==null){
      const alias=m[1].toLowerCase();
      if((KNOWN_CLAUDE_ALIASES as readonly string[]).includes(alias)&&!aliases.includes(alias)){
        aliases.push(alias);
      }
    }
  }
  const ordered=(aliases.length?aliases:['sonnet','opus','fable']).sort((a,b)=>{
    const order=['sonnet','opus','haiku','fable'];
    return order.indexOf(a)-order.indexOf(b);
  });
  return ordered.map(alias=>({
    provider:'claude' as const,
    model:alias,
    displayName:t("modelCatalog.4", { p0: alias }),
    efforts:[...efforts],
  }));
}

export function classifyAntigravityPool(modelId:string,displayName?:string|null):'antigravity-gemini'|'antigravity-claude'|null {
  const lower=modelId.toLowerCase();
  if(lower.startsWith('gemini-')||lower.startsWith('gemini_'))return 'antigravity-gemini';
  if(lower.startsWith('claude-')||lower.startsWith('gpt-')||lower.startsWith('o1-')||lower.startsWith('o3-')||lower.startsWith('o4-'))return 'antigravity-claude';
  const label=(displayName??'').toLowerCase();
  if(label.includes('gemini'))return 'antigravity-gemini';
  if(label.includes('claude')||label.includes('gpt'))return 'antigravity-claude';
  return null;
}

/**
 * Parses `agy models` output (tab-separated `<modelId>\t<Display Name>`, skipping progress lines like
 * `Fetching available models...`), mapping each model into its Antigravity quota pool.
 */
export function parseAntigravityModels(stdout:string):DiscoveredModel[] {
  const seen=new Set<string>();
  const out:DiscoveredModel[]=[];
  for(const rawLine of stdout.split(/\r?\n/)){
    const trimmed=rawLine.trim();
    if(!trimmed||/^fetching\b/i.test(trimmed)||/^loading\b/i.test(trimmed))continue;
    let id='',displayName:string|null=null;
    if(trimmed.includes('\t')){
      const parts=trimmed.split('\t').map(s=>s.trim());
      id=parts[0]??'';
      displayName=parts[1]||null;
    }else{
      const m=/^([a-z0-9][a-z0-9._-]{1,63})\s+(.{1,160})$/i.exec(trimmed);
      if(!m)continue;
      id=m[1];
      displayName=m[2].trim()||null;
    }
    if(!MODEL_ID.test(id)||seen.has(id))continue;
    const pool=classifyAntigravityPool(id,displayName);
    if(!pool)continue;
    seen.add(id);
    out.push({
      provider:pool,
      model:id,
      displayName,
      efforts:['n/a'],
    });
  }
  return out;
}

// ---------------------------------------------------------------- Live CLI model-free discovery runner

export interface DiscoverModelsOptions {
  scratch:string;
  signal?:AbortSignal;
  runner?:typeof runProcess;
}

export async function discoverAllProviderModels(
  config:Config,
  options:DiscoverModelsOptions,
):Promise<Record<'codex'|'claude'|'antigravity',ProviderDiscoveryResult>> {
  const runner=options.runner??runProcess;
  const results:Record<'codex'|'claude'|'antigravity',ProviderDiscoveryResult>={
    codex:{ok:false,models:[],note:t("modelCatalog.5"),error:null},
    claude:{ok:false,models:[],note:t("modelCatalog.6"),error:null},
    antigravity:{ok:false,models:[],note:t("modelCatalog.7"),error:null},
  };

  // 1. Codex: `codex --no-daemon debug models --bundled`
  try{
    const r=await runner({
      executable:config.executables.codex,
      args:['--no-daemon','debug','models','--bundled'],
      cwd:options.scratch,
      timeoutMs:15_000,
      signal:options.signal,
      isolatedCodexHome:true,
      maxOutputBytes:2*1024*1024,
    });
    if(r.exitCode===0){
      const models=parseCodexBundledModels(r.stdout);
      results.codex={
        ok:models.length>0,
        models,
        note:t("modelCatalog.8", { p0: models.length }),
        error:models.length>0?null:'EMPTY_CATALOG',
      };
    }else{
      results.codex.error=`EXIT_${r.exitCode??'NULL'}`;
    }
  }catch(err){
    results.codex.error=err instanceof SafeError?err.code:'DISCOVERY_FAILED';
  }

  // 2. Claude: `claude --help` (no model-list subcommand exists without a model call)
  try{
    const r=await runner({
      executable:config.executables.claude,
      args:['--help'],
      cwd:options.scratch,
      timeoutMs:15_000,
      signal:options.signal,
      maxOutputBytes:1024*1024,
    });
    if(r.exitCode===0){
      const models=parseClaudeHelpModels(r.stdout+'\n'+r.stderr);
      results.claude={
        ok:models.length>0,
        models,
        note:t("modelCatalog.9", { p0: models.length, p1: models.map(m=>m.model).join(', ') }),
        error:null,
      };
    }else{
      results.claude.error=`EXIT_${r.exitCode??'NULL'}`;
    }
  }catch(err){
    results.claude.error=err instanceof SafeError?err.code:'DISCOVERY_FAILED';
  }

  // 3. Antigravity: `agy models`
  try{
    const r=await runner({
      executable:config.executables.antigravity,
      args:['models'],
      cwd:options.scratch,
      timeoutMs:25_000,
      signal:options.signal,
      maxOutputBytes:1024*1024,
    });
    if(r.exitCode===0){
      const models=parseAntigravityModels(r.stdout);
      const gemCount=models.filter(m=>m.provider==='antigravity-gemini').length;
      const claudeCount=models.filter(m=>m.provider==='antigravity-claude').length;
      results.antigravity={
        ok:models.length>0,
        models,
        note:t("modelCatalog.10", { p0: models.length, p1: gemCount, p2: claudeCount }),
        error:models.length>0?null:'EMPTY_CATALOG',
      };
    }else{
      results.antigravity.error=`EXIT_${r.exitCode??'NULL'}`;
    }
  }catch(err){
    results.antigravity.error=err instanceof SafeError?err.code:'DISCOVERY_FAILED';
  }

  return results;
}

// ---------------------------------------------------------------- Catalog persistence & transitions

function seedCatalogFromConfig(config:Config,nowIso:string):ModelCatalogFile {
  const models:CatalogModelRecord[]=[];
  for(const provider of NATIVE_PROVIDERS){
    const entries=config.modelCatalog[provider]??[];
    for(const entry of entries){
      const rec:CatalogModelRecord={
        provider,
        model:entry.model,
        displayName:null,
        efforts:normalizeEfforts(provider,entry.efforts),
        firstSeen:nowIso,
        lastSeen:nowIso,
        status:'enabled',
        source:'user',
        autoEnabled:false,
        maturity:entry.model===config.models[provider]?'proven':'probation',
        lastSuccessAt:null,
        statusReason:null,
        lastError:null,
      };
      enrichRecordFamilyMetadata(rec);
      models.push(rec);
    }
  }
  disambiguateCatalogDisplayNames(models);
  return {
    version:2,
    updatedAt:nowIso,
    lastDiscoveredAt:null,
    discoveryNotes:{},
    models,
  };
}

export function parseModelCatalogFile(raw:unknown):ModelCatalogFile {
  const v=raw as any;
  if(!v||typeof v!=='object'||Array.isArray(v)||(v.version!==1&&v.version!==2)||!Array.isArray(v.models)){
    throw new SafeError('CATALOG_INVALID',t("errors.CATALOG_INVALID"));
  }
  const models:CatalogModelRecord[]=[];
  const seen=new Set<string>();
  for(const item of v.models){
    if(!item||typeof item!=='object'||Array.isArray(item))continue;
    if(!isNativeProvider(item.provider)||typeof item.model!=='string'||!MODEL_ID.test(item.model))continue;
    if(!VALID_STATUSES.has(item.status)||!VALID_SOURCES.has(item.source))continue;
    const key=`${item.provider}:${item.model}`;
    if(seen.has(key))continue;
    seen.add(key);
    const rec:CatalogModelRecord={
      provider:item.provider,
      model:item.model,
      displayName:typeof item.displayName==='string'?item.displayName:null,
      ...(typeof item.family==='string'&&MODEL_ID.test(item.family)?{family:item.family}:{}),
      ...(typeof item.familyDisplayName==='string'||item.familyDisplayName===null?{familyDisplayName:item.familyDisplayName}:{}),
      ...(VALID_CATALOG_EFFORTS.has(item.variantEffort)?{variantEffort:item.variantEffort as CatalogEffort}:{}),
      ...(item.hiddenFromRolePickers===true?{hiddenFromRolePickers:true}:{}),
      ...(typeof item.hiddenReason==='string'?{hiddenReason:item.hiddenReason}:{}),
      efforts:normalizeEfforts(item.provider,Array.isArray(item.efforts)?item.efforts:[]),
      firstSeen:typeof item.firstSeen==='string'?item.firstSeen:new Date(0).toISOString(),
      lastSeen:typeof item.lastSeen==='string'?item.lastSeen:new Date(0).toISOString(),
      status:item.status==='disabled'&&/^MODEL_(?:NOT_FOUND|UNAVAILABLE|ENTITLEMENT_DENIED)$/.test(item.lastError)?'unavailable':item.status,
      source:item.source,
      autoEnabled:item.autoEnabled===true,
      ...(VALID_MATURITIES.has(item.maturity)?{maturity:item.maturity as CatalogModelMaturity}:{}),
      ...(typeof item.lastSuccessAt==='string'?{lastSuccessAt:item.lastSuccessAt}:{}),
      ...(VALID_CATALOG_EFFORTS.has(item.lastSuccessEffort)?{lastSuccessEffort:item.lastSuccessEffort as CatalogEffort}:{}),
      ...(typeof item.statusReason==='string'?{statusReason:item.statusReason}:{}),
      lastError:typeof item.lastError==='string'?item.lastError:null,
      ...(typeof item.lastResolvedModel==='string'?{lastResolvedModel:item.lastResolvedModel}:{}),
      ...(typeof item.lastResolvedAt==='string'?{lastResolvedAt:item.lastResolvedAt}:{}),
    };
    enrichRecordFamilyMetadata(rec);
    models.push(rec);
  }
  disambiguateCatalogDisplayNames(models);
  const notes:Partial<Record<NativeProvider,string>>={};
  if(v.discoveryNotes&&typeof v.discoveryNotes==='object'&&!Array.isArray(v.discoveryNotes)){
    for(const [k,val] of Object.entries(v.discoveryNotes)){
      if(isNativeProvider(k)&&typeof val==='string')notes[k]=val;
    }
  }
  return {
    version:v.version===2?2:1,
    updatedAt:typeof v.updatedAt==='string'?v.updatedAt:new Date(0).toISOString(),
    lastDiscoveredAt:typeof v.lastDiscoveredAt==='string'?v.lastDiscoveredAt:null,
    discoveryNotes:notes,
    models,
  };
}

/** Registers catalog entries (both families with variant maps and concrete provider IDs) with src/routing.ts. */
export function syncDynamicRoutingRegistry(catalog:ModelCatalogFile):void {
  const registrations:{provider:NativeProvider;model:string;efforts:CatalogEffort[];variantMap?:Record<string,string>}[]=[];
  const families=buildCatalogFamilies(catalog);
  for(const fam of families){
    if(fam.status==='gone')continue;
    if(isAntigravityProvider(fam.provider)){
      const variantMap:Record<string,string>={};
      const nonGoneEfforts:CatalogEffort[]=[];
      for(const [eff,v] of Object.entries(fam.variants)){
        if(v.status==='gone')continue;
        variantMap[eff]=v.providerModelId;
        if(!nonGoneEfforts.includes(v.effort))nonGoneEfforts.push(v.effort);
        if(v.providerModelId!==fam.family){
          registrations.push({provider:fam.provider,model:v.providerModelId,efforts:[]});
        }
      }
      registrations.push({
        provider:fam.provider,
        model:fam.family,
        efforts:sortCatalogEfforts(nonGoneEfforts),
        ...(Object.keys(variantMap).length?{variantMap}:{}),
      });
    }else{
      registrations.push({provider:fam.provider,model:fam.family,efforts:[...fam.efforts]});
    }
  }
  registerDynamicModels(registrations);
}

export function catalogBackupFilePath(projectRoot:string=PROJECT):string {
  return path.join(path.resolve(projectRoot),'.state','catalog.v1.backup.json');
}

/**
 * Migrates a v1 `.state/catalog.json` to v2 (family + variant metadata, unique display names, internal orchestrator flags)
 * once, saving a backup to `.state/catalog.v1.backup.json` before overwriting. Preserves all maturity, lastSuccessAt,
 * autoEnabled, and user disable states verbatim.
 */
export function migrateCatalogFileIfNeeded(
  projectRoot:string,
  catalog:ModelCatalogFile,
  options:{persist?:boolean;now?:()=>number}={},
):{migrated:boolean;backupPath:string|null} {
  if(catalog.version>=2)return {migrated:false,backupPath:null};
  for(const rec of catalog.models)enrichRecordFamilyMetadata(rec);
  disambiguateCatalogDisplayNames(catalog.models);
  catalog.version=2;
  catalog.updatedAt=new Date(options.now?options.now():Date.now()).toISOString();
  let backupPath:string|null=null;
  if(options.persist!==false){
    const file=catalogFilePath(projectRoot);
    const backup=catalogBackupFilePath(projectRoot);
    if(fs.existsSync(file)&&!fs.existsSync(backup)){
      fs.mkdirSync(path.dirname(backup),{recursive:true});
      fs.copyFileSync(file,backup);
      backupPath=backup;
    }
    atomicWriteJson(file,catalog);
  }
  return {migrated:true,backupPath};
}

export function loadModelCatalog(projectRoot:string=PROJECT,config?:Config,options:{now?:()=>number;registerRouting?:boolean;migrate?:boolean}={}):ModelCatalogFile {
  const file=catalogFilePath(projectRoot);
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  let catalog:ModelCatalogFile;
  if(!fs.existsSync(file)){
    catalog=config?seedCatalogFromConfig(config,nowIso):{version:2,updatedAt:nowIso,lastDiscoveredAt:null,discoveryNotes:{},models:[]};
  }else{
    let raw:unknown;
    try{raw=JSON.parse(fs.readFileSync(file,'utf8'));}catch{
      throw new SafeError('CATALOG_INVALID',t("errors.CATALOG_INVALID.2")+file);
    }
    catalog=parseModelCatalogFile(raw);
    if(config){
      sanitizeCatalogMaturityAndGeneration(catalog,config);
    }
    if(catalog.version===1&&options.migrate!==false){
      migrateCatalogFileIfNeeded(projectRoot,catalog,{persist:true,now:options.now});
    }
  }
  if(options.registerRouting!==false){
    syncDynamicRoutingRegistry(catalog);
  }
  return catalog;
}

export function saveModelCatalog(projectRoot:string,catalog:ModelCatalogFile):void {
  atomicWriteJson(catalogFilePath(projectRoot),catalog);
  syncDynamicRoutingRegistry(catalog);
}

export interface SyncCatalogResult {
  catalog:ModelCatalogFile;
  added:CatalogModelRecord[];
  autoEnabled:CatalogModelRecord[];
  gone:CatalogModelRecord[];
  reappeared:CatalogModelRecord[];
}

/**
 * Merges freshly discovered models into `.state/catalog.json` with deterministic state transitions:
 * - New model + autoEnable=true -> status `enabled`, `autoEnabled: true` (unless already in baseline config -> `enabled`, `autoEnabled: false`)
 * - New model + autoEnable=false -> status `new`, `autoEnabled: false` (unless already in baseline config -> `enabled`, `autoEnabled: false`)
 * - Missing previously-discovered model (for a provider whose discovery succeeded) -> status `gone`, `autoEnabled: false`
 * - Reappearing `gone` model -> transitions per autoEnable rule and clears `lastError`
 * - `source === 'user'` models are preserved and never auto-marked `gone`
 */
export function syncDiscoveredModels(
  projectRoot:string,
  config:Config,
  discoveredByProvider:Partial<Record<NativeProvider,{ok:boolean;models:DiscoveredModel[];note?:string}>>,
  options:{now?:()=>number;persist?:boolean}={},
):SyncCatalogResult {
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const byKey=new Map<string,CatalogModelRecord>(catalog.models.map(m=>[`${m.provider}:${m.model}`,m]));
  const added:CatalogModelRecord[]=[];
  const autoEnabled:CatalogModelRecord[]=[];
  const gone:CatalogModelRecord[]=[];
  const reappeared:CatalogModelRecord[]=[];

  for(const provider of NATIVE_PROVIDERS){
    const batch=discoveredByProvider[provider];
    if(!batch)continue;
    if(batch.note)catalog.discoveryNotes[provider]=batch.note;
    if(!batch.ok)continue;

    const autoEnable=config.catalog?.autoEnableNewModels?.[provider]??(provider==='codex'||provider==='claude');
    const baselineModels=baselineModelsForProvider(config,provider);
    const knownGood=resolveKnownGoodModel(config,catalog,provider);
    const knownGoodDefault=catalog.models.find(m=>m.provider===provider&&m.model===knownGood.model)?.lastResolvedModel??knownGood.model;
    const seenInBatch=new Set<string>();

    for(const item of batch.models){
      if(item.provider!==provider)continue;
      const key=`${provider}:${item.model}`;
      seenInBatch.add(key);
      const existing=byKey.get(key);
      const efforts=normalizeEfforts(provider,item.efforts);

      if(!existing){
        const inBaseline=baselineModels.has(item.model);
        const genGate=!inBaseline&&autoEnable?canAutoEnableModel(item.model,knownGoodDefault):{allowed:false,reason:null};
        const isAuto=!inBaseline&&autoEnable&&genGate.allowed;
        const record:CatalogModelRecord={
          provider,
          model:item.model,
          displayName:item.displayName??null,
          efforts,
          firstSeen:nowIso,
          lastSeen:nowIso,
          status:(inBaseline||isAuto)?'enabled':'new',
          source:'discovered',
          autoEnabled:isAuto,
          ...((inBaseline||isAuto)?{maturity:item.model===config.models[provider]?'proven' as const:'probation' as const}:{}),
          ...(genGate.reason?{statusReason:genGate.reason}:{}),
          lastError:null,
        };
        catalog.models.push(record);
        byKey.set(key,record);
        added.push(record);
        if(isAuto)autoEnabled.push(record);
        continue;
      }

      // Existing entry found in discovery output
      existing.lastSeen=nowIso;
      existing.efforts=efforts;
      if(item.displayName)existing.displayName=item.displayName;
      // Upgrade initial baseline-seeded entry to source='discovered' once actually observed from CLI
      if(existing.source==='user'&&baselineModels.has(existing.model)){
        existing.source='discovered';
      }
      if(existing.status==='gone'){
        if(existing.lastError){
          existing.status=/^MODEL_/.test(existing.lastError)?'unavailable':'disabled';
          reappeared.push(existing);
          continue;
        }
        const inBaseline=baselineModels.has(existing.model);
        const genGate=!inBaseline&&autoEnable?canAutoEnableModel(existing.model,knownGoodDefault):{allowed:false,reason:null};
        const isAuto=!inBaseline&&autoEnable&&genGate.allowed;
        existing.status=(inBaseline||isAuto)?'enabled':'new';
        existing.autoEnabled=isAuto;
        if(existing.status==='enabled')existing.maturity=isModelProven(existing,config)?'proven':'probation';
        else delete existing.maturity;
        existing.statusReason=genGate.reason??null;
        existing.lastError=null;
        reappeared.push(existing);
        if(isAuto)autoEnabled.push(existing);
      }
    }

    // Mark disappeared discovered models as `gone`
    for(const rec of catalog.models){
      if(rec.provider!==provider)continue;
      if(rec.source!=='discovered')continue;
      const key=`${provider}:${rec.model}`;
      if(!seenInBatch.has(key)&&rec.status!=='gone'){
        rec.status='gone';
        rec.autoEnabled=false;
        gone.push(rec);
      }
    }
  }

  for(const rec of catalog.models)enrichRecordFamilyMetadata(rec);
  disambiguateCatalogDisplayNames(catalog.models);
  sanitizeCatalogMaturityAndGeneration(catalog,config);
  catalog.version=2;
  catalog.updatedAt=nowIso;
  catalog.lastDiscoveredAt=nowIso;
  if(options.persist!==false){
    saveModelCatalog(projectRoot,catalog);
  }else{
    syncDynamicRoutingRegistry(catalog);
  }
  return {catalog,added,autoEnabled,gone,reappeared};
}

export function addUserModel(
  projectRoot:string,
  config:Config,
  input:{provider:string;model:string;efforts?:string[]},
  options:{now?:()=>number}={},
):CatalogModelRecord {
  if(!isNativeProvider(input.provider)){
    throw new SafeError('USAGE',t("errors.USAGE.16"));
  }
  const model=input.model.trim();
  if(!MODEL_ID.test(model)){
    throw new SafeError('USAGE',t("errors.USAGE.17")+model);
  }
  const defaultEfforts:CatalogEffort[]=isAntigravityProvider(input.provider)?['n/a']:['low','medium','high'];
  let efforts:CatalogEffort[];
  if(input.efforts&&input.efforts.length){
    efforts=[];
    for(const raw of input.efforts){
      const e=raw.trim() as CatalogEffort;
      if(!VALID_CATALOG_EFFORTS.has(e)){
        throw new SafeError('USAGE',t("errors.USAGE.18")+raw+' (izin verilen: low, medium, high, xhigh, max, ultra, n/a).');
      }
      if(isAntigravityProvider(input.provider)&&e!=='n/a'){
        throw new SafeError('USAGE',t("errors.USAGE.19"));
      }
      if(!isAntigravityProvider(input.provider)&&e==='n/a'){
        throw new SafeError('USAGE',t("errors.USAGE.20", { p0: input.provider }));
      }
      if(!efforts.includes(e))efforts.push(e);
    }
  }else{
    efforts=defaultEfforts;
  }

  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const existing=catalog.models.find(m=>m.provider===input.provider&&m.model===model);
  let record:CatalogModelRecord;
  if(existing){
    existing.efforts=efforts;
    existing.lastSeen=nowIso;
    existing.status='enabled';
    existing.source='user';
    existing.autoEnabled=false;
    existing.maturity=isModelProven(existing,config)?'proven':'probation';
    existing.statusReason=null;
    existing.lastError=null;
    record=existing;
  }else{
    record={
      provider:input.provider,
      model,
      displayName:null,
      efforts,
      firstSeen:nowIso,
      lastSeen:nowIso,
      status:'enabled',
      source:'user',
      autoEnabled:false,
      maturity:model===config.models[input.provider]?'proven':'probation',
      statusReason:null,
      lastError:null,
    };
    catalog.models.push(record);
  }
  catalog.updatedAt=nowIso;
  saveModelCatalog(projectRoot,catalog);
  return record;
}

export function setCatalogModelStatus(
  projectRoot:string,
  config:Config,
  provider:string,
  model:string,
  status:'enabled'|'disabled',
  options:{reason?:string|null;now?:()=>number}={},
):CatalogModelRecord {
  if(!isNativeProvider(provider)){
    throw new SafeError('USAGE',t("errors.USAGE.21")+provider);
  }
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const target=catalog.models.find(m=>m.provider===provider&&m.model===model);
  if(!target){
    throw new SafeError('MODEL_NOT_FOUND',t("errors.MODEL_NOT_FOUND", { p0: provider, p1: model }));
  }
  if(target.status==='gone'&&status==='enabled'){
    throw new SafeError('MODEL_GONE',t("errors.MODEL_GONE", { p0: provider, p1: model }));
  }
  target.status=status;
  target.autoEnabled=false;
  if(status==='enabled'){
    target.maturity=isModelProven(target,config)?'proven':'probation';
    target.statusReason=null;
    target.lastError=null;
  }else{
    target.lastError=options.reason??t("modelCatalog.11");
  }
  catalog.updatedAt=nowIso;
  saveModelCatalog(projectRoot,catalog);
  return target;
}

export function recordExplicitModelUse(projectRoot:string,config:Config,provider:NativeProvider,model:string,effort?:CatalogEffort):void {
  const catalog=loadModelCatalog(projectRoot,config,{registerRouting:false});
  const resolved=resolveCatalogModelAndEffort(catalog,provider,model,effort);
  const target=resolved?.record??catalog.models.find(m=>m.provider===provider&&m.model===model);
  if(!target||target.status==='enabled')return;
  if(target.status==='disabled'||target.status==='gone'){
    throw new SafeError('MODEL_DISABLED',t("errors.MODEL_DISABLED.2", { p0: provider, p1: model }));
  }
  target.status='enabled';
  target.autoEnabled=false;
  target.maturity='probation';
  target.lastSuccessAt=null;
  target.statusReason=null;
  catalog.updatedAt=new Date().toISOString();
  saveModelCatalog(projectRoot,catalog);
}

export function formatModelFallbackTr(ev:{failedModel:string;fallbackModel:string;reason:string}):string {
  return t("ui.90", { p0: ev.failedModel, p1: ev.fallbackModel, p2: ev.reason });
}

/** Promotes a model (exact provider variant) to `proven` and updates `lastSuccessAt` after its first successful live session. */
export function recordModelLiveSuccess(
  projectRoot:string,
  config:Config,
  provider:NativeProvider,
  model:string,
  options:{now?:()=>number;effort?:CatalogEffort}={},
):CatalogModelRecord|null {
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const resolved=resolveCatalogModelAndEffort(catalog,provider,model,options.effort);
  const target=resolved?.record??catalog.models.find(m=>m.provider===provider&&m.model===model);
  if(!target||target.status!=='enabled')return null;
  target.maturity='proven';
  target.lastSuccessAt=nowIso;
  if(options.effort)target.lastSuccessEffort=options.effort;
  target.statusReason=null;
  target.lastError=null;
  catalog.updatedAt=nowIso;
  saveModelCatalog(projectRoot,catalog);
  return target;
}

/** Records a concrete resolved model ID observed from CLI stream-json metadata (e.g. Claude alias -> full ID). */
export function recordResolvedModel(
  projectRoot:string,
  config:Config,
  provider:NativeProvider,
  aliasOrModel:string,
  resolvedModel:string,
  options:{now?:()=>number}={},
):void {
  const clean=resolvedModel.trim();
  if(!clean||clean.length>120)return;
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const target=catalog.models.find(m=>m.provider===provider&&m.model===aliasOrModel);
  if(!target)return;
  if(target.lastResolvedModel===clean&&target.lastResolvedAt)return;
  target.lastResolvedModel=clean;
  target.lastResolvedAt=nowIso;
  catalog.updatedAt=nowIso;
  saveModelCatalog(projectRoot,catalog);
}

// ---------------------------------------------------------------- Auto-disable on runtime model error + fallback

const MODEL_ERROR_PATTERNS:readonly [RegExp,string][]=[
  [/\b(?:MODEL_NOT_FOUND|model_not_found|model not found|does not exist|unknown model|no such model)\b/i,'MODEL_NOT_FOUND'],
  [/\b(?:MODEL_UNAVAILABLE|model is not available|model.{1,100} is not available|not available on your|model_not_supported|model is not supported|unsupported model|invalid model)\b/i,'MODEL_UNAVAILABLE'],
  [/\b(?:MODEL_ENTITLEMENT(?:_DENIED)?|entitlement|not entitled|not authorized for (?:this )?model|access denied.{0,40}model|requires .{0,30}plan|upgrade .{0,30}model|tier .{0,20}required)\b/i,'MODEL_ENTITLEMENT_DENIED'],
];

const PRE_TURN_FAILURE_REASONS=new Set([
  'NO_TURN',
  'ITEM_BEFORE_TURN',
  'EVENT_BEFORE_THREAD',
  'NO_THREAD',
  'NO_EVENTS',
  'NO_STDOUT',
]);

/**
 * Classifies whether a session failure is a model/availability/entitlement error.
 * For probation (`deneme`) models, a failure before the first turn (`NO_TURN`, `ITEM_BEFORE_TURN`, or non-zero exit
 * before any turn event) is classified as `MODEL_UNAVAILABLE` (except on `TIMEOUT` / `CANCELLED`).
 * Returns a fixed safe Host reason code or `null` if it is a different kind of error.
 */
export function classifyModelRuntimeError(
  reasons:readonly string[],
  detailText?:string|null,
  options?:{isProbation?:boolean;explicit?:boolean;turnsStarted?:number;exitCode?:number|null},
):string|null {
  if(reasons.some(r=>r==='CANCELLED'||r==='TIMEOUT'||r==='WAITING_QUOTA'||r==='SPAWN_FAILED'))return null;
  const combined=[...reasons,detailText??''].join(' ');
  if(combined.trim()){
    for(const [re,code] of MODEL_ERROR_PATTERNS){
      if(re.test(combined))return options?.isProbation&&!options.explicit?'MODEL_UNAVAILABLE':code;
    }
  }
  if(options?.explicit&&reasons.includes('NO_TURN'))return 'MODEL_UNAVAILABLE';
  if(options?.isProbation&&options.turnsStarted===0){
    if(reasons.some(r=>PRE_TURN_FAILURE_REASONS.has(r)))return 'MODEL_UNAVAILABLE';
    const exitedBeforeTurn=typeof options.exitCode==='number'?options.exitCode!==0:options.exitCode===undefined&&reasons.includes('EXIT_NONZERO');
    if(exitedBeforeTurn)return 'MODEL_UNAVAILABLE';
  }
  return null;
}

export interface ModelDisableFallbackResult {
  disabled:boolean;
  reason:string;
  fallbackModel:string|null;
  fallbackEffort:CatalogEffort|null;
}

/**
 * Marks a failing model unavailable in `.state/catalog.json` with the error reason and chooses the fallback model
 * for that role/provider (preferring `previousModel` / known-good default, then `config.models[provider]`,
 * then first proven enabled model, then first other enabled model).
 */
export function disableModelOnRuntimeError(
  projectRoot:string,
  config:Config,
  provider:NativeProvider,
  failedModel:string,
  reason:string,
  options:{previousModel?:string|null;requestedEffort?:CatalogEffort;allowedEfforts?:readonly CatalogEffort[];
    grantEfforts?:(model:string)=>readonly CatalogEffort[];provenOnly?:boolean;now?:()=>number;persist?:boolean}={},
):ModelDisableFallbackResult {
  const nowIso=new Date(options.now?options.now():Date.now()).toISOString();
  const catalog=loadModelCatalog(projectRoot,config,{now:options.now,registerRouting:false});
  const resolvedFailed=resolveCatalogModelAndEffort(catalog,provider,failedModel,options.requestedEffort);
  const target=resolvedFailed?.record??catalog.models.find(m=>m.provider===provider&&m.model===failedModel);
  const failedExactId=target?.model??failedModel;
  let disabled=false;
  if(target&&target.status!=='gone'&&target.status!=='disabled'){
    target.status='unavailable';
    target.autoEnabled=false;
    target.lastError=reason.slice(0,240);
    catalog.updatedAt=nowIso;
    disabled=true;
    if(options.persist!==false){
      saveModelCatalog(projectRoot,catalog);
    }else{
      syncDynamicRoutingRegistry(catalog);
    }
  }

  const enabled=catalog.models.filter(m=>m.provider===provider&&m.status==='enabled'&&m.model!==failedExactId&&!m.hiddenFromRolePickers&&
    (!options.provenOnly||isModelProven(m,config))&&
    (!options.grantEfforts||(() => {
      if(isAntigravityProvider(provider)){
        const split=splitModelEffortForDisplay(provider,m.model,m.variantEffort);
        return options.grantEfforts!(split.family).includes(split.effort)||options.grantEfforts!(m.model).includes('n/a');
      }
      return m.efforts.some(e=>options.grantEfforts!(m.model).includes(e));
    })()));
  const provenEnabled=enabled.filter(m=>isModelProven(m,config));
  const knownGood=resolveKnownGoodModel(config,catalog,provider);
  const pick=(id:string|null|undefined)=>{
    if(!id)return undefined;
    const res=resolveCatalogModelAndEffort(catalog,provider,id,options.requestedEffort);
    return enabled.find(m=>m.model===id||(res?.record&&m.model===res.record.model));
  };
  const fallback=pick(options.previousModel)??pick(knownGood.model)??pick(config.models[provider])??provenEnabled[0]??enabled[0]??null;
  let fallbackModel:string|null=fallback?.model??null;
  let fallbackEffort:CatalogEffort|null=null;
  if(fallback){
    if(isAntigravityProvider(provider)){
      const split=splitModelEffortForDisplay(provider,fallback.model,fallback.variantEffort);
      fallbackModel=split.family;
      fallbackEffort=split.effort;
    }else{
      const granted=options.grantEfforts?.(fallback.model)??options.allowedEfforts;
      const allowed=granted?.length
        ?fallback.efforts.filter(e=>granted.includes(e))
        :fallback.efforts;
      const pool=allowed.length?allowed:fallback.efforts;
      const desired=options.requestedEffort??'medium';
      fallbackEffort=pool.includes(desired)
        ?desired
        :pool.includes('medium')
          ?'medium'
          :pool.includes('low')
            ?'low'
            :pool[0]??'low';
    }
  }
  return {
    disabled,
    reason,
    fallbackModel,
    fallbackEffort,
  };
}

// ---------------------------------------------------------------- Grant & CEO catalog helpers + forced settings validation

/**
 * Effective enabled catalog entries for a provider (for grants, CEO prompt, and dashboard selectors).
 * Lists proven models first, then probation models.
 * Excludes `gone`, `disabled`, and `new` models. When `excludeProbation` is true (e.g. Reviewer role),
 * probation models are omitted.
 */
export function effectiveProviderCatalogEntries(
  config:Config,
  catalog:ModelCatalogFile|null|undefined,
  provider:NativeProvider,
  options?:{excludeProbation?:boolean},
):ModelCatalogEntry[] {
  if(catalog){
    const providerRecords=catalog.models.filter(m=>m.provider===provider&&!m.hiddenFromRolePickers);
    if(providerRecords.length>0){
      const enabled=providerRecords.filter(m=>m.status==='enabled');
      const filtered=options?.excludeProbation?enabled.filter(m=>isModelProven(m,config)):enabled;
      if(isAntigravityProvider(provider)){
        const grouped=new Map<string,{efforts:CatalogEffort[];hasProven:boolean}>();
        const order:string[]=[];
        for(const rec of filtered){
          const split=splitModelEffortForDisplay(provider,rec.model,rec.variantEffort);
          const cur=grouped.get(split.family)??{efforts:[],hasProven:false};
          if(!grouped.has(split.family))order.push(split.family);
          if(!cur.efforts.includes(split.effort))cur.efforts.push(split.effort);
          if(isModelProven(rec,config))cur.hasProven=true;
          grouped.set(split.family,cur);
        }
        const provenFamilies=order.filter(f=>grouped.get(f)!.hasProven);
        const probationFamilies=order.filter(f=>!grouped.get(f)!.hasProven);
        return [...provenFamilies,...probationFamilies].map(f=>({
          model:f,
          efforts:sortCatalogEfforts(grouped.get(f)!.efforts),
        }));
      }
      const proven=filtered.filter(m=>isModelProven(m,config));
      const probation=filtered.filter(m=>!isModelProven(m,config));
      return [...proven,...probation].map(m=>({model:m.model,efforts:[...m.efforts]}));
    }
  }
  const rawEntries=(config.modelCatalog[provider]??[]).filter(e=>!options?.excludeProbation||e.model===config.models[provider]);
  if(isAntigravityProvider(provider)){
    const grouped=new Map<string,CatalogEffort[]>();
    for(const e of rawEntries){
      const split=splitModelEffortForDisplay(provider,e.model,e.efforts[0]);
      const list=grouped.get(split.family)??[];
      if(!list.includes(split.effort))list.push(split.effort);
      grouped.set(split.family,list);
    }
    return [...grouped.entries()].map(([model,efforts])=>({model,efforts:sortCatalogEfforts(efforts)}));
  }
  return rawEntries.map(e=>({model:e.model,efforts:[...e.efforts]}));
}

export function listAutoEnabledModels(catalog:ModelCatalogFile|null|undefined):CatalogModelRecord[] {
  if(!catalog)return [];
  return catalog.models.filter(m=>m.status==='enabled'&&m.autoEnabled);
}

export interface ForcedRoleValidationInput {
  ceo?:string;
  worker?:string;
  reviewer?:string;
  roleModels?:RoleModelSelection;
}

/**
 * Validates explicit per-role model and effort choices against the Host catalog.
 * Throws SafeError (`USAGE`, `MODEL_UNSUPPORTED`, `MODEL_DISABLED`, `EFFORT_UNSUPPORTED`) on any mismatch.
 */
export function validateForcedRoleSettings(
  input:ForcedRoleValidationInput,
  config:Config,
  catalog:ModelCatalogFile,
  options:{allowInactiveModels?:boolean}={},
):RoleModelSelection {
  syncDynamicRoutingRegistry(catalog);
  const out:RoleModelSelection={};
  for(const role of ['ceo','worker','reviewer'] as const){
    const override=input.roleModels?.[role];
    if(!override)continue;
    const rawModel=override.model&&override.model!=='auto'?override.model.trim():undefined;
    const rawEffort=override.effort&&override.effort!=='auto'?override.effort:undefined;
    if(!rawModel&&!rawEffort)continue;

    const roleChoice=input[role]??'auto';
    let targetProvider:NativeProvider|null=roleChoice==='auto'?null:(roleChoice as NativeProvider);

    if(rawModel){
      if(!MODEL_ID.test(rawModel)){
        throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.2", { p0: role, p1: rawModel }));
      }
      const matchingRecords=catalog.models.filter(m=>{
        enrichRecordFamilyMetadata(m);
        return m.model===rawModel||m.family===rawModel;
      });
      const inferred=targetProvider??matchingRecords[0]?.provider??modelProvider(rawModel);
      if(!inferred){
        throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.3", { p0: role, p1: rawModel }));
      }
      if(targetProvider&&matchingRecords.length&&!matchingRecords.some(m=>m.provider===targetProvider)){
        throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.4", { p0: rawModel, p1: targetProvider }));
      }
      if(!targetProvider){
        targetProvider=inferred;
      }

      if(isAntigravityProvider(targetProvider)){
        const familyEntries=catalog.models.filter(m=>m.provider===targetProvider&&(m.model===rawModel||m.family===rawModel));
        if(familyEntries.length){
          const resolved=resolveCatalogModelAndEffort(catalog,targetProvider,rawModel,rawEffort);
          if(!resolved||!resolved.record){
            const allowedEffs=sortCatalogEfforts(familyEntries.map(m=>m.variantEffort??deriveAntigravityFamilyAndEffort(m.model,m.displayName).effort));
            throw new SafeError('EFFORT_UNSUPPORTED',`${targetProvider}/${rawModel} modeli "${rawEffort}" eforunu desteklemiyor (izin verilen: ${allowedEffs.join(', ')}).`);
          }
          if(!options.allowInactiveModels&&(resolved.record.status==='disabled'||resolved.record.status==='gone')){
            throw new SafeError('MODEL_DISABLED',t("errors.MODEL_DISABLED.3", { p0: role, p1: targetProvider, p2: resolved.family, p3: resolved.effort, p4: resolved.record.status }));
          }
          out[role]={model:resolved.family,effort:resolved.effort};
          continue;
        }
        // Fallback to static config.modelCatalog if not in catalog.models
        const cfgEntries=effectiveProviderCatalogEntries(config,null,targetProvider);
        const split=splitModelEffortForDisplay(targetProvider,rawModel,rawEffort);
        const cfgHit=cfgEntries.find(e=>e.model===split.family);
        if(!cfgHit){
          throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.5", { p0: role, p1: targetProvider, p2: rawModel }));
        }
        const chosenEffort=rawEffort??split.effort;
        if(!cfgHit.efforts.includes(chosenEffort)){
          throw new SafeError('EFFORT_UNSUPPORTED',`${targetProvider}/${split.family} modeli "${chosenEffort}" eforunu desteklemiyor (izin verilen: ${cfgHit.efforts.join(', ')}).`);
        }
        out[role]={model:split.family,effort:chosenEffort};
        continue;
      }

      const exactRecord=catalog.models.find(m=>m.provider===targetProvider&&m.model===rawModel);
      if(!options.allowInactiveModels&&exactRecord&&(exactRecord.status==='disabled'||exactRecord.status==='gone')){
        throw new SafeError('MODEL_DISABLED',t("errors.MODEL_DISABLED.4", { p0: role, p1: targetProvider, p2: rawModel, p3: exactRecord.status }));
      }
      const enabledEntry=exactRecord??config.modelCatalog[targetProvider]?.find(e=>e.model===rawModel);
      if(!enabledEntry){
        throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.5", { p0: role, p1: targetProvider, p2: rawModel }));
      }
      if(rawEffort&&!enabledEntry.efforts.includes(rawEffort)){
        throw new SafeError('EFFORT_UNSUPPORTED',`${targetProvider}/${rawModel} modeli "${rawEffort}" eforunu desteklemiyor (izin verilen: ${enabledEntry.efforts.join(', ')}).`);
      }
      out[role]={model:rawModel,...(rawEffort?{effort:rawEffort}:{})};
    }else if(rawEffort){
      if(!VALID_CATALOG_EFFORTS.has(rawEffort)){
        throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.3", { p0: role, p1: rawEffort }));
      }
      if(targetProvider){
        const enabledEntries=effectiveProviderCatalogEntries(config,catalog,targetProvider,{excludeProbation:role==='reviewer'});
        if(!enabledEntries.some(e=>e.efforts.includes(rawEffort))){
          throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.4", { p0: targetProvider, p1: rawEffort }));
        }
      }
      out[role]={effort:rawEffort};
    }
  }
  return out;
}

// ---------------------------------------------------------------- Console formatting

export function statusLabelTr(record:Pick<CatalogModelRecord,'status'|'autoEnabled'|'maturity'|'lastSuccessAt'|'lastError'>):string {
  if(record.status==='new')return t('catalog.status.new');
  if(record.status==='gone')return 'kayboldu';
  if(record.status==='unavailable')return t("modelCatalog.12");
  if(record.status==='disabled')return record.lastError?t("modelCatalog.13", { p0: record.lastError }):t("ui.133");
  const probation=record.maturity==='probation'||(!record.maturity&&!record.lastSuccessAt&&record.autoEnabled);
  if(probation)return record.autoEnabled?t('catalog.status.probationAuto'):t('catalog.status.probation');
  return t("modelCatalog.14");
}

export function formatModelsListTr(catalog:ModelCatalogFile):string {
  const families=buildCatalogFamilies(catalog);
  const lines:string[]=[
    t("modelCatalog.15", { p0: families.length, p1: catalog.models.length, p2: catalog.lastDiscoveredAt??t("ui.104") }),
  ];
  for(const provider of NATIVE_PROVIDERS){
    const provFamilies=families.filter(f=>f.provider===provider);
    const items=catalog.models.filter(m=>m.provider===provider);
    lines.push('',t('catalog.providerHeader',{provider,enabled:items.filter(m=>m.status==='enabled').length,total:items.length,families:provFamilies.length}));
    if(catalog.discoveryNotes[provider]){
      lines.push(t('catalog.noteLine', { note: catalog.discoveryNotes[provider] }));
    }
    if(!provFamilies.length){
      lines.push('  (model yok)');
      continue;
    }
    for(const f of provFamilies){
      const effText=isAntigravityProvider(provider)
        ?f.efforts.map(e=>`${e}(${f.variants[e]?.statusLabel??'?'})`).join(', ')
        :f.efforts.join(',');
      const hidden=f.hiddenFromRolePickers?t("modelCatalog.16"):'';
      const resolved=f.resolvedModel&&f.resolvedModel!==f.family?t("modelCatalog.17", { p0: f.resolvedModel }):'';
      lines.push(t('catalog.familyLine',{family:f.family,status:f.statusLabel,efforts:effText,hidden,resolved}));
    }
  }
  return lines.join('\n');
}
