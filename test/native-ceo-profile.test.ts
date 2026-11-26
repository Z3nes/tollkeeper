// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {nativeExecArgs} from '../src/native/codex-exec.ts';
import {removeTree} from '../src/native/manifest.ts';
import {CEO_PROFILE,ceoSettings,profileSandboxArgs,workspaceSettings} from '../src/native/sandbox-profile.ts';
import {CEO_CAPABILITIES,hostProtectedRoots,providerLoginRoot,runCeoSession} from '../src/native/ceo.ts';
import type {CeoRuntime,CeoSessionSpec} from '../src/native/ceo.ts';
import {parseCeoDecision} from '../src/native/ceo-decision.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const base={workspace:'D:\\runs\\c\\experiment\\workspace',scratch:'D:\\runs\\c\\scratch',readRoots:['C:\\Program Files\\nodejs']};
const spec=(over:Partial<Parameters<typeof ceoSettings>[0]>={})=>({...base,inspect:['D:\\runs\\c\\inspect\\repository'],forbidden:['C:\\Projects\\tollkeeper\\.state','D:\\repo'],...over});

test('the CEO profile: its experiment is writable, inspection roots are read-only, everything else is denied and network is off',()=>{
  const s=ceoSettings(spec()),fsLine=s.find(x=>x.startsWith('permissions.native-ceo.filesystem='))!;
  assert(s.includes('default_permissions="native-ceo"')&&s.includes('permissions.native-ceo.network.enabled=false')&&s.includes('windows.sandbox="mxc"'));
  assert(fsLine.includes('":root" = "deny"'));
  assert(fsLine.includes('"D:/runs/c/experiment/workspace" = "write"')&&fsLine.includes('"D:/runs/c/inspect/repository" = "read"'),fsLine);
  assert(!fsLine.includes('tollkeeper')&&!fsLine.includes('D:/repo'),'forbidden roots are never named as readable or writable');
  const args=nativeExecArgs({model:'gpt-6.1-sol',effort:'low',workspace:base.workspace,sandboxSettings:s,ephemeral:true});
  const c=args.flatMap((a,i)=>a==='-c'?[args[i+1]]:[]);
  assert(c.includes('web_search="disabled"')&&c.includes('default_permissions="native-ceo"'),'research stays off');
  assert.equal(CEO_CAPABILITIES.research.available,false);assert.equal(CEO_CAPABILITIES.live.available,false);
  assert.throws(()=>nativeExecArgs({model:'gpt-6.1-sol',effort:'low',workspace:base.workspace,sandboxSettings:s.map(x=>x.replace('"D:/runs/c/experiment/workspace" = "write"','"D:/runs/c/experiment/workspace" = "read"')),ephemeral:true}),code('SANDBOX_BACKEND_REQUIRED'));
  assert.throws(()=>profileSandboxArgs(workspaceSettings(base),CEO_PROFILE,base.workspace,['C:\\x.exe']),code('SANDBOX_BACKEND_REQUIRED'),'a workspace profile is not a CEO profile');
});

test('no CEO root may equal, contain or lie inside a forbidden path, and inspection roots stay separate',()=>{
  for(const bad of [spec({forbidden:[]}),spec({workspace:'D:\\repo\\work'}),spec({inspect:['D:\\repo']}),spec({inspect:['D:\\']}),spec({scratch:'C:\\Projects\\tollkeeper\\.state\\x'}),
    spec({forbidden:['D:\\runs']}),spec({inspect:['C:\\Program Files\\nodejs\\x']}),spec({inspect:['D:\\runs\\c\\inspect\\a','D:\\runs\\c\\inspect\\a\\b']}),
    spec({inspect:Array.from({length:9},(_,i)=>'D:\\runs\\c\\inspect\\r'+i)}),spec({inspect:['relative']})])
    assert.throws(()=>ceoSettings(bad),SafeError,JSON.stringify(bad));
  const roots=hostProtectedRoots('C:\\Projects\\tollkeeper');
  for(const n of ['.state','evidence-archive','native-runs','qualification-reports','preflight-records','.state/provider-versions.json','src'])assert(roots.includes(path.join('C:\\Projects\\tollkeeper',n)),n);
  assert(providerLoginRoot().toLowerCase().endsWith('.codex'));
});

function world(){
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const root=fs.mkdtempSync(path.join(PROJECT,'.state','tests','native-ceo-')),project=path.join(root,'project'),source=path.join(root,'source'),deliveries=path.join(root,'deliveries');
  fs.mkdirSync(project);fs.cpSync(path.join(PROJECT,'test','fixtures','native-target'),source,{recursive:true});fs.mkdirSync(deliveries);fs.writeFileSync(path.join(deliveries,'patch.diff'),'diff');
  const executable=path.join(root,'fake-codex.exe');fs.writeFileSync(executable,'x');
  const requests:NativeSessionRequest[]=[];
  const session=(message:string,act?:(r:NativeSessionRequest)=>void)=>async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{
    requests.push(request);act?.(request);
    const c=new NativeEventCollector(request.sandbox.workspace,{rawFinalMessageBytes:request.rawFinalMessageBytes});
    for(const l of [{type:'thread.started',thread_id:'01a1da7d-1a3d-7dc3-b35e-2bfa84db4329'},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text:message}},
      {type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])c.line(JSON.stringify(l));
    return {evidence:c.finish(0,null),durationMs:1,closed:true,processes:null,rawFinalMessage:c.rawFinalMessage};
  };
  const spec=(over:Partial<CeoSessionSpec>={}):CeoSessionSpec=>({sessionKey:'k',source,prompt:'Plan the work.',model:'gpt-6.1-sol',effort:'low',timeoutMs:60000,
    inspections:[{name:'deliveries',dir:deliveries}],forbidden:[path.join(root,'grant')],...over});
  const runtime=(s:CeoRuntime['session'],over:Partial<CeoRuntime>={}):CeoRuntime=>({project,runRoot:path.join(root,'ceo-run'),executable,tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',script:[]},session:s,...over});
  return {root,source,requests,session,spec,runtime,clean:()=>removeTree(root)};
}

test('a CEO session works on Host copies only; its decision is untrusted output and its environment is removed',async()=>{
  const w=world();
  try{
    await assert.rejects(runCeoSession(w.spec(),w.runtime(w.session('x'),{provider:{kind:'live'}})),code('CAPABILITY_NOT_IMPLEMENTED'));
    const decision=JSON.stringify({kind:'escalate',summary:'Need scope.',tasks:[],followUp:null,escalation:{needs:['scope'],question:'May I edit lib/?'}});
    const before=fs.readFileSync(path.join(w.source,'src','duration.mjs'),'utf8');
    const out=await runCeoSession(w.spec(),w.runtime(w.session(decision,r=>{
      // The CEO experiments freely in its own copy; none of it reaches the source.
      fs.writeFileSync(path.join(r.sandbox.workspace,'src','duration.mjs'),'experiment');
    })));
    const r=w.requests[0];
    assert.deepEqual({profile:r.profile,ephemeral:r.ephemeral,mode:r.mode.kind,bytes:r.rawFinalMessageBytes},{profile:'ceo',ephemeral:true,mode:'rehearsal',bytes:128*1024});
    assert(r.outputSchemaFile&&r.ceo&&r.ceo.inspect.length===2&&r.ceo.inspect.every(i=>i.startsWith(path.join(w.root,'ceo-run','inspect'))));
    for(const f of [w.source,path.join(w.root,'grant'),path.join(w.root,'project','.state'),providerLoginRoot()])assert(r.ceo.forbidden.includes(f),f);
    assert(!r.sandbox.workspace.startsWith(w.source));
    assert.equal(fs.readFileSync(path.join(w.source,'src','duration.mjs'),'utf8'),before);
    assert(out.runRemoved&&!fs.existsSync(path.join(w.root,'ceo-run')));
    const parsed=parseCeoDecision(out.rawFinalMessage);assert(parsed.ok&&parsed.decision.kind==='escalate'&&parsed.rawSha256===out.rawSha256);
    await assert.rejects(runCeoSession(w.spec({inspections:[{name:'../x',dir:w.source}]}),w.runtime(w.session(decision))),code('CEO_SESSION_INVALID'));
    await assert.rejects(runCeoSession(w.spec(),w.runtime(w.session(decision),{runRoot:path.join(w.root,'grant','ceo')})),code('CEO_SESSION_INVALID'),'never inside a forbidden root');
    assert.equal(w.requests.length,1,'refused sessions start nothing');
  }finally{w.clean();}
});
