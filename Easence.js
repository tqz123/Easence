// ==UserScript==
// @name         意译
// @namespace    https://yiyi.local/
// @version      1.0.0
// @description  Click to translate page, long-press to configure provider/prompt/mode.
// @author       yiyi
// @match        http://*/*
// @match        https://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      api.deepseek.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_ID = 'yy-web-translator';
  const BTN_ID = 'yyt-fab';
  const OVERLAY_ID = 'yyt-overlay';
  const STYLE_ID = 'yyt-style';
  const FAB_POSITION_KEY = 'yyt-fab-position';
  const WELCOME_TOAST_KEY = 'yyt-welcome-toast-shown';
  const TRANSLATION_CLASS = 'yyt-translation-block';
  const RAW_PROTECTED_TAGS = new Set(['CODE', 'PRE', 'KBD', 'SAMP']);
  const VOID_TAGS = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR']);
  const CONTAINER_SELECTORS = [
    'article',
    'main',
    '[role="main"]',
    '.post-content',
    '.entry-content',
    '.article-content',
    '.content',
    '.markdown-body'
  ];
  const BLOCK_SELECTOR = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,dt,dd,td,th';
  const IGNORE_SELECTOR = [
    'script',
    'style',
    'noscript',
    'svg',
    'canvas',
    'iframe',
    'textarea',
    'input',
    'select',
    'button',
    'code',
    'pre',
    'kbd',
    'samp',
    'nav',
    'header',
    'footer',
    'aside',
    '[contenteditable="true"]',
    `.${TRANSLATION_CLASS}`
  ].join(',');

  const BUILTIN_PROMPTS = [
    {
      id: 'builtin-tech',
      name: '科技文翻译',
      builtin: true,
      content:
        '你是专业科技译者。请把用户输入忠实翻译为{targetLang}，保持术语准确、逻辑清晰、语气客观。保留原有结构、专有名词、数字、单位与代码片段。只输出译文，不添加解释。'
    },
    {
      id: 'builtin-general',
      name: '通用翻译',
      builtin: true,
      content:
        '请将用户输入自然、准确地翻译为{targetLang}。优先保证语义完整和阅读流畅，保留原有段落与标点。只输出译文，不添加说明。'
    },
    {
      id: 'builtin-book',
      name: '书籍小说翻译',
      builtin: true,
      content:
        '你是文学译者。请把用户输入翻译为{targetLang}，注重文风、节奏与叙事氛围，避免过度直译。保留人名地名与章节结构。只输出译文，不添加解释。'
    }
  ];

  const DEFAULT_CONFIG = {
    provider: 'deepseek',
    deepseekApiKey: '',
    deepseekBaseURL: 'https://api.deepseek.com',
    deepseekModel: 'deepseek-chat',
    customBaseURL: '',
    customApiKey: '',
    customModel: '',
    customExtraHeaders: '',
    mode: 'replace',
    targetLang: '中文简体',
    promptId: 'builtin-general',
    prompts: [],
    scope: 'smart-main',
    timeoutMs: 30000,
    retries: 1,
    concurrency: 2,
    longPressMs: 450
  };

  const state = {
    config: loadConfig(),
    running: false,
    translated: false,
    holdTimer: null,
    longPressed: false,
    originalTextByNode: new WeakMap(),
    metadataByNode: new WeakMap(),
    toastTimer: null
  };

  bootstrap();

  function bootstrap() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init, { once: true });
      return;
    }
    init();
  }

  function init() {
    injectStyle();
    createFab();
    safeRegisterMenu();
    window.YYTranslator = {
      translatePage,
      openSettings,
      resetPage,
      getConfig: () => ({ ...state.config }),
      setConfig: (partial) => {
        state.config = sanitizeConfig({ ...state.config, ...partial });
        saveConfig(state.config);
      }
    };
    if (!getPersistValue(WELCOME_TOAST_KEY, false)) {
      showToast('YY 翻译已加载：点击翻译，长按打开配置', 2400);
      setPersistValue(WELCOME_TOAST_KEY, true);
    }
  }

  function safeRegisterMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('YY 翻译：打开配置', openSettings);
    GM_registerMenuCommand('YY 翻译：执行翻译', translatePage);
    GM_registerMenuCommand('YY 翻译：恢复页面', resetPage);
  }

  function loadConfig() {
    const read = getPersistValue('yyt-config', DEFAULT_CONFIG);
    return sanitizeConfig(read);
  }

  function saveConfig(config) {
    setPersistValue('yyt-config', config);
  }

  function getPersistValue(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }

  function setPersistValue(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return;
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      // ignore persistence failures
    }
  }

  function sanitizeConfig(input) {
    const merged = { ...DEFAULT_CONFIG, ...(input || {}) };
    const prompts = [
      ...BUILTIN_PROMPTS,
      ...((merged.prompts || [])
        .filter((p) => p && typeof p.name === 'string' && typeof p.content === 'string')
        .map((p) => ({
          id: p.id || `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: p.name.trim() || '未命名 Prompt',
          content: p.content.trim() || BUILTIN_PROMPTS[1].content,
          builtin: false
        })))
    ];

    const validPromptIds = new Set(prompts.map((p) => p.id));
    if (!validPromptIds.has(merged.promptId)) merged.promptId = 'builtin-general';

    merged.prompts = prompts.filter((p) => !p.builtin);
    merged.provider = merged.provider === 'custom' ? 'custom' : 'deepseek';
    merged.deepseekModel =
      merged.deepseekModel === 'deepseek-reasoner' ? 'deepseek-reasoner' : 'deepseek-chat';
    merged.mode = merged.mode === 'bilingual' ? 'bilingual' : 'replace';
    merged.scope = merged.scope === 'whole-page' ? 'whole-page' : 'smart-main';
    merged.timeoutMs = clampNumber(merged.timeoutMs, 3000, 120000, 30000);
    merged.retries = clampNumber(merged.retries, 0, 5, 1);
    merged.concurrency = clampNumber(merged.concurrency, 1, 6, 2);
    merged.longPressMs = clampNumber(merged.longPressMs, 250, 1200, 450);
    merged.targetLang = (merged.targetLang || '中文简体').trim() || '中文简体';
    merged.customExtraHeaders = typeof merged.customExtraHeaders === 'string' ? merged.customExtraHeaders : '';
    delete merged.temperature;
    return merged;
  }

  function getAllPrompts() {
    const custom = (state.config.prompts || []).map((p) => ({ ...p, builtin: false }));
    return [...BUILTIN_PROMPTS, ...custom];
  }

  function getActivePrompt() {
    const all = getAllPrompts();
    return all.find((p) => p.id === state.config.promptId) || BUILTIN_PROMPTS[1];
  }

  function createFab() {
    if (document.getElementById(BTN_ID)) return;
    const btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.title = '点击翻译 / 长按配置';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = `
      <span class="yyt-fab-core" aria-hidden="true">
        <span class="yyt-fab-reservoir">
          <span class="yyt-fab-water"></span>
          <span class="yyt-fab-wave"></span>
        </span>
        <span class="yyt-fab-label">译</span>
      </span>
    `;

    let dragState = null;

    const clearPressState = () => {
      clearTimeout(state.holdTimer);
      dragState = null;
      btn.classList.remove('dragging');
    };

    btn.addEventListener('pointerdown', (event) => {
      if (event.button && event.button !== 0) return;
      const rect = btn.getBoundingClientRect();
      state.longPressed = false;
      clearTimeout(state.holdTimer);
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originLeft: rect.left,
        originTop: rect.top,
        moved: false
      };
      if (btn.setPointerCapture) btn.setPointerCapture(event.pointerId);
      state.holdTimer = setTimeout(() => {
        state.longPressed = true;
        openSettings();
      }, state.config.longPressMs);
    });

    btn.addEventListener('pointermove', (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId || state.longPressed) return;
      const deltaX = event.clientX - dragState.startX;
      const deltaY = event.clientY - dragState.startY;
      if (!dragState.moved && Math.hypot(deltaX, deltaY) < 6) return;

      dragState.moved = true;
      clearTimeout(state.holdTimer);
      btn.classList.add('dragging');

      const position = clampFabPosition(
        dragState.originLeft + deltaX,
        dragState.originTop + deltaY,
        btn.offsetWidth,
        btn.offsetHeight
      );
      applyFabPosition(btn, position);
    });

    const finishPress = (event) => {
      clearTimeout(state.holdTimer);
      if (dragState && dragState.moved) {
        saveFabPosition({
          left: Math.round(btn.offsetLeft),
          top: Math.round(btn.offsetTop)
        });
      } else if (!state.longPressed) {
        if (state.translated) {
          resetPage();
          state.translated = false;
          setFabBusy(false, 0, false);
        } else {
          translatePage();
        }
      }
      if (event && btn.releasePointerCapture && dragState) {
        try {
          btn.releasePointerCapture(dragState.pointerId);
        } catch (_) {
          // ignore pointer capture release issues
        }
      }
      clearPressState();
    };

    btn.addEventListener('pointerup', finishPress);
    btn.addEventListener('pointercancel', () => clearPressState());

    const mount = document.body || document.documentElement;
    if (!mount) return;
    mount.appendChild(btn);
    applyFabPosition(btn, getInitialFabPosition(btn));
    setFabBusy(false, 0, false);

    window.addEventListener('resize', () => {
      const position = clampFabPosition(btn.offsetLeft, btn.offsetTop, btn.offsetWidth, btn.offsetHeight);
      applyFabPosition(btn, position);
      saveFabPosition(position);
    });
  }

  function getInitialFabPosition(btn) {
    const saved = getPersistValue(FAB_POSITION_KEY, null);
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      return clampFabPosition(saved.left, saved.top, btn.offsetWidth, btn.offsetHeight);
    }
    return clampFabPosition(
      window.innerWidth - btn.offsetWidth - 22,
      window.innerHeight - btn.offsetHeight - 22,
      btn.offsetWidth,
      btn.offsetHeight
    );
  }

  function clampFabPosition(left, top, width, height) {
    const margin = 12;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
      left: Math.round(clampNumber(left, margin, maxLeft, margin)),
      top: Math.round(clampNumber(top, margin, maxTop, margin))
    };
  }

  function applyFabPosition(btn, position) {
    btn.style.left = `${position.left}px`;
    btn.style.top = `${position.top}px`;
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
  }

  function saveFabPosition(position) {
    setPersistValue(FAB_POSITION_KEY, position);
  }

  function setFabBusy(busy, progress = 0, done = false) {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    const ratio = Math.max(0, Math.min(1, Number(progress) || 0));
    btn.classList.toggle('busy', busy);
    btn.classList.toggle('done', done);
    btn.style.setProperty('--yyt-fill', `${Math.max(ratio * 100, done ? 100 : 0)}%`);
    btn.title = busy
      ? `翻译进行中 · ${Math.round(ratio * 100)}%`
      : done
        ? '点击恢复原文 / 长按配置'
        : '点击翻译 / 长按配置';
    btn.setAttribute('aria-label', btn.title);
    const label = btn.querySelector('.yyt-fab-label');
    if (label) label.textContent = done ? '原' : '译';
    if (!busy && !done) {
      btn.style.removeProperty('--yyt-fill');
    }
  }

  function finishFabProgress() {
    setFabBusy(false, 1, true);
  }

  async function translatePage() {
    if (state.running) {
      return;
    }
    const ready = validateConfigBeforeRun();
    if (!ready.ok) {
      openSettings();
      return;
    }

    const segments = collectSegments();
    if (!segments.length) {
      return;
    }

    state.running = true;
    setFabBusy(true, 0, false);
    let processed = 0;
    const total = segments.length;

    try {
      await runWithConcurrency(segments, state.config.concurrency, async (segment) => {
        const key = buildTranslationKey(segment.signatureText);
        const meta = state.metadataByNode.get(segment.node) || {};

        const isReplaceDone = meta.lastReplaceKey === key;
        const isBilingualDone =
          meta.lastBilingualKey === key &&
          meta.translationNode &&
          meta.translationNode.isConnected;

        if ((state.config.mode === 'replace' && isReplaceDone) || (state.config.mode === 'bilingual' && isBilingualDone)) {
          processed += 1;
          setFabBusy(true, processed / total, false);
          return;
        }

        try {
          const translated = await translateWithRetry(segment);
          if (!translated) {
            return;
          }

          if (state.config.mode === 'replace') {
            applyReplace(segment.node, segment, translated, key);
          } else {
            applyBilingual(segment.node, segment, translated, key);
          }
        } catch (error) {
          console.error(`[${SCRIPT_ID}] translate segment failed`, error);
        } finally {
          processed += 1;
          setFabBusy(true, processed / total, false);
        }
      });
    } finally {
      state.running = false;
      state.translated = true;
      finishFabProgress();
    }
  }

  function buildTranslationKey(text) {
    const prompt = getActivePrompt();
    const providerModel =
      state.config.provider === 'deepseek'
        ? state.config.deepseekModel
        : state.config.customModel || 'custom-model';
    const signature = [
      state.config.provider,
      providerModel,
      state.config.targetLang,
      prompt.id,
      state.config.mode,
      hashString(text)
    ].join('|');
    return hashString(signature);
  }

  function collectSegments() {
    const container = state.config.scope === 'whole-page' ? document.body : chooseMainContainer();
    if (!container) return [];

    const candidates = Array.from(container.querySelectorAll(BLOCK_SELECTOR));
    const segments = [];

    for (const node of candidates) {
      if (!isTranslatableNode(node)) continue;
      const meta = state.metadataByNode.get(node);
      const originalHTML = meta && typeof meta.originalHTML === 'string' ? meta.originalHTML : node.innerHTML;
      const plainSource = normalizedText(extractReadableTextFromHTML(originalHTML));
      if (!plainSource || plainSource.length < 2) continue;

      const richPayload = buildRichTranslationPayload(originalHTML);
      segments.push({
        node,
        sourceText: plainSource,
        originalHTML,
        requestText: richPayload.payload,
        protectedTokens: richPayload.protectedTokens,
        signatureText: richPayload.payload
      });
    }

    return segments;
  }

  function chooseMainContainer() {
    const found = [];
    for (const selector of CONTAINER_SELECTORS) {
      const nodes = Array.from(document.querySelectorAll(selector));
      for (const node of nodes) {
        const score = estimateContainerScore(node);
        if (score > 80) {
          found.push({ node, score });
        }
      }
      if (found.length) break;
    }

    if (!found.length) {
      return document.body;
    }

    found.sort((a, b) => b.score - a.score);
    return found[0].node;
  }

  function estimateContainerScore(container) {
    const textLen = normalizedText(container.innerText || '').length;
    const paragraphs = container.querySelectorAll('p').length;
    const headings = container.querySelectorAll('h1,h2,h3').length;
    return textLen + paragraphs * 30 + headings * 15;
  }

  function isTranslatableNode(node) {
    if (!node || !(node instanceof HTMLElement)) return false;
    if (!node.isConnected) return false;
    if (node.closest(IGNORE_SELECTOR)) return false;
    if (node.closest(`#${OVERLAY_ID}`)) return false;
    const quoteParent = node.closest('blockquote');
    if (quoteParent && quoteParent !== node) return false;

    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;

    const rect = node.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;

    const nested = node.querySelector(BLOCK_SELECTOR);
    if (nested && !['TD', 'TH', 'BLOCKQUOTE'].includes(node.tagName)) return false;

    return true;
  }

  function normalizedText(text) {
    return String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractReadableTextFromHTML(html) {
    const container = document.createElement('div');
    container.innerHTML = String(html || '');
    for (const element of Array.from(container.querySelectorAll('code,pre,kbd,samp'))) {
      element.remove();
    }
    return normalizedText(container.textContent || '');
  }

  function buildRichTranslationPayload(html) {
    const container = document.createElement('div');
    container.innerHTML = String(html || '');
    const protectedTokens = [];

    return {
      payload: Array.from(container.childNodes).map((node) => serializeTranslationNode(node, protectedTokens)).join(''),
      protectedTokens
    };
  }

  function serializeTranslationNode(node, protectedTokens) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tagName = String(node.tagName || '').toUpperCase();
    if (RAW_PROTECTED_TAGS.has(tagName) || VOID_TAGS.has(tagName)) {
      const token = `[[[YYT_PROTECTED_${protectedTokens.length}]]]`;
      protectedTokens.push({ token, html: node.outerHTML });
      return token;
    }

    const pairIndex = protectedTokens.length;
    const startToken = `[[[YYT_TAG_START_${pairIndex}]]]`;
    const endToken = `[[[YYT_TAG_END_${pairIndex + 1}]]]`;
    protectedTokens.push({ token: startToken, html: getElementOpeningTag(node) });
    protectedTokens.push({ token: endToken, html: `</${tagName.toLowerCase()}>` });

    return `${startToken}${Array.from(node.childNodes).map((child) => serializeTranslationNode(child, protectedTokens)).join('')}${endToken}`;
  }

  function getElementOpeningTag(node) {
    const clone = node.cloneNode(false);
    const outerHTML = clone.outerHTML || '';
    const closingIndex = outerHTML.indexOf('>');
    return closingIndex >= 0 ? outerHTML.slice(0, closingIndex + 1) : outerHTML;
  }

  function restoreProtectedTokens(html, protectedTokens) {
    let output = String(html || '');
    for (const item of protectedTokens || []) {
      if (!output.includes(item.token)) {
        throw new Error(`Missing protected token: ${item.token}`);
      }
      output = output.replaceAll(item.token, item.html);
    }
    return output;
  }

  async function translateWithRetry(segment) {
    const attempts = state.config.retries + 1;
    let lastError;

    for (let i = 0; i < attempts; i += 1) {
      try {
        return await requestTranslation(segment);
      } catch (error) {
        lastError = error;
        if (i < attempts - 1) {
          const backoff = 400 * Math.pow(2, i);
          await sleep(backoff);
        }
      }
    }

    throw lastError || new Error('translation failed');
  }

  async function requestTranslation(segment) {
    const prompt = getActivePrompt();
    const systemPrompt = `${prompt.content.replaceAll('{targetLang}', state.config.targetLang)}\n\n用户输入中可能包含结构占位符（如 [[[YYT_TAG_START_0]]]、[[[YYT_TAG_END_1]]]、[[[YYT_PROTECTED_2]]]）。你必须逐字保留这些占位符，不得删除、改写、移动、拆分或新增。只翻译自然语言文本，链接、加粗、斜体、删除线、下划线、标记、高下标等结构由占位符负责保留。code、pre、kbd、samp 与其他受保护内容不要翻译。只输出翻译结果本身，不要添加解释。`;
    const payload = {
      model: state.config.provider === 'deepseek' ? state.config.deepseekModel : state.config.customModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: segment.requestText }
      ],
      stream: false
    };

    const { endpoint, headers } = buildEndpointAndHeaders();
    const response = await httpPostJson(endpoint, payload, headers, state.config.timeoutMs);

    if (!response || !Array.isArray(response.choices) || !response.choices.length) {
      throw new Error('Invalid API response');
    }

    const content = response && response.choices && response.choices[0] && response.choices[0].message
      ? response.choices[0].message.content
      : '';
    const translated = restoreProtectedTokens(cleanModelOutput(content), segment.protectedTokens);
    if (!translated) throw new Error('Empty translation result');
    return translated;
  }

  function buildEndpointAndHeaders() {
    let endpoint = '';
    let apiKey = '';
    let headers = {
      'Content-Type': 'application/json'
    };

    if (state.config.provider === 'deepseek') {
      endpoint = appendPath(state.config.deepseekBaseURL, '/chat/completions');
      apiKey = state.config.deepseekApiKey;
    } else {
      endpoint = normalizeCustomEndpoint(state.config.customBaseURL);
      apiKey = state.config.customApiKey;
      if (state.config.customExtraHeaders.trim()) {
        try {
          const extra = JSON.parse(state.config.customExtraHeaders);
          if (extra && typeof extra === 'object') {
            headers = { ...headers, ...extra };
          }
        } catch (_) {
          throw new Error('自定义请求头 JSON 无法解析');
        }
      }
    }

    headers.Authorization = `Bearer ${apiKey}`;
    return { endpoint, headers };
  }

  function normalizeCustomEndpoint(baseURL) {
    const url = String(baseURL || '').trim().replace(/\/+$/, '');
    if (!url) return '';
    if (url.endsWith('/chat/completions')) return url;
    if (url.endsWith('/v1')) return `${url}/chat/completions`;
    return `${url}/v1/chat/completions`;
  }

  function appendPath(base, path) {
    const clean = String(base || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    if (clean.endsWith(path)) return clean;
    return `${clean}${path}`;
  }

  function cleanModelOutput(value) {
    if (typeof value !== 'string') return '';
    return value
      .trim()
      .replace(/^```(?:\w+)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }

  function applyReplace(node, segment, translated, key) {
    const meta = state.metadataByNode.get(node) || {};
    if (!meta.originalText) meta.originalText = segment.sourceText;
    if (typeof meta.originalHTML !== 'string') meta.originalHTML = segment.originalHTML;
    node.innerHTML = translated;
    meta.lastReplaceKey = key;
    if (meta.translationNode && meta.translationNode.isConnected) {
      meta.translationNode.remove();
      meta.translationNode = null;
      meta.lastBilingualKey = '';
    }
    state.metadataByNode.set(node, meta);
    state.originalTextByNode.set(node, meta.originalText);
  }

  function findListTranslationAnchor(node) {
    for (const child of Array.from(node.children)) {
      if (child.matches('ul,ol')) return child;
    }
    return null;
  }

  function shouldNestTranslationInside(node) {
    return ['LI', 'TD', 'TH'].includes(node.tagName);
  }

  function getTranslationContext(node) {
    return String(node.tagName || '').toLowerCase();
  }

  function isTranslationNodeInExpectedPlace(node, translationNode) {
    if (!translationNode || !translationNode.isConnected) return false;
    if (shouldNestTranslationInside(node)) return translationNode.parentElement === node;
    return node.nextSibling === translationNode;
  }

  function mountBilingualTranslationNode(node, block) {
    if (node.tagName === 'LI') {
      block.setAttribute('data-yyt-list-translation', '1');
      const anchor = findListTranslationAnchor(node);
      if (anchor) {
        node.insertBefore(block, anchor);
      } else {
        node.appendChild(block);
      }
      return;
    }
    if (['TD', 'TH'].includes(node.tagName)) {
      block.setAttribute('data-yyt-table-translation', '1');
      node.appendChild(block);
      return;
    }
    node.insertAdjacentElement('afterend', block);
  }

  function applyBilingual(node, segment, translated, key) {
    const meta = state.metadataByNode.get(node) || {};
    if (!meta.originalText) meta.originalText = segment.sourceText;
    if (typeof meta.originalHTML !== 'string') meta.originalHTML = segment.originalHTML;

    if (meta.translationNode && meta.translationNode.isConnected && isTranslationNodeInExpectedPlace(node, meta.translationNode)) {
      meta.translationNode.innerHTML = translated;
    } else {
      if (meta.translationNode && meta.translationNode.isConnected) {
        meta.translationNode.remove();
      }
      const block = document.createElement('div');
      block.className = TRANSLATION_CLASS;
      block.innerHTML = translated;
      block.setAttribute('data-yyt-generated', '1');
      block.setAttribute('data-yyt-source-tag', getTranslationContext(node));
      mountBilingualTranslationNode(node, block);
      meta.translationNode = block;
    }

    meta.lastBilingualKey = key;
    state.metadataByNode.set(node, meta);
  }

  function resetPage() {
    const nodes = Array.from(document.querySelectorAll(BLOCK_SELECTOR));
    let restored = 0;
    let removed = 0;

    for (const node of nodes) {
      const meta = state.metadataByNode.get(node);
      if (!meta) continue;

      if (typeof meta.originalHTML === 'string') {
        node.innerHTML = meta.originalHTML;
        restored += 1;
      } else if (meta.originalText) {
        node.textContent = meta.originalText;
        restored += 1;
      }

      if (meta.translationNode && meta.translationNode.isConnected) {
        meta.translationNode.remove();
        removed += 1;
      }

      state.metadataByNode.delete(node);
    }

    const dangling = Array.from(document.querySelectorAll(`.${TRANSLATION_CLASS}`));
    for (const node of dangling) {
      node.remove();
      removed += 1;
    }

  }

  function validateConfigBeforeRun() {
    if (state.config.provider === 'deepseek') {
      if (!state.config.deepseekApiKey.trim()) return { ok: false, message: '请先配置 DeepSeek API Key' };
      if (!state.config.deepseekBaseURL.trim()) return { ok: false, message: '请先配置 DeepSeek Base URL' };
    }
    if (state.config.provider === 'custom') {
      if (!state.config.customApiKey.trim()) return { ok: false, message: '请先配置自定义 API Key' };
      if (!state.config.customBaseURL.trim()) return { ok: false, message: '请先配置自定义 Base URL' };
      if (!state.config.customModel.trim()) return { ok: false, message: '请先配置自定义模型名' };
    }
    return { ok: true };
  }

  function openSettings() {
    const old = document.getElementById(OVERLAY_ID);
    if (old) old.remove();

    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;

    const panel = document.createElement('div');
    panel.className = 'yyt-panel';

    panel.innerHTML = renderSettingsHTML();
    overlay.appendChild(panel);
    const mount = document.body || document.documentElement;
    if (!mount) return;
    mount.appendChild(overlay);

    bindSettingsEvents(overlay, panel);
  }

  function renderSettingsHTML() {
    const allPrompts = getAllPrompts();
    const promptOptions = allPrompts
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.builtin ? '（内置）' : ''}</option>`)
      .join('');

    const customPromptRows = (state.config.prompts || [])
      .map(
        (p) => `
      <div class="yyt-row" data-prompt-id="${escapeHtml(p.id)}">
        <input class="yyt-input" data-edit-name="${escapeHtml(p.id)}" value="${escapeHtml(p.name)}" />
        <textarea class="yyt-textarea" data-edit-content="${escapeHtml(p.id)}">${escapeHtml(p.content)}</textarea>
        <div class="yyt-inline-actions">
          <button type="button" class="yyt-btn yyt-save-prompt" data-save-prompt="${escapeHtml(p.id)}">保存</button>
          <button type="button" class="yyt-btn danger yyt-delete-prompt" data-delete-prompt="${escapeHtml(p.id)}">删除</button>
        </div>
      </div>`
      )
      .join('');

    return `
      <div class="yyt-header">
        <div>
          <h3>意译</h3>
          <p class="yyt-subtitle">留白优先，专注阅读。</p>
        </div>
        <button type="button" class="yyt-close" data-action="close">×</button>
      </div>
      <div class="yyt-body">
        <details class="yyt-details" open>
          <summary><span class="yyt-section-kicker">Access</span><span class="yyt-section-title">服务接入</span></summary>
          <div class="yyt-details-body">
            <label class="yyt-label">提供商</label>
            <select class="yyt-select" id="yyt-provider">
              <option value="deepseek">DeepSeek 官方</option>
              <option value="custom">自定义 OpenAI 兼容</option>
            </select>

            <div id="yyt-deepseek-area">
              <label class="yyt-label">DeepSeek API Key</label>
              <input class="yyt-input" id="yyt-deepseek-key" type="password" placeholder="sk-..." value="${escapeHtml(state.config.deepseekApiKey)}" />
              <label class="yyt-label">DeepSeek Base URL</label>
              <input class="yyt-input" id="yyt-deepseek-base" value="${escapeHtml(state.config.deepseekBaseURL)}" />
              <label class="yyt-label">DeepSeek 模型</label>
              <select class="yyt-select" id="yyt-deepseek-model">
                <option value="deepseek-chat">V4 (deepseek-chat)</option>
                <option value="deepseek-reasoner">R1 (deepseek-reasoner)</option>
              </select>
            </div>

            <div id="yyt-custom-area">
              <label class="yyt-label">自定义 Base URL</label>
              <input class="yyt-input" id="yyt-custom-base" placeholder="https://example.com/v1" value="${escapeHtml(state.config.customBaseURL)}" />
              <label class="yyt-label">自定义 API Key</label>
              <input class="yyt-input" id="yyt-custom-key" type="password" value="${escapeHtml(state.config.customApiKey)}" />
              <label class="yyt-label">自定义模型</label>
              <input class="yyt-input" id="yyt-custom-model" placeholder="gpt-4.1-mini" value="${escapeHtml(state.config.customModel)}" />
              <label class="yyt-label">额外请求头(JSON，可选)</label>
              <textarea class="yyt-textarea" id="yyt-custom-headers" placeholder='{"X-Client":"yy"}'>${escapeHtml(state.config.customExtraHeaders)}</textarea>
            </div>
          </div>
        </details>

        <details class="yyt-details">
          <summary><span class="yyt-section-kicker">Reading</span><span class="yyt-section-title">翻译偏好</span></summary>
          <div class="yyt-details-body">
            <label class="yyt-label">翻译模式</label>
            <select class="yyt-select" id="yyt-mode">
              <option value="replace">原文替换</option>
              <option value="bilingual">双语翻译（原文下方）</option>
            </select>

            <label class="yyt-label">翻译范围</label>
            <select class="yyt-select" id="yyt-scope">
              <option value="smart-main">智能正文区域</option>
              <option value="whole-page">整页可见文本</option>
            </select>

            <label class="yyt-label">目标语言</label>
            <input class="yyt-input" id="yyt-target-lang" value="${escapeHtml(state.config.targetLang)}" />

            <label class="yyt-label">Prompt 选择</label>
            <select class="yyt-select" id="yyt-prompt-id">${promptOptions}</select>
          </div>
        </details>

        <details class="yyt-details">
          <summary><span class="yyt-section-kicker">Rhythm</span><span class="yyt-section-title">运行节奏</span></summary>
          <div class="yyt-details-body">
            <div class="yyt-grid2">
              <div>
                <label class="yyt-label">超时(ms)</label>
                <input class="yyt-input" id="yyt-timeout" type="number" min="3000" max="120000" step="1000" value="${escapeHtml(String(state.config.timeoutMs))}" />
              </div>
              <div>
                <label class="yyt-label">重试次数</label>
                <input class="yyt-input" id="yyt-retries" type="number" min="0" max="5" step="1" value="${escapeHtml(String(state.config.retries))}" />
              </div>
            </div>

            <div class="yyt-grid2">
              <div>
                <label class="yyt-label">并发数</label>
                <input class="yyt-input" id="yyt-concurrency" type="number" min="1" max="6" step="1" value="${escapeHtml(String(state.config.concurrency))}" />
              </div>
              <div>
                <label class="yyt-label">长按毫秒</label>
                <input class="yyt-input" id="yyt-long-press" type="number" min="250" max="1200" step="10" value="${escapeHtml(String(state.config.longPressMs))}" />
              </div>
            </div>
          </div>
        </details>

        <details class="yyt-details">
          <summary><span class="yyt-section-kicker">Custom</span><span class="yyt-section-title">自定义 Prompt</span></summary>
          <div class="yyt-details-body">
            <label class="yyt-label">新 Prompt 名称</label>
            <input class="yyt-input" id="yyt-new-prompt-name" placeholder="例如：学术论文翻译" />
            <label class="yyt-label">新 Prompt 内容</label>
            <textarea class="yyt-textarea" id="yyt-new-prompt-content" placeholder="支持 {targetLang} 变量"></textarea>
            <div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="yyt-btn" id="yyt-add-prompt">添加 Prompt</button></div>
            ${customPromptRows || '<p class="yyt-empty">暂无自定义 Prompt</p>'}
          </div>
        </details>
      </div>
      <div class="yyt-footer">
        <button type="button" class="yyt-btn muted" data-action="reset">恢复页面</button>
        <button type="button" class="yyt-btn primary" data-action="save">保存</button>
      </div>
    `;
  }

  function bindSettingsEvents(overlay, panel) {
    const provider = panel.querySelector('#yyt-provider');
    const deepseekArea = panel.querySelector('#yyt-deepseek-area');
    const customArea = panel.querySelector('#yyt-custom-area');
    const mode = panel.querySelector('#yyt-mode');
    const scope = panel.querySelector('#yyt-scope');
    const promptSelect = panel.querySelector('#yyt-prompt-id');

    provider.value = state.config.provider;
    mode.value = state.config.mode;
    scope.value = state.config.scope;
    promptSelect.value = state.config.promptId;
    panel.querySelector('#yyt-deepseek-model').value = state.config.deepseekModel;

    const syncProvider = () => {
      const isDeepseek = provider.value === 'deepseek';
      deepseekArea.style.display = isDeepseek ? 'block' : 'none';
      customArea.style.display = isDeepseek ? 'none' : 'block';
    };
    syncProvider();

    provider.addEventListener('change', syncProvider);

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) overlay.remove();
    });

    panel.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;

      const action = target.getAttribute('data-action');
      if (action === 'close') {
        overlay.remove();
        return;
      }
      if (action === 'reset') {
        resetPage();
        return;
      }
      if (action === 'save') {
        const next = readConfigFromPanel(panel);
        state.config = sanitizeConfig(next);
        saveConfig(state.config);
        overlay.remove();
        return;
      }

      const deletePromptId = target.getAttribute('data-delete-prompt');
      if (deletePromptId) {
        state.config.prompts = (state.config.prompts || []).filter((p) => p.id !== deletePromptId);
        if (state.config.promptId === deletePromptId) state.config.promptId = 'builtin-general';
        openSettings();
        return;
      }

      const savePromptId = target.getAttribute('data-save-prompt');
      if (savePromptId) {
        const nameEl = panel.querySelector(`[data-edit-name="${cssEscape(savePromptId)}"]`);
        const contentEl = panel.querySelector(`[data-edit-content="${cssEscape(savePromptId)}"]`);
        const name = normalizedText(nameEl ? nameEl.value : '');
        const content = String(contentEl ? contentEl.value : '').trim();
        state.config.prompts = (state.config.prompts || []).map((p) => {
          if (p.id !== savePromptId) return p;
          return {
            ...p,
            name: name || p.name,
            content: content || p.content
          };
        });
        openSettings();
      }
    });

    const addBtn = panel.querySelector('#yyt-add-prompt');
    if (addBtn) {
      addBtn.addEventListener('click', () => {
        const name = normalizedText(panel.querySelector('#yyt-new-prompt-name').value);
        const content = String(panel.querySelector('#yyt-new-prompt-content').value || '').trim();
        if (!name || !content) {
          return;
        }
        const prompt = {
          id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          content,
          builtin: false
        };
        state.config.prompts = [...(state.config.prompts || []), prompt];
        state.config.promptId = prompt.id;
        openSettings();
      });
    }

    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') overlay.remove();
    });
  }

  function readConfigFromPanel(panel) {
    return {
      ...state.config,
      provider: panel.querySelector('#yyt-provider').value,
      deepseekApiKey: panel.querySelector('#yyt-deepseek-key').value.trim(),
      deepseekBaseURL: panel.querySelector('#yyt-deepseek-base').value.trim(),
      deepseekModel: panel.querySelector('#yyt-deepseek-model').value,
      customBaseURL: panel.querySelector('#yyt-custom-base').value.trim(),
      customApiKey: panel.querySelector('#yyt-custom-key').value.trim(),
      customModel: panel.querySelector('#yyt-custom-model').value.trim(),
      customExtraHeaders: panel.querySelector('#yyt-custom-headers').value.trim(),
      mode: panel.querySelector('#yyt-mode').value,
      scope: panel.querySelector('#yyt-scope').value,
      targetLang: panel.querySelector('#yyt-target-lang').value.trim(),
      promptId: panel.querySelector('#yyt-prompt-id').value,
      timeoutMs: Number(panel.querySelector('#yyt-timeout').value),
      retries: Number(panel.querySelector('#yyt-retries').value),
      concurrency: Number(panel.querySelector('#yyt-concurrency').value),
      longPressMs: Number(panel.querySelector('#yyt-long-press').value)
    };
  }

  async function runWithConcurrency(items, concurrency, worker) {
    const queue = Array.from(items);
    const workers = [];

    for (let i = 0; i < Math.min(concurrency, queue.length); i += 1) {
      workers.push(
        (async () => {
          while (queue.length) {
            const item = queue.shift();
            if (!item) return;
            await worker(item);
          }
        })()
      );
    }

    await Promise.all(workers);
  }

  function httpPostJson(url, body, headers, timeoutMs) {
    if (!url) return Promise.reject(new Error('Missing endpoint URL'));

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url,
          headers,
          timeout: timeoutMs,
          data: JSON.stringify(body),
          onload: (res) => {
            if (res.status < 200 || res.status >= 300) {
              const msg = formatHttpError(res.status, res.responseText);
              reject(new Error(msg));
              return;
            }
            try {
              resolve(JSON.parse(res.responseText));
            } catch (_) {
              reject(new Error('API 返回非 JSON')); 
            }
          },
          ontimeout: () => reject(new Error('请求超时')),
          onerror: () => reject(new Error('网络请求失败'))
        });
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    })
      .then(async (res) => {
        const text = await res.text();
        if (!res.ok) throw new Error(formatHttpError(res.status, text));
        return JSON.parse(text);
      })
      .finally(() => clearTimeout(timer));
  }

  function formatHttpError(status, rawText) {
    const txt = String(rawText || '');
    const snippet = txt.slice(0, 180).replace(/\s+/g, ' ').trim();
    if (status === 401) return '鉴权失败(401)：请检查 API Key';
    if (status === 429) return '请求过多(429)：可能触发限流';
    return `请求失败(${status})${snippet ? `：${snippet}` : ''}`;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      :root {
        --yyt-bg: #ffffff;
        --yyt-surface: #ffffff;
        --yyt-panel: #ffffff;
        --yyt-text: #2c2c2c;
        --yyt-muted: #999;
        --yyt-accent: #2c2c2c;
        --yyt-border: #f0f0f0;
        --yyt-danger: #c86464;
        --yyt-shadow: 0 2px 20px rgba(0,0,0,.04);
      }
      #${BTN_ID} {
        --yyt-fill: 0%;
        position: fixed;
        right: 22px;
        bottom: 22px;
        width: 62px;
        height: 62px;
        border: 1px solid rgba(255, 255, 255, .5);
        border-radius: 999px;
        background: rgba(255, 255, 255, .48);
        color: var(--yyt-text);
        cursor: grab;
        z-index: 2147483000;
        box-shadow: 0 4px 24px rgba(0, 0, 0, .06), inset 0 1px 0 rgba(255, 255, 255, .6);
        transition: background .3s ease, border-color .3s ease, box-shadow .3s ease;
        user-select: none;
        touch-action: none;
        overflow: hidden;
        backdrop-filter: blur(20px) saturate(1.2);
        -webkit-backdrop-filter: blur(20px) saturate(1.2);
      }
      #${BTN_ID}:hover {
        background: rgba(255, 255, 255, .6);
        border-color: rgba(255, 255, 255, .7);
        box-shadow: 0 4px 28px rgba(0, 0, 0, .08), inset 0 1px 0 rgba(255, 255, 255, .7);
      }
      #${BTN_ID} .yyt-fab-core {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      #${BTN_ID} .yyt-fab-reservoir {
        position: absolute;
        inset: 5px;
        border-radius: 999px;
        background: rgba(255, 255, 255, .15);
        overflow: hidden;
      }
      #${BTN_ID} .yyt-fab-water {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: var(--yyt-fill);
        background: rgba(255, 255, 255, .35);
        transition: height .6s cubic-bezier(.22,.61,.36,1);
      }
      #${BTN_ID} .yyt-fab-wave {
        position: absolute;
        left: -28%;
        width: 156%;
        height: 18px;
        bottom: calc(var(--yyt-fill) - 9px);
        border-radius: 45%;
        background: rgba(255, 255, 255, .5);
        opacity: 0;
        transform-origin: center;
      }
      #${BTN_ID} .yyt-fab-label {
        position: relative;
        z-index: 2;
        font-size: 18px;
        font-weight: 500;
        letter-spacing: .18em;
        text-indent: .18em;
        color: rgba(0, 0, 0, .55);
        transition: color .3s ease;
      }
      #${BTN_ID}.busy .yyt-fab-wave {
        opacity: 1;
        animation: yytWave 3.2s linear infinite;
      }
      #${BTN_ID}.busy {
        background: rgba(255, 255, 255, .45);
      }
      #${BTN_ID}.dragging {
        cursor: grabbing;
        transition: none;
      }
      #${BTN_ID}.done {
        background: rgba(255, 255, 255, .72);
        border-color: rgba(255, 255, 255, .8);
        box-shadow: 0 4px 28px rgba(0, 0, 0, .08), inset 0 1px 0 rgba(255, 255, 255, .85);
      }
      #${BTN_ID}.done .yyt-fab-label {
        color: rgba(0, 0, 0, .75);
        font-weight: 600;
      }
      @keyframes yytWave {
        0% { transform: translateX(0) rotate(0deg); }
        100% { transform: translateX(6%) rotate(360deg); }
      }
      #${OVERLAY_ID} {
        position: fixed;
        inset: 0;
        background: rgba(255, 255, 255, .88);
        backdrop-filter: blur(16px);
        z-index: 2147483400;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
      }
      #${OVERLAY_ID} .yyt-panel {
        width: min(640px, 96vw);
        max-height: 92vh;
        background: var(--yyt-panel);
        border: none;
        border-radius: 16px;
        box-shadow: var(--yyt-shadow);
        color: var(--yyt-text);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      #${OVERLAY_ID} .yyt-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        padding: 32px 32px 24px;
        background: transparent;
      }
      #${OVERLAY_ID} .yyt-header h3 {
        margin: 0;
        font-size: 20px;
        font-weight: 600;
        letter-spacing: .06em;
        color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-subtitle {
        margin: 6px 0 0;
        color: var(--yyt-muted);
        font-size: 12px;
        letter-spacing: .08em;
      }
      #${OVERLAY_ID} .yyt-close {
        border: none;
        width: 36px;
        height: 36px;
        border-radius: 999px;
        background: transparent;
        color: var(--yyt-muted);
        cursor: pointer;
        font-size: 20px;
        line-height: 1;
        transition: color .18s ease;
      }
      #${OVERLAY_ID} .yyt-close:hover {
        color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-body {
        overflow: auto;
        padding: 0 32px 32px;
      }
      #${OVERLAY_ID} .yyt-section-kicker {
        display: block;
        color: var(--yyt-muted);
        font-size: 10px;
        letter-spacing: .16em;
        text-transform: uppercase;
        margin-bottom: 2px;
      }
      #${OVERLAY_ID} .yyt-section-title {
        display: block;
        font-size: 15px;
        font-weight: 600;
        color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-label {
        display: block;
        margin: 18px 0 6px;
        color: var(--yyt-muted);
        font-size: 11px;
        font-weight: 500;
        letter-spacing: .06em;
      }
      #${OVERLAY_ID} .yyt-input,
      #${OVERLAY_ID} .yyt-select {
        width: 100%;
        border: none;
        border-bottom: 1px solid var(--yyt-border);
        border-radius: 0;
        background: transparent;
        color: var(--yyt-text);
        font-size: 14px;
        line-height: 1.6;
        padding: 8px 0;
        box-sizing: border-box;
        transition: border-color .18s ease;
      }
      #${OVERLAY_ID} .yyt-select {
        appearance: none;
        -webkit-appearance: none;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5L6 7.5L9 4.5' fill='none' stroke='%23999' stroke-width='1.2'/%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 0 center;
        padding-right: 16px;
      }
      #${OVERLAY_ID} .yyt-textarea {
        width: 100%;
        border: 1px solid var(--yyt-border);
        border-radius: 8px;
        background: #fff;
        color: var(--yyt-text);
        font-size: 14px;
        line-height: 1.6;
        padding: 10px 12px;
        box-sizing: border-box;
        min-height: 100px;
        resize: vertical;
        transition: border-color .18s ease;
      }
      #${OVERLAY_ID} .yyt-input:focus,
      #${OVERLAY_ID} .yyt-select:focus {
        outline: none;
        border-bottom-color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-textarea:focus {
        outline: none;
        border-color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-grid2 {
        margin-top: 4px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 14px;
      }
      #${OVERLAY_ID} .yyt-footer {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
        padding: 20px 32px 28px;
        background: transparent;
      }
      #${OVERLAY_ID} .yyt-btn {
        border: 1px solid var(--yyt-border);
        border-radius: 8px;
        background: #fff;
        color: var(--yyt-text);
        font-size: 13px;
        font-weight: 500;
        padding: 9px 18px;
        cursor: pointer;
        transition: border-color .18s ease, background .18s ease;
      }
      #${OVERLAY_ID} .yyt-btn:hover {
        border-color: #ddd;
      }
      #${OVERLAY_ID} .yyt-btn.primary {
        background: var(--yyt-text);
        color: #fff;
        border-color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-btn.primary:hover {
        background: #1a1a1a;
        border-color: #1a1a1a;
      }
      #${OVERLAY_ID} .yyt-btn.muted {
        border-color: var(--yyt-border);
        background: transparent;
        color: var(--yyt-muted);
      }
      #${OVERLAY_ID} .yyt-btn.muted:hover {
        color: var(--yyt-text);
      }
      #${OVERLAY_ID} .yyt-btn.danger {
        border-color: #f0dede;
        background: transparent;
        color: #b65d5d;
      }
      #${OVERLAY_ID} .yyt-inline-actions {
        margin-top: 10px;
        display: flex;
        gap: 8px;
      }
      #${OVERLAY_ID} .yyt-details {
        border: none;
        border-bottom: 1px solid var(--yyt-border);
        background: transparent;
      }
      #${OVERLAY_ID} .yyt-details:last-of-type {
        border-bottom: none;
      }
      #${OVERLAY_ID} .yyt-details summary {
        cursor: pointer;
        padding: 18px 0;
        list-style: none;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        user-select: none;
      }
      #${OVERLAY_ID} .yyt-details summary::-webkit-details-marker {
        display: none;
      }
      #${OVERLAY_ID} .yyt-details summary::after {
        content: '+';
        font-size: 18px;
        font-weight: 300;
        color: var(--yyt-muted);
        transition: transform .2s ease;
      }
      #${OVERLAY_ID} .yyt-details[open] summary::after {
        content: '−';
      }
      #${OVERLAY_ID} .yyt-details-body {
        padding: 0 0 20px;
        animation: yytFadeIn .2s ease;
      }
      @keyframes yytFadeIn {
        from { opacity: 0; transform: translateY(-4px); }
        to { opacity: 1; transform: translateY(0); }
      }
      #${OVERLAY_ID} .yyt-empty {
        font-size: 13px;
        color: var(--yyt-muted);
      }
      #${OVERLAY_ID} .yyt-row + .yyt-row {
        margin-top: 18px;
        padding-top: 18px;
        border-top: 1px dashed var(--yyt-border);
      }
      .${TRANSLATION_CLASS} {
        margin: 10px 0 14px;
        padding: 12px 14px;
        border: 1px solid #eceff1;
        border-left: 2px solid #d7dfe4;
        background: linear-gradient(180deg, rgba(255,255,255,0.98), rgba(249,250,250,0.98));
        color: #2d363c;
        border-radius: 12px;
        font-size: .98em;
        line-height: 1.72;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .${TRANSLATION_CLASS} a {
        color: inherit;
        text-decoration: underline;
        text-decoration-color: rgba(123, 146, 160, .7);
        text-underline-offset: .14em;
      }
      .${TRANSLATION_CLASS} :is(strong,b) {
        font-weight: 650;
      }
      .${TRANSLATION_CLASS} :is(em,i) {
        font-style: italic;
      }
      .${TRANSLATION_CLASS} :is(del,s) {
        text-decoration-color: rgba(125, 137, 145, .72);
      }
      .${TRANSLATION_CLASS} u {
        text-decoration-color: rgba(135, 152, 163, .72);
        text-underline-offset: .12em;
      }
      .${TRANSLATION_CLASS} mark {
        background: rgba(255, 243, 176, .72);
        color: inherit;
        border-radius: .22em;
        padding: 0 .16em;
      }
      .${TRANSLATION_CLASS} sup,
      .${TRANSLATION_CLASS} sub {
        font-size: .75em;
        line-height: 0;
      }
      .${TRANSLATION_CLASS} code {
        padding: .12em .34em;
        border-radius: 6px;
        background: rgba(241, 244, 246, .96);
        font-size: .92em;
      }
      .${TRANSLATION_CLASS} :is(ul,ol,blockquote,pre,table) {
        margin-top: .42em;
        margin-bottom: .42em;
      }
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h1"],
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h2"],
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h3"],
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h4"],
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h5"],
      .${TRANSLATION_CLASS}[data-yyt-source-tag="h6"] {
        margin-top: 6px;
        padding: 8px 10px;
        border-radius: 10px;
        font-size: .72em;
        line-height: 1.5;
        background: linear-gradient(180deg, rgba(252,253,253,0.98), rgba(248,249,250,0.98));
      }
      .${TRANSLATION_CLASS}[data-yyt-source-tag="blockquote"] {
        margin-top: 8px;
        padding: 10px 12px;
        border-left-width: 3px;
        background: linear-gradient(180deg, rgba(250,251,252,0.98), rgba(246,248,249,0.98));
      }
      .${TRANSLATION_CLASS}[data-yyt-source-tag="figcaption"] {
        margin-top: 6px;
        padding: 8px 10px;
        font-size: .92em;
        line-height: 1.58;
      }
      li > .${TRANSLATION_CLASS}[data-yyt-list-translation="1"] {
        margin: 6px 0 4px;
        padding: 8px 12px;
        border-radius: 10px;
        font-size: .95em;
        line-height: 1.66;
        background: linear-gradient(180deg, rgba(251,252,253,0.98), rgba(247,249,250,0.98));
      }
      li > .${TRANSLATION_CLASS}[data-yyt-list-translation="1"] + ul,
      li > .${TRANSLATION_CLASS}[data-yyt-list-translation="1"] + ol {
        margin-top: 6px;
      }
      td > .${TRANSLATION_CLASS}[data-yyt-table-translation="1"],
      th > .${TRANSLATION_CLASS}[data-yyt-table-translation="1"] {
        margin: 4px 0 0;
        padding: 5px 8px;
        border-width: 1px;
        border-left-width: 2px;
        border-radius: 8px;
        font-size: .86em;
        line-height: 1.46;
        background: linear-gradient(180deg, rgba(252,253,254,0.96), rgba(248,250,251,0.96));
        box-shadow: none;
      }
      th > .${TRANSLATION_CLASS}[data-yyt-table-translation="1"] {
        font-weight: 500;
      }
      td > .${TRANSLATION_CLASS}[data-yyt-table-translation="1"] :is(p,ul,ol,blockquote),
      th > .${TRANSLATION_CLASS}[data-yyt-table-translation="1"] :is(p,ul,ol,blockquote) {
        margin-top: .3em;
        margin-bottom: .3em;
      }
      #yyt-toast {
        position: fixed;
        left: 50%;
        bottom: 96px;
        transform: translateX(-50%);
        background: rgba(255, 255, 255, .94);
        color: #283137;
        border: 1px solid rgba(17,24,28,.08);
        padding: 11px 16px;
        border-radius: 999px;
        font-size: 13px;
        z-index: 2147483500;
        box-shadow: 0 10px 28px rgba(17,24,28,.12);
        max-width: min(84vw, 720px);
        text-align: center;
      }
      @media (max-width: 640px) {
        #${BTN_ID} {
          width: 56px;
          height: 56px;
          right: 16px;
          bottom: 16px;
        }
        #${OVERLAY_ID} {
          align-items: flex-end;
          padding: 0;
        }
        #${OVERLAY_ID} .yyt-panel {
          width: 100vw;
          max-height: 90vh;
          border-radius: 16px 16px 0 0;
          box-shadow: 0 -2px 20px rgba(0,0,0,.06);
        }
        #${OVERLAY_ID} .yyt-grid2 {
          grid-template-columns: 1fr;
        }
        #${OVERLAY_ID} .yyt-header,
        #${OVERLAY_ID} .yyt-body,
        #${OVERLAY_ID} .yyt-footer {
          padding-left: 20px;
          padding-right: 20px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function showToast(message, duration = 2200) {
    let node = document.getElementById('yyt-toast');
    if (!node) {
      node = document.createElement('div');
      node.id = 'yyt-toast';
      const mount = document.body || document.documentElement;
      if (!mount) return;
      mount.appendChild(node);
    }
    node.textContent = String(message || '');
    node.style.display = 'block';

    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (node) node.style.display = 'none';
    }, duration);
  }

  function escapeHtml(value) {
    return String(value || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function hashString(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash +=
        (hash << 1) +
        (hash << 4) +
        (hash << 7) +
        (hash << 8) +
        (hash << 24);
    }
    return (hash >>> 0).toString(36);
  }
})();
