// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
export function parseDirectoryProbe(output:string,labels:readonly string[]) {
  const rows=output.trim().split(/\r?\n/).map(line=>/^DIR (\d+) (\d+) (\d+) (\d+) (\d+) (\d+) (\d+)$/.exec(line));
  if(rows.length!==labels.length||rows.some((row,index)=>!row||Number(row[1])!==index))
    throw new Error(t("ue5Mxc.1"));
  return rows.map((row,index)=>{
    const [list,traverse,synchronize,combined,changeDirectory,trailingSlash]=row!.slice(2).map(Number);
    return {directory:labels[index],list,traverse,synchronize,combined,changeDirectory,trailingSlash};
  });
}
