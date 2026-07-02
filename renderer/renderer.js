'use strict';
const $ = (id) => document.getElementById(id);

let S = null; // текущие настройки
let ac = null, mediaStream = null;
let srcNode, hpNode, gainNode, compNode, workletNode, sinkNode;
let recording = false, currentKind = null;
let recordBuf = [], batch = [], batchLen = 0;
const SEND_16K = 3200; // ~200 мс
let lastWav16k = null;
let selectedMic = ''; // deviceId выбранного микрофона ('' = по умолчанию)
let interimTimer = null;

function log(m) { const el = $('logs'); el.textContent += m + '\n'; el.scrollTop = el.scrollHeight; }

// ---------- ресемплинг ----------
function resampleTo16k(data, inRate) {
  if (inRate === 16000) return data.slice(0);
  const ratio = inRate / 16000, outLen = Math.round(data.length / ratio), out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio, i0 = Math.floor(pos), i1 = Math.min(i0 + 1, data.length - 1), f = pos - i0;
    out[i] = data[i0] * (1 - f) + data[i1] * f;
  }
  return out;
}

// ---------- аудио-граф ----------
async function ensureAudio() {
  const fe = S.frontend;
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  const audio = {
    channelCount: 1,
    noiseSuppression: fe.browserNoiseSuppression,
    autoGainControl: fe.browserAutoGainControl,
    echoCancellation: fe.browserEchoCancellation,
  };
  if (selectedMic) audio.deviceId = { exact: selectedMic };
  mediaStream = await navigator.mediaDevices.getUserMedia({ audio });
  if (!ac) {
    // НЕ форсируем 16 кГц: живой микрофон в Chromium/Electron при этом часто отдаёт тишину.
    // Берём родную частоту, а в 16 кГц пересэмплируем кадры (см. onFrame / resampleTo16k).
    ac = new AudioContext();
    await ac.audioWorklet.addModule('capture-worklet.js');
    log('AudioContext sampleRate = ' + ac.sampleRate + ' Гц (кадры → 16 кГц ресемплом)');
  }
  for (const n of [srcNode, hpNode, gainNode, compNode, workletNode, sinkNode]) { if (n) try { n.disconnect(); } catch {} }

  srcNode = ac.createMediaStreamSource(mediaStream);
  hpNode = ac.createBiquadFilter(); hpNode.type = 'highpass'; hpNode.frequency.value = fe.highpassHz || 0;
  gainNode = ac.createGain(); gainNode.gain.value = fe.gain || 1;
  workletNode = new AudioWorkletNode(ac, 'capture-processor');
  workletNode.port.onmessage = (e) => onFrame(e.data);
  sinkNode = ac.createGain(); sinkNode.gain.value = 0;

  let node = srcNode.connect(hpNode);
  if (fe.compressor) {
    compNode = ac.createDynamicsCompressor();
    node = node.connect(compNode);
  } else { compNode = null; }
  node.connect(gainNode).connect(workletNode).connect(sinkNode).connect(ac.destination);
  if (ac.state === 'suspended') await ac.resume();
}

let micLevel = 0; // сглаженный уровень для анимации
function onFrame(frame) {
  let sum = 0; for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / frame.length);
  // быстрая атака / медленный спад — плавная VU-анимация без дёрганья
  micLevel = rms > micLevel ? micLevel * 0.4 + rms * 0.6 : micLevel * 0.88 + rms * 0.12;
  if (!recording) return;
  recordBuf.push(frame);
  const r = resampleTo16k(frame, ac.sampleRate);
  batch.push(r); batchLen += r.length;
  if (batchLen >= SEND_16K) flushBatch();
}
function flushBatch() {
  if (!batchLen) return;
  const out = new Float32Array(batchLen); let off = 0;
  for (const c of batch) { out.set(c, off); off += c.length; }
  batch = []; batchLen = 0;
  window.asr.sendChunk(out);
}

async function startRec() {
  if (!ac) await ensureAudio();
  if (ac.state === 'suspended') await ac.resume();
  recordBuf = []; batch = []; batchLen = 0;
  $('partial').textContent = '';
  await window.asr.start();
  recording = true;
  $('talk').classList.add('rec'); $('talk').textContent = '■ Стоп';
  // псевдо-realtime для offline-движка (GigaAM): периодический промежуточный декод
  if (currentKind === 'offline' && S.offlineRealtime) {
    const ms = Math.max(250, S.offlineInterimMs || 500);
    let busy = false;
    interimTimer = setInterval(async () => {
      if (busy || !recording) return;
      busy = true;
      try { await window.asr.interim(); } finally { busy = false; }
    }, ms);
  }
}
async function stopRec() {
  recording = false; flushBatch();
  if (interimTimer) { clearInterval(interimTimer); interimTimer = null; }
  $('talk').classList.remove('rec'); $('talk').textContent = '🎤 Говорить';
  const res = await window.asr.stop();
  addFinal(res);
  const raw = concatFloat(recordBuf);
  lastWav16k = resampleTo16k(raw, ac ? ac.sampleRate : 16000);
  $('save').disabled = lastWav16k.length === 0;
  setPlayback(lastWav16k, 'запись с микрофона');
}
function concatFloat(chunks) {
  let n = 0; for (const c of chunks) n += c.length;
  const out = new Float32Array(n); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

// ---------- подгон под каталог ----------
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i), cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
function bestMatches(text) {
  if (!S.kiosk || !S.kiosk.vocabularyMatch) return [];
  const q = (text || '').toLowerCase().trim();
  if (!q) return [];
  const items = (S.kiosk.vocabulary || []).map((v) => String(v).trim()).filter(Boolean);
  const scored = items.map((v) => {
    const d = lev(q, v.toLowerCase());
    const sim = 1 - d / Math.max(q.length, v.length);
    return { v, sim };
  }).sort((a, b) => b.sim - a.sim);
  return scored.slice(0, S.kiosk.maxMatches || 3);
}

function addFinal(res) {
  const div = document.createElement('div');
  div.className = 'final';
  const meta = res.kind === 'offline'
    ? `пакетный · ${res.latencyMs} мс · аудио ${res.audioSeconds ?? '?'} c`
    : `потоковый · финал ${res.latencyMs} мс · аудио ${res.audioSeconds ?? '?'} c`;
  div.innerHTML = '<div class="txt"></div><div class="match"></div><div class="meta"></div>';
  div.querySelector('.txt').textContent = res.text || '(пусто)';
  div.querySelector('.meta').textContent = meta;
  const matches = bestMatches(res.text);
  if (matches.length) {
    div.querySelector('.match').textContent = '→ ' + matches.map((m) => `${m.v} (${(m.sim * 100) | 0}%)`).join('  ·  ');
  }
  $('finals').prepend(div);
}

// ---------- WAV ----------
function wavBlob(pcm) {
  const buf = new ArrayBuffer(44 + pcm.length * 2), view = new DataView(buf);
  const wr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); wr(8, 'WAVE');
  wr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  wr(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  let o = 44;
  for (let i = 0; i < pcm.length; i++) { let s = Math.max(-1, Math.min(1, pcm[i])); view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2; }
  return new Blob([buf], { type: 'audio/wav' });
}
let playUrl = null;
function setPlayback(pcm, label) {
  if (!pcm || !pcm.length) return;
  if (playUrl) URL.revokeObjectURL(playUrl);
  playUrl = URL.createObjectURL(wavBlob(pcm));
  const p = $('player'); p.src = playUrl; p.style.display = 'block';
  // средний уровень — сразу видно, тишина ли это
  let sum = 0; for (let i = 0; i < pcm.length; i++) sum += Math.abs(pcm[i]);
  const avg = sum / pcm.length;
  $('playHint').textContent = `${label}: ${(pcm.length / 16000).toFixed(2)} c, средний уровень ${avg.toFixed(4)}` + (avg < 0.002 ? ' — почти тишина! проверь микрофон/устройство' : '');
}
function saveWav() {
  if (!lastWav16k || !lastWav16k.length) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(wavBlob(lastWav16k));
  a.download = 'kiosk-mic-' + Date.now() + '.wav';
  a.click();
}

// ---------- настройки UI ----------
let saveTimer = null;
function patch(p) {
  S = deepMerge(S, p);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.asr.setSettings(p), 150);
}
function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k])) out[k] = deepMerge(base[k] || {}, over[k]);
    else out[k] = over[k];
  }
  return out;
}

function bindUI() {
  const fe = S.frontend;
  $('ns').checked = fe.browserNoiseSuppression;
  $('agc').checked = fe.browserAutoGainControl;
  $('ec').checked = fe.browserEchoCancellation;
  $('comp').checked = fe.compressor;
  $('hp').value = fe.highpassHz; $('hpVal').textContent = fe.highpassHz + ' Гц';
  $('gain').value = fe.gain; $('gainVal').textContent = '×' + fe.gain;
  $('rt').checked = !!S.offlineRealtime;
  $('threads').value = S.numThreads; $('thrVal').textContent = S.numThreads;
  $('r2').value = S.tone.rule2MinTrailingSilence; $('r2Val').textContent = S.tone.rule2MinTrailingSilence + ' с';
  $('vocabOn').checked = S.kiosk.vocabularyMatch;
  $('vocab').value = (S.kiosk.vocabulary || []).join('\n');

  // граф-влияющие (пересоздают аудио)
  for (const [id, key] of [['ns', 'browserNoiseSuppression'], ['agc', 'browserAutoGainControl'], ['ec', 'browserEchoCancellation'], ['comp', 'compressor']]) {
    $(id).addEventListener('change', () => { patch({ frontend: { [key]: $(id).checked } }); if (ac) ensureAudio().catch((e) => log('mic: ' + e.message)); });
  }
  // live-параметры графа
  $('hp').addEventListener('input', () => { const v = +$('hp').value; $('hpVal').textContent = v + ' Гц'; if (hpNode) hpNode.frequency.value = v; patch({ frontend: { highpassHz: v } }); });
  $('gain').addEventListener('input', () => { const v = +$('gain').value; $('gainVal').textContent = '×' + v; if (gainNode) gainNode.gain.value = v; patch({ frontend: { gain: v } }); });
  // движок
  $('rt').addEventListener('change', () => patch({ offlineRealtime: $('rt').checked }));
  $('threads').addEventListener('input', () => { const v = +$('threads').value; $('thrVal').textContent = v; patch({ numThreads: v }); });
  $('r2').addEventListener('input', () => { const v = +$('r2').value; $('r2Val').textContent = v + ' с'; patch({ tone: { rule2MinTrailingSilence: v } }); });
  // каталог
  $('vocabOn').addEventListener('change', () => patch({ kiosk: { vocabularyMatch: $('vocabOn').checked } }));
  $('vocab').addEventListener('input', () => patch({ kiosk: { vocabulary: $('vocab').value.split('\n').map((s) => s.trim()).filter(Boolean) } }));
}

// ---------- плавная отрисовка индикаторов (60 fps) ----------
function renderMeters() {
  const pct = Math.min(100, micLevel * 320);
  const m = $('meter'); if (m) m.style.width = pct + '%';
  const mm = $('micMeter'); if (mm) mm.style.width = pct + '%';
  const on = micLevel > 0.006;
  const dot = $('micDot'); if (dot) dot.classList.toggle('on', on);
  const st = $('micState');
  if (st) { st.textContent = on ? 'звук идёт' : 'нет сигнала'; st.style.color = on ? '#3ecf8e' : '#7f8a9c'; }
  requestAnimationFrame(renderMeters);
}

// ---------- выбор микрофона ----------
async function populateMics() {
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const mics = devices.filter((d) => d.kind === 'audioinput');
  const sel = $('mic');
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = ''; def.textContent = 'По умолчанию';
  sel.appendChild(def);
  mics.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || ('Микрофон ' + (i + 1));
    sel.appendChild(o);
  });
  sel.value = selectedMic;
}

// ---------- распознавание из файла ----------
async function recognizeSamples(samples16k, label) {
  if (!currentKind) { log('Сначала выбери движок'); return; }
  $('partial').textContent = '';
  await window.asr.start();
  for (let i = 0; i < samples16k.length; i += SEND_16K) {
    window.asr.sendChunk(samples16k.slice(i, i + SEND_16K));
  }
  const res = await window.asr.stop();
  res.source = label;
  addFinal(res);
  lastWav16k = samples16k;
  $('save').disabled = samples16k.length === 0;
}
async function handleFile(file) {
  if (!file) return;
  try {
    const arr = await file.arrayBuffer();
    // отдельный контекст для декода — НЕ зависит от микрофона/разрешения
    const dctx = new AudioContext({ sampleRate: 16000 });
    const audioBuf = await dctx.decodeAudioData(arr);
    let data = audioBuf.getChannelData(0);
    if (audioBuf.sampleRate !== 16000) data = resampleTo16k(data, audioBuf.sampleRate);
    data = data.slice(0);
    dctx.close();
    log(`Файл «${file.name}»: ${(data.length / 16000).toFixed(2)} c → распознаю`);
    setPlayback(data, 'файл ' + file.name);
    await recognizeSamples(data, 'файл: ' + file.name);
  } catch (e) { log('Ошибка файла: ' + e.message); }
}

// ---------- каталог: JSON ----------
function exportVocab() {
  const data = { vocabulary: (S.kiosk.vocabulary || []) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = 'catalog.json';
  a.click();
}
async function importVocab(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const j = JSON.parse(text);
    const list = Array.isArray(j) ? j : (j.vocabulary || j.items || []);
    const clean = list.map((s) => String(s).trim()).filter(Boolean);
    S = deepMerge(S, { kiosk: { vocabulary: clean } });
    $('vocab').value = clean.join('\n');
    window.asr.setSettings({ kiosk: { vocabulary: clean } });
    log(`Импортирован каталог: ${clean.length} позиций`);
  } catch (e) { log('Ошибка импорта JSON: ' + e.message); }
}

// ---------- init ----------
async function init() {
  window.asr.onLog((m) => log(m));
  window.asr.onPartial((d) => { $('partial').textContent = d.text; });

  S = await window.asr.getSettings();
  bindUI();

  const info = await window.asr.listEngines();
  if (!info.sherpaLoaded) log('⚠ sherpa-onnx не загружен: ' + (info.sherpaError || ''));
  const sel = $('engine'); sel.innerHTML = '';
  for (const e of info.engines) {
    const opt = document.createElement('option');
    opt.value = e.id; opt.textContent = e.name + (e.available ? '' : ' [нет модели]');
    opt.disabled = !e.available; opt.dataset.kind = e.kind;
    sel.appendChild(opt);
  }
  const avail = info.engines.find((e) => e.id === S.engine && e.available) || info.engines.find((e) => e.available);
  if (avail) sel.value = avail.id;

  const applyEngine = async () => {
    const opt = sel.selectedOptions[0];
    if (!opt || opt.disabled) { $('talk').disabled = true; return; }
    $('engineInfo').textContent = opt.dataset.kind === 'online' ? 'потоковый (live), без интернета' : 'пакетный, без интернета';
    try { const r = await window.asr.selectEngine(sel.value); currentKind = r.kind; patch({ engine: sel.value }); $('talk').disabled = false; $('fileBtn').disabled = false; }
    catch (err) { log('движок: ' + err.message); $('talk').disabled = true; $('fileBtn').disabled = true; }
  };
  sel.addEventListener('change', applyEngine);
  if (avail) await applyEngine();

  $('talk').addEventListener('click', () => (recording ? stopRec() : startRec()));
  $('save').addEventListener('click', saveWav);

  // микрофон
  $('mic').addEventListener('change', () => {
    selectedMic = $('mic').value;
    ensureAudio().then(populateMics).catch((e) => log('mic: ' + e.message));
  });
  navigator.mediaDevices.addEventListener('devicechange', () => populateMics());

  // файл
  $('fileBtn').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });

  // каталог JSON
  $('vocabExport').addEventListener('click', exportVocab);
  $('vocabImport').addEventListener('click', () => $('vocabFile').click());
  $('vocabFile').addEventListener('change', (e) => { importVocab(e.target.files[0]); e.target.value = ''; });

  // прогрев микрофона + список устройств (метки доступны после разрешения)
  ensureAudio().then(populateMics).catch((e) => log('Нет доступа к микрофону: ' + e.message));
  requestAnimationFrame(renderMeters);
}
init();
