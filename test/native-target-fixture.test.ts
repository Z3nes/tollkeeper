// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROJECT } from '../src/config.ts';
import { inside, safeRelative } from '../src/security.ts';

const fixture = path.join(PROJECT, 'test/fixtures/native-target');
const scratch = path.join(PROJECT, '.state/tests');
const solution: { path: string; content: string } = JSON.parse(
  fs.readFileSync(path.join(PROJECT, 'test/fixtures/native-target.solution.json'), 'utf8'),
);

function withFixture(body: (copy: string) => void): void {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'sol-native-target-'));
  try {
    const copy = path.join(root, 'repository');
    fs.cpSync(fixture, copy, { recursive: true });
    body(copy);
  } finally {
    assert(root !== scratch && inside(scratch, root));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runTests(copy: string) {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
    // Do not inherit the parent test runner's NODE_TEST_CONTEXT or Node options.
    cwd: copy, env: {}, shell: false, windowsHide: true, encoding: 'utf8',
    timeout: 10000, maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const output = result.stdout + '\n' + result.stderr;
  const count = (label: string): number => {
    const match = output.match(new RegExp('^# ' + label + ' (\\d+)\\r?$', 'm'));
    assert(match, 'Node test reporter summary must include ' + label);
    return Number(match[1]);
  };
  return {
    exitCode: result.status, tests: count('tests'), passed: count('pass'), failed: count('fail'),
    skipped: count('skipped'), cancelled: count('cancelled'), todo: count('todo'),
  };
}

test('native target copy has exactly one failing test and four passing tests', () => withFixture(copy => {
  assert.deepEqual(runTests(copy), {
    exitCode: 1, tests: 5, passed: 4, failed: 1, skipped: 0, cancelled: 0, todo: 0,
  });
}));

test('native target copy passes after replacing only the recorded source file', () => withFixture(copy => {
  safeRelative(solution.path);
  assert.match(solution.path, /^src\/.+\.mjs$/);
  fs.writeFileSync(path.join(copy, solution.path), solution.content);
  assert.deepEqual(runTests(copy), {
    exitCode: 0, tests: 5, passed: 5, failed: 0, skipped: 0, cancelled: 0, todo: 0,
  });
}));

test('native target contains only package metadata, documentation and plain modules, with the answer outside', () => withFixture(copy => {
  const files: string[] = [];
  const walk = (relative: string): void => {
    const folder = path.join(copy, relative);
    assert.equal(fs.lstatSync(folder).isSymbolicLink(), false);
    for (const name of fs.readdirSync(folder).sort()) {
      const entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(path.join(copy, entry));
      assert.equal(stat.isSymbolicLink(), false, entry);
      if (stat.isDirectory()) {
        assert.match(entry, /^(?:src|test)(?:\/.*)?$/);
        walk(entry);
      } else {
        assert(stat.isFile(), entry);
        assert.match(entry, /^(?:package(?:-lock)?\.json|README\.md|(?:src|test)\/.+\.mjs)$/);
        files.push(entry);
      }
    }
  };
  walk('');
  const sourceFiles = files.filter(file => file.startsWith('src/'));
  assert(sourceFiles.length >= 3 && sourceFiles.length <= 5);
  assert(files.some(file => file.startsWith('test/')));
  const pkg = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  const lock = JSON.parse(fs.readFileSync(path.join(copy, 'package-lock.json'), 'utf8'));
  assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.deepEqual(lock.packages[''], {name:pkg.name,version:pkg.version});
  safeRelative(solution.path);
  assert(sourceFiles.includes(solution.path));
  assert.notEqual(fs.readFileSync(path.join(copy, solution.path), 'utf8'), solution.content);
  assert(!inside(fixture, path.join(PROJECT, 'test/fixtures/native-target.solution.json')));
}));
