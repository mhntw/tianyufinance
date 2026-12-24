'use strict';
/* 弹窗版面基线门禁（2026-12-23，第二轮收敛）——
   把「统一骨架（标题固定 / 正文唯一滚动 / 按钮固定）+ 3 档宽度 + 一套中文正文排版」
   固化为静态断言，防止再出现「有的弹窗连标题一起滚、有的底部 16px 有的 32px、
   400/650/780/920 五种宽度并存、说明文字各自一套样式」。
   对应设计说明见 css/style.css 弹窗尺寸档位注释（.modal-box 上方）。 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const dialog = fs.readFileSync(path.join(ROOT, 'js/dialog-bridge.js'), 'utf8');
const fileSave = fs.readFileSync(path.join(ROOT, 'js/file-save-bridge.js'), 'utf8');
const settings = fs.readFileSync(path.join(ROOT, 'js/pages/settings/Settings.js'), 'utf8');

let pass = 0, fail = 0;
function check(cond, msg) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + msg);
  if (cond) pass++; else fail++;
}
function block(selector) {
  // 只取「行首选择器 + {」的真实规则，避免命中注释里的同名字符串
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('^' + esc + '\\s*\\{', 'm').exec(css);
  if (!m) return '';
  const start = m.index;
  const end = css.indexOf('}', start);
  return css.slice(start, end < 0 ? start + 400 : end + 1);
}

/* ① 统一骨架：.modal-box 纵向弹性盒子 = 固定标题 / 唯一滚动正文 / 固定按钮区 */
check(/\.modal-box\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/.test(block('.modal-box')),
  '弹窗容器统一为纵向 flex 盒子（overflow:hidden，滚动只发生在正文区）');
check(/\.modal-title\s*\{[^}]*flex:\s*0 0 auto;/.test(block('.modal-title'))
  && /\.modal-actions\s*\{[^}]*flex:\s*0 0 auto;/.test(block('.modal-actions')),
  '标题栏与按钮区固定不随正文滚动（flex:0 0 auto）');
check(/\.modal-title\s*\{[^}]*height:\s*42px;/.test(block('.modal-title')),
  '标题栏高度统一 42px');
check(/\.modal-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*padding:\s*var\(--sp-4\) var\(--sp-4\) 0;[^}]*overflow:\s*auto;/.test(block('.modal-body')),
  '正文 .modal-body 为唯一滚动区：flex:1 + min-height:0 + 16px 左右内边距 + 顶距由内容给出');
check(/\.modal-box > \.modal-body:last-child\s*\{[^}]*padding-bottom:\s*var\(--sp-4\);\s*\}/.test(css),
  '无按钮区的弹窗由 :last-child 补回 16px 底内边距');
check(!/#[\w-]+\s+\.modal-body\s*\{[^}]*padding\s*:/.test(css),
  '不得再按弹窗 id 覆盖 .modal-body 内边距（否则回到 12/16/0 混用）');
check(/\.modal-actions\s*\{[^}]*padding:\s*var\(--sp-4\);/.test(block('.modal-actions')),
  '按钮区内边距统一 16px');

/* ② 所有静态弹窗共用同一骨架：标题栏 + 正文容器 + 按钮区 */
const modalSections = html.split('<div class="modal"').slice(1);
const missingParts = modalSections.filter(function (sec) {
  const hasTitle = /class="modal-title"/.test(sec);
  const hasBody = /class="modal-body/.test(sec) || /class="settle-tmpl-body"/.test(sec);
  const hasActions = /class="modal-actions"/.test(sec);
  return !(hasTitle && hasBody && hasActions);
});
check(modalSections.length === 15 && missingParts.length === 0,
  `15 个静态弹窗均含 标题栏 + 正文容器 + 按钮区（缺项 ${missingParts.length} 个）`);
check(/<div class="modal-body form-grid">/.test(html) && !/<div class="form-grid">/.test(html),
  '#assetModal 的 .form-grid 直接作为 .modal-body（不再绕过正文容器）');
check(/class="modal-body" id="settleCheckBody"/.test(html)
  && !/\.(settle-check-modal-body|settle-check-box)\s*\{/.test(css)
  && !/settle-check-modal-body|settle-check-box/.test(html),
  '结账检查项弹窗并入 .modal-body 基线（移除私有 body/宽度类）');

/* ③ 表单行 / 说明句统一走 margin，不再各自带 padding（否则与 .modal-body 双重留白） */
check(/\.modal-box \.form-row > label\s*\{[^}]*text-align:\s*left;/.test(block('.modal-box .form-row > label')),
  '弹窗内表单标签左对齐（短标签不再贴 96px 栏右侧，避免「首行缩进」观感）');
check(/\.modal-box \.form-row\s*\{[^}]*padding:\s*0;/.test(block('.modal-box .form-row'))
  && /\.modal-box \.modal-body > \.form-row\s*\{[^}]*margin-top:\s*var\(--sp-4\);/.test(css)
  && /\.modal-box \.modal-body > \.form-row:first-child\s*\{[^}]*margin-top:\s*0;/.test(css),
  '弹窗表单行无左右 padding，行与行 16px 顶距、首行顶距归零');
check(/\.modal-box \.set-hint\s*\{[^}]*padding:\s*0;[^}]*margin:\s*var\(--sp-4\) 0 0;/.test(block('.modal-box .set-hint'))
  && /\.modal-box \.modal-body > \.set-hint:first-child\s*\{[^}]*margin-top:\s*0;/.test(css)
  && /\.modal-box \.set-hint \+ \.set-hint\s*\{[^}]*margin-top:\s*var\(--sp-2\);/.test(css),
  '弹窗说明句统一 16px 顶距、连续说明 8px 段距，无左右 padding');
check(/\.form-section-title\s*\{[^}]*padding:\s*var\(--sp-4\) 0 0;/.test(block('.form-section-title'))
  && /\.form-section-title:first-child\s*\{[^}]*padding-top:\s*0;/.test(css),
  '固定资产分组标题无左右 padding，首组顶距归零（由 .modal-body 提供 16px）');
check(!/\.modal-box\.modal-wide \.form-grid \.form-row\s*\{[^}]*padding:\s*var\(--sp-3\)/.test(css),
  '宽弹窗 .form-grid 行不再用更高优先级覆盖回 12px');
check(!/\.operator-guide\s*\{/.test(css) && !/\.operator-hint\s*\{/.test(css)
  && !/operator-guide|operator-hint/.test(html),
  '记账员弹窗说明并入通用 .set-hint（删除私有引导/说明样式）');
check(/id="subjNameTip"[^>]*class="set-hint"|class="set-hint" id="subjNameTip"/.test(html),
  '新增科目提示统一用 .set-hint（不再在弹窗里嵌 12px 内边距的 .k-tip）');

/* ④ 宽度规则：宽度由内容类型决定，禁止按弹窗 id 写死
   常规 400（基类）/ 列表自适应 400~780（.modal-wide）/ 超宽 920（.modal-wide.modal-xwide，仅固定资产）/ 双栏 1134 */
const idWidthRules = [...css.matchAll(/#([\w-]+)[^\n{]*\.modal-box[^\n{]*\{[^}]*width:\s*(\d+)px/g)];
check(idWidthRules.length === 0,
  `没有任何按弹窗 id 写死的宽度（实测 ${idWidthRules.length} 条：${idWidthRules.map(r => r[1] + '=' + r[2]).join('、') || '无'}）`);
check(/\.modal-box\s*\{[^}]*width:\s*400px;/.test(block('.modal-box')),
  '常规弹窗固定 400（单列表单 / 确认 / 说明 / 短列表）');
check(/\.modal-box\.modal-wide\s*\{[^}]*width:\s*fit-content;[^}]*min-width:\s*min\(400px,\s*calc\(100vw - 32px\)\);[^}]*max-width:\s*min\(780px,\s*calc\(100vw - 32px\)\);/.test(block('.modal-box.modal-wide')),
  '列表/表格弹窗 .modal-wide 宽度由内容决定（fit-content），限制在 400~780');
check(/\.modal-box\.modal-xwide\s*\{[^}]*width:\s*920px;[^}]*max-width:\s*min\(920px,\s*calc\(100vw - 32px\)\);/.test(block('.modal-box.modal-xwide'))
  && /\.settle-tmpl-box\s*\{[^}]*width:\s*1134px;/.test(block('.settle-tmpl-box')),
  '仅固定资产卡片固定 920、结账模板固定 1134（均受视口上限约束）');
check(/<div class="modal-box modal-wide">[\s\S]{0,200}从模板生成凭证/.test(html)
  && /<div class="modal-box modal-wide">[\s\S]{0,160}凭证回收站/.test(html)
  && /<div class="modal-box modal-wide">[\s\S]{0,160}变动记录/.test(html),
  '列表/表格类弹窗（从模板生成凭证、凭证回收站、变动记录）使用 .modal-wide 自适应宽度');
check(/<div class="modal" id="backupListModal"[\s\S]{0,180}<div class="modal-box">/.test(html)
  && /<div class="modal" id="trashPanelModal"[\s\S]{0,180}<div class="modal-box">/.test(html)
  && !/backupListModal[\s\S]{0,160}modal-wide/.test(html)
  && !/trashPanelModal[\s\S]{0,160}modal-wide/.test(html),
  '查看备份 / 回收站是「一行文案 + 小按钮」的单列短列表，走 400 常规档（不误挂 .modal-wide）');
check(/\.backup-item > span\s*\{[^}]*white-space:\s*normal;/.test(block('.backup-item > span')),
  '备份/回收站条目文案允许换行（400 档下不被省略号截掉日期与剩余天数）');
check(/<div class="modal-box modal-wide modal-xwide">/.test(html)
  && (html.match(/modal-xwide/g) || []).length === 1,
  '仅固定资产卡片使用 920 超宽档（.modal-xwide）');

/* ⑤ 窄窗保护与内联样式收敛 */
check(!/\.modal-box\.modal-wide\s*\{[^}]*overflow:\s*visible;/.test(block('.modal-box.modal-wide')),
  '宽弹窗不再 overflow:visible（窄窗下内容可滚、不溢出弹窗）');
check(/\.settle-tmpl-main\s*\{[^}]*min-width:\s*0;/.test(block('.settle-tmpl-main'))
  && /\.settle-tmpl-main\s*\{[^}]*padding:\s*0;/.test(block('.settle-tmpl-main'))
  && /\.settle-tmpl-head\s*\{[^}]*padding:\s*var\(--sp-4\) var\(--sp-5\);/.test(block('.settle-tmpl-head'))
  && /\.settle-tmpl-form\s*\{\s*padding:\s*var\(--sp-4\) var\(--sp-5\);/.test(block('.settle-tmpl-form')),
  '结账模板弹窗右栏补 min-width:0，标题与表单共用 24px 左右基线（无双重内边距）');
check(!/<div class="modal-body"[^>]*style="[^"]*padding/.test(html + dialog + fileSave + settings),
  '静态与动态弹窗的 .modal-body 均不内联 padding');
check(!/<div class="modal-body"[^>]*style="[^"]*line-height/.test(html + dialog + fileSave + settings),
  '动态弹窗不再内联 line-height（1.6 / 1.75 混用已收口）');
check(!/#btnAddDeptInForm[^>]*style="[^"]*flex:/.test(html)
  && /#assetModal #btnAddDeptInForm\s*\{[^}]*flex:\s*0 0 auto;/.test(css),
  '「＋部门」布局样式收进 #assetModal CSS，不再内联');

/* ⑥ 中文正文排版基线：行高 1.5、段距 8px、列表悬挂缩进 1em、长文本折行 */
check(/\.modal-body\s*\{[^}]*line-height:\s*var\(--lh-base\);/.test(block('.modal-body'))
  && /\.modal-body\s*\{[^}]*overflow-wrap:\s*break-word;/.test(block('.modal-body')),
  '中文正文统一 1.5 行高 + 长路径/URL 自动折行');
check(/\.modal-box \.modal-para\s*\{[^}]*margin:\s*0 0 var\(--sp-2\);[^}]*line-height:\s*var\(--lh-base\);/.test(block('.modal-box .modal-para'))
  && /\.modal-box \.modal-list\s*\{[^}]*margin:\s*0 0 var\(--sp-1\);[^}]*padding-left:\s*1em;\s*text-indent:\s*-1em;/.test(block('.modal-box .modal-list')),
  '中文段落 8px 段距、列表 4px 项距与 1em 悬挂缩进');
check(/\.modal-box \.set-hint\.modal-para\s*\{[^}]*margin:\s*var\(--sp-4\) 0 var\(--sp-2\);[^}]*padding:\s*0;/.test(block('.modal-box .set-hint.modal-para'))
  && /\.modal-box \.set-hint\.modal-list\s*\{[^}]*padding:\s*0 0 0 1em;\s*text-indent:\s*-1em;/.test(block('.modal-box .set-hint.modal-list'))
  && /\.modal-box \.set-hint\.modal-para:last-child\s*\{ margin-bottom: 0; \}/.test(css)
  && /\.modal-box \.set-hint\.modal-list:last-child\s*\{ margin-bottom: 0; \}/.test(css),
  '结构化说明段落 16px 顶距 / 8px 段距、列表悬挂缩进，且末段归零');
check(/\.modal-box \.modal-para:last-child,\s*\.modal-box \.modal-list:last-child\s*\{ margin-bottom: 0; \}/.test(css),
  '末段无多余下边距');
check(/\.form-hint\s*\{[^}]*line-height:\s*var\(--lh-base\);/.test(block('.form-hint'))
  && !/line-height:\s*1\.45/.test(block('#assetModal .form-row .form-hint')),
  '表单辅助提示统一 1.5 行高，不再 1.45 / 1.5 混用');
check(!/会计准则：小企业会计准则（2013）<br>/.test(html)
  && /class="set-hint modal-para">会计准则：小企业会计准则（2013）/.test(html)
  && (html.match(/class="set-hint modal-list"/g) || []).length === 2,
  '新建账套说明改为结构化中文段落 + 悬挂缩进列表，不再用 <br> 硬拼行');
check(!/\.vch-tpl-body\s*\{/.test(css) && !/\.ig-body\s*\{/.test(css)
  && !/vch-tpl-body|ig-body/.test(html + settings),
  '删除 .vch-tpl-body / .ig-body 私有内边距与失效类名（避免与 .modal-body 双重留白）');
check(!/modal-compact|operator-box/.test(html),
  '删除已无样式的 .modal-compact / .operator-box 历史类名');

console.log('\n' + (fail === 0
  ? `✓ ${pass} 项断言全部通过：弹窗版面基线一致`
  : `✗ ${fail} 项未通过（通过 ${pass}）`));
process.exitCode = fail === 0 ? 0 : 1;
