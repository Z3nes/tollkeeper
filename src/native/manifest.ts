// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * The Host's own view of a workspace: what is actually on disk, read by the Host, never a list reported by an agent.
 *
 * A manifest names every regular file with its hash and separately reports everything that must not be in a workspace
 * a session has touched: links and junctions (never followed), other special entries, files with more than one hard
 * link, and files that changed while they were being read. The root .git directory is not listed as files; its whole
 * content is reduced to one state hash so that any change to it is detectable without trusting git.
 *
 * Limits of this module, stated rather than assumed away: reparse points other than symbolic links and junctions are
 * not distinguishable through Node and are read as ordinary entries; alternate data streams are not enumerated; and a
 * manifest is a point-in-time reading, so the caller must build it only after the session's process tree is gone.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {SafeError} from '../security.ts';
import type {RepoFile} from '../repository/types.ts';

export interface ManifestLimits {maxFiles:number;maxBytes:number;maxDepth:number;}
export const DEFAULT_MANIFEST_LIMITS:ManifestLimits={maxFiles:200000,maxBytes:4*1024*1024*1024,maxDepth:64};
export interface WorkspaceManifest {
  files:RepoFile[];totalBytes:number;
  /** Hash over every file of the root .git directory, or null when there is none. */
  gitState:string|null;
  /** Workspace-relative paths. Any entry here makes the workspace unacceptable. */
  links:string[];special:string[];hardLinked:string[];unstable:string[];
  /** True when the root itself resolves to a different spelling (short name, case alias or a link in an ancestor). */
  rootAliased:boolean;
  dependencyState?:string;
  protectedFiles?:string[];
  excludedSecrets?:string[];
}
export type ManifestPolicy=(relative:string,entry:fs.Stats)=>'ignore'|'dependency'|'secret'|'source';
export const manifestClean=(m:WorkspaceManifest)=>!m.links.length&&!m.special.length&&!m.hardLinked.length&&!m.unstable.length&&!m.rootAliased;

export function hashFile(file:string,classify=false):{sha256:string;bytes:number;binary:boolean} {
  const hash=createHash('sha256'),fd=fs.openSync(file,'r'),buffer=Buffer.allocUnsafe(1024*1024);let bytes=0;
  const decoder=classify?new TextDecoder('utf-8',{fatal:true}):null;
  let binary=false;
  const inspect=(chunk:Buffer,stream:boolean)=>{
    if(!decoder||binary)return;
    try{binary=/[\x00-\x08\x0e-\x1f]/.test(decoder.decode(chunk,{stream}));}catch{binary=true;}
  };
  try{
    for(;;){
      const n=fs.readSync(fd,buffer,0,buffer.length,null);
      if(!n)break;
      const chunk=buffer.subarray(0,n);hash.update(chunk);bytes+=n;inspect(chunk,true);
    }
    inspect(buffer.subarray(0,0),false);
  }finally{fs.closeSync(fd);}
  return {sha256:hash.digest('hex'),bytes,binary};
}
export function buildManifest(root:string,limits:ManifestLimits=DEFAULT_MANIFEST_LIMITS,policy?:ManifestPolicy):WorkspaceManifest {
  const base=path.resolve(root);
  let stat:fs.Stats;try{stat=fs.lstatSync(base);}catch{throw new SafeError('MANIFEST_ROOT_INVALID',t("errors.MANIFEST_ROOT_INVALID"));}
  if(stat.isSymbolicLink()||!stat.isDirectory())throw new SafeError('MANIFEST_ROOT_INVALID',t("errors.MANIFEST_ROOT_INVALID.2"));
  const manifest:WorkspaceManifest={files:[],totalBytes:0,gitState:null,links:[],special:[],hardLinked:[],unstable:[],rootAliased:false};
  // The names used below come from directory listings, so they are the on-disk spellings. The root is given by the caller.
  try{manifest.rootAliased=fs.realpathSync.native(base)!==base;}catch{manifest.rootAliased=true;}
  let count=0,dependencyCount=0,dependencyBytes=0;
  const git:Record<string,string>={},dependencies=policy?createHash('sha256'):null;
  if(policy){manifest.protectedFiles=[];manifest.excludedSecrets=[];}
  const walk=(directory:string,relative:string,depth:number,intoGit:boolean)=>{
    if(depth>limits.maxDepth)throw new SafeError('MANIFEST_LIMIT',t("errors.MANIFEST_LIMIT"));
    // Sorted by code unit so the manifest does not depend on directory enumeration order.
    for(const entry of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      const full=path.join(directory,entry.name),rel=relative?relative+'/'+entry.name:entry.name;
      const before=fs.lstatSync(full);
      const category=policy?.(rel,before)??'source';
      if(category==='ignore')continue;
      if(category==='secret'){manifest.excludedSecrets!.push(rel);continue;}
      if(before.isSymbolicLink()){manifest.links.push(rel);continue;}
      if(category==='dependency'){
        if(++dependencyCount>DEFAULT_MANIFEST_LIMITS.maxFiles)
          throw new SafeError('MANIFEST_LIMIT',t("errors.MANIFEST_LIMIT.2"));
        if(before.isDirectory())dependencies!.update(JSON.stringify([rel,'directory']));
      }
      if(before.isDirectory()){
        if(!intoGit&&relative===''&&entry.name.toLowerCase()==='.git'){walk(full,rel,depth+1,true);continue;}
        walk(full,rel,depth+1,intoGit);continue;
      }
      if(!before.isFile()){manifest.special.push(rel);continue;}
      if(category!=='dependency'&&++count>limits.maxFiles)throw new SafeError('MANIFEST_LIMIT',t("errors.MANIFEST_LIMIT.3"));
      if(before.nlink>1&&!intoGit)manifest.hardLinked.push(rel);
      const {sha256,bytes,binary}=hashFile(full,!!policy&&!intoGit&&category==='source'&&before.size<=5_000_000),after=fs.lstatSync(full);
      if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||bytes!==after.size||after.isSymbolicLink())manifest.unstable.push(rel);
      if(category==='dependency'){
        dependencyBytes+=bytes;
        if(dependencyBytes>DEFAULT_MANIFEST_LIMITS.maxBytes)throw new SafeError('MANIFEST_LIMIT',t("errors.MANIFEST_LIMIT.4"));
        dependencies!.update(JSON.stringify([rel,sha256]));continue;
      }
      if(policy&&!intoGit&&(binary||bytes>5_000_000))manifest.protectedFiles!.push(rel);
      manifest.totalBytes+=bytes;
      if(manifest.totalBytes>limits.maxBytes)throw new SafeError('MANIFEST_LIMIT',t("errors.MANIFEST_LIMIT.5"));
      if(intoGit)git[rel]=sha256;else manifest.files.push({path:rel,sha256,bytes});
    }
  };
  walk(base,'',0,false);
  if(fs.existsSync(path.join(base,'.git')))manifest.gitState=createHash('sha256').update(JSON.stringify(git)).digest('hex');
  if(dependencies)manifest.dependencyState=dependencies.digest('hex');
  return manifest;
}
/** What Windows reports while another process (a scanner, an indexer) briefly holds an entry open without sharing delete. */
const TRANSIENT_REMOVAL=new Set(['EPERM','EACCES','EBUSY','ENOTEMPTY']);
const pause=(ms:number)=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);};
/**
 * Removes a tree the Host owns without ever following a link out of it.
 *
 * Measured on Node 24.14.0 / Windows 11: while another process holds a file of the tree open without FILE_SHARE_DELETE,
 * fs.rmSync fails within a millisecond with "EPERM, Permission denied" and does not apply its own maxRetries to that
 * error. So the retry is the Host's: links are removed again and removal is repeated with backoff until `retryMs` has
 * passed, then the last error is thrown. Any other error is thrown at once.
 */
export function removeTree(root:string,options:{retryMs?:number}={}):void {
  const unlink=(directory:string)=>{
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
      const full=path.join(directory,entry.name);
      if(entry.isSymbolicLink()){try{fs.unlinkSync(full);}catch{try{fs.rmdirSync(full);}catch{}}}
      else if(entry.isDirectory())unlink(full);
    }
  };
  const deadline=Date.now()+(options.retryMs??10_000);
  for(let delay=20;;delay=Math.min(delay*2,500)){
    if(!fs.existsSync(root))return;
    if(fs.lstatSync(root).isSymbolicLink())throw new SafeError('LINK_DENIED',t("errors.LINK_DENIED.2"));
    try{unlink(root);fs.rmSync(root,{recursive:true,force:true});return;}
    catch(e){if(!TRANSIENT_REMOVAL.has((e as NodeJS.ErrnoException).code??'')||Date.now()+delay>deadline)throw e;pause(delay);}
  }
}
