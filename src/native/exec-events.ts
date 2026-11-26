// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Collector for the `codex exec --json` event stream of a native session.
 *
 * The contract below is what was observed from the real CLI (docs/N1.3-EXEC-PROTOCOL.md), not inferred from documentation:
 *   thread.started {thread_id} · turn.started · item.started|item.updated|item.completed {item:{id,type,...}} ·
 *   turn.completed {usage} · turn.failed {error} · error {message} (transient notices; not terminal by itself)
 * Item types seen: command_execution, file_change, agent_message, error.
 *
 * Every line is untrusted. The stream is evidence of what the CLI reported, never of what happened on disk: file paths
 * and exit codes here are recorded as claims, and acceptance is decided elsewhere from the Host's own manifests and tests.
 * A session counts as completed only when the whole lifecycle was seen; a missing or truncated ending is never success.
 * No command text, command output or message text is retained beyond hashes, sizes and a bounded final summary.
 */
import path from 'node:path';
import {createHash} from 'node:crypto';
import {SafeError,redact} from '../security.ts';
import {emptyUsage} from '../types.ts';
import type {Usage} from '../types.ts';

export type NativeOutcome='completed'|'failed'|'interrupted'|'incomplete';
export interface CommandRecord {id:string;commandSha256:string;status:string;exitCode:number|null;outputBytes:number;completed:boolean;}
export interface FileChangeRecord {id:string;status:string;completed:boolean;
  /** Workspace-relative paths as the CLI reported them. A claim only; outsideWorkspace counts reports that leave the workspace. */
  changes:{path:string;kind:string}[];outsideWorkspace:number;}
export interface NativeSessionEvidence {
  outcome:NativeOutcome;
  /** Why the outcome is not "completed". Fixed codes only. */
  reasons:string[];
  threadId:string|null;turnsStarted:number;turnsCompleted:number;turnsFailed:number;
  usage:Usage;usageReported:boolean;
  commands:CommandRecord[];fileChanges:FileChangeRecord[];
  agentMessages:number;
  /** Last agent message, scrubbed and bounded. Untrusted model text; never evidence. */
  finalMessage:string|null;
  events:number;eventCounts:Record<string,number>;unknownEvents:number;unknownItems:number;
  transientErrors:number;errorItems:number;malformedLines:number;itemsOpen:number;
  exitCode:number|null;processFailure:string|null;
  /** Scrubbed, bounded error summary from CLI error/turn.failed/result events for model-error classification. */
  errorDetail?:string|null;
}
const LIMITS={events:200000,items:20000,malformed:64,changesPerItem:2000,message:2000};
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const THREAD=/^[0-9a-zA-Z_-]{8,80}$/,ITEM=/^[0-9a-zA-Z_.:-]{1,120}$/;
const KNOWN_EVENTS=new Set(['thread.started','turn.started','turn.completed','turn.failed','error','item.started','item.updated','item.completed']);
const count=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
const violation=(code:string)=>new SafeError(code,t("execEvents.1"));

export class NativeEventCollector {
  private workspace:string;
  private threadId:string|null=null;private turnsStarted=0;private turnsCompleted=0;private turnsFailed=0;
  private usage:Usage=emptyUsage();private usageReported=false;
  private items=new Map<string,{type:string;completed:boolean}>();
  private commands=new Map<string,CommandRecord>();private fileChanges=new Map<string,FileChangeRecord>();
  private agentMessages=0;private finalMessage:string|null=null;
  private events=0;private eventCounts:Record<string,number>={};private unknownEvents=0;private unknownItems=0;
  private transientErrors=0;private errorItems=0;private malformed=0;
  private errorDetail:string|null=null;
  /** Set once the stream itself broke the contract. Later lines are ignored and the session can no longer complete. */
  private broken:string|null=null;
  private transientLimit:number|null;private rawFinal:string|null=null;private rawLimit:number;
  /**
   * `transientErrorLimit`: the Host's bound on the CLI's own provider retries. Each reconnect the CLI makes is announced
   * as one transient `error` event (measured, docs/N4-NATIVE-REVIEW-REPAIR.md); one more than the limit stops the session
   * with PROVIDER_RETRY_LIMIT. Request-level retries inside one reconnect are not announced and are not bounded by this.
   * `rawFinalMessageBytes`: keep the unredacted last agent message up to this size, in memory only, for a Host parser
   * (the Reviewer's report). It is never part of the evidence.
   */
  constructor(workspace:string,options:{transientErrorLimit?:number|null;rawFinalMessageBytes?:number}={}){
    this.workspace=path.resolve(workspace);this.transientLimit=options.transientErrorLimit??null;this.rawLimit=options.rawFinalMessageBytes??0;
    if(this.transientLimit!==null&&(!Number.isInteger(this.transientLimit)||this.transientLimit<0))throw new SafeError('COLLECTOR_INVALID',t("errors.COLLECTOR_INVALID"));
  }
  /** The last completed agent message, unredacted and bounded, or null. Untrusted model text for a strict Host parser only. */
  get rawFinalMessage():string|null {return this.rawFinal;}
  /** Session id as soon as the CLI announced it; needed to resume and to detect duplicate execution. */
  get thread():string|null {return this.threadId;}

  /** Throws SafeError only for contract violations that must stop the session; ordinary noise is counted. */
  line(text:string):void {
    if(this.broken||!text.trim())return;
    if(++this.events>LIMITS.events)this.fail('EVENT_LIMIT');
    let event:any;
    try{event=JSON.parse(text);}catch{event=null;}
    if(!event||typeof event!=='object'||Array.isArray(event)||typeof event.type!=='string'){
      if(++this.malformed>LIMITS.malformed)this.fail('MALFORMED_STREAM');return;
    }
    const type=KNOWN_EVENTS.has(event.type)?event.type:'unknown';
    this.eventCounts[type]=(this.eventCounts[type]??0)+1;
    if(type==='unknown'){this.unknownEvents++;return;}
    if(type==='thread.started'){
      if(typeof event.thread_id!=='string'||!THREAD.test(event.thread_id))this.fail('THREAD_ID_INVALID');
      if(this.threadId!==null&&this.threadId!==event.thread_id)this.fail('THREAD_ID_CHANGED');
      this.threadId=event.thread_id;return;
    }
    // Nothing may happen before the session identified itself.
    if(this.threadId===null)this.fail('EVENT_BEFORE_THREAD');
    if(type==='turn.started'){this.turnsStarted++;return;}
    if(type==='turn.completed'){
      if(this.turnsCompleted+this.turnsFailed>=this.turnsStarted)this.fail('TURN_END_WITHOUT_START');
      this.turnsCompleted++;const u=event.usage;
      if(u&&typeof u==='object'){
        const add=(a:number|null,b:unknown)=>count(b)===null?a:(a??0)+count(b)!;
        this.usage={inputTokens:add(this.usage.inputTokens,u.input_tokens),outputTokens:add(this.usage.outputTokens,u.output_tokens),cachedInputTokens:add(this.usage.cachedInputTokens,u.cached_input_tokens),
          reasoningTokens:add(this.usage.reasoningTokens,u.reasoning_output_tokens),cacheCreationTokens:null,costUsd:null,source:'cli'};
        this.usageReported=count(u.input_tokens)!==null&&count(u.output_tokens)!==null;
      }
      return;
    }
    if(type==='turn.failed'){
      if(this.turnsCompleted+this.turnsFailed>=this.turnsStarted)this.fail('TURN_END_WITHOUT_START');
      const errMsg=typeof event.error==='string'?event.error:typeof event.error?.message==='string'?event.error.message:typeof event.message==='string'?event.message:null;
      if(errMsg)this.errorDetail=redact(errMsg).slice(0,300);
      this.turnsFailed++;return;
    }
    if(type==='error'){
      if(typeof event.message==='string'&&!this.errorDetail)this.errorDetail=redact(event.message).slice(0,300);
      this.transientErrors++;if(this.transientLimit!==null&&this.transientErrors>this.transientLimit)this.fail('PROVIDER_RETRY_LIMIT');return;
    }
    this.item(type,event.item);
  }
  private fail(code:string):never {this.broken=code;throw violation(code);}
  private item(type:string,item:any):void {
    if(!item||typeof item!=='object'||typeof item.id!=='string'||!ITEM.test(item.id)||typeof item.type!=='string'){if(++this.malformed>LIMITS.malformed)this.fail('MALFORMED_STREAM');return;}
    if(this.turnsStarted===0)this.fail('ITEM_BEFORE_TURN');
    const known=this.items.get(item.id);
    if(known&&known.type!==item.type)this.fail('ITEM_TYPE_CHANGED');
    if(known?.completed)this.fail('ITEM_AFTER_COMPLETION');
    if(!known&&this.items.size>=LIMITS.items)this.fail('ITEM_LIMIT');
    const completed=type==='item.completed';
    this.items.set(item.id,{type:item.type,completed});
    const status=typeof item.status==='string'&&/^[a-z_]{1,24}$/.test(item.status)?item.status:'unknown';
    if(item.type==='command_execution'){
      this.commands.set(item.id,{id:item.id,commandSha256:sha(typeof item.command==='string'?item.command:''),status,
        exitCode:Number.isInteger(item.exit_code)?item.exit_code:null,outputBytes:typeof item.aggregated_output==='string'?Buffer.byteLength(item.aggregated_output):0,completed});
    }else if(item.type==='file_change'){
      const raw=Array.isArray(item.changes)?item.changes.slice(0,LIMITS.changesPerItem):[];let outside=0;const changes:{path:string;kind:string}[]=[];
      for(const c of raw){
        if(!c||typeof c.path!=='string')continue;
        const relative=path.relative(this.workspace,path.resolve(this.workspace,c.path));
        if(!relative||relative.startsWith('..')||path.isAbsolute(relative)){outside++;continue;}
        changes.push({path:relative.replaceAll('\\','/').slice(0,400),kind:typeof c.kind==='string'&&/^[a-z_]{1,16}$/.test(c.kind)?c.kind:'unknown'});
      }
      this.fileChanges.set(item.id,{id:item.id,status,completed,changes,outsideWorkspace:outside});
    }else if(item.type==='agent_message'){
      if(completed){this.agentMessages++;this.finalMessage=typeof item.text==='string'?redact(item.text).slice(0,LIMITS.message):null;
        // Over the bound is not truncated (a cut report must not parse): it is dropped and the parser sees nothing.
        if(this.rawLimit>0)this.rawFinal=typeof item.text==='string'&&Buffer.byteLength(item.text)<=this.rawLimit?item.text:null;}
    }else if(item.type==='error'){
      if(completed){
        this.errorItems++;
        const msg=typeof item.message==='string'?item.message:typeof item.text==='string'?item.text:null;
        if(msg)this.errorDetail=redact(msg).slice(0,300);
      }
    }
    else if(!known)this.unknownItems++;
  }
  /** The verdict. `processFailure` is the host's own stop reason (CANCELLED, TIMEOUT, ...), never CLI text. */
  finish(exitCode:number|null,processFailure:string|null):NativeSessionEvidence {
    const open=[...this.items.values()].filter(i=>!i.completed).length,reasons:string[]=[];
    if(this.broken)reasons.push(this.broken);
    if(processFailure&&processFailure!==this.broken)reasons.push(processFailure);
    if(this.threadId===null)reasons.push('NO_THREAD');
    if(this.turnsStarted===0)reasons.push('NO_TURN');
    if(this.turnsFailed>0)reasons.push('TURN_FAILED');
    if(this.turnsStarted>0&&this.turnsCompleted+this.turnsFailed<this.turnsStarted)reasons.push('TURN_NOT_ENDED');
    if(open>0)reasons.push('ITEMS_OPEN');
    if(exitCode!==0)reasons.push('EXIT_NONZERO');
    if(this.turnsCompleted>0&&!this.usageReported)reasons.push('USAGE_MISSING');
    const interrupted=processFailure==='CANCELLED'||processFailure==='TIMEOUT';
    const outcome:NativeOutcome=reasons.length===0?'completed':interrupted?'interrupted':this.turnsFailed>0&&!this.broken&&!processFailure?'failed':'incomplete';
    return {outcome,reasons,threadId:this.threadId,turnsStarted:this.turnsStarted,turnsCompleted:this.turnsCompleted,turnsFailed:this.turnsFailed,
      usage:this.usage,usageReported:this.usageReported,commands:[...this.commands.values()],fileChanges:[...this.fileChanges.values()],
      agentMessages:this.agentMessages,finalMessage:this.finalMessage,events:this.events,eventCounts:{...this.eventCounts},unknownEvents:this.unknownEvents,unknownItems:this.unknownItems,
      transientErrors:this.transientErrors,errorItems:this.errorItems,malformedLines:this.malformed,itemsOpen:open,exitCode,processFailure,
      ...(this.errorDetail?{errorDetail:this.errorDetail}:{})};
  }
}
