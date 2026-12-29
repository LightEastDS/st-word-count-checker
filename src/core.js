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

// 兼容 ESM / CommonJS / 浏览器全局内联
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TOOL_NAME,
    PROMPT_INJECT_ID,
    SCRIPT_STORAGE_KEY,
    COUNT_MODE_LABELS,
    DEFAULT_EXCLUDED_TAGS,
    DEFAULT_CONFIG,
    normalizeConfig,
    resolveBounds,
    formatPercentNumber,
    extractBodyText,
    stripMarkdownSyntax,
    countCleanText,
    analyzeBodyWordCount,
    buildToolResponse,
    buildInjectedPrompt,
    buildToolDescription,
    buildRevisionInstruction,
    isExclusiveWordCountToolMessage,
    findCleanupToolMessageIds,
  };
}
