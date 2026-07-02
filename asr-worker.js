'use strict';
// Распознавание в отдельном потоке — чтобы декод (особенно длинного аудио)
// не блокировал main-процесс и UI. Общается с main через worker_threads.
const { parentPort, workerData } = require('worker_threads');
const engines = require('./engines');

// путь к моделям передаёт main (в worker process.resourcesPath может быть недоступен)
if (workerData && workerData.modelsDir) engines.setModelsDir(workerData.modelsDir);

let session = null;
let kind = null;

parentPort.on('message', (msg) => {
  try {
    switch (msg.type) {
      case 'select': {
        if (session) { try { session.free(); } catch {} }
        session = engines.createSession(msg.id, msg.settings);
        kind = session.kind;
        parentPort.postMessage({ type: 'selected', reqId: msg.reqId, id: msg.id, kind });
        break;
      }
      case 'feed': { // online: потоковая подача
        if (!session || kind !== 'online') return;
        const r = session.feed(msg.samples);
        parentPort.postMessage({ type: 'partial', text: r.partial, endpoint: r.endpoint });
        break;
      }
      case 'interim': { // offline: промежуточный декод окна
        if (!session || kind !== 'offline') { parentPort.postMessage({ type: 'done', reqId: msg.reqId, text: '' }); return; }
        const text = session.decode(msg.samples);
        parentPort.postMessage({ type: 'partial', text });
        parentPort.postMessage({ type: 'done', reqId: msg.reqId, text });
        break;
      }
      case 'final': { // финал: offline decode или online finalize
        let text = '';
        if (session) text = kind === 'offline' ? session.decode(msg.samples) : session.finalize();
        parentPort.postMessage({ type: 'done', reqId: msg.reqId, text });
        break;
      }
      case 'free': {
        if (session) { try { session.free(); } catch {} }
        session = null; kind = null;
        break;
      }
    }
  } catch (e) {
    parentPort.postMessage({ type: 'error', reqId: msg.reqId, error: e.message });
  }
});
