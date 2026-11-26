// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {randomBytes} from 'node:crypto';
import {acquireLock} from '../store.ts';
import {inspectApplyRun} from './apply.ts';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../config.ts';
import {SafeError,assertUnlinked,jsonSafe} from '../security.ts';
import type {QuotaSnapshot} from '../types.ts';
import {NativeGrantState} from './grant-runner.ts';
import {formatLocalDateTime} from './quota-policy.ts';
import {resolveRunProject} from './run-project.ts';
import type {RoleProviderChoice,RunOptions} from './run-project.ts';
import type {RoleModelSelection} from './model-catalog.ts';

export const OVERNIGHT_STATE_DIR=path.join(PROJECT,'.state','overnight');

export type QueueItemStatus=
  |'queued'
  |'running'
  |'completed'
  |'escalated'
  |'failed'
  |'waiting_quota'
  |'interrupted';

export interface QueueItemWait {
  from:string;
  to:string|null;
  reason:string;
  simulated:boolean;
}

export interface QueueItemRestart {
  at:string;
  reason:string;
  previousRunId:string|null;
}

export interface QueueItemSessionSummary {
  role:string;
  provider:string;
  model:string;
  effort:string;
}

export interface QueueItemQuotaSummary {
  codex:{before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number};
  claude:{before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number};
  'antigravity-claude'?:{before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number};
  'antigravity-gemini'?:{before:QuotaSnapshot|null;after:QuotaSnapshot|null;simulatedUsedPercent?:number};
}

export interface QueueItem {
  id:string;
  createdAt:string;
  updatedAt:string;
  priority:number;
  status:QueueItemStatus;
  options:RunOptions;
  runDir:string|null;
  runId:string|null;
  grantId:string|null;
  resumeAfter:string|null;
  attempts:number;
  crashRequeues:number;
  restarts:QueueItemRestart[];
  waits:QueueItemWait[];
  lastOutcome:string|null;
  lastCode:string|null;
  failureReason?:string;
  edits?:{at:string;before:RunOptions;after:RunOptions;previousPriority:number;priority:number;previousRunId:string|null}[];
  modelFallbacks?:string[];
  lastReportPath:string|null;
  diffPath:string|null;
  durationMs:number;
  startedAt:string|null;
  finishedAt:string|null;
  sessions:QueueItemSessionSummary[];
  quotas:QueueItemQuotaSummary|null;
  simulated:boolean;
  skippedCompletedSessions?:number;
}

export interface OvernightQueueFile {
  version:1;
  updatedAt:string;
  items:QueueItem[];
}

export function queueFilePath(stateDir:string=OVERNIGHT_STATE_DIR):string {
  return path.join(path.resolve(stateDir),'queue.json');
}

function generateQueueItemId():string {
  return 'q-'+randomBytes(4).toString('hex');
}

export function atomicWriteJson(filePath:string,value:unknown):void {
  const dir=path.dirname(filePath);
  fs.mkdirSync(dir,{recursive:true});
  const tmp=path.join(dir,`${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const payload=jsonSafe(value)+'\n';
  const fd=fs.openSync(tmp,'w');
  try{
    fs.writeSync(fd,payload,0,'utf8');
    fs.fsyncSync(fd);
  }finally{
    fs.closeSync(fd);
  }
  let lastErr:unknown=null;
  for(let attempt=0;attempt<5;attempt++){
    try{
      fs.renameSync(tmp,filePath);
      return;
    }catch(err){
      lastErr=err;
      if(attempt<4){
        const until=Date.now()+20*(attempt+1);
        while(Date.now()<until){/* brief backoff on Windows file indexer */}
      }
    }
  }
  try{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}catch{/* ignore */}
  throw lastErr;
}

export function loadOvernightQueue(stateDir:string=OVERNIGHT_STATE_DIR):OvernightQueueFile {
  const file=queueFilePath(stateDir);
  if(!fs.existsSync(file)){
    return {version:1,updatedAt:new Date(0).toISOString(),items:[]};
  }
  let raw:unknown;
  try{
    raw=JSON.parse(fs.readFileSync(file,'utf8'));
  }catch{
    throw new SafeError('OVERNIGHT_QUEUE_CORRUPT',t("errors.OVERNIGHT_QUEUE_CORRUPT")+file);
  }
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||(raw as any).version!==1||!Array.isArray((raw as any).items)){
    throw new SafeError('OVERNIGHT_QUEUE_CORRUPT',t("errors.OVERNIGHT_QUEUE_CORRUPT.2")+file);
  }
  return raw as OvernightQueueFile;
}

export function saveOvernightQueue(queue:OvernightQueueFile,stateDir:string=OVERNIGHT_STATE_DIR):void {
  const file=queueFilePath(stateDir);
  atomicWriteJson(file,queue);
}

export function sortQueueItems(items:QueueItem[]):QueueItem[] {
  return [...items].sort((a,b)=>{
    if(b.priority!==a.priority)return b.priority-a.priority;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export interface AddQueueItemInput {
  project:string;
  goal:string;
  verify?:string;
  protect?:string[];
  ceo?:RoleProviderChoice;
  worker?:RoleProviderChoice;
  reviewer?:RoleProviderChoice;
  roleModels?:RoleModelSelection;
  fixBaseline?:boolean;
  live?:boolean;
  priority?:number;
}

type QueueMutationOptions={stateDir?:string;runsRoot?:string;now?:()=>number;skipProjectValidation?:boolean};

function normalizeQueueInput(input:AddQueueItemInput,options:QueueMutationOptions):{runOptions:RunOptions;priority:number}{
  const runsRoot=options.runsRoot??path.join(PROJECT,'runs','native');
  const goal=input.goal.trim();
  if(!goal)throw new SafeError('USAGE',t("errors.USAGE.22"));
  const priority=input.priority??0;
  if(!Number.isInteger(priority)||priority<-1000||priority>1000){
    throw new SafeError('USAGE',t("errors.USAGE.23"));
  }
  const resolvedProject=options.skipProjectValidation
    ?path.resolve(input.project)
    :resolveRunProject(input.project,runsRoot);

  const runOptions:RunOptions={
    project:resolvedProject,
    goal,
    ...(input.verify!==undefined?{verify:input.verify}:{}),
    protect:[...(input.protect??[])],
    live:input.live??true,
    ...(input.fixBaseline?{fixBaseline:true}:{}),
    ...(input.ceo?{ceo:input.ceo}:{}),
    ...(input.worker?{worker:input.worker}:{}),
    ...(input.reviewer?{reviewer:input.reviewer}:{}),
    ...(input.roleModels&&Object.keys(input.roleModels).length?{roleModels:structuredClone(input.roleModels)}:{}),
  };

  return {runOptions,priority};
}

function mutateQueue<T>(options:QueueMutationOptions,change:(queue:OvernightQueueFile,at:string)=>T):T {
  const stateDir=options.stateDir??OVERNIGHT_STATE_DIR;
  const release=acquireLock(stateDir,'controller');
  try{
    const queue=loadOvernightQueue(stateDir);
    const at=new Date(options.now?.()??Date.now()).toISOString();
    const result=change(queue,at);
    queue.updatedAt=at;
    saveOvernightQueue(queue,stateDir);
    return result;
  }finally{release();}
}

export function addQueueItem(input:AddQueueItemInput,options:QueueMutationOptions={}):QueueItem {
  const {runOptions,priority}=normalizeQueueInput(input,options);
  return mutateQueue(options,(queue,nowIso)=>{
    const item:QueueItem={
      id:generateQueueItemId(),
      createdAt:nowIso,
      updatedAt:nowIso,
      priority,
      status:'queued',
      options:runOptions,
      runDir:null,
      runId:null,
      grantId:null,
      resumeAfter:null,
      attempts:0,
      crashRequeues:0,
      restarts:[],
      waits:[],
      lastOutcome:null,
      lastCode:null,
      lastReportPath:null,
      diffPath:null,
      durationMs:0,
      startedAt:null,
      finishedAt:null,
      sessions:[],
      quotas:null,
      simulated:false,
      skippedCompletedSessions:0,
    };
    queue.items.push(item);
    return item;
  });
}

export function editQueueItem(id:string,input:AddQueueItemInput,options:QueueMutationOptions={}):QueueItem {
  const {runOptions,priority}=normalizeQueueInput(input,options);
  return updateQueueItem(id,(item,at)=>{
    if(!['queued','waiting_quota'].includes(item.status))
      throw new SafeError('QUEUE_ITEM_NOT_EDITABLE',t("errors.QUEUE_ITEM_NOT_EDITABLE.2"));
    (item.edits??=[]).push({at,before:item.options,after:runOptions,previousPriority:item.priority,priority,previousRunId:item.runId});
    if(JSON.stringify(runOptions)!==JSON.stringify(item.options)){
      const lastWait=item.waits.at(-1);
      if(lastWait?.to===null)lastWait.to=at;
      if(item.runId)item.restarts.push({at,reason:t("overnightQueue.1"),previousRunId:item.runId});
      Object.assign(item,{status:'queued',runDir:null,runId:null,grantId:null,resumeAfter:null,lastOutcome:null,lastCode:null,
        lastReportPath:null,diffPath:null,startedAt:null,finishedAt:null,sessions:[],quotas:null,skippedCompletedSessions:0,
        modelFallbacks:[],failureReason:undefined,simulated:false});
    }
    item.options=runOptions;
    item.priority=priority;
  },options);
}

export function listQueueItems(stateDir:string=OVERNIGHT_STATE_DIR):QueueItem[] {
  return sortQueueItems(loadOvernightQueue(stateDir).items);
}

export function removeQueueItem(
  itemId:string,
  options:{stateDir?:string;now?:()=>number}={},
):QueueItem {
  return mutateQueue(options,queue=>{
    const idx=queue.items.findIndex(i=>i.id===itemId);
    if(idx<0)throw new SafeError('QUEUE_ITEM_NOT_FOUND',t("errors.QUEUE_ITEM_NOT_FOUND")+itemId);
    const target=queue.items[idx];
    if(target.status==='running'){
      throw new SafeError('QUEUE_ITEM_RUNNING',t("errors.QUEUE_ITEM_RUNNING")+itemId);
    }
    queue.items.splice(idx,1);
    return target;
  });
}

export function clearQueue(
  options:{stateDir?:string;now?:()=>number;includeRunning?:boolean}={},
):{removed:number;keptRunning:number} {
  return mutateQueue(options,queue=>{
    const before=queue.items.length;
    queue.items=options.includeRunning?[]:queue.items.filter(i=>i.status==='running');
    const removed=before-queue.items.length;
    return {removed,keptRunning:queue.items.length};
  });
}

export function reorderQueueItems(
  orderedIds:string[],
  options:{stateDir?:string;now?:()=>number}={},
):QueueItem[] {
  if(!Array.isArray(orderedIds)){
    throw new SafeError('USAGE',t("errors.USAGE.24"));
  }
  const seen=new Set<string>();
  for(const raw of orderedIds){
    if(typeof raw!=='string'||!raw.trim()||seen.has(raw)){
      throw new SafeError('USAGE',t("errors.USAGE.25"));
    }
    seen.add(raw);
  }
  return mutateQueue(options,(queue,nowIso)=>{
    const byId=new Map(queue.items.map(i=>[i.id,i]));
    for(const id of orderedIds){
      if(!byId.has(id)){
        throw new SafeError('QUEUE_ITEM_NOT_FOUND',t("errors.QUEUE_ITEM_NOT_FOUND")+id);
      }
    }
    const remaining=sortQueueItems(queue.items.filter(i=>!seen.has(i.id)));
    const finalOrder=[...orderedIds.map(id=>byId.get(id)!),...remaining];
    const total=finalOrder.length;
    finalOrder.forEach((item,idx)=>{
      const nextPriority=Math.max(-1000,Math.min(1000,total-idx));
      if(item.priority!==nextPriority){
        item.priority=nextPriority;
        item.updatedAt=nowIso;
      }
  });
  return sortQueueItems(queue.items);
  });
}

export function updateQueueItem(
  itemId:string,
  mutate:(item:QueueItem,at:string)=>void,
  options:{stateDir?:string;now?:()=>number}={},
):QueueItem {
  return mutateQueue(options,(queue,at)=>{
    const item=queue.items.find(i=>i.id===itemId);
    if(!item)throw new SafeError('QUEUE_ITEM_NOT_FOUND',t("errors.QUEUE_ITEM_NOT_FOUND.2")+itemId);
    mutate(item,at);
    item.updatedAt=at;
    return item;
  });
}

export function repairCompletedQueueItem(id:string,runsRoot:string,
  options:{stateDir?:string;now?:()=>number}={},
):QueueItem {
  return updateQueueItem(id,item=>{
    if(item.status==='completed'&&item.lastCode==='GRANT_COMPLETED')return;
    if(item.status!=='failed'||item.lastCode!=='GRANT_COMPLETED'||!item.runId)
      throw new SafeError('QUEUE_REPAIR_DENIED',t("errors.QUEUE_REPAIR_DENIED"));
    const preview=inspectApplyRun(runsRoot,item.runId);
    if((!preview.canApply&&!['APPLY_ALREADY_DONE','APPLY_DRIFT'].includes(preview.errorCode??''))||
      preview.projectPath?.toLowerCase()!==item.options.project.toLowerCase())
      throw new SafeError('QUEUE_REPAIR_DENIED',t("errors.QUEUE_REPAIR_DENIED.2"));
    item.status='completed';
    item.lastOutcome='completed';
    item.failureReason=undefined;
    item.runDir=path.join(runsRoot,item.runId);
    item.lastReportPath=path.join(item.runDir,'report.json');
    item.diffPath=path.join(item.runDir,'delivery.patch');
  },options);
}

export function formatQueueList(items:QueueItem[]):string {
  if(!items.length){
    return t("overnightQueue.2");
  }
  const lines:string[]=[t("overnightQueue.3", { p0: items.length })];
  for(const item of sortQueueItems(items)){
    const proj=path.basename(item.options.project)||item.options.project;
    const goal=item.options.goal.replace(/\s+/g,' ').trim();
    const goalPreview=goal.length>70?goal.slice(0,69)+'…':goal;
    const roleTag=(role:'ceo'|'worker'|'reviewer')=>{
      const p=item.options[role];
      const rm=item.options.roleModels?.[role];
      if(!p&&!rm)return null;
      const parts=[p??'auto',rm?.model,rm?.effort].filter(Boolean);
      return `${role}=${parts.join('/')}`;
    };
    const provParts=[roleTag('ceo'),roleTag('worker'),roleTag('reviewer')].filter(Boolean);
    const provNote=provParts.length?` · ${provParts.join(',')}`:'';
    const waitNote=item.status==='waiting_quota'&&item.resumeAfter?` · devam ${formatLocalDateTime(item.resumeAfter)}`:'';
    const runNote=item.runId?t("overnightQueue.4", { p0: item.runId }):'';
    lines.push(t("overnightQueue.5", { p0: item.id, p1: item.status, p2: item.priority, p3: proj, p4: provNote, p5: waitNote, p6: runNote }));
    lines.push(t('queue.goalLine', { goal: goalPreview }));
  }
  return lines.join('\n');
}

export interface GrantLedgerInspection {
  resumable:boolean;
  reason:string|null;
  grantId:string|null;
  grantState:string|null;
  hasRunningTasks:boolean;
  hasReservedCeo:boolean;
  completedSessions:number;
}

/**
 * Inspects an existing run directory's grant ledger to determine if the same grant can be cleanly resumed
 * without re-copying the project or repeating completed sessions.
 */
export function inspectGrantLedger(runDir:string):GrantLedgerInspection {
  if(!runDir||!fs.existsSync(runDir)){
    return {resumable:false,reason:t("overnightQueue.6"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
  }
  try{
    assertUnlinked(runDir);
  }catch{
    return {resumable:false,reason:t("overnightQueue.7"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
  }
  const requestFile=path.join(runDir,'request.json');
  const projectDir=path.join(runDir,'project');
  const ledgerDir=path.join(runDir,'ledger');
  const dbFile=path.join(ledgerDir,'.state','orchestrator.sqlite');
  if(!fs.existsSync(requestFile)||!fs.existsSync(projectDir)){
    return {resumable:false,reason:t("overnightQueue.8"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
  }
  if(!fs.existsSync(dbFile)){
    return {resumable:false,reason:t("overnightQueue.9"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
  }

  let state:NativeGrantState|null=null;
  try{
    state=new NativeGrantState(ledgerDir);
    const audit=state.store.verifyAudit();
    if(!audit.valid){
      return {resumable:false,reason:t("overnightQueue.10"),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
    }
    const ids=state.grantIds();
    if(ids.length!==1){
      return {resumable:false,reason:t("overnightQueue.11", { p0: ids.length }),grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
    }
    const grantId=ids[0];
    state.grant(grantId); // verifies grant hash & schema
    const st=state.state(grantId);
    const tasks=state.tasks(grantId);
    const hasRunningTasks=tasks.some(t=>t.state==='running');
    const reservedRow=state.store.db.prepare("SELECT COUNT(*) n FROM native_ceo_sessions WHERE grant_id=? AND state='reserved'").get(grantId) as any;
    const hasReservedCeo=Number(reservedRow?.n??0)>0;
    const completedSessions=state.completedSessionsCount(grantId);
    if(st.state==='completed'||st.state==='completed_without_ceo_review'||st.state==='completed_by_finisher'){
      return {resumable:false,reason:t("overnightQueue.12"),grantId,grantState:st.state,hasRunningTasks,hasReservedCeo,completedSessions};
    }
    if(st.state==='waiting_user_authority'){
      return {resumable:false,reason:t("overnightQueue.13"),grantId,grantState:st.state,hasRunningTasks,hasReservedCeo,completedSessions};
    }
    return {resumable:true,reason:null,grantId,grantState:st.state,hasRunningTasks,hasReservedCeo,completedSessions};
  }catch(err){
    const msg=err instanceof Error?err.message:t("overnightQueue.14");
    return {resumable:false,reason:t("overnightQueue.15")+msg,grantId:null,grantState:null,hasRunningTasks:false,hasReservedCeo:false,completedSessions:0};
  }finally{
    try{state?.close();}catch{/* ignore */}
  }
}
