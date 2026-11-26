// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PROJECT } from '../src/config.ts';
import { SafeError, inside } from '../src/security.ts';
import { inventoryToolchain, toolRoot } from '../src/native/toolchain.ts';
import type { ProcessRequest, ProcessResult } from '../src/process.ts';

const slash = (file: string): string => file.replace(/\\/g, '/');
const assertPath = (actual: string | null, expected: string): void => {
  assert.equal(actual?.toLowerCase(), slash(expected).toLowerCase());
};
const result = (overrides: Partial<ProcessResult> = {}): ProcessResult => ({
  stdout: 'tool 1.2.3', stderr: '', exitCode: 0, durationMs: 1, ...overrides,
});

async function withTools(body: (root: string, directory: (name: string) => string) => Promise<void>): Promise<void> {
  const scratch = path.join(PROJECT, '.state/tests');
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'sol-toolchain-'));
  try {
    await body(root, name => {
      const directory = path.join(root, name);
      fs.mkdirSync(directory, { recursive: true });
      return directory;
    });
  } finally {
    assert(root !== scratch && inside(scratch, root));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('toolchain searches PATH entries before PATHEXT and preserves requested name order', () => withTools(async (root, directory) => {
  const first = directory('first'), later = directory('later');
  fs.writeFileSync(path.join(first, 'node.exe'), 'first node');
  fs.writeFileSync(path.join(later, 'node.com'), 'later node');
  fs.writeFileSync(path.join(later, 'git.exe'), 'git');
  const calls: ProcessRequest[] = [];
  const records = await inventoryToolchain(['git', 'node'], {
    pathValue: first + ';' + later, pathExt: '.COM;.EXE', scratch: root,
    runner: async request => { calls.push(request); return result(); },
  });
  assert.deepEqual(records.map(record => record.name), ['git', 'node']);
  assertPath(records[0].path, path.join(later, 'git.exe'));
  assertPath(records[1].path, path.join(first, 'node.exe'));
  assert.deepEqual(calls.map(call => call.executable), records.map(record => record.path));
}));

test('toolchain obeys PATHEXT order within a PATH entry', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  for (const extension of ['com', 'exe', 'cmd']) fs.writeFileSync(path.join(bin, 'tool.' + extension), extension);
  const calls: ProcessRequest[] = [];
  const run = (pathExt: string) => inventoryToolchain(['tool'], {
    pathValue: bin, pathExt, scratch: root,
    runner: async request => { calls.push(request); return result(); },
  });
  assertPath((await run('.COM;.EXE;.CMD'))[0].path, path.join(bin, 'tool.com'));
  assertPath((await run('.EXE;.COM;.CMD'))[0].path, path.join(bin, 'tool.exe'));
  assert.equal((await run('.CMD;.EXE;.COM'))[0].kind, 'script-shim');
  assert.equal(calls.length, 2);
}));

test('toolchain counts later PATH entries once even when each has several matching extensions', () => withTools(async (root, directory) => {
  const first = directory('first'), second = directory('second'), third = directory('third');
  for (const bin of [first, second]) {
    fs.writeFileSync(path.join(bin, 'tool.exe'), 'exe');
    fs.writeFileSync(path.join(bin, 'tool.com'), 'com');
  }
  fs.writeFileSync(path.join(third, 'tool.cmd'), 'shim');
  let calls = 0;
  const records = await inventoryToolchain(['tool'], {
    pathValue: [first, second, third].join(';'), pathExt: '.EXE;.COM;.CMD', scratch: root,
    runner: async () => { calls++; return result(); },
  });
  assert.equal(records[0].shadowedBy, 2);
  assert.equal(calls, 1);
}));

test('toolchain never executes or hashes cmd, bat or ps1 shims', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  for (const [name, extension] of [['npm', 'cmd'], ['build', 'bat'], ['setup', 'ps1']]) {
    fs.writeFileSync(path.join(bin, name + '.' + extension), 'synthetic shim');
  }
  let calls = 0;
  const records = await inventoryToolchain(['npm', 'build', 'setup'], {
    pathValue: bin, pathExt: '.CMD;.BAT;.PS1', scratch: root,
    runner: async () => { calls++; throw new Error('A shim must never run'); },
  });
  assert.equal(calls, 0);
  for (const record of records) {
    assert.equal(record.found, true);
    assert.equal(record.kind, 'script-shim');
    assert.equal(record.sha256, null);
    assert.equal(record.bytes, null);
    assert.equal(record.version, null);
  }
}));

test('toolchain reuses executable observation for hashes and the first version from noisy stdout or stderr', () => withTools(async (root, directory) => {
  const bin = directory('bin'), content = Buffer.from('synthetic executable\n');
  fs.writeFileSync(path.join(bin, 'one.exe'), content);
  fs.writeFileSync(path.join(bin, 'two.com'), content);
  const signal = new AbortController().signal;
  const calls: ProcessRequest[] = [];
  const records = await inventoryToolchain(['one', 'two'], {
    pathValue: bin, pathExt: '.EXE;.COM', scratch: root, signal,
    runner: async request => {
      calls.push(request);
      return request.executable.toLowerCase().endsWith('one.exe')
        ? result({ stdout: 'banner 12.34.56 extra 99.88.77', stderr: 'other 4.5.6' })
        : result({ stdout: 'banner without a version', stderr: 'release 7.8.9 trailing text' });
    },
  });
  assert.deepEqual(records.map(record => record.version), ['12.34.56', '7.8.9']);
  for (const record of records) {
    assert.equal(record.kind, 'executable');
    assert.equal(record.bytes, content.length);
    assert.equal(record.sha256, createHash('sha256').update(content).digest('hex'));
  }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args, ['--version']);
    assert.equal(call.cwd, root);
    assert.equal(call.timeoutMs, 10000);
    assert.equal(call.signal, signal);
    assert.equal(call.maxOutputBytes, 65536);
  }
}));

test('toolchain retains null observation results after runner errors and continues with the next tool', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  for (const name of ['failed', 'good']) fs.writeFileSync(path.join(bin, name + '.exe'), 'binary');
  const records = await inventoryToolchain(['failed', 'good'], {
    pathValue: bin, pathExt: '.EXE', scratch: root,
    runner: async request => {
      if (request.executable.toLowerCase().endsWith('failed.exe')) throw new SafeError('SPAWN_FAILED', 'Sentetik hata.');
      return result();
    },
  });
  assert.equal(records[0].found, true);
  assert.equal(records[0].bytes, 6);
  assert.equal(records[0].version, null);
  assert.equal(records[0].sha256, null);
  assert.equal(records[1].version, '1.2.3');
  assert.match(records[1].sha256!, /^[a-f0-9]{64}$/);
}));

test('toolchain reports null versions on nonzero exits or unparseable output', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  for (const name of ['nonzero', 'unparsed']) fs.writeFileSync(path.join(bin, name + '.exe'), name);
  const records = await inventoryToolchain(['nonzero', 'unparsed'], {
    pathValue: bin, pathExt: '.EXE', scratch: root,
    runner: async request => request.executable.toLowerCase().endsWith('nonzero.exe')
      ? result({ exitCode: 2, stdout: '1.2.3' }) : result({ stdout: 'unknown', stderr: 'no version' }),
  });
  for (const record of records) {
    assert.equal(record.version, null);
    assert.match(record.sha256!, /^[a-f0-9]{64}$/);
  }
}));

test('toolchain missing tools and an empty request require no runner calls', () => withTools(async (root, directory) => {
  const options = {
    pathValue: directory('empty'), pathExt: '.EXE;.CMD', scratch: root,
    runner: async () => { throw new Error('A missing tool must never run'); },
  };
  assert.deepEqual(await inventoryToolchain(['absent'], options), [{
    name: 'absent', found: false, path: null, realPath: null, kind: null, sha256: null, bytes: null, version: null, shadowedBy: 0,
  }]);
  assert.deepEqual(await inventoryToolchain([], options), []);
}));

test('toolchain rejects invalid names before any runner call', async () => {
  const options = { pathValue: '', pathExt: '.EXE', scratch: PROJECT };
  for (const name of ['', 'x'.repeat(41), 'two words', '../node', 'a/b', 'a\\b', 'x:stream', 'x;other', 'x&other', '\u00e9']) {
    await assert.rejects(inventoryToolchain([name], options), (error: unknown) =>
      error instanceof SafeError && error.code === 'TOOLCHAIN_INPUT_INVALID');
  }
});

test('toolchain rejects case-insensitive duplicate names and more than 32 names', async () => {
  const options = { pathValue: '', pathExt: '.EXE', scratch: PROJECT };
  for (const names of [['node', 'NODE'], ['git', 'git'], Array.from({ length: 33 }, (_, index) => 'tool' + index)]) {
    await assert.rejects(inventoryToolchain(names, options), (error: unknown) =>
      error instanceof SafeError && error.code === 'TOOLCHAIN_INPUT_INVALID');
  }
});

test('toolchain accepts 40-character names and exactly 32 distinct names', async () => {
  const names = ['x'.repeat(40), 'tool.name-1_2', ...Array.from({ length: 30 }, (_, index) => 'tool' + index)];
  const records = await inventoryToolchain(names, { pathValue: '', pathExt: '.EXE', scratch: PROJECT });
  assert.deepEqual(records.map(record => record.name), names);
  assert(records.every(record => !record.found));
});

test('toolchain ignores empty, relative, nonexistent and non-directory PATH entries', () => withTools(async (root, directory) => {
  const ignored = directory('relative'), valid = directory('valid');
  fs.writeFileSync(path.join(ignored, 'tool.exe'), 'ignored');
  fs.writeFileSync(path.join(valid, 'tool.exe'), 'valid');
  const ordinaryFile = path.join(root, 'ordinary.txt');
  fs.writeFileSync(ordinaryFile, 'not a directory');
  const records = await inventoryToolchain(['tool'], {
    pathValue: ['', '.', path.relative(PROJECT, ignored), 'C:relative', path.join(root, 'missing'), ordinaryFile, valid, ''].join(';'),
    pathExt: '.EXE', scratch: root, runner: async () => result(),
  });
  assertPath(records[0].path, path.join(valid, 'tool.exe'));
  assert.equal(records[0].shadowedBy, 0);
}));

test('toolchain uses explicit PATH and PATHEXT despite misleading environment values', () => withTools(async (root, directory) => {
  const explicit = directory('explicit'), misleading = directory('misleading');
  fs.writeFileSync(path.join(explicit, 'tool.cmd'), 'shim');
  fs.writeFileSync(path.join(misleading, 'tool.exe'), 'wrong executable');
  const previousPath = process.env.PATH, previousExt = process.env.PATHEXT;
  try {
    process.env.PATH = misleading;
    process.env.PATHEXT = '.EXE';
    const records = await inventoryToolchain(['tool'], {
      pathValue: explicit, pathExt: '.CMD', scratch: root,
      runner: async () => { throw new Error('The explicit shim must not run'); },
    });
    assertPath(records[0].path, path.join(explicit, 'tool.cmd'));
    assert.equal(records[0].kind, 'script-shim');
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = previousExt;
  }
}));

test('toolchain reports a symbolic-link candidate without following or executing it', () => withTools(async (root, directory) => {
  const first = directory('first'), later = directory('later'), target = directory('target');
  fs.symlinkSync(target, path.join(first, 'linked.exe'), 'junction');
  fs.writeFileSync(path.join(later, 'linked.exe'), 'shadowed binary');
  const records = await inventoryToolchain(['linked'], {
    pathValue: first + ';' + later, pathExt: '.EXE', scratch: root,
    runner: async () => { throw new Error('A linked candidate must not run'); },
  });
  assertPath(records[0].path, path.join(first, 'linked.exe'));
  assert.deepEqual(records.map(({ path: _path, ...record }) => record), [{
    name: 'linked', found: true, realPath: null,
    kind: null, sha256: null, bytes: null, version: null, shadowedBy: 1,
  }]);
}));

test('toolchain handles quoted PATH directories and explicit executable extensions', () => withTools(async (root, directory) => {
  const bin = directory('with spaces');
  fs.writeFileSync(path.join(bin, 'tool.exe'), 'executable');
  const records = await inventoryToolchain(['tool.exe'], {
    pathValue: '"' + bin + '"', pathExt: '.COM;.EXE', scratch: root, runner: async () => result(),
  });
  assert.equal(records[0].path, slash(path.join(bin, 'tool.exe')));
  assert.equal(records[0].kind, 'executable');
}));

test('toolchain ignores directories masquerading as executables and leaves unknown extensions unexecuted', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  fs.mkdirSync(path.join(bin, 'tool.exe'));
  fs.writeFileSync(path.join(bin, 'tool.cmd'), 'shim');
  fs.writeFileSync(path.join(bin, 'other.custom'), 'unknown type');
  const records = await inventoryToolchain(['tool', 'other'], {
    pathValue: bin, pathExt: '.EXE;.CMD;.CUSTOM', scratch: root,
    runner: async () => { throw new Error('No executable candidate exists'); },
  });
  assert.equal(records[0].kind, 'script-shim');
  assert.equal(records[1].found, true);
  assert.equal(records[1].kind, null);
  assert.equal(records[1].sha256, null);
  assert.equal(records[1].bytes, null);
  assert.equal(records[1].version, null);
}));

test('toolchain counts a repeated PATH directory once, whatever its spelling or junction alias', () => withTools(async (root, directory) => {
  const first = directory('first'), later = directory('later'), alias = path.join(root, 'alias');
  fs.writeFileSync(path.join(first, 'tool.exe'), 'first');
  fs.writeFileSync(path.join(later, 'tool.exe'), 'later');
  fs.symlinkSync(first, alias, 'junction');
  try {
    const records = await inventoryToolchain(['tool'], {
      pathValue: [first, first, first.toUpperCase(), first + path.sep, alias, later, later].join(';'), pathExt: '.EXE', scratch: root,
      runner: async () => result(),
    });
    assert.equal(records[0].shadowedBy, 1);
    assertPath(records[0].path, path.join(first, 'tool.exe'));
  } finally { fs.unlinkSync(alias); }
}));

test('toolchain reports the real path behind a junction PATH entry with on-disk casing', () => withTools(async (root, directory) => {
  const real = directory('RealBin'), alias = path.join(root, 'alias');
  fs.writeFileSync(path.join(real, 'Tool.exe'), 'binary');
  fs.symlinkSync(real, alias, 'junction');
  try {
    const records = await inventoryToolchain(['tool'], { pathValue: alias, pathExt: '.EXE', scratch: root, runner: async () => result() });
    assertPath(records[0].path, path.join(alias, 'tool.exe'));
    assert.equal(records[0].realPath, slash(fs.realpathSync.native(path.join(real, 'Tool.exe'))));
    assert(records[0].realPath!.endsWith('/RealBin/Tool.exe'));
    assert.equal(records[0].kind, 'executable');
  } finally { fs.unlinkSync(alias); }
}));

test('toolchain records a real path for shims but not for links or missing tools', () => withTools(async (root, directory) => {
  const bin = directory('bin');
  fs.writeFileSync(path.join(bin, 'npm.cmd'), 'shim');
  const records = await inventoryToolchain(['npm', 'absent'], { pathValue: bin, pathExt: '.CMD', scratch: root, runner: async () => { throw new Error('never'); } });
  assert.equal(records[0].realPath, slash(fs.realpathSync.native(path.join(bin, 'npm.cmd'))));
  assert.equal(records[1].realPath, null);
}));

test('tool roots are the executable directory, except Git for Windows whose root holds cmd and mingw64', () => withTools(async (root, directory) => {
  const git = directory('Git');
  for (const sub of ['cmd', 'mingw64/bin']) fs.mkdirSync(path.join(git, sub), { recursive: true });
  assert.equal(toolRoot('git', path.join(git, 'cmd', 'git.exe')), slash(git));
  assert.equal(toolRoot('git', path.join(git, 'mingw64', 'bin', 'git.exe')), slash(git));
  assert.equal(toolRoot('node', path.join(git, 'cmd', 'node.exe')), slash(path.join(git, 'cmd')));
  const plain = directory('plain');
  assert.equal(toolRoot('git', path.join(plain, 'git.exe')), slash(plain));
}));
