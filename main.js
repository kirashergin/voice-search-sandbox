'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const engines = require('./engines');

let win = null;
let worker = null;
let sessionKind = null;
let buf = []; // все входящие Float32-чанки записи
const INTERIM_WINDOW_SEC = 12; // ограничение окна псевдо-realtime, чтобы не зависало на длинном

// ---- worker пул запросов ----
let reqSeq = 0;
const pending = new Map();
function startWorker() {
  worker = new Worker(path.join(__dirname, 'asr-worker.js'), {
    workerData: { modelsDir: engines.modelsDir() },
  });
  worker.on('message', (m) => {
    if (m.type === 'partial') {
      if (win && !win.isDestroyed()) win.webContents.send('result:partial', { text: m.text, endpoint: m.endpoint });
    } else if (m.type === 'done' || m.type === 'selected') {
      const p = pending.get(m.reqId); if (p) { pending.delete(m.reqId); p.resolve(m); }
    } else if (m.type === 'error') {
      const p = pending.get(m.reqId); if (p) { pending.delete(m.reqId); p.reject(new Error(m.error)); }
      else log('worker: ' + m.error);
    }
  });
  worker.on('error', (e) => log('worker error: ' + e.message));
}
function call(type, payload = {}, transfer) {
  const reqId = ++reqSeq;
  return new Promise((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    worker.postMessage({ type, reqId, ...payload }, transfer || []);
  });
}
function post(type, payload = {}, transfer) {
  worker.postMessage({ type, ...payload }, transfer || []);
}

// ---------- настройки ----------
function defaultsPath() {
  const a = path.join(__dirname, 'settings.default.json');
  if (fs.existsSync(a)) return a;
  return path.join(process.resourcesPath || __dirname, 'settings.default.json');
}
function userSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}
function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k])) {
      out[k] = deepMerge(base[k] || {}, over[k]);
    } else {
      out[k] = over[k];
    }
  }
  return out;
}
let settings = {};
function loadSettings() {
  let def = {};
  try { def = JSON.parse(fs.readFileSync(defaultsPath(), 'utf8')); } catch {}
  let usr = {};
  try { usr = JSON.parse(fs.readFileSync(userSettingsPath(), 'utf8')); } catch {}
  settings = deepMerge(def, usr);
  return settings;
}
function saveSettings() {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(userSettingsPath(), JSON.stringify(settings, null, 2));
  } catch (e) { log('save settings: ' + e.message); }
}

function log(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('engine:log', msg);
}

// ---------- сессия (в воркере) ----------
async function selectEngine(id) {
  buf = [];
  const t0 = performance.now();
  const r = await call('select', { id, settings });
  sessionKind = r.kind;
  settings.engine = id;
  const ms = Math.round(performance.now() - t0);
  log(`Движок «${id}» (${sessionKind}) загружен за ${ms} мс`);
  return { kind: sessionKind, loadMs: ms };
}

function concatBuf() {
  let n = 0; for (const c of buf) n += c.length;
  const all = new Float32Array(n); let off = 0;
  for (const c of buf) { all.set(c, off); off += c.length; }
  return all;
}

// ---------- окно ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1080, height: 860, backgroundColor: '#0f1216',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  // Разрешаем доступ к микрофону (в упакованном Electron иначе getUserMedia молча отклоняется)
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media' || permission === 'audioCapture' ? true : false);
  });
  if (ses.setPermissionCheckHandler) {
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'media' || permission === 'audioCapture');
  }

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// ---------- IPC ----------
ipcMain.handle('engines:list', () => engines.listEngines());
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', async (_e, patch) => {
  const prevEngine = settings.engine;
  const prevThreads = settings.numThreads;
  const prevTone = JSON.stringify(settings.tone);
  settings = deepMerge(settings, patch || {});
  saveSettings();
  // пересоздаём сессию, если изменились движок/потоки/endpoint
  const needRebuild = settings.engine !== prevEngine
    || settings.numThreads !== prevThreads
    || JSON.stringify(settings.tone) !== prevTone;
  if (needRebuild && sessionKind) {
    try { await selectEngine(settings.engine); } catch (e) { log('rebuild: ' + e.message); }
  }
  return settings;
});
ipcMain.handle('engine:select', (_e, { id }) => selectEngine(id));

ipcMain.on('audio:chunk', (_e, samples) => {
  if (!worker) return;
  const arr = samples instanceof Float32Array ? samples : new Float32Array(samples);
  buf.push(arr);
  if (sessionKind === 'online') post('feed', { samples: arr }); // распознавание в воркере, main не блокируется
});

ipcMain.handle('audio:start', () => { buf = []; return true; });

// Псевдо-realtime для offline-движка (GigaAM): декод ПОСЛЕДНЕГО ОКНА, а не всего буфера.
ipcMain.handle('audio:interim', async () => {
  if (!worker || sessionKind !== 'offline' || !buf.length) return { text: '' };
  const all = concatBuf();
  const maxLen = INTERIM_WINDOW_SEC * 16000;
  const wnd = all.length > maxLen ? all.subarray(all.length - maxLen).slice(0) : all;
  try { const r = await call('interim', { samples: wnd }); return { text: r.text }; }
  catch (e) { log('interim: ' + e.message); return { text: '' }; }
});

ipcMain.handle('audio:stop', async () => {
  if (!worker) return { text: '', latencyMs: 0, kind: sessionKind };
  const all = concatBuf();
  buf = [];
  const audioSeconds = Number((all.length / 16000).toFixed(2));
  if (all.length === 0) log('⚠ нет аудио (0 сэмплов) — проверь микрофон/разрешение или загрузи файл');
  else log(`Аудио на распознавание: ${audioSeconds} c (${all.length} сэмплов)`);
  const t0 = performance.now();
  let text = '';
  try {
    const r = await call('final', sessionKind === 'offline' ? { samples: all } : {});
    text = r.text || '';
  } catch (err) { log('decode: ' + err.message); }
  return { text, kind: sessionKind, audioSeconds, latencyMs: Math.round(performance.now() - t0) };
});

// ---------- старт ----------
app.whenReady().then(() => {
  loadSettings();
  startWorker();
  createWindow();
  // автозагрузка выбранного движка, если доступен
  win.webContents.once('did-finish-load', async () => {
    const info = engines.listEngines();
    const wanted = info.engines.find((e) => e.id === settings.engine && e.available)
      || info.engines.find((e) => e.available);
    win.webContents.send('ready', { info, settings });
    if (wanted) { try { await selectEngine(wanted.id); } catch (e) { log(e.message); } }
  });
});
app.on('window-all-closed', () => { if (worker) worker.terminate(); if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
