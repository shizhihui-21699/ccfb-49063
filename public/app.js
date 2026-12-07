'use strict';
/* ============================================================
 * Dubline QC —— 配音时间轴校对工具前端（原生 JS，无构建/无外部依赖）
 * 与 Ruby 后端 /api/* 配合：
 *   GET  /api/state            全量状态（含引擎报告）
 *   POST /api/fit              任意草稿文本实时贴合测算
 *   POST /api/timeline/check   时间轴调整冲突校验
 *   POST /api/translations     保存译文草稿
 *   POST /api/decisions        导演决策（compress/timeline/force/defer）
 *   POST /api/timeline/reset   撤销时间轴调整
 *   POST /api/takes            提交补录（含衔接报告）
 *   POST /api/takes/:id/activate
 *   DELETE /api/takes/:id
 *   POST /api/reset
 * ============================================================ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STATUS_META = {
  ok: { label: '可容纳', cls: 'ok', color: '#1c9a68' },
  tight: { label: '偏紧', cls: 'tight', color: '#d18a1c' },
  overflow: { label: '塞不进', cls: 'overflow', color: '#d6453c' }
};
const CHOICE_LABEL = { compress: '压缩译文', timeline: '调整时间轴', force: '强行塞入', defer: '暂缓退回' };
const VERDICT_META = {
  continuous: { label: '衔接合格', cls: 'ok' },
  warn: { label: '衔接预警', cls: 'tight' },
  mismatch: { label: '衔接突兀', cls: 'overflow' }
};
const TL_GUTTER = 26;

const state = {
  data: null,
  view: 'overview',
  lang: localStorage.getItem('dubline.lang') || 'zh-CN',
  zoom: parseInt(localStorage.getItem('dubline.zoom') || '64', 10),
  director: localStorage.getItem('dubline.director') || '沈砚',
  drawer: null, // { cueId, lang }
  pendingAudio: null,
  playheadMs: 0,
  media: null
};

/* ---------------- 基础工具 ---------------- */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function fmtTC(ms) {
  ms = Math.max(0, Math.round(Number(ms) || 0));
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const t = Math.floor((ms % 1000) / 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${t}`;
}

function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

let toastTimer = null;
function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${type}`.trim();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  let body = null;
  try { body = await res.json(); } catch (_) { /* 非 JSON */ }
  if (!res.ok || (body && body.ok === false)) {
    const err = new Error(body && body.error ? body.error : `HTTP ${res.status}`);
    err.body = body;
    err.status = res.status;
    throw err;
  }
  return body;
}

async function refresh() {
  state.data = await api('/api/state');
  renderAll();
}

function langByCode(code) {
  return state.data.languages.find((l) => l.code === code) || state.data.languages[0];
}
function cueById(id) { return state.data.cues.find((c) => c.id === id); }
function trOf(cue, code) { return cue.translations[code]; }
function statusBadge(status, extra = '') {
  const m = STATUS_META[status] || STATUS_META.ok;
  return `<span class="badge b-${m.cls} ${extra}">${m.label}</span>`;
}
function verdictBadge(v) {
  const m = VERDICT_META[v] || VERDICT_META.continuous;
  return `<span class="badge b-${m.cls}">${m.label}</span>`;
}

// 与 Ruby FitEngine.count_units 同口径（用于上传音频时自动估算语速）
function countUnits(profile, text) {
  if (!profile) return text.replace(/\s+/g, '').length;
  switch (profile.counter) {
    case 'han':
      return (text.match(/\p{Script=Han}/gu) || []).length;
    case 'mora': {
      let n = 0;
      for (const ch of text) {
        if (/\p{Script=Han}/u.test(ch)) n += 2;
        else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) n += 1;
      }
      return n;
    }
    case 'syllable':
      return (text.toLowerCase().match(/[aeiouáéíóúüý]+/g) || []).length;
    case 'letters':
      return (text.match(/\p{Script=Arabic}/gu) || []).length;
    default:
      return text.replace(/\s+/g, '').length;
  }
}

/* ---------------- 波形绘制 ---------------- */

function drawWave(canvas, peaks, color = '#2f6fed') {
  if (!canvas || !peaks || !peaks.length) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || canvas.parentElement?.clientWidth || 520;
  const cssH = canvas.clientHeight || 46;
  canvas.width = Math.max(1, Math.round(cssW * dpr));
  canvas.height = Math.max(1, Math.round(cssH * dpr));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  const n = peaks.length;
  const gap = n > 40 ? 1.2 : 2;
  const bw = Math.max(2, cssW / n - gap);
  peaks.forEach((p, i) => {
    const h = Math.max(2.5, Math.min(1, p) * (cssH - 8));
    const x = (i * cssW) / n;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.92;
    const y = (cssH - h) / 2;
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(x, y, bw, h, Math.min(2, bw / 2)); ctx.fill(); }
    else ctx.fillRect(x, y, bw, h);
  });
  ctx.globalAlpha = 1;
}

function waveColorForTake(t) {
  const v = t.continuity && t.continuity.verdict;
  if (v === 'mismatch') return '#d6453c';
  if (v === 'warn') return '#d18a1c';
  if (t.active) return '#2f6fed';
  return '#1c9a68';
}

function drawAllWaves(root = document) {
  $$('canvas[data-wave]', root).forEach((c) => {
    const t = state.data.takes.find((x) => x.id === c.dataset.wave);
    if (t) drawWave(c, t.peaks, waveColorForTake(t));
  });
  if (state.pendingAudio && !$('#uploadWave').hidden) {
    drawWave($('#uploadWave'), state.pendingAudio.peaks, '#2f6fed');
  }
}

/* ---------------- 顶栏 / 语言切换 ---------------- */

function renderProjectMeta() {
  const p = state.data.project;
  $('#projectMeta').innerHTML = `
    <span class="proj-title">${esc(p.title)}</span>
    <span class="pill">${esc(p.studio)}</span>
    <span class="pill">${esc(p.episode)}</span>
    <span class="pill">导演 · ${esc(p.director)}</span>`;
}

function renderLangSwitch() {
  $('#langSwitch').innerHTML = state.data.languages.map((l) => {
    const worst = state.data.cues
      .map((c) => c.translations[l.code].fit.status)
      .sort((a, b) => ({ overflow: 0, tight: 1, ok: 2 }[a] - { overflow: 0, tight: 1, ok: 2 }[b]))[0];
    return `<button class="lang-btn ${l.code === state.lang ? 'active' : ''}" data-lang-btn="${l.code}"
      title="${esc(l.native)} · ${esc(l.stress)}">
      <i class="ldot" style="background:${STATUS_META[worst].color}"></i>${esc(l.name)}
    </button>`;
  }).join('');
}

/* ---------------- 总览页 ---------------- */

function renderOverview() {
  const s = state.data.stats;
  const issues = state.data.takes.filter((t) => t.continuity && t.continuity.verdict !== 'continuous');
  const statCards = `
    <div class="stat-card card accent">
      <div class="stat-label">台词 × 语言</div>
      <div class="stat-value">${s.total_pairs}</div>
      <div class="stat-foot">${state.data.cues.length} 个口型窗口 × ${state.data.languages.length} 语种</div>
    </div>
    <div class="stat-card card overflow">
      <div class="stat-label">塞不进窗口</div>
      <div class="stat-value">${s.overflow}</div>
      <div class="stat-foot">语速到上限仍超时，须改译文或时间轴</div>
    </div>
    <div class="stat-card card tight">
      <div class="stat-label">偏紧</div>
      <div class="stat-value">${s.tight}</div>
      <div class="stat-foot">需加速/压缩，部分伴随换气风险</div>
    </div>
    <div class="stat-card card ok">
      <div class="stat-label">可容纳</div>
      <div class="stat-value">${s.ok}</div>
      <div class="stat-foot">自然语速 + 口型容忍余量达标</div>
    </div>
    <div class="stat-card card accent">
      <div class="stat-label">待导演决策</div>
      <div class="stat-value">${s.action_pending}</div>
      <div class="stat-foot">问题句尚无决策；已决策问题句 ${s.decided_problem} 条</div>
    </div>
    <div class="stat-card card warn">
      <div class="stat-label">补录衔接异常</div>
      <div class="stat-value">${s.continuity_mismatch + s.continuity_warn}</div>
      <div class="stat-foot">突兀 ${s.continuity_mismatch} · 预警 ${s.continuity_warn} · 共 ${s.takes_total} 条录音</div>
    </div>`;

  // 决策队列：所有非 ok 且未决策的 台词×语言
  const queue = [];
  state.data.cues.forEach((cue) => {
    state.data.languages.forEach((l) => {
      const tr = cue.translations[l.code];
      const f = tr.fit;
      if (f.status !== 'ok' && !tr.decision) {
        queue.push({ cue, lang: l, tr, f });
      }
    });
  });
  const rank = { overflow: 0, tight: 1 };
  queue.sort((a, b) => rank[a.f.status] - rank[b.f.status] || b.f.overflow_natural_ms - a.f.overflow_natural_ms);

  const queueHTML = queue.map(({ cue, lang, tr, f }) => {
    const msText = f.status === 'overflow'
      ? `自然溢出 +${f.overflow_natural_ms}ms`
      : (f.overflow_natural_ms > 0 ? `自然超时 +${f.overflow_natural_ms}ms` : `余量仅 ${f.slack_natural_ms}ms`);
    const music = f.music_regions.length
      ? `<span>♪ ${esc(f.music_regions[0].label.split(' · ')[0])}</span>` : '';
    return `
    <div class="queue-row" data-open-cue="${cue.id}" data-lang="${lang.code}" role="button" tabindex="0">
      <span class="queue-id">${cue.id}</span>
      <div class="queue-text">
        <div class="qt" dir="${lang.rtl ? 'rtl' : 'ltr'}">${esc(tr.text)}</div>
        <div class="qm">
          <span>${esc(lang.name)}${lang.rtl ? ` · ${esc(lang.native)}` : ''}</span>
          <span>${cue.speaker}</span>
          <span class="mono">${fmtTC(cue.mouth_start_ms)}–${fmtTC(cue.mouth_end_ms)}</span>
          ${music}
          ${f.breath_risk ? '<span style="color:var(--beat)">换气风险</span>' : ''}
        </div>
      </div>
      <div class="queue-right">
        <span class="queue-ms ${f.status === 'tight' ? 'tight' : ''}">${msText}</span>
        ${statusBadge(f.status)}
        <button class="btn sm primary" tabindex="-1">校对</button>
      </div>
    </div>`;
  }).join('');

  const langTable = `
    <table class="data-table">
      <thead><tr><th>语言</th><th>计时单位/语速</th><th class="num">可容纳</th><th class="num">偏紧</th><th class="num">塞不进</th><th class="num">待决策</th><th class="num">衔接异常</th></tr></thead>
      <tbody>
        ${s.per_language.map((r) => {
          const l = langByCode(r.code);
          const cont = r.continuity_warn + r.continuity_mismatch;
          return `<tr>
            <td class="lang-cell">${esc(r.name)}<div class="muted" style="font-size:11px;font-weight:400" dir="${l.rtl ? 'rtl' : 'ltr'}">${esc(l.native)}</div></td>
            <td style="font-size:11.5px">${esc(l.unit)}<br><span class="mono">${l.rate} → ${l.max_rate}/s · ±${l.lip_tolerance_ms}ms</span></td>
            <td class="num"><span class="mini-count c-ok">${r.ok}</span></td>
            <td class="num"><span class="mini-count c-tight">${r.tight}</span></td>
            <td class="num"><span class="mini-count c-overflow">${r.overflow}</span></td>
            <td class="num">${r.action_pending > 0 ? `<b style="color:var(--accent-ink)">${r.action_pending}</b>` : '0'}</td>
            <td class="num">${cont > 0 ? `<b style="color:var(--overflow)">${cont}</b>` : '0'}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>`;

  const activity = [...state.data.activity].reverse().map((a) => `
    <li><span class="at">${fmtDateTime(a.at)}</span>${esc(a.message)}</li>`).join('');

  const issueHTML = issues.length ? `
    <div class="alert alert-danger" style="margin:0 0 14px">
      <strong>补录衔接需要处理：</strong>
      <ul>${issues.map((t) => {
        const c = t.continuity;
        const worst = c.metrics.filter((m) => m.severity !== 'ok').map((m) => m.label).join('、');
        return `<li><b>${t.id}</b>（${esc(t.actor)} · ${t.cue_id}/${t.lang}）判定「${VERDICT_META[c.verdict].label}」，异常维度：${esc(worst)}
          <a href="#" data-goto-takes="${t.cue_id}" data-lang="${t.lang}" style="color:inherit;font-weight:800">去处理 →</a></li>`;
      }).join('')}</ul>
    </div>` : '';

  $('#view-overview').innerHTML = `
    <div class="stat-grid">${statCards}</div>
    ${issueHTML}
    <div class="overview-grid">
      <section class="panel card">
        <div class="panel-head">
          <h2>导演决策队列</h2>
          <span class="sub">${queue.length} 条问题句待拍板 · 点击进入校对</span>
        </div>
        <div class="alert alert-info" style="margin-top:0">
          字数超出固定口型窗口时，工具给出「压缩措辞候选 / 时间轴调整方案 / 换气与音乐约束」，
          但<strong>改译文还是改时间轴由译制导演决定</strong>；决策会连同说明写入审计记录。
        </div>
        <div style="margin-top:12px">${queueHTML || '<div class="empty">🎉 所有问题句均已有决策</div>'}</div>
      </section>
      <div>
        <section class="panel card">
          <div class="panel-head"><h2>分语言概览</h2></div>
          <div class="table-wrap">${langTable}</div>
        </section>
        <section class="panel card">
          <div class="panel-head"><h2>项目动态</h2><span class="sub">${state.data.decisions.length} 条决策记录</span></div>
          <ul class="activity-list">${activity}</ul>
        </section>
      </div>
    </div>`;
}

/* ---------------- 时间轴页 ---------------- */

function timelineDurationMs() {
  const ends = [
    ...state.data.cues.map((c) => c.mouth_end_ms),
    ...state.data.music_regions.map((m) => m.end_ms)
  ];
  return Math.max(...ends) + 2600;
}
function tlX(ms) { return TL_GUTTER + (ms / 1000) * state.zoom; }

function renderTimeline() {
  if (!state.data) return;
  const dur = timelineDurationMs();
  const scale = state.zoom / 1000;
  const inner = $('#timelineInner');
  inner.style.width = `${TL_GUTTER * 2 + dur * scale}px`;

  // 标尺
  const stepMs = state.zoom >= 82 ? 1000 : state.zoom >= 44 ? 2000 : 5000;
  let ticks = '';
  for (let t = 0; t <= dur; t += stepMs) {
    const x = tlX(t);
    const major = true;
    ticks += `<div class="tick-line ${major ? 'major' : ''}" style="left:${x}px"></div>
      <span class="tick-label" style="left:${x}px">${fmtTC(t).replace(/\.\d$/, '')}</span>`;
  }
  $('#ruler').innerHTML = ticks;

  // 音乐区段 + 锁定重拍
  $('#musicLane').innerHTML = state.data.music_regions.map((m) => {
    const left = tlX(m.start_ms);
    const width = Math.max(30, (m.end_ms - m.start_ms) * scale);
    const beats = (m.locked_beats_ms || []).map((b) =>
      `<div class="beat-mark" style="left:${tlX(b)}px" title="${esc(m.label)} · 锁定重拍 ${fmtTC(b)}"></div>`).join('');
    return `<div class="music-bar" style="left:${left}px;width:${width}px" data-music="${m.id}"
        title="${esc(m.note)}">
        <div class="mb-title">♪ ${esc(m.label)}</div>
        <div class="mb-sub">强度 ${Math.round(m.intensity * 100)}% · 语速上限系数 ×${m.cap_factor} · ${(m.end_ms - m.start_ms) / 1000}s</div>
      </div>${beats}`;
  }).join('');

  // 台词口型块（当前选中语言）
  const code = state.lang;
  $('#cueLane').innerHTML = state.data.cues.map((cue) => {
    const tr = trOf(cue, code);
    const f = tr.fit;
    const bx = tlX(f.window_start_ms);
    const bw = Math.max(46, f.window_ms * scale);
    const baseLeft = tlX(cue.mouth_start_ms) - bx;
    const baseW = cue.mouth_end_ms - cue.mouth_start_ms;
    const needW = f.natural_need_ms * scale;
    const selected = state.drawer && state.drawer.cueId === cue.id && state.drawer.lang === code;
    const dec = tr.decision;
    const flaps = (cue.flaps || []).map((fl) =>
      `<div class="cb-flap ${fl.viseme === 'close' ? 'close' : 'open'}"
        style="left:${tlX(fl.t_ms) - bx - 4.5}px" title="${fl.viseme} @ ${fmtTC(fl.t_ms)}"></div>`).join('');
    const breaths = (cue.breath_anchors_ms || []).map((b) =>
      `<div class="cb-breath" style="left:${tlX(b) - bx - 1}px" title="原片换气点 ${fmtTC(b)}"></div>`).join('');
    const ovfTag = f.overflow_natural_ms > 0
      ? `<div class="cb-ovf" style="left:${Math.min(needW + 6, bw + 6)}px;top:84px">+${f.overflow_natural_ms}ms</div>` : '';
    return `
    <div class="cue-block st-${f.status} ${selected ? 'selected' : ''}"
         style="left:${bx}px;width:${bw}px" data-cue-block="${cue.id}" data-lang="${code}"
         title="${esc(cue.source_text)}">
      <div class="cb-head">
        <span class="cb-id">${cue.id}</span>
        <span class="cb-speaker">${esc(cue.speaker)}</span>
        ${dec ? `<span class="badge b-info plain" style="font-size:10px;padding:0 7px">${CHOICE_LABEL[dec.choice]}</span>` : ''}
        <span class="cb-status">${statusBadge(f.status, 'plain')}</span>
      </div>
      <div class="cb-text" dir="${langByCode(code).rtl ? 'rtl' : 'ltr'}">${esc(tr.text)}</div>
      <div class="cb-base" style="left:${baseLeft}px;width:${baseW * scale}px" title="片方基础口型窗口"></div>
      ${flaps}${breaths}
      <div class="cb-need ${f.overflow_natural_ms > 0 ? 'spill' : ''}"
           style="width:${Math.max(4, Math.min(needW, bw + 220))}px"
           title="自然语速需求 ${f.natural_need_ms}ms（单位 ${f.units}）">
        ${f.units}单位 · ${f.natural_need_ms}ms
      </div>
      ${ovfTag}
      <div class="cb-foot">
        <span>${fmtTC(f.window_start_ms)}</span>
        <span>${f.window_ms}ms${f.delta_start_ms || f.delta_end_ms ? ` · Δ${f.delta_start_ms}/${f.delta_end_ms}` : ''}</span>
        <span>${fmtTC(f.window_end_ms)}</span>
      </div>
    </div>`;
  }).join('');

  updatePlayhead();
}

function updatePlayhead() {
  const ph = $('#playhead');
  if (!ph) return;
  ph.style.left = `${tlX(state.playheadMs)}px`;
  $('#playheadTag').textContent = fmtTC(state.playheadMs);
}

function seekTimeline(ms) {
  const dur = timelineDurationMs();
  state.playheadMs = Math.max(0, Math.min(dur, Math.round(ms)));
  updatePlayhead();
  const v = state.media && $('#mediaPlayer');
  if (v && Number.isFinite(v.duration) && v.duration > 0) {
    v.currentTime = state.playheadMs / 1000;
  }
  $('#mediaTime').textContent = fmtTC(state.playheadMs);
}

/* ---------------- 台词清单 ---------------- */

function renderCueList() {
  $('#cueList').innerHTML = state.data.cues.map((cue) => {
    const chips = state.data.languages.map((l) => {
      const tr = trOf(cue, l.code);
      const f = tr.fit;
      const ms = f.status === 'overflow' ? `+${f.overflow_natural_ms}ms`
        : f.status === 'tight' && f.overflow_natural_ms > 0 ? `+${f.overflow_natural_ms}ms`
        : `${f.window_ms - f.natural_need_ms >= 0 ? '' : ''}${f.slack_natural_ms}ms余量`;
      const dec = tr.decision ? `<span class="lc-dec">${CHOICE_LABEL[tr.decision.choice]}</span>` : '';
      return `<button class="lang-chip ${l.code === state.lang ? 'active' : ''}"
          data-open-cue="${cue.id}" data-lang="${l.code}">
        <i class="dot st-${f.status}"></i>${esc(l.name)}
        <span class="lc-ms" style="color:${STATUS_META[f.status].color}">${ms}</span>${dec}
      </button>`;
    }).join('');
    return `
    <article class="cue-card" data-open-cue="${cue.id}" data-lang="${state.lang}">
      <div class="cue-card-head">
        <span class="cue-card-id">${cue.id}</span>
        <span class="speaker-tag">${esc(cue.speaker)}</span>
        <span class="tc-text">${fmtTC(cue.mouth_start_ms)} – ${fmtTC(cue.mouth_end_ms)} · 窗口 ${cue.mouth_end_ms - cue.mouth_start_ms}ms</span>
        <span class="muted" style="font-size:12px">${esc(cue.scene)}</span>
      </div>
      <div class="cue-card-source">${esc(cue.source_text)}</div>
      <div class="lang-chips">${chips}</div>
    </article>`;
  }).join('');
}

/* ---------------- 抽屉：台词校对详情 ---------------- */

function openDrawer(cueId, lang) {
  state.drawer = { cueId, lang: lang || state.lang };
  $('#drawer').hidden = false;
  renderDrawer();
}
function closeDrawer() {
  $('#drawer').hidden = true;
  state.drawer = null;
}

function fitPanelHTML(f) {
  const m = STATUS_META[f.status];
  const reqClass = f.required_rate == null ? ''
    : f.required_rate > f.cap_rate ? 'bad' : f.required_rate > f.profile.rate ? 'warn' : 'good';
  const metrics = [
    ['计字单位', `${f.units} ${f.profile.unit}`, ''],
    ['自然语速', `${f.profile.rate} ${f.profile.unit}/s`, ''],
    ['塞入所需语速', f.required_rate == null ? '—' : `${f.required_rate}/s`, reqClass],
    ['音乐段语速上限', `${f.cap_rate}/s（×${f.music_factor}）`, ''],
    ['自然语速溢出', `${f.overflow_natural_ms} ms`, f.overflow_natural_ms > 0 ? 'bad' : 'good'],
    ['建议至少压缩', `${f.compress_units} ${f.profile.unit}`, f.compress_units > 0 ? 'warn' : 'good'],
    ['口型误差容忍', `±${f.profile.lip_tolerance_ms} ms`, ''],
    ['换气风险', f.breath_risk ? '有 · 停顿将过短' : '正常', f.breath_risk ? 'bad' : 'good']
  ].map(([k, v, cls]) => `<div class="metric"><div class="k">${k}</div><div class="v ${cls}">${v}</div></div>`).join('');

  let verdictAlert = '';
  if (f.status === 'overflow') {
    verdictAlert = `<div class="alert alert-danger">
      <strong>塞不进窗口。</strong>现稿即使按 ${f.profile.name} 语速上限 ${f.profile.max_rate}/s
      ${f.music_regions.length ? `并受压混段系数 ×${f.music_factor} 限制（实际上限 ${f.cap_rate}/s）` : ''}、
      把标点停顿压缩到 65%，仍超出 <b>${f.overflow_cram_ms}ms</b>（自然语速口径溢出 ${f.overflow_natural_ms}ms）。
      请压缩措辞候选，或审查时间轴方案；<strong>最终改译文还是改时间轴由译制导演决定</strong>。</div>`;
  } else if (f.status === 'tight') {
    const reason = f.overflow_natural_ms > 0
      ? `自然语速已超时 <b>${f.overflow_natural_ms}ms</b>，需提到约 <b>${f.required_rate}/s</b>`
      : `自然语速可放下，但余量仅 <b>${f.slack_natural_ms}ms</b>，小于该语言口型容忍带 ±${f.profile.lip_tolerance_ms}ms`;
    verdictAlert = `<div class="alert alert-warn">
      <strong>偏紧。</strong>${reason}（自然语速 ${f.profile.rate}/s，音乐段上限 ${f.cap_rate}/s）。
      ${f.breath_risk ? '⚠ 极限塞入时句读间隙低于该语言最小换气量 ' + f.profile.breath_min_ms + 'ms，会破坏原片换气点。' : '加速/压缩停顿后可塞入，需演员在棚内微调节拍。'}</div>`;
  } else {
    verdictAlert = `<div class="alert alert-ok">
      <strong>可容纳。</strong>自然语速需求 ${f.natural_need_ms}ms，窗口 ${f.window_ms}ms，
      余量 ${f.slack_natural_ms}ms ≥ 口型容忍 ±${f.profile.lip_tolerance_ms}ms。</div>`;
  }

  const musicNotes = f.music_regions.length ? `
    <div class="alert alert-info">♪ 相交音乐区段：${f.music_regions.map((r) =>
      `<div><b>${esc(r.label)}</b>：${esc(r.note)}</div>`).join('')}</div>` : '';

  return `
    <div id="fitVerdict">${verdictAlert}</div>
    <div class="fit-bars">
      <div class="bar-row">
        <span class="bar-label">自然需求</span>
        <div class="bar-track"><div class="bar-fill f-${f.status}" style="width:${Math.min(100, (f.natural_need_ms / f.window_ms) * 100)}%"></div></div>
        <span class="bar-val">${f.natural_need_ms}ms</span>
      </div>
      <div class="bar-row">
        <span class="bar-label">极限需求</span>
        <div class="bar-track"><div class="bar-fill cram f-${f.status}" style="width:${Math.min(100, (f.cram_need_ms / f.window_ms) * 100)}%"></div></div>
        <span class="bar-val">${f.cram_need_ms}ms</span>
      </div>
    </div>
    <div class="metric-grid">${metrics}</div>
    ${musicNotes}
    <div class="stress-note">🗣 ${esc(f.profile.stress)}</div>`;
}

function candidateHTML(cue, lang, tr) {
  if (!tr.candidate_fits || !tr.candidate_fits.length) {
    return '<div class="muted" style="font-size:13px">暂无预置压缩候选；可直接在上方编辑器改写草稿，决策时会作为「导演定稿」保存。</div>';
  }
  return tr.candidate_fits.map((cf) => {
    const recommend = cf.fit.status === 'ok' && !cf.applied;
    return `
    <div class="cand ${recommend ? 'recommended' : ''}">
      <div class="cand-head">
        <span class="cand-label">${esc(cf.label)}</span>
        ${cf.applied ? '<span class="badge b-ok plain">已采用</span>' : statusBadge(cf.fit.status)}
        ${recommend ? '<span class="badge b-info plain">✓ 余量达标</span>' : ''}
      </div>
      <div class="cand-text" dir="${langByCode(lang).rtl ? 'rtl' : 'ltr'}">${esc(cf.text)}</div>
      ${cf.note ? `<div class="cand-note">${esc(cf.note)}</div>` : ''}
      <div class="cand-foot">
        <span class="cand-meta">${cf.fit.units} ${esc(langByCode(lang).unit)} · 需 ${cf.fit.natural_need_ms}ms / 窗口 ${cf.fit.window_ms}ms
          ${cf.fit.overflow_natural_ms > 0 ? ` · <b style="color:var(--overflow)">溢出 ${cf.fit.overflow_natural_ms}ms</b>` : ` · 余量 ${cf.fit.slack_natural_ms}ms`}</span>
        <button class="btn sm primary" data-dec-candidate="${cf.id}" ${cf.applied ? 'disabled' : ''}>采用此稿并决策</button>
      </div>
    </div>`;
  }).join('');
}

function timelineSectionHTML(cue, lang, tr) {
  const f = tr.fit;
  const p = tr.proposal;
  const ov = tr.timeline_override;
  const overrideBanner = ov ? `
    <div class="alert alert-info">该语言轨已应用时间轴调整：起点 <b>${ov.delta_start_ms}ms</b>、终点 <b>${ov.delta_end_ms}ms</b>
      （有效窗口 ${f.window_ms}ms / 基础 ${f.base_window_ms}ms）。
      <button class="btn sm ghost" data-tl-reset style="margin-left:10px">撤销调整</button>
    </div>` : '';
  const plans = (p.plans || []).map((pl, i) => `
    <div class="plan-row ${pl.feasible ? 'feasible' : 'infeasible'}">
      <span class="plan-strat">${esc(pl.label.split('（')[0])}</span>
      <span class="plan-delta">Δ起 ${pl.delta_start_ms} / Δ终 ${pl.delta_end_ms} ms</span>
      ${pl.feasible
        ? '<span class="badge b-ok plain">无冲突</span>'
        : `<span class="badge b-overflow plain">${pl.check.conflicts.length} 处冲突</span>`}
      <span class="plan-act">
        <button class="btn sm ghost" data-plan-fill="${i}">填入</button>
      </span>
    </div>`).join('');
  return `
    ${overrideBanner}
    <div class="tl-grid">
      <div class="field"><label>起点调整 Δstart（ms，负值前移）</label>
        <input class="input" id="tlDs" type="number" step="10" value="${f.delta_start_ms}"></div>
      <div class="field"><label>终点调整 Δend（ms，正值后延）</label>
        <input class="input" id="tlDe" type="number" step="10" value="${f.delta_end_ms}"></div>
    </div>
    <div class="plan-list">${plans}</div>
    <div id="tlConflicts"></div>
    <div class="tl-actions">
      <button class="btn ghost sm" data-tl-check>校验调整</button>
      <button class="btn ghost sm" data-tl-fill-recommended>填入推荐方案（${p.recommended && p.recommended.strategy !== 'none' ? esc(p.recommended.label.split('（')[0]) : '无需调整'}）</button>
      <button class="btn primary sm" data-tl-apply>批准并应用时间轴调整</button>
    </div>
    <p class="muted" style="font-size:11.5px;margin:10px 0 0">
      校验规则：与相邻句有效窗口保留 ≥120ms 安全间隙；延长/移动不得越过压混段锁定重拍。
      时间轴调整按语言版本独立生效（各语种有自己的配音轨时间轴）。</p>`;
}

function decisionSectionHTML(cue, lang, tr) {
  const dec = tr.decision;
  const current = dec ? `
    <div class="alert alert-ok" style="margin-top:0">当前决策：<b>${CHOICE_LABEL[dec.choice]}</b> · ${esc(dec.director)} · ${fmtDateTime(dec.at)}
      ${dec.candidate_id ? `· 候选 ${esc(dec.candidate_id)}` : ''}
      ${dec.timeline ? `· Δ${dec.timeline.delta_start_ms}/${dec.timeline.delta_end_ms}ms` : ''}
      ${dec.note ? `<div style="margin-top:3px">${esc(dec.note)}</div>` : ''}</div>` : '';
  return `
    ${current}
    <div class="dec-grid">
      <button class="dec-btn d-compress" data-dec-choice="compress">
        <strong>① 压缩当前译文</strong><span>按上方编辑器中的文字提交压缩决策（自动存为导演定稿）</span>
      </button>
      <button class="dec-btn d-timeline" data-dec-choice="timeline">
        <strong>② 调整时间轴</strong><span>按上方 Δstart/Δend 应用，冲突时后端拒绝</span>
      </button>
      <button class="dec-btn d-force" data-dec-choice="force">
        <strong>③ 强行塞入</strong><span>保留现稿，接受加速与换气风险，演员棚内补偿</span>
      </button>
      <button class="dec-btn d-defer" data-dec-choice="defer">
        <strong>④ 暂缓 / 退回</strong><span>挂起该句，退回编剧或等片方确认</span>
      </button>
    </div>
    <div class="dec-form">
      <div class="field"><label>导演署名</label>
        <input class="input" id="decDirector" value="${esc(state.director)}" style="font-family:var(--font)"></div>
      <div class="field"><label>决策说明（写入审计记录）</label>
        <textarea class="textarea" id="decNote" placeholder="例如：压混段保清晰度，采用 9 字稿；或西语信息不可删，批准延长 800ms"></textarea></div>
    </div>`;
}

function historyHTML(cue, lang) {
  const records = state.data.decisions
    .filter((d) => d.cue_id === cue.id && d.lang === lang)
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!records.length) return '<div class="muted" style="font-size:13px">暂无决策记录。</div>';
  return records.map((d) => `
    <div class="history-item">
      <span class="history-at">${fmtDateTime(d.at)}</span>
      <div class="history-body">
        <span class="badge b-info plain">${CHOICE_LABEL[d.choice]}</span>
        <b style="margin-left:6px">${esc(d.director)}</b>
        ${d.candidate_id ? `<span class="muted"> · 候选 ${esc(d.candidate_id)}</span>` : ''}
        ${d.timeline ? `<span class="muted"> · 时间轴 Δ${d.timeline.delta_start_ms}/${d.timeline.delta_end_ms}ms</span>` : ''}
        ${d.note ? `<div class="h-note">${esc(d.note)}</div>` : ''}
      </div>
    </div>`).join('');
}

function drawerTakesHTML(cue, lang) {
  const takes = state.data.takes
    .filter((t) => t.cue_id === cue.id && t.lang === lang)
    .sort((a, b) => (a.recorded_at < b.recorded_at ? 1 : -1));
  const head = `
    <div class="edit-row" style="margin:0 0 10px">
      <span class="muted" style="font-size:12.5px">${takes.length} 条录音 · 补录需与前后已录句音量/语速衔接</span>
      <button class="btn sm ghost" data-goto-takes="${cue.id}" data-lang="${lang}">前往补录工作台 →</button>
    </div>`;
  if (!takes.length) return head + '<div class="muted" style="font-size:13px">该句该语言尚无录音。</div>';
  return head + takes.map((t) => {
    const c = t.continuity || {};
    return `
    <div class="take-mini">
      <div class="take-mini-head">
        <span class="actor">${esc(t.actor)}</span>
        <span>${esc(t.label)}</span>
        <span class="badge b-muted plain">${fmtDateTime(t.recorded_at)}</span>
        ${t.active ? '<span class="badge b-ok">采用中</span>' : ''}
        ${verdictBadge(c.verdict)}
        <span style="margin-left:auto;display:flex;gap:6px">
          ${t.active ? '' : `<button class="btn sm primary" data-activate="${t.id}">设为采用</button>`}
          <button class="btn sm ghost" data-delete-take="${t.id}">删除</button>
        </span>
      </div>
      <canvas class="wave-canvas" data-wave="${t.id}" style="height:38px"></canvas>
      <div class="take-meta" style="margin:4px 0 0">
        <span>${(t.duration_ms / 1000).toFixed(2)}s</span>
        <span>${t.lufs != null ? t.lufs + ' LUFS' : '响度未测'}</span>
        <span>${t.pace_units_per_s} ${esc(langByCode(lang).unit)}/s</span>
      </div>
    </div>`;
  }).join('');
}

function renderDrawer() {
  if (!state.drawer) return;
  const { cueId, lang } = state.drawer;
  const cue = cueById(cueId);
  if (!cue) { closeDrawer(); return; }
  const tr = trOf(cue, lang);
  const f = tr.fit;
  const body = $('#drawerBody');
  const scrollTop = body.scrollTop;

  $('#drawerTitle').textContent = `${cue.id} · ${langByCode(lang).name} 校对`;
  $('#drawerSub').textContent =
    `${cue.scene} · ${cue.speaker} · 口型窗口 ${fmtTC(cue.mouth_start_ms)}–${fmtTC(cue.mouth_end_ms)}（${cue.mouth_end_ms - cue.mouth_start_ms}ms）`;

  body.innerHTML = `
    <section class="d-section">
      <div class="d-langtabs">
        ${state.data.languages.map((l) => {
          const lf = trOf(cue, l.code).fit;
          return `<button class="d-langtab ${l.code === lang ? 'active' : ''}" data-dlang="${l.code}">
            <i class="dot st-${lf.status}"></i>${esc(l.name)}</button>`;
        }).join('')}
      </div>
      <div class="source-box">${esc(cue.source_text)}
        <div class="source-meta">
          <span class="meta-chip">SPEAKER ${esc(cue.speaker)}</span>
          <span class="meta-chip">窗口 ${cue.mouth_end_ms - cue.mouth_start_ms}ms</span>
          <span class="meta-chip">口型锚点 ${cue.flaps.length}</span>
          <span class="meta-chip">原片换气点 ${cue.breath_anchors_ms.length}</span>
          ${f.music_regions.map((m) => `<span class="meta-chip" style="color:var(--music);border-color:var(--music-line);background:var(--music-bg)">♪ ${esc(m.label.split(' · ')[0])}</span>`).join('')}
        </div>
      </div>
    </section>

    <section class="d-section">
      <h3>译文与实时贴合 <span class="h3-tag">${statusBadge(f.status)}</span></h3>
      <textarea class="textarea" id="draftText" dir="${f.profile.rtl ? 'rtl' : 'ltr'}"
        placeholder="输入/修改译文，停止输入 0.35s 后实时测算…">${esc(tr.text)}</textarea>
      <div class="edit-row">
        <span class="unit-count" id="unitCount"></span>
        <button class="btn ghost sm" id="btnSaveText" type="button">保存译文草稿</button>
      </div>
      <div id="fitPanel">${fitPanelHTML(f)}</div>
    </section>

    <section class="d-section">
      <h3>压缩措辞候选 <span class="h3-tag muted">字数超窗口时优先评估</span></h3>
      ${candidateHTML(cue, lang, tr)}
    </section>

    <section class="d-section">
      <h3>时间轴调整 <span class="h3-tag">${tr.timeline_override ? '已应用语种轨调整' : '片方基础窗口'}</span></h3>
      ${timelineSectionHTML(cue, lang, tr)}
    </section>

    <section class="d-section">
      <h3>译制导演决策</h3>
      ${decisionSectionHTML(cue, lang, tr)}
    </section>

    <section class="d-section">
      <h3>决策与操作审计</h3>
      ${historyHTML(cue, lang)}
    </section>

    <section class="d-section">
      <h3>该句录音 · 补录衔接</h3>
      ${drawerTakesHTML(cue, lang)}
    </section>`;

  body.scrollTop = scrollTop;
  updateUnitCount();
  drawAllWaves(body);
}

function updateUnitCount() {
  const ta = $('#draftText');
  const el = $('#unitCount');
  if (!ta || !el || !state.drawer) return;
  const profile = langByCode(state.drawer.lang);
  const n = countUnits(profile, ta.value);
  el.textContent = `当前 ${n} ${profile.unit} · 自然语速参考 ${profile.rate} ${profile.unit}/s`;
}

/* ---------------- 补录页 ---------------- */

function continuityHTML(c) {
  if (!c) return '';
  const meta = VERDICT_META[c.verdict];
  const rows = (c.metrics || []).map((m) => {
    let gauge = '';
    let deltaText = '';
    let markerPct = 50;
    if (m.key === 'loudness' && m.delta != null) {
      markerPct = 50 + Math.max(-1, Math.min(1, m.delta / 4)) * 50;
      deltaText = `${m.delta >= 0 ? '+' : ''}${m.delta} LU`;
    } else if (m.key === 'pace' && m.delta_pct != null) {
      markerPct = 50 + Math.max(-1, Math.min(1, m.delta_pct / 20)) * 50;
      deltaText = `${m.delta_pct >= 0 ? '+' : ''}${m.delta_pct}%`;
    }
    gauge = `<div class="delta-gauge"><span class="dg-center"></span>
      <span class="dg-marker" style="left:${markerPct}%;background:${STATUS_META[m.severity === 'ok' ? 'ok' : m.severity === 'warn' ? 'tight' : 'overflow'].color}"></span></div>`;
    return `<div class="cm-row">
      <span class="cm-name">${esc(m.label)}</span>
      <div><div class="cm-msg">${esc(m.message)}</div>${gauge}</div>
      <span class="cm-delta ${m.severity}">${deltaText}</span>
    </div>`;
  }).join('');
  const sugg = (c.suggestions || []).length
    ? `<ul class="suggestion-list">${c.suggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : '';
  return `
    <div class="continuity-box verdict-${c.verdict}">
      <div class="verdict-banner v-${c.verdict}">${verdictBadge(c.verdict)}
        <span>对照前后已录句：${(c.neighbor_take_ids || []).map(esc).join('、') || '（缺少相邻录音）'}</span>
      </div>
      ${rows}${sugg}
    </div>`;
}

function takeRowHTML(t) {
  const l = langByCode(t.lang);
  const c = t.continuity || {};
  return `
  <div class="take-row">
    <div class="take-head">
      <span class="t-actor">${esc(t.actor)}</span>
      <span class="t-label">${esc(t.label)}</span>
      <span class="badge b-muted plain">${esc(l.name)}</span>
      ${t.active ? '<span class="badge b-ok">采用中</span>' : ''}
      ${verdictBadge(c.verdict)}
      <span class="t-time">${fmtDateTime(t.recorded_at)}</span>
      <span class="take-actions">
        <button class="btn sm ghost" data-open-cue="${t.cue_id}" data-lang="${t.lang}">校对该句</button>
        ${t.active ? '' : `<button class="btn sm primary" data-activate="${t.id}">设为采用</button>`}
        <button class="btn sm ghost" data-delete-take="${t.id}">删除</button>
      </span>
    </div>
    <canvas class="wave-canvas" data-wave="${t.id}" style="height:46px"></canvas>
    <div class="take-meta">
      <span>时长 ${(t.duration_ms / 1000).toFixed(2)}s</span>
      <span>响度 ${t.lufs != null ? t.lufs + ' LUFS' : '—'}</span>
      <span>峰值 ${t.peak_db != null ? t.peak_db + ' dB' : '—'}</span>
      <span>RMS ${t.rms_db != null ? t.rms_db + ' dB' : '—'}</span>
      <span>语速 ${t.pace_units_per_s} ${esc(l.unit)}/s</span>
      <span>${t.source === 'upload' ? '本机音频分析' : '棚内录入'}</span>
    </div>
    ${continuityHTML(c)}
    ${t.note ? `<div class="alert alert-warn" style="margin-top:8px;margin-bottom:0">${esc(t.note)}</div>` : ''}
  </div>`;
}

function renderTakes() {
  if (!state.data) return;
  // 顶部告警
  const issues = state.data.takes.filter((t) => t.continuity && t.continuity.verdict !== 'continuous');
  $('#takesAlerts').innerHTML = issues.length ? `
    <div class="alert alert-danger" style="margin-bottom:14px">
      <strong>${issues.length} 条录音衔接不达标：</strong>
      <ul>${issues.map((t) => `<li><b>${t.id}</b> · ${esc(t.actor)} · ${t.cue_id}/${t.lang} — ${VERDICT_META[t.continuity.verdict].label}
        <a href="#" data-goto-takes="${t.cue_id}" data-lang="${t.lang}" style="color:inherit;font-weight:800">定位句子 →</a></li>`).join('')}</ul>
    </div>`
    : '<div class="alert alert-ok" style="margin-bottom:14px">所有已提交录音与前后已录句的音量/语速衔接均在容忍范围内。</div>';

  // 表单下拉（只填充一次，避免覆盖选择）
  const cueSel = $('#tfCue');
  if (!cueSel.options.length) {
    cueSel.innerHTML = state.data.cues.map((c) =>
      `<option value="${c.id}">${c.id} · ${c.speaker} · ${esc(c.source_text.slice(0, 26))}…</option>`).join('');
    $('#tfLang').innerHTML = state.data.languages.map((l) =>
      `<option value="${l.code}">${l.name}（${l.native}）</option>`).join('');
    $('#tfLang').value = state.lang;
  }

  // 按 cue 分组
  $('#takesList').innerHTML = state.data.cues.map((cue) => {
    const takes = state.data.takes.filter((t) => t.cue_id === cue.id)
      .sort((a, b) => (a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : (a.recorded_at < b.recorded_at ? 1 : -1)));
    if (!takes.length) return '';
    return `
    <section class="take-group">
      <div class="take-group-head">
        <span class="tg-id">${cue.id}</span>
        <span class="speaker-tag">${esc(cue.speaker)}</span>
        <span class="tg-src">${esc(cue.source_text)}</span>
        <button class="btn sm ghost" style="margin-left:auto" data-open-cue="${cue.id}" data-lang="${state.lang}">打开时间轴校对</button>
      </div>
      ${takes.map(takeRowHTML).join('')}
    </section>`;
  }).join('') || '<div class="card panel empty">暂无录音</div>';

  drawAllWaves($('#takesList'));
}

/* ---------------- 音频分析（Web Audio 本地完成） ---------------- */

async function analyzeAudioFile(file) {
  const buf = await file.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  let audio;
  try {
    audio = await ac.decodeAudioData(buf.slice(0));
  } finally {
    if (ac.state !== 'closed') ac.close().catch(() => {});
  }
  const ch0 = audio.getChannelData(0);
  const ch1 = audio.numberOfChannels > 1 ? audio.getChannelData(1) : null;
  const n = ch0.length;
  let peak = 0;
  let sumSq = 0;
  const bins = 64;
  const blockSize = Math.max(1, Math.floor(n / bins));
  const blockPeaks = new Array(bins).fill(0);
  for (let i = 0; i < n; i += 1) {
    let v = ch0[i];
    if (ch1) v = (v + ch1[i]) * 0.5;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
    const b = Math.min(bins - 1, Math.floor(i / blockSize));
    if (a > blockPeaks[b]) blockPeaks[b] = a;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, n));
  const peaks = blockPeaks.map((p) => Math.max(0.03, p / Math.max(peak, 1e-6)));
  const round1 = (x) => Math.round(x * 10) / 10;
  // 近似响度（未做完整 K 加权；字段可由棚内 DAW 的 LUFS 读数覆盖）
  const lufsApprox = -0.691 + 20 * Math.log10(Math.max(rms, 1e-6));
  return {
    duration_ms: Math.round(audio.duration * 1000),
    peak_db: round1(20 * Math.log10(Math.max(peak, 1e-6))),
    rms_db: round1(20 * Math.log10(Math.max(rms, 1e-6))),
    lufs: round1(lufsApprox),
    peaks: peaks.map((p) => Math.round(p * 1000) / 1000)
  };
}

function setPendingAudio(a, fileName) {
  state.pendingAudio = a;
  $('#tfDuration').value = a.duration_ms;
  $('#tfPeak').value = a.peak_db;
  if (document.getElementById('tfLufs')) $('#tfLufs').value = a.lufs;
  // 语速按所选句当前译文的单位数 / 时长估算
  const cueId = $('#tfCue').value;
  const lang = $('#tfLang').value;
  const cue = cueById(cueId);
  const profile = langByCode(lang);
  if (cue && profile) {
    const text = trOf(cue, lang).text;
    const units = countUnits(profile, text);
    $('#tfPace').value = (units / (a.duration_ms / 1000)).toFixed(2);
  }
  const canvas = $('#uploadWave');
  canvas.hidden = false;
  requestAnimationFrame(() => drawWave(canvas, a.peaks, '#2f6fed'));
  $('#dzTitle').textContent = fileName ? `已分析：${fileName}` : '示例校正补录（数据已填入）';
  $('#dzSub').textContent = `时长 ${(a.duration_ms / 1000).toFixed(2)}s · 峰值 ${a.peak_db}dB · 近似响度 ${a.lufs} LUFS（可按 DAW 修正）`;
}

function fillDemoTake() {
  const demoPeaks = Array.from({ length: 64 }, (_, i) => {
    const env = 0.5 + 0.5 * Math.sin(i * 0.42 + 1.7) ** 2;
    return Math.min(1, 0.12 + ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1 * 0.7 * env + 0.18);
  });
  $('#tfCue').value = 'C04';
  $('#tfLang').value = 'zh-CN';
  $('#tfActor').value = '林岚';
  $('#tfLabel').value = '压缩稿补录第 2 条（棚内校正）';
  $('#takeFormError').hidden = true;
  setPendingAudio({
    duration_ms: 2000, peak_db: -3.4, rms_db: -24.8, lufs: -16.2, peaks: demoPeaks
  }, null);
}

async function handleTakeSubmit(e) {
  e.preventDefault();
  const errEl = $('#takeFormError');
  errEl.hidden = true;
  const duration = parseInt($('#tfDuration').value, 10);
  if (!duration || duration <= 0) {
    errEl.textContent = '请先选择音频文件或填入时长。';
    errEl.hidden = false;
    return;
  }
  const payload = {
    cue_id: $('#tfCue').value,
    lang: $('#tfLang').value,
    actor: $('#tfActor').value,
    label: $('#tfLabel').value,
    duration_ms: duration,
    lufs: parseFloat($('#tfLufs').value),
    peak_db: parseFloat($('#tfPeak').value),
    rms_db: state.pendingAudio ? state.pendingAudio.rms_db : null,
    pace_units_per_s: parseFloat($('#tfPace').value),
    peaks: state.pendingAudio ? state.pendingAudio.peaks : Array.from({ length: 48 }, () => 0.2 + Math.random() * 0.6)
  };
  try {
    const r = await api('/api/takes', { method: 'POST', body: JSON.stringify(payload) });
    const v = r.take.continuity.verdict;
    toast(`补录已提交：衔接判定「${VERDICT_META[v].label}」`, v === 'continuous' ? 'success' : 'error');
    resetUploadForm();
    await refresh();
    if (state.view !== 'takes') switchView('takes');
  } catch (err) {
    errEl.textContent = `提交失败：${err.message}`;
    errEl.hidden = false;
  }
}

function resetUploadForm() {
  state.pendingAudio = null;
  $('#tfAudio').value = '';
  ['tfActor', 'tfLabel', 'tfDuration', 'tfLufs', 'tfPeak', 'tfPace'].forEach((id) => { $('#' + id).value = ''; });
  const canvas = $('#uploadWave');
  canvas.hidden = true;
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  $('#dzTitle').textContent = '点击选择或拖入音频文件（wav / m4a / mp3）';
  $('#dzSub').textContent = '分析仅在本机浏览器完成';
  $('#takeFormError').hidden = true;
}

/* ---------------- 视图切换 ---------------- */

function switchView(view) {
  state.view = view;
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $('#view-overview').hidden = view !== 'overview';
  $('#view-timeline').hidden = view !== 'timeline';
  $('#view-takes').hidden = view !== 'takes';
  if (view === 'timeline') renderTimeline();
  if (view === 'takes') renderTakes();
  if (view === 'overview') renderOverview();
}

function gotoTakes(cueId, lang) {
  closeDrawer();
  switchView('takes');
  if (cueId) $('#tfCue').value = cueId;
  if (lang) { $('#tfLang').value = lang; }
  $('#uploadCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------------- 媒体载入与播放头 ---------------- */

function setupMedia() {
  $('#btnLoadMedia').addEventListener('click', () => $('#mediaFile').click());
  $('#mediaFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    const v = $('#mediaPlayer');
    v.src = url;
    $('#mediaBar').hidden = false;
    $('#mediaName').textContent = file.name;
    state.media = { el: v, url };
    v.play().catch(() => {});
  });
  $('#btnMediaClose').addEventListener('click', () => {
    const v = $('#mediaPlayer');
    v.pause();
    v.removeAttribute('src');
    v.load();
    if (state.media) URL.revokeObjectURL(state.media.url);
    state.media = null;
    $('#mediaBar').hidden = true;
    $('#mediaFile').value = '';
  });
  const v = $('#mediaPlayer');
  v.addEventListener('timeupdate', () => {
    if (!state.media) return;
    state.playheadMs = Math.round(v.currentTime * 1000);
    updatePlayhead();
    $('#mediaTime').textContent = fmtTC(state.playheadMs);
  });
  v.addEventListener('loadedmetadata', () => {
    $('#mediaDur').textContent = fmtTC(Number.isFinite(v.duration) ? v.duration * 1000 : 0);
  });
}

/* ---------------- 动作处理 ---------------- */

async function submitDecision(payload, okMsg) {
  try {
    await api('/api/decisions', { method: 'POST', body: JSON.stringify(payload) });
    toast(okMsg || '决策已记录并写入审计', 'success');
    await refresh();
    if (state.drawer) renderDrawer();
  } catch (err) {
    if (err.body && err.body.conflicts) {
      const box = $('#tlConflicts');
      if (box) {
        box.innerHTML = `<div class="alert alert-danger"><strong>时间轴冲突，决策未应用：</strong><ul>${
          err.body.conflicts.map((c) => `<li>${esc(c.message)}</li>`).join('')}</ul></div>`;
      }
    }
    toast(`决策失败：${err.message}`, 'error');
  }
}

async function activateTake(id) {
  try {
    await api(`/api/takes/${encodeURIComponent(id)}/activate`, { method: 'POST', body: '{}' });
    toast(`已采用 ${id}`, 'success');
    await refresh();
  } catch (err) { toast(`操作失败：${err.message}`, 'error'); }
}

async function deleteTake(id) {
  if (!window.confirm(`确定删除录音 ${id}？此操作不可撤销。`)) return;
  try {
    await api(`/api/takes/${encodeURIComponent(id)}/delete`, { method: 'POST', body: '{}' });
    toast(`已删除 ${id}`);
    await refresh();
  } catch (err) { toast(`删除失败：${err.message}`, 'error'); }
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents() {
  // 顶部视图
  $$('.tab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));

  // 全局语言切换
  $('#langSwitch').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lang-btn]');
    if (!btn) return;
    state.lang = btn.dataset.langBtn;
    localStorage.setItem('dubline.lang', state.lang);
    renderLangSwitch();
    renderTimeline();
    renderCueList();
    if (state.drawer) renderDrawer();
  });

  // 缩放
  const zoom = $('#zoomRange');
  zoom.value = String(state.zoom);
  $('#zoomValue').textContent = `${state.zoom} px/s`;
  zoom.addEventListener('input', () => {
    state.zoom = parseInt(zoom.value, 10);
    localStorage.setItem('dubline.zoom', String(state.zoom));
    $('#zoomValue').textContent = `${state.zoom} px/s`;
    renderTimeline();
  });

  // 总览页 / 清单 / 补录页里的“打开句子”委托（抽屉内部由 drawerBody 自己的委托处理）
  document.addEventListener('click', (e) => {
    if (e.target.closest('#drawerBody')) return;
    const gotoTake = e.target.closest('[data-goto-takes]');
    if (gotoTake) {
      e.preventDefault();
      gotoTakes(gotoTake.dataset.gotoTakes, gotoTake.dataset.lang);
      return;
    }
    const open = e.target.closest('[data-open-cue]');
    if (open) {
      openDrawer(open.dataset.openCue, open.dataset.lang);
    }
  });

  // 决策队列行的键盘可达性
  document.addEventListener('keydown', (e) => {
    const row = e.target.closest && e.target.closest('.queue-row[data-open-cue]');
    if (row && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openDrawer(row.dataset.openCue, row.dataset.lang);
    }
  });

  // 时间轴背景点击定位播放头；块点击打开抽屉
  $('#timelineInner').addEventListener('click', (e) => {
    const block = e.target.closest('[data-cue-block]');
    if (block) {
      const cue = cueById(block.dataset.cueBlock);
      if (cue) seekTimeline(cue.mouth_start_ms);
      openDrawer(block.dataset.cueBlock, block.dataset.lang);
      return;
    }
    const music = e.target.closest('[data-music]');
    if (music) {
      const m = state.data.music_regions.find((x) => x.id === music.dataset.music);
      toast(`${m.label}：${m.note}`);
      return;
    }
    const rect = $('#timelineInner').getBoundingClientRect();
    const x = e.clientX - rect.left;
    const ms = (x - TL_GUTTER) / (state.zoom / 1000);
    seekTimeline(ms);
  });

  // 抽屉关闭 / Esc
  $('#drawerClose').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#drawer').hidden) closeDrawer();
  });

  // 抽屉内交互（事件委托）
  const drawerBody = $('#drawerBody');
  let fitTimer = null;
  drawerBody.addEventListener('input', (e) => {
    if (e.target.id !== 'draftText') return;
    updateUnitCount();
    const { cueId, lang } = state.drawer;
    const text = e.target.value;
    clearTimeout(fitTimer);
    fitTimer = setTimeout(async () => {
      try {
        const r = await api('/api/fit', {
          method: 'POST', body: JSON.stringify({ cue_id: cueId, lang, text })
        });
        const panel = $('#fitPanel');
        if (panel && state.drawer && state.drawer.cueId === cueId && state.drawer.lang === lang) {
          panel.innerHTML = fitPanelHTML(r.fit);
        }
      } catch (err) { /* 实时测算失败不打断输入 */ }
    }, 350);
  });

  drawerBody.addEventListener('change', (e) => {
    if (e.target.id === 'decDirector') {
      state.director = e.target.value.trim() || '沈砚';
      localStorage.setItem('dubline.director', state.director);
    }
  });

  drawerBody.addEventListener('click', async (e) => {
    const dlang = e.target.closest('[data-dlang]');
    if (dlang) {
      state.drawer.lang = dlang.dataset.dlang;
      renderDrawer();
      return;
    }
    const cand = e.target.closest('[data-dec-candidate]');
    if (cand) {
      const { cueId, lang } = state.drawer;
      const director = $('#decDirector') ? $('#decDirector').value : state.director;
      const note = $('#decNote') ? $('#decNote').value : '';
      await submitDecision({ cue_id: cueId, lang, choice: 'compress', candidate_id: cand.dataset.decCandidate, director, note },
        `已采用候选稿并记录导演决策（${cueId}/${lang}）`);
      return;
    }
    if (e.target.closest('#btnSaveText')) {
      const { cueId, lang } = state.drawer;
      const text = $('#draftText').value;
      try {
        await api('/api/translations', { method: 'POST', body: JSON.stringify({ cue_id: cueId, lang, text }) });
        toast('译文草稿已保存，贴合报告已刷新', 'success');
        await refresh();
        renderDrawer();
      } catch (err) { toast(`保存失败：${err.message}`, 'error'); }
      return;
    }
    const planFill = e.target.closest('[data-plan-fill]');
    if (planFill) {
      const { cueId, lang } = state.drawer;
      const tr = trOf(cueById(cueId), lang);
      const pl = tr.proposal.plans[parseInt(planFill.dataset.planFill, 10)];
      $('#tlDs').value = pl.delta_start_ms;
      $('#tlDe').value = pl.delta_end_ms;
      $('#tlConflicts').innerHTML = '';
      return;
    }
    if (e.target.closest('[data-tl-fill-recommended]')) {
      const { cueId, lang } = state.drawer;
      const rec = trOf(cueById(cueId), lang).proposal.recommended;
      if (rec && rec.strategy !== 'none') {
        $('#tlDs').value = rec.delta_start_ms;
        $('#tlDe').value = rec.delta_end_ms;
        toast(`已填入推荐方案：${rec.label}`);
      } else {
        toast('当前窗口已满足要求，无需调整');
      }
      return;
    }
    if (e.target.closest('[data-tl-check]')) {
      const { cueId, lang } = state.drawer;
      const ds = parseInt($('#tlDs').value || '0', 10);
      const de = parseInt($('#tlDe').value || '0', 10);
      try {
        const r = await api('/api/timeline/check', { method: 'POST', body: JSON.stringify({ cue_id: cueId, lang, delta_start_ms: ds, delta_end_ms: de }) });
        const chk = r.check;
        const box = $('#tlConflicts');
        box.innerHTML = chk.ok
          ? `<div class="alert alert-ok">校验通过：调整后窗口 ${chk.window_ms}ms（${fmtTC(chk.start_ms)}–${fmtTC(chk.end_ms)}），无邻句/重拍冲突。</div>`
          : `<div class="alert alert-danger"><strong>发现 ${chk.conflicts.length} 处冲突：</strong><ul>${chk.conflicts.map((c) => `<li>${esc(c.message)}</li>`).join('')}</ul></div>`;
      } catch (err) { toast(`校验失败：${err.message}`, 'error'); }
      return;
    }
    if (e.target.closest('[data-tl-apply]')) {
      const { cueId, lang } = state.drawer;
      const ds = parseInt($('#tlDs').value || '0', 10);
      const de = parseInt($('#tlDe').value || '0', 10);
      const director = $('#decDirector').value;
      const note = $('#decNote').value;
      await submitDecision({ cue_id: cueId, lang, choice: 'timeline', timeline: { delta_start_ms: ds, delta_end_ms: de }, director, note },
        `时间轴调整已批准并应用（${cueId}/${lang} Δ${ds}/${de}ms）`);
      return;
    }
    if (e.target.closest('[data-tl-reset]')) {
      const { cueId, lang } = state.drawer;
      try {
        await api('/api/timeline/reset', { method: 'POST', body: JSON.stringify({ cue_id: cueId, lang }) });
        toast('已撤销时间轴调整');
        await refresh();
        renderDrawer();
      } catch (err) { toast(`撤销失败：${err.message}`, 'error'); }
      return;
    }
    const decBtn = e.target.closest('[data-dec-choice]');
    if (decBtn) {
      const { cueId, lang } = state.drawer;
      const choice = decBtn.dataset.decChoice;
      const director = $('#decDirector').value;
      const note = $('#decNote').value;
      const payload = { cue_id: cueId, lang, choice, director, note };
      if (choice === 'compress') payload.text = $('#draftText').value;
      if (choice === 'timeline') {
        payload.timeline = {
          delta_start_ms: parseInt($('#tlDs').value || '0', 10),
          delta_end_ms: parseInt($('#tlDe').value || '0', 10)
        };
      }
      await submitDecision(payload, `决策已记录：${CHOICE_LABEL[choice]}（${cueId}/${lang}）`);
      return;
    }
    const act = e.target.closest('[data-activate]');
    if (act) { await activateTake(act.dataset.activate); if (state.drawer) renderDrawer(); return; }
    const del = e.target.closest('[data-delete-take]');
    if (del) { await deleteTake(del.dataset.deleteTake); if (state.drawer) renderDrawer(); return; }
    const gotoTakeBtn = e.target.closest('[data-goto-takes]');
    if (gotoTakeBtn) { gotoTakes(gotoTakeBtn.dataset.gotoTakes, gotoTakeBtn.dataset.lang); return; }
  });

  // 补录页事件
  $('#takeForm').addEventListener('submit', handleTakeSubmit);
  $('#btnDemoTake').addEventListener('click', fillDemoTake);

  const dz = $('#dropzone');
  const fileInput = $('#tfAudio');
  dz.addEventListener('click', (e) => { if (e.target.tagName !== 'CANVAS') fileInput.click(); });
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    try {
      const a = await analyzeAudioFile(file);
      setPendingAudio(a, file.name);
    } catch (err) {
      toast(`音频解析失败：${err.message}（可手动填写指标）`, 'error');
    }
  });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', async (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    try {
      const a = await analyzeAudioFile(file);
      setPendingAudio(a, file.name);
    } catch (err) { toast(`音频解析失败：${err.message}`, 'error'); }
  });

  // 补录列表内的启用/删除（委托到 takesList）
  $('#takesList').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-activate]');
    if (act) { await activateTake(act.dataset.activate); return; }
    const del = e.target.closest('[data-delete-take]');
    if (del) { await deleteTake(del.dataset.deleteTake); return; }
  });

  // 重置演示数据
  $('#btnReset').addEventListener('click', async () => {
    if (!window.confirm('重置将丢弃全部修改（译文/决策/上传录音）并恢复内置演示数据，确定？')) return;
    try {
      state.data = await api('/api/reset', { method: 'POST', body: '{}' });
      state.drawer = null;
      $('#drawer').hidden = true;
      state.pendingAudio = null;
      toast('已恢复内置演示数据', 'success');
      renderAll();
    } catch (err) { toast(`重置失败：${err.message}`, 'error'); }
  });

  setupMedia();

  // 窗口尺寸变化后重绘波形
  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => drawAllWaves(), 200);
  });
}

function renderAll() {
  renderProjectMeta();
  renderLangSwitch();
  renderOverview();
  renderTimeline();
  renderCueList();
  if (state.view === 'takes') renderTakes();
  if (state.drawer) renderDrawer();
  requestAnimationFrame(() => drawAllWaves());
}

/* ---------------- 启动 ---------------- */

bindEvents();
refresh().catch((err) => {
  $('#view-overview').innerHTML =
    `<div class="alert alert-danger" style="margin:20px">无法连接 Ruby 后端：${esc(err.message)}<br>请确认已在工作区运行 <code>ruby server.rb</code> 并访问 http://127.0.0.1:4567</div>`;
});
