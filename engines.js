'use strict';
// Только два движка под голосовой поиск в киосках:
//   gigaam-v3 — GigaAM v3 (Sber), offline NeMo CTC, точность + устойчивость к шуму
//   t-one     — T-one (T-Bank), online (потоковый) CTC, live-partial, устойчив к плохому каналу
// + GTCRN denoiser под плохой микрофон в корпусе.
const fs = require('fs');
const path = require('path');

let sherpa = null;
let sherpaError = null;
try {
  sherpa = require('sherpa-onnx');
} catch (e) {
  sherpaError = e.message;
}

// Явный override пути к моделям (для worker-потока, где process.resourcesPath недоступен).
let MODELS_OVERRIDE = null;
function setModelsDir(d) { MODELS_OVERRIDE = d || null; }

// Папка с моделями: override → рядом с приложением (dev) → resources (упакованное).
function modelsDir() {
  if (MODELS_OVERRIDE) return MODELS_OVERRIDE;
  const candidates = [
    path.join(__dirname, 'models'),
    process.resourcesPath ? path.join(process.resourcesPath, 'models') : null,
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

const SPECS = {
  'gigaam-v3': {
    name: 'GigaAM-v3 (RU) — пакетный, точность',
    kind: 'offline',
    match: (n) => n.includes('giga') && n.includes('v3'),
  },
  't-one': {
    name: 'T-one (RU) — потоковый (live)',
    kind: 'online',
    match: (n) => n.includes('t-one') || n.includes('tone'),
  },
};

function findDir(id) {
  const dir = modelsDir();
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return null;
  }
  const spec = SPECS[id];
  const hit = names.find((n) => spec.match(n.toLowerCase()));
  return hit ? path.join(dir, hit) : null;
}

function onnxIn(dir) {
  return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.onnx'));
}
function pick(files, ...needles) {
  return files.find((f) => needles.every((n) => f.toLowerCase().includes(n)));
}

function listEngines() {
  const engines = Object.keys(SPECS).map((id) => {
    const dir = findDir(id);
    return {
      id,
      name: SPECS[id].name,
      kind: SPECS[id].kind,
      dir,
      available: !!sherpa && !!dir && !!fs.existsSync(path.join(dir, 'tokens.txt')),
    };
  });
  return {
    sherpaLoaded: !!sherpa,
    sherpaError,
    modelsDir: modelsDir(),
    engines,
  };
}

function createSession(id, settings = {}) {
  if (!sherpa) throw new Error('sherpa-onnx не загружен: ' + sherpaError);
  const dir = findDir(id);
  if (!dir) throw new Error('Модель «' + id + '» не найдена в ' + modelsDir());
  const tokens = path.join(dir, 'tokens.txt');
  if (!fs.existsSync(tokens)) throw new Error('Нет tokens.txt в ' + dir);

  const files = onnxIn(dir);
  const numThreads = settings.numThreads || 4;

  if (id === 't-one') {
    const model = pick(files, 'model') || files[0];
    const t = settings.tone || {};
    const config = {
      modelConfig: {
        toneCtc: { model: path.join(dir, model) },
        tokens,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
      enableEndpoint: t.enableEndpoint ? 1 : 0,
      rule1MinTrailingSilence: t.rule1MinTrailingSilence ?? 2.4,
      rule2MinTrailingSilence: t.rule2MinTrailingSilence ?? 0.8,
      rule3MinUtteranceLength: t.rule3MinUtteranceLength ?? 20,
    };
    const recognizer = sherpa.createOnlineRecognizer(config);
    let stream = recognizer.createStream();
    return {
      kind: 'online',
      feed(samples) {
        stream.acceptWaveform(16000, samples);
        while (recognizer.isReady(stream)) recognizer.decode(stream);
        let partial = '';
        try { partial = recognizer.getResult(stream).text || ''; } catch {}
        let endpoint = false;
        try { endpoint = recognizer.isEndpoint(stream); } catch {}
        return { partial, endpoint };
      },
      finalize() {
        const tail = new Float32Array(Math.round(16000 * 0.4));
        stream.acceptWaveform(16000, tail);
        while (recognizer.isReady(stream)) recognizer.decode(stream);
        let text = '';
        try { text = recognizer.getResult(stream).text || ''; } catch {}
        try { recognizer.reset(stream); } catch {}
        return text;
      },
      // Прогнать весь буфер (напр. очищенный шумодавом) свежим потоком.
      decodeFull(samples) {
        const s = recognizer.createStream();
        s.acceptWaveform(16000, samples);
        const tail = new Float32Array(Math.round(16000 * 0.4));
        s.acceptWaveform(16000, tail);
        while (recognizer.isReady(s)) recognizer.decode(s);
        let text = '';
        try { text = recognizer.getResult(s).text || ''; } catch {}
        try { s.free && s.free(); } catch {}
        try { recognizer.reset(stream); } catch {}
        return text;
      },
      free() {
        try { stream.free && stream.free(); } catch {}
        try { recognizer.free && recognizer.free(); } catch {}
      },
    };
  }

  // gigaam-v3 — offline. CTC (model.onnx) или transducer (encoder/decoder/joiner).
  const enc = pick(files, 'encoder'), dec = pick(files, 'decoder'), joi = pick(files, 'joiner');
  const modelConfig = { tokens, numThreads, provider: 'cpu', debug: 0 };
  if (enc && dec && joi) {
    modelConfig.transducer = {
      encoder: path.join(dir, enc), decoder: path.join(dir, dec), joiner: path.join(dir, joi),
    };
  } else {
    const model = pick(files, 'model') || files[0];
    modelConfig.nemoCtc = { model: path.join(dir, model) };
  }
  const recognizer = sherpa.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig,
  });
  return {
    kind: 'offline',
    decode(samples) {
      const stream = recognizer.createStream();
      stream.acceptWaveform(16000, samples);
      recognizer.decode(stream);
      let text = '';
      try { text = recognizer.getResult(stream).text || ''; } catch {}
      try { stream.free && stream.free(); } catch {}
      return text;
    },
    free() {
      try { recognizer.free && recognizer.free(); } catch {}
    },
  };
}

module.exports = { listEngines, createSession, setModelsDir, modelsDir };
