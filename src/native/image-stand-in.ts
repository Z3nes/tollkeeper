// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {SafeError} from '../security.ts';
import {hashFile} from './manifest.ts';

export interface ImageStandIn {path:string;sha256:string;}

const formats={png:'png',jpg:'jpeg',jpeg:'jpeg',webp:'webp',avif:'avif',gif:'gif'} as const;

export async function writeImageStandIns(privateInputs:string,workspace:string):Promise<ImageStandIn[]> {
  const records:ImageStandIn[]=[];
  let sharp:typeof import('sharp').default|undefined;
  for(const entry of fs.readdirSync(privateInputs,{recursive:true,withFileTypes:true})){
    if(!entry.isFile())continue;
    const ext=path.extname(entry.name).slice(1).toLowerCase();
    if(!Object.hasOwn(formats,ext))continue;
    const format=formats[ext as keyof typeof formats];
    const original=path.join(entry.parentPath,entry.name);
    const relative=path.relative(privateInputs,original);
    const destination=path.join(workspace,relative);
    try{
      if(!sharp){
        sharp=(await import('sharp')).default;
        // Cache handles can keep disposable Windows copies open.
        sharp.cache(false);
      }
      // The original only enters the metadata reader. Generate pixels from a fixed colour.
      const {width,height,hasAlpha,mediaType}=await sharp(original).metadata();
      if(!width||!height||mediaType!=='image/'+format)throw new Error('Image format mismatch');
      const blank=sharp({create:{width,height,channels:hasAlpha?4:3,
        background:{r:128,g:128,b:128,alpha:hasAlpha?0.875:1}}});
      const data=await (format==='avif'?blank.avif({effort:0}):blank.toFormat(format)).toBuffer();
      fs.mkdirSync(path.dirname(destination),{recursive:true});
      fs.writeFileSync(destination,data,{flag:'wx'});
      records.push({path:relative.split(path.sep).join('/'),sha256:hashFile(destination).sha256});
    }catch{
      throw new SafeError('AGENT_STAND_IN_INVALID',t("errors.AGENT_STAND_IN_INVALID"));
    }
  }
  return records.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
