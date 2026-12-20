// Drives headless Chrome over the DevTools protocol: run steps, collect console errors, take screenshots.
// Usage: node tests/browser.mjs <url> <outDir> <steps.json>
// Steps: {"viewport":[w,h,mobile?]} {"goto":url} {"wait":ms} {"eval":"js"} {"waitFor":"js condition"}
//        {"shot":"name"} {"click":"css selector"} {"upload":["css selector","file path"]} {"key":"KeyR"}
//        {"drag":[x0,y0,x1,y1]}
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const [url, outDir, stepsFile] = process.argv.slice(2);
const steps = JSON.parse(fs.readFileSync(stepsFile, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = path.join(outDir, '.profile');
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run',
  '--no-default-browser-check', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist',
  '--window-size=1440,900', ...(process.env.INSECURE ? ['--ignore-certificate-errors'] : []), 'about:blank',
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let ver;
for (let i = 0; i < 50 && !ver; i++) {
  try { ver = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { await sleep(200); }
}
const pageInfo = ver.find(t => t.type === 'page');
const ws = new WebSocket(pageInfo.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let nextId = 1;
const pending = new Map();
const logs = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.consoleAPICalled') {
    const text = m.params.args.map(a => a.value ?? a.description ?? '').join(' ');
    logs.push(`[console.${m.params.type}] ${text}`);
  } else if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    logs.push(`[exception] ${d.exception?.description || d.text}`);
  } else if (m.method === 'Log.entryAdded') {
    if (m.params.entry.level !== 'verbose') logs.push(`[log.${m.params.entry.level}] ${m.params.entry.text} ${m.params.entry.url || ''}`);
  }
});
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = nextId++;
  pending.set(id, m => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await send('DOM.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

let failed = false;
try {
  for (const st of steps) {
    if (st.viewport) {
      const [w, h, mobile] = st.viewport;
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile: !!mobile });
      await sleep(300);
    } else if (st.goto) {
      await send('Page.navigate', { url: st.goto === '.' ? url : st.goto });
      await sleep(500);
    } else if (st.wait) await sleep(st.wait);
    else if (st.eval) {
      const v = await evaluate(st.eval);
      console.log(`eval> ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    } else if (st.waitFor) {
      const t0 = Date.now();
      let ok = false;
      while (Date.now() - t0 < (st.timeout || 20000)) {
        try { if (await evaluate(st.waitFor)) { ok = true; break; } } catch { /* not ready */ }
        await sleep(150);
      }
      console.log(`waitFor ${ok ? 'ok' : 'TIMEOUT'} (${Date.now() - t0} ms): ${st.waitFor}`);
      if (!ok) failed = true;
    } else if (st.shot) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(outDir, st.shot + '.png');
      fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
      console.log(`shot> ${f}`);
    } else if (st.click) {
      const ok = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(st.click)}); if (!e) return false; e.click(); return true; })()`);
      console.log(`click ${st.click}: ${ok}`);
    } else if (st.upload) {
      const [sel, file] = st.upload;
      const doc = await send('DOM.getDocument');
      const n = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
      await send('DOM.setFileInputFiles', { nodeId: n.nodeId, files: [path.resolve(file)] });
      console.log(`upload ${file} -> ${sel}`);
    } else if (st.drag) {
      // [x0, y0, x1, y1]: a real mouse drag in page pixels, in 10 steps
      const [x0, y0, x1, y1] = st.drag;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0 });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 10; i++) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + ((x1 - x0) * i) / 10, y: y0 + ((y1 - y0) * i) / 10, button: 'left', buttons: 1 });
        await sleep(16);
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1 });
      console.log(`drag ${st.drag.join(',')}`);
    } else if (st.media) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: st.media }] });
      await sleep(200);
    } else if (st.key) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', code: st.key, key: st.keyChar || st.key.replace('Key', '').toLowerCase() });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', code: st.key, key: st.keyChar || st.key.replace('Key', '').toLowerCase() });
    }
  }
} catch (e) {
  console.log('STEP FAILED: ' + e.message);
  failed = true;
}
const errors = logs.filter(l => /exception|error|warn/i.test(l));
console.log(`--- console (${logs.length} lines, ${errors.length} errors/warnings)`);
for (const l of logs) console.log(l.slice(0, 400));
ws.close();
chrome.kill();
process.exitCode = failed ? 1 : 0;
