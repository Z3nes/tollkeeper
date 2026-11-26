// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {isUtf8} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import path from 'node:path';

type Decode=(bytes:Buffer)=>string;
const encodings:Record<number,string>={
  874:'windows-874',932:'shift_jis',936:'gbk',949:'euc-kr',950:'big5',
  1250:'windows-1250',1251:'windows-1251',1252:'windows-1252',1253:'windows-1253',
  1254:'windows-1254',1255:'windows-1255',1256:'windows-1256',1257:'windows-1257',1258:'windows-1258',
};
const utf8:Decode=bytes=>bytes.toString('utf8');

function consoleDecoder():Decode {
  if(process.platform!=='win32')return utf8;
  const system=path.join(process.env.SystemRoot??'C:\\Windows','System32');
  const options={encoding:'utf8' as const,windowsHide:true,timeout:3000,maxBuffer:8192};
  const cp=spawnSync(path.join(system,'cmd.exe'),['/d','/c','chcp'],options);
  const codePage=Number(cp.status===0?cp.stdout.match(/\b(\d{3,5})\s*$/)?.[1]:null);
  if(!codePage||codePage===65001)return utf8;
  if(encodings[codePage]){
    try{
      const decoder=new TextDecoder(encodings[codePage]);
      return bytes=>decoder.decode(bytes);
    }catch{/* use the Windows encoding table */}
  }
  // Node's ICU does not expose every OEM code page, including Turkish CP857.
  const table=spawnSync(path.join(system,'WindowsPowerShell','v1.0','powershell.exe'),[
    '-NoProfile','-NonInteractive','-Command',
    `$e=[Text.Encoding]::GetEncoding(${codePage}); if($e.IsSingleByte){ (0..255 | ForEach-Object { [int][char]($e.GetString([byte[]]@([byte]$_))[0]) }) -join ',' }`,
  ],options);
  if(table.status!==0||!/^\d+(?:,\d+){255}\s*$/.test(table.stdout))return utf8;
  const chars=table.stdout.trim().split(',').map(value=>String.fromCharCode(Number(value)));
  return bytes=>Array.from(bytes,byte=>chars[byte]).join('');
}

export function buildOutputDecoder(getFallback:()=>Decode=consoleDecoder):Decode {
  let fallback:Decode|undefined;
  return bytes=>isUtf8(bytes)?utf8(bytes):(fallback??=getFallback())(bytes);
}

/** Line delimiters are single ASCII bytes in UTF-8 and Windows console encodings. */
export function decodeBuildOutput(bytes:Buffer):string {
  const decode=buildOutputDecoder();
  let start=0;
  const lines:string[]=[];
  for(let index=0;index<bytes.length;index++){
    if(bytes[index]!==13&&bytes[index]!==10)continue;
    lines.push(decode(bytes.subarray(start,index)));
    if(bytes[index]===13&&bytes[index+1]===10)index++;
    start=index+1;
  }
  lines.push(decode(bytes.subarray(start)));
  return lines.join('\n');
}
