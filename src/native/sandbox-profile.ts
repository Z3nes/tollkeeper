// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * The writable-workspace sandbox profile for native sessions and host verification, on Codex's explicit Windows MXC backend.
 *
 * Pure builders only. What this profile actually enforces on a given CLI executable is established by the conformance run
 * (sandbox-conformance.ts), never assumed from these settings. Measured limits are recorded in docs/N1-SANDBOX-CONFORMANCE.md.
 */
import path from 'node:path';
import {SafeError} from '../security.ts';

export const WORKSPACE_PROFILE='native-workspace';
/** N4: the Reviewer's profile. Identical to the workspace profile except that the workspace is only readable. */
export const REVIEW_PROFILE='native-review';
/**
 * N5.1: the native CEO's profile. The CEO works in its own disposable experiment copy of the repository (writable: it
 * builds, tests and prototypes there), reads Host-prepared inspection material (a pristine copy of the repository,
 * Worker deliveries) read-only, and nothing else: the original repository, Host state, grants, ledgers, evidence and
 * provider login directories are outside every root, and command network is off. Nothing the CEO writes is delivered.
 */
export const CEO_PROFILE='native-ceo';
const DEPENDENCY_PROFILE='native-dependencies';
export const NATIVE_PROFILES=[WORKSPACE_PROFILE,REVIEW_PROFILE,CEO_PROFILE] as const;
export type NativeProfile=typeof NATIVE_PROFILES[number];
export interface WorkspaceSandboxSpec {
  restrictProjectAccess?:boolean;
  /** The disposable workspace. The only tree a sandboxed process may change. */
  workspace:string;
  /** Host-owned scratch directory for this session: synthetic home, temp and caches. Writable, outside the workspace. */
  scratch:string;
  /** Toolchain installation roots, read-only. Real paths, never junctions. */
  readRoots:string[];
  realProject?:boolean;
  ue5?:boolean;
  ue5HostBuild?:boolean;
}
const denied=(detail:string)=>new SafeError('SANDBOX_PROFILE_INVALID',t("errors.SANDBOX_PROFILE_INVALID")+detail);
function root(value:string,label:string):string {
  // A profile key is written into CLI configuration text: no quoting characters, no relative or UNC paths, no drive roots.
  if(typeof value!=='string'||!path.win32.isAbsolute(value)||!/^[A-Za-z]:[\\/]/.test(value)||/["'\x00-\x1f]|[\\/]\.\.?(?:[\\/]|$)/.test(value))throw denied(label);
  const normal=path.win32.resolve(value).replaceAll('\\','/');
  if(/^[A-Za-z]:\/?$/.test(normal))throw denied(label+t("sandboxProfile.1"));
  return normal;
}
const within=(parent:string,child:string)=>{const p=parent.toLowerCase()+'/',c=child.toLowerCase()+'/';return c.startsWith(p);};
const table=(v:unknown):string=>typeof v==='string'?JSON.stringify(v):'{ '+Object.entries(v as object).map(([k,value])=>JSON.stringify(k)+' = '+table(value)).join(', ')+' }';

/** Deny by default; the workspace and the session scratch are writable; toolchains are readable; command network is off. */
export function workspaceSettings(spec:WorkspaceSandboxSpec):string[] {return profileSettings(spec,WORKSPACE_PROFILE);}
/**
 * N4 Reviewer: the same profile with the workspace readable and not writable. Only the Reviewer's own scratch (temp,
 * caches) is writable. What this enforces is measured by scripts/native-review-offline-acceptance.ts, and the Host
 * additionally compares its own manifest of the workspace before and after every review.
 */
export function reviewSettings(spec:WorkspaceSandboxSpec):string[] {return profileSettings(spec,REVIEW_PROFILE);}
/** Paths no root of a CEO profile may equal, contain or lie inside. Host-supplied; never text from a session. */
export interface CeoSandboxSpec extends WorkspaceSandboxSpec {
  /** Host-prepared inspection directories, read-only. */
  inspect:string[];
  /** Host state, grants, ledgers, evidence, the original repository, provider login directories. At least one. */
  forbidden:string[];
}
/**
 * The CEO profile: the experiment workspace and scratch writable, toolchains and inspection roots readable, everything
 * else denied, command network off. Refused when any root touches a forbidden path, so Host state can never be named
 * as a readable or writable root by mistake.
 */
export function ceoSettings(spec:CeoSandboxSpec):string[] {
  if(!Array.isArray(spec.inspect)||!Array.isArray(spec.forbidden)||!spec.forbidden.length||spec.inspect.length>8)throw denied(t("sandboxProfile.2"));
  const forbidden=spec.forbidden.map(f=>root(f,'forbidden')),inspect=spec.inspect.map(r=>root(r,'inspect'));
  const all=[root(spec.workspace,'workspace'),root(spec.scratch,'scratch'),...spec.readRoots.map(r=>root(r,'readRoot')),...inspect];
  for(const r of all)for(const f of forbidden)if(within(f,r)||within(r,f))throw denied(t("sandboxProfile.3"));
  for(const r of inspect)for(const rr of spec.readRoots.map(x=>root(x,'readRoot')))if(within(r,rr)||within(rr,r))throw denied(t("sandboxProfile.4"));
  for(let i=0;i<inspect.length;i++)for(let j=0;j<inspect.length;j++)if(i!==j&&within(inspect[i],inspect[j]))throw denied(t("sandboxProfile.5"));
  return profileSettings({workspace:spec.workspace,scratch:spec.scratch,readRoots:[...spec.readRoots,...spec.inspect]},CEO_PROFILE);
}
function profileSettings(spec:WorkspaceSandboxSpec,profile:NativeProfile|typeof DEPENDENCY_PROFILE,npmCache?:string):string[] {
  const workspace=root(spec.workspace,'workspace'),scratch=root(spec.scratch,'scratch'),readRoots=[...new Set(spec.readRoots.map(r=>root(r,'readRoot')))];
  if(within(workspace,scratch)||within(scratch,workspace))throw denied(t("sandboxProfile.6"));
  for(const r of readRoots)if(within(r,workspace)||within(r,scratch)||within(workspace,r)||within(scratch,r))throw denied(t("sandboxProfile.7"));
  if(readRoots.length>16)throw denied(t("sandboxProfile.8"));
  const permission:Record<string,string>={':root':'deny',':minimal':'read',
    // :tmpdir follows TEMP, which workspaceEnvironment points into the session scratch. Denying it would deny that directory.
    ':tmpdir':'write',':slash_tmp':'deny',[workspace]:profile===REVIEW_PROFILE?'read':'write',[scratch]:'write'};
  for(const r of readRoots)permission[r]='read';
  if(npmCache!==undefined){
    const cache=root(npmCache,'npm-cache');
    if(profile!==DEPENDENCY_PROFILE||[workspace,scratch,...readRoots].some(dir=>within(dir,cache)||within(cache,dir)))
      throw denied(t("sandboxProfile.9"));
    permission[cache]='write';
  }
  return ['windows.sandbox="mxc"','features.prefer_mxc=false','approval_policy="never"','default_permissions='+JSON.stringify(profile),
    'permissions.'+profile+'.filesystem='+table(permission),'permissions.'+profile+'.network.enabled='+(profile===DEPENDENCY_PROFILE),
    'mcp_servers={}','project_doc_max_bytes=0','history.persistence="none"','agents.enabled=false',
    'analytics.enabled=false','feedback.enabled=false','check_for_update_on_startup=false'];
}
/** `codex sandbox` invocation. Only the explicit MXC selection is accepted; there is no legacy or unsandboxed fallback. */
export function workspaceSandboxArgs(settings:string[],workspace:string,argv:string[]):string[] {return profileSandboxArgs(settings,WORKSPACE_PROFILE,workspace,argv);}
/** Only the Host starts this profile, before a model sees the dependency tree. */
export function dependencySandboxArgs(spec:WorkspaceSandboxSpec,argv:string[],npmCache?:string):string[] {
  return sandboxArgs(profileSettings(spec,DEPENDENCY_PROFILE,npmCache),DEPENDENCY_PROFILE,spec.workspace,argv);
}
/** The same rule for a named native profile (workspace, CEO experiment, or read-only review). */
export function profileSandboxArgs(settings:string[],profile:NativeProfile,workspace:string,argv:string[]):string[] {
  const selection=settings.filter(s=>s.startsWith('windows.sandbox='));
  if(!NATIVE_PROFILES.includes(profile)||!settings.includes('default_permissions='+JSON.stringify(profile))||
    selection.length!==1||selection[0]!=='windows.sandbox="mxc"'||settings.some(s=>/^(sandbox_mode|sandbox_workspace_write)[.=]/.test(s))||
    !settings.includes('permissions.'+profile+'.network.enabled=false')||!settings.some(s=>s.startsWith('permissions.'+profile+'.filesystem={ ":root" = "deny"')))
    throw new SafeError('SANDBOX_BACKEND_REQUIRED',t("errors.SANDBOX_BACKEND_REQUIRED.4"));
  return sandboxArgs(settings,profile,workspace,argv);
}
function sandboxArgs(settings:string[],profile:string,workspace:string,argv:string[]):string[] {
  if(!argv.length||!path.isAbsolute(argv[0])||/\.(cmd|bat|ps1)$/i.test(argv[0]))throw new SafeError('SHELL_DENIED',t("errors.SHELL_DENIED.2"));
  return ['--no-daemon',...settings.flatMap(s=>['-c',s]),'sandbox','--include-managed-config','--permission-profile',profile,'--cd',workspace,'--',...argv];
}
/**
 * Environment of sandboxed commands and of the CLI process itself. Nothing is inherited: no login, secrets, proxy or user PATH. Home, temp and caches
 * point into the session scratch. NODE_OPTIONS keeps Node from resolving real paths through ancestor directories, which the
 * deny-by-default root makes fail (measured: without it npm and tsc cannot start).
 */
export function workspaceEnvironment(spec:WorkspaceSandboxSpec,pathDirectories:string[]):NodeJS.ProcessEnv {
  const scratch=path.win32.resolve(spec.scratch),win=process.env.SystemRoot??'C:\\Windows',home=path.join(scratch,'home');
  for(const d of pathDirectories)if(!path.win32.isAbsolute(d)||/[;"]/.test(d))throw denied('PATH girdisi');
  const env:NodeJS.ProcessEnv={SystemRoot:win,WINDIR:win,COMSPEC:path.join(win,'System32','cmd.exe'),PATHEXT:'.COM;.EXE;.BAT;.CMD',
    PATH:[path.join(win,'System32'),...pathDirectories].join(';'),
    USERPROFILE:home,HOME:home,APPDATA:path.join(scratch,'appdata'),LOCALAPPDATA:path.join(scratch,'localappdata'),CODEX_HOME:path.join(scratch,'codex-home'),
    TEMP:path.join(scratch,'temp'),TMP:path.join(scratch,'temp'),NO_COLOR:'1',RUST_LOG:'off',
    NODE_OPTIONS:'--preserve-symlinks --preserve-symlinks-main',
    // Global Git configuration is the null device, never a file in the writable scratch: the CLI runs its own Git outside
    // the sandbox with this environment, and a configuration a sandboxed command could write would let it name programs
    // (filter drivers and the like) for that unsandboxed Git to execute. Measured: docs/N4-NATIVE-REVIEW-REPAIR.md, R2.
    // GIT_OPTIONAL_LOCKS=0 prevents read-only git commands from attempting .git/index.lock writes in read-only profiles.
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',
    npm_config_cache:path.join(scratch,'npm-cache'),npm_config_update_notifier:'false',npm_config_offline:'true',npm_config_fund:'false',npm_config_audit:'false'};
  if(spec.ue5){
    // MXC can replace TEMP/TMP when launching the top-level command. Keep the run-owned path for Build.bat's lock.
    env.UE5_BUILD_TEMP=env.TEMP;
    env.DOTNET_CLI_HOME=home;
    env.DOTNET_CLI_TELEMETRY_OPTOUT='1';
    env.DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1';
    env.DOTNET_GENERATE_ASPNET_CERTIFICATE='false';
    env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH='false';
  }
  if(spec.realProject&&!spec.ue5){
    // On Windows JS realpath stats the denied drive root. Native realpath resolves the open file by handle.
    const preload=[
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import {syncBuiltinESMExports} from 'node:module';",
      'const native = fs.realpathSync.native;',
      'fs.realpathSync = Object.assign((...args) => native(...args), {native});',
      // MXC can report F_OK for ancestor configs that it correctly refuses to open.
      // PostCSS probes with F_OK and then reads the first match, so test readability for those probes.
      'const ancestorDirs = new Set();',
      'let directory = path.dirname('+JSON.stringify(path.win32.resolve(spec.workspace))+');',
      'for (;;) {',
      '  ancestorDirs.add(directory.toLowerCase());',
      '  const parent = path.dirname(directory);',
      '  if (parent === directory) break;',
      '  directory = parent;',
      '}',
      'const access = fs.promises.access;',
      'fs.promises.access = async (file, mode) => {',
      '  await access(file, mode);',
      "  if ((mode === undefined || mode === fs.constants.F_OK) && typeof file === 'string' &&",
      "      /^(?:package\\.json|\\.postcssrc(?:\\..+)?|postcss\\.config\\..+)$/i.test(path.basename(file)) &&",
      '      ancestorDirs.has(path.dirname(path.resolve(file)).toLowerCase())) {',
      "    const handle = await fs.promises.open(file, 'r');",
      '    await handle.close();',
      '  }',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n');
    env.NODE_OPTIONS+=' --import=data:text/javascript;base64,'+Buffer.from(preload).toString('base64');
    Object.assign(env,{ASTRO_TELEMETRY_DISABLED:'1',npm_config_logs_max:'0'});
  }
  return env;
}
export const SCRATCH_DIRECTORIES=['home','appdata','localappdata','codex-home','temp','npm-cache','out'] as const;
