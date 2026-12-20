// Records the Reveal (the glide from beside the build into the viewing spot) as a video, for sharing.
// The 3D canvas keeps its drawing buffer, so each frame is copied onto a 2D canvas with the sky behind it;
// that canvas is what MediaRecorder records.

export interface Clip { blob: Blob; ext: 'mp4' | 'webm' }

const TYPES = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];

export const canRecord = () => typeof MediaRecorder !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function' && TYPES.some(t => MediaRecorder.isTypeSupported(t));

/**
 * Plays the reveal on the viewer and records it. `play` starts the glide and resolves when it ends;
 * `sky` paints the background of one frame.
 */
export async function recordReveal(
  source: HTMLCanvasElement,
  play: () => Promise<void>,
  sky: (g: CanvasRenderingContext2D, w: number, h: number) => void,
): Promise<Clip> {
  const type = TYPES.find(t => MediaRecorder.isTypeSupported(t))!;
  const scale = Math.min(1, 1920 / Math.max(source.width, source.height));
  const w = Math.round((source.width * scale) / 2) * 2, h = Math.round((source.height * scale) / 2) * 2;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const g = out.getContext('2d')!;
  const draw = () => {
    sky(g, w, h);
    g.drawImage(source, 0, 0, w, h);
  };
  draw();
  const stream = out.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 12_000_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
  const stopped = new Promise<void>(res => (rec.onstop = () => res()));
  let on = true;
  const loop = () => { if (!on) return; draw(); requestAnimationFrame(loop); };
  rec.start(250);
  requestAnimationFrame(loop);
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  await wait(600); // a moment beside the build first
  await play();
  await wait(1800); // then hold the picture
  on = false;
  rec.stop();
  await stopped;
  stream.getTracks().forEach(t => t.stop());
  return { blob: new Blob(parts, { type: type.split(';')[0] }), ext: type.startsWith('video/mp4') ? 'mp4' : 'webm' };
}
