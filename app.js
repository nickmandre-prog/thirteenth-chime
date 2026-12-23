"use strict";
/* The engine: live sync, pacing, and the puzzle controls. The mystery itself is in case.js. */
const ST = window.STORY;
const PEOPLE = { n: "Nicolas", e: "Elizabeth", a: "Anthony", s: "Sofia" };
const IDS = Object.keys(PEOPLE);
const PLAN_MIN = 90, JOINT_MIN = ST.joint.reduce((t, j) => t + j.min, 0);

/* ---------- Helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private browsing */ } } };
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const btn = (act, label, cls = "btn", extra = "") => `<button type="button" class="${cls}" data-act="${esc(act)}" ${extra}>${label}</button>`;
const list = (names) => (names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);

/* ---------- Room and player, both kept in the link after the # ---------- */
const params = new URLSearchParams(location.hash.slice(1));
const validRoom = (r) => /^[a-z0-9]{20,64}$/.test(r || "");
const room = [params.get("room"), store.get("chateau-room")].find(validRoom) || newId();
let me = [params.get("as"), store.get("chateau-me:" + room)].find((p) => IDS.includes(p)) || null;
const roomLink = `${location.origin}${location.pathname}#room=${room}`;
store.set("chateau-room", room);
const setHash = () => history.replaceState(null, "", `#room=${room}` + (me ? `&as=${me}` : ""));
if (me) store.set("chateau-me:" + room, me);
setHash();
addEventListener("hashchange", () => location.reload());

/* ---------- Live sync ---------- */
let state = {}, ready = false, connected = false, problem = "", offset = 0;
let send = () => {}, announce = () => {};
const now = () => Date.now() + offset;

async function startFirebase() {
  const V = "https://www.gstatic.com/firebasejs/10.12.2/";
  const [{ initializeApp }, db] = await Promise.all([import(V + "firebase-app.js"), import(V + "firebase-database.js")]);
  const database = db.getDatabase(initializeApp({ databaseURL: new URL(DATABASE_URL.trim()).origin }));
  const root = db.ref(database, `rooms/${room}`);
  const failed = (e) => { problem = /permission/i.test(e.message) ? "The database refused the connection. Check that its rules are still published." : "Something went wrong while saving: " + e.message; render(); };
  send = (changes) => db.update(root, changes).catch(failed);
  let mine = null;
  announce = async () => {
    if (mine) { db.remove(mine); mine = null; }
    if (!me || !connected) return;
    const spot = mine = db.push(db.ref(database, `rooms/${room}/online/${me}`));
    await db.onDisconnect(spot).remove();
    if (spot === mine) db.set(spot, true).catch(failed);
  };
  db.onValue(db.ref(database, ".info/serverTimeOffset"), (s) => { offset = s.val() || 0; });
  db.onValue(db.ref(database, ".info/connected"), (s) => { connected = s.val() === true; if (connected) { mine = null; announce(); } render(); });
  db.onValue(root, (s) => { problem = ""; receive(s.val()); }, failed);
}

function receive(value) {
  const old = state, first = !ready;
  state = value || {};
  ready = true;
  if (!first) notice(old, state);
  settle();
  render();
}
/* Screens move together, and actions by one person are pointed out to the rest */
function notice(a, b) {
  const where = (s) => [s.phase, s.slide, s.jstep, s.jdone, s.try].join();
  if (where(a) !== where(b)) { scrollTo(0, 0); ui.msg = ""; ui.drawer = null; if (me === "n" && b.phase === "intro" && ST.intro[b.slide || 0].sound && where(a) !== where(b)) chimes(13); }
  for (const p of IDS) if (p !== me) {
    if (!isOn(a, p) && isOn(b, p)) toast(`${PEOPLE[p]} is here`);
    const n = doneCount(b, p);
    if (n > doneCount(a, p)) toast(n === ST.solo[p].list.length ? `${PEOPLE[p]} has finished every puzzle` : `${PEOPLE[p]} solved "${ST.solo[p].list[n - 1].title}"`);
  }
  if (b.said && b.said.id !== a.said?.id && b.said.by !== me) toast(b.said.t);
  if (b.jmsg?.id !== a.jmsg?.id) ui.shake = true;
}
const isOn = (s, p) => !!Object.keys(s.online?.[p] || {}).length;
const doneCount = (s, p) => ST.solo[p].list.filter((d) => s.solo?.[p]?.[d.id]?.done).length;

/* Anything that should happen by itself once the shared state allows it. Safe to run on every device. */
function settle() {
  if (state.phase === "joint" && !state.jdone) {
    const d = ST.joint[state.jstep || 0];
    if (d.type === "dials" && envReady(d) && ST.dialsNow(state.j?.[d.id]?.w || {}).every((v, i) => v === ST.DIALS[i][2])) send({ jdone: true, [`j/${d.id}/done`]: active() });
  }
}

/* ---------- Clock and pacing ---------- */
const active = () => (state.startedAt ? (state.pausedAt || now()) - state.startedAt - (state.pausedMs || 0) : 0);
const MIN = 60000;
/* Hints stay invisible until a section has run past the time it can afford. */
function hintsOpen(start, deadline, budget, step) {
  const t = active(), first = Math.min(Math.max(deadline, start + budget * .6), start + budget * 2);
  return t < first ? 0 : t < first + step ? 1 : t < first + 2 * step ? 2 : 3;
}
function soloPlace(p) {
  const defs = ST.solo[p].list, s = state.solo?.[p] || {};
  let i = defs.findIndex((d) => !s[d.id]?.next), start = state.soloAt || 0;
  if (i > 0) start = s[defs[i - 1].id].next;
  const deadline = (state.soloAt || 0) + defs.slice(0, i + 1).reduce((t, d) => t + d.min, 0) * MIN;
  return { i, d: defs[i], st: i < 0 ? null : s[defs[i].id] || {}, start, deadline };
}
const soloHints = () => { const { d, st, start, deadline } = soloPlace(me); return !d || st.done ? 0 : hintsOpen(start, deadline, d.min * MIN, (ST.solo[me].ranks ? 2 : 3) * MIN); };
function jointHints() {
  const i = state.jstep || 0, at = state.jointAt || 0;
  const scale = Math.min(1.1, Math.max(.55, (PLAN_MIN - 5 - at / MIN) / JOINT_MIN));
  const deadline = at + ST.joint.slice(0, i + 1).reduce((t, d) => t + d.min, 0) * scale * MIN;
  return state.jdone ? 0 : hintsOpen(state.jstart || at, deadline, ST.joint[i].min * scale * MIN, 2.5 * MIN);
}

/* ---------- Local interface state ---------- */
const ui = { msg: "", sel: null, drawer: null, tab: "people", busy: false, shake: false, sure: "", simon: null, lit: -1, vote: {}, down: 0 };
let toastTimer;
function toast(t) { const el = $("#toast"); el.textContent = t; el.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 3400); }
let audio;
function tone(f, len = .6, vol = .2, at = 0) {
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
    const t = audio.currentTime + at;
    for (const [k, v] of [[1, 1], [2.4, .3], [3.9, .12]]) { const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = f * k; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol * v, t + .01); g.gain.exponentialRampToValueAtTime(.0001, t + len); o.connect(g).connect(audio.destination); o.start(t); o.stop(t + len + .05); }
  } catch { /* sound is optional */ }
}
const chimes = (n) => { for (let i = 0; i < n; i++) tone(174, 2.2, .22, i * 1.25); };

/* ---------- Puzzle controls. Each has draw(d, w) and act(d, w, verb, arg) ---------- */
const val = (f, w) => w[f.k] ?? f.start ?? null;
function fieldHtml(f, w, off = false) {
  const v = val(f, w), dis = off ? "disabled" : "", s = f.step || 1;
  if (f.kind === "choice") return `<div role="group" class="field choice ${f.owner ? "o" + f.owner : ""}"><p class="legend">${f.owner ? `<i>${f.owner === me ? "Yours" : PEOPLE[f.owner]}</i>` : ""}${f.label}</p><div>${f.options.map(([k, l]) => btn(`set:${f.k}:${k}`, l, "chip", `aria-pressed="${v === k}" ${dis}`)).join("")}</div></div>`;
  const b = (n, l) => btn(`bump:${f.k}:${n}`, l, "step", `${dis} aria-label="${f.label}: ${n > 0 ? "add" : "take away"} ${Math.abs(n)}"`);
  const big = f.big, clock = f.kind === "clock";
  return `<div class="field"><b>${f.label}</b>${clock ? ST.clockFace(v) : ""}<div class="stepper">${big ? b(-big, "−" + big) : ""}${b(-s, clock ? `−${s} min` : "−" + (s > 1 ? s : ""))}<output>${clock ? ST.fmt(v) : v}</output>${b(s, clock ? `+${s} min` : "+" + (s > 1 ? s : ""))}${big ? b(big, "+" + big) : ""}</div></div>`;
}
function fieldAct(d, w, verb, arg) {
  if (verb === "set") { const [k, v] = arg.split(":"); return { set: { [k]: v } }; }
  if (verb === "bump") { const [k, n] = arg.split(":"), f = d.fields.find((x) => x.k === k); return { set: { [k]: Math.min(f.max, Math.max(f.min, val(f, w) + +n)) } }; }
}
const fieldsRight = (d, w) => Object.keys(d.ok).every((k) => { const f = d.fields.find((x) => x.k === k); return (f ? val(f, w) : w[k]) === d.ok[k]; });
const runs = (cells) => (cells.join("").match(/1+/g) || ["0"]).map((s) => (s === "0" ? 0 : s.length));

const TYPES = {
  fields: {
    draw: (d, w) => `<div class="fields">${d.fields.map((f) => fieldHtml(f, w)).join("")}</div>${btn("check", "Check", "btn")}`,
    act(d, w, verb, arg) { if (verb === "check") return fieldsRight(d, w) ? { done: true } : { msg: d.wrong(w, d.ok) }; return fieldAct(d, w, verb, arg); },
  },
  pick: {
    draw: (d) => `<div class="picks">${d.opts.map((k) => btn("pick:" + k, ST.tool(k), "pick", `aria-label="Outline of a tool"`)).join("")}</div>`,
    act: (d, w, verb, arg) => (verb === "pick" ? (arg === d.ok ? { done: true } : { msg: d.wrong(arg) }) : null),
  },
  match: {
    draw(d, w) {
      const byKey = Object.fromEntries(d.names.map((n) => [n.k, n.label])), full = d.items.every((i) => w[i.k]);
      const card = (i) => btn("sel:" + i.k, `${i.art || `<strong>${i.label}</strong>`}<span class="tag ${w[i.k] ? "" : "none"}">${w[i.k] ? byKey[w[i.k]] : "Whose?"}</span>`, "card " + i.k, `aria-pressed="${ui.sel === i.k}"`);
      const table = d.layout === "table" ? `<div class="head">Countess Honorine</div><div class="side sw">Window side</div><div class="side sf">Fireside</div>` : "";
      return `<div class="match ${d.layout}">${table}${d.items.map(card).join("")}</div><div class="namebar"><p>${ui.sel ? "Now tap a name" : full ? "Tap any one to change it" : "Tap one above to begin"}</p>${ui.sel ? `<div>${d.names.map((n) => btn("name:" + n.k, n.label, "chip", `${Object.values(w).includes(n.k) ? 'data-used="1"' : ""}`)).join("")}</div>` : ""}${full ? btn("check", "Check my answers") : ""}</div>`;
    },
    act(d, w, verb, arg) {
      if (verb === "sel") { ui.sel = ui.sel === arg ? null : arg; return {}; }
      if (verb === "name" && ui.sel) {
        const set = { [ui.sel]: arg }, at = d.items.findIndex((i) => i.k === ui.sel);
        for (const i of d.items) if (w[i.k] === arg && i.k !== ui.sel) set[i.k] = null;
        const later = [...d.items.slice(at + 1), ...d.items.slice(0, at)].find((i) => !({ ...w, ...set })[i.k]);
        ui.sel = later ? later.k : null;
        return { set };
      }
      if (verb === "check") { const n = d.items.filter((i) => w[i.k] === d.ok[i.k]).length; return n === d.items.length ? { done: true } : { msg: n ? `${n} of ${d.items.length} are right. So close to something.` : "None of those are right yet, which is impressive in its own way." }; }
    },
  },
  order: {
    draw(d, w) { const o = w.o || ""; return `<div class="frames">${d.frames.map((f) => btn("tap:" + f.k, `${f.art}${o.includes(f.k) ? `<span class="num">${o.indexOf(f.k) + 1}</span>` : ""}`, "card", `aria-pressed="${o.includes(f.k)}"`)).join("")}</div>${btn("check", "Check the order", "btn", o.length === d.frames.length ? "" : "disabled")}`; },
    act(d, w, verb, arg) {
      const o = w.o || "";
      if (verb === "tap") return { set: { o: o.includes(arg) ? o.replace(arg, "") : o + arg } };
      if (verb === "check") { if (o === d.ok) return { done: true }; let n = 0; while (o[n] === d.ok[n]) n++; return { msg: n ? `The first ${n === 1 ? "one is" : n + " are"} right. Something goes wrong after that.` : "The very first one isn't right. Which picture has the least snow?" }; }
    },
  },
  swap: {
    draw(d, w) {
      const o = w.o ? w.o.split(",").map(Number) : d.start, [W, H] = d.vb;
      ui.bg ||= {};
      const url = ui.bg[d.id] ||= `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${d.art()}</svg>`).replace(/'/g, "%27")}")`;
      return `<div class="swap" style='--cols:${d.cols};aspect-ratio:${W}/${H};--pic:${url}'>${o.map((t, i) => btn("tile:" + i, "", "tile", `aria-label="Piece ${i + 1}" aria-pressed="${ui.sel === i}" style="background-size:${d.cols * 100}% ${d.rows * 100}%;background-position:${d.cols > 1 ? (t % d.cols) / (d.cols - 1) * 100 : 0}% ${d.rows > 1 ? Math.floor(t / d.cols) / (d.rows - 1) * 100 : 0}%"`)).join("")}</div>`;
    },
    act(d, w, verb, arg) {
      if (verb !== "tile") return;
      const i = +arg;
      if (ui.sel === null) { ui.sel = i; return {}; }
      const o = w.o ? w.o.split(",").map(Number) : [...d.start], j = ui.sel;
      ui.sel = null;
      [o[i], o[j]] = [o[j], o[i]];
      return { set: { o: o.join(",") }, done: o.every((t, k) => t === k) };
    },
  },
  diff: {
    draw(d, w) {
      const found = (w.f || "").split("").filter(Boolean).map(Number), [W, H] = d.vb;
      const rings = found.map((i) => `<circle cx="${d.spots[i][0]}" cy="${d.spots[i][1]}" r="${d.spots[i][2]}" fill="none" stroke="#f6bd45" stroke-width="5"/>`).join("");
      const pic = (body, extra) => `<svg class="art" viewBox="0 0 ${W} ${H}" ${extra}>${body}${rings}</svg>`;
      return `<div class="diff"><figure>${pic(d.left(), "")}<figcaption>${d.labels[0]}</figcaption></figure><figure>${pic(d.right(), 'data-spot="1"')}<figcaption>${d.labels[1]}</figcaption></figure></div><p class="count">${found.length} of ${d.spots.length} found</p>`;
    },
    act(d, w, verb, arg) {
      if (verb !== "spot") return;
      const [x, y] = arg.split(",").map(Number), f = w.f || "";
      const hit = d.spots.map(([a, b, r], i) => [Math.hypot(a - x, b - y) / (r + 7), i]).filter((h) => h[0] <= 1).sort((a, b) => a[0] - b[0])[0];
      if (!hit) return { msg: "Those look the same. Try somewhere else." };
      if (f.includes(hit[1])) return { msg: "You've already found that one." };
      return { set: { f: f + hit[1] }, done: f.length + 1 === d.spots.length, msg: "Yes! Well spotted." };
    },
  },
  simon: {
    draw(d, w) {
      const r = w.r || 0;
      return `<div class="bells ${ui.simon?.playing ? "playing" : ""}">${d.rounds[3].split("").slice(0, 5).map((_, i) => btn("bell:" + i, `<svg class="art" viewBox="0 0 40 40"><path d="M20 4Q32 7 31 22L35 30H5L9 22Q8 7 20 4Z"/><circle cx="20" cy="34" r="4"/></svg><b>${i + 1}</b>`, "bell b" + i + (ui.lit === i ? " lit" : ""), ui.simon?.playing ? "disabled" : "")).join("")}</div><p class="count">Phrase ${r + 1} of ${d.rounds.length}. ${ui.simon?.playing ? "Listen..." : ui.simon?.heard ? `Your turn: ${ui.simon.at} of ${d.rounds[r].length}` : ""}</p>${btn("play", ui.simon?.heard ? "Play again" : "Play the phrase", "btn", ui.simon?.playing ? "disabled" : "")}`;
    },
    act(d, w, verb, arg) {
      const r = w.r || 0, seq = d.rounds[r], N = [392, 440, 523, 587, 698];
      const light = (i) => { ui.lit = i; tone(N[i], .7, .2); render(); setTimeout(() => { if (ui.lit === i) { ui.lit = -1; render(); } }, 380); };
      if (verb === "play") {
        ui.simon = { playing: true, heard: true, at: 0 };
        [...seq].forEach((c, k) => setTimeout(() => light(+c), 350 + k * 700));
        setTimeout(() => { ui.simon = { heard: true, at: 0 }; render(); }, 350 + seq.length * 700);
        return {};
      }
      if (verb === "bell") {
        light(+arg);
        if (!ui.simon?.heard) return { msg: "Play the phrase first." };
        if (seq[ui.simon.at] !== arg) { ui.simon.at = 0; return { msg: "Not quite. Start that phrase again from the beginning." }; }
        if (++ui.simon.at < seq.length) return {};
        ui.simon = null;
        return r + 1 === d.rounds.length ? { done: true } : { set: { r: r + 1 }, msg: "Perfect. The music box clicks." };
      }
    },
  },
  wall: {
    draw: (d, w) => `${ST.plan(d.walls.map(([k, x, y, h]) => `<rect class="wall ${w.wall === k ? "on" : ""}" data-act="set:wall:${k}" x="${x - 17}" y="${y}" width="34" height="${h}" rx="6" tabindex="0" role="button" aria-label="A wall between two rooms"/>`).join(""))}<div class="fields">${d.fields.map((f) => fieldHtml(f, w)).join("")}</div>${btn("check", "Check", "btn", w.wall ? "" : "disabled")}`,
    act(d, w, verb, arg) {
      if (verb === "check") return w.wall === d.ok.wall && val(d.fields[0], w) === d.ok.cm ? { done: true } : { msg: "You knock on the wall. It's solid. Either the place or the width is wrong." };
      return fieldAct(d, w, verb, arg);
    },
  },
  nono: {
    draw(d, w) {
      const N = d.grid.length, g = (ui.nono && ui.nono.id === d.id && ui.nono.g) || [...(w.g || "0".repeat(N * N))], sol = d.grid.map((r) => [...r].map((c) => (c === "#" ? 1 : 0)));
      const row = (i) => sol[i], col = (i) => sol.map((r) => r[i]), on = (c) => (c === "1" ? 1 : 0);
      const clue = (want, got) => { const c = runs(want); return `<div class="clue ${c.join() === runs(got).join() ? "ok" : ""}">${c.map((n) => `<span>${n}</span>`).join("")}</div>`; };
      let h = "<div></div>";
      for (let i = 0; i < N; i++) h += clue(col(i), g.filter((_, k) => k % N === i).map(on));
      for (let r = 0; r < N; r++) { h += clue(row(r), g.slice(r * N, r * N + N).map(on)); for (let c = 0; c < N; c++) h += `<i data-cell="${r * N + c}" class="c${g[r * N + c]}${c % 3 === 2 && c < N - 1 ? " rb" : ""}${r % 3 === 2 && r < N - 1 ? " bb" : ""}"></i>`; }
      return `<div class="tools">${btn("mode:1", "Fill", "chip", `aria-pressed="${(ui.mode || "1") === "1"}"`)}${btn("mode:x", "Mark as empty", "chip", `aria-pressed="${ui.mode === "x"}"`)}<span>Tap or drag. A group of numbers fades when its line matches.</span></div><div class="nono" style="--n:${N}">${h}</div>`;
    },
    act(d, w, verb, arg) {
      if (verb === "mode") { ui.mode = arg; return {}; }
      if (verb === "cells") return { set: { g: arg }, done: d.grid.join("") === [...arg].map((c) => (c === "1" ? "#" : ".")).join("") };
    },
  },
  path: {
    draw(d, w) {
      const p = (w.p || String(d.path[0])).split(",").map(Number), last = p[p.length - 1], want = p.length % 3;
      return `<div class="next">Next: ${ST.sym(want)} <b>${["a star", "holly", "a bell"][want]}</b></div><div class="maze" style="--n:${d.w}">${[...d.board].map((c, i) => btn("cell:" + i, `${ST.sym(+c)}${i === d.path[0] ? "<b>Chapel</b>" : i === d.path[d.path.length - 1] ? "<b>Tower</b>" : ""}`, `${p.includes(i) ? "on" : ""} ${i === last ? "last" : ""}`, `aria-label="${["Star", "Holly", "Bell"][+c]}"`)).join("")}</div>${btn("clear", "Start again from the chapel", "link")}`;
    },
    act(d, w, verb, arg) {
      if (verb === "clear") return { set: { p: null } };
      if (verb !== "cell") return;
      const p = (w.p || String(d.path[0])).split(",").map(Number), last = p[p.length - 1], i = +arg, W = d.w;
      if (p.includes(i)) return { set: { p: p.slice(0, p.indexOf(i) + 1).join(",") } };
      const near = (Math.abs(i - last) === W) || (Math.abs(i - last) === 1 && Math.floor(i / W) === Math.floor(last / W));
      if (!near) return { msg: "Move one square at a time, not diagonally." };
      if (+d.board[i] !== p.length % 3) return { msg: `The verse says ${["a star", "holly", "a bell"][p.length % 3]} comes next.` };
      p.push(i);
      return { set: { p: p.join(",") }, done: i === d.path[d.path.length - 1] };
    },
  },
  logic: {
    draw(d, w) {
      const cats = d.cats, R = [["Who", d.rows], ["Carried", cats[2][1]], ["Went to", cats[1][1]]], cell = (k) => btn("mark:" + k, w[k] === "y" ? "●" : w[k] === "x" ? "×" : "", "lc " + (w[k] || ""), `aria-label="${w[k] === "y" ? "Yes" : w[k] === "x" ? "No" : "Blank"}"`);
      let h = `<table class="logic"><thead><tr><th></th>${cats.map((c) => `<th colspan="5" class="cat">${c[0]}</th>`).join("")}</tr><tr><th></th>${cats.map((c) => c[1].map((x) => `<th class="up"><span>${x}</span></th>`).join("")).join("")}</tr></thead>`;
      R.forEach(([, rows], a) => { h += `<tbody>${rows.map((r, i) => `<tr><th>${r}</th>${cats.slice(0, 3 - a).map((c, b) => c[1].map((_, j) => `<td class="${j === 4 ? "end" : ""}">${cell(`${a}${b}${i}${j}`)}</td>`).join("")).join("")}</tr>`).join("")}</tbody>`; });
      return `<div class="split"><ol class="clues">${d.clues.map((c, i) => `<li><button type="button" class="strike ${w["c" + i] ? "off" : ""}" data-act="strike:${i}" aria-pressed="${!!w["c" + i]}">${c}</button></li>`).join("")}</ol><div class="scroll">${h}</table></div></div><p class="count">Click a square for ×, again for ●. Click a clue to cross it off.</p>${btn("check", "Check the top five rows")}`;
    },
    act(d, w, verb, arg) {
      if (verb === "strike") return { set: { ["c" + arg]: w["c" + arg] ? null : 1 } };
      if (verb === "mark") {
        const v = w[arg] === "x" ? "y" : w[arg] === "y" ? null : "x", set = { [arg]: v };
        if (v === "y") { const [a, b, i, j] = arg; for (let k = 0; k < 5; k++) { if (k != j && !w[`${a}${b}${i}${k}`]) set[`${a}${b}${i}${k}`] = "x"; if (k != i && !w[`${a}${b}${k}${j}`]) set[`${a}${b}${k}${j}`] = "x"; } }
        return { set };
      }
      if (verb === "check") {
        let right = true, full = true;
        d.answer.forEach((r, i) => r.forEach((j, b) => { const y = [0, 1, 2, 3, 4].filter((k) => w[`0${b}${i}${k}`] === "y"); if (y.length !== 1) full = false; if (y.length !== 1 || y[0] !== j) right = false; }));
        return right ? { done: true } : { msg: full ? "The Hour Book disagrees with you somewhere." : "Every guest needs one time, one room and one object." };
      }
    },
  },
  crypto: {
    code: (d, c) => (/[A-Z]/.test(c) ? d.key[c.charCodeAt(0) - 65] : c),
    draw(d, w) {
      const cipher = [...d.plain].map((c) => this.code(d, c)), freq = {}, used = {};
      cipher.forEach((c) => { if (/[A-Z]/.test(c)) freq[c] = (freq[c] || 0) + 1; });
      for (const c in freq) if (w[c]) (used[w[c]] ||= []).push(c);
      const words = cipher.join("").split(" ").map((word) => `<span class="word">${[...word].map((c) => (/[A-Z]/.test(c) ? btn("sel:" + c, `<b>${w[c] || ""}</b><small>${c}</small>`, `cl ${used[w[c]]?.length > 1 ? "clash" : ""}`, `aria-pressed="${ui.sel === c}"`) : `<em>${c}</em>`)).join("")}</span>`).join("");
      return `<p>${ui.sel ? `<b>${ui.sel}</b> appears ${freq[ui.sel]} times. What does it stand for?` : "Click a letter in the cipher, then type."}</p><div class="crypto">${words}</div><div class="namebar flat"><div class="az">${[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => btn("type:" + c, c, "chip", `${ui.sel ? "" : "disabled"} ${used[c] ? 'data-used="1"' : ""}`)).join("")}${btn("type:", "Clear", "chip", ui.sel ? "" : "disabled")}</div></div>`;
    },
    act(d, w, verb, arg) {
      if (verb === "sel") { ui.sel = ui.sel === arg ? null : arg; return {}; }
      if (verb === "type" && ui.sel) {
        const set = { [ui.sel]: arg || null }, all = { ...w, ...set };
        const done = [...d.plain].every((c) => !/[A-Z]/.test(c) || all[this.code(d, c)] === c);
        if (arg) { const order = [...new Set([...d.plain].filter((c) => /[A-Z]/.test(c)).map((c) => this.code(d, c)))], at = order.indexOf(ui.sel); ui.sel = [...order.slice(at + 1), ...order.slice(0, at)].find((c) => !all[c]) || ui.sel; }
        return { set, done };
      }
    },
  },
  dials: {
    draw(d, w) {
      const v = ST.dialsNow(w), icon = [ST.sym(0), ST.tool("hammer"), ST.sym(2), `<svg class="art sym" viewBox="0 0 40 40"><path d="M20 4V18Q34 20 30 30Q24 38 14 32" fill="none" stroke="#16283d" stroke-width="5" stroke-linecap="round"/></svg>`];
      return `<div class="dials">${v.map((n, i) => `<figure>${icon[i]}${ST.clockFace(n * 60, `${ST.DIALS[i][0]} dial at ${n}`, "", true)}<figcaption>${ST.DIALS[i][0]}: <b>${n}</b></figcaption></figure>`).join("")}</div><div class="levers">${IDS.map((p) => `<div class="lever p${p}"><b>${p === me ? "Your lever" : PEOPLE[p] + "'s lever"}</b>${p === me ? `<div class="stepper">${btn("lever:-1", "◀ Back", "step")}${btn("lever:1", "Forward ▶", "step")}</div>` : `<span>Only ${PEOPLE[p]} can move this</span>`}</div>`).join("")}</div>`;
    },
    act: (d, w, verb, arg) => (verb === "lever" ? { set: { [me]: (w[me] || 0) + +arg } } : null),
  },
  grid: {
    draw(d, w) {
      return `<div class="scroll"><table class="deduce"><tr><th></th>${d.cols.map(([p, l]) => `<th class="p${p}"><i>${p === me ? "You lead" : PEOPLE[p]}</i>${l}</th>`).join("")}</tr>${d.rows.map(([k, n]) => `<tr><th>${n}</th>${d.cols.map((_, j) => { const v = w[k + j]; return `<td>${btn(`cellg:${k}${j}`, v === "y" ? "Yes" : v === "x" ? "No" : "", "dc " + (v || ""), `aria-label="${n}, column ${j + 1}: ${v === "y" ? "yes" : v === "x" ? "no" : "blank"}"`)}</td>`; }).join("")}</tr>`).join("")}</table></div>${btn("check", "Check the whole table", "btn", d.rows.every(([k]) => d.cols.every((_, j) => w[k + j])) ? "" : "disabled")}`;
    },
    act(d, w, verb, arg) {
      if (verb === "cellg") return { set: { [arg]: w[arg] === "y" ? "x" : w[arg] === "x" ? null : "y" } };
      if (verb === "check") { const good = d.cols.map((c, j) => [c, d.rows.every(([k]) => (w[k + j] === "y" ? 1 : 0) === d.ok[k][j])]), ok = good.filter((g) => g[1]); return ok.length === 4 ? { done: true } : { msg: ok.length ? `These columns hold up: ${list(ok.map((g) => PEOPLE[g[0][0]] + "'s"))}. Look again at the rest.` : "None of the four columns holds up yet." }; }
    },
  },
};

/* ---------- Screens ---------- */
const findCard = (f, who) => `<section class="found ${who ? "p" + who : ""}"><h3>${f.h}</h3>${f.art && ST.findArt[f.art] ? ST.findArt[f.art]() : ""}<ul>${f.pts.map((p) => `<li>${p}</li>`).join("")}</ul></section>`;
function hintBox(d, open, shown) {
  if (!open) return "";
  const n = Math.min(shown, 3);
  return `<aside class="hints"><h3>A little help has arrived</h3>${d.hints.slice(0, n).map((h) => `<p>${h}</p>`).join("")}${n < open ? btn("hint", n ? "Show the next hint" : "Show a hint", "btn soft") : n < 3 ? "<small>If that isn't enough, another will come along in a couple of minutes.</small>" : ""}</aside>`;
}
function header() {
  const bits = [];
  if (problem) bits.push(`<div class="banner" role="alert">${esc(problem)}</div>`);
  else if (ready && !connected) bits.push(`<div class="banner">Reconnecting. Nothing is lost, and your last moves will be sent when you're back.</div>`);
  if (!me || !state.phase) return bits.join("");
  const solo = state.phase === "solo";
  return `${bits.join("")}<header><div class="team">${IDS.map((p) => { const N = ST.solo[p].list.length, n = doneCount(state, p); return `<span class="who p${p} ${isOn(state, p) ? "" : "away"}"><b>${PEOPLE[p]}</b>${solo ? `<i aria-label="${n} of ${N} solved">${Array.from({ length: N }, (_, i) => `<u class="${i < n ? "on" : ""}"></u>`).join("")}</i>` : isOn(state, p) ? "" : "<small>away</small>"}</span>`; }).join("")}</div>${["solo", "joint", "vote"].includes(state.phase) ? btn("drawer:book", "Casebook", "btn soft") : ""}${me === "n" ? btn("drawer:host", "Host", "btn soft") : ""}</header>`;
}
const qrSvg = () => { const q = qrcode(0, "M"); q.addData(roomLink); q.make(); return q.createSvgTag({ cellSize: 6, margin: 12, scalable: true }); };

function lobby() {
  if (!me) return `<section class="lobby">${ST.hero()}<div class="panel"><h1>${ST.title}</h1><p class="sub">${ST.place}</p><p>Who's this?</p><div class="iam">${IDS.map((p) => btn("iam:" + p, PEOPLE[p], "btn big p" + p, isOn(state, p) ? 'data-used="1"' : "")).join("")}</div></div></section>`;
  const here = IDS.filter((p) => isOn(state, p)), away = IDS.filter((p) => !isOn(state, p));
  return `<section class="lobby">${ST.hero()}<div class="panel"><h1>${ST.title}</h1><p class="sub">${ST.place}</p>${me === "n" ? `<div class="join"><div class="qr">${qrSvg()}</div><div><p><strong>iPads:</strong> open the Camera, point it at this code, and tap the link.</p><p><strong>Sofia's MacBook:</strong> copy the link and send it over by Messages or AirDrop.</p>${btn("copy", "Copy the link", "btn soft")}</div></div>` : `<p>Welcome, ${PEOPLE[me]}.</p>`}
    <ul class="here">${IDS.map((p) => `<li class="p${p} ${isOn(state, p) ? "on" : ""}">${PEOPLE[p]} <small>${isOn(state, p) ? "is here" : "hasn't arrived"}</small></li>`).join("")}</ul>
    ${away.length ? `<p>Waiting for ${list(away.map((p) => PEOPLE[p]))}.</p>` : btn("begin", "Everyone's here. Begin.", "btn big")}${btn("notme", `Not ${PEOPLE[me]}?`, "link")}</div></section>`;
}
function slides(arr, last) {
  const i = state.slide || 0, s = arr[i];
  return `<section class="slide">${s.who ? `<p class="cue p${s.who}">${s.who === me ? "You read this one aloud" : `${PEOPLE[s.who]} reads this one aloud`}</p>` : ""}<div class="slidebody ${s.art ? "" : "noart"}">${s.art ? `<div class="pic">${ST.findArt[s.art] ? ST.findArt[s.art]() : s.art}</div>` : ""}<div><h1>${s.h}</h1>${Array.isArray(s.t) ? s.t.map((p) => `<p>${p}</p>`).join("") : s.t}${s.credits ? credits() : ""}</div></div>
    <nav>${i ? btn("slide:" + (i - 1), "Back", "btn soft") : "<span></span>"}<small>${i + 1} of ${arr.length}</small>${i < arr.length - 1 ? btn("slide:" + (i + 1), "Next") : last}</nav></section>`;
}
const credits = () => { const m = Math.round((state.endedAt || active()) / MIN); return `<p class="sub">Solved in ${m} ${m === 1 ? "minute" : "minutes"}. ${m <= 90 ? "The Countess would have been proud of you." : "The Countess would have waited up for you."}</p>`; };

function soloScreen() {
  const S = ST.solo[me], { i, d, st } = soloPlace(me);
  if (i < 0) {
    const left = IDS.filter((p) => doneCount(state, p) < ST.solo[p].list.length || soloPlace(p).i >= 0);
    return `<section class="puzzle"><h1>${left.length ? "Your trail is finished" : "Everyone's finished"}</h1>${left.length ? `<p>Still working: <strong>${list(left.map((p) => PEOPLE[p]))}</strong>. Feel free to go and look over a shoulder. In the meantime, there are crackers on the table.</p><div class="crackers">${ST.crackers.map(([q, a], k) => `<details><summary>${q}</summary><p>${a}</p></details>`).join("")}</div>` : `<p>Four trails, and not one of them makes sense by itself. Bring your screens together, and get comfortable.</p>${btn("gather", "Gather in the salon", "btn big")}`}</section>`;
  }
  const rank = S.ranks ? `<span class="rank">Rank: <b>${S.ranks[doneCount(state, me)]}</b></span>` : "";
  const top = `<div class="crumb p${me}"><b>${S.title}</b><span>${i + 1} of ${S.list.length}</span>${rank}</div>`;
  if (st.done) return `<section class="puzzle">${top}<p class="solved">Solved${S.ranks ? `. You've been promoted to <b>${S.ranks[i + 1]}</b>` : ""}</p>${findCard(d.find, me)}<p>This is saved in the casebook, so there's no need to write it down.</p>${btn("next", i < S.list.length - 1 ? "Next puzzle" : "Finish your trail", "btn big")}</section>`;
  const w = st.w || {}, wide = ["logic", "crypto"].includes(d.type);
  return `<section class="puzzle ${wide ? "wide" : ""}">${top}<h1>${d.title}</h1><div class="text">${d.text}</div>${d.art && d.type !== "swap" ? d.art(w) : ""}<div class="work">${TYPES[d.type].draw(d, w)}</div><p class="msg ${ui.shake ? "shake" : ""}" role="status">${esc(ui.msg)}</p>${hintBox(d, soloHints(), st.hint || 0)}</section>`;
}

const envReady = (d) => !d.env || IDS.every((p) => state.j?.[d.id]?.env?.[p]);
function jointScreen() {
  const i = state.jstep || 0, d = ST.joint[i], j = state.j?.[d.id] || {}, w = j.w || {};
  const top = `<div class="crumb"><b>Together</b><span>${i + 1} of ${ST.joint.length}</span></div>`;
  if (state.jdone) { const a = d.after; return `<section class="puzzle">${top}<p class="solved">Solved together</p><section class="found"><h3>${a.h}</h3>${a.art === "strips" ? ST.strips({ stop: 700, len: 30 }) : a.art ? ST.findArt[a.art]() : ""}${a.t}</section>${btn("jnext", i < ST.joint.length - 1 ? "Continue" : "Cast your ballots", "btn big")}</section>`; }
  let env = "";
  if (d.env) env = `<div class="envs">${IDS.map((p) => {
    const e = d.env[p], out = j.env?.[p];
    if (out) return `<article class="env p${p} out"><h3>${e.t}</h3><i>From ${PEOPLE[p]}</i>${e.b}</article>`;
    if (p !== me) return `<article class="env p${p} wait"><h3>${PEOPLE[p]} is holding a paper</h3><p>Ask to hear it.</p></article>`;
    return `<article class="env p${p} mine"><i>Only you can see this</i><h3>${e.t}</h3>${e.b}<p class="say">${e.say}</p>${btn("env", "Read it aloud, then put it on the table", "btn")}</article>`;
  }).join("")}</div>`;
  const open = envReady(d), waiting = IDS.filter((p) => !j.env?.[p]);
  const mineSay = d.env && j.env?.[me] ? `<p class="say p${me}"><b>${PEOPLE[me]}:</b> ${d.env[me].say}</p>` : "";
  const draw = d.id === "chime" ? `<div class="fields sentence">${d.fields.map((f) => fieldHtml(f, w, f.owner !== me)).join("")}</div><p class="reads">"The thirteenth chime rang because ${d.fields.map((f, k) => `${["", "moved the hands ", "just after midnight struck, from ", "in order to "][k]}<b>${esc(f.options.find((o) => o[0] === w[f.k])?.[1] || "...")}</b>`).join(" ")}."</p>${btn("check", "Say it out loud", "btn", d.fields.every((f) => w[f.k]) ? "" : "disabled")}` : TYPES[d.type].draw(d, w);
  return `<section class="puzzle wide">${top}<h1>${d.title}</h1><div class="text">${d.text}</div>${env}${open ? `<div class="work shared">${mineSay}${d.art ? d.art(w) : ""}${draw}</div><p class="msg ${ui.shake ? "shake" : ""}" role="status">${esc(j.msg?.t || "")}</p>` : `<p class="waitline">The puzzle opens when all four papers are on the table. Still holding one: <strong>${list(waiting.map((p) => PEOPLE[p]))}</strong>.</p>`}${hintBox(d, jointHints(), j.hint || 0)}</section>`;
}

function voteScreen() {
  const B = ST.ballot, votes = state.vote || {}, inn = IDS.filter((p) => votes[p]);
  if (inn.length === 4) {
    const right = IDS.filter((p) => votes[p].who === B.ok.who).length, all = right >= 3;
    const label = (k, v) => B.qs.find((q) => q[0] === k)[2].find((o) => o[0] === v)[1];
    if (all) return `<section class="puzzle"><h1>The ballots are open</h1><div class="ballots">${IDS.map((p) => `<article class="env p${p} out"><i>${PEOPLE[p]} says</i><h3>${label("who", votes[p].who)}</h3><p>${label("how", votes[p].how)}</p><p>${label("why", votes[p].why)}</p></article>`).join("")}</div><p>Somebody in the salon has gone very pale.</p>${btn("end", "Make the accusation", "btn big")}</section>`;
    return `<section class="puzzle"><h1>You don't agree</h1><p>At least three of you need to name the right person, and that hasn't happened. Go back to the last table in the casebook, talk it through, and vote again.</p>${btn("revote", "Vote again", "btn big")}${(state.try || 0) > 0 ? btn("end", "We give up. Tell us.", "link") : ""}</section>`;
  }
  if (votes[me]) return `<section class="puzzle"><h1>Your ballot is in</h1><p>Waiting for ${list(IDS.filter((p) => !votes[p]).map((p) => PEOPLE[p]))}. No hints, and no meaningful looks.</p></section>`;
  return `<section class="puzzle"><h1>The secret ballot</h1><p>Turn your screen away from the others. Answer all three, then seal it.</p>${B.qs.map(([k, q, o]) => `<div role="group" class="field choice"><p class="legend">${q}</p><div>${o.map(([v, l]) => btn(`vote:${k}:${v}`, l, "chip", `aria-pressed="${ui.vote[k] === v}"`)).join("")}</div></div>`).join("")}${btn("seal", "Seal my ballot", "btn big", B.qs.every((q) => ui.vote[q[0]]) ? "" : "disabled")}</section>`;
}

/* ---------- Casebook and host drawer ---------- */
function drawer() {
  if (state.pausedAt) return `<div class="shade"><div class="sheet small"><h2>Paused</h2><p>The clock in the tower has stopped. (On purpose, this time.)</p>${me === "n" ? btn("resume", "Carry on", "btn big") : "<p>Nicolas can start it again.</p>"}</div></div>`;
  if (!ui.drawer) return "";
  let body = "";
  if (ui.drawer === "book") {
    const together = state.phase !== "solo";
    const tabs = [["people", "The six"], ["finds", together ? "What we found" : "What you found"], ...(together ? [["facts", "Worked out together"]] : [])];
    if (ui.tab === "facts" && !together) ui.tab = "people";
    body = `<h2>Casebook</h2><div class="tabs">${tabs.map(([k, l]) => btn("tab:" + k, l, "chip", `aria-pressed="${ui.tab === k}"`)).join("")}</div>`;
    if (ui.tab === "people") body += together ? `<div class="scroll">${ST.suspectTable({ born: !!state.j?.grid?.env?.e })}</div>` : ST.people(["O", "L", "R", "S", "I", "C"]);
    if (ui.tab === "finds") {
      const mine = (p) => ST.solo[p].list.filter((d) => state.solo?.[p]?.[d.id]?.done).map((d) => findCard(d.find, p)).join("");
      body += together ? IDS.map((p) => `<h3 class="by p${p}">${PEOPLE[p]}</h3>${mine(p)}`).join("") : mine(me) || "<p>Nothing yet. Solve your first puzzle and it'll appear here.</p>";
    }
    if (ui.tab === "facts") body += ST.joint.filter((d) => state.j?.[d.id]?.done).map((d) => `<section class="found"><p>${d.after.fact}</p></section>`).join("") || "<p>Nothing yet.</p>";
  } else {
    const m = Math.floor(active() / MIN), sure = (k, l) => btn("sure:" + k, ui.sure === k ? "Tap again to confirm" : l, ui.sure === k ? "btn danger" : "btn soft");
    body = `<h2>Host</h2><p>${m} minutes played of about 90.</p>${btn("pause", "Pause for everyone", "btn")}<h3>Someone needs to get back in</h3><p>Refreshing the page is always safe. Nothing is lost. On a new device, scan this or open the copied link, then pick the same name.</p><div class="qr">${qrSvg()}</div>${btn("copy", "Copy the link", "btn soft")}
      <h3>Something is broken</h3><p>This skips the current puzzle and marks it solved, with its answer shown. Only for real glitches.</p><div class="row">${state.phase === "solo" ? IDS.filter((p) => soloPlace(p).i >= 0).map((p) => sure("skip-" + p, `Skip ${PEOPLE[p]}'s puzzle`)).join("") : state.phase === "joint" && !state.jdone ? sure("skip-j", "Skip this step") : "<p>Nothing to skip here.</p>"}</div>
      <h3>Start over</h3><p>This erases the whole game for everybody.</p>${sure("reset", "Erase and start over")}`;
  }
  return `<div class="shade" data-act="close"><div class="sheet" data-stop="1">${btn("close", "Close", "btn soft close")}${body}</div></div>`;
}

/* ---------- Drawing ---------- */
function put(el, html) {
  if (el._html === html) return;
  const id = document.activeElement?.dataset?.act, scrolls = [...el.querySelectorAll(".scroll,.sheet")].map((s) => [s.scrollLeft, s.scrollTop]);
  const open = [...el.querySelectorAll("details")].map((d) => d.open);
  el._html = html;
  el.innerHTML = html;
  [...el.querySelectorAll(".scroll,.sheet")].forEach((s, i) => { if (scrolls[i]) [s.scrollLeft, s.scrollTop] = scrolls[i]; });
  [...el.querySelectorAll("details")].forEach((d, i) => { if (open[i]) d.open = true; });
  if (id) [...el.querySelectorAll("[data-act]")].find((b) => b.dataset.act === id)?.focus({ preventScroll: true });
}
function render() {
  if (!ready || ui.busy || Date.now() - ui.down < 3000) return;
  document.body.dataset.phase = state.phase || "lobby";
  put($("#top"), header());
  const P = state.phase;
  put($("#main"), !me || !P ? lobby() : P === "intro" ? slides(ST.intro, btn("open", "Open the envelopes")) : P === "solo" ? soloScreen() : P === "brief" ? slides(ST.brief, btn("tojoint", "Go down to the iron door")) : P === "joint" ? jointScreen() : P === "vote" ? voteScreen() : slides(ST.ending, `<span></span>`));
  put($("#over"), me ? drawer() : "");
  document.body.classList.toggle("locked", !!(state.pausedAt || ui.drawer));
  if (ui.shake) setTimeout(() => { ui.shake = false; }, 400);
}

/* ---------- Actions ---------- */
function apply(res, base, done, toMsg) {
  if (!res) return;
  const out = {};
  if (res.set) for (const [k, v] of Object.entries(res.set)) out[`${base}/w/${k}`] = v;
  if (res.done) Object.assign(out, done);
  toMsg(res.done ? "" : res.msg || "", out);
  if (Object.keys(out).length) send(out);
  if (res.done) { ui.sel = null; ui.nono = null; ui.simon = null; tone(523, .5, .12); tone(784, .8, .12, .14); scrollTo(0, 0); }
}
function act(full) {
  const at = full.indexOf(":"), verb = at < 0 ? full : full.slice(0, at), arg = at < 0 ? "" : full.slice(at + 1);
  const P = state.phase;
  if (verb !== "sure") ui.sure = "";
  if (state.pausedAt && verb !== "resume") return;
  switch (verb) {
    case "iam": me = arg; store.set("chateau-me:" + room, me); setHash(); announce(); wake(); return render();
    case "notme": { const was = me; me = null; store.set("chateau-me:" + room, ""); setHash(); send({ [`online/${was}`]: null }); announce(); return render(); }
    case "copy": navigator.clipboard?.writeText(roomLink).then(() => toast("Link copied"), () => toast("Couldn't copy. Use the code instead.")); return;
    case "begin": return send({ phase: "intro", slide: 0, startedAt: now() });
    case "slide": return send({ slide: +arg });
    case "open": return P === "intro" && send({ phase: "solo", soloAt: active(), slide: null });
    case "gather": return P === "solo" && send({ phase: "brief", slide: 0 });
    case "tojoint": return P === "brief" && send({ phase: "joint", slide: null, jstep: 0, jointAt: active(), jstart: active() });
    case "jnext": { if (P !== "joint" || !state.jdone) return; const i = state.jstep || 0; return send(i < ST.joint.length - 1 ? { jstep: i + 1, jdone: null, jstart: active() } : { phase: "vote", jdone: null }); }
    case "drawer": ui.drawer = arg; return render();
    case "close": ui.drawer = null; return render();
    case "tab": ui.tab = arg; return render();
    case "pause": ui.drawer = null; return send({ pausedAt: now() });
    case "resume": return send({ pausedMs: (state.pausedMs || 0) + now() - state.pausedAt, pausedAt: null });
    case "sure": {
      if (ui.sure !== arg) { ui.sure = arg; return render(); }
      ui.sure = ""; ui.drawer = null;
      if (arg === "reset") return send(Object.fromEntries(["phase", "slide", "startedAt", "soloAt", "solo", "jstep", "jdone", "jointAt", "jstart", "j", "vote", "try", "pausedAt", "pausedMs", "endedAt", "said"].map((k) => [k, null])));
      if (arg === "skip-j") return send({ jdone: true, [`j/${ST.joint[state.jstep || 0].id}/done`]: active() });
      const p = arg.slice(5), d = soloPlace(p).d;
      return d && send({ [`solo/${p}/${d.id}/done`]: active() });
    }
    case "vote": { const [k, v] = arg.split(":"); ui.vote[k] = v; return render(); }
    case "seal": { const v = ui.vote; ui.vote = {}; return send({ [`vote/${me}`]: v }); }
    case "revote": return send({ vote: null, try: (state.try || 0) + 1 });
    case "end": return send({ phase: "end", slide: 0, endedAt: active() });
  }
  if (P === "solo") {
    const { d, st } = soloPlace(me);
    if (!d) return;
    const base = `solo/${me}/${d.id}`;
    if (verb === "next") { ui.msg = ""; ui.sel = null; scrollTo(0, 0); return st.done && send({ [`${base}/next`]: active() }); }
    if (st.done) return;
    if (verb === "hint") return send({ [`${base}/hint`]: (st.hint || 0) + 1 });
    ui.msg = "";
    apply(TYPES[d.type].act(d, st.w || {}, verb, arg), base, { [`${base}/done`]: active() }, (m) => { ui.msg = m; ui.shake = !!m; });
    return render();
  }
  if (P === "joint" && !state.jdone) {
    const d = ST.joint[state.jstep || 0], base = `j/${d.id}`, j = state.j?.[d.id] || {};
    if (verb === "env") return send({ [`${base}/env/${me}`]: true });
    if (verb === "hint") return send({ [`${base}/hint`]: (j.hint || 0) + 1 });
    if (verb === "set" && d.fields?.find((f) => f.k === arg.split(":")[0])?.owner !== me && d.id === "chime") return;
    apply(TYPES[d.type].act(d, j.w || {}, verb, arg), base, { jdone: true, [`${base}/done`]: active(), [`${base}/msg`]: null }, (m, out) => { if (m) out[`${base}/msg`] = { t: m, id: newId().slice(0, 6) }; else if (j.msg && Object.keys(out).length) out[`${base}/msg`] = null; });
  }
}
/* While a finger is down, hold redraws. Otherwise someone else's move could replace the button mid-tap and swallow the tap. */
let lift;
addEventListener("pointerdown", () => { clearTimeout(lift); ui.down = Date.now(); }, true);
for (const ev of ["pointerup", "pointercancel"]) addEventListener(ev, () => { clearTimeout(lift); lift = setTimeout(() => { ui.down = 0; render(); }, 80); }, true);
addEventListener("click", () => { ui.down = 0; }, true);
document.addEventListener("click", (e) => {
  const spot = e.target.closest("[data-spot]");
  if (spot) { const b = spot.getBoundingClientRect(), v = spot.viewBox.baseVal; return act(`spot:${Math.round((e.clientX - b.left) / b.width * v.width)},${Math.round((e.clientY - b.top) / b.height * v.height)}`); }
  const b = e.target.closest("[data-act]");
  if (!b || b.disabled) return;
  if (b.classList.contains("shade") && e.target !== b) return;
  act(b.dataset.act);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && ui.drawer) return act("close");
  if (e.metaKey || e.ctrlKey || e.altKey || ui.drawer) return;
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.("rect[data-act]")) { e.preventDefault(); return act(e.target.dataset.act); }
  if (state.phase === "solo" && ui.sel && soloPlace(me).d?.type === "crypto") {
    if (/^[a-z]$/i.test(e.key)) { e.preventDefault(); act("type:" + e.key.toUpperCase()); }
    if (e.key === "Backspace") { e.preventDefault(); act("type:"); }
  }
});
/* Drag to fill, for the needlepoint */
document.addEventListener("pointerdown", (e) => {
  const c = e.target.closest?.("[data-cell]");
  if (!c || state.pausedAt) return;
  const { d, st } = soloPlace(me), i = +c.dataset.cell, g = [...(st.w?.g || "0".repeat(d.grid.length ** 2))], mode = ui.mode || "1";
  c.releasePointerCapture?.(e.pointerId);
  ui.nono = { id: d.id, g, to: g[i] === mode ? "0" : mode };
  ui.busy = true;
  paint(c);
});
function paint(c) { const i = +c.dataset.cell; ui.nono.g[i] = ui.nono.to; c.className = c.className.replace(/c[01x]/, "c" + ui.nono.to); }
document.addEventListener("pointermove", (e) => { if (!ui.busy) return; const c = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[data-cell]"); if (c) paint(c); });
for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, () => { if (!ui.busy) return; ui.busy = false; const g = ui.nono.g.join(""); ui.nono = null; act("cells:" + g); });

/* ---------- Keep the screen awake, and keep hints on schedule ---------- */
async function wake() { try { await navigator.wakeLock?.request("screen"); } catch { /* not supported, not a problem */ } }
document.addEventListener("click", wake, { once: true });
document.addEventListener("visibilitychange", () => { if (!document.hidden) { wake(); render(); } });
setInterval(render, 2000);
startFirebase().catch((e) => { $("#main").innerHTML = `<p class="loading">Couldn't reach the database. Check the wifi and refresh.<br><small>${esc(e.message)}</small></p>`; });
