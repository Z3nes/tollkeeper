// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {assertUnlinked,SafeError,inside} from '../security.ts';
import type {Change} from './changes.ts';
import type {Ue5Project} from './ue5.ts';
import {windowsAliasProblem} from './path-policy.ts';

export const UE5_HOST_SOURCE_DENIED='UE5_HOST_SOURCE_DENIED';
export const UE5_HOST_BUILD_NOTICE=t("ue5HostPolicy.1");

export function isUe5DirectoryDenial(output:string,engineRoot:string):boolean {
  const engineSource=path.win32.join(engineRoot,'Engine','Source').toLowerCase();
  const lines=output.replaceAll('/','\\').toLowerCase().split(/\r?\n/);
  return lines.some(line=>line.includes('unauthorizedaccessexception')&&
    ["'"+engineSource+"'",'"'+engineSource+'"'].some(name=>line.includes(name)))&&
    lines.some(line=>line.includes('set_currentdirectorycore'))&&lines.some(line=>line.includes('unrealbuildtool.unrealbuildtool.main'));
}

const externalPath=()=>t("ue5HostPolicy.2");

function replaceUnquotedDrivePaths(line:string,isAllowed:(candidate:string)=>boolean):string {
  let result='',cursor=0;
  for(const match of line.matchAll(/(?:^|[\s"'=(,;])([A-Za-z]:[\\/])/g)){
    const start=match.index+match[0].length-match[1].length;
    if(start<cursor)continue;
    let end=start+3;
    while(end<line.length&&!/["'<>|?*;,:()[\]\r\n]/.test(line[end])){
      if(/\s/.test(line[end])&&/^[A-Za-z]:[\\/]/.test(line.slice(end+1,end+4)))break;
      end++;
    }
    const raw=line.slice(start,end);
    const lastSep=Math.max(raw.lastIndexOf('\\'),raw.lastIndexOf('/'));
    const spaceAfterLastSep=raw.slice(lastSep+1).search(/\s/);
    const candidateEnd=spaceAfterLastSep===-1?end:start+lastSep+1+spaceAfterLastSep;
    const candidate=line.slice(start,candidateEnd);
    result+=line.slice(cursor,start)+(isAllowed(candidate)?candidate:externalPath());
    cursor=candidateEnd;
  }
  return result+line.slice(cursor);
}

export function ue5SanitizeOutputLine(roots:string[]):(line:string)=>string {
  const allowed=roots.map(root=>path.win32.normalize(root).replace(/[\\/]$/,'').toLowerCase());
  const isAllowedDrivePath=(candidate:string)=>{
    const normalized=candidate.replaceAll('/','\\').toLowerCase();
    if(/(?:^|\\)\.\.(?:\\|$)/.test(normalized))return false;
    return allowed.some(root=>normalized.startsWith(root)&&/^(?:$|\\)/.test(normalized.slice(root.length)));
  };
  return line=>{
    let out=line.replace(/(["'])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|(?:\.\.[\\/])+|\\|\/[^"'\r\n/]+\/)[^"'\r\n]*)\1/g,(full,quote:string,inner:string)=>
      /^[A-Za-z]:[\\/]/.test(inner)&&isAllowedDrivePath(inner)?full:quote+externalPath()+quote);
    out=replaceUnquotedDrivePaths(out,isAllowedDrivePath);
    out=out.replace(/(^|[\s"'=(,;])\\\\[^\s"'<>|?*;,:()[\]]+/g,'$1'+externalPath());
    out=out.replace(/(^|[\s"'=(,;])~[\\/][^\s"'<>|?*;,:()[\]]*/g,'$1'+externalPath());
    out=out.replace(/(^|[\s"'=(,;])(?:\.\.[\\/])+[^\s"'<>|?*;,:()[\]]*/g,'$1'+externalPath());
    out=out.replace(/(^|[\s"'=(,;])[A-Za-z]:[^\s\\/"'<>|?*;,:()[\]]+/g,'$1'+externalPath());
    out=out.replace(/(^|[\s"'=(,;])(?:\\[^\s"'<>|?*;,:()[\]]+|\/[^\s"'<>|?*;,:()[\]/]+\/[^\s"'<>|?*;,:()[\]]*)/g,'$1'+externalPath());
    return out;
  };
}

const CPP_FILE=/\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|inc|ipp|ixx|cppm)$/i;
const HEADER_TOKEN=/^("([^"\r\n]+)"|<([^>\r\n]+)>)/;
type Rejection={line:number;reason:'source-type'|'directive'|'path'|'linker'};

function headerNames(directive:string,args:string):string[]|null {
  const first=HEADER_TOKEN.exec(args.trimStart());
  if(!first)return null;
  const a=first[2]??first[3];
  // MSVC #import accepts attributes after the first header token.
  const rest=args.trimStart().slice(first[0].length).trim();
  if(directive==='import')return [a];
  if(directive!=='include_alias')return rest?null:[a];
  if(!rest.startsWith(','))return null;
  const second=HEADER_TOKEN.exec(rest.slice(1).trimStart());
  return second&&rest.slice(1).trimStart().slice(second[0].length).trim()===')'?[a,second[2]??second[3]]:null;
}

export function scanUe5Source(source:string,file:string,sourceRoot:string,includeRoots:string[]):Rejection|null {
  const win=path.win32;
  const roots=[sourceRoot,...includeRoots];
  const safeHeader=(header:string)=>{
    // Windows folds trailing dots/spaces in path segments. Reject aliases before resolving dot segments.
    if(/[:<>|?*\x00-\x1f]|^[\\/]|[\\/]{2}/.test(header))return false;
    const segments=header.split(/[\\/]/);
    if(segments.some(segment=>segment!=='.'&&segment!=='..'&&(/[ .]$/.test(segment)||windowsAliasProblem(segment))))return false;
    const resolved=win.resolve(win.dirname(file),header);
    return roots.some(root=>{const rel=win.relative(root,resolved);return rel!=='..'&&!rel.startsWith('..\\')&&!win.isAbsolute(rel);});
  };
  const normalized=source.replace(/^\uFEFF/,'').replaceAll('??=','#').replaceAll('??/','\\')
    .replace(/\\[ \t]*\r?\n/g,'').replace(/\r\n?/g,'\n');
  // Remove comments while preserving header names, strings and original logical line breaks.
  const text=normalized.replace(/("(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (matched,literal:string|undefined)=>literal??matched.replace(/[^\n]+/g,' '));
  for(const [index,line] of text.split('\n').entries()){
    const hit=/^\s*(?:#|%:)\s*(include_next|include|import|embed|pragma)\b(.*)$/i.exec(line);
    if(/\b(?:__pragma|_Pragma)\b/.test(line))return {line:index+1,reason:'linker'};
    if(!hit)continue;
    let directive=hit[1].toLowerCase(),args=hit[2];
    if(directive==='pragma'){
      if(/^\s*comment\b/i.test(args))return {line:index+1,reason:'linker'};
      if(!/^\s*include_alias\b/i.test(args))continue;
      const alias=/^\s*include_alias\s*\(/i.exec(args);
      if(!alias)return {line:index+1,reason:'directive'};
      directive='include_alias';args=args.slice(alias[0].length);
    }
    const names=headerNames(directive,args);
    if(!names)return {line:index+1,reason:'directive'};
    if(names.some(name=>!safeHeader(name)))return {line:index+1,reason:'path'};
  }
  return null;
}

export function checkUe5HostSources(workspace:string,project:Ue5Project,changed:Change[]):string|null {
  const source=path.join(workspace,'Source'),includes=[path.join(project.engineRoot,'Engine','Source'),
    path.join(project.msvcRoot,'include'),path.join(project.sdkRoot,'Include',project.sdkVersion)];
  for(const change of changed){
    if(change.kind==='delete')continue;
    const full=path.join(workspace,change.path);
    if(!inside(source,full)||!CPP_FILE.test(full))return change.path;
    const file=fs.readFileSync(full);
    if(file.includes(0))return change.path;
    let text:string;
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(file);}catch{return change.path;}
    const bad=scanUe5Source(text,full,source,includes);
    if(bad)return change.path+'('+bad.line+')';
  }
  return null;
}

export function assertInstalledUe5HostBuild(project:Ue5Project):void {
  const engine=path.join(project.engineRoot,'Engine');
  const file=(relative:string)=>fs.statSync(path.join(engine,relative),{throwIfNoEntry:false})?.isFile()===true;
  if(project.association!=='5.7'||!file('Build/InstalledBuild.txt')||!file('Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll')||
    file('Build/BatchFiles/BuildUBT.bat'))
    throw new SafeError('UE5_HOST_ENGINE_UNSUPPORTED',t("errors.UE5_HOST_ENGINE_UNSUPPORTED"));
  assertUnlinked(project.buildBat);
  assertUnlinked(path.join(engine,'Binaries','DotNET','UnrealBuildTool','UnrealBuildTool.dll'));
}
