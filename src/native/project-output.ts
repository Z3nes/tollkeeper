// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import os from 'node:os';
import {buildOutputDecoder} from './build-output-encoding.ts';
import {stripVTControlCharacters} from 'node:util';
import {redact} from '../security.ts';
import {runNativeProcess} from './process.ts';

const MAX_BYTES=16*1024,MAX_LINES=80;
const MARKER='[REDACTED]';
type Stream='stdout'|'stderr';
const escapePattern=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

export const UE5_DIAGNOSTIC=/\b(?:error\s*(?:C\d{4}|LNK\d{4}|CS\d{4}|:)|fatal error|Unhandled exception|Exception:|UnauthorizedAccessException|access (?:is )?denied|failed to (?:create|launch|initialize)|Unable to find valid|0x(?:c0000142|80070005|e0434352))\b|\berror\s*:/i;

export function projectOutput(envs:NodeJS.ProcessEnv[],home:string,priority?:RegExp,transformLine?:(line:string)=>string,decode:(bytes:Buffer)=>string=bytes=>bytes.toString('utf8')) {
  // Only the redactor uses these values. Neither the environment nor the unredacted output enters a report.
  const values=[...new Set(envs.flatMap(env=>Object.keys(env)
    .filter(name=>/KEY|TOKEN|SECRET|PASSWORD/i.test(name))
    .flatMap(name=>(env[name]??'').split(/\r?\n/).filter(Boolean))))].sort((a,b)=>b.length-a.length);
  const valuePattern=values.length?new RegExp(values.map(escapePattern).join('|'),'g'):null;
  const homePattern=home?new RegExp([...new Set([home,home.replaceAll('\\','/'),home.replaceAll('\\','\\\\'),
    encodeURI(home.replaceAll('\\','/'))])].map(escapePattern).join('|'),'gi'):null;
  type Line={text:string;bytes:number;index:number};
  const lines:Line[]=[],diagnostics:Line[]=[];
  const streamState=()=>({chunks:[] as Buffer[],size:0,discard:false,privateKey:false,order:0,afterCR:false});
  const streams={stdout:streamState(),stderr:streamState()};
  let bytes=0,diagnosticBytes=0,lineIndex=0,sequence=0;
  const push=(text:string)=>{
    const size=Buffer.byteLength(text);
    if(size>MAX_BYTES){push(t("projectOutput.1"));return;}
    bytes+=size+Number(lines.length>0);
    const line={text,bytes:size,index:lineIndex++};
    lines.push(line);
    const reserve=priority?MAX_BYTES/2:0;
    while(lines.length>(priority?MAX_LINES/2:MAX_LINES)||bytes>MAX_BYTES-reserve)bytes-=lines.shift()!.bytes+Number(lines.length>0);
    if(priority?.test(text)&&size<reserve){
      diagnosticBytes+=size+1;
      diagnostics.push(line);
      while(diagnosticBytes>=reserve||diagnostics.length>MAX_LINES/2)diagnosticBytes-=diagnostics.shift()!.bytes+1;
    }
  };
  const emit=(state:typeof streams.stdout)=>{
    const plain=stripVTControlCharacters(decode(Buffer.concat(state.chunks,state.size))).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'');
    const begin=/-----BEGIN [^-\r\n]*PRIVATE KEY-----/i.test(plain);
    const end=/-----END [^-\r\n]*PRIVATE KEY-----/i.test(plain);
    if(state.privateKey||begin){
      if(begin)push(t("projectOutput.2"));
      state.privateKey=!end;
    }else if(state.discard)push(t("projectOutput.1"));
    else{
      let text=(transformLine?transformLine(plain):plain).replace(/\b(?:proxy-)?authorization\b["']?\s*[:=].*/gi,'Authorization: '+MARKER)
        .replace(/\b(?:[\w.-]*(?:token|secret|password|api[_-]?key)|_auth)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
          match=>match.slice(0,match.search(/[:=]/)+1)+' '+MARKER)
        .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,'$1'+MARKER+'@')
        .replace(/\b(?:Basic|Bearer)\s+[^\s,;]+/gi,MARKER);
      if(valuePattern)text=text.replace(valuePattern,MARKER);
      if(homePattern)text=text.replace(homePattern,'~');
      push(redact(text));
    }
    state.chunks=[];state.size=0;state.discard=false;
  };
  const append=(state:typeof streams.stdout,bytes:Buffer)=>{
    if(state.discard||!bytes.length)return;
    state.chunks.push(bytes);
    state.size+=bytes.length;
    if(state.size>MAX_BYTES){
      // Retain only the prefix for detecting key headers on a discarded line.
      const prefix=Buffer.concat(state.chunks,256);
      state.chunks=[prefix];state.size=prefix.length;state.discard=true;
    }
  };
  const consume=(state:typeof streams.stdout,bytes:Buffer)=>{
    let start=state.afterCR&&bytes[0]===10?1:0;
    state.afterCR=false;
    for(let index=start;index<bytes.length;index++){
      if(bytes[index]!==13&&bytes[index]!==10)continue;
      append(state,bytes.subarray(start,index));
      emit(state);
      if(bytes[index]===13){
        if(bytes[index+1]===10)index++;
        else if(index===bytes.length-1)state.afterCR=true;
      }
      start=index+1;
    }
    append(state,bytes.subarray(start));
  };
  return {
    accept(stream:Stream,chunk:Buffer){
      const state=streams[stream];state.order=++sequence;
      consume(state,chunk);
    },
    finish(){
      for(const state of Object.values(streams).sort((a,b)=>a.order-b.order)){
        if(state.size||state.discard)emit(state);
      }
      return [...new Set([...diagnostics,...lines])].sort((a,b)=>a.index-b.index).map(line=>line.text).join('\n');
    },
  };
}

export async function runProjectCommand(options:Parameters<typeof runNativeProcess>[0],priority?:RegExp,transformLine?:(line:string)=>string,redactHostEnv=true) {
  const capture=projectOutput(redactHostEnv?[process.env,options.env]:[options.env],os.homedir(),priority,transformLine,priority===UE5_DIAGNOSTIC?buildOutputDecoder():undefined);
  const result=await runNativeProcess({...options,onOutput:capture.accept});
  return {...result,outputTail:capture.finish()};
}
