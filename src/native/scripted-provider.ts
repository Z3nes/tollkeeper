// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * A host-owned loopback stand-in for the model provider, used only for model-free rehearsal and offline integration.
 * It plays a fixed script of provider responses to the real CLI, so everything the CLI then does (tools, sandbox, events)
 * is real, while no model, login, subscription request or quota is involved. It is never used for a live session, and
 * what it proves is CLI and Host behaviour, never model behaviour.
 */
import http from 'node:http';
import type net from 'node:net';

/** One provider response: the tool calls to emit, or a failure mode. Omitted turns end the session with a plain message. */
export type ScriptedTurn={exec:string}|{failure:'http500'|'http429'|'http400'|'http401'|'truncate'|'hang'}|{message:string};
const HTTP_FAILURES:Record<string,[number,string]>={http500:[500,'server_error'],http429:[429,'rate_limit_exceeded'],http400:[400,'invalid_request_error'],http401:[401,'invalid_api_key']};
export interface ScriptedProviderOptions {
  /** Diagnostics only: keep what the CLI sent back as tool output (bounded). Off by default; nothing is retained otherwise. */
  captureToolOutputs?:boolean;
}
export interface ProviderRequestSummary {model:string|null;effort:string|null;parallelToolCalls:unknown;
  /** Names only, as the CLI put them on the wire. */
  toolNames:string[];}
export const patchEnvelope=(body:string)=>'*** Begin Patch\n'+body+'\n*** End Patch';
/** JavaScript for the CLI's tool-composition call. `label` is echoed back so a script can be told apart from another. */
export const applyPatchCall=(patch:string)=>'const r=await tools.apply_patch('+JSON.stringify(patch)+').then(()=>"applied",e=>"rejected");text(r);';
export const commandCall=(cmd:string,extra:Record<string,unknown>={})=>'const r=await tools.exec_command('+JSON.stringify({cmd,...extra})+').then(v=>"exit="+v.exit_code,e=>"rejected");text(r);';

export class ScriptedProvider {
  private server:http.Server;private sockets=new Set<net.Socket>();private script:ScriptedTurn[];
  requests:ProviderRequestSummary[]=[];transportProbes=0;port=0;
  /** Arrival time of every provider request, in milliseconds since start(). Shows the CLI's own retry cadence. */
  requestTimes:number[]=[];
  /** Paths of requests that were not provider calls (bounded). Anything unexpected here was sent by something else. */
  otherPaths:string[]=[];toolOutputs:string[]=[];private startedAt=0;
  constructor(script:ScriptedTurn[],options:ScriptedProviderOptions={}){
    this.script=script;
    this.server=http.createServer((req,res)=>{
      // The CLI first tries a streaming upgrade; declining it makes it fall back to plain HTTP.
      if(req.method!=='POST'||!req.url?.endsWith('/responses')){this.transportProbes++;if(this.otherPaths.length<64)this.otherPaths.push((req.method+' '+req.url).slice(0,120));res.writeHead(404).end();return;}
      let size=0;const chunks:Buffer[]=[];
      req.on('data',(d:Buffer)=>{size+=d.length;if(size>8*1024*1024)req.destroy();else chunks.push(d);});
      req.on('end',()=>{
        let body:any;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{body={};}
        this.requestTimes.push(Date.now()-this.startedAt);
        if(options.captureToolOutputs&&Array.isArray(body.input))for(const item of body.input)if(/_output$/.test(String(item?.type))&&this.toolOutputs.length<256)
          this.toolOutputs.push((typeof item.output==='string'?item.output:JSON.stringify(item.output??null)).slice(0,16384));
        const index=this.requests.length,tools=[...(Array.isArray(body.tools)?body.tools:[]),...(Array.isArray(body.input)?body.input.filter((i:any)=>i?.type==='additional_tools').flatMap((i:any)=>Array.isArray(i.tools)?i.tools:[]):[])];
        const names=(t:any):string[]=>t?.type==='namespace'?(Array.isArray(t.tools)?t.tools.flatMap(names).map((n:string)=>t.name+'.'+n):[]):[String(t?.name??t?.type??'unknown').slice(0,60)];
        this.requests.push({model:typeof body.model==='string'?body.model:null,effort:typeof body.reasoning?.effort==='string'?body.reasoning.effort:null,parallelToolCalls:body.parallel_tool_calls,toolNames:tools.flatMap(names).sort()});
        const turn=this.script[index]??{message:'done'},id='resp_scripted_'+index;
        if('failure' in turn&&HTTP_FAILURES[turn.failure]){const [status,kind]=HTTP_FAILURES[turn.failure];
          res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'scripted failure',type:kind,code:kind}}));return;}
        const event=(type:string,data:object)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
        res.writeHead(200,{'content-type':'text/event-stream'});event('response.created',{response:{id}});
        if('failure' in turn){if(turn.failure==='truncate'){res.write('event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"mess');res.destroy();}return;}
        event('response.output_item.done',{output_index:0,item:'exec' in turn?
          {type:'custom_tool_call',id:'ctc_'+index,call_id:'call_scripted_'+index,name:'exec',input:turn.exec}:
          {type:'message',id:'msg_'+index,role:'assistant',content:[{type:'output_text',text:turn.message}]}});
        event('response.completed',{response:{id,usage:{input_tokens:100,input_tokens_details:{cached_tokens:0},output_tokens:20,output_tokens_details:{reasoning_tokens:0},total_tokens:120}}});res.end();
      });
    });
    this.server.on('connection',socket=>{this.sockets.add(socket);socket.on('close',()=>this.sockets.delete(socket));});
  }
  async start():Promise<number> {
    await new Promise<void>((resolve,reject)=>{this.server.once('error',reject);this.server.listen(0,'127.0.0.1',resolve);});
    this.port=(this.server.address() as net.AddressInfo).port;this.startedAt=Date.now();return this.port;
  }
  async close():Promise<void> {for(const s of this.sockets)s.destroy();await new Promise<void>(resolve=>this.server.close(()=>resolve()));}
}
