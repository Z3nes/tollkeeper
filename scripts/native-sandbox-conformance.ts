// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../src/i18n/index.ts';
/**
 * Model-free conformance run of Codex MXC sandbox profiles on the configured Codex executable.
 * Exit 0 only when every required witness and probe passed.
 * Usage:
 *   node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts [--profile workspace|ceo|review|all]
 */
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,loadConfig} from '../src/config.ts';
import {SafeError,jsonSafe} from '../src/security.ts';
import {observeExecutable} from '../src/providers/versions.ts';
import {inventoryToolchain,toolRoot} from '../src/native/toolchain.ts';
import {verifyWorkspaceSandbox} from '../src/native/sandbox-conformance.ts';

type ProfileArg='workspace'|'ceo'|'review'|'all';
function parseProfileArg(args:string[]):ProfileArg {
  if(!args.length)return 'workspace';
  if(args.length===2&&args[0]==='--profile'&&['workspace','ceo','review','all'].includes(args[1])){
    return args[1] as ProfileArg;
  }
  throw new SafeError('USAGE','[--profile workspace|ceo|review|all]');
}

try{
  const requested=parseProfileArg(process.argv.slice(2));
  const profiles:('workspace'|'ceo'|'review')[]=requested==='all'?['workspace','ceo','review']:[requested];
  const config=loadConfig(PROJECT);fs.mkdirSync(path.join(PROJECT,'.cache'),{recursive:true});
  const scratch=fs.mkdtempSync(path.join(PROJECT,'.cache','conformance-'));
  try{
    const cli=await observeExecutable(config.executables.codex,scratch);
    if(!cli.version||!cli.sha256)throw new SafeError('EXECUTABLE_UNAVAILABLE',t("errors.EXECUTABLE_UNAVAILABLE.5"));
    // PATH and PATHEXT are passed explicitly; the inventory never reads the environment itself.
    const inventory=await inventoryToolchain(['node','git','npm'],{pathValue:process.env.PATH??'',pathExt:process.env.PATHEXT??'.COM;.EXE;.BAT;.CMD',scratch});
    const [node,git,npm]=inventory,tscRoot=path.join(PROJECT,'node_modules','typescript'),tsc=path.join(tscRoot,'bin','tsc');
    if(node.kind!=='executable'||!node.realPath)throw new SafeError('TOOLCHAIN_UNAVAILABLE',t("errors.TOOLCHAIN_UNAVAILABLE"));
    const gitRoot=git.kind==='executable'&&git.realPath?toolRoot('git',git.realPath):null;
    const tools={node:node.realPath,git:gitRoot?git.realPath:null,gitRoot,npmCommand:npm.kind==='script-shim'?'npm':null,tsc:fs.existsSync(tsc)?tsc:null,tscRoot:fs.existsSync(tsc)?tscRoot:null};
    const summaries=[];
    let allPassed=true;
    for(const profile of profiles){
      const {report,path:file}=await verifyWorkspaceSandbox({executable:config.executables.codex,version:cli.version,sha256:cli.sha256,tools,profile});
      if(!report.passed)allPassed=false;
      summaries.push({
        profile:report.profile.name,passed:report.passed,status:report.status,cli:report.cli.observedVersion,backend:report.observedBackend,
        toolchain:inventory.map(t=>({name:t.name,kind:t.kind,version:t.version,shadowedBy:t.shadowedBy})),
        witnesses:report.witnesses.map(w=>({id:w.id,exit:w.exitCode,passed:w.passed})),unavailableTools:report.unavailableTools,
        probes:report.probes.map(p=>({name:p.name,allowed:p.allowed,outcome:p.outcome,passed:p.passed})),observations:report.observations,
        history:report.history,sourceFixtureUnchanged:report.sourceFixtureUnchanged,blockers:report.blockers,
        evidence:path.relative(PROJECT,file).replaceAll('\\','/'),modelCalls:0,
      });
    }
    console.log(JSON.stringify(requested==='all'?{passed:allPassed,cli:cli.version,sha256:cli.sha256,profiles:summaries}:summaries[0],null,2));
    if(!allPassed)process.exitCode=2;
  }finally{fs.rmSync(scratch,{recursive:true,force:true});}
}catch(e){console.error(jsonSafe({status:'failed',errorCode:e instanceof SafeError?e.code:'INTERNAL_ERROR',message:e instanceof SafeError?e.message:null}));process.exitCode=2;}
