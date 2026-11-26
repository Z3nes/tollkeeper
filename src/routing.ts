// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
import type { CatalogEffort, Config } from './config.ts';
import { modelRegistry } from './config.ts';
import { quotaEligible, scheduleProvider, QuotaWait } from './quota.ts';
import type { CallAllowance, GuardDetail } from './quota.ts';
import { SafeError } from './security.ts';
import type { Assignment, Effort, NativeProvider, Plan, Provider, QuotaProvider, QuotaSnapshot, Role } from './types.ts';
import { isAntigravityProvider } from './types.ts';
import type { VersionedProvider } from './providers/versions.ts';

/** Ascending. A level is only ever usable for a model that lists it; there is no implicit mapping between levels. */
export const EFFORT_ORDER:readonly Effort[]=['low','medium','high','xhigh','max','ultra'];
export const rank=(effort:Effort):number=>EFFORT_ORDER.indexOf(effort);
export const isEffort=(value:unknown):value is Effort=>typeof value==='string'&&(EFFORT_ORDER as readonly string[]).includes(value);
/** Maps a native provider identity to its CLI version-qualification provider key in provider-versions.json. */
export function toVersionedProvider(provider:NativeProvider):VersionedProvider {
  return isAntigravityProvider(provider)?'antigravity':provider;
}
/** Host-loaded dynamic models from .state/catalog.json so discovered/user models pass grant, decision and session validation. */
export interface DynamicModelRegistration {
  provider:NativeProvider;
  model:string;
  efforts:readonly CatalogEffort[];
  /** Optional mapping from effort level to exact provider CLI model ID (e.g. Antigravity family -> suffixed slug). */
  variantMap?:Record<string,string>;
}
const dynamicModels=new Map<string,{provider:NativeProvider;efforts:readonly Effort[];variantMap?:Record<string,string>}>();
export function registerDynamicModels(entries:readonly DynamicModelRegistration[]):void {
  for(const e of entries){
    const efforts=e.efforts.filter((x):x is Effort=>isEffort(x));
    const existing=dynamicModels.get(e.model);
    if(existing&&existing.provider===e.provider){
      const mergedEfforts=[...new Set([...existing.efforts,...efforts])];
      const mergedVariants={...(existing.variantMap??{}),...(e.variantMap??{})};
      dynamicModels.set(e.model,{
        provider:e.provider,
        efforts:mergedEfforts,
        ...(Object.keys(mergedVariants).length?{variantMap:mergedVariants}:{}),
      });
    }else{
      dynamicModels.set(e.model,{
        provider:e.provider,
        efforts,
        ...(e.variantMap&&Object.keys(e.variantMap).length?{variantMap:{...e.variantMap}}:{}),
      });
    }
  }
}
export function clearDynamicModels():void {dynamicModels.clear();}

/** Built-in Antigravity family -> efforts fallback derived from static `modelRegistry` entries. */
function builtInAntigravityFamily(provider:'antigravity-gemini'|'antigravity-claude',family:string):Effort[] {
  const prefix=family+'-';
  const out:Effort[]=[];
  for(const id of modelRegistry[provider]){
    if(id.startsWith(prefix)){
      const tail=id.slice(prefix.length);
      if(isEffort(tail)&&!out.includes(tail))out.push(tail);
    }
  }
  return out;
}

/** Native provider owning a model name/alias/family, or null if unknown/non-native. */
export function modelProvider(model:string):NativeProvider|null {
  if(Object.hasOwn(capabilities.codex.models,model))return 'codex';
  if(Object.hasOwn(capabilities.claude.models,model))return 'claude';
  if(modelRegistry['antigravity-gemini'].includes(model))return 'antigravity-gemini';
  if(modelRegistry['antigravity-claude'].includes(model))return 'antigravity-claude';
  const dyn=dynamicModels.get(model);
  if(dyn)return dyn.provider;
  if(builtInAntigravityFamily('antigravity-gemini',model).length)return 'antigravity-gemini';
  if(builtInAntigravityFamily('antigravity-claude',model).length)return 'antigravity-claude';
  return null;
}

/** Resolves a model family + effort into the exact provider CLI model ID (for Antigravity suffixed slugs). */
export function resolveProviderModelId(provider:QuotaProvider,model:string,effort:CatalogEffort):string {
  if(!isAntigravityProvider(provider)||effort==='n/a')return model;
  const dyn=dynamicModels.get(model);
  if(dyn&&dyn.provider===provider&&dyn.variantMap?.[effort])return dyn.variantMap[effort];
  const candidate=`${model}-${effort}`;
  if(modelRegistry[provider].includes(candidate)||dynamicModels.get(candidate)?.provider===provider)return candidate;
  return model;
}

export type RoutedProvider=Provider;
export interface ProviderCapability {
  /** CLI version these facts were read from. The adapter pins the same version before any invocation. */
  cliVersion:string;
  /** How the effort reaches one execution. Nothing here writes to the user's CLI configuration. */
  effortControl:string;
  /** False: the catalog is known but no safe adapter exists, so the provider can never be selected. */
  executable:boolean;
  models:Record<string,{efforts:readonly Effort[]}>;
  evidence:string;
}
const CODEX_FULL:readonly Effort[]=['low','medium','high','xhigh','max','ultra'];
const CODEX_NO_ULTRA:readonly Effort[]=['low','medium','high','xhigh','max'];
const CLAUDE:readonly Effort[]=['low','medium','high','xhigh','max'];
const KIMI:readonly Effort[]=['low','high','max'];
/**
 * Read from the CLIs installed on this machine on 2026-11-12, without starting a model session:
 *   codex-cli 0.167.2  `codex debug models --bundled` (supported_reasoning_levels per model) and `codex exec --help`
 *   claude 2.1.322     `claude --help` (`--effort <level>`: low, medium, high, xhigh, max)
 *   kimi 2.5.3         `kimi --help` has no effort switch; the package binds KIMI_MODEL_THINKING_EFFORT for one process
 * A CLI upgrade invalidates this table together with the pinned adapter version.
 */
export const capabilities:Record<RoutedProvider,ProviderCapability>={
  codex:{cliVersion:'0.167.2',effortControl:'exec -c model_reasoning_effort="<level>" (with --ignore-user-config)',executable:true,
    models:{'gpt-6.1-sol':{efforts:CODEX_FULL},'gpt-6-astra':{efforts:CODEX_FULL},'gpt-6.1-terra':{efforts:CODEX_FULL},'gpt-6-sol':{efforts:CODEX_FULL},'gpt-6-luna':{efforts:CODEX_NO_ULTRA}},
    evidence:'bundled model catalog of the installed binary'},
  claude:{cliVersion:'2.1.322',effortControl:'--effort <level>',executable:true,
    models:{sonnet:{efforts:CLAUDE},opus:{efforts:CLAUDE},fable:{efforts:CLAUDE}},
    evidence:'CLI help lists the levels for the flag; per-model acceptance is unverified until a live invocation'},
  kimi:{cliVersion:'2.5.3',effortControl:'KIMI_MODEL_THINKING_EFFORT environment variable for one process; no CLI switch',executable:false,
    models:{'kimi-for-coding':{efforts:KIMI},'kimi-k2.7-code-highspeed':{efforts:KIMI},'kimi-k3.1-pro-highspeed':{efforts:KIMI}},
    evidence:'2.5.3 bundle: forcedEffort is ignored for non-trait providers or base off; stream-json does not confirm effort. Model catalog is not entitlement. Offline adapter only; live isolation unverified.'}
};
export function supportedEfforts(provider:QuotaProvider,model:string):readonly Effort[] {
  const dyn=dynamicModels.get(model);
  if(isAntigravityProvider(provider)){
    if(dyn&&dyn.provider===provider&&dyn.efforts.length)return dyn.efforts;
    const builtIn=builtInAntigravityFamily(provider,model);
    if(builtIn.length)return builtIn;
    if(!modelRegistry[provider].includes(model)&&!(dyn&&dyn.provider===provider))throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED"));
    // Concrete suffixed agy slug (legacy) or single-variant model without effort tiers.
    return [];
  }
  const entry=capabilities[provider]?.models[model];
  if(entry)return entry.efforts;
  if(dyn&&dyn.provider===provider)return dyn.efforts;
  throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED"));
}
export const supportsEffort=(provider:QuotaProvider,model:string,effort:Effort):boolean=>supportedEfforts(provider,model).includes(effort);
/** Throws instead of picking a neighbouring level. */
export function assertEffort(provider:QuotaProvider,model:string,effort:unknown):asserts effort is Effort {
  if(!isEffort(effort)||!supportsEffort(provider,model,effort))
    throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.6", { p0: provider, p1: model }));
}
/** Internal headroom estimate. No multiplier here is a measured or provider-verified billing fact. */
export function quotaMultiplier(config:Config,provider:QuotaProvider,model:string,effort?:CatalogEffort):number {
  if(effort&&effort!=='n/a'){
    const exactId=resolveProviderModelId(provider,model,effort);
    const byExact=config.routing.modelQuotaMultipliers[provider+':'+exactId];
    if(typeof byExact==='number')return byExact;
  }
  const explicit=config.routing.modelQuotaMultipliers[provider+':'+model];
  if(typeof explicit==='number')return explicit;
  return provider==='kimi'&&/highspeed/i.test(model)?config.routing.kimiHighspeedMultiplier:1;
}
export function multiplierEvidence(config:Config,provider:Provider,model:string) {
  return {value:quotaMultiplier(config,provider,model),basis:'internal-estimate' as const,providerVerified:false,measured:false};
}

export interface TaskProfile {
  category:string; complexity:'low'|'medium'|'high'|'unknown'; risk:'low'|'medium'|'high';
  securitySensitive:boolean; multiFile:boolean;
}
export function profileOf(plan:Plan|undefined):TaskProfile {
  return {category:plan?.category??'other',complexity:plan?.complexity??'unknown',risk:plan?.risk??'medium',
    securitySensitive:plan?.securitySensitive===true,multiFile:plan?.multiFile===true};
}
/** Plans checkpointed before model/effort routing stored a bare provider per role. */
export function normalizeAssignment(value:unknown):Assignment {
  if(typeof value==='string')return {provider:value==='codex'||value==='claude'||value==='kimi'?value:'auto',model:'auto',effort:'auto',rationale:''};
  const v=(value??{}) as Partial<Assignment>;
  return {provider:v.provider==='codex'||v.provider==='claude'||v.provider==='kimi'?v.provider:'auto',model:typeof v.model==='string'&&v.model?v.model:'auto',
    effort:v.effort==='auto'||v.effort===undefined?'auto':v.effort,rationale:typeof v.rationale==='string'?v.rationale:''};
}
const AUTO:Assignment={provider:'auto',model:'auto',effort:'auto',rationale:''};
const atLeast=(effort:Effort,floor:Effort):Effort=>rank(effort)>=rank(floor)?effort:floor;
const atMost=(effort:Effort,cap:Effort):Effort=>rank(effort)<=rank(cap)?effort:cap;
/**
 * Host default when the CEO leaves effort on auto. Deliberately conservative: low for simple well-defined work,
 * medium for routine implementation, high only for hard debugging, multi-file, security-sensitive or risky work.
 * It never exceeds routing.effortCeiling; anything above that needs an explicit, justified CEO request.
 */
export function policyEffort(config:Config,role:Role,profile:TaskProfile,round:number):{effort:Effort;reasons:string[]} {
  const reasons:string[]=[];
  if(role.startsWith('ceo'))return {effort:config.routing.ceoEffort,reasons:['ceo role: fixed host setting']};
  let effort:Effort=profile.complexity==='high'?'high':profile.complexity==='medium'?'medium':profile.complexity==='low'?'low':'medium';
  reasons.push('complexity='+profile.complexity);
  if(role==='tester'&&effort==='high'){effort='medium';reasons.push('test design: medium unless security-sensitive');}
  if(profile.securitySensitive){effort=atLeast(effort,'high');reasons.push('security-sensitive');}
  if(profile.risk==='high'&&role!=='tester'){effort=atLeast(effort,'high');reasons.push('risk=high');}
  if(profile.multiFile&&role==='worker'&&profile.complexity!=='low'){effort=atLeast(effort,'high');reasons.push('multi-file change');}
  if(round>0&&role==='worker'&&rank(effort)<rank('high')){effort=EFFORT_ORDER[rank(effort)+1];reasons.push('repair round: one step up');}
  const capped=atMost(effort,config.routing.effortCeiling);
  if(capped!==effort)reasons.push('capped at ceiling '+config.routing.effortCeiling);
  return {effort:capped,reasons};
}

export type RouteActor='ceo'|'host-policy'|'finisher';
export interface RouteSelection { provider:Provider; model:string; effort:Effort; }
export interface RouteRequest {
  /** Kimi may be explicitly exercised with fixtures only; never an automatic fallback. */
  executionMode?:'demo'|'live';
  role:Role; round:number; actor:RouteActor; assignment?:Assignment; profile:TaskProfile;
  /** Provider preferred when the assignment says auto (performance memory or the configured default). */
  preferred:Provider; ceoProvider:Provider;
  /** Settings already used for this step. Reused so effort does not change between retries or question rounds. */
  pinned?:RouteSelection|null;
  /** Providers that failed this step or are cooling down. */
  excluded?:Provider[];
}
export interface RouteDecision extends RouteSelection {
  actor:RouteActor;
  requested:{provider:Provider|'auto';model:string;effort:Effort|'auto'};
  /** Effort wanted before the quota guard was consulted. */
  desiredEffort:Effort;
  rationale:string[];
  quota:{decision:'within_policy'|'effort_lowered_for_quota';multiplier:number;effortFactor:number;guard:GuardDetail|null;
    skipped:{effort:Effort;reason:string}[];ineligible:{provider:Provider;reason:string}[];multiplierBasis?:'internal-estimate'};
}
const PROVIDERS:readonly Provider[]=['codex','claude'];
function ownerOf(model:string):RoutedProvider|null {
  for(const p of Object.keys(capabilities) as RoutedProvider[])if(capabilities[p].models[model])return p;
  return null;
}
/**
 * Model and effort as one decision. Pure: reads quota snapshots and config, starts nothing, changes nothing.
 * Throws EFFORT_UNSUPPORTED / MODEL_UNSUPPORTED / PROVIDER_NOT_INSTALLED / FINISHER_SCOPE_DENIED for requests that
 * cannot be honoured, and QuotaWait when the quota guard refuses every permitted combination.
 */
export function routeCall(config:Config,request:RouteRequest,snapshots:QuotaSnapshot[],allowances:Partial<Record<Provider,CallAllowance>>={}):RouteDecision {
  const {role,profile,ceoProvider}=request;const r=config.routing;
  const assignment=role.startsWith('ceo')?AUTO:request.assignment??AUTO;
  const rationale:string[]=[];
  const requested={provider:assignment.provider,model:assignment.model,effort:assignment.effort};
  if(role.startsWith('ceo')&&ceoProvider==='kimi')throw new SafeError('KIMI_ROLE_DENIED',t("errors.KIMI_ROLE_DENIED"));
  const executable=(p:Provider)=>capabilities[p].executable||(p==='kimi'&&request.executionMode==='demo'&&!role.startsWith('ceo'));
  if(assignment.provider!=='auto'&&!executable(assignment.provider))throw new SafeError('PROVIDER_NOT_INSTALLED',t("errors.PROVIDER_NOT_INSTALLED"));
  if(request.actor==='finisher'&&role.startsWith('ceo'))throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.5"));

  // 1. Model: an explicit model fixes its provider. Unknown or non-executable choices fail closed.
  let pinnedModel:{provider:Provider;model:string}|null=null;
  if(assignment.model!=='auto'){
    const owner=ownerOf(assignment.model);
    if(!owner)throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED"));
    if(!executable(owner))throw new SafeError('PROVIDER_NOT_INSTALLED',t("errors.PROVIDER_NOT_INSTALLED.2"));
    if(assignment.provider!=='auto'&&assignment.provider!==owner)throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED.6"));
    pinnedModel={provider:owner,model:assignment.model};
  }
  const modelFor=(p:Provider):string=>request.pinned?.provider===p?request.pinned.model:pinnedModel?.provider===p?pinnedModel.model:config.models[p];
  const first:Provider=role.startsWith('ceo')?ceoProvider:request.pinned?.provider??pinnedModel?.provider??(assignment.provider!=='auto'?assignment.provider:request.preferred);
  const candidates:Provider[]=role.startsWith('ceo')?[ceoProvider]:[first,...PROVIDERS.filter(p=>p!==first)];

  // 2. Effort wanted, before quota.
  let desired:Effort;
  if(request.pinned){desired=request.pinned.effort;rationale.push('same step: settings kept from the earlier attempt');}
  else if(assignment.effort==='auto'){
    const policy=policyEffort(config,role,profile,request.round);desired=policy.effort;rationale.push('policy: '+policy.reasons.join('; '));
  }else{
    if(!isEffort(assignment.effort))throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.7"));
    // The level as requested must exist for the named target (or for some candidate); it is never mapped to a neighbour.
    const named=pinnedModel||assignment.provider!=='auto';
    if(named)assertEffort(first,modelFor(first),assignment.effort);
    else if(!candidates.some(p=>supportsEffort(p,modelFor(p),assignment.effort as Effort)))
      throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.8"));
    desired=assignment.effort;rationale.push(request.actor+' request: '+(assignment.rationale.trim()||'no rationale given'));
    if(rank(desired)>rank(r.effortCeiling)){
      if(request.actor==='finisher')throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.6"));
      const exceptional=profile.complexity==='high'&&(profile.risk==='high'||profile.securitySensitive)&&assignment.rationale.trim().length>0;
      const cap=exceptional?r.exceptionalEffortCeiling:r.effortCeiling;
      if(exceptional)rationale.push('exceptional tier accepted: high complexity with high risk or security sensitivity, justified by the CEO');
      if(rank(desired)>rank(cap)){rationale.push(`policy cap: ${desired} -> ${cap} (${exceptional?'exceptional ceiling':'above-ceiling effort is reserved for exceptional, justified cases'})`);desired=cap;}
    }
  }

  // 3. Quota guard is authoritative. Effort may only go down for quota, never up, and never to an unsupported level.
  const ceoModel=config.models[ceoProvider];
  const ceoAllowance:CallAllowance={byWindow:allowances[ceoProvider]?.byWindow??{},factor:r.effortAllowanceFactor[r.ceoEffort]*quotaMultiplier(config,ceoProvider,ceoModel)};
  const ladder=role.startsWith('ceo')||!r.quotaDowngrade?[desired]:EFFORT_ORDER.filter(e=>rank(e)<=rank(desired)).reverse();
  const skipped:RouteDecision['quota']['skipped']=[];let firstWait:QuotaWait|undefined;
  for(const effort of ladder){
    const ineligible:RouteDecision['quota']['ineligible']=[];
    const excluded=new Set<Provider>(request.excluded??[]);
    const scaled:Partial<Record<Provider,CallAllowance>>={};
    for(const p of candidates){
      if(!supportsEffort(p,modelFor(p),effort)){excluded.add(p);ineligible.push({provider:p,reason:'effort_unsupported_for_model'});continue;}
      scaled[p]={byWindow:allowances[p]?.byWindow??{},factor:r.effortAllowanceFactor[effort]*quotaMultiplier(config,p,modelFor(p))};
    }
    if(ineligible.length&&!candidates.some(p=>!excluded.has(p))){
      // Lower levels are only ever reached after a quota refusal. At the wanted level nothing is stepped down:
      // either no model offers it, or the one that does is temporarily out and the step waits for it.
      if(effort!==desired){skipped.push({effort,reason:'effort_unsupported_for_model'});continue;}
      if(ineligible.length===candidates.length)break;
      throw new QuotaWait(role,snapshots,t("routing.1"),null,
        {reason:'supporting_provider_unavailable',effort,ineligible});
    }
    let provider:Provider;
    try{provider=scheduleProvider(role,first,snapshots,config,ceoProvider,scaled,[...excluded],ceoAllowance,request.actor==='finisher');}
    catch(e){
      if(!(e instanceof QuotaWait))throw e;
      firstWait??=e;skipped.push({effort,reason:'quota_guard'});continue;
    }
    const model=modelFor(provider);
    if(provider!==first)rationale.push(`provider fallback: ${first} -> ${provider} (quota, cooldown, failure or unsupported effort); effort unchanged`);
    if(effort!==desired)rationale.push(`quota: ${desired} -> ${effort}; the higher level would not leave the reserve`);
    const guard=quotaEligible(snapshots.find(q=>q.provider===provider),config,Date.now(),role,role.startsWith('ceo')?ceoAllowance:scaled[provider]);
    return {provider,model,effort,actor:role.startsWith('ceo')?'host-policy':request.actor,requested,desiredEffort:desired,rationale,
      quota:{decision:effort===desired?'within_policy':'effort_lowered_for_quota',multiplier:quotaMultiplier(config,provider,model),
        effortFactor:r.effortAllowanceFactor[effort],guard:guard.detail??null,skipped,ineligible,multiplierBasis:'internal-estimate'}};
  }
  if(firstWait){firstWait.routing={desiredEffort:desired,skipped};throw firstWait;}
  throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.9"));
}

/** What a restricted Finisher inherits. It is handed over by the host from the CEO-approved plan, never built by the Finisher. */
export interface FinisherGrant {
  taskId:string; ceoProvider:Provider; profile:TaskProfile;
  /** The already authorized steps that are still open. Nothing else may be routed. */
  remaining:{role:'worker'|'tester'|'reviewer';round:number;stepId:string}[];
}
/**
 * A Finisher may pick an eligible model and effort for a step the CEO already authorized. It cannot add steps, act in
 * a CEO role, or use the exceptional effort tier. The result still passes through the same quota guard as any call;
 * permission checks stay with the Permission Broker.
 */
export function finisherRoute(config:Config,grant:FinisherGrant,step:{role:Role;round:number;stepId:string},choice:Partial<Assignment>,
  snapshots:QuotaSnapshot[],allowances:Partial<Record<Provider,CallAllowance>>={},excluded:Provider[]=[]):RouteDecision {
  if(step.role.startsWith('ceo'))throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.5"));
  if(!grant.remaining.some(s=>s.role===step.role&&s.round===step.round&&s.stepId===step.stepId))
    throw new SafeError('FINISHER_SCOPE_DENIED',t("errors.FINISHER_SCOPE_DENIED.7"));
  return routeCall(config,{role:step.role,round:step.round,actor:'finisher',assignment:normalizeAssignment({...AUTO,...choice}),profile:grant.profile,
    preferred:config.defaultProvider,ceoProvider:grant.ceoProvider,excluded},snapshots,allowances);
}
/** Catalog and policy summary shown to the CEO so it can choose model and effort. Contains no account data. */
export function routingBrief(config:Config) {
  return {providers:PROVIDERS.map(p=>({provider:p,defaultModel:config.models[p],models:Object.entries(capabilities[p].models).map(([model,m])=>({model,efforts:m.efforts,allowanceMultiplierEstimate:multiplierEvidence(config,p,model)}))})),
    notExecutable:(Object.keys(capabilities) as RoutedProvider[]).filter(p=>!capabilities[p].executable),
    policy:{defaultCeiling:config.routing.effortCeiling,exceptionalCeiling:config.routing.exceptionalEffortCeiling,quotaMayLowerEffort:config.routing.quotaDowngrade}};
}
