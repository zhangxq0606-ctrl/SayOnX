const RELEASE = {
  version: 'v0.5.1',
  repo: 'zhangxq0606-ctrl/SayOnX',
  winFile: 'sayonx-win-x64.zip',
  macFile: 'sayonx-macos-arm64.zip',
};

const PRESETS = {
  launch: {
    zh: '写英文推最烦的就是脑子里刚想好中文，切换去翻译软件灵感就没了。干脆做了个浏览器小插件，直接在发帖框里写中文一键转。',
    en: [
      'The worst part of posting in English is losing the spark the moment you switch tabs to translate. Built a tiny browser extension to write in Chinese right inside X and convert it in one click.',
      'Got tired of bouncing between X and translation tabs every time an idea hits. Made a small extension so I can draft in Chinese right in the compose box and convert it on the spot.',
    ],
    insight: '去掉了翻译腔长句，直接用地道推特口吻讲清痛点与做法。',
    replyTo: '',
  },
  reply: {
    zh: '太有同感了，我之前也被自动发布吓到过，后来干脆只做草稿替换，发不发永远自己点。',
    en: [
      'Totally relate — getting surprised by auto-posting is the worst. That is why I only let mine swap the draft in place, so you always hit Post yourself.',
      'Same here. Once an extension hits Post on its own, trust is gone — swapping just the draft and letting you decide when to send feels way safer.',
    ],
    insight: '承接上方 @indie_maker 语气做了自然接话，保留口语停顿，字数轻快。',
    replyTo: 'I love posting in English to reach global builders, but extensions that hijack the Post button always make me nervous.',
  },
  note: {
    zh: '做小工具最有意思的地方就在这，功能不用多，把平时最顺手的那一两步打磨舒服了，每天都会想打开用。',
    en: [
      'The best part of building tiny tools is not piling on features — it is polishing those one or two everyday steps until you actually look forward to opening it.',
      'Small tools do not need twenty settings. Smooth out the exact step you hit ten times a day, and it turns into something you genuinely enjoy using.',
    ],
    insight: '收短了中文里的长定语节奏，按日常发推语感拆成两段顺畅英文短句。',
    replyTo: '',
  },
};

const ENGINE_DETAILS = {
  cli: {
    title2: '本机沙箱静默转写',
    desc2: '浏览器按需静默拉起，在空目录只读运行，绝不碰本地文件或弹窗闪烁。',
    showCliDock: true,
  },
  api: {
    title2: '本地密钥直接请求',
    desc2: 'API Key 仅保存在浏览器本地，支持 DeepSeek 与任意 OpenAI 兼容接口。',
    showCliDock: false,
  },
};

const CLI_NOTES = {
  codex: 'Codex：自动连接已登录账号，仅做纯文本转换，禁止读写代码仓库与执行命令。',
  agy: 'Antigravity：以独立无工具模式运行，断绝本地读写权限，仅输出译文。',
  opencode: 'OpenCode：自动读取可用模型列表，在受限空目录隔离运行。',
};

const input = document.getElementById('composerInput');
const avatarEl = document.querySelector('.avatar');
const translateBtn = document.getElementById('translateBtn');
const translateBtnLabel = document.getElementById('translateBtnLabel');
const restoreBtn = document.getElementById('restoreBtn');
const rewriteBtn = document.getElementById('rewriteBtn');
const shortcutChip = document.getElementById('shortcutChip');
const postDemoBtn = document.getElementById('postDemoBtn');
const stageInsight = document.getElementById('stageInsight');
const stageInsightText = document.getElementById('stageInsightText');
const replyContext = document.getElementById('replyContext');
const replySourceText = document.getElementById('replySourceText');
const premiumToggle = document.getElementById('premiumToggle');
const charMeter = document.getElementById('charMeter');
const charCount = document.getElementById('charCount');
const meterProgress = document.getElementById('meterProgress');
const topbar = document.getElementById('topbar');

let activePreset = 'launch';
let isPremium = false;
let isTranslated = false;
let rewriteIndex = 0;
let backupZh = PRESETS.launch.zh;
let streamTimer = null;

const RADIUS = 9;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
meterProgress.style.strokeDasharray = `${CIRCUMFERENCE}`;

function autoGrowInput() {
  input.style.height = 'auto';
  input.style.height = `${Math.max(74, input.scrollHeight)}px`;
}

function updateCharMeter() {
  const len = input.value.length;
  charCount.textContent = isPremium ? `${len}` : `${len} / 280`;
  const ratio = Math.min(len / 280, 1);
  meterProgress.style.strokeDashoffset = `${CIRCUMFERENCE * (1 - ratio)}`;
  charMeter.classList.toggle('is-over', !isPremium && len > 280);
  autoGrowInput();
}

function setInsight(text) {
  if (!text) {
    stageInsight.hidden = true;
    stageInsightText.textContent = '';
    return;
  }
  stageInsight.hidden = false;
  stageInsightText.textContent = text;
}

function stopStream() {
  if (streamTimer !== null) {
    clearInterval(streamTimer);
    streamTimer = null;
  }
}

function setButtonState(translated) {
  isTranslated = translated;
  translateBtnLabel.textContent = translated ? '已转英文' : '译';
  restoreBtn.hidden = !translated;
  rewriteBtn.hidden = !translated;
  postDemoBtn.classList.toggle('is-ready', translated);
  avatarEl.textContent = translated ? 'EN' : '中';
  avatarEl.classList.toggle('is-en', translated);
}

function loadPreset(name) {
  stopStream();
  activePreset = name;
  rewriteIndex = 0;
  const preset = PRESETS[name];
  backupZh = preset.zh;
  input.value = preset.zh;
  setButtonState(false);

  if (preset.replyTo) {
    replyContext.hidden = false;
    replySourceText.textContent = preset.replyTo;
  } else {
    replyContext.hidden = true;
    replySourceText.textContent = '';
  }

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    const selected = btn.dataset.preset === name;
    btn.classList.toggle('is-active', selected);
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
  });

  setInsight('');
  updateCharMeter();
}

function buildDemoTranslation(sourceText, variantIdx) {
  const preset = PRESETS[activePreset];
  if (sourceText.trim() === preset.zh.trim()) {
    return preset.en[variantIdx % preset.en.length];
  }
  const handles = sourceText.match(/@[A-Za-z0-9_]+/g) || [];
  const tags = sourceText.match(/#[A-Za-z0-9_]+/g) || [];
  const urls = sourceText.match(/https?:\/\/\S+/g) || [];
  const preserved = [...handles, ...tags, ...urls].join(' ');
  const base = variantIdx % 2 === 0
    ? 'Writing in Chinese, shipping on X in natural English — one click to stream, one click to restore.'
    : 'Think in Chinese, post on X in clean idiomatic English without losing your original draft.';
  return preserved ? `${base} ${preserved}`.trim() : base;
}

function runStream(targetText, insightText) {
  stopStream();
  const tokens = targetText.split(' ');
  let idx = 0;
  input.value = '';
  setInsight('正在原地流式写入英文…');

  streamTimer = setInterval(() => {
    idx += 1;
    input.value = tokens.slice(0, idx).join(' ');
    updateCharMeter();
    if (idx >= tokens.length) {
      stopStream();
      setButtonState(true);
      setInsight(insightText);
    }
  }, 38);
}

translateBtn.addEventListener('click', () => {
  if (!isTranslated) {
    backupZh = input.value;
    rewriteIndex = 0;
  } else {
    rewriteIndex += 1;
  }
  const target = buildDemoTranslation(backupZh, rewriteIndex);
  const doneText = backupZh.trim() === PRESETS[activePreset].zh.trim()
    ? PRESETS[activePreset].insight
    : '离线演示已模拟流式转换并保留原符号；正式插件将直连你的模型生成完整译文。';
  runStream(target, doneText);
});

rewriteBtn.addEventListener('click', () => {
  rewriteIndex += 1;
  runStream(buildDemoTranslation(backupZh, rewriteIndex), '已切换另一版地道英文表达，仍可一键退回中文。');
});

restoreBtn.addEventListener('click', () => {
  stopStream();
  input.value = backupZh;
  setButtonState(false);
  updateCharMeter();
  setInsight('已无损还原中文原稿，原有格式与提及完整保留。');
});

input.addEventListener('input', () => {
  if (streamTimer !== null) {
    stopStream();
    setInsight('检测到你手动修改，已停止流式覆盖把控制权交还给你。');
  }
  if (!isTranslated) {
    backupZh = input.value;
  }
  updateCharMeter();
});

input.addEventListener('keydown', (e) => {
  if (e.altKey && (e.key === 't' || e.key === 'T')) {
    e.preventDefault();
    shortcutChip.classList.add('is-lit');
    setTimeout(() => shortcutChip.classList.remove('is-lit'), 320);
    translateBtn.click();
  }
});

postDemoBtn.addEventListener('click', () => {
  setInsight('安全拦截：正式扩展只替你写回草稿，最后点击 Post 发布永远由你本人确认。');
});

premiumToggle.addEventListener('click', () => {
  isPremium = !isPremium;
  premiumToggle.classList.toggle('is-on', isPremium);
  premiumToggle.setAttribute('aria-pressed', isPremium ? 'true' : 'false');
  updateCharMeter();
});

document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => loadPreset(btn.dataset.preset));
});

loadPreset('launch');

// Section 3: Dual-engine & CLI dock switcher
const flowTitle2 = document.getElementById('flowTitle2');
const flowDesc2 = document.getElementById('flowDesc2');
const cliDock = document.getElementById('cliDock');
const cliDetailBar = document.getElementById('cliDetailBar');

const engineTabs = document.querySelectorAll('[data-engine]');
engineTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const key = tab.dataset.engine;
    const cfg = ENGINE_DETAILS[key];
    if (!cfg) return;
    engineTabs.forEach((t) => {
      const active = t.dataset.engine === key;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    flowTitle2.textContent = cfg.title2;
    flowDesc2.textContent = cfg.desc2;
    cliDock.hidden = !cfg.showCliDock;
  });
});

document.querySelectorAll('.cli-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const key = chip.dataset.cli;
    document.querySelectorAll('.cli-chip').forEach((c) => c.classList.toggle('is-selected', c.dataset.cli === key));
    cliDetailBar.textContent = CLI_NOTES[key];
  });
});

// Subtle pointer spotlight on interactive surfaces
document.querySelectorAll('.surface-glow').forEach((el) => {
  el.addEventListener('pointermove', (e) => {
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
  });
});

// Copy Windows / macOS registration command & dual-platform download switcher
(() => {
  const winProxy = `/dl/${RELEASE.version}/${RELEASE.winFile}`;
  const macProxy = `/dl/${RELEASE.version}/${RELEASE.macFile}`;
  const winGithub = `https://github.com/${RELEASE.repo}/releases/download/${RELEASE.version}/${RELEASE.winFile}`;
  const macGithub = `https://github.com/${RELEASE.repo}/releases/download/${RELEASE.version}/${RELEASE.macFile}`;
  const ghfastPrefix = 'https://ghfast.top/';

  const OS_COPY = {
    win: {
      step1: 'PowerShell 跑下方命令，自动下包并静默注册宿主。',
      step3: '以后出新版再跑同一行命令，扩展页点一次 ↻ 即可。',
      tip: '支持 Chrome / Edge · 自动复用本机 CLI 额度。',
      cmdLabel: 'Windows：',
      cmd: 'irm https://sayonx.captainxq.me/install.ps1 | iex',
      btnText: '复制 Win 一键命令',
      githubUrl: winGithub,
    },
    mac: {
      step1: '终端跑下方命令，自动下包、清拦截并注册宿主。',
      step3: '以后出新版再跑同一行命令，扩展页点一次 ↻ 即可。',
      tip: 'Apple Silicon (M 系列) 原生构建 · 支持 Chrome / Edge。',
      cmdLabel: 'macOS：',
      cmd: 'curl -fsSL https://sayonx.captainxq.me/install.sh | bash',
      btnText: '复制 Mac 一键命令',
      githubUrl: macGithub,
    },
  };

  function detectOs() {
    const plat = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
    return /mac|darwin/i.test(plat) ? 'mac' : 'win';
  }

  let selectedOs = detectOs();

  const dockPrimaryDl = document.getElementById('dockPrimaryDl');
  const dockAltDl = document.getElementById('dockAltDl');
  const dockMirrorLink = document.getElementById('dockMirrorLink');
  const dockGithubLink = document.getElementById('dockGithubLink');
  const dockShaLink = document.getElementById('dockShaLink');
  const installStep1 = document.getElementById('installStep1');
  const installStep3 = document.getElementById('installStep3');
  const dockPlatformTip = document.getElementById('dockPlatformTip');
  const copyCmdBtn = document.getElementById('copyCmdBtn');
  const quickCmdLabel = document.getElementById('quickCmdLabel');
  const quickCmdText = document.getElementById('quickCmdText');

  function applyInstallOs(os) {
    selectedOs = os;
    const cfg = OS_COPY[os];
    document.querySelectorAll('[data-os]').forEach((tab) => {
      const active = tab.dataset.os === os;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    installStep1.textContent = cfg.step1;
    installStep3.textContent = cfg.step3;
    dockPlatformTip.textContent = cfg.tip;
    copyCmdBtn.textContent = cfg.btnText;
    quickCmdLabel.textContent = cfg.cmdLabel;
    quickCmdText.textContent = cfg.cmd;

    if (os === 'mac') {
      dockPrimaryDl.href = macProxy;
      dockPrimaryDl.setAttribute('download', RELEASE.macFile);
      dockPrimaryDl.textContent = 'macOS M zip';
      dockAltDl.href = winProxy;
      dockAltDl.setAttribute('download', RELEASE.winFile);
      dockAltDl.textContent = 'Windows zip';
    } else {
      dockPrimaryDl.href = winProxy;
      dockPrimaryDl.setAttribute('download', RELEASE.winFile);
      dockPrimaryDl.textContent = 'Windows zip';
      dockAltDl.href = macProxy;
      dockAltDl.setAttribute('download', RELEASE.macFile);
      dockAltDl.textContent = 'macOS M zip';
    }

    dockMirrorLink.href = `${ghfastPrefix}${cfg.githubUrl}`;
    dockGithubLink.href = cfg.githubUrl;
    dockShaLink.href = `/dl/${RELEASE.version}/SHA256SUMS.txt`;
  }

  document.querySelectorAll('[data-os]').forEach((tab) => {
    tab.addEventListener('click', () => applyInstallOs(tab.dataset.os));
  });

  copyCmdBtn.addEventListener('click', async () => {
    const cfg = OS_COPY[selectedOs];
    try {
      await navigator.clipboard.writeText(cfg.cmd);
      copyCmdBtn.textContent = '已复制一键命令';
      setTimeout(() => {
        copyCmdBtn.textContent = OS_COPY[selectedOs].btnText;
      }, 1800);
    } catch {
      copyCmdBtn.textContent = '请手动选中下方命令复制';
    }
  });

  applyInstallOs(selectedOs);
})();

function syncTopbar() {
  topbar.classList.toggle('is-scrolled', window.scrollY > 18);
}
window.addEventListener('scroll', syncTopbar, { passive: true });
syncTopbar();

// Desktop smooth scroll (showcase-craft golden parameters: lambda=8, trackpad passthrough, easeOutExpo anchors)
(() => {
  const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const fineQuery = window.matchMedia('(pointer: fine)');

  const LAMBDA = 8;
  const WHEEL_MULTIPLIER = 1.03;
  const ANCHOR_DURATION_MS = 720;

  let currentY = window.scrollY;
  let targetY = window.scrollY;
  let lastAppliedY = window.scrollY;
  let wheelRafId = null;
  let anchorRafId = null;
  let lastWheelTime = 0;
  let trackpadLockUntil = 0;

  function maxScroll() {
    return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  }

  function applyScroll(y) {
    lastAppliedY = y;
    window.scrollTo(0, y);
  }

  function cancelWheel() {
    if (wheelRafId !== null) {
      cancelAnimationFrame(wheelRafId);
      wheelRafId = null;
      lastWheelTime = 0;
    }
    currentY = window.scrollY;
    targetY = window.scrollY;
  }

  function cancelAnchor() {
    if (anchorRafId !== null) {
      cancelAnimationFrame(anchorRafId);
      anchorRafId = null;
    }
  }

  function cancelAll() {
    cancelAnchor();
    cancelWheel();
  }

  function normalizeDeltaY(e) {
    if (e.deltaMode === 1) return e.deltaY * 40;
    if (e.deltaMode === 2) return e.deltaY * window.innerHeight * 0.9;
    return e.deltaY;
  }

  function isTrackpadGesture(e, now) {
    if (e.deltaMode !== 0) {
      trackpadLockUntil = 0;
      return false;
    }
    const absY = Math.abs(e.deltaY);
    const hasSubPixel = !Number.isInteger(e.deltaY) && absY < 40;
    const hasLateralDrift = e.deltaX !== 0 && absY < 50;
    const isFineStep = absY > 0 && absY < 18;
    if (hasSubPixel || hasLateralDrift || isFineStep) {
      trackpadLockUntil = now + 140;
      return true;
    }
    if (now < trackpadLockUntil && absY < 48) {
      return true;
    }
    return false;
  }

  function hasScrollableAncestor(target, deltaY) {
    let node = target instanceof Element ? target : target?.parentElement;
    while (node && node !== document.documentElement && node !== document.body) {
      if (node.hasAttribute('data-native-scroll')) return true;
      const style = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
        const canUp = deltaY < 0 && node.scrollTop > 0;
        const canDown = deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1;
        if (canUp || canDown) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function stepWheel(now) {
    if (!lastWheelTime) lastWheelTime = now;
    const dt = Math.min((now - lastWheelTime) / 1000, 0.05);
    lastWheelTime = now;

    const diff = targetY - currentY;
    if (Math.abs(diff) < 0.4) {
      applyScroll(targetY);
      wheelRafId = null;
      lastWheelTime = 0;
      return;
    }

    const alpha = 1 - Math.exp(-LAMBDA * dt);
    currentY += diff * alpha;
    applyScroll(currentY);
    wheelRafId = requestAnimationFrame(stepWheel);
  }

  window.addEventListener('wheel', (e) => {
    if (reducedQuery.matches || !fineQuery.matches) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (isTrackpadGesture(e, performance.now())) {
      cancelAll();
      return;
    }

    const dy = normalizeDeltaY(e);
    if (!dy || hasScrollableAncestor(e.target, dy)) return;

    e.preventDefault();
    cancelAnchor();
    if (wheelRafId === null) {
      currentY = window.scrollY;
      targetY = window.scrollY;
    }
    targetY = Math.max(0, Math.min(maxScroll(), targetY + dy * WHEEL_MULTIPLIER));
    if (wheelRafId === null) {
      lastWheelTime = 0;
      wheelRafId = requestAnimationFrame(stepWheel);
    }
  }, { passive: false });

  window.addEventListener('scroll', () => {
    if ((wheelRafId !== null || anchorRafId !== null) && Math.abs(window.scrollY - lastAppliedY) > 2.5) {
      cancelAll();
    }
  }, { passive: true });

  window.addEventListener('pointerdown', cancelAll, { passive: true });
  window.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
      cancelAll();
    }
  }, { passive: true });

  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener('click', (e) => {
      if (reducedQuery.matches || !fineQuery.matches) return;
      const id = anchor.getAttribute('href').slice(1);
      const el = id ? document.getElementById(id) : null;
      if (!el) return;

      e.preventDefault();
      cancelAll();
      const marginTop = parseFloat(getComputedStyle(el).scrollMarginTop) || 76;
      const startY = window.scrollY;
      const endY = Math.max(0, Math.min(maxScroll(), el.getBoundingClientRect().top + startY - marginTop));
      const startTime = performance.now();

      function stepAnchor(now) {
        const t = Math.min(1, (now - startTime) / ANCHOR_DURATION_MS);
        const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
        const nextY = startY + (endY - startY) * eased;
        applyScroll(nextY);
        currentY = nextY;
        targetY = nextY;
        if (t < 1) {
          anchorRafId = requestAnimationFrame(stepAnchor);
        } else {
          anchorRafId = null;
        }
      }

      anchorRafId = requestAnimationFrame(stepAnchor);
    });
  });
})();

window.addEventListener('resize', autoGrowInput, { passive: true });
