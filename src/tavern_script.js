/**
 * SillyTavern 正文字数检查工具 - 酒馆助手运行时脚本模块
 * 依赖内联的 core.js 纯逻辑函数以及酒馆助手 (JS-Slash-Runner) 全局接口。
 */

const BTN_SETTINGS = '📏 字数检查设置';
const BTN_FIX_NOW = '✨ 立即修正';
const BTN_TOGGLE = '🔄 开关字数检查';
const BTN_INSPECT = '🔍 检测最新楼层';
const MODAL_OVERLAY_ID = 'st-word-count-checker-modal-overlay';
const MODAL_STYLE_ID = 'st-word-count-checker-modal-style';
const WAND_MENU_ITEM_ID = 'st-word-count-checker-wand-item';

let currentConfig = normalizeConfig(DEFAULT_CONFIG);
let isInternalRevisionRunning = false;
let pendingPostCheckTimer = null;
let wandMountTimer = null;
let wandMenuMounted = false;
let pendingFixTarget = null;
let lastProcessedMessageSig = '';
let registeredEventStops = [];
let modalKeydownHandler = null;

const turnState = {
  checkCount: 0,
  lastToolCallAt: 0,
  passedInTurn: false,
  lastAnalysis: null,
};

/**
 * 安全获取 SillyTavern 上下文对象（兼容酒馆助手直接代理与原生 getContext()）。
 */
function getStContext() {
  try {
    if (typeof SillyTavern !== 'undefined' && SillyTavern) {
      if (typeof SillyTavern.registerFunctionTool === 'function') {
        return SillyTavern;
      }
      if (typeof SillyTavern.getContext === 'function') {
        return SillyTavern.getContext();
      }
      return SillyTavern;
    }
  } catch (err) {
    console.warn('[字数检查工具] 读取 SillyTavern 上下文失败:', err);
  }
  try {
    if (window.parent && window.parent.SillyTavern) {
      if (typeof window.parent.SillyTavern.getContext === 'function') {
        return window.parent.SillyTavern.getContext();
      }
      return window.parent.SillyTavern;
    }
  } catch {
    // ignore cross-origin
  }
  return null;
}

/**
 * 获取主窗口（酒馆所在窗口）与主文档对象，用于在酒馆主界面挂载设置弹窗。
 */
function getHostWindow() {
  try {
    if (window.parent && window.parent.document) {
      return window.parent;
    }
  } catch {
    // ignore
  }
  return window;
}

/**
 * 安全弹出 Toast 通知。
 */
function notify(level, message, title = '正文字数检查') {
  try {
    if (typeof toastr !== 'undefined' && toastr && typeof toastr[level] === 'function') {
      toastr[level](message, title);
      return;
    }
    const hostWin = getHostWindow();
    if (hostWin && hostWin.toastr && typeof hostWin.toastr[level] === 'function') {
      hostWin.toastr[level](message, title);
      return;
    }
  } catch {
    // fallback to console
  }
  console.info(`[${title}][${level}] ${message}`);
}

/**
 * 检测当前酒馆是否已开启并支持 Function Calling。
 */
function checkFunctionCallingSupport() {
  const ctx = getStContext();
  if (!ctx) {
    return { supported: false, hasApi: false, reason: '未检测到 SillyTavern 上下文' };
  }
  const hasRegister = typeof ctx.registerFunctionTool === 'function';
  if (!hasRegister) {
    return { supported: false, hasApi: false, reason: '当前 SillyTavern 版本不支持 registerFunctionTool' };
  }
  if (typeof ctx.isToolCallingSupported === 'function') {
    const supported = Boolean(ctx.isToolCallingSupported());
    return {
      supported,
      hasApi: true,
      reason: supported
        ? '当前 API 支持且已启用函数调用'
        : '尚未启用函数调用，或当前 API / 预设不支持函数调用（请在 AI 响应配置中勾选“启用函数调用”）',
    };
  }
  return { supported: true, hasApi: true, reason: '已检测到 registerFunctionTool 接口' };
}

/**
 * 判断酒馆当前是否正处于生成中。
 */
function isCurrentlyGenerating() {
  try {
    if (typeof builtin !== 'undefined' && builtin && typeof builtin.duringGenerating === 'function') {
      return Boolean(builtin.duringGenerating());
    }
  } catch {
    // ignore
  }
  const ctx = getStContext();
  if (ctx && typeof ctx.is_send_press === 'boolean') {
    return ctx.is_send_press;
  }
  return false;
}

function getScriptVariableOption() {
  try {
    if (typeof getScriptId === 'function') {
      const id = getScriptId();
      if (id) return { type: 'script', script_id: id };
    }
  } catch {
    // ignore outside script context
  }
  return { type: 'script' };
}

/**
 * 从脚本变量 / localStorage 读取持久化配置。
 */
function loadConfig() {
  let stored = null;
  try {
    if (typeof getVariables === 'function') {
      const vars = getVariables(getScriptVariableOption());
      if (vars && vars.word_count_checker && typeof vars.word_count_checker === 'object') {
        stored = vars.word_count_checker;
      }
    }
  } catch {
    // fallback to localStorage
  }

  if (!stored) {
    try {
      const hostWin = getHostWindow();
      const raw = hostWin.localStorage.getItem(SCRIPT_STORAGE_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch {
      // ignore
    }
  }

  currentConfig = normalizeConfig(stored);
  return currentConfig;
}

/**
 * 将配置同时持久化到脚本变量（支持随脚本导出与变量管理器查看）与 localStorage。
 */
async function saveConfig(nextConfig) {
  currentConfig = normalizeConfig(nextConfig);
  const varOpt = getScriptVariableOption();

  try {
    if (typeof insertOrAssignVariables === 'function') {
      await insertOrAssignVariables({ word_count_checker: currentConfig }, varOpt);
    } else if (typeof replaceVariables === 'function' && typeof getVariables === 'function') {
      const vars = getVariables(varOpt) || {};
      vars.word_count_checker = currentConfig;
      await replaceVariables(vars, varOpt);
    }
  } catch (err) {
    console.warn('[字数检查工具] 写入脚本变量失败，已回退到 localStorage:', err);
  }

  try {
    const hostWin = getHostWindow();
    hostWin.localStorage.setItem(SCRIPT_STORAGE_KEY, JSON.stringify(currentConfig));
  } catch {
    // ignore
  }

  syncRuntimeIntegration();
  return currentConfig;
}

/**
 * 重置单轮自检状态。
 */
function resetTurnState() {
  turnState.checkCount = 0;
  turnState.lastToolCallAt = 0;
  turnState.passedInTurn = false;
  turnState.lastAnalysis = null;
}

/**
 * 注册或刷新 SillyTavern Function Calling 工具。
 */
function syncToolRegistration() {
  const ctx = getStContext();
  if (!ctx || typeof ctx.registerFunctionTool !== 'function') {
    return false;
  }

  try {
    if (typeof ctx.unregisterFunctionTool === 'function') {
      ctx.unregisterFunctionTool(TOOL_NAME);
    }
  } catch {
    // ignore if not previously registered
  }

  if (!currentConfig.enabled || currentConfig.workMode === 'post_only') {
    return true;
  }

  ctx.registerFunctionTool({
    name: TOOL_NAME,
    displayName: '正文字数检查',
    description: buildToolDescription(currentConfig),
    parameters: {
      $schema: 'http://json-schema.org/draft-04/schema#',
      type: 'object',
      properties: {
        body_text: {
          type: 'string',
          description:
            '待检查的完整正文草稿文本。必须传入完整的正文内容，不可留空、不可只传提纲、不可用省略号代替已写段落。',
        },
      },
      required: ['body_text'],
    },
    action: async (params) => {
      const bodyText = params && typeof params.body_text === 'string' ? params.body_text : '';
      if (!bodyText.trim()) {
        return [
          '【字数检查结果：参数无效】',
          '参数 `body_text` 为空。请把完整的正文草稿全文传入 `body_text` 后再调用本工具。',
        ].join('\n');
      }

      turnState.checkCount += 1;
      turnState.lastToolCallAt = Date.now();
      const round = turnState.checkCount;
      const analysis = analyzeBodyWordCount(bodyText, currentConfig);
      turnState.lastAnalysis = analysis;
      turnState.passedInTurn = analysis.passed;

      if (currentConfig.showToolToast) {
        if (analysis.passed) {
          notify(
            'success',
            `第 ${round} 次自检通过：${analysis.count} 字（目标 ${analysis.bounds.rangeLabel}），AI 即将输出正文`,
          );
        } else if (round >= currentConfig.maxCheckRounds) {
          notify(
            'info',
            `第 ${round}/${currentConfig.maxCheckRounds} 次自检：${analysis.count} 字（${analysis.deltaText}），已达上限，AI 将做最后调整后输出`,
          );
        } else {
          notify(
            'warning',
            `第 ${round}/${currentConfig.maxCheckRounds} 次自检：${analysis.count} 字｜${analysis.deltaText}，AI 正在调整...`,
          );
        }
      }

      console.info(
        `[字数检查工具] 第 ${round} 次自检 | 字数=${analysis.count} | 状态=${analysis.status} | 差距=${analysis.deltaText}`,
      );

      return buildToolResponse(analysis, round, currentConfig);
    },
    formatMessage: (params) => {
      if (!currentConfig.showToolToast) return '';
      const rawLen = params && typeof params.body_text === 'string' ? params.body_text.length : 0;
      return `正在执行第 ${turnState.checkCount + 1} 次正文字数自检（草稿约 ${rawLen} 字符）...`;
    },
    shouldRegister: () => currentConfig.enabled && currentConfig.workMode !== 'post_only' && !isInternalRevisionRunning,
    stealth: false,
  });

  return true;
}

/**
 * 同步注入给 AI 的系统提示词。
 */
function syncPromptInjection() {
  try {
    if (typeof uninjectPrompts === 'function') {
      uninjectPrompts([PROMPT_INJECT_ID]);
    }
  } catch {
    // ignore
  }

  if (!currentConfig.enabled || !currentConfig.autoInjectPrompt) {
    return;
  }

  try {
    if (typeof injectPrompts === 'function') {
      injectPrompts([
        {
          id: PROMPT_INJECT_ID,
          position: 'in_chat',
          depth: currentConfig.injectDepth,
          role: currentConfig.injectRole,
          content: buildInjectedPrompt(currentConfig),
          should_scan: false,
        },
      ]);
    }
  } catch (err) {
    console.warn('[字数检查工具] 注入提示词失败:', err);
  }
}

/**
 * 一次性同步工具注册、提示词注入、待修正状态、脚本快捷按钮显示与魔法棒菜单状态。
 */
function syncRuntimeIntegration() {
  syncToolRegistration();
  syncPromptInjection();
  refreshPendingFixTargetFromLatest();
  syncScriptButtons();
  updateWandMenuItemState();
}

/**
 * 判断当前是否处于本工具引发的递归工具续写调用中。
 */
function isRecursiveWordCountTurn(option) {
  if (option && Number(option.depth) > 0) {
    return true;
  }
  const ctx = getStContext();
  const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : null;
  if (!chat || chat.length === 0) return false;
  const lastMsg = chat[chat.length - 1];
  const recentCall = Date.now() - turnState.lastToolCallAt < 12000;
  return Boolean(recentCall && isExclusiveWordCountToolMessage(lastMsg, TOOL_NAME));
}

/**
 * 清理紧邻最新助手回复前的、仅包含本工具的中间草稿系统消息。
 */
async function cleanupIntermediateToolMessages(assistantMessageId) {
  if (currentConfig.toolHistoryPolicy !== 'delete') return 0;
  const ctx = getStContext();
  const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : null;
  if (!chat) return 0;

  const idsToDelete = findCleanupToolMessageIds(chat, assistantMessageId, TOOL_NAME);
  if (idsToDelete.length === 0) return 0;

  try {
    if (typeof deleteChatMessages === 'function') {
      await deleteChatMessages(idsToDelete, { refresh: 'affected' });
      console.info(`[字数检查工具] 已清理 ${idsToDelete.length} 条中间草稿工具消息:`, idsToDelete);
      return idsToDelete.length;
    }
  } catch (err) {
    console.warn('[字数检查工具] 清理中间工具消息失败:', err);
  }
  return 0;
}

/**
 * 获取最新一条非系统助手楼层的信息。
 */
function getLatestAssistantMessage() {
  const ctx = getStContext();
  const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : null;
  if (!chat || chat.length === 0) return null;

  for (let i = chat.length - 1; i >= 0; i--) {
    const raw = chat[i];
    if (raw && !raw.is_user && !raw.is_system && typeof raw.mes === 'string' && raw.mes.trim().length > 0) {
      return {
        messageId: i,
        swipeId: typeof raw.swipe_id === 'number' ? raw.swipe_id : 0,
        text: raw.mes,
        isLastInChat: i === chat.length - 1,
      };
    }
  }
  return null;
}

/**
 * 计算消息签名，防止同一楼层重复触发落地检测。
 */
function buildMessageSignature(index, msg) {
  if (!msg || typeof msg.mes !== 'string') return '';
  return `${index}:${msg.swipe_id || 0}:${msg.mes.length}:${msg.mes.slice(0, 32)}`;
}

/**
 * 使用酒馆助手 generate() 对指定助手楼层执行定向字数修订（用于兜底或手动一键修订）。
 */
async function reviseAssistantMessage(messageId, initialAnalysis, maxRetries = 1) {
  if (isInternalRevisionRunning) {
    notify('info', '正在执行字数修订，请稍候...');
    return null;
  }
  if (typeof generate !== 'function' || typeof setChatMessages !== 'function') {
    notify('error', '当前环境缺少 generate 或 setChatMessages 函数，无法自动修订。');
    return null;
  }

  isInternalRevisionRunning = true;
  if (pendingPostCheckTimer) {
    clearTimeout(pendingPostCheckTimer);
    pendingPostCheckTimer = null;
  }

  // 修订阶段不注册工具，临时撤除含“必须调用工具”字样的注入提示词，避免与直接修订指令冲突
  try {
    if (typeof uninjectPrompts === 'function') {
      uninjectPrompts([PROMPT_INJECT_ID]);
    }
  } catch {
    // ignore
  }

  let bestText = null;
  let bestAnalysis = initialAnalysis;
  let currentAnalysis = initialAnalysis;

  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      notify(
        'info',
        `正文${currentAnalysis.deltaText}，正在后台修订（第 ${attempt}/${maxRetries} 次）...`,
        '自动字数修订',
      );

      const instruction = buildRevisionInstruction(currentAnalysis, currentConfig);
      const genResult = await generate({
        user_input: instruction,
        should_stream: false,
        should_silence: false,
      });

      const revisedText =
        typeof genResult === 'string'
          ? genResult
          : genResult && typeof genResult.content === 'string'
            ? genResult.content
            : '';

      if (!revisedText.trim()) {
        notify('warning', `第 ${attempt} 次修订返回内容为空，已停止修订。`, '自动字数修订');
        break;
      }

      const nextAnalysis = analyzeBodyWordCount(revisedText, currentConfig);

      // 优先保留达标版本，或差距更小的版本
      if (nextAnalysis.passed || nextAnalysis.diff < bestAnalysis.diff) {
        bestText = revisedText;
        bestAnalysis = nextAnalysis;
      }

      // 将最新修订版先写回楼层，确保下一次迭代（若仍不达标）能基于新版本调整
      const textToWrite = bestText || revisedText;
      await setChatMessages([{ message_id: messageId, message: textToWrite }], { refresh: 'affected' });
      const ctx = getStContext();
      if (ctx && Array.isArray(ctx.chat) && ctx.chat[messageId]) {
        lastProcessedMessageSig = buildMessageSignature(messageId, ctx.chat[messageId]);
      }
      currentAnalysis = nextAnalysis;

      if (nextAnalysis.passed) {
        setPendingFixTarget(null);
        notify(
          'success',
          `修订达标：${initialAnalysis.count} 字 → ${nextAnalysis.count} 字（${nextAnalysis.deltaText}）`,
          '自动字数修订',
        );
        return { text: revisedText, analysis: nextAnalysis };
      }
    }

    if (bestText) {
      await setChatMessages([{ message_id: messageId, message: bestText }], { refresh: 'affected' });
      const ctx = getStContext();
      if (ctx && Array.isArray(ctx.chat) && ctx.chat[messageId]) {
        lastProcessedMessageSig = buildMessageSignature(messageId, ctx.chat[messageId]);
      }
      setPendingFixTarget(bestAnalysis.passed ? null : { messageId, analysis: bestAnalysis });
      notify(
        'warning',
        `已达修订上限：${initialAnalysis.count} 字 → ${bestAnalysis.count} 字（仍${bestAnalysis.deltaText}）`,
        '自动字数修订',
      );
      return { text: bestText, analysis: bestAnalysis };
    }
    setPendingFixTarget(initialAnalysis.passed ? null : { messageId, analysis: initialAnalysis });
  } catch (err) {
    console.error('[字数检查工具] 后台修订失败:', err);
    notify('error', `后台修订出错：${err && err.message ? err.message : String(err)}`, '自动字数修订');
  } finally {
    if (pendingPostCheckTimer) {
      clearTimeout(pendingPostCheckTimer);
      pendingPostCheckTimer = null;
    }
    isInternalRevisionRunning = false;
    syncPromptInjection();
    syncScriptButtons();
  }
  return null;
}

/**
 * 当一轮完整生成稳定结束后，执行中间草稿清理、落地复检、自动修正或弹出「立即修正」按钮。
 */
async function handleFinalGenerationSettled() {
  if (!currentConfig.enabled || isInternalRevisionRunning) return;
  if (isCurrentlyGenerating()) return;

  const ctx = getStContext();
  const chat = ctx && Array.isArray(ctx.chat) ? ctx.chat : null;
  if (!chat || chat.length === 0) return;

  const lastIndex = chat.length - 1;
  const lastRaw = chat[lastIndex];

  // 若末尾仍是系统工具消息或用户消息，说明 AI 尚未输出最终正文（可能还在工具链中）
  if (!lastRaw || lastRaw.is_user || lastRaw.is_system) return;
  if (typeof lastRaw.mes !== 'string' || !lastRaw.mes.trim()) return;

  const sig = buildMessageSignature(lastIndex, lastRaw);
  if (sig === lastProcessedMessageSig) return;
  lastProcessedMessageSig = sig;

  const checkRoundsUsed = turnState.checkCount;
  let currentMsgId = lastIndex;

  // 1. 若配置了自动清理，先清理本工具在当前回复之前产生的中间草稿消息
  const cleanedCount = await cleanupIntermediateToolMessages(currentMsgId);
  if (cleanedCount > 0) {
    currentMsgId = Math.max(0, currentMsgId - cleanedCount);
    if (typeof getLastMessageId === 'function') {
      const latestId = getLastMessageId();
      if (latestId >= 0) currentMsgId = latestId;
    }
    // 更新已处理签名，防止索引前移后重复触发
    const updatedChat = ctx.chat;
    const updatedMsg = updatedChat && updatedChat[currentMsgId];
    if (updatedMsg && typeof updatedMsg.mes === 'string') {
      lastProcessedMessageSig = buildMessageSignature(currentMsgId, updatedMsg);
    }
  }

  // 2. 对真正落地的最终正文执行一次精准复检
  const freshMsg = ctx.chat && ctx.chat[currentMsgId];
  const finalText = freshMsg && typeof freshMsg.mes === 'string' ? freshMsg.mes : lastRaw.mes;
  const analysis = analyzeBodyWordCount(finalText, currentConfig);

  const roundBadge = checkRoundsUsed > 0 ? `（历经 ${checkRoundsUsed} 次自检）` : '';

  if (currentConfig.showPostCheckToast) {
    if (analysis.passed) {
      notify('success', `正文字数 ${analysis.count} 字｜${analysis.deltaText}${roundBadge}`);
    } else {
      const fixTip =
        !currentConfig.autoRevise && currentConfig.showFixNowButton ? '，可点击输入框上方「立即修正」' : '';
      notify(
        'warning',
        `正文字数 ${analysis.count} 字｜${analysis.deltaText}（要求 ${analysis.bounds.rangeLabel}）${roundBadge}${fixTip}`,
      );
    }
  }

  // 3. 达标则隐藏「立即修正」；未达标则根据自动修正开关决定自动修订或弹出「立即修正」按钮
  if (analysis.passed) {
    setPendingFixTarget(null);
  } else if (currentConfig.autoRevise && currentConfig.fallbackMaxRetries > 0) {
    const revResult = await reviseAssistantMessage(currentMsgId, analysis, currentConfig.fallbackMaxRetries);
    if (!revResult) {
      setPendingFixTarget({ messageId: currentMsgId, analysis });
    }
  } else {
    setPendingFixTarget({ messageId: currentMsgId, analysis });
  }

  resetTurnState();
}

/**
 * 防抖调度落地复检，避免工具循环中过早触发或内部修订引发重入。
 */
function scheduleSettledPostCheck() {
  if (isInternalRevisionRunning) return;
  if (pendingPostCheckTimer) {
    clearTimeout(pendingPostCheckTimer);
  }
  pendingPostCheckTimer = setTimeout(() => {
    pendingPostCheckTimer = null;
    handleFinalGenerationSettled();
  }, 450);
}

/**
 * HTML 文本转义，防止弹窗模板 XSS。
 */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 关闭并清理设置弹窗。
 */
function closeSettingsModal() {
  const hostDoc = getHostWindow().document;
  if (modalKeydownHandler) {
    try {
      hostDoc.removeEventListener('keydown', modalKeydownHandler);
    } catch {
      // ignore
    }
    modalKeydownHandler = null;
  }
  const overlay = hostDoc.getElementById(MODAL_OVERLAY_ID);
  if (overlay) overlay.remove();
}

/**
 * 注入设置弹窗样式（适配 SillyTavern 深色与自定义主题变量）。
 */
function ensureModalStyle(hostDoc) {
  if (hostDoc.getElementById(MODAL_STYLE_ID)) return;
  const style = hostDoc.createElement('style');
  style.id = MODAL_STYLE_ID;
  style.textContent = `
    #${MODAL_OVERLAY_ID} {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: rgba(10, 12, 18, 0.72);
      backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    #${MODAL_OVERLAY_ID} * { box-sizing: border-box; }
    .st-wcc-modal {
      width: min(760px, 96vw);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      background: var(--SmartThemeBlurTintColor, #1a1d24);
      color: var(--SmartThemeBodyColor, #e8ecf1);
      border: 1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.14));
      border-radius: 12px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.55);
      overflow: hidden;
    }
    .st-wcc-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 18px;
      border-bottom: 1px solid rgba(255,255,255,0.1);
      background: rgba(255,255,255,0.03);
    }
    .st-wcc-title {
      font-size: 16px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .st-wcc-close {
      background: transparent;
      border: none;
      color: inherit;
      font-size: 20px;
      line-height: 1;
      cursor: pointer;
      opacity: 0.7;
      padding: 4px 8px;
      border-radius: 6px;
    }
    .st-wcc-close:hover { opacity: 1; background: rgba(255,255,255,0.08); }
    .st-wcc-status-bar {
      padding: 8px 18px;
      font-size: 12px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      border-bottom: 1px solid rgba(255,255,255,0.08);
      background: rgba(0,0,0,0.18);
    }
    .st-wcc-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .st-wcc-pill.ok { background: rgba(34, 197, 94, 0.18); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.35); }
    .st-wcc-pill.warn { background: rgba(245, 158, 11, 0.18); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.35); }
    .st-wcc-pill.err { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
    .st-wcc-tabs {
      display: flex;
      gap: 6px;
      padding: 10px 18px 0;
      border-bottom: 1px solid rgba(255,255,255,0.1);
    }
    .st-wcc-tab {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: inherit;
      opacity: 0.65;
      padding: 8px 14px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
    }
    .st-wcc-tab.active {
      opacity: 1;
      border-bottom-color: #60a5fa;
      color: #93c5fd;
    }
    .st-wcc-body {
      padding: 16px 18px;
      overflow-y: auto;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .st-wcc-section {
      border: 1px solid rgba(255,255,255,0.09);
      border-radius: 9px;
      padding: 12px 14px;
      background: rgba(255,255,255,0.02);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .st-wcc-section-title {
      font-size: 13px;
      font-weight: 700;
      color: #93c5fd;
      margin-bottom: 2px;
    }
    .st-wcc-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px 14px;
    }
    .st-wcc-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12.5px;
    }
    .st-wcc-field label {
      font-weight: 600;
      opacity: 0.9;
    }
    .st-wcc-field input[type="text"],
    .st-wcc-field input[type="number"],
    .st-wcc-field select,
    .st-wcc-field textarea {
      width: 100%;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.16);
      background: rgba(0,0,0,0.28);
      color: inherit;
      font-size: 13px;
      outline: none;
    }
    .st-wcc-field input:focus,
    .st-wcc-field select:focus,
    .st-wcc-field textarea:focus {
      border-color: #60a5fa;
    }
    .st-wcc-checks {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 18px;
      font-size: 12.5px;
    }
    .st-wcc-checks label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
    }
    .st-wcc-hint {
      font-size: 11.5px;
      opacity: 0.72;
      line-height: 1.45;
    }
    .st-wcc-preview-box {
      background: rgba(0,0,0,0.32);
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12.5px;
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.55;
      max-height: 220px;
      overflow-y: auto;
    }
    .st-wcc-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 18px;
      border-top: 1px solid rgba(255,255,255,0.1);
      background: rgba(255,255,255,0.03);
    }
    .st-wcc-btn-group { display: flex; gap: 8px; flex-wrap: wrap; }
    .st-wcc-btn {
      padding: 7px 14px;
      border-radius: 7px;
      border: 1px solid rgba(255,255,255,0.16);
      background: rgba(255,255,255,0.08);
      color: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .st-wcc-btn:hover { background: rgba(255,255,255,0.15); }
    .st-wcc-btn.primary {
      background: #2563eb;
      border-color: #3b82f6;
      color: #fff;
    }
    .st-wcc-btn.primary:hover { background: #1d4ed8; }
    .st-wcc-btn.danger {
      background: rgba(239, 68, 68, 0.2);
      border-color: rgba(239, 68, 68, 0.45);
      color: #fecaca;
    }
    .st-wcc-hidden { display: none !important; }
    @media (max-width: 540px) {
      #${MODAL_OVERLAY_ID} { padding: 8px; }
      .st-wcc-modal { width: 98vw; max-height: 88vh; max-height: 88dvh; }
      .st-wcc-header, .st-wcc-status-bar, .st-wcc-body, .st-wcc-footer { padding-left: 12px; padding-right: 12px; }
      .st-wcc-grid { grid-template-columns: 1fr; }
    }
  `;
  hostDoc.head.appendChild(style);
}

/**
 * 打开可视化设置与实时测字弹窗。
 */
function openSettingsModal(initialTab = 'settings', initialSampleText = '') {
  closeSettingsModal();
  const hostWin = getHostWindow();
  const hostDoc = hostWin.document;
  ensureModalStyle(hostDoc);

  const fcStatus = checkFunctionCallingSupport();
  const cfg = normalizeConfig(currentConfig);
  const bounds = resolveBounds(cfg);

  const overlay = hostDoc.createElement('div');
  overlay.id = MODAL_OVERLAY_ID;
  overlay.innerHTML = `
    <div class="st-wcc-modal" role="dialog" aria-label="正文字数检查工具设置">
      <div class="st-wcc-header">
        <div class="st-wcc-title">📏 SillyTavern AI 正文字数检查工具</div>
        <button type="button" class="st-wcc-close" data-wcc-close title="关闭">×</button>
      </div>

      <div class="st-wcc-status-bar">
        <span class="st-wcc-pill ${cfg.enabled ? 'ok' : 'warn'}">${cfg.enabled ? '● 工具已启用' : '○ 工具已暂停'}</span>
        <span class="st-wcc-pill ${fcStatus.supported ? 'ok' : 'warn'}">${fcStatus.supported ? '⚡ 函数调用就绪' : '⚠ 函数调用未就绪'}</span>
        <span class="st-wcc-hint" id="wcc-fc-hint">${escapeHtml(fcStatus.reason)}</span>
      </div>

      <div class="st-wcc-tabs">
        <button type="button" class="st-wcc-tab ${initialTab === 'settings' ? 'active' : ''}" data-wcc-tab="settings">参数配置</button>
        <button type="button" class="st-wcc-tab ${initialTab === 'tester' ? 'active' : ''}" data-wcc-tab="tester">实时测字 &amp; 楼层检测</button>
      </div>

      <div class="st-wcc-body">
        <div data-wcc-panel="settings" class="${initialTab === 'settings' ? '' : 'st-wcc-hidden'}">
          <div class="st-wcc-section">
            <div class="st-wcc-section-title">1. 基础开关与字数目标</div>
            <div class="st-wcc-checks">
              <label><input type="checkbox" id="wcc-enabled" ${cfg.enabled ? 'checked' : ''}> 启用正文字数检查工具</label>
              <label><input type="checkbox" id="wcc-auto-inject" ${cfg.autoInjectPrompt ? 'checked' : ''}> 自动向 AI 注入字数要求与自检流程提示词</label>
              <label><input type="checkbox" id="wcc-auto-revise" ${cfg.autoRevise ? 'checked' : ''}> 不达标时自动修正（自动发额外请求修订）</label>
            </div>
            <div class="st-wcc-grid">
              <div class="st-wcc-field">
                <label for="wcc-work-mode">工作模式</label>
                <select id="wcc-work-mode">
                  <option value="tool_calling" ${cfg.workMode === 'tool_calling' ? 'selected' : ''}>工具自检模式（AI输出正文前先调用工具核验）</option>
                  <option value="post_only" ${cfg.workMode === 'post_only' ? 'selected' : ''}>后置检查模式（省额度：AI直接输出，落地后本地检查）</option>
                  <option value="hybrid" ${cfg.workMode === 'hybrid' ? 'selected' : ''}>混合模式（工具自检 + 落地复检）</option>
                </select>
              </div>
              <div class="st-wcc-field">
                <label for="wcc-target-mode">字数目标模式</label>
                <select id="wcc-target-mode">
                  <option value="range" ${cfg.targetMode === 'range' ? 'selected' : ''}>范围模式（最少 ~ 最多字数）</option>
                  <option value="target" ${cfg.targetMode === 'target' ? 'selected' : ''}>目标值 + 容差百分比（目标 ± %）</option>
                </select>
              </div>
            </div>

            <div class="st-wcc-grid ${cfg.targetMode === 'range' ? '' : 'st-wcc-hidden'}" id="wcc-range-fields">
              <div class="st-wcc-field">
                <label for="wcc-min-chars">最少字数（0 = 不限下限）</label>
                <input type="number" id="wcc-min-chars" min="0" max="500000" step="50" value="${cfg.minChars}">
              </div>
              <div class="st-wcc-field">
                <label for="wcc-max-chars">最多字数（0 = 不限上限）</label>
                <input type="number" id="wcc-max-chars" min="0" max="500000" step="50" value="${cfg.maxChars}">
              </div>
            </div>

            <div class="st-wcc-grid ${cfg.targetMode === 'target' ? '' : 'st-wcc-hidden'}" id="wcc-target-fields">
              <div class="st-wcc-field">
                <label for="wcc-target-chars">目标中心字数</label>
                <input type="number" id="wcc-target-chars" min="1" max="500000" step="50" value="${cfg.targetChars}">
              </div>
              <div class="st-wcc-field">
                <label for="wcc-tolerance-pct">允许上下误差（%）</label>
                <input type="number" id="wcc-tolerance-pct" min="0" max="99" step="1" value="${cfg.tolerancePercent}">
              </div>
            </div>
            <div class="st-wcc-hint" id="wcc-bounds-preview">当前生效要求：${escapeHtml(bounds.rangeLabel)}</div>
          </div>

          <div class="st-wcc-section">
            <div class="st-wcc-section-title">2. 快捷按钮显示控制</div>
            <div class="st-wcc-checks">
              <label><input type="checkbox" id="wcc-show-fix-btn" ${cfg.showFixNowButton ? 'checked' : ''}> 不达标时弹出「立即修正」按钮</label>
              <label><input type="checkbox" id="wcc-show-toggle-btn" ${cfg.showToggleButton ? 'checked' : ''}> 显示「开关字数检查」快捷按钮</label>
              <label><input type="checkbox" id="wcc-show-inspect-btn" ${cfg.showInspectButton ? 'checked' : ''}> 显示「检测最新楼层」快捷按钮</label>
            </div>
            <div class="st-wcc-hint">
              「字数检查设置」位于左下角魔法棒菜单内；「立即修正」仅在最新回复字数未达标时自动弹出在输入框上方，修正达标或发送下一条消息后自动隐藏。
            </div>
          </div>

          <div class="st-wcc-section">
            <div class="st-wcc-section-title">3. 正文提取与字数统计口径</div>
            <div class="st-wcc-grid">
              <div class="st-wcc-field">
                <label for="wcc-count-mode">字数统计方式</label>
                <select id="wcc-count-mode">
                  <option value="non_whitespace" ${cfg.countMode === 'non_whitespace' ? 'selected' : ''}>非空白字符（推荐：贴合中文网文/RP习惯）</option>
                  <option value="word_style" ${cfg.countMode === 'word_style' ? 'selected' : ''}>Word 风格（汉字按字、英文/数字按词）</option>
                  <option value="cjk_only" ${cfg.countMode === 'cjk_only' ? 'selected' : ''}>纯中文汉字（仅统计汉字）</option>
                  <option value="all_chars" ${cfg.countMode === 'all_chars' ? 'selected' : ''}>全部字符（含空格与换行）</option>
                </select>
              </div>
              <div class="st-wcc-field">
                <label for="wcc-body-tag">正文提取标签（可选，留空统计全文正文）</label>
                <input type="text" id="wcc-body-tag" placeholder="例如 content 或 story" value="${escapeHtml(cfg.bodyTag)}">
              </div>
            </div>
            <div class="st-wcc-checks">
              <label><input type="checkbox" id="wcc-exclude-punct" ${cfg.excludePunctuation ? 'checked' : ''}> 不计标点符号</label>
              <label><input type="checkbox" id="wcc-strip-md" ${cfg.stripMarkdown ? 'checked' : ''}> 去除 Markdown 格式符号（**、#、&gt; 等）</label>
              <label><input type="checkbox" id="wcc-strip-code" ${cfg.stripCodeBlocks ? 'checked' : ''}> 自动排除代码块（\`\`\`...\`\`\`）</label>
            </div>
            <div class="st-wcc-field">
              <label for="wcc-excluded-tags">排除的非正文标签（逗号分隔，自动剔除思维链/状态栏等）</label>
              <input type="text" id="wcc-excluded-tags" value="${escapeHtml(cfg.excludedTags)}">
            </div>
            <div class="st-wcc-field">
              <label for="wcc-custom-regex">自定义排除正则（可选，每行一条，支持 /pattern/flags）</label>
              <textarea id="wcc-custom-regex" rows="2" placeholder="例如：/【状态栏】[\\s\\S]*?【\\/状态栏】/g">${escapeHtml(cfg.customExcludeRegexes)}</textarea>
            </div>
          </div>

          <div class="st-wcc-section">
            <div class="st-wcc-section-title">4. 工具调用控制、清理与通知</div>
            <div class="st-wcc-grid">
              <div class="st-wcc-field">
                <label for="wcc-max-rounds">单轮最大自检次数（建议 ≤ 酒馆递归限制 - 1）</label>
                <input type="number" id="wcc-max-rounds" min="1" max="20" value="${cfg.maxCheckRounds}">
              </div>
              <div class="st-wcc-field">
                <label for="wcc-tool-history">中间草稿工具记录处理</label>
                <select id="wcc-tool-history">
                  <option value="delete" ${cfg.toolHistoryPolicy === 'delete' ? 'selected' : ''}>输出完成后自动清理（推荐：防上下文膨胀）</option>
                  <option value="keep" ${cfg.toolHistoryPolicy === 'keep' ? 'selected' : ''}>保留所有工具调用气泡（便于调试查看）</option>
                </select>
              </div>
              <div class="st-wcc-field">
                <label for="wcc-inject-role">注入提示词角色</label>
                <select id="wcc-inject-role">
                  <option value="system" ${cfg.injectRole === 'system' ? 'selected' : ''}>system（推荐）</option>
                  <option value="user" ${cfg.injectRole === 'user' ? 'selected' : ''}>user</option>
                </select>
              </div>
              <div class="st-wcc-field">
                <label for="wcc-inject-depth">注入深度（0 = 对话最底部）</label>
                <input type="number" id="wcc-inject-depth" min="0" max="100" value="${cfg.injectDepth}">
              </div>
              <div class="st-wcc-field">
                <label for="wcc-fallback-retries">自动修正最大重试次数（开启自动修正后生效）</label>
                <input type="number" id="wcc-fallback-retries" min="1" max="5" value="${cfg.fallbackMaxRetries}">
              </div>
            </div>
            <div class="st-wcc-checks">
              <label><input type="checkbox" id="wcc-show-tool-toast" ${cfg.showToolToast ? 'checked' : ''}> 自检过程实时 Toast 提示</label>
              <label><input type="checkbox" id="wcc-show-post-toast" ${cfg.showPostCheckToast ? 'checked' : ''}> 最终正文落地后弹出字数复检结果</label>
            </div>
            <div class="st-wcc-field">
              <label for="wcc-custom-note">附加提示词说明（可选）</label>
              <input type="text" id="wcc-custom-note" placeholder="例如：扩写时请优先增加动作细节和对话，不要水字数" value="${escapeHtml(cfg.customPromptNote)}">
            </div>
          </div>
        </div>

        <div data-wcc-panel="tester" class="${initialTab === 'tester' ? '' : 'st-wcc-hidden'}">
          <div class="st-wcc-section">
            <div class="st-wcc-section-title">实时正文字数测算 &amp; 工具返回预览</div>
            <div class="st-wcc-btn-group">
              <button type="button" class="st-wcc-btn" id="wcc-load-latest">📥 载入最新 AI 楼层</button>
              <button type="button" class="st-wcc-btn primary" id="wcc-revise-latest">✨ 按差距让 AI 修订最新楼层</button>
            </div>
            <div class="st-wcc-field">
              <label for="wcc-test-input">待测文本（按当前表单参数实时统计）</label>
              <textarea id="wcc-test-input" rows="7" placeholder="在此粘贴任意正文（可带 <thinking>、状态栏、Markdown 等），实时查看剔除后的有效字数与 AI 收到的反馈...">${escapeHtml(initialSampleText)}</textarea>
            </div>
            <div id="wcc-test-summary"></div>
            <div class="st-wcc-field">
              <label>AI 调用工具时将收到的精确反馈预览：</label>
              <div class="st-wcc-preview-box" id="wcc-test-tool-preview"></div>
            </div>
            <details>
              <summary style="cursor:pointer;font-size:12.5px;opacity:0.85;">查看提取并清洗后的纯正文文本</summary>
              <div class="st-wcc-preview-box" id="wcc-test-cleaned-preview" style="margin-top:8px;"></div>
            </details>
          </div>
        </div>
      </div>

      <div class="st-wcc-footer">
        <div class="st-wcc-btn-group">
          <button type="button" class="st-wcc-btn danger" id="wcc-reset-default">恢复默认</button>
        </div>
        <div class="st-wcc-btn-group">
          <button type="button" class="st-wcc-btn" data-wcc-close>取消</button>
          <button type="button" class="st-wcc-btn primary" id="wcc-save-btn">保存并生效</button>
        </div>
      </div>
    </div>
  `;

  hostDoc.body.appendChild(overlay);

  const $id = (id) => overlay.querySelector(`#${id}`);

  function readFormConfig() {
    return normalizeConfig({
      enabled: $id('wcc-enabled').checked,
      autoInjectPrompt: $id('wcc-auto-inject').checked,
      autoRevise: $id('wcc-auto-revise').checked,
      workMode: $id('wcc-work-mode').value,
      targetMode: $id('wcc-target-mode').value,
      minChars: Number($id('wcc-min-chars').value),
      maxChars: Number($id('wcc-max-chars').value),
      targetChars: Number($id('wcc-target-chars').value),
      tolerancePercent: Number($id('wcc-tolerance-pct').value),
      showFixNowButton: $id('wcc-show-fix-btn').checked,
      showToggleButton: $id('wcc-show-toggle-btn').checked,
      showInspectButton: $id('wcc-show-inspect-btn').checked,
      countMode: $id('wcc-count-mode').value,
      bodyTag: $id('wcc-body-tag').value,
      excludePunctuation: $id('wcc-exclude-punct').checked,
      stripMarkdown: $id('wcc-strip-md').checked,
      stripCodeBlocks: $id('wcc-strip-code').checked,
      excludedTags: $id('wcc-excluded-tags').value,
      customExcludeRegexes: $id('wcc-custom-regex').value,
      maxCheckRounds: Number($id('wcc-max-rounds').value),
      toolHistoryPolicy: $id('wcc-tool-history').value,
      injectRole: $id('wcc-inject-role').value,
      injectDepth: Number($id('wcc-inject-depth').value),
      fallbackMaxRetries: Number($id('wcc-fallback-retries').value),
      showToolToast: $id('wcc-show-tool-toast').checked,
      showPostCheckToast: $id('wcc-show-post-toast').checked,
      customPromptNote: $id('wcc-custom-note').value,
    });
  }

  function refreshLiveViews() {
    const draftCfg = readFormConfig();
    const b = resolveBounds(draftCfg);
    $id('wcc-range-fields').classList.toggle('st-wcc-hidden', draftCfg.targetMode !== 'range');
    $id('wcc-target-fields').classList.toggle('st-wcc-hidden', draftCfg.targetMode !== 'target');
    $id('wcc-bounds-preview').textContent = `当前生效要求：${b.rangeLabel}（推荐中值约 ${b.sweetSpot} 字）`;

    const sample = $id('wcc-test-input').value;
    const analysis = analyzeBodyWordCount(sample, draftCfg);
    const pillClass = analysis.passed ? 'ok' : analysis.status === 'too_short' ? 'warn' : 'err';
    const statusTitle = analysis.passed ? '✅ 已达标' : analysis.status === 'too_short' ? '📉 字数不足' : '📈 字数超出';
    $id('wcc-test-summary').innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:6px;">
        <span class="st-wcc-pill ${pillClass}">${statusTitle}：${analysis.count} 字</span>
        <span class="st-wcc-pill ${pillClass}">${escapeHtml(analysis.deltaText)}</span>
        <span class="st-wcc-hint">要求：${escapeHtml(analysis.bounds.rangeLabel)}</span>
      </div>
      <div class="st-wcc-hint">
        明细：汉字 ${analysis.breakdown.cjkChars} ｜ 英文词 ${analysis.breakdown.latinWords} ｜ 数字 ${analysis.breakdown.numbers} ｜ 标点 ${analysis.breakdown.punctuations} ｜ 非空白字符 ${analysis.breakdown.nonWhitespaceChars} ｜ 全字符 ${analysis.breakdown.allChars}
        ${analysis.usedBodyTag ? ` ｜ 已提取 &lt;${escapeHtml(draftCfg.bodyTag)}&gt; 标签正文` : ''}
      </div>
    `;
    $id('wcc-test-tool-preview').textContent = sample.trim()
      ? buildToolResponse(analysis, 1, draftCfg)
      : '（请输入或载入正文以查看工具返回内容）';
    $id('wcc-test-cleaned-preview').textContent = analysis.cleanedText || '（清洗后正文为空）';
  }

  // Tab 切换
  overlay.querySelectorAll('[data-wcc-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.getAttribute('data-wcc-tab');
      overlay.querySelectorAll('[data-wcc-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      overlay.querySelectorAll('[data-wcc-panel]').forEach((p) => {
        p.classList.toggle('st-wcc-hidden', p.getAttribute('data-wcc-panel') !== targetTab);
      });
      refreshLiveViews();
    });
  });

  // 关闭弹窗
  overlay.querySelectorAll('[data-wcc-close]').forEach((el) => el.addEventListener('click', closeSettingsModal));
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSettingsModal();
  });
  modalKeydownHandler = (e) => {
    if (e.key === 'Escape') closeSettingsModal();
  };
  hostDoc.addEventListener('keydown', modalKeydownHandler);

  // 表单变化实时刷新预览
  overlay.addEventListener('input', refreshLiveViews);
  overlay.addEventListener('change', refreshLiveViews);

  // 载入最新 AI 楼层
  $id('wcc-load-latest').addEventListener('click', () => {
    const latest = getLatestAssistantMessage();
    if (!latest) {
      notify('info', '当前聊天中未找到 AI 助手消息。');
      return;
    }
    $id('wcc-test-input').value = latest.text;
    refreshLiveViews();
  });

  // 一键按差距让 AI 修订最新楼层
  $id('wcc-revise-latest').addEventListener('click', async () => {
    const latest = getLatestAssistantMessage();
    if (!latest) {
      notify('info', '当前聊天中未找到可修订的 AI 消息。');
      return;
    }
    const draftCfg = readFormConfig();
    await saveConfig(draftCfg);
    const analysis = analyzeBodyWordCount(latest.text, currentConfig);
    if (analysis.passed) {
      notify('success', `最新楼层已达标（${analysis.count} 字，${analysis.deltaText}），无需修订。`);
      return;
    }
    closeSettingsModal();
    await reviseAssistantMessage(latest.messageId, analysis, 1);
  });

  // 恢复默认
  $id('wcc-reset-default').addEventListener('click', async () => {
    await saveConfig(DEFAULT_CONFIG);
    notify('info', '已恢复默认配置。');
    openSettingsModal('settings');
  });

  // 保存配置
  $id('wcc-save-btn').addEventListener('click', async () => {
    const nextCfg = readFormConfig();
    await saveConfig(nextCfg);
    const b = resolveBounds(nextCfg);
    notify(
      'success',
      `配置已保存：${nextCfg.enabled ? '已启用' : '已停用'}｜目标 ${b.rangeLabel}`,
    );
    closeSettingsModal();
  });

  refreshLiveViews();
}

/**
 * 辅助函数：安全绑定事件并记录停止句柄，便于卸载清理。
 */
function safeEventOn(eventType, handler) {
  if (!eventType || typeof eventOn !== 'function') return;
  try {
    const ret = eventOn(eventType, handler);
    if (ret && typeof ret.stop === 'function') {
      registeredEventStops.push(ret.stop);
    }
  } catch (err) {
    console.warn(`[字数检查工具] 监听事件 ${String(eventType)} 失败:`, err);
  }
}

/**
 * 安全关闭左下角魔法棒弹出菜单（#extensionsMenu）。
 */
function closeExtensionsMenu(hostWin, menu) {
  try {
    if (hostWin && typeof hostWin.$ === 'function') {
      hostWin.$('#extensionsMenu').hide();
      return;
    }
  } catch {
    // fallback
  }
  if (menu && menu.style) {
    menu.style.display = 'none';
  }
}

/**
 * 更新魔法棒菜单项的提示信息（反映当前启用状态与字数目标）。
 */
function updateWandMenuItemState() {
  try {
    const hostDoc = getHostWindow().document;
    const item = hostDoc && hostDoc.getElementById(WAND_MENU_ITEM_ID);
    if (!item) return;
    const bounds = resolveBounds(currentConfig);
    item.title = currentConfig.enabled
      ? `字数检查设置（已启用：${bounds.rangeLabel}）`
      : '字数检查设置（当前已暂停）';
  } catch {
    // ignore
  }
}

/**
 * 将「字数检查设置」挂载到 SillyTavern 左下角第二个按钮（魔法棒）的 #extensionsMenu 菜单内。
 */
function mountWandMenuItem() {
  try {
    const hostWin = getHostWindow();
    const hostDoc = hostWin && hostWin.document;
    if (!hostDoc) return false;

    const menu = hostDoc.getElementById('extensionsMenu');
    if (!menu) return false;

    const existing = hostDoc.getElementById(WAND_MENU_ITEM_ID);
    if (existing && existing.parentNode === menu) {
      wandMenuMounted = true;
      updateWandMenuItemState();
      return true;
    }
    if (existing && existing.remove) {
      existing.remove();
    }

    const item = hostDoc.createElement('div');
    item.id = WAND_MENU_ITEM_ID;
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.setAttribute('tabindex', '0');
    item.setAttribute('role', 'listitem');
    item.innerHTML =
      '<div class="fa-solid fa-ruler-horizontal extensionsMenuExtensionButton"></div><span>字数检查设置</span>';

    const handleActivate = (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      closeExtensionsMenu(hostWin, menu);
      openSettingsModal('settings');
    };

    item.addEventListener('click', handleActivate);
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        handleActivate(e);
      }
    });

    menu.appendChild(item);
    wandMenuMounted = true;
    updateWandMenuItemState();
    return true;
  } catch (err) {
    console.warn('[字数检查工具] 挂载魔法棒菜单入口失败:', err);
    return false;
  }
}

/**
 * 确保魔法棒菜单项已挂载；若页面尚未渲染完 #extensionsMenu，则短时重试并在失败时启用兜底按钮。
 */
function ensureWandMenuItemMounted() {
  if (mountWandMenuItem()) {
    if (wandMountTimer) {
      clearInterval(wandMountTimer);
      wandMountTimer = null;
    }
    return true;
  }

  if (wandMountTimer) return false;

  let attempts = 0;
  wandMountTimer = setInterval(() => {
    attempts += 1;
    if (mountWandMenuItem()) {
      clearInterval(wandMountTimer);
      wandMountTimer = null;
      syncScriptButtons();
      return;
    }
    if (attempts >= 15) {
      clearInterval(wandMountTimer);
      wandMountTimer = null;
      // 极端自定义主题若移除了 #extensionsMenu，则回退在脚本栏显示设置入口，防止无法打开设置
      syncScriptButtons(true);
    }
  }, 300);

  return false;
}

/**
 * 移除魔法棒菜单项并清理重试定时器。
 */
function unmountWandMenuItem() {
  if (wandMountTimer) {
    clearInterval(wandMountTimer);
    wandMountTimer = null;
  }
  wandMenuMounted = false;
  try {
    const hostDoc = getHostWindow().document;
    const item = hostDoc && hostDoc.getElementById(WAND_MENU_ITEM_ID);
    if (item && item.remove) item.remove();
  } catch {
    // ignore
  }
}

/**
 * 判断当前是否应在输入框上方弹出「立即修正」按钮。
 */
function shouldShowFixNowButton() {
  return Boolean(
    currentConfig.enabled &&
      currentConfig.showFixNowButton &&
      !isInternalRevisionRunning &&
      pendingFixTarget &&
      pendingFixTarget.analysis &&
      !pendingFixTarget.analysis.passed,
  );
}

/**
 * 更新待修正目标并同步「立即修正」按钮显示状态。
 */
function setPendingFixTarget(target) {
  pendingFixTarget = target && target.analysis && !target.analysis.passed ? target : null;
  syncScriptButtons();
}

/**
 * 根据当前聊天末尾的 AI 回复重新判定是否需要显示「立即修正」按钮。
 * 忽略第 0 楼开场白，且仅当聊天最后一条为助手消息时才提示修正。
 */
function refreshPendingFixTargetFromLatest() {
  if (!currentConfig.enabled) {
    pendingFixTarget = null;
    return;
  }
  const latest = getLatestAssistantMessage();
  if (!latest || !latest.isLastInChat || latest.messageId <= 0) {
    pendingFixTarget = null;
    return;
  }
  const analysis = analyzeBodyWordCount(latest.text, currentConfig);
  pendingFixTarget = analysis.passed ? null : { messageId: latest.messageId, analysis };
}

/**
 * 根据配置同步输入框上方的快捷脚本按钮可见性。
 * 「字数检查设置」已移入魔法棒菜单，仅在无法挂载魔法棒菜单时作为兜底显示；
 * 「立即修正」仅在最新回复未达标且已开启弹出开关时显示。
 */
function syncScriptButtons(forceSettingsFallback = false) {
  const desiredButtons = [];
  if (forceSettingsFallback && !wandMenuMounted) {
    desiredButtons.push({ name: BTN_SETTINGS, visible: true });
  }
  desiredButtons.push(
    { name: BTN_FIX_NOW, visible: shouldShowFixNowButton() },
    { name: BTN_TOGGLE, visible: Boolean(currentConfig.showToggleButton) },
    { name: BTN_INSPECT, visible: Boolean(currentConfig.showInspectButton) },
  );

  try {
    if (typeof getScriptButtons === 'function') {
      const existing = getScriptButtons();
      if (
        Array.isArray(existing) &&
        existing.length === desiredButtons.length &&
        existing.every((btn, idx) => btn && btn.name === desiredButtons[idx].name && Boolean(btn.visible) === desiredButtons[idx].visible)
      ) {
        return;
      }
    }

    if (typeof replaceScriptButtons === 'function') {
      replaceScriptButtons(desiredButtons);
      return;
    }

    if (typeof appendInexistentScriptButtons === 'function') {
      appendInexistentScriptButtons(desiredButtons);
    }
  } catch (err) {
    console.warn('[字数检查工具] 同步脚本快捷按钮失败:', err);
  }
}

/**
 * 注册酒馆助手脚本按钮事件监听并同步初始可见状态。
 */
function setupScriptButtons() {
  syncScriptButtons();

  if (typeof getButtonEvent !== 'function') return;

  safeEventOn(getButtonEvent(BTN_SETTINGS), () => {
    openSettingsModal('settings');
  });

  safeEventOn(getButtonEvent(BTN_FIX_NOW), async () => {
    const latest = getLatestAssistantMessage();
    if (!latest) {
      setPendingFixTarget(null);
      notify('info', '当前聊天中未找到可修正的 AI 消息。');
      return;
    }
    const analysis = analyzeBodyWordCount(latest.text, currentConfig);
    if (analysis.passed) {
      setPendingFixTarget(null);
      notify('success', `第 #${latest.messageId} 楼正文已达标（${analysis.count} 字，${analysis.deltaText}），无需修正。`);
      return;
    }
    await reviseAssistantMessage(latest.messageId, analysis, 1);
  });

  safeEventOn(getButtonEvent(BTN_TOGGLE), async () => {
    const nextEnabled = !currentConfig.enabled;
    await saveConfig(Object.assign({}, currentConfig, { enabled: nextEnabled }));
    const b = resolveBounds(currentConfig);
    notify(
      nextEnabled ? 'success' : 'info',
      nextEnabled ? `正文字数检查已开启（目标：${b.rangeLabel}）` : '正文字数检查已暂停',
    );
  });

  safeEventOn(getButtonEvent(BTN_INSPECT), () => {
    const latest = getLatestAssistantMessage();
    if (!latest) {
      notify('info', '当前聊天中未找到 AI 助手消息。');
      return;
    }
    const analysis = analyzeBodyWordCount(latest.text, currentConfig);
    notify(
      analysis.passed ? 'success' : 'warning',
      `第 #${latest.messageId} 楼正文：${analysis.count} 字｜${analysis.deltaText}（目标 ${analysis.bounds.rangeLabel}）`,
    );
    openSettingsModal('tester', latest.text);
  });
}

/**
 * 绑定酒馆生命周期事件。
 */
function setupTavernEvents() {
  if (typeof tavern_events === 'undefined' || !tavern_events) return;

  safeEventOn(tavern_events.CHAT_CHANGED, () => {
    resetTurnState();
    lastProcessedMessageSig = '';
    syncPromptInjection();
    ensureWandMenuItemMounted();
    refreshPendingFixTargetFromLatest();
    syncScriptButtons();
  });

  safeEventOn(tavern_events.GENERATION_AFTER_COMMANDS, (_type, option, dryRun) => {
    syncPromptInjection();
    if (dryRun) return;
    if (!isRecursiveWordCountTurn(option)) {
      resetTurnState();
      setPendingFixTarget(null);
    }
  });

  safeEventOn(tavern_events.MESSAGE_SENT, () => {
    resetTurnState();
    setPendingFixTarget(null);
  });

  safeEventOn(tavern_events.MESSAGE_SWIPED, () => {
    refreshPendingFixTargetFromLatest();
    syncScriptButtons();
  });

  safeEventOn(tavern_events.MESSAGE_UPDATED, () => {
    refreshPendingFixTargetFromLatest();
    syncScriptButtons();
  });

  safeEventOn(tavern_events.MESSAGE_DELETED, () => {
    refreshPendingFixTargetFromLatest();
    syncScriptButtons();
  });

  safeEventOn(tavern_events.GENERATION_STOPPED, () => {
    if (pendingPostCheckTimer) {
      clearTimeout(pendingPostCheckTimer);
      pendingPostCheckTimer = null;
    }
    resetTurnState();
  });

  safeEventOn(tavern_events.GENERATION_ENDED, () => {
    scheduleSettledPostCheck();
  });

  // 某些版本或跳过 GENERATION_ENDED 的场景下用 MESSAGE_RECEIVED 兜底触发防抖检测
  safeEventOn(tavern_events.MESSAGE_RECEIVED, () => {
    scheduleSettledPostCheck();
  });
}

/**
 * 脚本卸载 / 关闭时的完整清理。
 */
function cleanup() {
  if (pendingPostCheckTimer) {
    clearTimeout(pendingPostCheckTimer);
    pendingPostCheckTimer = null;
  }
  pendingFixTarget = null;

  for (const stop of registeredEventStops) {
    try {
      stop();
    } catch {
      // ignore
    }
  }
  registeredEventStops = [];

  try {
    const ctx = getStContext();
    if (ctx && typeof ctx.unregisterFunctionTool === 'function') {
      ctx.unregisterFunctionTool(TOOL_NAME);
    }
  } catch {
    // ignore
  }

  try {
    if (typeof uninjectPrompts === 'function') {
      uninjectPrompts([PROMPT_INJECT_ID]);
    }
  } catch {
    // ignore
  }

  unmountWandMenuItem();
  closeSettingsModal();
  try {
    const style = getHostWindow().document.getElementById(MODAL_STYLE_ID);
    if (style) style.remove();
  } catch {
    // ignore
  }
}

/**
 * 初始化入口。
 */
function initWordCountChecker() {
  loadConfig();
  ensureWandMenuItemMounted();
  setupScriptButtons();
  setupTavernEvents();
  syncRuntimeIntegration();

  // 向其他脚本暴露轻量全局接口，方便联动读取配置或手动测字
  try {
    if (typeof initializeGlobal === 'function') {
      initializeGlobal('WordCountChecker', {
        getConfig: () => Object.assign({}, currentConfig),
        setConfig: (partial) => saveConfig(Object.assign({}, currentConfig, partial)),
        analyze: (text, overrideCfg) => analyzeBodyWordCount(text, overrideCfg || currentConfig),
        openSettings: () => openSettingsModal('settings'),
        openTester: (text = '') => openSettingsModal('tester', text),
      });
    }
  } catch {
    // optional
  }

  const fc = checkFunctionCallingSupport();
  const bounds = resolveBounds(currentConfig);
  console.info(
    `[字数检查工具] 已加载 | 状态=${currentConfig.enabled ? '开启' : '停用'} | 目标=${bounds.rangeLabel} | FC=${fc.supported} | 魔法棒入口=${wandMenuMounted}`,
  );
  if (currentConfig.enabled && currentConfig.workMode !== 'post_only' && !fc.supported) {
    notify(
      'warning',
      '检测到 SillyTavern 函数调用尚未开启或当前 API 不支持，请在“AI 响应配置”中勾选“启用函数调用”，或在设置中切换为“后置检查模式”。',
      '正文字数检查',
    );
  }
}

// 遵循酒馆助手文档规范：使用 $(() => ...) 等待酒馆页面加载完成，并在 pagehide 时自动卸载清理
if (typeof $ === 'function') {
  $(() => {
    initWordCountChecker();
  });
  $(window).on('pagehide', () => {
    cleanup();
  });
} else {
  initWordCountChecker();
}
