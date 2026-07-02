// Загрузка и распаковка модели sherpa-onnx в ./models
// Использование:
//   npm run fetch-model -- <key|url>
//   node scripts/fetch-model.mjs t-one
//   node scripts/fetch-model.mjs https://.../какая-то-модель.tar.bz2
//
// Требует установленный `tar` (есть в Windows 10/11 из коробки — bsdtar, понимает .tar.bz2).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS = path.join(__dirname, '..', 'models');
const REL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/';

// Две целевые модели под голосовой поиск в киосках (RU, offline, CPU).
const KNOWN = {
  'gigaam-v3': REL + 'sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16.tar.bz2',
  't-one':     REL + 'sherpa-onnx-streaming-t-one-russian-2025-09-08.tar.bz2',
};

const arg = process.argv[2];
if (!arg) {
  console.log('Укажите ключ или URL. Известные ключи:');
  for (const k of Object.keys(KNOWN)) console.log('  ' + k + '  →  ' + KNOWN[k]);
  console.log('\nПример: npm run fetch-model -- t-one');
  process.exit(1);
}

const url = KNOWN[arg] || arg;
if (!url.startsWith('http')) { console.error('Неизвестный ключ и не URL: ' + arg); process.exit(1); }

fs.mkdirSync(MODELS, { recursive: true });
const fname = url.split('/').pop();
const dest = path.join(MODELS, fname);

console.log('Скачиваю ' + url);
const res = await fetch(url);
if (!res.ok) { console.error('HTTP ' + res.status); process.exit(1); }
const total = Number(res.headers.get('content-length')) || 0;
let got = 0;
const out = fs.createWriteStream(dest);
for await (const chunk of res.body) {
  got += chunk.length;
  out.write(chunk);
  if (total) process.stdout.write('\r  ' + ((got / total) * 100).toFixed(1) + '%   ');
}
out.end();
await new Promise((r) => out.on('close', r));
console.log('\nСкачано: ' + dest);

if (fname.endsWith('.onnx')) {
  console.log('Готово (одиночный .onnx).');
  process.exit(0);
}

console.log('Распаковываю...');
// tar запускаем ИЗ папки моделей с относительным именем: иначе GNU tar принимает
// путь с диском (C:\...) за удалённый хост («Cannot connect to C»).
const r = spawnSync('tar', ['-xf', fname], { cwd: MODELS, stdio: 'inherit' });
if (r.status !== 0) {
  console.error('Не удалось распаковать через tar. Распакуйте вручную в ' + MODELS);
  process.exit(1);
}
fs.unlinkSync(dest);
console.log('Готово. Папка модели появилась в models/ — движок подхватится в приложении.');
