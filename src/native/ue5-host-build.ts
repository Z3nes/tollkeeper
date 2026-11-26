// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import path from 'node:path';
import {assertUnlinked,SafeError} from '../security.ts';
import {runProjectCommand,UE5_DIAGNOSTIC} from './project-output.ts';
import {SCRATCH_DIRECTORIES,workspaceEnvironment} from './sandbox-profile.ts';
import {assertUe5BuildPaths,engineSourceDirectory,UE5_BUILD_TIMEOUT_MS,ue5BuildCmdArgs,ue5ReadRoots} from './ue5.ts';
import type {Ue5Project} from './ue5.ts';
import {assertInstalledUe5HostBuild,ue5SanitizeOutputLine} from './ue5-host-policy.ts';

export type Ue5HostBuildRequest={project:Ue5Project;node:string;workspace:string;scratch:string;signal:AbortSignal};
export type Ue5HostBuildResult={exitCode:number|null;failure:string|null;durationMs:number;outputTail?:string};
export type Ue5HostBuildRunner=(request:Ue5HostBuildRequest)=>Promise<Ue5HostBuildResult>;

const SAFE_HOST_ENV_KEYS=[
  'SystemRoot','WINDIR','SystemDrive','COMSPEC','PATHEXT','OS',
  'PROCESSOR_ARCHITECTURE','PROCESSOR_ARCHITEW6432','PROCESSOR_IDENTIFIER','PROCESSOR_LEVEL','PROCESSOR_REVISION','NUMBER_OF_PROCESSORS',
  'ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData',
  'CommonProgramFiles','CommonProgramFiles(x86)','CommonProgramW6432',
  'ALLUSERSPROFILE','PUBLIC','HOMEDRIVE','HOMEPATH','USERNAME','USERDOMAIN','COMPUTERNAME','DriverData',
] as const;

const SECRET_ENV_NAME=/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE|SESSION|PROXY|OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE|AZURE|AWS|GITHUB|GH_|NPM_|CODEX|AGY/i;

export function ue5HostBuildEnvironment(baseEnv:NodeJS.ProcessEnv,workspace:string,run:string):NodeJS.ProcessEnv {
  const env=workspaceEnvironment({workspace,scratch:run,readRoots:[],ue5:true},[]);
  const win=baseEnv.SystemRoot??env.SystemRoot??'C:\\Windows';
  const lookup=new Map<string,string>();
  for(const [k,v] of Object.entries(baseEnv))if(v!==undefined&&!SECRET_ENV_NAME.test(k))lookup.set(k.toLowerCase(),v);
  for(const key of SAFE_HOST_ENV_KEYS){
    const value=lookup.get(key.toLowerCase());
    if(value!==undefined)env[key]=value;
  }
  env.PATH=[path.join(win,'System32'),path.join(win,'System32','Wbem'),path.join(win,'System32','WindowsPowerShell','v1.0')].join(';');
  env.NUGET_PACKAGES=path.join(run,'packages');
  env.UE5_HOST_STATE=path.join(run,'ubt');
  delete env.NODE_OPTIONS;
  return env;
}

export function ue5HostBuildArgs(project:Ue5Project,workspace:string):string[] {
  return ue5BuildCmdArgs(project,workspace);
}

/** Only the Host verification coordinator calls this inside its owning Windows Job. */
export const runUe5HostBuild:Ue5HostBuildRunner=async ({project,workspace,scratch,signal})=>{
  const started=Date.now();
  const failed=(failure:string,outputTail?:string)=>({exitCode:null,failure,durationMs:Date.now()-started,...(outputTail?{outputTail}:{})});
  try{assertInstalledUe5HostBuild(project);}catch(error){
    if(error instanceof SafeError)return failed(error.code,error.message);
    throw error;
  }
  assertUnlinked(scratch);
  // Each attempt has a private environment and fresh cache, separate from the model's scratch.
  const run=fs.mkdtempSync(path.join(scratch,'ue5-host-'));
  assertUe5BuildPaths(workspace,run);
  for(const dir of [...SCRATCH_DIRECTORIES,'ubt','packages'])fs.mkdirSync(path.join(run,dir));
  const env=ue5HostBuildEnvironment(process.env,workspace,run);
  const sanitize=ue5SanitizeOutputLine([workspace,...ue5ReadRoots(project)]);
  const args=ue5HostBuildArgs(project,workspace);
  return runProjectCommand({executable:env.COMSPEC!,args,cwd:engineSourceDirectory(project),env,signal,
    timeoutMs:UE5_BUILD_TIMEOUT_MS,windowsVerbatimArguments:true},UE5_DIAGNOSTIC,sanitize,false);
};
