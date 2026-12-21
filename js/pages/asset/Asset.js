// 页面模块（B 方案解耦，由 tools/migrate_domain.py 生成骨架）
// 依赖全部从全局桥接对象取，逻辑与 app.js 原实现逐字一致（只挪窝不改写）。
// 设计：globalThis.__TY_HELPERS__（app.js 注册）、globalThis.__TY_EXPORT__（store.js 注册）。
// 模块不 import store.js（避免 IIFE 双执行），统一从全局取已加载单例。
// 引导块（H / EX / $ / S / U / money / esc / num / showToast / currentPeriod / round2）
// 已收口到 common/helpers.js —— 含 -0 归一的 round2 也在那里委托 store 单点。
import { H, EX, $, S, U, money, num, showToast, currentPeriod, round2 } from '../../common/helpers.js?v=dev';
// 自动转义标签模板（js/common/html.js）：本页所有含用户可编辑文本的渲染已迁移，插值默认转义。
import { html } from '../../common/html.js?v=dev';
import { bindSubjectPicker } from '../../components/SubjectPicker.js?v=dev';
import { renderPager } from '../../common/pager.js?v=dev';

// 起止期间取值统一走 app.js 单点实现（含默认值兜底）。
const periodRangeValue = H.periodRangeValue;
const syncAll = H.syncAll;
// 全局常量（store.js 挂在 global 上的 ACCOUNT_CLASSES 等）
const ACCOUNT_CLASSES = globalThis.ACCOUNT_CLASSES || (EX && EX.ACCOUNT_CLASSES);

  /* ============================================================
   * 固定资产
   * ============================================================ */
  /* 固定资产卡片（ykj-page1：工具条 / 首行「期间+部门」筛选 / 满行表格） */
  var _assetPage = 1, _assetPageSize = 500, _assetFiltered = [];
  // 部门筛选选中的部门**名称**（''=全部）。⚠️ 部门存的是名称、不是编码：
  // 卡片表单的「使用部门」是自由文本输入，store 里 addFixedAsset 也无「部门编码」契约，
  // 全库消费方（本筛选 / 折旧汇总表按部门汇总）都按名称比。
  // 原先这里传/比的是 d.code → 卡片里写的「客房」永远匹配不上下拉的「002」，按部门筛选恒为 0 张。
  var _assetDeptSel = '';
  /* ---------- 部门筛选（2026-10-31 由右侧树面板改为首行下拉） ----------
     原实现是右侧 200px 的「部门」树 + 可收起竖把（.orig-sider）。但该树从来就是**平铺**的
     （「全部」+ 各部门末级，没有层级、没有展开折叠），树形结构没有任何信息增量，
     却白占 200px 把表格挤窄、滚动条也顶在窗口右缘内侧。
     换成首行 <select> 后语义完全等价（同样是「全部 / 某部门」单选），省掉整栏，
     表格吃满整行，滚动条得以贴窗口右缘（配套样式见 .asset-grid-scroll）。
     仍按部门**名称**筛选，不要传 d.code（见上方 _assetDeptSel 的注释）。 */
  function renderAssetDeptFilter() {
    var sel = $('aDeptFilter'); if (!sel) return;
    var names = S.depts().map(function (d) { return d.name; });
    // 选中的部门被删掉后回落到「全部」：否则下拉显示空白、筛选却仍按旧名过滤 → 恒 0 张
    if (_assetDeptSel && names.indexOf(_assetDeptSel) < 0) _assetDeptSel = '';
    sel.innerHTML = '';
    var optAll = document.createElement('option');
    optAll.value = ''; optAll.textContent = '全部';
    sel.appendChild(optAll);
    names.forEach(function (n) {
      var o = document.createElement('option');
      o.value = n; o.textContent = n;
      sel.appendChild(o);
    });
    sel.value = _assetDeptSel;
  }
  function initAssetDeptFilter() {
    var sel = $('aDeptFilter'); if (!sel || sel.__deptBound) return;
    sel.__deptBound = true;   // 一次性绑定：refreshAssets 每次进页都会调
    sel.addEventListener('change', function () {
      _assetDeptSel = sel.value;
      _assetPage = 1;
      renderAssets();
    });
  }
  /* 固定资产页的「期间」单点来源：全站统一的期间选择器组件（index.html 里 data-period="asset"，
   * 与总账/报表等页同一个 PeriodRangePicker）。组件就绪前或账套未加载时退回 currentPeriod()。
   * 2026-09-18 统一：此前是裸的 <input type="month" id="aPeriod">，且口径割裂 ——
   *   发凭证的动作（计提折旧、清理）读 $('aPeriod').value，
   *   而表格显示的「期末累计折旧」固定读 currentPeriod()，于是改期间时表格数字不变、看起来像失效。
   * 现在两者都走 _assetPeriod()，页面自洽：改期间，表格数字与计提期间一起变。 */
  function _assetPeriod() { return periodRangeValue('assetPeriod') || currentPeriod(); }
  function refreshAssets() {
    // 期间选择器的默认值由组件按 data-default="currentPeriod" 自行回填，此处无需再处理。
    initAssetDeptFilter();
    renderAssetDeptFilter();
    renderAssets();
  }
  /* 【2026-10-31 删除】右侧筛选栏的收起 / 展开（initAssetSiderCollapse / _setAssetSiderClosed /
     ASSET_SIDER_KEY='assetFilterPanel.closed'）：该栏连同 .orig-sider 结构一并下线，
     筛选改由首行 #aDeptFilter 承担，不再需要折叠态，localStorage 键也不再写入。 */
  /* 卡片筛选：只剩两个来源 —— 首行「部门」下拉（2026-10-31 起；原为右侧部门树，类别树已随档案体系下线）
     与顶部「显示已清理资产」。
     2026-09-18 按用户要求移除了「过滤」折叠面板及其 11 项组合条件（编码、名称、日期区间、
     折旧方法、凭证与否…）：本软件卡片量级小，那些条件几乎用不到，却带来"点了没反应"一类
     的问题与无谓的维护负担。筛选逻辑本身保留 —— 部门下拉仍要通过它生效。 */
  function _assetFilterList() {
    var dept = _assetDeptSel;
    var sw = $('fShowCleanedTop');
    var showCleaned = !!(sw && sw.checked);
    /* 期间过滤（2026-09-18 补：改期间时卡片清单也跟着变）：
     * 期间早于购置月 → 资产尚未入账，不显示。
     * 原先这里只过滤「清理」状态，于是 2026-06 才购置的卡在选 2026-03 时照样占一行，
     * 且其原值、期末净值都被计入卡片页合计 —— 实测使「原值」合计虚增 3,550.00（恰为该卡
     * 原值），与总账 1601 期末余额对不上。折旧表已在 _assetDeprRows 侧同步了该规则。
     * 判据用 acqM > period（而非 >=）：当月购置的卡仍要出现，资产已入账，只是尚未开始计提。 */
    var period = _assetPeriod();
    return S.state.fixedAssets.filter(function (fa) {
      if (dept && fa.dept !== dept) return false;
      if (!showCleaned && fa.status === '清理') return false;
      var acqM = fa.acqDate ? String(fa.acqDate).slice(0, 7) : '';
      if (acqM && acqM > period) return false;
      return true;
    });
  }
  // 「新增资产凭证」单元格：有关联凭证时渲染成可点链接（点击打开该凭证，走 app.js 的全局
  // .link-voucher 委托）。跳转必须用**凭证 id**（含月份、唯一）—— 因为凭证号按「月」编，
  // word-no 跨月会重号（实测该账套里有 3 个「记-48」、3 个「记-28」），只存 word-no 点不准。
  // 只有显示值（如 Excel 导入自带的「新增资产凭证」列）而没有 id 时，退化为纯文本。
  function _addVoucherCell(fa) {
    if (!fa.addVoucher) return '';
    // 显示值与 data-id 都由 html`` 插值转义（属性上下文同样安全）
    if (!fa.addVoucherId) return html`${fa.addVoucher}`;
    return html`<a href="#" class="link-voucher" data-id="${fa.addVoucherId}">${fa.addVoucher}</a>`;
  }
  /* ============ 累计折旧的期间滚动【唯一实现】 ============
   * 卡片上的「期初累计折旧」不是"永远等于期末"，它只是【截至某个锚点月末】的余额：
   *   - 本应用计提过的卡：锚点 = 最近一次计提月（deprMonth）
   *   - 外部导入的卡：锚点 = 购置月 + 已折旧期间数
   *     （导入模板只给出「期初累计折旧 + 本年已折旧」，没有期末列；实测本账套
   *      18/18 张卡片的锚点都落在 2026-07，与总账 1602 在 2026-07 的期末 316,209.32 完全吻合）
   * 任一期间末的累计折旧 = 期初累计折旧 + 月折旧 × (锚点月末 → 该期间末月 的月数)
   *   例：316,209.32 + 14,015.73 × 1 = 330,225.05 = 2026-08 期末（逐月一字不差）
   * ⚠️ 所以「期末累计折旧」必须按期间滚算；直接读卡片存的 accumDepr 会永远停在期初。 */
  function _addMonths(ym, n) {
    if (!ym) return '';
    var y = parseInt(String(ym).slice(0, 4), 10), m = parseInt(String(ym).slice(5, 7), 10);
    if (!y || !m) return '';
    var t = y * 12 + (m - 1) + n;
    return String(Math.floor(t / 12)).padStart(4, '0') + '-' + String(t % 12 + 1).padStart(2, '0');
  }
  function _deprAnchorMonth(fa) {
    if (fa.deprMonth) return String(fa.deprMonth);
    var acq = String(fa.acqDate || '').slice(0, 7);
    return acq ? _addMonths(acq, num(fa.periodUsed || 0)) : '';
  }
  // 至 month 月末的累计折旧。month 为空时退回卡片存值（保持旧行为，不炸页面）。
  function _accumDeprAt(fa, month, md) {
    var begin = num(fa.accumDeprBegin);
    var anchor = _deprAnchorMonth(fa);
    if (!anchor || !month || !md) return num(fa.accumDepr) || begin;
    var d = U.monthsBetween(anchor, month);          // 负数 = 往锚点之前回滚（查历史期间）
    if (!d) return begin;
    var v = begin + md * d;
    if (v < 0) v = 0;
    var cap = Math.max(0, num(fa.original) - num(fa.salvage));   // 不超提：上限 = 原值 - 残值
    if (cap > 0 && v > cap) v = cap;
    return v;
  }
  // 卡片弹窗「本年已折旧」展示值（2026-12-21）：截至锚点月所在年度的年初至今滚增，
  // 与折旧报表「本年折旧额」（_assetDeprRows）同一口径。卡片存值可能来自导入/回退而缺期
  // （实测绅蓝 18 张、添钰 10 张），这里只影响展示、不回写账套；锚点或月折旧额缺失时退回存值。
  function _yearDeprAt(fa, month, md) {
    if (!fa || !month || !md) return num(fa && fa.yearDepr);
    var y = String(month).slice(0, 4);
    return Math.max(0, _accumDeprAt(fa, month, md) - _accumDeprAt(fa, _addMonths(y + '-01', -1), md));
  }

  /* 清理前的「折旧基准落后 / 清理期间顺序」判定（阻断）——唯一实现在 store.assetCleanLag：
   *   ① 锚点落后账上最后一期（2026-11-04 起阻断）；
   *   ② 清理月早于卡片锚点（回溯清理会把后续期间折旧提前转出）或清理月之前还有未计提折旧
   *      （先清理后计提会整月漏提）——2026-12-21 起同样阻断。
   * 页面与 genCleanVoucher 共用同一口径，避免「确认框说能清、实际生成时被拒」的分叉。
   * 独立成函数而非内联：link-clean 分支有静态契约（verify_asset_depr_rollback 的 D16
   *   要求在分支前若干字符内看到 cancelCleanFixedAsset），内联会把窗口撑破。 */
  function _cleanLagTip(fa, month) {
    if (!fa || typeof S.assetCleanLag !== 'function') return '';
    var lag = S.assetCleanLag(fa, month);
    return lag ? lag.msg : '';
  }

  // 资产卡片 25 列共用 td 拼接（仅卡片页使用；折旧凭证页已合并下线）
  // 2026-10-27：删除「减值准备凭证」「其他变动凭证」两列 —— 二者全库无生成入口
  // （fa.impairVoucher / fa.otherVoucher 只有 store 默认 '' + Excel 导入可带），界面恒空。
  // 字段与 ty-io 的 Excel 映射保留（数据交换能力不变，Excel 本就是屏幕的超集，如已下线的「类别」列）。
  function _assetRowCells(fa) {
    var md = S.assetMonthlyDepr(fa);
    /* 四个金额全部按「期间选择器的期间」滚算：
     *   期初累计 = 上一期间月末的累计；期末累计 = 本期间月末的累计；
     *   期初/期末净值 = 原值 − 对应累计 − 减值准备。
     * 2026-09-18 修正：此前「期初累计折旧」直接显示卡片存的 fa.accumDeprBegin。
     * 那是**内部锚点值**（卡片录入时的基准月末余额），不是"上一期间末"，语义与报表的
     * "期初"不符 —— 表现为切期间时该列不动，前后不一致。现改为同样参与滚算。
     * ⚠️ 卡片表单里的「期初累计折旧」输入框仍是锚点值（录入基准），两者口径不同属正常。 */
    var pEnd = _assetPeriod();
    var pBegin = _addMonths(pEnd, -1);                       // 期初 = 上一期间月末
    var accumBegin = _accumDeprAt(fa, pBegin, md);
    var accumEnd = _accumDeprAt(fa, pEnd, md);
    var netBegin = Math.max(0, num(fa.original) - accumBegin - num(fa.impairment));
    var netEnd = Math.max(0, num(fa.original) - accumEnd - num(fa.impairment));
    return html`<td class="mono">${fa.code || ''}</td><td>${fa.name || ''}</td><td>${fa.dept || ''}</td><td>${fa.acqDate || ''}</td><td class="ta-r mono">${money(fa.original)}</td><td class="ta-r mono">${money(accumBegin)}</td><td class="ta-r mono">${money(accumEnd)}</td><td class="ta-r mono">${money(md)}</td><td>${fa.life ? fa.life + '年' : ''}</td><td>${fa.periodUsed || ''}</td><td class="ta-r mono">${money(fa.salvage)}</td><td class="ta-r mono">${num(fa.salvageRate).toFixed(2)}</td><td class="ta-r mono">${money(fa.impairment)}</td><td class="ta-r mono">${money(netBegin)}</td><td class="ta-r mono">${money(netEnd)}</td><td>${fa.method || ''}</td><td>${fa.status || '正常'}</td><td class="ta-r">${fa.qty || ''}</td><td>${fa.spec || ''}</td><td>${fa.location || ''}</td><td>${fa.user || ''}</td><td>${fa.cleanPeriod || ''}</td><td class="mono">${_addVoucherCell(fa)}</td><td class="mono">${fa.cleanVoucher || ''}</td><td><span class="cell-clip" title="${fa.memo || ''}">${fa.memo || ''}</span></td>`;
  }
  function renderAssets() {
    _assetFiltered = _assetFilterList();
    var tb = $('assetBody'); tb.innerHTML = '';
    var total = _assetFiltered.length;
    var pages = U.totalPages(total, _assetPageSize);
    if (_assetPage > pages) _assetPage = pages;
    var start = (_assetPage - 1) * _assetPageSize;
    var slice = _assetFiltered.slice(start, start + _assetPageSize);
    slice.forEach(function (fa) {
      var tr = document.createElement('tr');
      // 操作列：图标简化为蓝色可点击文字（样式见 css 的 .asset-ops）；
      // 动作之间不靠源码空格分隔（换行/折叠时会忽宽忽窄），由 CSS margin 统一间距。
      // 2026-09-18 修复：此前「删除」「清理 / 取消清理」的**渲染**被误删（点击处理一直都在），
      // 行内只剩「编辑」—— 其中「取消清理」在其它任何入口都不存在，清理过的卡片无从撤销。
      // 现按卡片状态二选一恢复；「复制」仍保持移除（那是有意精简，非误删）。
      tr.innerHTML = html`<td class="col-check"><input type="checkbox" class="aChk" data-id="${fa.id}"></td><td class="asset-ops"><a class="link-edit" data-asset-edit="${fa.id}">编辑</a>${fa.status === '清理'
          ? html`<a class="link-unclean" data-unclean="${fa.id}">取消清理</a>`
          : html`<a class="link-clean" data-clean="${fa.id}">清理</a>`}</td>${_assetRowCells(fa)}`;
      tb.appendChild(tr);
    });
    // 合计行
    var foot = $('assetFoot'); foot.innerHTML = '';
    if (total > 0) {
      var sOrig = 0, sB = 0, sE = 0, sM = 0, sS = 0, sI = 0, sNB = 0, sNE = 0;
      // 与卡片行同源：四个金额都按「期初 = 上月末 / 期末 = 本月末」滚算
      var cp = _assetPeriod();
      var cb = _addMonths(cp, -1);
      _assetFiltered.forEach(function (fa) {
        var md = S.assetMonthlyDepr(fa);
        var ae = _accumDeprAt(fa, cp, md);   // 期末累计
        var ab = _accumDeprAt(fa, cb, md);   // 期初累计
        sOrig += num(fa.original); sB += ab; sE += ae;
        sM += md; sS += num(fa.salvage); sI += num(fa.impairment);
        sNB += Math.max(0, num(fa.original) - ab - num(fa.impairment));
        sNE += Math.max(0, num(fa.original) - ae - num(fa.impairment));
      });
      var trf = document.createElement('tr');
      // 前置列 = 勾选(1) + 操作「合计」(2) + 编码/名称/部门/开始使用日期(4) = 6 列
      // 2026-09-23 修复：此前 colspan="6" 是「录入期间」列还在时的写法，
      // 该列于 f2f460dd 删除后本行未同步，合计行比表头多 1 列 → 所有金额右移一列。
      // 2026-10-27：类别列移除后，这里的 colspan 由 5 收为 4（必须与表头同步，否则金额整体右移）。
      // 2026-10-27（同日第二批）：「减值准备凭证」「其他变动凭证」两列移除后，尾部 colspan 由 12 收为 10
      // —— 它覆盖的是「折旧方法 / 状态 / 数量 / 规格型号 / 存放地点 / 使用人 / 清理期间 / 新增资产凭证 /
      //    清理凭证 / 备注」这 10 列。每次动表头都要回来数一遍这个数，否则合计行比表头窄、金额整体左移。
      trf.innerHTML = html`<td></td><td>合计</td><td colspan="4"></td><td class="ta-r mono">${money(sOrig)}</td><td class="ta-r mono">${money(sB)}</td><td class="ta-r mono">${money(sE)}</td><td class="ta-r mono">${money(sM)}</td><td></td><td></td><td class="ta-r mono">${money(sS)}</td><td></td><td class="ta-r mono">${money(sI)}</td><td class="ta-r mono">${money(sNB)}</td><td class="ta-r mono">${money(sNE)}</td><td colspan="10"></td>`;
      foot.appendChild(trf);
    }
    $('assetCount').textContent = '共 ' + total + ' 条';
    // 分页统一走 common/pager.js（替代原先 aPrev/aPageNo/aNext 三个 id 的手工维护）
    renderPager($('assetPages'), {
      page: _assetPage,
      total: pages,
      onGo: function (p) { _assetPage = p; renderAssets(); }
    });
    renderAssetReconcile();   // 卡片 ↔ 总账对账状态（一致则隐藏）
    updateAssetDeprTip();    // 折旧生成状态提示（取代原独立折旧凭证页的顶部提示）
  }
  // 工具条
  $('btnNewAsset').addEventListener('click', function () { _openAssetModal(null); });
  $('btnAssetHistory').addEventListener('click', showAllFaHistory);
  // 部门筛选的 change 已在 initAssetDeptFilter 内一次性绑定
  // 顶部「显示已清理资产」：原先还要与折叠面板里的同名勾选框互相同步，面板已移除，只留其一
  $('fShowCleanedTop').addEventListener('change', function () { _assetPage = 1; renderAssets(); });
  $('btnAssetExport').addEventListener('click', function () {
    if (!_assetFiltered.length) return showToast('当前无可导出的卡片', 'error');
    var wb = TyIo.buildAssetWorkbook(_assetFiltered);
    __safeExportExcel(wb, '固定资产卡片_' + _assetPeriod())
      .then(function (path) { window.__fileSaveBridge.toastExported(path); })
      .catch(function (e) { showToast('导出失败：' + (e && e.message || e), 'error'); });
  });
  /* ---------- 导入体检 + 查重报告（2026-09-17） ----------
   * 为什么需要：导入的失败模式是"静默"的 —— 缺列不报错，只是期末累计折旧悄悄算不出来。
   * 检查项（每一项都是实测踩过的坑）：
   *   ① 缺开始使用日期 → 期末累计折旧的锚点算不出来，页面只能退回卡片存值（会停在期初）
   *   ② 缺预计使用期限 → 月折旧为 0，期末永远等于期初
   *   ③ 期初/期末累计折旧都为 0 → 卡片没有折旧起点
   *   ④ 文件带出的「月折旧额」与本软件算法(剩余净值/剩余寿命)不符 → 卡片可能改过折旧方法/年限
   *   ⑤ 期初、期末都给时，(期末-期初) 不是月折旧额的整数倍 → 两个口径不一致
   * 只提示、不阻断：源头数据的问题需要用户自己判断。 */
  function _assetImportCheck(list) {
    var out = [];
    (list || []).forEach(function (fa) {
      var msg = [];
      var begin = num(fa.accumDeprBegin), end = num(fa.accumDepr);
      /* 【2026-11-04 域修正】这里的 fa 来自 parseAssetWorkbook，金额是「元」；
         而 assetMonthlyDepr 是**定点域**函数（1 元 = 10000 单位，内部 ÷100 取整到分）。
         直接喂元域会把 123,100 ÷ 60 算成 2,100（而非 2,051.67），于是每张卡都误报
         「月折旧与导入数据不符」（实测差 48.33）。故先 amt 转定点、算完 yuan 换回元，
         与 ref（元）同域比较；下面的 0.01 容差因此仍然是「1 分（元）」。 */
      var md = U.yuan(S.assetMonthlyDepr({
        original: U.amt(fa.original), salvage: U.amt(fa.salvage),
        life: fa.life, periodUsed: fa.periodUsed
      }));
      var ref = num(fa.monthDeprRef);                      // 导入文件的「月折旧额」（给了才有）
      if (!fa.acqDate) msg.push('缺开始使用日期');
      if (!num(fa.life)) msg.push('缺预计使用期限');
      if (!begin && !end) msg.push('期初/期末累计折旧均为 0');
      /* 两侧都是「元」：ref 来自导入文件、md 已由上一步换回元，0.01 即"1 分"元容差。
         批量替换时不要改成 AMT_SCALE（那是 1 元，会把容差放大 100 倍）。 */
      if (ref > 0 && md > 0 && Math.abs(ref - md) > 0.01) {
        msg.push('月折旧与导入数据不符（本软件 ' + md.toFixed(2) + ' / 导入 ' + ref.toFixed(2) + '）');
      }
      // 文件给的期末（归一前的原值）与期初的差额，应当是月折旧的整数倍
      var fileEnd = num(fa.accumDeprRef) || end;
      var unit = ref > 0 ? ref : md;      // 校验单位：优先导入文件的「月折旧额」，其次本软件算出的月折旧
      var diff = fileEnd - begin;
      /* 【不是 bug，尤其别"修"】diff/unit 是**倍数（无量纲）**，不是钱！
         0.01 是"偏离整数倍"的比率容差；改成 AMT_SCALE 会变成 100 倍，本判据彻底失效。 */
      if (unit > 0 && begin > 0 && fileEnd > 0 && Math.abs(diff / unit - Math.round(diff / unit)) > 0.01) {
        msg.push('期初/期末差额 ' + diff.toFixed(2) + ' 不是月折旧 ' + unit.toFixed(2) + ' 的整数倍');
      }
      if (msg.length) out.push({ code: fa.code || '', name: fa.name || '', msg: msg.join('；') });
    });
    return out;
  }
  // 提示条渲染（表格上方）：有提示才显示；无提示但跳过了重复时也给一句回执
  function renderAssetImportCheck(warns, addedCount, dupCount) {
    var el = $('assetImportCheck');
    if (!el) return;
    var close = html` <a href="#" class="gl-filter-clear" id="assetImportCheckClose">关闭</a>`;
    if (warns && warns.length) {
      el.className = 'open-check warn';
      el.hidden = false;
      var shown = warns.slice(0, 6);
      // 提示条只列前 6 条；条目之间用「；」分隔（html`` 逐项转义，不再手工 esc 拼串）
      el.innerHTML = html`导入体检：${warns.length} 张卡片有需核对项（不影响导入）—— ${shown.map(function (w, i) { return html`${i ? '；' : ''}${w.code} ${w.name}：${w.msg}`; })}${warns.length > 6 ? '；…等共 ' + warns.length + ' 张' : ''}${close}`;
      // 明细同时写操作日志，便于事后回查（提示条只显示前 6 条）
      if (S.addLog) {
        S.addLog('固定资产导入体检', warns.map(function (w) { return w.code + ' ' + w.name + '：' + w.msg; }).join(' | '), '固定资产');
      }
      return;
    }
    if (dupCount) {
      el.className = 'open-check ok';
      el.hidden = false;
      el.innerHTML = html`导入完成：新增 ${addedCount} 张，按编码跳过重复 ${dupCount} 张。${close}`;
      return;
    }
    el.hidden = true;
    el.innerHTML = '';
  }
  /* ---------- 卡片 ↔ 总账对账 ----------
   * 卡片与总账是同一事实的两份记录，以下两条都必须相等：
   *   ① 累计折旧：卡片「期末累计折旧」合计  vs 「累计折旧」科目的总账期末余额
   *   ② 原值    ：卡片「原值」合计        vs  卡片所挂各固定资产科目的总账期末余额合计
   *
   * 【为什么必须补②】只做①时，「账上有资产却没有建卡片」这种错查不出来：这类资产的累计折旧是 0，
   * 卡片侧与总账侧同时少一块、互不影响，①照样通过。实测（绅蓝之星 2026-08）：科目
   * 1601001「家具设备」账面 787,047.41 而卡片只有 634,007.41，差 153,040.00。
   * 逐笔配对后，账上该科目有 4 笔「已记入 1601、却从未建卡」的购进，合计 198,144.00：
   *   记-45 床垫款 53,000.00 ＋ 记-27 客房用品/餐厅餐具 51,144.00
   *   ＋ 记-101 棉织品货款 96,000.00 － 记-127 退款（红字）2,000.00 ＝ 198,144.00；
   * 而卡片 0019「客房餐厅用品」45,104.00 在账上找不到等额分录 ——
   *   198,144.00 − 45,104.00 = 153,040.00，恰好等于差额。
   * 即：这批床垫/棉织品/客房用品**在账上被资本化、却从未计提折旧**，卡片端只认了其中的
   * 「客房餐厅用品」。两侧各列一项不是错，而是在提示该批采购两边口径不一致。
   * 【2026-09-22 重新导入后复核更新 —— 旧值勿再引用】2026-09-21 时卡片为 588,903.41（18 张）、
   * 差 198,144.00；09-22 重新导入新增卡片 0019（45,104.00）后卡片变为 634,007.41、
   * 差额随之变为 153,040.00。另「美的空调 6,040.00」在 记-25 与 记-68 各记一次、
   * 2026-01 记-24 只红字冲销了 记-68，账上净留 6,040.00 与卡片一致，不构成差异
   * （但属应确认的重复记账；差额定位会把它作为「已对冲」单独计数，不计入列表）。
   * 【累计折旧侧同源】账上 1602 期末 330,225.05 **恰好等于卡片 0001~0018 的累计折旧合计**
   * （即恰好排除 0019）→ 卡片 0019 的折旧 18,041.52 在账上从未计提，
   * 与「账上没把这批支出当可折旧资产」是同一件事。①本身是通过的，补了②才暴露这两个差额。
   *
   * 核对口径（与列表、折旧表的可见集严格一致）：
   *   · 已「清理」的卡片不计入 —— 清理凭证已把该资产从账上转出，卡片侧保留历史值属正常差异；
   *   · 期间早于购置月的卡片不计入 —— 该资产尚未入账。
   * 容差：①按卡片张数放大（两边舍入方式不同：卡片一次性舍入，总账按每张卡 round2 后相加）；
   *       ②两侧都是精确录入值，固定 0.01。 */
  function _assetLedgerReconcile(month) {
    if (!month) return null;
    /* 【2026-11-03】累计折旧的对账基准月必须「封顶到最后一次计提」。
       卡片侧的累计折旧是按锚点**外推**的（见 _accumDeprAt：锚点月末 + 月折旧 × 月数），
       而总账只有**已计提月份**的凭证。页面期间若晚于「账上最后一张折旧凭证的月份」，
       卡片就多出尚未计提的那几个月 —— 实测（绅蓝 2026-10）：卡片 377,801.59 / 总账 363,034.04，
       差 14,767.55 恰好等于该月折旧，属「本期还没计提」，不是账实不符（页面另有"尚未计提"提示）。
       故 ① 一律按 min(页面期间, 最后计提月) 比较；② 原值不受计提影响，仍按页面期间核对。 */
    var lastDepr = (typeof S._lastDeprVoucherMonth === 'function') ? S._lastDeprVoucherMonth() : '';
    var cmpMonth = (lastDepr && month > lastDepr) ? lastDepr : month;
    var rowsCmp = S.generalLedger(cmpMonth) || [];
    var rowsPage = (cmpMonth === month) ? rowsCmp : (S.generalLedger(month) || []);
    function endBalIn(rows) {
      return function (code) {
        var r = rows.filter(function (x) { return String(x.code) === String(code); })[0];
        if (!r) return null;
        // 余额换算走 store.displayBalance（唯一实现）：资产核对需要「按科目正常方向为正」的净值
        return S.displayBalance(num(r.endDr) - num(r.endCr), r.normal).amount;
      };
    }
    var endBalCmp = endBalIn(rowsCmp);     // ① 用（可能封顶到上个月）
    var endBalPage = endBalIn(rowsPage);   // ② 用（页面期间）
    // 参与核对的卡片（同页面可见口径）：期间早于购置月的卡片不计入
    function activeAt(upto) {
      return (S.state.fixedAssets || []).filter(function (fa) {
        if (fa.status === '清理') return false;
        var acqM = fa.acqDate ? String(fa.acqDate).slice(0, 7) : '';
        return !(acqM && acqM > upto);
      });
    }
    var active = activeAt(month);
    var activeDepr = activeAt(cmpMonth);

    // ① 累计折旧
    var depr = null;
    var depSubj = S.subjectRole && S.subjectRole('ACC_DEPR');
    if (depSubj) {
      var cardTotal = 0;
      activeDepr.forEach(function (fa) { cardTotal += _accumDeprAt(fa, cmpMonth, S.assetMonthlyDepr(fa)); });
      var ledgerEnd = endBalCmp(depSubj.code);
      if (ledgerEnd !== null) {
        var d1 = round2(cardTotal - ledgerEnd);
        // 容差 = 每张卡 1 分（整数域）：原式 round2(n*0.01+0.01) 是「元」容差，
        // 整数域里 ≈0 → 塌成严格相等，账实对账会把合法的分位舍入差误报为「不符」。
        var tol = (activeDepr.length + 1) * (U.AMT_SCALE / 100);
        depr = { subject: depSubj, cardTotal: cardTotal, ledgerTotal: ledgerEnd, diff: d1,
          tolerance: tol, ok: Math.abs(d1) <= tol, cmpMonth: cmpMonth };
      }
    }

    // ② 原值：按卡片**实际挂的**固定资产科目分组核对。
    //    不用「猜」固定资产科目 —— 1601 常有明细科目（1601001/1601002…），卡片可能挂在任一层，
    //    直接取卡片上的 faAcctId 才准，也才能把差异定位到具体科目。
    var byAcct = {}, orphan = { count: 0, amount: 0 }, cardOrig = 0;
    active.forEach(function (fa) {
      // 兼容脏数据：实测科目码会被拼成 "5401006,5401006"
      var code = String(fa.faAcctId == null ? '' : fa.faAcctId).split(',')[0].trim();
      var orig = num(fa.original);
      cardOrig += orig;
      if (code && S.subject(code)) {
        if (!byAcct[code]) byAcct[code] = { sum: 0, cards: [] };
        byAcct[code].sum += orig;
        // 保留卡片明细（编码+名称+原值）：差额定位要用它去认领账上分录
        byAcct[code].cards.push({ label: String(fa.code || '') + ' ' + String(fa.name || ''), amt: orig });
      } else { orphan.count++; orphan.amount += orig; }   // 未设科目 / 科目已不存在 → 无处核对
    });
    var ledgerOrig = 0, detail = [];
    Object.keys(byAcct).forEach(function (c) {
      var led = endBalPage(c) || 0;
      ledgerOrig += led;
      var d = { code: c, name: (S.subject(c) || {}).name || '', card: byAcct[c].sum,
        ledger: led, diff: round2(byAcct[c].sum - led) };
      // 有差额才做「落到具体凭证/卡片」的定位（无谓开销避免掉）
      if (Math.abs(d.diff) > U.AMT_SCALE / 100) {   // 1 分（整数域）；原 0.01 是元容差
        var loc = _faLocateDiff(c, byAcct[c].cards, month);
        d.unbacked = loc.unbacked;            // 账上有、卡片中找不到对应
        d.cardOrphan = loc.cardOrphan;        // 卡片有、账上找不到对应
        d.cancelledPairs = loc.cancelledPairs;// 已先行对冲（等额反向）的分录组数
      }
      detail.push(d);
    });
    detail.sort(function (a, b) { return Math.abs(b.diff) - Math.abs(a.diff); });
    var d2 = round2(cardOrig - ledgerOrig);
    var orig = { cardTotal: cardOrig, ledgerTotal: ledgerOrig, diff: d2, tolerance: U.AMT_SCALE / 100,
      ok: Math.abs(d2) <= U.AMT_SCALE / 100, detail: detail, orphan: orphan };   // 容差 1 分（整数域）

    return { month: month, cmpMonth: cmpMonth, unbooked: cmpMonth !== month,
      depr: depr, orig: orig, ok: (!depr || depr.ok) && orig.ok };
  }

  /* ---------- 差额定位：把「卡片 vs 总账」的差额落到具体凭证 / 具体卡片 ----------
   * 【要解决的问题】原值核对只能报「某科目差 X 元」，用户还得自己翻凭证找是哪几笔。
   *   实测（绅蓝之星 2026-08，1601001 家具设备）：账上比卡片多 153,040.00 —— 逐笔配对后是
   *   4 笔「已记入 1601、却从未建卡」的购进（记-45 床垫 53,000 ／ 记-27 客房用品 51,144
   *   ／ 记-101 棉织品 96,000 ／ 记-127 退款 −2,000）合计 198,144.00；而卡片 0019
   *   「客房餐厅用品」45,104.00 在账上找不到等额分录 —— 198,144 − 45,104 = 153,040。
   * 【为什么必须组合配对】一张卡片常由**多笔分录**构成：0001 固定家具 391,050.00
   *   = 记-27 的 336,150.00 ＋ 记-110 的 54,900.00；0010 厨具 3,980.00 由 5 笔小额构成。
   *   只做 1:1 会把构成同一张卡的分录**误报**成「无卡片」。故允许一张卡吃下 1~5 笔，
   *   且**优先取元素最少**的组合（先试 1 笔，不成再试 2 笔……），避免凑出无关的巧合组合。
   * 【为什么先对冲】金额相同、方向相反的两笔（实测 记-68 购入美的空调 +6,040.00 与
   *   记-24 冲销 −6,040.00）对余额净影响为 0，不可能是差额的成因，留着只会把列表搅乱；
   *   先剔除并单独计数，顺带把「疑似重复记账后冲销」这件事暴露出来。
   * 【口径局限，必须如实告诉用户】账、卡之间**没有关联字段**，本定位是**按金额推断**。
   *   遇到「同一批采购两边金额不同」（如账上 51,144.00 vs 卡片 45,104.00）会把两侧各列一项 ——
   *   这不是错，而是在提示这批采购两边口径不一致，需人工确认。 */
  var _FA_MAX_SUB = 5;                                    // 一张卡最多由几笔分录构成
  function _faVoucherLabel(v) { return (v.word || '记') + '-' + (v.no != null ? v.no : ''); }

  // 在 pool（live 的下标列表）中找「元素数恰好 n、金额和 ≈ target」的子集；返回下标数组或 null
  function _faSubsetN(live, pool, target, n) {
    var picked = [];
    function dfs(start, sum) {
      // live[].amt 与 target 都是 0.0001 元整数（见下方 round2(num(e.dr)-num(e.cr)) 与 cards[].amt=fa.original）
      // → 原式 `Math.abs(sum-target) < 0.005` 在整数域恒等于「精确相等」（0.005 是浮点时代的元容差，
      //   定点化后已塌成 0）。这里写成 === 表明它**就是**精确认领，不是"允许半分误差"。
      if (picked.length === n) return sum === target;
      for (var k = start; k < pool.length; k++) {
        if (picked.length + (pool.length - k) < n) break;          // 剩余元素不够，剪枝
        picked.push(pool[k]);
        if (dfs(k + 1, sum + live[pool[k]].amt)) return true;
        picked.pop();
      }
      return false;
    }
    return dfs(0, 0) ? picked.slice() : null;
  }

  function _faLocateDiff(code, cards, month) {
    // 1) 该科目截至 month 的账上分录（排除软删除凭证）
    var entries = [];
    (S.state.vouchers || []).forEach(function (v) {
      if (v.deleted === 'y') return;
      var ym = String(v.date || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(ym) || ym > month) return;
      (v.entries || []).forEach(function (e) {
        if (String(e.code) !== String(code)) return;
        var amt = round2(num(e.dr) - num(e.cr));
        if (!amt) return;
        entries.push({ amt: amt, date: String(v.date || ''), vch: _faVoucherLabel(v),
          sum: String(e.summary || v.summary || '') });
      });
    });
    // 2) 先剔除「等额反向」两笔（重复记账后冲销，净影响为 0）
    var killed = {}, pairs = 0;
    for (var i = 0; i < entries.length; i++) {
      if (killed[i]) continue;
      for (var j = i + 1; j < entries.length; j++) {
        if (killed[j]) continue;
        // 「等额反向」= 两笔金额精确抵消（同为 0.0001 元整数）。
        // 原式 `< 0.005` 是元容差，定点化后在整数域塌成「精确为 0」，故直接写 === 0。
        if (entries[i].vch !== entries[j].vch && entries[i].amt + entries[j].amt === 0) {
          killed[i] = 1; killed[j] = 1; pairs++; break;
        }
      }
    }
    var live = [];
    entries.forEach(function (e, k) { if (!killed[k]) live.push(e); });
    // 3) 卡片按金额降序逐张认领分录；认领不到的分录＝「账上有、卡片无」
    var used = {};
    cards.slice().sort(function (a, b) { return b.amt - a.amt; }).forEach(function (c) {
      var pool = [];
      live.forEach(function (_, k) { if (!used[k]) pool.push(k); });
      for (var n = 1; n <= _FA_MAX_SUB && n <= pool.length; n++) {
        var hit = _faSubsetN(live, pool, c.amt, n);
        if (hit) { hit.forEach(function (k) { used[k] = 1; }); c.matched = true; break; }
      }
    });
    return {
      unbacked: live.filter(function (_, k) { return !used[k]; }),
      cardOrphan: cards.filter(function (c) { return !c.matched; }),
      cancelledPairs: pairs
    };
  }

  // 每次渲染资产列表时刷新（一致则隐藏，不打扰）
  function renderAssetReconcile() {
    var el = $('assetReconcileCheck');
    if (!el) return;
    var rc = _assetLedgerReconcile(_assetPeriod());
    if (!rc || rc.ok) { el.hidden = true; el.innerHTML = ''; return; }
    // 【为什么分「摘要 / 明细」两层】这个提示挂在卡片页表格上方，铺开一长串会把表格挤下去
    //   （2026-09-22 实测反馈"太占空间"）。故：常驻摘要只留每个差额一行关键数字，
    //   逐笔明细、口径说明、常见原因一律收进「查看差额明细」折叠区，默认收起。
    var parts = [];      // 常驻摘要行（每行一个 div）
    var more = [];       // 「查看差额明细」展开后才显示
    var badge = [];      // 折叠入口上的数量徽标
    // ② 原值（先讲这条 —— 它指向"有资产没建卡片"这类结构性缺失，比折旧的偶发差异更要紧）
    if (rc.orig && !rc.orig.ok) {
      var worst = (rc.orig.detail || [])[0];
      parts.push(html`<b>原值与总账不符</b>：卡片 <b>${money(rc.orig.cardTotal)}</b> / 账上 <b>${money(rc.orig.ledgerTotal)}</b>，差额 <b>${money(rc.orig.diff)}</b>${worst ? html`；最大差异科目 <b>${worst.code}</b>${worst.name ? ' ' + worst.name : ''}（卡片 ${money(worst.card)} / 账上 ${money(worst.ledger)}）` : ''}`);
      more.push(html`<b>原值差额口径</b>：负数为「账上有这笔资产、但没有对应的卡片」，正数为「有卡片而账上没有」。`);
      if (rc.orig.orphan && rc.orig.orphan.count) {
        more.push(html`另有 ${rc.orig.orphan.count} 张卡片未指定固定资产科目（原值合计 ${money(rc.orig.orphan.amount)}），无法参与核对，请先在卡片上补选科目。`);
      }
      // 【2026-09-22】把差额落到具体凭证 / 具体卡片 —— 从「有个差额」变成「该处理哪几笔」。
      // 口径局限如实写明（账卡无关联字段，是按金额推断），避免用户把推断当成账表关联结果。
      var un = [], co = [], pairs = 0;
      (rc.orig.detail || []).forEach(function (d) {
        (d.unbacked || []).forEach(function (e) { un.push(e); });
        (d.cardOrphan || []).forEach(function (c) { co.push(c); });
        pairs += d.cancelledPairs || 0;
      });
      if (un.length || co.length) {
        var lines = [], unSum = 0, coSum = 0;
        un.forEach(function (e) { unSum += e.amt; });
        co.forEach(function (c) { coSum += c.amt; });
        unSum = round2(unSum );
        coSum = round2(coSum );
        lines.push(html`按金额逐笔配对（账、卡之间没有关联字段，以下为<b>按金额推断</b>，请对照实物/原始凭证确认）：`);
        if (un.length) {
          lines.push(html`· 账上有、卡片中找不到对应：<b>${un.length} 笔</b>，合计 <b>${money(unSum)}</b>`);
          un.slice().sort(function (a, b) { return String(a.date) < String(b.date) ? -1 : 1; })
            .slice(0, 8).forEach(function (e) {
              lines.push(html`　　${e.date}　${e.vch}　${money(e.amt)}　${String(e.sum).slice(0, 20)}`);
            });
          if (un.length > 8) lines.push(html`　　…另有 ${un.length - 8} 笔`);
          badge.push('账上有卡无 ' + un.length + ' 笔');
        }
        if (co.length) {
          lines.push(html`· 卡片有、账上找不到对应：<b>${co.length} 张</b>，合计 <b>${money(coSum)}</b>　${co.slice(0, 4).map(function (c, i) { return html`${i ? '；' : ''}${c.label} ${money(c.amt)}`; })}${co.length > 4 ? ' …' : ''}`);
          badge.push('卡有账上无 ' + co.length + ' 张');
        }
        if (pairs) {
          lines.push(html`（另有 ${pairs} 组金额相同、方向相反的分录已先行对冲，多为重复记账后冲销，不计入上列）`);
          badge.push('已对冲 ' + pairs + ' 组');
        }
        // 两侧相抵应与所报差额吻合；不吻合说明还有期初余额等落不到凭证的部分
        var net = round2(unSum - coSum);
        if (Math.abs(net + rc.orig.diff) < U.AMT_SCALE / 100) {   // 1 分（整数域）
          lines.push(html`核对：账上多出 ${money(unSum)} － 卡片多出 ${money(coSum)} ＝ ${money(net)}，与所报差额 ${money(rc.orig.diff)} 金额一致（方向相反）✓`);
        } else {
          lines.push(html`⚠ 上列合计 ${money(net)} 与差额 ${money(-rc.orig.diff)} 相差 ${money(round2(net + rc.orig.diff))}，可能还有一部分差额来自期初余额录入（无凭证可定位）。`);
        }
        more.push(html`${lines.map(function (x, i) { return html`${i ? html`<br>` : ''}${x}`; })}`);
      } else if (Math.abs(rc.orig.diff) > U.AMT_SCALE / 100) {   // 1 分（整数域）
        // 有差额但一笔都对不上（例如全部来自期初余额录入）—— 也要说清，别让人以为定位失效
        more.push(html`按金额逐笔配对：账上该科目的凭证分录与卡片金额均能对应，差额可能全部来自期初余额录入（无凭证可定位）。`);
      }
    }
    // ① 累计折旧
    if (rc.depr && !rc.depr.ok) {
      var depLabel = rc.unbooked ? ('截至 ' + rc.cmpMonth + ' 累计折旧') : '期末累计折旧';
      parts.push(html`<b>${depLabel}与总账不符</b>：卡片 <b>${money(rc.depr.cardTotal)}</b> / 科目「${rc.depr.subject.code} ${rc.depr.subject.name}」期末 <b>${money(rc.depr.ledgerTotal)}</b>，差额 <b>${money(rc.depr.diff)}</b>`);
      more.push(html`<b>累计折旧差额口径</b>：容差 ${money(rc.depr.tolerance)}，已按卡片张数计入逐张舍入的累计误差。`);
      if (rc.unbooked) {
        // 基准月写清楚：否则用户会按"本期"理解，误以为账实不符（本期未计提属正常状态，页面另有提示）
        more.push(html`<b>对账基准月</b>：累计折旧按「账上已记折旧的最后月份 ${rc.cmpMonth}」比较（页面期间 ${rc.month} 尚未计提，卡片侧会多出该月折旧）；计提后自动一致。`);
      }
    }
    if (!parts.length) { el.hidden = true; el.innerHTML = ''; return; }
    more.unshift(badge.length ? html`<b>线索</b>：${badge.join(' · ')}` : null);   // null 由下方 filter 清掉
    more.push(html`常见原因：有资产未建卡片、期初余额未拆成明细资产、资产已处置但卡片未标「清理」、卡片被手工改过或计提未落账。`);
    // 【一行摘要，2026-09-22 二次反馈"还是太占空间"】这个提示挂在卡片清单**上方**，
    //   常驻内容多一行，就实打实少看一行卡片。故常驻只留**恰好一行**：
    //   一句结论 +「各差额」，原来的详细摘要行（含最大差异科目、卡片/账上双侧金额）
    //   一并移入折叠区 —— 点开照样全在，不丢信息。
    var diffs = [];
    if (rc.orig && !rc.orig.ok) diffs.push('原值差 ' + money(rc.orig.diff));
    if (rc.depr && !rc.depr.ok) diffs.push('累计折旧差 ' + money(rc.depr.diff));
    var tip = '卡片与总账有 ' + diffs.length + ' 项不符：' + diffs.join('、');
    var detail = html`${parts.map(function (x) { return html`<div class="rc-line">${x}</div>`; })}<div class="rc-line">${more.filter(Boolean).map(function (x, i) { return html`${i ? html`<br>` : ''}${x}`; })}</div>`;
    el.className = 'open-check warn';
    el.hidden = false;
    // ⚠ 折叠入口与明细**必须在同一个父元素下做兄弟节点**（点击处理要按父元素找 .rc-detail）。
    //   【历史缺陷 2026-09-22】原先把 parts 逐项各自包一层 .rc-line，入口与明细分属两个
    //   .rc-line，点击时 `a.parentNode.querySelector('.rc-detail')` 返回 null 直接 return ——
    //   表现为「点『查看差额明细』没反应」。所以两者固定放在**同一个** .rc-line 里。
    //   入口内是「结论 + 查看明细」两个 span：.rc-tip 用 ellipsis 保证**永远只占一行**，
    //   .rc-hint 固定在右端不被挤掉。
    el.innerHTML = html`<div class="rc-line"><a class="rc-toggle" href="#" title="${tip}"><span class="rc-tip">${tip}</span><span class="rc-hint">查看明细</span></a><div class="rc-detail" hidden>${detail}</div></div>`;
  }
  // 「查看差额明细」折叠开关（一次性委托：innerHTML 每次渲染都重建，不能用直接绑定）
  if (!globalThis.__assetReconcileToggleBound) {
    globalThis.__assetReconcileToggleBound = true;
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('.rc-toggle');
      if (!a) return;
      e.preventDefault();
      // 从**宿主容器**（.open-check）找明细，而不是从 a.parentNode —— 这样入口与明细之间
      // 多包/少包一层都不会再让点击失效（本轮就是被这个层级差异坑掉的）。
      var host = (a.closest && a.closest('.open-check')) || a.parentNode;
      var box = host && host.querySelector ? host.querySelector('.rc-detail') : null;
      if (!box) return;
      box.hidden = !box.hidden;
      a.classList.toggle('open', !box.hidden);
    });
  }
  // 关闭按钮（一次性委托，避免每次导入重复绑定）
  if (!globalThis.__assetImportCheckBound) {
    globalThis.__assetImportCheckBound = true;
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('#assetImportCheckClose');
      if (!a) return;
      e.preventDefault();
      var el = $('assetImportCheck');
      if (el) { el.hidden = true; el.innerHTML = ''; }
    });
  }
  $('btnAssetImport').addEventListener('click', function () {
    var inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.xlsx,.xls';
    inp.onchange = function () {
      var f = inp.files[0]; if (!f) return;
      var reader = new FileReader();
      reader.onload = function (e) {
        try {
          var wb = XLSX.read(e.target.result, { type: 'array' });
          var list = TyIo.parseAssetWorkbook(wb);
          if (!list.length) return showToast('未解析到有效卡片（需含编码/名称/原值）', 'error');
          // 【按编码查重】编码已存在的默认跳过 —— 否则同一个文件点两次就会卡片翻倍
          // （addFixedAsset 不做唯一性检查：卡片、折旧表都会翻倍；总账不受影响但账实不符）。
          var existCode = {};
          (S.state.fixedAssets || []).forEach(function (x) { var c = String(x.code || '').trim(); if (c) existCode[c] = true; });
          var listAdd = [], listDup = [];
          list.forEach(function (fa) {
            var c = String(fa.code || '').trim();
            if (c && existCode[c]) { listDup.push(fa); return; }
            if (c) existCode[c] = true;      // 文件内部同编码也只入一条
            listAdd.push(fa);
          });
          // 【期初/期末口径归一】卡片的不变式是「期初累计折旧 = 期末累计折旧 = 累计至『已折旧期间』月末」
          // （应用自身计提就是"月末滚转"，见 store.depreciateMonth）。
          // 而导入文件给出的「期末累计折旧」是【查询期间末】的值，与「已折旧期间数」相差一个月 ——
          // 直接落库会让 assetMonthlyDepr 的"剩余净值 ÷ 剩余寿命"整体错一个月
          // （实测月折旧会从 6,517.50 变成 6,341.35）。故：期末一律回到期初，
          // 文件给的期末只留作体检校验值（accumDeprRef），落库前删除。
          listAdd.forEach(function (fa) {
            var b = num(fa.accumDeprBegin), e = num(fa.accumDepr);
            // 【不是 bug】导入解析域（元）里的 1 分容差，别改成 AMT_SCALE（见同文件 _assetImportCheck 的说明）
            if (b > 0 && e > 0 && Math.abs(e - b) > 0.01) { fa.accumDeprRef = e; fa.accumDepr = b; }
          });
          // 【导入体检】不阻断导入，把"会静默出错"的项报出来（提示条 + 操作日志）
          var warns = _assetImportCheck(listAdd);
          listAdd.forEach(function (fa) { delete fa.monthDeprRef; delete fa.accumDeprRef; S.addFixedAsset(fa); });
          // 导入后清空部门筛选并回到首页，确保新卡片可见；含非「正常」状态则自动开启「显示已清理资产」
          _assetDeptSel = ''; _assetPage = 1;
          var hasNonNormal = listAdd.some(function (fa) { return (fa.status || '正常') !== '正常'; });
          var swTop = $('fShowCleanedTop'); if (swTop) swTop.checked = hasNonNormal;
          renderAssetDeptFilter(); renderAssets(); syncAll();
          renderAssetImportCheck(warns, listAdd.length, listDup.length);
          var msg = listAdd.length
            ? ('已导入 ' + listAdd.length + ' 张卡片')
            : ('未新增（' + listDup.length + ' 张编码均已存在，已跳过）');
          if (listAdd.length && listDup.length) msg += '，跳过同编码重复 ' + listDup.length + ' 张';
          if (warns.length) msg += '；' + warns.length + ' 张有需核对项（见表格上方）';
          showToast(msg + (hasNonNormal ? '（含非「正常」状态，已开启显示）' : ''), warns.length ? 'warn' : 'success');
        } catch (err) { showToast('导入失败：' + err.message, 'error'); }
      };
      reader.readAsArrayBuffer(f);
    };
    inp.click();
  });
  $('btnAssetBatch').addEventListener('click', function (e) {
    e.stopPropagation();
    var m = $('assetBatchMenu'); if (m) m.hidden = !m.hidden;
  });
  $('assetBatchMenu').addEventListener('click', function (e) {
    var a = e.target.closest('a');
    if (!a) return;
    // 「更多」菜单现已无 data-batch 项（导入/导出/变动记录各自按 id 绑定），
    // 此处仅负责点击后收起菜单，不再有 data-batch 分发。
    $('assetBatchMenu').hidden = true;
  });
  // 点击其它处关闭「更多」菜单：统一走 TYKeyboard.bindOutsideClose
  if (globalThis.TYKeyboard && globalThis.TYKeyboard.bindOutsideClose) {
    globalThis.TYKeyboard.bindOutsideClose({
      el: function () { return $('assetBatchMenu'); },
      isOpen: function () { var m = $('assetBatchMenu'); return !!(m && !m.hidden); },
      ignore: ['#btnAssetBatch'],
      close: function () { var m = $('assetBatchMenu'); if (m) m.hidden = true; }
    });
  }
  // 「计提折旧」：按左侧期间对【全部】应计提资产计提本月折旧并生成折旧凭证。
  // 为什么不吃勾选：准则要求对所有应计提折旧的固定资产按月计提，不能挑着提（漏提即账实不符），
  //   故本操作与勾选无关。但页面上「批量删除」遵循「勾了就只处理勾选的」，
  //   用户极易形成同样预期 —— 因此仅在【有勾选】时弹确认明确告知范围，不勾选则直接执行（日常不打扰）。
  $('btnAssetGenVoucher').addEventListener('click', async function () {
    var month = _assetPeriod();
    /* 【2026-12-21】顺序闸门与 store 同一实现：跳月 / 回头重提旧月在作废凭证前直接拒绝，
       避免"点下去才提示、旧凭证已被作废"的中间态。 */
    var orderGuard = typeof S.depreciationOrderGuard === 'function' ? S.depreciationOrderGuard(month) : null;
    if (orderGuard && orderGuard.ok === false) return showToast(orderGuard.msg, 'error');
    var checked = Array.prototype.slice.call(document.querySelectorAll('.aChk:checked'));
    /* 【2026-11-03】本期已计提：不直接拒绝，而是确认「作废并重新计提」。
     * 业务凭证已在凭证页禁止手工删除，原先「删旧凭证再回来提」的路已关闭，出口只剩这里。
     * 与下面「范围提示」互斥（重新计提时用户已知范围），避免连续弹两个确认框。 */
    var existed = S.deprVoucherIn(month);
    /* 锚点是否落后（只读预览，仅用于决定"要不要同时弹范围提示"，不作为判定依据）：
       真正的判定始终以 store.depreciateMonth 的返回值 needAlign 为准（下方），
       避免页面自己算一套口径 —— 那种分叉正是「页面说能提、store 说不能」的温床。 */
    var alignNeed = !existed && typeof S.depreciationAlignPreview === 'function'
      ? !!S.depreciationAlignPreview(month).need : false;
    var r = null;
    var redoPreconfirmed = false;
    if (existed) {
      /* 【2026-12-21】重新计提前先只读预检「作废本期凭证后是否需要对齐」。
         原流程先调 depreciateMonth，store 内部已作废凭证并回滚卡片，再弹对齐确认；
         用户点取消时只挡住后续计提，作废/回滚已经发生，页面却提示「未对齐，也未计提」。
         实测绅蓝之星 2026-11：19 张卡 / 80 期 / 61,592.17 元。这里把确认提前到作废之前，
         取消则零副作用；确认后才以 align:true 一次走完。 */
      var redo = typeof S.depreciationRedoAlignPreview === 'function'
        ? S.depreciationRedoAlignPreview(month) : null;
      if (redo && redo.blocked) {
        showToast(redo.msg || '该月折旧凭证不能重新计提', 'error');
        return;
      }
      if (redo && redo.need) {
        var rpv = redo;
        var rcards = rpv.cards || [];
        var rto = rpv.last || '?';
        var rfromGroups = {};
        rcards.forEach(function (c) {
          var f = c.from || '?';
          rfromGroups[f] = (rfromGroups[f] || 0) + 1;
        });
        var rfromDesc = Object.keys(rfromGroups).sort().map(function (f) {
          return rfromGroups[f] + ' 张从 ' + f;
        }).join('，');
        var rcal = rpv.calibration || null;
        if (rcal && rcal.ok === false) {
          showToast('折旧基准无法自动对齐：' + (rcal.msg || '') + '。未作废凭证、未修改卡片。', 'error');
          return;
        }
        var rcalLine = (rcal && rcal.ledger != null)
          ? '核对（对齐到 ' + rto + ' 后、重提 ' + month + ' 前）：校准后卡片累计 ' + money(rcal.cardSum)
            + ' 元，总账「累计折旧」在 ' + rcal.last + ' 的期末 ' + money(rcal.ledger)
            + ' 元，差 ' + money(rcal.diff) + ' 元（容差 ' + money(rcal.tolerance) + '）。\n\n'
          : '';
        var okRedo = await H.confirmAsync(
          '本期（' + month + '）已存在折旧凭证 ' + existed + '。\n\n' +
          '继续将【作废】该凭证，并把 ' + rcards.length + ' 张卡片中账上已计提、但卡片基准尚未并入的 '
          + (rpv.periods || 0) + ' 期（' + money(rpv.total || 0) + ' 元）并入卡片基准，再按最新卡片数据重新计提 '
          + month + ' 折旧。\n' +
          '各卡基准统一推进到 ' + rto + '（' + rfromDesc + '）。\n\n' +
          rcalLine +
          '是否重新计提并对齐折旧基准？', { title: '重新计提并对齐折旧基准' });
        if (!okRedo) return showToast('已取消：未作废凭证，未修改卡片，也未计提', 'warn');
        r = S.depreciateMonth(month, { align: true });
        redoPreconfirmed = true;
      } else {
        if (!(await H.confirmAsync(
          '本期（' + month + '）已存在折旧凭证 ' + existed + '。\n\n' +
          '继续将【作废】该凭证，并按最新卡片数据重新计提（同一期间不会重复入账）。\n\n' +
          '是否重新计提？', { title: '重新计提折旧' }))) return;
        r = S.depreciateMonth(month);
      }
    } else {
      if (!alignNeed && checked.length) {
        var total = (S.state.fixedAssets || []).length;
        if (!(await H.confirmAsync(
          '「计提折旧」按期间对全部应计提折旧的资产进行，与勾选无关（勾选不参与筛选）。\n\n' +
          '本账套共 ' + total + ' 张卡片，系统会自动跳过已清理、已提满、本月已计提的资产。\n\n' +
          '是否继续计提 ' + month + ' 的折旧？', { title: '计提折旧范围' }))) return;
      }
      r = S.depreciateMonth(month);
    }
    /* 【2026-11-03】锚点对齐：卡片累计折旧存的是「锚点月末余额」。若账上已有更晚期间的折旧凭证
       （补提 / 导入 / 手工模板），而卡片锚点仍停在更早月份，直接计提会把这些中间期永久少掉，
       故 store 拒绝并返回 needAlign —— 这里必须给出确认出口，否则用户只看到红字提示、无路可走。
       实测绅蓝之星 2026-10：19 张卡 / 61 期 / 46,824.80 元。
       对齐只改卡片基准（accumDeprBegin / periodUsed / deprMonth），不新增也不修改任何凭证。
       【2026-12-21】「本期已有凭证」的场景已由上方 depreciationRedoAlignPreview 在作废前确认过，
       不再走这里的二次确认；只有「本期无凭证」的普通计提才会到这里。 */
    if (!redoPreconfirmed && !r.ok && r.needAlign) {
      var pv = r.preview || {};
      var cards = pv.cards || [];
      var from = (cards[0] && cards[0].from) || '?';
      var to = pv.last || '?';
      /* 【2026-11-04】store 在弹框前已经把「校准后的卡片合计」与 1602 对过账，ok=false 会直接拒绝
         并带 msg（走不到这里）。这里把差额摆出来，让确认动作有据可依，而不是盲点"确定"。 */
      var cal = r.calibration || null;
      var calLine = (cal && cal.ledger != null)
        ? '核对：校准后卡片累计 ' + money(cal.cardSum) + ' 元，总账「累计折旧」在 ' + cal.last
          + ' 的期末 ' + money(cal.ledger) + ' 元，差 ' + money(cal.diff)
          + ' 元（容差 ' + money(cal.tolerance) + '）。\n\n'
        : '';
      var okAlign = await H.confirmAsync(
        '卡片累计折旧基准停在 ' + from + '，而账上折旧凭证已记到 ' + to + '。\n\n' +
        cards.length + ' 张卡片、共 ' + (pv.periods || 0) + ' 期（' + money(pv.total || 0) + ' 元）' +
        '尚未并入卡片基准。若直接计提，这些期间的折旧会在卡片与报表里凭空少掉。\n\n' +
        calLine +
        '确认后将把上述金额并入卡片「期初累计折旧」，并把基准推进到 ' + to + '，' +
        '再继续计提 ' + month + '。\n' +
        '（只改卡片基准，不新增、不修改任何凭证；账上已有的折旧凭证保持原样。）\n\n' +
        '是否确认对齐并继续计提？', { title: '折旧基准对齐' });
      if (!okAlign) return showToast('已取消：未对齐，也未计提', 'warn');
      r = S.depreciateMonth(month, { align: true });
    }
    if (!r.ok) {
      /* 【2026-11-04】对齐已并入卡片基准、但本月恰好无卡可提（例如对齐后正好提满）：
       * 数据确实变了，必须刷新列表并用 warn 提示，不能只弹红字 —— 否则用户会以为
       * "什么也没发生"，而卡片基准已经推进（下次计提不再弹对齐确认）。 */
      if (r.aligned > 0) { renderAssets(); syncAll(); return showToast(r.msg, 'warn'); }
      return showToast(r.msg, 'error');
    }
    // 【2026-11-03】aligned>0 表示本次先把中间若干未并入卡片的折旧补进了卡片基准，
    // 提示里点出这笔金额，便于用户事后在「折旧汇总」和操作日志里对上（0 则不打扰）。
    var alignedTip = r.aligned > 0 ? '，其中 ' + money(r.aligned) + ' 元为往期折旧并入卡片基准' : '';
    showToast('已计提 ' + month + ' 折旧，生成凭证 ' + ((r.voucher.word || '记') + '-' + r.voucher.no) + '，金额 ' + money(r.total) + '（' + r.count + ' 项资产' + alignedTip + '）');
    renderAssets(); syncAll();
  });
  // 上一页/下一页由 common/pager.js 的容器委托统一处理，不再单独绑 aPrev/aNext
  $('aPageSize').addEventListener('change', function () { _assetPageSize = num($('aPageSize').value); _assetPage = 1; renderAssets(); });
  $('aCheckAll').addEventListener('change', function (e) { document.querySelectorAll('.aChk').forEach(function (c) { c.checked = e.target.checked; }); });
  $('assetBody').addEventListener('click', async function (e) {
    if (e.target.classList.contains('link-edit')) {
      _openAssetModal(e.target.getAttribute('data-asset-edit'));
    } else if (e.target.classList.contains('link-clean')) {
      // 清理一步式：标记清理 + 立即生成清理凭证。
      // 必须「先标记再生成」—— genCleanVoucher 只处理 status=清理 的卡片；
      // 生成失败则把标记回滚，避免留下「卡片显示已清理、账上资产还在」的账实不符。
      // 边界：本凭证只做「账面价值转入固定资产清理」这一步，处置收入/清理费用/净损益结转
      // 属会计判断，软件不代做（确认弹窗已明示）。
      var cid = e.target.getAttribute('data-clean');
      var cf = S.state.fixedAssets.filter(function (x) { return x.id === cid; })[0];
      if (!cf) return;
      var cm = _assetPeriod();
      // 折旧基准落后 / 清理期间顺序不符（回溯或未计提到清理月）→ 直接阻断：
      // 不标记、不生成，卡片保持原状（详见 store.assetCleanLag）
      var cleanLagTip = _cleanLagTip(cf, cm);
      if (cleanLagTip) return showToast('无法清理：' + cleanLagTip, 'error');
      if (!(await H.confirmAsync('确认清理「' + cf.name + '」？\n清理期间：' + cm +
        '\n\n将同时生成清理凭证：借 固定资产清理/累计折旧，贷 固定资产。' +
        '\n注意：该凭证只转出账面价值，处置收入、清理费用与净损益结转需另行手工处理。' +
        '\n\n清理后该卡片会移入「显示已清理资产」视图（列表上方勾选可查看），不再计提折旧；' +
        '如需撤销，请点该卡片的「取消清理」，系统会同时作废清理凭证并恢复卡片为正常。', { title: '清理资产' }))) return;
      S.cleanFixedAsset(cid, cm);
      var gv = S.genCleanVoucher([cid], cm);
      if (!gv.ok) {
        // 生成失败 → 回滚刚落的标记（带 rollback，不触发"取消清理"的后续期间拦截）
        S.cancelCleanFixedAsset(cid, { rollback: true });
        renderAssets(); syncAll();
        return showToast('清理未完成：' + gv.msg, 'error');
      }
      var gvNo = (gv.voucher.word || '记') + '-' + gv.voucher.no;
      renderAssets(); syncAll();
      showToast('已清理并生成凭证 ' + gvNo + '：' + cf.name + '（卡片已归入「显示已清理资产」，点「取消清理」可撤销）');
    } else if (e.target.classList.contains('link-unclean')) {
      // 取消清理 = 撤销整个处置动作：若该卡片已生成清理凭证，会连同凭证一起删除（账务回退）。
      // 这是会动账的操作，故先在弹窗里说清"要删哪张凭证"再执行（凭证为软删，可在回收站还原）。
      var unId = e.target.getAttribute('data-unclean');
      var unFa = S.state.fixedAssets.filter(function (x) { return x.id === unId; })[0];
      if (unFa && unFa.cleanVoucher) {
        if (!(await H.confirmAsync('确认取消「' + unFa.name + '」的清理？\n\n' +
          '将同时删除清理凭证 ' + unFa.cleanVoucher + '（账务一并回退）。', { title: '取消清理' }))) return;
      }
      var r = S.cancelCleanFixedAsset(unId);
      if (!r.ok) return showToast(r.msg, 'error');
      renderAssets(); syncAll();
      showToast(r.removedVoucher ? ('已取消清理，清理凭证 ' + r.removedVoucher + ' 已删除') : '已取消清理');
    }
  });
  // （行内「复制」功能已于 2026-09-18 移除：固定资产业务中逐张复制卡片意义不大，
  //   且行内操作越少越不易误点。新增卡片请用顶部「新增」。）
  // 固定资产表单的 7 个科目选择：统一用唯一科目选择组件 bindSubjectPicker（输入框+联想）。
  // 每个下拉带各自的前缀过滤（如固定资产只列 16 开头）。首次绑定一次（dataset 守卫），
  // 之后 _openAssetModal 只回填 value，避免每次打开重复挂监听。
  var _acctCombos = {
    aFaAcct: /^16/, aAccDeprAcct: /^1602/, aDeprFeeAcct: /^5[0-9]/, aCleanAcct: /^1606/,
    aPurchaseAcct: /^1[0-9]/, aImpairAcct: /^1[0-9]/
  };
  function _bindAcctCombos() {
    Object.keys(_acctCombos).forEach(function (id) {
      var inp = $(id); if (!inp || inp.dataset.comboBound) return;
      inp.dataset.comboBound = '1';
      bindSubjectPicker(inp, {
        filter: function (s) { return _acctCombos[id].test(s.code); },
        onPick: function (code) { inp.value = code; } // 选中即写回（与旧 SubjectCombo 行为一致）
      });
    });
  }
  // fa 对象字段名（faAcctId/accDeprAcct/...）与 input id（aFaAcct/...）不同，需显式映射
  var _acctFieldMap = {
    aFaAcct: 'faAcctId', aAccDeprAcct: 'accDeprAcct', aDeprFeeAcct: 'deprFeeAcct',
    aCleanAcct: 'cleanAcct', aPurchaseAcct: 'purchaseAcct', aImpairAcct: 'impairAcct'
  };
  function _setAcctCombos(fa) {
    Object.keys(_acctFieldMap).forEach(function (id) {
      var inp = $(id); if (inp) inp.value = (fa && fa[_acctFieldMap[id]]) || '';
    });
  }
  var _editingDeprMonth = '';   // 编辑卡片时卡片自带的锚点月（有则优先于推导）
  // 推导锚点月 =「开始使用月 + 已折旧期间」，与 _accumDeprAt 里外部导入卡的口径一致
  function _anchorMonth() {
    var acq = $('aAcq') ? $('aAcq').value : '';
    var ym = acq ? String(acq).slice(0, 7) : '';
    if (!/^\d{4}-\d{2}$/.test(ym)) return '';
    return _addMonths(ym, U.num($('aPeriodUsed').value));
  }
  /* 辅助提示：把字段的隐含口径直接写出来。这几个字段原先没有任何说明 ——
   * 而「期初累计折旧」恰恰最需要说明：它必须是【锚点月末】的余额，时点填错就会与总账差整期折旧
   * （卡片显示累计 vs 总账 1602，差额正好是一期月折旧额）。 */
  function _updateHints() {
    var o = U.num($('aOriginal').value), sr = U.num($('aSalvageRate').value), m = U.num($('aLife').value);
    var hS = $('aSalvageHint');
    // 【单位域】输入框是「元」（回填走 U.yuan），残值 = 原值 × 残值率% 也是「元」，
    // 必须先换算成内部定点整数再交给 money()（它期望 1 元 = 10000）。
    // ⚠ 原先直接 money(o * sr / 100)：元值往往正好是整数 → 不触发 money() 的非整数告警，
    //   于是「预计残值 250.00」静默显示成「0.03」（差 10000 倍）。见 tools/verify_page_domain.js 的 E。
    if (hS) hS.textContent = o > 0 ? ('预计残值 ' + money(U.amt(o * sr / 100))) : '';
    var hA = $('aAccumHint');
    if (hA) {
      var anchor = _editingDeprMonth || _anchorMonth();
      hA.textContent = anchor ? ('截至 ' + anchor + ' 月末' + (_editingDeprMonth ? '（最近计提月）' : '')) : '';
    }
    var hM = $('aMonthDeprHint');
    if (hM) hM.textContent = (o > 0 && m > 0) ? '按原值、残值率、期数算出' : '';
  }
  // 月折旧额联动：录入原值/残值率/期数后自动计算（form_perDepreciation）
  function _calcMonthDepr() {
    var o = U.num($('aOriginal').value), r = U.num($('aSalvageRate').value), m = U.num($('aLife').value);
    if (!o || !m) { $('aMonthDepr').value = ''; _updateHints(); return; }
    /* 与计提**同一实现**（store.assetMonthlyDepr：定点域、四舍五入到分）。
       原式 `(o*(1-r/100)/m).toFixed(2)` 是元域浮点：在 x.xx5 边界（如 1.005）toFixed 会向下
       舍成 1.00，而实提是 1.01 —— 预览比实际少 1 分。这里先换定点域算、再换回元显示。
       残值口径与保存时一致（_collectAsset：原值 × 残值率%）。 */
    var md = S.assetMonthlyDepr({
      original: U.amt(o), salvage: U.amt(o * r / 100),
      life: m / 12, periodUsed: 0
    });
    $('aMonthDepr').value = U.yuanFmt(md);   // 单点：定点 → 元（2 位、不带千分位，见 store.yuanFmt）
    _updateHints();
  }
  // 填充「使用部门」下拉（每次打开重填，保证表单内「＋部门」新增后立即可选）。部门存**名称**
  // （与卡片 fa.dept 同口径），故 option 的 value 就是名称；新增时只列启用部门，编辑时补回该卡片
  // 当前部门（含已停用），卡片部门不在档案里的兜底也列出来，否则一保存就被清空。
  function _fillDeptOptions(ad, fa) {
    if (!ad) return;
    ad.innerHTML = '<option value="">请选择</option>';
    var hasCurDept = false;
    S.depts().forEach(function (d) {
      if (d.enabled === false && !(fa && fa.dept === d.name)) return;
      if (fa && fa.dept === d.name) hasCurDept = true;
      var o = document.createElement('option');
      o.value = d.name; o.textContent = d.name + (d.enabled === false ? '（停用）' : '');
      ad.appendChild(o);
    });
    if (fa && fa.dept && !hasCurDept) {
      var oc = document.createElement('option'); oc.value = fa.dept; oc.textContent = fa.dept; ad.appendChild(oc);
    }
  }
  function _openAssetModal(id) {
    // 科目选择统一为联想输入（bindSubjectPicker 组件，带前缀过滤）
    _bindAcctCombos();
    var fa = id ? S.state.fixedAssets.filter(function (x) { return x.id === id; })[0] : null;
    // 填充部门下拉（每次重填，保证「表单内新增部门」后立即可选）。
    _fillDeptOptions($('aDept'), fa);
    $('aCode').value = fa ? (fa.code || '') : '';
    $('aName').value = fa ? (fa.name || '') : '';
    _setAcctCombos(fa); // 回填 7 个科目（input 的 .value）
    $('aDept').value = fa ? (fa.dept || '') : '';
    $('aAcq').value = fa ? (fa.acqDate || '') : '';
    $('aOriginal').value = fa ? U.yuan(fa.original) : '';        // 回填「元」输入框：store 内部为定点整数，须换回元
    $('aMethod').value = fa ? (fa.method || '平均年限法') : '平均年限法';
    $('aSalvageRate').value = fa ? fa.salvageRate : '';
    /* 存储为年、表单显示月。取整再显示：导入把月期数年化成 4 位（14 期 → 1.1667 年），
       直接 ×12 会显示 14.0004，与「期数是整数月」的事实不符（store 侧也按整数月计算）。 */
    $('aLife').value = fa ? Math.round(fa.life * 12) : 60;
    $('aPeriodUsed').value = fa ? (fa.periodUsed || 0) : 0;
    $('aAccumDeprBegin').value = fa ? U.yuan(num(fa.accumDeprBegin)) : 0;   // 元域输入框
    // 已提过折旧 → 禁用身份 + 折旧 + 会计科目字段（改了会破坏折旧轨迹）
    // 新增时 / 未提过时 → 全部可改
    var hasDepr = fa && (num(fa.periodUsed) > 0 || num(fa.accumDeprBegin) > 0 || fa.deprMonth);
    /* 「本年已折旧」展示口径（2026-12-21）：已计提卡片按锚点滚算现算值（与折旧报表同源），
     * 避免卡片存值过期（实测绅蓝 18 张、添钰 10 张缺 2026-01~07）误导；只改展示不回写账套。
     * 该字段对已计提卡片已锁定且保存时不提交（见 _collectAsset）；未计提卡片仍显示可编辑的存值。 */
    $('aYearDepr').value = fa
      ? U.yuan(hasDepr ? _yearDeprAt(fa, _deprAnchorMonth(fa), S.assetMonthlyDepr(fa)) : num(fa.yearDepr))
      : 0;
    $('aQty').value = fa ? (fa.qty || 1) : 1;
    $('aSpec').value = fa ? (fa.spec || '') : '';
    $('aLocation').value = fa ? (fa.location || '') : '';
    $('aUser').value = fa ? (fa.user || '') : '';
    $('aImpairment').value = fa ? U.yuan(num(fa.impairment)) : 0;           // 元域输入框
    $('aMemo').value = fa ? (fa.memo || '') : '';
    // 「状态」「清理期间」已不在表单里：新增一律「正常」，转清理走卡片行的
    // 「清理」动作（会同时生成凭证）；编辑时 _collectAsset 也不再采集这两个字段，
    // 所以卡片上的原值不会被覆盖。
    // 新增时「资产清理科目」默认带出 1606（固定资产清理），省一次手选。
    if (!fa) {
      var cl = $('aCleanAcct');
      if (cl && !cl.value) {
        var cs = (S.state.subjects || []).filter(function (x) { return String(x.code) === '1606'; })[0];
        if (cs) cl.value = String(cs.code);
      }
    }
    // 编辑已计提过的卡片：锚点用卡片自带 deprMonth（最近计提月），优先于"购置月+已折旧期间"推导
    _editingDeprMonth = (fa && fa.deprMonth) ? String(fa.deprMonth) : '';
    _calcMonthDepr();   // 内部连带刷新辅助提示
    // 【2026-12-21 轻量编辑】已计提卡片只开放资料字段：使用部门、数量、规格型号、存放地点、使用人、备注。
    // 数量不参与折旧/凭证计算，原先误锁，现解锁；清理/购入/减值科目会影响未来凭证，现一并锁定。
    var lockedIds = ['aCode', 'aName', 'aFaAcct', 'aAccDeprAcct', 'aDeprFeeAcct',
      'aAcq', 'aOriginal', 'aMethod', 'aSalvageRate', 'aLife', 'aPeriodUsed',
      'aAccumDeprBegin', 'aYearDepr', 'aImpairment',
      'aCleanAcct', 'aPurchaseAcct', 'aImpairAcct'];
    var futureVoucherIds = { aCleanAcct: 1, aPurchaseAcct: 1, aImpairAcct: 1 };
    lockedIds.forEach(function (eid) {
      var el = $(eid); if (!el) return;
      el.disabled = !!hasDepr;
      if (hasDepr) {
        el.title = futureVoucherIds[eid]
          ? '已计提折旧的卡片，此科目不可直接修改；如需更正请走凭证/清理流程'
          : '已计提折旧的卡片，此字段不可修改（如需修改请先反结账，再到「计提折旧」重新计提该期间）';
      } else el.removeAttribute('title');
    });
    var editHint = $('assetEditHint');
    if (editHint) {
      editHint.textContent = hasDepr
        ? '已计提折旧的卡片仅可修改资料信息；修改不会影响已生成凭证、总账余额和折旧金额。'
        : '未计提折旧的卡片可修改全部字段；开始计提后，账务与折旧字段将锁定。';
    }
    $('assetModal').setAttribute('data-asset-id', id || '');
    // 「删除」仅编辑「正常」卡片可见：新增卡片无物可删；已清理的卡不显示——
    // 它本就该走行内「取消清理」恢复到正常状态，而非删；且即使显示，底层守卫也会拦并提示
    // 「改用清理」，对一张已经清理的卡反而造成困惑。守卫逻辑仍保留作为最后兜底。
    $('btnDeleteAsset').style.display = (fa && fa.status !== '清理') ? '' : 'none';
    openModal('assetModal');   // 走统一入口：初始聚焦 + 关闭时焦点还原
  }
  /* 资产编码自动生成（2026-10-27）：表单不再要求手填。
     只在**既有 KH 系列**里取最大号 +1（KH0001…），与金蝶导入的原编码（0001 / 0019 等纯数字）
     完全隔开、互不干扰；导入的卡保留自己的编码，对源脚本仍按编码配对。
     编码不能整块删除：导入去重（同一张卡重复导入会变两张）与对源校验都靠它。 */
  function _nextAssetCode() {
    var max = 0;
    (S.state.fixedAssets || []).forEach(function (x) {
      var m = /^KH(\d+)$/.exec(String(x.code == null ? '' : x.code).trim());
      if (m) { var n = parseInt(m[1], 10); if (n > max) max = n; }
    });
    var s = String(max + 1);
    while (s.length < 4) s = '0' + s;
    return 'KH' + s;
  }
  // 收集表单为卡片对象
  function _collectAsset() {
    var out = {
      code: String($('aCode').value || '').trim(), name: $('aName').value, faAcctId: $('aFaAcct').value, dept: $('aDept').value,
      acqDate: $('aAcq').value, original: U.num($('aOriginal').value), accDeprAcct: $('aAccDeprAcct').value,
      method: $('aMethod').value, deprFeeAcct: $('aDeprFeeAcct').value, cleanAcct: $('aCleanAcct').value,
      purchaseAcct: $('aPurchaseAcct').value, impairAcct: $('aImpairAcct').value, salvageRate: $('aSalvageRate').value,
      life: U.num($('aLife').value) / 12, periodUsed: U.num($('aPeriodUsed').value),
      accumDeprBegin: U.num($('aAccumDeprBegin').value),
      qty: U.num($('aQty').value), spec: $('aSpec').value,
      location: $('aLocation').value, user: $('aUser').value,
      impairment: U.num($('aImpairment').value), memo: $('aMemo').value,
      // 刻意不采集 status / cleanPeriod：表单已移除这两个字段。
      // 编辑时不覆盖卡片原值；新增时由 addFixedAsset 补默认（'正常' / ''）。
      salvage: U.num($('aOriginal').value) * U.num($('aSalvageRate').value) / 100
    };
    // 已计提卡片的「本年已折旧」是展示现算值且输入框锁定：不提交该字段，保存时保留账套存值
    if (!$('aYearDepr').disabled) out.yearDepr = U.num($('aYearDepr').value);
    // 已计提卡片的原值/残值率锁定：残值沿用卡片存值，不按「原值×残值率」重算
    // （金蝶源数据残值按分取整，重算会带出 4 位小数，实测绅蓝 0013/0016 差 0.0015/0.002 元）
    if ($('aOriginal').disabled) delete out.salvage;
    return out;
  }
  $('btnCloseAsset').addEventListener('click', function () { closeModal('assetModal'); });
  // 行内删除入口收敛到此处：编辑卡片时若发现录错、该删，直接在编辑弹窗删（对齐「删除=纠错」语义）。
  // 守卫在 store.removeFixedAsset：有折旧/清理记录的卡会拒删并提示改用「清理」，无需前端再判。
  $('btnDeleteAsset').addEventListener('click', async function () {
    var id = $('assetModal').getAttribute('data-asset-id');
    if (!id) return;
    if (!(await H.confirmAsync('确认删除该资产卡片？删除后不可恢复。\n\n注意：已有折旧或清理记录的卡片不会被删除，请改用「清理」。', { title: '删除卡片' }))) return;
    var r = S.removeFixedAsset(id);
    if (!r.ok) return showToast(r.msg || '删除失败', 'error');
    closeModal('assetModal');
    renderAssets(); syncAll();
    showToast('已删除资产卡片', 'success');
  });
  // × 走全局 data-modal-close 委托，不再单独绑
  $('btnCloseAssetHistory2').addEventListener('click', function () { closeModal('assetHistoryModal'); });
  // aAcq / aPeriodUsed 也挂上：这两个字段决定锚点月，变动时需即时刷新期初累计折旧的时点提示
  ['aOriginal', 'aSalvageRate', 'aLife', 'aAcq', 'aPeriodUsed'].forEach(function (id) {
    var el = $(id); if (el) el.addEventListener('input', _calcMonthDepr);
  });
  function _saveAsset() {
    // 取值校验必须用**原始字符串**，不能校验 _collectAsset 的产物：那里已用 U.num() 转成数字，
    // 空输入一律变成 0，于是 `=== ''` / `=== undefined` 永远为假 —— 原先三项"必填"因此形同虚设，
    // 「期初累计折旧」留空会被静默按 0 保存（对已提过折旧的老资产等于把累计清零）。
    var rawRate = $('aSalvageRate').value, rawLife = $('aLife').value;
    var rawPeriod = $('aPeriodUsed').value, rawBegin = $('aAccumDeprBegin').value;
    var fa = _collectAsset();
    // 编码留空 → 自动生成；手填的、以及导入卡片带来的金蝶编码都原样保留
    if (!fa.code) fa.code = _nextAssetCode();
    // 必填校验
    if (!fa.name) return showToast('请填写资产名称', 'error');
    if (!fa.faAcctId) return showToast('请选择固定资产科目', 'error');
    if (!fa.dept) return showToast('请选择使用部门', 'error');
    if (!fa.acqDate) return showToast('请选择开始使用日期', 'error');
    if (!fa.original) return showToast('请填写原值', 'error');
    if (!fa.accDeprAcct) return showToast('请选择累计折旧科目', 'error');
    if (!fa.method) return showToast('请选择折旧方法', 'error');
    if (!fa.deprFeeAcct) return showToast('请选择折旧费用科目', 'error');
    // 【2026-12-21 轻量编辑】已计提卡片上这两个科目会被锁定；历史账套里可能为空，
    // 此时跳过必填，避免财务只改资料字段却被拦住。新增/未计提卡片仍按原规则强制填写。
    if (!$('aCleanAcct').disabled && !fa.cleanAcct) return showToast('请选择资产清理科目', 'error');
    if (!$('aPurchaseAcct').disabled && !fa.purchaseAcct) return showToast('请选择资产购入对方科目', 'error');
    if (rawRate === '') return showToast('请填写残值率%', 'error');
    if (rawLife === '' || U.num(rawLife) <= 0) return showToast('请填写预计使用期数(月)', 'error');
    if (rawPeriod === '' || U.num(rawPeriod) < 0) return showToast('已折旧期间不能为空或负数', 'error');
    if (rawBegin === '' || U.num(rawBegin) < 0) return showToast('期初累计折旧不能为空或负数', 'error');
    // 范围校验（原先完全没有）：超限会写出"锚点落在未来 / 期数倒挂"的卡片，滚算结果不可用
    if (U.num(rawPeriod) > U.num(rawLife)) {
      return showToast('已折旧期间（' + U.num(rawPeriod) + '）不能大于预计使用期数（' + U.num(rawLife) + '）', 'error');
    }
    if (U.num(rawRate) < 0 || U.num(rawRate) > 100) return showToast('残值率应在 0 ~ 100 之间', 'error');
    if (fa.original < 0) return showToast('原值不能为负数', 'error');
    // 编码查重：同编码两张卡会让筛选、折旧汇总出现重复项（addFixedAsset 自身不做唯一性检查）
    var editId = $('assetModal').getAttribute('data-asset-id');
    var dup = S.state.fixedAssets.filter(function (x) {
      return String(x.code) === String(fa.code) && x.id !== editId;
    })[0];
    if (dup) return showToast('资产编码「' + fa.code + '」已被「' + (dup.name || '') + '」占用', 'error');
    if (editId) { S.updateFixedAsset(editId, fa); showToast('卡片已更新'); }
    else { S.addFixedAsset(fa); showToast('卡片已保存'); }
    /* 卡片清单按期间过滤购置日期后，新卡若开始使用日期晚于当前期间会立刻"看不见" ——
     * 容易被当成没保存成功，故合并成一条提示告知去向（比自动切换期间更简单，也不夺静态决策权）。 */
    var acqM = String(fa.acqDate || '').slice(0, 7);
    var curPeriod = _assetPeriod();
    if (acqM && acqM > curPeriod) {
      showToast('卡片已' + (editId ? '更新' : '保存') + '；其开始使用日期为 ' + acqM +
        '，在当前期间（' + curPeriod + '）的清单中不显示 —— 请切换到 ' + acqM + ' 或之后查看');
    }
    closeModal('assetModal');
    renderAssets(); syncAll();
  }
  $('btnSaveAsset').addEventListener('click', _saveAsset);

  function refreshDas() {
    // 默认期间由 index.html 的 data-default 声明，periodRangeValue 单点兜底并同步触发器文本
    var month = periodRangeValue('dasPeriod');
    renderDas(month);
    // 汇总表 8 列（1 分组列 + 7 金额列），表名行的 colspan 必须跟着改，否则表头跨列错位。
    if (globalThis.setRptHead) globalThis.setRptHead('dasTitleRow', '折旧汇总表', 8, month);
  }
  function dasMonth() { var e = $('dasPeriodEnd'); return e ? e.value : currentPeriod(); }
  // 期间起始月：期初累计折旧按「起始月之前一月末」滚算（见 _accumDeprAt），取不到就退化为结束月
  function dasStartMonth() { var e = $('dasPeriodStart'); return (e && e.value) ? e.value : dasMonth(); }
  // 期间变更由期间控件的 data-on-change 直接回调（组件不再派发 change 事件），此处无需再绑监听。
  // btnDasPrint 已加 data-print，由全局委托统一走 tyPrint()。
  $('btnDasExport').addEventListener('click', function () {
    var month = dasMonth();
    var groups = _deprGroups(month, $('dasShowCleaned').checked, dasStartMonth());
    if (!groups.length) return showToast('当前期间无可导出数据', 'error');
    var headers = ['部门'].concat(DEPR_AMT_COLS.map(function (c) { return c.h; }));
    var data = groups.map(function (g) {
      return [g.key].concat(DEPR_AMT_COLS.map(function (c) { return U.yuanFmt(deprSum(g.rows, c.k)); }));
    });
    __safeExportExcel(TyIo.buildSheetWorkbook({ sheet: '折旧汇总表', rows: [headers].concat(data) }), '折旧汇总表_' + month);
  });
  function _assetDeprRows(month, opts) {
    opts = opts || {};
    var y = month ? month.slice(0, 4) : currentPeriod().slice(0, 4);
    // 期初列 = 期间「起始月之前一个月末」的余额（期末 = 期初 + 期间内各月折旧）
    var prevOfStart = _addMonths(opts.startMonth || month, -1);
    var rows = S.state.fixedAssets.filter(function (fa) {
      if (!opts.showCleaned && fa.status === '清理') return false;
      /* 期间早于购置月 → 该资产尚未入账，本表不应出现（2026-09-18 补）。
       * 选前几个期间时看不到后期才购置的资产。
       * 实测（添钰来客）：「010 沙发折叠床」购置月 2026-06，但本表此前只过滤了「清理」状态，
       * 于是选 2026-03 时它照样占一行 —— 更糟的是它的原值、期末净值都被计入合计，
       * 使「原值」合计虚增 3,550.00（恰为该卡原值），与总账 1601 期末余额对不上。
       * 注意判据是 acqMonth > month 才排除：当月购置的卡**仍要显示**（资产已入账，
       * 只是按「次月起提」本月折旧为 0），不能连带排除掉。 */
      var acqM = fa.acqDate ? String(fa.acqDate).slice(0, 7) : '';
      if (acqM && acqM > month) return false;
      return true;
    }).map(function (fa) {
      var md = S.assetMonthlyDepr(fa);
      // 期初/期末累计折旧都按锚点月末滚算（唯一实现 _accumDeprAt），不再读卡片存值
      var accumBegin = _accumDeprAt(fa, prevOfStart, md);
      var accumEnd = _accumDeprAt(fa, month, md);
      /* 期间折旧 = 累计的滚增，**不**用 assetMonthlyDepr 直接求和（2026-09-18 修正）。
       * 原实现：yearDepr = md × 月份数；monthDepr 也在调用方按 md 求和 —— 都没有考虑
       * 「购置晚于本月 / 已提满 / 本月已计提 / 次月起提」这些情形，与计提凭证口径分叉。
       * 实测（添钰来客 2026-03~06）：报表本月折旧 10,866.63，而凭证与总账都是 10,810.42，
       * 差 56.21 恰是一张「购置晚于本月」的卡（010 沙发折叠床）；本年折旧额同理差 281.07。
       * 改用滚增后与总账 1602 只差逐张舍入的 0.01~0.03，彻底同源。
       * 注意不要改用 assetDeprDue()：它含 "deprMonth === month → 0" 的**计提幂等保护**，
       * 对已计提的历史期间会算出 0，而凭证里是有金额的。报表要的是账面滚增。 */
      var monthDepr = Math.max(0, accumEnd - accumBegin);
      var yearDepr = Math.max(0, accumEnd - _accumDeprAt(fa, _addMonths(y + '-01', -1), md));   // 年初前一个月末至今
      var netEnd = Math.max(0, num(fa.original) - accumEnd - num(fa.impairment));
      return {
        fa: fa,
        monthDepr: monthDepr,
        yearDepr: yearDepr,
        accumBegin: accumBegin,
        accumEnd: accumEnd,
        netEnd: netEnd,
        orig: num(fa.original),
        impair: num(fa.impairment),
        dept: fa.dept || '', code: fa.code || '', name: fa.name || ''
      };
    });
    return rows;
  }
  /* ---------- 折旧两表的共用列定义与聚合（汇总表 / 明细表 / 两处导出都从这里取） ----------
   * 汇总表一行一个类别/部门、只出合计；明细表逐资产、组末小计，二者分工清晰。
   * 两表共用同一组金额列，避免列顺序或口径在两处各写一遍后漂移。 */
  var DEPR_AMT_COLS = [
    { h: '原值', k: 'orig' },
    { h: '期初累计折旧', k: 'ab' },
    { h: '本月折旧', k: 'md' },
    { h: '本年折旧额', k: 'yd' },
    { h: '期末累计折旧', k: 'ae' },
    { h: '期末减值准备', k: 'im' },
    { h: '期末净值', k: 'ne' }
  ];
  // 列键 → _assetDeprRows 返回对象上的真实字段名（唯一映射点）。
  // 注意字段名不同名：ab→accumBegin、md→monthDepr、ae→accumEnd、im→impair、ne→netEnd。
  var DEPR_FIELD = { orig: 'orig', ab: 'accumBegin', md: 'monthDepr', yd: 'yearDepr', ae: 'accumEnd', im: 'impair', ne: 'netEnd' };
  function deprVal(row, key) { return num(row[DEPR_FIELD[key]]); }
  function deprSum(rows, key) {
    return rows.reduce(function (s, r) { return s + deprVal(r, key); }, 0);
  }
  // 按部门分组并保持插入顺序 → [{ key, rows }]。
  // 2026-10-27：类别不再参与报表分组（档案下线后类别已是卡片遗留字段，仅保留数据不再展示）。
  // 原先这里有个「是否按部门」的开关参数，但三处调用**全部传 false**，等于「按部门」是死路径；现固定为按部门。
  function _deprGroups(month, showCleaned, startMonth) {
    var groups = {}, order = [];
    _assetDeprRows(month, { showCleaned: showCleaned, startMonth: startMonth }).forEach(function (r) {
      var k = r.dept || '未指定部门';
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(r);
    });
    return order.map(function (k) { return { key: k, rows: groups[k] }; });
  }
  function renderDas(month) {
    var showCleaned = $('dasShowCleaned').checked;
    if ($('dasMonthTh')) $('dasMonthTh').textContent = (month || currentPeriod()) + '折旧';
    var groups = _deprGroups(month, showCleaned, dasStartMonth());
    var tb = $('dasBody'); tb.innerHTML = '';
    var all = [];
    groups.forEach(function (g) {
      var tr = document.createElement('tr');
      tr.innerHTML = html`<td>${g.key}</td>${DEPR_AMT_COLS.map(function (c) {
        return html`<td class="ta-r mono">${money(deprSum(g.rows, c.k))}</td>`;
      })}`;
      tb.appendChild(tr);
      all = all.concat(g.rows);
    });
    var foot = $('dasFoot'); foot.innerHTML = '';
    var trf = document.createElement('tr');
    trf.innerHTML = html`<td>合计</td>${DEPR_AMT_COLS.map(function (c) {
      return html`<td class="ta-r mono">${money(deprSum(all, c.k))}</td>`;
    })}`;
    foot.appendChild(trf);
  }
  function refreshDad() {
    // 默认期间由 index.html 的 data-default 声明，periodRangeValue 单点兜底并同步触发器文本
    var month = periodRangeValue('dadPeriod');
    renderDad(month);
    if (globalThis.setRptHead) globalThis.setRptHead('dadTitleRow', '折旧明细表', 10, month);
  }
  function dadMonth() { var e = $('dadPeriodEnd'); return e ? e.value : currentPeriod(); }
  function dadStartMonth() { var e = $('dadPeriodStart'); return (e && e.value) ? e.value : dadMonth(); }
  // 期间变更由期间控件的 data-on-change 直接回调（组件不再派发 change 事件），此处无需再绑监听。
  // btnDadPrint 已加 data-print，由全局委托统一走 tyPrint()。
  $('btnDadExport').addEventListener('click', function () {
    var month = dadMonth();
    var rows = _assetDeprRows(month, { showCleaned: $('dadShowCleaned').checked, startMonth: dadStartMonth() });
    if (!rows.length) return showToast('当前期间无可导出数据', 'error');
    var headers = ['部门', '编码', '名称'].concat(DEPR_AMT_COLS.map(function (c) { return c.h; }));
    var data = rows.map(function (r) {
      return [r.dept, r.code, r.name].concat(DEPR_AMT_COLS.map(function (c) { return U.yuanFmt(deprVal(r, c.k)); }));
    });
    __safeExportExcel(TyIo.buildSheetWorkbook({ sheet: '折旧明细表', rows: [headers].concat(data) }), '折旧明细表_' + month);
  });
  function renderDad(month) {
    var showCleaned = $('dadShowCleaned').checked;
    if ($('dadMonthTh')) $('dadMonthTh').textContent = (month || currentPeriod()) + '折旧';
    // 明细表口径：按部门分组 → 组内逐资产明细行 + 组末「小计」→ 表末「合计」。
    // 与「折旧汇总表」的分工由此确立：汇总表一行一部门、只出合计，明细表到每一张资产卡片。
    var groups = _deprGroups(month, showCleaned, dadStartMonth());
    var tb = $('dadBody'); tb.innerHTML = '';
    var all = [];
    groups.forEach(function (g) {
      g.rows.forEach(function (r) {
        var tr = document.createElement('tr');
        // 逐资产明细行：3 个文本列（部门/编码/名称）+ 共用金额列。
        // （文本列一律走 html`` 转义：资产名称/部门里出现 < & " 会破坏单元格结构）
        tr.innerHTML = html`<td>${r.dept}</td><td class="mono">${r.code}</td><td>${r.name}</td>${DEPR_AMT_COLS.map(function (c) {
          return html`<td class="ta-r mono">${money(deprVal(r, c.k))}</td>`;
        })}`;
        tb.appendChild(tr);
      });
      all = all.concat(g.rows);
      // 组末小计。金额一律走 deprSum(g.rows, k)：原实现用 Object.keys(tot) 直接取 r[key]，
      // 而 r 上的字段名是 monthDepr/accumBegin/accumEnd/impair/netEnd，
      // 7 个键里 6 个取不到值（0 + undefined = NaN），合计行只有「原值」列是对的。
      var lab = document.createElement('tr');
      lab.className = 'subtotal-row';
      lab.innerHTML = html`<td></td><td></td><td>${g.key} 小计</td>${DEPR_AMT_COLS.map(function (c) {
        return html`<td class="ta-r mono">${money(deprSum(g.rows, c.k))}</td>`;
      })}`;
      tb.appendChild(lab);
    });
    var foot = $('dadFoot'); foot.innerHTML = '';
    var trf = document.createElement('tr');
    trf.innerHTML = html`<td colspan="3">合计</td>${DEPR_AMT_COLS.map(function (c) {
      return html`<td class="ta-r mono">${money(deprSum(all, c.k))}</td>`;
    })}`;
    foot.appendChild(trf);
  }

  /* ---------- 资产类别：整个维度已于 2026-10-27 从固定资产页面移除 ----------
     曾经存在：类别档案 assetCats（编码/名称/折旧方法/年限/残值率/科目）+ 维护弹窗 + 左树类别筛选
     + 卡片「类别」字段 + 折旧报表按类别分组。删除依据（均为代码事实）：
       ① 档案里除 code/name/enabled 外的字段**从未被任何逻辑读取** —— 卡片折旧参数一律取自
          fa.life / fa.salvageRate / fa.method，选类别也不会带出年限或科目；
       ② 金蝶导出的「固定资产类别」列给的是**名称**，为把它转成编码而生的 normalizeAssetCategory
          反而制造了"名称写进编码槽"的一连串事故（按类别筛不到、编辑后类别被清空）；
       ③ 两本真实账套 29 张卡片里 25 张挤在同一个类别（器具、工具、家具），分组几乎无信息量；
          改用**部门**分组后口径更贴近酒店实务，而部门字段 29/29 齐全。
     现在的模型：卡片表单与列表都没有类别；折旧汇总表/明细表按**部门**分组；
     数据里的 fa.category 与 assetCats 档案都**保留不读不写不删** —— 前者是老账套历史数据，
     后者是旧版本回退时类别归一的依据（升降级可逆）。 */

  /* 折旧生成状态提示：合并自原独立「折旧凭证」页的顶部提示。
   * 只保留核心价值 —— 提前告知用户本期是否已计提折旧，避免重复点击。
   * 其余功能（表格、导出、批量删卡片、参数设置）全部并入卡片页或删除。
   * 参数设置面板为死功能（store.depreciateMonth 不读 S.state.deprVchSetting），直接移除。 */
  function _deprVchOf(month) {
    if (!S.periodVouchersOfKind) return [];
    return S.periodVouchersOfKind(month, S.VOUCHER_KINDS.DEPR);
  }
  function updateAssetDeprTip() {
    var tip = $('assetDeprTip');
    if (!tip) return;
    var month = _assetPeriod();
    /* 【2026-12-21】期间切换时先提示顺序限制（跳月 / 回头重提旧月），避免用户点了按钮才发现被拒。 */
    var orderTip = typeof S.depreciationOrderGuard === 'function' ? S.depreciationOrderGuard(month) : null;
    if (orderTip && orderTip.ok === false) {
      tip.className = 'k-tip warn';
      tip.textContent = orderTip.msg;
      tip.hidden = false;
      return;
    }
    var dup = _deprVchOf(month);
    if (dup.length) {
      var nos = dup.map(function (v) { return (v.word || '记') + '-' + v.no; }).join('、');
      tip.className = 'k-tip warn';
      tip.textContent = month + ' 期已生成折旧凭证（' + nos + '），再点「计提折旧」会作废旧凭证并重新计提，不会重复入账。';
      tip.hidden = false;
    } else {
      // 未生成时也显示引导 —— 新用户可能不知道「计提折旧」按钮是生成折旧凭证的入口
      tip.className = 'k-tip info';
      tip.textContent = month + ' 期尚未计提折旧，点击上方「计提折旧」按钮可一次性生成本期折旧凭证。';
      tip.hidden = false;
    }
  }

  /* 全账套变动历史：遍历所有卡片的 fa.history，按时间倒序合并成一条时间线 */
  function showAllFaHistory() {
    var all = [];
    S.state.fixedAssets.forEach(function (fa) {
      (fa.history || []).forEach(function (h) {
        all.push({ fa: fa, h: h });
      });
    });
    // 按时间倒序（history.unshift 已经是倒序，但多张卡合并后要重新排）
    all.sort(function (a, b) { return (b.h.time || '').localeCompare(a.h.time || ''); });
    var body = $('assetHistoryBody');
    var title = $('assetHistoryTitle');
    if (!body) return;
    title.textContent = '全部固定资产变动记录（' + all.length + ' 条）';
    if (!all.length) {
      body.innerHTML = html`<div class="empty-hint">暂无变动记录<br><br>卡片的新增、编辑、清理操作都会自动记录在这里</div>`;
    } else {
      var labels = S._assetHistoryLabels();
      // 局部变量名不能用 html（会遮蔽标签模板），改叫 out 逐段累积
      var out = html``;
      all.forEach(function (entry) {
        var fa = entry.fa, h = entry.h;
        var keys = Object.keys(h.fields || {});
        var fieldsHtml = !keys.length
          ? html`<div class="history-detail">—</div>`
          : html`<table class="history-table">${keys.map(function (k) {
              var label = labels[k] || k;
              var val = h.fields[k];
              return Array.isArray(val)
                ? html`<tr><td class="h-label">${label}</td><td class="h-before">${val[0]}</td><td class="h-arrow">→</td><td class="h-after">${val[1]}</td></tr>`
                : html`<tr><td class="h-label">${label}</td><td colspan="3">${val}</td></tr>`;
            })}</table>`;
        out = html`${out}<div class="history-item"><div class="history-head"><span class="history-op">${h.op}</span><span class="history-fa">${fa.name || ''}</span>${fa.code ? html`<span class="history-code mono">${fa.code}</span>` : ''}<span class="history-time">${h.time}</span></div>${fieldsHtml}</div>`;
      });
      body.innerHTML = out;
    }
    openModal('assetHistoryModal');   // 走统一入口：初始聚焦 + 关闭时焦点还原
  }

  /* 资产卡片表单「使用部门」下拉的就地新增：录卡时若下拉没有想要的部门，直接点「＋部门」
     输入名称即可建（编码由 store.addDept 自动生成），并自动刷新下拉、选中新建项。
     部门是账套级单一事实源（S.depts()），此处建好的部门在设置页/工资/折旧汇总同步可见。
     这替代了原先「工具条部门按钮跳转到系统设置」的割裂体验。 */
  (function () {
    var add = $('btnAddDeptInForm');
    if (!add) return;
    add.addEventListener('click', async function () {
      var name = await H.promptAsync('部门名称：', '', { title: '新增部门' });
      if (!name || !name.trim()) return;
      var r = S.addDept({ name: name.trim() });   // code 留空 → store 自动按最大值+1 生成
      if (!r.ok) return showToast(r.msg, 'error');
      var ad = $('aDept');
      _fillDeptOptions(ad, null);   // 新增模式刷新（只列启用部门，新建部门自然在内）
      ad.value = name.trim();        // 自动选中刚建的部门
      showToast('已新增部门「' + name.trim() + '」并选中');
    });
  })();

export {
  refreshAssets, refreshDas, refreshDad
};

