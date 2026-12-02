"use strict";

// ───────── 설정 ─────────
const MARKETS = [
  { id: "kr", name: "한국", color: "--s1" },
  { id: "jp", name: "일본", color: "--s4" },
  { id: "tw", name: "대만", color: "--s2" },
  { id: "us", name: "미국", color: "--s3" },
];
const TABS = [{ id: "all", name: "종합" }, ...MARKETS];
const REFRESH_MS = 10 * 60 * 1000;

const state = {
  market: new URLSearchParams(location.search).get("market") || "all",
  range: 0, // 0 = 전체(첫 수집일부터)
  search: "",
  date: null,
  sort: null,
  data: {},
  imode: "abs",    // abs 누적 / gain 일 순증 / share 순증 점유율
  kmode: "abs",    // 국가 탭 캐릭터 vs MULTI 합계 그래프 (Chat)
  tmode: "abs",    // 일본 탭 캐릭터 유형별 그래프 (Chat)
};
// 일본·대만·미국 이름 옆 괄호: 캐릭터는 같은 번호의 한국판 이름, 한국판이 없으면 번역(ko.js)
let krNameCache = null;
function krName(key) {
  const days = state.data.kr?.days || [];
  if (!krNameCache || krNameCache.n !== days.length) {
    const map = {};
    for (const day of days) for (const [k, v] of Object.entries(day.items)) if (v[0]) map[k] = v[0];
    krNameCache = { n: days.length, map };
  }
  return krNameCache.map[key];
}
const koName = (m, key, name) => {
  if (m === "kr") return name;
  const t = (key.startsWith("character:") && krName(key)) || window.KO?.[m]?.[key];
  return t && t !== name ? `${name} (${t})` : name;
};
// 캐릭터별 그래프: 보기마다 상위 7개. 한 탭 안에서는 이름마다 고유한 색(같은 이름 = 같은 색, 다른 이름 = 다른 색)
const TOP_N = 7;
const ITEM_COLORS = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#7d3fd6", "#e0479e", "#e0a800", "#8c4a1f", "#2b2b2b", "#17a2b8", "#c0392b",
          "#9fb51a", "#0b3d91", "#f19cbb", "#8fbce6", "#a0a0a0", "#f5c26b", "#6fcf97", "#b39ddb", "#006d5b", "#808000"],
  dark:  ["#4a90e8", "#f07a45", "#2bc48c", "#a07ae8", "#ec6ab0", "#f0c020", "#c08050", "#e6e6e6", "#3cc4da", "#e5604f",
          "#bcd23a", "#7fa7ff", "#f6b3cc", "#b5d4f2", "#8a8a8a", "#f8d08a", "#8fe0b0", "#cdbdf0", "#2fa58f", "#b0b040"],
};
const itemColorCache = {};
function itemColor(market, days, key) {
  const id = market + "|" + days.length + "|" + days.at(-1).date;
  let c = itemColorCache[market];
  if (!c || c.id !== id) {
    // 탭의 모든 명단(Chat 누적·증가량, View 누적·증가량)을 합쳐 이름마다 색을 미리 정해 둠
    const last = days.at(-1).items;
    const rank = (m, growth) => Object.keys(last).sort((a, b) => itemScore(days, b, m, growth) - itemScore(days, a, m, growth)).slice(0, TOP_N);
    const lists = [rank(2, false), rank(2, true), rank(1, false), rank(1, true)];
    const order = [];
    for (let r = 0; r < TOP_N; r++) for (const li of [0, 1]) order.push(lists[li][r]);
    for (let r = 0; r < TOP_N; r++) for (const li of [2, 3]) order.push(lists[li][r]);
    const map = {};
    for (const k of order) if (k && !(k in map)) map[k] = Object.keys(map).length;
    c = itemColorCache[market] = { id, map };
  }
  const pal = matchMedia("(prefers-color-scheme: dark)").matches ? ITEM_COLORS.dark : ITEM_COLORS.light;
  const i = c.map[key] ?? Object.keys(c.map).length;
  return pal[i % pal.length];
}
function itemScore(days, k, m, growth) {
  const last = days.at(-1).items;
  if (!growth || days.length < 2) return last[k][m];
  const f = days.find(x => x.items[k]);
  return last[k][m] - f.items[k][m];
}
if (!TABS.some(t => t.id === state.market)) state.market = "all";

// ───────── 유틸 ─────────
const $ = s => document.querySelector(s);
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const nf = new Intl.NumberFormat("ko-KR");
const fmt = n => (n == null ? "—" : nf.format(Math.round(n)));
const signed = n => (n == null ? "—" : (n > 0 ? "+" : "") + fmt(n));
function short(n) {
  const a = Math.abs(n);
  if (a >= 1e8) return (n / 1e8).toFixed(a >= 1e9 ? 0 : 1).replace(/\.0$/, "") + "억";
  if (a >= 1e4) return (n / 1e4).toFixed(a >= 1e6 ? 0 : 1).replace(/\.0$/, "") + "만";
  return nf.format(n);
}
const md = d => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
// 여러 해에 걸치면 연도도 표시
const mdy = (d, multiYear) => (multiYear ? `${d.slice(2, 4)}.` : "") + md(d);
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ───────── 데이터 ─────────
// 집계 기준: 지금까지 공개됐던 전체 캐릭터·MULTI의 합계. 사이트에서 내려간 항목은 마지막 값으로 누적에 남깁니다.
// 순증은 전날과 그날 모두 공개된 항목의 증가분만 더합니다(항목이 빠지거나 새로 들어온 날에도 실제 이용 증가만 보이게).
const counted = day => Object.keys(day.items);
function prepare(raw, id) {
  const days = (raw.days || []).filter(d => !d.imported).sort((a, b) => a.date.localeCompare(b.date));
  const last = {}; // 키별 마지막으로 본 [이름, View, Chat] — 빠진 항목은 이 값으로 누적에 남음
  const abs = [], gain = [];
  days.forEach((d, i) => {
    let gv = 0, gc = 0;
    for (const k of counted(d)) {
      const it = d.items[k];
      if (!it) continue;
      const p = i > 0 ? days[i - 1].items[k] : null;
      if (p) { gv += it[1] - p[1]; gc += it[2] - p[2]; }
      last[k] = it;
    }
    let v = 0, c = 0;
    for (const it of Object.values(last)) { v += it[1]; c += it[2]; }
    abs.push({ view: v, chat: c });
    gain.push({ view: gv, chat: gc });
  });
  return { source: raw.source, days, abs, gain };
}

// 순증: 직전 수집과의 차이를 24시간 기준으로 환산(수집 시각이 밀려도 같은 잣대로 비교)
const MIN_GAP_H = 6; // 이보다 짧은 간격은 환산 오차가 커서 순증을 표시하지 않음
// 비교 기준 수집: 바로 앞 수집이 MIN_GAP_H보다 가까우면(예약 실행이 밀려 몰린 경우) 그보다 앞선 수집과 비교
const hoursBetween = (days, i, j) => (new Date(days[i].captured_at) - new Date(days[j].captured_at)) / 3600e3;
function baseIdx(days, i) {
  let j = i - 1;
  while (j > 0 && hoursBetween(days, i, j) < MIN_GAP_H) j--;
  return j;
}
function gainAt(d, i, key) {
  if (i <= 0) return null;
  const j = baseIdx(d.days, i), hours = hoursBetween(d.days, i, j);
  let raw = d.gain[i][key];
  if (j !== i - 1) { // 두 수집 모두에 있는 항목의 증가분
    const mi = key === "view" ? 1 : 2, a = d.days[j].items;
    raw = 0;
    for (const [k, it] of Object.entries(d.days[i].items)) if (a[k]) raw += it[mi] - a[k][mi];
  }
  if (!(hours >= MIN_GAP_H)) return { raw, hours, norm: null };
  return { raw, hours, norm: Math.round(raw * 24 / hours) };
}
const hrs = h => (h >= 47.5 ? `${(h / 24).toFixed(1)}일` : `${Math.round(h)}시간`);

async function loadAll() {
  const bust = "?t=" + Math.floor(Date.now() / 60000);
  const results = await Promise.all(MARKETS.map(async m => {
    try {
      const r = await fetch(`data/${m.id}.json${bust}`, { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      return [m.id, prepare(await r.json(), m.id)];
    } catch {
      return [m.id, state.data[m.id] || prepare({ days: [] }, m.id)];
    }
  }));
  state.data = Object.fromEntries(results);
}

// ───────── 국가 카드: View(위)·Chat(아래) 두 칸, 날짜 축 공유 ─────────
function niceTicks(min, max, count = 3) {
  if (max === min) { max += Math.max(1, max * 0.01); min -= Math.max(1, min * 0.01); }
  const raw = (max - min) / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(s => s * mag).find(s => s >= raw);
  const ticks = [];
  for (let t = Math.floor(min / step) * step; t <= max + step * 1e-6; t += step) ticks.push(t);
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

function drawCountry(card, m) {
  const d = state.data[m.id];
  const body = card.querySelector(".plot");
  const idx = d.days.map((_, i) => i);
  const sel = state.range ? idx.slice(-state.range) : idx;
  if (!sel.length) { body.innerHTML = `<div class="empty">아직 수집된 데이터가 없습니다</div>`; return; }

  const color = css(m.color);
  const W = body.clientWidth || 520, H = body.clientHeight || 380;
  // 각 지표 칸 = 그날 순증 막대(24시간 기준 환산). 누적값은 카드 위쪽 숫자로만 표시
  const pad = { l: 56, r: 76, t: 22, b: 22, gap: 34 };
  const ph = (H - pad.t - pad.b - pad.gap) / 2;
  const iw = W - pad.l - pad.r;
  const step = sel.length > 1 ? iw / (sel.length - 1) : 0;
  const x = k => pad.l + (sel.length > 1 ? step * k : iw / 2);
  const panels = [
    { key: "view", label: "View 순증", top: pad.t },
    { key: "chat", label: "Chat 순증", top: pad.t + ph + pad.gap },
  ];
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${m.name} View·Chat 일별 순증">`;

  for (const p of panels) {
    svg += `<text class="plabel" x="${pad.l}" y="${p.top - 8}">${p.label}</text>`;
    const gains = sel.map(i => gainAt(d, i, p.key)?.norm ?? null);
    const gv = gains.filter(v => v != null);
    if (!gv.length) {
      svg += `<text class="gainlabel" x="${pad.l + iw / 2}" y="${p.top + ph / 2}" text-anchor="middle">수집이 2일 이상 쌓이면 표시됩니다</text>`;
      continue;
    }
    const ticks = niceTicks(Math.min(0, ...gv), Math.max(0, ...gv, 1));
    const lo = ticks[0], hi = ticks[ticks.length - 1];
    const y = v => p.top + ph - ((v - lo) / (hi - lo || 1)) * ph;
    svg += `<g class="axis">`;
    const tl = ticks.map(short), lab = new Set(tl).size < tl.length ? ticks.map(fmt) : tl; for (const [ti, t] of ticks.entries()) {
      svg += `<line class="gridline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}"/>`;
      svg += `<text x="${pad.l - 6}" y="${y(t) + 4}" text-anchor="end">${lab[ti]}</text>`;
    }
    svg += `</g>`;
    const bw = Math.max(2, Math.min(18, (sel.length > 1 ? step : iw) * 0.6));
    gains.forEach((g, k) => {
      if (g == null || g === 0) return;
      const y0 = y(0), y1 = y(g), h = Math.abs(y0 - y1), top = Math.min(y0, y1), r = Math.min(4, h / 2, bw / 2);
      const x0 = x(k) - bw / 2;
      svg += g > 0
        ? `<path d="M${x0},${y0}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${y0}Z" fill="${color}"/>`
        : `<rect x="${x0}" y="${top}" width="${bw}" height="${h}" fill="${css("--down")}"/>`;
    });
    svg += `<line class="baseline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}"/>`;
    const lastK = gains.length - 1, lastG = gains[lastK];
    if (lastG != null) svg += `<text class="endlabel" x="${x(lastK) + bw / 2 + 6}" y="${y(lastG) + 4}">${(lastG > 0 ? "+" : "") + short(lastG)}</text>`;
  }
  // 날짜 축
  const every = Math.max(1, Math.ceil(sel.length / Math.max(2, Math.floor(iw / 70))));
  const multiYear = sel.length && d.days[sel[0]].date.slice(0, 4) !== d.days[sel[sel.length - 1]].date.slice(0, 4);
  svg += `<g class="axis">`;
  sel.forEach((i, k) => {
    if (k % every === 0 || k === sel.length - 1)
      svg += `<text x="${x(k)}" y="${H - 4}" text-anchor="middle">${mdy(d.days[i].date, multiYear)}</text>`;
  });
  svg += `</g>`;
  svg += `<line class="cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`;
  svg += `<rect class="hit" x="${pad.l - step / 2}" y="${pad.t}" width="${iw + step}" height="${H - pad.t - pad.b}"/>`;
  svg += `</svg>`;
  body.innerHTML = svg;

  const s = body.querySelector("svg"), cross = s.querySelector(".cross"), tip = $("#tip");
  s.querySelector(".hit").addEventListener("mousemove", e => {
    const r = s.getBoundingClientRect();
    const px = (e.clientX - r.left) * (W / r.width);
    const k = Math.max(0, Math.min(sel.length - 1, Math.round((px - pad.l) / (step || 1))));
    const i = sel[k], a = d.abs[i];
    cross.setAttribute("x1", x(k)); cross.setAttribute("x2", x(k)); cross.setAttribute("visibility", "visible");
    const g = { view: gainAt(d, i, "view"), chat: gainAt(d, i, "chat") };
    const capt = new Date(d.days[i].captured_at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const row = (key, label) => `<div class="row"><span>${label}</span><span>${fmt(a[key])}</span></div>` +
      (g[key] ? `<div class="row sub"><span>순증(24h 환산)</span><span>${g[key].norm == null ? "—" : signed(g[key].norm)}</span></div>` +
        `<div class="row sub"><span>실제 증가 · ${hrs(g[key].hours)}</span><span>${signed(g[key].raw)}</span></div>` : "");
    tip.innerHTML = `<b>${m.name} · ${capt} 수집 · ${countLine(d.days[i])}</b>` + row("view", "View") + row("chat", "Chat");
    tip.hidden = false;
    tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = e.clientY + 14 + "px";
  });
  s.querySelector(".hit").addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
}

function renderAll() {
  const box = $("#countries");
  box.innerHTML = MARKETS.map(m => {
    const d = state.data[m.id], n = d.days.length;
    const cur = n ? d.abs[n - 1] : null;
    const stat = (k, label) => {
      const g = gainAt(d, n - 1, k), v = g?.norm;
      const tipText = g ? `실제 ${signed(g.raw)} (${hrs(g.hours)} 동안)` : "";
      return `<div class="stat"><span class="k">${label}</span><span class="v">${fmt(cur?.[k])}</span>` +
        `<span class="d${v != null && v < 0 ? " down" : ""}" title="${tipText}">${v != null ? signed(v) : ""}</span></div>`;
    };
    return `<article class="panel country" data-id="${m.id}">
      <div class="chead"><h2><i style="background:var(${m.color})"></i>${m.name}</h2>
        <div class="stats">${stat("view", "View")}${stat("chat", "Chat")}</div></div>
      <div class="plot"></div></article>`;
  }).join("");
  box.querySelectorAll(".country").forEach(card => drawCountry(card, MARKETS.find(m => m.id === card.dataset.id)));
}

// ───────── 국가 탭: 캐릭터·시나리오·MULTI 수 ─────────
function dayCounts(day) {
  const ks = Object.keys(day.items);
  const r = { character: 0, scenario: day.counts?.scenario ?? null, multi: 0 };
  for (const k of ks) {
    const kind = k.split(":")[0];
    if (kind === "character") r.character++;
    else if (kind === "content") r.multi++;
    else r["kind:" + kind] = (r["kind:" + kind] || 0) + 1; // 사이트에 새로 생긴 종류
  }
  return r;
}
// 캐릭터·MULTI 말고 새로 생긴 상세 페이지 종류(있을 때만). 생긴 뒤로는 칸·선·합계에 자동으로 들어갑니다.
const EXTRA_COLORS = ["--c7", "--c8", "--c3", "--c4", "--c5", "--c6"];
function extraKinds(days) {
  const set = new Set();
  for (const day of days) for (const k of Object.keys(day.items)) { const kind = k.split(":")[0]; if (kind !== "character" && kind !== "content") set.add(kind); }
  return [...set].sort();
}
const kindLabel = kind => ({ character: "캐릭터", content: "MULTI" })[kind] || `새 종류(${kind})`;
const countLine = day => { const c = dayCounts(day); return `캐릭터 ${fmt(c.character)} · MULTI ${fmt(c.multi)}`; };
const COUNT_DEFS = [
  { k: "character", label: "캐릭터", desc: "1:1 대화 가능한 캐릭터", unit: "명", color: "--c1" },
  { k: "scenario", label: "시나리오", desc: "캐릭터별 시나리오(시즌) 합계", unit: "개", color: "--c3" },
  { k: "multi", label: "MULTI", desc: "여러 캐릭터 단체 대화", unit: "개", color: "--c2" },
];
// 일본 캐릭터 유형(수집기가 태그로 분류). 유형 기록이 없는 날은 그 캐릭터의 가장 최근 유형으로 소급합니다.
const TYPE_DEFS = [
  { k: "source", label: "원작 기반", desc: "탑툰 웹툰 IP 캐릭터를 일본어로 현지화 · 대부분 한국과 같은 캐릭터", unit: "명", color: "--c1" },
  { k: "creator", label: "크리에이터", desc: "IP 없이 외부 크리에이터가 만든 가상 캐릭터", unit: "명", color: "--c4" },
  { k: "original", label: "탑툰챗 오리지널", desc: "IP 없이 탑툰챗이 직접 만든 캐릭터 · 한국판을 가져온 것 + 일본 신규", unit: "명", color: "--c5" },
  { k: "live", label: "실사", desc: "일본 탑툰챗 오리지널 중 실제 사람처럼 보이는 실사 캐릭터", unit: "명", color: "--c6" },
];
const TYPED_MARKETS = ["jp"];
// 처음 보는 구분 태그가 붙은 캐릭터는 수집기가 "new:태그"로 기록 → 그 태그 이름으로 칸을 자동 추가
function typeDefs(days) {
  const set = new Set();
  for (const day of days) for (const v of Object.values(day.items)) if (typeof v[4] === "string" && v[4].startsWith("new:")) set.add(v[4]);
  return TYPE_DEFS.concat([...set].sort().map((k, i) => ({ k, label: `새 유형 · ${k.slice(4)}`,
    desc: "새로 등장한 구분 태그가 붙은 캐릭터(자동 추가)", unit: "명", color: EXTRA_COLORS[i % EXTRA_COLORS.length] })));
}
let typeCache = null;
function typeKnown(days) {
  const known = {};
  for (const day of days) for (const [k, v] of Object.entries(day.items)) if (v[4]) known[k] = v[4];
  return known;
}
function dayTypes(market, days) {
  const id = market + "|" + days.length + "|" + days.at(-1).captured_at;
  if (typeCache?.id === id) return typeCache.rows;
  const known = {};
  for (const day of days) for (const [k, v] of Object.entries(day.items)) if (v[4]) known[k] = v[4];
  const hasAny = Object.keys(known).length > 0;
  const rows = days.map(day => {
    if (!hasAny) return {};
    const r = Object.fromEntries(typeDefs(days).map(t => [t.k, 0]));
    for (const [k, v] of Object.entries(day.items)) {
      if (!k.startsWith("character:")) continue;
      const t = v[4] || known[k] || "source";
      r[t] = (r[t] || 0) + 1;
    }
    return r;
  });
  typeCache = { id, rows };
  return rows;
}

function drawCounts() {
  const el = $("#counts"), days = state.data[state.market].days;
  const typed = TYPED_MARKETS.includes(state.market);
  $("#types-wrap").hidden = !typed;
  if (!days.length) { el.innerHTML = `<div class="empty">아직 수집된 데이터가 없습니다</div>`; $("#types").innerHTML = ""; return; }
  const extra = extraKinds(days).map((kind, i) => ({ k: "kind:" + kind, label: kindLabel(kind),
    desc: "사이트에 새로 생긴 종류(자동 추가)", unit: "개", color: EXTRA_COLORS[i % EXTRA_COLORS.length] }));
  drawCountCards(el, COUNT_DEFS.concat(extra), days.map(dayCounts), days);
  if (typed) drawCountCards($("#types"), typeDefs(days), dayTypes(state.market, days), days);
}

function drawCountCards(el, defs, rows, days) {
  el.innerHTML = defs.map(c => `<div class="count-card"><div class="count-head"><b>${c.label}</b><small>${c.desc}</small></div>` +
    `<div class="count-val"></div><div class="count-d"></div><div class="count-plot"></div></div>`).join("");
  const multiYear = days[0].date.slice(0, 4) !== days.at(-1).date.slice(0, 4);
  defs.forEach((c, ci) => {
    const card = el.children[ci], color = css(c.color);
    const pts = rows.map((r, i) => ({ i, v: r[c.k] })).filter(p => p.v != null);
    const last = pts.at(-1), prev = pts.at(-2);
    card.querySelector(".count-val").textContent = last ? `${fmt(last.v)}${c.unit}` : "–";
    const diff = last && prev ? last.v - prev.v : null;
    const dEl = card.querySelector(".count-d");
    dEl.textContent = !last ? "다음 수집부터 집계" : diff == null ? `${days[last.i].date}부터 집계` : diff === 0 ? "전일 대비 변동 없음" : `전일 대비 ${signed(diff)}`;
    dEl.classList.toggle("up", diff > 0); dEl.classList.toggle("down", diff < 0);
    const box = card.querySelector(".count-plot");
    if (!pts.length) { box.innerHTML = ""; return; }
    const W = box.clientWidth || 300, H = box.clientHeight || 110, pad = { l: 34, r: 10, t: 10, b: 18 };
    const n = days.length, iw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
    const x = i => pad.l + (n > 1 ? (iw * i) / (n - 1) : iw / 2);
    const vs = pts.map(p => p.v);
    let lo = Math.min(...vs), hi = Math.max(...vs);
    if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = Math.max(0, Math.floor(mid - 2)); hi = Math.ceil(mid + 2); }
    const y = v => pad.t + ph - ((v - lo) / (hi - lo || 1)) * ph;
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${c.label} 수"><g class="axis">`;
    for (const t of [lo, hi]) {
      svg += `<line class="gridline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}"/>`;
      svg += `<text x="${pad.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`;
    }
    svg += `<text x="${x(0)}" y="${H - 3}" text-anchor="start">${mdy(days[0].date, multiYear)}</text>`;
    if (n > 1) svg += `<text x="${x(n - 1)}" y="${H - 3}" text-anchor="end">${mdy(days.at(-1).date, multiYear)}</text>`;
    svg += `</g>`;
    // 계단선: 캐릭터·시나리오·MULTI가 추가/제외된 날 선이 꺾입니다
    let path = "";
    pts.forEach((p, j) => { path += j ? `H${x(p.i).toFixed(1)}V${y(p.v).toFixed(1)}` : `M${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`; });
    if (pts.length > 1) svg += `<path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
    // 점은 값이 바뀐 날과 마지막 날에만
    pts.forEach((p, j) => { if (p === last || j === 0 || p.v !== pts[j - 1].v) svg += `<circle cx="${x(p.i)}" cy="${y(p.v)}" r="${p === last ? 4 : 2.5}" fill="${color}"/>`; });
    svg += `<line class="cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`;
    svg += `<rect class="hit" x="${pad.l - 8}" y="0" width="${iw + 16}" height="${H}"/></svg>`;
    box.innerHTML = svg;
    const s = box.querySelector("svg"), cross = s.querySelector(".cross"), tip = $("#tip");
    s.querySelector(".hit").addEventListener("mousemove", e => {
      const r = s.getBoundingClientRect(), mx = (e.clientX - r.left) * (W / r.width);
      const p = pts.reduce((a, b) => (Math.abs(x(b.i) - mx) < Math.abs(x(a.i) - mx) ? b : a));
      const j = pts.indexOf(p), d0 = j > 0 ? p.v - pts[j - 1].v : null;
      cross.setAttribute("x1", x(p.i)); cross.setAttribute("x2", x(p.i)); cross.setAttribute("visibility", "visible");
      tip.innerHTML = `<b>${days[p.i].date} · ${c.label}</b><div class="row"><span>${c.label} 수</span><span>${fmt(p.v)}${c.unit}</span></div>` +
        (d0 == null ? "" : `<div class="row sub"><span>전일 대비</span><span>${d0 ? signed(d0) : "변동 없음"}</span></div>`);
      tip.hidden = false;
      tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + "px";
      tip.style.top = e.clientY + 14 + "px";
    });
    s.querySelector(".hit").addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
  });
}

// ───────── 국가 탭: 캐릭터·MULTI별 원자료 ─────────
function renderMarket() {
  const d = state.data[state.market];
  const dates = d.days.map(x => x.date);
  if (!state.date || !dates.includes(state.date)) state.date = dates[dates.length - 1] || null;
  $("#date").innerHTML = dates.slice().reverse().map(x => `<option ${x === state.date ? "selected" : ""}>${x}</option>`).join("");
  drawCounts();
  drawKinds();
  drawTypes();
  drawItems();
  renderTable();
}

// ───────── 국가 탭: 캐릭터·MULTI별 여러 선 ─────────
function itemValue(d, i, k, mi, mode) {
  const it = d.days[i].items[k];
  if (!it) return null;
  if (mode === "abs") return it[mi];
  if (i < 1) return null;
  const j = baseIdx(d.days, i), p = d.days[j].items[k];
  const hours = hoursBetween(d.days, i, j);
  if (!p || !(hours >= MIN_GAP_H)) return null;
  const raw = it[mi] - p[mi];
  if (mode === "gain") return Math.round(raw * 24 / hours);
  const tot = gainAt(d, i, mi === 1 ? "view" : "chat")?.raw;
  return tot > 0 ? (raw / tot) * 100 : null;
}

// 여러 선 차트(공통): series = [{ name, color, vals[], scen?[] }]
function lineChart(el, days, series, o) {
  const { mode, ml, aria } = o;
  const all = series.flatMap(s => s.vals).filter(v => v != null);
  if (!all.length) { el.innerHTML = `<div class="empty">순증은 수집이 2일 이상 쌓이면 표시됩니다</div>`; return false; }
  // 보조 축: axis:"right" 인 선은 오른쪽 축(자기 범위)으로 그려 규모가 달라도 각자의 추이가 보이게 함(점유율 보기는 한 축)
  const dual = mode !== "share" && series.some(s => s.axis === "right") && series.some(s => s.axis !== "right");
  const W = el.clientWidth || 800, H = el.clientHeight || 380;
  const pad = { l: 56, r: dual ? 124 : 76, t: 14, b: 22 };
  const ph = H - pad.t - pad.b, iw = W - pad.l - pad.r;
  const n = days.length, step = n > 1 ? iw / (n - 1) : 0;
  const x = i => pad.l + (n > 1 ? step * i : iw / 2);
  const scale = vals => {
    const ticks = mode === "abs" ? niceTicks(Math.min(...vals), Math.max(...vals)) : niceTicks(Math.min(0, ...vals), Math.max(0, ...vals, 1));
    const lo = ticks[0], hi = ticks.at(-1);
    return { ticks, y: v => pad.t + ph - ((v - lo) / (hi - lo || 1)) * ph };
  };
  const vOf = right => series.filter(s => (s.axis === "right") === right).flatMap(s => s.vals).filter(v => v != null);
  const L = dual ? scale(vOf(false).length ? vOf(false) : all) : scale(all);
  const Rt = dual && vOf(true).length ? scale(vOf(true)) : L;
  const ticks = L.ticks, y = L.y;
  const yOf = se => (dual && se.axis === "right" ? Rt.y : L.y);
  const lbl = v => (mode === "share" ? `${v.toFixed(0)}%` : short(v));
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${aria}">`;
  svg += `<g class="axis">`;
  const tl = ticks.map(t => (mode === "share" ? `${t}%` : short(t))), lab = new Set(tl).size < tl.length ? ticks.map(fmt) : tl;
  ticks.forEach((t, ti) => {
    svg += `<line class="gridline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}"/>`;
    svg += `<text x="${pad.l - 6}" y="${y(t) + 4}" text-anchor="end">${lab[ti]}</text>`;
  });
  if (mode !== "abs") svg += `<line class="baseline" x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}"/>`;
  if (dual) {
    const rc = series.find(s => s.axis === "right").color;
    const rl = Rt.ticks.map(t => short(t)), rlab = new Set(rl).size < rl.length ? Rt.ticks.map(fmt) : rl;
    Rt.ticks.forEach((t, ti) => { svg += `<text x="${W - pad.r + 6}" y="${Rt.y(t) + 4}" text-anchor="start" style="fill:${rc}">${rlab[ti]}</text>`; });
    svg += `<line x1="${W - pad.r}" x2="${W - pad.r}" y1="${pad.t}" y2="${H - pad.b}" stroke="${rc}" stroke-opacity=".5"/>`;
  }
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70))));
  const multiYear = days[0].date.slice(0, 4) !== days.at(-1).date.slice(0, 4);
  days.forEach((dd, i) => { if (i % every === 0 || i === n - 1) svg += `<text x="${x(i)}" y="${H - 4}" text-anchor="middle">${mdy(dd.date, multiYear)}</text>`; });
  svg += `</g>`;
  const labels = [];
  for (const se of series) {
    const ys = yOf(se);
    const pts = se.vals.map((v, i) => (v == null ? null : [x(i), ys(v)]));
    let path = "", pen = false;
    pts.forEach(q => { if (!q) { pen = false; return; } path += (pen ? "L" : "M") + q[0].toFixed(1) + "," + q[1].toFixed(1); pen = true; });
    if (path.includes("L")) svg += `<path d="${path}" fill="none" stroke="${se.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    // 보조 지표: 시나리오가 늘어난 날은 선 위에 빈 원으로 표시
    if (se.scen) {
      let prev = null;
      se.scen.forEach((c, i) => {
        if (c == null) return;
        if (prev != null && c > prev && pts[i]) svg += `<circle cx="${pts[i][0]}" cy="${pts[i][1]}" r="5.5" fill="var(--surface)" stroke="${se.color}" stroke-width="2"/>`;
        prev = c;
      });
    }
    const li = se.vals.map((v, i) => (v == null ? -1 : i)).filter(i => i >= 0).pop();
    if (li == null || li < 0) continue;
    svg += `<circle cx="${x(li)}" cy="${ys(se.vals[li])}" r="3" fill="${se.color}"/>`;
    labels.push({ y: ys(se.vals[li]), text: lbl(se.vals[li]), color: se.color });
  }
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 13) labels[i].y = labels[i - 1].y + 13;
  const maxY = H - pad.b - 2;
  if (labels.length && labels.at(-1).y > maxY) { labels.at(-1).y = maxY; for (let i = labels.length - 2; i >= 0; i--) labels[i].y = Math.min(labels[i].y, labels[i + 1].y - 13); }
  for (const l of labels) svg += `<text class="endlabel" x="${W - pad.r + (dual ? 52 : 8)}" y="${l.y + 4}" style="fill:${l.color}">${l.text}</text>`;
  svg += `<line class="cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`;
  svg += `<rect class="hit" x="${pad.l - step / 2}" y="${pad.t}" width="${iw + step}" height="${ph}"/></svg>`;
  el.innerHTML = svg;

  const s = el.querySelector("svg"), cross = s.querySelector(".cross"), tip = $("#tip");
  const unit = v => (mode === "share" ? `${v.toFixed(1)}%` : mode === "gain" ? signed(v) : fmt(v));
  s.querySelector(".hit").addEventListener("mousemove", e => {
    const r = s.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) * (W / r.width) - pad.l) / (step || 1))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
    const rows = series.map(se => ({ se, v: se.vals[i] })).filter(q => q.v != null).sort((a, b) => b.v - a.v);
    const title = { abs: `${ml} 누적`, gain: `${ml} 일 순증(24h 환산)`, share: `${ml} 순증 점유율` }[mode];
    tip.innerHTML = `<b>${days[i].date} · ${title}</b>` + (rows.length
      ? rows.map(q => `<div class="row"><span><i style="background:${q.se.color}"></i>${esc(q.se.name)}</span><span>${unit(q.v)}` +
          (q.se.note ? q.se.note(i) : "") + `</span></div>`).join("")
      : `<div class="row sub"><span>표시할 값이 없습니다</span><span></span></div>`);
    tip.hidden = false;
    tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = e.clientY + 14 + "px";
  });
  s.querySelector(".hit").addEventListener("mouseleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
  return true;
}

// ───────── 국가 탭: 그룹별 Chat 합계(캐릭터 vs MULTI, 일본 유형별) + 보조 지표 1개당 평균 ─────────
// groups = [{ name, color, has(key, item) }] → 선 series(합계 또는 순증·점유율) + 날짜별 평균·개수
function groupSeries(days, groups, mode) {
  // t: 누적(내려간 항목은 마지막 값 유지), cur: 지금 공개된 항목 합계, c: 지금 공개된 개수, g: 전날·그날 모두 있는 항목의 증가분
  const lastG = groups.map(() => ({}));
  const tot = days.map((day, i) => groups.map((grp, gi) => {
    let cur = 0, c = 0, g = 0;
    for (const [k, v] of Object.entries(day.items)) {
      if (!grp.has(k, v)) continue;
      cur += v[2]; c++;
      const p = i > 0 ? days[i - 1].items[k] : null;
      if (p) g += v[2] - p[2];
      lastG[gi][k] = v[2];
    }
    let t = 0;
    for (const x of Object.values(lastG[gi])) t += x;
    return { t, cur, c, g };
  }));
  // 비교 기준이 바로 앞 수집이 아닐 때(간격이 너무 짧을 때)는 그 기준 수집과 직접 비교
  const gainVs = (gi, i, j) => {
    if (j === i - 1) return tot[i][gi].g;
    let g = 0;
    const a = days[j].items;
    for (const [k, v] of Object.entries(days[i].items)) if (groups[gi].has(k, v) && a[k]) g += v[2] - a[k][2];
    return g;
  };
  const val = (gi, i) => {
    if (mode === "abs") return tot[i][gi].t;
    if (i < 1) return null;
    const j = baseIdx(days, i), hours = hoursBetween(days, i, j);
    if (!(hours >= MIN_GAP_H)) return null;
    const g = gainVs(gi, i, j);
    if (mode === "gain") return Math.round(g * 24 / hours);
    const all = groups.reduce((a, _, k) => a + gainVs(k, i, j), 0);
    return all > 0 ? (g / all) * 100 : null;
  };
  return groups.map((g, gi) => {
    const avg = days.map((_, i) => (tot[i][gi].c ? tot[i][gi].cur / tot[i][gi].c : null));
    const cnt = days.map((_, i) => tot[i][gi].c);
    return { name: g.name, color: g.color, unit: g.unit, axis: g.axis, vals: days.map((_, i) => val(gi, i)), avg, cnt,
      note: i => (avg[i] == null ? "" : `<small class="sc">평균 ${short(Math.round(avg[i]))} · ${cnt[i]}${g.unit}</small>`) };
  });
}
// 보조 지표 막대: 1개당 평균 누적 Chat(최신 수집 기준)
function renderAvg(el, series) {
  const rows = series.map(se => ({ se, a: se.avg.at(-1), c: se.cnt.at(-1) }));
  const max = Math.max(1, ...rows.map(q => q.a || 0));
  el.innerHTML = `<div class="scen-title">1개당 평균 Chat <small>누적 Chat ÷ 개수 · 최신 수집 기준 · 날짜별 평균은 그래프에 마우스를 올리면 보여요</small></div>` +
    rows.map(q => `<div class="scen-row"><span class="scen-name"><i style="background:${q.se.color}"></i>${esc(q.se.name)} <small>${fmt(q.c || 0)}${q.se.unit}</small></span>` +
      `<span class="scen-bar"><b style="width:${q.a == null ? 0 : (q.a / max) * 100}%;background:${q.se.color}"></b></span>` +
      `<span class="scen-n">${q.a == null ? "–" : fmt(Math.round(q.a))}</span></div>`).join("");
}
function drawGroupPanel(ids, groups, mode, aria) {
  const days = state.data[state.market].days, el = $(ids.plot);
  if (!days.length) { el.innerHTML = `<div class="empty">아직 수집된 데이터가 없습니다</div>`; $(ids.legend).innerHTML = ""; $(ids.avg).innerHTML = ""; return; }
  const series = groupSeries(days, groups, mode);
  lineChart(el, days, series, { mode, ml: "Chat", aria });
  const dual = mode !== "share" && series.some(se => se.axis === "right");
  $(ids.legend).innerHTML = series.map(se => `<span><i style="background:${se.color}"></i>${esc(se.name)}` +
    (dual ? ` <small>${se.axis === "right" ? "오른쪽 축" : "왼쪽 축"}</small>` : "") + `</span>`).join("");
  renderAvg($(ids.avg), series);
}
function drawKinds() {
  $("#kinds-sub").textContent = "전체 캐릭터 Chat 합계(왼쪽 축)와 전체 MULTI Chat 합계(오른쪽 축) · 축을 따로 써서 각자의 추이를 보여줌 · 아래 막대는 1개당 평균";
  drawGroupPanel({ plot: "#plot-kinds", legend: "#kinds-legend", avg: "#kinds-avg" }, [
    { name: "캐릭터", color: css("--c1"), unit: "명", has: k => k.startsWith("character:") },
    { name: "MULTI", color: css("--c2"), unit: "개", axis: "right", has: k => k.startsWith("content:") },
  ].concat(extraKinds(state.data[state.market].days).map((kind, i) => ({ name: kindLabel(kind), color: css(EXTRA_COLORS[i % EXTRA_COLORS.length]),
    unit: "개", axis: "right", has: k => k.startsWith(kind + ":") }))), state.kmode, "캐릭터·MULTI Chat 합계");
}
function drawTypes() {
  const typed = TYPED_MARKETS.includes(state.market);
  $("#types-chart").hidden = !typed;
  if (!typed) return;
  const days = state.data[state.market].days, known = typeKnown(days);
  $("#types-sub").textContent = "유형별 캐릭터 Chat 합계 · 원작 기반은 오른쪽 축, 나머지 셋은 왼쪽 축 · 아래 막대는 캐릭터 1명당 평균";
  drawGroupPanel({ plot: "#plot-types", legend: "#types-legend", avg: "#types-avg" },
    typeDefs(days).map(t => ({ name: t.label, color: css(t.color), unit: "명", axis: t.k === "source" ? "right" : "left",
      has: (k, v) => k.startsWith("character:") && (v[4] || known[k] || "source") === t.k })),
    state.tmode, "캐릭터 유형별 Chat 합계");
}

// ───────── 국가 탭: 캐릭터별 추이 + 보조 지표 시나리오 수 ─────────
function drawItems() {
  const el = $("#plot-items"), d = state.data[state.market], days = d.days;
  const mi = 2, mode = state.imode, ml = "Chat";
  if (!days.length) { el.innerHTML = `<div class="empty">아직 수집된 데이터가 없습니다</div>`; $("#items-legend").innerHTML = ""; $("#items-sub").textContent = ""; $("#scen-bars").innerHTML = ""; return; }
  // 선정: 누적 보기는 최신 누적 상위, 순증·점유율 보기는 기간 증가량 상위 (수집이 하루뿐이면 누적 상위). 캐릭터만.
  const last = days.at(-1).items;
  const byAbs = mode === "abs" || days.length < 2;
  const keys = Object.keys(last).filter(k => k.startsWith("character:"))
    .sort((a, b) => itemScore(days, b, mi, !byAbs) - itemScore(days, a, mi, !byAbs)).slice(0, TOP_N);
  $("#items-sub").textContent = byAbs
    ? `${days.at(-1).date} 기준 캐릭터 ${ml} 누적 상위 ${keys.length}명 · 같은 이름은 어느 보기에서나 같은 색`
    : `${days[0].date} 이후 캐릭터 ${ml} 증가량 상위 ${keys.length}명 · 같은 이름은 어느 보기에서나 같은 색`;
  const series = keys.map(k => ({ k, name: koName(state.market, k, last[k][0] || k), color: itemColor(state.market, days, k),
    vals: days.map((_, i) => itemValue(d, i, k, mi, mode)),
    scen: days.map(day => day.items[k]?.[3] ?? null) }));
  for (const se of series) se.note = i => (se.scen[i] != null ? `<small class="sc">시나리오 ${se.scen[i]}개</small>` : "");
  lineChart(el, days, series, { mode, ml, aria: `캐릭터별 ${ml}` });
  $("#items-legend").innerHTML = series.map(se => `<span><i style="background:${se.color}"></i>${esc(se.name)}</span>`).join("");
  // 보조 지표: 캐릭터별 시나리오 수(최신 수집 기준)
  const sc = series.map(se => ({ se, n: [...se.scen].reverse().find(v => v != null) ?? null }));
  const max = Math.max(1, ...sc.map(q => q.n || 0));
  $("#scen-bars").innerHTML = sc.some(q => q.n != null)
    ? `<div class="scen-title">시나리오 수 <small>최신 수집 기준 · 선 위의 빈 원 = 시나리오가 추가된 날</small></div>` +
      sc.map(q => `<div class="scen-row"><span class="scen-name"><i style="background:${q.se.color}"></i>${esc(q.se.name)}</span>` +
        `<span class="scen-bar"><b style="width:${q.n == null ? 0 : (q.n / max) * 100}%;background:${q.se.color}"></b></span>` +
        `<span class="scen-n">${q.n == null ? "–" : q.n + "개"}</span></div>`).join("")
    : `<div class="scen-title">시나리오 수 <small>다음 수집부터 집계</small></div>`;
}

function currentRows() {
  const d = state.data[state.market];
  const i = d.days.findIndex(x => x.date === state.date);
  const rows = [];
  if (i >= 0) {
    const cur = d.days[i].items, prev = i > 0 ? d.days[i - 1].items : {};
    for (const key of counted(d.days[i])) {
      if (!cur[key]) continue;
      const [name, view, chat] = cur[key];
      const [kind, id] = key.split(":");
      const p = prev[key];
      rows.push({
        kind: kindLabel(kind), name: koName(state.market, key, name || key), url: `${d.source}/detail/${kind}/${id}`,
        view, chat, dview: p ? view - p[1] : null, dchat: p ? chat - p[2] : null,
      });
    }
  }
  const sort = state.sort || { key: "view", dir: -1 };
  const q = state.search.trim().toLowerCase();
  const shown = q ? rows.filter(r => r.name.toLowerCase().includes(q)) : rows;
  shown.sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y, "ko") : x - y) * sort.dir;
  });
  return { rows, shown, sort, day: d.days[i] };
}

const COLS = [
  { key: "rank", label: "순위" },
  { key: "kind", label: "구분", l: true },
  { key: "name", label: "이름", l: true },
  { key: "view", label: "View" },
  { key: "chat", label: "Chat" },
  { key: "dview", label: "View 증감" },
  { key: "dchat", label: "Chat 증감" },
];

function renderTable() {
  const { rows, shown, sort, day } = currentRows();
  const d = state.data[state.market];
  $("#table thead").innerHTML = "<tr>" + COLS.map(c =>
    `<th class="${c.l ? "l" : ""}" data-key="${c.key}">${c.label}<span class="arrow">${sort.key === c.key ? (sort.dir < 0 ? " ▼" : " ▲") : ""}</span></th>`).join("") + "</tr>";
  const sum = k => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const cls = v => (v == null ? "zero" : v > 0 ? "up" : v < 0 ? "down" : "zero");
  const total = rows.length ? `<tr class="total"><td></td><td class="l"></td><td class="l">합계 (${fmt(rows.length)}개)</td>` +
    `<td>${fmt(sum("view"))}</td><td>${fmt(sum("chat"))}</td><td>${signed(sum("dview"))}</td><td>${signed(sum("dchat"))}</td></tr>` : "";
  $("#table tbody").innerHTML = total + (shown.map((r, i) => `<tr><td>${i + 1}</td>` +
    `<td class="l"><span class="badge">${r.kind}</span></td>` +
    `<td class="l name"><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.name)}</a></td>` +
    `<td>${fmt(r.view)}</td><td>${fmt(r.chat)}</td>` +
    `<td class="${cls(r.dview)}">${signed(r.dview)}</td><td class="${cls(r.dchat)}">${signed(r.dchat)}</td></tr>`).join("")
    || `<tr><td colspan="7" class="l zero">표시할 항목이 없습니다</td></tr>`);
  $("#table-sub").textContent = day
    ? `${new Date(day.captured_at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} 기준 · 증감은 직전 수집 대비 실제 증가` +
      (gainAt(d, d.days.indexOf(day), "view") ? ` (${hrs(gainAt(d, d.days.indexOf(day), "view").hours)} 간격)` : "") + " · 제목을 누르면 정렬"
    : "";
}

// ───────── 공통 ─────────
function renderTabs() {
  $("#tabs").innerHTML = TABS.map(t => `<a href="?market=${t.id}" data-id="${t.id}" class="${t.id === state.market ? "on" : ""}">${t.name}</a>`).join("");
  const tab = TABS.find(t => t.id === state.market);
  $("#title").textContent = `탑툰챗 트래커 · ${tab.name}`;
  document.title = $("#title").textContent;
}

function renderUpdated() {
  const lasts = MARKETS.map(m => state.data[m.id].days.at(-1)).filter(Boolean);
  if (!lasts.length) { $("#updated").textContent = "아직 수집된 데이터가 없습니다"; return; }
  const last = lasts.map(s => s.captured_at).sort().pop();
  const text = `마지막 수집 ${new Date(last).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
  const kstHour = new Date(Date.now() + 9 * 3600e3).getUTCHours();
  const stale = lasts.some(s => s.date !== kstToday()) && kstHour >= 10;
  $("#updated").innerHTML = esc(text) + (stale ? ` · <span class="warn">오늘 수집이 아직 없어요</span>` : "");
}

function render() {
  renderTabs(); renderUpdated();
  const all = state.market === "all";
  $("#view-all").hidden = !all;
  $("#view-market").hidden = all;
  all ? renderAll() : renderMarket();
}

$("#range").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  $("#range").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
  state.range = Number(b.dataset.v);
  renderAll();
});
$("#tabs").addEventListener("click", e => {
  const a = e.target.closest("a"); if (!a) return;
  e.preventDefault();
  state.market = a.dataset.id; state.sort = null; state.date = null; state.search = ""; $("#search").value = "";
  history.replaceState(null, "", `?market=${state.market}`);
  render();
});
$("#date").addEventListener("change", e => { state.date = e.target.value; renderTable(); });
for (const [id, key] of [["#imode", "imode"], ["#kmode", "kmode"], ["#tmode", "tmode"]]) {
  $(id).addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    $(id).querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    state[key] = b.dataset.v;
    ({ k: drawKinds, t: drawTypes, i: drawItems })[key[0]]();
  });
}
$("#search").addEventListener("input", e => { state.search = e.target.value; renderTable(); });
$("#table thead").addEventListener("click", e => {
  const th = e.target.closest("th"); if (!th || th.dataset.key === "rank") return;
  const key = th.dataset.key, cur = currentRows().sort;
  state.sort = { key, dir: cur.key === key ? -cur.dir : (["name", "kind"].includes(key) ? 1 : -1) };
  renderTable();
});
$("#csv").addEventListener("click", () => {
  const { shown } = currentRows();
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head = ["구분", "이름", "View", "Chat", "View 증감", "Chat 증감", "링크"];
  const body = shown.map(r => [r.kind, r.name, r.view, r.chat, r.dview, r.dchat, r.url].map(q).join(","));
  const blob = new Blob([String.fromCharCode(0xFEFF) + [head.map(q).join(","), ...body].join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `toptoon-${state.market}-${state.date}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
let rt;
addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => (state.market === "all" ? renderAll() : (drawCounts(), drawKinds(), drawTypes(), drawItems())), 150); });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => state.market === "all" && renderAll());

async function refresh() { await loadAll(); render(); }
refresh();
setInterval(refresh, REFRESH_MS);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
