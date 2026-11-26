// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {pathToFileURL} from 'node:url';
import {WINDOWS_APP_EXE} from '../src/brand.ts';
import {PROJECT} from '../src/config.ts';
import {initI18n,parseLangFromArgv,t} from '../src/i18n/index.ts';
import {buildWindowsApp} from '../src/native/windows-app.ts';

async function main():Promise<void> {
  initI18n({cliLang:parseLangFromArgv(process.argv.slice(2))});
  const res=buildWindowsApp(PROJECT);
  console.log(t('windowsApp.buildSuccess',{exe:WINDOWS_APP_EXE}));
  console.log(`  App    : ${res.exePath} (${Math.round(res.sizeBytes/1024)} KB)`);
  console.log(`  Icon   : ${res.iconPath}`);
  console.log(`  Config : ${res.configPath}`);
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await main().catch(err=>{
    console.error('APP_BUILD_FAILED:',err instanceof Error?err.message:String(err));
    process.exitCode=1;
  });
}
