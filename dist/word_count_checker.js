/**
 * ============================================================================
 * SillyTavern AI 正文字数检查工具（基于酒馆助手 JS-Slash-Runner / TavernHelper）
 * ============================================================================
 * 功能简介：
 * 1. 通过 SillyTavern 原生 Function Calling 注册 `check_body_word_count` 工具，
 *    并自动注入提示词要求 AI 输出正文前先调用工具核验正文字数。
 * 2. 精确统计正文（支持自动剔除思维链/状态栏/代码块/Markdown，或提取指定正文标签），
 *    计算缺多少或超了多少字与百分比（例如：缺少345字（12%））。
 * 3. 未达标时引导 AI 扩写/精简并复检，字数符合要求后再正式输出最终正文；
 *    支持输出后自动清理中间草稿工具消息，防止上下文膨胀。
 * 4. 内置可视化设置面板、实时测字预览、一键修订最新楼层，以及不支持函数调用模型时的
 *    后置检查与自动修订兜底模式。
 *
 * 使用前提（工具自检模式）：
 * - 已安装并启用 酒馆助手 (JS-Slash-Runner v4.x) 与 SillyTavern Chat Completion API
 * - 在 SillyTavern「AI 响应配置」中勾选「启用函数调用 (Enable function calling)」
 * - 建议将「工具调用递归限制」设为 5 或以上（大于本工具的单轮最大自检次数）
 * ============================================================================
 */
(() => {
  'use strict';

  /**
   * SillyTavern 正文字数检查工具 - 核心纯逻辑模块
   * 负责正文提取、标签与格式过滤、多模式字数统计、差距与百分比计算、提示词与工具回复生成。
   * 无外部运行时依赖，既可直接内联进酒馆助手脚本，也可在 Node.js 中独立测试。
   */

  const TOOL_NAME = 'check_body_word_count';
  const PROMPT_INJECT_ID = 'st_word_count_checker_prompt_v1';
  const SCRIPT_STORAGE_KEY = 'st_word_count_checker_config_v1';

  const COUNT_MODE_LABELS = {
    non_whitespace: '非空白字符（汉字/字母/数字/标点，不含空格换行）',
    word_style: 'Word 风格（汉字按字、英文/数字按词）',
    cjk_only: '纯中文汉字（不含标点、英文、数字、空白）',
    all_chars: '全部字符（含空格与换行）',
  };

  const DEFAULT_EXCLUDED_TAGS = [
    'think',
    'thinking',
    'thought',
    'cot',
    'CoT',
    'details',
    'summary',
    'status',
    'status_bar',
    'UpdateVariable',
    'options',
    'choices',
    'script',
    'style',
  ];

  const DEFAULT_CONFIG = {
    enabled: true,
    /**
     * 工作模式:
     * - 'tool_calling': 优先使用 SillyTavern 函数调用，让 AI 输出正文前先调用工具自检（推荐）
     * - 'hybrid': 函数调用 + 输出后若未达标则自动后台修订兜底
     * - 'post_only': 不注册工具，仅在 AI 输出后检查并可选自动修订（适合不支持函数调用的模型）
     */
    workMode: 'tool_calling',
    /**
     * 目标设定方式:
     * - 'range': 直接设定最少/最多字数 (minChars ~ maxChars，maxChars=0 表示不设上限)
     * - 'target': 设定目标字数 + 允许上下浮动百分比 (targetChars ± tolerancePercent%)
     */
    targetMode: 'range',
    minChars: 2000,
    maxChars: 3000,
    targetChars: 2500,
    tolerancePercent: 10,

    /** 字数统计方式: 'non_whitespace' | 'word_style' | 'cjk_only' | 'all_chars' */
    countMode: 'non_whitespace',
    /** 是否排除中英文标点符号 */
    excludePunctuation: false,
    /** 是否在统计前去除常见 Markdown 格式符号（如 **、*、#、>、链接URL） */
    stripMarkdown: true,
    /** 是否自动排除代码块（```...```） */
    stripCodeBlocks: true,

    /**
     * 正文提取标签名（留空表示直接统计整段文本扣除排除标签后的内容）。
     * 例如填 "content" 或 "story"，则会优先提取 <content>...</content> 内部文本作为正文。
     */
    bodyTag: '',
    /** 需要从正文中剔除的 XML/HTML 成对标签名列表（逗号或换行分隔） */
    excludedTags: DEFAULT_EXCLUDED_TAGS.join(', '),
    /** 额外自定义排除正则（每行一条，支持 /pattern/flags 或纯 pattern，默认全局匹配） */
    customExcludeRegexes: '',

    /** 单轮回复允许 AI 调用字数检查工具的最大次数（建议小于酒馆“工具调用递归限制”，如 3~4） */
    maxCheckRounds: 3,
    /** 是否自动向提示词注入字数要求与工具调用规范 */
    autoInjectPrompt: true,
    /** 注入深度（in_chat 模式下，0 表示最新消息之后） */
    injectDepth: 0,
    /** 注入角色: 'system' | 'user' */
    injectRole: 'system',
    /** 自定义附加提示词（可选，追加在自动提示词末尾） */
    customPromptNote: '',

    /**
     * 工具调用完成后如何处理本工具产生的中间草稿消息:
     * - 'delete': 最终正文输出后自动清理仅包含本工具的草稿消息，避免聊天界面杂乱与上下文暴涨（推荐）
     * - 'keep': 保留所有工具调用气泡，方便查看每一轮自检过程
     */
    toolHistoryPolicy: 'delete',
    /** 工具调用过程中是否弹出实时进度 Toast 通知 */
    showToolToast: true,
    /** 最终正文落地后是否弹出字数复检结果 Toast */
    showPostCheckToast: true,
    /** 落地复检未达标时是否自动调用 AI 后台修正（默认关闭以节省按次计费的 API 额度） */
    autoRevise: false,
    /** 开启自动修正时的最大重试次数 */
    fallbackMaxRetries: 1,

    /** 字数未达标时是否在输入框上方弹出「立即修正」按钮 */
    showFixNowButton: true,
    /** 是否在输入框上方常驻显示「开关字数检查」快捷按钮 */
    showToggleButton: false,
    /** 是否在输入框上方常驻显示「检测最新楼层」快捷按钮 */
    showInspectButton: false,
  };

  /**
   * 合并并规整配置对象，确保所有数值都在安全范围内。
   */
  function normalizeConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const merged = Object.assign({}, DEFAULT_CONFIG, src);

    merged.enabled = Boolean(merged.enabled);
    if (!['tool_calling', 'hybrid', 'post_only'].includes(merged.workMode)) {
      merged.workMode = DEFAULT_CONFIG.workMode;
    }
    if (!['range', 'target'].includes(merged.targetMode)) {
      merged.targetMode = DEFAULT_CONFIG.targetMode;
    }

    merged.minChars = clampInt(merged.minChars, 0, 500000, DEFAULT_CONFIG.minChars);
    merged.maxChars = clampInt(merged.maxChars, 0, 500000, DEFAULT_CONFIG.maxChars);
    if (merged.maxChars > 0 && merged.minChars > merged.maxChars) {
      const tmp = merged.minChars;
      merged.minChars = merged.maxChars;
      merged.maxChars = tmp;
    }

    merged.targetChars = clampInt(merged.targetChars, 1, 500000, DEFAULT_CONFIG.targetChars);
    merged.tolerancePercent = clampNumber(merged.tolerancePercent, 0, 99, DEFAULT_CONFIG.tolerancePercent);

    if (!Object.prototype.hasOwnProperty.call(COUNT_MODE_LABELS, merged.countMode)) {
      merged.countMode = DEFAULT_CONFIG.countMode;
    }
    merged.excludePunctuation = Boolean(merged.excludePunctuation);
    merged.stripMarkdown = Boolean(merged.stripMarkdown);
    merged.stripCodeBlocks = Boolean(merged.stripCodeBlocks);

    merged.bodyTag = typeof merged.bodyTag === 'string' ? merged.bodyTag.trim().replace(/^[<</]+|[>]+$/g, '') : '';
    merged.excludedTags = typeof merged.excludedTags === 'string' ? merged.excludedTags : DEFAULT_CONFIG.excludedTags;
    merged.customExcludeRegexes = typeof merged.customExcludeRegexes === 'string' ? merged.customExcludeRegexes : '';

    merged.maxCheckRounds = clampInt(merged.maxCheckRounds, 1, 20, DEFAULT_CONFIG.maxCheckRounds);
    merged.autoInjectPrompt = Boolean(merged.autoInjectPrompt);
    merged.injectDepth = clampInt(merged.injectDepth, 0, 100, DEFAULT_CONFIG.injectDepth);
    merged.injectRole = merged.injectRole === 'user' ? 'user' : 'system';
    merged.customPromptNote = typeof merged.customPromptNote === 'string' ? merged.customPromptNote : '';

    merged.toolHistoryPolicy = merged.toolHistoryPolicy === 'keep' ? 'keep' : 'delete';
    merged.showToolToast = Boolean(merged.showToolToast);
    merged.showPostCheckToast = Boolean(merged.showPostCheckToast);
    // 兼容旧配置：若旧版明确设为 hybrid 且未显式指定 autoRevise，则沿用自动修正开启
    if (typeof src.autoRevise === 'undefined' && merged.workMode === 'hybrid') {
      merged.autoRevise = true;
    } else {
      merged.autoRevise = Boolean(merged.autoRevise);
    }
    merged.fallbackMaxRetries = clampInt(merged.fallbackMaxRetries, 1, 5, DEFAULT_CONFIG.fallbackMaxRetries);
    merged.showFixNowButton = Boolean(merged.showFixNowButton);
    merged.showToggleButton = Boolean(merged.showToggleButton);
    merged.showInspectButton = Boolean(merged.showInspectButton);

    return merged;
  }

  function clampInt(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function clampNumber(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * 解析当前生效的目标上下限与理想中值。
   */
  function resolveBounds(config) {
    const cfg = normalizeConfig(config);
    if (cfg.targetMode === 'target') {
      const target = Math.max(1, cfg.targetChars);
      const tolRatio = cfg.tolerancePercent / 100;
      const min = Math.max(1, Math.round(target * (1 - tolRatio)));
      const max = Math.max(min, Math.round(target * (1 + tolRatio)));
      return {
        mode: 'target',
        target,
        tolerancePercent: cfg.tolerancePercent,
        min,
        max,
        sweetSpot: target,
        rangeLabel:
          cfg.tolerancePercent > 0
            ? `${min} ~ ${max} 字（目标 ${target} 字 ±${formatPercentNumber(cfg.tolerancePercent)}%）`
            : `精确 ${target} 字`,
      };
    }

    const min = cfg.minChars;
    const max = cfg.maxChars;
    let sweetSpot;
    let rangeLabel;
    if (min > 0 && max > 0) {
      sweetSpot = Math.round((min + max) / 2);
      rangeLabel = min === max ? `${min} 字` : `${min} ~ ${max} 字`;
    } else if (min > 0) {
      sweetSpot = Math.round(min * 1.1);
      rangeLabel = `不少于 ${min} 字`;
    } else if (max > 0) {
      sweetSpot = Math.round(max * 0.85);
      rangeLabel = `不超过 ${max} 字`;
    } else {
      sweetSpot = 2000;
      rangeLabel = '未设置限制';
    }

    return {
      mode: 'range',
      target: sweetSpot,
      tolerancePercent: 0,
      min,
      max,
      sweetSpot,
      rangeLabel,
    };
  }

  /**
   * 格式化百分比数字：整数不带小数位（如 12），否则保留 1 位小数（如 12.3）。
   */
  function formatPercentNumber(percent) {
    if (!Number.isFinite(percent)) return '0';
    const rounded = Math.round(percent * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  /**
   * 解析单行正则配置：支持 `/pattern/flags` 或直接写 `pattern`。
   */
  function parseRegexLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;
    const literalMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
    try {
      if (literalMatch) {
        const flags = literalMatch[2].includes('g') ? literalMatch[2] : literalMatch[2] + 'g';
        return new RegExp(literalMatch[1], flags);
      }
      return new RegExp(trimmed, 'gs');
    } catch {
      return null;
    }
  }

  /**
   * 从文本中提取并清洗正文内容。
   */
  function extractBodyText(rawText, config) {
    const cfg = normalizeConfig(config);
    let text = typeof rawText === 'string' ? rawText : '';
    let usedBodyTag = false;

    // 1. 剔除 HTML 注释
    text = text.replace(/<!--[\s\S]*?-->/g, '');

    // 2. 剔除代码块（例如状态栏 HTML 前端代码块）
    if (cfg.stripCodeBlocks) {
      text = text.replace(/```[\s\S]*?```/g, '');
    }

    // 3. 先剔除配置的非正文成对标签（如 thinking / details / status / UpdateVariable），
    // 防止思维链内部示例性地提及正文标签导致误提取。
    const excludedTagList = cfg.excludedTags
      .split(/[,，\n\r;；]+/)
      .map((t) => t.trim().replace(/^[<</]+|[>]+$/g, ''))
      .filter(Boolean);

    for (const tag of excludedTagList) {
      if (cfg.bodyTag && tag.toLowerCase() === cfg.bodyTag.toLowerCase()) {
        continue;
      }
      const escaped = escapeRegExp(tag);
      // 清除完整成对标签
      text = text.replace(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, 'gi'), '');
      // 清除自闭合或残留孤立标签标记本身
      text = text.replace(new RegExp(`<\\/?${escaped}(?:\\s[^>]*)?\\/?>`, 'gi'), '');
    }

    // 4. 提取正文标签（若配置了 bodyTag 且文本中存在该标签）
    if (cfg.bodyTag) {
      const tagPattern = escapeRegExp(cfg.bodyTag);
      const regex = new RegExp(`<${tagPattern}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagPattern}>`, 'gi');
      const matches = [];
      let m;
      while ((m = regex.exec(text)) !== null) {
        if (m[1]) matches.push(m[1]);
      }
      if (matches.length > 0) {
        text = matches.join('\n');
        usedBodyTag = true;
      }
    }

    // 5. 应用用户自定义排除正则
    if (cfg.customExcludeRegexes.trim()) {
      const lines = cfg.customExcludeRegexes.split(/\r?\n/);
      for (const line of lines) {
        const re = parseRegexLine(line);
        if (re) {
          text = text.replace(re, '');
        }
      }
    }

    // 6. 去除常见 Markdown / HTML 排版标签符号（保留文字内容）
    if (cfg.stripMarkdown) {
      text = stripMarkdownSyntax(text);
    }

    return {
      cleanedText: text.trim(),
      usedBodyTag,
    };
  }

  /**
   * 去除 Markdown 标记与常见内联 HTML 标签，保留实际可读文本。
   */
  function stripMarkdownSyntax(text) {
    let out = text;
    // 图片 ![alt](url) -> alt
    out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // 链接 [text](url) -> text
    out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // 行内代码 `code` -> code
    out = out.replace(/`([^`]+)`/g, '$1');
    // 标题前缀 # / 引用前缀 > / 分割线 --- *** ___
    out = out.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
    out = out.replace(/^[ \t]*>[ \t]?/gm, '');
    out = out.replace(/^[ \t]*([-*_])(?:\s*\1){2,}[ \t]*$/gm, '');
    // 粗体 / 斜体 / 删除线标记（仅移除成对包裹符号，保留正文）
    out = out.replace(/(\*\*\*|___)(?=\S)([\s\S]*?\S)\1/g, '$2');
    out = out.replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2');
    out = out.replace(/(?<!\*)\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1');
    // 去除纯 HTML 尖括号标签（如 <br>, <p>, <span>, </span>），保留尖括号内的普通中文对话或比较符号
    out = out.replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s+[^<>]*)?\/?>/g, '');
    return out;
  }

  /**
   * 移除标点符号（兼容 Unicode 标点与常见中英文符号）。
   */
  function stripPunctuation(text) {
    return text.replace(/[\p{P}\p{S}]/gu, '');
  }

  /**
   * 按指定模式统计已清洗文本的字数，并返回详细组成。
   */
  function countCleanText(cleanedText, config) {
    const cfg = normalizeConfig(config);
    const text = typeof cleanedText === 'string' ? cleanedText : '';
    const processed = cfg.excludePunctuation ? stripPunctuation(text) : text;

    const cjkMatches = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ebef}]/gu) || [];
    const cjkKanaHangulMatches =
      text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2ebef}]/gu) || [];
    const latinWordMatches = text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) || [];
    const numberMatches = text.match(/\d+(?:\.\d+)?/g) || [];
    const punctuationMatches = text.match(/[\p{P}\p{S}]/gu) || [];
    const nonWhitespaceCount = Array.from(processed.replace(/\s+/g, '')).length;
    const allCharsCount = Array.from(processed).length;

    let count = 0;
    switch (cfg.countMode) {
      case 'cjk_only':
        count = cjkMatches.length;
        break;
      case 'word_style': {
        // 每个中日韩表意/假名/谚文字符记 1，每个连续英文词或数字串记 1；若不排除标点则加上其余非空白符号
        const baseWords = cjkKanaHangulMatches.length + latinWordMatches.length + numberMatches.length;
        if (cfg.excludePunctuation) {
          count = baseWords;
        } else {
          const rest = text
            .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2ebef}]/gu, '')
            .replace(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g, '')
            .replace(/\d+(?:\.\d+)?/g, '')
            .replace(/\s+/g, '');
          count = baseWords + Array.from(rest).length;
        }
        break;
      }
      case 'all_chars':
        count = allCharsCount;
        break;
      case 'non_whitespace':
      default:
        count = nonWhitespaceCount;
        break;
    }

    return {
      count,
      breakdown: {
        cjkChars: cjkMatches.length,
        latinWords: latinWordMatches.length,
        numbers: numberMatches.length,
        punctuations: punctuationMatches.length,
        nonWhitespaceChars: Array.from(text.replace(/\s+/g, '')).length,
        allChars: Array.from(text).length,
      },
    };
  }

  /**
   * 获取当前统计口径的简明描述。
   */
  function describeCountMode(config) {
    const cfg = normalizeConfig(config);
    const label = COUNT_MODE_LABELS[cfg.countMode];
    if (cfg.countMode === 'cjk_only') return label;
    if (cfg.countMode === 'all_chars') {
      return `${label}${cfg.excludePunctuation ? '（不含标点）' : ''}`;
    }
    return `${label}${cfg.excludePunctuation ? '（不含标点）' : '（含标点）'}`;
  }

  /**
   * 对任意文本执行完整的正文提取、字数统计与合规性判定。
   */
  function analyzeBodyWordCount(rawText, config) {
    const cfg = normalizeConfig(config);
    const bounds = resolveBounds(cfg);
    const { cleanedText, usedBodyTag } = extractBodyText(rawText, cfg);
    const { count, breakdown } = countCleanText(cleanedText, cfg);

    const hasMin = bounds.min > 0;
    const hasMax = bounds.max > 0;

    let status = 'pass';
    let diff = 0;
    let percent = 0;
    let referenceBound = bounds.sweetSpot;
    let deltaText = '符合要求';
    let targetDeltaNote = '';
    let suggestion = '';

    if (hasMin && count < bounds.min) {
      status = 'too_short';
      diff = bounds.min - count;
      referenceBound = bounds.min;
      percent = (diff / bounds.min) * 100;
      const pctStr = formatPercentNumber(percent);
      deltaText = `缺少${diff}字（${pctStr}%）`;

      const toSweetSpot = Math.max(diff, bounds.sweetSpot - count);
      if (bounds.mode === 'target' && bounds.tolerancePercent > 0) {
        const diffFromTarget = bounds.target - count;
        const pctFromTarget = formatPercentNumber((diffFromTarget / bounds.target) * 100);
        targetDeltaNote = `距中心目标 ${bounds.target} 字少 ${diffFromTarget} 字（${pctFromTarget}%）`;
      }
      suggestion =
        toSweetSpot > diff
          ? `建议扩写约 ${diff} ~ ${toSweetSpot} 字（调整至约 ${bounds.sweetSpot} 字左右，避免贴边再次不足）`
          : `建议至少扩写 ${diff} 字（调整至约 ${bounds.sweetSpot} 字左右）`;
    } else if (hasMax && count > bounds.max) {
      status = 'too_long';
      diff = count - bounds.max;
      referenceBound = bounds.max;
      percent = (diff / bounds.max) * 100;
      const pctStr = formatPercentNumber(percent);
      deltaText = `超出${diff}字（${pctStr}%）`;

      const toSweetSpot = Math.max(diff, count - bounds.sweetSpot);
      if (bounds.mode === 'target' && bounds.tolerancePercent > 0) {
        const diffFromTarget = count - bounds.target;
        const pctFromTarget = formatPercentNumber((diffFromTarget / bounds.target) * 100);
        targetDeltaNote = `距中心目标 ${bounds.target} 字多 ${diffFromTarget} 字（${pctFromTarget}%）`;
      }
      suggestion =
        toSweetSpot > diff
          ? `建议精简约 ${diff} ~ ${toSweetSpot} 字（调整至约 ${bounds.sweetSpot} 字左右，避免贴边再次超出）`
          : `建议至少精简 ${diff} 字（调整至约 ${bounds.sweetSpot} 字左右）`;
    } else {
      status = 'pass';
      const marginParts = [];
      if (hasMin) marginParts.push(`高于下限 ${count - bounds.min} 字`);
      if (hasMax) marginParts.push(`低于上限 ${bounds.max - count} 字`);
      deltaText = marginParts.length > 0 ? `符合要求（${marginParts.join('，')}）` : '符合要求';
      if (bounds.mode === 'target') {
        const offset = count - bounds.target;
        const offsetPct = formatPercentNumber((Math.abs(offset) / bounds.target) * 100);
        const sign = offset > 0 ? '+' : offset < 0 ? '-' : '±';
        targetDeltaNote = `距中心目标 ${bounds.target} 字偏差 ${sign}${Math.abs(offset)} 字（${offsetPct}%）`;
      }
    }

    return {
      passed: status === 'pass',
      status,
      count,
      diff,
      percent: Math.round(percent * 10) / 10,
      percentText: `${formatPercentNumber(percent)}%`,
      referenceBound,
      deltaText,
      targetDeltaNote,
      suggestion,
      bounds,
      countMode: cfg.countMode,
      countModeLabel: describeCountMode(cfg),
      excludePunctuation: cfg.excludePunctuation,
      usedBodyTag,
      cleanedText,
      breakdown,
    };
  }

  /**
   * 构造工具调用返回给 AI 的清晰中文反馈文本。
   */
  function buildToolResponse(analysis, round, config) {
    const cfg = normalizeConfig(config);
    const maxRounds = cfg.maxCheckRounds;
    const lines = [];

    if (analysis.passed) {
      lines.push('【字数检查结果：已达标】');
      lines.push(`- 统计口径：${analysis.countModeLabel}`);
      lines.push(`- 当前正文字数：${analysis.count} 字`);
      lines.push(`- 目标字数要求：${analysis.bounds.rangeLabel}`);
      lines.push(`- 核验结论：${analysis.deltaText}`);
      if (analysis.targetDeltaNote) lines.push(`- 目标偏差：${analysis.targetDeltaNote}`);
      lines.push(`- 自检轮次：第 ${round} / ${maxRounds} 次`);
      lines.push('');
      lines.push('【下一步要求】');
      lines.push(
        '字数已完全符合要求！请现在直接向用户输出最终回复正文。请保持正文内容与刚才通过检查的草稿一致，不要大幅增删，也不要再调用本工具。',
      );
      return lines.join('\n');
    }

    const reachedLimit = round >= maxRounds;
    const statusLabel = analysis.status === 'too_short' ? '字数不足' : '字数超出';
    lines.push(
      reachedLimit
        ? `【字数检查结果：未达标（${statusLabel}，已达最大自检次数）】`
        : `【字数检查结果：未达标（${statusLabel}）】`,
    );
    lines.push(`- 统计口径：${analysis.countModeLabel}`);
    lines.push(`- 当前正文字数：${analysis.count} 字`);
    lines.push(`- 目标字数要求：${analysis.bounds.rangeLabel}`);
    lines.push(`- 差距统计：${analysis.deltaText}`);
    if (analysis.targetDeltaNote) lines.push(`- 目标偏差：${analysis.targetDeltaNote}`);
    lines.push(`- 自检轮次：第 ${round} / ${maxRounds} 次${reachedLimit ? '（已达上限）' : ''}`);
    lines.push('');
    lines.push('【下一步要求】');

    if (reachedLimit) {
      const actionWord = analysis.status === 'too_short' ? '扩写补足' : '精简压缩';
      lines.push(
        `已达到本轮最大自检次数（${maxRounds} 次），为避免触发对话中断，请不要再调用 ${TOOL_NAME}。请根据以上差距（${analysis.deltaText}，${analysis.suggestion}）直接做最后一次${actionWord}，然后向用户输出最终正文。`,
      );
    } else {
      lines.push(
        `当前正文尚未达标，请勿直接输出正文给用户。${analysis.suggestion}，修改完成后请再次将完整正文传入 ${TOOL_NAME} 进行复检，直到返回“已达标”后再正式输出正文。`,
      );
    }

    return lines.join('\n');
  }

  /**
   * 生成注入给 AI 的系统提示词（支持工具调用模式与纯后检模式）。
   */
  function buildInjectedPrompt(config) {
    const cfg = normalizeConfig(config);
    const bounds = resolveBounds(cfg);
    const bodyTagHint = cfg.bodyTag
      ? `本次正文字数仅统计 <${cfg.bodyTag}>...</${cfg.bodyTag}> 标签内的正文内容。`
      : '本次正文字数仅统计叙事正文内容（自动排除思维链、状态栏、变量更新块、代码块等非正文标签）。';

    const lines = ['[正文字数控制与自检要求]'];
    lines.push(`- 目标正文字数：${bounds.rangeLabel}。`);
    lines.push(`- 统计口径：${describeCountMode(cfg)}。${bodyTagHint}`);

    if (cfg.workMode !== 'post_only') {
      lines.push(
        `- 强制校验流程：在正式向用户输出正文之前，必须先拟定完整正文草稿并调用工具 \`${TOOL_NAME}\`（将完整正文填入 \`body_text\` 参数，不可省略或使用省略号）。`,
      );
      lines.push(
        `- 达标后输出：若工具反馈字数不足或超出（会精确给出缺少/超出字数及百分比），请勿直接输出，必须根据反馈扩写或精简草稿并再次调用 \`${TOOL_NAME}\` 复检（最多 ${cfg.maxCheckRounds} 次）；仅在工具返回“已达标”后再向用户输出最终正文。`,
      );
    } else {
      lines.push('- 请严格将正文字数控制在目标范围内，尽量接近推荐中值后再输出。');
    }

    if (cfg.customPromptNote.trim()) {
      lines.push(`- 补充说明：${cfg.customPromptNote.trim()}`);
    }

    return lines.join('\n');
  }

  /**
   * 构造工具定义中的 description，动态包含当前字数要求。
   */
  function buildToolDescription(config) {
    const cfg = normalizeConfig(config);
    const bounds = resolveBounds(cfg);
    return [
      `精确统计正文草稿的字数，并判断是否符合当前目标要求（${bounds.rangeLabel}）。`,
      '若不达标，会返回精确的缺少或超出字数及百分比（例如：缺少345字（12%）），以及修改建议。',
      '在正式向用户输出正文前，必须先将完整正文草稿传入本工具核验；字数符合要求（返回“已达标”）后再向用户输出最终正文。',
    ].join('');
  }

  /**
   * 构造后置自动修订 / 手动一键修订时发给 AI 的精准反馈指令。
   */
  function buildRevisionInstruction(analysis, config) {
    const cfg = normalizeConfig(config);
    const direction = analysis.status === 'too_short' ? '扩写充实细节、动作、对话与氛围描写' : '精简冗余修饰与重复描写';
    const tagNote = cfg.bodyTag ? `请保持原有的 <${cfg.bodyTag}>...</${cfg.bodyTag}> 正文标签及其他结构格式不变。` : '请保持原有的排版与状态栏/格式结构不变。';
    return [
      '【系统字数复检未通过 — 请修订上一条回复】',
      `上一条回复的正文字数为 ${analysis.count} 字，不符合目标要求（${analysis.bounds.rangeLabel}），${analysis.deltaText}。`,
      `请在不改变核心剧情走向、人物性格与文风的前提下，${direction}（${analysis.suggestion}）。`,
      `${tagNote}请直接输出修订后的完整回复，不要输出道歉、说明或字数汇报。`,
    ].join('\n');
  }

  /**
   * 判断一条 SillyTavern 原始 chat 消息是否“仅由本字数检查工具产生的工具调用系统消息”。
   * 严防误删其他插件（天气、骰子、搜索等）的工具调用记录。
   */
  function isExclusiveWordCountToolMessage(chatMsg, toolName = TOOL_NAME) {
    if (!chatMsg || typeof chatMsg !== 'object') return false;
    if (!chatMsg.is_system) return false;
    const invocations = chatMsg.extra && chatMsg.extra.tool_invocations;
    if (!Array.isArray(invocations) || invocations.length === 0) return false;
    return invocations.every((inv) => inv && inv.name === toolName);
  }

  /**
   * 从指定的最新助手楼层向上回溯，收集紧邻其前方的、仅属于本工具的中间草稿消息索引列表。
   * 遇到用户消息、普通助手消息或其他插件的工具消息即停止。
   */
  function findCleanupToolMessageIds(chatArray, assistantMessageId, toolName = TOOL_NAME) {
    if (!Array.isArray(chatArray) || typeof assistantMessageId !== 'number') return [];
    if (assistantMessageId <= 0 || assistantMessageId >= chatArray.length) return [];

    const targetMsg = chatArray[assistantMessageId];
    if (!targetMsg || targetMsg.is_user || targetMsg.is_system) return [];

    const toDelete = [];
    for (let i = assistantMessageId - 1; i >= 0; i--) {
      const msg = chatArray[i];
      if (isExclusiveWordCountToolMessage(msg, toolName)) {
        toDelete.push(i);
      } else {
        break;
      }
    }
    return toDelete.reverse();
  }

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
})();
