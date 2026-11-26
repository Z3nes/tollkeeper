// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import type { Confirmation, Provider, Usage } from '../types.ts';
import { emptyUsage } from '../types.ts';
import { SafeError } from '../security.ts';
import { classifyFailure } from '../process.ts';

const n=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
// Event names are untrusted too. Unknown strings must not become a raw-output logging channel.
const EVENT_TYPES=new Set(['thread.started','session.configured','turn.started','turn.completed','turn.failed',
  'item.started','item.updated','item.completed','error','system','assistant','user','result','stream_event','rate_limit_event','tool_progress','auth_status']);
export class EventCollector {
  provider:Provider; usage:Usage=emptyUsage(); report:unknown; sessionId:string|null=null;
  events:string[]=[]; completed=false; error:SafeError|undefined; sawTool=false;
  /** Filled only from CLI session-metadata events, never from text the model wrote. */
  confirmed:Confirmation={model:null,effort:null,source:'none'};
  private metadata(event:any):void {
    const pick=(...values:unknown[])=>{const v=values.find(x=>typeof x==='string'&&x.length>0&&x.length<=80);return typeof v==='string'?v:null;};
    const model=pick(event.model,event.session?.model),effort=pick(event.effort,event.reasoning_effort,event.model_reasoning_effort,event.session?.reasoning_effort);
    if(model===null&&effort===null)return;
    this.confirmed={model:model??this.confirmed.model,effort:effort??this.confirmed.effort,source:'cli-metadata'};
  }
  constructor(provider:Provider){this.provider=provider;}
  line(line:string):void {
    if(!line.trim())return;
    let event:any;try{event=JSON.parse(line);}catch{throw new SafeError('PROTOCOL_ERROR',t("errors.PROTOCOL_ERROR"));}
    if(typeof event.type!=='string')throw new SafeError('PROTOCOL_ERROR',t("errors.PROTOCOL_ERROR.2"));
    if(this.events.length<500)this.events.push(EVENT_TYPES.has(event.type)?event.type:'unknown');
    if(this.provider==='codex'){
      if(event.type==='thread.started'&&typeof event.thread_id==='string')this.sessionId=event.thread_id;
      if(event.type==='thread.started'||event.type==='session.configured')this.metadata(event);
      if(event.type==='item.completed'&&event.item?.type==='agent_message') {
        try{this.report=JSON.parse(event.item.text);}catch{ /* Only the final structured message is accepted. */ }
      }
      if(event.item&&['command_execution','file_change','mcp_tool_call','web_search'].includes(event.item.type)){this.sawTool=true;throw new SafeError('TOOL_VIOLATION',t("errors.TOOL_VIOLATION"));}
      if(event.type==='turn.completed'){
        this.completed=true; const u=event.usage;
        if(u){const add=(a:number|null,b:unknown)=>n(b)===null?a:(a??0)+n(b)!;
          this.usage={inputTokens:add(this.usage.inputTokens,u.input_tokens),outputTokens:add(this.usage.outputTokens,u.output_tokens),
            cachedInputTokens:add(this.usage.cachedInputTokens,u.cached_input_tokens),reasoningTokens:add(this.usage.reasoningTokens,u.reasoning_output_tokens),
            cacheCreationTokens:null,costUsd:null,source:'cli'};}
      }
      if(event.type==='turn.failed'||event.type==='error')this.error=classifyFailure(JSON.stringify(event.error??event.message??''));
    }else{
      if(typeof event.session_id==='string')this.sessionId=event.session_id;
      if(event.type==='system'&&event.subtype==='init')this.metadata(event);
      if(event.type==='assistant'&&event.message?.content?.some((c:any)=>c.type==='tool_use'&&c.name!=='StructuredOutput')){
        this.sawTool=true;throw new SafeError('TOOL_VIOLATION',t("errors.TOOL_VIOLATION"));
      }
      if(event.type==='result'){
        this.completed=true;const u=event.usage;
        if(u)this.usage={inputTokens:n(u.input_tokens),outputTokens:n(u.output_tokens),cachedInputTokens:n(u.cache_read_input_tokens),
          cacheCreationTokens:n(u.cache_creation_input_tokens),reasoningTokens:null,costUsd:n(event.total_cost_usd),source:'cli'};
        if(event.is_error||event.subtype!=='success')this.error=classifyFailure(JSON.stringify(event.errors??event.result??event.subtype));
        else if(event.structured_output)this.report=event.structured_output;
        else try{this.report=JSON.parse(event.result);}catch{/* validated at finish */}
      }
    }
  }
  finish(exitCode:number,stderr:string){
    if(this.error)throw this.error;
    if(exitCode!==0)throw classifyFailure(stderr);
    if(!this.completed||this.report===undefined)throw new SafeError('INCOMPLETE_RESULT',t("errors.INCOMPLETE_RESULT"));
    return {report:this.report,usage:this.usage,sessionId:this.sessionId,eventTypes:this.events,confirmed:this.confirmed};
  }
}
