// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Effort, NativeProvider, PrimaryProvider, Provider, QuotaProvider, Role } from './types.ts';
import { SafeError, assertUnlinked, confined } from './security.ts';
import { CONFIG_FILE_NAME } from './brand.ts';
import { isLanguageSetting, t } from './i18n/index.ts';
import type { LanguageSetting } from './i18n/index.ts';

import {assertPattern} from './native/path-policy.ts';

export const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function configFilePath(root = PROJECT): string {
  return confined(root, CONFIG_FILE_NAME);
}
export type CatalogEffort = Effort | 'n/a';
export interface ModelCatalogEntry { model: string; efforts: CatalogEffort[]; }
export interface CatalogConfig {
  /** Per-provider auto-enable flag for newly discovered models. Default: true for codex/claude, false for Antigravity pools. */
  autoEnableNewModels: Record<NativeProvider, boolean>;
}
export interface UpdateCheckConfig {
  /** Minimum hours between automatic CLI version & model discovery checks. Default: 48. */
  intervalHours: number;
}
export interface QuotaPolicyConfig {
  /** Minimum remaining quota percentage per provider (applied to every non-informational window: 5-hour and weekly). */
  reserves: Record<string, number>;
  /** Per-role provider preference order used when a role is set to `auto`. `reviewer` may include `different-from-worker`. */
  rolePreferences: {
    ceo: string[];
    worker: string[];
    reviewer: string[];
  };
}
export interface Config {
  language?: LanguageSetting;
  projects?: string[];
  customProviders?: string[];
  agentExclude?:Record<string,string[]>;
  hostBuildTimeoutMs?:number;
  schemaVersion: 1;
  executables: { codex: string; claude: string; codexbar: string; antigravity: string };
  models: Record<QuotaProvider, string>;
  /** User-editable model + effort catalog per provider for native execution grants. */
  modelCatalog: Partial<Record<QuotaProvider, ModelCatalogEntry[]>> & { codex: ModelCatalogEntry[] };
  /** Effort for the native CEO session. Configurable; defaults to "medium". */
  ceoEffort: Effort;
  /** User-editable per-provider quota reserves and per-role preference order. */
  quotaPolicy: QuotaPolicyConfig;
  defaultProvider: PrimaryProvider;
  /** Discovery only. Live Kimi is blocked in code; configuration cannot enable it. */
  kimi: { entrypoint: string | null; liveEnabled: false; quotaSource: 'unsupported' };
  quotaStopPercent: number; quotaMaxAgeMs: number;
  attemptTimeoutMs: number; taskTimeoutMs: number; maxRetries: number; maxRepairRounds: number;
  overnight: {
    enabled:boolean; ceo_min_remaining_percent:number; worker_min_remaining_percent:number;
    verify_quota_before_resume:boolean; preserve_task_checkpoints:boolean; allow_paid_api_fallback:boolean;
    poll_interval_ms:number; max_wait_hours:number; max_poll_interval_ms:number;
    /** Minimum remaining quota percentage per provider during overnight mode (5-hour and weekly windows). */
    reserves: Record<string, number>;
  };
  /** Pre-call headroom guard. The reserve thresholds themselves live in `overnight`. */
  quotaGuard: {
    defaultShortWindowPoints:number; defaultLongWindowPoints:number; safetyFactor:number;
    minSamples:number; sampleLimit:number; evidenceMaxAgeDays:number; snapshotReuseMs:number; rateLimitDefaultWaitMs:number;
  };
  /** Model + reasoning-effort routing. Capabilities per model live in routing.ts; these are policy knobs only. */
  routing: {
    /** Effort for the CEO's own calls. */
    ceoEffort:Effort;
    /** Highest effort the host policy or a Finisher may select. */
    effortCeiling:Effort;
    /** Highest effort the CEO may obtain for a justified exceptional case. */
    exceptionalEffortCeiling:Effort;
    /** When the quota guard refuses the wanted effort, try lower supported levels before waiting. Always recorded. */
    quotaDowngrade:boolean;
    /** Multiplier on the per-call quota allowance. Evidence so far was gathered at low effort. Estimates, not measurements. */
    effortAllowanceFactor:Record<Effort,number>;
    /** Per "provider:model" internal allowance estimate, overriding the default estimate. Never measured billing. */
    modelQuotaMultipliers:Record<string,number>;
    /** Internal guard estimate only. Never proof of provider pricing, entitlement or available quota. */
    kimiHighspeedMultiplier:number;
  };
  /** CLI version management. Which versions are qualified is data in provider-versions.json, never configuration. */
  providerVersions: { policy:'auto-qualified'|'notify'|'frozen'; freshnessHours:number };
  /** Host-owned discovered model catalog behavior (.state/catalog.json). */
  catalog: CatalogConfig;
  /** Periodic CLI version + model discovery check schedule (notices only; never auto-updates). */
  updateCheck: UpdateCheckConfig;
  ue5?: {engineRoots?:string[];hostBuild?:boolean};
}
export const defaults: Config = {
  schemaVersion: 1,
  language: 'auto',
  projects: [],
  agentExclude: {},
  customProviders: [],
  executables: {
    codex: 'C:/Program Files/Codex/codex.exe',
    claude: 'C:/Program Files/Claude/claude.exe',
    codexbar: 'C:/Program Files/CodexBar/codexbar-cli.exe',
    antigravity: 'C:/Program Files/Antigravity/agy.exe'
  },
  models: {
    codex: 'gpt-6.1-sol',
    claude: 'sonnet',
    'antigravity-claude': 'claude-sonnet-5-5-medium',
    'antigravity-gemini': 'gemini-3.8-flash-medium',
    kimi: 'kimi-for-coding'
  },
  modelCatalog: {
    codex: [{ model: 'gpt-6.1-sol', efforts: ['low', 'medium', 'high'] }],
    claude: [
      { model: 'sonnet', efforts: ['low', 'medium', 'high'] },
      { model: 'opus', efforts: ['low', 'medium', 'high'] },
    ],
    'antigravity-claude': [
      { model: 'claude-sonnet-5-5-low', efforts: ['n/a'] },
      { model: 'claude-sonnet-5-5-medium', efforts: ['n/a'] },
      { model: 'claude-sonnet-5-5-high', efforts: ['n/a'] },
      { model: 'gpt-oss-120b-medium', efforts: ['n/a'] },
    ],
    'antigravity-gemini': [
      { model: 'gemini-3.8-flash-low', efforts: ['n/a'] },
      { model: 'gemini-3.8-flash-medium', efforts: ['n/a'] },
      { model: 'gemini-3.8-flash-high', efforts: ['n/a'] },
    ],
  },
  ceoEffort: 'medium',
  quotaPolicy: {
    reserves: { codex: 15, claude: 15, 'antigravity-claude': 10, 'antigravity-gemini': 10 },
    rolePreferences: {
      ceo: ['codex', 'claude', 'antigravity-claude', 'antigravity-gemini'],
      worker: ['codex', 'claude', 'antigravity-claude', 'antigravity-gemini'],
      reviewer: ['different-from-worker', 'codex', 'claude', 'antigravity-claude', 'antigravity-gemini'],
    },
  },
  defaultProvider: 'codex',
  kimi:{entrypoint:null,liveEnabled:false,quotaSource:'unsupported'},
  quotaStopPercent: 90, quotaMaxAgeMs: 5 * 60_000,
  attemptTimeoutMs: 120_000, taskTimeoutMs: 15 * 60_000, maxRetries: 1, maxRepairRounds: 1,
  overnight:{enabled:true,ceo_min_remaining_percent:10,worker_min_remaining_percent:10,
    verify_quota_before_resume:true,preserve_task_checkpoints:true,allow_paid_api_fallback:false,
    poll_interval_ms:60000,max_wait_hours:12,max_poll_interval_ms:600000,
    reserves:{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15}},
  quotaGuard:{defaultShortWindowPoints:15,defaultLongWindowPoints:5,safetyFactor:1.25,minSamples:5,sampleLimit:20,
    evidenceMaxAgeDays:30,snapshotReuseMs:10000,rateLimitDefaultWaitMs:900000},
  routing:{ceoEffort:'low',effortCeiling:'high',exceptionalEffortCeiling:'max',quotaDowngrade:true,
    effortAllowanceFactor:{low:1,medium:1.25,high:1.5,xhigh:2,max:2.5,ultra:3},modelQuotaMultipliers:{},kimiHighspeedMultiplier:2},
  providerVersions:{policy:'auto-qualified',freshnessHours:24},
  catalog:{
    autoEnableNewModels:{
      codex:true,
      claude:true,
      'antigravity-gemini':false,
      'antigravity-claude':false,
    },
  },
  updateCheck:{intervalHours:48},
  ue5:{hostBuild:false},
};
const EFFORTS:readonly Effort[]=['low','medium','high','xhigh','max','ultra'];
const CATALOG_EFFORTS:readonly CatalogEffort[]=[...EFFORTS,'n/a'];
export function saveConfigLanguage(root: string, language: LanguageSetting): void {
  if (!isLanguageSetting(language)) {
    throw new SafeError('CONFIG_INVALID', t('config.invalidLanguage'));
  }
  assertUnlinked(root);
  const file = configFilePath(root);
  let current: Record<string, unknown>;
  if (fs.existsSync(file)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SafeError('CONFIG_INVALID', t('config.invalid'));
    }
    current = parsed as Record<string, unknown>;
  } else {
    current = structuredClone(defaults) as unknown as Record<string, unknown>;
  }
  current.language = language;
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(current, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
  } catch (err) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* ignore cleanup error */ }
    throw err;
  }
}
export function loadConfig(root = PROJECT): Config {
  assertUnlinked(root);
  const file = configFilePath(root);
  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : defaults;
  const c = structuredClone(value) as Config;
  c.language = c.language ?? defaults.language ?? 'auto';
  if (!isLanguageSetting(c.language)) {
    throw new SafeError('CONFIG_INVALID', t('config.invalidLanguage'));
  }
  if (c.projects !== undefined) {
    if (!Array.isArray(c.projects) || c.projects.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
      throw new SafeError('CONFIG_INVALID', t('config.invalidProjects'));
    }
  } else {
    c.projects = [];
  }
  if (c.customProviders !== undefined) {
    if (!Array.isArray(c.customProviders) || c.customProviders.some(p => typeof p !== 'string' || !/\.json$/i.test(p))) {
      throw new SafeError('CONFIG_INVALID', t('config.invalidCustomProviders'));
    }
  } else {
    c.customProviders = [];
  }
  if(c.hostBuildTimeoutMs!==undefined&&(!Number.isInteger(c.hostBuildTimeoutMs)||c.hostBuildTimeoutMs<1000||c.hostBuildTimeoutMs>3600000))
    throw new SafeError('CONFIG_INVALID',t('config.invalidHostBuildTimeout'));
  if(c.agentExclude!==undefined){
    if(!c.agentExclude||typeof c.agentExclude!=='object'||Array.isArray(c.agentExclude))
      throw new SafeError('CONFIG_INVALID',t('config.invalidAgentExclude'));
    for(const [root,patterns] of Object.entries(c.agentExclude)){
      if(!path.isAbsolute(root)||!Array.isArray(patterns)||patterns.length>100)
        throw new SafeError('CONFIG_INVALID',t('config.invalidAgentExcludeEntry'));
      try{for(const pattern of patterns)assertPattern(pattern);}
      catch{throw new SafeError('CONFIG_INVALID',t('config.invalidAgentExcludePattern'));}
    }
  }
  c.models={...defaults.models,...c.models};
  c.executables={...c.executables,antigravity:c.executables?.antigravity??defaults.executables.antigravity};
  c.kimi={...defaults.kimi,...c.kimi};
  if(c.kimi.liveEnabled!==false||c.kimi.quotaSource!=='unsupported'||(c.kimi.entrypoint!==null&&(!path.isAbsolute(c.kimi.entrypoint)||!/[\\/]@moonshot-ai[\\/]kimi-code[\\/]dist[\\/]main\.mjs$/i.test(c.kimi.entrypoint))))
    throw new SafeError('CONFIG_INVALID',t('config.invalidKimi'));
  if (c.schemaVersion !== 1 || !['codex','claude'].includes(c.defaultProvider)) throw new SafeError('CONFIG_INVALID', t('config.invalid'));
  if(c.ue5!==undefined&&(!c.ue5||typeof c.ue5!=='object'||Array.isArray(c.ue5)||
    c.ue5.engineRoots!==undefined&&(!Array.isArray(c.ue5.engineRoots)||c.ue5.engineRoots.some(root=>
    typeof root!=='string'||!path.win32.isAbsolute(root)||!/^[A-Za-z]:[\\/]/.test(root)))))
    throw new SafeError('CONFIG_INVALID',t('config.invalidUe5Roots'));
  if(c.ue5?.hostBuild!==undefined&&typeof c.ue5.hostBuild!=='boolean')
    throw new SafeError('CONFIG_INVALID',t('config.invalidUe5HostBuild'));
  c.ue5={hostBuild:false,...c.ue5};
  for (const name of ['codex','claude','codexbar','antigravity'] as const)
    if (typeof c.executables?.[name] !== 'string' || !path.isAbsolute(c.executables[name]) || !/\.exe$/i.test(c.executables[name]))
      throw new SafeError('CONFIG_INVALID', t('config.invalidExecutable'));
  for (const p of ['codex','claude','antigravity-claude','antigravity-gemini','kimi'] as const) if (!modelRegistry[p].includes(c.models?.[p])) throw new SafeError('MODEL_UNSUPPORTED', t('config.unsupportedModel', { model: String(c.models?.[p]) }));
  c.modelCatalog = c.modelCatalog ? structuredClone(c.modelCatalog) : structuredClone(defaults.modelCatalog);
  if (!c.modelCatalog || typeof c.modelCatalog !== 'object' || Array.isArray(c.modelCatalog))
    throw new SafeError('CONFIG_INVALID', t('config.invalidModelCatalog'));
  for (const [provider, entries] of Object.entries(c.modelCatalog)) {
    if (!['codex','claude','antigravity-claude','antigravity-gemini','kimi'].includes(provider)) throw new SafeError('CONFIG_INVALID', t('config.invalidModelCatalogProvider', { provider }));
    if (!Array.isArray(entries) || !entries.length) throw new SafeError('CONFIG_INVALID', t('config.emptyModelCatalog', { provider }));
    const seenModels = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.model !== 'string' ||
        !Array.isArray(entry.efforts) || !entry.efforts.length || seenModels.has(entry.model))
        throw new SafeError('CONFIG_INVALID', t('config.invalidModelCatalogEntry'));
      if (!modelRegistry[provider as QuotaProvider].includes(entry.model))
        throw new SafeError('MODEL_UNSUPPORTED', t('config.unsupportedModel', { model: entry.model }));
      if (new Set(entry.efforts).size !== entry.efforts.length || entry.efforts.some(e => !CATALOG_EFFORTS.includes(e)))
        throw new SafeError('CONFIG_INVALID', t('config.invalidModelEfforts', { model: entry.model }));
      seenModels.add(entry.model);
    }
  }
  if (!Array.isArray(c.modelCatalog.codex) || !c.modelCatalog.codex.length)
    throw new SafeError('CONFIG_INVALID', t('config.codexCatalogRequired'));
  c.ceoEffort = c.ceoEffort ?? defaults.ceoEffort;
  if (!EFFORTS.includes(c.ceoEffort))
    throw new SafeError('CONFIG_INVALID', t('config.invalidCeoEffort'));
  const ceoCatalogEntry = c.modelCatalog.codex.find(e => e.model === c.models.codex);
  if (ceoCatalogEntry && !ceoCatalogEntry.efforts.includes(c.ceoEffort))
    throw new SafeError('CONFIG_INVALID', t('config.ceoEffortNotInCatalog'));
  const rawQp = c.quotaPolicy;
  c.quotaPolicy = {
    reserves: { ...defaults.quotaPolicy.reserves, ...(rawQp?.reserves && typeof rawQp.reserves === 'object' && !Array.isArray(rawQp.reserves) ? rawQp.reserves : {}) },
    rolePreferences: {
      ceo: Array.isArray(rawQp?.rolePreferences?.ceo) ? [...rawQp.rolePreferences.ceo] : [...defaults.quotaPolicy.rolePreferences.ceo],
      worker: Array.isArray(rawQp?.rolePreferences?.worker) ? [...rawQp.rolePreferences.worker] : [...defaults.quotaPolicy.rolePreferences.worker],
      reviewer: Array.isArray(rawQp?.rolePreferences?.reviewer) ? [...rawQp.rolePreferences.reviewer] : [...defaults.quotaPolicy.rolePreferences.reviewer],
    },
  };
  if (rawQp !== undefined && (typeof rawQp !== 'object' || rawQp === null || Array.isArray(rawQp)))
    throw new SafeError('CONFIG_INVALID', t('config.invalidQuotaPolicy'));
  if (rawQp?.reserves !== undefined && (typeof rawQp.reserves !== 'object' || rawQp.reserves === null || Array.isArray(rawQp.reserves)))
    throw new SafeError('CONFIG_INVALID', t('config.invalidQuotaReserves'));
  for (const [prov, pct] of Object.entries(c.quotaPolicy.reserves)) {
    if (!/^[a-z0-9-]+$/.test(prov) || typeof pct !== 'number' || !Number.isFinite(pct) || pct < 1 || pct > 95)
      throw new SafeError('CONFIG_INVALID', t('config.invalidProviderReserve', { provider: prov }));
  }
  for (const role of ['ceo', 'worker', 'reviewer'] as const) {
    const prefs = c.quotaPolicy.rolePreferences[role];
    if (!Array.isArray(prefs) || !prefs.length || new Set(prefs).size !== prefs.length)
      throw new SafeError('CONFIG_INVALID', t('config.invalidRolePreferences', { role }));
    for (const token of prefs) {
      if (typeof token !== 'string' || !/^[a-z0-9-]+$/.test(token))
        throw new SafeError('CONFIG_INVALID', t('config.invalidRolePreferenceToken', { token: String(token) }));
      if (token === 'different-from-worker' && role !== 'reviewer')
        throw new SafeError('CONFIG_INVALID', t('config.differentFromWorkerOnlyReviewer'));
    }
  }
  for (const [key,min,max] of [['quotaStopPercent',1,99],['quotaMaxAgeMs',1000,300000],['attemptTimeoutMs',5000,600000],['taskTimeoutMs',10000,3600000],['maxRetries',0,2],['maxRepairRounds',0,3]] as const)
    if (!Number.isInteger(c[key]) || c[key] < min || c[key] > max) throw new SafeError('CONFIG_INVALID', t('config.invalidLimit', { key }));
  const rawOvernightReserves=c.overnight?.reserves;
  if(rawOvernightReserves!==undefined&&(typeof rawOvernightReserves!=='object'||rawOvernightReserves===null||Array.isArray(rawOvernightReserves)))
    throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightReserves'));
  c.overnight={...defaults.overnight,...c.overnight,reserves:{...defaults.overnight.reserves,...(rawOvernightReserves??{})}};
  for(const [prov,pct] of Object.entries(c.overnight.reserves)){
    if(!/^[a-z0-9-]+$/.test(prov)||typeof pct!=='number'||!Number.isFinite(pct)||pct<1||pct>95)
      throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightProviderReserve',{provider:prov}));
  }
  if(c.overnight.allow_paid_api_fallback!==false||c.overnight.verify_quota_before_resume!==true||c.overnight.preserve_task_checkpoints!==true)
    throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightPolicy'));
  for(const key of ['ceo_min_remaining_percent','worker_min_remaining_percent'] as const)
    if(!Number.isFinite(c.overnight[key])||c.overnight[key]<10||c.overnight[key]>99)throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightMinReserve'));
  if(!Number.isInteger(c.overnight.poll_interval_ms)||c.overnight.poll_interval_ms<1000||c.overnight.poll_interval_ms>60000||!Number.isFinite(c.overnight.max_wait_hours)||c.overnight.max_wait_hours<=0||c.overnight.max_wait_hours>168)
    throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightWait'));
  if(!Number.isInteger(c.overnight.max_poll_interval_ms)||c.overnight.max_poll_interval_ms<c.overnight.poll_interval_ms||c.overnight.max_poll_interval_ms>3600000)
    throw new SafeError('CONFIG_INVALID',t('config.invalidOvernightMaxPoll'));
  c.quotaGuard={...defaults.quotaGuard,...c.quotaGuard};
  const g=c.quotaGuard;
  // The guard may be tuned to be stricter, never switched off.
  for(const [key,min,max] of [['defaultShortWindowPoints',5,60],['defaultLongWindowPoints',1,60],['safetyFactor',1,3],['minSamples',3,50],['sampleLimit',5,200],
    ['evidenceMaxAgeDays',1,90],['snapshotReuseMs',0,60000],['rateLimitDefaultWaitMs',60000,6*3600000]] as const)
    if(!Number.isFinite(g[key])||g[key]<min||g[key]>max)throw new SafeError('CONFIG_INVALID',t('config.invalidQuotaGuard',{key}));
  c.routing={...defaults.routing,...c.routing,effortAllowanceFactor:{...defaults.routing.effortAllowanceFactor,...c.routing?.effortAllowanceFactor},
    modelQuotaMultipliers:{...c.routing?.modelQuotaMultipliers}};
  const r=c.routing;
  for(const key of ['ceoEffort','effortCeiling','exceptionalEffortCeiling'] as const)
    if(!EFFORTS.includes(r[key]))throw new SafeError('CONFIG_INVALID',t('config.invalidRoutingEffort',{key}));
  if(EFFORTS.indexOf(r.exceptionalEffortCeiling)<EFFORTS.indexOf(r.effortCeiling)||EFFORTS.indexOf(r.ceoEffort)>EFFORTS.indexOf(r.effortCeiling)||typeof r.quotaDowngrade!=='boolean')
    throw new SafeError('CONFIG_INVALID',t('config.inconsistentRoutingEfforts'));
  // A higher effort may never be assumed cheaper than a lower one, and no multiplier may shrink the guard.
  let previous=1;
  for(const e of EFFORTS){const f=r.effortAllowanceFactor[e];if(!Number.isFinite(f)||f<previous||f>10)throw new SafeError('CONFIG_INVALID',t('config.invalidEffortMultiplier',{effort:e}));previous=f;}
  for(const v of [...Object.values(r.modelQuotaMultipliers),r.kimiHighspeedMultiplier])
    if(!Number.isFinite(v)||v<1||v>20)throw new SafeError('CONFIG_INVALID',t('config.invalidModelMultiplier'));
  c.providerVersions={...defaults.providerVersions,...c.providerVersions};
  if(!['auto-qualified','notify','frozen'].includes(c.providerVersions.policy)||!Number.isFinite(c.providerVersions.freshnessHours)||c.providerVersions.freshnessHours<1||c.providerVersions.freshnessHours>720)
    throw new SafeError('CONFIG_INVALID',t('config.invalidProviderVersions'));
  const rawCatalog=c.catalog;
  if(rawCatalog!==undefined&&(typeof rawCatalog!=='object'||rawCatalog===null||Array.isArray(rawCatalog)))
    throw new SafeError('CONFIG_INVALID',t('config.invalidCatalog'));
  const rawAuto=rawCatalog?.autoEnableNewModels;
  if(rawAuto!==undefined&&(typeof rawAuto!=='object'||rawAuto===null||Array.isArray(rawAuto)))
    throw new SafeError('CONFIG_INVALID',t('config.invalidCatalogAutoEnable'));
  c.catalog={
    autoEnableNewModels:{
      ...defaults.catalog.autoEnableNewModels,
      ...(rawAuto??{}),
    },
  };
  for(const prov of ['codex','claude','antigravity-gemini','antigravity-claude'] as const){
    if(typeof c.catalog.autoEnableNewModels[prov]!=='boolean')
      throw new SafeError('CONFIG_INVALID',t('config.invalidCatalogAutoEnableValue',{provider:prov}));
  }
  const rawUpdate=c.updateCheck;
  if(rawUpdate!==undefined&&(typeof rawUpdate!=='object'||rawUpdate===null||Array.isArray(rawUpdate)))
    throw new SafeError('CONFIG_INVALID',t('config.invalidUpdateCheck'));
  c.updateCheck={...defaults.updateCheck,...(rawUpdate??{})};
  if(!Number.isFinite(c.updateCheck.intervalHours)||c.updateCheck.intervalHours<1||c.updateCheck.intervalHours>720)
    throw new SafeError('CONFIG_INVALID',t('config.invalidUpdateInterval'));
  return c;
}
/** Observed installed CLI catalogs (Codex 2026-11-11, Claude aliases, Antigravity agy 1.5.14 on 2026-11-22); no account files are read at runtime. */
export const modelRegistry: Record<QuotaProvider, string[]> = {
  codex: ['gpt-6.1-sol','gpt-6-astra','gpt-6.1-terra','gpt-6-sol','gpt-6-luna'],
  claude: ['sonnet','opus','fable'],
  'antigravity-gemini': [
    'gemini-3.8-flash-low','gemini-3.8-flash-medium','gemini-3.8-flash-high',
    'gemini-4-neon-low','gemini-4-neon-medium','gemini-4-neon-high','gemini-4-neon-xhigh',
    'gemini-4-argon-low','gemini-4-argon-medium','gemini-4-argon-high',
    'gemini-4-hydrogen-low','gemini-4-hydrogen-medium','gemini-4-hydrogen-high','gemini-4-hydrogen-xhigh',
    'gemini-pro-orchestrator-neon','gemini-pro-orchestrator-g1-pro',
  ],
  'antigravity-claude': [
    'claude-sonnet-5-5-low','claude-sonnet-5-5-medium','claude-sonnet-5-5-high',
    'claude-opus-5-5-low','claude-opus-5-5-medium','claude-opus-5-5-high',
    'gpt-oss-120b-medium',
  ],
  kimi: ['kimi-for-coding','kimi-k2.7-code-highspeed','kimi-k3.1-pro-highspeed']
};
export function suitability(provider: QuotaProvider, model: string, role: Role) {
  if (!modelRegistry[provider].includes(model)) throw new SafeError('MODEL_UNSUPPORTED', t('config.unsupportedModel', { model }));
  return { provider, model, role, structuredOutput: true, isolatedInference: provider!=='kimi',
    availability: provider === 'codex' ? 'observed-catalog-2026-11-11; verified-on-invocation' :
      provider.startsWith('antigravity-') ? 'observed-agy-1.5.14-catalog-2026-11-22; verified-on-invocation' :
      'cli-alias; account-access-unverified-until-invocation' };
}
