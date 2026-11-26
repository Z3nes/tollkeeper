// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(REPO_ROOT, 'docs', 'images');
const VIEWPORT = { width: 1440, height: 900, scale: 2 };

function findEdgeExecutable() {
  const candidates = [
    process.env.MSEDGE_PATH,
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Microsoft Edge (msedge.exe) not found. Set MSEDGE_PATH to its full path.');
}

function startDashboard() {
  return new Promise((resolve, reject) => {
    const captureDelay = process.env.TOLLKEEPER_CAPTURE_STEP_DELAY_MS ?? '1500';
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', 'scripts/dashboard.ts', '--no-open', '--lang', 'en'],
      {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TOLLKEEPER_CAPTURE_STEP_DELAY_MS: captureDelay },
      },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for dashboard URL.\nstderr: ${stderr}`));
      }
    }, 20_000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/URL\s*:\s*(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        const url = m[1].trim();
        const parsed = new URL(url);
        resolve({
          child,
          url,
          port: Number(parsed.port),
          token: parsed.searchParams.get('token') || '',
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Dashboard exited early (code ${code}).\nstderr: ${stderr}`));
      }
    });
  });
}

function startEdge(edgeExe, userDataDir) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      `--force-device-scale-factor=${VIEWPORT.scale}`,
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      'about:blank',
    ];
    const child = spawn(edgeExe, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for Edge DevTools endpoint.\nstderr: ${stderr}`));
      }
    }, 20_000);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, port: Number(m[2]), browserWsUrl: m[1].trim() });
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Edge exited early (code ${code}).\nstderr: ${stderr}`));
      }
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        }
      });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function saveOptimizedPng(base64Data, filePath) {
  const raw = Buffer.from(base64Data, 'base64');
  // Try lossless maximum compression first; if over 380 KB, use high-quality palette PNG.
  let out = await sharp(raw).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
  if (out.length > 380 * 1024) {
    out = await sharp(raw).png({ compressionLevel: 9, palette: true, quality: 92, effort: 10 }).toBuffer();
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, out);
  return out.length;
}

async function main() {
  const edgeExe = findEdgeExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-edge-shots-'));
  let dash = null;
  let edge = null;
  let cdp = null;

  try {
    dash = await startDashboard();
    edge = await startEdge(edgeExe, userDataDir);

    const targets = await (await fetch(`http://127.0.0.1:${edge.port}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not find Edge page WebSocket target.');
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: VIEWPORT.scale,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: dash.url });

    // Wait for redirect to clean `/` (no token in URL), i18n catalog applied, and demo chip rendered.
    await waitFor(
      () => cdp.eval(`(() => {
        if (location.search.includes('token=')) return false;
        if (document.documentElement.lang !== 'en') return false;
        const chip = document.querySelector('#nt-recent-chips .chip-demo');
        const label = document.querySelector('#nt-recent-chips .chip-label');
        const sse = document.querySelector('#sse-dot.ok');
        return Boolean(chip && label && label.textContent.trim() === 'Demo project' && sse);
      })()`),
      { timeoutMs: 20_000, label: 'dashboard ready in English' },
    );

    // Ensure no non-demo personal project chips or absolute repo paths appear in the screenshot.
    await cdp.eval(`(() => {
      document.querySelectorAll('#nt-recent-chips > .chip').forEach((el) => {
        if (!el.classList.contains('chip-demo')) el.remove();
      });
      const demo = document.querySelector('#nt-recent-chips .chip-demo');
      if (demo && /native-target$/i.test(demo.textContent || '')) {
        demo.textContent = 'test\\\\fixtures\\\\native-target';
      }
    })()`);
    await sleep(250);

    // 1. new-task.png
    const shot1 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const size1 = await saveOptimizedPng(shot1.data, path.join(OUT_DIR, 'new-task.png'));
    console.log(`Saved docs/images/new-task.png (${(size1 / 1024).toFixed(1)} KB)`);

    // 4. providers.png (cropped to the CEO / Worker / Reviewer provider block with 3 distinct providers selected)
    const providerSelection = await cdp.eval(`(() => {
      const picks = [
        { role: 'ceo', candidates: ['codex'] },
        { role: 'worker', candidates: ['claude'] },
        { role: 'reviewer', candidates: ['antigravity-gemini', 'antigravity-claude'] },
      ];
      const report = {};
      for (const { role, candidates } of picks) {
        const sel = document.getElementById('nt-' + role);
        const options = [...sel.options].filter((o) => !o.disabled).map((o) => o.value);
        const chosen = candidates.find((c) => options.includes(c)) || null;
        if (chosen) {
          sel.value = chosen;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const modSel = document.getElementById('nt-' + role + '-model');
        const effSel = document.getElementById('nt-' + role + '-effort');
        report[role] = {
          chosen,
          model: modSel?.value || null,
          modelOptions: modSel ? [...modSel.options].filter((o) => !o.disabled).map((o) => o.value) : [],
          effort: effSel?.value || null,
          available: options,
        };
      }
      return report;
    })()`);
    const missingProviders = Object.entries(providerSelection)
      .filter(([, info]) => !info.chosen)
      .map(([role]) => role);
    if (missingProviders.length > 0) {
      console.warn(`Warning: could not select requested provider option for: ${missingProviders.join(', ')}`);
    } else {
      console.log(
        'Selected providers for providers.png:',
        Object.entries(providerSelection).map(([r, i]) => `${r}=${i.chosen}(model=${i.model},effort=${i.effort})`).join(', '),
      );
    }
    await sleep(150);

    const provRect = await cdp.eval(`(() => {
      const el = document.getElementById('nt-role-providers');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    const pad = 12;
    const shot4 = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: Math.max(0, provRect.x - pad),
        y: Math.max(0, provRect.y - pad),
        width: provRect.width + pad * 2,
        height: provRect.height + pad * 2,
        scale: 1,
      },
    });
    const size4 = await saveOptimizedPng(shot4.data, path.join(OUT_DIR, 'providers.png'));
    console.log(`Saved docs/images/providers.png (${(size4 / 1024).toFixed(1)} KB)`);

    // Reset role selectors back to auto before running the scripted dry run.
    await cdp.eval(`(() => {
      for (const role of ['ceo', 'worker', 'reviewer']) {
        const sel = document.getElementById('nt-' + role);
        sel.value = 'auto';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);

    // 2 & 3. Start the scripted dry run via the dashboard's own UI against test\fixtures\native-target
    try {
      await cdp.eval(`(() => {
        document.querySelector('#nt-recent-chips .chip-demo').click();
        const goal = document.getElementById('nt-goal');
        goal.value = 'Fix the bug that makes the duration tests fail.';
        goal.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);

      await waitFor(
        () => cdp.eval(`Boolean(document.querySelector('#nt-project-msg.ok'))`),
        { timeoutMs: 10_000, label: 'demo project validation' },
      );

      await cdp.eval(`document.getElementById('btn-run-scripted').click()`);

      // Wait briefly to confirm the Live Run panel opened and a run actually started.
      const started = await waitFor(
        () => cdp.eval(`(() => {
          const active = document.getElementById('panel-live-run')?.classList.contains('active');
          const toastErr = document.querySelector('#toast.show.err')?.textContent?.trim() || '';
          if (toastErr) return { ok: false, error: toastErr };
          if (active) return { ok: true };
          return null;
        })()`),
        { timeoutMs: 10_000, label: 'scripted dry run start' },
      );

      if (!started.ok) {
        console.warn(`Skipped dashboard-running.png and dashboard-complete.png: scripted dry run failed to start (${started.error}).`);
      } else {
        // 2. dashboard-running.png: wait until Live Run is active and phases show role progress
        let capturedRunning = false;
        let capturedComplete = false;
        let runFailed = false;
        const runDeadline = Date.now() + 90_000;
        while (Date.now() < runDeadline) {
          const state = await cdp.eval(`(() => {
            const active = document.getElementById('panel-live-run')?.classList.contains('active');
            const badge = document.getElementById('live-status-badge')?.textContent?.trim() || '';
            const role = document.getElementById('live-role')?.textContent?.trim() || '';
            const phases = [...document.querySelectorAll('#live-phases .log-line')].map((n) => n.textContent || '');
            const hasCeo = phases.some((l) => /CEO/i.test(l));
            const hasWorker = phases.some((l) => /Worker/i.test(l));
            const hasReviewer = phases.some((l) => /Reviewer/i.test(l));
            const summaryVisible = document.getElementById('live-summary-card')?.style.display !== 'none';
            return { active, badge, role, phaseCount: phases.length, hasCeo, hasWorker, hasReviewer, summaryVisible };
          })()`);

          // Prefer capturing when CEO + Worker (and ideally Reviewer) are visible while still running
          if (state.active && state.badge === 'running' && !capturedRunning && state.hasCeo && (state.hasWorker || state.hasReviewer)) {
            await cdp.eval(`(() => {
              const el = document.getElementById('live-project');
              if (el && /native-target$/i.test(el.textContent || '')) {
                el.textContent = 'test\\\\fixtures\\\\native-target';
              }
            })()`);
            const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
            const size2 = await saveOptimizedPng(shot2.data, path.join(OUT_DIR, 'dashboard-running.png'));
            console.log(`Saved docs/images/dashboard-running.png (${(size2 / 1024).toFixed(1)} KB) [role=${state.role}, phases=${state.phaseCount}]`);
            capturedRunning = true;
          }

          if (state.active && state.badge && state.badge !== 'running' && state.summaryVisible) {
            if (state.badge !== 'completed') {
              runFailed = true;
              console.warn(`Skipped dashboard-complete.png: scripted dry run ended with status="${state.badge}" (not completed). Run this script from a normal Windows PowerShell terminal.`);
              break;
            }
            const blocks = await cdp.eval(`(() => {
              const el = document.getElementById('live-project');
              if (el && /native-target$/i.test(el.textContent || '')) {
                el.textContent = 'test\\\\fixtures\\\\native-target';
              }
              const sum = document.getElementById('live-summary');
              if (sum && sum.textContent) {
                sum.textContent = sum.textContent.replace(/[A-Za-z]:\\\\[^\\s]*?(test\\\\fixtures\\\\native-target)/gi, '$1');
              }
              const phases = [...document.querySelectorAll('#live-phases .log-line')].map((n) => n.textContent || '');
              return { phases, summary: sum?.textContent || '' };
            })()`);
            await sleep(250);
            const shot3 = await cdp.send('Page.captureScreenshot', { format: 'png' });
            const size3 = await saveOptimizedPng(shot3.data, path.join(OUT_DIR, 'dashboard-complete.png'));
            console.log(`Saved docs/images/dashboard-complete.png (${(size3 / 1024).toFixed(1)} KB) [status=${state.badge}, phases=${state.phaseCount}]`);
            console.log('\n--- Progress phases ---\n' + blocks.phases.join('\n'));
            console.log('\n--- Summary ---\n' + blocks.summary + '\n');
            capturedComplete = true;
            break;
          }

          await sleep(200);
        }

        if (!runFailed && !capturedRunning && capturedComplete) {
          console.warn('Warning: run finished before a mid-run running state with CEO+Worker was observed.');
        } else if (!runFailed && !capturedRunning && !capturedComplete) {
          console.warn('Skipped dashboard-running.png and dashboard-complete.png: scripted dry run did not complete within timeout.');
        }
      }
    } catch (runErr) {
      console.warn(`Skipped dashboard-running.png and dashboard-complete.png: ${runErr instanceof Error ? runErr.message : String(runErr)} (new-task.png and providers.png were still saved).`);
    }
  } finally {
    cdp?.close();
    try { edge?.child?.kill(); } catch { /* ignore */ }
    if (dash) {
      try {
        await fetch(`http://127.0.0.1:${dash.port}/api/shutdown`, {
          method: 'POST',
          headers: {
            'X-Dashboard-Token': dash.token,
            Origin: `http://127.0.0.1:${dash.port}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ confirm: true }),
        });
      } catch { /* ignore */ }
      try { dash.child.kill(); } catch { /* ignore */ }
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await main();
