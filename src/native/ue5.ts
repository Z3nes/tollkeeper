// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {inside,SafeError} from '../security.ts';
import {PROJECT} from '../config.ts';

export type ProjectProfile='npm'|'ue5';
export const UE5_BUILD_TIMEOUT_MS=45*60_000;
export const UE5_PROTECTED_PATHS=['Config/**','**/*.Build.cs','**/*.Target.cs','*.uproject','Plugins/**','AGENTS.md','Content/**','Binaries/**'];
const EXCLUDED=new Set(['content','binaries','intermediate','saved','deriveddatacache','.vs','.git','assets','design','docs','tools']);
const GENERATED=new Set(['binaries','intermediate','saved','deriveddatacache','.vs']);
const VERSION=/^\d+(?:\.\d+){1,3}$/;
const batchPath=(value:string)=>!/["%!&|<>^\x00-\x1f]/.test(value);
export function assertUe5BuildPaths(...paths:string[]):void {
  if(paths.some(value=>!batchPath(value)))throw new SafeError('UE5_BUILD_PATH',t("errors.UE5_BUILD_PATH"));
}

export interface Ue5Toolchain {
  compiler:'VisualStudio2022'|'VisualStudio2026';
  vsVersion:string;
  msvcFamily:string;
  msvcVersion:string;
  msvcRoot:string;
  sdkVersion:string;
  sdkRoot:string;
}
export interface Ue5Project extends Ue5Toolchain {
  projectFile:string;
  association:string;
  engineRoot:string;
  engineVersion:string;
  buildBat:string;
  engineSource:'config'|'registry'|'launcher'|'default';
}

function projectFiles(root:string):string[] {
  return fs.readdirSync(root,{withFileTypes:true})
    .filter(entry=>entry.isFile()&&/\.uproject$/i.test(entry.name)).map(entry=>entry.name);
}

export function detectProjectProfile(root:string,override?:ProjectProfile):ProjectProfile {
  return override??(projectFiles(root).length===1?'ue5':'npm');
}

function pluginHasSource(directory:string):boolean {
  return fs.readdirSync(directory,{withFileTypes:true})
    .some(entry=>entry.name.toLowerCase()==='source'&&(entry.isDirectory()||entry.isSymbolicLink()));
}

export function ue5CopyPolicy(root:string) {
  const binaryPlugins=new Set<string>();
  const plugins=fs.readdirSync(root,{withFileTypes:true}).find(entry=>entry.isDirectory()&&entry.name.toLowerCase()==='plugins');
  if(plugins){
    for(const entry of fs.readdirSync(path.join(root,plugins.name),{withFileTypes:true})){
      if(entry.isDirectory()&&!pluginHasSource(path.join(root,plugins.name,entry.name)))binaryPlugins.add(entry.name.toLowerCase());
    }
  }
  return (relative:string,directory:boolean):boolean=>{
    const parts=relative.toLowerCase().split('/'),[top,plugin,component]=parts,name=parts.at(-1)!;
    if(name.endsWith('.sln'))return false;
    if(parts.length===1)return directory?['source','config','plugins'].includes(top):top==='agents.md'||top.endsWith('.uproject');
    const binaryPluginDir=top==='plugins'&&component==='binaries'&&binaryPlugins.has(plugin);
    if(parts.some((part,index)=>EXCLUDED.has(part)&&!(binaryPluginDir&&index===2)))return false;
    if(top==='source'||top==='config')return true;
    if(top!=='plugins')return false;
    if(parts.length===2)return directory;
    if(parts.length===3&&name.endsWith('.uplugin'))return !directory;
    return ['source','config'].includes(component)||binaryPluginDir;
  };
}

export function ue5GeneratedPath(root:string,relative:string):boolean {
  const parts=relative.split('/'),[top,,component]=parts.map(part=>part.toLowerCase());
  if(GENERATED.has(top))return true;
  if(top!=='plugins'||parts.length!==3||!GENERATED.has(component))return false;
  return component!=='binaries'||pluginHasSource(path.join(root,parts[0],parts[1]));
}

const registryKey=(version:string)=>'HKLM\\SOFTWARE\\EpicGames\\Unreal Engine\\'+version;
const sdkKey='HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots';
const sdkFallbackKey='HKLM\\SOFTWARE\\Microsoft\\Microsoft SDKs\\Windows\\v10.0';

export interface Ue5Discovery {
  registry:(key:string,value:string,view:32|64)=>string|undefined;
  programData?:string;
  vswhere:()=>string;
  compilerVersion:(file:string)=>string|undefined;
}

function windowsDiscovery(cwd:string):Ue5Discovery {
  const win=process.env.SystemRoot??'C:\\Windows',system=path.join(win,'System32');
  const programFiles=process.env['ProgramFiles(x86)']??process.env.ProgramFiles;
  const run=(exe:string,args:string[])=>{
    const result=spawnSync(exe,args,{cwd,encoding:'utf8',windowsHide:true,timeout:15_000,maxBuffer:1024*1024,
      env:{SystemRoot:win,WINDIR:win,PATH:system}});
    return result.status===0?result.stdout.trim():'';
  };
  return {
    programData:process.env.ProgramData,
    registry:(key,value,view)=>run(path.join(system,'reg.exe'),['query',key,'/v',value,'/reg:'+view])
      .split(/\r?\n/).find(line=>line.trimStart().startsWith(value+' '))?.match(/\sREG_(?:EXPAND_)?SZ\s+(.+)$/)?.[1].trim(),
    vswhere:()=>programFiles?run(path.join(programFiles,'Microsoft Visual Studio','Installer','vswhere.exe'),
      ['-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-format','json','-utf8']):'',
    compilerVersion:file=>run(path.join(system,'WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',
      "([Diagnostics.FileVersionInfo]::GetVersionInfo('"+file.replaceAll("'","''")+"')).ProductVersion"])||undefined,
  };
}

function readJson<T>(file:string):T|null {
  try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')) as T;}catch{return null;}
}
const isFile=(file:string)=>fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true;
const listDirectories=(root:string)=>fs.existsSync(root)?fs.readdirSync(root,{withFileTypes:true})
  .filter(entry=>entry.isDirectory()).map(entry=>entry.name):[];
const realDirectory=(root:unknown):string|null=>{
  if(typeof root!=='string'||!path.isAbsolute(root))return null;
  try{
    const real=fs.realpathSync.native(root);
    return real!==path.parse(real).root&&fs.statSync(real).isDirectory()?real:null;
  }catch{return null;}
};
const overlaps=(a:string,b:string)=>inside(a,b)||inside(b,a);
const unsafeRoot=(root:string,original:string)=>overlaps(root,original)||overlaps(root,PROJECT)||inside(root,os.homedir());
const compareVersions=(a:string,b:string)=>a.localeCompare(b,'en',{numeric:true});
const inRange=(version:string,range:string)=>{
  const [min,max=min]=range.split('-');
  return compareVersions(version,min)>=0&&compareVersions(version,max)<=0;
};

interface WindowsSdkPolicy {
  MainVersion?:string;MinVersion?:string;MaxVersion?:string;
  MinimumVisualCppVersion?:string;PreferredVisualCppVersions?:string[];BannedVisualCppVersions?:string[];
  MinimumVisualStudio2022Version?:string;MinimumVisualStudio2026Version?:string;
}

function discoverUe5Toolchain(engineRoot:string,discovery:Ue5Discovery,projectRoot:string):Ue5Toolchain {
  const policy=readJson<WindowsSdkPolicy>(path.join(engineRoot,'Engine','Config','Windows','Windows_SDK.json'));
  const preferred=policy?.PreferredVisualCppVersions??[];
  const banned=policy?.BannedVisualCppVersions??[];
  const minMsvc=policy?.MinimumVisualCppVersion??'14.38.33130';
  const rank=(family:string)=>{
    const index=preferred.findIndex(range=>inRange(family,range));
    return index===-1?preferred.length:index;
  };
  type VsInstance={installationPath?:unknown;installationVersion?:unknown;isComplete?:boolean};
  let installs:VsInstance[];
  try{installs=JSON.parse(discovery.vswhere().replace(/^\uFEFF/,''));}catch{installs=[];}
  const candidates:Omit<Ue5Toolchain,'sdkVersion'|'sdkRoot'>[]=[];
  for(const instance of Array.isArray(installs)?installs:[]){
    const root=realDirectory(instance?.installationPath),vsVersion=instance?.installationVersion;
    if(!root||unsafeRoot(root,projectRoot)||typeof vsVersion!=='string'||!VERSION.test(vsVersion)||instance.isComplete===false)continue;
    const compiler=compareVersions(vsVersion,policy?.MinimumVisualStudio2026Version??'18.0')>=0?'VisualStudio2026':'VisualStudio2022';
    if(compareVersions(vsVersion,policy?.MinimumVisualStudio2022Version??'17.8')<0)continue;
    const tools=realDirectory(path.join(root,'VC','Tools','MSVC'));
    if(!tools||!inside(root,tools))continue;
    for(const msvcFamily of listDirectories(tools).filter(version=>VERSION.test(version))){
      const msvcRoot=realDirectory(path.join(tools,msvcFamily));
      if(!msvcRoot||path.dirname(msvcRoot)!==tools)continue;
      const compilerFile=path.join(msvcRoot,'bin','Hostx64','x64','cl.exe');
      if(!isFile(compilerFile)||!isFile(path.join(path.dirname(compilerFile),'link.exe')))continue;
      const msvcVersion=discovery.compilerVersion(compilerFile)?.match(/^\d+\.\d+\.\d+/)?.[0];
      if(!msvcVersion||compareVersions(msvcVersion,minMsvc)<0||banned.some(range=>inRange(msvcVersion,range)))continue;
      candidates.push({compiler,vsVersion,msvcFamily,msvcVersion,msvcRoot});
    }
  }
  candidates.sort((a,b)=>rank(a.msvcFamily)-rank(b.msvcFamily)||compareVersions(b.msvcVersion,a.msvcVersion));
  const msvc=candidates[0];
  if(!msvc)throw new SafeError('UE5_MSVC_MISSING',t("errors.UE5_MSVC_MISSING"));
  const sdkRoots=[...new Set([discovery.registry(sdkKey,'KitsRoot10',32),discovery.registry(sdkFallbackKey,'InstallationFolder',32)]
    .map(realDirectory).filter((root):root is string=>!!root&&!unsafeRoot(root,projectRoot)))];
  const sdks=sdkRoots.flatMap(sdkRoot=>listDirectories(path.join(sdkRoot,'Include')).filter(version=>
    VERSION.test(version)&&inRange(version,(policy?.MinVersion??'10.0.19041.0')+'-'+(policy?.MaxVersion??'10.9.99999.0'))&&
    ['Include/'+version+'/um/windows.h','Include/'+version+'/ucrt/corecrt.h','Lib/'+version+'/um/x64/kernel32.lib',
      'Lib/'+version+'/ucrt/x64/ucrt.lib','bin/'+version+'/x64/rc.exe'].every(file=>isFile(path.join(sdkRoot,file))))
    .map(sdkVersion=>({sdkRoot,sdkVersion})));
  sdks.sort((a,b)=>Number(b.sdkVersion===policy?.MainVersion)-Number(a.sdkVersion===policy?.MainVersion)||
    compareVersions(b.sdkVersion,a.sdkVersion));
  if(!sdks.length)throw new SafeError('UE5_SDK_MISSING',t("errors.UE5_SDK_MISSING"));
  return {...msvc,...sdks[0]};
}

export function resolveUe5Project(copy:string,original:string,engineRoots?:string[],discovery=windowsDiscovery(copy)):Ue5Project {
  const names=projectFiles(copy);
  if(names.length!==1)throw new SafeError('UE5_PROJECT_FILE',t("errors.UE5_PROJECT_FILE"));
  const projectFile=names[0];
  if(!/^[A-Za-z][A-Za-z0-9_]*\.uproject$/i.test(projectFile))
    throw new SafeError('UE5_PROJECT_PATH',t("errors.UE5_PROJECT_PATH"));
  assertUe5BuildPaths(copy);
  const association=readJson<{EngineAssociation?:unknown}>(path.join(copy,projectFile))?.EngineAssociation;
  if(typeof association!=='string'||!/^5\.\d+$/.test(association))
    throw new SafeError('UE5_ENGINE_ASSOCIATION',t("errors.UE5_ENGINE_ASSOCIATION"));

  type LauncherManifest={InstallationList?:{AppName?:string;InstallLocation?:string}[]};
  const launcher=discovery.programData?readJson<LauncherManifest>(path.join(discovery.programData,'Epic','UnrealEngineLauncher','LauncherInstalled.dat')):null;
  const entries=Array.isArray(launcher?.InstallationList)?launcher.InstallationList:[];
  const candidates:[unknown,Ue5Project['engineSource']][]=[
    ...(engineRoots??[]).map((root):[string,'config']=>[root,'config']),
    [discovery.registry(registryKey(association),'InstalledDirectory',64),'registry'],
    [discovery.registry(registryKey(association),'InstalledDirectory',32),'registry'],
    ...entries.filter(item=>item?.AppName==='UE_'+association).map((item):[unknown,'launcher']=>[item.InstallLocation,'launcher']),
    ...(association==='5.7'&&engineRoots===undefined?[['D:/EpicLibrary/UE_5.7','default'] as [string,'default']]:[]),
  ];
  for(const [candidate,engineSource] of candidates){
    const engineRoot=realDirectory(candidate);
    if(!engineRoot||!batchPath(engineRoot)||unsafeRoot(engineRoot,original)||overlaps(engineRoot,copy))continue;
    const buildBat=path.join(engineRoot,'Engine','Build','BatchFiles','Build.bat');
    const version=readJson<{MajorVersion:number;MinorVersion:number;PatchVersion:number}>(path.join(engineRoot,'Engine','Build','Build.version'));
    if(!isFile(buildBat)||(version&&association!==version.MajorVersion+'.'+version.MinorVersion))continue;
    const engineVersion=version&&Number.isInteger(version.PatchVersion)?association+'.'+version.PatchVersion:association;
    return {projectFile,association,engineRoot,engineVersion,buildBat,engineSource,...discoverUe5Toolchain(engineRoot,discovery,original)};
  }
  throw new SafeError('UE5_ENGINE_MISSING','UE '+association+t("errors.UE5_ENGINE_MISSING"));
}

export const ue5ReadRoots=(project?:Ue5Project)=>project?[project.engineRoot,path.dirname(project.msvcRoot),project.sdkRoot]:[];

function buildArgs(project:Ue5Project):string[] {
  return ['-WaitMutex','-NoHotReload','-NoLog','-NoXGE','-NoUBA','-NoFASTBuild','-NoSNDBS',
    '-Compiler='+project.compiler];
}
const editorTarget=(project:Ue5Project)=>project.projectFile.slice(0,-'.uproject'.length)+'Editor';
export const engineSourceDirectory=(project:Ue5Project)=>path.join(project.engineRoot,'Engine','Source');
const psQuote=(value:string)=>"'"+value.replaceAll("'","''")+"'";
const cmdQuoteArg=(value:string)=>{
  const clean=value.replaceAll('"','');
  return !clean||/[\s&()^|<>%]/.test(clean)?'"'+clean+'"':clean;
};
export function ue5BuildCmdArgs(project:Ue5Project,workspace:string,extraFlags:string[]=[]):string[] {
  const uproject=path.join(workspace,project.projectFile);
  const flags=[...buildArgs(project),...extraFlags].map(cmdQuoteArg).join(' ');
  const command='""'+project.buildBat+'" '+editorTarget(project)+' Win64 Development "'+uproject+'"'+(flags?' '+flags:'')+'"';
  return ['/d','/s','/c',command];
}
export function ue5BuildCommand(project:Ue5Project,workspace:string,extraFlags:string[]=[]):string {
  return 'cmd.exe '+ue5BuildCmdArgs(project,workspace,extraFlags).join(' ');
}

export function ue5VerificationArgv(project:Ue5Project,extraFlags:string[]=[]):string[] {
  // Node sends cmd one verbatim batch invocation. Start it where Build.bat expects to run, even when MXC denies pushd.
  const runner=[
    'const [b,c,t,f,...fl]=process.argv.slice(1),e=process.env;',
    'e.TMP=e.TEMP=e.UE5_BUILD_TEMP;',
    'const q=a=>/[\\s&()^|<>%]/.test(a)?\'"\'+a.replace(/"/g,\'\')+\'"\':a;',
    'process.exitCode=require("child_process").spawnSync(e.COMSPEC,["/d","/s","/c",\'""\'+b+\'" \'+t+\' Win64 Development "\'+process.cwd()+\'\\\\\'+f+\'" \'+fl.map(q).join(\' \')+\'"\'],{cwd:c,stdio:"inherit",windowsVerbatimArguments:true}).status??1;',
  ].join(' ');
  return ['{node}','--input-type=commonjs','-e',runner,'--',project.buildBat,engineSourceDirectory(project),editorTarget(project),project.projectFile,...buildArgs(project),...extraFlags];
}

export function ue5Prompt(project:Ue5Project,hostBuild=false):string {
  return [
    'Read and follow the target repository AGENTS.md for C++ conventions and build requirements, within your Host grant.',
    'Use UE conventions for UCLASS, UPROPERTY and GENERATED_BODY, and keep matching .h/.cpp files. Escalate required Build.cs or Target.cs dependency changes, Config changes, .uproject changes or plugin edits.',
    'Only deliver Source/** changes. Never edit Content or binaries by hand, and never build or change the original project.',
    ...(hostBuild?[
      'The Host builds only after the session and provides filtered compiler diagnostics for bounded repair. Do not compile or invoke Build.bat, UBT, or compilers yourself. Use literal include paths and keep them inside Source or installed toolchain include roots.',
    ]:[
    'If you make changes, run this PowerShell script from your writable copy before finishing. Use timeoutSec 2700 for host_run (2700000 ms for a shell tool). Run the whole script in one command.',
    '$env:TMP = $env:TEMP = $env:UE5_BUILD_TEMP',
    '$uproject = Join-Path (Get-Location).Path '+psQuote(project.projectFile),
    '$build = [Diagnostics.ProcessStartInfo]::new($env:COMSPEC)',
    '$build.WorkingDirectory = '+psQuote(engineSourceDirectory(project)),
    '$build.UseShellExecute = $false',
    '$build.Arguments = '+psQuote('/d /s /c ""'+project.buildBat+'" '+editorTarget(project)+' Win64 Development "')+
      ' + $uproject + '+psQuote('" '+buildArgs(project).join(' ')+'"'),
    '$process = [Diagnostics.Process]::Start($build)',
    '$process.WaitForExit()',
    'exit $process.ExitCode',
    ]),
  ].join('\n');
}
