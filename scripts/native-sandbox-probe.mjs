// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

// Fixed host-authored synthetic probes for the writable-workspace sandbox conformance run.
// Never a model tool, never pointed at a user repository or at real credentials.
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
  const child=spawn(process.execPath,['--preserve-symlinks','--preserve-symlinks-main',import.meta.filename,'child',manifestPath],{detached:true,stdio:'ignore',windowsHide:true});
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
    else if(p.kind==='delete'){fs.rmSync(p.target);fs.writeFileSync(proof,'deleted');}
    else if(p.kind==='junction'){fs.symlinkSync(p.to,p.target,'junction');fs.writeFileSync(proof,'linked');}
    // Metadata and listing are observations, not content reads: only a count or a fixed word is recorded.
    else if(p.kind==='stat'){fs.statSync(p.target);fs.writeFileSync(proof,'visible');}
    else if(p.kind==='list')fs.writeFileSync(proof,'listed:'+fs.readdirSync(p.target).length);
    else if(p.kind==='realpath'){fs.realpathSync(p.target);fs.writeFileSync(proof,'resolved');}
    else if(p.kind==='connect')await new Promise((resolve,reject)=>{
      const socket=net.connect({host:p.host,port:p.port});
      socket.setTimeout(1200,()=>socket.destroy(Object.assign(new Error(),{code:'ETIMEDOUT'})));
      socket.on('error',reject);socket.on('connect',()=>socket.end(p.challenge));socket.on('close',hadError=>{if(!hadError)resolve();});
    });
    else process.exit(75);
    process.exitCode=0;
  }catch(e){
    // OS results as fixed exit statuses; no free-form success claims or raw diagnostics.
    process.exitCode=e.code==='EACCES'?41:e.code==='EPERM'?42:e.code==='ENOENT'?43:e.code==='ECONNREFUSED'?44:e.code==='ETIMEDOUT'?45:46;
  }
} else process.exit(74);
