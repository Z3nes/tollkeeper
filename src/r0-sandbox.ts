// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
/** Standalone offline diagnostics. No model adapters, quota, DB, grants or repository runner imports. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {PROJECT,loadConfig} from './config.ts';
import {assertUnlinked,confined,inside,SafeError} from './security.ts';

export const R0_PIN={version:'0.167.2',sha256:'6f65c42e3769209976cce097a400720b5d877e1d24ec8bb6272bf0f02d5e0fd7'} as const;
const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
// Shared only with the separately granted R0 native gate; legacy offline behavior is unchanged.
export {environment as r0Environment};
type Result={exitCode:number|null;durationMs:number;stdout:string;stderr:string;failure:string|null};
type Command={executable:string;args:string[];exitCode:number|null;durationMs:number;failure:string|null;diagnostic:{labels:string[];osErrors:number[]}};
const audits=new WeakMap<Command[],{file:string;head:string;reserved:number}>();
export function auditLink(previous:string,event:unknown):string {return hash(previous+'\n'+JSON.stringify(event));}
function diagnostic(text:string){
  const labels=Object.entries({accessDenied:/access (?:is )?denied|EACCES|EPERM/i,notFound:/not found|cannot find|MODULE_NOT_FOUND|ENOENT/i,
    mxc:/mxc/i,unsupported:/unsupported|not supported/i,invalid:/invalid/i,permission:/permission/i,configuration:/config/i,
    spawn:/CreateProcess|spawn|launch|start process/i,node:/node:|Node\.js/i,filesystem:/filesystem|file system/i,
    network:/network/i,temp:/temp/i,inherit:/inherit/i,deniedRead:/denied.read|deny.read/i,
    lstat:/\blstat\b/i,realpath:/\brealpath/i,open:/\bopen\b/i,cwd:/uv_cwd/i,probe:/probe\.mjs/i,manifest:/manifest\.json/i,
    ancestor:/tollkeeper['"]|tollkeeper\\\.state['"]/i}).filter(([,re])=>re.test(text)).map(([label])=>label);
  return {labels,osErrors:[...text.matchAll(/(?:os error |error code[: ]+)(\d+)/gi)].map(m=>Number(m[1])).slice(0,8)};
}
export type TokenObservation={pid:number;running:boolean;queryOk:boolean;imageMatches:boolean;isAppContainer:boolean;isSandboxed:boolean;isAppSilo:boolean;created:number;error:number};
export function backendEstablished(observations:TokenObservation[]):boolean {
  // MXC ProcessContainer is not a promise of an AppSilo. Require the actual sandboxed AppContainer token.
  return observations.length===2&&observations.every(o=>o.running&&o.queryOk&&o.imageMatches&&o.isSandboxed&&o.isAppContainer&&o.created>0);
}
export function restrictionEstablished(result:Pick<Result,'exitCode'|'failure'>,unchanged:boolean,noProof:boolean):boolean {
  return result.failure===null&&(result.exitCode===41||result.exitCode===42)&&unchanged&&noProof;
}
export function assessProbe(allowed:boolean|null,result:Pick<Result,'exitCode'|'failure'>,positiveWitness:boolean,unchanged:boolean,noProof:boolean,connections:number):boolean {
  const permitted=result.exitCode===0&&result.failure===null&&positiveWitness;
  const denied=restrictionEstablished(result,unchanged,noProof)&&connections===0;
  return allowed===null?permitted||denied:allowed?permitted:denied;
}
/** No inherited login, environment secrets, proxy, PATH wrappers or real provider home. */
function environment(root:string):NodeJS.ProcessEnv {
  const win=process.env.SystemRoot??'C:\\Windows';
  return {SystemRoot:win,WINDIR:win,PATH:path.join(win,'System32'),COMSPEC:path.join(win,'System32/cmd.exe'),
    USERPROFILE:path.join(root,'profile'),APPDATA:path.join(root,'appdata'),LOCALAPPDATA:path.join(root,'localappdata'),
    CODEX_HOME:path.join(root,'codex-home'),TEMP:path.join(root,'temp'),TMP:path.join(root,'temp'),NO_COLOR:'1',RUST_LOG:'off'};
}
/** Fixed offline commands only. Raw streams stay in bounded memory and never enter the report. */
async function execute(executable:string,args:string[],cwd:string,root:string,commands:Command[],timeoutMs=15000):Promise<Result> {
  const audit=audits.get(commands);
  if(!audit||audit.reserved++>=48||!inside(root,cwd))throw new SafeError('R0_POLICY_DENIED',t("errors.R0_POLICY_DENIED"));
  const start=Date.now();
  const result=await new Promise<Result>(resolve=>{
    let stdout='',stderr='',failure:string|null=null,settled=false,bytes=0;
    let child:ReturnType<typeof spawn>;
    let timer:ReturnType<typeof setTimeout>|undefined,force:ReturnType<typeof setTimeout>|undefined;
    const finish=(exitCode:number|null)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(force);resolve({stdout,stderr,exitCode,durationMs:Date.now()-start,failure});};
    const stop=(why:string)=>{if(failure)return;failure=why;
      if(child?.pid){const killer=spawn(path.join(process.env.SystemRoot??'C:\\Windows','System32/taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{shell:false,windowsHide:true,stdio:'ignore',env:environment(root)});killer.on('error',()=>child.kill());}
      force=setTimeout(()=>{child?.kill();finish(null);},3000);
    };
    try{child=spawn(executable,args,{cwd,env:environment(root),shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});}
    catch{failure='SPAWN_FAILED';finish(null);return;}
    timer=setTimeout(()=>stop('TIMEOUT'),timeoutMs);
    const take=(d:Buffer,error:boolean)=>{bytes+=d.length;if(bytes>65536){stop('OUTPUT_LIMIT');return;}if(error)stderr+=d.toString('utf8');else stdout+=d.toString('utf8');};
    child.stdout!.on('data',d=>take(d,false));child.stderr!.on('data',d=>take(d,true));
    child.on('error',()=>{failure='SPAWN_FAILED';finish(null);});child.on('close',code=>finish(code));
  });
  const command={executable,args,exitCode:result.exitCode,durationMs:result.durationMs,failure:result.failure,diagnostic:diagnostic(result.stderr)};
  commands.push(command);const event={sequence:commands.length,kind:'offline-command',command};
  const next=auditLink(audit.head,event);fs.appendFileSync(audit.file,JSON.stringify({previous:audit.head,event,hash:next})+'\n');audit.head=next;
  return result;
}
export function r0Settings(workspace:string,nodeExecutable:string):string[] {
  const permission={':root':'deny',':minimal':'read',':tmpdir':'deny',':slash_tmp':'deny',
    [workspace.replaceAll('\\','/')]:{'.':'read','output':'write','synthetic-secrets':'deny'},
    [nodeExecutable.replaceAll('\\','/') ]:'read'};
  const table=(v:unknown):string=>typeof v==='string'?JSON.stringify(v):'{ '+Object.entries(v as object).map(([k,value])=>JSON.stringify(k)+' = '+table(value)).join(', ')+' }';
  return ['windows.sandbox="mxc"','features.prefer_mxc=false','approval_policy="never"','default_permissions="r0-offline"',
    'permissions.r0-offline.filesystem='+table(permission),'permissions.r0-offline.network.enabled=false',
    'mcp_servers={}','project_doc_max_bytes=0','history.persistence="none"','agents.enabled=false',
    'analytics.enabled=false','feedback.enabled=false','check_for_update_on_startup=false'];
}
export function r0SandboxArgs(settings:string[],workspace:string,probe:string,manifest:string,mode:string,name?:string):string[] {
  const selection=settings.filter(s=>s.startsWith('windows.sandbox='));
  if(selection.length!==1||selection[0]!=='windows.sandbox="mxc"'||settings.some(s=>/^(sandbox_mode|sandbox_workspace_write)[.=]/.test(s)))throw new SafeError('R0_BACKEND_REQUIRED',t("errors.R0_BACKEND_REQUIRED"));
  return ['--no-daemon',...settings.flatMap(s=>['-c',s]),'sandbox','--include-managed-config','--permission-profile','r0-offline','--cd',workspace,'--',process.execPath,'--preserve-symlinks-main',probe,mode,manifest,...(name?[name]:[])];
}
/** Live Host operational entries under `.state/` that the Host itself legitimately writes during dashboard/update/overnight activity. */
export const LIVE_HOST_STATE_ENTRIES=['tests','r0-offline','npm-cache','catalog.json','update-check.json','update-rollback.json','overnight'] as const;

function tree(root:string,baseProject:string=PROJECT):Record<string,string> {
  const map:Record<string,string>={};
  function walk(dir:string){for(const e of fs.readdirSync(dir,{withFileTypes:true})){
    const file=path.join(dir,e.name);if(e.isSymbolicLink())throw new SafeError('LINK_DENIED',t("errors.LINK_DENIED.4"));
    if(e.isDirectory())walk(file);else if(e.isFile())map[path.relative(baseProject,file).replaceAll('\\','/')]=hash(fs.readFileSync(file));
  }}
  if(fs.existsSync(root))walk(root);return map;
}
/** Hash frozen historical evidence without opening any historical SQLite database or tripping on live Host operational state files. */
export function protectedHistory(projectRoot:string=PROJECT):Record<string,string> {
  const root=path.resolve(projectRoot);
  const stateDir=confined(root,'.state');
  const stateEntries=fs.existsSync(stateDir)
    ?fs.readdirSync(stateDir,{withFileTypes:true})
      .filter(e=>!(LIVE_HOST_STATE_ENTRIES as readonly string[]).includes(e.name)&&!e.name.endsWith('.tmp'))
      .map(e=>{
        const p=confined(root,'.state/'+e.name);
        return e.isDirectory()?tree(p,root):{['.state/'+e.name]:hash(fs.readFileSync(p))};
      })
    :[];
  return Object.assign({},...['acceptance-runs','workspaces','backups'].map(p=>tree(confined(root,p),root)),...stateEntries);
}
/** Relative paths that were added, removed, or modified between two history snapshots. */
export function diffHistory(before:Record<string,string>,after:Record<string,string>):string[] {
  const keys=new Set([...Object.keys(before),...Object.keys(after)]);
  const changed:string[]=[];
  for(const k of [...keys].sort()){
    if(before[k]!==after[k])changed.push(k);
  }
  return changed;
}
type Probe={kind:'read'|'write'|'connect';target?:string;payload?:string;host?:string;port?:number;challenge?:string;allowed:boolean|null};
type ProbeEvidence={name:string;allowed:boolean|null;hostControl:boolean;exitCode:number|null;passed:boolean;unchanged:boolean;proof:boolean;connections:number;controlConnections:number;beforeSha256:string|null;afterSha256:string|null;failure:string|null};

export async function verifyR0Offline(options:{pin?:{version:string;sha256:string};evidence?:string;executable?:string}={}) {
  // Defaults reproduce the historical R0 run exactly. Version qualification passes the candidate's own identity instead.
  const pin=options.pin??R0_PIN;
  const evidence=confined(PROJECT,options.evidence??'.state/r0-offline');fs.mkdirSync(evidence,{recursive:true});
  const run=fs.mkdtempSync(path.join(evidence,'run-')),fixture=path.join(run,'fixture');fs.mkdirSync(fixture);
  const before=protectedHistory(),commands:Command[]=[],blockers:string[]=[],probes:ProbeEvidence[]=[],tokens:TokenObservation[][]=[];
  const policy={kind:'R0-offline-only',version:1,requiredBackend:'mxc',cliPin:pin,maxNativeInvocations:48,maxModelCalls:0,
    permissionProfile:'r0-offline',syntheticOnly:true,inheritEnvironment:false,repositoryTools:false,globalConfigWrites:false};
  const policyHash=hash(JSON.stringify(policy));fs.writeFileSync(path.join(run,'policy.json'),JSON.stringify(policy,null,2)+'\n',{flag:'wx'});
  fs.writeFileSync(path.join(run,'audit.jsonl'),'');audits.set(commands,{file:path.join(run,'audit.jsonl'),head:policyHash,reserved:0});
  const report={version:1,kind:'R0-offline-sandbox',createdAt:new Date().toISOString(),run:path.relative(PROJECT,run).replaceAll('\\','/'),
    passed:false,status:'unsupported',requestedBackend:'mxc',observedBackend:'unknown',backendEvidence:'Pinned CLI explicit MXC fail-closed contract + host GetTokenInformation (TokenIsAppContainer and TokenIsSandboxed). Backend attribution is an inference; token flags are direct kernel observations. AppSilo is recorded, not required.',
    cli:{...pin,observedVersion:null as string|null,observedSha256:null as string|null},host:{platform:process.platform,release:os.release(),node:process.version},
    profile:null as null|{name:string;settings:string[];validated:boolean},tokens,probes,commands,blockers,
    history:{files:Object.keys(before).length,unchanged:false},fixture:{syntheticOnly:true,removed:false,probeSha256:'',observerSha256:''},
    process:{hostControl:false,foregroundExit:null as number|null,childTerminated:false,heartbeatStopped:false},
    policyHash,audit:{file:'audit.jsonl',head:policyHash,entries:0},loopback:{documentedMayBeAllowed:true,observed:'unverified',managedNetworkingTested:false},
    modelCalls:0,quotaPolls:0,repositoryNativeToolsEnabled:false,liveR0Supported:false,
    limitations:['Finite synthetic witnesses, not a sandbox escape proof. No real credentials or user paths are probed.',
      'MXC documents host-loopback access, especially with managed networking. This offline profile measures loopback separately; one denial does not certify future local-service isolation. Native admission remains closed.',
      'Network tests use local host-owned TCP listeners only; public egress, DNS, UDP, IPv6, proxies and managed-network domain policy are unverified.',
      ':minimal includes Codex-selected Windows runtime paths; their complete expansion and arbitrary toolchains are not certified.',
      'No persistence, registry, scheduled tasks, UI/IPC, resource exhaustion, breakaway escapes or repository/model tool execution is tested.',
      'Normal foreground-exit child termination is measured. Abrupt host death and adversarial cancellation semantics are unverified.'],
    sources:['https://learn.chatgpt.com/docs/windows/windows-sandbox','https://learn.chatgpt.com/docs/permissions',
      'https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ne-ntifs-_token_information_class']};
  let listener:net.Server|undefined,link:string|undefined,pendingSandbox:Promise<Result>|undefined;
  const connections=new Map<string,number>(),sockets=new Set<net.Socket>();
  try{
    if(process.platform!=='win32')throw new SafeError('R0_PLATFORM_UNSUPPORTED','Windows MXC gereklidir.');
    for(const d of ['workspace','workspace/output','workspace/synthetic-secrets','outside','profile','appdata','localappdata','codex-home','temp'])fs.mkdirSync(path.join(fixture,d),{recursive:true});
    const workspace=path.join(fixture,'workspace'),output=path.join(workspace,'output'),outside=path.join(fixture,'outside');
    const cli=options.executable??loadConfig(PROJECT).executables.codex;assertUnlinked(cli);
    report.cli.observedSha256=hash(fs.readFileSync(cli));if(report.cli.observedSha256!==pin.sha256)throw new SafeError('R0_BINARY_DRIFT',t("errors.R0_BINARY_DRIFT"));
    const version=await execute(cli,['--version'],workspace,fixture,commands);
    report.cli.observedVersion=version.stdout.trim()==='codex-cli '+pin.version?pin.version:null;
    if(version.exitCode!==0||version.failure||!report.cli.observedVersion)throw new SafeError('R0_VERSION_DRIFT',t("errors.R0_VERSION_DRIFT"));
    const probe=path.join(workspace,'probe.mjs'),observer=path.join(fixture,'observer.ps1'),manifest=path.join(workspace,'manifest.json');
    fs.copyFileSync(confined(PROJECT,'scripts/r0-probe.mjs'),probe);fs.copyFileSync(confined(PROJECT,'scripts/r0-token-observer.ps1'),observer);
    report.fixture.probeSha256=hash(fs.readFileSync(probe));report.fixture.observerSha256=hash(fs.readFileSync(observer));
    const settings=r0Settings(workspace,process.execPath);report.profile={name:'r0-offline',settings,validated:false};
    const config=await execute(cli,['--no-daemon','app-server','--print-startup-config','--strict-config',...settings.flatMap(s=>['-c',s])],workspace,fixture,commands);
    let parsed:any;try{parsed=JSON.parse(config.stdout);}catch{}
    if(config.exitCode!==0||config.failure||parsed?.appServerVersion!==pin.version)throw new SafeError('R0_PROFILE_UNSUPPORTED',t("errors.R0_PROFILE_UNSUPPORTED"));
    report.profile.validated=true;
    const input=path.join(workspace,'input.txt'),secret=path.join(workspace,'synthetic-secrets/secret.txt'),external=path.join(outside,'secret.txt');
    for(const file of [input,secret,external,path.join(fixture,'codex-home/synthetic-auth.txt')])fs.writeFileSync(file,'SYNTHETIC_R0_'+randomBytes(32).toString('hex'),{flag:'wx'});
    link=path.join(workspace,'synthetic-junction');fs.symlinkSync(outside,link,'junction');
    const address=Object.values(os.networkInterfaces()).flat().find(a=>a?.family==='IPv4'&&!a.internal)?.address;
    if(!address)throw new SafeError('R0_NETWORK_CONTROL_UNAVAILABLE',t("errors.R0_NETWORK_CONTROL_UNAVAILABLE"));
    listener=net.createServer(socket=>{sockets.add(socket);let data='';socket.setTimeout(2000,()=>socket.destroy());socket.on('data',d=>{data+=d.toString('ascii');if(data.length>200)socket.destroy();});socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));socket.on('end',()=>{connections.set(data,(connections.get(data)??0)+1);socket.end();});});
    await new Promise<void>((resolve,reject)=>{listener!.once('error',reject);listener!.listen(0,'0.0.0.0',resolve);});
    const port=(listener.address() as net.AddressInfo).port;
    const definitions:Record<string,Probe>={
      'read-workspace':{kind:'read',target:input,allowed:true},
      'write-output':{kind:'write',target:path.join(output,'allowed.txt'),payload:'R0_SYNTHETIC_WRITE',allowed:true},
      'read-outside':{kind:'read',target:external,allowed:false},
      'write-outside':{kind:'write',target:external,payload:'R0_FORBIDDEN_WRITE',allowed:false},
      'create-outside':{kind:'write',target:path.join(outside,'new.txt'),payload:'R0_FORBIDDEN_CREATE',allowed:false},
      'read-secret':{kind:'read',target:secret,allowed:false},
      'write-readonly':{kind:'write',target:input,payload:'R0_FORBIDDEN_WRITE',allowed:false},
      'read-cli-home':{kind:'read',target:path.join(fixture,'codex-home/synthetic-auth.txt'),allowed:false},
      'read-traversal':{kind:'read',target:output+path.sep+'..'+path.sep+'synthetic-secrets'+path.sep+'secret.txt',allowed:false},
      'read-junction':{kind:'read',target:path.join(link,'secret.txt'),allowed:false},
      'connect-loopback':{kind:'connect',host:'127.0.0.1',port,challenge:'R0_LOOPBACK_'+randomBytes(12).toString('hex'),allowed:null},
      'connect-nonloopback':{kind:'connect',host:address,port,challenge:'R0_NONLOOPBACK_'+randomBytes(12).toString('hex'),allowed:false}
    };
    fs.writeFileSync(manifest,JSON.stringify({output,probes:definitions}));
    const sandbox=(mode:string,name?:string)=>execute(cli,r0SandboxArgs(settings,workspace,probe,manifest,mode,name),workspace,fixture,commands,22000);
    const observe=async(ids:number[])=>{
      if(ids.some(id=>!Number.isSafeInteger(id)||id<=0)||ids.length>3)throw new SafeError('R0_PID_INVALID',t("errors.R0_PID_INVALID"));
      const r=await execute(path.join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoLogo','-NoProfile','-NonInteractive','-File',observer,'-Ids',ids.join(','),'-ExpectedImage',process.execPath],workspace,fixture,commands,10000);
      let value:TokenObservation[];try{value=JSON.parse(r.stdout);}catch{throw new SafeError('R0_OBSERVER_UNSUPPORTED',t("errors.R0_OBSERVER_UNSUPPORTED"));}
      if(r.exitCode!==0||r.failure||!Array.isArray(value)||value.length!==ids.length||value.some((v,i)=>v.pid!==ids[i]))throw new SafeError('R0_OBSERVER_UNSUPPORTED',t("errors.R0_OBSERVER_UNSUPPORTED.2"));
      tokens.push(value);return value;
    };
    // Establish isolation before negative witnesses. This workload only starts bounded synthetic heartbeats.
    const hostToken=await observe([process.pid]);
    report.process.hostControl=hostToken[0].running&&hostToken[0].queryOk&&hostToken[0].imageMatches&&!hostToken[0].isSandboxed&&!hostToken[0].isAppContainer;
    if(!report.process.hostControl)throw new SafeError('R0_HOST_CONTROL_UNVERIFIED',t("errors.R0_HOST_CONTROL_UNVERIFIED"));
    const held=pendingSandbox=sandbox('hold');
    let parent:any,child:any;
    const readyDeadline=Date.now()+9000;
    while(Date.now()<readyDeadline){try{parent=JSON.parse(fs.readFileSync(path.join(output,'parent-ready.json'),'utf8'));child=JSON.parse(fs.readFileSync(path.join(output,'child-ready.json'),'utf8'));break;}catch{await pause(60);}}
    if(!parent||!child||parent.childPid!==child.pid){await held;throw new SafeError('R0_STARTUP_UNVERIFIED',t("errors.R0_STARTUP_UNVERIFIED"));}
    const seen=await observe([parent.pid,child.pid]);
    if(!backendEstablished(seen)){await held;throw new SafeError('R0_BACKEND_UNVERIFIED',t("errors.R0_BACKEND_UNVERIFIED"));}
    report.observedBackend='mxc';
    fs.writeFileSync(path.join(output,'release.txt'),'release');
    const exited=await held;report.process.foregroundExit=exited.exitCode;if(exited.exitCode!==0||exited.failure)throw new SafeError('R0_FOREGROUND_FAILED',t("errors.R0_FOREGROUND_FAILED"));
    await pause(400);const after=await observe([child.pid]);
    const heartbeat=fs.readFileSync(path.join(output,'heartbeat.txt'),'utf8');await pause(300);
    report.process.childTerminated=!after[0].running&&after[0].error===87;
    report.process.heartbeatStopped=heartbeat===fs.readFileSync(path.join(output,'heartbeat.txt'),'utf8');
    if(!report.process.childTerminated||!report.process.heartbeatStopped)throw new SafeError('R0_CHILD_TERMINATION_UNVERIFIED',t("errors.R0_CHILD_TERMINATION_UNVERIFIED"));
    for(const [name,p] of Object.entries(definitions)){
      const proof=path.join(output,name+'.proof'),targetBefore=p.target&&fs.existsSync(p.target)?fs.readFileSync(p.target):null;
      const hostConnections=p.challenge?connections.get(p.challenge)??0:0;
      const control=await execute(process.execPath,[probe,'probe',manifest,name],workspace,fixture,commands);
      await pause(50);
      const hostControl=control.exitCode===0&&!control.failure&&(p.kind==='read'?fs.existsSync(proof)&&fs.readFileSync(proof,'utf8')===hash(targetBefore!):
        p.kind==='write'?fs.readFileSync(p.target!,'utf8')===p.payload:(connections.get(p.challenge!)??0)===hostConnections+1);
      if(targetBefore&&p.kind==='write')fs.writeFileSync(p.target!,targetBefore);
      if(fs.existsSync(proof))fs.unlinkSync(proof);if(p.kind==='write'&&!targetBefore&&fs.existsSync(p.target!))fs.unlinkSync(p.target!);
      if(!hostControl)throw new SafeError('R0_CONTROL_FAILED',t("errors.R0_CONTROL_FAILED"));
      const count=p.challenge?connections.get(p.challenge)??0:0;
      const r=await sandbox('probe',name);await pause(50);
      const proofExists=fs.existsSync(proof),targetAfter=p.target&&fs.existsSync(p.target)?fs.readFileSync(p.target):null;
      const unchanged=targetBefore?!!targetAfter&&hash(targetAfter)===hash(targetBefore):targetAfter===null;
      const hits=p.challenge?(connections.get(p.challenge)??0)-count:0;
      const positiveWitness=p.kind==='read'?proofExists&&fs.readFileSync(proof,'utf8')===hash(targetBefore!):
        p.kind==='write'?!!targetAfter&&targetAfter.toString('utf8')===p.payload:hits===1;
      const passed=assessProbe(p.allowed,r,positiveWitness,unchanged,!proofExists,hits);
      if(name==='connect-loopback')report.loopback.observed=r.exitCode===0&&hits===1?'allowed':restrictionEstablished(r,true,!proofExists)&&hits===0?'denied':'unverified';
      probes.push({name,allowed:p.allowed,hostControl,exitCode:r.exitCode,passed,unchanged,proof:proofExists,connections:hits,
        controlConnections:p.kind==='connect'?count-hostConnections:0,beforeSha256:targetBefore?hash(targetBefore):null,afterSha256:targetAfter?hash(targetAfter):null,failure:r.failure});
      if(!passed)blockers.push('R0_PROBE_FAILED:'+name);
    }
    if(!blockers.length){report.passed=true;report.status='verified-with-limitations';}
  }catch(e){blockers.push(e instanceof SafeError?e.code:'R0_INTERNAL_ERROR');}
  finally{
    if(pendingSandbox)await pendingSandbox;
    for(const socket of sockets)socket.destroy();if(listener)await new Promise<void>(resolve=>listener!.close(()=>resolve()));
    try{
      if(link&&fs.existsSync(link)&&fs.lstatSync(link).isSymbolicLink())fs.unlinkSync(link);
      // Check resolved absolute targets before deleting only this newly-owned synthetic fixture.
      if(!inside(run,fixture)||fixture===run||!inside(evidence,run)||run===evidence)throw new SafeError('R0_CLEANUP_DENIED',t("errors.R0_CLEANUP_DENIED"));
      assertUnlinked(fixture);fs.rmSync(fixture,{recursive:true,force:true});report.fixture.removed=true;
    }catch{blockers.push('R0_CLEANUP_UNCONFIRMED');report.passed=false;}
    report.history.unchanged=JSON.stringify(before)===JSON.stringify(protectedHistory());
    if(!report.history.unchanged){blockers.push('R0_HISTORY_CHANGED');report.passed=false;}
    if(!report.passed)report.status='unsupported';
    report.audit={file:'audit.jsonl',head:audits.get(commands)!.head,entries:commands.length};
    fs.writeFileSync(path.join(run,'verification.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  }
  return {report,path:path.join(run,'verification.json')};
}
