// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {globMatch} from '../repository/inspection.ts';
import {SafeError} from '../security.ts';
import {hashFile} from './manifest.ts';
import type {ImageStandIn} from './image-stand-in.ts';
import {aliasKey} from './path-policy.ts';

export function agentExclusions(project:string,config:{agentExclude?:Record<string,string[]>}):string[]{
  const key=path.resolve(project).toLowerCase();
  return Object.entries(config.agentExclude??{}).filter(([root])=>path.resolve(root).toLowerCase()===key).flatMap(([,patterns])=>patterns);
}

export function isAgentExcluded(relative:string,patterns:readonly string[]):boolean {
  const parts=relative.split('/');
  return parts.some((_,index)=>{
    const name=parts.slice(0,index+1).join('/');
    return patterns.some(pattern=>globMatch(pattern,name)||globMatch(pattern,aliasKey(name)));
  });
}

export function excludedPathError():SafeError {
  return new SafeError('AGENT_EXCLUDED_PATH',t("errors.AGENT_EXCLUDED_PATH"));
}

export const STAND_IN_PROMPT='Some image assets are neutral placeholders by design. Do not edit, replace, delete or rename them. Do not search for their originals outside the workspace.';

export function assertAgentVisible(root:string,patterns:readonly string[],standIns:readonly ImageStandIn[]=[]):void {
  if(!patterns.length)return;
  const expected=new Map(standIns.map(record=>[record.path,record.sha256]));
  const parents=new Set<string>();
  for(const {path:relative} of standIns){
    const parts=relative.split('/');
    for(let i=1;i<parts.length;i++)parents.add(parts.slice(0,i).join('/'));
  }
  const walk=(dir:string,prefix:string)=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const relative=prefix+entry.name;
      const file=path.join(dir,entry.name);
      if(isAgentExcluded(relative,patterns)){
        if(entry.isDirectory()&&parents.has(relative)){walk(file,relative+'/');continue;}
        const hash=expected.get(relative);
        if(!hash||!entry.isFile()||fs.lstatSync(file).nlink!==1||hashFile(file).sha256!==hash)throw excludedPathError();
        expected.delete(relative);
        continue;
      }
      if(entry.isDirectory())walk(file,relative+'/');
    }
  };
  walk(root,'');
  if(expected.size)throw excludedPathError();
}
