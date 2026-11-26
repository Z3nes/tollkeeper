// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * status                      local pre-dispatch view of every provider and surface (no network, no model)
 * check                       refresh the cached "latest release" lookup where a verified source exists (network metadata only)
 * qualify <provider>          run the model-free qualification on the configured executable and record the outcome
 * qualify <provider> --dry    same checks, nothing recorded
 * revoke <provider> <version> <reason...>
 */
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,loadConfig} from '../src/config.ts';
import {SafeError,jsonSafe} from '../src/security.ts';
import {SURFACES,UpdateChecks,VERSIONED_PROVIDERS,resolveProvider,revokeVersion,summarizeForCeo} from '../src/providers/versions.ts';
import type {VersionedProvider} from '../src/providers/versions.ts';
import {QUALIFIERS,qualifyProvider} from '../src/providers/qualification.ts';
import {RELEASE_SOURCES} from '../src/providers/release-sources.ts';

const [command,...rest]=process.argv.slice(2);
const config=loadConfig(PROJECT),cache=path.join(PROJECT,'.cache','provider-versions'),freshnessMs=config.providerVersions.freshnessHours*3600000;
const provider=(value:string|undefined):VersionedProvider=>{
  if(!(VERSIONED_PROVIDERS as readonly string[]).includes(value??''))throw new SafeError('USAGE','provider: '+VERSIONED_PROVIDERS.join(' | '));
  return value as VersionedProvider;
};
try{
  if(command==='status'&&!rest.length){
    fs.mkdirSync(path.join(PROJECT,'.cache'),{recursive:true});
    const scratch=fs.mkdtempSync(path.join(PROJECT,'.cache','status-')),checks=new UpdateChecks(cache),out=[];
    try{
      for(const p of VERSIONED_PROVIDERS){
        const configured=QUALIFIERS[p].executable(config);let installed:{version:string|null;sha256:string|null}[]=[];
        const surfaces=[];
        for(const surface of SURFACES){
          const d=await resolveProvider({project:PROJECT,provider:p,surface,configured,scratch,policy:config.providerVersions.policy,freshnessMs,checks});
          installed=d.candidates.map(c=>({version:c.version,sha256:c.sha256?.slice(0,12)??null}));
          surfaces.push({...summarizeForCeo(d),updateCheckDue:d.updateCheckDue});
        }
        out.push({provider:p,installed,latestKnown:checks.read(p),surfaces:surfaces.map(({provider:_,...s})=>s)});
      }
    }finally{fs.rmSync(scratch,{recursive:true,force:true});}
    console.log(JSON.stringify({policy:config.providerVersions.policy,freshnessHours:config.providerVersions.freshnessHours,providers:out},null,2));
  }else if(command==='check'&&!rest.length){
    const checks=new UpdateChecks(cache,RELEASE_SOURCES),out=[];
    for(const p of VERSIONED_PROVIDERS)out.push({provider:p,source:RELEASE_SOURCES[p]?'configured':'none',result:await checks.refresh(p,{freshnessMs})});
    console.log(JSON.stringify(out,null,2));
  }else if(command==='qualify'&&rest.length>=1&&rest.length<=2&&(rest[1]===undefined||rest[1]==='--dry')){
    const report=await qualifyProvider({project:PROJECT,config,qualifier:QUALIFIERS[provider(rest[0])],record:rest[1]!=='--dry'});
    console.log(JSON.stringify(report,null,2));if(report.outcome==='rejected'||report.outcome==='inconclusive')process.exitCode=2;
  }else if(command==='revoke'&&rest.length>=3){
    const count=revokeVersion(PROJECT,provider(rest[0]),rest[1],rest.slice(2).join(' ').slice(0,300),new Date().toISOString());
    console.log(JSON.stringify({revoked:count,provider:rest[0],version:rest[1]}));
  }else throw new SafeError('USAGE','status | check | qualify <provider> [--dry] | revoke <provider> <version> <reason>');
}catch(e){
  console.error(jsonSafe({status:'failed',errorCode:e instanceof SafeError?e.code:'INTERNAL_ERROR',message:e instanceof SafeError?e.message:null}));process.exitCode=2;
}
