// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../src/i18n/index.ts';
import {pathToFileURL} from 'node:url';
import {PROJECT} from '../src/config.ts';
import {createWindowsShortcuts} from '../src/native/windows-app.ts';

async function main():Promise<void> {
  const res=createWindowsShortcuts(PROJECT);
  console.log(t("shortcutWindowsApp.1"));
  console.log(t("shortcutWindowsApp.2", { p0: res.desktop }));
  console.log(t("shortcutWindowsApp.3", { p0: res.startMenu }));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await main().catch(err=>{
    console.error(t("shortcutWindowsApp.4"),err instanceof Error?err.message:String(err));
    process.exitCode=1;
  });
}
