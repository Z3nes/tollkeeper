// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {PRODUCT_NAME} from '../src/brand.ts';
import {PROJECT,configFilePath} from '../src/config.ts';
import {initI18n,parseLangFromArgv,t} from '../src/i18n/index.ts';
import {startDashboardServer} from '../src/native/dashboard.ts';
import {removeDashboardInstance,writeDashboardInstance} from '../src/native/windows-app.ts';

function readConfigLanguage(projectRoot:string):string|null {
  try{
    const file=configFilePath(projectRoot);
    if(!fs.existsSync(file))return null;
    const raw=JSON.parse(fs.readFileSync(file,'utf8')) as {language?:unknown};
    return typeof raw?.language==='string'?raw.language:null;
  }catch{return null;}
}

function openInBrowser(url:string):void {
  if(process.platform!=='win32')return;
  const rundll32=path.join(process.env.SystemRoot??'C:\\Windows','System32','rundll32.exe');
  try{
    const child=spawn(rundll32,['url.dll,FileProtocolHandler',url],{
      detached:true,
      stdio:'ignore',
      windowsHide:true,
    });
    child.unref();
  }catch{
    // If automatic browser open fails, the user can copy the printed URL.
  }
}

async function main():Promise<void> {
  const args=process.argv.slice(2);
  initI18n({cliLang:parseLangFromArgv(args),configLanguage:readConfigLanguage(PROJECT)});
  const noOpen=args.includes('--no-open');
  const machineReady=args.includes('--machine-ready');
  const stateDir=path.join(PROJECT,'.state');

  let shuttingDown=false;
  let handle:Awaited<ReturnType<typeof startDashboardServer>>|null=null;

  const shutdown=async()=>{
    if(shuttingDown)return;
    shuttingDown=true;
    if(!machineReady)console.log('\nStopping local dashboard...');
    removeDashboardInstance(stateDir,process.pid);
    try{await handle?.close();}finally{process.exit(0);}
  };

  handle=await startDashboardServer({onShutdown:()=>{void shutdown();}} as Parameters<typeof startDashboardServer>[0]);

  writeDashboardInstance(stateDir,{
    pid:process.pid,
    port:handle.port,
    url:handle.url,
    startedAt:new Date().toISOString(),
  });

  if(machineReady){
    console.log('DASHBOARD_READY_JSON '+JSON.stringify({pid:process.pid,port:handle.port,url:handle.url}));
  }else{
    console.log(t('dashboard.running',{product:PRODUCT_NAME}));
    console.log(`  URL    : ${handle.url}`);
    console.log('  Bind   : 127.0.0.1 (localhost only, random port, session token required)');
    console.log('  Press Ctrl+C to stop.');
  }

  if(!noOpen){
    openInBrowser(handle.url);
  }

  process.once('SIGINT',()=>{void shutdown();});
  process.once('SIGTERM',()=>{void shutdown();});
  process.once('exit',()=>{removeDashboardInstance(stateDir,process.pid);});
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await main().catch(err=>{
    console.error('DASHBOARD_START_FAILED:',err instanceof Error?err.message:String(err));
    process.exitCode=1;
  });
}
