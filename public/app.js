/* 故人 · Echoes — 前端应用 */
const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const toasts = $('#toasts');

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  personas: [],
  invited: '',
};
let pageController;

/* ---------------- 基础工具 ---------------- */

function toast(text, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = text;
  toasts.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .4s ease, transform .4s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 400);
  }, 4200);
}

async function getJSON(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

const streamFailed = async (res) => {
  const data = await res.json().catch(() => ({}));
  throw new Error(data.error || `请求失败 (${res.status})`);
};

/** 逐帧读取 SSE 响应；收到 done 才算正常结束 */
async function readSSE(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) {
      const line = frame.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const event = JSON.parse(line.slice(5).trim());
      if (event.type === 'error') throw new Error(event.message);
      onEvent(event);
      if (event.type === 'done') finished = true;
    }
  }
  if (!finished) throw new Error('连接提前结束，请重试');
}

/** SSE 流式请求 */
async function postStream(url, body, onEvent, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) await streamFailed(res);
  return readSSE(res, onEvent);
}

/** 订阅一条服务端已在跑的长任务（GET），from=N 可先补齐错过的事件 */
async function getStream(url, onEvent, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) await streamFailed(res);
  return readSSE(res, onEvent);
}

/** 预置故人的画像兜底：档案包未写 portrait 时，用同名素材补上 */
const PORTRAIT_BY_ID = {
  sushi: '/assets/persona-sushi.jpg',
  libai: '/assets/persona-libai.jpg',
  wangyangming: '/assets/persona-wangyangming.jpg',
  zhuangzi: '/assets/persona-zhuangzi.jpg',
  dufu: '/assets/persona-dufu.jpg',
  zhangdai: '/assets/persona-zhangdai.jpg',
};
const portrait = (p, cls = '', initialClass = '') => {
  const initial = (p.name || '故').slice(0, 1);
  const src = p.portrait || PORTRAIT_BY_ID[p.id] || '';
  if (/^\/assets\/persona-[a-z0-9-]+\.(?:jpg|jpeg|png|webp)$/i.test(src)) {
    return `<div class="${cls}"><div class="${initialClass}">${esc(initial)}</div>
      <img src="${esc(src)}" alt="${esc(p.name)}" loading="lazy" onerror="this.remove()" /></div>`;
  }
  return `<div class="${cls} no-img"><div class="${initialClass}">${esc(initial)}</div></div>`;
};

/* ---------------- 路由 ---------------- */

/** 同步导航栏真实高度，供对话页计算整屏高度（避免写死 67px 导致溢出错位） */
function syncNavHeight() {
  const nav = $('#nav');
  if (nav) document.documentElement.style.setProperty('--nav-h', `${nav.getBoundingClientRect().height}px`);
}
syncNavHeight();
window.addEventListener('resize', syncNavHeight);

/** 视口内渐显：只作用于带 .reveal 的区块，减少长页面的生硬跳变 */
let revealObserver;
function initReveal() {
  const items = document.querySelectorAll('.reveal:not(.in)');
  if (!items.length) return;
  if (!('IntersectionObserver' in window) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    items.forEach((el) => el.classList.add('in'));
    return;
  }
  document.body.classList.add('reveal-on');
  if (!revealObserver) {
    revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('in');
        revealObserver.unobserve(entry.target);
      });
    }, { threshold: 0.1, rootMargin: '0px 0px -6% 0px' });
  }
  items.forEach((el) => revealObserver.observe(el));
}

const routes = [
  { re: /^#?\/?$/, view: renderHome },
  { re: /^#\/hall$/, view: renderHall },
  { re: /^#\/awaken$/, view: renderAwaken },
  { re: /^#\/chat\/(.+)$/, view: renderChat },
  { re: /^#\/round(?:\/.+)?$/, view: renderRound },
];

async function router() {
  pageController?.abort();
  pageController = new AbortController();
  const { signal } = pageController;
  const hash = location.hash || '#/';
  const hit = routes.find((r) => r.re.test(hash));
  if (!hit) {
    location.hash = '#/';
    return;
  }
  document.querySelectorAll('.nav-links a').forEach((a) => a.classList.remove('active'));
  const key = hash.startsWith('#/hall') ? 'hall' : hash.startsWith('#/round') ? 'round' : hash.startsWith('#/awaken') ? 'awaken' : '';
  if (key) $(`[data-nav="${key}"]`)?.classList.add('active');
  app.innerHTML = '<div class="page-loading" role="status" aria-label="正在加载"><i></i><i></i><i></i></div>';
  document.body.classList.remove('is-chat');
  window.scrollTo({ top: 0 });
  try {
    await hit.view(hash, signal);
  } catch (e) {
    if (signal.aborted) return;
    document.body.classList.remove('is-chat');
    app.innerHTML = `<div class="wrap"><div class="error-box" style="margin-top:80px">
      <span>页面加载失败：${esc(e.message)}</span>
      <button class="btn btn-sm" onclick="location.reload()">重新加载</button></div></div>`;
  }
  initReveal();
  syncNavHeight();
  renderDistillDock();
  ensureDistillPoll();
}

async function loadPersonas(signal) {
  const data = await getJSON('/api/personas', { signal });
  state.personas = data.personas || [];
  return state.personas;
}

/* ---------------- 首页 ---------------- */

async function renderHome(_hash, signal) {
  if (!state.personas.length) await loadPersonas(signal);
  signal.throwIfAborted();
  const featured = ['sushi', 'libai', 'wangyangming']
    .map((id) => state.personas.find((p) => p.id === id && p.source === 'preset'))
    .filter(Boolean);
  const distilled = state.personas.filter((p) => p.source === 'distilled');

  app.innerHTML = `
  <section class="wrap hero">
    <div>
      <div class="eyebrow">屏幕里的故人 · 四川大学黑客松</div>
      <h1>让逝去的人物，<br />以<em>思想</em>的形式<br />重新归来。</h1>
      <p class="lede">
        遇到学业失意或职业抉择时，试着问一问苏轼、李白或王阳明。用同一个问题，听听三种截然不同的回答。
      </p>
      <div class="hero-actions">
        <a class="btn btn-ink" href="#/hall">走进故人阁 <span>→</span></a>
        <a class="btn" href="#/awaken">唤醒一位故人</a>
      </div>
      <div class="hero-stats">
        <div><b>${state.personas.length}</b><span>位已苏醒的故人</span></div>
        <div><b>${state.personas.reduce((n, p) => n + (p.works?.length || 0), 0)}</b><span>部档案收录作品</span></div>
      </div>
    </div>
    <div class="hero-art">
      <div class="ink-frame">
        <img class="hero-photo" src="/assets/hero-ink.jpg" alt="水墨山水" fetchpriority="high" />
      </div>
      <div class="art-seal">故人<br />归来</div>
      <div class="art-caption">思想不死，只是换了说话的人</div>
    </div>
  </section>

  <section class="wrap section diff-section reveal">
    <div class="section-head">
      <div>
        <div class="eyebrow">同一问题 · 三种回答</div>
        <h2>分歧不在答案，在价值排序</h2>
      </div>
      <a class="btn btn-sm" href="#/round">让他们同席辩论 →</a>
    </div>
    <div class="diff-strip">
      <div class="diff-card" style="--accent:#A98B5D">
        <div class="diff-who">苏轼</div>
        <p class="diff-line">先安身，再安心。高薪若换来时间与底气，它便是理想的地基。</p>
        <p class="diff-note">他先问：这份钱能不能养活你想做的事？</p>
      </div>
      <div class="diff-card" style="--accent:#B23A2F">
        <div class="diff-who">李白</div>
        <p class="diff-line">先问值不值得低头。若高薪要拿尊严换，他会走。</p>
        <p class="diff-note">他先问：这份钱会不会让你忘了自己本可以不弯？</p>
      </div>
      <div class="diff-card" style="--accent:#3E4A46">
        <div class="diff-who">王阳明</div>
        <p class="diff-line">先问此心安不安。不安的选择，先停，不必急着找理由。</p>
        <p class="diff-note">他先问：去掉薪水和别人的眼光，你还愿意做吗？</p>
      </div>
    </div>
    <p class="diff-footnote">以上为基于人物思想档案的 AI 推演，用于展示价值排序差异，不作为史料引用。</p>
  </section>

  <section class="wrap section reveal">
    <div class="section-head">
      <div>
        <div class="eyebrow">故人阁</div>
        <h2>他们已在此等候</h2>
      </div>
      <p>每位故人都完成了独立的思维蒸馏：核心价值观有排序，心智模型有运作方式，表达有边界。</p>
    </div>
    <div class="persona-grid" id="homeGrid"></div>
  </section>

  <section class="wrap section reveal" style="padding-top:0">
    <div class="tenets">
      <div class="tenet">
        <h4>人物思想档案</h4>
        <p>人物依据独立的价值观、心智模型和决策启发式作出判断。</p>
      </div>
      <div class="tenet">
        <h4>查看思想依据</h4>
        <p>有相关档案依据时，可展开查看作品或经历。面对现代问题的观点会标为推演。</p>
      </div>
      <div class="tenet">
        <h4>他会记住你</h4>
        <p>对话中经你允许保存的经历与困惑，会成为下一次交流的上下文。人物因此从一次性问答，变成持续的陪伴。</p>
      </div>
    </div>
  </section>

  ${distilled.length ? `<section class="wrap section reveal" style="padding-top:0">
    <div class="section-head">
      <div><div class="eyebrow">你唤醒的</div><h2>为你而来的人</h2></div>
      <a class="btn btn-sm" href="#/hall">全部故人 →</a>
    </div>
    <div class="persona-grid">${distilled.slice(0, 3).map(cardHTML).join('')}</div>
  </section>` : ''}
  `;

  $('#homeGrid').innerHTML = featured.map(cardHTML).join('') + awakenCardHTML();
}

function cardHTML(p) {
  const isNew = p.source === 'distilled';
  return `
  <a class="persona-card" href="#/chat/${encodeURIComponent(p.id)}">
    ${portrait(p, 'pc-portrait', 'pc-initial')}
    <div class="pc-era">${esc(p.dynasty || '')} ${esc(p.years || '')}</div>
    ${isNew ? '<div class="pc-badge">新唤醒</div>' : ''}
    <div class="pc-body">
      <div class="pc-name"><h3>${esc(p.name)}</h3><span>${esc(p.courtesy || '')}</span></div>
      <div class="pc-title">${esc(p.title || '')}</div>
      <p class="pc-intro">${esc(p.intro || '')}</p>
      <div class="pc-tags">${(p.tags || []).slice(0, 3).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <div class="pc-foot"><span>与之对话</span><span class="arrow">→</span></div>
    </div>
  </a>`;
}

const awakenCardHTML = () => `
  <a class="awaken-card" href="#/awaken">
    <div class="plus">＋</div>
    <h4>唤醒一位故人</h4>
    <p>输入名字，为他重建一套思想体系</p>
  </a>`;

/* ---------------- 故人阁 ---------------- */

async function renderHall(_hash, signal) {
  if (!state.personas.length) await loadPersonas(signal);
  signal.throwIfAborted();
  app.innerHTML = `
  <section class="wrap">
    <div class="page-head" data-mark="阁">
      <div class="eyebrow">Hall of Echoes</div>
      <h1>故人阁</h1>
      <p>这里存放着你拥有的人物。每一位都带着自己的价值观与记忆，不会彼此混同。</p>
    </div>
    <div class="hall-tools">
      <label class="search">
        <span class="ico">⌕</span>
        <input id="q" type="search" placeholder="搜索姓名、朝代或思想关键词" autocomplete="off" />
      </label>
      <span class="hall-count" id="count"></span>
      <a class="btn btn-sm btn-ink" href="#/awaken">唤醒新故人</a>
    </div>
    <div class="persona-grid" id="hallGrid" style="padding-bottom:60px"></div>
  </section>`;

  const draw = (kw = '') => {
    const k = kw.trim().toLowerCase();
    const list = state.personas.filter((p) =>
      !k
        ? true
        : [p.name, p.courtesy, p.dynasty, p.title, p.intro, ...(p.tags || [])]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(k)
    );
    $('#count').textContent = `${list.length} 位故人`;
    $('#hallGrid').innerHTML =
      list.map(cardHTML).join('') + (k ? '' : awakenCardHTML()) ||
      '<div class="empty-hall">没有找到对应的故人。换个关键词，或者唤醒他。</div>';
    if (!list.length) {
      $('#hallGrid').innerHTML = '<div class="empty-hall">没有找到对应的故人。换个关键词，或者亲手唤醒他。</div>';
    }
  };
  draw();
  $('#q').addEventListener('input', (e) => draw(e.target.value));
}

/* ---------------- 唤醒页 ---------------- */

const SUGGEST = ['杜甫', '鲁迅', '庄子', '辛弃疾', '陶渊明', '李清照'];

function renderAwaken(_hash, signal) {
  app.innerHTML = `
  <section class="wrap awaken-view" id="awakenView">
    <div class="awaken-stage">
      <div class="awaken-invite">
        <div class="eyebrow">Awakening · 唤醒仪式</div>
        <h1>你想见谁？</h1>
        <p class="awaken-lede">输入一位已故人物的姓名。我们从他留下的文字与行迹里，重建一套会判断、会犹豫、也会拒绝的思想档案。</p>

        <form class="name-form" id="nameForm">
          <input id="nameInput" aria-label="人物姓名" placeholder="输入人物姓名，如 杜甫" maxlength="40" autocomplete="off" required />
          <button class="btn btn-cinnabar" type="submit" id="wakeBtn">唤醒 →</button>
        </form>

        <div class="mode-row">
          <span>蒸馏方式</span>
          <div class="mode-switch" id="modeSwitch">
            <button class="on" data-quick="1" aria-pressed="true">快速蒸馏</button>
            <button data-quick="0" aria-pressed="false">研究模式</button>
          </div>
          <span id="modeHint">用模型知识生成档案与参考候选</span>
        </div>

        <div class="suggest-names">
          <span>试试：</span>
          ${SUGGEST.map((n) => `<button data-name="${n}">${n}</button>`).join('')}
        </div>
      </div>

      <aside class="awaken-aside">
        <div class="awaken-watermark" aria-hidden="true">唤</div>
        <div class="awaken-aside-label">七步 · 从名字到思想</div>
        <ol class="stage-preview">
          ${STAGES.map((s, i) => `<li><span>${String(i + 1).padStart(2, '0')}</span>${s.label}</li>`).join('')}
        </ol>
        <p class="awaken-aside-note">七步之后，他会带着价值观、心智模型与认知边界，坐进故人阁。</p>
      </aside>
    </div>

    <div id="ritualRoot"></div>
  </section>`;

  let quick = true;
  $('#modeSwitch').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    quick = btn.dataset.quick === '1';
    document.querySelectorAll('#modeSwitch button').forEach((b) => {
      b.classList.toggle('on', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
    $('#modeHint').textContent = quick
      ? '用模型知识生成档案与参考候选'
      : '尝试查阅公开百科条目，再生成研究笔记与档案';
  });
  document.querySelectorAll('[data-name]').forEach((b) =>
    b.addEventListener('click', () => {
      $('#nameInput').value = b.dataset.name;
      $('#nameInput').focus();
    })
  );

  $('#nameForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (distill.status === 'running') return toast(`「${distill.name}」还在唤醒中，稍等片刻`, true);
    const name = $('#nameInput').value.trim();
    if (!name) return toast('先写一个名字', true);
    await startDistill(name, quick, signal);
  });
  $('#nameInput').focus();
  resumeDistill(signal);
}

const STAGES = [
  { key: 'identify', label: '辨识身份', hint: '确认此人为谁，必要时排除同名' },
  { key: 'research', label: '查阅公开资料', hint: '研究模式会尝试查阅百科生平' },
  { key: 'distill', label: '蒸馏认知体系', hint: '提炼价值观、心智模型与决策方式' },
  { key: 'style', label: '蒸馏语言风格', hint: '时代母语、用词、句式、修辞与禁忌' },
  { key: 'dialogues', label: '编写模拟对白', hint: '生成 10–20 组 few-shot 语料' },
  { key: 'verify', label: '人格保真校验', hint: '检查语言、时代与 AI 痕迹' },
  { key: 'save', label: '唤醒人物', hint: '写入故人阁，此后可随时对话' },
];

/* ---- 唤醒任务：跑在服务端，页面只是「看客」 ----
   蒸馏要跑一两分钟。以前它挂在一条 SSE 连接上，一切换页面连接就断、任务跟着死。
   现在任务编号记在本地：换页、刷新、关标签页都不影响进度，
   回到本页时用快照 + from=N 补齐错过的事件，界面原样复原。 */

const DISTILL_KEY = 'echoes.distill.job';
const distill = { jobId: '', name: '', quick: true, status: 'idle', seen: false, stageLabel: '', notified: false };
let distillCtl = null;   // 本页挂着的实时流
let distillPoll = null;  // 不在唤醒页时用轮询跟进
let ritualTimer = null;

function readDistillJob() {
  try {
    const data = JSON.parse(localStorage.getItem(DISTILL_KEY) || 'null');
    return data?.jobId ? data : null;
  } catch {
    return null;
  }
}

function writeDistillJob(patch) {
  Object.assign(distill, patch);
  try {
    if (distill.jobId) {
      localStorage.setItem(
        DISTILL_KEY,
        JSON.stringify({
          jobId: distill.jobId,
          name: distill.name,
          quick: distill.quick,
          status: distill.status,
          seen: distill.seen,
        })
      );
    } else {
      localStorage.removeItem(DISTILL_KEY);
    }
  } catch {
    /* 无痕模式下写不了本地存储，不影响流程 */
  }
  renderDistillDock();
}

const forgetDistillJob = () =>
  writeDistillJob({ jobId: '', name: '', status: 'idle', seen: false, stageLabel: '' });

/* ---- 别处的浮标：离开唤醒页也能看见进度 ---- */

function distillDockEl() {
  let el = $('#distillDock');
  if (!el) {
    el = document.createElement('a');
    el.id = 'distillDock';
    el.href = '#/awaken';
    el.className = 'distill-dock';
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

function renderDistillDock() {
  const el = distillDockEl();
  const onAwaken = (location.hash || '').startsWith('#/awaken');
  const visible = Boolean(distill.jobId) && !onAwaken && (distill.status === 'running' || !distill.seen);
  el.hidden = !visible;
  if (!visible) return;
  const running = distill.status === 'running';
  el.classList.toggle('is-running', running);
  el.classList.toggle('is-error', distill.status === 'error');
  const stage = running && distill.stageLabel ? ` · ${distill.stageLabel}` : '';
  const text = running
    ? `正在唤醒 <b>${esc(distill.name)}</b>${stage}`
    : distill.status === 'error'
      ? `唤醒中断：<b>${esc(distill.name)}</b>`
      : `<b>${esc(distill.name)}</b> 已入驻故人阁`;
  el.innerHTML = `<span class="dd-dot"></span><span class="dd-text">${text}</span><span class="dd-go">回去看</span>`;
}

/** 不在唤醒页时，每 4 秒问一次服务端，浮标与提示跟着走 */
function ensureDistillPoll() {
  if (distillPoll || !distill.jobId) return;
  distillPoll = setInterval(async () => {
    if (!distill.jobId || distill.status !== 'running') {
      clearInterval(distillPoll);
      distillPoll = null;
      return;
    }
    if (document.hidden) return;
    if ((location.hash || '').startsWith('#/awaken')) return; // 唤醒页自己会处理，避免重复提示
    if (distillCtl && !distillCtl.signal.aborted) return; // 唤醒页里已经连着实时流
    try {
      const { job } = await getJSON(`/api/distill/${encodeURIComponent(distill.jobId)}`);
      if (job.status === 'running') {
        distill.stageLabel = STAGES.find((s) => s.key === job.stage)?.label || '';
        renderDistillDock();
        return;
      }
      writeDistillJob({ status: job.status, name: job.persona?.name || distill.name });
      if (job.status === 'done') {
        state.personas = [];
        if (!distill.notified) toast(`${job.persona?.name || distill.name} 已入驻故人阁`);
        distill.notified = true;
      } else if (!distill.notified) {
        distill.notified = true;
        toast(job.error || '唤醒中断了', true);
      }
    } catch (error) {
      if (/已结束/.test(error.message)) forgetDistillJob(); // 任务已过期或服务重启过
    }
  }, 4000);
}

/* ---- 仪式界面 ---- */

function stopRitualTimer() {
  clearInterval(ritualTimer);
  ritualTimer = null;
}

/** 唤名页整块收起，只剩仪式；失败时再放回来，免得用户改不了名字 */
function lockAwakenForm(busy) {
  const wakeBtn = $('#wakeBtn');
  const nameInput = $('#nameInput');
  document.querySelector('#awakenView')?.classList.toggle('is-running', busy);
  if (wakeBtn) {
    wakeBtn.disabled = busy;
    wakeBtn.textContent = busy ? '唤醒中…' : '唤醒 →';
  }
  if (nameInput) nameInput.disabled = busy;
  document.querySelectorAll('#modeSwitch button').forEach((b) => (b.disabled = busy));
}

function mountRitual(name, offsetMs = 0) {
  const root = $('#ritualRoot');
  if (!root) return null;
  root.innerHTML = `
  <div class="ritual ritual-live">
    <div class="ritual-portal">
      <div class="portal-halo" aria-hidden="true"></div>
      <div class="portal-seal" aria-hidden="true">${esc(name.slice(0, 1))}</div>
      <div class="portal-name">${esc(name)}</div>
      <div class="portal-status" id="portalStatus">正在唤醒</div>
      <div class="ritual-timer" id="ritualTimer">0.0 秒</div>
    </div>
    <div class="ritual-body">
      <div class="ritual-head"><span>七步唤醒</span><span>${esc(name)}</span></div>
      <div class="stage-list">${STAGES.map(
        (s) => `<div class="stage" data-stage="${s.key}">
          <div class="dot"></div>
          <div>
            <div class="s-label">${s.label}</div>
            <div class="s-detail">${s.hint}</div>
          </div>
          <div class="s-status">等待</div>
        </div>`
      ).join('')}</div>
      <div class="note-stream" hidden></div>
    </div>
    <div id="resultRoot"></div>
  </div>`;
  lockAwakenForm(true);
  window.scrollTo({ top: 0, behavior: 'auto' });

  stopRitualTimer();
  const startedAt = performance.now() - offsetMs;
  ritualTimer = setInterval(() => {
    const el = $('#ritualTimer');
    if (el) el.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)} 秒`;
  }, 100);
  return root;
}

/** 一个事件落到界面上；回放与实时共用这套逻辑，重连后能原样复原 */
function applyDistillEvent(ev) {
  const root = $('#ritualRoot');
  if (!root) return;
  if (ev.type === 'stage') {
    const el = root.querySelector(`[data-stage="${ev.key}"]`);
    if (!el) return;
    if (ev.status === 'start') {
      el.classList.add('active');
      el.querySelector('.s-status').textContent = '进行中';
      distill.stageLabel = ev.label || '';
      const portal = root.querySelector('#portalStatus');
      if (portal) portal.textContent = `正在${ev.label || '唤醒'}…`;
    } else {
      el.classList.remove('active');
      el.classList.add('done');
      el.querySelector('.s-status').textContent = ev.status === 'skipped' ? '已跳过' : '完成';
      if (ev.detail) el.querySelector('.s-detail').textContent = ev.detail;
      if (ev.note) el.querySelector('.s-detail').textContent += `　（${ev.note}）`;
      if (ev.warnings?.length) {
        el.querySelector('.s-detail').textContent += `　⚠ ${ev.warnings.join('；')}`;
      }
      if (ev.key === 'save') {
        const portal = root.querySelector('#portalStatus');
        if (portal) portal.textContent = '已苏醒';
      }
    }
  } else if (ev.type === 'note') {
    const noteEl = root.querySelector('.note-stream');
    if (!noteEl) return;
    noteEl.hidden = false;
    noteEl.textContent += ev.text;
    noteEl.scrollTop = noteEl.scrollHeight;
  }
}

async function startDistill(name, quick, pageSignal) {
  const wakeBtn = $('#wakeBtn');
  if (!wakeBtn || wakeBtn.disabled) return;
  lockAwakenForm(true);
  let job;
  try {
    ({ job } = await getJSON('/api/distill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, quick }),
      signal: pageSignal,
    }));
  } catch (error) {
    lockAwakenForm(false);
    if (!pageSignal?.aborted) toast(error.message, true);
    return;
  }
  distill.notified = false;
  writeDistillJob({ jobId: job.id, name, quick, status: job.status, seen: false, stageLabel: '' });
  mountRitual(name);
  attachDistill(job, 0, pageSignal);
}

/** from=N：先补齐第 N 条之后错过的事件，再接上后续 */
function attachDistill(job, from, pageSignal) {
  distillCtl?.abort();
  const ctl = new AbortController();
  distillCtl = ctl;
  pageSignal?.addEventListener('abort', () => ctl.abort(), { once: true });

  getStream(
    `/api/distill/${encodeURIComponent(job.id)}/stream?from=${from}`,
    (ev) => {
      if (ctl.signal.aborted) return;
      if (ev.type === 'done') {
        showResult(ev.persona, ev.elapsed, ev.existing);
        return;
      }
      applyDistillEvent(ev);
      if (ev.type === 'stage') renderDistillDock();
    },
    ctl.signal
  ).catch((error) => {
    if (ctl.signal.aborted || pageSignal?.aborted) return;
    writeDistillJob({ status: 'error' });
    showError(error.message || '唤醒中断了，请重试。', job.name, job.quick);
  });
}

/** 回到本页时接续未完成的唤醒：快照补进度，再接实时流 */
async function resumeDistill(pageSignal) {
  const saved = readDistillJob();
  if (!saved) return;
  Object.assign(distill, saved);
  if (saved.seen) {
    forgetDistillJob(); // 结果已经看过，本地记录可以清掉
    return;
  }
  let job;
  try {
    ({ job } = await getJSON(`/api/distill/${encodeURIComponent(saved.jobId)}`, { signal: pageSignal }));
  } catch (error) {
    if (pageSignal?.aborted) return;
    forgetDistillJob();
    return;
  }
  if (pageSignal?.aborted) return;

  const title = job.persona?.name || job.name || distill.name || saved.name;
  writeDistillJob({ status: job.status, name: title });

  if (job.status === 'running') {
    mountRitual(title, Math.max(0, Date.now() - (job.startedAt || Date.now())));
    job.events.forEach(applyDistillEvent);
    attachDistill(job, job.events.length, pageSignal);
    return;
  }
  if (distill.seen) return;
  mountRitual(title, job.elapsed ? job.elapsed * 1000 : 0);
  job.events.forEach(applyDistillEvent);
  if (job.status === 'done' && job.persona) showResult(job.persona, job.elapsed, job.existing);
  else showError(job.error || '唤醒中断了，请重试。', title, job.quick);
}

function showError(msg, name, quick) {
  stopRitualTimer();
  lockAwakenForm(false); // 失败要把唤名页放回来，否则改不了名字也换不了人
  const root = $('#ritualRoot');
  if (!root) return;
  const portal = root.querySelector('#portalStatus');
  if (portal) portal.textContent = '中断';
  const active = root.querySelector('.stage.active');
  active?.classList.remove('active');
  if (active) active.querySelector('.s-status').textContent = '中断';
  const host = root.querySelector('#resultRoot');
  if (!host || host.querySelector('.error-box')) return;
  host.innerHTML = `<div class="error-box"><span>${esc(msg)}</span>
      <button class="btn btn-sm" id="retryBtn">重试一次</button></div>`;
  host.querySelector('#retryBtn').addEventListener('click', () => {
    host.innerHTML = '';
    forgetDistillJob();
    startDistill(name, quick, pageController.signal);
  });
  toast(msg, true);
}

function showResult(persona, elapsed, existing) {
  const root = $('#ritualRoot');
  if (!root || !persona) return;
  const p = persona;
  stopRitualTimer();
  /* 结果出来就收掉左栏：传送门是 sticky，留着会浮在结果卡上把画像遮住 */
  root.querySelector('.ritual')?.classList.add('is-done');
  const portal = root.querySelector('#portalStatus');
  if (portal) portal.textContent = existing ? '已在故人阁' : '已苏醒';
  const host = root.querySelector('#resultRoot');
  if (!host) return;
  host.innerHTML = `
      <div class="result-card result-reveal">
        <div class="result-visual">
          ${portrait(p, 'result-portrait', 'pc-initial')}
          <div class="result-vertical">${esc(p.name)}</div>
        </div>
        <div class="result-info">
          <div class="eyebrow">${existing ? '已在此等候' : '已苏醒'}</div>
          <h3>${esc(p.name)}</h3>
          <div class="meta">${[p.dynasty, p.years, p.courtesy].filter(Boolean).map(esc).join(' · ')}</div>
          ${p.title ? `<div class="r-title">${esc(p.title)}</div>` : ''}
          ${p.intro
            ? `<p class="r-intro">${esc(p.intro)}</p>`
            : p.quote
              ? `<blockquote class="r-quote">${esc(p.quote)}</blockquote>`
              : ''}
          ${(p.tags || []).length
            ? `<div class="pc-tags" style="margin-top:14px">${p.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>`
            : ''}
          <div class="result-actions">
            <a class="btn btn-ink" href="#/chat/${esc(p.id)}">与他对话 →</a>
            <button class="btn" id="againAwaken" type="button">再唤醒一位</button>
            <a class="btn" href="#/hall">返回故人阁</a>
            ${existing ? '' : `<span class="hall-count">已保存 · 耗时 ${elapsed} 秒</span>`}
          </div>
          <details class="skill-peek">
            <summary>查看蒸馏出的 SKILL.md（人物思想档案）</summary>
            <pre>${esc(p.skill || '')}</pre>
          </details>
          <details class="skill-peek archive-peek" data-id="${esc(p.id)}">
            <summary>查看语言风格档案（style.md${p.dialogueCount ? ` · ${p.dialogueCount} 组模拟对白` : ''}）</summary>
            <pre>加载中…</pre>
          </details>
        </div>
      </div>`;
  const peek = host.querySelector('.archive-peek');
  peek?.addEventListener('toggle', async () => {
    if (!peek.open || peek.dataset.loaded) return;
    peek.dataset.loaded = '1';
    const pre = peek.querySelector('pre');
    try {
      const data = await getJSON(`/api/personas/${encodeURIComponent(peek.dataset.id)}/archive`);
      const a = data.archive || {};
      pre.textContent = [
        a.style || '',
        '',
        '—— 可考原话 ——',
        a.voiceBook || '',
        '',
        '—— 案例库 ——',
        a.casebook || '',
      ].join('\n');
    } catch {
      pre.textContent = '档案读取失败';
    }
  });
  // 结果已呈现：记住「看过」，回到本页不再重复弹一次
  writeDistillJob({ status: 'done', seen: true, name: p.name });
  state.personas = [];
  if (!distill.notified) toast(existing ? `${p.name}已在故人阁` : `${p.name}已入驻故人阁`);
  distill.notified = true;
  host.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#againAwaken')?.addEventListener('click', () => {
    forgetDistillJob();
    lockAwakenForm(false);
    root.innerHTML = '';
    const input = $('#nameInput');
    if (input) {
      input.value = '';
      input.disabled = false;
      input.focus();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

/* ---------------- 对话页 ---------------- */

async function renderChat(hash, signal) {
  const id = encodeURIComponent(decodeURIComponent(hash.replace('#/chat/', '').split('?')[0]));
  const data = await getJSON(`/api/personas/${id}`, { signal });
  signal.throwIfAborted();
  const p = data.persona;
  let busy = false;

  app.innerHTML = `
  <div class="chat-view">
    <aside class="chat-side" id="chatSide">
      ${portrait(p, 'side-portrait', 'pc-initial')}
      <div>
        <div class="side-name">${esc(p.name)}</div>
        <div class="side-meta">${esc(p.dynasty || '')} ${esc(p.years || '')} · ${esc(p.courtesy || '')}</div>
      </div>
      <div class="side-title">${esc(p.title || '')}</div>
      ${p.source === 'preset' && p.quote ? `<div class="side-quote">${esc(p.quote)}</div>` : ''}
      <div class="pc-tags">${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <div class="side-block">
        <h5><span>他记得的你</span><span id="memoryCount">${(p.memory || []).length}</span></h5>
        <div class="mem-list" id="memList"></div>
      </div>
      <div class="side-block">
        <h5><span>对话管理</span></h5>
        <button class="btn btn-sm btn-ghost" id="clearChats" style="padding-left:0">清空对话记录</button>
      </div>
    </aside>

    <section class="chat-main">
      <div class="chat-top">
        <div class="who"><span class="dot-live"></span>${esc(p.name)} <small>AI 模拟</small></div>
        <div class="chat-tools">
          <button class="btn btn-sm btn-ghost mobile-chat-side" id="showChatSide" aria-expanded="false" aria-controls="chatSide">记忆</button>
          <a class="btn btn-sm btn-ghost" id="inviteRound" href="#/round">邀入千年圆桌</a>
          <a class="btn btn-sm btn-ghost" href="#/hall">故人阁</a>
        </div>
      </div>
      <div class="thread" id="thread"><div class="thread-inner" id="threadInner" aria-live="polite"></div></div>
      <div class="composer">
        <div class="composer-inner">
          <div class="starters" id="starters"></div>
          <textarea id="input" rows="1" maxlength="2000" aria-label="对话消息" placeholder="写下你想问的问题…"></textarea>
          <div class="composer-row">
            <div class="composer-hint">
              <label class="toggle-mem" title="开启后，可从你发送的消息提取长期记忆">
                <input type="checkbox" id="memToggle" checked /><span class="sw"></span>允许保存长期记忆
              </label>
              <span>Enter 发送 · Shift+Enter 换行</span>
            </div>
            <button class="send-btn" id="sendBtn" aria-label="发送" title="发送">↑</button>
          </div>
        </div>
      </div>
    </section>
  </div>`;

  // 对话页锁滚动、隐藏页脚，作为整屏应用视图呈现
  document.body.classList.add('is-chat');
  syncNavHeight();

  let memories = p.memory || [];
  const memoryBox = $('#memList');
  const memoryCount = $('#memoryCount');
  drawMemory();
  $('#showChatSide').addEventListener('click', (event) => {
    const opened = $('.chat-view').classList.toggle('show-chat-side');
    event.currentTarget.setAttribute('aria-expanded', String(opened));
  });
  $('#inviteRound').addEventListener('click', () => { state.invited = p.id; });

  const inner = $('#threadInner');
  const chats = (p.chats || []).filter((m) => m.role === 'user' || m.role === 'assistant');
  if (chats.length) {
    chats.forEach((m) => appendMessage(m.role, m.content, m.sources || []));
  } else {
    inner.innerHTML = `<div class="chat-empty">
      <div class="big">${esc(p.name)}</div>
      <p>${esc(p.intro || '')}</p>
    </div>`;
  }
  scrollThread();

  const starters = $('#starters');
  (p.starters || []).forEach((s) => {
    const b = document.createElement('button');
    b.className = 'starter';
    b.textContent = s;
    b.addEventListener('click', () => {
      $('#input').value = s;
      send();
    });
    starters.appendChild(b);
  });

  const input = $('#input');
  const sendBtn = $('#sendBtn');
  const memoryToggle = $('#memToggle');
  const clearBtn = $('#clearChats');
  // 点击输入框周围的留白也能聚焦，避免点到边框/内边距时「没反应」
  $('.composer-inner').addEventListener('mousedown', (e) => {
    if (e.target.closest('button, label, input, textarea, a')) return;
    e.preventDefault();
    input.focus();
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      send();
    }
  });
  sendBtn.addEventListener('click', () => send());
  clearBtn.addEventListener('click', async () => {
    if (!confirm('清空与这位故人的全部对话记录？（记忆不会被删除）')) return;
    try {
      await getJSON(`/api/personas/${id}/chats`, { method: 'DELETE', signal });
      inner.innerHTML = `<div class="chat-empty"><div class="big">${esc(p.name)}</div><p>对话已清空。</p></div>`;
    } catch (error) {
      if (!signal.aborted) toast(error.message, true);
    }
  });

  function scrollThread() {
    const t = $('#thread');
    if (t) requestAnimationFrame(() => (t.scrollTop = t.scrollHeight));
  }

  function appendMessage(role, text, sources = []) {
    const empty = inner.querySelector('.chat-empty');
    if (empty) empty.remove();

    const wrap = document.createElement('div');
    wrap.className = `msg msg-${role === 'user' ? 'user' : 'ai'}`;
    if (role === 'user') {
      wrap.innerHTML = `<div class="who-line">你</div><div class="bubble">${esc(text)}</div>`;
    } else {
      wrap.innerHTML = `<div class="who-line">${esc(p.name)}</div>
        <div class="bubble"></div>
        <div class="trace-bar"></div>`;
      wrap.querySelector('.bubble').textContent = text;
      if (sources.length) renderSources(wrap, sources);
    }
    inner.appendChild(wrap);
    scrollThread();
    return wrap;
  }

  function renderSources(wrap, sources) {
    const bar = wrap.querySelector('.trace-bar');
    bar.innerHTML = `<span class="trace-label">思想溯源 · ${sources.length} 条</span>`;
    sources.forEach((s) => {
      const isInfer = (s.basis || '') === '推演';
      const chip = document.createElement('button');
      chip.className = 'trace-chip';
      const label = !isInfer && p.source === 'distilled' && s.quote ? '引文待核' : s.basis || '参考';
      chip.innerHTML = `<span class="b ${isInfer ? 'infer' : ''}">${esc(label)}</span>${esc(s.title || '依据')}`;
      chip.addEventListener('click', () => {
        let panel = wrap.querySelector('.trace-panel');
        if (panel) {
          panel.remove();
          return;
        }
        panel = document.createElement('div');
        panel.className = 'trace-panel';
        panel.innerHTML =
          sources
            .map(
              (s) => `<div class="trace-item">
            <div class="t-head"><span class="t-title">${esc(s.title || '')}</span>
              <span class="t-src">${s.source ? esc(s.source) : ''}</span></div>
            ${s.url?.startsWith('https://zh.wikipedia.org/') ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">查看资料 ↗</a>` : ''}
            ${s.quote ? `<div class="t-quote">「${esc(s.quote)}」</div>` : ''}
            <div class="t-note">${esc(s.note || '')}</div></div>`
            )
            .join('') +
          `<div class="trace-note-warn">回答为 AI 模拟。${p.source === 'distilled' ? '模型提供的引文候选需对照原作复核。' : '「推演」指以人物思想解释现代议题。'}</div>`;
        bar.after(panel);
        scrollThread();
      });
      bar.appendChild(chip);
    });
  }

  async function send() {
    if (busy) return;
    const text = input.value.trim();
    if (!text) return;
    busy = true;
    input.value = '';
    input.style.height = 'auto';
    sendBtn.disabled = true;
    clearBtn.disabled = true;

    const userWrap = appendMessage('user', text);
    const aiWrap = appendMessage('assistant', '');
    const bubble = aiWrap.querySelector('.bubble');
    bubble.classList.add('typing');

    let acc = '';
    try {
      await postStream(
        '/api/chat',
        { personaId: p.id, message: text, memoryEnabled: memoryToggle.checked },
        (ev) => {
          if (ev.type === 'delta') {
            acc = ev.replace ? ev.text : acc + ev.text;
            bubble.textContent = acc;
            scrollThread();
          } else if (ev.type === 'fidelity') {
            const line = document.createElement('div');
            line.className = 'fid-line';
            const label = ev.repaired ? '经人格保真审查改写' : '人格保真校验通过';
            const detail = ev.repaired && ev.hits?.length ? `（${ev.hits.slice(0, 2).join('、')}）` : '';
            line.innerHTML = `<span class="fid-dot"></span>${esc(label + detail)}`;
            aiWrap.insertBefore(line, aiWrap.querySelector('.trace-bar'));
          } else if (ev.type === 'sources') {
            bubble.classList.remove('typing');
            if (ev.items?.length) renderSources(aiWrap, ev.items);
          } else if (ev.type === 'memory') {
            memories = [...memories, ...ev.items];
            drawMemory();
            toast('已保存长期记忆');
          } else if (ev.type === 'done') {
            bubble.textContent = ev.answer;
          }
        }, signal
      );
    } catch (e) {
      if (signal.aborted) return;
      bubble.textContent = acc || '（连接中断）';
      const box = document.createElement('div');
      box.className = 'error-box';
      box.innerHTML = `<span>${esc(e.message)}</span><button class="btn btn-sm">重试</button>`;
      box.querySelector('button').addEventListener('click', () => {
        if (busy) return;
        userWrap.remove();
        aiWrap.remove();
        input.value = text;
        send();
      });
      aiWrap.appendChild(box);
    } finally {
      bubble.classList.remove('typing');
      busy = false;
      sendBtn.disabled = false;
      clearBtn.disabled = false;
      if (!signal.aborted) {
        scrollThread();
        // 回复结束后回焦输入框，方便连续追问（触屏设备不主动唤起键盘）
        if (window.matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
      }
    }
  }
  function drawMemory() {
    memoryCount.textContent = memories.length;
    memoryBox.innerHTML = memories.map((m) => `<div class="mem-item">
      <span class="k">${esc(m.kind || '记忆')}</span><span>${esc(m.text)}</span>
      <span class="memory-actions"><button class="x" data-edit="${esc(m.id)}">编辑</button>
      <button class="x" data-memory="${esc(m.id)}" aria-label="删除记忆">×</button></span></div>`).join('') ||
      (document.getElementById('memToggle')?.checked
        ? '<div class="mem-empty">还没有记忆。聊到与你有关的处境时，他会自己记下来。</div>'
        : '<div class="mem-empty">长期记忆已关闭。开启「允许他记住我」后，聊过的事会留在这里。</div>');
    memoryBox.querySelectorAll('[data-edit]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (busy) return toast('请等待当前回复完成', true);
        const current = memories.find((item) => item.id === button.dataset.edit);
        if (!current) return;
        const text = prompt('编辑这条记忆（1–120 字）', current.text)?.trim();
        if (text === undefined || text === current.text) return;
        if (!text || text.length > 120) return toast('请输入 1–120 字的记忆', true);
        try {
          const data = await getJSON(`/api/personas/${id}/memory/${encodeURIComponent(current.id)}`, {
            method: 'PATCH', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
          });
          memories = data.memory;
          drawMemory();
        } catch (error) {
          if (!signal.aborted) toast(error.message, true);
        }
      });
    });
    memoryBox.querySelectorAll('[data-memory]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (busy) return toast('请等待当前回复完成', true);
        button.disabled = true;
        try {
          const data = await getJSON(`/api/personas/${id}/memory/${encodeURIComponent(button.dataset.memory)}`, { method: 'DELETE', signal });
          memories = data.memory;
          drawMemory();
        } catch (error) {
          if (!signal.aborted) toast(error.message, true);
          button.disabled = false;
        }
      });
    });
  }
}

/* ---------------- 千年圆桌 ---------------- */

const TOPICS = [
  '年轻人应该追求高薪，还是追求理想？',
  '人应该如何面对一次又一次的失败？',
  '当所有人都劝你务实，你还要不要坚持？',
  'AI 时代，人最该保住的是什么？',
];

function timeAgo(iso) {
  const then = new Date(iso || 0).getTime();
  if (!then) return '';
  const diff = Math.max(0, Date.now() - then) / 1000;
  if (diff < 90) return '刚刚';
  if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.round(diff / 3600)} 小时前`;
  return `${Math.round(diff / 86400)} 天前`;
}

async function renderRound(hash, signal) {
  const rid = (hash.match(/^#\/round\/(.+)$/) || [])[1];
  if (rid) return renderTable(decodeURIComponent(rid), signal);
  if (!state.personas.length) await loadPersonas(signal);
  signal.throwIfAborted();
  await renderSetup(signal);
}

/* ---------- 开席前：挑人、写议题 ---------- */

async function renderSetup(signal) {
  const picked = new Set(state.invited ? [state.invited] : []);
  state.invited = '';
  let recent = [];
  try {
    recent = (await getJSON('/api/roundtables', { signal })).sessions || [];
  } catch {
    if (signal.aborted) return;
  }
  signal.throwIfAborted();

  app.innerHTML = `
  <section class="wrap round-view">
    <div class="page-head" data-mark="席">
      <div class="eyebrow">Roundtable across a thousand years</div>
      <h1>千年圆桌</h1>
      <p>请两三位故人入席，写下你的问题，然后坐下来一起聊。他们会自己决定谁接话，你也可以随时插一句。</p>
    </div>

    <div class="round-setup">
      <div>
        <h5 class="setup-label">选择入席者（2–3 位）</h5>
        <div class="pick-list" id="pickList">
          ${state.personas
            .map(
              (p) => `<button type="button" class="pick${picked.has(p.id) ? ' on' : ''}" data-id="${esc(p.id)}" aria-pressed="${picked.has(p.id)}">
              ${portrait(p, 'pk-portrait', 'pk-portrait')}
              <div><div class="pk-name">${esc(p.name)}</div>
              <div class="pk-sub">${esc(p.dynasty || '')} · ${esc(p.title || '')}</div></div>
              <div class="pk-check">✓</div></button>`
            )
            .join('')}
        </div>
      </div>
      <div>
        <div class="topic-box">
          <h5>议题</h5>
          <textarea id="topicInput" rows="2" maxlength="400" aria-label="圆桌议题" placeholder="写下你想让他们争论的问题…"></textarea>
          <div class="topic-presets">
            ${TOPICS.map((t) => `<button data-topic="${esc(t)}">· ${esc(t)}</button>`).join('')}
          </div>
        </div>
        <div class="depth-row">
          <span class="depth-label">接话上限</span>
          <div class="depth-seg" id="depthSeg" role="radiogroup" aria-label="每条消息最多几句回复">
            ${[2, 3, 4]
              .map(
                (n) =>
                  `<button type="button" class="depth-btn${n === 3 ? ' on' : ''}" data-depth="${n}" role="radio" aria-checked="${
                    n === 3
                  }">${n} 句</button>`
              )
              .join('')}
          </div>
          <span class="depth-note">故人会互相接话；内容够聊时会接近上限，寒暄可能只回一句。</span>
        </div>
        <button class="btn btn-ink" id="startRound" style="width:100%;margin-top:16px">开席 →</button>

        ${recent.length ? `<div class="recent-rounds">
          <div class="eyebrow" style="margin-bottom:12px">还没散席</div>
          ${recent
            .slice(0, 4)
            .map(
              (s) => `<a class="recent-item" href="#/round/${esc(s.id)}">
                <div class="ri-main">
                  <div class="ri-topic">${esc(s.topic)}</div>
                  <div class="ri-meta">${esc((s.personaNames || []).join(' · '))} · ${s.turns} 句 · ${esc(timeAgo(s.updatedAt))}</div>
                  ${s.preview ? `<div class="ri-preview">${esc(s.preview)}</div>` : ''}
                </div>
                <span class="arrow">→</span>
              </a>`
            )
            .join('')}
        </div>` : ''}
      </div>
    </div>
  </section>`;

  $('#pickList').addEventListener('click', (e) => {
    const el = e.target.closest('.pick');
    if (!el) return;
    const id = el.dataset.id;
    if (picked.has(id)) {
      picked.delete(id);
    } else {
      if (picked.size >= 3) return toast('圆桌最多三位', true);
      picked.add(id);
    }
    el.classList.toggle('on', picked.has(id));
    el.setAttribute('aria-pressed', String(picked.has(id)));
  });

  document.querySelectorAll('[data-topic]').forEach((b) =>
    b.addEventListener('click', () => {
      $('#topicInput').value = b.dataset.topic;
      $('#topicInput').focus();
    })
  );

  let depth = 3;
  $('#depthSeg').addEventListener('click', (e) => {
    const el = e.target.closest('.depth-btn');
    if (!el) return;
    depth = Number(el.dataset.depth);
    document.querySelectorAll('.depth-btn').forEach((b) => {
      const on = b === el;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  });

  const btn = $('#startRound');
  btn.addEventListener('click', async () => {
    const topic = $('#topicInput').value.trim();
    if (picked.size < 2) return toast('至少请两位故人入席', true);
    if (!topic) return toast('先写一个议题', true);
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '正在入席…';
    try {
      const data = await getJSON('/api/roundtables', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personaIds: [...picked], topic, depth }),
        signal,
      });
      location.hash = `#/round/${data.session.id}`;
    } catch (error) {
      if (signal.aborted) return;
      btn.disabled = false;
      btn.textContent = '开席 →';
      toast(error.message, true);
    }
  });
}

/* ---------- 席上：一场可以随时插话的群聊 ---------- */

async function renderTable(rid, signal) {
  let session;
  try {
    session = (await getJSON(`/api/roundtables/${encodeURIComponent(rid)}`, { signal })).session;
  } catch (error) {
    if (signal.aborted) return;
    app.innerHTML = `<section class="wrap" style="padding:130px 0;text-align:center">
      <div class="eyebrow">千年圆桌</div>
      <h1 style="font-family:var(--serif);font-size:34px;margin:16px 0 12px">这一席已经散了</h1>
      <p style="color:var(--muted);font-size:13.5px;line-height:1.9">${esc(error.message)}</p>
      <p style="margin-top:26px"><a class="btn btn-ink" href="#/round">重新开一席 →</a></p>
    </section>`;
    return;
  }
  signal.throwIfAborted();

  const personas = session.personas || [];
  const byId = new Map(personas.map((p) => [p.id, p]));
  const api = (path) => `/api/roundtables/${encodeURIComponent(session.id)}${path}`;
  const names = personas.map((p) => p.name);
  let depth = Math.min(4, Math.max(2, Number(session.depth) || 3));

  app.innerHTML = `
  <div class="chat-view round-chat">
    <aside class="chat-side table-side" id="tableSide">
      <div>
        <div class="eyebrow">千年圆桌</div>
        <div class="table-topic" id="tableTopic">${esc(session.topic)}</div>
      </div>
      <div class="side-block">
        <h5><span>在席</span><span>${personas.length} 位</span></h5>
        <div class="seat-list">
          ${personas
            .map(
              (p) => `<a class="seat" href="#/chat/${encodeURIComponent(p.id)}">
                ${portrait(p, 'seat-face', 'seat-initial')}
                <div>
                  <div class="seat-name">${esc(p.name)}</div>
                  <div class="seat-sub">${esc(p.dynasty || '')} · ${esc(p.title || '')}</div>
                </div>
              </a>`
            )
            .join('')}
        </div>
      </div>
      <div class="side-block">
        <h5><span>接话上限</span><span id="depthNow">${depth} 句</span></h5>
        <div class="depth-seg" id="depthSegSide" role="radiogroup" aria-label="每条消息最多几句回复">
          ${[2, 3, 4]
            .map(
              (n) =>
                `<button type="button" class="depth-btn${n === depth ? ' on' : ''}" data-depth="${n}" role="radio" aria-checked="${
                  n === depth
                }">${n}</button>`
            )
            .join('')}
        </div>
        <p class="table-tip">内容够聊时，故人会互相接话到这个句数。</p>
      </div>
      <div class="side-block">
        <h5><span>这一席</span></h5>
        <div class="table-acts">
          <a class="btn btn-sm btn-ghost" href="#/round">另开一席</a>
          <button class="btn btn-sm btn-ghost" id="dropRound">散席</button>
        </div>
      </div>
    </aside>

    <section class="chat-main">
      <div class="chat-top">
        <div class="who"><span class="dot-live"></span>千年圆桌 <small>${esc(names.join(' · '))}</small></div>
        <div class="chat-tools">
          <button class="btn btn-sm btn-ghost" id="nudge">让他们接着聊</button>
          <button class="btn btn-sm btn-ghost" id="summon"><span class="lbl-long">请主持人收束</span><span class="lbl-short">收束</span></button>
          <button class="btn btn-sm btn-ghost mobile-chat-side" id="showTableSide" aria-expanded="false" aria-controls="tableSide">席面</button>
        </div>
      </div>
      <div class="thread" id="thread"><div class="thread-inner" id="threadInner"></div></div>
      <div class="composer">
        <div class="composer-inner">
          <div class="starters" id="mentionRow">
            ${personas.map((p) => `<button class="starter" data-mention="${esc(p.name)}">@${esc(p.name)}</button>`).join('')}
          </div>
          <textarea id="rtInput" rows="1" maxlength="2000" aria-label="群聊消息" placeholder="发消息，或 @ 一位故人…"></textarea>
          <div class="composer-row">
            <div class="composer-hint">
              <span>随时可以发消息 · Enter 发送<span class="hide-narrow"> · Shift+Enter 换行</span></span>
            </div>
            <button class="send-btn" id="rtSend" aria-label="发送" title="发送">↑</button>
          </div>
        </div>
      </div>
    </section>
  </div>`;

  document.body.classList.add('is-chat');
  syncNavHeight();

  const inner = $('#threadInner');
  const thread = $('#thread');
  const input = $('#rtInput');
  const sendBtn = $('#rtSend');
  const nudge = $('#nudge');
  const summon = $('#summon');
  const mentionRow = $('#mentionRow');
  let active;
  signal.addEventListener('abort', () => active?.controller.abort(), { once: true });

  const scroll = () => requestAnimationFrame(() => {
    if (thread) thread.scrollTop = thread.scrollHeight;
  });

  const toName = (id) => (id && id !== 'user' ? byId.get(id)?.name || '' : '');

  function personaEl(id, name, replyTo) {
    const p = byId.get(id) || { name: name || '故人' };
    const el = document.createElement('div');
    el.className = 'rt-msg';
    const to = toName(replyTo);
    el.innerHTML = `${portrait(p, 'rt-face', 'rt-initial')}
      <div class="rt-col">
        <div class="rt-name">${esc(name || p.name || '故人')}${to ? `<span class="rt-to">接 ${esc(to)}</span>` : ''}</div>
        <div class="rt-bubble typing"></div>
      </div>`;
    return el;
  }

  function moderatorEl() {
    const el = document.createElement('div');
    el.className = 'rt-msg rt-moderator';
    el.innerHTML = `<div class="rt-face">主</div>
      <div class="rt-col">
        <div class="rt-name">主持人<span class="rt-to">收束</span></div>
        <div class="rt-bubble typing"></div>
      </div>`;
    return el;
  }

  function appendMessage(m) {
    inner.querySelector('.chat-empty')?.remove();
    if (m.role === 'user') {
      const el = document.createElement('div');
      el.className = 'msg msg-user';
      el.innerHTML = '<div class="who-line">你</div><div class="bubble"></div>';
      el.querySelector('.bubble').textContent = m.text;
      inner.appendChild(el);
    } else if (m.role === 'moderator') {
      const el = moderatorEl();
      el.querySelector('.rt-bubble').classList.remove('typing');
      el.querySelector('.rt-bubble').textContent = m.text;
      inner.appendChild(el);
    } else {
      const el = personaEl(m.personaId, m.name, m.replyTo);
      el.querySelector('.rt-bubble').classList.remove('typing');
      el.querySelector('.rt-bubble').textContent = m.text;
      inner.appendChild(el);
    }
    scroll();
  }

  function renderMessages(list) {
    inner.innerHTML = '';
    (list || []).forEach(appendMessage);
    if (!list || !list.length) {
      inner.innerHTML = `<div class="chat-empty">
        <div class="big">${esc(names.join(' · '))}</div>
        <p>想说什么，直接发一条消息。</p>
      </div>`;
    }
  }

  function statusEl(text) {
    const el = document.createElement('div');
    el.className = 'round-status rt-status';
    el.innerHTML = `<div class="spinner"></div><span>${esc(text)}</span>`;
    inner.appendChild(el);
    scroll();
    return el;
  }

  function setControls() {
    sendBtn.disabled = Boolean(active?.waitingForMessage);
    nudge.disabled = Boolean(active);
    summon.disabled = Boolean(active);
  }

  /** 发送新消息时切换到新的回复流 */
  async function run(path, body) {
    if (active && (!body.text || active.waitingForMessage)) return;
    const previous = active;
    const current = {
      controller: new AbortController(),
      waitingForMessage: Boolean(body.text),
    };
    active = current;
    previous?.controller.abort();
    setControls();
    inner.querySelector('.rt-status')?.remove();
    inner.querySelector('.rt-bubble.typing')?.closest('.rt-msg')?.remove();
    inner.querySelector('.rt-retry')?.remove();

    let status = statusEl(body.text ? '正在发送…' : '等人接话…');
    let bubble;
    let turnId;
    let acknowledged = false;

    try {
      await postStream(api(path), body, (ev) => {
        if (active !== current) return;
        if (ev.type === 'history') {
          session.messages = ev.messages;
          status.remove();
          renderMessages(session.messages);
          status = statusEl(body.text ? '正在发送…' : '等人接话…');
        } else if (ev.type === 'message') {
          if (!session.messages.some((m) => m.id === ev.message.id)) appendMessage(ev.message);
          acknowledged = true;
          current.waitingForMessage = false;
          setControls();
          status.querySelector('span').textContent = '等人接话…';
        } else if (ev.type === 'turn') {
          status.remove();
          if (bubble?.classList.contains('typing')) bubble.closest('.rt-msg')?.remove();
          const el = ev.id === 'moderator' ? moderatorEl() : personaEl(ev.id, ev.name, ev.replyTo);
          inner.appendChild(el);
          bubble = el.querySelector('.rt-bubble');
          turnId = ev.turnId;
          scroll();
        } else if (ev.type === 'delta' && ev.turnId === turnId) {
          bubble.textContent += ev.text;
          scroll();
        } else if (ev.type === 'turn_end' && ev.turnId === turnId) {
          bubble.classList.remove('typing');
        } else if (ev.type === 'done' && ev.session) {
          session.messages = ev.session.messages;
          renderMessages(session.messages);
        }
      }, current.controller.signal);
    } catch (error) {
      if (active !== current || current.controller.signal.aborted) return;
      status.remove();
      if (bubble?.classList.contains('typing')) bubble.closest('.rt-msg')?.remove();
      try {
        const fresh = (await getJSON(api(''), { signal: current.controller.signal })).session;
        session.messages = fresh.messages;
        acknowledged ||= session.messages.some((m) => m.id === body.messageId);
        renderMessages(session.messages);
      } catch {
        // 保留已收到的消息和重试入口
      }
      if (active !== current || current.controller.signal.aborted) return;
      const box = document.createElement('div');
      box.className = 'error-box rt-retry';
      box.innerHTML = `<span>${esc(error.message)}</span><button type="button" class="btn btn-sm">${
        body.text ? (acknowledged ? '重试接话' : '重试发送') : '再试一次'
      }</button>`;
      box.querySelector('button').addEventListener('click', () => run(path, body));
      inner.appendChild(box);
      scroll();
    } finally {
      status.remove();
      if (active === current) {
        active = undefined;
        setControls();
      }
    }
  }

  const fire = () => {
    if (sendBtn.disabled) return;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.style.height = 'auto';
    const messageId = Array.from(crypto.getRandomValues(new Uint8Array(18)),
      (byte) => byte.toString(16).padStart(2, '0')).join('');
    run('/turn', { text, messageId });
    if (window.matchMedia('(pointer: fine)').matches) input.focus();
  };

  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      fire();
    }
  });
  sendBtn.addEventListener('click', fire);

  mentionRow.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mention]');
    if (!btn) return;
    const name = btn.dataset.mention;
    const at = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, at);
    const insert = /@$/.test(before) ? `${name} ` : `@${name} `;
    input.value = before + insert + input.value.slice(input.selectionEnd ?? at);
    input.focus();
    input.selectionStart = input.selectionEnd = at + insert.length;
  });

  nudge.addEventListener('click', () => run('/turn', { mode: 'continue' }));
  summon.addEventListener('click', () => run('/summary', {}));

  $('#depthSegSide').addEventListener('click', async (event) => {
    const el = event.target.closest('.depth-btn');
    if (!el) return;
    depth = Number(el.dataset.depth);
    document.querySelectorAll('#depthSegSide .depth-btn').forEach((b) => {
      const on = b === el;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    $('#depthNow').textContent = `${depth} 句`;
    try {
      await getJSON(api(''), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ depth }),
        signal,
      });
    } catch (error) {
      if (!signal.aborted) toast(error.message, true);
    }
  });

  $('#showTableSide').addEventListener('click', (event) => {
    const opened = $('.round-chat').classList.toggle('show-chat-side');
    event.currentTarget.setAttribute('aria-expanded', String(opened));
  });

  $('#dropRound').addEventListener('click', async () => {
    if (!confirm('散席会删掉这一席的全部对话，确定吗？')) return;
    try {
      await getJSON(api(''), { method: 'DELETE', signal });
      location.hash = '#/round';
    } catch (error) {
      if (!signal.aborted) toast(error.message, true);
    }
  });

  renderMessages(session.messages);
  setControls();

  if (!session.messages.length) {
    await run('/opening', {});
  }
}


/* ---------------- 启动 ---------------- */

window.addEventListener('scroll', () => {
  const nav = $('#nav');
  if (!nav) return;
  nav.classList.toggle('scrolled', window.scrollY > 12);
  syncNavHeight();
});

window.addEventListener('hashchange', router);

// 刷新页面后接着认领上一次没看完的唤醒任务
Object.assign(distill, readDistillJob() || {});
router();
