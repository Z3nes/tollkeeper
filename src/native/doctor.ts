// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {CONFIG_FILE_NAME,PRODUCT_NAME,WINDOWS_APP_EXE} from '../brand.ts';
import {PROJECT,configFilePath,loadConfig} from '../config.ts';
import type {Config} from '../config.ts';
import {getActiveLocale,t} from '../i18n/index.ts';
import type {SupportedLocale} from '../i18n/index.ts';
import {VERSIONED_PROVIDERS} from '../providers/versions.ts';
import {
  decodeSchedulerLastResult,
  diagnoseScheduledTaskXml,
  findLastOvernightLogAttempt,
  statusOvernightSchedule,
} from './overnight-scheduler.ts';
import {inspectUpdateStatusLocal} from './updates.ts';
import {
  checkNodeAndDependencies,
  probeDashboardHealth,
  readDashboardInstance,
  windowsAppExePath,
} from './windows-app.ts';

export type DoctorLevel='ok'|'info'|'warn'|'error';

export interface DoctorCheck {
  id:string;
  label:string;
  level:DoctorLevel;
  summary:string;
  fix:string|null;
}

export interface DoctorReport {
  ok:boolean;
  checkedAt:string;
  locale:SupportedLocale;
  checks:DoctorCheck[];
}

export interface DoctorDeps {
  projectRoot?:string;
  config?:Config;
  locale?:SupportedLocale;
  checkRuntime?:typeof checkNodeAndDependencies;
  inspectUpdates?:typeof inspectUpdateStatusLocal;
  scheduleStatus?:typeof statusOvernightSchedule;
  lastOvernightLog?:typeof findLastOvernightLogAttempt;
  existsSync?:(p:string)=>boolean;
  readFileSync?:(p:string)=>string;
  probeDashboard?:typeof probeDashboardHealth;
  probeExecutable?:(exe:string,args:string[])=>{exists:boolean;ok:boolean;version:string|null};
  platform?:NodeJS.Platform;
}

function defaultProbeExecutable(exe:string,args:string[]):{exists:boolean;ok:boolean;version:string|null} {
  if(!exe||!fs.existsSync(exe))return {exists:false,ok:false,version:null};
  try{
    const r=spawnSync(exe,args,{encoding:'utf8',windowsHide:true,timeout:8000});
    const out=(r.stdout||r.stderr||'').trim().split(/\r?\n/)[0]?.trim()||null;
    return {exists:true,ok:r.status===0,version:out};
  }catch{
    return {exists:true,ok:false,version:null};
  }
}

export async function runNativeDoctor(deps:DoctorDeps={}):Promise<DoctorReport> {
  const projectRoot=path.resolve(deps.projectRoot??PROJECT);
  const platform=deps.platform??process.platform;
  const locale=deps.locale??getActiveLocale();
  const tr=(key:string,params:Record<string,string|number|boolean|null|undefined>={})=>t(key,params,locale);
  const checks:DoctorCheck[]=[];

  // 1. Node version & 2. Dependencies
  const rt=(deps.checkRuntime??checkNodeAndDependencies)(projectRoot);
  if(rt.errorCode==='NODE_MISSING'||rt.errorCode==='NODE_VERSION_UNSUPPORTED'){
    checks.push({
      id:'node',
      label:tr('doctor.node.label'),
      level:'error',
      summary:rt.nodeVersion?tr('doctor.node.unsupported',{version:rt.nodeVersion}):tr('doctor.node.missing'),
      fix:tr('doctor.node.fix'),
    });
  }else{
    checks.push({
      id:'node',
      label:tr('doctor.node.label'),
      level:'ok',
      summary:tr('doctor.node.ok',{version:rt.nodeVersion??process.version}),
      fix:null,
    });
  }

  if(rt.errorCode==='DEPS_MISSING'){
    checks.push({
      id:'dependencies',
      label:tr('doctor.deps.label'),
      level:'error',
      summary:tr('doctor.deps.missing'),
      fix:tr('doctor.deps.fix'),
    });
  }else{
    checks.push({
      id:'dependencies',
      label:tr('doctor.deps.label'),
      level:'ok',
      summary:tr('doctor.deps.ok'),
      fix:null,
    });
  }

  // Load config
  let config:Config|null=deps.config??null;
  if(!config){
    const cfgPath=configFilePath(projectRoot);
    const cfgExists=(deps.existsSync??fs.existsSync)(cfgPath);
    if(!cfgExists){
      checks.push({
        id:'config',
        label:tr('doctor.config.label',{configFile:CONFIG_FILE_NAME}),
        level:'warn',
        summary:tr('doctor.config.missing',{configFile:CONFIG_FILE_NAME}),
        fix:tr('doctor.config.missingFix',{configFile:CONFIG_FILE_NAME}),
      });
    }
    try{config=loadConfig(projectRoot);}catch(err){
      checks.push({
        id:'config',
        label:tr('doctor.config.label',{configFile:CONFIG_FILE_NAME}),
        level:'error',
        summary:err instanceof Error?err.message:tr('doctor.config.unreadable'),
        fix:tr('doctor.config.fix',{configFile:CONFIG_FILE_NAME}),
      });
    }
  }

  // 3. Provider executables & 4. Qualification status
  if(config){
    try{
      const status=await (deps.inspectUpdates??inspectUpdateStatusLocal)(projectRoot,config);
      for(const provider of VERSIONED_PROVIDERS){
        const p=status.providers[provider];
        if(!p){
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'error',
            summary:tr('doctor.provider.unreadable'),
            fix:tr('doctor.provider.unreadableFix'),
          });
          continue;
        }
        const shaShort=p.installedSha256?p.installedSha256.slice(0,10):tr('common.none');
        if(p.brokenInstall){
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'error',
            summary:tr('doctor.provider.broken',{executable:p.executable}),
            fix:p.rollbackCommand
              ?tr('doctor.provider.brokenRollbackFix',{command:p.rollbackCommand})
              :tr('doctor.provider.brokenPathFix',{provider,configFile:CONFIG_FILE_NAME}),
          });
        }else if(p.needsUserRequalify){
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'warn',
            summary:tr('doctor.provider.needsUserRequalify',{version:p.installedVersion??tr('common.unknown'),sha:shaShort}),
            fix:p.userRequalifyCommand??`npm start -- updates verify ${provider}`,
          });
        }else if(p.unqualifiedInstalled){
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'warn',
            summary:tr('doctor.provider.unqualified',{
              version:p.installedVersion??tr('common.unknown'),
              sha:shaShort,
              notice:p.notice??tr('doctor.provider.unqualifiedDefault'),
            }),
            fix:provider==='codex'
              ?tr('doctor.provider.unqualifiedCodexFix')
              :tr('doctor.provider.unqualifiedOtherFix',{provider}),
          });
        }else if(p.awaitingLiveSmoke){
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'warn',
            summary:tr('doctor.provider.awaitingSmoke',{version:p.installedVersion??tr('common.unknown'),sha:shaShort}),
            fix:`npm start -- updates smoke ${provider}`,
          });
        }else{
          const updHint=p.updateAvailable&&p.latestVersion
            ?tr('doctor.provider.updateHint',{latest:p.latestVersion})
            :'';
          checks.push({
            id:`provider-${provider}`,
            label:tr('doctor.provider.label',{provider}),
            level:'ok',
            summary:tr('doctor.provider.ok',{
              version:p.installedVersion??tr('common.unknown'),
              sha:shaShort,
              surfaces:p.qualifiedSurfaces.join(', '),
              updateHint:updHint,
            }),
            fix:null,
          });
        }
      }
    }catch(err){
      checks.push({
        id:'providers',
        label:tr('doctor.providers.label'),
        level:'error',
        summary:err instanceof Error?err.message:tr('doctor.providers.failed'),
        fix:tr('doctor.providers.failedFix'),
      });
    }

    // 5. CodexBar
    const probeExe=deps.probeExecutable??defaultProbeExecutable;
    const cb=probeExe(config.executables.codexbar,['--version']);
    if(!cb.exists){
      checks.push({
        id:'codexbar',
        label:tr('doctor.codexbar.label'),
        level:'error',
        summary:tr('doctor.codexbar.missing',{path:config.executables.codexbar}),
        fix:tr('doctor.codexbar.missingFix',{configFile:CONFIG_FILE_NAME}),
      });
    }else if(!cb.ok){
      checks.push({
        id:'codexbar',
        label:tr('doctor.codexbar.label'),
        level:'warn',
        summary:tr('doctor.codexbar.badVersion'),
        fix:tr('doctor.codexbar.badVersionFix'),
      });
    }else{
      checks.push({
        id:'codexbar',
        label:tr('doctor.codexbar.label'),
        level:'ok',
        summary:cb.version?tr('doctor.codexbar.okVersion',{version:cb.version}):tr('doctor.codexbar.ok'),
        fix:null,
      });
    }
  }

  // 6. Overnight Task Scheduler
  try{
    const sched=(deps.scheduleStatus??statusOvernightSchedule)({projectRoot});
    const lastLog=(deps.lastOvernightLog??findLastOvernightLogAttempt)(path.join(projectRoot,'runs','overnight'));
    const logNote=lastLog
      ?tr('doctor.scheduler.lastLog',{when:lastLog.timestamp??lastLog.date,line:lastLog.line.replace(/^\[[^\]]+\]\s*/,'').slice(0,90)})
      :tr('doctor.scheduler.noLog');
    if(sched.installed){
      const decoded=decodeSchedulerLastResult(sched.fields?.lastResult);
      const xmlDiag=sched.xml
        ?diagnoseScheduledTaskXml(sched.xml,{
          lastResultCode:decoded.code,
          existsSync:deps.existsSync,
          readFileSync:deps.readFileSync,
        })
        :null;
      const warnConditions=xmlDiag?.conditions.filter(c=>c.severity==='warn')??[];
      const effectiveLevel:DoctorLevel=decoded.level==='warn'||xmlDiag?.needsRepair?'warn':decoded.level;
      const condNote=warnConditions.length
        ?tr('doctor.scheduler.detectedNote',{detail:warnConditions.map(c=>c.detail).join(' | ')})
        :(decoded.likelyCause?tr('doctor.scheduler.causeNote',{cause:decoded.likelyCause}):'');
      const repairExplain=tr('doctor.scheduler.repairFix');
      const fix=effectiveLevel==='warn'
        ?(decoded.code===0x800710E0||xmlDiag?.needsRepair||decoded.fix==='npm start -- overnight install --repair'
          ?repairExplain
          :decoded.fix)
        :null;
      checks.push({
        id:'scheduler',
        label:tr('doctor.scheduler.label'),
        level:effectiveLevel,
        summary:tr('doctor.scheduler.installed',{
          next:sched.fields?.nextRunTime??tr('common.unknown'),
          meaning:decoded.meaning,
          note:condNote,
          logNote,
        }),
        fix,
      });
    }else{
      checks.push({
        id:'scheduler',
        label:tr('doctor.scheduler.label'),
        level:'warn',
        summary:tr('doctor.scheduler.notInstalled',{logNote}),
        fix:tr('doctor.scheduler.installFix'),
      });
    }
  }catch{
    checks.push({
      id:'scheduler',
      label:tr('doctor.scheduler.label'),
      level:'warn',
      summary:tr('doctor.scheduler.unreadable'),
      fix:'npm start -- overnight status',
    });
  }

  // 7. Keep-awake
  if(platform==='win32'){
    const ps=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const ok=fs.existsSync(ps);
    checks.push({
      id:'keep-awake',
      label:tr('doctor.keepAwake.label'),
      level:ok?'ok':'warn',
      summary:ok?tr('doctor.keepAwake.ok'):tr('doctor.keepAwake.missing'),
      fix:ok?null:tr('doctor.keepAwake.fix'),
    });
  }else{
    checks.push({
      id:'keep-awake',
      label:tr('doctor.keepAwake.label'),
      level:'warn',
      summary:tr('doctor.keepAwake.nonWindows'),
      fix:null,
    });
  }

  // 8. Dashboard port / active instance
  const inst=readDashboardInstance(path.join(projectRoot,'.state'));
  if(inst){
    const health=await (deps.probeDashboard??probeDashboardHealth)(inst.port);
    if(health.alive){
      checks.push({
        id:'dashboard',
        label:tr('doctor.dashboard.label'),
        level:'ok',
        summary:tr('doctor.dashboard.running',{
          port:inst.port,
          activeNote:health.activeRun?tr('doctor.dashboard.activeRunNote'):'',
        }),
        fix:null,
      });
    }else{
      checks.push({
        id:'dashboard',
        label:tr('doctor.dashboard.label'),
        level:'ok',
        summary:tr('doctor.dashboard.stale'),
        fix:null,
      });
    }
  }else{
    checks.push({
      id:'dashboard',
      label:tr('doctor.dashboard.label'),
      level:'ok',
      summary:tr('doctor.dashboard.ready'),
      fix:null,
    });
  }

  // 9. Windows exe build
  const exePath=windowsAppExePath(projectRoot);
  if(fs.existsSync(exePath)){
    const kb=Math.round(fs.statSync(exePath).size/1024);
    checks.push({
      id:'windows-app',
      label:tr('doctor.windowsApp.label',{exe:WINDOWS_APP_EXE}),
      level:'ok',
      summary:tr('doctor.windowsApp.built',{kb,exe:WINDOWS_APP_EXE}),
      fix:null,
    });
  }else{
    checks.push({
      id:'windows-app',
      label:tr('doctor.windowsApp.label',{exe:WINDOWS_APP_EXE}),
      level:'warn',
      summary:tr('doctor.windowsApp.notBuilt'),
      fix:tr('doctor.windowsApp.fix'),
    });
  }

  return {
    ok:!checks.some(c=>c.level==='error'),
    checkedAt:new Date().toISOString(),
    locale,
    checks,
  };
}

export function formatDoctorReport(report:DoctorReport,localeOverride?:SupportedLocale):string {
  const loc=localeOverride??report.locale??getActiveLocale();
  const tr=(key:string,params:Record<string,string|number|boolean|null|undefined>={})=>t(key,params,loc);
  const badge=(l:DoctorLevel)=>l==='ok'?tr('doctor.badge.ok'):l==='info'?tr('doctor.badge.info'):l==='warn'?tr('doctor.badge.warn'):tr('doctor.badge.error');
  const lines:string[]=[
    tr('doctor.title',{product:PRODUCT_NAME}),
    '-----------------------------------------',
  ];
  for(const c of report.checks){
    lines.push(`${badge(c.level)} ${c.label}: ${c.summary}`);
    if(c.fix)lines.push(tr('doctor.fixPrefix',{fix:c.fix}));
  }
  const errs=report.checks.filter(c=>c.level==='error').length;
  const warns=report.checks.filter(c=>c.level==='warn').length;
  lines.push('-----------------------------------------');
  lines.push(errs===0&&warns===0
    ?tr('doctor.summary.allOk')
    :tr('doctor.summary.counts',{errors:errs,warnings:warns}));
  return lines.join('\n');
}

export function formatDoctorReportTr(report:DoctorReport):string {
  return formatDoctorReport(report,'tr');
}
