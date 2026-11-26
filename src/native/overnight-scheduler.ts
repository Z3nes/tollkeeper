// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../config.ts';
import {SafeError} from '../security.ts';

export const OVERNIGHT_TASK_NAME='AgentOrchestrator-Overnight';
const SCHTASKS_EXE=path.join(process.env.SystemRoot??'C:\\Windows','System32','schtasks.exe');
const POWERSHELL_EXE=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');

export function normalizeHHMM(value:string):string {
  const trimmed=value.trim();
  const match=/^(\d{1,2})[:.](\d{2})$/.exec(trimmed);
  if(!match)return trimmed;
  return `${match[1].padStart(2,'0')}:${match[2]}`;
}

export function validateHHMM(value:string,flagName='--at'):string {
  const normalized=normalizeHHMM(value);
  const match=/^(\d{2}):(\d{2})$/.exec(normalized);
  if(!match)throw new SafeError('USAGE',t("errors.USAGE.26", { p0: flagName }));
  const hours=Number(match[1]),minutes=Number(match[2]);
  if(hours<0||hours>23||minutes<0||minutes>59){
    throw new SafeError('USAGE',t("errors.USAGE.27", { p0: flagName, p1: value }));
  }
  return `${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}`;
}

export interface ScheduledRunnerSpec {
  projectRoot:string;
  nodeExecutable:string;
  entryScript:string;
  until?:string;
  maxItems?:number;
  maxHours?:number;
}

/** Generates the small `.cmd` runner invoked by Windows Task Scheduler so working directory and quoting stay exact. */
export function renderScheduledRunnerCmd(spec:ScheduledRunnerSpec):string {
  const extra:string[]=[];
  if(spec.until)extra.push(`--until ${validateHHMM(spec.until,'--until')}`);
  if(spec.maxItems!==undefined)extra.push(`--max-items ${spec.maxItems}`);
  if(spec.maxHours!==undefined)extra.push(`--max-hours ${spec.maxHours}`);
  const suffix=extra.length?' '+extra.join(' '):'';
  const lines=[
    '@echo off',
    `cd /d "${spec.projectRoot}"`,
    `"${spec.nodeExecutable}" --disable-warning=ExperimentalWarning "${spec.entryScript}" overnight${suffix}`,
  ];
  return lines.join('\r\n')+'\r\n';
}

export interface SchtasksCommand {
  executable:string;
  args:string[];
  display:string;
}

function quoteWinArg(arg:string):string {
  if(!arg)return '""';
  if(/^[A-Za-z0-9._:\\/@+-]+$/.test(arg))return arg;
  return `"${arg.replaceAll('"','\\"')}"`;
}

function quotePsSingle(value:string):string {
  return `'${value.replaceAll("'","''")}'`;
}

export function buildInstallSchtasksCommand(options:{
  at:string;
  runnerCmdPath:string;
  workingDirectory?:string;
  atLogon?:boolean;
  taskName?:string;
  executable?:string;
}):SchtasksCommand {
  const at=validateHHMM(options.at,'--at');
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  if(/[\r\n]/.test(taskName)||!taskName.trim()){
    throw new SafeError('USAGE',t("errors.USAGE.28"));
  }
  const executable=options.executable??POWERSHELL_EXE;
  // Per-user (current WindowsIdentity), limited privileges (-RunLevel Limited -> no admin),
  // interactive only (-LogonType Interactive -> run only when logged on), -WakeToRun:$false (no wake timers),
  // restart on failure every 10 minutes up to 3 times, plus optional -AtLogOn trigger.
  const triggers=options.atLogon
    ?`@((New-ScheduledTaskTrigger -Daily -At ${quotePsSingle(at)}), (New-ScheduledTaskTrigger -AtLogOn -User $u))`
    :`@((New-ScheduledTaskTrigger -Daily -At ${quotePsSingle(at)}))`;
  const workDirArg=options.workingDirectory?` -WorkingDirectory ${quotePsSingle(options.workingDirectory)}`:'';
  const psScript=[
    "$ErrorActionPreference='Stop'",
    '$u=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$a=New-ScheduledTaskAction -Execute ${quotePsSingle(options.runnerCmdPath)}${workDirArg}`,
    `$t=${triggers}`,
    '$p=New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited',
    '$s=New-ScheduledTaskSettingsSet -RestartInterval (New-TimeSpan -Minutes 10) -RestartCount 3 -WakeToRun:$false -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    `Register-ScheduledTask -TaskName ${quotePsSingle(taskName)} -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`,
  ].join('; ');
  const args=['-NoProfile','-NonInteractive','-Command',psScript];
  const display=`powershell ${args.map(quoteWinArg).join(' ')}`;
  return {executable,args,display};
}

export function buildXmlSchtasksCommand(options:{taskName?:string;executable?:string}={}):SchtasksCommand {
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const executable=options.executable??SCHTASKS_EXE;
  const args=['/Query','/TN',taskName,'/XML'];
  const display=`schtasks ${args.map(quoteWinArg).join(' ')}`;
  return {executable,args,display};
}

export function buildUninstallSchtasksCommand(options:{taskName?:string;executable?:string}={}):SchtasksCommand {
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const executable=options.executable??SCHTASKS_EXE;
  const args=['/Delete','/F','/TN',taskName];
  const display=`schtasks ${args.map(quoteWinArg).join(' ')}`;
  return {executable,args,display};
}

export function buildStatusSchtasksCommand(options:{taskName?:string;executable?:string}={}):SchtasksCommand {
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const executable=options.executable??SCHTASKS_EXE;
  const args=['/Query','/TN',taskName,'/FO','LIST','/V'];
  const display=`schtasks ${args.map(quoteWinArg).join(' ')}`;
  return {executable,args,display};
}

export function scheduledRunnerPath(projectRoot:string=PROJECT):string {
  return path.join(projectRoot,'.state','overnight','scheduled-overnight.cmd');
}

export interface SchedulerExecResult {
  status:number|null;
  stdout:string;
  stderr:string;
}

export type SchedulerExecutor=(cmd:SchtasksCommand)=>SchedulerExecResult;

const defaultExec:SchedulerExecutor=cmd=>{
  const res=spawnSync(cmd.executable,cmd.args,{encoding:'utf8',windowsHide:true,timeout:30_000});
  return {status:res.status,stdout:(res.stdout??'').trim(),stderr:(res.stderr??'').trim()};
};

export function installOvernightSchedule(options:{
  at:string;
  until?:string;
  maxItems?:number;
  maxHours?:number;
  atLogon?:boolean;
  projectRoot?:string;
  nodeExecutable?:string;
  taskName?:string;
  exec?:SchedulerExecutor;
}):{ok:boolean;taskName:string;runnerCmdPath:string;command:SchtasksCommand;summaryLines:string[]} {
  if(process.platform!=='win32'&&!options.exec){
    throw new SafeError('OVERNIGHT_PLATFORM',t("errors.OVERNIGHT_PLATFORM"));
  }
  const projectRoot=path.resolve(options.projectRoot??PROJECT);
  const at=validateHHMM(options.at,'--at');
  const until=options.until?validateHHMM(options.until,'--until'):undefined;
  const {maxItems,maxHours,atLogon}=options;
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const runnerCmdPath=scheduledRunnerPath(projectRoot);
  const entryScript=path.join(projectRoot,'scripts','native-run.ts');
  const nodeExecutable=options.nodeExecutable??process.execPath;

  fs.mkdirSync(path.dirname(runnerCmdPath),{recursive:true});
  const cmdBody=renderScheduledRunnerCmd({projectRoot,nodeExecutable,entryScript,until,maxItems,maxHours});
  fs.writeFileSync(runnerCmdPath,cmdBody,'utf8');

  const command=buildInstallSchtasksCommand({at,runnerCmdPath,workingDirectory:projectRoot,atLogon,taskName});
  const res=(options.exec??defaultExec)(command);
  if(res.status!==0){
    throw new SafeError('SCHTASKS_INSTALL_FAILED',t("errors.SCHTASKS_INSTALL_FAILED", { p0: res.status ?? '?', p1: res.stderr||res.stdout||'bilinmeyen hata' }));
  }
  const limitParts=[
    until?`--until ${until}`:null,
    maxHours!==undefined?`--max-hours ${maxHours}`:null,
    maxItems!==undefined?`--max-items ${maxItems}`:null,
  ].filter(Boolean);
  const limitNote=limitParts.length?` (${limitParts.join(', ')})`:t("overnightScheduler.1");
  const summaryLines=[
    t("overnightScheduler.2"),
    t("overnightScheduler.3", { p0: taskName }),
    t("overnightScheduler.4", { p0: at, p1: atLogon?t("ui.60"):'', p2: limitNote }),
    t("overnightScheduler.5"),
    t("overnightScheduler.6"),
    t("overnightScheduler.7"),
    `  Hata yeniden deneme: Her 10 dakikada bir, en fazla 3 kez`,
    t("overnightScheduler.8", { p0: projectRoot }),
    t("overnightScheduler.9", { p0: runnerCmdPath }),
    `  Komut              : ${command.display}`,
  ];
  return {ok:true,taskName,runnerCmdPath,command,summaryLines};
}

export function uninstallOvernightSchedule(options:{
  projectRoot?:string;
  taskName?:string;
  exec?:SchedulerExecutor;
}={}):{ok:boolean;taskName:string;command:SchtasksCommand;summaryLines:string[]} {
  if(process.platform!=='win32'&&!options.exec){
    throw new SafeError('OVERNIGHT_PLATFORM',t("errors.OVERNIGHT_PLATFORM"));
  }
  const projectRoot=path.resolve(options.projectRoot??PROJECT);
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const command=buildUninstallSchtasksCommand({taskName});
  const res=(options.exec??defaultExec)(command);
  const runnerCmdPath=scheduledRunnerPath(projectRoot);
  if(fs.existsSync(runnerCmdPath)){
    try{fs.unlinkSync(runnerCmdPath);}catch{/* ignore */}
  }
  if(res.status!==0){
    return {
      ok:false,taskName,command,
      summaryLines:[
        t("overnightScheduler.10", { p0: taskName, p1: res.stderr||res.stdout||t("overnightScheduler.11") }),
        `  Komut: ${command.display}`,
      ],
    };
  }
  return {
    ok:true,taskName,command,
    summaryLines:[
      t("overnightScheduler.12", { p0: taskName }),
      `  Komut: ${command.display}`,
    ],
  };
}

export interface ScheduleStatusFields {
  status:string|null;
  nextRunTime:string|null;
  lastRunTime:string|null;
  lastResult:string|null;
  scheduleType:string|null;
  startTime:string|null;
  taskToRun:string|null;
}

export function parseScheduleStatusFields(stdout:string):ScheduleStatusFields {
  const fields:ScheduleStatusFields={
    status:null,nextRunTime:null,lastRunTime:null,lastResult:null,
    scheduleType:null,startTime:null,taskToRun:null,
  };
  for(const rawLine of stdout.split(/\r?\n/)){
    const line=rawLine.trim();
    const idx=line.indexOf(':');
    if(idx<=0)continue;
    const key=line.slice(0,idx).trim().toLowerCase();
    const val=line.slice(idx+1).trim();
    if(!val)continue;
    if((key==='status'||key==='durum')&&fields.status===null)fields.status=val;
    else if((key==='next run time'||key===t("overnightScheduler.13")||key===t("overnightScheduler.14"))&&fields.nextRunTime===null)fields.nextRunTime=val;
    else if((key==='last run time'||key===t("overnightScheduler.15")||key===t("overnightScheduler.16"))&&fields.lastRunTime===null)fields.lastRunTime=val;
    else if((key==='last result'||key===t("overnightScheduler.17"))&&fields.lastResult===null)fields.lastResult=val;
    else if((key==='schedule type'||key===t("overnightScheduler.18"))&&fields.scheduleType===null)fields.scheduleType=val;
    else if((key==='start time'||key===t("overnightScheduler.19"))&&fields.startTime===null)fields.startTime=val;
    else if((key==='task to run'||key===t("overnightScheduler.20"))&&fields.taskToRun===null)fields.taskToRun=val;
  }
  return fields;
}

export interface DecodedSchedulerResult {
  raw:string;
  code:number|null;
  hex:string|null;
  level:'ok'|'info'|'warn';
  meaning:string;
  likelyCause:string|null;
  fix:string|null;
}

export function parseSchedulerResultCode(raw:string|null|undefined):number|null {
  if(!raw)return null;
  const trimmed=raw.trim();
  if(!trimmed)return null;
  if(/^0x[0-9a-f]+$/i.test(trimmed))return Number.parseInt(trimmed,16)>>>0;
  if(/^-?\d+$/.test(trimmed)){
    const n=Number(trimmed);
    if(!Number.isSafeInteger(n))return null;
    return n>>>0;
  }
  return null;
}

export function formatSchedulerHex(code:number):string {
  return '0x'+(code>>>0).toString(16).toUpperCase();
}

export function decodeSchedulerLastResult(raw:string|null|undefined):DecodedSchedulerResult {
  const rawText=(raw??'').trim();
  const code=parseSchedulerResultCode(rawText);
  if(code===null){
    return {
      raw:rawText||'yok',
      code:null,
      hex:null,
      level:'warn',
      meaning:t("overnightScheduler.21", { p0: rawText||'yok' }),
      likelyCause:t("overnightScheduler.22"),
      fix:'npm start -- overnight status',
    };
  }
  const hex=formatSchedulerHex(code);
  if(code===0x0){
    return {raw:rawText,code,hex,level:'ok',meaning:t("overnightScheduler.23"),likelyCause:null,fix:null};
  }
  if(code===0x41301){
    return {raw:rawText,code,hex,level:'ok',meaning:t("overnightScheduler.24"),likelyCause:null,fix:null};
  }
  if(code===0x41303){
    return {raw:rawText,code,hex,level:'info',meaning:t("overnightScheduler.25"),likelyCause:null,fix:null};
  }
  const KNOWN:Record<number,{meaning:string;likelyCause:string;fix:string}>={
    0x800710E0:{
      meaning:t("overnightScheduler.26"),
      likelyCause:t("overnightScheduler.27"),
      fix:'npm start -- overnight install --repair',
    },
    0x41300:{
      meaning:t("overnightScheduler.28"),
      likelyCause:t("overnightScheduler.29"),
      fix:'npm start -- overnight status',
    },
    0x41302:{
      meaning:t("overnightScheduler.30"),
      likelyCause:t("overnightScheduler.31"),
      fix:'npm start -- overnight install --repair',
    },
    0x41304:{
      meaning:t("overnightScheduler.32"),
      likelyCause:t("overnightScheduler.33"),
      fix:'npm start -- overnight install --repair',
    },
    0x41306:{
      meaning:t("overnightScheduler.34"),
      likelyCause:t("overnightScheduler.35"),
      fix:'npm start -- overnight status',
    },
    0x80070002:{
      meaning:t("overnightScheduler.36"),
      likelyCause:t("overnightScheduler.37"),
      fix:'npm start -- overnight install --repair',
    },
    0x80070005:{
      meaning:t("overnightScheduler.38"),
      likelyCause:t("overnightScheduler.39"),
      fix:'npm start -- overnight install --repair',
    },
    0x8007010B:{
      meaning:t("overnightScheduler.40"),
      likelyCause:t("overnightScheduler.41"),
      fix:'npm start -- overnight install --repair',
    },
    0x800704DD:{
      meaning:t("overnightScheduler.42"),
      likelyCause:t("overnightScheduler.43"),
      fix:t("overnightScheduler.44"),
    },
    0x8004131F:{
      meaning:t("overnightScheduler.45"),
      likelyCause:t("overnightScheduler.46"),
      fix:'npm start -- overnight status',
    },
    0x1:{
      meaning:t("overnightScheduler.47"),
      likelyCause:t("overnightScheduler.48"),
      fix:t("overnightScheduler.49"),
    },
    0x2:{
      meaning:t("overnightScheduler.50"),
      likelyCause:t("overnightScheduler.51"),
      fix:t("overnightScheduler.49"),
    },
    0xC000013A:{
      meaning:t("overnightScheduler.52"),
      likelyCause:t("overnightScheduler.53"),
      fix:'npm start -- overnight status',
    },
  };
  const hit=KNOWN[code];
  if(hit)return {raw:rawText,code,hex,level:'warn',...hit};
  return {
    raw:rawText,
    code,
    hex,
    level:'warn',
    meaning:t("overnightScheduler.54", { p0: hex }),
    likelyCause:t("overnightScheduler.55"),
    fix:'npm start -- overnight install --repair',
  };
}

export interface ParsedScheduledTaskXml {
  userId:string|null;
  logonType:string|null;
  runLevel:string|null;
  disallowStartIfOnBatteries:boolean;
  stopIfGoingOnBatteries:boolean;
  command:string|null;
  arguments:string|null;
  workingDirectory:string|null;
  startBoundary:string|null;
  atTime:string|null;
  hasLogonTrigger:boolean;
}

function xmlTagValue(xml:string,tag:string):string|null {
  const re=new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`,'i');
  const m=re.exec(xml);
  return m?m[1].trim():null;
}

function xmlBoolDefaultTrue(xml:string,tag:string):boolean {
  const v=xmlTagValue(xml,tag);
  if(v===null)return true; // Windows Task Scheduler XML defaults battery disallow/stop to true when omitted.
  return v.toLowerCase()!=='false';
}

export function parseScheduledTaskXml(xml:string):ParsedScheduledTaskXml {
  const execBlock=/<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/i.exec(xml)?.[1]??xml;
  const startBoundary=xmlTagValue(xml,'StartBoundary');
  const timeMatch=startBoundary?/T(\d{2}:\d{2})(?::\d{2})?/.exec(startBoundary):null;
  return {
    userId:xmlTagValue(xml,'UserId'),
    logonType:xmlTagValue(xml,'LogonType'),
    runLevel:xmlTagValue(xml,'RunLevel'),
    disallowStartIfOnBatteries:xmlBoolDefaultTrue(xml,'DisallowStartIfOnBatteries'),
    stopIfGoingOnBatteries:xmlBoolDefaultTrue(xml,'StopIfGoingOnBatteries'),
    command:xmlTagValue(execBlock,'Command'),
    arguments:xmlTagValue(execBlock,'Arguments'),
    workingDirectory:xmlTagValue(execBlock,'WorkingDirectory'),
    startBoundary,
    atTime:timeMatch?timeMatch[1]:null,
    hasLogonTrigger:/<LogonTrigger\b/i.test(xml),
  };
}

export interface TaskXmlCondition {
  kind:'interactive_logon'|'battery_ac_only'|'principal'|'missing_action_path'|'missing_working_dir'|'missing_node_path';
  severity:'info'|'warn';
  detail:string;
}

export interface TaskXmlDiagnosis {
  parsed:ParsedScheduledTaskXml;
  conditions:TaskXmlCondition[];
  needsRepair:boolean;
}

function stripQuotes(value:string):string {
  const t=value.trim();
  return t.length>=2&&t.startsWith('"')&&t.endsWith('"')?t.slice(1,-1):t;
}

export function diagnoseScheduledTaskXml(
  xml:string,
  options:{
    lastResultCode?:number|null;
    existsSync?:(p:string)=>boolean;
    readFileSync?:(p:string)=>string;
  }={},
):TaskXmlDiagnosis {
  const exists=options.existsSync??(p=>fs.existsSync(p));
  const readText=options.readFileSync??(p=>fs.readFileSync(p,'utf8'));
  const parsed=parseScheduledTaskXml(xml);
  const conditions:TaskXmlCondition[]=[];
  const isRefused=options.lastResultCode===0x800710E0;

  // Check in exact priority order for 0x800710E0:
  // 1. "Run only when user is logged on" (InteractiveToken) vs logon state at trigger time
  if(parsed.logonType==='InteractiveToken'){
    conditions.push({
      kind:'interactive_logon',
      severity:isRefused?'warn':'info',
      detail:t("overnightScheduler.56"),
    });
  }

  // 2. Battery conditions (DisallowStartIfOnBatteries / StopIfGoingOnBatteries)
  if(parsed.disallowStartIfOnBatteries||parsed.stopIfGoingOnBatteries){
    conditions.push({
      kind:'battery_ac_only',
      severity:'warn',
      detail:t("overnightScheduler.57", { p0: parsed.disallowStartIfOnBatteries, p1: parsed.stopIfGoingOnBatteries }),
    });
  }

  // 3. Task Principal and LogonType / RunLevel
  if(!parsed.userId||(parsed.logonType&&parsed.logonType!=='InteractiveToken')||(parsed.runLevel&&parsed.runLevel!=='LeastPrivilege')){
    conditions.push({
      kind:'principal',
      severity:'warn',
      detail:t("overnightScheduler.58", { p0: parsed.userId??'yok', p1: parsed.logonType??'yok', p2: parsed.runLevel??'LeastPrivilege' }),
    });
  }

  // 4. Action path, working directory, and Node.js path existence
  const cmdPath=parsed.command?stripQuotes(parsed.command):null;
  if(!cmdPath||!exists(cmdPath)){
    conditions.push({
      kind:'missing_action_path',
      severity:'warn',
      detail:t("overnightScheduler.59", { p0: cmdPath??t("overnightScheduler.60") }),
    });
  }
  if(parsed.workingDirectory&&!exists(stripQuotes(parsed.workingDirectory))){
    conditions.push({
      kind:'missing_working_dir',
      severity:'warn',
      detail:t("overnightScheduler.61", { p0: stripQuotes(parsed.workingDirectory) }),
    });
  }
  if(cmdPath&&/\.(?:cmd|bat)$/i.test(cmdPath)&&exists(cmdPath)){
    try{
      const content=readText(cmdPath);
      const cdMatch=/^\s*cd\s+\/d\s+"([^"]+)"/im.exec(content);
      if(cdMatch&&!exists(cdMatch[1])){
        conditions.push({
          kind:'missing_working_dir',
          severity:'warn',
          detail:t("overnightScheduler.62", { p0: cdMatch[1] }),
        });
      }
      const nodeMatch=/^\s*"([^"]*node(?:\.exe)?)"\s+.*?"([^"]+\.(?:ts|js|mjs))"/im.exec(content);
      if(nodeMatch){
        if(!exists(nodeMatch[1])){
          conditions.push({
            kind:'missing_node_path',
            severity:'warn',
            detail:t("overnightScheduler.63", { p0: nodeMatch[1] }),
          });
        }
        if(!exists(nodeMatch[2])){
          conditions.push({
            kind:'missing_action_path',
            severity:'warn',
            detail:t("overnightScheduler.64", { p0: nodeMatch[2] }),
          });
        }
      }
    }catch{/* unreadable cmd */}
  }

  const needsRepair=conditions.some(c=>c.kind!=='interactive_logon'&&c.severity==='warn');
  return {parsed,conditions,needsRepair};
}

export interface OvernightLogAttempt {
  date:string;
  timestamp:string|null;
  line:string;
  logPath:string;
}

export function findLastOvernightLogAttempt(overnightRunsRoot:string=path.join(PROJECT,'runs','overnight')):OvernightLogAttempt|null {
  if(!fs.existsSync(overnightRunsRoot))return null;
  let dirs:string[];
  try{
    dirs=fs.readdirSync(overnightRunsRoot,{withFileTypes:true})
      .filter(e=>e.isDirectory()&&/^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map(e=>e.name)
      .sort()
      .reverse();
  }catch{return null;}
  for(const date of dirs){
    const logPath=path.join(overnightRunsRoot,date,'overnight.log');
    if(!fs.existsSync(logPath))continue;
    try{
      const lines=fs.readFileSync(logPath,'utf8').split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
      if(!lines.length)continue;
      const startLine=[...lines].reverse().find(l=>l.includes(t("overnightScheduler.65")))??lines.at(-1)!;
      const tsMatch=/^\[([^\]]+)\]/.exec(startLine);
      return {date,timestamp:tsMatch?tsMatch[1]:null,line:startLine,logPath};
    }catch{/* try next */}
  }
  return null;
}

export function queryOvernightScheduleXml(options:{
  taskName?:string;
  exec?:SchedulerExecutor;
}={}):{ok:boolean;xml:string|null;command:SchtasksCommand} {
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const command=buildXmlSchtasksCommand({taskName});
  const res=(options.exec??defaultExec)(command);
  if(res.status!==0||!res.stdout.includes('<Task'))return {ok:false,xml:null,command};
  return {ok:true,xml:res.stdout,command};
}

export function repairOvernightSchedule(options:{
  at?:string;
  until?:string;
  maxItems?:number;
  maxHours?:number;
  atLogon?:boolean;
  projectRoot?:string;
  nodeExecutable?:string;
  taskName?:string;
  exec?:SchedulerExecutor;
}={}):{ok:boolean;taskName:string;runnerCmdPath:string;command:SchtasksCommand;summaryLines:string[];at:string} {
  const projectRoot=path.resolve(options.projectRoot??PROJECT);
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const existingXml=queryOvernightScheduleXml({taskName,exec:options.exec});
  const parsedXml=existingXml.ok&&existingXml.xml?parseScheduledTaskXml(existingXml.xml):null;

  // Preserve existing runner arguments unless overridden on CLI.
  let existingUntil:string|undefined,existingMaxItems:number|undefined,existingMaxHours:number|undefined;
  const runnerPath=scheduledRunnerPath(projectRoot);
  if(fs.existsSync(runnerPath)){
    try{
      const cmd=fs.readFileSync(runnerPath,'utf8');
      const u=/--until\s+(\d{2}:\d{2})/.exec(cmd);if(u)existingUntil=u[1];
      const mi=/--max-items\s+(\d+)/.exec(cmd);if(mi)existingMaxItems=Number(mi[1]);
      const mh=/--max-hours\s+(\d+(?:\.\d+)?)/.exec(cmd);if(mh)existingMaxHours=Number(mh[1]);
    }catch{/* ignore */}
  }

  const at=validateHHMM(options.at??parsedXml?.atTime??'02:00','--at');
  const until=options.until??existingUntil;
  const maxItems=options.maxItems??existingMaxItems;
  const maxHours=options.maxHours??existingMaxHours;
  const atLogon=options.atLogon??parsedXml?.hasLogonTrigger??false;

  const installed=installOvernightSchedule({
    at,until,maxItems,maxHours,atLogon,
    projectRoot,
    nodeExecutable:options.nodeExecutable,
    taskName,
    exec:options.exec,
  });
  return {
    ...installed,
    at,
    summaryLines:[
      t("overnightScheduler.66"),
      t("overnightScheduler.67"),
      ...installed.summaryLines.slice(1),
    ],
  };
}

export function statusOvernightSchedule(options:{
  projectRoot?:string;
  taskName?:string;
  exec?:SchedulerExecutor;
}={}):{installed:boolean;taskName:string;command:SchtasksCommand;fields:ScheduleStatusFields|null;xml?:string|null;summaryLines:string[]} {
  if(process.platform!=='win32'&&!options.exec){
    throw new SafeError('OVERNIGHT_PLATFORM',t("errors.OVERNIGHT_PLATFORM"));
  }
  const projectRoot=path.resolve(options.projectRoot??PROJECT);
  const taskName=options.taskName??OVERNIGHT_TASK_NAME;
  const command=buildStatusSchtasksCommand({taskName});
  const res=(options.exec??defaultExec)(command);
  const runnerCmdPath=scheduledRunnerPath(projectRoot);
  if(res.status!==0){
    return {
      installed:false,taskName,command,fields:null,xml:null,
      summaryLines:[
        t("overnightScheduler.68", { p0: taskName }),
        t("overnightScheduler.69"),
      ],
    };
  }
  const fields=parseScheduleStatusFields(res.stdout);
  const xmlQuery=queryOvernightScheduleXml({taskName,exec:options.exec});
  const relevant=res.stdout.split(/\r?\n/).filter(line=>
    /^(TaskName|Next Run Time|Status|Last Run Time|Last Result|Task To Run|Schedule Type|Start Time|Logon Mode|Run As User|Görev Adı|Sonraki Çalışma|Durum|Son Çalışma|Son Sonuç|Çalıştırılacak Görev)/i.test(line.trim()),
  );
  return {
    installed:true,taskName,command,fields,xml:xmlQuery.xml,
    summaryLines:[
      t("overnightScheduler.70", { p0: taskName }),
      ...(relevant.length?relevant.map(l=>'  '+l.trim()):['  '+res.stdout]),
      ...(fs.existsSync(runnerCmdPath)?[t("overnightScheduler.71", { p0: runnerCmdPath })]:[]),
    ],
  };
}
