// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {randomBytes,randomInt} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,loadConfig} from '../config.ts';
import type {Config} from '../config.ts';
import {NATIVE_QUOTA_PROVIDERS,captureQuota} from '../quota.ts';
import {SafeError} from '../security.ts';
import type {QuotaSnapshot} from '../types.ts';
import {acquireKeepAwake} from './keep-awake.ts';
import type {KeepAwakeHandle} from './keep-awake.ts';
import {
  OVERNIGHT_STATE_DIR,
  inspectGrantLedger,
  loadOvernightQueue,
  saveOvernightQueue,
  sortQueueItems,
  updateQueueItem,
} from './overnight-queue.ts';
import type {
  GrantLedgerInspection,
  QueueItem,
  QueueItemQuotaSummary,
  QueueItemSessionSummary,
} from './overnight-queue.ts';
import {validateHHMM} from './overnight-scheduler.ts';
import {
  activeSimulatedQuota,
  formatLocalDateTime,
  formatPercent,
  formatSimulatedQuotaBanner,
  selectProviderForRole,
} from './quota-policy.ts';
import type {QuotaSimulation} from './quota-policy.ts';
import {effectiveRoleSelection} from './run-project.ts';
import type {RunOptions} from './run-project.ts';
import {formatOvernightUpdateNoticesMd} from './updates.ts';
import type {RunUpdateCheckResult,UpdateCheckState} from './updates.ts';
import {formatModelEffortDisplay} from './model-catalog.ts';
import type {ModelCatalogFile} from './model-catalog.ts';

export const OVERNIGHT_RUNS_DIR=path.join(PROJECT,'runs','overnight');
export const MAX_WAIT_RECHECK_MS=15*60_000;
export const CIRCUIT_BREAKER_LIMIT=3;

export interface OvernightOptions {
  until?:string;
  maxItems?:number;
  maxHours?:number;
  allowReorder?:boolean;
  simulateQuota?:QuotaSimulation;
  simulateAfterMs?:number;
  simulateForMs?:number;
}

export interface OvernightRunContext {
  resumeRunDir:string|null;
  resumeReference?:string;
  reservesOverride:Record<string,number>;
  simulateQuota:QuotaSimulation|null;
  simulateFrom:string|null;
  simulateUntil:string|null;
}

export interface OvernightRunResult {
  outcome:'completed'|'completed_without_ceo_review'|'completed_by_finisher'|'escalated'|'waiting_quota'|'failed';
  code:string|null;
  runDir:string;
  runId:string;
  grantId:string|null;
  reportPath:string|null;
  diffPath:string|null;
  resumeAfter:string|null;
  durationMs:number;
  sessions:QueueItemSessionSummary[];
  quotas:QueueItemQuotaSummary|null;
  simulated?:boolean;
  waitReason?:string|null;
  failureReason?:string;
  modelFallbacks?:string[];
  skippedCompletedSessions?:number;
}

export type OvernightStopReason=
  |'QUEUE_EMPTY'
  |'MAX_ITEMS_REACHED'
  |'DEADLINE_REACHED'
  |'CIRCUIT_BREAKER'
  |'ABORTED';

export interface OvernightDependencies {
  projectRoot?:string;
  stateDir?:string;
  overnightRunsRoot?:string;
  config?:Config;
  now?:()=>number;
  sleep?:(ms:number,signal?:AbortSignal)=>Promise<void>;
  jitterMs?:(isSimulatedExpiry:boolean)=>number;
  readQuota?:(cwd:string,signal:AbortSignal)=>Promise<QuotaSnapshot[]>;
  runItem:(options:RunOptions,signal:AbortSignal,context:OvernightRunContext)=>Promise<OvernightRunResult>;
  inspectLedger?:(runDir:string)=>GrantLedgerInspection;
  keepAwake?:()=>Promise<KeepAwakeHandle>;
  /** Optional update and installed-patch qualification check at overnight start. */
  checkUpdates?:()=>Promise<RunUpdateCheckResult|null>;
  onLog?:(line:string)=>void;
}

export interface OvernightSessionResult {
  date:string;
  stopReason:OvernightStopReason;
  startedAt:string;
  finishedAt:string;
  durationMs:number;
  processedItems:number;
  completedItems:number;
  escalatedItems:number;
  failedItems:number;
  waitingItems:number;
  remainingQueuedItems:number;
  interruptedItems:number;
  consecutiveFailures:number;
  keepAwakeActive:boolean;
  reserves:Record<string,number>;
  simulated:boolean;
  simulateFrom:string|null;
  simulateUntil:string|null;
  summaryPath:string;
  logPath:string;
  itemIds:string[];
}

export function formatLocalDate(ms:number):string {
  const d=new Date(ms);
  const pad=(n:number)=>String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
}

export function formatLocalTimestamp(ms:number):string {
  const d=new Date(ms);
  const pad=(n:number)=>String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDurationTr(ms:number):string {
  const totalSec=Math.max(0,Math.round(ms/1000));
  const hours=Math.floor(totalSec/3600);
  const mins=Math.floor((totalSec%3600)/60);
  const secs=totalSec%60;
  if(hours>0)return t('overnight.durHMS', { hours, mins, secs });
  if(mins>0)return t('overnight.durMS', { mins, secs });
  return t('overnight.durS', { secs });
}

/**
 * Computes the next local wall-clock timestamp matching `HH:MM`.
 * If `HH:MM` is already at or before `nowMs` today, rolls forward to tomorrow.
 */
export function computeUntilDeadline(untilHHMM:string,nowMs:number):number {
  const validated=validateHHMM(untilHHMM,'--until');
  const [h,m]=validated.split(':').map(Number);
  const target=new Date(nowMs);
  target.setHours(h,m,0,0);
  if(target.getTime()<=nowMs){
    target.setDate(target.getDate()+1);
  }
  return target.getTime();
}

export function defaultSleep(ms:number,signal?:AbortSignal):Promise<void> {
  if(ms<=0||signal?.aborted)return Promise.resolve();
  return new Promise<void>(resolve=>{
    const onAbort=()=>{clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{
      signal?.removeEventListener('abort',onAbort);
      resolve();
    },ms);
    signal?.addEventListener('abort',onAbort,{once:true});
  });
}

function defaultJitterMs(isSimulatedExpiry:boolean):number {
  if(isSimulatedExpiry)return 1000;
  // +1 to +3 minutes jitter on real quota resets
  return randomInt(60_000,180_001);
}

function effectiveOvernightConfig(base:Config):{config:Config;reserves:Record<string,number>} {
  const cloned=structuredClone(base);
  const reserves={...cloned.quotaPolicy.reserves,...cloned.overnight.reserves};
  cloned.quotaPolicy.reserves=reserves;
  return {config:cloned,reserves};
}

function evaluateItemEligibility(
  item:QueueItem,
  realSnapshots:QuotaSnapshot[],
  config:Config,
  now:number,
  activeSim:QuotaSimulation|null,
  simulateFrom:string|null,
  simulateUntil:string|null,
):{eligible:boolean;resumeAfter:string|null;reason:string|null} {
  const choices=effectiveRoleSelection(item.options);
  const ceo=selectProviderForRole('ceo',choices.ceo,realSnapshots,config,{
    now,stage:'overnight-check-ceo',simulatedQuota:activeSim,simulateFrom,simulateUntil,
  });
  if(!ceo.ok)return {eligible:false,resumeAfter:ceo.resumeAfter,reason:ceo.message};
  const worker=selectProviderForRole('worker',choices.worker,realSnapshots,config,{
    now,stage:'overnight-check-worker',simulatedQuota:activeSim,simulateFrom,simulateUntil,
  });
  if(!worker.ok)return {eligible:false,resumeAfter:worker.resumeAfter,reason:worker.message};
  const reviewer=selectProviderForRole('reviewer',choices.reviewer,realSnapshots,config,{
    now,stage:'overnight-check-reviewer',workerProvider:worker.provider,simulatedQuota:activeSim,simulateFrom,simulateUntil,
  });
  if(!reviewer.ok)return {eligible:false,resumeAfter:reviewer.resumeAfter,reason:reviewer.message};
  return {eligible:true,resumeAfter:null,reason:null};
}

function quotaSnapshotText(q:QuotaSnapshot|null):string {
  if(!q||q.status!=='ok'||!q.windows.length)return t("overnight.1");
  return q.windows
    .filter(w=>!w.informational)
    .map(w=>`${w.id==='primary'?'5s':w.id==='secondary'?'hft':w.id} %${formatPercent(w.usedPercent)}`)
    .join(', ')||t("overnight.1");
}

function formatProviderQuotaPair(
  label:string,
  pair:{before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number}|undefined,
):string {
  if(!pair||(!pair.before&&!pair.after))return t("overnight.2", { p0: label });
  const simNote=pair.simulatedUsedPercent!==undefined?t("overnight.3", { p0: formatPercent(pair.simulatedUsedPercent) }):'';
  return `${label}: ${quotaSnapshotText(pair.before)} → ${quotaSnapshotText(pair.after)}${simNote}`;
}

export interface OvernightSummaryInput {
  date:string;
  startedAt:string;
  finishedAt:string|null;
  stopReason:OvernightStopReason|'IN_PROGRESS';
  reserves:Record<string,number>;
  keepAwakeActive:boolean;
  simulatedQuota:QuotaSimulation|null;
  simulateFrom:string|null;
  simulateUntil:string|null;
  items:QueueItem[];
  sessionItemIds:Set<string>;
  updateState?:UpdateCheckState|null;
  catalog?:ModelCatalogFile|null;
}

const stopReasonTr=(reason:OvernightStopReason|'IN_PROGRESS'):string=>{
  switch(reason){
    case 'QUEUE_EMPTY':return t("overnight.4");
    case 'MAX_ITEMS_REACHED':return t("overnight.5");
    case 'DEADLINE_REACHED':return t("overnight.6");
    case 'CIRCUIT_BREAKER':return t("overnight.7", { p0: CIRCUIT_BREAKER_LIMIT });
    case 'ABORTED':return t("overnight.8");
    default:return t("overnight.inProgress");
  }
};

export function formatOvernightSummary(input:OvernightSummaryInput):string {
  const startMs=Date.parse(input.startedAt);
  const endMs=input.finishedAt?Date.parse(input.finishedAt):Date.now();
  const totalDurationMs=Math.max(0,endMs-startMs);
  const reservesText=Object.entries(input.reserves).map(([p,pct])=>`${p} %${pct}`).join(', ');
  const relevantItems=sortQueueItems(input.items.filter(i=>input.sessionItemIds.has(i.id)));

  const lines:string[]=[
    t("overnight.9", { p0: input.date }),
    '',
    t("overnight.10", { p0: formatLocalDateTime(input.startedAt) }),
    t("overnight.11", { p0: input.finishedAt?formatLocalDateTime(input.finishedAt):t("overnight.inProgressLower") }),
    t("overnight.12", { p0: formatDurationTr(totalDurationMs) }),
    t("overnight.statusLine", { reason: stopReasonTr(input.stopReason) }),
    t("overnight.13", { p0: reservesText }),
    t("overnight.14", { p0: input.keepAwakeActive?t("overnight.keepAwakeYes"):t("overnight.15") }),
  ];

  if(input.simulatedQuota&&Object.keys(input.simulatedQuota).length){
    const simParts=Object.entries(input.simulatedQuota).map(([p,pct])=>`${p}=%${pct}`).join(', ');
    const fromPart=input.simulateFrom?t("overnight.16", { p0: formatLocalDateTime(input.simulateFrom) }):'';
    const untilPart=input.simulateUntil?t("overnight.17", { p0: formatLocalDateTime(input.simulateUntil) }):'';
    lines.push(t("overnight.18", { p0: simParts, p1: fromPart, p2: untilPart }));
  }

  const updateNoticeLines=formatOvernightUpdateNoticesMd(input.updateState??null,input.catalog??null);
  if(updateNoticeLines.length){
    lines.push('',...updateNoticeLines);
  }
  lines.push('', t("overnight.19"), '');

  if(!relevantItems.length){
    lines.push(t("overnight.20"), '');
  }else{
    for(const item of relevantItems){
      const projName=path.basename(item.options.project)||item.options.project;
      const simTag=item.simulated?t("overnight.21"):'';
      lines.push(`### ${item.id} — ${projName} (${item.status}${simTag})`);
      lines.push(t("overnight.goalLine", { goal: item.options.goal.replace(/\s+/g,' ').trim() }));
      lines.push(t("overnight.projectLine", { project: item.options.project }));
      const outcomeText=
        item.lastOutcome==='completed_without_ceo_review'
          ?t("overnight.22")
          :item.lastOutcome==='completed_by_finisher'
            ?t("overnight.23")
            :item.status;
      lines.push(t("overnight.24", { p0: outcomeText, p1: item.lastCode?` (${item.lastCode})`:'' }));
      if(item.failureReason)lines.push(`- ${item.failureReason}`);
      for(const fallback of item.modelFallbacks??[])lines.push(`- ${fallback}`);
      lines.push(t("overnight.25", { p0: formatDurationTr(item.durationMs) }));
      if(item.sessions.length){
        const sessText=item.sessions.map(s=>`${s.role}: ${formatModelEffortDisplay(s.provider,s.model,s.effort)}`).join(' → ');
        lines.push(t("overnight.26", { p0: sessText }));
      }else{
        lines.push(t("overnight.27"));
      }
      if(item.quotas){
        const pairs=[
          formatProviderQuotaPair('Codex',item.quotas.codex),
          formatProviderQuotaPair('Claude',item.quotas.claude),
          ...(item.quotas['antigravity-claude']&&(item.quotas['antigravity-claude'].before||item.quotas['antigravity-claude'].after)?[formatProviderQuotaPair('Antigravity Claude/GPT',item.quotas['antigravity-claude'])]:[]),
          ...(item.quotas['antigravity-gemini']&&(item.quotas['antigravity-gemini'].before||item.quotas['antigravity-gemini'].after)?[formatProviderQuotaPair('Antigravity Gemini',item.quotas['antigravity-gemini'])]:[]),
        ];
        lines.push(t("overnight.28", { p0: pairs.join(' · ') }));
      }else{
        lines.push(t("overnight.29"));
      }
      if(item.waits.length){
        const waitTexts=item.waits.map(w=>{
          const fromStr=formatLocalDateTime(w.from);
          const toStr=w.to?formatLocalDateTime(w.to):t("overnight.waiting");
          const dur=w.to?` (${formatDurationTr(Math.max(0,Date.parse(w.to)-Date.parse(w.from)))})`:'';
          const tag=w.simulated?t("overnight.21"):'';
          return `${fromStr} → ${toStr}${dur}${tag}`;
        });
        lines.push(t("overnight.quotaWaitsLine", { waits: waitTexts.join('; ') }));
      }else{
        lines.push(t("overnight.quotaWaitsNone"));
      }
      if((item.skippedCompletedSessions??0)>0){
        lines.push(t("overnight.30", { p0: item.skippedCompletedSessions }));
      }
      if(item.restarts.length){
        const rText=item.restarts.map(r=>`${formatLocalDateTime(r.at)}: ${r.reason}`).join('; ');
        lines.push(t("overnight.31", { p0: rText }));
      }
      if(item.diffPath){
        lines.push(t("overnight.32", { p0: item.diffPath }));
      }else{
        lines.push(t("overnight.33"));
      }
      if(item.status==='completed'&&item.runId&&item.diffPath){
        lines.push(t("overnight.applyCmdLine", { runId: item.runId }));
      }else{
        lines.push(t("overnight.applyCmdNone"));
      }
      lines.push('');
    }
  }

  // Totals
  const counts={
    completed:relevantItems.filter(i=>i.status==='completed').length,
    escalated:relevantItems.filter(i=>i.status==='escalated').length,
    failed:relevantItems.filter(i=>i.status==='failed').length,
    waiting_quota:relevantItems.filter(i=>i.status==='waiting_quota').length,
    interrupted:relevantItems.filter(i=>i.status==='interrupted').length,
  };
  const totalWorkMs=relevantItems.reduce((sum,i)=>sum+i.durationMs,0);
  let totalWaitMs=0,totalWaitCount=0;
  const sessionsByProvider:Record<string,number>={};
  for(const item of relevantItems){
    for(const w of item.waits){
      totalWaitCount++;
      if(w.to)totalWaitMs+=Math.max(0,Date.parse(w.to)-Date.parse(w.from));
    }
    for(const s of item.sessions){
      sessionsByProvider[s.provider]=(sessionsByProvider[s.provider]??0)+1;
    }
  }
  const sessionTotals=Object.entries(sessionsByProvider).map(([p,n])=>`${p}: ${n}`).join(', ')||'0';
  const applyCommands=relevantItems
    .filter(i=>i.status==='completed'&&i.runId&&i.diffPath)
    .map(i=>`npm start -- apply ${i.runId}`);

  const totalSkippedSessions=relevantItems.reduce((sum,i)=>sum+(i.skippedCompletedSessions??0),0);
  const remainingQueuedCount=input.items.filter(i=>i.status==='queued').length;

  lines.push(t("overnight.totalsHeading"), '');
  lines.push(t("overnight.34", { p0: relevantItems.length, p1: counts.completed, p2: counts.escalated, p3: counts.failed, p4: counts.waiting_quota, p5: counts.interrupted }));
  lines.push(t("overnight.35", { p0: remainingQueuedCount }));
  lines.push(t("overnight.36", { p0: formatDurationTr(totalWorkMs) }));
  lines.push(t("overnight.totalQuotaWaits", { count: totalWaitCount, duration: formatDurationTr(totalWaitMs) }));
  lines.push(t("overnight.totalSessions", { sessions: sessionTotals }));
  if(totalSkippedSessions>0){
    lines.push(t("overnight.37", { p0: totalSkippedSessions }));
  }
  if(applyCommands.length){
    lines.push(t("overnight.38"));
    for(const cmd of applyCommands){
      lines.push(`  - \`${cmd}\``);
    }
  }else{
    lines.push(t("overnight.applicableDeliveriesNone"));
  }
  lines.push('');

  return lines.join('\n');
}

export function listOvernightReports(overnightRunsRoot:string=OVERNIGHT_RUNS_DIR):{date:string;filePath:string}[] {
  if(!fs.existsSync(overnightRunsRoot))return [];
  const entries=fs.readdirSync(overnightRunsRoot,{withFileTypes:true})
    .filter(e=>e.isDirectory()&&/^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map(e=>({date:e.name,filePath:path.join(overnightRunsRoot,e.name,'summary.md')}))
    .filter(e=>fs.existsSync(e.filePath))
    .sort((a,b)=>b.date.localeCompare(a.date));
  return entries;
}

export function readOvernightReport(
  target:string='latest',
  overnightRunsRoot:string=OVERNIGHT_RUNS_DIR,
):{date:string;filePath:string;content:string}|null {
  const reports=listOvernightReports(overnightRunsRoot);
  if(!reports.length)return null;
  if(!target||target==='latest'){
    const latest=reports[0];
    return {...latest,content:fs.readFileSync(latest.filePath,'utf8')};
  }
  const match=reports.find(r=>r.date===target);
  if(!match)return null;
  return {...match,content:fs.readFileSync(match.filePath,'utf8')};
}

/**
 * Runs the unattended overnight queue loop sequentially (one item at a time),
 * supporting quota wait + same-grant resume, crash recovery, keep-awake, overnight reserves,
 * reordering while waiting, circuit breaker, --until / --max-hours / --max-items, and morning summary.
 */
export async function runOvernight(
  options:OvernightOptions,
  signal:AbortSignal,
  deps:OvernightDependencies,
):Promise<OvernightSessionResult> {
  const now=deps.now??(()=>Date.now());
  const sleep=deps.sleep??defaultSleep;
  const jitterMs=deps.jitterMs??defaultJitterMs;
  const projectRoot=deps.projectRoot??PROJECT;
  const stateDir=deps.stateDir??OVERNIGHT_STATE_DIR;
  const overnightRunsRoot=deps.overnightRunsRoot??OVERNIGHT_RUNS_DIR;
  const inspectLedger=deps.inspectLedger??inspectGrantLedger;
  const baseConfig=deps.config??loadConfig(projectRoot);
  const {config:overnightConfig,reserves}=effectiveOvernightConfig(baseConfig);
  const readQuota=deps.readQuota??((cwd,sg)=>captureQuota(overnightConfig,cwd,sg,['kimi'],{providers:NATIVE_QUOTA_PROVIDERS}));
  const allowReorder=options.allowReorder??true;

  const startedMs=now();
  const startedAt=new Date(startedMs).toISOString();
  const date=formatLocalDate(startedMs);
  const sessionDir=path.join(overnightRunsRoot,date);
  fs.mkdirSync(sessionDir,{recursive:true});
  const logPath=path.join(sessionDir,'overnight.log');
  const summaryPath=path.join(sessionDir,'summary.md');

  const log=(message:string)=>{
    const line=`[${formatLocalTimestamp(now())}] ${message}`;
    (deps.onLog??console.log)(line);
    try{
      fs.appendFileSync(logPath,line+'\n','utf8');
    }catch{/* ignore disk log errors */}
  };

  let deadlineMs:number|null=null;
  if(options.until){
    deadlineMs=computeUntilDeadline(options.until,startedMs);
  }
  if(options.maxHours!==undefined){
    const maxHoursDeadline=startedMs+Math.round(options.maxHours*3_600_000);
    deadlineMs=deadlineMs===null?maxHoursDeadline:Math.min(deadlineMs,maxHoursDeadline);
  }

  const simulateQuota=options.simulateQuota&&Object.keys(options.simulateQuota).length?options.simulateQuota:null;
  const simulateFrom=simulateQuota&&options.simulateAfterMs
    ?new Date(startedMs+options.simulateAfterMs).toISOString()
    :null;
  const simBaseMs=simulateFrom?Date.parse(simulateFrom):startedMs;
  const simulateUntil=simulateQuota&&options.simulateForMs
    ?new Date(simBaseMs+options.simulateForMs).toISOString()
    :null;
  let simulationExpiredLogged=false;

  const awake=await (deps.keepAwake?deps.keepAwake():acquireKeepAwake());
  const sessionItemIds=new Set<string>();
  let processedItems=0;
  let consecutiveFailures=0;
  let stopReason:OvernightStopReason='QUEUE_EMPTY';
  let updateState:UpdateCheckState|null=null;
  let updateCatalog:ModelCatalogFile|null=null;

  const writeSummary=(finalStop:OvernightStopReason|'IN_PROGRESS',finishedAt:string|null)=>{
    const queue=loadOvernightQueue(stateDir);
    const md=formatOvernightSummary({
      date,startedAt,finishedAt,stopReason:finalStop,reserves,keepAwakeActive:awake.active,
      simulatedQuota:simulateQuota,simulateFrom,simulateUntil,items:queue.items,sessionItemIds,
      updateState,catalog:updateCatalog,
    });
    fs.writeFileSync(summaryPath,md,'utf8');
  };

  try{
    log(t("overnight.39", { p0: date, p1: Object.entries(reserves).map(([p,v])=>`${p}=%${v}`).join(', '), p2: awake.active?'etkin':t("ui.133") }));
    if(deps.checkUpdates){
      try{
        const upd=await deps.checkUpdates();
        if(upd){
          updateState=upd.state;
          updateCatalog=upd.catalog;
          for(const notice of upd.notices){
            log(t("overnight.40", { p0: notice }));
          }
          if(upd.autoEnabledModels.length){
            log(t("overnight.41", { p0: upd.autoEnabledModels.join(', ') }));
          }
        }
      }catch{
        log(t("overnight.42"));
      }
    }
    if(deadlineMs!==null){
      log(t("overnight.43", { p0: formatLocalDateTime(new Date(deadlineMs).toISOString()) }));
    }
    if(options.maxItems!==undefined){
      log(t("overnight.44", { p0: options.maxItems }));
    }
    if(simulateQuota){
      log(formatSimulatedQuotaBanner(simulateQuota,undefined,simulateUntil,simulateFrom));
    }

    // ---- 4. Crash recovery on start
    {
      const queue=loadOvernightQueue(stateDir);
      let changed=false;
      for(const item of queue.items){
        if(item.status!=='running')continue;
        changed=true;
        sessionItemIds.add(item.id);
        const inspection=item.runDir?inspectLedger(item.runDir):{resumable:false,reason:t("overnight.45"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
        if(inspection.resumable){
          item.status='queued';
          item.grantId=inspection.grantId??item.grantId;
          item.updatedAt=new Date(now()).toISOString();
          log(t("overnight.46", { p0: item.id, p1: inspection.grantId ?? 'mevcut' }));
        }else{
          item.status='interrupted';
          item.lastCode='CRASH_INTERRUPTED';
          item.updatedAt=new Date(now()).toISOString();
          if(item.crashRequeues<1){
            item.crashRequeues++;
            item.restarts.push({
              at:new Date(now()).toISOString(),
              reason:t("overnight.47", { p0: inspection.reason??t("overnight.48") }),
              previousRunId:item.runId,
            });
            item.runDir=null;
            item.runId=null;
            item.grantId=null;
            item.resumeAfter=null;
            item.status='queued';
            log(t("overnight.49", { p0: item.id, p1: inspection.reason??'bilinmiyor' }));
          }else{
            log(t("overnight.50", { p0: item.id }));
          }
        }
      }
      if(changed){
        queue.updatedAt=new Date(now()).toISOString();
        saveOvernightQueue(queue,stateDir);
      }
    }

    writeSummary('IN_PROGRESS',null);

    // ---- Main sequential loop
    while(true){
      if(signal.aborted){stopReason='ABORTED';break;}
      if(deadlineMs!==null&&now()>=deadlineMs){stopReason='DEADLINE_REACHED';break;}
      if(options.maxItems!==undefined&&processedItems>=options.maxItems){stopReason='MAX_ITEMS_REACHED';break;}
      if(consecutiveFailures>=CIRCUIT_BREAKER_LIMIT){stopReason='CIRCUIT_BREAKER';break;}

      const currentNow=now();
      const activeSim=activeSimulatedQuota(simulateQuota,simulateUntil,currentNow,simulateFrom);
      const simExpired=!!simulateQuota&&!!simulateUntil&&currentNow>=Date.parse(simulateUntil);
      if(simExpired&&!simulationExpiredLogged){
        simulationExpiredLogged=true;
        log(t("overnight.51"));
      }

      const queue=loadOvernightQueue(stateDir);
      const sorted=sortQueueItems(queue.items);
      const queued=sorted.filter(i=>i.status==='queued');
      const waiting=sorted.filter(i=>i.status==='waiting_quota');

      if(!queued.length&&!waiting.length){
        stopReason='QUEUE_EMPTY';
        break;
      }

      // If any item is waiting_quota, inspect live quota to notice manual resets / changed estimates / reorder opportunities.
      let freshSnapshots:QuotaSnapshot[]|null=null;
      let snapshotsReadable=false;
      if(waiting.length>0){
        try{
          freshSnapshots=await readQuota(projectRoot,signal);
          snapshotsReadable=freshSnapshots.some(q=>q.status==='ok');
        }catch{
          freshSnapshots=null;
          snapshotsReadable=false;
        }
      }

      const readyWaiting:QueueItem[]=[];
      for(const w of waiting){
        if(snapshotsReadable&&freshSnapshots){
          const check=evaluateItemEligibility(w,freshSnapshots,overnightConfig,currentNow,activeSim,simulateFrom,simulateUntil);
          if(check.eligible){
            readyWaiting.push(w);
          }else if(check.resumeAfter&&check.resumeAfter!==w.resumeAfter){
            updateQueueItem(w.id,it=>{it.resumeAfter=check.resumeAfter;},{stateDir,now});
            w.resumeAfter=check.resumeAfter;
          }
        }else{
          const due=!w.resumeAfter||Date.parse(w.resumeAfter)<=currentNow;
          if(due)readyWaiting.push(w);
        }
      }

      // Choose next item to execute:
      // 1. Ready waiting_quota items or queued items sorted by priority.
      //    If waiting items are still blocked and allowReorder is true, check queued items whose providers are eligible now.
      let chosen:QueueItem|null=null;
      if(waiting.length>0&&readyWaiting.length===0){
        if(allowReorder&&queued.length>0){
          if(snapshotsReadable&&freshSnapshots){
            chosen=queued.find(q=>evaluateItemEligibility(q,freshSnapshots!,overnightConfig,currentNow,activeSim,simulateFrom,simulateUntil).eligible)??null;
          }else{
            // Without readable snapshots, try the next queued item only if its provider choices differ from all waiting items.
            const waitingKeys=new Set(waiting.map(w=>JSON.stringify(effectiveRoleSelection(w.options))));
            chosen=queued.find(q=>!waitingKeys.has(JSON.stringify(effectiveRoleSelection(q.options))))??null;
          }
          if(chosen){
            log(t("overnight.52", { p0: chosen.id }));
          }
        }
      }else{
        const candidates=sortQueueItems([...readyWaiting,...queued]);
        chosen=candidates[0]??null;
      }

      // If no item can run right now, sleep until earliest resumeAfter (+jitter) capped at 15 min re-check.
      if(!chosen){
        const nowIso=new Date(currentNow).toISOString();
        const simUntilMs=activeSim&&simulateUntil?Date.parse(simulateUntil):Number.NaN;
        let earliestMs:number|null=null;
        for(const w of waiting){
          const t=w.resumeAfter?Date.parse(w.resumeAfter):Number.NaN;
          if(Number.isFinite(t)&&(earliestMs===null||t<earliestMs))earliestMs=t;
        }
        if(Number.isFinite(simUntilMs)&&simUntilMs>currentNow&&(earliestMs===null||simUntilMs<earliestMs)){
          earliestMs=simUntilMs;
        }
        const isSimExpiry=Number.isFinite(simUntilMs)&&earliestMs===simUntilMs;
        const targetMs=earliestMs!==null
          ?earliestMs+Math.max(0,jitterMs(isSimExpiry))
          :currentNow+MAX_WAIT_RECHECK_MS;
        let sleepMs=Math.min(Math.max(1000,targetMs-currentNow),MAX_WAIT_RECHECK_MS);
        if(deadlineMs!==null){
          const remainingUntilDeadline=deadlineMs-currentNow;
          if(remainingUntilDeadline<=0){stopReason='DEADLINE_REACHED';break;}
          if(sleepMs>remainingUntilDeadline)sleepMs=remainingUntilDeadline;
        }
        // Ensure open wait record exists on waiting items
        for(const w of waiting){
          sessionItemIds.add(w.id);
          updateQueueItem(w.id,it=>{
            const last=it.waits.at(-1);
            if(!last||last.to!==null){
              it.waits.push({from:nowIso,to:null,reason:'WAITING_QUOTA',simulated:!!activeSim});
            }
          },{stateDir,now});
        }
        const wakeIso=new Date(currentNow+sleepMs).toISOString();
        log(t("overnight.53", { p0: activeSim?t("overnight.54"):'', p1: waiting.length, p2: formatDurationTr(sleepMs), p3: formatLocalDateTime(wakeIso) }));
        writeSummary('IN_PROGRESS',null);
        await sleep(sleepMs,signal);
        if(signal.aborted){stopReason='ABORTED';break;}
        continue;
      }

      // Close any open wait on the chosen item as we resume/start it
      sessionItemIds.add(chosen.id);
      const runStartMs=now();
      const runStartIso=new Date(runStartMs).toISOString();

      // Decide whether to resume existing grant or restart from scratch
      let resumeRunDir:string|null=null;
      let restartReason:string|null=null;
      let resumedCompletedSessions=0;
      if(chosen.runDir){
        const inspection=inspectLedger(chosen.runDir);
        if(inspection.resumable){
          resumeRunDir=chosen.runDir;
          resumedCompletedSessions=inspection.completedSessions;
          log(t("overnight.55", { p0: chosen.id, p1: chosen.runId??path.basename(chosen.runDir), p2: inspection.grantId??chosen.grantId??'?', p3: resumedCompletedSessions }));
        }else{
          restartReason=inspection.reason??t("overnight.56");
          log(t("overnight.57", { p0: chosen.id, p1: restartReason }));
        }
      }else{
        log(t("overnight.58", { p0: chosen.id, p1: path.basename(chosen.options.project), p2: chosen.options.goal.slice(0,80) }));
      }

      try{updateQueueItem(chosen.id,it=>{
        if(!['queued','waiting_quota'].includes(it.status)||it.edits?.length!==chosen.edits?.length)
          throw new SafeError('QUEUE_ITEM_CHANGED',t("errors.QUEUE_ITEM_CHANGED"));
        if(it.waits.length&&it.waits.at(-1)!.to===null){
          it.waits.at(-1)!.to=runStartIso;
        }
        if(restartReason){
          it.restarts.push({at:runStartIso,reason:restartReason,previousRunId:it.runId});
          it.runDir=null;
          it.runId=null;
          it.grantId=null;
        }
        it.status='running';
        it.attempts++;
        it.startedAt??=runStartIso;
        it.resumeAfter=null;
      },{stateDir,now});}catch(e){
        if(e instanceof SafeError&&['QUEUE_ITEM_CHANGED','QUEUE_ITEM_NOT_FOUND','BUSY'].includes(e.code))continue;
        throw e;
      }

      // Pass scheduled simulation to the child whenever it has not yet expired (even if simulateFrom is in the future!).
      const simStillScheduled=!!simulateQuota&&(!simulateUntil||runStartMs<Date.parse(simulateUntil));
      const simForRun=simStillScheduled?simulateQuota:null;
      const simFromForRun=simStillScheduled?simulateFrom:null;
      const simUntilForRun=simStillScheduled?simulateUntil:null;
      const resumeReference=resumeRunDir?`overnight-resume-${chosen.id}-${chosen.attempts+1}-${randomBytes(3).toString('hex')}`:undefined;

      let res:OvernightRunResult;
      try{
        res=await deps.runItem(chosen.options,signal,{
          resumeRunDir,
          resumeReference,
          reservesOverride:reserves,
          simulateQuota:simForRun,
          simulateFrom:simFromForRun,
          simulateUntil:simUntilForRun,
        });
      }catch(err){
        const code=err instanceof SafeError?err.code:'OVERNIGHT_ITEM_ERROR';
        const elapsed=Math.max(0,now()-runStartMs);
        res={
          outcome:'failed',
          code,
          runDir:resumeRunDir??chosen.runDir??'',
          runId:chosen.runId??'',
          grantId:chosen.grantId,
          reportPath:null,
          failureReason:err instanceof SafeError?err.message:undefined,
          diffPath:null,
          resumeAfter:null,
          durationMs:elapsed,
          sessions:[],
          quotas:null,
          simulated:!!activeSimulatedQuota(simForRun,simUntilForRun,now(),simFromForRun),
        };
      }

      const doneMs=now();
      const doneIso=new Date(doneMs).toISOString();
      const wasSimulated=!!(res.simulated||activeSimulatedQuota(simForRun,simUntilForRun,doneMs,simFromForRun));
      const skippedThisAttempt=resumeRunDir?(res.skippedCompletedSessions??resumedCompletedSessions):0;

      if(res.outcome==='waiting_quota'){
        updateQueueItem(chosen.id,it=>{
          it.status='waiting_quota';
          it.runDir=res.runDir||it.runDir;
          it.runId=res.runId||it.runId;
          it.grantId=res.grantId??it.grantId;
          it.resumeAfter=res.resumeAfter;
          it.lastOutcome=res.outcome;
          it.lastCode=res.code;
          if(res.modelFallbacks?.length)it.modelFallbacks=[...new Set([...it.modelFallbacks??[],...res.modelFallbacks])];
          it.lastReportPath=res.reportPath??it.lastReportPath;
          it.durationMs+=res.durationMs;
          if(skippedThisAttempt>0)it.skippedCompletedSessions=Math.max(it.skippedCompletedSessions??0,skippedThisAttempt);
          if(res.sessions.length)it.sessions=res.sessions;
          if(res.quotas)it.quotas=res.quotas;
          if(wasSimulated)it.simulated=true;
          const lastWait=it.waits.at(-1);
          if(!lastWait||lastWait.to!==null){
            it.waits.push({
              from:doneIso,
              to:null,
              reason:res.waitReason??res.code??'WAITING_QUOTA',
              simulated:wasSimulated,
            });
          }
        },{stateDir,now});
        log(t("overnight.59", { p0: chosen.id, p1: wasSimulated?t("overnight.60"):'', p2: formatLocalDateTime(res.resumeAfter) }));
      }else if(res.outcome==='completed'||res.outcome==='completed_without_ceo_review'||res.outcome==='completed_by_finisher'){
        consecutiveFailures=0;
        processedItems++;
        updateQueueItem(chosen.id,it=>{
          it.status='completed';
          it.runDir=res.runDir||it.runDir;
          it.runId=res.runId||it.runId;
          it.grantId=res.grantId??it.grantId;
          it.resumeAfter=null;
          it.lastOutcome=res.outcome;
          it.lastCode=res.code;
          if(res.modelFallbacks?.length)it.modelFallbacks=[...new Set([...it.modelFallbacks??[],...res.modelFallbacks])];
          it.lastReportPath=res.reportPath??it.lastReportPath;
          it.diffPath=res.diffPath??it.diffPath;
          it.durationMs+=res.durationMs;
          it.finishedAt=doneIso;
          if(skippedThisAttempt>0)it.skippedCompletedSessions=Math.max(it.skippedCompletedSessions??0,skippedThisAttempt);
          if(res.sessions.length)it.sessions=res.sessions;
          if(res.quotas)it.quotas=res.quotas;
          if(wasSimulated)it.simulated=true;
        },{stateDir,now});
        const skipNote=skippedThisAttempt>0?t("overnight.61", { p0: skippedThisAttempt }):'';
        const reviewNote=res.outcome==='completed_without_ceo_review'
          ?t("overnight.62")
          :res.outcome==='completed_by_finisher'
            ?t("overnight.63")
            :'';
        log(t("overnight.64", { p0: chosen.id, p1: reviewNote, p2: res.runId, p3: res.diffPath??'yok', p4: skipNote, p5: res.runId }));
      }else if(res.outcome==='escalated'){
        consecutiveFailures=0;
        processedItems++;
        updateQueueItem(chosen.id,it=>{
          it.status='escalated';
          it.runDir=res.runDir||it.runDir;
          it.runId=res.runId||it.runId;
          it.grantId=res.grantId??it.grantId;
          it.resumeAfter=null;
          it.lastOutcome='escalated';
          it.lastCode=res.code;
          if(res.modelFallbacks?.length)it.modelFallbacks=[...new Set([...it.modelFallbacks??[],...res.modelFallbacks])];
          it.lastReportPath=res.reportPath??it.lastReportPath;
          it.durationMs+=res.durationMs;
          it.finishedAt=doneIso;
          if(skippedThisAttempt>0)it.skippedCompletedSessions=Math.max(it.skippedCompletedSessions??0,skippedThisAttempt);
          if(res.sessions.length)it.sessions=res.sessions;
          if(res.quotas)it.quotas=res.quotas;
          if(wasSimulated)it.simulated=true;
        },{stateDir,now});
        log(t("overnight.65", { p0: chosen.id, p1: res.code??'CEO_ESCALATION' }));
      }else{
        const configurationFailure=/^(?:PREFLIGHT_PROVIDER_UNQUALIFIED|PROVIDER_REQUALIFY_FAILED|NEEDS_USER_REQUALIFY|EXECUTABLE_UNQUALIFIED|GRANT_INVALID|CONFIG_INVALID|CATALOG_INVALID|EFFORT_UNSUPPORTED|MODEL_(?:UNSUPPORTED|DISABLED|PROBATION|GONE)|USAGE)$/.test(res.code??'');
        if(!configurationFailure)consecutiveFailures++;
        processedItems++;
        updateQueueItem(chosen.id,it=>{
          it.status='failed';
          it.runDir=res.runDir||it.runDir;
          it.runId=res.runId||it.runId;
          it.grantId=res.grantId??it.grantId;
          it.resumeAfter=null;
          it.lastOutcome='failed';
          it.failureReason=res.failureReason;
          it.lastCode=res.code;
          if(res.modelFallbacks?.length)it.modelFallbacks=[...new Set([...it.modelFallbacks??[],...res.modelFallbacks])];
          it.lastReportPath=res.reportPath??it.lastReportPath;
          it.durationMs+=res.durationMs;
          it.finishedAt=doneIso;
          if(skippedThisAttempt>0)it.skippedCompletedSessions=Math.max(it.skippedCompletedSessions??0,skippedThisAttempt);
          if(res.sessions.length)it.sessions=res.sessions;
          if(res.quotas)it.quotas=res.quotas;
          if(wasSimulated)it.simulated=true;
        },{stateDir,now});
        log(t("overnight.66", { p0: chosen.id, p1: res.code??'FAILED', p2: res.failureReason?' · '+res.failureReason:'', p3: consecutiveFailures, p4: CIRCUIT_BREAKER_LIMIT }));
      }

      writeSummary('IN_PROGRESS',null);
    }

    const finishedMs=now();
    const finishedAt=new Date(finishedMs).toISOString();
    writeSummary(stopReason,finishedAt);

    const finalQueue=loadOvernightQueue(stateDir);
    const touched=finalQueue.items.filter(i=>sessionItemIds.has(i.id));
    const result:OvernightSessionResult={
      date,
      stopReason,
      startedAt,
      finishedAt,
      durationMs:Math.max(0,finishedMs-startedMs),
      processedItems,
      completedItems:touched.filter(i=>i.status==='completed').length,
      escalatedItems:touched.filter(i=>i.status==='escalated').length,
      failedItems:touched.filter(i=>i.status==='failed').length,
      waitingItems:touched.filter(i=>i.status==='waiting_quota').length,
      remainingQueuedItems:finalQueue.items.filter(i=>i.status==='queued').length,
      interruptedItems:touched.filter(i=>i.status==='interrupted').length,
      consecutiveFailures,
      keepAwakeActive:awake.active,
      reserves,
      simulated:!!simulateQuota,
      simulateFrom,
      simulateUntil,
      summaryPath,
      logPath,
      itemIds:[...sessionItemIds],
    };

    log(t("overnight.67", { p0: stopReasonTr(stopReason), p1: result.completedItems, p2: result.escalatedItems, p3: result.failedItems, p4: result.waitingItems, p5: result.remainingQueuedItems, p6: path.relative(projectRoot,summaryPath).replaceAll('\\','/') }));
    return result;
  }finally{
    await awake.release();
  }
}
