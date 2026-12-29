import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const core = require('../src/core.js');

test('exact deficit calculation & percentage formatting matches user example 缺少345字（12%）', () => {
  const draft = '文'.repeat(2530);
  const res = core.analyzeBodyWordCount(draft, {
    targetMode: 'range',
    minChars: 2875,
    maxChars: 3200,
    countMode: 'non_whitespace',
  });

  assert.equal(res.passed, false);
  assert.equal(res.status, 'too_short');
  assert.equal(res.count, 2530);
  assert.equal(res.diff, 345);
  assert.equal(res.percent, 12);
  assert.equal(res.deltaText, '缺少345字（12%）');
});

test('excess calculation & decimal percentage formatting', () => {
  const draft = '字'.repeat(3370);
  const res = core.analyzeBodyWordCount(draft, {
    targetMode: 'range',
    minChars: 2000,
    maxChars: 3000,
    countMode: 'non_whitespace',
  });

  assert.equal(res.passed, false);
  assert.equal(res.status, 'too_long');
  assert.equal(res.diff, 370);
  assert.equal(res.percent, 12.3);
  assert.equal(res.deltaText, '超出370字（12.3%）');
});

test('pass case within range', () => {
  const draft = '春'.repeat(2500);
  const res = core.analyzeBodyWordCount(draft, {
    targetMode: 'range',
    minChars: 2000,
    maxChars: 3000,
  });

  assert.equal(res.passed, true);
  assert.equal(res.status, 'pass');
  assert.equal(res.diff, 0);
  assert.match(res.deltaText, /符合要求/);
  assert.match(res.deltaText, /高于下限 500 字/);
  assert.match(res.deltaText, /低于上限 500 字/);
});

test('target + tolerance mode computes bounds and center target note', () => {
  const draft = '风'.repeat(2400);
  const res = core.analyzeBodyWordCount(draft, {
    targetMode: 'target',
    targetChars: 3000,
    tolerancePercent: 10, // 2700 ~ 3300
  });

  assert.equal(res.bounds.min, 2700);
  assert.equal(res.bounds.max, 3300);
  assert.equal(res.passed, false);
  assert.equal(res.diff, 300);
  assert.equal(res.deltaText, '缺少300字（11.1%）');
  assert.match(res.targetDeltaNote, /距中心目标 3000 字少 600 字（20%）/);
});

test('strips thinking/status/code blocks/HTML comments and extracts bodyTag safely', () => {
  const raw = `
<thinking>
我要检查一下正文结构，比如在 <content>这段不应该被提取</content> 里写剧情。
</thinking>
<!-- 注释不应该被计入 -->
<content>
# 第一章
**夜色**渐深，雨声敲打着[窗棂](https://example.com)。
\`\`\`html
<div class="status-bar">HP: 100/100</div>
\`\`\`
<status>体力: 80</status>
</content>
<UpdateVariable>_.set('好感', 10)</UpdateVariable>
`;

  const res = core.analyzeBodyWordCount(raw, {
    bodyTag: 'content',
    stripMarkdown: true,
    stripCodeBlocks: true,
    countMode: 'non_whitespace',
    minChars: 10,
    maxChars: 100,
  });

  assert.equal(res.usedBodyTag, true);
  assert.equal(res.cleanedText, '第一章\n夜色渐深，雨声敲打着窗棂。');
  assert.equal(res.count, 16); // 第一章(3) + 夜色渐深，雨声敲打着窗棂。(13)
  assert.equal(res.passed, true);
});

test('counting modes handle CJK, English words, numbers, punctuation, and emoji accurately', () => {
  const sample = '你好，world 2026! 😀';

  const nonWsWithPunct = core.analyzeBodyWordCount(sample, {
    countMode: 'non_whitespace',
    excludePunctuation: false,
    minChars: 1,
    maxChars: 100,
  });
  // 你好，world2026!😀 => 2+1+5+4+1+1 = 14 Unicode code points
  assert.equal(nonWsWithPunct.count, 14);

  const nonWsNoPunct = core.analyzeBodyWordCount(sample, {
    countMode: 'non_whitespace',
    excludePunctuation: true,
    minChars: 1,
    maxChars: 100,
  });
  // 你好world2026 => 2+5+4 = 11 (emoji \p{S} and punctuation \p{P} stripped)
  assert.equal(nonWsNoPunct.count, 11);

  const wordStyleNoPunct = core.analyzeBodyWordCount(sample, {
    countMode: 'word_style',
    excludePunctuation: true,
    minChars: 1,
    maxChars: 100,
  });
  // 你(1) 好(1) world(1) 2026(1) = 4
  assert.equal(wordStyleNoPunct.count, 4);

  const cjkOnly = core.analyzeBodyWordCount(sample, {
    countMode: 'cjk_only',
    minChars: 1,
    maxChars: 100,
  });
  assert.equal(cjkOnly.count, 2);

  const allChars = core.analyzeBodyWordCount('a b\nc', {
    countMode: 'all_chars',
    minChars: 1,
    maxChars: 100,
  });
  assert.equal(allChars.count, 5);
});

test('custom exclude regexes remove custom status blocks', () => {
  const raw = '正文一二三四五。【状态栏】HP:100 MP:50【/状态栏】正文六七八九十。';
  const res = core.analyzeBodyWordCount(raw, {
    customExcludeRegexes: '/【状态栏】[\\s\\S]*?【\\/状态栏】/g',
    countMode: 'non_whitespace',
    minChars: 10,
    maxChars: 30,
  });
  assert.equal(res.cleanedText, '正文一二三四五。正文六七八九十。');
  assert.equal(res.count, 16);
});

test('buildToolResponse enforces retry before limit and stops calling tool at limit', () => {
  const cfg = { minChars: 2875, maxChars: 3200, maxCheckRounds: 3 };
  const analysis = core.analyzeBodyWordCount('字'.repeat(2530), cfg);

  const round1 = core.buildToolResponse(analysis, 1, cfg);
  assert.match(round1, /未达标（字数不足）/);
  assert.match(round1, /缺少345字（12%）/);
  assert.match(round1, /请勿直接输出正文给用户/);
  assert.match(round1, /再次将完整正文传入 check_body_word_count/);

  const round3 = core.buildToolResponse(analysis, 3, cfg);
  assert.match(round3, /已达最大自检次数/);
  assert.match(round3, /请不要再调用 check_body_word_count/);

  const passAnalysis = core.analyzeBodyWordCount('字'.repeat(3000), cfg);
  const passResp = core.buildToolResponse(passAnalysis, 2, cfg);
  assert.match(passResp, /已达标/);
  assert.match(passResp, /请现在直接向用户输出最终回复正文/);
});

test('findCleanupToolMessageIds deletes only adjacent exclusive word-count tool messages', () => {
  const chat = [
    { is_user: true, is_system: false, mes: '开场' },
    {
      is_user: false,
      is_system: true,
      mes: '',
      extra: { tool_invocations: [{ name: 'get_weather' }] },
    },
    {
      is_user: false,
      is_system: true,
      mes: '',
      extra: { tool_invocations: [{ name: core.TOOL_NAME }] },
    },
    {
      is_user: false,
      is_system: true,
      mes: '',
      extra: { tool_invocations: [{ name: core.TOOL_NAME }] },
    },
    { is_user: false, is_system: false, mes: '最终达标正文' },
  ];

  const ids = core.findCleanupToolMessageIds(chat, 4);
  assert.deepEqual(ids, [2, 3]);

  // Mixed tool message (word count + weather) must NOT be deleted
  chat[3].extra.tool_invocations.push({ name: 'get_weather' });
  const idsAfterMix = core.findCleanupToolMessageIds(chat, 4);
  assert.deepEqual(idsAfterMix, []);
});

test('bundled JSON package & script run end-to-end in simulated TavernHelper sandbox', async () => {
  const jsonPath = path.join(rootDir, 'dist', '酒馆助手脚本-AI正文字数检查工具.json');
  const pkg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

  assert.equal(pkg.type, 'script');
  assert.equal(pkg.name, 'AI正文字数检查工具');
  assert.equal(pkg.button.enabled, true);
  assert.deepEqual(pkg.button.buttons, [
    { name: '✨ 立即修正', visible: false },
    { name: '🔄 开关字数检查', visible: false },
    { name: '🔍 检测最新楼层', visible: false },
  ]);
  assert.equal(pkg.data.word_count_checker.autoRevise, false);
  assert.equal(pkg.data.word_count_checker.showFixNowButton, true);
  assert.equal(pkg.data.word_count_checker.showToggleButton, false);
  assert.equal(pkg.data.word_count_checker.showInspectButton, false);
  assert.equal(typeof pkg.content, 'string');

  // Build simulated SillyTavern + JS-Slash-Runner runtime
  const listeners = new Map();
  const registeredTools = new Map();
  const injectedPrompts = new Map();
  const toasts = [];
  let generateCallCount = 0;
  // Simulate upgrading from an older version where 📏 字数检查设置 was still in script buttons
  let scriptButtons = [
    { name: '📏 字数检查设置', visible: true },
    { name: '🔄 开关字数检查', visible: true },
    { name: '🔍 检测最新楼层', visible: true },
  ];
  let scriptVars = {
    word_count_checker: {
      enabled: true,
      workMode: 'tool_calling',
      targetMode: 'range',
      minChars: 2875,
      maxChars: 3200,
      maxCheckRounds: 3,
      toolHistoryPolicy: 'delete',
      showToolToast: true,
      showPostCheckToast: true,
      autoRevise: false,
      showFixNowButton: true,
      showToggleButton: false,
      showInspectButton: false,
    },
  };
  let pagehideCb = null;
  let globalExport = null;

  const chat = [{ is_user: true, is_system: false, mes: '请写一段 3000 字左右的故事' }];

  const stContext = {
    chat,
    is_send_press: false,
    isToolCallingSupported: () => true,
    registerFunctionTool: (def) => registeredTools.set(def.name, def),
    unregisterFunctionTool: (name) => registeredTools.delete(name),
  };

  const tavern_events = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_DELETED: 'message_deleted',
    GENERATION_STOPPED: 'generation_stopped',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_RECEIVED: 'message_received',
  };

  // Minimal DOM mock for #extensionsMenu (magic wand menu)
  const domById = new Map();
  function createMockEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      _id: '',
      get id() {
        return this._id;
      },
      set id(v) {
        if (this._id) domById.delete(this._id);
        this._id = v;
        if (v) domById.set(v, this);
      },
      className: '',
      innerHTML: '',
      title: '',
      style: {},
      attrs: {},
      children: [],
      parentNode: null,
      listeners: new Map(),
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (child._id) domById.set(child._id, child);
        return child;
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
          this.parentNode = null;
        }
        if (this._id) domById.delete(this._id);
      },
    };
    return el;
  }

  const extensionsMenu = createMockEl('div');
  extensionsMenu.id = 'extensionsMenu';

  const storage = new Map();
  const fakeWindow = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    document: {
      getElementById: (id) => domById.get(id) || null,
      createElement: (tag) => createMockEl(tag),
      removeEventListener: () => {},
    },
    SillyTavern: stContext,
  };
  fakeWindow.parent = fakeWindow;

  const emitEvent = async (evt, ...args) => {
    const arr = listeners.get(evt) || [];
    for (const fn of [...arr]) {
      await fn(...args);
    }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: fakeWindow,
    SillyTavern: stContext,
    tavern_events,
    builtin: { duringGenerating: () => stContext.is_send_press },
    toastr: {
      info: (m, t) => toasts.push({ level: 'info', m, t }),
      success: (m, t) => toasts.push({ level: 'success', m, t }),
      warning: (m, t) => toasts.push({ level: 'warning', m, t }),
      error: (m, t) => toasts.push({ level: 'error', m, t }),
    },
    $: (arg) => {
      if (typeof arg === 'function') {
        arg();
        return;
      }
      return {
        on: (ev, cb) => {
          if (ev === 'pagehide') pagehideCb = cb;
        },
      };
    },
    getScriptId: () => 'mock-script-id',
    getVariables: () => structuredClone(scriptVars),
    insertOrAssignVariables: async (obj) => {
      scriptVars = Object.assign({}, scriptVars, obj);
      return scriptVars;
    },
    replaceVariables: async (obj) => {
      scriptVars = obj;
      return scriptVars;
    },
    injectPrompts: (arr) => {
      for (const p of arr) injectedPrompts.set(p.id, p);
      return { uninject: () => arr.forEach((p) => injectedPrompts.delete(p.id)) };
    },
    uninjectPrompts: (ids) => {
      for (const id of ids) injectedPrompts.delete(id);
    },
    getScriptButtons: () => structuredClone(scriptButtons),
    replaceScriptButtons: (btns) => {
      scriptButtons = structuredClone(btns);
    },
    appendInexistentScriptButtons: (btns) => {
      for (const b of btns) {
        if (!scriptButtons.some((x) => x.name === b.name)) scriptButtons.push(structuredClone(b));
      }
    },
    getButtonEvent: (name) => `btn:${name}`,
    eventOn: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
      return {
        stop: () => {
          const list = listeners.get(evt) || [];
          listeners.set(
            evt,
            list.filter((item) => item !== fn),
          );
        },
      };
    },
    getLastMessageId: () => chat.length - 1,
    deleteChatMessages: async (ids) => {
      const sorted = [...ids].sort((a, b) => b - a);
      for (const id of sorted) {
        chat.splice(id, 1);
      }
    },
    setChatMessages: async (updates) => {
      for (const u of updates) {
        if (chat[u.message_id] && typeof u.message === 'string') {
          chat[u.message_id].mes = u.message;
        }
      }
    },
    generate: async () => {
      generateCallCount += 1;
      return '修'.repeat(3000);
    },
    initializeGlobal: (name, api) => {
      globalExport = { name, api };
    },
  };

  vm.runInNewContext(pkg.content, sandbox, { filename: 'word_count_checker.js' });

  // Verify initialization: settings moved into magic wand menu (#extensionsMenu), quick buttons synced to hidden
  assert.equal(registeredTools.has(core.TOOL_NAME), true);
  assert.equal(injectedPrompts.has(core.PROMPT_INJECT_ID), true);
  assert.equal(globalExport.name, 'WordCountChecker');

  const wandItem = domById.get('st-word-count-checker-wand-item');
  assert.ok(wandItem, '字数检查设置 should be mounted inside #extensionsMenu');
  assert.equal(wandItem.parentNode, extensionsMenu);
  assert.match(wandItem.className, /list-group-item/);
  assert.match(wandItem.innerHTML, /字数检查设置/);
  assert.deepEqual(scriptButtons, [
    { name: '✨ 立即修正', visible: false },
    { name: '🔄 开关字数检查', visible: false },
    { name: '🔍 检测最新楼层', visible: false },
  ]);

  // Verify toggling display switches updates script button visibility dynamically
  await globalExport.api.setConfig({ showToggleButton: true, showInspectButton: false });
  assert.deepEqual(scriptButtons, [
    { name: '✨ 立即修正', visible: false },
    { name: '🔄 开关字数检查', visible: true },
    { name: '🔍 检测最新楼层', visible: false },
  ]);

  await globalExport.api.setConfig({ showToggleButton: false, showInspectButton: false });

  const tool = registeredTools.get(core.TOOL_NAME);
  assert.equal(tool.stealth, false);
  assert.equal(tool.shouldRegister(), true);

  // Start generation (depth 0)
  await emitEvent(tavern_events.GENERATION_AFTER_COMMANDS, 'normal', { depth: 0 }, false);

  // Round 1: AI passes a draft short by 345 chars (12%)
  const res1 = await tool.action({ body_text: '月'.repeat(2530) });
  assert.match(res1, /缺少345字（12%）/);
  assert.match(res1, /第 1 \/ 3 次/);

  // SillyTavern pushes tool invocation system message and calls recursive Generate(depth: 1)
  chat.push({
    is_user: false,
    is_system: true,
    mes: '',
    extra: { tool_invocations: [{ name: core.TOOL_NAME }] },
  });
  await emitEvent(tavern_events.GENERATION_AFTER_COMMANDS, 'normal', { depth: 1 }, false);

  // Round 2: AI expands to 3010 chars -> PASS!
  const res2 = await tool.action({ body_text: '月'.repeat(3010) });
  assert.match(res2, /已达标/);
  assert.match(res2, /第 2 \/ 3 次/);

  chat.push({
    is_user: false,
    is_system: true,
    mes: '',
    extra: { tool_invocations: [{ name: core.TOOL_NAME }] },
  });

  // Final compliant assistant reply arrives
  chat.push({
    is_user: false,
    is_system: false,
    swipe_id: 0,
    mes: '<thinking>通过自检了</thinking>' + '月'.repeat(3010),
  });

  await emitEvent(tavern_events.GENERATION_ENDED);
  await new Promise((r) => setTimeout(r, 550));

  // Verify intermediate tool-call system messages were cleaned up and 立即修正 stays hidden
  assert.equal(chat.length, 2);
  assert.equal(scriptButtons[0].visible, false);
  assert.ok(toasts.some((t) => t.level === 'success' && t.m.includes('正文字数 3010 字') && t.m.includes('历经 2 次自检')));

  // Case A: autoRevise = false -> non-compliant reply does NOT auto-call generate(), pops up ✨ 立即修正!
  await globalExport.api.setConfig({ workMode: 'post_only', autoRevise: false, showFixNowButton: true });
  chat.push({ is_user: true, is_system: false, mes: '继续下一章' });
  await emitEvent(tavern_events.MESSAGE_SENT);
  chat.push({ is_user: false, is_system: false, swipe_id: 0, mes: '短'.repeat(2000) });

  await emitEvent(tavern_events.GENERATION_ENDED);
  await new Promise((r) => setTimeout(r, 550));

  assert.equal(generateCallCount, 0, 'should not auto-revise when autoRevise is false');
  assert.equal(scriptButtons[0].name, '✨ 立即修正');
  assert.equal(scriptButtons[0].visible, true, '✨ 立即修正 should pop up when reply fails');

  // Turning showFixNowButton off hides ✨ 立即修正 immediately; turning it back on restores it
  await globalExport.api.setConfig({ showFixNowButton: false });
  assert.equal(scriptButtons[0].visible, false);
  await globalExport.api.setConfig({ showFixNowButton: true });
  assert.equal(scriptButtons[0].visible, true);

  // Clicking ✨ 立即修正 runs manual 1-pass revision and hides button once passed
  await emitEvent('btn:✨ 立即修正');
  assert.equal(generateCallCount, 1);
  assert.equal(chat[chat.length - 1].mes.length, 3000);
  assert.equal(scriptButtons[0].visible, false, '✨ 立即修正 should auto-hide after passing');

  // Case B: autoRevise = true -> non-compliant reply automatically triggers revision in place!
  await globalExport.api.setConfig({ workMode: 'post_only', autoRevise: true, fallbackMaxRetries: 1 });
  chat.push({ is_user: true, is_system: false, mes: '再写一章' });
  await emitEvent(tavern_events.MESSAGE_SENT);
  chat.push({ is_user: false, is_system: false, swipe_id: 0, mes: '短'.repeat(1800) });

  await emitEvent(tavern_events.GENERATION_ENDED);
  await new Promise((r) => setTimeout(r, 550));

  assert.equal(generateCallCount, 2);
  assert.equal(chat[chat.length - 1].mes.length, 3000);
  assert.equal(scriptButtons[0].visible, false);
  assert.equal(injectedPrompts.has(core.PROMPT_INJECT_ID), true);

  // Verify pagehide teardown cleans tool registration, prompt injection, and magic wand menu item
  assert.equal(typeof pagehideCb, 'function');
  pagehideCb();
  assert.equal(registeredTools.has(core.TOOL_NAME), false);
  assert.equal(injectedPrompts.has(core.PROMPT_INJECT_ID), false);
  assert.equal(domById.has('st-word-count-checker-wand-item'), false);
  assert.equal(extensionsMenu.children.length, 0);
});
