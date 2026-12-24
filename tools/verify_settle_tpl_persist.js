#!/usr/bin/env node
/* 结账模板持久化验证：模板定义必须以**账套**为唯一权威（2026-10-21 定稿）
 *
 * 背景（两起真实报障）：
 *   · "结账模板不稳定，已经设置好了的会自动消失"（老机器从 v0.6.0 之前升级上来）
 *   · 根因：定义只写 localStorage['settle_templates_v1']，账套里只留 {id,enabled}。
 *     该键是全局单键：加载时按账套过滤、保存时把过滤后的子集整体覆盖回去 → 双账套互相抹掉；
 *     且 localStorage 按 WebView 来源隔离（2026-09-13 起标识符 com.chen.xzys → com.chen.ty），
 *     换版本/换电脑/清缓存即整体消失。
 *
 * 本脚本用**真实函数**（从 Settle.js 抽取，不是复刻）+ mock 的 localStorage/S 验证：
 *   ① 双账套互不覆盖    ② 清空 localStorage 仍不丢    ③ 迁移幂等
 *   ④ 删除不复活        ⑤ 空壳记录不渲染成死卡片      ⑥ 账套已有定义不被旧值覆盖
 *   ⑦ 迁移只并当前账套  ⑧ 静态卡口：两个写入方都不再写旧键
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SETTLE = path.join(ROOT, 'js/pages/settle/Settle.js');
const STORE = path.join(ROOT, 'js/store.js');
const settleSrc = fs.readFileSync(SETTLE, 'utf8');
const storeSrc = fs.readFileSync(STORE, 'utf8');

let pass = 0, fail = 0, skip = 0;
function check(ok, label, extra) {
  if (ok) { pass++; }
  else { fail++; console.log('  ✗ ' + label + (extra ? '  —— ' + extra : '')); }
}
function skipCase(label) { skip++; console.log('  - 跳过：' + label); }

/* ---------- 抽取真实函数（花括号配对，避免正则截断） ---------- */
function fnText(name) {
  const start = settleSrc.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('Settle.js 中找不到函数：' + name);
  let i = settleSrc.indexOf('{', start), depth = 0;
  for (; i < settleSrc.length; i++) {
    if (settleSrc[i] === '{') depth++;
    else if (settleSrc[i] === '}') { depth--; if (depth === 0) return settleSrc.slice(start, i + 1); }
  }
  throw new Error('函数花括号不平衡：' + name);
}
function varText(name) {
  const m = settleSrc.match(new RegExp('^var ' + name + ' = [^;]+;', 'm'));
  if (!m) throw new Error('Settle.js 中找不到变量：' + name);
  return m[0];
}

const FN_NAMES = ['defaultSettleTemplates', 'isSystemSettleTmpl', 'snapshotSettleTemplate', 'stateSettleTemplates',
  'syncTplEnabledFromStore', 'migrateLegacySettleTemplates', 'loadSettleTemplates',
  'writeSettleTemplatesToState', 'persistSettleTemplates', 'syncTplEnabledToStore'];

const code = [
  varText('SETTLE_TMPL_KEY'),
  FN_NAMES.map(fnText).join('\n'),
  'var settleTmplList = [];',
  'function setList(l) { settleTmplList = l; }',
  'function getList() { return settleTmplList; }',
  'function pushTpl(t) { settleTmplList.push(t); }',
  'function reload() { settleTmplList = loadSettleTemplates(); return settleTmplList; }',
  'return { reload: reload, persist: persistSettleTemplates, migrate: migrateLegacySettleTemplates,',
  '         cur: getList, setList: setList, pushTpl: pushTpl, load: loadSettleTemplates };'
].join('\n');

function makeEnv(bookId, state) {
  const mem = {};
  const ls = {
    getItem: k => (k in mem ? mem[k] : null),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: k => { delete mem[k]; }
  };
  const S = {
    bookId: bookId,
    state: state || {},
    _persists: 0,
    persist: function () { S._persists++; },
    /* 与 store.setBookFields 同口径：写多个顶层字段 → 落盘（本测试只计次数）。
       Settle.js 的写入已收口到这个受控入口（架构边界 B2），mock 必须跟上。 */
    setBookFields: function (obj) {
      if (!S.state || !obj) return false;
      Object.keys(obj).forEach(function (k) { S.state[k] = obj[k]; });
      S._persists++;
      return true;
    },
    /* 与 store.js 的 settleTplEnabled 同口径：系统模板 profit / dep 始终启用、不可停用；
       其它 id 读账套记录，未保存时默认关（cost 2026-11-03 下线） */
    settleTplEnabled: function (id) {
      if (id === 'profit' || id === 'dep') return true;
      const tpls = S.state.settleTemplates;
      if (Array.isArray(tpls)) {
        for (const t of tpls) { if (t && t.id === id) return t.enabled !== false; }
      }
      return false;
    }
  };
  S.state = state || {};
  const api = new Function('S', 'localStorage', code)(S, ls);
  return { S, mem, api };
}
const names = list => (list || []).map(t => t.id).join(',');
const has = (list, id) => (list || []).some(t => t && t.id === id);
const find = (list, id) => (list || []).filter(t => t && t.id === id)[0];
const tplDef = (code, amount) => [{ summary: 's', code: code, dr: amount, cr: 0 }];

/* ========== ① 账套为权威：双账套互不覆盖 ========== */
console.log('① 双账套互不覆盖');
{
  const A = makeEnv('A', { settleTemplates: [] });
  A.api.reload();
  A.api.pushTpl({ id: 'c1', name: '摊销A', custom: true, enabled: true, template: tplDef('1801', 100), word: '记' });
  A.api.persist();
  const aRec = find(A.S.state.settleTemplates, 'c1');
  check(!!aRec, 'A 保存后：定义应写进账套 state.settleTemplates');
  check(!!(aRec && aRec.template && aRec.template.length), 'A 保存后：账套里应有完整分录定义（不是只有 {id,enabled}）',
    JSON.stringify(aRec));
  check(A.mem.settle_templates_v1 === undefined, 'A 保存后：不应再写 localStorage 旧键（账套是唯一权威）',
    '实际写入了 ' + (A.mem.settle_templates_v1 || '').slice(0, 40));

  // 切到账套 B：独立 state，只点一次启用（旧实现在这里会把 A 的定义抹掉）
  A.S.bookId = 'B'; A.S.state = { settleTemplates: [] };
  A.api.reload();
  check(!has(A.api.cur(), 'c1'), 'B 账套不应看到 A 的自定义模板（账套隔离）');
  // 2026-12-22：系统模板 profit / dep 始终启用、不可停用（内存里改成 false 落盘仍锁定 true）
  // 仍验证「只改启用态也不许抹掉别的账套的定义」
  find(A.api.cur(), 'profit').enabled = false;
  A.api.persist();
  check(has(A.S.state.settleTemplates, 'profit'), 'B 保存后：B 的账套里应有 profit 记录');
  check(find(A.S.state.settleTemplates, 'profit').enabled === true,
    'B 保存后：系统模板 profit 始终启用（不可停用，落盘锁定 enabled=true）');

  // 切回 A
  A.S.bookId = 'A';
  A.S.state = JSON.parse(JSON.stringify({  // 模拟从磁盘重新载入 A
    settleTemplates: [Object.assign({}, aRec)]
  }));
  A.api.reload();
  check(has(A.api.cur(), 'c1'), '切回 A：c1 必须还在（旧实现在 B 保存时会把它的定义抹掉）', names(A.api.cur()));
  check(!!(find(A.api.cur(), 'c1') || {}).template, '切回 A：c1 的分录定义必须还在');
}

/* ========== ② 清空 localStorage（清缓存/换安装标识/换电脑）后仍不丢 ========== */
console.log('② 清空 localStorage 后仍不丢');
{
  const A = makeEnv('A', { settleTemplates: [{ id: 'c1', custom: true, enabled: true, name: 'x', template: tplDef('1801', 1) }] });
  A.mem.settle_templates_v1 = '[]';        // 旧键即使为空/丢失
  A.api.reload();
  check(has(A.api.cur(), 'c1'), '旧键为空时：模板应完全来自账套', names(A.api.cur()));
}

/* ========== ③④ 迁移：账套优先、只补缺、幂等；删除不复活 ========== */
console.log('③ 旧版迁移');
{
  const legacy = [
    { id: 'profit', name: '结转损益', enabled: false, summary: '旧摘要', template: [] },
    { id: 'dep', name: '计提折旧', enabled: true, summary: '旧摘要', template: [] },
    { id: 'c9', name: '旧自定义', custom: true, enabled: true, bookId: 'L', template: tplDef('1801', 9) },
    { id: 'cx', name: '别的账套', custom: true, enabled: true, bookId: 'OTHER', template: tplDef('1801', 8) },
    { id: 'fx', name: '期末调汇', custom: true, enabled: true, template: tplDef('1001', 1) }
  ];
  const E = makeEnv('L', { settleTemplates: [{ id: 'c9', enabled: true }] });   // 老账套里只有空壳
  E.mem.settle_templates_v1 = JSON.stringify(legacy);
  E.api.migrate();
  const st = E.S.state.settleTemplates;
  check(E.S.state._settleTplMigrated === true, '迁移后应打 _settleTplMigrated 标记（此后不再读旧键）');
  check(has(st, 'c9') && !!(find(st, 'c9').template || []).length, '空壳 c9 必须被旧定义替换（不能因同名跳过）',
    JSON.stringify(find(st, 'c9')));
  check(st.filter(t => t.id === 'c9').length === 1, 'c9 不应产生重复记录', '条数 ' + st.filter(t => t.id === 'c9').length);
  check(!has(st, 'cx'), '归属其它账套(bookId=OTHER)的模板不得并入当前账套');
  check(!has(st, 'fx'), '已下线的 fx 模板不得迁移进来');
  check(find(st, 'profit').enabled === true, '系统模板 profit 始终启用（不可停用：旧值 enabled=false 也不得关掉它）');
  check(!has(st, 'dep'), 'dep（计提折旧）为系统模板：不从旧 localStorage 迁移（定义用默认骨架，不继承旧键）');

  const before = JSON.stringify(E.S.state.settleTemplates), pBefore = E.S._persists;
  E.api.migrate();
  check(JSON.stringify(E.S.state.settleTemplates) === before, '迁移必须幂等：第二次不得改动任何模板记录');
  check(E.S._persists === pBefore, '迁移幂等：第二次不应再落盘');

  // 删除后刷新：不得被旧键复活
  E.api.setList(E.api.reload().filter(t => t.id !== 'c9'));
  E.api.persist();
  check(!has(E.S.state.settleTemplates, 'c9'), '删除 c9 后：账套里不应再有该记录');
  E.api.reload();
  check(!has(E.api.cur(), 'c9'), '删除后再次刷新：不得从旧 localStorage 复活');
}

/* ========== ⑤ 空壳不渲染成死卡片 ========== */
console.log('⑤ 空壳记录不渲染');
{
  const E = makeEnv('X', { settleTemplates: [{ id: 'ghost', custom: true, enabled: true }] });
  E.api.reload();
  check(!has(E.api.cur(), 'ghost'), '账套里只有 {id,enabled} 而没有分录定义的自定义模板不应进列表');
  check(has(E.api.cur(), 'profit'), '系统模板（结转损益）仍应正常在列表里');
  const depT = find(E.api.cur(), 'dep');
  check(!!depT && depT.enabled === true, 'dep（计提折旧）2026-12-22 恢复为系统模板：默认出现在列表且启用',
    JSON.stringify(depT));
  check(!!depT && depT.id === 'dep' && !depT.custom && depT.template && depT.template.length === 0,
    'dep 为系统模板（非自定义、无可编辑分录）');
}

/* ========== ⑤b 系统模板始终启用、不可停用 ========== */
console.log('⑤b 系统模板始终启用（不可停用）');
{
  const E = makeEnv('X', { settleTemplates: [{ id: 'dep', enabled: false, sysV: 2 }, { id: 'profit', enabled: false }] });
  E.api.reload();
  const depOff = find(E.api.cur(), 'dep');
  const profOff = find(E.api.cur(), 'profit');
  check(!!depOff && depOff.enabled === true,
    '账套里 dep 记录 enabled=false 时，列表仍强制启用（结账页始终显示计提折旧卡）');
  check(!!profOff && profOff.enabled === true,
    '账套里 profit 记录 enabled=false 时，列表仍强制启用（结账页始终显示结转损益卡）');
  // 再保存：系统模板一律写 enabled=true + sysV=2
  E.api.persist();
  const rec = find(E.S.state.settleTemplates, 'dep');
  check(!!rec && rec.enabled === true && rec.sysV === 2,
    'dep 落盘为启用态且带 sysV=2 标记', JSON.stringify(rec));
  const recP = find(E.S.state.settleTemplates, 'profit');
  check(!!recP && recP.enabled === true && recP.sysV === 2,
    'profit 落盘为启用态且带 sysV=2 标记', JSON.stringify(recP));
  const E2 = makeEnv('Y', { settleTemplates: [] });
  const depDef = find(E2.api.load(), 'dep');
  check(!!depDef && depDef.enabled === true,
    '账套里没有 dep 记录时回落系统默认启用（结账页默认出「计提折旧」卡）');
}

/* ========== ⑥ 账套已有定义不被旧值覆盖 ========== */
console.log('⑥ 账套优先');
{
  const E = makeEnv('L', { settleTemplates: [{ id: 'c1', custom: true, enabled: true, name: '新名', template: tplDef('1801', 5) }] });
  E.mem.settle_templates_v1 = JSON.stringify([{ id: 'c1', custom: true, enabled: false, name: '旧名', template: tplDef('1001', 5) }]);
  E.api.migrate();
  const r = find(E.S.state.settleTemplates, 'c1');
  check(r.name === '新名' && r.template[0].code === '1801', '账套里已有完整定义时，旧 localStorage 值不得覆盖它',
    JSON.stringify(r));
}

/* ========== ⑦ 未知业务字段必须整体保留（白名单漏字段的回归） ========== */
console.log('⑦ 字段完整性');
{
  const E = makeEnv('A', { settleTemplates: [] });
  E.api.reload();
  /* 2026-11-03：cost / dep 模板均已下线，改用 profit + 两个「当前未知的字段」验证整体保留语义 ——
     这才是这条断言的原始目的（拒绝字段白名单），不再绑定某个具体模板的字段名。 */
  const tpl = find(E.api.cur(), 'profit');
  Object.assign(tpl, {
    summaryText: '结转{month}损益（自定义摘要）', voucherDate: 'period',
    futureFieldA: 'v1', futureFieldB: 42
  });
  E.api.persist();
  const r = find(E.S.state.settleTemplates, 'profit') || {};
  check(r.summaryText === '结转{month}损益（自定义摘要）' && r.voucherDate === 'period'
    && r.futureFieldA === 'v1' && r.futureFieldB === 42,
    '模板业务字段（含当前未知字段）必须整体存进账套（拒绝字段白名单，宁可多存不可少存）', JSON.stringify(r));
}

/* ========== ⑧ 静态卡口 ========== */
console.log('⑧ 静态卡口');
check(!/localStorage\.setItem\(\s*SETTLE_TMPL_KEY/.test(settleSrc),
  'Settle.js 不得再写 localStorage 旧键（只读迁移源）');
check(!/settle_templates_v1/.test(storeSrc),
  'store.js 不得再出现 settle_templates_v1（第二个写入方会让账套重新分裂成两套真值）');
check(!/localStorage\.setItem\(\s*STL_KEY/.test(storeSrc), 'store.js 不得再写 STL_KEY');
/* 系统模板（结转损益 / 计提折旧）只读：界面全锁 + 保存入口硬拒绝；
   只锁 UI、不重置历史已存参数（见 ⑦ 的整体保留语义）。 */
const formFn = settleSrc.slice(settleSrc.indexOf('function fillSettleTmplForm('), settleSrc.indexOf('function fillWordOptions('));
const selFn = settleSrc.slice(settleSrc.indexOf('function selectSettleTemplate('), settleSrc.indexOf('function fillSubjectField('));
check(/if \(isSystemSettleTmpl\(t\)\) \{ showToast\('系统默认模板不可修改'/.test(settleSrc),
  '系统模板保存入口必须硬拒绝修改（绕过界面也不改字段）');
check(/wd\.disabled = isSystem/.test(formFn) && /sm\.readOnly = isSystem/.test(formFn)
  && /cardHd\.style\.display = isSystem \? 'none'/.test(formFn)
  && /saveBtn\.style\.display = isSystem \? 'none'/.test(formFn),
  '系统模板的凭证字/日期/摘要与保存按钮一律锁定或隐藏');
check(/ptEl\.readOnly = sysReadOnly/.test(selFn) && /ps\.disabled = sysReadOnly/.test(selFn),
  '结转损益系统参数（转入科目 / 凭证分类）只读展示，不可修改');

/* ---------- 汇总 ---------- */
if (fail) {
  console.log('\n✗ 结账模板持久化验证失败：' + fail + ' 项（通过 ' + pass + (skip ? '，跳过 ' + skip : '') + '）');
  process.exit(1);
}
console.log('\n✓ 结账模板持久化验证通过：' + pass + ' 项' + (skip ? '，跳过 ' + skip : ''));
process.exit(0);
