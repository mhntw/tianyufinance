#!/usr/bin/env node
/* 验证：结账页「计提折旧」系统默认卡 + 自建折旧模板拦截（2026-12-22）
 *
 * 【要守住的不变量】
 *   1) 系统模板 dep / profit 默认启用且始终启用、不可停用（store.settleTplEnabled 恒 true，
 *      加载/清理/迁移/保存一律锁定 enabled=true），结账页「计提折旧」「结转损益」卡始终显示；
 *      卡片与模板列表带「系统默认」角标，模板设置里开关置灰；
 *   2) 资产页与结账页共用 js/common/asset-depr-flow.js 的同一套流程（不复制两份）；
 *   3) 结账检查的 dep 项与系统模板始终启用同口径（系统模板不可停用，清单恒含 dep 项）；
 *   4) 自建折旧模板（分录贷方含累计折旧科目）被识别，生成凭证时被阻止并提示删除，
 *      保存分录时也不允许再建一个；
 *   5) 旧版残留 dep 记录（含 enabled=false）一律归一为启用并补 sysV=2。
 *
 * 用法：node tools/verify_settle_depr_card.js
 * 退出码：0 通过 / 1 有失败。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(ok, label, extra) {
  if (ok) { pass++; return; }
  fail++;
  console.log('  ✗ ' + label + (extra ? '  —— ' + extra : ''));
}
function section(name) { console.log('=== ' + name + ' ==='); }

/* ---------- 内存版环境：绝不触碰真实账套 ---------- */
const mem = {};
global.localStorage = {
  getItem: (k) => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: (k) => { delete mem[k]; }
};
global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
global.window = global;
global.__TAURI__ = {};
global.isTauri = false;
require(path.join(ROOT, 'js/storage.js'));
require(path.join(ROOT, 'js/store.js'));
const S = global.S;

const settleSrc = fs.readFileSync(path.join(ROOT, 'js/pages/settle/Settle.js'), 'utf8');
const assetSrc = fs.readFileSync(path.join(ROOT, 'js/pages/asset/Asset.js'), 'utf8');
const flowSrc = fs.readFileSync(path.join(ROOT, 'js/common/asset-depr-flow.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');

function baseBook(fixedAssets) {
  S.state = {};
  S.normalizeState();
  S.state.company = Object.assign({}, S.state.company, { startMonth: '2026-01', bookkeeper: '测试' });
  S.state.subjects = [
    { code: '1602', name: '累计折旧', cls: 'asset', normal: 'cr', level: 0, enabled: true },
    { code: '6602', name: '管理费用', cls: 'expense', normal: 'dr', level: 0, enabled: true },
    { code: '1002', name: '银行存款', cls: 'asset', normal: 'dr', level: 0, enabled: true },
    { code: '5401006', name: '折旧费', cls: 'expense', normal: 'dr', level: 0, enabled: true },
    { code: '3103', name: '本年利润', cls: 'revenue', normal: 'cr', level: 0, enabled: true },
    { code: '3104', name: '利润分配-未分配利润', cls: 'liability', normal: 'cr', level: 0, enabled: true }
  ];
  S.state.vouchers = [];
  S.state.closedPeriods = [];
  S.state.fixedAssets = fixedAssets || [];
  S.state.settleTemplates = [];
  S.persist = function () { };
  S.addLog = function () { };
}

(async function main() {
  /* ============ A. 系统模板 dep 默认启用 / 停用 ============ */
  section('A. 系统模板 dep 默认启用');
  baseBook();
  check(S.settleTplDefaultEnabled('dep') === true, 'A1 store.settleTplDefaultEnabled(dep) === true');
  check(S.settleTplEnabled('dep') === true, 'A2 账套无 dep 记录时 settleTplEnabled(dep) 默认 true');
  S.state.settleTemplates = [{ id: 'dep', enabled: false, sysV: 2 }];
  check(S.settleTplEnabled('dep') === true, 'A3 系统模板不可停用：账套 dep 记录 enabled=false 时仍返回 true');
  S.state.settleTemplates = [{ id: 'profit', enabled: false, sysV: 2 }];
  check(S.settleTplEnabled('profit') === true, 'A4 系统模板 profit 始终启用保持不变（记录 false 也返回 true）');
  S.state.settleTemplates = [];
  check(S.settleTplEnabled('cost') === false, 'A5 已下线的 cost 仍默认不启用');

  /* ============ B. 结账检查 dep 项随模板开关 ============ */
  section('B. 结账检查 dep 项与系统模板始终启用同口径');
  baseBook();
  let cl = S.settleChecklist('2026-03') || [];
  check(!!cl.filter((c) => c.key === 'dep')[0], 'B1 dep 启用时 settleChecklist 含 dep 项');
  S.state.settleTemplates = [{ id: 'dep', enabled: false, sysV: 2 }];
  cl = S.settleChecklist('2026-03') || [];
  const depOffItem = cl.filter((c) => c.key === 'dep')[0];
  check(!!depOffItem, 'B2 dep 记录 enabled=false 时 settleChecklist 仍含 dep 项（系统模板始终启用）');

  /* ============ C. 自建折旧模板识别 ============ */
  section('C. 自建折旧模板识别（isDeprVoucherTemplate）');
  baseBook();
  const realLike = {
    id: 'custom_1797297049434', name: '计提固定资产折旧', custom: true, enabled: true,
    template: [
      { summary: '计提固定资产折旧', code: '5401006', dr: 14767.47, cr: 0, dc: 'D' },
      { summary: '计提固定资产折旧', code: '1602', dr: 0, cr: 14767.47, dc: 'C' }
    ]
  };
  check(S.isDeprVoucherTemplate(realLike) === true, 'C1 绅蓝之星形态（借 5401006 贷 1602）被识别为自建折旧模板');
  const zeroAmtLike = {
    id: 'custom_x', name: '分摊折旧', custom: true,
    template: [
      { code: '6602', dc: 'D', dr: 0, cr: 0 },
      { code: '1602', dc: 'C', dr: 0, cr: 0 }
    ]
  };
  check(S.isDeprVoucherTemplate(zeroAmtLike) === true, 'C2 零金额模板（贷方 dc=C、cr=0）也按方向识别为折旧');
  const normalTpl = {
    id: 'custom_ok', name: '摊销房租', custom: true,
    template: [
      { code: '6602', dr: 100, cr: 0, dc: 'D' },
      { code: '1002', dr: 0, cr: 100, dc: 'C' }
    ]
  };
  check(S.isDeprVoucherTemplate(normalTpl) === false, 'C3 普通摊销模板（贷 银行存款）不误判');
  const debitAcc = {
    id: 'custom_clean', name: '清理资产', custom: true,
    template: [
      { code: '1602', dr: 100, cr: 0, dc: 'D' },
      { code: '1002', dr: 0, cr: 100, dc: 'C' }
    ]
  };
  check(S.isDeprVoucherTemplate(debitAcc) === false, 'C4 借方累计折旧（清理方向）不误判为折旧模板');
  check(S.isDeprVoucherTemplate({ id: 'dep', template: realLike.template }) === false,
    'C5 系统模板 dep 本身不是「自建折旧模板」');
  check(S.isDeprVoucherTemplate(normalTpl) === false && !S.isDeprVoucherTemplate(null), 'C6 空/非模板入参不抛错且返回 false');

  /* ============ D. 共享流程（js/common/asset-depr-flow.js）运行时 ============ */
  section('D. 共享计提流程运行时行为');
  function stripFlow() {
    return flowSrc
      .replace(/^\s*import\s+[\s\S]*?;\s*$/m, '')
      .replace(/^\s*export\s*\{[^}]*\};?\s*$/m, '');
  }
  function makeFlow(mockS) {
    const calls = { dep: [], changed: 0, sync: 0 };
    const toasts = [];
    const confirms = [];
    const answers = { confirm: [] };
    const H = {
      confirmAsync: async function (msg, opts) {
        confirms.push({ msg: msg, title: (opts && opts.title) || '' });
        return answers.confirm.length ? answers.confirm.shift() : true;
      },
      syncAll: function () { calls.sync++; }
    };
    const money = function (n) { return String(n); };
    const showToast = function (msg, level) { toasts.push({ msg: msg, level: level }); };
    const fn = new Function('H', 'S', 'money', 'showToast',
      stripFlow() + '\nreturn runAssetDepreciation;')(H, mockS, money, showToast);
    return { fn: fn, calls: calls, toasts: toasts, confirms: confirms, answers: answers };
  }

  {
    // D1 顺序闸门拦下：不调 depreciateMonth、不改页面
    const mockS = {
      depreciationOrderGuard: () => ({ ok: false, msg: '不能跳月' }),
      depreciateMonth: () => { throw new Error('不应调用'); }
    };
    const E = makeFlow(mockS);
    const r = await E.fn('2026-12', { checkedCount: 0, onChanged: () => { E.calls.changed++; } });
    check(r === false && E.toasts.length === 1 && E.toasts[0].msg === '不能跳月' && E.toasts[0].level === 'error',
      'D1 顺序闸门拒绝时直接 toast 错误并返回 false', JSON.stringify(E.toasts));
  }
  {
    // D2 成功计提：toast 成功文案、通知资产页与结账页刷新（两页同一流程）
    const mockS = {
      depreciationOrderGuard: () => ({ ok: true, last: '' }),
      deprVoucherIn: () => '',
      depreciationAlignPreview: () => ({ need: false }),
      depreciateMonth: (m) => ({ ok: true, voucher: { word: '记', no: 7 }, total: 10000, count: 2, aligned: 0 })
    };
    const E = makeFlow(mockS);
    const r = await E.fn('2026-12', { checkedCount: 0, onChanged: () => { E.calls.changed++; } });
    check(!!r && r.ok === true, 'D2 成功流程返回 depreciateMonth 结果');
    check(E.calls.changed === 1 && E.calls.sync === 1, 'D3 成功计提通知页面刷新（onChanged + syncAll）');
    check(E.toasts.length === 1 && /已计提 2026-12 折旧，生成凭证 记-7/.test(E.toasts[0].msg),
      'D4 成功提示与资产页原文案一致', JSON.stringify(E.toasts));
  }
  {
    // D5 资产页有勾选时：弹「与勾选无关」范围确认；取消则不计提
    const mockS = {
      state: { fixedAssets: [] },
      depreciationOrderGuard: () => ({ ok: true, last: '' }),
      deprVoucherIn: () => '',
      depreciationAlignPreview: () => ({ need: false }),
      depreciateMonth: () => ({ ok: true, voucher: { word: '记', no: 8 }, total: 5000, count: 1, aligned: 0 })
    };
    const E = makeFlow(mockS);
    E.answers.confirm = [false];
    const r1 = await E.fn('2026-12', { checkedCount: 3, onChanged: () => { E.calls.changed++; } });
    check(r1 === false && E.calls.changed === 0 && E.confirms.length === 1 && /与勾选无关/.test(E.confirms[0].msg)
      && E.confirms[0].title === '计提折旧范围', 'D5 有勾选时弹范围确认且说明与勾选无关；取消则不计提');
  }
  {
    // D6 结账页入口（checkedCount 未传=0）：不弹范围确认，直接计提
    const mockS = {
      depreciationOrderGuard: () => ({ ok: true, last: '' }),
      deprVoucherIn: () => '',
      depreciationAlignPreview: () => ({ need: false }),
      depreciateMonth: () => ({ ok: true, voucher: { word: '记', no: 9 }, total: 3000, count: 1, aligned: 0 })
    };
    const E = makeFlow(mockS);
    const r = await E.fn('2026-12', { onChanged: () => { E.calls.changed++; } });
    check(!!r && r.ok === true && E.confirms.length === 0, 'D6 结账页无勾选概念：不弹范围确认直接计提');
  }
  {
    // D7 已有凭证 + 重提预检被拦（含已清理资产）：在作废前阻止，不调 depreciateMonth
    const mockS = {
      depreciationOrderGuard: () => ({ ok: true, last: '' }),
      deprVoucherIn: () => '记-3',
      depreciationRedoAlignPreview: () => ({ blocked: true, msg: '本月折旧凭证包含已清理资产' }),
      depreciateMonth: () => { throw new Error('不应调用'); }
    };
    const E = makeFlow(mockS);
    const r = await E.fn('2026-12', { checkedCount: 0, onChanged: () => { E.calls.changed++; } });
    check(r === false && E.calls.changed === 0 && E.toasts.length === 1
      && /本月折旧凭证包含已清理资产/.test(E.toasts[0].msg), 'D7 重新计提预检被拦时零副作用');
  }
  {
    // D8 锚点对齐：store 拒绝 needAlign → 弹「折旧基准对齐」确认 → 带 align:true 重调
    let step = 0;
    const calls = [];
    const mockS = {
      depreciationOrderGuard: () => ({ ok: true, last: '' }),
      deprVoucherIn: () => '',
      depreciationAlignPreview: () => ({ need: true }),
      depreciateMonth: (m, opts) => {
        step++; calls.push({ m: m, opts: opts });
        if (step === 1) {
          return {
            ok: false, needAlign: true, last: '2026-09',
            preview: { cards: [{ from: '2026-09' }], periods: 5, total: 10000, last: '2026-09' },
            calibration: null
          };
        }
        return { ok: true, voucher: { word: '记', no: 10 }, total: 20000, count: 2, aligned: 10000 };
      }
    };
    const E = makeFlow(mockS);
    E.answers.confirm = [true];
    const r = await E.fn('2026-12', { checkedCount: 0, onChanged: () => { E.calls.changed++; } });
    check(!!r && r.ok === true && calls.length === 2 && calls[0].opts == null && calls[1].opts && calls[1].opts.align === true,
      'D8 对齐流程：先普通调用，确认后带 align:true 重调', JSON.stringify(calls));
    check(E.confirms.length === 1 && E.confirms[0].title === '折旧基准对齐'
      && /各卡基准|卡片累计折旧基准停在/.test(E.confirms[0].msg), 'D9 对齐确认框标题与说明就位');
  }

  /* ============ E. 页面接线（静态契约） ============ */
  section('E. 页面接线（静态契约）');
  check(/cardDepr:\s*'dep'/.test(settleSrc), 'E1 cardTplId 映射 cardDepr → dep');
  check(/id:\s*'dep',\s*name:\s*'计提折旧',\s*enabled:\s*true/.test(settleSrc),
    'E2 defaultSettleTemplates 含系统模板 dep（默认启用）');
  check(/function isSystemSettleTmpl\(t\)\s*\{[\s\S]{0,160}=== 'dep'/.test(settleSrc),
    'E3 isSystemSettleTmpl 认 dep 为系统模板');
  check(!/if \(st\.id === 'dep'\) return;/.test(settleSrc), 'E4 loadSettleTemplates 不再跳过 dep');
  check(/id:\s*'cardDepr',\s*system:\s*true/.test(settleSrc)
    && /applyCardEnabled\(deprCard,\s*S\.settleTplEnabled\('dep'\)\)/.test(settleSrc),
    'E5 renderSettleCards 生成系统卡 cardDepr 并按 settleTplEnabled(dep) 显隐');
  check(/onBtn\('btnDepVoucher',\s*onDepVoucher\)/.test(settleSrc), 'E6 btnDepVoucher 绑定 onDepVoucher');
  check(/async function onDepVoucher\(\)[\s\S]{0,500}runAssetDepreciation\(month/.test(settleSrc),
    'E7 结账页折旧按钮调用共享流程 runAssetDepreciation');
  check(/Asset\.js[\s\S]*runAssetDepreciation|runAssetDepreciation\(_assetPeriod\(\)/.test(assetSrc)
    && /from '\.\.\/\.\.\/common\/asset-depr-flow\.js/.test(assetSrc)
    && /from '\.\.\/\.\.\/common\/asset-depr-flow\.js/.test(settleSrc),
    'E8 资产页与结账页 import 同一个 asset-depr-flow 共享流程（不各写一份）');
  check(/S\.assetDeprDue\(fa, month\)/.test(settleSrc) && /S\._deprVoucherOf\(month\)/.test(settleSrc),
    'E9 折旧卡统计与凭证字号复用 store 单点口径（assetDeprDue / _deprVoucherOf）');
  check(/function genVoucherFromTpl\(t, silent\)\s*\{[\s\S]{0,1400}S\.isDeprVoucherTemplate\(t\)/.test(settleSrc)
    && /请使用系统自带的「计提折旧」或固定资产页的「计提折旧」功能。/.test(
      settleSrc.slice(settleSrc.indexOf('function genVoucherFromTpl'), settleSrc.indexOf('function genVoucherFromTpl') + 1600)),
    'E10 genVoucherFromTpl 拦截自建折旧模板并提示改用系统自带的计提折旧');
  check(/if \(t\.custom\)\s*\{[\s\S]{0,900}isDeprVoucherTemplate\([\s\S]{0,500}不能保存/.test(settleSrc),
    'E11 saveSettleTmplForm 保存分录时阻止创建自建折旧模板');
  check(/if \(isSystemSettleTmpl\(t\)\)\s*\{[^}]*o\.sysV = 2/.test(settleSrc)
    && /if \(isSystemSettleTmpl\(t\)\)\s*\{[^}]*o\.enabled = true/.test(settleSrc),
    'E12 系统模板快照锁定 enabled=true 并写入 sysV=2 标记');
  check(/if \(opts\.system\)\s*html`<span class="settle-card-system-tag">系统默认<\/span>`|opts\.system\s*\?\s*html`<span class="settle-card-system-tag">系统默认<\/span>`/.test(settleSrc)
    && /sysTag/.test(settleSrc.slice(settleSrc.indexOf('var headHtml'), settleSrc.indexOf('var headHtml') + 600))
    && /\.settle-card-system-tag\s*\{/.test(cssSrc),
    'E13 系统卡带「系统默认」角标（buildSettleCard 输出 + CSS 定义蓝色实底样式）');
  check(/var sysBadge = isSystemSettleTmpl\(t\) \? html`<span class="stm-badge">系统默认<\/span>`/.test(settleSrc),
    'E14 模板设置列表里系统模板带「系统默认」角标（一眼区分于自建模板）');
  check(/en\.checked = isSystem \? true : !!t\.enabled;\s*en\.disabled = isSystem;/.test(settleSrc)
    && /if \(isSystemSettleTmpl\(t\)\) \{ _tmplEnCb\.checked = true; return; \}/.test(settleSrc)
    && /if \(en\) t\.enabled = isSystemSettleTmpl\(t\) \? true : en\.checked;/.test(settleSrc),
    'E15 系统模板启用开关置灰锁定（fill 置灰 + change 忽略 + save 强制 true）');
  check(/var settingOp = opts\.system \? ''/.test(settleSrc)
    && /sysTag \+ settingOp/.test(settleSrc)
    && /\.settle-card-system-tag\s*\{[^}]*margin-left:\s*auto;/.test(cssSrc),
    'E13b 系统默认卡不再渲染「设置」链接，系统默认角标右移占据右上角（margin-left:auto）');
  check(/if \(id === 'profit' \|\| id === 'dep'\) return true;/.test(
    fs.readFileSync(path.join(ROOT, 'js/store.js'), 'utf8')),
    'E16 store.settleTplEnabled 对 profit / dep 恒 true（系统模板始终启用）');
  check(settleSrc.indexOf('procList.insertBefore(deprCard, procList.firstElementChild)')
    < settleSrc.indexOf('procList.insertBefore(profitCard, deprCard.nextSibling)')
    && /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/.test(cssSrc)
    && !/\.settle-card-list \.settle-card\[data-system\]\s*\{\s*grid-column:\s*span 2;/.test(cssSrc)
    && /\.settle-card-list \.settle-card\[data-system\] \+ \.settle-card\[data-custom\]/.test(cssSrc)
    && /\.settle-card-list \.settle-card\[data-system\] \+ \.settle-add-card/.test(cssSrc)
    && (cssSrc.match(/\.settle-card-list\s*\{[^}]*grid-template-columns/g) || []).length === 1
    && !/settle-card-row-break/.test(settleSrc),
    'E17 系统卡按「计提折旧 → 结转损益」排最前；3 列等宽固定（无降列 @media），自建卡/新增卡另起一行不与系统卡同行');
  check(/\.settle-card\[data-system\]\s*\{[^}]*background:\s*var\(--ty-blue-2\);[^}]*border-left:\s*3px solid var\(--ty-blue\);/.test(cssSrc),
    'E18 系统默认模板卡片淡蓝底 + 左侧品牌蓝竖条，与自建白卡区分');

  /* ---------- 汇总 ---------- */
  if (fail) {
    console.log('\n✗ 结账页计提折旧系统卡验证失败：' + fail + ' 项（通过 ' + pass + '）');
    process.exit(1);
  }
  console.log('\n✓ 结账页计提折旧系统卡验证通过：' + pass + ' 项');
  process.exit(0);
})().catch(function (e) {
  console.error(e && e.stack || e);
  process.exit(1);
});
