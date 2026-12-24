// Real mouse and key input for the dashboard's page tests, sent through Chrome's debugging protocol,
// because a synthetic click or an assigned value skips the pointer, focus and shortcut paths.
//
//   node fm-dashboard-real-input.mjs <debugging-port> <page-url> <script>
//
// <script> is the body of an async function; its return value is printed. It can use:
//   move(target)               move the pointer onto a target, scrolling to it when it is out of view
//   down() / up()              press / release the left button where the pointer is
//   click(target, holdMs = 60) move, press, hold, release
//   type(text)                 one key press per character, wherever the focus is
//   key(name, shift = false)   Enter, Escape, Tab, Home, or one character
//   js(expression)             evaluate in the page and return the value
//   until(expression, ms)      wait for a truthy value; throws when it never comes
//   sleep(ms)
// A target is a CSS selector, "selector :: exact text" for the element with that text, or [x, y].
const [port, url, script] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find((p) => p.type === 'page' && p.url.startsWith(url));
if (!page) throw new Error(`no open page at ${url}`);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('the debugging socket did not open')); });
let seq = 0;
const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  const w = waiting.get(m.id);
  if (!w) return;
  waiting.delete(m.id);
  if (m.error) w.no(new Error(m.error.message)); else w.ok(m.result);
};
const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, { ok, no }); ws.send(JSON.stringify({ id: seq, method, params })); });

async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function until(expression, ms = 8000) {
  for (const end = Date.now() + ms; ;) {
    const v = await js(expression);
    if (v) return v;
    if (Date.now() > end) throw new Error(`never true: ${expression}`);
    await sleep(40);
  }
}
let at = [1, 1];
const mouse = (type, extra = {}) => send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], ...extra });
async function move(target) {
  if (Array.isArray(target)) at = target;
  else {
    const [sel, text] = target.split(' :: ');
    at = await js(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.offsetParent && (${JSON.stringify(text ?? null)} === null || e.textContent.trim() === ${JSON.stringify(text ?? '')}));
      if (!el) return null;
      const mid = () => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
      if (!el.contains(document.elementFromPoint(...mid()))) el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      return mid();
    })()`);
    if (!at) throw new Error(`nothing to point at: ${target}`);
  }
  await mouse('mouseMoved');
}
const down = () => mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
const up = () => mouse('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
async function click(target, holdMs = 60) { await move(target); await down(); await sleep(holdMs); await up(); }
const NAMED = { Enter: [13, '\r'], Escape: [27], Tab: [9], Home: [36] };
async function key(name, shift = false) {
  const [vk, text] = NAMED[name] || [/[a-z0-9 ]/i.test(name) ? name.toUpperCase().charCodeAt(0) : 0, name];
  const ev = { key: name, modifiers: shift ? 8 : 0, windowsVirtualKeyCode: vk };
  if (NAMED[name]) ev.code = name;
  await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...ev, ...(text ? { text } : {}) });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
}
async function type(text) { for (const c of text) await key(c); }

let code = 0;
try {
  const AsyncFunction = (async () => {}).constructor;
  const out = await new AsyncFunction('move', 'down', 'up', 'click', 'type', 'key', 'js', 'until', 'sleep', script)(move, down, up, click, type, key, js, until, sleep);
  if (out !== undefined) process.stdout.write(`${out}\n`);
} catch (err) {
  process.stdout.write(`real input failed: ${err.message}\n`);
  code = 1;
}
ws.close();
process.exit(code);
