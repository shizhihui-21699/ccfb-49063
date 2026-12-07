// 浏览器端到端冒烟：用本机 Chrome 无头模式 + CDP（Node 内置 WebSocket，无需依赖）。
// 用法：node scripts/browser_smoke.mjs
// 前置：ruby server.rb 已在 127.0.0.1:4567 运行。
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4567';
const PORT = 9333;
const SHOT_DIR = '/tmp/dubline-shots';
mkdirSync(SHOT_DIR, { recursive: true });

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium'
];
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) { console.error('未找到 Chrome/Edge'); process.exit(2); }

const profileDir = `/tmp/dubline-chrome-${process.pid}`;
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
  '--no-default-browser-check', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*',
  `--user-data-dir=${profileDir}`, '--window-size=1440,1100',
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });
chrome.stderr.on('data', () => { /* 忽略 Chrome 噪声 */ });

const errors = [];
let msgId = 0;
const pending = new Map();
let ws;

function cdpSend(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function waitForCdp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* 等待启动 */ }
    await sleep(250);
  }
  throw new Error('Chrome CDP 未就绪');
}

async function evalJs(expr) {
  const r = await cdpSend('Runtime.evaluate', {
    expression: expr, returnByValue: true, awaitPromise: true
  });
  if (r.exceptionDetails) {
    throw new Error('JS 异常: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

async function waitUntil(expr, timeoutMs = 8000, label = '') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await evalJs(expr);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`等待条件超时: ${label || expr}`);
}

async function shot(name) {
  const r = await cdpSend('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${SHOT_DIR}/${name}.png`, Buffer.from(r.data, 'base64'));
  console.log(`  截图 → ${SHOT_DIR}/${name}.png`);
}

try {
  const target = await waitForCdp();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      errors.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push('console.error: ' + m.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  });

  await cdpSend('Runtime.enable');
  await cdpSend('Page.enable');

  console.log('1) 打开首页…');
  await cdpSend('Page.navigate', { url: BASE + '/' });
  await waitUntil(`document.querySelectorAll('.stat-card').length === 6`, 10000, '总览卡片渲染');
  await sleep(600);
  const overviewChecks = await evalJs(`(() => ({
    stats: document.querySelectorAll('.stat-card').length,
    queueRows: document.querySelectorAll('.queue-row').length,
    langBtns: document.querySelectorAll('.lang-btn').length,
    title: document.title
  }))()`);
  console.log('   总览:', JSON.stringify(overviewChecks));
  if (overviewChecks.queueRows < 10) throw new Error('决策队列行数异常: ' + overviewChecks.queueRows);
  await shot('01-overview');

  console.log('2) 切到时间轴视图…');
  await evalJs(`document.querySelector('.tab[data-view="timeline"]').click()`);
  await waitUntil(`document.querySelectorAll('.cue-block').length === 8`, 6000, '8 个台词块');
  await sleep(400);
  const tlChecks = await evalJs(`(() => ({
    blocks: document.querySelectorAll('.cue-block').length,
    music: document.querySelectorAll('.music-bar').length,
    beats: document.querySelectorAll('.beat-mark').length,
    chips: document.querySelectorAll('.lang-chip').length,
    rulerTicks: document.querySelectorAll('.tick-label').length,
    width: document.getElementById('timelineInner').style.width
  }))()`);
  console.log('   时间轴:', JSON.stringify(tlChecks));
  if (tlChecks.music !== 2 || tlChecks.chips !== 32) throw new Error('时间轴元素数量异常');
  await shot('02-timeline');

  console.log('3) 打开 C02/zh-CN 抽屉（应为“塞不进”头条）…');
  await evalJs(`document.querySelector('[data-cue-block="C02"]').click()`);
  await waitUntil(`!document.getElementById('drawer').hidden && document.getElementById('fitPanel')`, 6000, '抽屉打开');
  await sleep(300);
  const drawerChecks = await evalJs(`(() => ({
    title: document.getElementById('drawerTitle').textContent,
    fitText: document.getElementById('fitPanel').innerText.slice(0, 120),
    candidates: document.querySelectorAll('[data-dec-candidate]').length,
    metrics: document.querySelectorAll('#fitPanel .metric').length,
    plans: document.querySelectorAll('.plan-row').length
  }))()`);
  console.log('   抽屉:', JSON.stringify(drawerChecks));
  if (!drawerChecks.fitText.includes('塞不进')) throw new Error('C02 中文应判定塞不进');
  if (drawerChecks.candidates < 3) throw new Error('C02 应有 3 个压缩候选');
  await shot('03-drawer-c02');

  console.log('4) 实时测算：把草稿改成候选 c1 文本…');
  await evalJs(`(() => {
    const ta = document.getElementById('draftText');
    ta.value = '我知道，可我今晚得走。';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(900);
  const live = await evalJs(`document.getElementById('fitPanel').innerText.includes('可容纳')`);
  console.log('   实时测算变为可容纳:', live);
  if (!live) throw new Error('实时测算未更新为 ok');

  console.log('5) 点击候选 c1「采用此稿并决策」…');
  await evalJs(`document.querySelector('[data-dec-candidate="c1"]').click()`);
  await waitUntil(`document.querySelector('#drawerBody .alert-ok') && document.getElementById('draftText').value.includes('我知道，可我今晚得走')`, 8000, '决策完成刷新');
  await sleep(500);
  const decCheck = await evalJs(`(() => ({
    draft: document.getElementById('draftText').value,
    decisionBadge: document.querySelector('#drawerBody .alert-ok')?.innerText.slice(0, 80)
  }))()`);
  console.log('   决策后:', JSON.stringify(decCheck));
  await shot('04-after-decision');
  await evalJs(`document.getElementById('drawerClose').click()`);
  await sleep(200);

  console.log('6) 时间轴冲突校验：C06 中文后延 2000ms 应报冲突…');
  await evalJs(`document.querySelector('[data-open-cue="C06"][data-lang="zh-CN"]').click()`);
  await waitUntil(`!document.getElementById('drawer').hidden`, 6000);
  await evalJs(`document.getElementById('tlDe').value = '2000'; document.querySelector('[data-tl-check]').click()`);
  await waitUntil(`document.getElementById('tlConflicts').innerText.includes('处冲突')`, 6000, '冲突提示');
  const conflictText = await evalJs(`document.getElementById('tlConflicts').innerText.slice(0, 200)`);
  console.log('   冲突校验:', conflictText.replace(/\n/g, ' '));
  if (!conflictText.includes('C07') || !conflictText.includes('重拍')) throw new Error('冲突校验应同时报邻句与重拍');
  await shot('05-timeline-conflict');
  await evalJs(`document.getElementById('drawerClose').click()`);

  console.log('7) 补录页：载入示例校正补录并提交…');
  await evalJs(`document.querySelector('.tab[data-view="takes"]').click()`);
  await waitUntil(`document.querySelectorAll('.take-row').length >= 20`, 6000, '录音列表');
  await sleep(500);
  const waveOk = await evalJs(`(() => {
    const c = document.querySelector('#takesList canvas[data-wave]');
    return c && c.width > 0 && c.height > 0;
  })()`);
  console.log('   波形画布已绘制:', waveOk);
  if (!waveOk) throw new Error('波形未绘制');
  await shot('06-takes-list');

  await evalJs(`document.getElementById('btnDemoTake').click()`);
  await sleep(300);
  const demoFilled = await evalJs(`({ dur: document.getElementById('tfDuration').value, lufs: document.getElementById('tfLufs').value, pace: document.getElementById('tfPace').value, waveVisible: !document.getElementById('uploadWave').hidden })`);
  console.log('   示例数据:', JSON.stringify(demoFilled));
  if (demoFilled.lufs !== '-16.2' || !demoFilled.waveVisible) throw new Error('示例补录数据未填入');
  await evalJs(`document.getElementById('takeForm').requestSubmit()`);
  await waitUntil(`[...document.querySelectorAll('.take-row')].some(r => r.innerText.includes('棚内校正') && r.innerText.includes('衔接合格'))`, 9000, '新补录报告');
  await sleep(500);
  const newTake = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('.take-row')];
    const r = rows.find(x => x.innerText.includes('棚内校正'));
    return r ? r.innerText.replace(/\\s+/g, ' ').slice(0, 260) : null;
  })()`);
  console.log('   新补录行:', newTake);
  if (!newTake || !newTake.includes('衔接合格')) throw new Error('校正补录应判定衔接合格');
  await shot('07-take-submitted');

  console.log('8) 回到总览确认统计刷新…');
  await evalJs(`document.querySelector('.tab[data-view="overview"]').click()`);
  await sleep(400);
  const afterStats = await evalJs(`[...document.querySelectorAll('.stat-card')].find(c => c.textContent.includes('待导演决策'))?.querySelector('.stat-value')?.textContent`);
  console.log('   待决策卡片值（C02 已决策后应由 12 变为 11）:', afterStats);
  if (String(afterStats) !== '11') throw new Error('决策后待决策数应为 11，实际 ' + afterStats);
  await shot('08-overview-after');

  console.log('\n===== 浏览器冒烟结果 =====');
  if (errors.length) {
    console.log('页面错误/告警:');
    errors.forEach((e) => console.log('  ✗', e));
    // 控制台里 favicon 之类的网络噪声不计；这里直接以异常为准
    const real = errors.filter((e) => !e.includes('favicon'));
    if (real.length) process.exitCode = 1;
  } else {
    console.log('✓ 无 JS 异常 / console.error');
  }
  console.log('✓ 全部交互流程通过');
} catch (err) {
  console.error('✗ 冒烟失败:', err.message);
  console.error('--- 页面异常 ---');
  errors.forEach((e) => console.error(e));
  try { await shot('error'); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  ws?.close();
  chrome.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
}
