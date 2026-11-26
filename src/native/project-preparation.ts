// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {PROJECT} from '../config.ts';
import {assertUnlinked,SafeError} from '../security.ts';
import {
  DEFAULT_DEPS_CACHE_DIR,
  DEPENDENCY_RETRY_DELAYS_MS,
  TRANSIENT_FS_ERROR,
  cleanNodeModulesCaches,
  computeDependencyTemplateKey,
  copyNodeModulesTree,
  defenderExclusionHint,
  probeToolVersion,
  readValidDependencyTemplate,
  saveDependencyTemplate,
} from './deps-template.ts';
import {manifestClean,removeTree} from './manifest.ts';
import type {ProgressPayload} from './progress.ts';
import type {WorkspaceManifest} from './manifest.ts';
import {runProjectCommand} from './project-output.ts';
import {buildRunManifest,cleanRunOutputs} from './run-project.ts';
import type {DependencyPlan} from './run-project.ts';
import {dependencySandboxArgs,SCRATCH_DIRECTORIES,workspaceEnvironment} from './sandbox-profile.ts';
import {npmCliPath} from './verification.ts';
import type {HostVerification} from './verification.ts';

export type DependencyAttempt={ok:boolean;durationMs:number;exitCode:number|null;failure:string|null;outputTail?:string};
export type DependencyResult=DependencyAttempt&{
  manager:DependencyPlan['manager'];
  attempts?:DependencyAttempt[];
  templateStatus?:'reused'|'created';
  templateKey?:string;
  hint?:string;
};
type BaselineResult=Pick<HostVerification,'passed'|'commands'|'reasons'|'protectedFilesTouched'>;
export interface ProjectPreparation {dependency:DependencyResult|null;baseline:BaselineResult|null;blocked:string|null;}

export async function runDependencyCommand(
  request:Parameters<typeof runProjectCommand>[0],
  run=runProjectCommand,
  pause:(ms:number,signal:AbortSignal)=>Promise<unknown>=(ms:number,signal:AbortSignal)=>delay(ms,undefined,{signal}),
  options?:{partialTreeDir?:string;retryDelaysMs?:readonly number[];projectRoot?:string},
) {
  const started=Date.now();
  const delays=options?.retryDelaysMs??DEPENDENCY_RETRY_DELAYS_MS;
  const summarize=({closed,exitCode,failure,durationMs,outputTail}:Awaited<ReturnType<typeof runProjectCommand>>):DependencyAttempt=>
    ({ok:closed&&exitCode===0&&failure===null,exitCode,failure,durationMs,outputTail});
  const attempts:DependencyAttempt[]=[];
  for(let attemptIndex=0;attemptIndex<=delays.length;attemptIndex++){
    const res=await run(request);
    const summary=summarize(res);
    attempts.push(summary);
    if(summary.ok)break;
    const retryable=res.closed&&res.failure===null&&res.exitCode!==null&&res.exitCode!==0&&TRANSIENT_FS_ERROR.test(res.outputTail);
    if(!retryable||attemptIndex>=delays.length)break;
    if(options?.partialTreeDir&&fs.lstatSync(options.partialTreeDir,{throwIfNoEntry:false})){
      try{removeTree(options.partialTreeDir);}catch{/* best-effort cleanup before retry */}
    }
    try{
      await pause(delays[attemptIndex],request.signal);
      if(request.signal.aborted)break;
    }catch(error){
      if(!request.signal.aborted)throw error;
      break;
    }
  }
  const last=attempts.at(-1)!;
  const hint=!last.ok&&!request.signal.aborted?defenderExclusionHint(attempts,options?.projectRoot):undefined;
  return {
    ...last,
    ...(request.signal.aborted?{ok:false,failure:'CANCELLED'}:{}),
    ...(hint?{hint}:{}),
    durationMs:Date.now()-started,
    attempts,
  };
}

export async function prepareRunProject(source:string,initial:WorkspaceManifest,plan:DependencyPlan|null,_fixBaseline:boolean,
  steps:{install?:()=>Promise<Omit<DependencyResult,'manager'>>;verify:(baseline:WorkspaceManifest)=>Promise<BaselineResult>;onProgress?:(phase:ProgressPayload)=>void}):Promise<ProjectPreparation> {
  if(!plan){
    steps.onProgress?.({kind:'host-verify',detail:'baseline'});
    const {passed,commands,reasons,protectedFilesTouched}=await steps.verify(initial);
    return {dependency:null,baseline:{passed,commands,reasons,protectedFilesTouched},blocked:passed?null:'PROJECT_BASELINE_FAILED'};
  }
  if(!steps.install)throw new SafeError('PROJECT_INSTALL_REQUIRED',t("errors.PROJECT_INSTALL_REQUIRED"));
  steps.onProgress?.({kind:'deps'});
  const dependency={manager:plan.manager,...await steps.install()};
  if(!dependency.ok)return {dependency,baseline:null,blocked:dependency.failure??'PROJECT_DEPENDENCIES_FAILED'};
  cleanRunOutputs(source);
  const installed=buildRunManifest(source);
  if(!manifestClean(installed)||installed.excludedSecrets?.length||installed.gitState!==initial.gitState||
      JSON.stringify(installed.files)!==JSON.stringify(initial.files))
    return {dependency,baseline:null,blocked:'PROJECT_INSTALL_CHANGED_SOURCE'};
  steps.onProgress?.({kind:'host-verify',detail:'baseline'});
  const {passed,commands,reasons,protectedFilesTouched}=await steps.verify(installed);
  const baseline={passed,commands,reasons,protectedFilesTouched};
  // Only command exit failures are candidates for repair. Sandbox transport and integrity failures stop here.
  // Always proceed on repairable baseline failure, pass it to the CEO, and require final Host verification to pass.
  const repairable=commands.some(c=>!c.passed)&&commands.every(c=>c.failure===null)&&reasons.every(reason=>reason.startsWith('COMMAND_FAILED:'));
  return {dependency,baseline,blocked:passed||repairable?null:'PROJECT_BASELINE_FAILED'};
}

export interface InstallRunDependenciesOptions {
  depsRoot?:string;
  projectPath?:string;
  projectRoot?:string;
  nodeVersion?:string;
  managerVersion?:string;
  platform?:string;
  run?:typeof runProjectCommand;
  pause?:(ms:number,signal:AbortSignal)=>Promise<void>;
  retryDelaysMs?:readonly number[];
  copyTree?:typeof copyNodeModulesTree;
  useRobocopy?:boolean;
}

export async function installRunDependencies(
  plan:DependencyPlan,
  workspace:string,
  scratch:string,
  executable:string,
  tools:{node:string;git:string;gitRoot:string},
  signal:AbortSignal,
  options:InstallRunDependenciesOptions={},
):Promise<Omit<DependencyResult,'manager'>> {
  const started=Date.now(),nodeDirectory=path.dirname(tools.node),pathDirectories=[nodeDirectory,path.dirname(tools.git)];
  const readRoots=[nodeDirectory,tools.gitRoot];
  for(const directory of SCRATCH_DIRECTORIES){
    if(directory!=='npm-cache'||plan.manager!=='npm')fs.mkdirSync(path.join(scratch,directory),{recursive:true});
  }
  let argv:string[];
  let managerVersion=options.managerVersion;
  let npmCli:string|null=null;
  if(plan.manager==='npm'){
    const cli=npmCliPath(tools.node);
    if(!fs.existsSync(cli))return {ok:false,durationMs:Date.now()-started,exitCode:null,failure:'PROJECT_NPM_UNAVAILABLE'};
    npmCli=cli;
    argv=[tools.node,cli,...plan.args];
    managerVersion??=probeToolVersion(tools.node,[cli,'--version']);
  }else{
    const tool=(process.env.PATH??'').split(';').map(dir=>dir.replace(/^"(.*)"$/,'$1'))
      .filter(dir=>path.isAbsolute(dir)).flatMap(dir=>['.exe','.cmd'].map(ext=>path.join(dir,plan.manager+ext)))
      .find(file=>fs.statSync(file,{throwIfNoEntry:false})?.isFile());
    if(!tool)return {ok:false,durationMs:Date.now()-started,exitCode:null,failure:'PROJECT_MANAGER_UNSUPPORTED'};
    const resolved=fs.realpathSync.native(tool),directory=path.dirname(resolved);
    if(!readRoots.includes(directory))readRoots.push(directory);
    pathDirectories.push(directory);
    managerVersion??=probeToolVersion(resolved,['--version']);
    if(path.extname(resolved).toLowerCase()==='.cmd'){
      if(/["%\r\n]/.test(resolved))throw new SafeError('PROJECT_MANAGER_UNSUPPORTED',t("errors.PROJECT_MANAGER_UNSUPPORTED"));
      const run='const {spawnSync}=require("node:child_process");process.exitCode=spawnSync(process.env.COMSPEC,["/d","/s","/c",process.argv[1]],{stdio:"inherit",windowsVerbatimArguments:true}).status??1;';
      argv=[tools.node,'--input-type=commonjs','-e',run,'--','""'+resolved+'" '+plan.args.join(' ')+'"'];
    }else argv=[resolved,...plan.args];
  }

  const nodeVersion=options.nodeVersion??probeToolVersion(tools.node,['--version']);
  const platform=options.platform??process.platform;
  const lockPath=path.join(workspace,plan.lock);
  const lockContent=fs.existsSync(lockPath)?fs.readFileSync(lockPath):Buffer.alloc(0);
  const templateKey=computeDependencyTemplateKey({
    lockfileName:plan.lock,
    lockfileContent:lockContent,
    nodeVersion,
    managerVersion:managerVersion??'unknown',
    platform,
  });
  const depsRoot=path.resolve(options.depsRoot??DEFAULT_DEPS_CACHE_DIR);
  const copyTree=options.copyTree??copyNodeModulesTree;
  const targetNodeModules=path.join(workspace,'node_modules');

  // 1. Reuse verified template if present.
  const cached=readValidDependencyTemplate(depsRoot,templateKey);
  if(cached){
    try{
      await copyTree(path.join(depsRoot,templateKey,'node_modules'),targetNodeModules,{signal,useRobocopy:options.useRobocopy});
      return {
        ok:true,
        durationMs:Date.now()-started,
        exitCode:0,
        failure:null,
        attempts:[],
        templateStatus:'reused',
        templateKey,
      };
    }catch{
      // Fall through to rebuild template if the cached copy is unreadable/corrupted.
      if(fs.lstatSync(targetNodeModules,{throwIfNoEntry:false})){
        try{removeTree(targetNodeModules);}catch{/* ignore */}
      }
    }
  }

  // 2. Build template with up to 4 attempts (backoff 2, 5, 10 s), cleaning partial node_modules between retries.
  const spec={workspace,scratch,readRoots};
  const env:NodeJS.ProcessEnv={...workspaceEnvironment(spec,pathDirectories),npm_config_offline:'false',npm_config_logs_max:'0',ASTRO_TELEMETRY_DISABLED:'1'};
  let npmCache:string|undefined;
  if(plan.manager==='npm'){
    npmCache=path.join(options.projectRoot??PROJECT,'.cache','npm-cache');
    assertUnlinked(npmCache);
    fs.mkdirSync(npmCache,{recursive:true});
    assertUnlinked(npmCache);
    env.npm_config_cache=npmCache;
  }
  const runCmd=options.run??runProjectCommand;
  const installRes=await runDependencyCommand(
    {executable,args:dependencySandboxArgs(spec,argv,npmCache),cwd:workspace,env,signal,timeoutMs:600_000,maxBytes:4*1024*1024},
    runCmd,
    options.pause,
    {partialTreeDir:targetNodeModules,retryDelaysMs:options.retryDelaysMs,projectRoot:options.projectRoot},
  );
  if(!installRes.ok){
    return {
      ...installRes,
      durationMs:Date.now()-started,
      failure:installRes.failure??'PROJECT_DEPENDENCIES_FAILED',
      templateKey,
    };
  }

  // 3. Verify npm template with `npm ls --omit=dev --depth=0` (exit 0).
  if(plan.manager==='npm'&&npmCli){
    const verifyArgv=[tools.node,npmCli,'ls','--omit=dev','--depth=0'];
    const verifyRes=await runCmd({
      executable,
      args:dependencySandboxArgs(spec,verifyArgv,npmCache),
      cwd:workspace,
      env:{...env,npm_config_offline:'true'},
      signal,
      timeoutMs:120_000,
      maxBytes:2*1024*1024,
    });
    if(!verifyRes.closed||verifyRes.failure!==null||verifyRes.exitCode!==0){
      if(fs.lstatSync(targetNodeModules,{throwIfNoEntry:false})){
        try{removeTree(targetNodeModules);}catch{/* ignore */}
      }
      const attempts=[...installRes.attempts,{
        ok:false,durationMs:verifyRes.durationMs,exitCode:verifyRes.exitCode,
        failure:verifyRes.failure??'PROJECT_DEPENDENCIES_FAILED',outputTail:verifyRes.outputTail,
      }];
      return {
        ok:false,
        durationMs:Date.now()-started,
        exitCode:verifyRes.exitCode,
        failure:verifyRes.failure??'PROJECT_DEPENDENCIES_FAILED',
        outputTail:verifyRes.outputTail,
        attempts,
        templateKey,
        ...(defenderExclusionHint(attempts,options.projectRoot)?{hint:defenderExclusionHint(attempts,options.projectRoot)}:{}),
      };
    }
  }

  // 4. Clean build caches and persist verified template under .state/deps/<key>/node_modules.
  cleanNodeModulesCaches(targetNodeModules);
  if(fs.existsSync(targetNodeModules)){
    try{
      await saveDependencyTemplate(depsRoot,templateKey,targetNodeModules,{
        version:1,
        key:templateKey,
        manager:plan.manager,
        lockfile:plan.lock,
        nodeVersion,
        managerVersion:managerVersion??'unknown',
        platform,
        ...(options.projectPath?{projectPath:options.projectPath}:{}),
        createdAt:new Date().toISOString(),
        verified:true,
        attempts:installRes.attempts.length,
      },{signal,useRobocopy:options.useRobocopy});
    }catch{
      // Saving the template is best-effort; the run's own node_modules is already installed and verified.
    }
  }

  return {
    ...installRes,
    durationMs:Date.now()-started,
    templateStatus:'created',
    templateKey,
  };
}
