// AudioWorklet: пересылает кадры моно-аудио (Float32) в основной поток renderer.
// Ресемплинг и батчинг делаются уже в renderer.js.
class CaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      // копируем — внутренний буфер переиспользуется движком
      this.port.postMessage(input[0].slice(0));
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
