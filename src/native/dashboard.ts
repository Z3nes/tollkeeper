// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {randomBytes,timingSafeEqual} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PRODUCT_NAME} from '../brand.ts';
import {PROJECT,configFilePath,loadConfig,saveConfigLanguage} from '../config.ts';
import type {Config} from '../config.ts';
import {getActiveLocale,initI18n,isLanguageSetting,loadCatalog,t} from '../i18n/index.ts';
import type {LanguageSetting} from '../i18n/index.ts';
import {NATIVE_QUOTA_PROVIDERS,captureQuota} from '../quota.ts';
import {SafeError,inside} from '../security.ts';
import type {QuotaSnapshot} from '../types.ts';
import {recoveredDelivery} from './run-outcome.ts';
import {applyRun,inspectApplyRun,RUN_ID} from './apply.ts';
import type {ApplyPreview} from './apply.ts';
import {openNativeConsumption} from './consumption.ts';
import {
  extractApplyRunIds,
  formatSseEvent,
  parseProgressMeta,
  renderMarkdownHtml,
  renderUnifiedDiffHtml,
} from './dashboard-render.ts';
import {
  listOvernightReports,
  readOvernightReport,
  runOvernight,
} from './overnight.ts';
import type {OvernightOptions,OvernightSessionResult} from './overnight.ts';
import {
  addQueueItem,
  editQueueItem,
  clearQueue,
  listQueueItems,
  removeQueueItem,
  reorderQueueItems,
} from './overnight-queue.ts';
import type {AddQueueItemInput,QueueItem} from './overnight-queue.ts';
import {
  installOvernightSchedule,
  statusOvernightSchedule,
  uninstallOvernightSchedule,
  validateHHMM,
} from './overnight-scheduler.ts';
import type {ScheduleStatusFields} from './overnight-scheduler.ts';
import {decodeProgressEvent,formatProgress,isProgressEvent,renderProgressEvent} from './progress.ts';
import type {ProgressPayload} from './progress.ts';
import {toVersionedProvider} from '../routing.ts';
import {VERSIONED_PROVIDERS} from '../providers/versions.ts';
import type {VersionedProvider} from '../providers/versions.ts';
import {getWindowsAutostartStatus,setWindowsAutostart} from './windows-app.ts';
import {
  addUserModel,
  buildCatalogFamilies,
  isModelOnProbation,
  loadModelCatalog,
  NATIVE_PROVIDERS,
  setCatalogModelStatus,
  validateForcedRoleSettings,
  statusLabelTr,
  formatModelFallbackTr,
} from './model-catalog.ts';
import type {CatalogModelFamily,CatalogModelRecord,CatalogVariantSummary,ModelCatalogFile,RoleModelSelection} from './model-catalog.ts';
import {
  inspectUpdateStatusLocal,
  runUpdateCheck,
} from './updates.ts';
import type {RunUpdateCheckResult,UpdateCheckState} from './updates.ts';
import {
  applyAssistedCliUpdate,
  explainUpdateBlockerTr,
  providerDisplayNameTr,
  repairBrokenCli,
  rollbackCommandFor,
  runSupervisedLiveSmokePromotion,
  updateCommandFor,
  verifyInstalledCli,
} from './cli-update.ts';
import type {CliUpdateResult,UpdateBlockerInfo,UpdateStepEvent,UpdateStepId} from './cli-update.ts';
import {formatPreflightFailureTr} from './preflight.ts';
import {buildQuotaReport,formatLocalDateTime,formatPercent,selectProviderForRole} from './quota-policy.ts';
import type {StructuredQuotaReport} from './quota-policy.ts';
import {effectiveRoleSelection} from './run-project.ts';
import type {RoleProviderChoice,RunOptions} from './run-project.ts';
import {
  extractTimestampFromRunId,
  loadRecentProjects,
  saveRecentProject,
  truncateGoal,
  validateProjectPath,
} from '../../scripts/launcher.ts';
import {runNativeProject,runSupervisedSmokeForProvider} from '../../scripts/native-run.ts';

const UI_DIR=path.join(path.dirname(fileURLToPath(import.meta.url)),'dashboard-ui');
const COOKIE_NAME='ao_dash_token';
const MAX_BODY_BYTES=256*1024;
const DATE_RE=/^\d{4}-\d{2}-\d{2}$/;

export function countPendingQueueItems(items:readonly Pick<QueueItem,'status'>[]):number {
  return items.filter(i=>i.status==='queued'||i.status==='waiting_quota').length;
}

export function countQueueBreakdown(items:readonly Pick<QueueItem,'status'>[]):{pending:number;queued:number;waitingQuota:number} {
  const queued=items.filter(i=>i.status==='queued').length;
  const waitingQuota=items.filter(i=>i.status==='waiting_quota').length;
  return {pending:queued+waitingQuota,queued,waitingQuota};
}

export interface ActiveRunState {
  id:string;
  kind:'run'|'overnight';
  mode:'scripted'|'baseline-only'|'live'|'overnight';
  ue5HostBuild?:boolean;
  ue5BuildMode?:'sandbox'|'host-build';
  status:'running'|'completed'|'completed_without_ceo_review'|'completed_by_finisher'|'escalated'|'waiting_quota'|'failed'|'cancelled';
  project:string|null;
  goal:string|null;
  startedAt:string;
  finishedAt:string|null;
  durationMs:number|null;
  currentRole:string|null;
  currentProvider:string|null;
  currentModel:string|null;
  currentEffort:string|null;
  currentPhase:string|null;
  phases:{at:string;line:string}[];
  providerSwitches:{at:string;role:string;from:string;to:string;code:string;reason?:string}[];
  runId:string|null;
  outcomeCode:string|null;
  summaryLines:string[];
  error:string|null;
  overnightDate:string|null;
}

export interface RunLaunchResult {
  report:Record<string,any>;
  summary:string[];
  reportPath:string;
  runDir:string;
  runId:string;
}

export interface ScheduleStatusResponse {
  installed:boolean;
  taskName:string;
  fields:ScheduleStatusFields|null;
  summaryLines:string[];
}

export interface UpdateProgressStep {
  id:UpdateStepId;
  label:string;
  status:'pending'|'running'|'passed'|'failed'|'awaiting_confirm'|'skipped';
  startedAt:string|null;
  finishedAt:string|null;
  durationMs:number|null;
  code:string|null;
  detail:string|null;
  reportPath:string|null;
  blockers:UpdateBlockerInfo[];
}

export interface UpdateProgressState {
  id:string;
  action:'apply'|'verify'|'smoke'|'repair';
  provider:VersionedProvider;
  status:'running'|'passed'|'failed';
  startedAt:string;
  finishedAt:string|null;
  durationMs:number|null;
  installedVersion:string|null;
  steps:UpdateProgressStep[];
  blockers:UpdateBlockerInfo[];
  reportPaths:string[];
  rollbackCommand:string|null;
  rollbackDetail:string|null;
  newlyEnabledModels:string[];
  readyBanner:string|null;
  readyForSmoke:boolean;
  promotedToLive:boolean;
  message:string|null;
}

export function buildInitialUpdateSteps(action:'apply'|'verify'|'smoke'|'repair',provider:VersionedProvider):UpdateProgressStep[] {
  const mk=(id:UpdateStepId,label:string):UpdateProgressStep=>({
    id,label,status:'pending',startedAt:null,finishedAt:null,durationMs:null,code:null,detail:null,reportPath:null,blockers:[],
  });
  if(action==='repair'){
    return [
      mk('rollback-record',t("dashboard.1")),
      mk('install',t("dashboard.2")),
    ];
  }
  if(action==='smoke'){
    return [mk('live-smoke',t("ui.113"))];
  }
  const steps:UpdateProgressStep[]=[];
  if(action==='apply'){
    steps.push(mk('rollback-record',t("dashboard.1")));
    steps.push(mk('install','Kurulum'));
  }
  steps.push(mk('provider-qualification','Yeterlilik'));
  if(provider==='codex'){
    steps.push(mk('sandbox-workspace','native-workspace'));
    steps.push(mk('sandbox-ceo','native-ceo'));
    steps.push(mk('sandbox-review','native-review'));
  }
  steps.push(mk('live-smoke',t("dashboard.3")));
  return steps;
}

export interface DashboardDeps {
  projectRoot?:string;
  runsRoot?:string;
  overnightRunsRoot?:string;
  queueStateDir?:string;
  recentProjectsStore?:string;
  token?:string;
  port?:number;
  now?:()=>number;
  loadConfig?:()=>Config;
  captureQuota?:(config:Config,cwd:string,signal?:AbortSignal)=>Promise<QuotaSnapshot[]>;
  runProject?:(
    options:RunOptions,
    signal:AbortSignal,
    root:string,
    warn?:(message:string)=>void,
    progress?:(line:string)=>void,
  )=>Promise<RunLaunchResult>;
  runOvernight?:(
    options:OvernightOptions,
    signal:AbortSignal,
    onProgress:(line:string)=>void,
  )=>Promise<OvernightSessionResult>;
  queue?:{
    list:()=>QueueItem[];
    add:(input:AddQueueItemInput)=>QueueItem;
    edit?:(id:string,input:AddQueueItemInput)=>QueueItem;
    remove:(id:string)=>QueueItem;
    clear:()=>{removed:number;keptRunning:number};
    reorder:(ids:string[])=>QueueItem[];
  };
  scheduler?:{
    status:()=>ScheduleStatusResponse;
    install:(opts:{at:string;until?:string;maxItems?:number;maxHours?:number;atLogon?:boolean})=>{ok:boolean;taskName:string;summaryLines:string[]};
    uninstall:()=>{ok:boolean;taskName:string;summaryLines:string[]};
  };
  apply?:{
    inspect:(runId:string)=>ApplyPreview;
    run:(runId:string)=>Promise<{applied:boolean;runId:string}>;
  };
  updates?:{
    status:()=>Promise<UpdateCheckState>;
    check:()=>Promise<RunUpdateCheckResult>;
    apply:(provider:VersionedProvider,confirmed:boolean,opts?:{targetVersion?:string;acknowledgeNoRollbackPin?:boolean;onStepEvent?:(ev:UpdateStepEvent)=>void})=>Promise<CliUpdateResult>;
    verify:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>Promise<CliUpdateResult>;
    smoke:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>Promise<CliUpdateResult>;
    repair?:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>Promise<CliUpdateResult>;
  };
  catalog?:{
    load:()=>ModelCatalogFile;
    toggle:(provider:string,model:string,status:'enabled'|'disabled')=>CatalogModelRecord;
    add:(input:{provider:string;model:string;efforts?:string[]})=>CatalogModelRecord;
  };
  validateProject?:(rawInput:string)=>{ok:true;path:string}|{ok:false;error:string};
}

export interface DashboardServerHandle {
  server:http.Server;
  host:'127.0.0.1';
  port:number;
  token:string;
  url:string;
  origin:string;
  getActiveRun:()=>ActiveRunState|null;
  close:()=>Promise<void>;
}

function safeTokenEqual(provided:string|null|undefined,expected:string):boolean {
  if(typeof provided!=='string'||!provided)return false;
  const a=Buffer.from(provided,'utf8');
  const b=Buffer.from(expected,'utf8');
  if(a.length!==b.length)return false;
  return timingSafeEqual(a,b);
}

function parseCookies(header:string|undefined):Record<string,string> {
  const out:Record<string,string>={};
  if(!header)return out;
  for(const part of header.split(';')){
    const idx=part.indexOf('=');
    if(idx<=0)continue;
    const k=part.slice(0,idx).trim();
    const v=part.slice(idx+1).trim();
    if(k)out[k]=decodeURIComponent(v);
  }
  return out;
}

function readJsonBody(req:http.IncomingMessage):Promise<Record<string,unknown>> {
  return new Promise((resolve,reject)=>{
    const chunks:Buffer[]=[];
    let total=0;
    req.on('data',(chunk:Buffer)=>{
      total+=chunk.length;
      if(total>MAX_BODY_BYTES){
        reject(new SafeError('BODY_TOO_LARGE',t("errors.BODY_TOO_LARGE")));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end',()=>{
      if(total===0){resolve({});return;}
      try{
        const parsed:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){
          reject(new SafeError('INVALID_JSON','JSON nesnesi bekleniyordu.'));
          return;
        }
        resolve(parsed as Record<string,unknown>);
      }catch{
        reject(new SafeError('INVALID_JSON',t("errors.INVALID_JSON")));
      }
    });
    req.on('error',()=>reject(new SafeError('READ_ERROR',t("errors.READ_ERROR"))));
  });
}

function setSecurityHeaders(res:http.ServerResponse):void {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function sendJson(res:http.ServerResponse,status:number,payload:unknown,extraHeaders?:Record<string,string>):void {
  setSecurityHeaders(res);
  res.statusCode=status;
  res.setHeader('Content-Type','application/json; charset=utf-8');
  if(extraHeaders){
    for(const [k,v] of Object.entries(extraHeaders))res.setHeader(k,v);
  }
  res.end(JSON.stringify(payload)+'\n');
}

function sendText(res:http.ServerResponse,status:number,contentType:string,body:string,extraHeaders?:Record<string,string>):void {
  setSecurityHeaders(res);
  res.statusCode=status;
  res.setHeader('Content-Type',contentType);
  if(extraHeaders){
    for(const [k,v] of Object.entries(extraHeaders))res.setHeader(k,v);
  }
  res.end(body);
}

function requireConfirm(body:Record<string,unknown>,actionLabel:string):void {
  if(body.confirm!==true){
    throw new SafeError('CONFIRM_REQUIRED',t("errors.CONFIRM_REQUIRED.5", { p0: actionLabel }));
  }
}

function parseRoleChoice(raw:unknown,name:string):RoleProviderChoice {
  if(raw===undefined||raw===null||raw==='')return 'auto';
  if(raw==='auto'||raw==='codex'||raw==='claude'||raw==='antigravity-claude'||raw==='antigravity-gemini')return raw;
  throw new SafeError('USAGE',t("errors.USAGE", { p0: name }));
}

function parseVersionedProvider(raw:unknown):VersionedProvider {
  if(typeof raw==='string'&&(VERSIONED_PROVIDERS as readonly string[]).includes(raw))return raw as VersionedProvider;
  throw new SafeError('USAGE',t("errors.USAGE.2"));
}

function parseRoleModelsPayload(body:Record<string,unknown>):RoleModelSelection|undefined {
  const rawObj=body.roleModels&&typeof body.roleModels==='object'&&!Array.isArray(body.roleModels)
    ?(body.roleModels as Record<string,any>)
    :null;
  const out:RoleModelSelection={};
  for(const role of ['ceo','worker','reviewer'] as const){
    const nested=rawObj?.[role]&&typeof rawObj[role]==='object'&&!Array.isArray(rawObj[role])?rawObj[role]:null;
    const mRaw=nested?.model??body[`${role}Model`];
    const eRaw=nested?.effort??body[`${role}Effort`];
    const model=typeof mRaw==='string'&&mRaw.trim()&&mRaw.trim()!=='auto'?mRaw.trim():undefined;
    const effort=typeof eRaw==='string'&&eRaw.trim()&&eRaw.trim()!=='auto'?eRaw.trim():undefined;
    if(model||effort){
      out[role]={...(model?{model}:{}),...(effort?{effort:effort as any}:{})};
    }
  }
  return Object.keys(out).length?out:undefined;
}

function parseOptionalPositiveNumber(raw:unknown,name:string,min:number,max:number,integer:boolean):number|undefined {
  if(raw===undefined||raw===null||raw==='')return undefined;
  const num=typeof raw==='number'?raw:Number(String(raw).trim());
  if(!Number.isFinite(num)||num<min||num>max||(integer&&!Number.isInteger(num))){
    throw new SafeError('USAGE',t("errors.USAGE.3", { p0: name, p1: min, p2: max, p3: integer?'tam ':'' }));
  }
  return num;
}

function parseProtectList(raw:unknown):string[] {
  if(raw===undefined||raw===null||raw==='')return [];
  if(Array.isArray(raw)){
    return raw.map(v=>String(v).trim()).filter(Boolean);
  }
  if(typeof raw==='string'){
    return raw.split(/[\r\n,]+/).map(s=>s.trim()).filter(Boolean);
  }
  throw new SafeError('USAGE',t("errors.USAGE.4"));
}

function readJsonFileSafe<T>(filePath:string):T|null {
  try{
    if(!fs.existsSync(filePath))return null;
    return JSON.parse(fs.readFileSync(filePath,'utf8')) as T;
  }catch{
    return null;
  }
}

function summarizeRunEntry(runsRoot:string,runId:string) {
  const runDir=path.join(runsRoot,runId);
  const report=readJsonFileSafe<Record<string,any>>(path.join(runDir,'report.json'));
  if(!report||typeof report!=='object')return null;
  const recovered=recoveredDelivery(runDir,report as {outcome:string});
  const appliedJson=readJsonFileSafe<{timestamp?:string}>(path.join(runDir,'applied.json'));
  const hasPatch=fs.existsSync(path.join(runDir,'delivery.patch'));
  const timestamp=extractTimestampFromRunId(runId);
  const projectPath=typeof report.projectPath==='string'?report.projectPath:null;
  const projectLabel=projectPath?path.basename(projectPath)||projectPath:'demo';
  const sessions=Array.isArray(report.sessions)?report.sessions:[];
  const providerSet=new Set<string>();
  for(const s of sessions){
    if(s&&typeof s.provider==='string')providerSet.add(s.provider);
  }
  if(providerSet.size===0&&report.providers&&typeof report.providers==='object'){
    for(const v of Object.values(report.providers)){
      if(v==='codex'||v==='claude'||v==='antigravity-claude'||v==='antigravity-gemini')providerSet.add(v);
    }
  }
  return {
    runId,
    timestamp,
    timestampLocal:formatLocalDateTime(timestamp),
    projectPath,
    projectLabel,
    goal:typeof report.goal==='string'?report.goal:null,
    goalPreview:truncateGoal(typeof report.goal==='string'?report.goal:null,80),
    outcome:recovered?'completed':typeof report.outcome==='string'?report.outcome:'unknown',
    code:typeof report.code==='string'?report.code:null,
    mode:typeof report.mode==='string'?report.mode:'unknown',
    ...(report.ue5BuildMode==='sandbox'||report.ue5BuildMode==='host-build'?{ue5BuildMode:report.ue5BuildMode}:{}),
    passed:recovered||report.passed===true,
    durationMs:typeof report.durationMs==='number'&&Number.isFinite(report.durationMs)?report.durationMs:null,
    providers:[...providerSet],
    sessionCount:sessions.length,
    hasPatch,
    applied:appliedJson!==null,
    appliedTimestamp:typeof appliedJson?.timestamp==='string'?appliedJson.timestamp:null,
  };
}

function listAllRuns(runsRoot:string,limit=100) {
  if(!fs.existsSync(runsRoot))return [];
  let entries:fs.Dirent[];
  try{entries=fs.readdirSync(runsRoot,{withFileTypes:true});}catch{return [];}
  const ids=entries
    .filter(e=>e.isDirectory()&&RUN_ID.test(e.name))
    .map(e=>e.name)
    .sort((a,b)=>b.localeCompare(a));
  const out=[];
  for(const runId of ids){
    if(limit>0&&out.length>=limit)break;
    const item=summarizeRunEntry(runsRoot,runId);
    if(item)out.push(item);
  }
  return out;
}

function readRunDetail(runsRoot:string,runId:string) {
  if(!RUN_ID.test(runId))throw new SafeError('RUN_NOT_FOUND',t("errors.RUN_NOT_FOUND"));
  const runDir=path.resolve(runsRoot,runId);
  if(!inside(path.resolve(runsRoot),runDir)||!fs.existsSync(runDir)){
    throw new SafeError('RUN_NOT_FOUND',t("errors.RUN_NOT_FOUND.2")+runId);
  }
  const report=readJsonFileSafe<Record<string,any>>(path.join(runDir,'report.json'));
  if(!report)throw new SafeError('RUN_NOT_FOUND',t("errors.RUN_NOT_FOUND.3")+runId);
  const appliedJson=readJsonFileSafe<{timestamp?:string;files?:unknown[]}>(path.join(runDir,'applied.json'));
  const patchPath=path.join(runDir,'delivery.patch');
  const patchText=fs.existsSync(patchPath)?fs.readFileSync(patchPath,'utf8'):null;
  const summary=summarizeRunEntry(runsRoot,runId)!;
  return {
    ...summary,
    report:{...report,outcome:summary.outcome,passed:summary.passed},
    patch:patchText,
    patchHtml:patchText!==null?renderUnifiedDiffHtml(patchText):null,
    appliedRecord:appliedJson,
  };
}

const POST_ONLY_PATHS=new Set([
  '/api/run',
  '/api/run/cancel',
  '/api/queue/add',
  '/api/queue/preview',
  '/api/queue/edit',
  '/api/queue/reorder',
  '/api/queue/remove',
  '/api/queue/clear',
  '/api/overnight/start',
  '/api/overnight/install',
  '/api/overnight/uninstall',
  '/api/updates/check',
  '/api/updates/apply',
  '/api/updates/verify',
  '/api/updates/smoke',
  '/api/updates/repair',
  '/api/models/toggle',
  '/api/models/add',
  '/api/settings/autostart',
  '/api/shutdown',
]);

/** Creates and starts the local-only (127.0.0.1, random port) web dashboard server. */
export async function startDashboardServer(deps:DashboardDeps={}):Promise<DashboardServerHandle> {
  const projectRoot=path.resolve(deps.projectRoot??PROJECT);
  const runsRoot=path.resolve(deps.runsRoot??path.join(projectRoot,'runs','native'));
  const overnightRunsRoot=path.resolve(deps.overnightRunsRoot??path.join(projectRoot,'runs','overnight'));
  const queueStateDir=path.resolve(deps.queueStateDir??path.join(projectRoot,'.state','overnight'));
  const recentProjectsStore=path.resolve(deps.recentProjectsStore??path.join(projectRoot,'.cache','launcher','projects.json'));
  const token=deps.token??randomBytes(32).toString('hex');
  const now=deps.now??(()=>Date.now());
  const getConfig=deps.loadConfig??(()=>loadConfig(projectRoot));
  const quotaCapture=deps.captureQuota??((cfg,cwd,sig)=>captureQuota(cfg,cwd,sig,['kimi'],{providers:NATIVE_QUOTA_PROVIDERS}));
  const runProjectFn=deps.runProject??runNativeProject;

  const validateProjectFn=deps.validateProject??((rawInput:string)=>{
    const cleaned=rawInput.trim().replace(/^["']|["']$/g,'').trim();
    if(!cleaned)return {ok:false as const,error:t("dashboard.4")};
    const resolved=path.isAbsolute(cleaned)?cleaned:path.resolve(projectRoot,cleaned);
    return validateProjectPath(resolved,projectRoot,runsRoot);
  });

  const queueApi=deps.queue??{
    list:()=>listQueueItems(queueStateDir),
    add:(input:AddQueueItemInput)=>addQueueItem(input,{stateDir:queueStateDir,runsRoot,now}),
    edit:(id:string,input:AddQueueItemInput)=>editQueueItem(id,input,{stateDir:queueStateDir,runsRoot,now}),
    remove:(id:string)=>removeQueueItem(id,{stateDir:queueStateDir,now}),
    clear:()=>clearQueue({stateDir:queueStateDir,now}),
    reorder:(ids:string[])=>reorderQueueItems(ids,{stateDir:queueStateDir,now}),
  };

  const schedulerApi=deps.scheduler??{
    status:()=>{
      const st=statusOvernightSchedule({projectRoot});
      return {installed:st.installed,taskName:st.taskName,fields:st.fields,summaryLines:st.summaryLines};
    },
    install:(opts)=>{
      const res=installOvernightSchedule({...opts,projectRoot});
      return {ok:res.ok,taskName:res.taskName,summaryLines:res.summaryLines};
    },
    uninstall:()=>{
      const res=uninstallOvernightSchedule({projectRoot});
      return {ok:res.ok,taskName:res.taskName,summaryLines:res.summaryLines};
    },
  };

  const applyApi=deps.apply??{
    inspect:(runId:string)=>inspectApplyRun(runsRoot,runId),
    run:(runId:string)=>applyRun(runsRoot,runId,{yes:true,show:()=>{},confirm:async()=>true}),
  };

  const catalogApi=deps.catalog??{
    load:()=>loadModelCatalog(projectRoot,getConfig(),{now}),
    toggle:(provider:string,model:string,status:'enabled'|'disabled')=>setCatalogModelStatus(projectRoot,getConfig(),provider,model,status,{now}),
    add:(input:{provider:string;model:string;efforts?:string[]})=>addUserModel(projectRoot,getConfig(),input,{now}),
  };

  const updatesApi=deps.updates??{
    status:()=>inspectUpdateStatusLocal(projectRoot,getConfig(),{now}),
    check:()=>runUpdateCheck(projectRoot,getConfig(),{force:true,now}),
    apply:(provider:VersionedProvider,confirmed:boolean,opts?:{targetVersion?:string;acknowledgeNoRollbackPin?:boolean;onStepEvent?:(ev:UpdateStepEvent)=>void})=>
      applyAssistedCliUpdate(projectRoot,getConfig(),provider,{
        confirmed,
        now,
        ...(opts?.targetVersion?{targetVersion:opts.targetVersion}:{}),
        ...(opts?.acknowledgeNoRollbackPin?{acknowledgeNoRollbackPin:true}:{}),
        ...(opts?.onStepEvent?{onStepEvent:opts.onStepEvent}:{}),
      }),
    verify:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>
      verifyInstalledCli(projectRoot,getConfig(),provider,{
        confirmed,
        now,
        ...(opts?.onStepEvent?{onStepEvent:opts.onStepEvent}:{}),
      }),
    smoke:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>
      runSupervisedLiveSmokePromotion(projectRoot,getConfig(),provider,{
        confirmed,
        now,
        ...(opts?.onStepEvent?{onStepEvent:opts.onStepEvent}:{}),
        runSmoke:p=>runSupervisedSmokeForProvider(p,AbortSignal.timeout(15*60_000),undefined,runsRoot),
      }),
    repair:(provider:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>
      repairBrokenCli(projectRoot,getConfig(),provider,{
        confirmed,
        now,
        ...(opts?.onStepEvent?{onStepEvent:opts.onStepEvent}:{}),
      }),
  };

  const buildEnabledModelsMap=()=>{
    const cfg=getConfig();
    const cat=catalogApi.load();
    const families=buildCatalogFamilies(cat,cfg);
    const byProvider:Record<string,{
      model:string;
      family:string;
      displayName:string|null;
      efforts:string[];
      variants:Record<string,CatalogVariantSummary>;
      autoEnabled:boolean;
      maturity:'proven'|'probation';
      resolvedModel:string|null;
      status:string;
      statusLabel:string;
      hiddenFromRolePickers:boolean;
      hiddenReason:string|null;
      selectable:boolean;
    }[]>={};
    for(const p of NATIVE_PROVIDERS){
      const provFamilies=families.filter(f=>f.provider===p);
      byProvider[p]=provFamilies.map(f=>({
        model:f.family,
        family:f.family,
        displayName:f.displayName,
        status:f.status,
        statusLabel:f.statusLabel,
        efforts:[...f.efforts],
        variants:f.variants,
        autoEnabled:f.autoEnabled,
        maturity:f.maturity==='proven'?'proven':'probation',
        resolvedModel:f.resolvedModel,
        hiddenFromRolePickers:f.hiddenFromRolePickers,
        hiddenReason:f.hiddenReason,
        selectable:f.selectable,
      }));
    }
    return {catalog:cat,families,enabledByProvider:byProvider};
  };

  const runOvernightFn=deps.runOvernight??((options:OvernightOptions,signal:AbortSignal,onProgress:(line:string)=>void)=>
    runOvernight(options,signal,{
      projectRoot,
      stateDir:queueStateDir,
      overnightRunsRoot,
      config:getConfig(),
      checkUpdates:()=>runUpdateCheck(projectRoot,getConfig(),{force:false,now,signal,onProgress}).catch(()=>null),
      onLog:onProgress,
      runItem:async(itemOpts,sig,ctx)=>{
        const runOpts:RunOptions={
          ...itemOpts,
          live:true,
          reservesOverride:ctx.reservesOverride,
          ...(ctx.resumeRunDir?{resumeRunDir:ctx.resumeRunDir}:{}),
          ...(ctx.resumeReference?{resumeReference:ctx.resumeReference}:{}),
          ...(ctx.simulateQuota?{simulateQuota:ctx.simulateQuota}:{}),
          ...(ctx.simulateFrom?{simulateFrom:ctx.simulateFrom}:{}),
          ...(ctx.simulateUntil?{simulateUntil:ctx.simulateUntil}:{}),
        };
        const launched=await runProjectFn(runOpts,sig,runsRoot,onProgress,onProgress);
        return {
          outcome:launched.report.outcome,
          code:launched.report.preflight?.failures.find((f:string)=>f==='PROVIDER_REQUALIFY_FAILED'||f==='NEEDS_USER_REQUALIFY'||f==='PREFLIGHT_PROVIDER_UNQUALIFIED')??launched.report.code,
          runDir:launched.runDir,
          runId:launched.runId,
          grantId:launched.report.grantId??null,
          reportPath:launched.reportPath,
          diffPath:launched.report.diffPath,
          resumeAfter:launched.report.resumeAfter,
          durationMs:launched.report.durationMs,
          sessions:(launched.report.sessions??[]).map((s:any)=>({role:s.role,provider:s.provider,model:s.model,effort:s.effort})),
          quotas:launched.report.quotas??null,
          simulated:launched.report.quotaMode==='simulated',
          waitReason:launched.report.waitingQuota?.message??null,
          failureReason:launched.report.quotaRefusals?.[0]??formatPreflightFailureTr(launched.report.preflight)??undefined,
          modelFallbacks:launched.report.modelFallbacks?.map(formatModelFallbackTr),
          skippedCompletedSessions:launched.report.skippedCompletedSessions??0,
        };
      },
    }));

  // Load static UI files once
  const indexHtml=fs.readFileSync(path.join(UI_DIR,'index.html'),'utf8');
  const appJs=fs.readFileSync(path.join(UI_DIR,'app.js'),'utf8');

  // SSE clients, active run state & update/qualification progress state
  const sseClients=new Set<http.ServerResponse>();
  let sseSeq=0;
  let activeRun:ActiveRunState|null=null;
  let activeAbort:AbortController|null=null;
  let activeUpdateProgress:UpdateProgressState|null=null;
  let updateInFlight=false;

  const broadcast=(event:string,data:unknown)=>{
    const frame=formatSseEvent(event,data,++sseSeq);
    for(const client of [...sseClients]){
      try{
        client.write(frame);
      }catch{
        sseClients.delete(client);
      }
    }
  };

  const beginUpdateProgress=(action:'apply'|'verify'|'smoke'|'repair',provider:VersionedProvider):UpdateProgressState=>{
    const startedMs=now();
    const startedAt=new Date(startedMs).toISOString();
    // When starting/retrying live smoke right after apply/verify/smoke for the same provider whose offline steps passed, keep the prior green steps visible.
    const carrySteps=action==='smoke'&&activeUpdateProgress&&activeUpdateProgress.provider===provider&&(activeUpdateProgress.status==='passed'||activeUpdateProgress.readyForSmoke)
      ?activeUpdateProgress.steps.map(s=>s.id==='live-smoke'?{...s,status:'running' as const,startedAt,finishedAt:null,durationMs:null,code:null,detail:t("dashboard.5"),blockers:[]}:{...s})
      :buildInitialUpdateSteps(action,provider);
    activeUpdateProgress={
      id:'upd-'+randomBytes(4).toString('hex'),
      action,
      provider,
      status:'running',
      startedAt,
      finishedAt:null,
      durationMs:null,
      installedVersion:null,
      steps:carrySteps,
      blockers:[],
      reportPaths:[],
      rollbackCommand:null,
      rollbackDetail:null,
      newlyEnabledModels:[],
      readyBanner:null,
      readyForSmoke:false,
      promotedToLive:false,
      message:null,
    };
    broadcast('update_progress',{progress:activeUpdateProgress});
    return activeUpdateProgress;
  };

  const applyUpdateStepEvent=(progress:UpdateProgressState,ev:UpdateStepEvent)=>{
    const nowIso=new Date(now()).toISOString();
    let target=progress.steps.find(s=>s.id===ev.step);
    if(!target){
      const labelMap:Record<string,string>={
        'rollback-record':t("dashboard.1"),
        'install':'Kurulum',
        'observe-after-install':t("dashboard.6"),
        'provider-qualification':'Yeterlilik',
        'sandbox-workspace':'native-workspace',
        'sandbox-ceo':'native-ceo',
        'sandbox-review':'native-review',
        'model-discovery':t("dashboard.7"),
        'live-smoke':t("dashboard.3"),
      };
      target={
        id:ev.step,
        label:labelMap[ev.step]??ev.step,
        status:'pending',
        startedAt:null,
        finishedAt:null,
        durationMs:null,
        code:null,
        detail:null,
        reportPath:null,
        blockers:[],
      };
      progress.steps.push(target);
    }
    target.status=ev.status;
    if(ev.status==='running'){
      target.startedAt=nowIso;
      target.finishedAt=null;
    }else if(ev.status==='passed'||ev.status==='failed'){
      target.finishedAt=nowIso;
      if(typeof ev.durationMs==='number')target.durationMs=ev.durationMs;
      else if(target.startedAt)target.durationMs=Math.max(0,now()-Date.parse(target.startedAt));
    }
    if(ev.code!==undefined)target.code=ev.code??null;
    if(ev.detail!==undefined)target.detail=ev.detail??null;
    if(ev.reportPath!==undefined){
      target.reportPath=ev.reportPath??null;
      if(ev.reportPath&&!progress.reportPaths.includes(ev.reportPath))progress.reportPaths.push(ev.reportPath);
    }
    if(ev.blockers?.length){
      target.blockers=ev.blockers;
      for(const b of ev.blockers){
        if(!progress.blockers.some(x=>x.code===b.code&&x.reportPath===b.reportPath))progress.blockers.push(b);
      }
    }
    broadcast('update_progress',{progress});
  };

  const finalizeUpdateProgress=(progress:UpdateProgressState,result:CliUpdateResult)=>{
    const doneMs=now();
    progress.finishedAt=new Date(doneMs).toISOString();
    progress.durationMs=Math.max(0,doneMs-Date.parse(progress.startedAt));
    progress.status=result.ok?'passed':'failed';
    progress.installedVersion=result.installedAfter?.version??result.installedBefore?.version??null;
    progress.rollbackCommand=result.rollbackCommand||null;
    progress.rollbackDetail=result.rollbackOutcome?.detail??null;
    progress.newlyEnabledModels=Array.isArray(result.newlyEnabledModels)?result.newlyEnabledModels:[];
    progress.readyForSmoke=result.readyForSmoke===true;
    progress.promotedToLive=result.promotedToLive===true;
    progress.message=result.message;
    const rawReady=result.readyBanner??(result.ok&&progress.installedVersion&&(result.promotedToLive||result.provider!=='codex')
      ?t("cliUpdate.75", { p0: providerDisplayNameTr(result.provider), p1: progress.installedVersion })
      :null);
    progress.readyBanner=rawReady;
    if(Array.isArray(result.reportPaths)){
      for(const rp of result.reportPaths){
        if(rp&&!progress.reportPaths.includes(rp))progress.reportPaths.push(rp);
      }
    }
    if(Array.isArray(result.blockers)&&result.blockers.length){
      for(const b of result.blockers){
        if(!progress.blockers.some(x=>x.code===b.code&&x.reportPath===b.reportPath))progress.blockers.push(b);
      }
    }else if(!result.ok&&result.failedCheck&&progress.blockers.length===0){
      progress.blockers.push(explainUpdateBlockerTr(result.failedCheck,{reportPath:progress.reportPaths.at(-1)??null,rollbackCommand:result.rollbackCommand}));
    }
    // Reconcile any steps that weren't streamed (e.g., injected mocks in tests) from result.steps
    for(const st of result.steps??[]){
      const hit=progress.steps.find(s=>s.id===st.step);
      if(hit&&hit.status==='pending'){
        hit.status=st.passed?'passed':'failed';
        hit.code=st.code;
        hit.detail=st.detail;
        hit.durationMs=st.durationMs??0;
        hit.reportPath=st.reportPath??null;
        if(st.blockers?.length)hit.blockers=st.blockers;
      }
    }
    if(result.ok&&result.readyForSmoke&&!result.promotedToLive){
      const smokeStep=progress.steps.find(s=>s.id==='live-smoke');
      if(smokeStep&&smokeStep.status==='pending'){
        smokeStep.status='awaiting_confirm';
        smokeStep.detail=t("dashboard.8");
      }
    }
    broadcast('update_finished',{progress,result});
  };

  const keepAliveTimer=setInterval(()=>{
    for(const client of [...sseClients]){
      try{client.write(': keepalive\n\n');}catch{sseClients.delete(client);}
    }
  },25_000);
  keepAliveTimer.unref();

  const recordProgress=(input:ProgressPayload)=>{
    if(!activeRun)return;
    const at=new Date(now()).toISOString();
    let line:string;
    let meta:ReturnType<typeof parseProgressMeta>;
    if(isProgressEvent(input)){
      meta=parseProgressMeta(input);
      const elapsed=Math.max(0,now()-Date.parse(activeRun.startedAt));
      line=formatProgress(elapsed,meta.phase);
    }else{
      const decoded=decodeProgressEvent(input);
      if(decoded){
        meta=parseProgressMeta(decoded.event);
        line=formatProgress(decoded.elapsedMs,meta.phase);
      }else{
        meta=parseProgressMeta(input);
        line=input;
      }
    }
    activeRun.phases.push({at,line});
    if(activeRun.phases.length>500)activeRun.phases.shift();
    activeRun.currentPhase=meta.phase;
    if(meta.role)activeRun.currentRole=meta.role;
    if(meta.provider)activeRun.currentProvider=meta.provider;
    if(meta.model!==undefined)activeRun.currentModel=meta.model;
    if(meta.effort!==undefined)activeRun.currentEffort=meta.effort;
    if(meta.providerSwitch){
      activeRun.providerSwitches.push({at,...meta.providerSwitch});
    }
    broadcast('progress',{at,line,meta,activeRun});
  };

  const startSingleRun=(mode:'scripted'|'baseline-only'|'live',options:RunOptions)=>{
    if(activeRun&&activeRun.status==='running'){
      throw new SafeError('RUN_ALREADY_ACTIVE',t("errors.RUN_ALREADY_ACTIVE"));
    }
    const startedMs=now();
    const startedAt=new Date(startedMs).toISOString();
    const ac=new AbortController();
    activeAbort=ac;
    activeRun={
      id:'live-'+randomBytes(4).toString('hex'),
      kind:'run',
      mode,
      ...(options.ue5HostBuild?{ue5HostBuild:true}:{}),
      status:'running',
      project:options.project,
      goal:options.goal,
      startedAt,
      finishedAt:null,
      durationMs:null,
      currentRole:'host',
      currentProvider:'host',
      currentModel:null,
      currentEffort:null,
      currentPhase:t("dashboard.9"),
      phases:[{at:startedAt,line:formatProgress(0,t("dashboard.10"))}],
      providerSwitches:[],
      runId:null,
      outcomeCode:null,
      summaryLines:[],
      error:null,
      overnightDate:null,
    };
    broadcast('run_started',{activeRun});

    void (async()=>{
      try{
        const res=await runProjectFn(
          options,
          ac.signal,
          runsRoot,
          warn=>recordProgress(formatProgress(now()-startedMs,t("dashboard.11")+warn)),
          line=>recordProgress(line),
        );
        if(!activeRun)return;
        const doneMs=now();
        activeRun.finishedAt=new Date(doneMs).toISOString();
        activeRun.durationMs=typeof res.report?.durationMs==='number'?res.report.durationMs:Math.max(0,doneMs-startedMs);
        activeRun.runId=res.runId;
        activeRun.outcomeCode=res.report?.code??null;
        if(res.report.ue5BuildMode==='sandbox'||res.report.ue5BuildMode==='host-build')
          activeRun.ue5BuildMode=res.report.ue5BuildMode;
        activeRun.summaryLines=res.summary??[];
        if(Array.isArray(res.report?.providerSwitches)&&res.report.providerSwitches.length){
          activeRun.providerSwitches=res.report.providerSwitches.map((s:any)=>({
            at:s.at??activeRun!.finishedAt!,
            role:String(s.role??''),
            from:String(s.from??''),
            to:String(s.to??''),
            code:String(s.code??''),
            reason:typeof s.reason==='string'?s.reason:undefined,
          }));
        }
        const outcome=String(res.report?.outcome??'failed');
        activeRun.status=ac.signal.aborted?'cancelled':
          outcome==='completed'?'completed':
          outcome==='completed_without_ceo_review'?'completed_without_ceo_review':
          outcome==='completed_by_finisher'?'completed_by_finisher':
          outcome==='escalated'?'escalated':
          outcome==='waiting_quota'?'waiting_quota':'failed';
        activeRun.currentPhase=activeRun.status==='completed_without_ceo_review'
          ?t("dashboard.12")
          :activeRun.status==='completed_by_finisher'
            ?(typeof res.report?.finisher?.explanation==='string'?res.report.finisher.explanation:t("dashboard.13"))
            :t("dashboard.14", { p0: activeRun.status });
      }catch(err){
        if(!activeRun)return;
        const doneMs=now();
        activeRun.finishedAt=new Date(doneMs).toISOString();
        activeRun.durationMs=Math.max(0,doneMs-startedMs);
        activeRun.status=ac.signal.aborted?'cancelled':'failed';
        activeRun.outcomeCode=err instanceof SafeError?err.code:'RUN_FAILED';
        activeRun.error=err instanceof SafeError?err.message:t("dashboard.15");
        activeRun.currentPhase=activeRun.error;
        activeRun.phases.push({at:activeRun.finishedAt,line:formatProgress(activeRun.durationMs,t('dashboard.errorPrefix')+activeRun.error)});
      }finally{
        if(activeAbort===ac)activeAbort=null;
        broadcast('run_finished',{activeRun});
        try{broadcast('updates_changed',{enabledModelsByProvider:buildEnabledModelsMap().enabledByProvider});}catch{/* catalog may be the cause of the failure */}
      }
    })();
    return activeRun;
  };

  const startOvernightRun=(options:OvernightOptions)=>{
    if(activeRun&&activeRun.status==='running'){
      throw new SafeError('RUN_ALREADY_ACTIVE',t("errors.RUN_ALREADY_ACTIVE"));
    }
    const startedMs=now();
    const startedAt=new Date(startedMs).toISOString();
    const ac=new AbortController();
    activeAbort=ac;
    activeRun={
      id:'ov-'+randomBytes(4).toString('hex'),
      kind:'overnight',
      mode:'overnight',
      status:'running',
      project:t("ui.29"),
      goal:t("dashboard.16"),
      startedAt,
      finishedAt:null,
      durationMs:null,
      currentRole:'host',
      currentProvider:'host',
      currentModel:null,
      currentEffort:null,
      currentPhase:t("dashboard.17"),
      phases:[{at:startedAt,line:formatProgress(0,t("dashboard.18"))}],
      providerSwitches:[],
      runId:null,
      outcomeCode:null,
      summaryLines:[],
      error:null,
      overnightDate:null,
    };
    broadcast('run_started',{activeRun});

    void (async()=>{
      try{
        const res=await runOvernightFn(options,ac.signal,line=>{
          recordProgress(line);
          try{const items=queueApi.list();broadcast('queue_updated',{items,queueCount:countPendingQueueItems(items)});}catch{/* ignore */}
        });
        if(!activeRun)return;
        const doneMs=now();
        activeRun.finishedAt=new Date(doneMs).toISOString();
        activeRun.durationMs=res.durationMs??Math.max(0,doneMs-startedMs);
        activeRun.overnightDate=res.date;
        activeRun.outcomeCode=res.stopReason;
        activeRun.status=res.stopReason==='ABORTED'||ac.signal.aborted?'cancelled':
          res.stopReason==='CIRCUIT_BREAKER'?'failed':'completed';
        activeRun.currentPhase=t("dashboard.19", { p0: res.stopReason });
        const remainingQueued=res.remainingQueuedItems??queueApi.list().filter(i=>i.status==='queued').length;
        activeRun.summaryLines=[
          `Durdurma nedeni: ${res.stopReason}`,
          t("dashboard.20", { p0: res.completedItems, p1: res.escalatedItems, p2: res.failedItems, p3: res.waitingItems, p4: remainingQueued }),
          t("dashboard.21", { p0: res.summaryPath }),
        ];
      }catch(err){
        if(!activeRun)return;
        const doneMs=now();
        activeRun.finishedAt=new Date(doneMs).toISOString();
        activeRun.durationMs=Math.max(0,doneMs-startedMs);
        activeRun.status=ac.signal.aborted?'cancelled':'failed';
        activeRun.outcomeCode=err instanceof SafeError?err.code:'OVERNIGHT_FAILED';
        activeRun.error=err instanceof SafeError?err.message:t("dashboard.22");
        activeRun.currentPhase=activeRun.error;
      }finally{
        if(activeAbort===ac)activeAbort=null;
        try{const items=queueApi.list();broadcast('queue_updated',{items,queueCount:countPendingQueueItems(items)});}catch{/* ignore */}
        broadcast('run_finished',{activeRun});
        try{broadcast('updates_changed',{enabledModelsByProvider:buildEnabledModelsMap().enabledByProvider});}catch{/* catalog may be the cause of the failure */}
      }
    })();
    return activeRun;
  };

  let boundPort=0;

  const server=http.createServer(async(req,res)=>{
    const expectedHost=`127.0.0.1:${boundPort}`;
    const expectedOrigin=`http://127.0.0.1:${boundPort}`;

    try{
      // 1. Strict Host header check (prevents DNS rebinding)
      const hostHeader=(req.headers.host??'').trim().toLowerCase();
      if(hostHeader!==expectedHost){
        sendJson(res,403,{ok:false,code:'HOST_DENIED',message:t("dashboard.23")});
        return;
      }

      // 2. Reject OPTIONS (no CORS preflight acceptance)
      const method=(req.method??'GET').toUpperCase();
      if(method==='OPTIONS'){
        sendJson(res,405,{ok:false,code:'METHOD_NOT_ALLOWED',message:'CORS / OPTIONS desteklenmiyor.'});
        return;
      }

      // 3. Strict Origin / Referer / Sec-Fetch-Site checks (no cross-site requests)
      const originHeader=typeof req.headers.origin==='string'?req.headers.origin.trim():undefined;
      if(originHeader!==undefined&&originHeader!==expectedOrigin){
        sendJson(res,403,{ok:false,code:'ORIGIN_DENIED',message:t("dashboard.24")});
        return;
      }
      if(method!=='GET'&&method!=='HEAD'&&originHeader!==expectedOrigin){
        sendJson(res,403,{ok:false,code:'ORIGIN_REQUIRED',message:t("dashboard.25")});
        return;
      }
      const refererHeader=typeof req.headers.referer==='string'?req.headers.referer.trim():undefined;
      if(refererHeader!==undefined&&refererHeader!==expectedOrigin&&!refererHeader.startsWith(expectedOrigin+'/')){
        sendJson(res,403,{ok:false,code:'ORIGIN_DENIED',message:t("dashboard.26")});
        return;
      }
      const fetchSite=typeof req.headers['sec-fetch-site']==='string'?req.headers['sec-fetch-site'].trim().toLowerCase():undefined;
      if(fetchSite!==undefined&&fetchSite!=='same-origin'&&fetchSite!=='none'){
        sendJson(res,403,{ok:false,code:'ORIGIN_DENIED',message:t("dashboard.27")});
        return;
      }

      const url=new URL(req.url??'/',expectedOrigin);
      const pathname=url.pathname;

      // 3b. Local-only unauthenticated readiness & active-run health probe (used by Windows tray app; zero secrets)
      if(method==='GET'&&pathname==='/api/health'){
        sendJson(res,200,{ok:true,activeRun:!!activeRun&&activeRun.status==='running'});
        return;
      }

      // 4. Token authentication (URL bootstrap on GET /, HttpOnly cookie, or X-Dashboard-Token header)
      const cookies=parseCookies(req.headers.cookie);
      const cookieToken=cookies[COOKIE_NAME];
      const headerToken=typeof req.headers['x-dashboard-token']==='string'?req.headers['x-dashboard-token'].trim():undefined;
      const queryToken=url.searchParams.get('token')??undefined;

      if(method==='GET'&&pathname==='/'&&queryToken!==undefined){
        if(!safeTokenEqual(queryToken,token)){
          sendJson(res,401,{ok:false,code:'UNAUTHORIZED',message:t("dashboard.28")});
          return;
        }
        setSecurityHeaders(res);
        res.statusCode=302;
        res.setHeader('Set-Cookie',`${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`);
        res.setHeader('Location','/');
        res.end();
        return;
      }

      const authed=
        safeTokenEqual(cookieToken,token)||
        safeTokenEqual(headerToken,token)||
        (method==='GET'&&pathname==='/api/events'&&safeTokenEqual(queryToken,token));
      if(!authed){
        sendJson(res,401,{ok:false,code:'UNAUTHORIZED',message:t("dashboard.29")});
        return;
      }

      // 5. Enforce POST-only on all side-effect endpoints BEFORE dispatching
      const isApplyPostPath=/^\/api\/runs\/[^/]+\/apply$/.test(pathname);
      if((POST_ONLY_PATHS.has(pathname)||isApplyPostPath)&&method!=='POST'){
        sendJson(res,405,{ok:false,code:'METHOD_NOT_ALLOWED',message:t("dashboard.30")},{Allow:'POST'});
        return;
      }

      // 6. Static UI routes
      if(method==='GET'&&pathname==='/'){
        sendText(res,200,'text/html; charset=utf-8',indexHtml);
        return;
      }
      if(method==='GET'&&pathname==='/app.js'){
        sendText(res,200,'application/javascript; charset=utf-8',appJs);
        return;
      }

      // 7. SSE live stream
      if(method==='GET'&&pathname==='/api/events'){
        setSecurityHeaders(res);
        res.writeHead(200,{
          'Content-Type':'text/event-stream; charset=utf-8',
          'Connection':'keep-alive',
          'Cache-Control':'no-store',
        });
        sseClients.add(res);
        let queueCount=0;
        try{queueCount=countPendingQueueItems(queueApi.list());}catch{/* ignore */}
        res.write(formatSseEvent('snapshot',{activeRun,queueCount,activeUpdateProgress},++sseSeq));
        req.on('close',()=>{sseClients.delete(res);});
        return;
      }

      // 8. Read-only GET API endpoints
      if(method==='GET'&&pathname==='/api/state'){
        const cfg=getConfig();
        let queueItems:QueueItem[]=[];
        try{queueItems=queueApi.list();}catch{/* ignore */}
        const breakdown=countQueueBreakdown(queueItems);
        const {enabledByProvider}=buildEnabledModelsMap();
        sendJson(res,200,{
          ok:true,
          recentProjects:loadRecentProjects(recentProjectsStore),
          fixtureHint:path.join('test','fixtures','native-target'),
          activeRun,
          queueCount:breakdown.pending,
          queuedCount:breakdown.queued,
          waitingQuotaCount:breakdown.waitingQuota,
          reserves:cfg.quotaPolicy.reserves,
          overnightReserves:cfg.overnight.reserves,
          rolePreferences:cfg.quotaPolicy.rolePreferences,
          enabledModelsByProvider:enabledByProvider,
        });
        return;
      }

      if(method==='GET'&&pathname==='/api/updates'){
        const cfg=getConfig();
        const status=await updatesApi.status();
        const {catalog,enabledByProvider}=buildEnabledModelsMap();
        const commands=Object.fromEntries(VERSIONED_PROVIDERS.map(p=>{
          const exe=p==='codex'?cfg.executables.codex:p==='claude'?cfg.executables.claude:cfg.executables.antigravity;
          const pInfo=status.providers[p];
          const ver=pInfo?.installedVersion??pInfo?.rollbackVersion??null;
          const target=pInfo?.latestVersion??null;
          return [p,{
            update:updateCommandFor(p,exe,target).display,
            rollback:pInfo?.rollbackCommand??rollbackCommandFor(p,exe,ver),
            supportsVersionPin:p!=='antigravity',
          }];
        }));
        sendJson(res,200,{
          ok:true,
          updates:status,
          catalog,
          enabledModelsByProvider:enabledByProvider,
          commands,
          activeUpdateProgress,
        });
        return;
      }

      if(method==='GET'&&pathname==='/api/validate-project'){
        const rawPath=url.searchParams.get('path')??'';
        const result=validateProjectFn(rawPath);
        sendJson(res,200,result);
        return;
      }

      if(method==='GET'&&pathname==='/api/quota'){
        const cfg=getConfig();
        const snapshots=await quotaCapture(cfg,projectRoot,AbortSignal.timeout(30_000));
        const journal=fs.existsSync(runsRoot)?openNativeConsumption(runsRoot):null;
        const report:StructuredQuotaReport=buildQuotaReport(snapshots,cfg,{now:now(),samples:journal?.samples()});
        sendJson(res,200,{ok:true,quota:report});
        return;
      }

      if(method==='GET'&&pathname==='/api/queue'){
        const items=queueApi.list();
        const breakdown=countQueueBreakdown(items);
        sendJson(res,200,{ok:true,items,queueCount:breakdown.pending,queuedCount:breakdown.queued,waitingQuotaCount:breakdown.waitingQuota});
        return;
      }

      if(method==='GET'&&pathname==='/api/overnight/status'){
        sendJson(res,200,{ok:true,schedule:schedulerApi.status()});
        return;
      }

      if(method==='GET'&&pathname==='/api/runs'){
        const limit=parseOptionalPositiveNumber(url.searchParams.get('limit')??undefined,'limit',1,500,true)??100;
        sendJson(res,200,{ok:true,runs:listAllRuns(runsRoot,limit)});
        return;
      }

      const runPreviewMatch=/^\/api\/runs\/([^/]+)\/apply-preview$/.exec(pathname);
      if(method==='GET'&&runPreviewMatch){
        const runId=decodeURIComponent(runPreviewMatch[1]);
        const preview=applyApi.inspect(runId);
        sendJson(res,200,{ok:true,preview});
        return;
      }

      const runDetailMatch=/^\/api\/runs\/([^/]+)$/.exec(pathname);
      if(method==='GET'&&runDetailMatch){
        const runId=decodeURIComponent(runDetailMatch[1]);
        const detail=readRunDetail(runsRoot,runId);
        sendJson(res,200,{ok:true,run:detail});
        return;
      }

      if(method==='GET'&&pathname==='/api/overnight/reports'){
        const reports=listOvernightReports(overnightRunsRoot).map(r=>({date:r.date}));
        sendJson(res,200,{ok:true,reports});
        return;
      }

      const ovReportMatch=/^\/api\/overnight\/reports\/([^/]+)$/.exec(pathname);
      if(method==='GET'&&ovReportMatch){
        const dateParam=decodeURIComponent(ovReportMatch[1]);
        if(dateParam!=='latest'&&!DATE_RE.test(dateParam)){
          throw new SafeError('USAGE',t("errors.USAGE.5"));
        }
        const found=readOvernightReport(dateParam,overnightRunsRoot);
        if(!found){
          sendJson(res,404,{ok:false,code:'REPORT_NOT_FOUND',message:t("dashboard.31")});
          return;
        }
        const runIds=extractApplyRunIds(found.content);
        const deliveries=runIds.map(runId=>{
          const summary=summarizeRunEntry(runsRoot,runId);
          return {
            runId,
            projectLabel:summary?.projectLabel??runId,
            goalPreview:summary?.goalPreview??'',
            hasPatch:summary?.hasPatch??false,
            applied:summary?.applied??false,
            appliedTimestamp:summary?.appliedTimestamp??null,
            outcome:summary?.outcome??'unknown',
          };
        });
        sendJson(res,200,{
          ok:true,
          report:{
            date:found.date,
            content:found.content,
            html:renderMarkdownHtml(found.content),
            deliveries,
          },
        });
        return;
      }

      // 9. Mutating POST endpoints
      if(method==='POST'&&pathname==='/api/run'){
        const body=await readJsonBody(req);
        const modeRaw=body.mode;
        if(modeRaw!=='scripted'&&modeRaw!=='baseline-only'&&modeRaw!=='live'){
          throw new SafeError('USAGE',t("errors.USAGE.6"));
        }
        if(modeRaw==='live'){
          requireConfirm(body,t("dashboard.32"));
        }
        const projectRaw=typeof body.project==='string'?body.project:'';
        const valid=validateProjectFn(projectRaw);
        if(!valid.ok)throw new SafeError('PROJECT_INVALID',valid.error);
        const goal=typeof body.goal==='string'?body.goal.trim():'';
        if(modeRaw!=='baseline-only'&&!goal){
          throw new SafeError('USAGE',t("errors.USAGE.7"));
        }
        const demoFixturePath=path.resolve(projectRoot,'test','fixtures','native-target').toLowerCase();
        if(modeRaw==='scripted'&&path.resolve(valid.path).toLowerCase()===demoFixturePath){
          const allowedGoals=[
            t('html.newTask.demoGoal',{},'en').trim(),
            t('html.newTask.demoGoal',{},'tr').trim(),
          ];
          if(!allowedGoals.includes(goal)){
            throw new SafeError('DEMO_GOAL_FIXED',t('dashboard.demoGoalFixed'));
          }
        }
        const ceo=parseRoleChoice(body.ceo,'ceo');
        const worker=parseRoleChoice(body.worker,'worker');
        const reviewer=parseRoleChoice(body.reviewer,'reviewer');
        const rawRoleModels=parseRoleModelsPayload(body);
        const cfg=getConfig();
        if(body.ue5HostBuild!==undefined&&typeof body.ue5HostBuild!=='boolean')
          throw new SafeError('USAGE',t("errors.USAGE.8"));
        const ue5HostBuild=body.ue5HostBuild??cfg.ue5?.hostBuild??false;
        if(ue5HostBuild)requireConfirm(body,t("dashboard.33"));
        const catalog=catalogApi.load();
        const roleModels=rawRoleModels
          ?validateForcedRoleSettings({ceo,worker,reviewer,roleModels:rawRoleModels},cfg,catalog)
          :undefined;
        const verify=typeof body.verify==='string'&&body.verify.trim()?body.verify.trim():undefined;
        const protect=parseProtectList(body.protect);
        const fixBaseline=body.fixBaseline===true;
        if(modeRaw==='baseline-only'&&fixBaseline){
          throw new SafeError('USAGE',t("errors.USAGE.9"));
        }
        try{saveRecentProject(valid.path,recentProjectsStore);}catch{/* ignore */}
        const runOptions:RunOptions={
          project:valid.path,
          goal:goal||'Verify the copied project baseline.',
          ...(verify?{verify}:{}),
          protect,
          live:modeRaw==='live',
          ue5HostBuild,
          ...(modeRaw==='baseline-only'?{baselineOnly:true}:{}),
          ...(fixBaseline?{fixBaseline:true}:{}),
          ceo,
          worker,
          reviewer,
          ...(roleModels&&Object.keys(roleModels).length?{roleModels}:{}),
        };
        const started=startSingleRun(modeRaw,runOptions);
        sendJson(res,202,{ok:true,activeRun:started});
        return;
      }

      if(method==='POST'&&pathname==='/api/run/cancel'){
        if(!activeRun||activeRun.status!=='running'||!activeAbort){
          sendJson(res,200,{ok:true,cancelled:false,message:t("dashboard.34")});
          return;
        }
        activeRun.currentPhase=t("dashboard.35");
        broadcast('progress',{at:new Date(now()).toISOString(),line:formatProgress(Math.max(0,now()-Date.parse(activeRun.startedAt)),t("dashboard.35")),meta:{phase:t("dashboard.35")},activeRun});
        activeAbort.abort();
        sendJson(res,200,{ok:true,cancelled:true});
        return;
      }

      if(method==='POST'&&['/api/queue/add','/api/queue/edit','/api/queue/preview'].includes(pathname)){
        const body=await readJsonBody(req);
        const valid=validateProjectFn(typeof body.project==='string'?body.project:'');
        if(!valid.ok)throw new SafeError('PROJECT_INVALID',valid.error);
        const goal=typeof body.goal==='string'?body.goal.trim():'';
        if(!goal)throw new SafeError('USAGE',t("errors.USAGE.10"));
        const ceo=parseRoleChoice(body.ceo,'ceo');
        const worker=parseRoleChoice(body.worker,'worker');
        const reviewer=parseRoleChoice(body.reviewer,'reviewer');
        const rawRoleModels=parseRoleModelsPayload(body),cfg=getConfig(),catalog=catalogApi.load();
        const roleModels=rawRoleModels?validateForcedRoleSettings({ceo,worker,reviewer,roleModels:rawRoleModels},
          cfg,catalog,{allowInactiveModels:true}):undefined;
        const verify=typeof body.verify==='string'&&body.verify.trim()?body.verify.trim():undefined;
        const priority=parseOptionalPositiveNumber(body.priority,'priority',-1000,1000,true)??0;
        const input:AddQueueItemInput={project:valid.path,goal,verify,protect:parseProtectList(body.protect),ceo,worker,reviewer,
          roleModels,fixBaseline:body.fixBaseline===true,priority,live:true};
        if(pathname==='/api/queue/preview'){
          const choices=effectiveRoleSelection(input);
          const roles=(['ceo','worker','reviewer'] as const).flatMap(role=>{
            const override=roleModels?.[role];
            const model=catalog.models.find(m=>m.model===override?.model&&(choices[role]==='auto'||choices[role]===m.provider));
            const provider=choices[role]==='auto'?model?.provider:choices[role];
            return provider?[{role,provider,override,model}]:[];
          });
          if(!roles.length){sendJson(res,200,{ok:true,notices:[]});return;}
          const [snapshots,versions]=await Promise.all([
            quotaCapture(cfg,projectRoot,AbortSignal.timeout(15_000)).catch(()=>[]),
            updatesApi.status().catch(()=>null),
          ]);
          const samples=fs.existsSync(runsRoot)?openNativeConsumption(runsRoot).samples():[];
          const reservesOverride={...cfg.quotaPolicy.reserves,...cfg.overnight.reserves};
          const notices=roles.map(({role,provider,override,model})=>{
            const prefix=`${role.toUpperCase()} · ${provider}`;
            if(model?.status==='gone'||model?.status==='disabled')
              return `${prefix}: ${model.model} ${statusLabelTr(model)}.`;
            const versioned=toVersionedProvider(provider),version=versions?.providers[versioned];
            const surface=versioned==='codex'?'native-exec':role==='reviewer'?'native-readonly':'native-worker-hosttool';
            const qualified=!!version&&!version.brokenInstall&&version.qualifiedSurfaces.includes(surface)&&
              (versioned!=='codex'||!version.unqualifiedInstalled&&!version.awaitingLiveSmoke);
            const result=selectProviderForRole(role,provider,snapshots,cfg,{now:now(),samples,reservesOverride,
              requestedModel:override?.model,requestedEffort:override?.effort==='auto'?undefined:override?.effort,
              qualified:{[provider]:qualified},qualificationReasons:{[provider]:version?.notice??t("dashboard.36")}});
            const evaluated=result.evaluations[0],blocked=evaluated?.blockingWindows[0];
            if(blocked){
              const usage=blocked.usedPercent===null?t("dashboard.37"):t("dashboard.38", { p0: formatPercent(blocked.usedPercent) });
              const until=evaluated.eligibleAfter?` · ${formatLocalDateTime(evaluated.eligibleAfter)} tarihine kadar bekleyebilir`:'';
              return `${prefix}: ${usage}, rezerv %${blocked.reservePercent} → tahmini ${formatPercent(blocked.allowancePoints)} puan gerekli${until}.`;
            }
            return result.ok?`${prefix}: uygun (rezerv %${evaluated.reservePercent}).`:`${prefix}: ${result.message}`;
          });
          sendJson(res,200,{ok:true,notices});
          return;
        }
        let item:QueueItem;
        if(pathname==='/api/queue/edit'){
          if(typeof body.id!=='string'||!body.id.trim())throw new SafeError('USAGE',t("errors.USAGE.11"));
          if(!queueApi.edit)throw new SafeError('QUEUE_ITEM_NOT_EDITABLE',t("errors.QUEUE_ITEM_NOT_EDITABLE"));
          item=queueApi.edit(body.id,input);
        }else{
          item=queueApi.add(input);
        }
        try{saveRecentProject(valid.path,recentProjectsStore);}catch{/* ignore */}
        const items=queueApi.list();
        const queueCount=countPendingQueueItems(items);
        broadcast('queue_updated',{items,queueCount});
        sendJson(res,pathname==='/api/queue/edit'?200:201,{ok:true,item,items,queueCount});
        return;
      }

      if(method==='POST'&&pathname==='/api/queue/reorder'){
        const body=await readJsonBody(req);
        if(!Array.isArray(body.ids))throw new SafeError('USAGE','ids dizisi zorunludur.');
        const items=queueApi.reorder(body.ids as string[]);
        const queueCount=countPendingQueueItems(items);
        broadcast('queue_updated',{items,queueCount});
        sendJson(res,200,{ok:true,items,queueCount});
        return;
      }

      if(method==='POST'&&pathname==='/api/queue/remove'){
        const body=await readJsonBody(req);
        const id=typeof body.id==='string'?body.id.trim():'';
        if(!id)throw new SafeError('USAGE',t("errors.USAGE.12"));
        const removed=queueApi.remove(id);
        const items=queueApi.list();
        const queueCount=countPendingQueueItems(items);
        broadcast('queue_updated',{items,queueCount});
        sendJson(res,200,{ok:true,removed,items,queueCount});
        return;
      }

      if(method==='POST'&&pathname==='/api/queue/clear'){
        const result=queueApi.clear();
        const items=queueApi.list();
        const queueCount=countPendingQueueItems(items);
        broadcast('queue_updated',{items,queueCount});
        sendJson(res,200,{ok:true,...result,items,queueCount});
        return;
      }

      if(method==='POST'&&pathname==='/api/overnight/start'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.39"));
        const until=typeof body.until==='string'&&body.until.trim()?validateHHMM(body.until,'--until'):undefined;
        const maxItems=parseOptionalPositiveNumber(body.maxItems,'maxItems',1,1000,true);
        const maxHours=parseOptionalPositiveNumber(body.maxHours,'maxHours',0.01,168,false);
        const allowReorder=body.allowReorder!==false;
        const started=startOvernightRun({
          ...(until?{until}:{}),
          ...(maxItems!==undefined?{maxItems}:{}),
          ...(maxHours!==undefined?{maxHours}:{}),
          allowReorder,
        });
        sendJson(res,202,{ok:true,activeRun:started});
        return;
      }

      if(method==='POST'&&pathname==='/api/overnight/install'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.40"));
        const atRaw=typeof body.at==='string'?body.at.trim():'';
        if(!atRaw)throw new SafeError('USAGE',t("errors.USAGE.13"));
        const at=validateHHMM(atRaw,'--at');
        const until=typeof body.until==='string'&&body.until.trim()?validateHHMM(body.until,'--until'):undefined;
        const maxItems=parseOptionalPositiveNumber(body.maxItems,'maxItems',1,1000,true);
        const maxHours=parseOptionalPositiveNumber(body.maxHours,'maxHours',0.01,168,false);
        const atLogon=body.atLogon===true;
        const result=schedulerApi.install({
          at,
          ...(until?{until}:{}),
          ...(maxItems!==undefined?{maxItems}:{}),
          ...(maxHours!==undefined?{maxHours}:{}),
          ...(atLogon?{atLogon:true}:{}),
        });
        const status=schedulerApi.status();
        broadcast('schedule_updated',{schedule:status});
        sendJson(res,200,{ok:true,result,schedule:status});
        return;
      }

      if(method==='POST'&&pathname==='/api/overnight/uninstall'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.41"));
        const result=schedulerApi.uninstall();
        const status=schedulerApi.status();
        broadcast('schedule_updated',{schedule:status});
        sendJson(res,200,{ok:result.ok,result,schedule:status});
        return;
      }

      const applyPostMatch=/^\/api\/runs\/([^/]+)\/apply$/.exec(pathname);
      if(method==='POST'&&applyPostMatch){
        const body=await readJsonBody(req);
        requireConfirm(body,t('dashboard.applyAction'));
        const runId=decodeURIComponent(applyPostMatch[1]);
        const result=await applyApi.run(runId);
        broadcast('run_applied',{runId:result.runId,applied:result.applied});
        sendJson(res,200,{ok:true,result});
        return;
      }

      if(method==='POST'&&pathname==='/api/updates/check'){
        if(activeRun?.status==='running')throw new SafeError('RUN_ACTIVE',t("errors.RUN_ACTIVE"));
        const resCheck=await updatesApi.check();
        const {enabledByProvider}=buildEnabledModelsMap();
        broadcast('updates_changed',{updates:resCheck.state,catalog:resCheck.catalog,enabledModelsByProvider:enabledByProvider});
        sendJson(res,200,{ok:true,result:resCheck,updates:resCheck.state,catalog:resCheck.catalog,enabledModelsByProvider:enabledByProvider});
        return;
      }

      const runUpdateFlow=async(
        action:'apply'|'verify'|'smoke'|'repair',
        provider:VersionedProvider,
        exec:(onStepEvent:(ev:UpdateStepEvent)=>void)=>Promise<CliUpdateResult>,
      )=>{
        if(updateInFlight){
          throw new SafeError('UPDATE_ALREADY_ACTIVE',t("errors.UPDATE_ALREADY_ACTIVE"));
        }
        updateInFlight=true;
        const progress=beginUpdateProgress(action,provider);
        try{
          const result=await exec(ev=>applyUpdateStepEvent(progress,ev));
          finalizeUpdateProgress(progress,result);
          const status=await updatesApi.status();
          const {catalog,enabledByProvider}=buildEnabledModelsMap();
          broadcast('updates_changed',{updates:status,catalog,enabledModelsByProvider:enabledByProvider});
          sendJson(res,200,{ok:result.ok,result,progress,updates:status,catalog,enabledModelsByProvider:enabledByProvider});
        }catch(err){
          progress.finishedAt=new Date(now()).toISOString();
          progress.durationMs=Math.max(0,now()-Date.parse(progress.startedAt));
          progress.status='failed';
          progress.message=err instanceof SafeError?err.message:t("dashboard.42");
          const code=err instanceof SafeError?err.code:'UPDATE_FAILED';
          progress.blockers.push(explainUpdateBlockerTr(code));
          broadcast('update_finished',{progress,result:null});
          throw err;
        }finally{
          updateInFlight=false;
        }
      };

      if(method==='POST'&&pathname==='/api/updates/apply'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.43"));
        const provider=parseVersionedProvider(body.provider);
        const acknowledgeNoRollbackPin=body.acknowledgeNoRollbackPin===true;
        if(provider==='antigravity'&&!acknowledgeNoRollbackPin){
          throw new SafeError('EXTRA_CONFIRM_REQUIRED',t("errors.EXTRA_CONFIRM_REQUIRED.2"));
        }
        const targetVersion=typeof body.targetVersion==='string'&&body.targetVersion.trim()?body.targetVersion.trim():undefined;
        await runUpdateFlow('apply',provider,onStepEvent=>updatesApi.apply(provider,true,{
          ...(targetVersion?{targetVersion}:{}),
          ...(acknowledgeNoRollbackPin?{acknowledgeNoRollbackPin:true}:{}),
          onStepEvent,
        }));
        return;
      }

      if(method==='POST'&&pathname==='/api/updates/verify'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.44"));
        const provider=parseVersionedProvider(body.provider);
        await runUpdateFlow('verify',provider,onStepEvent=>updatesApi.verify(provider,true,{onStepEvent}));
        return;
      }

      if(method==='POST'&&pathname==='/api/updates/smoke'){
        const body=await readJsonBody(req);
        requireConfirm(body,t("dashboard.45"));
        const provider=parseVersionedProvider(body.provider);
        await runUpdateFlow('smoke',provider,onStepEvent=>updatesApi.smoke(provider,true,{onStepEvent}));
        return;
      }

      if(method==='POST'&&pathname==='/api/updates/repair'){
        const body=await readJsonBody(req);
        requireConfirm(body,'Bozuk CLI kurulumunu onarma');
        const provider=parseVersionedProvider(body.provider);
        const repairFn=updatesApi.repair??((p:VersionedProvider,confirmed:boolean,opts?:{onStepEvent?:(ev:UpdateStepEvent)=>void})=>
          repairBrokenCli(projectRoot,getConfig(),p,{confirmed,now,...(opts?.onStepEvent?{onStepEvent:opts.onStepEvent}:{})}));
        await runUpdateFlow('repair',provider,onStepEvent=>repairFn(provider,true,{onStepEvent}));
        return;
      }

      if(method==='POST'&&pathname==='/api/models/toggle'){
        const body=await readJsonBody(req);
        const provider=typeof body.provider==='string'?body.provider.trim():'';
        const model=typeof body.model==='string'?body.model.trim():'';
        const status=body.status==='enabled'||body.status==='disabled'?body.status:null;
        if(!provider||!model||!status){
          throw new SafeError('USAGE',t("errors.USAGE.14"));
        }
        const record=catalogApi.toggle(provider,model,status);
        const {catalog,enabledByProvider}=buildEnabledModelsMap();
        broadcast('updates_changed',{catalog,enabledModelsByProvider:enabledByProvider});
        sendJson(res,200,{ok:true,record,catalog,enabledModelsByProvider:enabledByProvider});
        return;
      }

      if(method==='POST'&&pathname==='/api/models/add'){
        const body=await readJsonBody(req);
        const provider=typeof body.provider==='string'?body.provider.trim():'';
        const model=typeof body.model==='string'?body.model.trim():'';
        if(!provider||!model){
          throw new SafeError('USAGE',t("errors.USAGE.15"));
        }
        let efforts:string[]|undefined;
        if(Array.isArray(body.efforts)){
          efforts=body.efforts.map(v=>String(v).trim()).filter(Boolean);
        }else if(typeof body.efforts==='string'&&body.efforts.trim()){
          efforts=body.efforts.split(',').map(s=>s.trim()).filter(Boolean);
        }
        const record=catalogApi.add({provider,model,...(efforts?.length?{efforts}:{})});
        const {catalog,enabledByProvider}=buildEnabledModelsMap();
        broadcast('updates_changed',{catalog,enabledModelsByProvider:enabledByProvider});
        sendJson(res,201,{ok:true,record,catalog,enabledModelsByProvider:enabledByProvider});
        return;
      }

      if(method==='GET'&&pathname==='/api/i18n'){
        let setting:LanguageSetting='auto';
        try{
          const cfgFile=configFilePath(projectRoot);
          if(fs.existsSync(cfgFile)){
            const raw=JSON.parse(fs.readFileSync(cfgFile,'utf8')) as {language?:unknown};
            if(isLanguageSetting(raw?.language))setting=raw.language;
          }
        }catch{/* fallback to auto */}
        const locale=getActiveLocale();
        sendJson(res,200,{
          ok:true,
          locale,
          setting,
          supported:['auto','en','tr'],
          productName:PRODUCT_NAME,
          catalog:loadCatalog(locale),
        });
        return;
      }

      if(method==='POST'&&pathname==='/api/settings/language'){
        const body=await readJsonBody(req);
        if(!isLanguageSetting(body.language)){
          sendJson(res,400,{ok:false,code:'CONFIG_INVALID',message:t('config.invalidLanguage')});
          return;
        }
        saveConfigLanguage(projectRoot,body.language);
        const locale=initI18n({cliLang:null,configLanguage:body.language});
        const catalog=loadCatalog(locale);
        broadcast('language_changed',{locale,setting:body.language});
        sendJson(res,200,{ok:true,locale,setting:body.language,catalog});
        return;
      }

      if(method==='GET'&&pathname==='/api/settings/autostart'){
        sendJson(res,200,{ok:true,...getWindowsAutostartStatus()});
        return;
      }

      if(method==='POST'&&pathname==='/api/settings/autostart'){
        const body=await readJsonBody(req);
        if(body.confirm!==true){
          sendJson(res,400,{ok:false,code:'CONFIRM_REQUIRED',message:t("dashboard.46")});
          return;
        }
        const enabled=body.enabled===true;
        const result=setWindowsAutostart(enabled,projectRoot);
        sendJson(res,200,{ok:true,...result});
        return;
      }

      if(method==='POST'&&pathname==='/api/shutdown'){
        const body=await readJsonBody(req);
        if(body.confirm!==true){
          sendJson(res,400,{ok:false,code:'CONFIRM_REQUIRED',message:t("dashboard.47")});
          return;
        }
        sendJson(res,200,{ok:true,message:t("dashboard.48")});
        setTimeout(()=>{
          if(typeof (deps as {onShutdown?:()=>void}).onShutdown==='function'){
            (deps as {onShutdown?:()=>void}).onShutdown!();
          }else{
            void close();
          }
        },50);
        return;
      }

      sendJson(res,404,{ok:false,code:'NOT_FOUND',message:t("dashboard.49")+pathname});
    }catch(err){
      if(err instanceof SafeError){
        const status=
          err.code==='NOT_FOUND'||err.code==='RUN_NOT_FOUND'||err.code==='QUEUE_ITEM_NOT_FOUND'||err.code==='REPORT_NOT_FOUND'?404:
          err.code==='RUN_ALREADY_ACTIVE'||err.code==='UPDATE_ALREADY_ACTIVE'||err.code==='APPLY_DRIFT'||err.code==='APPLY_ALREADY_DONE'||err.code==='QUEUE_ITEM_RUNNING'?409:
          err.code==='BODY_TOO_LARGE'?413:400;
        sendJson(res,status,{ok:false,code:err.code,message:err.message});
        return;
      }
      sendJson(res,500,{ok:false,code:'INTERNAL_ERROR',message:t("dashboard.50")});
    }
  });

  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(deps.port??0,'127.0.0.1',()=>{
      server.off('error',reject);
      resolve();
    });
  });

  const addr=server.address();
  if(!addr||typeof addr==='string'){
    throw new SafeError('DASHBOARD_BIND_FAILED',t("errors.DASHBOARD_BIND_FAILED"));
  }
  boundPort=addr.port;
  const origin=`http://127.0.0.1:${boundPort}`;
  const url=`${origin}/?token=${token}`;

  const close=async()=>{
    clearInterval(keepAliveTimer);
    if(activeAbort){
      try{activeAbort.abort();}catch{/* ignore */}
      activeAbort=null;
    }
    for(const client of [...sseClients]){
      try{client.end();}catch{/* ignore */}
    }
    sseClients.clear();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  };

  return {
    server,
    host:'127.0.0.1',
    port:boundPort,
    token,
    url,
    origin,
    getActiveRun:()=>activeRun,
    close,
  };
}
