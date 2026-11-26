// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import { SafeError } from '../security.ts';
import { observeExecutable } from '../providers/versions.ts';
import type { runProcess } from '../process.ts';

export interface ToolRecord {
  name: string;
  found: boolean;
  path: string | null;
  /** The file the path finally resolves to, with on-disk casing and no junction in between. Sandbox profiles need this one. */
  realPath: string | null;
  kind: 'executable' | 'script-shim' | null;
  sha256: string | null;
  bytes: number | null;
  version: string | null;
  shadowedBy: number;
}

interface Candidate { path: string; stat: fs.Stats; }

function findCandidate(directory: string, name: string, extensions: string[]): Candidate | null {
  // A supplied extension is already part of the file name, as in Windows SearchPath.
  const filenames = path.extname(name) ? [name] : extensions.map(extension => name + extension);
  for (const filename of filenames) {
    const candidate = path.resolve(directory, filename);
    try {
      const stat = fs.lstatSync(candidate);
      // lstat also finds dangling links; do not dereference a link to decide its kind.
      if (stat.isSymbolicLink() || stat.isFile()) return { path: candidate, stat };
    } catch { /* An absent or inaccessible candidate is not a PATH hit. */ }
  }
  return null;
}

export async function inventoryToolchain(names: string[], options: {
  pathValue: string; pathExt: string; scratch: string;
  signal?: AbortSignal; runner?: typeof runProcess;
}): Promise<ToolRecord[]> {
  if (!Array.isArray(names) || names.length > 32) {
    throw new SafeError('TOOLCHAIN_INPUT_INVALID', t("errors.TOOLCHAIN_INPUT_INVALID"));
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 40 || !/^[A-Za-z0-9._-]+$/.test(name)
      || seen.has(name.toLowerCase())) {
      throw new SafeError('TOOLCHAIN_INPUT_INVALID', t("errors.TOOLCHAIN_INPUT_INVALID.2"));
    }
    seen.add(name.toLowerCase());
  }

  const directories = options.pathValue.split(';').map(value => {
    const entry = value.trim();
    return entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
  }).filter(entry => {
    if (!entry || !path.isAbsolute(entry)) return false;
    try { return fs.statSync(entry).isDirectory(); } catch { return false; }
  }).map(entry => path.resolve(entry)).filter((entry, index, all) => {
    // PATH commonly repeats a directory, also under another spelling or through a junction; it is one location.
    const identity = (value: string): string => { try { return fs.realpathSync.native(value).toLowerCase(); } catch { return value.toLowerCase(); } };
    return all.findIndex(other => identity(other) === identity(entry)) === index;
  });
  const extensions = options.pathExt.split(';').map(extension => extension.trim()).filter(Boolean);
  const records: ToolRecord[] = [];
  for (const name of names) {
    const hits = directories.map(directory => findCandidate(directory, name, extensions))
      .filter((candidate): candidate is Candidate => candidate !== null);
    const first = hits[0];
    const record: ToolRecord = {
      name, found: !!first, path: first ? first.path.replace(/\\/g, '/') : null, realPath: null,
      kind: null, sha256: null, bytes: null, version: null, shadowedBy: Math.max(0, hits.length - 1),
    };
    if (first && !first.stat.isSymbolicLink()) {
      try { record.realPath = fs.realpathSync.native(first.path).replace(/\\/g, '/'); } catch { /* Left null: the path cannot be granted to a sandbox. */ }
      const extension = path.extname(first.path).toLowerCase();
      if (extension === '.exe' || extension === '.com') {
        record.kind = 'executable';
        try { record.bytes = fs.statSync(first.path).size; } catch { /* The file may have disappeared. */ }
        const observed = await observeExecutable(record.path!, options.scratch, {
          signal: options.signal, runner: options.runner,
        });
        record.version = observed.version;
        record.sha256 = observed.sha256;
      } else if (extension === '.cmd' || extension === '.bat' || extension === '.ps1') {
        record.kind = 'script-shim';
      }
    }
    records.push(record);
  }
  return records;
}

/**
 * The installation directory a sandbox must be able to read for a tool to run: normally the executable's own directory.
 * Git for Windows starts helpers from sibling directories, so its root is the ancestor holding both cmd/ and mingw64/.
 */
export function toolRoot(name: string, realPath: string): string {
  const directory = path.dirname(realPath);
  if (name.toLowerCase() === 'git') {
    let candidate = directory;
    for (let depth = 0; depth < 3; depth++) {
      try {
        if (fs.statSync(path.join(candidate, 'cmd')).isDirectory() && fs.statSync(path.join(candidate, 'mingw64')).isDirectory()) return candidate.replace(/\\/g, '/');
      } catch { /* Not the installation root. */ }
      candidate = path.dirname(candidate);
    }
  }
  return directory.replace(/\\/g, '/');
}
