/**
 * TachyonPulse – Week 1 UI (React)
 * ---------------------------------------------------------------
 * Covers the Week 1 UI needs of the project:
 *   1. PID attach panel      -> talks to the PID Attachment Engine (Python 3.15 CLI wrapper)
 *   2. Workload simulator    -> start/stop the chaotic FastAPI + asyncio target
 *                               (memory leak, CPU spike, event-loop blocker)
 *   3. Live metrics          -> CPU, RSS memory, event-loop lag via WebSocket
 *   4. Raw stack trace view  -> OS thread stacks + asyncio task stacks (raw, unfolded)
 *
 * Works with NO backend: if the WebSocket cannot connect, it falls back to a
 * built-in mock so you can demo the UI immediately.
 *
 * Usage:
 *   npm create vite@latest tachyonpulse-ui -- --template react
 *   copy this file to src/TachyonPulseWeek1.jsx
 *   in src/main.jsx:  import App from "./TachyonPulseWeek1.jsx"
 *   npm run dev
 *
 * Expected backend contract (change CONFIG below to match yours):
 *   GET  /api/processes                 -> [{ pid, name, cmd }]
 *   POST /api/attach     {pid}          -> { ok, pid }
 *   POST /api/detach                    -> { ok }
 *   POST /api/workload/{kind}  {enabled, intensity}
 *        kind = "memory_leak" | "cpu_spike" | "loop_blocker"
 *   WS   /ws/metrics  messages:
 *        { ts, cpu, rss_mb, loop_lag_ms,
 *          threads: [{ name, frames: ["file.py:12 in fn", ...] }],
 *          tasks:   [{ name, frames: [...] }] }
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const CONFIG = {
  API: "http://localhost:8000",
  WS: "ws://localhost:8000/ws/metrics",
  HISTORY: 60, // samples kept for charts
  LAG_THRESHOLD_MS: 20, // event-loop blocker threshold from the problem statement
};

/* ------------------------------ API helpers ------------------------------ */
async function api(path, options) {
  const res = await fetch(CONFIG.API + path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/* ------------------------- Metrics stream (WS + mock) --------------------- */
function useMetricsStream(workload, attachedPid) {
  const [history, setHistory] = useState([]);
  const [latest, setLatest] = useState(null);
  const [mode, setMode] = useState("connecting"); // connecting | live | mock
  const workloadRef = useRef(workload);
  const pidRef = useRef(attachedPid);
  workloadRef.current = workload;
  pidRef.current = attachedPid;

  const push = useCallback((sample) => {
    setLatest(sample);
    setHistory((h) => [...h.slice(-(CONFIG.HISTORY - 1)), sample]);
  }, []);

  useEffect(() => {
    let ws;
    let mockTimer;
    let rss = 120;
    let closed = false;

    const startMock = () => {
      setMode("mock");
      mockTimer = setInterval(() => {
        const w = workloadRef.current;
        if (w.memory_leak.enabled) rss += 1.5 * w.memory_leak.intensity;
        const cpu =
          8 + Math.random() * 6 + (w.cpu_spike.enabled ? 35 + w.cpu_spike.intensity * 8 : 0);
        const lag =
          1 + Math.random() * 3 +
          (w.loop_blocker.enabled && Math.random() > 0.6 ? 40 + w.loop_blocker.intensity * 40 : 0);
        const blocked = lag > CONFIG.LAG_THRESHOLD_MS;
        push({
          ts: Date.now(),
          cpu: Math.min(100, cpu),
          rss_mb: rss,
          loop_lag_ms: lag,
          threads: [
            { name: "MainThread", frames: [
              "uvicorn/server.py:68 in run",
              "asyncio/base_events.py:641 in run_forever",
              blocked ? "workload/blockers.py:23 in handle_report" : "asyncio/base_events.py:1986 in _run_once",
            ]},
            { name: "worker-1", frames: [
              "concurrent/futures/thread.py:92 in _worker",
              w.cpu_spike.enabled ? "workload/cpu.py:14 in burn_cycles" : "threading.py:359 in wait",
            ]},
          ],
          tasks: [
            { name: "Task-fastapi-/report", frames: blocked
              ? ["app/main.py:41 in report", "workload/blockers.py:23 in time.sleep  <-- blocking"]
              : ["app/main.py:41 in report", "asyncio/tasks.py:1022 in sleep"] },
            { name: "Task-bg-flush", frames: [
              "app/background.py:18 in flush_loop",
              w.memory_leak.enabled ? "workload/leaks.py:9 in grow_cache" : "asyncio/queues.py:186 in get",
            ]},
          ],
        });
      }, 1000);
    };

    try {
      setMode("connecting");
      ws = new WebSocket(CONFIG.WS);
      const fallback = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN && !closed) {
          ws.close();
          startMock();
        }
      }, 2000);
      ws.onopen = () => { clearTimeout(fallback); setMode("live"); };
      ws.onmessage = (e) => {
        try { push(JSON.parse(e.data)); } catch { /* ignore malformed frame */ }
      };
      ws.onerror = () => { clearTimeout(fallback); if (!closed && !mockTimer) startMock(); };
      ws.onclose = () => { if (!closed && !mockTimer) startMock(); };
    } catch {
      startMock();
    }

    return () => {
      closed = true;
      if (ws) ws.close();
      if (mockTimer) clearInterval(mockTimer);
    };
  }, [push]);

  return { history, latest, mode };
}

/* --------------------------------- Pieces -------------------------------- */
function Sparkline({ data, color, max, threshold, height = 56 }) {
  const w = 300;
  const peak = max ?? Math.max(1, ...data);
  const pts = data.map((v, i) => {
    const x = (i / Math.max(1, CONFIG.HISTORY - 1)) * w;
    const y = height - (Math.min(v, peak) / peak) * (height - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const ty = threshold != null ? height - (threshold / peak) * (height - 4) - 2 : null;
  return (
    <svg viewBox={`0 0 ${w} ${height}`} className="spark" role="img" aria-label="trend chart">
      {ty != null && <line x1="0" x2={w} y1={ty} y2={ty} className="threshold" />}
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
    </svg>
  );
}

function Metric({ label, value, unit, history, color, max, threshold, alert }) {
  return (
    <div className={`metric ${alert ? "metric-alert" : ""}`}>
      <div className="metric-head">
        <span className="metric-label">{label}</span>
        <span className="metric-value">
          {value}
          <small>{unit}</small>
        </span>
      </div>
      <Sparkline data={history} color={color} max={max} threshold={threshold} />
    </div>
  );
}

function AttachPanel({ attachedPid, onAttach, onDetach, mode }) {
  const [processes, setProcesses] = useState([]);
  const [pid, setPid] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setProcesses(await api("/api/processes"));
      setError("");
    } catch {
      // demo data so the picker is usable without a backend
      setProcesses([
        { pid: 48213, name: "uvicorn", cmd: "uvicorn app.main:app --port 8001" },
        { pid: 48227, name: "python", cmd: "python -m workload.worker" },
      ]);
      setError("Backend not reachable. Showing sample processes.");
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const attach = async (value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      setError("Enter a valid process ID (a positive whole number).");
      return;
    }
    setBusy(true);
    try {
      if (mode !== "mock") await api("/api/attach", { method: "POST", body: JSON.stringify({ pid: n }) });
      onAttach(n);
      setError("");
    } catch (e) {
      setError(`Could not attach to PID ${n}: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const detach = async () => {
    try { if (mode !== "mock") await api("/api/detach", { method: "POST" }); } catch { /* ignore */ }
    onDetach();
  };

  return (
    <section className="panel">
      <h2>Attach to a running process</h2>
      <p className="hint">Pick a Python 3.15 process or type its PID. No restart or code change needed.</p>
      <div className="row">
        <input
          className="input mono"
          inputMode="numeric"
          placeholder="PID, e.g. 48213"
          value={pid}
          onChange={(e) => setPid(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && attach(pid)}
          aria-label="Process ID"
        />
        <button className="btn primary" disabled={busy} onClick={() => attach(pid)}>
          Attach
        </button>
        <button className="btn" onClick={refresh}>Refresh list</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="proc-list">
        {processes.map((p) => (
          <li key={p.pid} className={p.pid === attachedPid ? "proc active" : "proc"}>
            <div>
              <span className="mono pid">{p.pid}</span> <strong>{p.name}</strong>
              <div className="cmd mono">{p.cmd}</div>
            </div>
            {p.pid === attachedPid ? (
              <button className="btn" onClick={detach}>Detach</button>
            ) : (
              <button className="btn" onClick={() => attach(p.pid)}>Attach</button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

const WORKLOADS = [
  { kind: "memory_leak", title: "Memory leak", desc: "Grows an unbounded cache every second.", color: "#0E7C86" },
  { kind: "cpu_spike", title: "CPU spike", desc: "Burns cycles on a worker thread.", color: "#C0392B" },
  { kind: "loop_blocker", title: "Event-loop blocker", desc: "Calls time.sleep() inside an async route.", color: "#B8680A" },
];

function WorkloadPanel({ workload, setWorkload, mode }) {
  const [error, setError] = useState("");

  const update = async (kind, patch) => {
    const next = { ...workload[kind], ...patch };
    setWorkload((w) => ({ ...w, [kind]: next }));
    if (mode === "mock") return;
    try {
      await api(`/api/workload/${kind}`, { method: "POST", body: JSON.stringify(next) });
      setError("");
    } catch (e) {
      setError(`Could not update ${kind.replace("_", " ")}: ${e.message}`);
    }
  };

  return (
    <section className="panel">
      <h2>Target workload simulator</h2>
      <p className="hint">Switch faults on to give the profiler something to find.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {WORKLOADS.map((w) => {
        const s = workload[w.kind];
        return (
          <div className="workload" key={w.kind}>
            <label className="switch">
              <input
                type="checkbox"
                checked={s.enabled}
                onChange={(e) => update(w.kind, { enabled: e.target.checked })}
              />
              <span className="track" style={s.enabled ? { background: w.color } : undefined} />
              <span className="wl-text">
                <strong>{w.title}</strong>
                <span className="hint">{w.desc}</span>
              </span>
            </label>
            <label className="intensity">
              Intensity {s.intensity}
              <input
                type="range" min="1" max="5" value={s.intensity}
                onChange={(e) => update(w.kind, { intensity: Number(e.target.value) })}
              />
            </label>
          </div>
        );
      })}
    </section>
  );
}

function StackViewer({ latest }) {
  const [tab, setTab] = useState("threads");
  const [paused, setPaused] = useState(false);
  const frozen = useRef(null);
  if (!paused || !frozen.current) frozen.current = latest;
  const snap = paused ? frozen.current : latest;
  const items = snap ? (tab === "threads" ? snap.threads : snap.tasks) : [];

  return (
    <section className="panel wide">
      <div className="row between">
        <h2>Raw stack samples</h2>
        <div className="row">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === "threads"} className={tab === "threads" ? "tab on" : "tab"} onClick={() => setTab("threads")}>OS threads</button>
            <button role="tab" aria-selected={tab === "tasks"} className={tab === "tasks" ? "tab on" : "tab"} onClick={() => setTab("tasks")}>Asyncio tasks</button>
          </div>
          <button className="btn" onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
        </div>
      </div>
      {!snap && <p className="hint">Waiting for the first sample. Attach to a process to begin.</p>}
      <div className="stacks">
        {items?.map((t) => (
          <div className="stack" key={t.name}>
            <div className="stack-name">{t.name}</div>
            <pre className="mono">
              {t.frames.map((f, i) => (
                <div key={i} className={f.includes("blocking") ? "frame hot" : "frame"}>{f}</div>
              ))}
            </pre>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------------------------------- App ---------------------------------- */
export default function TachyonPulseWeek1() {
  const [attachedPid, setAttachedPid] = useState(null);
  const [workload, setWorkload] = useState({
    memory_leak: { enabled: false, intensity: 2 },
    cpu_spike: { enabled: false, intensity: 2 },
    loop_blocker: { enabled: false, intensity: 2 },
  });
  const { history, latest, mode } = useMetricsStream(workload, attachedPid);

  const series = useMemo(() => ({
    cpu: history.map((h) => h.cpu),
    rss: history.map((h) => h.rss_mb),
    lag: history.map((h) => h.loop_lag_ms),
  }), [history]);

  const blocked = latest && latest.loop_lag_ms > CONFIG.LAG_THRESHOLD_MS;
  const modeLabel = { connecting: "Connecting…", live: "Live stream", mock: "Demo data (no backend)" }[mode];

  return (
    <div className="tp">
      <style>{CSS}</style>
      <header className="top">
        <div>
          <h1>TachyonPulse</h1>
          <p className="hint">Attach to a live Python process and see what is slowing it down.</p>
        </div>
        <div className="status">
          <span className={`dot ${mode}`} />
          <span>{modeLabel}</span>
          <span className="sep" />
          <span>{attachedPid ? <>Attached to PID <b className="mono">{attachedPid}</b></> : "Not attached"}</span>
        </div>
      </header>

      <main className="grid">
        <AttachPanel
          attachedPid={attachedPid}
          onAttach={setAttachedPid}
          onDetach={() => setAttachedPid(null)}
          mode={mode}
        />
        <WorkloadPanel workload={workload} setWorkload={setWorkload} mode={mode} />

        <section className="panel wide">
          <div className="row between">
            <h2>Live metrics</h2>
            {blocked && (
              <span className="badge" role="status">
                Event loop blocked for {latest.loop_lag_ms.toFixed(0)} ms (limit {CONFIG.LAG_THRESHOLD_MS} ms)
              </span>
            )}
          </div>
          <div className="metrics">
            <Metric label="CPU" unit="%" color="#C0392B" max={100}
              value={latest ? latest.cpu.toFixed(0) : "–"} history={series.cpu} />
            <Metric label="Memory (RSS)" unit=" MB" color="#0E7C86"
              value={latest ? latest.rss_mb.toFixed(0) : "–"} history={series.rss} />
            <Metric label="Event-loop lag" unit=" ms" color="#B8680A"
              max={Math.max(100, ...series.lag)} threshold={CONFIG.LAG_THRESHOLD_MS}
              value={latest ? latest.loop_lag_ms.toFixed(1) : "–"} history={series.lag} alert={blocked} />
          </div>
        </section>

        <StackViewer latest={latest} />
      </main>
    </div>
  );
}

/* --------------------------------- Styles -------------------------------- */
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap');
.tp{--bg:#E8EBEE;--panel:#F8F9FA;--ink:#1B2733;--muted:#5B6874;--line:#CBD2D9;--teal:#0E7C86;--red:#C0392B;--amber:#B8680A;
  font-family:'IBM Plex Sans',system-ui,sans-serif;background:var(--bg);color:var(--ink);min-height:100vh;padding:24px;box-sizing:border-box}
.tp *{box-sizing:border-box}
.tp .mono{font-family:'JetBrains Mono',ui-monospace,Consolas,monospace}
.tp h1{margin:0;font-size:28px;font-weight:600;letter-spacing:-.01em}
.tp h2{margin:0 0 4px;font-size:17px;font-weight:600}
.tp .hint{color:var(--muted);font-size:13px;margin:2px 0 12px}
.tp .top{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;max-width:1180px;margin:0 auto 20px}
.tp .status{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)}
.tp .sep{width:1px;height:14px;background:var(--line)}
.tp .dot{width:9px;height:9px;border-radius:50%;background:var(--muted)}
.tp .dot.live{background:var(--teal)} .tp .dot.mock{background:var(--amber)}
.tp .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;max-width:1180px;margin:0 auto}
.tp .panel{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:18px}
.tp .wide{grid-column:1 / -1}
.tp .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tp .between{justify-content:space-between}
.tp .input{flex:1;min-width:140px;padding:9px 10px;border:1px solid var(--line);border-radius:4px;background:#fff;color:var(--ink);font-size:14px}
.tp .btn{padding:8px 14px;border:1px solid var(--line);border-radius:4px;background:#fff;color:var(--ink);font:inherit;font-size:13px;cursor:pointer}
.tp .btn:hover{border-color:var(--ink)}
.tp .btn.primary{background:var(--ink);color:#fff;border-color:var(--ink)}
.tp .btn:disabled{opacity:.5;cursor:default}
.tp button:focus-visible,.tp input:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
.tp .error{color:var(--red);font-size:13px;margin:8px 0 0}
.tp .proc-list{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px}
.tp .proc{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px;border:1px solid var(--line);border-radius:4px;background:#fff}
.tp .proc.active{border-color:var(--teal);box-shadow:inset 3px 0 0 var(--teal)}
.tp .pid{color:var(--teal);margin-right:6px}
.tp .cmd{font-size:12px;color:var(--muted);margin-top:3px;word-break:break-all}
.tp .workload{padding:12px 0;border-top:1px solid var(--line)}
.tp .workload:first-of-type{border-top:0}
.tp .switch{display:flex;gap:12px;align-items:flex-start;cursor:pointer}
.tp .switch input{position:absolute;opacity:0}
.tp .track{flex:none;width:38px;height:22px;border-radius:11px;background:#B4BDC6;position:relative;transition:background .15s;margin-top:2px}
.tp .track::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}
.tp .switch input:checked + .track::after{transform:translateX(16px)}
.tp .switch input:focus-visible + .track{outline:2px solid var(--teal);outline-offset:2px}
.tp .wl-text{display:flex;flex-direction:column}
.tp .wl-text .hint{margin:0}
.tp .intensity{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--muted);margin:8px 0 0 50px}
.tp .intensity input{flex:1;max-width:200px}
.tp .metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:10px}
.tp .metric{padding:12px;border:1px solid var(--line);border-radius:4px;background:#fff}
.tp .metric-alert{border-color:var(--amber);box-shadow:inset 0 3px 0 var(--amber)}
.tp .metric-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px}
.tp .metric-label{font-size:13px;color:var(--muted)}
.tp .metric-value{font-size:26px;font-weight:600;font-variant-numeric:tabular-nums}
.tp .metric-value small{font-size:13px;color:var(--muted);font-weight:400}
.tp .spark{width:100%;height:56px;display:block}
.tp .threshold{stroke:var(--amber);stroke-width:1;stroke-dasharray:4 3}
.tp .badge{background:var(--amber);color:#fff;font-size:12px;padding:5px 10px;border-radius:4px}
.tp .tabs{display:flex;border:1px solid var(--line);border-radius:4px;overflow:hidden}
.tp .tab{padding:7px 12px;border:0;background:#fff;font:inherit;font-size:13px;cursor:pointer;color:var(--muted)}
.tp .tab.on{background:var(--ink);color:#fff}
.tp .stacks{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin-top:12px}
.tp .stack{border:1px solid var(--line);border-radius:4px;background:#fff}
.tp .stack-name{padding:8px 12px;border-bottom:1px solid var(--line);font-size:13px;font-weight:600}
.tp .stack pre{margin:0;padding:10px 12px;font-size:12px;line-height:1.7;overflow-x:auto}
.tp .frame{white-space:pre}
.tp .frame.hot{color:var(--red);font-weight:500}
@media (max-width:860px){.tp .grid{grid-template-columns:1fr}.tp .metrics{grid-template-columns:1fr}.tp{padding:14px}}
@media (prefers-reduced-motion:reduce){.tp *{transition:none!important}}
`;
