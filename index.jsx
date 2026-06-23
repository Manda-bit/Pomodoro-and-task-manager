import React, { useReducer, useEffect, useRef, useState, useCallback, useMemo } from "react";
import {
  Play, Pause, RotateCcw, SkipForward, Settings, Plus, Check, X,
  Flame, Trophy, BarChart3, Timer as TimerIcon, Archive, Volume2,
  VolumeX, CloudRain, Coffee, Trees, Waves, GripVertical, ChevronRight
} from "lucide-react";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell, ReferenceLine
} from "recharts";

/* =========================================================================
   STATE MACHINE — useTimer
   -------------------------------------------------------------------------
   idle ──START──> running ──PAUSE──> paused ──START──> running
     ^                 │                                   │
     │                 └──────────────TICK→0────────────────┘
     │                          (auto-advances mode)
     └──────────────────────RESET (from any state)

   mode ∈ { focus, short, long } cycles:
   focus → short → focus → short → focus → short → focus → long → (repeat)
   ========================================================================= */

const DEFAULT_SETTINGS = {
  focus: 25,
  short: 5,
  long: 15,
  longBreakInterval: 4,
  autoStart: false,
  dailyGoal: 8,
};

const MODE_META = {
  focus: { label: "Focus", bg: "#0B1220", card: "#141E33", accent: "#EF4444", soft: "#1E293B" },
  short: { label: "Short Break", bg: "#0B2422", card: "#11332F", accent: "#2DD4BF", soft: "#134E4A" },
  long: { label: "Long Break", bg: "#1A1330", card: "#241B3D", accent: "#A78BFA", soft: "#2E1F4F" },
};

function initTimerState(settings) {
  return {
    status: "idle", // idle | running | paused
    mode: "focus",
    secondsLeft: settings.focus * 60,
    pomodoroInCycle: 0, // focus sessions completed since last long break (0..interval)
    totalCompletedToday: 0,
    event: null, // transient completion event for side effects
  };
}

function durationFor(mode, settings) {
  return (mode === "focus" ? settings.focus : mode === "short" ? settings.short : settings.long) * 60;
}

function timerReducer(state, action) {
  switch (action.type) {
    case "START":
      return { ...state, status: "running" };
    case "PAUSE":
      return state.status === "running" ? { ...state, status: "paused" } : state;
    case "RESET":
      return { ...state, status: "idle", secondsLeft: durationFor(state.mode, action.settings) };
    case "SET_MODE":
      return {
        ...state,
        status: "idle",
        mode: action.mode,
        secondsLeft: durationFor(action.mode, action.settings),
      };
    case "TICK": {
      if (state.status !== "running") return state;
      const next = state.secondsLeft - 1;
      if (next > 0) return { ...state, secondsLeft: next };
      // session complete -> compute next mode
      return advance(state, action.settings, false);
    }
    case "SKIP":
      return advance(state, action.settings, true);
    case "CLEAR_EVENT":
      return { ...state, event: null };
    default:
      return state;
  }
}

function advance(state, settings, wasSkipped) {
  const finishedMode = state.mode;
  let pomodoroInCycle = state.pomodoroInCycle;
  let nextMode = "focus";
  let totalCompletedToday = state.totalCompletedToday;

  if (finishedMode === "focus") {
    if (!wasSkipped) {
      pomodoroInCycle += 1;
      totalCompletedToday += 1;
    }
    nextMode = pomodoroInCycle > 0 && pomodoroInCycle % settings.longBreakInterval === 0 ? "long" : "short";
    if (nextMode === "long") pomodoroInCycle = 0; // reset cycle after long break is taken
  } else {
    nextMode = "focus";
  }

  const event = {
    finishedMode,
    wasSkipped,
    completed: !wasSkipped,
    durationMin: finishedMode === "focus" ? settings.focus : finishedMode === "short" ? settings.short : settings.long,
    at: Date.now(),
  };

  return {
    ...state,
    mode: nextMode,
    secondsLeft: durationFor(nextMode, settings),
    pomodoroInCycle,
    totalCompletedToday,
    status: settings.autoStart && !wasSkipped ? "running" : "idle",
    event,
  };
}

/* =========================================================================
   AUDIO ENGINE — chime + ambient sounds, synthesized with Web Audio API
   (no audio files: oscillators, noise buffers, and biquad filters only)
   ========================================================================= */

function useAudioEngine() {
  const ctxRef = useRef(null);
  const ambientRef = useRef({ nodes: [], gain: null, kind: null });

  const ctx = () => {
    if (!ctxRef.current) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctxRef.current = new AC();
    }
    if (ctxRef.current.state === "suspended") ctxRef.current.resume();
    return ctxRef.current;
  };

  // Three ascending tones with a soft envelope = "gentle chime"
  const playChime = useCallback(() => {
    const c = ctx();
    const now = c.currentTime;
    const notes = [523.25, 659.25, 783.99]; // C5 E5 G5
    notes.forEach((freq, i) => {
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = now + i * 0.18;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.18, start + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.9);
      osc.connect(gain).connect(c.destination);
      osc.start(start);
      osc.stop(start + 1);
    });
  }, []);

  const stopAmbient = useCallback(() => {
    const a = ambientRef.current;
    a.nodes.forEach((n) => { try { n.stop && n.stop(); } catch (e) {} });
    a.nodes = [];
    a.kind = null;
  }, []);

  const makeNoiseBuffer = (c) => {
    const len = c.sampleRate * 2;
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  };

  const startAmbient = useCallback((kind, volume) => {
    stopAmbient();
    if (kind === "none") return;
    const c = ctx();
    const gain = c.createGain();
    gain.gain.value = volume;
    gain.connect(c.destination);
    ambientRef.current.gain = gain;
    ambientRef.current.kind = kind;
    const nodes = [];

    const noiseSrc = () => {
      const src = c.createBufferSource();
      src.buffer = makeNoiseBuffer(c);
      src.loop = true;
      return src;
    };

    if (kind === "white") {
      const src = noiseSrc();
      src.connect(gain);
      src.start();
      nodes.push(src);
    } else if (kind === "rain") {
      const src = noiseSrc();
      const filter = c.createBiquadFilter();
      filter.type = "highpass";
      filter.frequency.value = 1200;
      src.connect(filter).connect(gain);
      src.start();
      nodes.push(src);
      // occasional droplet "ticks"
      const dropInterval = setInterval(() => {
        const o = c.createOscillator();
        const g = c.createGain();
        o.frequency.value = 1800 + Math.random() * 800;
        g.gain.setValueAtTime(0.04, c.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.08);
        o.connect(g).connect(gain);
        o.start();
        o.stop(c.currentTime + 0.1);
      }, 220);
      nodes.push({ stop: () => clearInterval(dropInterval) });
    } else if (kind === "cafe") {
      const src = noiseSrc();
      const filter = c.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 900;
      const rumble = c.createOscillator();
      rumble.type = "sine";
      rumble.frequency.value = 90;
      const rumbleGain = c.createGain();
      rumbleGain.gain.value = 0.05;
      rumble.connect(rumbleGain).connect(gain);
      rumble.start();
      src.connect(filter).connect(gain);
      src.start();
      nodes.push(src, rumble);
    } else if (kind === "forest") {
      const src = noiseSrc();
      const filter = c.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.value = 600;
      filter.Q.value = 0.6;
      src.connect(filter).connect(gain);
      src.start();
      nodes.push(src);
      const chirp = setInterval(() => {
        if (Math.random() > 0.6) return;
        const o = c.createOscillator();
        const g = c.createGain();
        o.type = "sine";
        const base = 1800 + Math.random() * 1200;
        o.frequency.setValueAtTime(base, c.currentTime);
        o.frequency.exponentialRampToValueAtTime(base * 1.3, c.currentTime + 0.06);
        g.gain.setValueAtTime(0.03, c.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.15);
        o.connect(g).connect(gain);
        o.start();
        o.stop(c.currentTime + 0.2);
      }, 900);
      nodes.push({ stop: () => clearInterval(chirp) });
    }
    ambientRef.current.nodes = nodes;
  }, [stopAmbient]);

  const setAmbientVolume = useCallback((v) => {
    if (ambientRef.current.gain) ambientRef.current.gain.gain.value = v;
  }, []);

  return { playChime, startAmbient, stopAmbient, setAmbientVolume };
}

/* ========================================================================= */

function notify(title, body) {
  if (typeof Notification === "undefined") return;
  if (Notification.permission === "granted") {
    try { new Notification(title, { body }); } catch (e) {}
  }
}

function ensureNotificationPermission() {
  if (typeof Notification === "undefined") return;
  if (Notification.permission === "default") Notification.requestPermission();
}

function fmtTime(totalSeconds) {
  const m = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const s = Math.floor(totalSeconds % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function todayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function lastNDays(n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    out.push(todayKey(d));
  }
  return out;
}

const PROJECT_PALETTE = ["#EF4444", "#2DD4BF", "#A78BFA", "#FBBF24", "#60A5FA", "#FB7185", "#34D399"];
function colorForProject(name, map) {
  if (!map[name]) {
    const used = Object.values(map).length;
    map[name] = PROJECT_PALETTE[used % PROJECT_PALETTE.length];
  }
  return map[name];
}

let idCounter = 1;
const nextId = () => `id-${idCounter++}`;

/* =========================================================================
   TIMER RING — circular SVG progress that depletes as time passes
   ========================================================================= */
function TimerRing({ progress, color, size = 280 }) {
  const stroke = 10;
  const r = (size - stroke) / 2;
  const c = size / 2;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - progress);
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: "rotate(-90deg)" }}>
      <circle cx={c} cy={c} r={r} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth={stroke} />
      <circle
        cx={c} cy={c} r={r} fill="none" stroke={color} strokeWidth={stroke}
        strokeDasharray={circumference} strokeDashoffset={offset}
        strokeLinecap="round"
        style={{ transition: "stroke-dashoffset 0.4s linear" }}
      />
    </svg>
  );
}

/* =========================================================================
   POMODORO STRING — signature element: a strand of tomatoes that fills in
   as focus sessions complete within the current cycle
   ========================================================================= */
function PomodoroString({ filled, total, accent }) {
  return (
    <div style={{ display: "flex", gap: 8, justifyContent: "center", marginTop: 18 }}>
      {Array.from({ length: total }).map((_, i) => (
        <div
          key={i}
          title={i < filled ? "Completed" : "Remaining"}
          style={{
            width: 14, height: 14, borderRadius: "50% 50% 50% 0",
            transform: "rotate(45deg)",
            background: i < filled ? accent : "rgba(255,255,255,0.12)",
            boxShadow: i < filled ? `0 0 10px ${accent}66` : "none",
            transition: "all 0.3s ease",
          }}
        />
      ))}
    </div>
  );
}

/* =========================================================================
   TASK FORM
   ========================================================================= */
function TaskForm({ onAdd, onClose, projects }) {
  const [name, setName] = useState("");
  const [project, setProject] = useState(projects[0] || "");
  const [customProject, setCustomProject] = useState("");
  const [estimate, setEstimate] = useState(2);
  const [priority, setPriority] = useState("Medium");
  const [dueDate, setDueDate] = useState("");

  const submit = () => {
    if (!name.trim()) return;
    const proj = customProject.trim() || project || "General";
    onAdd({ name: name.trim(), project: proj, estimate: Number(estimate), priority, dueDate });
    onClose();
  };

  const inputStyle = {
    width: "100%", padding: "9px 12px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.12)",
    background: "rgba(255,255,255,0.05)", color: "#E2E8F0", fontSize: 14, outline: "none",
  };
  const labelStyle = { fontSize: 12, color: "#94A3B8", marginBottom: 5, display: "block" };

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "#141E33", borderRadius: 16, padding: 24, width: 360, border: "1px solid rgba(255,255,255,0.08)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <h3 style={{ margin: 0, color: "#E2E8F0", fontFamily: "'Space Grotesk', sans-serif" }}>New task</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#94A3B8", cursor: "pointer" }}><X size={18} /></button>
        </div>
        <div style={{ marginBottom: 12 }}>
          <label style={labelStyle}>Task name</label>
          <input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} placeholder="Write the quarterly report" autoFocus />
        </div>
        <div style={{ marginBottom: 12, display: "flex", gap: 8 }}>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>Project</label>
            <select style={inputStyle} value={project} onChange={(e) => setProject(e.target.value)}>
              {projects.length === 0 && <option value="">General</option>}
              {projects.map((p) => <option key={p} value={p}>{p}</option>)}
              <option value="">+ New project below</option>
            </select>
          </div>
        </div>
        <div style={{ marginBottom: 12 }}>
          <label style={labelStyle}>New project name (optional)</label>
          <input style={inputStyle} value={customProject} onChange={(e) => setCustomProject(e.target.value)} placeholder="e.g. Marketing" />
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>Estimated 🍅</label>
            <input type="number" min={1} max={10} style={inputStyle} value={estimate} onChange={(e) => setEstimate(e.target.value)} />
          </div>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>Priority</label>
            <select style={inputStyle} value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option>Low</option><option>Medium</option><option>High</option>
            </select>
          </div>
        </div>
        <div style={{ marginBottom: 18 }}>
          <label style={labelStyle}>Due date (optional)</label>
          <input type="date" style={inputStyle} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </div>
        <button onClick={submit} style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: "none", background: "#EF4444", color: "white", fontWeight: 600, cursor: "pointer" }}>
          Add task
        </button>
      </div>
    </div>
  );
}

/* =========================================================================
   TASK CARD
   ========================================================================= */
const PRIORITY_COLOR = { Low: "#60A5FA", Medium: "#FBBF24", High: "#EF4444" };

function TaskCard({ task, projectColor, isActive, onFocus, onComplete, onDragStart, onDragOver, onDrop, dragging }) {
  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      style={{
        background: isActive ? "rgba(239,68,68,0.1)" : "rgba(255,255,255,0.04)",
        border: isActive ? "1px solid rgba(239,68,68,0.5)" : "1px solid rgba(255,255,255,0.07)",
        borderRadius: 10, padding: "10px 12px", marginBottom: 8,
        opacity: dragging ? 0.4 : 1, cursor: "grab",
        transition: "background 0.2s, border 0.2s",
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <GripVertical size={14} style={{ color: "#475569", marginTop: 3, flexShrink: 0 }} />
        <button
          onClick={() => onComplete(task.id)}
          style={{
            width: 18, height: 18, borderRadius: 5, border: "1.5px solid #475569",
            background: "transparent", cursor: "pointer", marginTop: 1, flexShrink: 0,
            display: "flex", alignItems: "center", justifyContent: "center", padding: 0,
          }}
        >
          {task.done && <Check size={12} color="#34D399" />}
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: "#E2E8F0", fontSize: 14, fontWeight: 500 }}>{task.name}</div>
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 5, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 5, background: `${projectColor}22`, color: projectColor, fontWeight: 600 }}>
              {task.project}
            </span>
            <span style={{ fontSize: 11, color: PRIORITY_COLOR[task.priority] }}>● {task.priority}</span>
            <span style={{ fontSize: 11, color: "#94A3B8" }}>🍅 {task.completedPomodoros}/{task.estimate}</span>
            {task.dueDate && <span style={{ fontSize: 11, color: "#64748B" }}>Due {task.dueDate}</span>}
          </div>
        </div>
        <button
          onClick={() => onFocus(task.id)}
          title="Set as active task"
          style={{
            background: isActive ? "#EF4444" : "rgba(255,255,255,0.06)",
            color: isActive ? "white" : "#94A3B8",
            border: "none", borderRadius: 7, padding: "5px 9px", fontSize: 11,
            cursor: "pointer", flexShrink: 0, fontWeight: 600,
          }}
        >
          {isActive ? "Focusing" : "Focus"}
        </button>
      </div>
    </div>
  );
}

/* =========================================================================
   STATS PAGE
   ========================================================================= */
function StatsPage({ log, archive, settings }) {
  const today = todayKey();
  const todayFocus = log.filter((l) => l.day === today && l.mode === "focus" && l.completed);
  const todayMinutes = todayFocus.reduce((s, l) => s + l.durationMin, 0);
  const tasksCompletedToday = archive.filter((a) => a.completedDay === today).length;

  const hourCounts = useMemo(() => {
    const counts = {};
    todayFocus.forEach((l) => { counts[l.hour] = (counts[l.hour] || 0) + 1; });
    return Object.entries(counts).map(([hour, count]) => ({ hour: `${hour}:00`, count })).sort((a, b) => a.count - b.count);
  }, [todayFocus]);
  const mostFocusedHour = hourCounts.length ? hourCounts[hourCounts.length - 1].hour : "—";

  const days = lastNDays(7);
  const weekly = days.map((d) => {
    const count = log.filter((l) => l.day === d && l.mode === "focus" && l.completed).length;
    return { day: d.slice(5), count };
  });

  const projectMap = {};
  const weekAgo = days[0];
  const projTotals = {};
  log.filter((l) => l.mode === "focus" && l.completed && l.day >= weekAgo).forEach((l) => {
    projTotals[l.project || "General"] = (projTotals[l.project || "General"] || 0) + l.durationMin;
  });
  const donutData = Object.entries(projTotals).map(([name, minutes]) => ({ name, minutes }));

  const completedTotal = log.filter((l) => l.mode === "focus" && l.completed).length;
  const interruptedTotal = log.filter((l) => l.mode === "focus" && !l.completed).length;
  const focusScore = Math.round((completedTotal / Math.max(interruptedTotal, 1)) * 100);

  const byDay = {};
  log.filter((l) => l.mode === "focus" && l.completed).forEach((l) => { byDay[l.day] = (byDay[l.day] || 0) + 1; });
  const mostInDay = Object.values(byDay).reduce((a, b) => Math.max(a, b), 0);

  let longestStreak = 0, curStreak = 0;
  log.filter((l) => l.mode === "focus").forEach((l) => {
    if (l.completed) { curStreak += 1; longestStreak = Math.max(longestStreak, curStreak); }
    else curStreak = 0;
  });

  const cardStyle = { background: "rgba(255,255,255,0.04)", borderRadius: 14, padding: 18, border: "1px solid rgba(255,255,255,0.07)" };
  const labelStyle = { fontSize: 12, color: "#94A3B8", marginBottom: 8, fontWeight: 600, letterSpacing: 0.3 };

  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 16, padding: "0 4px 24px" }}>
      <div style={cardStyle}>
        <div style={labelStyle}>TODAY</div>
        <div style={{ display: "flex", gap: 20 }}>
          <div><div style={{ fontSize: 28, fontWeight: 700, color: "#EF4444" }}>{todayFocus.length}</div><div style={{ fontSize: 11, color: "#94A3B8" }}>pomodoros</div></div>
          <div><div style={{ fontSize: 28, fontWeight: 700, color: "#E2E8F0" }}>{todayMinutes}</div><div style={{ fontSize: 11, color: "#94A3B8" }}>focus min</div></div>
          <div><div style={{ fontSize: 28, fontWeight: 700, color: "#E2E8F0" }}>{tasksCompletedToday}</div><div style={{ fontSize: 11, color: "#94A3B8" }}>tasks done</div></div>
        </div>
        <div style={{ marginTop: 10, fontSize: 12, color: "#64748B" }}>Most focused hour: <b style={{ color: "#A78BFA" }}>{mostFocusedHour}</b></div>
      </div>

      <div style={cardStyle}>
        <div style={labelStyle}>FOCUS SCORE</div>
        <div style={{ fontSize: 40, fontWeight: 700, color: "#2DD4BF" }}>{focusScore}</div>
        <div style={{ fontSize: 12, color: "#64748B" }}>completed vs interrupted pomodoros, all time</div>
      </div>

      <div style={{ ...cardStyle, gridColumn: "span 2" }}>
        <div style={labelStyle}>LAST 7 DAYS vs GOAL ({settings.dailyGoal}/day)</div>
        <ResponsiveContainer width="100%" height={160}>
          <BarChart data={weekly}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
            <XAxis dataKey="day" tick={{ fill: "#94A3B8", fontSize: 11 }} axisLine={false} tickLine={false} />
            <YAxis tick={{ fill: "#94A3B8", fontSize: 11 }} axisLine={false} tickLine={false} width={24} />
            <Tooltip contentStyle={{ background: "#1E293B", border: "none", borderRadius: 8 }} labelStyle={{ color: "#E2E8F0" }} />
            <ReferenceLine y={settings.dailyGoal} stroke="#FBBF24" strokeDasharray="4 4" />
            <Bar dataKey="count" fill="#EF4444" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      <div style={cardStyle}>
        <div style={labelStyle}>PROJECTS THIS WEEK</div>
        {donutData.length === 0 ? (
          <div style={{ color: "#64748B", fontSize: 13, padding: "20px 0" }}>No focus time logged yet.</div>
        ) : (
          <ResponsiveContainer width="100%" height={160}>
            <PieChart>
              <Pie data={donutData} dataKey="minutes" nameKey="name" innerRadius={40} outerRadius={65} paddingAngle={3}>
                {donutData.map((entry, i) => <Cell key={entry.name} fill={PROJECT_PALETTE[i % PROJECT_PALETTE.length]} />)}
              </Pie>
              <Tooltip contentStyle={{ background: "#1E293B", border: "none", borderRadius: 8 }} formatter={(v) => `${v} min`} />
            </PieChart>
          </ResponsiveContainer>
        )}
      </div>

      <div style={cardStyle}>
        <div style={labelStyle}>PERSONAL RECORDS</div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
          <Trophy size={18} color="#FBBF24" />
          <div><div style={{ color: "#E2E8F0", fontWeight: 700 }}>{mostInDay}</div><div style={{ fontSize: 11, color: "#94A3B8" }}>most pomodoros in a day</div></div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Flame size={18} color="#EF4444" />
          <div><div style={{ color: "#E2E8F0", fontWeight: 700 }}>{longestStreak}</div><div style={{ fontSize: 11, color: "#94A3B8" }}>longest streak (no interruptions)</div></div>
        </div>
      </div>
    </div>
  );
}

/* =========================================================================
   SETTINGS MODAL
   ========================================================================= */
function SettingsModal({ settings, onSave, onClose }) {
  const [s, setS] = useState(settings);
  const field = (label, key, min, max) => (
    <div style={{ marginBottom: 12 }}>
      <label style={{ fontSize: 12, color: "#94A3B8", display: "block", marginBottom: 5 }}>{label}</label>
      <input
        type="number" min={min} max={max} value={s[key]}
        onChange={(e) => setS({ ...s, [key]: Number(e.target.value) })}
        style={{ width: "100%", padding: "8px 12px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.12)", background: "rgba(255,255,255,0.05)", color: "#E2E8F0" }}
      />
    </div>
  );
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "#141E33", borderRadius: 16, padding: 24, width: 340, border: "1px solid rgba(255,255,255,0.08)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 16 }}>
          <h3 style={{ margin: 0, color: "#E2E8F0", fontFamily: "'Space Grotesk', sans-serif" }}>Settings</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", color: "#94A3B8", cursor: "pointer" }}><X size={18} /></button>
        </div>
        {field("Focus duration (min)", "focus", 1, 60)}
        {field("Short break (min)", "short", 1, 30)}
        {field("Long break (min)", "long", 5, 60)}
        {field("Long break interval (every N)", "longBreakInterval", 2, 8)}
        {field("Daily goal (pomodoros)", "dailyGoal", 1, 20)}
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "#E2E8F0", margin: "14px 0" }}>
          <input type="checkbox" checked={s.autoStart} onChange={(e) => setS({ ...s, autoStart: e.target.checked })} />
          Auto-start next session
        </label>
        <button onClick={() => { onSave(s); onClose(); }} style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: "none", background: "#EF4444", color: "white", fontWeight: 600, cursor: "pointer" }}>
          Save settings
        </button>
      </div>
    </div>
  );
}

/* =========================================================================
   APP
   ========================================================================= */
export default function App() {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [state, dispatch] = useReducer(timerReducer, settings, initTimerState);
  const [tasks, setTasks] = useState([]);
  const [archive, setArchive] = useState([]);
  const [activeTaskId, setActiveTaskId] = useState(null);
  const [log, setLog] = useState([]);
  const [page, setPage] = useState("timer"); // timer | stats | archive
  const [showSettings, setShowSettings] = useState(false);
  const [showTaskForm, setShowTaskForm] = useState(false);
  const [ambient, setAmbient] = useState("none");
  const [ambientVolume, setAmbientVolume] = useState(0.35);
  const [muted, setMuted] = useState(false);
  const [dragIndex, setDragIndex] = useState(null);
  const projectColorMap = useRef({});

  const audio = useAudioEngine();
  const meta = MODE_META[state.mode];

  // ticking
  useEffect(() => {
    if (state.status !== "running") return;
    const id = setInterval(() => dispatch({ type: "TICK", settings }), 1000);
    return () => clearInterval(id);
  }, [state.status, settings]);

  // page title
  useEffect(() => {
    const activeTask = tasks.find((t) => t.id === activeTaskId);
    const label = activeTask ? activeTask.name : meta.label;
    document.title = `⏱ ${fmtTime(state.secondsLeft)} - ${label} | Pomodoro`;
    return () => { document.title = "Pomodoro"; };
  }, [state.secondsLeft, activeTaskId, tasks, meta.label]);

  // handle completion events (sound, notification, logging, task increment)
  useEffect(() => {
    if (!state.event) return;
    const ev = state.event;
    if (!muted) audio.playChime();
    const activeTask = tasks.find((t) => t.id === activeTaskId);
    notify(
      ev.completed ? `${MODE_META[ev.finishedMode].label} complete` : `${MODE_META[ev.finishedMode].label} skipped`,
      ev.finishedMode === "focus" && activeTask ? `Logged a pomodoro to "${activeTask.name}"` : "Time for the next session."
    );
    const now = new Date();
    setLog((prev) => [...prev, {
      mode: ev.finishedMode,
      completed: ev.completed,
      durationMin: ev.durationMin,
      day: todayKey(now),
      hour: now.getHours(),
      project: ev.finishedMode === "focus" && activeTask ? activeTask.project : null,
      taskId: ev.finishedMode === "focus" ? activeTaskId : null,
    }]);
    if (ev.finishedMode === "focus" && ev.completed && activeTaskId) {
      setTasks((prev) => prev.map((t) => t.id === activeTaskId ? { ...t, completedPomodoros: t.completedPomodoros + 1 } : t));
    }
    dispatch({ type: "CLEAR_EVENT" });
  }, [state.event]); // eslint-disable-line react-hooks/exhaustive-deps

  // ambient sound: only while focusing and running
  useEffect(() => {
    if (state.mode === "focus" && state.status === "running" && ambient !== "none" && !muted) {
      audio.startAmbient(ambient, ambientVolume);
    } else {
      audio.stopAmbient();
    }
  }, [state.mode, state.status, ambient, muted]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { audio.setAmbientVolume(ambientVolume); }, [ambientVolume]); // eslint-disable-line react-hooks/exhaustive-deps

  // keyboard shortcut: space toggles start/pause
  useEffect(() => {
    const handler = (e) => {
      if (e.code === "Space" && !["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) {
        e.preventDefault();
        toggleStartPause();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [state.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleStartPause = () => {
    ensureNotificationPermission();
    dispatch({ type: state.status === "running" ? "PAUSE" : "START", settings });
  };

  const addTask = (data) => {
    setTasks((prev) => [...prev, { id: nextId(), done: false, completedPomodoros: 0, createdAt: Date.now(), ...data }]);
  };

  const completeTask = (id) => {
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    if (task.done) { setTasks((prev) => prev.map((t) => t.id === id ? { ...t, done: false } : t)); return; }
    setArchive((prev) => [...prev, { ...task, done: true, completedAt: Date.now(), completedDay: todayKey() }]);
    setTasks((prev) => prev.filter((t) => t.id !== id));
    if (activeTaskId === id) setActiveTaskId(null);
  };

  const reorder = (from, to) => {
    setTasks((prev) => {
      const arr = [...prev];
      const [moved] = arr.splice(from, 1);
      arr.splice(to, 0, moved);
      return arr;
    });
  };

  const projects = useMemo(() => {
    const names = Array.from(new Set([...tasks, ...archive].map((t) => t.project)));
    names.forEach((n) => colorForProject(n, projectColorMap.current));
    return names;
  }, [tasks, archive]);

  const projectMinutes = useMemo(() => {
    const m = {};
    log.filter((l) => l.mode === "focus" && l.completed && l.project).forEach((l) => {
      m[l.project] = (m[l.project] || 0) + l.durationMin;
    });
    return m;
  }, [log]);

  const totalDuration = durationFor(state.mode, settings);
  const progress = 1 - state.secondsLeft / totalDuration;
  const activeTask = tasks.find((t) => t.id === activeTaskId);
  const cyclePos = state.mode === "focus" ? state.pomodoroInCycle : state.pomodoroInCycle;
  const sessionLabel = state.mode === "focus"
    ? `Pomodoro ${state.pomodoroInCycle + 1} of ${settings.longBreakInterval}`
    : state.mode === "short" ? "Short break" : "Long break — cycle complete";

  const focusing = state.mode === "focus";

  return (
    <div style={{
      minHeight: "100vh", background: meta.bg, transition: "background 0.6s ease",
      fontFamily: "'Inter', -apple-system, sans-serif", color: "#E2E8F0", padding: "0",
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Inter:wght@400;500;600;700&display=swap');
        * { box-sizing: border-box; }
        body { margin: 0; }
        button { font-family: inherit; }
        input, select { font-family: inherit; }
        ::selection { background: ${meta.accent}55; }
      `}</style>

      {/* top nav — hidden chrome simplified during running focus */}
      <div style={{
        display: "flex", justifyContent: "space-between", alignItems: "center",
        padding: "18px 28px", opacity: focusing && state.status === "running" ? 0.35 : 1,
        transition: "opacity 0.4s",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, fontFamily: "'Space Grotesk', sans-serif", fontWeight: 700, fontSize: 18 }}>
          <span style={{ color: meta.accent }}>●</span> Pomodoro
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {[["timer", TimerIcon, "Timer"], ["stats", BarChart3, "Stats"], ["archive", Archive, "Archive"]].map(([key, Icon, label]) => (
            <button key={key} onClick={() => setPage(key)} style={{
              display: "flex", alignItems: "center", gap: 6, padding: "7px 13px", borderRadius: 8,
              border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600,
              background: page === key ? "rgba(255,255,255,0.08)" : "transparent",
              color: page === key ? "#E2E8F0" : "#94A3B8",
            }}>
              <Icon size={14} /> {label}
            </button>
          ))}
          <button onClick={() => setShowSettings(true)} style={{ background: "transparent", border: "none", color: "#94A3B8", cursor: "pointer", padding: "7px 9px" }}>
            <Settings size={16} />
          </button>
        </div>
      </div>

      <div style={{ maxWidth: 1100, margin: "0 auto", padding: "10px 24px 60px" }}>
        {page === "stats" && <StatsPage log={log} archive={archive} settings={settings} />}

        {page === "archive" && (
          <div style={{ paddingTop: 10 }}>
            <h3 style={{ fontFamily: "'Space Grotesk', sans-serif", marginBottom: 14 }}>Archive</h3>
            {archive.length === 0 && <div style={{ color: "#64748B" }}>No completed tasks yet. Finish one to see it here.</div>}
            {archive.slice().reverse().map((t) => (
              <div key={t.id} style={{ background: "rgba(255,255,255,0.04)", borderRadius: 10, padding: "10px 14px", marginBottom: 8, display: "flex", justifyContent: "space-between" }}>
                <div>
                  <div style={{ color: "#E2E8F0", fontSize: 14, textDecoration: "line-through", opacity: 0.7 }}>{t.name}</div>
                  <div style={{ fontSize: 12, color: "#94A3B8" }}>{t.project} · 🍅 {t.completedPomodoros}/{t.estimate} actual</div>
                </div>
                <div style={{ fontSize: 12, color: "#64748B" }}>{new Date(t.completedAt).toLocaleDateString()}</div>
              </div>
            ))}
          </div>
        )}

        {page === "timer" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 360px", gap: 32, alignItems: "start" }}>
            {/* TIMER COLUMN */}
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", paddingTop: 30 }}>
              <div style={{ fontSize: 13, letterSpacing: 1.5, color: meta.accent, fontWeight: 700, textTransform: "uppercase" }}>
                {meta.label}
              </div>
              <div style={{ fontSize: 13, color: "#64748B", marginTop: 4, marginBottom: 18 }}>{sessionLabel}</div>

              <div style={{ position: "relative", width: 280, height: 280 }}>
                <TimerRing progress={progress} color={meta.accent} size={280} />
                <div style={{
                  position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
                  fontFamily: "'Space Grotesk', sans-serif", fontSize: 62, fontWeight: 700, letterSpacing: -2,
                }}>
                  {fmtTime(state.secondsLeft)}
                </div>
              </div>

              <PomodoroString filled={state.pomodoroInCycle} total={settings.longBreakInterval} accent="#EF4444" />

              <div style={{ marginTop: 26, display: "flex", gap: 10 }}>
                <button onClick={toggleStartPause} style={{
                  display: "flex", alignItems: "center", gap: 8, padding: "12px 26px", borderRadius: 12, border: "none",
                  background: meta.accent, color: "white", fontWeight: 700, fontSize: 15, cursor: "pointer",
                }}>
                  {state.status === "running" ? <Pause size={17} /> : <Play size={17} />}
                  {state.status === "running" ? "Pause" : state.status === "paused" ? "Resume" : "Start"}
                </button>
                <button onClick={() => dispatch({ type: "RESET", settings })} title="Reset" style={{
                  display: "flex", alignItems: "center", padding: "12px 16px", borderRadius: 12,
                  border: "1px solid rgba(255,255,255,0.12)", background: "transparent", color: "#94A3B8", cursor: "pointer",
                }}>
                  <RotateCcw size={17} />
                </button>
                <button onClick={() => dispatch({ type: "SKIP", settings })} title="Skip" style={{
                  display: "flex", alignItems: "center", padding: "12px 16px", borderRadius: 12,
                  border: "1px solid rgba(255,255,255,0.12)", background: "transparent", color: "#94A3B8", cursor: "pointer",
                }}>
                  <SkipForward size={17} />
                </button>
              </div>
              <div style={{ marginTop: 10, fontSize: 11, color: "#475569" }}>Press <b>Space</b> to start or pause</div>

              {/* active task */}
              <div style={{
                marginTop: 28, width: "100%", maxWidth: 380, background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.07)", borderRadius: 12, padding: "12px 16px",
              }}>
                <div style={{ fontSize: 11, color: "#64748B", marginBottom: 4, fontWeight: 600 }}>NOW WORKING ON</div>
                {activeTask ? (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ fontSize: 14, fontWeight: 500 }}>{activeTask.name}</div>
                    <div style={{ fontSize: 12, color: "#94A3B8" }}>🍅 {activeTask.completedPomodoros}/{activeTask.estimate}</div>
                  </div>
                ) : (
                  <div style={{ fontSize: 13, color: "#64748B" }}>No task selected — pick one from the list to track its time →</div>
                )}
              </div>

              {/* ambient sounds */}
              <div style={{ marginTop: 18, width: "100%", maxWidth: 380 }}>
                <div style={{ fontSize: 11, color: "#64748B", marginBottom: 8, fontWeight: 600 }}>AMBIENT SOUND</div>
                <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                  {[["none", VolumeX, "Off"], ["white", Waves, "White"], ["rain", CloudRain, "Rain"], ["cafe", Coffee, "Cafe"], ["forest", Trees, "Forest"]].map(([key, Icon, label]) => (
                    <button key={key} onClick={() => setAmbient(key)} style={{
                      flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 3, padding: "7px 4px",
                      borderRadius: 9, cursor: "pointer", fontSize: 10, fontWeight: 600,
                      border: ambient === key ? `1px solid ${meta.accent}` : "1px solid rgba(255,255,255,0.08)",
                      background: ambient === key ? `${meta.accent}1A` : "transparent",
                      color: ambient === key ? meta.accent : "#94A3B8",
                    }}>
                      <Icon size={14} /> {label}
                    </button>
                  ))}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Volume2 size={14} color="#64748B" />
                  <input type="range" min={0} max={1} step={0.05} value={ambientVolume}
                    onChange={(e) => setAmbientVolume(Number(e.target.value))} style={{ flex: 1 }} />
                  <button onClick={() => setMuted((m) => !m)} style={{ background: "none", border: "none", color: muted ? meta.accent : "#64748B", cursor: "pointer" }}>
                    {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                  </button>
                </div>
              </div>
            </div>

            {/* TASKS COLUMN */}
            <div style={{ opacity: focusing && state.status === "running" ? 0.5 : 1, transition: "opacity 0.4s" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                <h3 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 16, margin: 0 }}>Tasks</h3>
                <button onClick={() => setShowTaskForm(true)} style={{
                  display: "flex", alignItems: "center", gap: 5, background: "rgba(255,255,255,0.06)",
                  border: "none", color: "#E2E8F0", padding: "6px 11px", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: 600,
                }}>
                  <Plus size={13} /> Add
                </button>
              </div>

              {tasks.length === 0 && (
                <div style={{ color: "#64748B", fontSize: 13, padding: "16px 0" }}>No tasks yet. Add one and assign it pomodoros.</div>
              )}
              {tasks.map((t, i) => (
                <TaskCard
                  key={t.id}
                  task={t}
                  projectColor={colorForProject(t.project, projectColorMap.current)}
                  isActive={t.id === activeTaskId}
                  onFocus={(id) => setActiveTaskId(id)}
                  onComplete={completeTask}
                  dragging={dragIndex === i}
                  onDragStart={() => setDragIndex(i)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => { if (dragIndex !== null && dragIndex !== i) reorder(dragIndex, i); setDragIndex(null); }}
                />
              ))}

              {projects.length > 0 && (
                <div style={{ marginTop: 24 }}>
                  <h4 style={{ fontFamily: "'Space Grotesk', sans-serif", fontSize: 13, color: "#94A3B8", marginBottom: 10 }}>Projects — time spent</h4>
                  {projects.map((p) => (
                    <div key={p} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                        <span style={{ width: 8, height: 8, borderRadius: "50%", background: colorForProject(p, projectColorMap.current) }} />
                        <span style={{ fontSize: 13, color: "#CBD5E1" }}>{p}</span>
                      </div>
                      <span style={{ fontSize: 12, color: "#64748B" }}>{projectMinutes[p] || 0} min</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {showSettings && <SettingsModal settings={settings} onSave={setSettings} onClose={() => setShowSettings(false)} />}
      {showTaskForm && <TaskForm onAdd={addTask} onClose={() => setShowTaskForm(false)} projects={projects} />}
    </div>
  );
}
