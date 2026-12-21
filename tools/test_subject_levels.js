#!/usr/bin/env node
'use strict';
/* 验证科目层级 / 父子关系：全部调用产品实现，不再在测试里重写一套规则。
 *   · 新增科目、level/parent：js/store.js 的 S.addSubject / S.subjects
 *   · 全部下级：js/store.js 的 S.childCodesOf
 *   · 直属下级（多栏账分栏）：从 js/pages/ledger/Ledger.js 源码提取 childSubjectsOf
 *   · 科目层级展示：从 js/pages/report/_shared.js 源码提取 subjectLevel
 * 全程内存账套，persist 被封死，不读不写真实账套。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadStore() {
  global.window = global;
  global.localStorage = { getItem: function () { return null; }, setItem: function () { }, removeItem: function () { } };
  global.document = { getElementById: function () { return null; }, addEventListener: function () { }, querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
  global.__TAURI__ = {};
  global.isTauri = false;
  try { global.navigator = { userAgent: 'node' }; } catch (e) { /* Node 内置只读时无需设置 */ }
  global.fetch = function () { return Promise.reject(new Error('no network')); };

  const mod = require(path.join(ROOT, 'js', 'store.js'));
  const S = mod.store;
  S.persist = function () { };
  S.save = function () { return Promise.resolve(); };
  S.addLog = function () { };
  S.backupNow = function () { return Promise.resolve(true); };
  S.state = {
    schemaVersion: S.SCHEMA_VERSION || 6,
    company: { name: '测试账套', startMonth: '2026-01' },
    subjects: [], vouchers: [], openingBalances: [], fixedAssets: [],
    param: { voucherWord: '记' }
  };
  S.bookId = '__TEST_NO_SAVE__';
  S._invalidate();
  return S;
}

// 从产品源码提取函数求值（不是复制一份实现）：跳过注释/字符串中的花括号，避免截断函数体。
function extractFunction(src, name) {
  const m = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{').exec(src);
  if (!m) throw new Error('源码里找不到函数 ' + name);
  let depth = 0;
  for (let j = src.indexOf('{', m.index); j < src.length; j++) {
    const ch = src[j], next = src[j + 1];
    if (ch === '/' && next === '/') { while (j < src.length && src[j] !== '\n') j++; continue; }
    if (ch === '/' && next === '*') { j += 2; while (j + 1 < src.length && !(src[j] === '*' && src[j + 1] === '/')) j++; j++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch; j++;
      while (j < src.length) { if (src[j] === '\\') { j += 2; continue; } if (src[j] === q) break; j++; }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (!depth) return src.slice(m.index, j + 1); }
  }
  throw new Error('函数 ' + name + ' 的括号未闭合');
}

const S = loadStore();
const childSubjectsOf = new Function('S', extractFunction(fs.readFileSync(path.join(ROOT, 'js/pages/ledger/Ledger.js'), 'utf8'), 'childSubjectsOf') + '\nreturn childSubjectsOf;')(S);
const subjectLevel = new Function('S', extractFunction(fs.readFileSync(path.join(ROOT, 'js/pages/report/_shared.js'), 'utf8'), 'subjectLevel') + '\nreturn subjectLevel;')(S);

let pass = 0, fail = 0;
function T(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}
function add(code, name, cls) { return S.addSubject(code, name, cls); }
function codes(list) { return list.map(function (s) { return s.code; }); }

console.log('科目层级 / 父子关系（调用产品实现）：');

console.log('\n【S.addSubject 写入 level / parent】');
T('一级 1122 新增成功', add('1122', '应收账款', 'asset').ok);
T('一级 level=1、parent 为空', S.subject('1122').level === 1 && S.subject('1122').parent === '');
T('二级 112201 新增成功', add('112201', '应收账款-客户A', 'asset').ok);
T('二级 level=2、parent=1122', S.subject('112201').level === 2 && S.subject('112201').parent === '1122');
T('三级 11220101 新增成功', add('11220101', '客户A-货款', 'asset').ok);
T('三级 level=3、parent=112201', S.subject('11220101').level === 3 && S.subject('11220101').parent === '112201');
T('二级 112202 新增成功', add('112202', '应收账款-客户B', 'asset').ok);
T('非前缀 1001 新增成功', add('1001', '库存现金', 'asset').ok);

console.log('\n【最长真前缀：兼容 4+3+2 位混长编码】');
T('2221 一级新增成功', add('2221', '应交税费', 'liability').ok);
T('2221010（7 位）挂在 2221 下、level=2', add('2221010', '7 位二级', 'liability').ok && S.subject('2221010').parent === '2221' && S.subject('2221010').level === 2);
T('22210102（8 位）挂在 2221010 下、level=3', add('22210102', '8 位三级', 'liability').ok && S.subject('22210102').parent === '2221010' && S.subject('22210102').level === 3);

console.log('\n【编码格式与父科目存在性】');
T('带点 1001.01 被拒', !add('1001.01', '非法', 'asset').ok);
T('非数字 abc 被拒', !add('abc', '非法', 'asset').ok);
T('无父的 5 位 99010 被拒', !add('99010', '非法', 'asset').ok);
T('父不存在 999901 被拒', !add('999901', '非法', 'asset').ok);
T('重复 112201 被拒', !add('112201', '重复', 'asset').ok);

console.log('\n【S.childCodesOf 全部下级】');
T('1122 的全部下级 = 3', S.childCodesOf('1122').length === 3, codes(S.childCodesOf('1122').map(c => ({ code: c }))).join(','));
T('1122 下级含 112201/11220101/112202', ['112201', '11220101', '112202'].every(c => S.childCodesOf('1122').indexOf(c) >= 0));
T('1122 下级不含非前缀 1001', S.childCodesOf('1122').indexOf('1001') < 0);
T('112201 下级仅 11220101', S.childCodesOf('112201').length === 1 && S.childCodesOf('112201')[0] === '11220101');
T('一级 1001 无下级', S.childCodesOf('1001').length === 0);

console.log('\n【多栏账直属子目（Ledger.childSubjectsOf 源码）】');
const d1122 = codes(childSubjectsOf('1122'));
T('1122 直属 = 112201/112202', d1122.length === 2 && d1122.indexOf('112201') >= 0 && d1122.indexOf('112202') >= 0, d1122.join(','));
T('1122 直属不含孙级 11220101', d1122.indexOf('11220101') < 0);
const d112201 = codes(childSubjectsOf('112201'));
T('112201 直属 = 11220101', d112201.length === 1 && d112201[0] === '11220101', d112201.join(','));
const d2221 = codes(childSubjectsOf('2221'));
T('混长编码：2221 直属只有 2221010', d2221.length === 1 && d2221[0] === '2221010', d2221.join(','));
const d2221010 = codes(childSubjectsOf('2221010'));
T('混长编码：2221010 直属只有 22210102', d2221010.length === 1 && d2221010[0] === '22210102', d2221010.join(','));

console.log('\n【科目层级展示（_shared.subjectLevel 源码）】');
T('1122 → 1 级', subjectLevel('1122') === 1);
T('11220101 → 3 级', subjectLevel('11220101') === 3);
T('2221010（7 位）→ 2 级（不按长度硬算）', subjectLevel('2221010') === 2);
T('22210102 → 3 级', subjectLevel('22210102') === 3);

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
