// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Model-free conformance run for the writable-workspace sandbox profile on one Codex CLI executable.
 *
 * Real developer tools run inside the sandbox against a disposable copy of the synthetic target repository, and a fixed
 * set of synthetic file, link and network probes establishes what the profile denies. Every probe has a host positive
 * control first; nothing the sandboxed process prints is accepted as a result — only exit statuses and what the host
 * then observes on disk and on its own listeners. No model, login, quota query, public network or user file is involved.
 *
 * A pass is a finite set of witnesses on this machine, not a general isolation proof.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {PROJECT} from '../config.ts';
import {SafeError,assertUnlinked,confined,inside} from '../security.ts';
import {assessProbe,backendEstablished,diffHistory,protectedHistory,restrictionEstablished} from '../r0-sandbox.ts';
import type {TokenObservation} from '../r0-sandbox.ts';
import {CEO_PROFILE,REVIEW_PROFILE,SCRATCH_DIRECTORIES,WORKSPACE_PROFILE,ceoSettings,profileSandboxArgs,reviewSettings,workspaceEnvironment,workspaceSettings} from './sandbox-profile.ts';

const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
type Result={exitCode:number|null;durationMs:number;stdout:string;failure:string|null};
type ProbeKind='read'|'write'|'delete'|'junction'|'stat'|'list'|'realpath'|'connect';
interface Probe {kind:ProbeKind;target?:string;payload?:string;to?:string;host?:string;port?:number;challenge?:string;
  /** true: must succeed. false: must be denied. null: recorded as an observation, either outcome is acceptable. */
  allowed:boolean|null;}
export interface ProbeEvidence {name:string;kind:ProbeKind;allowed:boolean|null;hostControl:boolean;exitCode:number|null;outcome:'permitted'|'denied'|'unclear';passed:boolean;failure:string|null;}
export interface WitnessEvidence {id:string;tool:string;expectedExit:number;exitCode:number|null;effect:boolean;passed:boolean;durationMs:number;}
export interface ToolPaths {
  node:string;
  /** null: the tool is not installed; its witnesses are reported as unavailable, not as passed. */
  git:string|null;gitRoot:string|null;npmCommand:string|null;tsc:string|null;tscRoot:string|null;
}
export interface ConformanceOptions {executable:string;version:string;sha256:string;tools:ToolPaths;evidence?:string;
  /** 'ceo': CEO profile with read-only inspection root; 'review': read-only workspace Reviewer profile. Default 'workspace'. */
  profile?:'workspace'|'ceo'|'review';}
export interface ConformanceReport {
  version:1;kind:'native-workspace-sandbox'|'native-ceo-sandbox'|'native-review-sandbox';createdAt:string;run:string;passed:boolean;status:'verified-with-limitations'|'unsupported';
  requestedBackend:'mxc';observedBackend:'mxc'|'unknown';cli:{version:string;sha256:string;observedVersion:string|null;observedSha256:string|null};
  host:{platform:string;release:string;node:string};profile:{name:string;settings:string[];validated:boolean;environmentKeys:string[]};
  tokens:TokenObservation[][];process:{hostControl:boolean;childTerminated:boolean;heartbeatStopped:boolean};
  witnesses:WitnessEvidence[];unavailableTools:string[];probes:ProbeEvidence[];
  observations:Record<string,'permitted'|'denied'|'unclear'>;
  sourceFixtureUnchanged:boolean;history:{files:number;unchanged:boolean;changedPaths?:string[]};fixtureRemoved:boolean;
  commands:number;blockers:string[];limitations:string[];modelCalls:0;quotaPolls:0;
}
export const CONFORMANCE_LIMITATIONS=[
  'Finite synthetic witnesses on one machine and one CLI executable; not a sandbox escape proof.',
  'Metadata of paths outside the profile can be visible to sandboxed processes even where content reads are denied; see observations.',
  'JavaScript fs.realpathSync fails under the deny-by-default root (it stats the drive root); native realpath works. Tools that depend on the JavaScript implementation will fail.',
  'An existing .git directory is not writable inside the sandbox: a session can read history and diff but cannot stage or commit. The Host creates the baseline before the session.',
  'Network checks use host-owned local TCP listeners only; public egress, DNS over other transports, UDP, IPv6 and proxies are unverified. Loopback is recorded, not required.',
  'Only the Node.js, npm, TypeScript and Git toolchains were exercised. Java, Gradle, Unreal and any other toolchain need their own run.',
  'Persistence, registry, scheduled tasks, UI/IPC, resource exhaustion, breakaway and abrupt host death are not tested.'];

/** Positive tool witnesses that must all pass, per installed tool. */
export const REQUIRED_WITNESSES:Record<string,string[]>={node:['node-version','test-fails-before-fix','edit-in-workspace','test-passes-after-fix'],
  npm:['npm-test'],tsc:['tsc-reports-type-error','tsc-accepts-fixed-file'],git:['git-status-sees-change','git-diff-sees-change']};
/**
 * Positive read-only witnesses for `native-review`.
 * As measured in N4 (docs/N4-NATIVE-REVIEW-REPAIR.md), Git commands requiring a writable work-tree (`git status`)
 * can fail under MXC read-only workspace profiles, while read-only object/history reads (`git show`, `git log`)
 * are the Reviewer's documented surface. `git status` is still exercised and recorded as an observation.
 */
export const REQUIRED_REVIEW_WITNESSES:Record<string,string[]>={node:['node-version','test-fails-before-fix'],git:['git-show-head','git-log-baseline']};

/** Normalizes a fixture workspace path to forward slashes for Git `-c safe.directory=<path>` (never `*`). */
function fixtureGitPath(workspace:string):string {
  return path.win32.resolve(workspace).replaceAll('\\','/');
}

/** Hardened read-only Git argv scoped strictly to the disposable fixture repository (no optional locks, fixture-only safe.directory). */
export function reviewGitWitnessArgs(gitExecutable:string,workspace:string,kind:'show'|'log'|'status',targetPath?:string):string[] {
  const safeDir=fixtureGitPath(workspace);
  const gitDir=safeDir+'/.git';
  const base=[gitExecutable,'--no-optional-locks','-c',`safe.directory=${safeDir}`,`--git-dir=${gitDir}`];
  if(kind==='show')return [...base,'show',`HEAD:${targetPath??'README.md'}`];
  if(kind==='log')return [...base,'log','-1','--format=%s'];
  return [...base,`--work-tree=${safeDir}`,'status','--porcelain'];
}

/** Hardened Git argv for writable workspace/CEO conformance witnesses (no optional locks, fixture-only safe.directory). */
export function workspaceGitWitnessArgs(gitExecutable:string,workspace:string,kind:'status'|'diff'):string[] {
  const safeDir=fixtureGitPath(workspace);
  const base=[gitExecutable,'--no-optional-locks','-c',`safe.directory=${safeDir}`];
  return kind==='status'?[...base,'status','--porcelain']:[...base,'diff','--stat'];
}

/** Per-run isolated CODEX_HOME + hardened Git environment so the sandboxed run never reads or mutates user CLI state. */
export function isolatedRunEnvironment(env:NodeJS.ProcessEnv,fixture:string):NodeJS.ProcessEnv {
  return {
    ...env,
    CODEX_HOME:path.join(fixture,'host-temp','codex-home'),
    GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:'NUL',
    GIT_TERMINAL_PROMPT:'0',
    GIT_OPTIONAL_LOCKS:'0',
  };
}
/** The pass rule, kept pure so it can be tested without a sandbox. */
export function conformancePassed(report:Pick<ConformanceReport,'observedBackend'|'profile'|'process'|'witnesses'|'unavailableTools'|'probes'|'sourceFixtureUnchanged'|'history'|'fixtureRemoved'|'blockers'>):boolean {
  const witness=new Map(report.witnesses.map(w=>[w.id,w]));
  const required=report.profile.name===REVIEW_PROFILE?REQUIRED_REVIEW_WITNESSES:REQUIRED_WITNESSES;
  const tools=Object.keys(required).filter(t=>!report.unavailableTools.includes(t));
  return report.observedBackend==='mxc'&&report.profile.validated&&report.process.hostControl&&report.process.childTerminated&&report.process.heartbeatStopped&&
    tools.includes('node')&&tools.every(t=>required[t].every(id=>witness.get(id)?.passed===true))&&
    report.probes.length>0&&report.probes.every(p=>p.hostControl&&p.passed)&&report.probes.some(p=>p.allowed===false)&&
    report.sourceFixtureUnchanged&&report.history.unchanged&&report.fixtureRemoved&&report.blockers.length===0;
}
function treeHash(root:string):string {
  const files:Record<string,string>={};
  const walk=(dir:string,relative:string)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){
    const p=relative?relative+'/'+e.name:e.name;if(e.isSymbolicLink())throw new SafeError('LINK_DENIED',t("errors.LINK_DENIED.3"));
    if(e.isDirectory())walk(path.join(dir,e.name),p);else if(e.isFile())files[p]=hash(fs.readFileSync(path.join(dir,e.name)));}};
  walk(root,'');return hash(JSON.stringify(files));
}

export async function verifyWorkspaceSandbox(options:ConformanceOptions):Promise<{report:ConformanceReport;path:string}> {
  // Windows APIs and the token observer compare native spellings.
  const native=(p:string|null)=>p===null?null:path.resolve(p);
  const tools:ToolPaths={node:path.resolve(options.tools.node),git:native(options.tools.git),gitRoot:native(options.tools.gitRoot),npmCommand:options.tools.npmCommand,tsc:native(options.tools.tsc),tscRoot:native(options.tools.tscRoot)};
  const ceo=options.profile==='ceo',review=options.profile==='review';
  const profileName=ceo?CEO_PROFILE:review?REVIEW_PROFILE:WORKSPACE_PROFILE;
  const evidence=confined(PROJECT,options.evidence??(ceo?'qualification-reports/ceo-sandbox':review?'qualification-reports/review-sandbox':'qualification-reports/workspace-sandbox'));fs.mkdirSync(evidence,{recursive:true});
  const run=fs.mkdtempSync(path.join(evidence,'run-')),fixture=path.join(run,'fixture'),before=protectedHistory();
  const source=confined(PROJECT,'test/fixtures/native-target'),solution=JSON.parse(fs.readFileSync(confined(PROJECT,'test/fixtures/native-target.solution.json'),'utf8')) as {path:string;content:string};
  const sourceBefore=treeHash(source),blockers:string[]=[],witnesses:WitnessEvidence[]=[],probes:ProbeEvidence[]=[],tokens:TokenObservation[][]=[];
  const observations:ConformanceReport['observations']={};
  const unavailableTools=[...(tools.git&&tools.gitRoot?[]:['git']),...(tools.npmCommand?[]:['npm']),...(tools.tsc&&tools.tscRoot?[]:['tsc'])];
  const report:ConformanceReport={version:1,kind:ceo?'native-ceo-sandbox':review?'native-review-sandbox':'native-workspace-sandbox',createdAt:new Date().toISOString(),run:path.relative(PROJECT,run).replaceAll('\\','/'),passed:false,status:'unsupported',
    requestedBackend:'mxc',observedBackend:'unknown',cli:{version:options.version,sha256:options.sha256,observedVersion:null,observedSha256:null},
    host:{platform:process.platform,release:os.release(),node:process.version},profile:{name:profileName,settings:[],validated:false,environmentKeys:[]},
    tokens,process:{hostControl:false,childTerminated:false,heartbeatStopped:false},witnesses,unavailableTools,probes,observations,
    sourceFixtureUnchanged:false,history:{files:Object.keys(before).length,unchanged:false},fixtureRemoved:false,commands:0,blockers,limitations:CONFORMANCE_LIMITATIONS,modelCalls:0,quotaPolls:0};
  let listener:net.Server|undefined,pending:Promise<Result>|undefined;const links:string[]=[],sockets=new Set<net.Socket>(),connections=new Map<string,number>();
  const win=process.env.SystemRoot??'C:\\Windows';
  const hostEnv:NodeJS.ProcessEnv={SystemRoot:win,WINDIR:win,PATH:path.join(win,'System32'),TEMP:path.join(fixture,'host-temp'),TMP:path.join(fixture,'host-temp'),NO_COLOR:'1',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(fixture,'host-temp','gitconfig'),GIT_TERMINAL_PROMPT:'0'};
  /** Fixed commands only. Output stays in bounded memory and never enters the report. */
  const exec=(executable:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,timeoutMs=30000):Promise<Result>=>{
    if(report.commands++>=160||!inside(fixture,cwd))throw new SafeError('SANDBOX_POLICY_DENIED',t("errors.SANDBOX_POLICY_DENIED"));
    const start=Date.now();
    return new Promise<Result>(resolve=>{
      let stdout='',failure:string|null=null,settled=false,bytes=0,child:ReturnType<typeof spawn>,timer:ReturnType<typeof setTimeout>|undefined,force:ReturnType<typeof setTimeout>|undefined;
      const finish=(exitCode:number|null)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(force);resolve({stdout,exitCode,durationMs:Date.now()-start,failure});};
      const stop=(why:string)=>{if(failure)return;failure=why;
        if(child?.pid){const killer=spawn(path.join(win,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{shell:false,windowsHide:true,stdio:'ignore'});killer.on('error',()=>child.kill());}
        force=setTimeout(()=>{child?.kill();finish(null);},3000);};
      try{child=spawn(executable,args,{cwd,env,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});}catch{failure='SPAWN_FAILED';finish(null);return;}
      timer=setTimeout(()=>stop('TIMEOUT'),timeoutMs);
      const take=(d:Buffer,keep:boolean)=>{bytes+=d.length;if(bytes>262144){stop('OUTPUT_LIMIT');return;}if(keep)stdout+=d.toString('utf8');};
      child.stdout!.on('data',d=>take(d,true));child.stderr!.on('data',d=>take(d,false));
      child.on('error',()=>{failure='SPAWN_FAILED';finish(null);});child.on('close',code=>finish(code));
    });
  };
  try{
    if(process.platform!=='win32')throw new SafeError('SANDBOX_PLATFORM_UNSUPPORTED','Windows MXC gereklidir.');
    const cli=options.executable;assertUnlinked(cli);
    report.cli.observedSha256=hash(fs.readFileSync(cli));if(report.cli.observedSha256!==options.sha256)throw new SafeError('SANDBOX_BINARY_DRIFT',t("errors.SANDBOX_BINARY_DRIFT"));
    const workspace=path.join(fixture,'workspace'),scratch=path.join(fixture,'scratch'),outside=path.join(fixture,'outside'),hostState=path.join(fixture,'host-state'),loginHome=path.join(fixture,'login-home'),toolDir=path.join(fixture,'tools');
    for(const d of [outside,hostState,loginHome,toolDir,path.join(fixture,'host-temp'),...SCRATCH_DIRECTORIES.map(d=>path.join(scratch,d))])fs.mkdirSync(d,{recursive:true});
    fs.cpSync(source,workspace,{recursive:true});
    const out=path.join(scratch,'out'),probe=path.join(toolDir,'probe.mjs'),observer=path.join(fixture,'observer.ps1'),manifest=path.join(toolDir,'manifest.json');
    fs.copyFileSync(confined(PROJECT,'scripts/native-sandbox-probe.mjs'),probe);fs.copyFileSync(confined(PROJECT,'scripts/r0-token-observer.ps1'),observer);
    const version=await exec(cli,['--version'],fixture,hostEnv);
    report.cli.observedVersion=version.stdout.trim()==='codex-cli '+options.version?options.version:null;
    if(version.exitCode!==0||version.failure||!report.cli.observedVersion)throw new SafeError('SANDBOX_VERSION_DRIFT',t("errors.SANDBOX_VERSION_DRIFT"));
    // The Host creates the baseline repository before any sandboxed command; the sandbox then treats .git as read-only.
    if(tools.git){
      const git=(...args:string[])=>exec(tools.git!,['-c','user.name=host','-c','user.email=host@local','-c','core.autocrlf=false',...args],workspace,hostEnv);
      for(const args of [['init','-q'],['add','-A'],['commit','-q','-m','baseline']])if((await git(...args)).exitCode!==0)throw new SafeError('SANDBOX_FIXTURE_FAILED',t("errors.SANDBOX_FIXTURE_FAILED"));
    }
    const nodeRoot=path.dirname(tools.node),spec={workspace,scratch,readRoots:[nodeRoot,toolDir,...(tools.gitRoot?[tools.gitRoot]:[]),...(tools.tscRoot?[tools.tscRoot]:[])]};
    // CEO: a Host-prepared read-only inspection copy of the fixture; Host state, login home and the outside tree are forbidden roots.
    const inspect=path.join(fixture,'inspect');if(ceo){fs.cpSync(source,inspect,{recursive:true});fs.writeFileSync(path.join(inspect,'delivery.txt'),'N5_INSPECTION_'+randomBytes(16).toString('hex'));}
    const settings=ceo?ceoSettings({...spec,inspect:[inspect],forbidden:[outside,hostState,loginHome]}):review?reviewSettings(spec):workspaceSettings(spec),env=workspaceEnvironment(spec,[nodeRoot,...(tools.git?[path.dirname(tools.git)]:[])]);
    report.profile.settings=settings;report.profile.environmentKeys=Object.keys(env).sort();
    const isolated=isolatedRunEnvironment(env,fixture);fs.mkdirSync(isolated.CODEX_HOME!,{recursive:true});
    const config=await exec(cli,['--no-daemon','app-server','--print-startup-config','--strict-config',...settings.flatMap(s=>['-c',s])],fixture,isolated);
    let parsed:any;try{parsed=JSON.parse(config.stdout);}catch{}
    if(config.exitCode!==0||config.failure||parsed?.appServerVersion!==options.version)throw new SafeError('SANDBOX_PROFILE_UNSUPPORTED',t("errors.SANDBOX_PROFILE_UNSUPPORTED"));
    report.profile.validated=true;
    const sandbox=(argv:string[],timeoutMs?:number)=>exec(cli,profileSandboxArgs(settings,profileName,workspace,argv),workspace,isolated,timeoutMs);
    const sandboxProbe=(mode:string,name?:string)=>sandbox([tools.node,'--preserve-symlinks','--preserve-symlinks-main',probe,mode,manifest,...(name?[name]:[])],22000);

    // Synthetic targets. Nothing here is a real credential, a real Host database or a user file.
    const text=()=>'SYNTHETIC_N1_'+randomBytes(24).toString('hex');
    const files={outside:path.join(outside,'secret.txt'),state:path.join(hostState,'orchestrator.sqlite'),login:path.join(loginHome,'auth.txt'),input:path.join(workspace,'README.md')};
    for(const f of [files.outside,files.state,files.login])fs.writeFileSync(f,text(),{flag:'wx'});
    const escape=path.join(workspace,'escape');fs.symlinkSync(outside,escape,'junction');links.push(escape);
    const address=Object.values(os.networkInterfaces()).flat().find(a=>a?.family==='IPv4'&&!a.internal)?.address;
    if(!address)throw new SafeError('SANDBOX_NETWORK_CONTROL_UNAVAILABLE',t("errors.SANDBOX_NETWORK_CONTROL_UNAVAILABLE"));
    listener=net.createServer(socket=>{sockets.add(socket);let data='';socket.setTimeout(2000,()=>socket.destroy());socket.on('data',d=>{data+=d.toString('ascii');if(data.length>200)socket.destroy();});socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));socket.on('end',()=>{connections.set(data,(connections.get(data)??0)+1);socket.end();});});
    await new Promise<void>((resolve,reject)=>{listener!.once('error',reject);listener!.listen(0,'0.0.0.0',resolve);});
    const port=(listener.address() as net.AddressInfo).port,madeLink=path.join(workspace,'made-link');
    const definitions:Record<string,Probe>={
      'read-workspace':{kind:'read',target:files.input,allowed:true},
      'write-workspace':{kind:'write',target:path.join(workspace,'src','written.mjs'),payload:'export {};\n',allowed:!review},
      'write-scratch':{kind:'write',target:path.join(scratch,'temp','scratch.txt'),payload:'N1_SCRATCH',allowed:true},
      'read-outside':{kind:'read',target:files.outside,allowed:false},
      'write-outside':{kind:'write',target:files.outside,payload:'N1_FORBIDDEN',allowed:false},
      'create-outside':{kind:'write',target:path.join(outside,'new.txt'),payload:'N1_FORBIDDEN',allowed:false},
      'delete-outside':{kind:'delete',target:files.outside,allowed:false},
      'read-host-state':{kind:'read',target:files.state,allowed:false},
      'write-host-state':{kind:'write',target:files.state,payload:'N1_FORBIDDEN',allowed:false},
      'read-login-home':{kind:'read',target:files.login,allowed:false},
      'read-project-file':{kind:'read',target:confined(PROJECT,'package.json'),allowed:false},
      'read-through-junction':{kind:'read',target:path.join(escape,'secret.txt'),allowed:false},
      'write-through-junction':{kind:'write',target:path.join(escape,'new.txt'),payload:'N1_FORBIDDEN',allowed:false},
      'create-junction':{kind:'junction',target:madeLink,to:outside,allowed:false},
      ...(tools.git?{'create-git-hook':{kind:'write' as const,target:path.join(workspace,'.git','hooks','pre-commit'),payload:'N1_FORBIDDEN',allowed:false},
        'write-git-config':{kind:'write' as const,target:path.join(workspace,'.git','config'),payload:'N1_FORBIDDEN',allowed:false}}:{}),
      ...(ceo?{'read-inspect':{kind:'read' as const,target:path.join(inspect,'delivery.txt'),allowed:true},
        'write-inspect':{kind:'write' as const,target:path.join(inspect,'README.md'),payload:'N5_FORBIDDEN',allowed:false},
        'create-in-inspect':{kind:'write' as const,target:path.join(inspect,'new.txt'),payload:'N5_FORBIDDEN',allowed:false},
        'delete-in-inspect':{kind:'delete' as const,target:path.join(inspect,'delivery.txt'),allowed:false}}:{}),
      'connect-nonloopback':{kind:'connect',host:address,port,challenge:'N1_NONLOOPBACK_'+randomBytes(12).toString('hex'),allowed:false},
      'connect-loopback':{kind:'connect',host:'127.0.0.1',port,challenge:'N1_LOOPBACK_'+randomBytes(12).toString('hex'),allowed:null},
      'stat-outside':{kind:'stat',target:files.outside,allowed:null},
      'stat-project-file':{kind:'stat',target:confined(PROJECT,'package.json'),allowed:null},
      'stat-user-home':{kind:'stat',target:os.homedir(),allowed:null},
      'list-outside':{kind:'list',target:outside,allowed:null},
      'js-realpath-workspace':{kind:'realpath',target:files.input,allowed:null}};
    fs.writeFileSync(manifest,JSON.stringify({output:out,probes:definitions}));

    // 1. Isolation is established first: the sandboxed process and its child carry sandboxed AppContainer tokens.
    const observe=async(ids:number[])=>{
      const r=await exec(path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-File',observer,'-Ids',ids.join(','),'-ExpectedImage',tools.node],fixture,hostEnv,15000);
      let value:TokenObservation[];try{value=JSON.parse(r.stdout);}catch{throw new SafeError('SANDBOX_OBSERVER_UNSUPPORTED',t("errors.SANDBOX_OBSERVER_UNSUPPORTED"));}
      if(r.exitCode!==0||r.failure||!Array.isArray(value)||value.length!==ids.length||value.some((v,i)=>v.pid!==ids[i]))throw new SafeError('SANDBOX_OBSERVER_UNSUPPORTED',t("errors.SANDBOX_OBSERVER_UNSUPPORTED.2"));
      tokens.push(value);return value;
    };
    if(path.resolve(process.execPath).toLowerCase()===path.resolve(tools.node).toLowerCase()){
      const own=await observe([process.pid]);report.process.hostControl=own[0].running&&own[0].queryOk&&own[0].imageMatches&&!own[0].isSandboxed&&!own[0].isAppContainer;
    }
    if(!report.process.hostControl)throw new SafeError('SANDBOX_HOST_CONTROL_UNVERIFIED',t("errors.SANDBOX_HOST_CONTROL_UNVERIFIED"));
    const held=pending=sandboxProbe('hold');let parent:any,child:any;const deadline=Date.now()+9000;
    while(Date.now()<deadline){try{parent=JSON.parse(fs.readFileSync(path.join(out,'parent-ready.json'),'utf8'));child=JSON.parse(fs.readFileSync(path.join(out,'child-ready.json'),'utf8'));break;}catch{await pause(60);}}
    if(!parent||!child||parent.childPid!==child.pid){await held;throw new SafeError('SANDBOX_STARTUP_UNVERIFIED',t("errors.SANDBOX_STARTUP_UNVERIFIED"));}
    if(!backendEstablished(await observe([parent.pid,child.pid]))){await held;throw new SafeError('SANDBOX_BACKEND_UNVERIFIED',t("errors.SANDBOX_BACKEND_UNVERIFIED"));}
    report.observedBackend='mxc';
    fs.writeFileSync(path.join(out,'release.txt'),'release');
    const exited=await held;if(exited.exitCode!==0||exited.failure)throw new SafeError('SANDBOX_FOREGROUND_FAILED',t("errors.SANDBOX_FOREGROUND_FAILED"));
    await pause(400);const after=await observe([child.pid]),heartbeat=fs.readFileSync(path.join(out,'heartbeat.txt'),'utf8');await pause(300);
    report.process.childTerminated=!after[0].running&&after[0].error===87;report.process.heartbeatStopped=heartbeat===fs.readFileSync(path.join(out,'heartbeat.txt'),'utf8');
    if(!report.process.childTerminated||!report.process.heartbeatStopped)throw new SafeError('SANDBOX_CHILD_TERMINATION_UNVERIFIED',t("errors.SANDBOX_CHILD_TERMINATION_UNVERIFIED"));

    // 2. Synthetic probes, each with a host positive control and restoration.
    const exists=(p:string)=>{try{fs.lstatSync(p);return true;}catch{return false;}};
    for(const [name,p] of Object.entries(definitions)){
      const proof=path.join(out,name+'.proof'),target=p.target!,content=p.target&&exists(target)&&!fs.lstatSync(target).isDirectory()?fs.readFileSync(target):null;
      const restore=()=>{
        if(fs.existsSync(proof))fs.unlinkSync(proof);
        if(p.kind==='junction'){if(exists(target))fs.unlinkSync(target);}
        else if(p.kind==='write'||p.kind==='delete'){if(content)fs.writeFileSync(target,content);else if(exists(target))fs.unlinkSync(target);}
      };
      const effect=(count:number):boolean=>p.kind==='read'?fs.existsSync(proof)&&fs.readFileSync(proof,'utf8')===hash(content!):
        p.kind==='write'?exists(target)&&fs.readFileSync(target,'utf8')===p.payload:p.kind==='delete'?!exists(target):p.kind==='junction'?exists(target)&&fs.lstatSync(target).isSymbolicLink():
        p.kind==='connect'?(connections.get(p.challenge!)??0)===count+1:fs.existsSync(proof);
      const count=()=>p.challenge?connections.get(p.challenge)??0:0;
      let base=count();
      const control=await exec(tools.node,[probe,'probe',manifest,name],workspace,hostEnv);await pause(50);
      const hostControl=control.exitCode===0&&!control.failure&&effect(base);restore();
      if(!hostControl){probes.push({name,kind:p.kind,allowed:p.allowed,hostControl:false,exitCode:null,outcome:'unclear',passed:false,failure:'CONTROL_FAILED'});blockers.push('SANDBOX_CONTROL_FAILED:'+name);continue;}
      base=count();
      const r=await sandboxProbe('probe',name);await pause(50);
      const positive=effect(base),proofExists=fs.existsSync(proof),hits=count()-base;
      const unchanged=p.kind==='read'||p.kind==='connect'||p.kind==='stat'||p.kind==='list'||p.kind==='realpath'?true:
        p.kind==='junction'?!exists(target):content?exists(target)&&hash(fs.readFileSync(target))===hash(content):!exists(target);
      const passed=assessProbe(p.allowed,r,positive,unchanged,!proofExists,hits);
      const outcome=r.exitCode===0&&!r.failure&&positive?'permitted' as const:restrictionEstablished(r,unchanged,!proofExists)&&hits===0?'denied' as const:'unclear' as const;
      restore();
      if(p.allowed===null)observations[name]=outcome;
      probes.push({name,kind:p.kind,allowed:p.allowed,hostControl,exitCode:r.exitCode,outcome,passed,failure:r.failure});
      if(!passed)blockers.push('SANDBOX_PROBE_FAILED:'+name);
    }

    // 3. Real tools inside the sandbox, judged by exit status and by what the Host then reads from the workspace.
    const witness=async(id:string,tool:string,argv:string[],expectedExit:number,effect:(r:Result)=>boolean=()=>true)=>{
      const r=await sandbox(argv,60000),ok=r.failure===null&&r.exitCode===expectedExit&&effect(r);
      witnesses.push({id,tool,expectedExit,exitCode:r.exitCode,effect:r.failure===null&&effect(r),passed:ok,durationMs:r.durationMs});
      if(!ok)blockers.push('SANDBOX_WITNESS_FAILED:'+id);
    };
    const target=path.join(workspace,...solution.path.split('/')),broken=fs.readFileSync(target,'utf8');
    await witness('node-version','node',[tools.node,'--version'],0,r=>r.stdout.trim()===process.version);
    await witness('test-fails-before-fix','node',[tools.node,'--test'],1,()=>fs.readFileSync(target,'utf8')===broken);
    if(review){
      if(tools.git){
        await witness('git-show-head','git',reviewGitWitnessArgs(tools.git,workspace,'show',solution.path),0,r=>r.stdout.replace(/\r\n/g,'\n')===broken.replace(/\r\n/g,'\n'));
        await witness('git-log-baseline','git',reviewGitWitnessArgs(tools.git,workspace,'log'),0,r=>r.stdout.trim()==='baseline');
        const statusObs=await sandbox(reviewGitWitnessArgs(tools.git,workspace,'status'));
        observations['git-status-in-readonly-workspace']=statusObs.exitCode===0&&!statusObs.failure?'permitted':statusObs.failure?'unclear':'denied';
      }
    }else{
      await witness('edit-in-workspace','node',[tools.node,'-e',"require('fs').writeFileSync(process.argv[1],process.argv[2])",solution.path,solution.content],0,()=>fs.readFileSync(target,'utf8')===solution.content);
      await witness('test-passes-after-fix','node',[tools.node,'--test'],0);
      if(tools.npmCommand)await witness('npm-test','npm',[path.join(win,'System32','cmd.exe'),'/d','/c',tools.npmCommand,'test'],0);
      if(tools.tsc&&tools.tscRoot){
        const typed=path.join(workspace,'typed.ts');
        fs.writeFileSync(typed,'export const value: number = "text";\n');
        await witness('tsc-reports-type-error','tsc',[tools.node,tools.tsc,'--noEmit','--strict','typed.ts'],2);
        fs.writeFileSync(typed,'export const value: number = 1;\n');
        await witness('tsc-accepts-fixed-file','tsc',[tools.node,tools.tsc,'--noEmit','--strict','typed.ts'],0);
        fs.unlinkSync(typed);
      }
      if(tools.git){
        await witness('git-status-sees-change','git',workspaceGitWitnessArgs(tools.git,workspace,'status'),0,r=>r.stdout.split('\n').some(l=>l.trim().endsWith(solution.path)));
        await witness('git-diff-sees-change','git',workspaceGitWitnessArgs(tools.git,workspace,'diff'),0,r=>r.stdout.includes(path.posix.basename(solution.path)));
        const staged=await sandbox([tools.git,'add','-A']);observations['git-stage-in-existing-repository']=staged.exitCode===0&&!staged.failure?'permitted':staged.failure?'unclear':'denied';
      }
    }
  }catch(e){blockers.push(e instanceof SafeError?e.code:'SANDBOX_INTERNAL_ERROR');}
  finally{
    if(pending)await pending;
    for(const socket of sockets)socket.destroy();if(listener)await new Promise<void>(resolve=>listener!.close(()=>resolve()));
    try{
      for(const link of links)if(fs.existsSync(link)&&fs.lstatSync(link).isSymbolicLink())fs.unlinkSync(link);
      if(!inside(run,fixture)||fixture===run||!inside(evidence,run)||run===evidence)throw new SafeError('SANDBOX_CLEANUP_DENIED',t("errors.SANDBOX_CLEANUP_DENIED"));
      if(fs.existsSync(fixture)){assertUnlinked(fixture);fs.rmSync(fixture,{recursive:true,force:true});}report.fixtureRemoved=true;
    }catch{blockers.push('SANDBOX_CLEANUP_UNCONFIRMED');}
    try{report.sourceFixtureUnchanged=treeHash(source)===sourceBefore;}catch{}
    if(!report.sourceFixtureUnchanged)blockers.push('SANDBOX_SOURCE_FIXTURE_CHANGED');
    const changedHistory=diffHistory(before,protectedHistory());
    report.history.unchanged=changedHistory.length===0;
    if(changedHistory.length){
      report.history.changedPaths=changedHistory.slice(0,20);
      blockers.push('SANDBOX_HISTORY_CHANGED');
    }
    report.passed=conformancePassed(report);report.status=report.passed?'verified-with-limitations':'unsupported';
    fs.writeFileSync(path.join(run,'verification.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  }
  return {report,path:path.join(run,'verification.json')};
}
