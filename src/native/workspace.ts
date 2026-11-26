// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Disposable workspaces. A session never works in the original repository: the Host builds an isolated copy, gives it a
 * baseline, and throws it away afterwards. The original is only ever read, and Git is never initialized in it.
 *
 *   clean Git repository  -> `git clone --no-hardlinks` (history is available to the agent; no hooks or local config come along)
 *   dirty tree or no Git  -> file-by-file copy of the working tree (links are refused), then a baseline repository in the copy
 *
 * Either way the copy ends up with a .git directory created by the Host before any session starts, which the sandbox
 * then keeps read-only, and with a Host manifest of exactly what the session was given.
 */
import fs from 'node:fs';
import path from 'node:path';
import {SafeError,assertUnlinked,inside} from '../security.ts';
import {runNativeProcess} from './process.ts';
import {SCRATCH_DIRECTORIES} from './sandbox-profile.ts';
import {buildManifest,manifestClean,removeTree,DEFAULT_MANIFEST_LIMITS} from './manifest.ts';
import type {ManifestLimits,WorkspaceManifest} from './manifest.ts';
import {buildRunManifest} from './run-project.ts';
import type {ProjectProfile} from './ue5.ts';

export type SourceState='git-clean'|'git-dirty'|'no-git';
export interface PrepareOptions {
  /** The original repository. Read only. */
  source:string;
  /** Host-owned directory for this run. Must not exist yet. Holds workspace/ and scratch/. */
  runRoot:string;
  /** Host Git executable, or null when Git is not installed (then no baseline repository is created). */
  git:string|null;
  /** Ignored or untracked top-level entries to carry into a clone, for example a prepared dependency directory. */
  carry?:string[];
  /** Top-level names never copied in snapshot mode. `.git` is always excluded. */
  exclude?:string[];
  limits?:ManifestLimits;signal?:AbortSignal;
  realProject?:boolean;
  profile?:ProjectProfile;
}
export interface PreparedWorkspace {
  runRoot:string;workspace:string;scratch:string;mode:'clone'|'snapshot';sourceState:SourceState;
  /** What the session was given. Later manifests are compared against this one. */
  baseline:WorkspaceManifest;hasRepository:boolean;
  /** Idempotent. Removes the whole run directory without following links. */
  dispose:()=>void;
}
const fail=(code:string,message:string)=>new SafeError(code,message);
const NAME=/^[^\\/:*?"<>|\x00-\x1f]{1,120}$/;

/** Copies regular files and directories only. Any link or special entry stops the copy: nothing is silently skipped. */
export function copyTree(from:string,to:string,skip:(relative:string)=>boolean,limits:ManifestLimits):void {
  let files=0,bytes=0;
  const walk=(source:string,target:string,relative:string,depth:number)=>{
    if(depth>limits.maxDepth)throw fail('WORKSPACE_LIMIT',t("workspace.1"));
    fs.mkdirSync(target,{recursive:true});
    for(const entry of fs.readdirSync(source,{withFileTypes:true})){
      const rel=relative?relative+'/'+entry.name:entry.name;if(skip(rel))continue;
      const s=path.join(source,entry.name),dst=path.join(target,entry.name),stat=fs.lstatSync(s);
      if(stat.isSymbolicLink())throw fail('WORKSPACE_LINK_DENIED',t("workspace.2"));
      if(stat.isDirectory()){walk(s,dst,rel,depth+1);continue;}
      if(!stat.isFile())throw fail('WORKSPACE_LINK_DENIED',t("workspace.3"));
      if(++files>limits.maxFiles||(bytes+=stat.size)>limits.maxBytes)throw fail('WORKSPACE_LIMIT',t("workspace.4"));
      // COPYFILE_EXCL: the target is new; an existing file would mean the run directory was not ours alone.
      fs.copyFileSync(s,dst,fs.constants.COPYFILE_EXCL);
    }
  };
  walk(from,to,'',0);
}
export async function prepareWorkspace(options:PrepareOptions):Promise<PreparedWorkspace> {
  const limits=options.limits??DEFAULT_MANIFEST_LIMITS,signal=options.signal??new AbortController().signal;
  const source=path.resolve(options.source),runRoot=path.resolve(options.runRoot);
  let sourceStat:fs.Stats;try{sourceStat=fs.lstatSync(source);}catch{throw fail('WORKSPACE_SOURCE_INVALID',t("workspace.5"));}
  if(sourceStat.isSymbolicLink()||!sourceStat.isDirectory())throw fail('WORKSPACE_SOURCE_INVALID',t("workspace.6"));
  assertUnlinked(source);
  if(inside(source,runRoot)||inside(runRoot,source))throw fail('WORKSPACE_OVERLAP',t("workspace.7"));
  if(fs.existsSync(runRoot))throw fail('WORKSPACE_EXISTS',t("workspace.8"));
  for(const name of [...(options.carry??[]),...(options.exclude??[])])if(!NAME.test(name)||name==='.'||name==='..'||name.toLowerCase()==='.git')throw fail('WORKSPACE_OPTION_INVALID',t("workspace.9"));
  fs.mkdirSync(path.dirname(runRoot),{recursive:true});assertUnlinked(path.dirname(runRoot));fs.mkdirSync(runRoot);
  const workspace=path.join(runRoot,'workspace'),scratch=path.join(runRoot,'scratch');
  let disposed=false;const dispose=()=>{if(disposed)return;disposed=true;removeTree(runRoot);};
  try{
    for(const d of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(scratch,d),{recursive:true});
    const win=process.env.SystemRoot??'C:\\Windows',hostHome=path.join(scratch,'host');fs.mkdirSync(hostHome);
    // Host-side Git: no system or user configuration, no prompts, and no optional locks so a status never rewrites the original index.
    const gitEnv:NodeJS.ProcessEnv={SystemRoot:win,WINDIR:win,PATH:path.join(win,'System32'),TEMP:hostHome,TMP:hostHome,USERPROFILE:hostHome,HOME:hostHome,NO_COLOR:'1',
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'};
    const git=async(cwd:string,...args:string[])=>{
      const r=await runNativeProcess({executable:options.git!,args:['-c','core.autocrlf=false','-c','core.symlinks=false','-c','commit.gpgsign=false','-c','user.name=host','-c','user.email=host@local',...args],
        cwd,env:gitEnv,signal,timeoutMs:120000,keepStdout:true,maxBytes:32*1024*1024});
      return {ok:r.exitCode===0&&r.failure===null,stdout:r.stdout};
    };
    const dotGit=path.join(source,'.git');let sourceState:SourceState='no-git';
    if(fs.existsSync(dotGit)){
      if(fs.lstatSync(dotGit).isSymbolicLink())throw fail('WORKSPACE_LINK_DENIED',t("workspace.10"));
      sourceState='git-dirty';
      if(options.git&&fs.lstatSync(dotGit).isDirectory()){
        const status=await git(source,'--no-optional-locks','status','--porcelain','--untracked-files=normal');
        if(status.ok&&status.stdout.trim()==='')sourceState='git-clean';
      }
    }
    let mode:'clone'|'snapshot';
    if(sourceState==='git-clean'){
      mode='clone';
      if(!(await git(runRoot,'clone','--no-hardlinks','--quiet','--',source,workspace)).ok)throw fail('WORKSPACE_CLONE_FAILED',t("workspace.11"));
      // The copy must not point back at the original.
      await git(workspace,'remote','remove','origin');
      for(const name of options.carry??[]){
        const from=path.join(source,name);if(!fs.existsSync(from))continue;
        if(fs.existsSync(path.join(workspace,name)))throw fail('WORKSPACE_OPTION_INVALID',t("workspace.12"));
        const stat=fs.lstatSync(from);if(stat.isSymbolicLink())throw fail('WORKSPACE_LINK_DENIED',t("workspace.13"));
        if(stat.isDirectory())copyTree(from,path.join(workspace,name),()=>false,limits);else if(stat.isFile())fs.copyFileSync(from,path.join(workspace,name),fs.constants.COPYFILE_EXCL);
      }
    }else{
      mode='snapshot';
      const excluded=new Set(['.git',...(options.exclude??[])].map(n=>n.toLowerCase()));
      copyTree(source,workspace,relative=>!relative.includes('/')&&excluded.has(relative.toLowerCase()),limits);
      if(options.git)for(const args of [['init','-q'],['add','-A'],['commit','-q','--allow-empty','-m','baseline']])
        if(!(await git(workspace,...args)).ok)throw fail('WORKSPACE_BASELINE_FAILED',t("workspace.14"));
    }
    const baseline=options.realProject?buildRunManifest(workspace,options.profile):buildManifest(workspace,limits);
    if(!manifestClean(baseline))throw fail('WORKSPACE_UNSAFE',t("workspace.15"));
    return {runRoot,workspace,scratch,mode,sourceState,baseline,hasRepository:baseline.gitState!==null,dispose};
  }catch(e){dispose();throw e;}
}
