// Client for the firstmate dashboard: its /api/events stream over one socket, and POST /api/answer.
// Imports nothing. The mod passes in `connect`, `fetch` and `readText`, so node can run it with stubs.

// true: `?view=summary` stream and the `X-Firstmate-Client` answer header. false: full stream and Origin.
export const SUMMARY_VIEW = true;

export const BACKOFF_MS = [2000, 10000, 60000, 300000];
const events = () => (SUMMARY_VIEW ? "/api/events?view=summary" : "/api/events");
const POST_HEADERS = (port) => (SUMMARY_VIEW
  ? { "Content-Type": "application/json", "X-Firstmate-Client": "herdr" }
  : { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` });

export async function readServer(readText, root) {
  try {
    const s = JSON.parse(await readText(`${root}/state/dashboard/server.json`));
    return Number.isInteger(s.port) ? { port: s.port, url: String(s.url || `http://127.0.0.1:${s.port}/`) } : null;
  } catch {
    return null;
  }
}

const decoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
function utf8(bytes) {
  if (decoder) return decoder.decode(bytes);
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i++];
    let cp = b;
    if (b >= 0xf0) cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (b >= 0xe0) cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (b >= 0xc0) cp = ((b & 31) << 6) | (bytes[i++] & 63);
    out += String.fromCodePoint(cp);
  }
  return out;
}

const join = (parts, len) => {
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

// Splits a byte stream into lines without decoding until a line is complete.
class Lines {
  constructor() {
    this.parts = [];
    this.len = 0;
  }

  push(chunk, onLine) {
    let from = 0;
    for (let i = chunk.indexOf(10, from); i >= 0; i = chunk.indexOf(10, from)) {
      const head = chunk.subarray(from, i);
      const bytes = this.parts.length ? join([...this.parts, head], this.len + head.length) : head;
      this.parts = [];
      this.len = 0;
      onLine(utf8(bytes).replace(/\r$/, ""));
      from = i + 1;
    }
    if (from < chunk.length) {
      const rest = chunk.subarray(from);
      this.parts.push(rest);
      this.len += rest.length;
    }
  }
}

// What the block keeps of a snapshot: the stream carries every finished item and backlog body too.
export function slim(snap) {
  return {
    generated: snap.generated ?? null,
    answering: snap.answering !== false,
    asks: Array.isArray(snap.asks) ? snap.asks : [],
    waiting_holds: Array.isArray(snap.waiting_holds) ? snap.waiting_holds : [],
    counts: snap.counts && typeof snap.counts === "object" ? snap.counts : null,
    now: Array.isArray(snap.now) ? snap.now : null,
    signoff: Array.isArray(snap.signoff) ? snap.signoff : null,
    fleet: snap.fleet && Array.isArray(snap.fleet.homes) ? snap.fleet : null,
  };
}

const FLEET_WORD = { working: "running", waiting: "waiting", blocked: "needs you", done: "ready", failed: "stopped" };

// The FLEET list from the dashboard's `fleet` block: each second mate with its workers, then this
// home's own workers. A mate opens in a pane only from a tmux "session:window" target. Without a
// fleet (an older dashboard, or none running) it is null.
export function fleetRows(snap) {
  const fleet = snap?.fleet;
  if (!fleet) return null;
  const row = (w) => ({ id: w.id, title: w.title || w.id, state: w.state, word: FLEET_WORD[w.state] ?? w.state, detail: w.detail || "", since: Date.parse(w.since) || null });
  const homes = fleet.homes ?? [];
  const main = homes.find((h) => h.kind === "main");
  const mates = homes.filter((h) => h.kind !== "main").map((h) => {
    const [session, window] = h.open?.backend === "tmux" || (h.open && !h.open.backend) ? String(h.open.target ?? "").split(":") : [];
    const workers = (h.workers ?? []).map(row);
    return {
      id: h.id,
      label: h.label || h.id,
      reachable: h.reachable !== false,
      reason: h.reason || null,
      observedAt: Date.parse(h.observed_at) || null,
      open: session && window ? { session, window } : null,
      workers,
      running: workers.filter((w) => w.state === "working").length,
      need: workers.filter((w) => w.state === "blocked").length,
    };
  });
  return { mates, crew: (main?.workers ?? []).map(row), counts: fleet.counts ?? null };
}

export const isOpen = (r) => r.kind !== "wait" && r.kind !== "signoff" && (r.status === "open" || (r.status === "sleeping" && r.awake));

// The Needs-you list and the footer counts. The summary view carries the server's `counts` and `now`
// (ask ids in the dashboard's order), used as is. Without them (a server older than F1) they are
// computed from `asks` the way the server does. `signoff` is the sign-offs waiting for a go-ahead, in the
// server's order (the summary's `signoff` ids), and `held` how many are on hold; a server without
// sign-offs has neither, and both are empty.
export function derive(snap) {
  const asks = snap?.asks ?? [];
  const byId = new Map(asks.map((r) => [r.id, r]));
  const signoff = snap?.signoff ? snap.signoff.map((id) => byId.get(id)).filter(Boolean) : asks.filter((r) => r.kind === "signoff" && r.status === "open");
  const held = asks.filter((r) => r.kind === "signoff" && r.status === "sleeping" && !r.until).length;
  if (snap?.counts && snap?.now) {
    return {
      signoff,
      held,
      open: snap.now.map((id) => byId.get(id)).filter(Boolean),
      waiting: snap.counts.waiting ?? 0,
      snoozed: snap.counts.snoozed ?? 0,
      handed: snap.counts.handed_over ?? 0,
    };
  }
  return {
    signoff,
    held,
    open: asks.filter(isOpen),
    waiting: asks.filter((r) => r.kind === "wait" && r.status !== "closed").length + (snap?.waiting_holds?.length ?? 0),
    snoozed: asks.filter((r) => r.status === "sleeping" && !r.awake && r.kind !== "wait" && r.kind !== "signoff").length,
    handed: asks.filter((r) => r.kind !== "wait" && r.kind !== "signoff" && r.status === "answered" && r.answer?.action !== "later").length,
  };
}

// What a live PR fact line says, from the overlay the dashboard adds to each item.
export function liveText(live) {
  if (!live) return "";
  return [
    live.checks === "fail" ? "checks failing" : live.checks === "pass" ? "checks pass" : null,
    live.sync === "conflict" ? "conflict" : null,
    live.comments ? `${live.comments} comment${live.comments === 1 ? "" : "s"}` : null,
  ].filter(Boolean).join(" · ");
}

export const remaining = (rec) => (rec.items ?? []).filter((i) => !i.answer).length;

// The go button's words for the whole record: a stack says how many go live.
export function goLabel(option, rec) {
  const n = remaining(rec);
  const all = (rec.items ?? []).length > 1;
  const text = all && n === (rec.items ?? []).length ? option.label_all : all && n > 0 ? option.label_rest : null;
  return (text ?? option.label).replace("{n}", String(n));
}

export class DashStream {
  constructor({ connect, readServer: read, onChange, onTick }) {
    this.connect = connect;
    this.read = read;
    this.onChange = onChange;
    this.onTick = onTick;
    this.gen = 0;
    this.sock = null;
    this.status = "idle";
    this.error = null;
    this.snap = null;
    this.server = null;
  }

  get active() {
    return this.status !== "idle";
  }

  stop() {
    this.gen++;
    this.status = "idle";
    try {
      this.sock?.close();
    } catch {}
    this.sock = null;
  }

  // Runs until stop(). `sleep(ms)` is the caller's timer, so no timer lives in this module.
  async run(sleep) {
    const gen = ++this.gen;
    let attempt = 0;
    while (this.gen === gen) {
      this.status = "connecting";
      let sock = null;
      try {
        this.server = await this.read();
        if (!this.server) throw Object.assign(new Error("no dashboard record"), { down: true });
        try {
          sock = await this.connect("127.0.0.1", this.server.port);
        } catch (e) {
          const why = String(e?.message ?? e);
          throw Object.assign(new Error(why), { down: !/not granted/.test(why) });
        }
        if (this.gen !== gen) return;
        this.sock = sock;
        await sock.write(`GET ${events()} HTTP/1.0\r\nHost: 127.0.0.1:${this.server.port}\r\nAccept: text/event-stream\r\n\r\n`);
        if (await this.pump(sock, gen)) attempt = 0;
      } catch (e) {
        this.error = e?.down ? null : String(e?.message ?? e);
      } finally {
        try {
          sock?.close();
        } catch {}
        if (this.sock === sock) this.sock = null;
      }
      if (this.gen !== gen) return;
      this.status = "down";
      this.onChange();
      await sleep(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
    }
  }

  // Returns true once at least one state event arrived.
  async pump(sock, gen) {
    const lines = new Lines();
    let got = false;
    let ev = "";
    let data = [];
    const onLine = (line) => {
      if (line === "") {
        if (ev === "state" && data.length) {
          this.snap = slim(JSON.parse(data.join("\n")));
          this.status = "live";
          this.error = null;
          got = true;
          this.onChange();
        }
        ev = "";
        data = [];
      } else if (line.startsWith(":")) this.onTick?.();
      else if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    };
    let preface = new Uint8Array(0);
    let inBody = false;
    for (;;) {
      const chunk = await sock.read(65536);
      if (chunk == null || this.gen !== gen) return got;
      if (inBody) {
        lines.push(chunk, onLine);
        continue;
      }
      preface = join([preface, chunk], preface.length + chunk.length);
      const end = findHeaderEnd(preface);
      if (end < 0) continue;
      const status = utf8(preface.subarray(0, end)).split("\r\n")[0];
      if (!/^HTTP\/1\.[01] 200\b/.test(status)) throw new Error(`the dashboard answered "${status}"`);
      inBody = true;
      lines.push(preface.subarray(end + 4), onLine);
    }
  }
}

function findHeaderEnd(b) {
  for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  return -1;
}

function friendly(reason, status) {
  if (status === 403) return "The dashboard refused an answer from Herdr (it needs Firstmate's local-app change). Answer in the dashboard.";
  if (status === 409 && /changed since/.test(reason)) return "The question changed after you sent, so your answer wasn't used.";
  if (status === 409 && /already (answered|closed)/.test(reason)) return "It was already answered, probably in the terminal.";
  return reason.replace(/^firstmate did not receive it: /, "Firstmate didn't receive it: ");
}

// Posts the page's own body. Resolves { ok, warning } or { ok: false, status, error }; never throws.
export async function sendAnswer({ fetch: doFetch, port, ask, action, choice, note, until, item }) {
  const body = {
    id: ask.id,
    revision: ask.revision,
    action,
    choice: action === "answer" ? choice || "" : "",
    note: action === "answer" ? note || "" : "",
    ...(action === "later" ? { until } : {}),
    ...(item ? { item } : {}),
  };
  let res;
  try {
    res = await doFetch(`http://127.0.0.1:${port}/api/answer`, { method: "POST", headers: POST_HEADERS(port), body: JSON.stringify(body) });
  } catch (e) {
    const why = String(e?.message ?? e);
    return { ok: false, status: 0, error: /not granted/.test(why) ? `Herdr blocked the answer: ${why}` : `Couldn't reach the dashboard: ${why}` };
  }
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (res.ok) return { ok: true, warning: data.warning ?? null };
  return { ok: false, status: res.status, error: friendly(String(data.error || `the dashboard answered ${res.status}`), res.status) };
}
