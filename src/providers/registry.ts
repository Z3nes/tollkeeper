// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import type { Effort,ExecutionProvider } from '../types.ts';
import type { Store } from '../store.ts';
import { SafeError,jsonSafe } from '../security.ts';

export interface ModelRecord {
  provider:ExecutionProvider;id:string;displayName:string;family:string|null;version:string|null;accessPath:string;
  releaseDate:string|null;contextTokens:number|null;efforts:Effort[];effortEvidence:string;
  access:'eligible'|'denied'|'unknown';restriction:string|null;availability:'listed'|'absent'|'unknown';
  lifecycle:'unknown'|'scheduled-retirement'|'retired';retirementDate:string|null;quotaPool:string|null;
  lastVerifiedAt:string|null;evidence:string[];liveEnabled:boolean;
}
export const AGY_PATH='C:/Program Files/Antigravity/agy.exe';
export const AGY_VERSION='1.5.6';
const MODELS_DOC='https://antigravity.google/docs/models/';
const HEADLESS_DOC='https://antigravity.google/docs/cli/headless/';
/** Audited installed catalog and official documentation, not an account entitlement database. */
export function antigravityCatalog(lines:string,verifiedAt:string):ModelRecord[] {
  const rows=new Map<string,string>();
  for(const line of lines.split(/\r?\n/)){const m=line.trim().match(/^([a-z0-9][a-z0-9.-]{1,100})\s+(.{1,160})$/);if(m){if(rows.has(m[1]))throw new SafeError('MODEL_CATALOG_INVALID',t("errors.MODEL_CATALOG_INVALID"));rows.set(m[1],m[2]);}}
  const known:[string,string,string,Effort[],string,string|null][]=[
    ...(['low','medium','high'] as const).map(e=>[`gemini-3.8-flash-${e}`,'gemini','3.8',[e],'eligible',null] as [string,string,string,Effort[],string,string|null]),
    ['claude-sonnet-4-6','claude-sonnet','4.6',[],'eligible','2026-11-18'],
    ['claude-opus-4-6-thinking','claude-opus','4.6',[],'eligible','2026-11-18'],
    ['gpt-oss-120b-medium','gpt-oss','120B',['medium'],'eligible','2026-11-18'],
    ['gemini-4-carbon-high','gemini','4',[],'denied',null],['gemini-4-argon-high','gemini','4',[],'unknown',null]
  ];
  const records=known.map(([id,family,version,efforts,access,retirementDate]):ModelRecord=>({provider:'antigravity',id,displayName:rows.get(id)??id,
    family,version,accessPath:'google-antigravity-subscription',releaseDate:null,contextTokens:null,efforts,
    effortEvidence:efforts.length?'exact installed slug plus official headless examples; runtime unverified':'per-model effort unknown; global help is insufficient',
    access:access as ModelRecord['access'],restriction:access==='denied'?'Ultra only':access==='unknown'?'paid Pro or qualifying device promotion; student promotion not verified':null,
    availability:rows.has(id)?'listed':'absent',lifecycle:retirementDate?'scheduled-retirement':'unknown',retirementDate,
    quotaPool:family==='gemini'?'antigravity:gemini':'antigravity:claude-gpt',lastVerifiedAt:verifiedAt,
    evidence:['installed agy 1.5.6 models',MODELS_DOC,HEADLESS_DOC],liveEnabled:false}));
  for(const [id,displayName] of rows)if(!records.some(r=>r.id===id))records.push({provider:'antigravity',id,displayName,family:null,version:null,
    accessPath:'google-antigravity-subscription',releaseDate:null,contextTokens:null,efforts:[],effortEvidence:'unknown',access:'unknown',restriction:'unverified model',
    availability:'listed',lifecycle:'unknown',retirementDate:null,quotaPool:null,lastVerifiedAt:verifiedAt,evidence:['installed CLI only'],liveEnabled:false});
  return records;
}
export function assertModel(model:ModelRecord,effort:Effort,mode:'live'|'fixture',now=Date.now()):void {
  if(model.access!=='eligible'||model.availability!=='listed'||!model.quotaPool)throw new SafeError('MODEL_ACCESS_UNVERIFIED',t("errors.MODEL_ACCESS_UNVERIFIED"));
  if(model.retirementDate&&Date.parse(model.retirementDate)<=now)throw new SafeError('MODEL_RETIRED',t("errors.MODEL_RETIRED"));
  if(!model.efforts.includes(effort))throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.5"));
  if(mode==='live'&&!model.liveEnabled)throw new SafeError('PROVIDER_LIVE_DISABLED',t("errors.PROVIDER_LIVE_DISABLED"));
}
export function initProviderTables(store:Store):void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS provider_models(provider TEXT NOT NULL,model_id TEXT NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(provider,model_id));
    CREATE TABLE IF NOT EXISTS provider_monitor(provider TEXT PRIMARY KEY,payload_json TEXT NOT NULL);`);
}
export function persistModels(store:Store,records:ModelRecord[]):void {
  initProviderTables(store);
  for(const m of records)store.db.prepare('INSERT INTO provider_models VALUES(?,?,?) ON CONFLICT(provider,model_id) DO UPDATE SET payload_json=excluded.payload_json').run(m.provider,m.id,jsonSafe(m));
  store.audit(null,'provider.catalog_verified',{provider:'antigravity',models:records.map(m=>({id:m.id,version:m.version,efforts:m.efforts,access:m.access,availability:m.availability})),liveEnabled:false});
}
export function modelHistory(store:Store,model:ModelRecord) {
  return store.db.prepare(`SELECT a.role,a.status,a.error_code,a.duration_ms,a.effort,t.mode,p.category,p.complexity
    FROM attempts a JOIN tasks t ON t.id=a.task_id LEFT JOIN task_profiles p ON p.task_id=t.id WHERE a.provider=? AND a.model=? ORDER BY a.rowid`).all(model.provider,model.id);
}
