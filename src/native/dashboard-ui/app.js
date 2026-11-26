// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

const $ = (id) => document.getElementById(id);

let I18N_STATE = { locale: 'en', setting: 'auto', catalog: {}, productName: 'Tollkeeper' };

function tr(key, paramsOrFallback) {
  let raw = I18N_STATE.catalog[key];
  if (!raw) {
    raw = typeof paramsOrFallback === 'string' ? paramsOrFallback : key;
  }
  raw = raw.replace(/\{product\}/g, I18N_STATE.productName || 'Tollkeeper');
  if (paramsOrFallback && typeof paramsOrFallback === 'object') {
    raw = raw.replace(/\{([A-Za-z0-9_]+)\}/g, (full, name) => {
      const val = paramsOrFallback[name];
      return val === undefined || val === null ? full : String(val);
    });
  }
  return raw;
}

function applyI18nCatalog() {
  document.documentElement.lang = I18N_STATE.locale || 'en';
  document.title = tr('dashboard.title', `${I18N_STATE.productName} — Local Dashboard`);
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key && I18N_STATE.catalog[key]) {
      el.textContent = tr(key, el.textContent || '');
    }
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key && I18N_STATE.catalog[key]) {
      el.setAttribute('placeholder', tr(key, el.getAttribute('placeholder') || ''));
    }
  });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key && I18N_STATE.catalog[key]) {
      el.setAttribute('title', tr(key, el.getAttribute('title') || ''));
    }
  });
  const sel = $('setting-language');
  if (sel && I18N_STATE.setting) {
    sel.value = I18N_STATE.setting;
  }
  if (typeof syncDemoGoalLock === 'function') {
    syncDemoGoalLock();
  }
}

async function loadI18nCatalog() {
  try {
    const res = await fetch('/api/i18n', { credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.ok) {
      I18N_STATE = {
        locale: data.locale || 'en',
        setting: data.setting || 'auto',
        catalog: data.catalog || {},
        productName: data.productName || 'Tollkeeper',
      };
      applyI18nCatalog();
    }
  } catch { /* ignore */ }
}

document.addEventListener('DOMContentLoaded', () => {
  void loadI18nCatalog();
  const langSelect = $('setting-language');
  if (langSelect) {
    langSelect.addEventListener('change', async () => {
      try {
        const res = await api('POST', '/api/settings/language', { language: langSelect.value });
        if (res && res.ok) {
          I18N_STATE.locale = res.locale || 'en';
          I18N_STATE.setting = res.setting || langSelect.value;
          I18N_STATE.catalog = res.catalog || {};
          applyI18nCatalog();
          showToast(tr('dashboard.settings.languageSaved', 'Language updated.'), 'ok');
        }
      } catch (err) {
        showToast(err && err.message ? err.message : 'Failed to update language.', 'err');
      }
    });
  }
});

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || ms < 0) return '-';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return tr('ui.durSec', { s: sec });
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return tr('ui.durMinSec', { m: min, s: rem });
  const hr = Math.floor(min / 60);
  return tr('ui.durHrMin', { h: hr, m: min % 60 });
}

function fmtClock(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function fmtPct(value) {
  if (value === null || value === undefined) return '?';
  const n = Number(value);
  if (!Number.isFinite(n)) return '?';
  return String(Math.round(n * 10) / 10);
}

function normalizeHHMM(value) {
  const trimmed = String(value ?? '').trim();
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(trimmed);
  if (!m) return trimmed;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function outcomeBadgeClass(outcome) {
  if (outcome === 'completed' || outcome === 'uygun' || outcome === 'approve') return 'badge-ok';
  if (outcome === 'running') return 'badge-info';
  if (outcome === 'completed_without_ceo_review' || outcome === 'completed_by_finisher' || outcome === 'waiting_quota' || outcome === 'escalated' || outcome === 'rezervde' || outcome === 'queued') return 'badge-warn';
  if (outcome === 'failed' || outcome === 'cancelled' || outcome === 'interrupted' || outcome === tr("cliUpdate.53")) return 'badge-err';
  return 'badge-muted';
}

function modeLabel(mode) {
  if (mode === 'live') return tr("ui.1");
  if (mode === 'baseline-only') return tr("ui.2");
  if (mode === 'scripted') return tr("ui.modeScripted", "dry run");
  if (mode === 'overnight') return tr("ui.modeOvernight", "overnight");
  return mode || '-';
}

function providerDisplayName(id) {
  if (!id || id === '-') return '-';
  if (id === 'codex') return tr('provider.codex', 'Codex');
  if (id === 'claude') return tr('provider.claude', 'Claude Code');
  if (id === 'antigravity-gemini') return tr('provider.antigravityGemini', 'Antigravity (Gemini)');
  if (id === 'antigravity-claude') return tr('provider.antigravityClaude', 'Antigravity (Claude)');
  if (id === 'generic-cli') return tr('provider.genericCli', 'Custom CLI');
  if (id === 'scripted') return tr('dryRun.provider', 'scripted');
  return id;
}

let toastTimer = null;
function showToast(message, kind = 'ok') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 4200);
}

async function api(method, url, body) {
  const opts = {
    method,
    credentials: 'same-origin',
    headers: {},
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.message || tr("ui.3", { p0: res.status }));
    err.code = data.code || `HTTP_${res.status}`;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------- Modal confirmation ----------
let modalResolve = null;
function openModal({ title, bodyHtml, confirmLabel = tr('ui.confirmDefault', 'Confirm'), confirmClass = 'btn-primary', disableConfirm = false }) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const okBtn = $('modal-confirm');
  okBtn.textContent = confirmLabel;
  okBtn.className = `btn ${confirmClass}`;
  okBtn.disabled = !!disableConfirm;
  $('modal-backdrop').classList.add('open');
  return new Promise((resolve) => { modalResolve = resolve; });
}

function closeModal(result) {
  $('modal-backdrop').classList.remove('open');
  if (modalResolve) {
    const fn = modalResolve;
    modalResolve = null;
    fn(result);
  }
}

$('modal-cancel').addEventListener('click', () => closeModal(false));
$('modal-confirm').addEventListener('click', () => closeModal(true));
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) closeModal(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('modal-backdrop').classList.contains('open')) closeModal(false);
});

// ---------- Navigation ----------
let activePanel = 'new-task';
const panelLoaders = {
  'queue': () => loadQueue(),
  'schedule': () => loadSchedule(),
  'quota': () => loadQuota(),
  'runs': () => loadRuns(),
  'overnight-reports': () => loadOvernightReports(),
  'updates': () => loadUpdatesPanel(),
};

function switchPanel(name) {
  activePanel = name;
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.panel === name);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${name}`);
  });
  if (panelLoaders[name]) panelLoaders[name]();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchPanel(btn.dataset.panel));
});

// ---------- 1. New task ----------
let projectValid = false;
let projectValidateTimer = null;
let enabledModelsByProvider = {};
let editingQueueItem = null;

function makeAutoOptionHtml() {
  const label = esc(tr('html.common.auto', 'auto'));
  const tip = esc(tr('html.common.autoTooltip', 'Tollkeeper picks the best available option'));
  return `<option value="auto" data-i18n="html.common.auto" data-i18n-title="html.common.autoTooltip" title="${tip}">${label}</option>`;
}

function populateEffortSelect(role) {
  const prov = $(`nt-${role}`).value;
  const modelId = $(`nt-${role}-model`).value;
  const effEl = $(`nt-${role}-effort`);
  const prev = effEl.value;
  effEl.innerHTML = makeAutoOptionHtml();
  if (prov === 'auto') {
    effEl.disabled = true;
    effEl.value = 'auto';
    return;
  }
  const models = (enabledModelsByProvider[prov] || []).filter((m) => !m.hiddenFromRolePickers);
  let efforts = [];
  let variants = null;
  if (modelId && modelId !== 'auto') {
    const found = models.find((m) => m.model === modelId);
    efforts = found ? (found.efforts || []) : [];
    variants = found ? (found.variants || null) : null;
  } else {
    const set = new Set();
    for (const m of models) {
      if (m.status === 'disabled' || m.status === 'gone') continue;
      for (const e of (m.efforts || [])) set.add(e);
    }
    efforts = [...set];
  }
  const selectableEfforts = [];
  for (const e of efforts) {
    const opt = document.createElement('option');
    const v = variants ? variants[e] : null;
    const isDisabled = v ? (v.status === 'disabled' || v.status === 'gone') : false;
    opt.value = e;
    opt.disabled = isDisabled;
    opt.textContent = v && v.statusLabel ? `${e} (${v.statusLabel})` : e;
    effEl.appendChild(opt);
    if (!isDisabled) selectableEfforts.push(e);
  }
  effEl.disabled = efforts.length === 0;
  effEl.value = selectableEfforts.includes(prev) ? prev : 'auto';
}

const explicitlyRetriedModels = new Map();

function populateModelSelect(role) {
  const prov = $(`nt-${role}`).value;
  const modEl = $(`nt-${role}-model`);
  const prev = modEl.value;
  modEl.innerHTML = makeAutoOptionHtml();
  if (prov === 'auto') {
    modEl.disabled = true;
    modEl.value = 'auto';
    populateEffortSelect(role);
    return;
  }
  const models = (enabledModelsByProvider[prov] || []).filter((m) => !m.hiddenFromRolePickers);
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.model;
    opt.disabled = m.status === 'disabled' || m.status === 'gone' || m.selectable === false;
    const label = m.displayName && m.displayName !== m.model ? `${m.displayName} — ${m.model}` : m.model;
    opt.textContent = label + (m.statusLabel ? ` (${m.statusLabel})` : '') + (m.resolvedModel && m.resolvedModel !== m.model ? ` → ${m.resolvedModel}` : '');
    modEl.appendChild(opt);
  }
  modEl.disabled = models.length === 0;
  const remembered = prev === 'auto' ? localStorage.getItem(`task-model-${role}-${prov}`) : prev;
  const selected = models.find((m) => m.model === remembered && (editingQueueItem || (m.status !== 'disabled' && m.status !== 'gone')));
  if (selected?.status === 'unavailable' && !editingQueueItem && explicitlyRetriedModels.get(`${role}/${prov}`) !== selected.model) {
    localStorage.removeItem(`task-model-${role}-${prov}`);
    modEl.value = 'auto';
  } else {
    modEl.value = selected?.model || 'auto';
  }

  populateEffortSelect(role);
}

function refreshAllRoleModelSelectors(map) {
  if (map && typeof map === 'object') {
    enabledModelsByProvider = map;
  }
  for (const role of ['ceo', 'worker', 'reviewer']) {
    populateModelSelect(role);
  }
}

for (const role of ['ceo', 'worker', 'reviewer']) {
  $(`nt-${role}`).addEventListener('change', () => populateModelSelect(role));
  $(`nt-${role}-model`).addEventListener('change', () => {
    const key = `task-model-${role}-${$(`nt-${role}`).value}`;
    const model = $(`nt-${role}-model`).value;
    const provider = $(`nt-${role}`).value;
    const retryKey = `${role}/${provider}`;
    if ((enabledModelsByProvider[provider] || []).find((entry) => entry.model === model)?.status === 'unavailable') {
      explicitlyRetriedModels.set(retryKey, model);
    } else {
      explicitlyRetriedModels.delete(retryKey);
    }
    if (model === 'auto') localStorage.removeItem(key);
    else localStorage.setItem(key, model);
    populateEffortSelect(role);
  });
}

function isDemoProjectPath(raw) {
  const norm = String(raw || '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  return norm === 'test/fixtures/native-target' || norm.endsWith('/test/fixtures/native-target');
}

function syncDemoGoalLock() {
  const projEl = $('nt-project');
  const goalEl = $('nt-goal');
  const hintEl = $('nt-goal-hint');
  if (!projEl || !goalEl) return;
  if (isDemoProjectPath(projEl.value)) {
    goalEl.value = tr('html.newTask.demoGoal', 'Fix the bug that makes the duration tests fail.');
    goalEl.readOnly = true;
    if (hintEl) hintEl.hidden = false;
  } else {
    goalEl.readOnly = false;
    if (hintEl) hintEl.hidden = true;
  }
}

function renderRecentChips(projects, fixtureHint) {
  const wrap = $('nt-recent-chips');
  const list = [...(projects || [])];
  if (fixtureHint && !list.some((p) => p.endsWith('native-target'))) {
    list.push(fixtureHint);
  }
  wrap.innerHTML = '';
  for (const p of list) {
    const isDemo = (fixtureHint && p === fixtureHint) || p.endsWith('native-target');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isDemo ? 'chip chip-demo' : 'chip';
    btn.textContent = p;
    if (isDemo) {
      btn.setAttribute('data-i18n-title', 'html.newTask.demoProjectTitle');
      btn.title = tr('html.newTask.demoProjectTitle', 'Click to use the demo project');
    } else {
      btn.setAttribute('data-i18n-title', 'ui.4');
      btn.title = tr('ui.4', 'Select project');
    }
    btn.addEventListener('click', () => {
      $('nt-project').value = p;
      syncDemoGoalLock();
      validateProjectInput();
    });
    if (isDemo) {
      const group = document.createElement('span');
      group.className = 'chip-group';
      const label = document.createElement('span');
      label.className = 'chip-label';
      label.setAttribute('data-i18n', 'html.newTask.demoProjectLabel');
      label.textContent = tr('html.newTask.demoProjectLabel', 'Demo project');
      group.appendChild(label);
      group.appendChild(btn);
      wrap.appendChild(group);
    } else {
      wrap.appendChild(btn);
    }
  }
}

async function validateProjectInput() {
  const raw = $('nt-project').value.trim();
  const msg = $('nt-project-msg');
  if (!raw) {
    projectValid = false;
    msg.textContent = '';
    msg.className = 'validation-msg';
    return false;
  }
  try {
    const res = await fetch(`/api/validate-project?path=${encodeURIComponent(raw)}`, { credentials: 'same-origin' });
    const data = await res.json();
    if (data.ok) {
      projectValid = true;
      msg.textContent = tr("ui.5", { p0: data.path });
      msg.className = 'validation-msg ok';
      return true;
    }
    projectValid = false;
    msg.textContent = data.error || tr("ui.6");
    msg.className = 'validation-msg err';
    return false;
  } catch (err) {
    projectValid = false;
    msg.textContent = err.message;
    msg.className = 'validation-msg err';
    return false;
  }
}

$('nt-project').addEventListener('input', () => {
  syncDemoGoalLock();
  clearTimeout(projectValidateTimer);
  projectValidateTimer = setTimeout(validateProjectInput, 260);
});
$('nt-project').addEventListener('blur', () => {
  syncDemoGoalLock();
  validateProjectInput();
});

function collectTaskForm() {
  const roleModels = {};
  for (const role of ['ceo', 'worker', 'reviewer']) {
    const m = $(`nt-${role}-model`).value;
    const e = $(`nt-${role}-effort`).value;
    if ((m && m !== 'auto') || (e && e !== 'auto')) {
      roleModels[role] = {
        ...(m && m !== 'auto' ? { model: m } : {}),
        ...(e && e !== 'auto' ? { effort: e } : {}),
      };
    }
  }
  return {
    project: $('nt-project').value.trim(),
    priority: Number($('nt-priority').value),
    goal: $('nt-goal').value.trim(),
    ceo: $('nt-ceo').value,
    worker: $('nt-worker').value,
    reviewer: $('nt-reviewer').value,
    ...(Object.keys(roleModels).length ? { roleModels } : {}),
    verify: $('nt-verify').value.trim() || undefined,
    protect: $('nt-protect').value.trim() || undefined,
    fixBaseline: $('nt-fix-baseline').checked,
  };
}

function formatRoleSummary(form) {
  const fmt = (r) => {
    const p = form[r] || 'auto';
    const rm = form.roleModels?.[r];
    if (!rm) return `${r.toUpperCase()}=${p}`;
    return `${r.toUpperCase()}=${p}/${rm.model || 'auto'}/${rm.effort || 'auto'}`;
  };
  return [fmt('ceo'), fmt('worker'), fmt('reviewer')].join(' · ');
}

async function submitRun(mode) {
  const form = collectTaskForm();
  const ue5HostBuild = $('nt-ue5-host-build').checked;
  const ok = await validateProjectInput();
  if (!ok) {
    showToast(tr("ui.7"), 'err');
    return;
  }
  if (mode !== 'baseline-only' && !form.goal) {
    showToast(tr("ui.8"), 'err');
    return;
  }
  let confirmFlag = false;
  if (mode === 'live' || ue5HostBuild) {
    const confirmed = await openModal({
      title: ue5HostBuild ? tr("ui.9") : tr("ui.10"),
      confirmLabel: tr("ui.11"),
      confirmClass: 'btn-live',
      bodyHtml: tr("ui.12", { p0: mode === 'live' ? tr("ui.13") : '', p1: ue5HostBuild ? tr("ui.14") : '', p2: esc(form.project), p3: esc(form.goal), p4: esc(formatRoleSummary(form)) }),
    });
    if (!confirmed) return;
    confirmFlag = true;
  }
  try {
    const res = await api('POST', '/api/run', { ...form, mode, ue5HostBuild, ...(confirmFlag ? { confirm: true } : {}) });
    renderLiveRun(res.activeRun);
    switchPanel('live-run');
    showToast(mode === 'live' ? tr("ui.15") : tr("ui.16"));
  } catch (err) {
    showToast(err.message, 'err');
  }
}

$('btn-run-scripted').addEventListener('click', () => submitRun('scripted'));
$('btn-run-baseline').addEventListener('click', () => submitRun('baseline-only'));
$('btn-run-live').addEventListener('click', () => submitRun('live'));
function splitLegacyModelEffort(provider, model, effort) {
  if ((provider === 'antigravity-gemini' || provider === 'antigravity-claude') && typeof model === 'string') {
    const m = /^(.*?)-(low|medium|high|xhigh|max|ultra)$/i.exec(model);
    if (m) return { model: m[1], effort: m[2].toLowerCase() };
  }
  return { model: model || '-', effort: effort || '-' };
}

function setQueueEdit(item) {
  editingQueueItem = item;
  $('nt-title').textContent = item ? tr("ui.17", { p0: item.id }) : tr("ui.18");
  $('btn-queue-add').textContent = item ? tr("ui.19") : tr("ui.20");
  $('btn-queue-cancel-edit').hidden = !item;
  for (const id of ['btn-run-scripted', 'btn-run-baseline', 'btn-run-live']) $(id).hidden = !!item;
  if (!item) return;
  const options = item.options;
  $('nt-project').value = options.project;
  $('nt-goal').value = options.goal;
  $('nt-priority').value = item.priority;
  $('nt-verify').value = options.verify || '';
  $('nt-protect').value = (options.protect || []).join(', ');
  $('nt-fix-baseline').checked = options.fixBaseline === true;
  for (const role of ['ceo', 'worker', 'reviewer']) {
    let model = options.roleModels?.[role]?.model;
    let effort = options.roleModels?.[role]?.effort;
    const choice = options[role] || 'auto';
    let inferred = null;
    if (model) {
      for (const [prov, entries] of Object.entries(enabledModelsByProvider)) {
        const direct = entries.find((entry) => entry.model === model);
        if (direct) { inferred = prov; break; }
        const byVariant = entries.find((entry) => entry.variants && Object.values(entry.variants).some((v) => v.providerModelId === model));
        if (byVariant) {
          inferred = prov;
          const hit = Object.values(byVariant.variants).find((v) => v.providerModelId === model);
          model = byVariant.model;
          if (!effort || effort === 'auto' || effort === 'n/a') effort = hit?.effort || effort;
          break;
        }
      }
    }
    $(`nt-${role}`).value = choice === 'auto' && inferred ? inferred : choice;
    populateModelSelect(role);
    $(`nt-${role}-model`).value = model || 'auto';
    populateEffortSelect(role);
    $(`nt-${role}-effort`).value = effort || 'auto';
  }
  switchPanel('new-task');
  void validateProjectInput();
}

$('btn-queue-cancel-edit').addEventListener('click', () => {
  setQueueEdit(null);
  switchPanel('queue');
});

$('btn-queue-add').addEventListener('click', async () => {
  const target = editingQueueItem;
  const form = collectTaskForm();
  const ok = await validateProjectInput();
  if (!ok) { showToast(tr("ui.21"), 'err'); return; }
  if (!form.goal) { showToast(tr("ui.22"), 'err'); return; }
  const button = $('btn-queue-add');
  button.disabled = true;
  try {
    if (['ceo', 'worker', 'reviewer'].some(role => form[role] !== 'auto' || form.roleModels?.[role]?.model)) {
      const preview = await api('POST', '/api/queue/preview', form).catch(() => ({
        notices: [tr("ui.23")],
      }));
      if (preview.notices.length && !await openModal({
        title: tr("ui.24"),
        confirmLabel: target ? tr("ui.19") : tr("ui.20"),
        bodyHtml: preview.notices.map(notice => `<p>${esc(notice)}</p>`).join(''),
      })) return;
    }
    const res = await api('POST', target ? '/api/queue/edit' : '/api/queue/add', target ? {...form, id: target.id} : form);
    renderQueue(res.items);
    if (target) {
      setQueueEdit(null);
      switchPanel('queue');
    }
    showToast(target ? tr("ui.25", { p0: res.item.id }) : tr("ui.26", { p0: res.item.id }));
  } catch (err) {
    showToast(err.message, 'err');
  } finally {
    button.disabled = false;
  }
});

// ---------- 2. Live run ----------
let currentLiveRun = null;
let elapsedTimer = null;

function updateElapsedDisplay() {
  if (!currentLiveRun) return;
  if (currentLiveRun.status === 'running') {
    const ms = Math.max(0, Date.now() - Date.parse(currentLiveRun.startedAt));
    $('live-elapsed').textContent = fmtClock(ms);
  } else if (currentLiveRun.durationMs !== null && currentLiveRun.durationMs !== undefined) {
    $('live-elapsed').textContent = fmtClock(currentLiveRun.durationMs);
  }
}

function renderLiveRun(run) {
  currentLiveRun = run;
  const navBadge = $('nav-live-badge');
  if (!run) {
    navBadge.textContent = tr("ui.27");
    navBadge.className = 'nav-badge';
    $('live-empty').style.display = 'block';
    $('live-content').style.display = 'none';
    $('btn-cancel-run').style.display = 'none';
    $('btn-cancel-run').disabled = true;
    $('btn-open-live-detail').style.display = 'none';
    clearInterval(elapsedTimer);
    return;
  }

  const terminalStatuses = new Set(['completed', 'completed_without_ceo_review', 'completed_by_finisher', 'escalated', 'failed', 'cancelled', 'interrupted']);
  const running = run.status === 'running' && !terminalStatuses.has(run.status);
  navBadge.textContent = running ? tr("ui.28") : run.status;
  navBadge.className = running ? 'nav-badge running' : 'nav-badge';
  $('live-empty').style.display = 'none';
  $('live-content').style.display = 'block';
  $('btn-cancel-run').style.display = running ? 'inline-block' : 'none';
  $('btn-cancel-run').disabled = !running;

  const badge = $('live-status-badge');
  badge.textContent = run.status;
  badge.className = `badge ${outcomeBadgeClass(run.status)}`;
  $('live-mode-label').textContent = `${run.kind === 'overnight' ? tr("ui.29") : tr("ui.30")} · ${tr("ui.modePrefix", "mode")}: ${modeLabel(run.mode)}${run.ue5BuildMode === 'host-build' ? ' · host-build' : run.ue5HostBuild ? tr("ui.31") : ''}${run.outcomeCode ? ` · ${run.outcomeCode}` : ''}`;

  const isDry = run.mode === 'scripted' || run.currentProvider === 'scripted';
  $('live-role').textContent = run.currentRole || '-';
  $('live-provider').textContent = isDry && run.currentProvider && run.currentProvider !== 'host'
    ? tr('dryRun.provider', 'scripted')
    : providerDisplayName(run.currentProvider);
  $('live-model').textContent = isDry && run.currentModel && run.currentModel !== '-'
    ? tr('dryRun.model', 'demo')
    : (run.currentModel || '-');
  $('live-effort').textContent = isDry && run.currentEffort && run.currentEffort !== '-'
    ? tr('dryRun.effort', 'n/a')
    : (run.currentEffort || '-');
  $('live-project').textContent = run.project || '-';
  $('live-goal').textContent = run.goal || '-';

  // Provider switches
  const swCard = $('live-switches-card');
  const swList = $('live-switches-list');
  if (run.providerSwitches && run.providerSwitches.length) {
    swCard.style.display = 'block';
    swList.innerHTML = run.providerSwitches.map((s) =>
      `<li><strong>${esc(s.role)}</strong>: ${esc(providerDisplayName(s.from))} → ${esc(providerDisplayName(s.to))} <span class="badge badge-warn">${esc(s.code)}</span> ${s.reason ? `<span class="muted">· ${esc(s.reason)}</span>` : ''}</li>`
    ).join('');
  } else {
    swCard.style.display = 'none';
    swList.innerHTML = '';
  }

  // Phases log
  const phasesBox = $('live-phases');
  phasesBox.innerHTML = (run.phases || []).map((p) => {
    const cls = p.line.includes(tr("ui.32")) ? 'sw' : (p.line.includes(tr("dashboard.errorPrefix", "Error: ")) || p.line.includes('Hata:')) ? 'err' : '';
    return `<div class="log-line ${cls}">${esc(p.line)}</div>`;
  }).join('');
  phasesBox.scrollTop = phasesBox.scrollHeight;

  // Summary & open detail button
  const sumCard = $('live-summary-card');
  if (!running && run.summaryLines && run.summaryLines.length) {
    sumCard.style.display = 'block';
    $('live-summary').textContent = run.summaryLines.join('\n');
  } else {
    sumCard.style.display = 'none';
  }

  const openBtn = $('btn-open-live-detail');
  if (!running && run.runId) {
    openBtn.style.display = 'inline-block';
    openBtn.textContent = tr("ui.33");
    openBtn.onclick = () => {
      switchPanel('runs');
      openRunDetail(run.runId);
    };
  } else if (!running && run.overnightDate) {
    openBtn.style.display = 'inline-block';
    openBtn.textContent = tr("ui.34");
    openBtn.onclick = () => {
      switchPanel('overnight-reports');
      loadOvernightReportDetail(run.overnightDate);
    };
  } else {
    openBtn.style.display = 'none';
  }

  clearInterval(elapsedTimer);
  updateElapsedDisplay();
  if (running) {
    elapsedTimer = setInterval(updateElapsedDisplay, 1000);
  }
}

$('btn-cancel-run').addEventListener('click', async () => {
  try {
    await api('POST', '/api/run/cancel', {});
    showToast(tr("ui.35"));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

// ---------- 3. Kuyruk ----------
let queueItems = [];
let draggedItemId = null;

function countPendingQueue(items) {
  return (items || []).filter((i) => i.status === 'queued' || i.status === 'waiting_quota').length;
}

function updateQueueBadge(count) {
  $('nav-queue-badge').textContent = String(count);
}

async function loadQueue() {
  try {
    const res = await api('GET', '/api/queue');
    queueItems = res.items || [];
    updateQueueBadge(countPendingQueue(queueItems));
    renderQueue(queueItems);
  } catch (err) {
    $('queue-list').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

async function persistQueueOrder(newOrderIds) {
  try {
    const res = await api('POST', '/api/queue/reorder', { ids: newOrderIds });
    queueItems = res.items || [];
    renderQueue(queueItems);
    showToast(tr("ui.36"));
  } catch (err) {
    showToast(err.message, 'err');
    loadQueue();
  }
}

function renderQueue(items) {
  queueItems = items || [];
  updateQueueBadge(countPendingQueue(queueItems));
  const countsEl = $('queue-counts');
  if (countsEl) {
    const queuedCount = queueItems.filter((i) => i.status === 'queued').length;
    const waitingQuotaCount = queueItems.filter((i) => i.status === 'waiting_quota').length;
    countsEl.innerHTML = `
      <span class="badge badge-info">${esc(tr('ui.queueRemaining', { count: queuedCount }))}</span>
      <span class="badge badge-warn">${esc(tr('ui.queueWaitingQuota', { count: waitingQuotaCount }))}</span>
    `;
  }
  const list = $('queue-list');
  if (!queueItems.length) {
    list.innerHTML = tr("ui.37");
    return;
  }
  list.innerHTML = '';
  queueItems.forEach((item, index) => {
    const el = document.createElement('div');
    el.className = 'queue-item';
    el.draggable = true;
    el.dataset.id = item.id;

    const proj = item.options?.project ? item.options.project.split(/[\\/]/).filter(Boolean).pop() : '-';
    const provs = ['ceo', 'worker', 'reviewer']
      .map((r) => {
        const p = item.options?.[r];
        const rm = item.options?.roleModels?.[r];
        if ((!p || p === 'auto') && !rm) return null;
        const parts = [p || 'auto', rm?.model, rm?.effort].filter(Boolean);
        return `${r}=${parts.join('/')}`;
      })
      .filter(Boolean)
      .join(', ');

    el.innerHTML = tr("ui.38", { p0: esc(item.id), p1: outcomeBadgeClass(item.status), p2: esc(item.status), p3: esc(item.priority), p4: esc(proj), p5: provs ? `<span class="muted">· ${esc(provs)}</span>` : '', p6: item.resumeAfter ? `<span class="muted">· ${esc(tr('ui.resumePrefix', { when: item.resumeAfter }))}</span>` : '', p7: esc(item.options?.goal || ''), p8: item.edits?.length ? tr("ui.39", { p0: item.edits.length, p1: item.edits.map(edit =>
          tr("ui.40", { p0: esc(edit.at), p1: esc(edit.previousPriority), p2: esc(edit.priority), p3: esc(edit.before.project), p4: esc(edit.before.goal), p5: esc(formatRoleSummary(edit.before)), p6: esc(edit.after.project), p7: esc(edit.after.goal), p8: esc(formatRoleSummary(edit.after)) })).join('') }) : '', p9: index === 0 ? 'disabled' : '', p10: index === queueItems.length - 1 ? 'disabled' : '', p11: ['queued', 'waiting_quota'].includes(item.status) ? tr("ui.41") : '', p12: item.runId ? tr("ui.42", { p0: esc(item.runId) }) : '', p13: esc(item.id), p14: item.status === 'running' ? 'disabled' : '' });

    el.querySelector('[data-edit]')?.addEventListener('click', () => setQueueEdit(item));
    el.addEventListener('dragstart', (e) => {
      draggedItemId = item.id;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.id);
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      draggedItemId = null;
      list.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (draggedItemId && draggedItemId !== item.id) el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over');
      const fromId = draggedItemId || e.dataTransfer.getData('text/plain');
      if (!fromId || fromId === item.id) return;
      const ids = queueItems.map((i) => i.id);
      const fromIdx = ids.indexOf(fromId);
      const toIdx = ids.indexOf(item.id);
      if (fromIdx < 0 || toIdx < 0) return;
      ids.splice(fromIdx, 1);
      ids.splice(toIdx, 0, fromId);
      persistQueueOrder(ids);
    });

    el.querySelectorAll('[data-move]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.move);
        const ids = queueItems.map((i) => i.id);
        const target = index + delta;
        if (target < 0 || target >= ids.length) return;
        [ids[index], ids[target]] = [ids[target], ids[index]];
        persistQueueOrder(ids);
      });
    });

    const openBtn = el.querySelector('[data-open-run]');
    if (openBtn) {
      openBtn.addEventListener('click', () => {
        switchPanel('runs');
        openRunDetail(openBtn.dataset.openRun);
      });
    }

    el.querySelector('[data-remove]').addEventListener('click', async () => {
      try {
        const res = await api('POST', '/api/queue/remove', { id: item.id });
        renderQueue(res.items);
        showToast(tr("ui.43", { p0: item.id }));
      } catch (err) {
        showToast(err.message, 'err');
      }
    });

    list.appendChild(el);
  });
}

$('btn-queue-refresh').addEventListener('click', loadQueue);
$('btn-queue-clear').addEventListener('click', async () => {
  const ok = await openModal({
    title: tr("ui.44"),
    confirmLabel: 'Temizle',
    confirmClass: 'btn-danger',
    bodyHtml: tr("ui.45"),
  });
  if (!ok) return;
  try {
    const res = await api('POST', '/api/queue/clear', {});
    renderQueue(res.items);
    showToast(tr("ui.46", { p0: res.removed }));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

$('btn-overnight-start').addEventListener('click', async () => {
  const maxHours = $('ov-max-hours').value.trim();
  const maxItems = $('ov-max-items').value.trim();
  const untilRaw = $('ov-until').value.trim();
  const until = untilRaw ? normalizeHHMM(untilRaw) : '';
  if (untilRaw && until !== untilRaw) $('ov-until').value = until;
  const limits = [
    maxHours ? `azami saat: ${maxHours}` : null,
    maxItems ? tr("ui.47", { p0: maxItems }) : null,
    until ? tr("ui.48", { p0: until }) : null,
  ].filter(Boolean).join(', ') || tr("ui.49");

  const ok = await openModal({
    title: tr("ui.50"),
    confirmLabel: tr("ui.51"),
    confirmClass: 'btn-live',
    bodyHtml: tr("ui.52", { p0: esc(limits) }),
  });
  if (!ok) return;
  try {
    const res = await api('POST', '/api/overnight/start', {
      confirm: true,
      ...(maxHours ? { maxHours: Number(maxHours) } : {}),
      ...(maxItems ? { maxItems: Number(maxItems) } : {}),
      ...(until ? { until } : {}),
    });
    renderLiveRun(res.activeRun);
    switchPanel('live-run');
    showToast(tr("ui.53"));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

// ---------- 4. Overnight schedule ----------
function renderSchedule(sched) {
  const badge = $('sched-installed-badge');
  if (sched.installed) {
    badge.textContent = 'kurulu';
    badge.className = 'badge badge-ok';
    $('btn-sched-uninstall').disabled = false;
  } else {
    badge.textContent = tr("ui.54");
    badge.className = 'badge badge-muted';
    $('btn-sched-uninstall').disabled = true;
  }
  const f = sched.fields || {};
  $('sched-next').textContent = f.nextRunTime || '-';
  $('sched-last').textContent = f.lastRunTime || '-';
  $('sched-result').textContent = f.lastResult ?? '-';
  $('sched-status').textContent = f.status || (sched.installed ? tr("doctor.codexbar.ok") : tr("ui.55"));
  $('sched-raw').textContent = (sched.summaryLines || []).join('\n');
}

async function loadSchedule() {
  try {
    const res = await api('GET', '/api/overnight/status');
    renderSchedule(res.schedule);
  } catch (err) {
    $('sched-raw').textContent = err.message;
  }
}

$('btn-sched-refresh').addEventListener('click', loadSchedule);

$('btn-sched-install').addEventListener('click', async () => {
  const atRaw = $('sc-at').value.trim();
  const at = atRaw ? normalizeHHMM(atRaw) : '';
  if (atRaw && at !== atRaw) $('sc-at').value = at;
  const maxHours = $('sc-max-hours').value.trim();
  const maxItems = $('sc-max-items').value.trim();
  const untilRaw = $('sc-until').value.trim();
  const until = untilRaw ? normalizeHHMM(untilRaw) : '';
  if (untilRaw && until !== untilRaw) $('sc-until').value = until;
  const atLogon = $('sc-at-logon').checked;
  if (!at) { showToast(tr("ui.56"), 'err'); return; }

  const ok = await openModal({
    title: tr("ui.57"),
    confirmLabel: tr("ui.58"),
    confirmClass: 'btn-primary',
    bodyHtml: tr("ui.59", { p0: esc(at), p1: atLogon ? tr("ui.60") : '', p2: esc(maxHours || tr("ui.61")), p3: esc(maxItems || tr("ui.49")), p4: esc(until || tr('common.none', 'none')) }),
  });
  if (!ok) return;
  try {
    const res = await api('POST', '/api/overnight/install', {
      confirm: true,
      at,
      ...(until ? { until } : {}),
      ...(maxHours ? { maxHours: Number(maxHours) } : {}),
      ...(maxItems ? { maxItems: Number(maxItems) } : {}),
      atLogon,
    });
    renderSchedule(res.schedule);
    showToast(tr("ui.62"));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

$('btn-sched-uninstall').addEventListener('click', async () => {
  const ok = await openModal({
    title: tr("ui.63"),
    confirmLabel: tr("ui.64"),
    confirmClass: 'btn-danger',
    bodyHtml: tr("ui.65"),
  });
  if (!ok) return;
  try {
    const res = await api('POST', '/api/overnight/uninstall', { confirm: true });
    renderSchedule(res.schedule);
    showToast(tr("ui.66"));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

// ---------- 5. Kota ----------
function renderRolesTable(roles) {
  if (!roles || !roles.length) return `<div class="empty">${esc(tr('ui.noData', 'No data.'))}</div>`;
  return tr("ui.67", { p0: roles.map((r) => `
          <tr>
            <td><strong>${esc(r.role.toUpperCase())}</strong></td>
            <td><span class="badge ${outcomeBadgeClass(r.status)}">${esc(r.status)}</span></td>
            <td>${r.selectedDisplayName ? esc(r.selectedDisplayName) : `<span class="muted">${esc(tr('ui.noneEligible', 'none eligible'))}</span>`}</td>
            <td class="muted">${esc(r.preferenceOrder.join(' → '))}${r.skipped.length ? `<br/>Atlanan: ${esc(r.skipped.join(', '))}` : ''}${r.resumeAfter ? `<br/>En erken: ${esc(r.resumeAfterLocal)}` : ''}</td>
          </tr>
        `).join('') });
}

async function loadQuota() {
  $('quota-table-wrap').innerHTML = '<div class="empty">CodexBar okunuyor…</div>';
  try {
    const res = await api('GET', '/api/quota');
    const q = res.quota;
    $('quota-updated').textContent = `Son okuma: ${new Date(q.capturedAt).toLocaleTimeString('tr-TR')}`;

    const rows = [];
    for (const p of q.providers) {
      if (!p.windows.length) {
        rows.push(`
          <tr>
            <td><strong>${esc(p.displayName)}</strong></td>
            <td>-</td><td>-</td><td>-</td>
            <td>%${esc(p.reservePercent)}</td>
            <td>%${esc(p.overnightReservePercent)}</td>
            <td><span class="badge ${outcomeBadgeClass(p.statusLabel)}">${esc(p.statusLabel)}</span></td>
            <td>-</td>
          </tr>
        `);
        continue;
      }
      p.windows.forEach((w, idx) => {
        const used = w.usedPercent ?? 0;
        const barCls = w.status === 'rezervde' ? 'err' : w.overnightStatus === 'rezervde' ? 'warn' : '';
        rows.push(`
          <tr>
            <td>${idx === 0 ? `<strong>${esc(p.displayName)}</strong>` : ''}</td>
            <td>${esc(w.label)}</td>
            <td>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="mono">%${esc(fmtPct(w.usedPercent))}</span>
                <div class="quota-bar-wrap"><div class="quota-bar-fill ${barCls}" style="width:${Math.min(100, Math.max(0, used))}%"></div></div>
              </div>
            </td>
            <td class="mono">%${esc(fmtPct(w.remainingPercent))}</td>
            <td class="mono">%${esc(fmtPct(w.reservePercent))}</td>
            <td class="mono">%${esc(fmtPct(w.overnightReservePercent))}</td>
            <td>
              <span class="badge ${outcomeBadgeClass(w.status)}">${esc(w.status)}</span>
              <span class="badge ${outcomeBadgeClass(w.overnightStatus)}" title="${esc(tr('ui.overnightReserveTitle', 'Overnight reserve status'))}">${esc(tr('ui.overnightShort', 'overnight'))}: ${esc(w.overnightStatus)}</span>
            </td>
            <td class="mono" style="font-size:12px;">${esc(w.resetsAtLocal)}</td>
          </tr>
        `);
      });
    }

    $('quota-table-wrap').innerHTML = tr("ui.68", { p0: rows.join('') });
    $('quota-roles-normal').innerHTML = renderRolesTable(q.roles);
    $('quota-roles-overnight').innerHTML = renderRolesTable(q.overnightRoles);
  } catch (err) {
    $('quota-table-wrap').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

$('btn-quota-refresh').addEventListener('click', loadQuota);

// ---------- 6. Runs ----------
let cachedRuns = [];

function renderRunsTable() {
  const filter = $('runs-filter').value.trim().toLowerCase();
  const filtered = cachedRuns.filter((r) => {
    if (!filter) return true;
    return [r.runId, r.projectLabel, r.projectPath, r.goal, r.outcome, r.mode, ...(r.providers || [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(filter);
  });
  if (!filtered.length) {
    $('runs-table-wrap').innerHTML = tr("ui.69");
    return;
  }
  $('runs-table-wrap').innerHTML = tr("ui.70", { p0: filtered.map((r) => `
          <tr class="clickable" data-run-id="${esc(r.runId)}">
            <td class="mono" style="font-size:12px;white-space:nowrap;">${esc(r.timestampLocal)}</td>
            <td><strong>${esc(r.projectLabel)}</strong></td>
            <td>${esc(r.goalPreview)}</td>
            <td><span class="badge ${outcomeBadgeClass(r.outcome)}">${esc(r.outcome)}</span></td>
            <td>${esc(modeLabel(r.mode))}${r.ue5BuildMode === 'host-build' ? ' · host-build' : ''}</td>
            <td class="mono" style="white-space:nowrap;">${esc(fmtDuration(r.durationMs))}</td>
            <td>${esc((r.providers || []).join(', ') || '-')}</td>
            <td>${r.applied ? tr("ui.71") : r.hasPatch ? '<span class="badge badge-info">yama var</span>' : '<span class="muted">-</span>'}</td>
          </tr>
        `).join('') });
  $('runs-table-wrap').querySelectorAll('tr[data-run-id]').forEach((row) => {
    row.addEventListener('click', () => openRunDetail(row.dataset.runId));
  });
}

async function loadRuns() {
  $('run-detail-card').style.display = 'none';
  $('runs-list-card').style.display = 'block';
  try {
    const res = await api('GET', '/api/runs');
    cachedRuns = res.runs || [];
    renderRunsTable();
  } catch (err) {
    $('runs-table-wrap').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

$('runs-filter').addEventListener('input', renderRunsTable);
$('btn-runs-refresh').addEventListener('click', loadRuns);
$('btn-run-back').addEventListener('click', () => {
  $('run-detail-card').style.display = 'none';
  $('runs-list-card').style.display = 'block';
});

function renderQuotaPairCell(before, after, winId) {
  const getPct = (snap) => {
    if (!snap || snap.status !== 'ok') return null;
    const w = (snap.windows || []).find((x) => x.id === winId);
    return w && w.usedPercent !== null && w.usedPercent !== undefined ? `%${fmtPct(w.usedPercent)}` : null;
  };
  const b = getPct(before);
  const a = getPct(after);
  if (b && a) return `${b} → ${a}`;
  return a || b || '-';
}

async function triggerApplyFlow(runId, onApplied) {
  let preview;
  try {
    const res = await api('GET', `/api/runs/${encodeURIComponent(runId)}/apply-preview`);
    preview = res.preview;
  } catch (err) {
    showToast(err.message, 'err');
    return;
  }

  const filesHtml = (preview.files || []).length
    ? tr("ui.72", { p0: preview.files.map((f) => `
            <tr>
              <td class="mono">${esc(f.path)}</td>
              <td>${esc(f.kind)}</td>
              <td class="mono"><span style="color:var(--green);">+${esc(f.added)}</span> / <span style="color:var(--red);">-${esc(f.removed)}</span></td>
            </tr>
          `).join(''), p1: esc(preview.totalAdded), p2: esc(preview.totalRemoved), p3: preview.files.length })
    : tr("ui.73");

  let alertHtml = '';
  if (preview.errorCode === 'APPLY_DRIFT') {
    alertHtml = tr("ui.74", { p0: esc(preview.errorMessage) });
  } else if (preview.alreadyApplied) {
    alertHtml = tr("ui.75", { p0: preview.appliedTimestamp ? ` (${esc(preview.appliedTimestamp)})` : '' });
  } else if (!preview.canApply) {
    alertHtml = `<div class="alert-box alert-err"><strong>Uygulanamaz (${esc(preview.errorCode)}):</strong> ${esc(preview.errorMessage)}</div>`;
  } else {
    alertHtml = tr("ui.76");
  }

  const confirmed = await openModal({
    title: `Projeye uygula — ${runId}`,
    confirmLabel: tr('ui.confirmApply', 'Confirm and apply'),
    confirmClass: 'btn-live',
    disableConfirm: !preview.canApply,
    bodyHtml: `
      <div class="stat-box" style="margin-bottom:10px;"><div class="k">Hedef proje</div><div class="v mono" style="font-size:12px;">${esc(preview.projectPath || '-')}</div></div>
      ${alertHtml}
      ${filesHtml}
    `,
  });
  if (!confirmed) return;

  try {
    const applied = await api('POST', `/api/runs/${encodeURIComponent(runId)}/apply`, { confirm: true });
    if (applied.result?.applied) {
      showToast(tr("ui.77", { p0: runId }));
      if (onApplied) onApplied();
    } else {
      showToast('Uygulama iptal edildi.', 'err');
    }
  } catch (err) {
    if (err.code === 'APPLY_DRIFT') {
      await openModal({
        title: 'Uygulama reddedildi (APPLY_DRIFT)',
        confirmLabel: 'Tamam',
        bodyHtml: `<div class="alert-box alert-err">${esc(err.message)}</div>`,
      });
    } else {
      showToast(`${err.code || tr('ui.errorCodeFallback', 'ERROR')}: ${err.message}`, 'err');
    }
  }
}

async function openRunDetail(runId) {
  $('runs-list-card').style.display = 'none';
  $('run-detail-card').style.display = 'block';
  $('rd-title').textContent = tr("ui.78", { p0: runId });
  $('rd-actions').innerHTML = '';
  $('rd-body').innerHTML = tr("ui.79");

  try {
    const res = await api('GET', `/api/runs/${encodeURIComponent(runId)}`);
    const d = res.run;
    const r = d.report || {};

    // Actions
    const act = $('rd-actions');
    if (d.applied) {
      act.innerHTML = tr("ui.80", { p0: d.appliedTimestamp ? ` (${esc(d.appliedTimestamp)})` : '' });
    } else if (d.hasPatch && (d.outcome === 'completed' || d.outcome === 'completed_without_ceo_review' || d.outcome === 'completed_by_finisher')) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-live btn-sm';
      btn.textContent = 'Projeye uygula';
      btn.addEventListener('click', () => triggerApplyFlow(runId, () => openRunDetail(runId)));
      act.appendChild(btn);
    }

    const sessions = Array.isArray(r.sessions) ? r.sessions : [];
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    const hv = r.hostVerification || { passed: false, commands: [] };
    const baseline = r.baseline || null;
    const switches = Array.isArray(r.providerSwitches) ? r.providerSwitches : [];
    const quotas = r.quotas || { codex: r.quota || {}, claude: {} };

    $('rd-body').innerHTML = tr("ui.81", { p0: outcomeBadgeClass(d.outcome), p1: esc(d.outcome), p2: r.code ? `<span class="mono muted" style="font-size:11px;">${esc(r.code)}</span>` : '', p3: esc(modeLabel(d.mode)), p4: d.ue5BuildMode === 'host-build' ? ' · host-build' : '', p5: esc(fmtDuration(d.durationMs)), p6: hv.passed ? tr("ui.82") : hv.commands?.length ? tr("ui.83") : tr("ui.84"), p7: r.reviewerVerdict ? `<span class="badge ${outcomeBadgeClass(r.reviewerVerdict)}">${esc(r.reviewerVerdict)}</span>` : `<span class="muted">${esc(tr('common.none', 'none'))}</span>`, p8: esc(d.projectPath || 'demo'), p9: esc(d.goal || '-'), p10: d.outcome === 'completed_without_ceo_review' ? tr("ui.85") : '', p11: d.outcome === 'completed_by_finisher' || r.finisher ? `<div class="alert-box alert-warn"><strong>Host Finisher${r.finisher?.simulated ? tr("ui.86") : ''}:</strong> ${esc(r.finisher?.explanation || tr("ui.87"))}</div>` : '', p12: (r.autoEnabledModels || []).length ? tr("ui.88", { p0: esc(r.autoEnabledModels.join(', ')) }) : '', p13: (r.modelFallbacks || []).length ? tr("ui.89", { p0: esc(r.modelFallbacks.map((f) => tr("ui.90", { p0: f.failedModel, p1: f.fallbackModel, p2: f.reason })).join('; ')) }) : '', p14: (r.failures || []).length ? `<div class="alert-box alert-err"><strong>${esc(tr('ui.errorsHeading', 'Errors:'))}</strong> ${esc(r.failures.join(', '))}</div>` : '', p15: (r.quotaRefusals || []).length ? `<div class="alert-box alert-warn"><strong>${esc(tr('ui.quotaNoticesHeading', 'Quota notices:'))}</strong><br/>${esc(r.quotaRefusals.join('\n')).replaceAll('\n', '<br/>')}</div>` : '', p16: sessions.length, p17: sessions.length ? tr("ui.91", { p0: sessions.map((s, i) => `
                <tr>
                  <td>${i + 1}</td>
                  <td><strong>${esc(s.role)}</strong></td>
                  <td>${esc(s.provider || '-')}</td>
                  <td class="mono">${esc(splitLegacyModelEffort(s.provider, s.model, s.effort).model)}${s.resolvedModel && s.resolvedModel !== s.model ? ` <span class="muted">(${esc(s.resolvedModel)})</span>` : ''}</td>
                  <td>${esc(splitLegacyModelEffort(s.provider, s.model, s.effort).effort)}</td>
                </tr>
              `).join('') }) : tr("ui.92"), p18: tasks.length, p19: tasks.length ? tr("ui.93", { p0: tasks.map((t) => `
                <tr>
                  <td class="mono"><strong>${esc(t.key)}</strong>${t.followUpOf ? `<div class="muted" style="font-size:11px;">${esc(tr('ui.followUpPrefix', { key: t.followUpOf }))}</div>` : ''}</td>
                  <td><span class="badge ${outcomeBadgeClass(t.outcome)}">${esc(t.outcome)}</span></td>
                  <td class="mono" style="font-size:12px;">
                    W: ${esc(t.worker?.provider || '-')}/${esc(splitLegacyModelEffort(t.worker?.provider, t.worker?.model, t.worker?.effort).model)}/${esc(splitLegacyModelEffort(t.worker?.provider, t.worker?.model, t.worker?.effort).effort)}<br/>
                    R: ${t.reviewer ? `${esc(t.reviewer.provider || '-')}/${esc(splitLegacyModelEffort(t.reviewer.provider, t.reviewer.model, t.reviewer.effort).model)}/${esc(splitLegacyModelEffort(t.reviewer.provider, t.reviewer.model, t.reviewer.effort).effort)}` : tr('common.none', 'none')}
                  </td>
                  <td>${esc(t.reason || '-')}</td>
                </tr>
              `).join('') }) : tr("ui.94"), p20: baseline ? tr("ui.95", { p0: baseline.passed ? tr("ui.82") : tr("ui.96") }) : '', p21: (hv.commands || []).length ? tr("ui.97", { p0: hv.commands.map((c) => `
                  <tr>
                    <td class="mono">${esc(c.id)}</td>
                    <td><span class="badge ${c.passed ? 'badge-ok' : 'badge-err'}">${c.passed ? tr("ui.98") : tr("ui.99")}</span></td>
                    <td class="mono">${esc(c.exitCode ?? c.failure ?? '-')}</td>
                  </tr>
                `).join('') }) : tr("ui.100"), p22: esc(renderQuotaPairCell(quotas.codex?.before, quotas.codex?.after, 'primary')), p23: esc(renderQuotaPairCell(quotas.codex?.before, quotas.codex?.after, 'secondary')), p24: esc(renderQuotaPairCell(quotas.claude?.before, quotas.claude?.after, 'primary')), p25: esc(renderQuotaPairCell(quotas.claude?.before, quotas.claude?.after, 'secondary')), p26: quotas['antigravity-claude'] && (quotas['antigravity-claude'].before || quotas['antigravity-claude'].after) ? `
                <tr>
                  <td><strong>Antigravity (Claude/GPT)</strong></td>
                  <td class="mono">${esc(renderQuotaPairCell(quotas['antigravity-claude']?.before, quotas['antigravity-claude']?.after, 'primary'))}</td>
                  <td class="mono">${esc(renderQuotaPairCell(quotas['antigravity-claude']?.before, quotas['antigravity-claude']?.after, 'secondary'))}</td>
                </tr>
              ` : '', p27: quotas['antigravity-gemini'] && (quotas['antigravity-gemini'].before || quotas['antigravity-gemini'].after) ? `
                <tr>
                  <td><strong>Antigravity (Gemini)</strong></td>
                  <td class="mono">${esc(renderQuotaPairCell(quotas['antigravity-gemini']?.before, quotas['antigravity-gemini']?.after, 'primary'))}</td>
                  <td class="mono">${esc(renderQuotaPairCell(quotas['antigravity-gemini']?.before, quotas['antigravity-gemini']?.after, 'secondary'))}</td>
                </tr>
              ` : '', p28: switches.length ? tr("ui.101", { p0: switches.map((s) => `<li>${esc(s.role)}: ${esc(s.from)} → ${esc(s.to)} (${esc(s.code)})</li>`).join('') }) : '', p29: d.patchHtml ? d.patchHtml : tr("ui.102") });
  } catch (err) {
    $('rd-body').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

// ---------- 7. Overnight reports ----------
let selectedReportDate = null;

async function loadOvernightReports() {
  try {
    const res = await api('GET', '/api/overnight/reports');
    const dates = res.reports || [];
    const wrap = $('ovrep-dates');
    wrap.innerHTML = '';
    if (!dates.length) {
      wrap.innerHTML = `<div class="empty">${esc(tr('ui.noReport', 'No report.'))}</div>`;
      $('ovrep-deliveries').innerHTML = '';
      $('ovrep-html').innerHTML = tr("ui.103");
      return;
    }
    dates.forEach((d) => {
      const btn = document.createElement('button');
      btn.className = `btn btn-sm ${d.date === selectedReportDate ? 'btn-primary' : ''}`;
      btn.textContent = d.date;
      btn.addEventListener('click', () => loadOvernightReportDetail(d.date));
      wrap.appendChild(btn);
    });
    const target = selectedReportDate && dates.some((d) => d.date === selectedReportDate)
      ? selectedReportDate
      : dates[0].date;
    loadOvernightReportDetail(target);
  } catch (err) {
    $('ovrep-html').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

async function loadOvernightReportDetail(date) {
  selectedReportDate = date;
  $('ovrep-dates').querySelectorAll('button').forEach((b) => {
    b.className = `btn btn-sm ${b.textContent === date ? 'btn-primary' : ''}`;
  });
  try {
    const res = await api('GET', `/api/overnight/reports/${encodeURIComponent(date)}`);
    const rep = res.report;
    const delWrap = $('ovrep-deliveries');
    if (rep.deliveries && rep.deliveries.length) {
      delWrap.innerHTML = `
        <div class="stat-box">
          <div class="k" style="margin-bottom:8px;">Bu rapordaki teslimler</div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${rep.deliveries.map((d) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;border-top:1px solid var(--border);padding-top:8px;">
                <div>
                  <strong class="mono">${esc(d.runId)}</strong>
                  <span class="muted"> · ${esc(d.projectLabel)}</span>
                  <div class="muted" style="font-size:12px;">${esc(d.goalPreview)}</div>
                </div>
                <div class="btn-row">
                  <button class="btn btn-sm" data-ov-open="${esc(d.runId)}">Detay / Diff</button>
                  ${d.applied
                    ? tr("ui.71")
                    : d.hasPatch
                      ? `<button class="btn btn-live btn-sm" data-ov-apply="${esc(d.runId)}">Projeye uygula</button>`
                      : `<span class="muted">${esc(tr('ui.noPatch', 'no patch'))}</span>`}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
      delWrap.querySelectorAll('[data-ov-open]').forEach((b) => {
        b.addEventListener('click', () => {
          switchPanel('runs');
          openRunDetail(b.dataset.ovOpen);
        });
      });
      delWrap.querySelectorAll('[data-ov-apply]').forEach((b) => {
        b.addEventListener('click', () => triggerApplyFlow(b.dataset.ovApply, () => loadOvernightReportDetail(date)));
      });
    } else {
      delWrap.innerHTML = '';
    }
    $('ovrep-html').innerHTML = rep.html;
  } catch (err) {
    $('ovrep-html').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

$('btn-ovrep-refresh').addEventListener('click', loadOvernightReports);

// ---------- 8. Updates and models ----------
let cachedUpdatesPayload = null;
let currentUpdateProgress = null;

function fmtIsoShort(iso) {
  if (!iso) return tr("ui.104");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('tr-TR');
}

function fmtStepMs(ms) {
  if (ms === null || ms === undefined || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return tr('ui.durSec', { s: (ms / 1000).toFixed(1) });
  return fmtDuration(ms);
}

function stepStatusBadgeHtml(status) {
  if (status === 'running') return tr("ui.105");
  if (status === 'passed') return tr("ui.82");
  if (status === 'failed') return tr("ui.106");
  if (status === 'awaiting_confirm') return '<span class="badge badge-warn">onay bekliyor</span>';
  if (status === 'skipped') return tr("ui.107");
  return '<span class="badge badge-muted">bekliyor</span>';
}

function modelStatusBadgeHtml(m) {
  if (m.status === 'new') return '<span class="badge badge-info">yeni</span>';
  if (m.status === 'gone') return '<span class="badge badge-muted">kayboldu</span>';
  if (m.status === 'unavailable') return tr("ui.108");
  if (m.status === 'disabled') return tr("ui.109");
  const isProbation = m.maturity === 'probation' || (!m.maturity && !m.lastSuccessAt && m.autoEnabled);
  if (isProbation) return `<span class="badge badge-warn">deneme</span>${m.autoEnabled ? ' <span class="badge badge-info">otomatik</span>' : ''}`;
  return tr("ui.110");
}

function updateNavUpdatesBadge(updatesState) {
  const badge = $('nav-updates-badge');
  if (!badge || !updatesState?.providers) return;
  let count = 0;
  for (const p of Object.values(updatesState.providers)) {
    if (p && (p.updateAvailable || p.unqualifiedInstalled || p.brokenInstall)) count++;
  }
  if (count > 0) {
    badge.style.display = 'inline-block';
    badge.textContent = String(count);
    badge.className = 'nav-badge running';
  } else {
    badge.style.display = 'none';
  }
}

function renderUpdateProgress(progress) {
  currentUpdateProgress = progress || null;
  const box = $('upd-progress-card');
  if (!box) return;
  if (!progress) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'block';
  const actionLabels = { apply: tr("ui.111"), verify: tr("ui.112"), smoke: tr("ui.113"), repair: tr("ui.114") };
  const titleText = `${progress.provider} — ${actionLabels[progress.action] || progress.action}`;
  const headBadge = progress.status === 'running'
    ? tr("ui.105")
    : progress.status === 'passed'
      ? tr("ui.115")
      : tr("ui.106");

  let bannerHtml = '';
  if (progress.status === 'passed' && progress.readyBanner) {
    bannerHtml = `<div class="alert-box alert-ok" style="font-weight:700;font-size:14px;">✓ ${esc(progress.readyBanner)}</div>`;
  } else if (progress.status === 'failed' && progress.message) {
    bannerHtml = tr("ui.116", { p0: esc(progress.message) });
  }

  const newModelsHtml = progress.status === 'passed' && Array.isArray(progress.newlyEnabledModels) && progress.newlyEnabledModels.length
    ? tr("ui.117", { p0: esc(progress.newlyEnabledModels.join(', ')) })
    : '';

  const stepsHtml = (progress.steps || []).map((s) => `
    <li class="step-item ${esc(s.status)}">
      <div>${stepStatusBadgeHtml(s.status)}</div>
      <div>
        <div><strong>${esc(s.label)}</strong></div>
        ${s.detail ? `<div class="muted" style="font-size:12px;margin-top:2px;">${esc(s.detail)}</div>` : ''}
        ${s.reportPath ? `<div class="mono muted" style="font-size:11px;margin-top:2px;">Rapor: ${esc(s.reportPath)}</div>` : ''}
      </div>
      <div class="mono muted" style="font-size:12px;white-space:nowrap;">${esc(fmtStepMs(s.durationMs))}</div>
    </li>
  `).join('');

  const blockersHtml = progress.status === 'failed' && Array.isArray(progress.blockers) && progress.blockers.length
    ? tr("ui.118", { p0: progress.blockers.map((b) => `
            <li style="margin-bottom:6px;">
              <strong>${esc(b.messageTr)}</strong> <span class="mono muted" style="font-size:11px;">(${esc(b.code)})</span>
              ${b.reportPath ? `<div class="mono" style="font-size:11px;">Rapor yolu: ${esc(b.reportPath)}</div>` : ''}
              <div style="font-size:12px;margin-top:2px;">Ne yapabilirsiniz: ${esc(b.nextActionTr)}</div>
            </li>
          `).join('') })
    : '';

  const rollbackHtml = progress.status === 'failed' && (progress.rollbackDetail || progress.rollbackCommand)
    ? `<div class="stat-box" style="margin-top:10px;">
        ${progress.rollbackDetail ? `<div style="margin-bottom:6px;"><strong>Otomatik geri alma:</strong> ${esc(progress.rollbackDetail)}</div>` : ''}
        ${progress.rollbackCommand ? tr("ui.119", { p0: esc(progress.rollbackCommand) }) : ''}
      </div>`
    : '';

  const smokeBtnHtml = progress.status !== 'running' && progress.readyForSmoke && !progress.promotedToLive
    ? `<div class="btn-row" style="margin-top:12px;">
        <button id="btn-prog-smoke-offer" class="btn btn-live btn-sm">${progress.status === 'failed' ? tr("ui.120") : tr("ui.121")} (${esc(progress.provider)})</button>
      </div>`
    : '';

  box.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
      <div style="display:flex;align-items:center;gap:8px;">
        <h3 style="margin:0;">${esc(titleText)}</h3>
        ${headBadge}
      </div>
      <span class="mono muted" style="font-size:12px;">${progress.durationMs !== null && progress.durationMs !== undefined ? `Toplam: ${esc(fmtStepMs(progress.durationMs))}` : tr("ui.122")}</span>
    </div>
    ${bannerHtml}
    ${newModelsHtml}
    <ol class="step-list">${stepsHtml}</ol>
    ${blockersHtml}
    ${rollbackHtml}
    ${smokeBtnHtml}
  `;

  const smokeOffer = $('btn-prog-smoke-offer');
  if (smokeOffer) {
    smokeOffer.addEventListener('click', () => triggerSmokePromotion(progress.provider));
  }
}

function renderUpdateActionResult(result) {
  const box = $('upd-action-result');
  if (!box) return;
  // Detailed step progress, blockers, ready banner, and smoke button live in #upd-progress-card.
  if (!result || currentUpdateProgress) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'block';
  box.innerHTML = `
    <div class="alert-box ${result.ok ? 'alert-ok' : 'alert-err'}" style="margin-top:0;">
      <strong>${esc(result.provider)} (${esc(result.action)}):</strong> ${esc(result.message)}
    </div>
  `;
}

function renderUpdatesModelsTable() {
  const wrap = $('upd-models-wrap');
  const catalog = cachedUpdatesPayload?.catalog;
  if (!catalog || !Array.isArray(catalog.models)) {
    wrap.innerHTML = tr("ui.123");
    return;
  }
  const filter = $('upd-models-filter').value;
  const rows = catalog.models.filter((m) => filter === 'all' || m.provider === filter);
  if (!rows.length) {
    wrap.innerHTML = tr("ui.124");
    return;
  }
  wrap.innerHTML = tr("ui.125", { p0: rows.map((m) => `
          <tr>
            <td><strong>${esc(m.provider)}</strong></td>
            <td class="mono">
              ${esc(m.family || m.model)}${m.variantEffort && m.variantEffort !== 'n/a' ? ` / <strong>${esc(m.variantEffort)}</strong>` : ''}
              ${m.displayName ? `<div class="muted" style="font-size:11px;">${esc(m.displayName)}${m.family && m.family !== m.model ? ` · kimlik: ${esc(m.model)}` : ''}</div>` : (m.family && m.family !== m.model ? `<div class="muted" style="font-size:11px;">kimlik: ${esc(m.model)}</div>` : '')}
              ${m.hiddenFromRolePickers ? tr("ui.126", { p0: m.hiddenReason ? ': ' + esc(m.hiddenReason) : '' }) : ''}
              ${m.lastResolvedModel && m.lastResolvedModel !== m.model ? tr("ui.127", { p0: esc(m.lastResolvedModel) }) : ''}
              ${(m.status === 'disabled' || m.status === 'unavailable') && m.lastError ? `<div style="font-size:11px;color:var(--red);">durum nedeni: ${esc(m.lastError)}</div>` : ''}
              ${m.status !== 'disabled' && m.lastError ? `<div style="font-size:11px;color:var(--red);">${esc(tr('ui.errorLowerPrefix', 'error:'))} ${esc(m.lastError)}</div>` : ''}
              ${m.status === 'new' && m.statusReason ? `<div class="muted" style="font-size:11px;">${esc(m.statusReason)}</div>` : ''}
            </td>
            <td class="mono" style="font-size:12px;">${esc(m.variantEffort ? m.variantEffort : (m.efforts || []).join(', '))}</td>
            <td>${modelStatusBadgeHtml(m)}</td>
            <td>${m.source === 'user' ? tr("ui.128") : tr("ui.129")}</td>
            <td class="mono" style="font-size:11px;">${esc(fmtIsoShort(m.lastSeen))}</td>
            <td>
              ${m.status === 'gone'
                ? tr("ui.130")
                : m.status === 'enabled'
                  ? tr("ui.131", { p0: esc(m.provider), p1: esc(m.model) })
                  : tr("ui.132", { p0: esc(m.provider), p1: esc(m.model) })}
            </td>
          </tr>
        `).join('') });
  wrap.querySelectorAll('[data-toggle-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [provider, model, status] = btn.dataset.toggleModel.split('|');
      try {
        const res = await api('POST', '/api/models/toggle', { provider, model, status });
        cachedUpdatesPayload.catalog = res.catalog;
        refreshAllRoleModelSelectors(res.enabledModelsByProvider);
        renderUpdatesModelsTable();
        showToast(`${provider}/${model} → ${status === 'enabled' ? 'etkin' : tr("ui.133")}`);
      } catch (err) {
        showToast(err.message, 'err');
      }
    });
  });
}

function renderUpdatesProviders() {
  const wrap = $('upd-providers-wrap');
  const updates = cachedUpdatesPayload?.updates;
  const commands = cachedUpdatesPayload?.commands || {};
  if (!updates || !updates.providers) {
    wrap.innerHTML = tr("ui.134");
    return;
  }
  $('upd-check-times').textContent = tr('ui.checkTimes', { last: fmtIsoShort(updates.lastCheckedAt), next: fmtIsoShort(updates.nextCheckAt), hours: updates.intervalHours || 48 });
  updateNavUpdatesBadge(updates);
  const busy = currentUpdateProgress?.status === 'running';

  const list = ['codex', 'claude', 'antigravity'].map((k) => updates.providers[k]).filter(Boolean);
  wrap.innerHTML = tr("ui.135", { p0: list.map((p) => {
          const sbHtml = (p.sandboxConformance || []).length
            ? p.sandboxConformance.map((s) =>
                `<span class="badge ${s.passed && s.sameExecutable ? 'badge-ok' : 'badge-warn'}" style="margin:1px;">${esc(s.profile)}: ${s.passed && s.sameExecutable ? tr("ui.98") : 'eksik'}</span>`
              ).join(' ')
            : '<span class="muted">Codex MXC (host_run)</span>';
          const surfHtml = (p.qualifiedSurfaces || []).length
            ? p.qualifiedSurfaces.map((s) => {
                const isLive = (p.liveSurfaces || []).includes(s);
                return `<span class="badge ${isLive ? 'badge-ok' : 'badge-info'}" style="margin:1px;">${esc(s)}${isLive ? tr("ui.136") : tr("ui.137")}</span>`;
              }).join(' ')
            : tr("ui.138");
          const statusBanner = p.brokenInstall
            ? `<div style="color:var(--red);font-weight:700;margin-bottom:4px;">Kurulum bozuk — Onar</div>
               ${p.rollbackCommand ? `<div class="mono muted" style="font-size:11px;margin-bottom:6px;">${esc(p.rollbackCommand)}</div>` : ''}`
            : p.unqualifiedInstalled
              ? tr("ui.139")
              : p.awaitingLiveSmoke
                ? tr("ui.140")
                : p.updateAvailable
                  ? tr("ui.141", { p0: esc(p.installedVersion), p1: esc(p.latestVersion) })
                  : tr("ui.142");
          return `
            <tr>
              <td><strong>${esc(p.provider)}</strong></td>
              <td class="mono">${esc(p.installedVersion || tr("cliUpdate.53"))}<div class="muted" style="font-size:11px;">${esc(p.installedSha256 ? p.installedSha256.slice(0, 12) : 'kurulum bozuk')}</div></td>
              <td class="mono">${esc(p.latestVersion || (p.latestSource ? tr("cliUpdate.53") : 'bilinmiyor'))}</td>
              <td>${surfHtml}</td>
              <td>${sbHtml}</td>
              <td>
                ${statusBanner}
                <div class="btn-row">
                  ${p.brokenInstall ? `<button class="btn btn-danger btn-sm" data-repair-provider="${esc(p.provider)}" ${busy ? 'disabled' : ''}>Onar</button>` : ''}
                  ${!p.brokenInstall && p.unqualifiedInstalled ? tr("ui.143", { p0: esc(p.provider), p1: busy ? 'disabled' : '' }) : ''}
                  ${!p.brokenInstall ? (p.updateAvailable
                    ? tr("ui.144", { p0: esc(p.provider), p1: busy ? 'disabled' : '' })
                    : tr("ui.145", { p0: esc(p.provider), p1: esc(commands[p.provider]?.update || ''), p2: busy ? 'disabled' : '' })) : ''}
                  ${!p.brokenInstall && p.awaitingLiveSmoke ? tr("ui.146", { p0: esc(p.provider), p1: busy ? 'disabled' : '' }) : ''}
                </div>
              </td>
            </tr>
          `;
        }).join('') });

  wrap.querySelectorAll('[data-apply-provider]').forEach((btn) => {
    btn.addEventListener('click', () => triggerApplyUpdate(btn.dataset.applyProvider));
  });
  wrap.querySelectorAll('[data-verify-provider]').forEach((btn) => {
    btn.addEventListener('click', () => triggerVerifyInstalled(btn.dataset.verifyProvider));
  });
  wrap.querySelectorAll('[data-smoke-provider]').forEach((btn) => {
    btn.addEventListener('click', () => triggerSmokePromotion(btn.dataset.smokeProvider));
  });
  wrap.querySelectorAll('[data-repair-provider]').forEach((btn) => {
    btn.addEventListener('click', () => triggerRepairBroken(btn.dataset.repairProvider));
  });
}

async function triggerApplyUpdate(provider) {
  const cmd = cachedUpdatesPayload?.commands?.[provider];
  const pInfo = cachedUpdatesPayload?.updates?.providers?.[provider];
  const isAgy = provider === 'antigravity';
  const targetVersion = pInfo?.latestVersion || undefined;
  const agyWarnHtml = isAgy
    ? tr("ui.147")
    : '';
  const modalPromise = openModal({
    title: tr("ui.148", { p0: provider }),
    confirmLabel: tr("ui.149"),
    confirmClass: 'btn-live',
    disableConfirm: isAgy,
    bodyHtml: tr("ui.150", { p0: esc(provider), p1: esc(provider), p2: esc(cmd?.update || ''), p3: provider === 'codex' ? tr("ui.151") : tr("ui.152"), p4: agyWarnHtml }),
  });
  if (isAgy) {
    const ackBox = $('agy-no-pin-ack');
    if (ackBox) {
      ackBox.addEventListener('change', () => {
        $('modal-confirm').disabled = !ackBox.checked;
      });
    }
  }
  const ok = await modalPromise;
  if (!ok) return;
  showToast(tr("ui.153", { p0: provider }));
  try {
    const res = await fetch('/api/updates/apply', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        confirm: true,
        ...(targetVersion ? { targetVersion } : {}),
        ...(isAgy ? { acknowledgeNoRollbackPin: true } : {}),
      }),
    });
    const data = await res.json();
    if (data.progress) renderUpdateProgress(data.progress);
    if (data.updates) cachedUpdatesPayload.updates = data.updates;
    if (data.catalog) cachedUpdatesPayload.catalog = data.catalog;
    if (data.enabledModelsByProvider) refreshAllRoleModelSelectors(data.enabledModelsByProvider);
    renderUpdatesProviders();
    renderUpdatesModelsTable();
    renderUpdateActionResult(data.result);
    showToast(data.result?.ok ? (data.result?.readyBanner || tr("ui.154", { p0: provider })) : (data.result?.message || data.message || tr("ui.155")), data.result?.ok ? 'ok' : 'err');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function triggerRepairBroken(provider) {
  const pInfo = cachedUpdatesPayload?.updates?.providers?.[provider];
  const rbCmd = pInfo?.rollbackCommand || cachedUpdatesPayload?.commands?.[provider]?.rollback || '';
  const ok = await openModal({
    title: `Bozuk ${provider} kurulumunu onar`,
    confirmLabel: tr("ui.156"),
    confirmClass: 'btn-danger',
    bodyHtml: tr("ui.157", { p0: esc(provider), p1: esc(rbCmd), p2: esc(provider) }),
  });
  if (!ok) return;
  showToast(tr("ui.158", { p0: provider }));
  try {
    const res = await fetch('/api/updates/repair', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, confirm: true }),
    });
    const data = await res.json();
    if (data.progress) renderUpdateProgress(data.progress);
    if (data.updates) cachedUpdatesPayload.updates = data.updates;
    if (data.catalog) cachedUpdatesPayload.catalog = data.catalog;
    if (data.enabledModelsByProvider) refreshAllRoleModelSelectors(data.enabledModelsByProvider);
    renderUpdatesProviders();
    renderUpdatesModelsTable();
    renderUpdateActionResult(data.result);
    showToast(data.result?.ok ? (data.result?.readyBanner || tr("ui.159", { p0: provider })) : (data.result?.message || data.message || tr("ui.160")), data.result?.ok ? 'ok' : 'err');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function triggerVerifyInstalled(provider) {
  const ok = await openModal({
    title: tr("ui.161", { p0: provider }),
    confirmLabel: tr("ui.162"),
    confirmClass: 'btn-primary',
    bodyHtml: tr("ui.163", { p0: esc(provider), p1: provider === 'codex' ? ' ve MXC sandbox uygunluk profilleri (native-workspace, native-ceo, native-review)' : '' }),
  });
  if (!ok) return;
  showToast(tr("ui.164", { p0: provider }));
  try {
    const res = await fetch('/api/updates/verify', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, confirm: true }),
    });
    const data = await res.json();
    if (data.progress) renderUpdateProgress(data.progress);
    if (data.updates) cachedUpdatesPayload.updates = data.updates;
    if (data.catalog) cachedUpdatesPayload.catalog = data.catalog;
    if (data.enabledModelsByProvider) refreshAllRoleModelSelectors(data.enabledModelsByProvider);
    renderUpdatesProviders();
    renderUpdatesModelsTable();
    renderUpdateActionResult(data.result);
    showToast(data.result?.ok ? (data.result?.readyBanner || tr("ui.165", { p0: provider })) : (data.result?.message || data.message || tr("ui.166")), data.result?.ok ? 'ok' : 'err');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function triggerSmokePromotion(provider) {
  const ok = await openModal({
    title: tr("ui.167", { p0: provider }),
    confirmLabel: tr("ui.168"),
    confirmClass: 'btn-live',
    bodyHtml: tr("ui.169", { p0: esc(provider) }),
  });
  if (!ok) return;
  showToast(tr("ui.170", { p0: provider }));
  try {
    const res = await fetch('/api/updates/smoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, confirm: true }),
    });
    const data = await res.json();
    if (data.progress) renderUpdateProgress(data.progress);
    if (data.updates) cachedUpdatesPayload.updates = data.updates;
    if (data.catalog) cachedUpdatesPayload.catalog = data.catalog;
    renderUpdatesProviders();
    renderUpdateActionResult(data.result);
    showToast(data.result?.ok ? (data.result?.readyBanner || tr("ui.171", { p0: provider })) : (data.result?.message || data.message || tr("ui.172")), data.result?.ok ? 'ok' : 'err');
  } catch (err) {
    showToast(err.message, 'err');
  }
}

async function loadUpdatesPanel() {
  try {
    const data = await api('GET', '/api/updates');
    cachedUpdatesPayload = data;
    if (data.activeUpdateProgress) renderUpdateProgress(data.activeUpdateProgress);
    refreshAllRoleModelSelectors(data.enabledModelsByProvider);
    renderUpdatesProviders();
    renderUpdatesModelsTable();
  } catch (err) {
    $('upd-providers-wrap').innerHTML = `<div class="alert-box alert-err">${esc(err.message)}</div>`;
  }
}

$('upd-models-filter').addEventListener('change', renderUpdatesModelsTable);

$('btn-upd-check').addEventListener('click', async () => {
  showToast(tr("ui.173"));
  try {
    const res = await api('POST', '/api/updates/check', {});
    cachedUpdatesPayload = {
      ...(cachedUpdatesPayload || {}),
      updates: res.updates,
      catalog: res.catalog,
      enabledModelsByProvider: res.enabledModelsByProvider,
    };
    refreshAllRoleModelSelectors(res.enabledModelsByProvider);
    renderUpdatesProviders();
    renderUpdatesModelsTable();
    showToast(tr("ui.174"));
  } catch (err) {
    showToast(err.message, 'err');
  }
});

$('btn-add-model').addEventListener('click', async () => {
  const provider = $('add-model-provider').value;
  const model = $('add-model-id').value.trim();
  const effortsRaw = $('add-model-efforts').value.trim();
  if (!model) {
    showToast(tr("ui.175"), 'err');
    return;
  }
  try {
    const res = await api('POST', '/api/models/add', {
      provider,
      model,
      ...(effortsRaw ? { efforts: effortsRaw } : {}),
    });
    $('add-model-id').value = '';
    $('add-model-efforts').value = '';
    if (cachedUpdatesPayload) cachedUpdatesPayload.catalog = res.catalog;
    refreshAllRoleModelSelectors(res.enabledModelsByProvider);
    renderUpdatesModelsTable();
    showToast(`Model eklendi: ${provider}/${model}`);
  } catch (err) {
    showToast(err.message, 'err');
  }
});

// ---------- SSE connection ----------
function connectSse() {
  const dot = $('sse-dot');
  const label = $('sse-status');
  const es = new EventSource('/api/events');

  es.onopen = () => {
    dot.className = 'sse-dot ok';
    label.textContent = tr("ui.176");
  };
  es.onerror = () => {
    dot.className = 'sse-dot err';
    label.textContent = tr("ui.177");
  };

  es.addEventListener('snapshot', (e) => {
    const data = JSON.parse(e.data);
    renderLiveRun(data.activeRun || null);
    if (typeof data.queueCount === 'number') updateQueueBadge(data.queueCount);
    if (data.activeUpdateProgress) {
      renderUpdateProgress(data.activeUpdateProgress);
      if (activePanel === 'updates') renderUpdatesProviders();
    }
  });
  es.addEventListener('run_started', (e) => {
    const data = JSON.parse(e.data);
    renderLiveRun(data.activeRun);
  });
  es.addEventListener('progress', (e) => {
    const data = JSON.parse(e.data);
    renderLiveRun(data.activeRun);
  });
  es.addEventListener('run_finished', (e) => {
    const data = JSON.parse(e.data);
    renderLiveRun(data.activeRun);
    if (activePanel === 'runs') loadRuns();
    if (activePanel === 'overnight-reports') loadOvernightReports();
  });
  es.addEventListener('queue_updated', (e) => {
    const data = JSON.parse(e.data);
    renderQueue(data.items || []);
  });
  es.addEventListener('schedule_updated', (e) => {
    const data = JSON.parse(e.data);
    if (data.schedule) renderSchedule(data.schedule);
  });
  es.addEventListener('run_applied', () => {
    if (activePanel === 'runs') loadRuns();
  });
  es.addEventListener('language_changed', () => {
    void loadI18nCatalog();
  });
  es.addEventListener('update_progress', (e) => {
    const data = JSON.parse(e.data);
    if (data.progress) {
      renderUpdateProgress(data.progress);
      if (activePanel === 'updates') renderUpdatesProviders();
    }
  });
  es.addEventListener('update_finished', (e) => {
    const data = JSON.parse(e.data);
    if (data.progress) {
      renderUpdateProgress(data.progress);
      if (activePanel === 'updates') renderUpdatesProviders();
    }
  });
  es.addEventListener('updates_changed', (e) => {
    const data = JSON.parse(e.data);
    if (data.enabledModelsByProvider) refreshAllRoleModelSelectors(data.enabledModelsByProvider);
    if (cachedUpdatesPayload) {
      if (data.updates) cachedUpdatesPayload.updates = data.updates;
      if (data.catalog) cachedUpdatesPayload.catalog = data.catalog;
    }
    if (data.updates) updateNavUpdatesBadge(data.updates);
    if (activePanel === 'updates') {
      renderUpdatesProviders();
      renderUpdatesModelsTable();
    }
  });
}

// ---------- Windows autostart setting ----------
async function loadAutostartSetting() {
  const cb = $('setting-autostart');
  const note = $('setting-autostart-note');
  if (!cb) return;
  try {
    const res = await api('GET', '/api/settings/autostart');
    cb.disabled = !res.supported;
    cb.checked = res.enabled === true;
    if (!res.supported && note) note.textContent = tr("ui.178");
  } catch {/* ignore */}
}

const autostartCb = $('setting-autostart');
if (autostartCb) {
  autostartCb.addEventListener('change', async () => {
    const desired = autostartCb.checked;
    try {
      const res = await api('POST', '/api/settings/autostart', { confirm: true, enabled: desired });
      autostartCb.checked = res.enabled === true;
      showToast(res.enabled ? tr("ui.179") : tr("ui.180"));
    } catch (err) {
      autostartCb.checked = !desired;
      showToast(err.message, 'err');
    }
  });
}

// ---------- Initial boot ----------
async function init() {
  try {
    const st = await api('GET', '/api/state');
    renderRecentChips(st.recentProjects, st.fixtureHint);
    updateQueueBadge(st.queueCount || 0);
    renderLiveRun(st.activeRun || null);
    refreshAllRoleModelSelectors(st.enabledModelsByProvider || {});
    void loadAutostartSetting();
  } catch (err) {
    showToast(err.message, 'err');
  }
  connectSse();
}

init();
