'use strict';
/* 统一科目选择组件回归：加载真实 SubjectPicker.js，验证 打开/关闭/重开/输入联想 + onPick(科目) + limit + matchSubjectCode */
const fs = require('fs');
const path = require('path');

class El {
  /* dataset 必须提供：真实 DOM 元素一定有，而 bindSubjectPicker 的幂等标记就挂在它上面。
     早先的 mock 缺这一项，导致「重复绑定保护」在测试里根本不生效（测不出来）。 */
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this._cls = new Set(); this._h = {}; this._attrs = {}; this.dataset = {}; this.parentNode = null; this.value = ''; this.innerHTML = ''; this.textContent = ''; }
  get classList() { const s = this; return { add: c => s._cls.add(c), remove: c => s._cls.delete(c), contains: c => s._cls.has(c) }; }
  get className() { return Array.from(this._cls).join(' '); }
  set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  setAttribute(k, v) { this._attrs[k] = v; }
  getAttribute(k) { return this._attrs[k]; }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(x => x !== this); this.parentNode = null; } }
  addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn); }
  removeEventListener() {}
  dispatch(t, e) { (this._h[t] || []).forEach(fn => fn(Object.assign({ type: t, preventDefault() {}, stopPropagation() {} }, e || {}))); }
  querySelectorAll() { return []; }
  contains(n) { return n === this; }
  closest(sel) { if (sel === '.subj-range-btn' && this._cls.has('subj-range-btn')) return this; return null; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 30, width: 200, height: 30 }; }
  focus() { global.document.activeElement = this; this.dispatch('focus'); }
}
const body = new El('body');
const docHandlers = [];
global.document = { body, activeElement: null, createElement: t => new El(t), getElementById: () => null, addEventListener: (t, fn) => docHandlers.push([t, fn]) };
global.window = { innerHeight: 800, scrollX: 0, scrollY: 0, addEventListener: () => {} };
global.$ = () => null;
global.__TY_HELPERS__ = { esc: s => String(s == null ? '' : s) };
/* app.js 提供的通用键盘/浮层原语（真实环境由 app.js 定义，本文件在 ESM 之前加载）。
   这里按同一契约实现最小版：bindOutsideClose 在 document 上挂监听并按
   isOpen / el / ignore（选择器 | 元素 | 判定函数）判定；pushEsc 只入栈，本测试不触发 Esc。 */
global.TYKeyboard = {
  focusables: () => [],
  bindOutsideClose(opt) {
    global.document.addEventListener(opt.event || 'click', function (e) {
      if (!opt.isOpen || !opt.isOpen()) return;
      const t = e.target;
      if (!t || !t.closest) return;
      const el = (typeof opt.el === 'function') ? opt.el() : opt.el;
      if (!el) return;
      if (el.contains(t)) return;
      for (const ig of (opt.ignore || [])) {
        if (typeof ig === 'string') { if (t.closest(ig)) return; }
        else if (typeof ig === 'function') { if (ig(t)) return; }
        else if (ig && ig.contains && ig.contains(t)) return;
      }
      opt.close();
    });
  },
  pushEsc() { return {}; },
  removeEsc() {}
};
const fireDocument = (t, target) => docHandlers.filter(h => h[0] === t).forEach(h => h[1]({ type: t, target, preventDefault() {}, stopPropagation() {} }));
const popOf = () => body.children.filter(c => c._cls && c._cls.has('subj-range-pop'))[0] || null;
const popCount = () => body.children.filter(c => c._cls && c._cls.has('subj-range-pop')).length;

let src = fs.readFileSync(path.join(__dirname, '..', 'js', 'components', 'SubjectPicker.js'), 'utf8');
src = src.replace(/^import[^\n]*\n/gm, '').replace(/export\s+/g, '');
/* 组件引导块已收口到 common/helpers.js —— 它的 import 行被上面整行删掉，故这里把 H / esc 作为
   形参注入（与 subjectFullName 同一做法）。取值来自 harness_boot（helpers.js 的求值结果），
   这样壳不必自己再抄一遍引导块。 */
const BOOT = require('./harness_boot.js').installBootImports(global, path.join(__dirname, '..'));
const { bindSubjectPicker, matchSubjectCode } = new Function('subjectFullName', 'H', 'esc',
  src + '\n;return { bindSubjectPicker, matchSubjectCode };')((code, name) => code + ' ' + name, BOOT.H, BOOT.esc);

const subs = [{ code: '1001', name: '库存现金' }, { code: '1002', name: '银行存款' }, { code: '6601', name: '管理费用' }];
let bad = 0;
const ck = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) bad++; };

const input = new El('input');
bindSubjectPicker(input, { getSubjects: () => subs.slice(), onPick: () => {} });
input.focus(); ck(popCount() === 1, '聚焦 → 弹出');
fireDocument('mousedown', input); ck(popCount() === 1, '点输入框本身不误关');
fireDocument('mousedown', new El('div')); ck(popCount() === 0, '点外部 → 关闭');
input.focus(); fireDocument('mousedown', new El('div')); input.focus();
ck(popCount() === 1, '外部关闭后再次点击 → 能重开（回归）');
fireDocument('mousedown', new El('div')); input.value = '1002'; input.dispatch('input', {});
ck(popCount() === 1, '关闭态输入编码 → 重开并显示（回归）');

// onPick 回传 (code, 科目对象)
const picks = [];
const in2 = new El('input');
bindSubjectPicker(in2, { getSubjects: () => subs.slice(), onPick: (code, s) => picks.push([code, s]) });
in2.focus(); in2.dispatch('keydown', { key: 'Enter' });
ck(picks.length === 1 && picks[0][0] === '1001' && picks[0][1] && picks[0][1].name === '库存现金', 'onPick 回传 (code, 科目对象)');

// limit 生效
const in3 = new El('input');
bindSubjectPicker(in3, { getSubjects: () => subs.slice(), limit: 2 });
in3.focus();
const list = popOf().children[0];
ck((list.innerHTML.match(/subj-range-row/g) || []).length === 2, 'limit=2 时 3 个科目只渲染 2 行');

// 只读输入框不弹层（系统模板「转入科目」只读展示时点击不能改值）
fireDocument('mousedown', new El('div')); // 先关掉 in3 的弹层，避免干扰计数
const roPicks = [];
const inRo = new El('input');
inRo.readOnly = true;
bindSubjectPicker(inRo, { getSubjects: () => subs.slice(), onPick: (code) => roPicks.push(code) });
inRo.focus(); inRo.dispatch('click', {}); inRo.value = '1002'; inRo.dispatch('input', {});
ck(popCount() === 0 && roPicks.length === 0, 'readOnly 输入框聚焦/点击/输入均不弹科目层');

// matchSubjectCode（查凭证科目过滤用）
ck(matchSubjectCode(null, '1001') === true, 'matchSubjectCode(null) = 全部命中');
ck(matchSubjectCode(new Set(['1001']), '1001') === true && matchSubjectCode(new Set(['1001']), '1002') === false, 'matchSubjectCode(集合) 精确命中');

/* ---- 幂等保护（2026-09-19 加固后补测）----
 * 同一元素上重复 bindSubjectPicker 会让事件触发两次（浮层一开就被自己关掉），
 * 而且不抛错、极难定位。断言方式：看元素上的监听数量在二次绑定后是否变化。 */
const inIdem = new El('input');
bindSubjectPicker(inIdem, { getSubjects: () => subs.slice() });
const f1 = (inIdem._h['focus'] || []).length, c1 = (inIdem._h['click'] || []).length;
bindSubjectPicker(inIdem, { getSubjects: () => subs.slice() });
const f2 = (inIdem._h['focus'] || []).length, c2 = (inIdem._h['click'] || []).length;
ck(f1 > 0, '首次绑定确实注册了监听（前置条件，否则下面的断言会假通过）');
ck(f2 === f1 && c2 === c1, '重复绑定被拦下：监听数量不增（focus ' + f1 + '→' + f2 + '）');
ck(inIdem.dataset.subjPickerBound === '1', '幂等标记记在元素 dataset 上');
const inOther = new El('input');
bindSubjectPicker(inOther, { getSubjects: () => subs.slice() });
ck((inOther._h['focus'] || []).length > 0, '幂等标记不误伤其它元素（不同元素各自独立）');

console.log('\n' + (bad === 0 ? '全部通过：统一科目选择组件 稳定 + 能力完整' : bad + ' 项未通过'));
process.exitCode = bad === 0 ? 0 : 1;
