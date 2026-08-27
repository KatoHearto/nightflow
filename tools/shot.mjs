// A screenshot tool, and more importantly a console-error tool.
//
// Not part of the site and not shipped with it -- this is how the page gets
// looked at during development. It exists because driving the browser with
// `--screenshot` on the command line silently produced no file about half the
// time, and because a screenshot that renders a broken page looks exactly like
// a screenshot that renders a working one. This reports what the console said.
//
//   node tools/shot.mjs <url> <out.png> [width] [height]
//
// Node 22 has a WebSocket client built in, so this has no dependencies either.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const EDGE = process.env.EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const [url = 'http://127.0.0.1:8731/index.html', out = '_shots/page.png', wArg, hArg, scheme] = process.argv.slice(2);
const width = Number(wArg ?? 1400);
const height = Number(hArg ?? 1000);
const port = 9222 + (process.pid % 500);

const proc = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${process.env.TEMP ?? '.'}/cohb-shot-${process.pid}`,
    '--hide-scrollbars',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
let id = 0;
const pending = new Map();
const events = [];

function send(method, params = {}, sessionId) {
  const msgId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  });
}

async function endpoint() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  throw new Error('the browser never opened a debugging endpoint');
}

try {
  ws = new WebSocket(await endpoint());
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });

  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(`${m.error.message} (${m.error.code})`)) : resolve(m.result);
    } else if (m.method) {
      events.push(m);
    }
  });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });

  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Log.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  }, sessionId);

  if (scheme === 'light' || scheme === 'dark') {
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    }, sessionId);
  }

  await send('Page.navigate', { url }, sessionId);
  for (let i = 0; i < 120; i += 1) {
    if (events.some((e) => e.method === 'Page.loadEventFired')) break;
    await sleep(50);
  }
  await sleep(600);

  const { result } = await send('Runtime.evaluate', {
    expression: 'document.querySelectorAll("canvas").length + "/" + document.querySelectorAll("table.readout tr").length',
    returnByValue: true,
  }, sessionId);

  const problems = events
    .filter((e) => e.method === 'Runtime.exceptionThrown' || e.method === 'Log.entryAdded')
    .map((e) =>
      e.method === 'Runtime.exceptionThrown'
        ? `EXCEPTION ${e.params.exceptionDetails.text} ${e.params.exceptionDetails.exception?.description ?? ''}`
        : `${e.params.entry.level.toUpperCase()} ${e.params.entry.text}`)
    .filter((t) => !/favicon/i.test(t));

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
  }, sessionId);

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(shot.data, 'base64'));

  console.log(`wrote ${out}`);
  console.log(`canvases/readout-rows: ${result.value}`);
  console.log(problems.length ? `PROBLEMS:\n  ${problems.join('\n  ')}` : 'console clean');
  process.exitCode = problems.length ? 1 : 0;
} catch (err) {
  console.error(`shot failed: ${err.message}`);
  process.exitCode = 2;
} finally {
  try { ws?.close(); } catch { /* already gone */ }
  proc.kill();
}
