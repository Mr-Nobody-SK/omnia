/* 100% Offline Local Tesseract WASM OCR Helper (zero external network fetches) */
import { createWorker } from 'tesseract.js';

let sharedWorkerPromise = null;

async function getLocalOcrWorker() {
  if (!sharedWorkerPromise) {
    const origin = window.location.origin;
    sharedWorkerPromise = createWorker('eng', 1, {
      workerPath: `${origin}/tesseract/worker.min.js`,
      corePath: `${origin}/tesseract/tesseract-core-lstm.wasm.js`,
      langPath: `${origin}/tesseract/lang`,
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true
    }).catch((err) => {
      sharedWorkerPromise = null;
      throw err;
    });
  }
  return sharedWorkerPromise;
}

export async function runLocalOcr(imageInput) {
  const worker = await getLocalOcrWorker();
  const res = await worker.recognize(imageInput);
  const data = res?.data || {};
  const words = (data.words || []).map(w => ({
    text: w.text || '',
    bbox: w.bbox || { x0: 0, y0: 0, x1: 0, y1: 0 }
  }));
  return {
    text: (data.text || '').trim(),
    confidence: Math.round(data.confidence || 0),
    words
  };
}
