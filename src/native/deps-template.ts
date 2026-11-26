// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../config.ts';
import {SafeError,assertUnlinked} from '../security.ts';
import {removeTree} from './manifest.ts';
import {runNativeProcess} from './process.ts';
import type {DependencyPlan} from './run-project.ts';

export const DEFAULT_DEPS_CACHE_DIR=path.join(PROJECT,'.state','deps');
export const TEMPLATE_MARKER_FILE='template.json';
export const EXCLUDED_NODE_MODULE_CACHES=['.astro','.vite','.vite-temp'] as const;
export const DEPENDENCY_RETRY_DELAYS_MS=[2000,5000,10000] as const;
export const TRANSIENT_FS_ERROR=/\b(?:EEXIST|EPERM|EBUSY|ENOTEMPTY)\b/;
export const EPERM_MKDIR_ERROR=/\bEPERM\b[^\n]*\bmkdir\b|\bmkdir\b[^\n]*\bEPERM\b/i;

export interface DependencyTemplateMarker {
  version:1;
  key:string;
  manager:DependencyPlan['manager'];
  lockfile:string;
  nodeVersion:string;
  managerVersion:string;
  platform:string;
  projectPath?:string;
  createdAt:string;
  verified:boolean;
  attempts:number;
}

export function computeDependencyTemplateKey(input:{
  lockfileName:string;
  lockfileContent:Buffer|string;
  nodeVersion:string;
  managerVersion:string;
  platform?:string;
}):string {
  const hash=createHash('sha256');
  hash.update(input.lockfileName);
  hash.update('\0');
  hash.update(input.lockfileContent);
  hash.update('\0');
  hash.update(input.nodeVersion.trim());
  hash.update('\0');
  hash.update(input.managerVersion.trim());
  hash.update('\0');
  hash.update(input.platform??process.platform);
  return hash.digest('hex');
}

export function probeToolVersion(executable:string,args:string[]):string {
  try{
    const res=spawnSync(executable,args,{encoding:'utf8',windowsHide:true,timeout:10_000});
    if(res.status===0){
      const first=(res.stdout||'').trim().split(/\r?\n/)[0]?.trim();
      if(first)return first;
    }
  }catch{/* fall through */}
  return 'unknown';
}

export function cleanNodeModulesCaches(nodeModulesDir:string):void {
  if(!fs.existsSync(nodeModulesDir))return;
  for(const cache of EXCLUDED_NODE_MODULE_CACHES){
    const target=path.join(nodeModulesDir,cache);
    const stat=fs.lstatSync(target,{throwIfNoEntry:false});
    if(!stat)continue;
    if(stat.isSymbolicLink()||!stat.isDirectory())fs.unlinkSync(target);
    else removeTree(target);
  }
}

function copyTreeFilteredFallback(src:string,dst:string,skipTopLevel:ReadonlySet<string>):void {
  fs.mkdirSync(dst,{recursive:true});
  const walk=(from:string,to:string,depth:number)=>{
    for(const entry of fs.readdirSync(from,{withFileTypes:true})){
      if(depth===0&&skipTopLevel.has(entry.name.toLowerCase()))continue;
      const srcPath=path.join(from,entry.name);
      const dstPath=path.join(to,entry.name);
      const stat=fs.lstatSync(srcPath);
      if(stat.isSymbolicLink())throw new SafeError('LINK_DENIED',t("errors.LINK_DENIED"));
      if(stat.isDirectory()){
        fs.mkdirSync(dstPath,{recursive:true});
        walk(srcPath,dstPath,depth+1);
      }else if(stat.isFile()){
        fs.copyFileSync(srcPath,dstPath);
      }
    }
  };
  walk(src,dst,0);
}

/**
 * Copies a dependency template's `node_modules` into a target directory as real files.
 * Never creates junctions or symlinks so sandboxed agents cannot reach `.state`.
 * Excludes `node_modules/.astro`, `.vite`, and `.vite-temp`.
 */
export async function copyNodeModulesTree(
  src:string,
  dst:string,
  options:{signal?:AbortSignal;useRobocopy?:boolean}={},
):Promise<void> {
  assertUnlinked(src);
  const srcStat=fs.lstatSync(src,{throwIfNoEntry:false});
  if(!srcStat||srcStat.isSymbolicLink()||!srcStat.isDirectory()){
    throw new SafeError('DEPENDENCY_TEMPLATE_INVALID',t("errors.DEPENDENCY_TEMPLATE_INVALID"));
  }
  const parent=path.dirname(dst);
  fs.mkdirSync(parent,{recursive:true});
  assertUnlinked(parent);
  if(fs.lstatSync(dst,{throwIfNoEntry:false}))removeTree(dst);

  const useRobocopy=options.useRobocopy??(process.platform==='win32');
  if(useRobocopy){
    const robocopyExe=path.join(process.env.SystemRoot??'C:\\Windows','System32','robocopy.exe');
    const excludedDirs=EXCLUDED_NODE_MODULE_CACHES.map(name=>path.join(src,name));
    const args=[
      src,
      dst,
      '/E',
      '/COPY:DAT',
      '/R:3',
      '/W:1',
      '/MT',
      '/NFL',
      '/NDL',
      '/NJH',
      '/NJS',
      '/NP',
      '/XD',
      ...excludedDirs,
    ];
    const res=await runNativeProcess({
      executable:robocopyExe,
      args,
      cwd:parent,
      env:{SystemRoot:process.env.SystemRoot??'C:\\Windows',WINDIR:process.env.WINDIR??'C:\\Windows',PATH:path.join(process.env.SystemRoot??'C:\\Windows','System32')},
      signal:options.signal??new AbortController().signal,
      timeoutMs:300_000,
    });
    if(res.failure!==null||res.exitCode===null||res.exitCode>=8){
      if(fs.lstatSync(dst,{throwIfNoEntry:false}))removeTree(dst);
      throw new SafeError('DEPENDENCY_TEMPLATE_COPY_FAILED',t("errors.DEPENDENCY_TEMPLATE_COPY_FAILED", { p0: res.exitCode??res.failure??'?' }));
    }
  }else{
    copyTreeFilteredFallback(src,dst,new Set(EXCLUDED_NODE_MODULE_CACHES));
  }

  cleanNodeModulesCaches(dst);
  const dstStat=fs.lstatSync(dst,{throwIfNoEntry:false});
  if(!dstStat||dstStat.isSymbolicLink()||!dstStat.isDirectory()){
    throw new SafeError('DEPENDENCY_TEMPLATE_COPY_FAILED',t("errors.DEPENDENCY_TEMPLATE_COPY_FAILED.2"));
  }
}

export function readValidDependencyTemplate(depsRoot:string,key:string):DependencyTemplateMarker|null {
  const dir=path.join(depsRoot,key);
  const markerPath=path.join(dir,TEMPLATE_MARKER_FILE);
  const nmPath=path.join(dir,'node_modules');
  const dirStat=fs.lstatSync(dir,{throwIfNoEntry:false});
  const nmStat=fs.lstatSync(nmPath,{throwIfNoEntry:false});
  const markerStat=fs.lstatSync(markerPath,{throwIfNoEntry:false});
  if(!dirStat||dirStat.isSymbolicLink()||!dirStat.isDirectory())return null;
  if(!nmStat||nmStat.isSymbolicLink()||!nmStat.isDirectory())return null;
  if(!markerStat||markerStat.isSymbolicLink()||!markerStat.isFile())return null;
  try{
    const parsed=JSON.parse(fs.readFileSync(markerPath,'utf8')) as DependencyTemplateMarker;
    if(parsed?.version===1&&parsed.key===key&&parsed.verified===true)return parsed;
  }catch{/* invalid marker */}
  return null;
}

export async function saveDependencyTemplate(
  depsRoot:string,
  key:string,
  sourceNodeModules:string,
  marker:DependencyTemplateMarker,
  options:{signal?:AbortSignal;useRobocopy?:boolean}={},
):Promise<void> {
  fs.mkdirSync(depsRoot,{recursive:true});
  assertUnlinked(depsRoot);
  const staging=path.join(depsRoot,`.tmp-${key.slice(0,12)}-${randomBytes(4).toString('hex')}`);
  const finalDir=path.join(depsRoot,key);
  try{
    fs.mkdirSync(staging,{recursive:true});
    await copyNodeModulesTree(sourceNodeModules,path.join(staging,'node_modules'),options);
    fs.writeFileSync(path.join(staging,TEMPLATE_MARKER_FILE),JSON.stringify(marker,null,2)+'\n','utf8');
    if(fs.lstatSync(finalDir,{throwIfNoEntry:false}))removeTree(finalDir);
    fs.renameSync(staging,finalDir);
  }catch(error){
    if(fs.lstatSync(staging,{throwIfNoEntry:false})){
      try{removeTree(staging);}catch{/* ignore cleanup error */}
    }
    throw error;
  }
}

function normalizeProjectKey(projectPath:string):string {
  let resolved=path.resolve(projectPath);
  try{resolved=fs.realpathSync.native(resolved);}catch{/* keep resolved */}
  return process.platform==='win32'?resolved.toLowerCase():resolved;
}

export function clearDependencyTemplates(options:{depsRoot?:string;project?:string}={}):{removed:number;kept:number;removedKeys:string[]} {
  const depsRoot=path.resolve(options.depsRoot??DEFAULT_DEPS_CACHE_DIR);
  if(!fs.existsSync(depsRoot))return {removed:0,kept:0,removedKeys:[]};
  assertUnlinked(depsRoot);
  const targetProject=options.project?normalizeProjectKey(options.project):null;
  let removed=0,kept=0;
  const removedKeys:string[]=[];
  for(const entry of fs.readdirSync(depsRoot,{withFileTypes:true})){
    const full=path.join(depsRoot,entry.name);
    if(!targetProject){
      if(entry.isDirectory())removeTree(full);
      else fs.unlinkSync(full);
      removed++;
      removedKeys.push(entry.name);
      continue;
    }
    if(entry.name.startsWith('.tmp-')){
      if(entry.isDirectory())removeTree(full);
      else fs.unlinkSync(full);
      continue;
    }
    if(!entry.isDirectory()){kept++;continue;}
    const markerPath=path.join(full,TEMPLATE_MARKER_FILE);
    let matches=false;
    try{
      const marker=JSON.parse(fs.readFileSync(markerPath,'utf8')) as DependencyTemplateMarker;
      if(marker.projectPath&&normalizeProjectKey(marker.projectPath)===targetProject){
        matches=true;
      }
    }catch{/* ignore unreadable marker */}
    if(matches){
      removeTree(full);
      removed++;
      removedKeys.push(entry.name);
    }else{
      kept++;
    }
  }
  return {removed,kept,removedKeys};
}

export function defenderExclusionHint(attempts:{outputTail?:string}[],projectRoot:string=PROJECT):string|undefined {
  const hasEpermMkdir=attempts.some(a=>typeof a.outputTail==='string'&&(/\bEPERM\b/i.test(a.outputTail)&&/\bmkdir\b/i.test(a.outputTail)));
  if(!hasEpermMkdir)return undefined;
  const runsDir=path.join(projectRoot,'runs');
  const stateDir=path.join(projectRoot,'.state');
  return t("depsTemplate.1", { p0: runsDir, p1: stateDir });
}
