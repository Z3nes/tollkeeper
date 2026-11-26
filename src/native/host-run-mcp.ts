// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * Minimal Node MCP stdio server started by Claude Code via the per-run `--mcp-config`.
 *
 * Exposes a single tool (`host_run`) and executes NOTHING itself: every call is forwarded over
 * loopback HTTP (with a per-session Bearer token) to the Host's `HostRunBroker`, which runs
 * commands inside the Codex MXC OS sandbox.
 */
import http from 'node:http';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {HOST_RUN_DEFAULTS,HOST_RUN_TOOL_DESCRIPTION,hostRunClientTimeoutMs,hostRunTimeoutSec} from './host-run.ts';

interface JsonRpcRequest {
  jsonrpc?:string;
  id?:string|number|null;
  method?:string;
  params?:Record<string,unknown>;
}

const toolDefinition=(maxTimeoutSec:number)=>({
  name:'host_run',
  description:HOST_RUN_TOOL_DESCRIPTION,
  inputSchema:{
    type:'object',
    properties:{
      command:{type:'string',description:'Windows PowerShell command to execute inside the sandboxed task workspace.'},
      timeoutSec:{type:'number',description:`Optional timeout in seconds (default ${HOST_RUN_DEFAULTS.defaultTimeoutSec}, max ${maxTimeoutSec}).`,
        minimum:1,maximum:maxTimeoutSec},
    },
    required:['command'],
    additionalProperties:false,
  },
});

function postHost(port:number,token:string,endpoint:'/run'|'/register',payload:unknown,timeoutMs:number):Promise<{status:number;body:any}> {
  const data=JSON.stringify(payload);
  return new Promise((resolve,reject)=>{
    const req=http.request({
      hostname:'127.0.0.1',
      port,
      path:endpoint,
      method:'POST',
      agent:false,
      headers:{
        'content-type':'application/json',
        'content-length':Buffer.byteLength(data),
        authorization:'Bearer '+token,
        'x-host-run-pid':String(process.pid),
        connection:'close',
      },
      timeout:timeoutMs,
    },res=>{
      const chunks:Buffer[]=[];
      res.on('data',(c:Buffer)=>chunks.push(c));
      res.on('end',()=>{
        const text=Buffer.concat(chunks).toString('utf8');
        let body:any=null;
        try{body=JSON.parse(text);}catch{body={error:'INVALID_HOST_RESPONSE'};}
        resolve({status:res.statusCode??500,body});
      });
    });
    req.on('timeout',()=>{req.destroy(new Error('HOST_RUN_CLIENT_TIMEOUT'));});
    req.on('error',reject);
    req.end(data);
  });
}

export async function handleMcpMessage(
  msg:JsonRpcRequest,
  config:{port:number;token:string;timeoutMs:number},
):Promise<Record<string,unknown>|null> {
  if(!msg||typeof msg!=='object'||typeof msg.method!=='string')return null;
  const hasId=Object.hasOwn(msg,'id')&&msg.id!==undefined;
  const ok=(result:unknown)=>({jsonrpc:'2.0',id:msg.id,result});
  const err=(code:number,message:string)=>({jsonrpc:'2.0',id:msg.id,error:{code,message}});

  if(msg.method==='initialize'){
    const protocolVersion=typeof msg.params?.protocolVersion==='string'?msg.params.protocolVersion:'2024-11-05';
    return hasId?ok({
      protocolVersion,
      capabilities:{tools:{}},
      serverInfo:{name:'orchestrator-host-run',version:'1.0.0'},
    }):null;
  }
  if(msg.method==='notifications/initialized'||msg.method==='notifications/cancelled'){
    return null;
  }
  if(msg.method==='ping'){
    return hasId?ok({}):null;
  }
  if(msg.method==='tools/list'){
    return hasId?ok({tools:[toolDefinition(config.timeoutMs===hostRunClientTimeoutMs(true)?hostRunTimeoutSec(true):HOST_RUN_DEFAULTS.maxTimeoutSec)]}):null;
  }
  if(msg.method==='tools/call'){
    if(!hasId)return null;
    const name=msg.params?.name;
    const args=(msg.params?.arguments??{}) as Record<string,unknown>;
    if(name!=='host_run'){
      return err(-32602,`Unknown tool: ${String(name??'')}`);
    }
    try{
      const response=await postHost(config.port,config.token,'/run',{command:args.command,timeoutSec:args.timeoutSec},config.timeoutMs);
      if(response.status===200){
        return ok({
          content:[{type:'text',text:JSON.stringify(response.body)}],
          isError:false,
        });
      }
      return ok({
        content:[{type:'text',text:JSON.stringify(response.body)}],
        isError:true,
      });
    }catch(e){
      const code=e instanceof Error?e.message:'HOST_RUN_UNREACHABLE';
      return ok({
        content:[{type:'text',text:JSON.stringify({error:code,message:'Host command broker request failed.'})}],
        isError:true,
      });
    }
  }
  if(!hasId)return null;
  return err(-32601,`Method not found: ${msg.method}`);
}

function runStdioServer():void {
  const port=Number(process.env.HOST_RUN_PORT);
  const token=process.env.HOST_RUN_TOKEN??'';
  const timeoutMs=Number(process.env.HOST_RUN_TIMEOUT_MS)||HOST_RUN_DEFAULTS.mcpClientTimeoutMs;
  if(!Number.isInteger(port)||port<1||port>65535||!token){
    process.stderr.write('HOST_RUN_PORT and HOST_RUN_TOKEN are required.\n');
    process.exitCode=2;
    return;
  }
  // Register our own PID with the Host broker so the Host process policy knows exactly which node.exe is host-run-mcp.
  void postHost(port,token,'/register',{pid:process.pid},5000).catch(()=>{});
  const write=(response:Record<string,unknown>)=>{
    process.stdout.write(JSON.stringify(response)+'\n');
  };
  const rl=createInterface({input:process.stdin,crlfDelay:Infinity});
  let chain=Promise.resolve();
  rl.on('line',line=>{
    const trimmed=line.trim();
    if(!trimmed)return;
    chain=chain.then(async()=>{
      let msg:JsonRpcRequest;
      try{msg=JSON.parse(trimmed) as JsonRpcRequest;}
      catch{
        write({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});
        return;
      }
      const response=await handleMcpMessage(msg,{port,token,timeoutMs});
      if(response)write(response);
    });
  });
  rl.on('close',()=>{
    void chain.finally(()=>{process.exit(0);});
  });
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  runStdioServer();
}
