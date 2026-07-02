'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { performance } = require('perf_hooks');
const engines = require('./engines');

let win = null;
let session = null;
let sessionKind = null;
let buf = []; // все входящие Float32-чанки записи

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

// ---------- сессия ----------
function freeSession() {
  if (session) { try { session.free(); } catch {} }
  session = null; sessionKind = null; buf = [];
}
function selectEngine(id) {
  freeSession();
  const t0 = performance.now();
  session = engines.createSession(id, settings);
  sessionKind = session.kind;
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
ipcMain.handle('settings:set', (_e, patch) => {
  const prevEngine = settings.engine;
  const prevThreads = settings.numThreads;
  const prevTone = JSON.stringify(settings.tone);
  settings = deepMerge(settings, patch || {});
  saveSettings();
  // пересоздаём сессию, если изменились потоки/endpoint
  if (session && (settings.numThreads !== prevThreads || JSON.stringify(settings.tone) !== prevTone)) {
    try { selectEngine(settings.engine); } catch (e) { log('rebuild: ' + e.message); }
  }
  if (settings.engine !== prevEngine) {
    try { selectEngine(settings.engine); } catch (e) { log('select: ' + e.message); }
  }
  return settings;
});
ipcMain.handle('engine:select', (_e, { id }) => selectEngine(id));

ipcMain.on('audio:chunk', (_e, samples) => {
  if (!session) return;
  const arr = samples instanceof Float32Array ? samples : new Float32Array(samples);
  buf.push(arr);
  if (sessionKind === 'online') {
    try {
      const { partial, endpoint } = session.feed(arr);
      win.webContents.send('result:partial', { text: partial, endpoint });
    } catch (err) { log('online feed: ' + err.message); }
  }
});

ipcMain.handle('audio:start', () => { buf = []; return true; });

// Псевдо-realtime для offline-движка (GigaAM): декод накопленного буфера «на лету».
ipcMain.handle('audio:interim', () => {
  if (!session || sessionKind !== 'offline' || !buf.length) return { text: '' };
  const all = concatBuf();
  let text = '';
  try { text = session.decode(all); } catch (err) { log('interim: ' + err.message); }
  win.webContents.send('result:partial', { text });
  return { text };
});

ipcMain.handle('audio:stop', () => {
  if (!session) return { text: '', latencyMs: 0, kind: sessionKind };
  const all = concatBuf();
  buf = [];
  const audioSeconds = Number((all.length / 16000).toFixed(2));
  if (all.length === 0) log('⚠ нет аудио (0 сэмплов) — проверь микрофон/разрешение или загрузи файл');
  else log(`Аудио на распознавание: ${audioSeconds} c (${all.length} сэмплов)`);
  const t0 = performance.now();
  let text = '';
  try {
    if (sessionKind === 'offline') text = session.decode(all);
    else text = session.finalize();
  } catch (err) { log('decode: ' + err.message); }
  return {
    text, kind: sessionKind, audioSeconds,
    latencyMs: Math.round(performance.now() - t0),
  };
});

// ---------- старт ----------
app.whenReady().then(() => {
  loadSettings();
  createWindow();
  // автозагрузка выбранного движка, если доступен
  win.webContents.once('did-finish-load', () => {
    const info = engines.listEngines();
    const wanted = info.engines.find((e) => e.id === settings.engine && e.available)
      || info.engines.find((e) => e.available);
    if (wanted) { try { selectEngine(wanted.id); } catch (e) { log(e.message); } }
    win.webContents.send('ready', { info, settings });
  });
});
app.on('window-all-closed', () => { freeSession(); if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
