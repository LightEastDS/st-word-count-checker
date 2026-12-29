import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const corePath = path.join(__dirname, 'src', 'core.js');
const runtimePath = path.join(__dirname, 'src', 'tavern_script.js');
const distDir = path.join(__dirname, 'dist');

const coreRaw = fs.readFileSync(corePath, 'utf8');
const runtimeRaw = fs.readFileSync(runtimePath, 'utf8');
const { DEFAULT_CONFIG } = require('./src/core.js');

// 剥离 core.js 尾部的 CommonJS 导出块，以便在酒馆助手 iframe IIFE 中零污染运行
const coreStripped = coreRaw.replace(/\n\/\/ 兼容 ESM \/ CommonJS \/ 浏览器全局内联[\s\S]*$/, '').trim();

const bundledJs = `/**
 * ============================================================================
 * SillyTavern AI 正文字数检查工具（基于酒馆助手 JS-Slash-Runner / TavernHelper）
 * ============================================================================
 * 功能简介：
 * 1. 通过 SillyTavern 原生 Function Calling 注册 \`check_body_word_count\` 工具，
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

${indentBlock(coreStripped, 2)}

${indentBlock(runtimeRaw.trim(), 2)}
})();
`;

const scriptInfo = `【AI 正文字数检查工具 v1.2.0】
基于酒馆助手 (JS-Slash-Runner) + SillyTavern 函数调用开发。

■ 使用前提
1. 使用 Chat Completion API，并在 SillyTavern「AI 响应配置」中勾选「启用函数调用」。
2. 若使用推理模型，建议在「交错思考」中选择「活跃工具链」以保持多轮自检上下文。
3. 建议「工具调用递归限制」≥ 5（需大于本脚本的单轮最大自检次数，默认 3 次）。

■ 入口与快捷按钮
- 🪄 左下角魔法棒菜单 → 「字数检查设置」：调整字数区间/目标误差、自动修正开关、统计口径、快捷按钮显示与实时测字
- ✨ 立即修正：最新回复未达标时自动在输入框上方弹出，点击即可按精确差距修订（可在设置中关闭弹出）
- 🔄 开关字数检查 / 🔍 检测最新楼层（可在设置中分别控制是否常驻显示）

■ 省额度（按次计费 API 如 Gemini）推荐配置
在「字数检查设置」中将工作模式设为「后置检查模式」并关闭「不达标时自动修正」：达标仅耗 1 次请求，未达标时弹出「立即修正」按钮由你按需点击修正。`;

const scriptPackage = {
  type: 'script',
  enabled: false,
  name: 'AI正文字数检查工具',
  id: 'st-word-count-checker-v1',
  content: bundledJs,
  info: scriptInfo,
  button: {
    enabled: true,
    buttons: [
      { name: '✨ 立即修正', visible: false },
      { name: '🔄 开关字数检查', visible: false },
      { name: '🔍 检测最新楼层', visible: false },
    ],
  },
  data: {
    word_count_checker: DEFAULT_CONFIG,
  },
};

fs.mkdirSync(distDir, { recursive: true });

const jsOutPath = path.join(distDir, 'word_count_checker.js');
const jsonOutPath = path.join(distDir, '酒馆助手脚本-AI正文字数检查工具.json');

fs.writeFileSync(jsOutPath, bundledJs, 'utf8');
fs.writeFileSync(jsonOutPath, JSON.stringify(scriptPackage, null, 2) + '\n', 'utf8');

console.log(`Built:\n  - ${jsOutPath} (${bundledJs.length} bytes)\n  - ${jsonOutPath}`);

function indentBlock(str, spaces) {
  const pad = ' '.repeat(spaces);
  return str
    .split('\n')
    .map((line) => (line.length > 0 ? pad + line : line))
    .join('\n');
}
