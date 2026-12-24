// 弹窗桥接单测：在 Node 下验证 dialog-bridge.js 的 showDialog / confirmAsync / promptAsync。
// 覆盖：确认与输入共用同一实现、复用 .modal 体系、正文分段与缩进、\n 换行、HTML 转义、
//      Enter/Esc/遮罩、嵌套只关最上层、防重复关闭、无 document 时安全降级。
// 运行：node tools/test_dialog_bridge.js

const assert = require('assert');
const path = require('path');

global.window = {};
const bridge = require(path.join(__dirname, '..', 'js', 'dialog-bridge.js'));
const { showDialog, confirmAsync, promptAsync, renderDialogBody } = bridge;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ' -> ' + (e && e.message ? e.message : e)); }
}

/* 最小 DOM mock：够 showDialog 用（createElement / body.appendChild / querySelector / 事件）。 */
function installDom() {
  const made = { overlays: [], keyHandlers: [] };
  function mkEl(tag) {
    const el = {
      tagName: tag, className: '', innerHTML: '', value: '', style: { cssText: '' },
      parentNode: null, onclick: null, _q: {}, _attrs: {},
      classList: {
        add(c) { if (el.className.split(/\s+/).indexOf(c) < 0) el.className = (el.className ? el.className + ' ' : '') + c; },
        remove(c) { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
        contains(c) { return el.className.split(/\s+/).indexOf(c) >= 0; }
      },
      setAttribute(k, v) { el._attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null; },
      appendChild(c) { c.parentNode = el; },
      removeChild(c) { c.parentNode = null; },
      addEventListener() {},
      // 惰性造子节点：input 选择器给 input（带 value），其余给 button
      querySelector(sel) {
        if (!el._q[sel]) {
          const isInput = sel.indexOf('input') >= 0;
          const node = mkEl(isInput ? 'input' : 'button');
          node.className = sel.replace(/^\./, '');
          el._q[sel] = node;
        }
        return el._q[sel];
      },
      focus() {}
    };
    return el;
  }
  const body = mkEl('body');
  global.document = {
    createElement(tag) { const el = mkEl(tag); if (tag === 'div') made.overlays.push(el); return el; },
    body: body,
    addEventListener(type, fn) { if (type === 'keydown') made.keyHandlers.push(fn); },
    removeEventListener(type, fn) {
      if (type !== 'keydown') return;
      const i = made.keyHandlers.indexOf(fn);
      if (i >= 0) made.keyHandlers.splice(i, 1);
    }
  };
  return made;
}
// 向所有已注册的 keydown 监听派发按键；key 传字符串或完整事件对象（用于 keyCode 场景）
function pressKey(made, key) {
  const ev = (typeof key === 'string') ? { key: key, preventDefault() {} } : key;
  made.keyHandlers.slice().forEach((fn) => fn(ev));
}
const last = (made) => made.overlays[made.overlays.length - 1];

async function run() {
  // 场景1：无 document —— 安全降级（不抛错、不挂起）
  delete global.document;
  global.window = {};
  await step('无 document 时 confirm 降级为 false', async () => {
    assert.strictEqual(await confirmAsync('hi'), false);
  });
  await step('无 document 时 prompt 降级为 null', async () => {
    assert.strictEqual(await promptAsync('hi'), null);
  });

  const made = installDom();
  global.window = {};

  /* 全站统一入口 TYModal（app.js 提供）：dialog-bridge 现在依赖它完成显示/关闭/最上层判定。
     Node 单测给一个同契约的最简实现，语义与 app.js 完全一致：
       open  → 加 .show + 记打开序号
       close → 去 .show + 触发 el.__onClose（业务收尾）
       top   → 打开序号最大的那个 */
  let _seq = 0;
  global.TYModal = {
    open(el) {
      if (!el) return;
      const was = el.classList.contains('show');
      el.classList.add('show');
      if (!was) el.__openSeq = ++_seq;
    },
    close(el) {
      if (!el) return;
      const was = el.classList.contains('show');
      el.classList.remove('show');
      el.__openSeq = 0;
      if (was && typeof el.__onClose === 'function') {
        const cb = el.__onClose; el.__onClose = null; cb();
      }
    },
    top() {
      let t = null;
      made.overlays.forEach((m) => {
        if (!m.classList.contains('show')) return;
        if (!t || (m.__openSeq || 0) >= (t.__openSeq || 0)) t = m;
      });
      return t;
    }
  };

  // 场景2：确认框 —— 复用 .modal 体系 + 正文格式
  await step('确认框复用 .modal 体系（不再走系统原生框）', async () => {
    const p = confirmAsync('确认删除该凭证？');
    const ov = last(made);
    assert.ok(ov.className.indexOf('modal') >= 0, '应复用 .modal 类（与业务模态同一套外观）');
    assert.ok(ov.classList.contains('show'), '.modal 需带 .show 才可见');
    assert.ok(ov.classList.contains('modal-top'), '层级用 .modal-top 类（不再内联 zIndex）');
    assert.ok(ov.innerHTML.indexOf('modal-box') >= 0 && ov.innerHTML.indexOf('modal-actions') >= 0,
      '应使用既有模态结构 modal-box / modal-actions');
    assert.ok(ov.innerHTML.indexOf('data-modal-close') >= 0, '标题栏 × 走全局 data-modal-close 委托');
    assert.ok(/class="modal-body"/.test(ov.innerHTML) && !/padding-left/.test(ov.innerHTML),
      '正文容器走 .modal-body 统一 16px 基线（不内联缩进，避免漏缩进）');
    ov._q['.ty-dlg-ok'].onclick();
    assert.strictEqual(await p, true);
  });
  /* 【2026-11-03 回归】标题两种传法都必须正确渲染。
     事故：app.js 的 askConfirm 把页面传来的 { title } 又包了一层成 { title: { title } }，
     esc() 把对象 String 化 → 标题栏显示「[object Object]×」，全站确认框皆中招
     （资产页「折旧基准对齐」「重新计提折旧」、结账/删除账套等十余处）。 */
  await step('标题：{ title } 与纯字符串两种传法都渲染正确（回归「[object Object]」）', async () => {
    const p1 = confirmAsync('正文', { title: '折旧基准对齐' });
    let ov = last(made);
    assert.ok(ov.innerHTML.indexOf('>折旧基准对齐<') >= 0, '{ title } 形式应渲染出标题文本');
    assert.ok(ov.innerHTML.indexOf('[object Object]') < 0, '标题不得出现 [object Object]');
    ov._q['.ty-dlg-ok'].onclick();
    assert.strictEqual(await p1, true);

    const p2 = confirmAsync('正文', '添钰财务管理系统');
    ov = last(made);
    assert.ok(ov.innerHTML.indexOf('>添钰财务管理系统<') >= 0, '纯字符串标题也应渲染正确');
    assert.ok(ov.innerHTML.indexOf('[object Object]') < 0, '标题不得出现 [object Object]');
    ov._q['.ty-dlg-ok'].onclick();
    assert.strictEqual(await p2, true);
  });
  await step('正文 \n 转换行、超长可滚动', async () => {
    const p = confirmAsync('第一段\n第二段', { title: '格式' });
    const body = last(made).innerHTML;
    assert.ok(body.indexOf('第一段<br>第二段') >= 0, '同段内单换行应为 <br>');
    // 【2026-10-27】滚动约束从「dialog-bridge 内联」收归样式表的 .modal-body ——
    // 原先只有确认框自己能滚，index.html 里另外 5 处 .modal-body 反而没有约束。
    // 故这里改为：正文必须挂在统一容器上，且样式表里确实定义了超高可滚动。
    assert.ok(/class="modal-body"/.test(body), '正文使用统一的 .modal-body 容器');
    const cssTxt = require('fs').readFileSync(path.join(__dirname, '..', 'css', 'style.css'), 'utf8');
    assert.ok(/\.modal-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*overflow:\s*auto/.test(cssTxt),
      '.modal-body 是唯一滚动区（flex:1 + min-height:0 + overflow:auto，超出弹窗高度时正文滚动）');
    last(made)._q['.ty-dlg-ok'].onclick();
    await p;
  });
  await step('空行分段、末段无多余下边距（排版走公共 CSS 基线）', async () => {
    const p = confirmAsync('第一段说明。\n\n第二段说明。\n\n第三段说明。', { title: '分段' });
    const body = last(made).innerHTML;
    assert.strictEqual((body.match(/class="modal-para"/g) || []).length, 3, '空行应切成 3 个段落');
    assert.ok(!/margin:0/.test(body), '段距由 CSS .modal-para 统一提供，末段无下边距由 :last-child 处理');
    last(made)._q['.ty-dlg-ok'].onclick();
    await p;
  });
  await step('列表项悬挂缩进、多项成列', async () => {
    const p = confirmAsync('本期存在以下提示项：\n\n· 税金测算：需确认\n· 折旧：本期未计提\n\n仍要结账吗？', { title: '结账提示' });
    const body = last(made).innerHTML;
    assert.strictEqual((body.match(/class="modal-list"/g) || []).length, 2, '两个列表项各挂 .modal-list');
    const css = require('fs').readFileSync(path.join(__dirname, '..', 'css/style.css'), 'utf8');
    assert.ok(/\.modal-box \.modal-list\s*\{[^}]*padding-left:\s*1em;\s*text-indent:\s*-1em;/.test(css),
      '.modal-list 由 CSS 提供悬挂缩进（符号凸出、文字对齐）');
    last(made)._q['.ty-dlg-ok'].onclick();
    await p;
  });
  await step('括号旁注独立成块、第二行并入同一块', async () => {
    const p = confirmAsync('确认用该备份恢复当前账本？\n（备份仅用于软件故障/文件损坏等意外找回；\n账务差错请用「红字冲销/反结账」更正）', { title: '恢复备份' });
    const body = last(made).innerHTML;
    assert.strictEqual((body.match(/class="modal-[^"]*para"/g) || []).length, 2, '应为「问句段 + 括号旁注段」两块');
    assert.ok(/class="modal-note modal-para"/.test(body), '括号旁注带 .modal-note 标记');
    assert.ok(/账务差错请用「红字冲销\/反结账」更正/.test(body), '旁注第二行应并入同一块');
    last(made)._q['.ty-dlg-ok'].onclick();
    await p;
  });
  await step('正文做 HTML 转义（防卡片名等注入）', async () => {
    const p = confirmAsync('<img src=x onerror=alert(1)>');
    assert.ok(last(made).innerHTML.indexOf('&lt;img') >= 0, '尖括号应被转义');
    last(made)._q['.ty-dlg-cancel'].onclick();
    await p;
  });

  // 场景3：输入框模式（与确认共用同一实现）
  await step('输入框模式：渲染输入框并回填默认值', async () => {
    const p = promptAsync('请输入名称', '默认值', { title: '重命名' });
    const ov = last(made);
    assert.ok(ov.innerHTML.indexOf('ty-dlg-input') >= 0, '应渲染输入框');
    assert.ok(ov.innerHTML.indexOf('value="默认值"') >= 0, '默认值应回填');
    assert.ok(ov.innerHTML.indexOf('重命名') >= 0, '标题应渲染');
    ov._q['.ty-dlg-input'].value = '  新名字  ';
    ov._q['.ty-dlg-ok'].onclick();
    assert.strictEqual(await p, '新名字', '确定应返回 trim 后的输入值');
  });
  await step('输入框模式：取消返回 null', async () => {
    const p = promptAsync('请输入名称');
    last(made)._q['.ty-dlg-cancel'].onclick();
    assert.strictEqual(await p, null);
  });
  await step('确认与输入共用同一实现（除输入框外模板完全相同，杜绝两套漂移）', async () => {
    // 用同一标题与正文，只有 input 有无之差，才能验证"同一份模板"
    const p1 = confirmAsync('同一段正文。', { title: '共用实现' });
    const cHtml = last(made).innerHTML;
    last(made)._q['.ty-dlg-cancel'].onclick();
    await p1;
    const p2 = promptAsync('同一段正文。', '默认', { title: '共用实现' });
    const iHtml = last(made).innerHTML;
    last(made)._q['.ty-dlg-cancel'].onclick();
    await p2;
    assert.ok(iHtml.indexOf('ty-dlg-input') >= 0, '输入模式应多出输入框');
    assert.strictEqual(cHtml, iHtml.replace(/<input[^>]*>/, ''), '确认与输入的模板应同一份');
  });
  await step('showDialog 可直连（input 省略即确认框）', async () => {
    const p = showDialog({ title: '直连', message: '内容' });
    assert.ok(last(made).innerHTML.indexOf('直连') >= 0);
    last(made)._q['.ty-dlg-ok'].onclick();
    assert.strictEqual(await p, true);
  });

  // 场景4：键盘与嵌套
  // 【2026-10-31 收敛】Esc 已统一由 TYModal/全局 Esc 栈处理（不再在 bridge 里自写 keydown 分支），
  // 所以这里走全局关闭路径验证 Promise 收尾；Enter 仍由 bridge 自己负责。
  await step('Esc 取消（走统一 TYModal 关闭）、Enter 确认（document 级按键）', async () => {
    const pEsc = confirmAsync('esc 测试');
    global.TYModal.close(global.TYModal.top());
    assert.strictEqual(await pEsc, false, 'Esc 应取消');
    const pEnter = confirmAsync('enter 测试');
    pressKey(made, 'Enter');
    assert.strictEqual(await pEnter, true, 'Enter 应确认');
    const pInput = promptAsync('输入回车');
    last(made)._q['.ty-dlg-input'].value = 'abc';
    pressKey(made, 'Enter');
    assert.strictEqual(await pInput, 'abc', '输入框回车应提交（挂 document，不依赖焦点）');
  });
  await step('回车在 keyCode 模式下同样生效（中文输入法 / 个别 webview 的 e.key 不可靠）', async () => {
    // 实测回归：只认 e.key 时输入法组合状态下回车会"没反应"，故 bridge 内保留双判定
    const p1 = confirmAsync('keyCode 回车');
    pressKey(made, { key: '', keyCode: 13, preventDefault() {} });
    assert.strictEqual(await p1, true, 'keyCode 13 应确认');
    // Esc 的双判定已归入全局 Esc 处理器（app.js），这里只验证统一关闭路径能正确 resolve false
    const p2 = confirmAsync('关闭路径');
    global.TYModal.close(global.TYModal.top());
    assert.strictEqual(await p2, false, '统一关闭应取消');
  });
  await step('嵌套弹窗：一次按键只关最上层', async () => {
    const p1 = confirmAsync('第一层');
    const p2 = confirmAsync('第二层');
    assert.strictEqual(made.keyHandlers.length, 2, '两层各注册一个 keydown');
    pressKey(made, 'Enter');
    assert.strictEqual(await p2, true, '第二层应被关闭（Enter 只作用于最上层）');
    assert.strictEqual(made.keyHandlers.length, 1, '第一层仍在，监听数应回到 1');
    global.TYModal.close(global.TYModal.top());
    assert.strictEqual(await p1, false, '第一层随后由统一关闭路径关闭（Esc 同路径）');
    assert.strictEqual(made.keyHandlers.length, 0, '全部关闭后无残留监听');
  });
  await step('重复关闭安全（连点确定+取消只生效一次）', async () => {
    const p = confirmAsync('防重复');
    const ov = last(made);
    ov._q['.ty-dlg-ok'].onclick();
    ov._q['.ty-dlg-cancel'].onclick();
    assert.strictEqual(await p, true, '结果以第一次为准');
  });
  await step('关闭后浮层从 body 移除', async () => {
    const p = confirmAsync('x');
    const ov = last(made);
    assert.ok(ov.parentNode, '创建后应挂到 body');
    ov._q['.ty-dlg-ok'].onclick();
    await p;
    assert.strictEqual(ov.parentNode, null, '关闭后应移除');
  });

  // 场景5：正文渲染函数可直接单测
  await step('renderDialogBody 单独可用（无 DOM 依赖）', async () => {
    const html = renderDialogBody('A\n\n· B\n\n（C）');
    assert.strictEqual((html.match(/<p class="/g) || []).length, 3, '应为 段落 + 列表 + 旁注 三块');
    assert.ok(/class="modal-list"/.test(html), '列表项挂 .modal-list（悬挂缩进由 CSS 提供）');
    assert.strictEqual(renderDialogBody(''), '', '空文案应返回空串');
  });

  console.log('\n结果：通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
