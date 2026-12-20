// Runs the generator off the main thread.
import { generate, type GenRequest } from './core/generate.ts';
import { generatePano } from './core/pano.ts';

self.onmessage = (e: MessageEvent<GenRequest>) => {
  const req = e.data;
  try {
    const progress = (stage: string, pct: number) => self.postMessage({ type: 'progress', id: req.id, stage, pct });
    const res = req.settings.image.pano ? generatePano(req, progress) : generate(req, progress);
    (self as unknown as Worker).postMessage({ type: 'result', res }, [res.pos.buffer, res.block.buffer, res.render.buffer, res.target.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', id: req.id, message: err instanceof Error ? err.stack || err.message : String(err) });
  }
};
