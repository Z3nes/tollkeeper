// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {SafeError,assertUnlinked,safeRelative} from '../security.ts';
import {acquireLock} from '../store.ts';
import type {Change} from './changes.ts';
import {hashFile,removeTree} from './manifest.ts';
import {aliasKey,pathNameProblem,repositoryMetadata} from './path-policy.ts';
import {loadConfig} from '../config.ts';
import {agentExclusions,excludedPathError,isAgentExcluded} from './agent-exclude.ts';
import {isCompletedOutcome,recoveredDelivery} from './run-outcome.ts';
import {resolveRunProject} from './run-project.ts';

export type ApplyFile=Pick<Change,'path'|'kind'|'beforeSha256'|'afterSha256'>&{added:number;removed:number};
export const RUN_ID=/^\d{4}-\d\d-\d\dT[\d-]+Z-[\w-]+$/;
export const sha256=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
const denied=()=>new SafeError('APPLY_NOT_VERIFIED',t("errors.APPLY_NOT_VERIFIED"));
const recordChanged=()=>new SafeError('APPLY_DELIVERY_INVALID',t("errors.APPLY_DELIVERY_INVALID"));

export function deliveryCounts(stdout:string):Map<string,{added:number;removed:number}> {
  const counts=new Map<string,{added:number;removed:number}>(),fields=stdout.split('\0');
  for(let i=0;i<fields.length-1;i+=3){
    const match=/^(\d+)\t(\d+)\t$/.exec(fields[i]),name=fields[i+2]==='/dev/null'?fields[i+1]:fields[i+2];
    if(!match||!name||!/^([ab])\//.test(name))throw recordChanged();
    counts.set(name.slice(2),{added:Number(match[1]),removed:Number(match[2])});
  }
  return counts;
}

function readFile(file:string):Buffer {
  assertUnlinked(file);
  if(!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile())throw recordChanged();
  return fs.readFileSync(file);
}

function assertDeliveryPrivacy(run:string,project:string,files:ApplyFile[]):void {
  const request=path.join(run,'request.json');
  const recorded=fs.existsSync(request)?JSON.parse(readFile(request).toString('utf8')).agentExclude:undefined;
  const patterns=[...agentExclusions(project,loadConfig()),...(Array.isArray(recorded)?recorded:[])];
  if(files.some(file=>isAgentExcluded(file.path,patterns)))throw excludedPathError();
}

function projectFile(root:string,name:string,allowHardLink=false):{file:string;hash:string|null} {
  let file=root;
  const segments=name.split('/');
  for(const [index,segment] of segments.entries()){
    file=path.join(file,segment);
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return {file:path.join(root,name),hash:null};
    if(stat.isSymbolicLink()||(index<segments.length-1?!stat.isDirectory():!stat.isFile()||!allowHardLink&&stat.nlink>1))
      throw new SafeError('APPLY_PATH_CHANGED',t("errors.APPLY_PATH_CHANGED"));
  }
  return {file,hash:hashFile(file).sha256};
}

export interface ApplyPreview {
  canApply:boolean;
  alreadyApplied:boolean;
  appliedTimestamp:string|null;
  runId:string;
  projectPath:string|null;
  files:ApplyFile[];
  totalAdded:number;
  totalRemoved:number;
  driftPaths:string[];
  errorCode:string|null;
  errorMessage:string|null;
}

/** Read-only inspection of a run's verified delivery, line counts, applied status, and source drift. Never modifies files. */
export function inspectApplyRun(root:string,runId:string):ApplyPreview {
  const empty=(errorCode:string,errorMessage:string,extra:Partial<ApplyPreview>={}):ApplyPreview=>({
    canApply:false,alreadyApplied:false,appliedTimestamp:null,runId,projectPath:null,files:[],
    totalAdded:0,totalRemoved:0,driftPaths:[],errorCode,errorMessage,...extra,
  });
  try{
    assertUnlinked(root);
    if(runId==='latest'){
      if(!fs.existsSync(root))return empty('APPLY_NOT_VERIFIED',denied().message);
      const candidates=fs.readdirSync(root,{withFileTypes:true})
        .filter(entry=>entry.isDirectory()&&RUN_ID.test(entry.name)).map(entry=>entry.name).sort().reverse();
      runId=candidates.find(candidate=>fs.lstatSync(path.join(root,candidate,'report.json'),{throwIfNoEntry:false})?.isFile())??'';
    }
    if(!RUN_ID.test(runId))return empty('APPLY_RUN_INVALID',t("errors.APPLY_RUN_INVALID"));
    const run=path.join(root,runId);
    let report:{outcome:string;passed:boolean;hostVerification?:{passed:boolean};projectPath:string;deliverySha256:string|null};
    try{report=JSON.parse(readFile(path.join(run,'report.json')).toString('utf8'));}catch{return empty('APPLY_NOT_VERIFIED',denied().message);}
    const outcomeOk=(isCompletedOutcome(report.outcome)&&report.passed===true)||recoveredDelivery(run,report);
    if(!outcomeOk||report.hostVerification?.passed!==true||!report.deliverySha256||typeof report.projectPath!=='string'){
      return empty('APPLY_NOT_VERIFIED',denied().message,{projectPath:typeof report.projectPath==='string'?report.projectPath:null});
    }
    const appliedFile=path.join(run,'applied.json');
    let alreadyApplied=false;
    let appliedTimestamp:string|null=null;
    if(fs.lstatSync(appliedFile,{throwIfNoEntry:false})){
      alreadyApplied=true;
      try{
        const appJson=JSON.parse(fs.readFileSync(appliedFile,'utf8')) as {timestamp?:unknown};
        if(typeof appJson.timestamp==='string')appliedTimestamp=appJson.timestamp;
      }catch{/* ignore */}
    }
    const record=readFile(path.join(run,'delivery','apply.json'));
    if(sha256(record)!==report.deliverySha256)return empty('APPLY_DELIVERY_INVALID',recordChanged().message,{projectPath:report.projectPath,alreadyApplied,appliedTimestamp});
    const files:ApplyFile[]=JSON.parse(record.toString('utf8'));
    if(!Array.isArray(files)||!files.length)return empty('APPLY_DELIVERY_INVALID',recordChanged().message,{projectPath:report.projectPath,alreadyApplied,appliedTimestamp});
    const names=new Set<string>(),hash=/^[a-f0-9]{64}$/;
    for(const file of files){
      safeRelative(file.path);
      const key=aliasKey(file.path);
      if(names.has(key)||repositoryMetadata(file.path)||pathNameProblem(file.path)||!['create','modify','delete'].includes(file.kind)||
        (file.kind==='create'?file.beforeSha256!==null:!hash.test(file.beforeSha256??''))||
        (file.kind==='delete'?file.afterSha256!==null:!hash.test(file.afterSha256??''))||
        ![file.added,file.removed].every(count=>Number.isSafeInteger(count)&&count>=0)){
        return empty('APPLY_DELIVERY_INVALID',recordChanged().message,{projectPath:report.projectPath,alreadyApplied,appliedTimestamp});
      }
      names.add(key);
    }
    assertDeliveryPrivacy(run,report.projectPath,files);
    const totalAdded=files.reduce((sum,f)=>sum+f.added,0);
    const totalRemoved=files.reduce((sum,f)=>sum+f.removed,0);
    if(alreadyApplied){
      return {
        canApply:false,alreadyApplied:true,appliedTimestamp,runId,projectPath:report.projectPath,files,
        totalAdded,totalRemoved,driftPaths:[],errorCode:'APPLY_ALREADY_DONE',errorMessage:t("errors.APPLY_ALREADY_DONE"),
      };
    }
    assertUnlinked(report.projectPath);
    const project=resolveRunProject(report.projectPath,root);
    assertUnlinked(project);
    const driftPaths=files.filter(file=>{
      try{return projectFile(project,file.path).hash!==file.beforeSha256;}catch{return true;}
    }).map(file=>file.path);
    if(driftPaths.length){
      return {
        canApply:false,alreadyApplied:false,appliedTimestamp:null,runId,projectPath:project,files,
        totalAdded,totalRemoved,driftPaths,errorCode:'APPLY_DRIFT',
        errorMessage:t("errors.APPLY_DRIFT")+driftPaths.join(', '),
      };
    }
    return {
      canApply:true,alreadyApplied:false,appliedTimestamp:null,runId,projectPath:project,files,
      totalAdded,totalRemoved,driftPaths:[],errorCode:null,errorMessage:null,
    };
  }catch(e){
    const code=e instanceof SafeError?e.code:'APPLY_PREVIEW_FAILED';
    const message=e instanceof SafeError?e.message:t("apply.4");
    return empty(code,message);
  }
}

export async function applyRun(root:string,runId:string,options:{yes:boolean;show:(message:string)=>void;confirm:()=>Promise<boolean>}) {
  assertUnlinked(root);
  if(runId==='latest'){
    if(!fs.existsSync(root))throw denied();
    const candidates=fs.readdirSync(root,{withFileTypes:true})
      .filter(entry=>entry.isDirectory()&&RUN_ID.test(entry.name)).map(entry=>entry.name).sort().reverse();
    runId=candidates.find(candidate=>fs.lstatSync(path.join(root,candidate,'report.json'),{throwIfNoEntry:false})?.isFile())??'';
  }
  if(!RUN_ID.test(runId))throw new SafeError('APPLY_RUN_INVALID',t("errors.APPLY_RUN_INVALID"));
  const run=path.join(root,runId);
  let report:{outcome:string;passed:boolean;hostVerification?:{passed:boolean};projectPath:string;deliverySha256:string|null};
  try{report=JSON.parse(readFile(path.join(run,'report.json')).toString('utf8'));}catch{throw denied();}
  const outcomeOk=(isCompletedOutcome(report.outcome)&&report.passed===true)||recoveredDelivery(run,report);
  if(!outcomeOk||report.hostVerification?.passed!==true||!report.deliverySha256||typeof report.projectPath!=='string')throw denied();
  const applied=path.join(run,'applied.json');
  const assertPending=()=>{
    if(fs.lstatSync(applied,{throwIfNoEntry:false}))throw new SafeError('APPLY_ALREADY_DONE',t("errors.APPLY_ALREADY_DONE"));
  };
  assertPending();
  assertUnlinked(report.projectPath);
  const project=resolveRunProject(report.projectPath,root);
  const record=readFile(path.join(run,'delivery','apply.json'));
  if(sha256(record)!==report.deliverySha256)throw recordChanged();
  const files:ApplyFile[]=JSON.parse(record.toString('utf8'));
  if(!Array.isArray(files)||!files.length)throw recordChanged();
  const names=new Set<string>(),hash=/^[a-f0-9]{64}$/;
  for(const file of files){
    safeRelative(file.path);
    const key=aliasKey(file.path);
    if(names.has(key)||repositoryMetadata(file.path)||pathNameProblem(file.path)||!['create','modify','delete'].includes(file.kind)||
      (file.kind==='create'?file.beforeSha256!==null:!hash.test(file.beforeSha256??''))||
      (file.kind==='delete'?file.afterSha256!==null:!hash.test(file.afterSha256??''))||
      ![file.added,file.removed].every(count=>Number.isSafeInteger(count)&&count>=0))throw recordChanged();
    names.add(key);
  }
  assertDeliveryPrivacy(run,project,files);
  const matches=(file:ApplyFile)=>{
    try{return projectFile(project,file.path).hash===file.beforeSha256;}catch{return false;}
  };
  const driftCheck=()=>{
    assertUnlinked(project);
    const drifted=files.filter(file=>!matches(file)).map(file=>file.path);
    if(drifted.length)throw new SafeError('APPLY_DRIFT',t("errors.APPLY_DRIFT")+drifted.join(', '));
  };
  driftCheck();
  options.show(t("apply.5")+runId+' · Proje '+project);
  for(const file of files)options.show('+'+file.added+' / −'+file.removed+'  '+file.path);
  if(!options.yes&&!await options.confirm())return {applied:false,runId};

  const release=acquireLock(root,'controller');
  let stage:string|null=null,recordStage:string|null=null,keepStage=false;
  const written:ApplyFile[]=[],directories:string[]=[];
  try{
    assertPending();
    driftCheck();
    stage=fs.mkdtempSync(path.join(project,'.orchestrator-apply-'));
    const before=path.join(stage,'before'),after=path.join(stage,'after');
    fs.mkdirSync(before);fs.mkdirSync(after);
    for(const [index,file] of files.entries()){
      const idx=String(index);
      if(file.beforeSha256){
        const original=projectFile(project,file.path).file,backup=path.join(before,idx);
        fs.copyFileSync(original,backup,fs.constants.COPYFILE_EXCL);
        if(hashFile(backup).sha256!==file.beforeSha256)throw new SafeError('APPLY_DRIFT',t("errors.APPLY_DRIFT.2")+file.path);
      }
      if(file.afterSha256){
        const data=readFile(path.join(run,'delivery','files',file.path));
        if(sha256(data)!==file.afterSha256)throw recordChanged();
        fs.writeFileSync(path.join(after,idx),data,{flag:'wx'});
      }
    }
    driftCheck();
    const mkdir=(dir:string)=>{
      if(dir===project||fs.existsSync(dir))return;
      mkdir(path.dirname(dir));fs.mkdirSync(dir);directories.push(dir);
    };
    for(const [index,file] of files.entries()){
      if(!matches(file))throw new SafeError('APPLY_DRIFT',t("errors.APPLY_DRIFT.2")+file.path);
      const target=path.join(project,file.path),prepared=path.join(after,String(index));
      mkdir(path.dirname(target));
      if(file.kind==='delete')fs.unlinkSync(target);
      else if(file.kind==='create')fs.linkSync(prepared,target);
      else fs.renameSync(prepared,target);
      written.push(file);
    }
    recordStage=fs.mkdtempSync(path.join(run,'.apply-'));
    const log=path.join(recordStage,'applied.json');
    fs.writeFileSync(log,JSON.stringify({timestamp:new Date().toISOString(),files:files.map(({path,kind,beforeSha256,afterSha256})=>({path,kind,beforeSha256,afterSha256}))})+'\n',{flag:'wx'});
    fs.linkSync(log,applied);
    return {applied:true,runId};
  }catch(e){
    try{
      if(stage)for(let i=written.length-1;i>=0;i--){
        const file=written[i],current=projectFile(project,file.path,file.kind==='create');
        // A new file is still linked to the staging copy until cleanup.
        if(current.hash!==file.afterSha256)throw Error();
        if(file.kind==='create')fs.unlinkSync(current.file);
        else fs.renameSync(path.join(stage,'before',String(i)),current.file);
      }
      for(const dir of directories.reverse())fs.rmdirSync(dir);
    }catch{
      keepStage=true;
      throw new SafeError('APPLY_ROLLBACK_FAILED',t("errors.APPLY_ROLLBACK_FAILED")+stage);
    }
    if(e instanceof SafeError)throw e;
    throw new SafeError('APPLY_FAILED',t("errors.APPLY_FAILED"));
  }finally{
    try{if(stage&&!keepStage)removeTree(stage);if(recordStage)removeTree(recordStage);}finally{release();}
  }
}
