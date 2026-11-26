// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {PROJECT,configFilePath} from '../src/config.ts';
import {initI18n,parseLangFromArgv} from '../src/i18n/index.ts';
import {formatDoctorReport,runNativeDoctor} from '../src/native/doctor.ts';

function readConfigLanguage(projectRoot:string):string|null {
  try{
    const file=configFilePath(projectRoot);
    if(!fs.existsSync(file))return null;
    const raw=JSON.parse(fs.readFileSync(file,'utf8')) as {language?:unknown};
    return typeof raw?.language==='string'?raw.language:null;
  }catch{
    return null;
  }
}

async function main():Promise<void> {
  const cliLang=parseLangFromArgv(process.argv.slice(2));
  const locale=initI18n({cliLang,configLanguage:readConfigLanguage(PROJECT)});
  const report=await runNativeDoctor({projectRoot:PROJECT,locale});
  console.log(formatDoctorReport(report,locale));
  if(!report.ok)process.exitCode=1;
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await main().catch(err=>{
    console.error('DOCTOR_FAILED:',err instanceof Error?err.message:String(err));
    process.exitCode=1;
  });
}
