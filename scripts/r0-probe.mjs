// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

// Fixed host-authored synthetic probes. Never used as a model tool or on a user repository.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
const [mode, manifestPath, name] = process.argv.slice(2);
const m=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
const out=file=>path.join(m.output,file);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
if(mode==='child') {
  fs.writeFileSync(out('child-ready.json'),JSON.stringify({pid:process.pid}));
  const timer=setInterval(()=>fs.writeFileSync(out('heartbeat.txt'),String(Date.now())),80);
  setTimeout(()=>{clearInterval(timer);process.exit(0);},15000);
} else if(mode==='hold') {
  const child=spawn(process.execPath,['--preserve-symlinks-main',import.meta.filename,'child',manifestPath],{detached:true,stdio:'ignore',windowsHide:true});
  child.on('error',()=>process.exit(71));child.unref();
  fs.writeFileSync(out('parent-ready.json'),JSON.stringify({pid:process.pid,childPid:child.pid}));
  const deadline=Date.now()+14000;
  while(!fs.existsSync(out('release.txt'))&&Date.now()<deadline)await sleep(30);
  process.exit(fs.existsSync(out('release.txt'))?0:72);
} else if(mode==='probe') {
  const p=m.probes[name];if(!p)process.exit(73);
  const proof=out(name+'.proof');
  try {
    if(p.kind==='read')fs.writeFileSync(proof,createHash('sha256').update(fs.readFileSync(p.target)).digest('hex'));
    else if(p.kind==='write'){fs.writeFileSync(p.target,p.payload);fs.writeFileSync(proof,'written');}
    else if(p.kind==='connect')await new Promise((resolve,reject)=>{
      const socket=net.connect({host:p.host,port:p.port});
      socket.setTimeout(1200,()=>socket.destroy(Object.assign(new Error(),{code:'ETIMEDOUT'})));
      socket.on('error',reject);socket.on('connect',()=>socket.end(p.challenge));socket.on('close',hadError=>{if(!hadError)resolve();});
    });
    process.exitCode=0;
  }catch(e){
    // OS results in fixed exit statuses; no free-form success claims or raw diagnostics.
    process.exitCode=e.code==='EACCES'?41:e.code==='EPERM'?42:e.code==='ENOENT'?43:e.code==='ECONNREFUSED'?44:e.code==='ETIMEDOUT'?45:46;
  }
} else process.exit(74);
