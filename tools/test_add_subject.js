#!/usr/bin/env node
'use strict';
/* addSubject / setOpening 真实实现回归。
 * 旧版本本脚本把 addSubject/setOpening 重写一遍，并且没有 default.json 就直接 exit 0 ——
 * 既没测到产品代码，又在干净环境里计为通过。现改为：加载真实 js/store.js，
 * 在构造账套的内存副本上调用 S.addSubject / S.setOpening，封死所有写盘路径。
 * 用法：node tools/test_add_subject.js
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');

global.window = global;
global.localStorage = { getItem: function () { return null; }, setItem: function () { }, removeItem: function () { } };
global.document = { getElementById: function () { return null; }, addEventListener: function () { }, querySelector: function () { return null; }, querySelectorAll: function () { return []; } };
global.__TAURI__ = {};
global.isTauri = false;
try { global.navigator = { userAgent: 'node' }; } catch (e) { /* Node 内置只读时无需设置 */ }
global.fetch = function () { return Promise.reject(new Error('no network')); };

const mod = require(path.join(ROOT, 'js', 'store.js'));
const S = mod.store;
const U = mod.util;
S.persist = function () { };
S.save = function () { return Promise.resolve(); };
S.addLog = function () { };
S.backupNow = function () { return Promise.resolve(true); };
S.state = {
  schemaVersion: S.SCHEMA_VERSION || 6,
  company: { name: '测试账套', startMonth: '2026-01' },
  subjects: [], vouchers: [], openingBalances: {}, fixedAssets: [],
  param: { voucherWord: '记' }
};
S.bookId = '__TEST_NO_SAVE__';
S._invalidate();

let pass = 0, fail = 0;
function T(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('addSubject / setOpening（真实 store 实现，构造账套内存副本）：');

console.log('\n【addSubject 段式子科目】');
const r1 = S.addSubject('1122', '应收账款', 'asset');
T('新增一级 1122 成功', r1.ok, r1.msg);
const s1 = S.subject('1122');
T('level=1、parent=空', !!s1 && s1.level === 1 && s1.parent === '');
T('cls/normal 来自类别定义', !!s1 && s1.cls === 'asset' && s1.normal === 'dr');

const r2 = S.addSubject('112201', '应收账款-测试', '');
T('子科目省略类别时继承父级 asset', r2.ok && S.subject('112201').cls === 'asset', r2.msg);
const s2 = S.subject('112201');
T('level=2、parent=1122', !!s2 && s2.level === 2 && s2.parent === '1122');

const r3 = S.addSubject('11220101', '客户A-货款', '', { qty: true, unit: '个' });
T('三级科目成功且带数量单位', r3.ok && S.subject('11220101').qty === true && S.subject('11220101').unit === '个', r3.msg);
T('三级 parent=112201、level=3', S.subject('11220101').parent === '112201' && S.subject('11220101').level === 3);

console.log('\n【最长真前缀：不等长编码】');
T('一级 2221 成功', S.addSubject('2221', '应交税费', 'liability').ok);
T('2221010（7 位）父=2221、level=2', S.addSubject('2221010', '7 位二级').ok && S.subject('2221010').parent === '2221' && S.subject('2221010').level === 2);
T('22210102（8 位）父=2221010、level=3', S.addSubject('22210102', '8 位三级').ok && S.subject('22210102').parent === '2221010' && S.subject('22210102').level === 3);
T('类别继承 liability', S.subject('2221010').cls === 'liability' && S.subject('22210102').cls === 'liability');

console.log('\n【拒绝条件】');
T('父不存在 999901 拒绝', !S.addSubject('999901', 'x', 'asset').ok);
T('重复 112201 拒绝', !S.addSubject('112201', 'y', 'asset').ok);
T('带点 1001.01 拒绝', !S.addSubject('1001.01', 'y', 'asset').ok);
T('非数字 abc 拒绝', !S.addSubject('abc', 'y', 'asset').ok);
T('无父的 5 位 10010 拒绝', !S.addSubject('10010', 'y', 'asset').ok);
T('类别无效拒绝', !S.addSubject('9901', 'y', 'bad-class').ok);
T('未成功的科目未写入表', !S.subject('999901') && !S.subject('9901') && !S.subject('10010'));

console.log('\n【setOpening 期初口径】');
const before = S.state.subjects.length;
const badParent = S.setOpening('1122', 100, 0);
T('父科目有子目禁录非零期初', !badParent.ok && !!badParent.msg);
T('被拒后科目表未变', S.state.subjects.length === before);
T('末级 11220101 可录期初', S.setOpening('11220101', 100, 0).ok);
T('有下级的 112201 仍禁录非零期初', !S.setOpening('112201', 100, 0).ok);
T('期初按定点整数存储', S.opening('11220101').dr === U.amt(100) && S.opening('11220101').cr === 0);
T('无子目 1001 可录期初', S.setOpening('1001', 500, 0).ok && S.opening('1001').dr === U.amt(500));
T('父有子目但全 0 清空允许', S.setOpening('1122', 0, 0, 0, 0, 0).ok);
T('期初改动作废总账缓存', (function () { S._glCache = { stale: 1 }; S.setOpening('1001', 600, 0); return Object.keys(S._glCache).length === 0; })());
T('期初覆盖为 600 后原 500 不再存在', S.opening('1001').dr === U.amt(600));
T('全 0 期初删除该键', (function () { S.setOpening('1001', 0, 0, 0, 0, 0); return !Object.prototype.hasOwnProperty.call(S.state.openingBalances, '1001'); })());

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
