// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Independent Host verification of what a native session left in its workspace.
 *
 * Nothing the session said is used. The Host reads the workspace itself, compares it with the baseline it created,
 * classifies every change against the task scope, checks that the repository metadata it owns is untouched, and runs
 * the registered commands itself — inside the same sandbox, because what they execute was written by the session.
 * Delivery is a copy of exactly the accepted files, each checked against the hash that was verified.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {SafeError,inside} from '../security.ts';
import {assessChanges} from './changes.ts';
import type {ChangeAssessment,ChangeScope} from './changes.ts';
import type {ImageStandIn} from './image-stand-in.ts';
import {assertAgentVisible,isAgentExcluded} from './agent-exclude.ts';
import {copyTree} from './workspace.ts';
import {buildManifest,manifestClean,removeTree} from './manifest.ts';
import type {ManifestLimits,WorkspaceManifest} from './manifest.ts';
import {runNativeProcess} from './process.ts';
import {runProjectCommand,UE5_DIAGNOSTIC} from './project-output.ts';
import {SCRATCH_DIRECTORIES,workspaceEnvironment,workspaceSandboxArgs,workspaceSettings} from './sandbox-profile.ts';
import type {WorkspaceSandboxSpec} from './sandbox-profile.ts';
import {aliasKey} from './path-policy.ts';
import {buildRunManifest,cleanRunOutputs} from './run-project.ts';
import {assertUe5BuildPaths,UE5_PROTECTED_PATHS,ue5ReadRoots} from './ue5.ts';
import type {Ue5Project} from './ue5.ts';
import {checkUe5HostSources,isUe5DirectoryDenial,UE5_HOST_SOURCE_DENIED,ue5SanitizeOutputLine} from './ue5-host-policy.ts';
import type {Ue5HostBuildRunner} from './ue5-host-build.ts';

export const npmCliPath=(node:string)=>path.join(path.dirname(node),'node_modules','npm','bin','npm-cli.js');

export interface VerificationCommand {
  id:string;
  /** argv[0] is an absolute executable. Registered by the Host with the task; never taken from a session. */
  argv:string[];expectExit:number;timeoutMs:number;
}
export function resolveVerificationCommands(commands:VerificationCommand[],tools:{node:string;git:string|null}):VerificationCommand[] {
  const win=process.env.SystemRoot??'C:\\Windows';
  return commands.map(command=>{
    const npm=command.argv[0]==='{npm}';
    const head=npm||command.argv[0]==='{node}'?tools.node:command.argv[0]==='{git}'?tools.git:
      command.argv[0]==='{cmd}'?path.join(win,'System32','cmd.exe'):null;
    if(!head)throw new SafeError('NATIVE_TASK_INVALID',t("errors.NATIVE_TASK_INVALID.5"));
    return {...command,argv:[head,...(npm?[npmCliPath(head)]:[]),...command.argv.slice(1)]};
  });
}
export interface VerificationSpec {scope:ChangeScope;commands:VerificationCommand[];}
export interface CommandVerdict {id:string;expectExit:number;exitCode:number|null;failure:string|null;passed:boolean;durationMs:number;outputTail?:string;mode?:'sandbox'|'host-build';}
export interface HostVerification {
  passed:boolean;
  /** Fixed codes. Empty when passed. */
  reasons:string[];
  workspace:{files:number;links:number;special:number;hardLinked:number;unstable:number;rootAliased:boolean};
  repositoryUnchanged:boolean;changes:ChangeAssessment;commands:CommandVerdict[];
  /** Every file the session left is byte-identical after the Host's own commands ran. */
  stableDuringVerification:boolean;filesAddedByVerification:number;
  /** Paths the Host's own commands added (caches, reports). Bounded. A repair round removes them before the session resumes. */
  addedByVerification:string[];
  /** Manifest of the workspace as the session left it; what the verdict and the delivery refer to. */
  after:WorkspaceManifest;
  protectedFilesTouched:string[];
}
export interface VerifyOptions {
  workspace:string;baseline:WorkspaceManifest;executable:string;sandbox:WorkspaceSandboxSpec;pathDirectories:string[];
  spec:VerificationSpec;signal:AbortSignal;limits?:ManifestLimits;realProject?:boolean;baselineOnly?:boolean;
  /** Injectable for tests; the default runs the command through `codex sandbox` with the workspace profile. */
  privacy?:{patterns:readonly string[];privateInputs:string;standIns?:readonly ImageStandIn[]};
  run?:(command:VerificationCommand,workspace:string)=>Promise<Pick<CommandVerdict,'exitCode'|'failure'|'durationMs'|'outputTail'>>;
  ue5Host?:{project:Ue5Project;baseline:WorkspaceManifest;node:string;run:Ue5HostBuildRunner;onStart:()=>void};
}
function privateBuildTail(output:string|undefined):string {
  // The build can read private assets. Retain only fixed stage labels, never command-supplied text.
  const stages:[RegExp,string][]=[
    [/\[content\].*Syncing content/i,t("verification.1")],
    [/\[types\].*Generated/i,t("verification.2")],
    [/\[build\].*Collecting build info/i,t("verification.3")],
    [/\[build\].*Building static entrypoints/i,t("verification.4")],
    [/\[vite\].*(?:built|building)/i,t("verification.5")],
    [/generating static routes/i,t("verification.6")],
    [/generating optimized images/i,t("verification.7")],
    [/▶\s+\/_astro\//,t("verification.8")],
    [/optimized image/i,t("verification.9")],
    [/\[build\].*(?:Complete|page\(s\) built)/i,t("verification.10")],
  ];
  const lines=(output??'').split('\n').flatMap(line=>stages.find(([pattern])=>pattern.test(line))?.[1]??[]);
  return lines.slice(-8).join('\n')||t("verification.11");
}

const ID=/^[a-z0-9][a-z0-9-]{0,39}$/;
export async function verifyWorkspace(options:VerifyOptions):Promise<HostVerification> {
  const {spec}=options;
  if(!Array.isArray(spec.commands)||spec.commands.length>16||new Set(spec.commands.map(c=>c.id)).size!==spec.commands.length||
    spec.commands.some(c=>!ID.test(c.id)||!Array.isArray(c.argv)||!c.argv.length||c.argv.some(a=>typeof a!=='string')||!path.isAbsolute(c.argv[0])||!Number.isInteger(c.expectExit)||!Number.isInteger(c.timeoutMs)||c.timeoutMs<1000||c.timeoutMs>3600000))
    throw new SafeError('VERIFICATION_SPEC_INVALID',t("errors.VERIFICATION_SPEC_INVALID"));
  const profile=options.sandbox.ue5?'ue5':'npm';
  if(options.sandbox.ue5)assertUe5BuildPaths(options.workspace,options.sandbox.scratch);
  const manifest=()=>options.realProject?buildRunManifest(options.workspace,profile):buildManifest(options.workspace,options.limits);
  assertAgentVisible(options.workspace,options.privacy?.patterns??[],options.privacy?.standIns);
  const after=manifest(),reasons:string[]=[];
  const protectedNames=new Set([...(options.baseline.protectedFiles??[]),...(after.protectedFiles??[])].map(aliasKey));
  const scope=options.ue5Host?{...spec.scope,protectedPaths:[...new Set([...(spec.scope.protectedPaths??[]),...UE5_PROTECTED_PATHS])]}:spec.scope;
  const changes=assessChanges(options.baseline.files,after.files,scope,protectedNames);
  const protectedFilesTouched=[...changes.rejected.filter(change=>change.reason==='protected-path').map(change=>change.path),...(after.excludedSecrets??[])];
  if(after.dependencyState!==options.baseline.dependencyState)protectedFilesTouched.push('node_modules/');
  if(after.links.length)reasons.push('WORKSPACE_LINKS');if(after.special.length)reasons.push('WORKSPACE_SPECIAL');
  if(after.hardLinked.length)reasons.push('WORKSPACE_HARDLINKS');if(after.unstable.length)reasons.push('WORKSPACE_UNSTABLE');
  if(after.rootAliased)reasons.push('WORKSPACE_ROOT_ALIASED');
  const repositoryUnchanged=after.gitState===options.baseline.gitState;if(!repositoryUnchanged)reasons.push('REPOSITORY_CHANGED');
  if(changes.rejected.length||protectedFilesTouched.length)reasons.push('CHANGES_REJECTED');if(changes.limitExceeded)reasons.push('CHANGE_LIMIT');
  if(options.baselineOnly&&changes.accepted.length)reasons.push('BASELINE_SOURCE_CHANGED');
  if(!options.baselineOnly&&!changes.accepted.length&&!changes.rejected.length)reasons.push('NO_CHANGES');
  const commands:CommandVerdict[]=[];let stable=true,added=0,addedPaths:string[]=[];
  // The Host's commands run only in a workspace that is already structurally acceptable.
  if(!reasons.length){
    if(options.realProject)cleanRunOutputs(options.workspace,profile);
    // Use the same short, Host-only parent for baseline and post-delivery verification.
    const privacy=options.privacy;
    const verificationRoot=privacy?fs.mkdtempSync(path.join(path.dirname(privacy.privateInputs),'verify-private-')):null;
    const commandWorkspace=verificationRoot?path.join(verificationRoot,'workspace'):options.workspace;
    const commandScratch=verificationRoot?path.join(verificationRoot,'scratch'):options.sandbox.scratch;
    try{
      if(verificationRoot&&privacy){
        const limits={maxDepth:64,maxFiles:250_000,maxBytes:4_000_000_000};
        for(const dir of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(commandScratch,dir),{recursive:true});
        copyTree(options.workspace,commandWorkspace,
          relative=>relative.toLowerCase()==='.git'||isAgentExcluded(relative,privacy.patterns),limits);
        copyTree(privacy.privateInputs,commandWorkspace,()=>false,limits);
      }
      const sandbox={...options.sandbox,workspace:commandWorkspace,scratch:commandScratch};
      const settings=workspaceSettings(sandbox),env=workspaceEnvironment({...sandbox,realProject:options.realProject},options.pathDirectories);
      const run=options.run??(async(command:VerificationCommand)=>{
        const request={executable:options.executable,args:workspaceSandboxArgs(settings,commandWorkspace,command.argv),cwd:commandWorkspace,env,signal:options.signal,timeoutMs:command.timeoutMs};
        const r:Awaited<ReturnType<typeof runNativeProcess>>&{outputTail?:string}=options.realProject
          ?await runProjectCommand(request,options.sandbox.ue5?UE5_DIAGNOSTIC:undefined):await runNativeProcess(request);
        const ue5Denied=options.sandbox.ue5&&r.exitCode!==0&&
          (r.exitCode!==null&&(r.exitCode>>>0)===0xc0000142||/0x(?:c0000142|80070005)|UnauthorizedAccessException|access (?:is )?denied|sandbox.*(?:failed|denied)/i.test(r.outputTail??''));
        return {exitCode:r.exitCode,failure:r.failure??(ue5Denied?'UE5_SANDBOX_BUILD_FAILED':null),durationMs:r.durationMs,
          ...(r.outputTail!==undefined?{outputTail:r.outputTail}:{})};
      });
      for(const command of spec.commands){
        let r=await run(command,commandWorkspace),mode:CommandVerdict['mode']=options.sandbox.ue5?'sandbox':undefined;
        const host=options.ue5Host;
        if(host&&command.id==='ue5-build'){
          const denied=r.failure==='UE5_SANDBOX_BUILD_FAILED'&&isUe5DirectoryDenial(r.outputTail??'',host.project.engineRoot);
          const sanitize=ue5SanitizeOutputLine([options.workspace,...ue5ReadRoots(host.project)]);
          if(r.outputTail)r={...r,outputTail:r.outputTail.split('\n').map(sanitize).join('\n')};
          if(denied&&!options.signal.aborted){
            // Retry only on the same verified inputs and discard any sandbox-generated outputs.
            if(JSON.stringify(manifest())!==JSON.stringify(after)){reasons.push('WORKSPACE_CHANGED_DURING_VERIFICATION');break;}
            // Include deltas inherited from earlier Worker tasks when checking the copy against the untouched project.
            const hostChanges=assessChanges(host.baseline.files,after.files,{
              ...scope,paths:['Source/**'],deletePaths:['Source/**'],
              maxFiles:after.files.length+host.baseline.files.length,maxTotalBytes:after.totalBytes+host.baseline.totalBytes,
            },protectedNames);
            if(hostChanges.rejected.length||hostChanges.limitExceeded){
              protectedFilesTouched.push(...hostChanges.rejected.filter(change=>change.reason==='protected-path').map(change=>change.path));
              reasons.push('CHANGES_REJECTED');break;
            }
            const rejected=checkUe5HostSources(options.workspace,host.project,hostChanges.accepted);
            if(rejected){
              reasons.push(UE5_HOST_SOURCE_DENIED);
              commands.push({id:command.id,expectExit:command.expectExit,passed:false,exitCode:null,failure:UE5_HOST_SOURCE_DENIED,
                durationMs:r.durationMs,mode,outputTail:'Host build blocked by source policy at '+rejected});
              break;
            }
            cleanRunOutputs(options.workspace,profile);
            mode='host-build';host.onStart();
            r=await host.run({project:host.project,node:host.node,workspace:commandWorkspace,scratch:commandScratch,signal:options.signal});
            if(r.outputTail)r={...r,outputTail:r.outputTail.split('\n').map(sanitize).join('\n')};
          }
        }
        const isNpmBuild=command.id==='build'||
          path.basename(command.argv[1]??'')==='npm-cli.js'&&command.argv.slice(2).join(' ')==='run build';
        if(isNpmBuild&&r.failure==='TIMEOUT'){
          r={...r,failure:'HOST_BUILD_TIMEOUT',...(privacy?{outputTail:privateBuildTail(r.outputTail)}:{})};
        }else if(verificationRoot){
          delete r.outputTail;
        }
        const passed=r.failure===null&&r.exitCode===command.expectExit;
        commands.push({id:command.id,expectExit:command.expectExit,passed,...r,...(mode?{mode}:{})});
        if(r.failure==='UE5_SANDBOX_BUILD_FAILED'){reasons.push(r.failure);break;}
        if(!passed)reasons.push(r.failure==='HOST_BUILD_TIMEOUT'?r.failure:'COMMAND_FAILED:'+command.id);
      }
    }finally{if(verificationRoot)removeTree(verificationRoot);}
    // What was verified must still be what is on disk: a test run may add caches, never alter or remove a file.
    const later=manifest(),known=new Map(later.files.map(f=>[f.path,f.sha256]));
    if(later.dependencyState!==after.dependencyState)protectedFilesTouched.push('node_modules/');
    protectedFilesTouched.push(...(later.excludedSecrets??[]));
    stable=manifestClean(later)&&!later.excludedSecrets?.length&&later.dependencyState===after.dependencyState&&later.gitState===after.gitState&&after.files.every(f=>known.get(f.path)===f.sha256);
    added=later.files.length-after.files.length;
    const before=new Set(after.files.map(f=>f.path));addedPaths=later.files.filter(f=>!before.has(f.path)).map(f=>f.path).slice(0,10000);
    if(!stable||options.baselineOnly&&added!==0)reasons.push('WORKSPACE_CHANGED_DURING_VERIFICATION');
    if(options.realProject)cleanRunOutputs(options.workspace,profile);
  }
  return {passed:reasons.length===0,reasons,workspace:{files:after.files.length,links:after.links.length,special:after.special.length,hardLinked:after.hardLinked.length,unstable:after.unstable.length,rootAliased:after.rootAliased},
    repositoryUnchanged,changes,commands,stableDuringVerification:stable,filesAddedByVerification:added,addedByVerification:addedPaths,after,protectedFilesTouched};
}
export interface Delivery {directory:string;changesSha256:string;files:number;deletions:number;bytes:number;}
/**
 * Copies exactly the accepted changes out of the workspace. Each file is re-hashed as it is copied and must equal the
 * verified hash. The original repository is not touched: applying a delivery is a separate, separately authorized step.
 */
export function writeDelivery(directory:string,workspace:string,verification:HostVerification):Delivery {
  if(!verification.passed)throw new SafeError('DELIVERY_DENIED',t("errors.DELIVERY_DENIED"));
  if(fs.existsSync(directory))throw new SafeError('DELIVERY_EXISTS','Teslim dizini zaten var.');
  fs.mkdirSync(path.join(directory,'files'),{recursive:true});let bytes=0,files=0,deletions=0;
  for(const change of verification.changes.accepted){
    if(change.kind==='delete'){deletions++;continue;}
    const from=path.join(workspace,...change.path.split('/')),to=path.join(directory,'files',...change.path.split('/'));
    if(!inside(workspace,from)||!inside(path.join(directory,'files'),to)||fs.lstatSync(from).isSymbolicLink())throw new SafeError('DELIVERY_DENIED',t("errors.DELIVERY_DENIED.2"));
    const data=fs.readFileSync(from);
    if(createHash('sha256').update(data).digest('hex')!==change.afterSha256)throw new SafeError('DELIVERY_CHANGED',t("errors.DELIVERY_CHANGED"));
    fs.mkdirSync(path.dirname(to),{recursive:true});fs.writeFileSync(to,data,{flag:'wx'});bytes+=data.length;files++;
  }
  const record=JSON.stringify({version:1,changes:verification.changes.accepted},null,2)+'\n';
  fs.writeFileSync(path.join(directory,'changes.json'),record,{flag:'wx'});
  return {directory,changesSha256:createHash('sha256').update(record).digest('hex'),files,deletions,bytes};
}
