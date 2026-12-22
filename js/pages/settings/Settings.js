// 页面模块（B 方案解耦，由 tools/migrate_domain.py 生成骨架）
// 依赖全部从全局桥接对象取，逻辑与 app.js 原实现逐字一致（只挪窝不改写）。
// 设计：globalThis.__TY_HELPERS__（app.js 注册）、globalThis.__TY_EXPORT__（store.js 注册）。
// 模块不 import store.js（避免 IIFE 双执行），统一从全局取已加载单例。

// H 由 _shared.js 转发自 js/common/helpers.js（引导块的唯一实现）
import { H, $, esc, showToast, S, U, num, exportTable } from './_shared.js';
// 自动转义标签模板（js/common/html.js）：本页含用户可编辑文本的行已迁移，插值默认转义。
import { html, raw } from '../../common/html.js?v=dev';
import { renderPager } from '../../common/pager.js?v=dev';
// 导入账套的分流判据（纯函数，另见 js/common/import-classify.js 的说明）
import { importPlanOf, importErrText, safeIdOf, KD_CONVERT_URL } from '../../common/import-classify.js?v=dev';
// 部门档案卡片（2026-10-27 从工资页迁入本页；模块自带事件绑定与渲染）
import { refreshDeptCard } from './Dept.js?v=dev';

// refreshAll 是 app.js IIFE 的局部刷新函数，经桥接层暴露；本模块必须先绑定才能调用
// （否则裸调用抛 ReferenceError，导致「导入成功但读取账套失败」）
const refreshAll = H.refreshAll;

  /* ============================================================
   * 设置：凭证字 / 现金流量科目
   * ============================================================ */
  function refreshVoucherWord() {
    var tb = $('vwBody'); tb.innerHTML = '';
    var curDef = (S.state.param && S.state.param.voucherWord) || '';
    (S.state.voucherWords || []).forEach(function (w, i) {
      var tr = document.createElement('tr');
      var isDef = (w.name === curDef);
      // 凭证字名/标题是用户可编辑字段：html`` 插值默认转义（属性上下文同样安全）
      tr.innerHTML = html`<td class="${isDef ? 'vw-default' : ''}">${w.name}${isDef ? html` <span class="ok-tag">默认</span>` : ''}</td><td>${w.title}</td><td class="col-op">${isDef
            ? html`<a class="link-del disabled">—</a>`
            : html`<a class="link-make-def" data-i="${i}">设为默认</a>`}${isDef
            ? ''
            : html`<a class="link-toggle" data-i="${i}">${w.enabled === false ? '启用' : '停用'}</a>`}</td>`;
      tb.appendChild(tr);
    });
    tb.querySelectorAll('.link-make-def').forEach(function (a) {
      a.addEventListener('click', function () {
        var i = +this.getAttribute('data-i');
        var row = S.state.voucherWords[i];
        if (!row || row.enabled === false) return showToast('默认凭证字必须启用', 'warn');
        S.setParam('voucherWord', row.name);
        refreshVoucherWord(); showToast('已将「' + row.name + '」设为默认凭证字');
      });
    });
    tb.querySelectorAll('.link-toggle').forEach(function (a) {
      a.addEventListener('click', async function () {
        var i = +this.getAttribute('data-i');
        var row = S.state.voucherWords[i];
        if (!row) return;
        if (row.name === curDef) { showToast('默认凭证字不可停用，请先将其他凭证字设为默认'); return; }
        var disabling = !(row.enabled === false);
        if (disabling) {
          if (!(await H.confirmAsync('确认停用凭证字「' + (row.title || row.name) + '」？\n停用后新增凭证不能再选该凭证字，历史凭证保留。', { title: '停用凭证字' }))) return;
        }
        row.enabled = disabling ? false : true;
        S.persist(); refreshVoucherWord();
      });
    });
  }

  // 注：原币别管理（refreshCurrency/addCurrency）已随外币核算功能整体下线
  // 注：原辅助核算档案管理（refreshAuxSetting 等）已随 store.js 底层函数一并下线

  /* ============================================================
   * 设置：现金流量初始余额（对照：现金流量初始余额页）
   * 结构：工具条 刷新/保存/试算平衡/导出；AG Grid 4列=项目/行次/本年累计/占位
   * 仅「本年累计」(balance) 一列可录入；分类标题行加粗、不可录入；其余列为动态计算（不在此录入）。
   * ============================================================ */
  function refreshCashflowInit() {
    var tb = $('cfOpenBody'); tb.innerHTML = '';
    var opening = S.getCashFlowOpening();
    S.state.cashFlowItems.forEach(function (it) {
      var isTitle = !it.rowNum;            // 分类标题行（行次为空）
      var o = opening[it.id] || { ytd: 0 };
      var tr = document.createElement('tr');
      if (isTitle) tr.className = 'cf-title-row';
      var ytdCell = isTitle
        ? html`<td class="num"></td>`
        : html`<td class="num"><input class="inp inp-sm cf-ytd" data-id="${it.id}" value="${U.yuan(o.ytd || 0)}"></td>`;   // 回填「元」输入框：store 内部为定点整数
      tr.innerHTML = html`<td>${it.name}</td><td class="mono ta-c">${it.rowNum || ''}</td>${ytdCell}<td></td>`;
      tb.appendChild(tr);
    });
    tb.querySelectorAll('.cf-ytd').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var id = this.getAttribute('data-id');
        S.setCashFlowOpening(id, this.value);
      });
    });
  }

  // 「试算平衡」：校验现金流量初始余额与现金科目期初余额勾稽——
  // 现金流量表各项目的期初数（即「现金流量初始余额」页录入值，带符号：流入正/流出负）之和，
  // 必须等于现金及现金等价物科目（1001/1002/1012）的期初余额（obDr-obCr）。
  // 这才是真实的期初勾稽（原口径把净增加额与累计混比，是错误勾稽）。
  function checkCashflowBalance() {
    var opening = S.getCashFlowOpening();
    // 现金科目期初余额：从 generalLedger 取启用月三行 obDr-obCr（父行已含子目上卷）。
    // 原实现读 S.subject(c).obDr——科目档案对象不存余额字段、恒为 0，使「试算平衡」拿 0 与录入合计比较、形同虚设；此处改从 generalLedger 取启用月三行。
    var startM = (S.state.company && S.state.company.startMonth) || (S.allMonths()[0] || '');
    var cashOb = 0;
    if (startM) {
      ['1001', '1002', '1012'].forEach(function (c) {
        var gr = S.generalLedger(startM).filter(function (g) { return g.code === c; })[0];
        if (gr) cashOb += num(gr.obDr) - num(gr.obCr);
      });
    }
    // 初始余额各明细项目（带符号：流入正、流出负）之和，应与现金科目期初一致
    var total = 0;
    S.state.cashFlowItems.forEach(function (it) {
      if (!it.rowNum) return; // 标题行不计入
      total += num((opening[it.id] || {}).ytd) || 0;
    });
    // 容差 1 分：total / cashOb 都是定点整数，原式 `> 0.01` 在整数域里 ≈0（塌成严格相等，亚元差异即报错）。
    if (Math.abs(total - cashOb) > U.AMT_SCALE / 100) {
      showToast('试算不平衡：现金流量初始余额各项目之和(' + U.yuanFmt(total) + ') 与现金科目期初余额(' + U.yuanFmt(cashOb) + ') 不符', 'error');
      return false;
    }
    showToast('试算平衡通过：现金流量初始余额与现金科目期初一致');
    return true;
  }

  // 工具条：刷新/保存/试算平衡/导出（对照：现金流量初始余额页工具条）
  $('btnCfOpenSave').addEventListener('click', function () {
    // 明细录入已 change 即存，保存按钮做一次全量落盘 + 提示
    S.persist();
    showToast('已保存现金流量初始余额');
  });
  $('btnCfOpenCheck').addEventListener('click', checkCashflowBalance);
  $('btnCfOpenExport').addEventListener('click', function () {
    var rows = S.state.cashFlowItems.map(function (it) {
      var o = S.getCashFlowOpening()[it.id] || { ytd: 0 };
      return { 项目: it.name, 行次: it.rowNum || '', 期初余额: U.yuan(o.ytd || 0) };   // 导出换回元
    });
    exportTable(rows, '现金流量初始余额');
  });

  /* ============================================================
   * 设置：科目现金流量项目
   * ============================================================ */
  function refreshCashflowProject() {
    var tb = $('cfMapBody'); tb.innerHTML = '';
    var map = S.getSubjectCashFlowMap();
    var subjects = S.subjects().slice().filter(function (s) { return s.parent ? true : (['1001','1002','1012'].indexOf(s.code) >= 0 || s.cls === 'asset' || s.cls === 'liability'); });
    // 仅现金及现金等价物科目与往来/资产负债科目参与映射（现金类默认映射「现金及现金等价物」）
    S.subjects().forEach(function (s) {
      var isCash = ['1001','1002','1012'].indexOf(s.code) >= 0;
      var m = map[s.code] || { credit: isCash ? 'cf_cash' : '', debit: '' };
      // 选项串由 html`` 生成：数组插值会逐项转义，未选中的分支给空串（不会出现 "null"）
      var opts = html`<option value="">（未指定）</option>${S.state.cashFlowItems.map(function (it) {
        return html`<option value="${it.id}"${m.credit === it.id ? html` selected` : ''}>${it.name}</option>`;
      })}`;
      var opts2 = html`<option value="">（未指定）</option>${S.state.cashFlowItems.map(function (it) {
        return html`<option value="${it.id}"${m.debit === it.id ? html` selected` : ''}>${it.name}</option>`;
      })}`;
      var tr = document.createElement('tr');
      tr.innerHTML = html`<td class="mono">${s.code}</td><td>${s.name}</td><td>${(globalThis.__TY_CLS_NAME__ || {})[s.cls] || s.cls}</td><td>${S.dirName(s.normal)}</td><td><select class="cf-credit select-sm" data-code="${s.code}">${opts}</select></td><td><select class="cf-debit select-sm" data-code="${s.code}">${opts2}</select></td>`;
      tb.appendChild(tr);
    });
    tb.querySelectorAll('.cf-credit, .cf-debit').forEach(function (sel) {
      sel.addEventListener('change', function () {
        var code = this.getAttribute('data-code');
        var credit = tb.querySelector('.cf-credit[data-code="' + code + '"]').value;
        var debit = tb.querySelector('.cf-debit[data-code="' + code + '"]').value;
        S.setSubjectCashFlow(code, credit, debit);
        showToast('已保存映射');
      });
    });
  }

  /* ============================================================
   * 设置：备份与恢复
   * ============================================================ */
  function refreshBackup() {
    // 账套管理列表刷新（操作日志已独立成页，进入 operation-logs 页时单独刷新）
    if (globalThis.__renderTools) globalThis.__renderTools();
  }

  /* ============================================================
   * 设置：操作日志（「设置-操作日志」：过滤 + 分页 + 导出）
   * ============================================================ */
  // 结构化操作类型中文标签（addLog meta.action_type → 用户可读）
  var ACTION_TYPE_LABELS = {
    create: '新增',
    update: '修改',
    'delete': '删除',
    restore: '还原',
    purge: '清除',
    reopen: '反结账'
  };
  // 凭证审计摘要格式化（用于日志页「查看明细」展开区）
  function _auditFmt(v) {
    if (!v) return '(无)';
    var lines = [];
    lines.push('凭证 ' + (v.word || '') + '-' + (v.no != null ? v.no : '') + ' · ' + (v.date || '') + ' · ' + (v.summary || ''));
    // 兼容两套来源：ty 新录写 maker，金蝶导入写 preparer（否则导入凭证在此处无制单人）
    var mk = (S && S.voucherMaker) ? S.voucherMaker(v) : (v.maker || v.preparer || '');
    if (mk) lines.push('制单：' + mk);
    (v.entries || []).forEach(function (e) {
      var amt = e.dr ? '借 ' + U.yuanFmt(num(e.dr)) : (e.cr ? '贷 ' + U.yuanFmt(num(e.cr)) : '0.00');
      lines.push('  ' + (e.code || '') + ' ' + ((S.subjectName && S.subjectName(e.code)) || e.name || '') + ' ' + amt);
    });
    return lines.join('\n');
  }
  var logPageState = { page: 1, size: 50, filtered: [] };
  var logInitDone = false;

  function logFilter() {
    var user = ($('logUser').value || '').trim();
    var type = $('logType').value || '';
    var all = S.getLogs();
    return all.filter(function (l) {
      if (user && (l.user || '') !== user) return false;
      if (type && (l.module || '') !== type) return false;
      return true;
    });
  }

  function refreshLogs() {
    var tb = $('logBody'); tb.innerHTML = '';
    // 首次进入：操作人下拉从日志数据去重生成一次
    if (!logInitDone) {
      var users = {};
      (S.getLogs() || []).forEach(function (l) { users[l.user || '财务'] = 1; });
      var optUser = Object.keys(users).sort();
      $('logUser').innerHTML = html`<option value="">全部</option>${optUser.map(function (u) {
        return html`<option value="${u}">${u}</option>`;   // 操作人名来自日志（可导入）
      })}`;
      logInitDone = true;
    }
    var filtered = logFilter();
    logPageState.filtered = filtered;
    var size = parseInt($('logPageSize').value, 10) || 50;
    logPageState.size = size;
    var total = filtered.length;
    var pages = U.totalPages(total, size);   // 分页算术单点（见 store.js 的 totalPages）
    if (logPageState.page > pages) logPageState.page = pages;
    var startIdx = (logPageState.page - 1) * size;
    var slice = filtered.slice(startIdx, startIdx + size);
    if (!slice.length) {
      tb.innerHTML = '<tr><td colspan="5" class="empty-hint">暂无操作记录</td></tr>';
    } else {
      slice.forEach(function (l, idx) {
        var tr = document.createElement('tr');
        // 反结账行加红标醒目（审计高危标识）
        if (l.action === '反结账') tr.className = 'log-row-reopen';
        var detailHtml = esc(l.detail || '');
        // 反结账：追加 reason 红字显示
        if (l.action === '反结账' && l.reason) {
          detailHtml += '<div class="log-reason">原因：' + esc(l.reason) + '</div>';
        }
        // 凭证增删改：有 before/after 时加可展开的审计详情
        if (l.module === '凭证' && (l.before || l.after)) {
          var bid = 'logAudit_' + startIdx + '_' + idx;
          detailHtml += ' <a class="link-toggle log-audit-toggle" data-target="' + bid + '">查看明细</a>' +   /* escape-ok: bid 由 'logAudit_' + 分页下标拼成，纯数字 */
            '<div id="' + bid + '" class="log-audit-detail" style="display:none">';
          if (l.before) detailHtml += '<div class="la-section"><span class="la-tag la-before">改前</span><pre class="la-pre">' + esc(_auditFmt(l.before)) + '</pre></div>';
          if (l.after) detailHtml += '<div class="la-section"><span class="la-tag la-after">改后</span><pre class="la-pre">' + esc(_auditFmt(l.after)) + '</pre></div>';
          detailHtml += '</div>';
        }
        // 结构化标签：有 action_type 时附加小标签（新增/修改/删除/还原/清除/反结账）
        var actTag = '';
        if (l.action_type && ACTION_TYPE_LABELS[l.action_type]) {
          var tagCls = 'act-tag-' + l.action_type;
          actTag = ' <span class="act-tag ' + tagCls + '">' + esc(ACTION_TYPE_LABELS[l.action_type]) + '</span>';
        }
        // detailHtml / actTag 都是上游已逐项 esc 过的 HTML 片段 → 显式 raw() 放行（不能再转义一次）
        tr.innerHTML = html`<td class="mono">${l.time || ''}</td><td>${l.user || ''}</td><td>${l.action || ''}${raw(actTag)}</td><td>${l.module || '设置'}</td><td>${raw(detailHtml)}</td>`;
        tb.appendChild(tr);
      });
      // 绑定凭证审计明细展开/收起
      tb.querySelectorAll('.log-audit-toggle').forEach(function (a) {
        a.addEventListener('click', function () {
          var t = document.getElementById(this.getAttribute('data-target'));
          if (!t) return;
          var open = t.style.display !== 'none';
          t.style.display = open ? 'none' : 'block';
          this.textContent = open ? '查看明细' : '收起明细';
        });
      });
    }
    $('logCount').textContent = '共 ' + total + ' 条';
    // 分页统一走 common/pager.js（替代原「上一页 n / m 下一页」文字按钮）
    renderPager($('logPages'), {
      page: logPageState.page,
      total: pages,
      onGo: function (p) { logPageState.page = p; refreshLogs(); }
    });
  }

  $('btnLogQuery').addEventListener('click', function () { logPageState.page = 1; refreshLogs(); });
  $('btnLogReset').addEventListener('click', function () {
    $('logUser').value = ''; $('logType').value = '';
    logPageState.page = 1; refreshLogs();
  });
  // 上一页/下一页由 common/pager.js 的容器委托统一处理，不再单独绑 logPrev/logNext
  $('logPageSize').addEventListener('change', function () { logPageState.page = 1; refreshLogs(); });

  /* ============================================================
   * 账套与系统事件（全局变更日志 changelog.json）
   * 与上方「操作日志」互补：操作日志=本账套内业务操作（随账套文件走，含审计明细）；
   * 本区=跨账套生命周期事件（删除/还原/清空账套等），删除的账套其业务日志已随文件进回收站，
   * 只能在这里看到"什么时候删的谁"。数据源 Storage.listChangeLog（Rust list_changelog）。
   * ============================================================ */
  function refreshSysEvents() {
    var tb = $('sysEventsBody');
    if (!tb) return; // HTML 未含新卡片（旧 dist），静默跳过不干扰
    tb.innerHTML = '<tr><td colspan="5" class="empty-hint">正在读取…</td></tr>';
    // 账套级动作集合：凡命中即展示（含历史无 module 字段的老条目兼容）
    var SYS_ACTIONS = { '新建账套': 1, '删除账套': 1, '导入账套': 1, '恢复备份': 1, '还原账套': 1, '清空回收站': 1 };
    function isSysEvent(l) {
      if (!l) return false;
      if (l.module === '账套') return true;          // 结构化 module 直接命中
      return !!SYS_ACTIONS[l.action];                 // 老条目无 module，按动作名兜底
    }
    var src = (typeof window.Storage !== 'undefined' && window.Storage.listChangeLog)
      ? window.Storage.listChangeLog() : Promise.resolve([]);
    src.then(function (list) {
      list = (list || []).filter(isSysEvent);
      // 按 ts 倒序（最新在前）
      list.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
      var cnt = $('sysEventsCount'); if (cnt) cnt.textContent = '共 ' + list.length + ' 条';
      tb.innerHTML = '';
      if (!list.length) {
        tb.innerHTML = '<tr><td colspan="5" class="empty-hint">暂无账套级事件（新建/删除/导入/还原账套等操作会出现在这里）</td></tr>';
        return;
      }
      list.slice(0, 200).forEach(function (l) {
        var tr = document.createElement('tr');
        var t = (l.time || '').replace('T', ' ').replace(/\.\d+Z$/, '').replace('Z', '');
        // 系统事件的 user/action/module/detail 均来自引擎（可被外部数据影响）：统一默认转义
        tr.innerHTML = html`<td class="mono">${t || ''}</td><td>${l.user || '—'}</td><td>${l.action || ''}</td><td>${l.module || '账套'}</td><td>${l.detail || ''}</td>`;
        tb.appendChild(tr);
      });
    }).catch(function () {
      tb.innerHTML = '<tr><td colspan="5" class="empty-hint">读取系统事件失败（当前为浏览器调试模式或引擎未加载）</td></tr>';
    });
  }
  var btnSysEvents = $('btnSysEventsRefresh');
  if (btnSysEvents && !btnSysEvents._bound) { btnSysEvents._bound = true; btnSysEvents.addEventListener('click', refreshSysEvents); }

  /* ============================================================
   * 设置：账套管理（导入/导出）
   * ============================================================ */
  function refreshBookManage() {
    // 顶部"当前账套/启用期间"信息区已移除，仅保留账套列表刷新（refreshTools 经 globalThis.__renderTools 渲染）
    if (globalThis.__renderTools) globalThis.__renderTools();
  }
  /* ============================================================
   * 导入账套（唯一入口，只收 .json）
   *
   * 【2026-10-22 拆分】原先是三合一（.ais 单本 / .ais 多年合并 / .json），现在 .ais 已整体
   *   移出到独立的 ais-tool/ 转换器（现已从仓库迁出，位于 ty 的同级目录），本入口只剩一条：
   *     ① 1 个 .json → **作为新账套导入**
   *   选到 .ais 时 importPlanOf 会明确提示"先用 ais-tool/index.html 转换"（见其注释）。
   *
   * 【核心不变量：本入口只做新增，绝不覆盖当前账套】
   *   用户看到"导入"二字时，心里想的是"加一本 / 打开别人给的账"，不会预期自己正在用的账被换掉 ——
   *   名字与行为不符是最坏的一类不一致，因为他不会去细读确认框（他"已经知道"这个按钮干什么了）。
   *   全应用只有一处能覆盖当前账本：「查看备份 → 恢复」（从应用内快照回滚）。
   *   （外部文件一度支持过"覆盖当前账本"，2026-09-28 按用户要求删除 —— 外部副本只做新增。）
   *   判不出的情况（多个 .json、其它类型）明确报错，**不做猜测**。
   * ============================================================ */
  var bmFile = $('bookImportFile');
  if (bmFile) {
    bmFile.addEventListener('change', function () {
      if (!bmFile.files || !bmFile.files.length) return;
      var plan = importPlanOf(bmFile.files);
      // 立刻清空 input：否则"再次选同一个文件"不会触发 change（原先各分支各清一次，容易漏）
      bmFile.value = '';
      if (plan.action === 'error') { showToast(plan.msg, 'error'); return; }
      /* 2026-10-22：.ais 的两个分支（new-ais / merge-ais）已随拆分删除 ——
         金蝶账套改由独立的 ais-tool/ 转换器处理（现已迁出仓库，位于 ty 同级），主软件只导入 .json。
         判据本身（importPlanOf）现在会把 .ais 转成 error 并提示去用转换工具，
         所以这里只需要 new-json 一条。 */
      if (plan.action === 'new-json') { importJsonAsNewBook(plan.files[0]); return; }   // ② 作为新账套导入
      // 兜底：判据将来新增动作、而这里忘了接时**绝不**落到"按合并处理"（那会静默按错误方式导入）。
      // 宁可报一句看不懂的错，也不要悄悄做错事。
      showToast('导入入口未识别的分流动作：' + plan.action + '（请把这一条反馈给开发）', 'error');
    });
  }

  /* ③ .json 账套备份 → **作为新账套导入**（不是覆盖）。
     数据整理与落盘走 store 的同一条实现 S.importExternalBook（与 .ais 导入共用，
     保证两边口径一致，且这条路径能被 Node 里的行为测试真实跑到 —— 见 js/store.js 该函数注释）：
       · normalizeState     —— 补全旧备份缺的顶层/深层字段，并按科目自动判定准则
       · ensureVoucherIds   —— 凭证 id 缺失/不稳会导致"点凭证定位"失效
       · ensureCashFlowFields —— 现金流量字段兜底（旧备份可能没有）
     账套 id 用「名称 + 时间戳」（与 .ais 导入同一约定），避免与已有同名账套相互覆盖；
     名称必须先经 safeIdOf 净化（id 会被 Rust 当文件名用，见该函数说明）。 */
  function importJsonAsNewBook(f) {
    var reader = new FileReader();
    showToast('正在读取账套备份…');
    reader.onload = function () {
      try {
        var data = JSON.parse(reader.result);
        if (!data || (!data.company && !data.subjects)) { showToast('文件不是有效的账套备份', 'error'); return; }
        var base = String((data.company && data.company.name)
          || ((f && f.name) || '').replace(/\.[^.]+$/, '') || '导入账套').trim() || '导入账套';
        var bid = safeIdOf(base) + '_' + Date.now();
        // saved === false 表示**没写进磁盘**（保存失败告警横幅已同时给出），
        // 此时绝不能报"导入成功" —— 那与红色横幅自相矛盾，用户不知道信哪个。
        /* `return` **必须带上**（2026-10-04）：这与 kis-import 那次是**同源缺陷** ——
           内层 promise 链没被 return，它的拒绝就逃出了外层 try/catch
           （try/catch 抓不到 promise 拒绝），结果既没有错误提示、又留下未处理的 promise 拒绝。 */
        return S.importExternalBook(bid, data).then(function (saved) {
          if (S && S.persist) S.persist();
          var cnt = (data.subjects ? data.subjects.length : 0), vcnt = (data.vouchers ? data.vouchers.length : 0);
          if (saved) showToast('已作为新账套「' + base + '」导入：' + cnt + ' 科目 / ' + vcnt + ' 凭证');
          refreshBookManage(); refreshAll();
        }).catch(function (e) {
          showToast('导入失败：' + importErrText(e), 'error');   // 文案单点，见 importErrText
        });
      } catch (e) { showToast('导入出错：文件不是有效的账套备份(JSON)', 'error'); }
    };
    reader.onerror = function () { showToast('读取文件失败', 'error'); };
    reader.readAsText(f);
  }


  /* 【2026-10-22】原「多年合并导入」按钮、#multiAisFile 绑定、以及 .ais 解析函数
     （handleMultiYearImport / handleImportAis）已全部删除 —— 金蝶 .ais 改由
     独立的 ais-tool/ 转换器处理（现已迁出仓库，位于 ty 同级；它有自己的页面与测试），主软件只导入转换产出的 .json。
     跨年一致性校验的能力随转换器一起搬走（ais-tool/js/kis-import.js 的 parseMulti 内含该校验）。 */
  /* 【2026-09-28 三合一】原 #multiAisFile 的 change 绑定已删除（合并进统一的导入入口）。 */


  // 导入入口：一个按钮 → 弹出「导入格式选择」对话框（.json 直导 / 金蝶 .ais 先转换）
  $('btnBookImport').addEventListener('click', function () { openImportGateDialog(); });

  /* 导入格式选择对话框（2026-10-28）：把"选文件"前置为一个显式格式选择，
     解决金蝶账套转换工具的可达性 —— 用户点导入账套即看到两种来源，
     金蝶这一支的"转换"二字为可点超链接，直接跳转换工具（openUrl 复用 update.js 范式）。
     选「本软件 .json」才触发原 #bookImportFile 文件框（accept=.json），原导入流程不变。
     选 .ais 的兜底仍由 importPlanOf 的 error 提示承担（异常路径）。 */
  function openImportGateDialog() {
    if (typeof document === 'undefined') return;
    var overlay = document.createElement('div');
    overlay.className = 'modal modal-top';       // 层级用类，不再内联 zIndex
    overlay.setAttribute('data-backdrop', 'close');
    overlay.innerHTML =
      '<div class="modal-box">' +
        '<div class="modal-title">导入账套' +
          '<button class="modal-x" data-modal-close="1" aria-label="关闭">×</button></div>' +
        '<div class="modal-body" style="line-height:1.75;word-break:break-word;">' +
          '<div class="ig-body">' +
            '<div class="ig-opt">' +
              '<div class="ig-h">① 本软件账套（.json）</div>' +
              '<div class="ig-d">选择本软件账套备份文件直接导入（均新增一本，不覆盖当前账套）。</div>' +
              '<button class="btn btn-primary" id="igJsonBtn">选择 .json 文件</button>' +
            '</div>' +
            '<div class="ig-opt">' +
              '<div class="ig-h">② 金蝶账套（.ais）</div>' +
              '<div class="ig-d">金蝶账套需先<span id="igConvertLink" class="link-open" role="button">转换</span>成本软件账套（.json）后再导入。</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions"><button class="btn ty-dlg-cancel">关闭</button></div>' +
      '</div>';
    document.body.appendChild(overlay);
    // 关闭收尾只留"移除 DOM"；显示/焦点还原/Esc/遮罩/× 全部由 TYModal 统一处理
    overlay.__onClose = function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); };
    function close() {
      if (globalThis.TYModal) globalThis.TYModal.close(overlay);
      else overlay.classList.remove('show');
    }
    overlay.querySelector('#igJsonBtn').onclick = function () { close(); var f = $('bookImportFile'); if (f) f.click(); };
    overlay.querySelector('#igConvertLink').onclick = function () {
      var openerFn = (window.__TY_UPDATE__ && window.__TY_UPDATE__.openUrl) || function (u) { window.open(u, '_blank'); };
      openerFn(KD_CONVERT_URL);
    };
    overlay.querySelector('.ty-dlg-cancel').onclick = close;
    if (globalThis.TYModal) globalThis.TYModal.open(overlay);
    else overlay.classList.add('show');
  }

/* 由 refreshParam 抽出（2026-10-04 纯搬迁）：块体逐字未改，仅整体去 2 格缩进（原在 if 内）。 */
function bindEditPeriodBtn() {
  var bEditStart = $('btnEditStart');
  if (bEditStart) bEditStart.addEventListener('click', function () {
    var inp = $('epStart');
    if (inp) inp.value = (S.state.company && S.state.company.startMonth) || '';
    if (H.openModal) H.openModal('editPeriodModal');
  });
  var bSaveEditStart = $('btnSaveEditStart');
  if (bSaveEditStart) bSaveEditStart.addEventListener('click', async function () {
    var inp = $('epStart'); if (!inp) return;
    var v = (inp.value || '').trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) return showToast('请选择有效的月份', 'warn');
    var c = S.state.company || {};
    var old = c.startMonth || '';
    if (v === old) { if (H.closeModal) H.closeModal('editPeriodModal'); return; }
    // 有业务数据时：启用期间仅作「期间起点/标签」，凭证与报表均按实际日期计算，不受影响
    var hasData = (S.state.vouchers && S.state.vouchers.length) ||
                  (S.state.openingBalances && Object.keys(S.state.openingBalances).length) ||
                  (S.state.closedPeriods && S.state.closedPeriods.length);
    if (hasData) {
      var ok = await H.confirmAsync('账套已有凭证、期初、结账数据。\n\n修改启用期间只影响期间下拉的起点与「启用期间」显示，不影响任何凭证与报表数据。\n\n确认将启用期间由「' + (old || '') + '」改为「' + v + '」？', { title: '修改启用期间' });
      if (!ok) return;
    }
    c.startMonth = v;
    try { S.addLog('修改启用期间', '账套启用期间由「' + (old || '') + '」改为「' + v + '」', '账套'); } catch (e) {}
    if (H.closeModal) H.closeModal('editPeriodModal');
    refreshParam();
    refreshAll();
    // 落盘是异步的：以磁盘为准重建索引后刷新下方账套列表的「启用期间」列；系统事件稍候刷新
    setTimeout(function () {
      if (globalThis.__renderTools) {
        if (typeof S.refreshBookIndex === 'function') {
          S.refreshBookIndex().then(globalThis.__renderTools).catch(globalThis.__renderTools);
        } else globalThis.__renderTools();
      }
    }, 250);
    if (globalThis.__renderSysEvents) setTimeout(globalThis.__renderSysEvents, 400);
    showToast('启用期间已改为 ' + v, 'success');
  });
  var bCancelEditStart = $('btnCancelEditStart');
  if (bCancelEditStart) bCancelEditStart.addEventListener('click', function () { if (H.closeModal) H.closeModal('editPeriodModal'); });
}

/* 由 refreshParam 抽出（2026-10-04 纯搬迁）：块体逐字未改，仅整体去 2 格缩进（原在 if 内）。 */
function bindAboutCard() {
  // 关于卡：检查更新 + GitHub 链接 + 邮箱复制
  var bChkUpd = $('aboutCheckUpdate');
  if (bChkUpd) bChkUpd.addEventListener('click', function () {
    var upd = window.__TY_UPDATE__;
    if (!upd || !upd.check) { showToast('更新模块未加载'); return; }
    upd.check();
  });
  var ghLink = $('aboutGitHub');
  if (ghLink && window.__TY_UPDATE__ && window.__TY_UPDATE__.REPO_RELEASE) {
    ghLink.href = window.__TY_UPDATE__.REPO_RELEASE;
  }
  var mailEl = $('aboutMail');
  if (mailEl) mailEl.addEventListener('click', function () {
    var txt = mailEl.textContent || '';
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function () { showToast('邮箱已复制'); });
      } else {
        // macOS 兼容兜底
        var ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta);
        ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
        showToast('邮箱已复制');
      }
    } catch (e) { showToast('复制失败，请手动选中'); }
  });
}


// —— 系统设置聚合页（系统参数 + 凭证模板 + 操作日志 三 Tab 合一）——
function refreshParam() {
  var p = S.state.param;
  var c = S.state.company || {};
  // 基本信息只读展示：公司名称（改名走「账套管理」）、启用期间（点「修改」弹窗调整）
  var nmEl = $('sysNameVal'); if (nmEl) nmEl.textContent = c.name || '';
  var stEl = $('sysStartVal'); if (stEl) stEl.textContent = c.startMonth || '';
  // 会计准则：只读展示（软件默认小企业准则，旧账套导入自动识别，不可手动切换）
  var curStdKey = S.state.standard || 'small2013';
  var curLabel = (globalThis.STANDARDS && globalThis.STANDARDS[curStdKey] && globalThis.STANDARDS[curStdKey].label) || curStdKey;
  var stdLab = $('sysStdLabel'); if (stdLab) stdLab.textContent = curLabel;
  // 软件版本号：在「关于」卡显示，从 Rust 编译时读，没拿到就显示 "--"
  var verEl = $('aboutVersion');
  if (verEl) {
    var upd = window.__TY_UPDATE__;
    if (upd && upd.getVersion) {
      upd.getVersion().then(function (v) {
        if (verEl) verEl.textContent = v ? 'v' + v : '--';
      });
    } else {
      verEl.textContent = '--';
    }
  }
  // 注：货币资金赤字检查现由【结账检查项】「货币资金赤字」承担（store.js 的 runSelfTest）。
  //     原凭证页「偏好设置」弹窗（含该开关）已于 2026-09-21 整体移除，此处不再有相关参数。
  // 事件绑定（一次性）——参数改了自动存，不需要保存按钮
  if (!globalThis.__paramBound) {
    // 系统参数相关开关已迁移至各功能页面，此处不再有独立参数需绑定
    globalThis.__paramBound = true;
    // 启用期间：只读展示 + 受控「修改」弹窗。空账套直接改；已有凭证/期初/结账时保存前确认提示
    bindEditPeriodBtn();
    bindAboutCard();
    // 【2026-10-04 删除】此处原有第二处 `globalThis.__paramBound = true;` —— 与 if 开头那处重复
    //   （此时必然已为 true），属死存储，删掉不留"同一标记写两遍"的疑点。
  }
}



// 系统设置聚合页：系统参数 + 凭证字 + 卡片合一；凭证模板统一在「期末结账」页管理
function refreshSystemSettings() {
  if (globalThis.__renderParam) globalThis.__renderParam();
  else refreshParam();
  refreshVoucherWord();
  // 部门档案卡片（2026-10-27 从工资页迁入）：与凭证字同页同构，资产卡片的部门下拉共用这份档案
  refreshDeptCard();
  // 备份与恢复卡（WebDAV）：与设置页一并刷新配置与上次同步信息
  if (globalThis.__renderCloudSync) globalThis.__renderCloudSync();
}

export {
  refreshVoucherWord, refreshCashflowInit, refreshCashflowProject,
  refreshBackup, refreshLogs, refreshBookManage,
  refreshSysEvents,
  refreshParam, refreshSystemSettings
};

