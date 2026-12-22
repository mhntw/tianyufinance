/* 【两个刻意保留的架构选择 —— 曾评估过重构，结论是不做，勿轻改】
 *
 * 1) 本文件不拆分（2026-09-30 实测 5490 行；行数请以实测为准，勿沿用旧数字）。
 *    拆分收益有限：真正该拆的大函数（financialHealthCheck ~231 行、settleChecklist ~209 行）都是只读分析逻辑，
 *    拆出去也不改行为；而成本明确：要改 require 路径、处理循环依赖、确保所有引用方同步更新
 *    （tools/ 下 41 个脚本 require 本文件）。
 *    单文件反而有「全局可搜索、依赖一目了然」的实际好处。
 *    触发条件：超过 6000 行，或多模块同时修改本文件产生合并冲突时再考虑。
 *
 * 2) 跨文件通信用 globalThis.__xxx 而非事件总线（全项目约 167 处）。
 *    页面打开时挂载 globalThis.__renderXxx、离开时清除 —— 这本身已是隐式订阅。
 *    换成事件总线会引入「页面还没订阅就 emit」的静默丢事件问题，时序更难调试；
 *    而当前 `if (globalThis.__renderXxx) globalThis.__renderXxx()` 虽土，但检查即安全。
 */

/* 【金额精度约定 —— 已于 2026-09-30 落地为**定点整数**】
 *
 * 现状：金额以定点整数存储，单位 **×10000（万分之一元）**，与导入源精度对齐。
 *   换算只有单点：`amt()`（元→整数）/ `yuan()`（整数→元），比例只在 `AMT_SCALE` 定义一处
 *   （曾内联 10000 的页面/工具已全部收口，由 tools/check_single_source.js 的 inline-amt-scale 看着）。
 *   相等判断一律**整数直接比较**（`=== 0` / `!== 0` / `< 0` / `> 0`）—— 浮点时代的 `EPS = 0.005`
 *   已退场（见下方「EPS 退场」注释）。
 *
 * 本改造要消灭的、**实际发生过**的四类事故（都是改造前浮点世界的真实事件，不是理论担忧）：
 *   1. 正确性依赖纪律 —— 需每处都记得调 round2。曾漏掉一处（openingBalanceCheck），
 *      导致「差 0」因浮点残留被误判成不相等。
 *   2. EPS 容易被改错 —— 曾有人（及一份方案文档）认为 0.005 元 = 5 分，要改成 0.01，
 *      实际是把容差**放大**、放行真实的 1 分不平。需靠人理解「为什么是半分」的机制本身就是风险。
 *   3. **导入即丢精度** —— 导入源原始金额是 4 位定点，改造前只保留 2 位，0.0020 由我们自己舍掉。
 *   4. 多币种会放大误差 —— 外币 × 汇率 × 汇率的浮点累积。
 *
 * 落地形态：
 *   · **只有金额字段**是整数 —— 汇率/单价/数量保持浮点（导入源也是如此）
 *   · 除法场景（折旧摊销、汇率换算）用对称四舍五入 + 余数并入末项（见 assetMonthlyDepr）
 *   · 磁盘 v5（元浮点）→ v6（整数）一次性迁移，见 migrateAmountsToV6；
 *     **对外的写入 API 入参仍是「元」**（addVoucher/setOpening/updateFixedAsset/importExternalBook/restoreBookState）
 *   · 模板（vchTemplates/settleTemplates）**有意保持元**，套用时再经 amt() 换算
 *
 * 安全性由这些断言守着：verify_amount_shadow（新旧逐 0.0001 对照）、
 *   verify_invariants 的 I15（金额字段整数完整性）、check_single_source（口径单点化棘轮）。
 *
 * 导入源侧的事实依据由 tools/verify_vs_ais.js 的对源比对锁定（.ais 表结构只读；
 * 原 read_ais 脚本与金蝶转换脚本均已迁出本仓库，别再按旧注释找文件）。
 */

/* ============================================================
 * js/store.js — 数据层与计算引擎（全局单例 S）
 *
 * 业务模型：
 *   - 多账套：books/<id>.json 一店一套，账套间独立核算
 *   - 标准小企业会计准则(2013)科目表
 *   - 复式记账：凭证 -> 账簿 -> 报表 全部由凭证+期初余额动态生成
 *   - 支持：凭证、账簿、报表、固定资产、期末结账、设置（历史工资数据仅作兼容保留）
 *
 * 依赖：无。所有计算纯函数，挂在全局 S。
 * 持久化：磁盘为唯一真相源——persist() 经 Storage 引擎（Rust）写
 *         <应用数据目录>/添钰财务/books/<id>.json；localStorage 仅存当前账套指针。
 * ============================================================ */

/* ----------【功能索引】（按职责分组；**只列函数名，不写行号**）----------
 *
 * 【为什么不再写行号】原索引形如「addLog L3715」，但行号随每次编辑漂移 ——
 *   曾整体偏离 80~100 行，结果「按索引跳过去是别的东西」，比没有索引更坏。
 *   自 2026-09-20 起取消行号：请用编辑器的「转到符号」或全局搜索函数名定位
 *   （项目内所有函数名唯一），一次改完永远不会失效。
 *
 * 初始化 / 持久化
 *   init, persist, normalizeState, saveSettings
 *   _initStorageEngine, _migrateOldData, _loadCurrentBook
 *
 * 账套管理
 *   newBook, switchBook, removeBook, listBooks
 *   refreshBookIndex, isBookEnabled
 *
 * 科目表
 *   subjects, subject, subjectName, cashAccounts
 *   addSubject, updateSubject, subjectRole
 *   childCodesOf, rollCodes
 *
 * 期初余额
 *   opening, setOpening, openingBalanceCheck
 *   openingOf
 *
 * 凭证（增删改查 / 模板）
 *   addVoucher, updateVoucher, removeVoucher
 *   getVoucher, deletedVouchers, restoreVoucher
 *   nextVoucherNo, periodVouchers, ytdVouchers（vouchersBefore 已下线，走 _matBefore 矩阵）
 *   vchTemplates, saveVchTemplate, removeVchTemplate
 *
 * 账簿取数（核心：generalLedger 是所有报表的唯一底层）
 *   generalLedger                ← 总账缓存（_glCache memoization）
 *   trialBalance                 ← generalLedger 的别名（生产页面直接调 generalLedger；校验工具在用）
 *   subjectEndBalance            ← 某科目期末余额
 *   subjectPeriodAmount          ← 某科目本期发生额
 *   cashBalance                  ← 资金类科目取数（生产页面不直接调，校验工具 I12 在用）
 *   detailLedger                 ← 明细账（前端 Ledger.js 调）
 *
 * 利润表 / 损益类
 *   incomeStatement              ← 完整利润表行（含 reportRules 规则计算）
 *   profitStatement              ← 损益取数的唯一行计算实现（incomeStatement 反向委托它）
 *   plSummary                    ← 首页专用：revenue/cost/expense/netProfit + formula 明细
 *   unclosedProfit               ← 未结转的本期净利润（结账用）
 *
 * 资产负债表
 *   balanceSheet                 ← 完整资产负债表行
 *   yearStart                    ← 年初辅助函数
 *
 * 现金流量表
 *   cashFlow                     ← 完整现金流量表
 *   getSubjectCashFlowMap        ← 科目→现金流量项目映射
 *   suggestCashFlowMap           ← 自动建议映射
 *   ensureCashFlowFields         ← 老账套补 cashFlow 字段
 *
 * 期末结账
 *   closePeriod                  ← 执行结账（结转损益 + 记 closing 凭证）
 *   reopenPeriod                 ← 反结账
 *   settleChecklist              ← 结账前自检清单
 *   carryForwardProfit           ← 损益结转（收入/费用→本年利润）
 *   carryYearEnd                 ← 年末结转（本年利润→未分配利润）
 *   isPeriodClosed
 *
 * 固定资产
 *   addFixedAsset, updateFixedAsset, removeFixedAsset
 *   depreciateMonth, assetMonthlyDepr, genCleanVoucher
 *   资产类别 category（卡片自有字段，存**类别名称**；档案体系已下线，见 migrateAssetCategoryToName）
 *
 * 工资 / 薪酬（2026-10-27 模块整体下线）
 *   生成与管理方法已全部移除；state.payrolls / state.salaryVchTpls 两个字段保留不读不写
 *   （schema 白名单与 v5→v6 金额迁移仍需要它们），工资业务走普通凭证录入。
 *
 * 工具 / 自检 / 健康
 *   runSelfTest                  ← 期初/凭证/报表恒等式自检（首页横幅）
 *   financialHealthCheck         ← 深度健康体检
 *   backupNow                    ← 立即手动备份（Rust Storage）
 *   log 系统：addLog, getLogs
 *   setParam                     ← 全局参数写入（bookHideZero / thousand 等；getParam 已下线）
 *
 * 内部工具函数（IIFE 私有；对外经 global.util / __TY_EXPORT__.util 暴露，字段名即契约）
 *   日期/期间：pad2, fmtDate, fmtDateTime, monthOf, voucherMonth, voucherOrderCmp,
 *              lastDay, prevMonth, monthsBetween, addMonths, monthList, normMonth
 *   金额定点：num, round2, amt, yuan, money, yuanFmt, yuanSubFmt, AMT_SCALE, AMT_CENT
 *   判定/换算：totalPages, isChildCode, periodText, actualDirBalance
 *   ★ 受门禁锁定，改前先看卡口：totalPages（check_single_source.inline-total-pages）、
 *     round2（inline-round2）、periodText（check_period_contract.js 从源码抠出本函数单独
 *     eval，必须自包含、不调 pad2）；yuan/yuanFmt 的调用形态另由 inline-fixed2 /
 *     inline-amt-scale 约束页面侧。
 *   数据层辅助（历史索引误归入工具函数）：emptyState, detectStandardBySubjects,
 *     backfillIncomeRowIds —— 见各自定义处，非本区纯工具。
 * ======================================================================= */
(function (global) {
  'use strict';

  // 准则模板懒加载：node 测试环境直接 require store.js 时自动加载 standards.js
  // （浏览器由 index.html 在 store.js 之前加载 standards.js，require 未定义即跳过）
  if (!global.STANDARDS && typeof require === 'function') {
    try { require('./standards.js'); } catch (e) { /* 浏览器忽略 */ }
  }

  var SCHEMA_VERSION = 6; // v6：金额改为内部定点整数（0.0001 元，见 migrateAmountsToV6）；v5 及更早为「元」浮点

  /* ---------- 科目类别定义（默认 5 类） ---------- */
  // normal: 余额正常方向；side: 借/贷
  var ACCOUNT_CLASSES = {
    asset:     { name: '资产',   normal: 'dr', side: '借' },
    liability: { name: '负债',   normal: 'cr', side: '贷' },
    equity:    { name: '权益',   normal: 'cr', side: '贷' },
    revenue:   { name: '收入',   normal: 'cr', side: '贷' },
    expense:   { name: '费用',   normal: 'dr', side: '借' },
    cost:      { name: '成本',   normal: 'dr', side: '借' }
  };

  /* ============================================================
   * 备份策略（Tauri 桌面版）：
   *   主账本与自动备份均落真实文件（<应用数据目录>/添钰财务/books、/backups），
   *   由 Rust 端 Storage 引擎负责，无需浏览器 IndexedDB 兜底。
   * ============================================================ */

  /* ---------- 默认科目表（小企业准则 2013 模板） ----------
   * 以 js/standards.js 中 STANDARDS.small2013.subjects 为单一事实源；
   * 所有新建账套、导入账套统一对齐小企业准则。
   */
  var DEFAULT_SUBJECTS = (global.STANDARDS && global.STANDARDS.small2013 && global.STANDARDS.small2013.subjects) || [];

  // 结转损益专用：收入/费用 映射到 本年利润（本年利润科目，默认 3103）
  var PROFIT_CODE = '3103';

  /* ---------- 工具函数 ---------- */
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtDate(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function fmtDateTime(d) { return fmtDate(d) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function monthOf(dateStr) { return dateStr.slice(0, 7); } // YYYY-MM
  // 凭证归属期间（YYYY-MM）：优先用 date；账套缺失 date 时按 period 序号 + 启用月反推。
  // 兼容两种 period： 标准 1~12；6 位期间号 YYYYMM（如 202201 -> '2022-01'）。
  // 归期不再强依赖 date，无 date 的账套也能正确按月归集。
  function voucherMonth(v) {
    // 回退到原始逻辑：优先用 FDate（凭证日期）算期间。
    // 标准版账套绝大多数凭证 FDate=FPeriod（不跨期），此口径正确。
    // 跨期凭证（FDate 月份 ≠ FPeriod）暂由用户通过重新导入+GLSetup 正确识别启用期来避免。
    if (v.date) return monthOf(v.date);
    // 无 FDate 时，用 FPeriod 回退（新导入老数据可能没有 date）
    var p = parseInt(v.period, 10);
    if (!p) return '';
    if (p > 999) {
      var ym = String(p);
      return ym.slice(0, 4) + '-' + ym.slice(4, 6);
    }
    var gS = globalThis.S;
    var sm = (gS && gS.state && gS.state.company && gS.state.company.startMonth) || '2026-01';
    var sp = sm.split('-'); var sy = +sp[0] || 2026, smm = +sp[1] || 1;
    var total = (sy * 12 + (smm - 1)) + (p - 1);
    var y = Math.floor(total / 12), m = (total % 12) + 1;
    return y + '-' + ('0' + m).slice(-2);
  }
  // 凭证排序：月份 → 凭证字 → 字号数值（避免字符串字典序把 记-19 排在 记-2 之前）
  function voucherOrderCmp(a, b) {
    var ma = voucherMonth(a), mb = voucherMonth(b);
    if (ma !== mb) return ma < mb ? -1 : 1;
    var wa = a.word || '记', wb = b.word || '记';
    if (wa !== wb) return wa < wb ? -1 : 1;
    return (parseInt(a.no, 10) || 0) - (parseInt(b.no, 10) || 0);
  }
  function lastDay(month) { // month: 'YYYY-MM' -> 该月最后一天 'YYYY-MM-DD'
    var p = month.split('-');
    var y = +p[0], m = +p[1];
    var d = new Date(y, m, 0);
    return y + '-' + pad2(m) + '-' + pad2(d.getDate());
  }
  function prevMonth(month) {
    var p = month.split('-'); var y = +p[0], m = +p[1];
    if (m === 1) { y--; m = 12; } else { m--; }
    return y + '-' + pad2(m);
  }
  /* 分页总页数的**唯一算法**（2026-10-04 收口）：此前 5 处逐字手写
     `Math.max(1, Math.ceil(total / size))`。守卫 `Math.max(1, …)` 不能省：
     0 条数据时 Math.ceil(0/size) === 0，会渲染出"第 0 页 / 共 0 页"。
     ⚠ 此处只收口**算术**；分页控件的标记与外观已于 2026-10-31 统一到
       js/common/pager.js（‹ 页码窗口 … › + 条/页），三处表格不再各写一套
       （原先是：费用明细 <li> 全页码 / 资产页 aPrev·aNext·aPageNo / 设置页 logPage 文字按钮）。 */
  function totalPages(total, size) { return Math.max(1, Math.ceil(total / size)); }
  /* 期间文案的**唯一格式**（2026-10-04 收口、同日按用户口径修正）：`2026年09期` —— 补零、无「第」。
     收口前同一个月在界面上一共有三种写法：
       顶栏        js/app.js                    formatPeriod → 2026年第7期
       首页卡片    js/pages/home/Home.js        ymText       → 2026年07期（补零）
       报表头/导出 js/pages/report/_shared.js   monthLabel   → 2026年7期（无"第"、不补零）
     同一个月在三个地方长得不一样，改一处必漏两处 —— 现统一到此。
     ⚠ 口径选择留痕：先按"最像会计说法/与金蝶一致"取了顶栏的「2026年第7期」，
       同日用户明确要求改用「2026年09期」，故最终口径 = **首页卡片那一支**（补零、无「第」）。
     ⚠ 只负责"有期间"的文案；空值仍由各调用方自行兜底（顶栏显示「—」、首页显示「--」），
       它们对空的表达本就不同，硬统一反而制造新差异。 */
  /* 「子科目」判定单点（2026-10-04）：child 是否 parent 的下级（**不含自身**）。
     规则 = 纯前缀 + 更长，依据是真实账套的**权威字段**而不是推断：
       · 两个真实账套里 parent 字段声明的父子关系共 341 / 351 对，纯前缀**零漏判**；
       · 而"要求长度差 ≥2"的写法（原 Home.js:isChildOf，注释假设编码是 4→6→8 偶数位）
         在绅蓝之星（金蝶风格**不等长**编码：4 位 69 个 / 6 位 7 个 / **7 位 326 个** / 9 位 17 个）
         上漏判 1 对 —— `22210102`（销项税额）的 parent 正是 `2221010`，只长 1 位。
     ⚠ 不要在此加入"长度必须是 2 的倍数""必须多 2 位"这类**对编码风格的假设** ——
       那会在不等长编码的账套上**悄悄漏掉真实科目**（正是本次踩到的坑）。
     ⚠ 需要"含自身"的语义时，调用方自己写 `c === p || isChildCode(p, c)`（不要另立一份实现）。 */
  function isChildCode(parent, child) {
    var p = String(parent == null ? '' : parent), c = String(child == null ? '' : child);
    return !!p && c !== p && c.length > p.length && c.indexOf(p) === 0;
  }
  /* 期间文案的唯一格式（2026-10-04 **口径修正**，用户确认）：`2026年09期` —— 补零、**无「第」**。
     ⚠ 同一天先按"顶栏口径"统一成了「2026年第9期」，随后用户明确要求改用首页卡片原有的
       「2026年09期」写法，故这里是**口径反转**：两轮结论都在此留痕，免得下次有人看到
       别处注释里的旧口径又翻回去。改这一行即全站生效（6 处历史实现均已委托本单点）。 */
  function periodText(m) {
    if (!m) return '';
    var s = String(m).replace(/-/g, '');
    var y = s.substring(0, 4);
    var n = parseInt(s.substring(4, 6), 10) || 0;   // 非法/缺失月份 → 0（与旧实现一样不抛错）
    /* ⚠ 补零**故意内联**、不调本文件的 pad2：tools/check_period_contract.js 会把这个函数
       从源码里**单独 eval**（整文件 eval 需要一整套浏览器环境），那时改调 pad2 会 ReferenceError。
       即本函数必须**自包含**。 */
    return y + '年' + (n < 10 ? '0' : '') + n + '期';
  }
  // 金额分位精度归一（会计金额精确到分）。消除二进制浮点累加误差（如 0.1+0.2），
  // 金额统一按 decimal 分位精度处理。用于新生成金额（调汇/结转）及对外输出金额。
  // 金额归零到「分」。
  // ⚠ 必须把 -0 归一成 0：Math.round(-1.8e-10)/100 === -0，而 (-0).toLocaleString(...)
  //   会显示成 "-0.00"，写进 Excel 也可能带上负号。金额里不存在"负零"这个概念。
  function round2(n) {
    var v = Number(n); if (isNaN(v)) v = 0;
    var r = Math.round(v * 100) / 100;
    return r === 0 ? 0 : r;
  }

  /* 明细账「逐笔行」的余额表式（**唯一实现**，2026-09-26 收口）：
       dir = **实际方向**（借/贷，零余额留空）、bal = **绝对值**。
     原先是 detailLedger 与 detailLedgerRange 各写一份**逐字相同**的 if/else，同一口径两份实现。
     ⚠ 它与 displayBalance 是**两种表式，不可互相替换**（历史上同屏显示同一笔余额却不同，就是这么来的）：
       · displayBalance(net, normal) → dir 恒为**科目正常方向**、amount 为**带符号**金额
         （三栏式账簿里的「借 -2,000.12」）；
       · 本函数(dr, cr, normal)      → dir 为**实际方向**、bal 为**绝对值**
         （明细账逐笔行；页面再用 netFromBalDir(bal, dir) 还原净额后送 displayBalance）。 */
  function actualDirBalance(dr, cr, normal) {
    var bal;
    var dir;
    if (normal === 'dr') { bal = dr - cr; dir = bal > 0 ? '借' : (bal < 0 ? '贷' : ''); }
    else { bal = cr - dr; dir = bal > 0 ? '贷' : (bal < 0 ? '借' : ''); }
    return { bal: Math.abs(bal), dir: dir };
  }
  /* 【2026-09-30 EPS 退场】此处原有 `var EPS = 0.005`（浮点时代的「半分」容差），现已删除。
   *
   * 定点化后金额是 0.0001 元的**整数**，两笔金额之差必然是「1 个最小单位的整数倍」：
   * 容差不但不再需要，反而**有害** —— 0.005 放在整数域等价于「差 1 个单位就报警」，
   * 比原意「差 1 分（=100 个单位）才报警」严了 100 倍，阈值语义被悄悄改写（且没人看得出来）。
   * 故全部改为整数直接比较：
   *   · 借贷平衡 / 期初平衡 / 恒等式差额：恒为整数，`=== 0` 即「真平」；
   *   · 结转阈值 / 零值判定 / 方向判定：`!== 0` 即「确有发生额」，`< 0` / `> 0` 即「方向为负/正」。
   * 这同时铲掉了「有人把 0.005 理解成 5 分、改成 0.01 就放行 1 分不平」这类事故的土壤。 */
  // 相差整月数（b - a），a/b 均为 'YYYY-MM' → 返回 number。
  // 注意与紧随其后的 monthList 区分：那个返回「月份列表」(array)。
  // 此前两者同名 monthsBetween 却有三种语义并存（本文件差月数 / report._shared.js 列表 /
  // Voucher.renderSum 内联列表），属最易踩的坑；现统一为「差月数=monthsBetween、列表=monthList」。
  function monthsBetween(a, b) {
    var pa = a.split('-'), pb = b.split('-');
    return (pb[0] - pa[0]) * 12 + (pb[1] - pa[1]);
  }
  // 'YYYY-MM' 平移 n 个月（n 可为负）。用于把「卡片锚点 = 购置月 + 已折旧期数」还原成月份。
  function addMonths(ym, n) {
    var y = parseInt(String(ym).slice(0, 4), 10), m = parseInt(String(ym).slice(5, 7), 10);
    if (!y || !m) return '';
    var t = y * 12 + (m - 1) + (n || 0);
    return String(Math.floor(t / 12)).padStart(4, '0') + '-' + String(t % 12 + 1).padStart(2, '0');
  }
  // 月份区间展开为月份列表（含首尾）：'2026-01' + '2026-03' → ['2026-01','2026-02','2026-03']。
  // start === end 时返回单元素数组 —— 区间与单期是同一实现，调用方无需分情况处理。
  // 非法/空输入返回空数组（不抛错），与 normMonth 的「空值不炸页面」口径一致。
  // 月份范围刻意校验到 01~12：被收敛掉的三份旧实现都放行 '2026-13' 这类值（会原样返回，
  // 再喂给 periodVouchers 得到一个不存在的月份），现收紧为直接返回空数组。全部真实调用方
  // （Voucher.renderSum / ExpenseDetail）传的都是 currentPeriod() 或控件值，不涉及该边界。
  function monthList(start, end) {
    var out = [];
    var s = String(start == null ? '' : start), e = String(end == null ? '' : end);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(e)) return out;
    var y = +s.slice(0, 4), m = +s.slice(5, 7);
    var ey = +e.slice(0, 4), em = +e.slice(5, 7);
    while (y < ey || (y === ey && m <= em)) {
      out.push(y + '-' + pad2(m));
      m++; if (m > 12) { m = 1; y++; }
    }
    return out;
  }
  // 期间归一化：非法/空期间统一为 '0000-00'（早于任何真实期间 ⇒ 命中「只有期初、无发生额」空快照）。
  // 用途：新账套尚未录入凭证、或用户清空了期间选择器时，报表/账簿接口若直接对 undefined
  // 做 split/slice 会抛异常并导致页面白屏。归一化后返回空数据，页面可正常渲染。
  function normMonth(m) {
    var s = String(m == null ? '' : m).trim();
    return /^\d{4}-\d{2}$/.test(s) ? s : '0000-00';
  }
  function num(v) {
    if (v === undefined || v === null || v === '') return 0;
    if (typeof v === 'number') return v;
    var s = String(v).replace(/[,\uFF0C\u3001]/g, '').replace(/\uFF0E/g, '.').replace(/[¥￥\s]/g, '');
    var n = parseFloat(s);
    return isNaN(n) ? 0 : n;
  }

  /* ============================================================
   * 金额定点底座（4 位定点整数）
   *
   * 【终点约定】内部金额一律是**整数**，单位 = 0.0001 元（AMT_SCALE = 10000），磁盘同单位。
   *   价值有两处：
   *     ① 根除二进制浮点的表示误差 —— 现值里出现过 `995288.7100000002`、
   *        `65359.729999999996` 这类「值是对的、表现是错的」数；文件头记录的 4 起事故全属此类。
   *     ② 与金蝶源数据对齐 —— 源账套本身就是 4 位定点，而此前导入被 round 到 2 位，
   *        精度白白丢在入口（金蝶转换脚本已迁出仓库：历史版本在入口做 Math.round(×100)/100）。
   *   代价：金额比较从「容差比较」变为「严格相等」（浮点噪声不存在了，容差不再需要）。
   *
   * 【已落地】底座（AMT_SCALE / amt / yuan）与**全部调用点切换、EPS 退场**已同批完成
   *   （2026-09-30）—— 「半浮点半定点」的中间态比全浮点更危险（容差已失效、严格相等还没建立），
   *   所以当初不允许增量提交；现已无中间态残留，可 grep `\bEPS\b` 复核：只剩历史说明文字。
   * ============================================================ */
  var AMT_SCALE = 10000;   // 1 元 = 10000 个最小单位（0.0001 元）

  /* 【2026-11-03】1 分 = 100 个最小单位；**借贷平衡统一以「分」为单位判定**。
   * 来由（实测，不是理论）：金蝶源账套金额是 4 位定点，导入后可能出现 <1 分的借贷残差 ——
   *   绅蓝 2026-10「记-21」社保凭证里 1,022.8508 元（4 位小数）使借贷差 8 个单位（0.0008 元）。
   *
   * 【判定口径（现行，不得再分叉）】
   *   ① 差 ≥ 1 分  → 真不平：保存拒绝、自检 error、结账拦截（硬门槛，不可降级）；
   *   ② 差 < 1 分  → 亚分精度残差：**视为已平衡**，不告警、不出现在自检/结账清单里。
   *      理由：会计金额的最小单位是分，分位金额完全相同即"账面平"；凭证录入页现已统一走
   *      本口径（Voucher.js 的 vBalanced：元域金额先定点化，再按 centBalanced 判平），
   *      金蝶侧同样按分判平（12,612.82 = 12,612.82，否则这张凭证在源系统里根本存不下来）。
   *      【2026-11-19】此前录入页用元域 0.005（半分）判，比本口径更严：差在 [0.5分,1分) 的
   *      导入凭证在页面上显示「借贷平衡」却被保存拦下，同一事实两个结论 —— 已收口到单点。
   *   ③ 4 位精度仍保留在**存储层**（无损承载源数据），但**不参与**平衡判定；
   *      需要看残差明细时用 yuanSubFmt（4 位小数）在诊断工具里输出（verify_book_integrity 的 notices）。
   * ⚠ 阈值不得调大：100 个单位 = 1 分 是「账面上真的差一分钱」的界线。
   * ⚠ 显示残差必须给 4 位小数，否则会被格式化成 "0.00" 而自相矛盾。 */
  var AMT_CENT = 100;
  function yuanSubFmt(v) {
    var a = Math.abs(num(v));
    return a > 0 && a < AMT_CENT ? yuan(v).toFixed(4) : yuan(v).toFixed(2);
  }

  /* 外部金额 → 内部定点整数。**唯一**入口：入参语义是「元」（用户输入、金蝶导入、
     Excel 单元格、旧账套里的浮点值），出口是整数。
     ⚠ 不得拿内部整数来调它（会被再乘 10000 倍）—— 内部值本身就是整数，应直接传递。
     ⚠ 负数必须**对称**舍入：Math.round(-0.5) === -0（向 +∞ 取整），会让
       -0.00005 → 0 而 +0.00005 → 1，借贷双方对同一笔金额得出不同结果。故显式取符号。 */
  function amt(v) {
    var n = num(v);
    if (!isFinite(n)) return 0;
    var a = Math.round(Math.abs(n) * AMT_SCALE);
    return a === 0 ? 0 : (n < 0 ? -a : a);   // a===0 时显式返回 0，避免 -0
  }

  /* 内部定点整数 → 元（number）。只用于「必须交出元」的边界：xlsx 导出、图表数据、
     交给外部模块的数值。**不要**用它做内部计算（那会退回浮点，前功尽弃）。 */
  function yuan(a) {
    var n = Number(a); if (!isFinite(n)) return 0;
    return n / AMT_SCALE;
  }
  /* 金额显示：入参是**内部定点整数**（0.0001 元），输出 2 位千分位字符串。
     舍入在整数域完成（÷100 对称取整到「分」），不先变元再舍入 —— 规避 0.5 分边界。
     ⚠ 契约：入参必须是整数。若收到非整数（说明有调用点漏改、把「元」直接递了进来），
       这里不静默吞掉，而是**显式告警 + 兜底按元换算**，把「界面金额差 10000 倍」这类
       静默错误变成开发期可见的告警。 */
  function money(a) {
    if (!Number.isSafeInteger(a)) {
      console.warn('[money] 期望内部定点整数（0.0001 元），实收非整数：', a, '——已按元兜底换算，请排查该调用点');
      a = amt(a);
    }
    var cents = Math.round(Math.abs(a) / 100);          // 1 分 = 100 个最小单位，对称取整
    var v = cents === 0 ? 0 : (a < 0 ? -cents : cents) / 100;
    return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  /* 「元 → 显示（2 位小数、**不带千分位**）」的唯一入口。与上面的 money() 分工明确，别混用：
       · money(a)：收**内部定点整数**（0.0001 元）、带千分位 —— 表格单元格 / 提示文案；
       · yuanFmt(v)：收**元**（number）、不带千分位 —— Excel/CSV 行数组（带千分位会让单元格变
         文本）、以及表单口径的文案。
     【为什么需要它】此前 `yuan(x).toFixed(2)` 在全库散落 **31 处**（store.js 12、Settings.js 11、
     Asset.js 2、Voucher.js 1、Report.js 3、其余零散），口径一致却各自手写 —— 一旦要改精度或
     加千分位就要改 31 处。2026-10-04 收口到此处（等价于原写法，输出逐字不变）。
     判据见 tools/check_single_source.js 的 inline-fixed2 类目（收口后该类目基线为 0）。 */
  function yuanFmt(v) {
    return yuan(v).toFixed(2);
  }

  /* ============================================================
   * 发生额矩阵查询（取数索引第二步：月份 × 科目）
   *
   * 矩阵行结构：{ ms: ['YYYY-MM', ...]（升序）, cd: [累计借...], cc: [累计贷...] }
   *   由 _vchIndexOf 在**遍历凭证的同一次循环里**顺带累加，故随凭证数组引用/长度
   *   变化自动重建（与 _invalidate 同一生命周期，不新增失效机制）。
   *
   * 为什么能精确相等：金额已是整数（0.0001 元定点），加法可结合 —— 索引路径按
   *   「科目」「月份」分组累加，与原实现的「按凭证逐笔累加」次序不同，但结果**逐位相同**。
   *   这正是把索引排在定点化之后的原因（浮点域下只能退化成容差比较）。
   *
   * ⚠ ms 里可能出现 ''（凭证既无 date 又无可用 period → voucherMonth 返回空）：
   *   它按 `'' < 任何 'YYYY-MM'` 参与比较，与原 vouchersBefore 口径一致（该方法已下线，
   *   由本矩阵路径取代）—— 这类凭证计入每一期的「期初（以前年度）」，
   *   但不计入任何真实月份的本期/本年累计。
   * ============================================================ */
  function _matCountLess(ms, m) {          // ms 中 < m 的个数（二分）
    var lo = 0, hi = ms.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ms[mid] < m) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function _matCountLE(ms, m) {            // ms 中 <= m 的个数（二分）
    var lo = 0, hi = ms.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ms[mid] <= m) lo = mid + 1; else hi = mid; }
    return lo;
  }
  // 某科目「严格早于 month」的累计发生额（= 矩阵版的 vouchersBefore 求和）
  function _matBefore(row, month) {
    if (!row) return { dr: 0, cr: 0 };
    var k = _matCountLess(row.ms, month);
    return k ? { dr: row.cd[k - 1], cr: row.cc[k - 1] } : { dr: 0, cr: 0 };
  }
  // 某科目 [loMonth, hiMonth] 闭区间的累计发生额（求和共用一行，避免两次二分口径分叉）
  function _matRange(row, loMonth, hiMonth) {
    if (!row) return { dr: 0, cr: 0 };
    var a = _matCountLess(row.ms, loMonth), b = _matCountLE(row.ms, hiMonth);
    return {
      dr: (b ? row.cd[b - 1] : 0) - (a ? row.cd[a - 1] : 0),
      cr: (b ? row.cc[b - 1] : 0) - (a ? row.cc[a - 1] : 0)
    };
  }


  /* ---------- 现金流量主表项目（对照：标准现金流量表 36 行：经营1-10/投资11-22/筹资23-32/汇率33/净增加34/期初35/期末36） ---------- */
  // rowNum 为明细项目行次（小计/净额/净增加/期初/期末为计算行，不在此列）；分类标题行 rowNum 为空。
  var CASH_FLOW_ITEMS = [
    { id: 'cf_op',      name: '经营活动产生的现金流量', rowNum: '' },
    { id: 'cf_sale',    name: '销售商品、提供劳务收到的现金', rowNum: '1' },
    { id: 'cf_taxret',  name: '收到的税费返还', rowNum: '2' },
    { id: 'cf_opother', name: '收到其他与经营活动有关的现金', rowNum: '3' },
    { id: 'cf_buy',     name: '购买商品、接受劳务支付的现金', rowNum: '5' },
    { id: 'cf_payemp',  name: '支付给职工以及为职工支付的现金', rowNum: '6' },
    { id: 'cf_taxpay',  name: '支付的各项税费', rowNum: '7' },
    { id: 'cf_opothp',  name: '支付其他与经营活动有关的现金', rowNum: '8' },
    { id: 'cf_inv',     name: '投资活动产生的现金流量', rowNum: '' },
    { id: 'cf_invgain', name: '收回投资收到的现金', rowNum: '11' },
    { id: 'cf_invother',name: '取得投资收益收到的现金', rowNum: '12' },
    { id: 'cf_fixgain', name: '处置固定资产、无形资产和其他长期资产收回的现金净额', rowNum: '13' },
    { id: 'cf_dissub',  name: '处置子公司及其他营业单位收到的现金净额', rowNum: '14' },
    { id: 'cf_invothin',name: '收到其他与投资活动有关的现金', rowNum: '15' },
    { id: 'cf_invpay',  name: '购建固定资产、无形资产和其他长期资产支付的现金', rowNum: '17' },
    { id: 'cf_investpay', name: '投资支付的现金', rowNum: '18' },
    { id: 'cf_dissubpay', name: '取得子公司及其他营业单位支付的现金净额', rowNum: '19' },
    { id: 'cf_invothp', name: '支付其他与投资活动有关的现金', rowNum: '20' },
    { id: 'cf_fin',     name: '筹资活动产生的现金流量', rowNum: '' },
    { id: 'cf_absinv',  name: '吸收投资收到的现金', rowNum: '23' },
    { id: 'cf_finloan', name: '取得借款收到的现金', rowNum: '24' },
    { id: 'cf_finother',name: '收到其他与筹资活动有关的现金', rowNum: '25' },
    { id: 'cf_finrepay',name: '偿还债务支付的现金', rowNum: '27' },
    { id: 'cf_paydiv',  name: '分配股利、利润或偿付利息支付的现金', rowNum: '28' },
    { id: 'cf_finothp', name: '支付其他与筹资活动有关的现金', rowNum: '29' },
    { id: 'cf_exchg',   name: '汇率变动对现金的影响额', rowNum: '33' },
    { id: 'cf_cash',    name: '现金及现金等价物', rowNum: '' }
  ];

  /* ---------- 默认部门（酒店三部门；部门档案原为工资页弹窗，2026-10-27 迁入「系统设置」卡片） ---------- */
  // 仅作空状态种子；用户可在「部门职员」中增删。浅拷贝避免账套间共享同一数组引用。
  var DEFAULT_DEPTS = [
    { code: '001', name: '前台', type: '部门', parent: '' },
    { code: '002', name: '客房', type: '部门', parent: '' },
    { code: '003', name: '餐厅', type: '部门', parent: '' }
  ];

  /* ---------- 资产类别：2026-10-27 起整个维度下线（档案 + 卡片字段展示 + 报表分组） ----------
   * 【为什么下线】原设计是 assetCats 档案（code/name/method/life/salvage/asset/depr）
   *   + 卡片 category 存**编码**。但实测（全库 grep）除 code/name/enabled 外的字段**没有任何逻辑读取**：
   *   卡片折旧参数一律取自卡片自身（fa.life / fa.salvageRate / fa.method），选类别也不会带出年限或科目。
   *   而「编码↔名称」归一在导入金蝶数据时反复把**名称**写进编码字段，造成按类别筛不到、
   *   编辑卡片后类别被清空等事故（见 normalizeState 里的历史注释）。
   *   真实数据也印证了价值极低：29 张卡片里 25 张挤在同一类别，而部门字段 29/29 齐全。
   * 【现在】卡片表单与列表都不再有类别；折旧汇总表/明细表改按**部门**分组。
   *   fa.category 仍按名称存（导入金蝶零转换），但只作为历史数据保留，不再参与任何展示与统计。
   * 【兼容】老账套里的 assetCats 键**保留原样**：新版本不读、不写、不删。
   *   它是旧版本回退时的归一依据 —— 旧版 normalizeAssetCategory 靠它把名称匹配回原编码，升降级可逆。
   *   故 emptyState 里仍保留该键（空数组），保证 schema 与历史账套完全一致。 */

  /* ---------- 空状态（单一账套） ----------
   * standard: 会计准则机器键。当前仅 'small2013'（小企业会计准则 2013）一套，建账时由 newBook(key) 传入
   * reportRules: 该账套的报表规则快照（balanceSheet + incomeStatement），深拷贝自
   *              STANDARDS[key].reportRules，拷入后即与准则模板解耦，可逐账套独立编辑
   */
  /* ---------- 导入边界：剥掉原型相关键 ----------
   * 【为什么必须剥】账套 .json 是外部输入。JSON.parse 会把顶层 "__proto__" 建成**自有属性**，
   *   而 Object.assign 走 [[Set]] —— 目标对象上的 `__proto__` setter 会直接改掉原型：
   *     Object.assign({}, emptyState(), JSON.parse('{"__proto__":{"subjects":[{"code":"9999"}]}}'))
   *   实测结果：合并后的对象自身没有 subjects，但 `merged.subjects` 能拿到攻击者给的数组。
   *   emptyState() 有的字段会被自有属性盖住，缺的字段则会从这条"原型"上取值 —— 账套里没写的东西
   *   却按外部内容生效，属于典型的对象注入。剥掉即可，不含任何合法账套字段（三键都不是业务字段）。
   * 只处理顶层：嵌套对象是交给 JSON.parse 的，JSON.parse 用 DefineProperty 建属性，不会改原型。 */
  /* 注意：这里不能写成对象字面量 { __proto__: 1 } —— 那在语法层就是"设置原型"，不会建出自有键。 */
  var PROTO_KEYS = ['__proto__', 'constructor', 'prototype'];
  function stripProtoKeys(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    var out = {};
    Object.keys(obj).forEach(function (k) {
      if (PROTO_KEYS.indexOf(k) >= 0) return;
      out[k] = obj[k];
    });
    return out;
  }

  /* ---------- 导入边界：账套形状校验 ----------
   * 【为什么必须校验】账套 .json 是外部输入，而 store 的读取路径大量假设"字段是数组/对象"：
   *   实测把 subjects 写成 {}、vouchers 写成字符串，导入会直接抛 TypeError；
   *   更糟的是 importExternalBook 先 `this.state = book` 再做整理 —— 一旦中途抛错，
   *   当前账套在内存里已经被换成一堆坏数据（页面全部读取失败），只能重启恢复。
   *
   * 【口径：类型不对一律拒收，不猜、不静默修补】
   *   与 importPlanOf 的"判不出就明确报错"一致。理由：把 subjects:{} 猜成 [] 会让用户以为
   *   导入成功、打开却是空账；把缺 code 的科目丢掉则是静默改账 —— 都比"拒绝导入并说明原因"坏。
   * 只校验**已声明的字段**（以 emptyState 为白名单），未知字段原样保留（将来加字段不会被误杀）。
   * 返回 '' 表示通过；否则返回一句人能看懂的原因（最多列 3 条）。 */
  function checkBookShape(book) {
    if (!book || typeof book !== 'object' || Array.isArray(book)) return '内容不是对象（可能选错了文件）';
    var def = emptyState();
    var problems = [];
    Object.keys(def).forEach(function (k) {
      var v = book[k];
      if (v === undefined) return;             // 缺失合法（由 emptyState 兜底）
      if (Array.isArray(def[k])) {
        if (!Array.isArray(v)) { problems.push(k + ' 应为数组'); return; }
        for (var i = 0; i < v.length; i++) {
          var x = v[i];
          var at = k + '[' + i + ']';
          if (x == null) { problems.push(at + ' 为空'); continue; }
          if (k === 'closedPeriods') {
            if (typeof x !== 'string') problems.push(at + ' 应为期间字符串');
            continue;
          }
          if (typeof x !== 'object') { problems.push(at + ' 应为对象'); continue; }
          if (k === 'subjects' && (typeof x.code !== 'string' || !x.code)) problems.push(at + ' 缺少科目编码 code');
          if (k === 'vouchers' && x.entries != null) {
            if (!Array.isArray(x.entries)) problems.push(at + '.entries 应为数组');
            else for (var j = 0; j < x.entries.length; j++) {
              if (!x.entries[j] || typeof x.entries[j] !== 'object') { problems.push(at + '.entries[' + j + '] 应为对象'); break; }
            }
          }
          // 折旧回滚快照在 migrateAmountsToV6 里直接 .forEach —— 非数组会让迁移中途抛错
          if (k === 'vouchers' && x.deprReverted != null && !Array.isArray(x.deprReverted)) {
            problems.push(at + '.deprReverted 应为数组');
          }
          // 折旧实提额快照（2026-11-02 新增）：同理由迁移与删除回滚直接 .forEach，非数组同样致命
          if (k === 'vouchers' && x.deprLines != null && !Array.isArray(x.deprLines)) {
            problems.push(at + '.deprLines 应为数组');
          }
          // 清理回退快照：restoreVoucher 会读 .length，非数组会让还原流程抛错
          if (k === 'vouchers' && x.cleanReverted != null && !Array.isArray(x.cleanReverted)) {
            problems.push(at + '.cleanReverted 应为数组');
          }
        }
      } else if (k === 'reopenFloor') {
        // 【2026-10-31】反结账下限是期间字符串（空串合法）；非字符串一律拒收，
        // 否则重新导入后 `month < floor` 的字符串比较会静默错判。
        if (typeof v !== 'string') problems.push('reopenFloor 应为期间字符串（YYYY-MM 或空串）');
      } else if (def[k] && typeof def[k] === 'object') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) problems.push(k + ' 应为对象');
      }
    });
    /* meta 不在 emptyState 白名单里，但迁移会遍历 meta.yearBoundaries（跨年校验报告）。
       2026-12-21：原校验只守顶层数组，迁移却对每项 .samples/.allDiffs 直接 .forEach ——
       畸形对象（如 samples:{}）能通过校验却在迁移时抛 TypeError；导入/恢复因类型错误中止
       还会报成笼统的「文件不是有效账套备份」。这里把迁移会遍历的嵌套字段一并守住。 */
    if (book.meta && book.meta.yearBoundaries != null) {
      if (!Array.isArray(book.meta.yearBoundaries)) problems.push('meta.yearBoundaries 应为数组');
      else book.meta.yearBoundaries.forEach(function (b, i) {
        if (b == null || typeof b !== 'object' || Array.isArray(b)) {
          problems.push('meta.yearBoundaries[' + i + '] 应为对象');
          return;
        }
        ['samples', 'allDiffs'].forEach(function (k) {
          if (b[k] != null && !Array.isArray(b[k])) problems.push('meta.yearBoundaries[' + i + '].' + k + ' 应为数组');
        });
      });
    }
    /* cashFlowOpening 是懒初始化字段（不在 emptyState 白名单），但迁移会遍历它的每个条目；
       字符串/数组会让现金流量初始余额页按对象取用时崩溃，故同样在入口拒收。 */
    if (book.cashFlowOpening != null) {
      var cf0 = book.cashFlowOpening;
      if (!cf0 || typeof cf0 !== 'object' || Array.isArray(cf0)) problems.push('cashFlowOpening 应为对象');
      else Object.keys(cf0).forEach(function (k) {
        if (cf0[k] != null && (!cf0[k] || typeof cf0[k] !== 'object' || Array.isArray(cf0[k]))) {
          problems.push('cashFlowOpening.' + k + ' 应为对象');
        }
      });
    }
    if (!problems.length) return '';
    return problems.slice(0, 3).join('；') + (problems.length > 3 ? ' 等 ' + problems.length + ' 处' : '');
  }

  function emptyState(standardKey) {
    var stdKey = standardKey && global.STANDARDS && global.STANDARDS[standardKey] ? standardKey : 'small2013';
    var snap = global.cloneStandard ? global.cloneStandard(stdKey) : null;
    var stdMeta = (global.STANDARDS && global.STANDARDS[stdKey]) || { label: '小企业会计准则' };
    return {
      schemaVersion: SCHEMA_VERSION,
      standard: stdKey,
      reportRules: snap ? snap.reportRules : {},
      company: { name: '演示账套', currency: '人民币', bookkeeper: '财务', startMonth: fmtDate(new Date()).slice(0, 7) },
      subjects: (snap ? snap.subjects : DEFAULT_SUBJECTS).map(function (s) { return Object.assign({}, s); }),
      openingBalances: {},   // { code: { dr:0, cr:0 } }
      vouchers: [],          // 凭证（全账套）
      fixedAssets: [],       // 固定资产卡片
      /* 以下两键为**遗留字段**（工资模块 2026-10-27 下线）：不读不写，但必须保留 ——
         checkBookShape 的白名单与 migrateAmountsToV6 的金额换算都按它们存在来做，
         删掉会让老账套体检报错、迁移保真审计失真。 */
      payrolls: [],          // 遗留：工资记录
      salaryVchTpls: [],     // 遗留：工资凭证模板（计提/发放）
      vchTemplates: [],      // 日常凭证模板（常用业务结构，按账套保存）
      settleTemplates: [],   // 期末处理自定义模板（外部账套导入 / 用户自建）
      depts: DEFAULT_DEPTS.map(function (s) { return Object.assign({}, s); }), // 部门职员种子（酒店三部门）
      assetCats: [],          // 已下线（2026-10-27）：类别改为卡片 fa.category 直接存名称。保留该键仅为兼容旧账套与旧版本回退
      cashFlowItems: CASH_FLOW_ITEMS.map(function (it) { return Object.assign({}, it); }),
      subjectCashFlowMap: {}, // 科目→现金流量主表项目映射 { code: { credit:'项目id', debit:'项目id' } }
      operationLogs: [],      // 操作日志 [{ time, user, action, detail }]
      closedPeriods: [],     // 已结账月份列表 ['YYYY-MM', ...]
      /* 【2026-10-31 新增】反结账永久下限（'YYYY-MM'，空串 = 从未反结账过）。
         首次反结账时写入被反的那一期，此后**早于该月**的期间永久不可再反结账
         —— 连"把该期重新结账"也不解锁，杜绝「逐期反结账」一路回退改写历史报表。
         老账套没有该键 → 一律视为 ''（懒初始化，见 reopenPeriod），不 bump schemaVersion、无需迁移。
         没有解除入口（产品决策，2026-10-31）：真要救急只能改账套 json 里的这个值。 */
      reopenFloor: '',
      voucherWords: [
        { name: '记', title: '记账凭证', enabled: true },
        { name: '收', title: '收款凭证', enabled: false },
        { name: '付', title: '付款凭证', enabled: false },
        { name: '转', title: '转账凭证', enabled: false }
      ],
      param: {
        standard: stdMeta.label,
        voucherWord: '记',
        // 账簿开关（仅保留已接真的项；其余开关本项目无消费方，已移除）
        bookHideZero: false            // 无发生额且余额为0不显示
      }
    };
  }

  /* 账套顶层默认值补全 —— **唯一实现**，两处共用：
       · 加载后的 normalizeState（老账套迁移）
       · 写盘前的 _fillMissingBookDefaults（保证落盘 JSON 结构齐全 ——
         JSON.stringify 会**静默丢弃** undefined 键，字段就"莫名没了"）
     语义：只补 undefined 的键，绝不覆盖已有值（不损失任何信息）。
     reportRules 例外跳过：emptyState 里它可能是全局模板的**共享引用**，
     必须由调用方用 cloneStandard 深拷后再用，直接赋值会让账套之间串数据。 */
  function fillBookDefaults(st, def) {
    if (!st) return;
    def = def || emptyState();
    for (var k in def) {
      if (k === 'reportRules') continue;
      if (st[k] === undefined) st[k] = def[k];
    }
  }

  /* 账套的**类型形状**（哪些顶层键是数组 / 是对象），从 emptyState 派生并缓存一次。
     为什么不用硬编码清单：新增顶层集合字段时，清单一定会漏（体检规则与 schema 漂移，
     结果新字段坏了也不拦）。派生后规则随 schema 自动演进。
     为什么缓存：写盘是热路径，每次重建 emptyState 要 map 一遍科目/部门默认表，没必要。
     只缓存**键名**、不缓存值 —— 值若被复用会与 state 共享引用（默认数组被就地改坏）。 */
  var BOOK_SHAPE = null;
  function bookShape() {
    if (BOOK_SHAPE) return BOOK_SHAPE;
    var d = emptyState(), arr = [], obj = [];
    for (var k in d) {
      if (Array.isArray(d[k])) arr.push(k);
      else if (d[k] && typeof d[k] === 'object') obj.push(k);
    }
    BOOK_SHAPE = { arr: arr, obj: obj };
    return BOOK_SHAPE;
  }

  /* ============================================================
   * 存量账套迁移：v5（金额=「元」浮点）→ v6（金额=内部定点整数，0.0001 元）。
   *
   * 【只乘白名单字段，绝不递归】递归会把 schemaVersion / 期间 / 比率 / 科目编码一起乘，必炸。
   *   乘 10000：凭证分录金额、期初余额、固定资产金额字段、工资金额、现金流量初始余额、
   *             凭证上的折旧回滚快照（v.deprReverted[].amt）、折旧实提额快照（v.deprLines[].amt）。
   *   不乘：schemaVersion、no/word、subjects[].level、assetCats/卡片 的 life/salvageRate/
   *         periodUsed/qty、company.startMonth、param、closedPeriods、reportRules 全部。
   *   模板（vchTemplates / settleTemplates）：它们的金额是**界面预置值（元）**，
   *         由「套用模板」写回表单再经 addVoucher 定点化，从不参与账务算术，**保持元不动**
   *         （salaryVchTpls 只存凭证字/类别，无金额）。
   *
   * 【幂等】迁移后置 schemaVersion=6，二次进入直接跳过（防重复 ×10000）。 */
  function migrateAmountsToV6(book) {
    if (!book || typeof book !== 'object') return book;
    /* 【幂等必须由函数自己保证，不能只靠调用方判版本】本函数被校验脚本直接调用
       （S.migrateAmountsToV6），若改动调用方一处漏判就会**重复 ×10000** —— 那是最难查的一类
       数据事故（金额整体放大 1 亿倍且看起来"每个数都自洽"）。故这里自带门。 */
    if (book.schemaVersion === 6) return book;
    var mul = function (x) { return amt(x); }; // 元 → 整数（对称舍入，与外部入口同一口径）
    var mulKeys = function (o, keys) {
      if (!o) return;
      keys.forEach(function (k) { if (o[k] != null) o[k] = mul(o[k]); });
    };
    // 1) 凭证分录金额 + 折旧回滚快照 + 折旧实提额快照
    (book.vouchers || []).forEach(function (v) {
      if (!v) return;
      (v.entries || []).forEach(function (e) { if (e) { e.dr = mul(e.dr); e.cr = mul(e.cr); } });
      (v.deprReverted || []).forEach(function (s) { if (s && s.amt != null) s.amt = mul(s.amt); });
      // deprLines 是 2026-11-02 起才写入的定点整数；v5 账套不可能带它，但「无 schemaVersion
      // 的 .json 备份再导入」会走本迁移 —— 漏乘就会让删除折旧凭证时回滚额小 10000 倍。
      (v.deprLines || []).forEach(function (s) { if (s && s.amt != null) s.amt = mul(s.amt); });
    });
    // 2) 期初余额 { code: {dr,cr,yb,ytdDr,ytdCr} }
    var ob = book.openingBalances || {};
    Object.keys(ob).forEach(function (c) { mulKeys(ob[c], ['dr', 'cr', 'yb', 'ytdDr', 'ytdCr']); });
    // 3) 固定资产卡片（仅金额字段）
    var FA_AMT = ['original', 'accumDeprBegin', 'accumDepr', 'salvage', 'impairment',
      'netValueBegin', 'netValueEnd', 'yearDepr'];
    (book.fixedAssets || []).forEach(function (fa) { mulKeys(fa, FA_AMT); });
    // 4) 工资记录
    (book.payrolls || []).forEach(function (p) { mulKeys(p, ['should', 'real']); });
    // 5) 现金流量初始余额 { itemId: {ytd} }
    var cf = book.cashFlowOpening || {};
    Object.keys(cf).forEach(function (id) { mulKeys(cf[id], ['ytd']); });
    // 6) 跨年校验报告 meta.yearBoundaries（由金蝶转换脚本以「元」产出，同样是金额域；
    //    checked/total 是科目计数，不乘）
    ((book.meta || {}).yearBoundaries || []).forEach(function (b) {
      if (!b) return;
      mulKeys(b, ['maxDiff']);
      ['samples', 'allDiffs'].forEach(function (k) {
        (b[k] || []).forEach(function (d) { mulKeys(d, ['prevEnd', 'curOpen', 'diff']); });
      });
    });
    book.schemaVersion = 6;
    return book;
  }

  /* ---------- 资产类别：编码 → 名称（v6 内的幂等结构迁移，2026-10-27） ----------
   * 【为什么不提升 schemaVersion】加载判据是「既非本版本、也非 5 → 拒绝加载并弹版本冲突」
   *   （见 _consumeDiskBook / switchBook）。一提版本号，所有没升级的用户打开账套就被拦住。
   *   故沿用 v6，靠**值形态**识别新旧数据：
   *     category 命中 assetCats[].code → 旧数据（存的是编码）→ 换成对应类别名称
   *     其余                          → 已是名称（或历史脏文本）→ 原样不动
   * 【幂等】转换后值是名称，不再命中 code 集合，二次进入无变化。
   * 【极端情况自洽】若某类别名称恰好等于某个编码，映射结果与原值相同，仍无害。
   * 【只改内存】随下一次正常写盘落库，与 normalizeDept 回填同一语义（不在加载路径强行写盘）。
   * 【旧版本可回退】assetCats 档案刻意保留不删：旧版 normalizeAssetCategory 靠它把名称
   *   匹配回原编码，所以「升级 → 迁成名称 → 退回旧版」是闭环，不是单向门。 */
  function migrateAssetCategoryToName(book) {
    if (!book || typeof book !== 'object') return book;
    var cats = Array.isArray(book.assetCats) ? book.assetCats : [];
    var byCode = {};
    cats.forEach(function (c) {
      if (!c || c.code == null) return;
      var name = String(c.name == null ? '' : c.name).trim();
      if (name) byCode[String(c.code)] = name;
    });
    (book.fixedAssets || []).forEach(function (fa) {
      if (!fa) return;
      var before = String(fa.category == null ? '' : fa.category).trim();
      if (!before) { if (fa.category !== '') fa.category = ''; return; }
      var after = byCode[before];
      if (after != null && after !== before) fa.category = after;
      else if (before !== fa.category) fa.category = before;   // 只顺带去掉首尾空白
    });
    return book;
  }

  /* ---------- 结账模板：清理已下线 / 空壳记录（v6 内的幂等清理，2026-11-03；2026-12-22 恢复 dep） ----------
   * 【为什么需要】settleTemplates 是「整表覆盖」写入（Settle.js 的 writeSettleTemplatesToState），
   *   但历史版本留下的记录不会被自动淘汰：
   *     · cost / fx —— 功能已下线（结转成本、期末调汇整体移除）；
   *     · {id, enabled} 空壳 —— 旧版只在 localStorage 存定义、账套里只存启用态，迁移/丢失后
   *       只剩 id 的记录（实测绅蓝之星 7 条 custom_1792636xxx：无 name、无 template）。
   *   这些记录没有任何消费者（loadSettleTemplates 会跳过），但会一直躺在账套里，
   *   导出的 JSON 与排查模板问题时都会造成干扰。
   * 【2026-12-22 dep 恢复为系统模板；profit / dep 系统模板始终启用、不可停用】
   *   「计提折旧」回到结账页（系统卡 + 结账模板设置），账套里的 dep 记录重新有消费者。
   *   系统模板（profit / dep）是财务人员找得到「结转损益 / 计提折旧」的兜底入口，
   *   不允许停用：无论账套记录 enabled 是什么，加载时一律归一为 enabled=true
   *   （旧版残留的 dep 记录同时补 sysV=2）。
   * 【判定从严，宁留勿删】只删三类：① 已下线 id（cost/fx）；② 缺 id；
   *   ③ 既无 name、又无 template 的分录，且没有 custom / fromVchTpl 来源标记的纯空壳。
   *   profit / dep（系统模板）以及任何「有名称 / 有分录 / 有来源标记」的记录一律保留 ——
   *   录凭证页同步来的 fromVchTpl 模板可能暂时没有分录金额，也必须留着。
   * 【只改内存】与 migrateAssetCategoryToName 同一语义：随下一次正常写盘落库，加载路径不强行写盘。
   * 【幂等】清理后上述记录不再存在，二次进入无变化。 */
  function cleanupSettleTemplates(book) {
    if (!book || !Array.isArray(book.settleTemplates)) return book;
    var DEAD_IDS = { cost: 1, fx: 1 };
    var SYSTEM_IDS = { profit: 1, dep: 1 };
    book.settleTemplates = book.settleTemplates.filter(function (s) {
      if (!s || !s.id) return false;
      if (DEAD_IDS[s.id]) return false;
      if (SYSTEM_IDS[s.id]) {
        // 系统模板始终启用（不可停用）；旧版残留的 dep 记录同时补 sysV 标记
        s.enabled = true;
        if (s.id === 'dep' && s.sysV !== 2) s.sysV = 2;
        return true;
      }
      if (s.template && s.template.length) return true;
      if (s.custom === true || s.fromVchTpl === true) return true;
      return !!String(s.name == null ? '' : s.name).trim();
    });
    return book;
  }

  /* ---------- 多账套索引（磁盘为真） ----------
   * 设计原则（/用友等桌面财务软件）：
   *   1. 账套列表与「账套是否存在」一律以磁盘（Storage.listBooks）为真相源，
   *      不再依赖易失的 localStorage 缓存（kis_books 已废弃）。
   *   2. 当前账套指针（上次关闭的店）与停用标记这类轻量 meta 落磁盘 meta.json，
   *      由 Storage.readMeta/writeMeta 读写，可靠且不随清缓存丢失。
   *   3. 内存 _bookList 仅作首屏/列表渲染的快取；失效时主动从磁盘重建，
   *      绝不拿它当「账套是否存在」的真理来源。
   */
  function setCurBookId(id) {
    try { localStorage.setItem('kis_cur', id); } catch (e) {}
  }
  // 读取磁盘 meta（当前指针 + 停用标记）；异步，返回 Promise<{last_book, disabled:{}}>
  function readBookMeta() {
    if (typeof window.Storage !== 'undefined' && window.Storage.readMeta) {
      return window.Storage.readMeta();
    }
    return Promise.resolve({ last_book: null, disabled: {} });
  }
  // 写入磁盘 meta；metaObj = { last_book, disabled }
  function writeBookMeta(metaObj) {
    if (typeof window.Storage !== 'undefined' && window.Storage.writeMeta) {
      return window.Storage.writeMeta(metaObj);
    }
    return Promise.resolve({ ok: false });
  }
  /* meta（账套索引 / 上次账套指针 / 停用标记）的写入结果**必须判**：
     Storage.writeMeta 失败时**不 reject**，而是返回 { ok:false }；旧写法一律
     `.then(function () {})` 把结果整个丢掉 → 指针没落盘却无人知晓，
     重开软件会进入错误的账套、或读到过期的"已停用"标记。
     这里只留日志、不弹红条横幅 —— 那条横幅的文案是"数据保存失败，请导出备份"，用在这里会误导。 */
  function metaWriteWarn(r, where) {
    if (r && r.ok === false) {
      console.warn('[Store] ' + where + '写入失败：重开软件可能进入错误的账套，或读到过期的停用标记');
    }
    return r;
  }

  /* ---------- 自动识别准则 ----------
   * 已统一为小企业会计准则（2013），所有账套一律 small2013。
   * 保留函数签名兼容现有 normalizeState 调用链。
   */
  function detectStandardBySubjects(subjects) {
    return 'small2013';
  }

  /* ---------- 利润表规则行 id 回填（老账套迁移，幂等） ----------
   * 背景：state.reportRules 是准则模板的【深拷贝快照】，模板后续新增的字段不会自动进入老账套。
   * 而语义 id 是「首页与利润表同源取数」的枢纽（首页按 id 从利润表行取值，见 S.plSummary），
   * 老账套缺 id 会导致首页对应指标取不到数（显示 0），故按【codes 签名】从模板回填。
   *
   * 设计要点：
   *   ① 签名 = codes 排序后 join(',') —— 对用户调整科目顺序免疫；
   *   ② codes 为空的行不参与 —— 模板内多行空 codes 同签名，无法唯一匹配（其 id 仅作占位）；
   *   ③ 汇总【所有】准则模板建索引，而不只是本账套 standard —— 账套准则可能被
   *      detectStandardBySubjects 重判定，而两套模板签名互斥（5xxx / 6xxx），合并索引无冲突；
   *   ④ 已有 id 的行一律不动（幂等，绝不覆盖历史值）；
   *   ⑤ 只改内存，随下一次正常写盘落库（与 normalizeState 的只读语义一致）。
   * 返回值：本次回填的行数（供自检/回归脚本用）。
   */
  function rowSigOfCodes(codes) {
    return (codes || []).map(String).slice().sort().join(',');
  }
  function backfillIncomeRowIds(rules) {
    if (!rules || !Array.isArray(rules.incomeStatement)) return 0;
    var stds = (global.STANDARDS || {});
    var bySig = {};
    Object.keys(stds).forEach(function (k) {
      var tpl = stds[k] && stds[k].reportRules && stds[k].reportRules.incomeStatement;
      if (!Array.isArray(tpl)) return;
      tpl.forEach(function (r) {
        if (!r || r.type === 'subtotal' || !r.id) return;
        var sig = rowSigOfCodes(r.codes);
        if (!sig || bySig[sig]) return;
        bySig[sig] = r.id;
      });
    });
    var n = 0;
    rules.incomeStatement.forEach(function (r) {
      if (!r || r.type === 'subtotal' || r.id) return;
      var id = bySig[rowSigOfCodes(r.codes)];
      if (id) { r.id = id; n++; }
    });
    return n;
  }

  /* ---------- Store 单例 ---------- */
  var S = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    /* 存量账套「元 → 定点整数」迁移（见 migrateAmountsToV6 说明）。
       暴露给**校验脚本**用真实实现：账套加载/导入/恢复入口都会调它，但那些入口
       顺带写盘/刷新界面，测试直接调会污染用户账套。故留一个纯内存入口，
       让校验走真实迁移而不是手抄一份（手抄 = 测的是抄本，不是产品）。 */
    migrateAmountsToV6: migrateAmountsToV6,
    state: null,
    bookId: '',
    // 说明：
    // screenLockPassword —— 锁屏密码（设置页「安全设置」与高危操作确认共用；旧数据兼容键）。
    // opPassword —— 高危操作密码（导入数据 / 本地备份恢复等会覆盖账本的操作），
    // 在设置页单独设置；留空清除；opOverridden=true 表示用户已单独设置。
    settings: {
      screenLockEnabled: false,
      screenLockTimeout: '5',
      screenLockPassword: '',
      screenLockOverridden: false,
      opPassword: '',
      opOverridden: false,
      guideDone: false
    },

    // 初始化：账套列表与完整 state 一律以磁盘（Storage）为真相源。
    // 首屏先用空账套占位，避免 null 引用；随后从磁盘读取「上次关闭的店」并加载其完整 state。
    init: function () {
      // 清空总账记忆化缓存（账套/凭证可能变化）
      this._invalidate();
      this._bookList = []; // 账套列表内存快取（由 refreshBookIndex 从磁盘填充，不作真理源）
      // 全局设置（屏保密码、新手引导）从独立 localStorage 读取
      try {
        var s = localStorage.getItem('kis_settings');
        if (s) this.settings = Object.assign({
          screenLockEnabled: false, screenLockTimeout: '5',
          screenLockPassword: '', screenLockOverridden: false,
          opPassword: '', opOverridden: false, guideDone: false
        }, JSON.parse(s));
      } catch (e) {}
      // 旧单账套数据迁移：若用户文档下还没有任何账套，但有旧 localStorage 单账套，则落盘为首账套。
      // 仅做一次，避免每次启动重复迁移。
      var self = this;
      this.state = emptyState();
      this.bookId = '';
      this.normalizeState();
      this.ensureCashFlowFields();
      this.ensureVoucherIds();
      this._writeLocalBookSafe();
      // 页面关闭/刷新前的最终落盘保险：见 _bindExitFlush 注释
      this._bindExitFlush();
      // 异步初始化 Storage 引擎：迁移旧数据 → 刷新账套列表 → 读取上次店 → 加载完整 state
      this._initStorageEngine();
      return this;
    },

    // 异步初始化 Storage 引擎（不阻塞首屏）
    _initStorageEngine: function () {
      var self = this;
      if (typeof window.Storage === 'undefined') { self._setServerStatus(false); return; }
      window.Storage.init()
        .then(function () { return self._migrateOldData(); })        // 迁移旧 localStorage 单账套
        .then(function () { return self.refreshBookIndex(); })       // 从磁盘刷新账套列表
        .then(function () { return self._migrateEmptyIdBook(); })    // 修复：空 id 垃圾账套 → 有效 id
        .then(function () { return readBookMeta(); })                // 读「上次关闭的店」
        .then(function (meta) {
          var last = meta.last_book;
          var ids = self._bookList.map(function (b) { return b.id; });
          // 打开软件默认进入上次关闭时的店；若上次店已不存在，则退回 default（主账套），
          // 再否则退回列表中第一个；都没则留在空账套。
          if (last && ids.indexOf(last) >= 0) {
            self.bookId = last;
          } else if (ids.indexOf('default') >= 0) {
            self.bookId = 'default';
          } else if (ids.length) {
            self.bookId = ids[0];
          } else {
            self.bookId = '';
          }
          // 兜底：当前指针为空但有账套时，强制回退到 default / 第一个（绝不让 bookId 悬空，
          // 否则手动备份会因空指针直接失败）。
          if (!self.bookId) {
            var fb = (self._bookList || []).map(function (b) { return b && b.id; }).filter(function (x) { return !!x; });
            self.bookId = fb.indexOf('default') >= 0 ? 'default' : (fb[0] || '');
          }
          setCurBookId(self.bookId || '');
          self._lastMeta = meta; // 缓存停用标记等，供 isBookEnabled 同步使用
          // 加载当前账套完整 state（磁盘权威）
          return self._loadCurrentBook();
        })
        .then(function () {
          // Tauri 桌面版：Storage 恒为真实文件模式（数据落在应用数据目录/添钰财务/），
          // 不再需要浏览器端「探测授权 / 选择目录」流程，直接标记为已就绪。
          self._setServerStatus(true);
        })
        .catch(function (e) {
          console.warn('[Store] Storage 引擎初始化异常：' + (e && e.message || e));
          self._setServerStatus(false);
        });
    },

    // 修复历史脏数据：若磁盘存在「空 id」账套文件（books/.json，由早期空 bookId bug 产生），
    // 将其迁移为有效 id（'B'+时间戳）的账套并重建索引，避免空指针导致账套被隐藏/备份失败。
    _migrateEmptyIdBook: function () {
      var self = this;
      if (typeof window.Storage === 'undefined') return Promise.resolve();
      return window.Storage.listBooks().then(function (ids) {
        var hasEmpty = (ids || []).some(function (id) { return !id || !String(id).trim(); });
        if (!hasEmpty) return Promise.resolve();
        return window.Storage.loadBook('').then(function (txt) {
          if (!txt) return Promise.resolve();
          var newId = 'B' + Date.now();
          return window.Storage.saveBook(newId, txt).then(function () {
            return window.Storage.deleteBook('').catch(function () {});
          }).then(function () {
            console.warn('[Store] 已将空 id 垃圾账套迁移为有效账套：' + newId);
            return self.refreshBookIndex();
          });
        });
      }).catch(function () { return Promise.resolve(); });
    },

    /* 磁盘账套 JSON 的两条硬判据（首次加载 / 切换账套共用，2026-12-21 抽单点）：
       · 结构：subjects / vouchers 必须都是数组（truthy 对象、字符串、空对象都不算账套）；
       · 版本：只能是本版本、可迁移的 v5，或未标注版本（旧账套）。
       只返回判据，不决定后果：首次加载是「阻塞 + 提示 + 待恢复」，切换是「回滚」；
       两处的检查顺序也各自保留（首次加载先结构、切换先版本），避免行为漂移。 */
    _bookDiskIssues: function (res) {
      return {
        shapeBad: !(res && Array.isArray(res.subjects) && Array.isArray(res.vouchers)),
        versionBad: !!(res && res.schemaVersion != null && res.schemaVersion !== SCHEMA_VERSION && res.schemaVersion !== 5)
      };
    },

    /* 解析并应用一段磁盘账套 JSON —— 当前唯一调用方是首次加载（_loadCurrentBook，传 true）。
     * 版本分流：v6 直通；v5 或无版本号 → 自动迁移到 v6；其他版本 → 交 __onSchemaMismatch 由 UI 决策。
     * resetOnMissing=true：文件缺失/损坏回落到空账套；false 为将来可能的刷新重载预留
     * （当前无调用方，原 loadCurrentBookFromDisk 已移除），保留内存数据。 */
    _consumeDiskBook: function (txt, resetOnMissing) {
      var self = this;
      var reset = function () { self.state = emptyState(); self.normalizeState(); self.ensureCashFlowFields(); };
      if (!txt) { if (resetOnMissing) reset(); return Promise.resolve(); }
      var res;
      try { res = JSON.parse(txt); } catch (e) {
        /* 能读到却解析不了 = 文件已损坏。首次加载时内存只是兜底空账套，必须设写盘闸门，
           否则下一次 persist 会把损坏文件原地覆盖（原文件就再也救不回来了）。
           resetOnMissing=false 的预留分支不设：内存是旧的好数据，继续写盘反而是修复。 */
        if (resetOnMissing) this._markBookWriteBlocked('账套文件 JSON 解析失败（文件可能已损坏）');
        throw new Error('parse_fail');
      }
      if (res && res.empty) { if (resetOnMissing) reset(); return Promise.resolve(); }
      var issues = this._bookDiskIssues(res);
      /* 核心结构必须是**数组**：空对象 / 字符串同样算坏文件（原先的 truthy 判定会放过它们，
         随后页面 forEach 崩或整块数据消失）。此处用 isArray 严格判定。 */
      if (issues.shapeBad) {
        /* 能 parse 但结构坏：不静默 —— 原先直接 reset 成空账套，用户只看到"账套被清空"，
           随后一次操作就把原文件覆盖。现改为：首次加载暂停写盘并提示，等「数据恢复」或重新导入。 */
        if (resetOnMissing) {
          this._markBookWriteBlocked('账套文件结构不完整（subjects/vouchers 不是数组）');
          reset();
        }
        this._reportBookBroken(this.bookId);
        return Promise.resolve();
      }
      // 文件可读、结构正确 → 自动解除写盘闸门（避免一次瞬时读取/解析故障让软件永久只读）
      this._clearBookWriteBlock();
      if (issues.versionBad) {
        /* 版本冲突与「解析失败/结构坏」同属不可信文件：首次加载时内存只是兜底空账套，
           弹窗等待用户确认期间任何 persist() 都会把空账套原地写回原文件 —— 原文件再也救不回来。
           故这里必须设写盘闸门（此前只有解析/结构坏两处设了，唯独漏了本分支）。
           resetOnMissing=false 的预留分支内存握着旧的好数据，不设闸门（与解析失败同口径）。 */
        if (resetOnMissing) this._markBookWriteBlocked('账套文件版本(' + res.schemaVersion + ')与程序(' + SCHEMA_VERSION + ')不一致，待用户确认');
        // 版本不一致（既非本版本、也非可迁移的 v5）：不静默忽略，交 UI 决策
        console.warn('[Store] 账套文件版本(' + res.schemaVersion + ') 与程序(' + SCHEMA_VERSION + ') 不一致');
        if (typeof window.__onSchemaMismatch === 'function') {
          self._pendingServerState = res;
          window.__onSchemaMismatch(res.schemaVersion, SCHEMA_VERSION, function applyServer() {
            if (!self._pendingServerState) return;
            self.state = self._pendingServerState;
            self._pendingServerState = null;
            self.ensureVoucherIds();
            /* 用户明确选择"用账套文件"：先解除闸门（让随后 normalizeState 内可能的 persist 生效），
               再按正常加载同口径归一 + 作废缓存，否则界面保留未归一数据或陈旧总账缓存。 */
            self._clearBookWriteBlock();
            self.normalizeState();
            self.ensureCashFlowFields();
            self._invalidate();
            if (window.__refreshAll) window.__refreshAll();
          });
        } else {
          console.warn('[Store] 未挂载版本冲突处理钩子，已保留本地账本');
        }
        return Promise.resolve();
      }
      return self._applyLoadedBookAndPersist(res, txt, self.bookId);
    },

    /* 按需把载入的账套迁移到 v6（金额定点化）。迁移链路顺序不可颠倒：
     *   ① 快照原文成功 → ② 迁移内存副本 → （由调用方）落盘 → （由调用方）回读校验 → 才替换内存。
     * 快照失败即中止迁移（绝不在无备份的情况下改动历史数据）；此时保留旧数据，
     * money() 的「非整数兜底换算」让界面仍按元正确显示（算术退化为浮点，但不会错 10000 倍）。 */
    _applyLoadedBook: function (res, rawText, bookId) {
      var self = this;
      var legacy = !!res && res.schemaVersion !== 6 && (res.schemaVersion == null || res.schemaVersion === 5);
      if (!legacy) return Promise.resolve({ ok: true, book: res, migrated: false });
      var snap = (typeof window.Storage !== 'undefined' && window.Storage.saveRestoreSnapshot && rawText != null)
        ? window.Storage.saveRestoreSnapshot(bookId, rawText)
        : Promise.resolve({ ok: true, mode: 'noop' });
      return snap.catch(function (e) { return { ok: false, error: String(e) }; }).then(function (r) {
        if (r && r.ok === false) {
          self._migrationWarn('升级前的备份写入失败，已中止升级、未改动任何数据（保留 v5 原数据）：' + (r.error || ''));
          return { ok: false, book: res, migrated: false, error: 'snapshot_failed' };
        }
        migrateAmountsToV6(res);
        return { ok: true, book: res, migrated: true };
      });
    },

    /* 载入账套的**唯一应用点**（两个入口共用：首次加载/刷新、切换账套）。
     * 【为什么必须共用】此前「切换账套」自己写了一段加载逻辑，只把 `schemaVersion == null`
     *   补成 6 就完事 —— v5 老账套切过去后金额不会被 ×10000，定点代码把「元」当最小单位用，
     *   界面与报表整体错 10000 倍。合并到一处后，凡「从磁盘来的账套」都必然经过同一套迁移链路。
     * 顺序：快照 → 迁移 → 落盘 → 刷新界面（步骤 ①失败即原样保留，绝不在无备份时改数据）。
     * 返回值：true = 账套已用（可能是迁移后的）；false = 迁移未完成（数据仍是 v5 原样，已告警）。 */
    _applyLoadedBookAndPersist: function (res, rawText, bid) {
      var self = this;
      var applyBook = function (book) {
        self.state = book;
        // 【必须作废取数缓存】此处是「账套数据整体替换」，而 bookId 可能不变
        // （刷新重载、原地升级），缓存键 bookId|month 挡不住它 —— 不作废就会继续显示旧数据。
        self._invalidate();
        self.normalizeState();
        self.ensureVoucherIds();
        self.ensureCashFlowFields();
      };
      var refresh = function () { if (window.__refreshAll) window.__refreshAll(); };
      return self._applyLoadedBook(res, rawText, bid).then(function (m) {
        if (!m.ok) { applyBook(m.book); refresh(); return false; }   // 快照失败：已告警，盘未动
        applyBook(m.book);
        if (!m.migrated) { refresh(); return true; }                 // 已是 v6，直通
        // 【迁移对用户完全无感知】不弹任何升级提示 —— 定点化是纯内部优化：用户看到的数字、
        // 能做的操作都不变，没有需要他知晓或决定的事（曾有一条「账套已升级…」toast，已移除）。
        // 失败路径仍走 _migrationWarn：那是「数据未改动、升级被中止」的**故障**告警，
        // 不属于升级提示，不能静默（静默会让用户以为一切正常却停留在旧格式数据上）。
        // 写盘成败由 _saveBookChecked 判定（失败会经 __onPersistError 弹红条横幅），此处不再二次回读校验：
        // 迁移正确性已由 verify_amount_shadow.js 对两套真实账套逐字段对照锁定（35 万字段 0 差异），
        // 运行时再读一遍磁盘只是重复一层，换不到额外的保护。
        return self._saveBookChecked(bid).then(function (saved) { refresh(); return saved; });
      });
    },

    // 账套升级相关的告警：复用「保存失败」红条横幅（数据安全类提示的唯一出口）
    _migrationWarn: function (msg) {
      console.error('[Store] 账套升级：' + msg);
      try {
        if (typeof window.__onPersistError === 'function') window.__onPersistError('[账套升级] ' + msg);
      } catch (e) {}
    },

    // 从磁盘加载当前 bookId 的完整 state（权威数据），失败则回滚到空账套并上报
    _loadCurrentBook: function () {
      var self = this;
      if (!self.bookId) { self.state = emptyState(); self.normalizeState(); self.ensureCashFlowFields(); return Promise.resolve(); }
      return window.Storage.loadBook(self.bookId).then(function (txt) {
        return self._consumeDiskBook(txt, true);
      }).catch(function (err) {
        console.error('[Store] 加载账套「' + self.bookId + '」失败：' + ((err && err.message) || err));
        /* 读取失败（IO/权限/文件被占用/解析失败）也要设写盘闸门：此刻内存是兜底空账套，
           不拦就会把它写回、覆盖掉那份还没能读出来的原文件。下次成功读取会自动解锁。 */
        self._markBookWriteBlocked('读取账套文件失败：' + ((err && err.message) || err));
        self.state = emptyState(); self.normalizeState();
        // 损坏必须让用户看见，否则下次 persist 会把空账套写回原文件，用户以为账套被"清空"。
        self._reportBookBroken(self.bookId);
      });
    },

    // 旧单账套数据迁移：仅当磁盘尚无任何账套、且存在旧 localStorage 单账套时，落盘为首账套 default
    _migrateOldData: function () {
      var self = this;
      if (typeof window.Storage === 'undefined') return Promise.resolve();
      return window.Storage.listBooks().then(function (ids) {
        if (ids && ids.length) return; // 已有账套，无需迁移
        var old = null;
        try { old = localStorage.getItem('kis_state'); } catch (e) {}
        if (!old) return;
        var parsed;
        try { parsed = JSON.parse(old); } catch (e) { return; }
        if (!parsed || !parsed.subjects || !parsed.vouchers) return;
        return window.Storage.saveBook('default', JSON.stringify(parsed)).then(function () {
          setCurBookId('default');
        }).catch(function () {});
      }).catch(function () { return; });
    },

    // 探测本地存储引擎状态：是否已获文件写权限（真实文件落盘）。
    // 未获权限时页面顶部横幅提醒「数据仅存浏览器，清缓存即丢；请在设置中导出备份」，
    // 避免用户误以为已落盘。persist 时也会同步更新横幅。
    _setServerStatus: function (ok) {
      // 状态**只经由**下面的 __setServerStatus 呈现在页面顶部横幅（那是页面唯一读取者）。
      // 曾另存 this._serverOk，但全库无读取点（只写不读），已删。
      if (typeof window.__setServerStatus === 'function') window.__setServerStatus(ok);
    },

    // —— 页面关闭/刷新前的最终落盘保险 ——
    // 页面关闭/刷新前的最终落盘保险：若用户在防抖窗口（3 秒）内或写入在途时直接关闭窗口，
    // 此处绑定 pagehide/beforeunload 兜底再落一次真实文件（Storage 引擎），保证数据最终落盘。
    _bindExitFlush: function () {
      if (typeof window.addEventListener !== 'function') return;
      var self = this;
      var flushed = false; // 同一次关闭流程（beforeunload + pagehide 双触发）只发一次
      function onExit() {
        if (flushed) return;
        flushed = true;
        self._flushOnExit();
      }
      window.addEventListener('pagehide', onExit);
      window.addEventListener('beforeunload', onExit);
      // bfcache 恢复（前进/后退回来）时重置标志，避免页面复活后再次关闭时漏发
      window.addEventListener('pageshow', function () { flushed = false; });
    },
    _flushOnExit: function () {
      var bid = this.bookId;
      if (!bid || !this.state) return;
      /* 写盘闸门期间（磁盘账套文件已损坏）关窗兜底也必须停手：
         此刻内存是兜底空账套，写出去只会覆盖原文件/挤掉好备份。 */
      if (this._isWriteBlockedFor(bid)) return;
      // 仅当确有未完成的写入（主账本在途/堆积，或自动备份防抖未收尾/在途）时才兜底，
      // 避免每次关闭页面都重复全量发送。
      /* 2026-10-04：原条件读 this._persistBusy / _persistPending，但这两个字段**全库从无赋值点**
         （只有这一处读取）→ needBook 恒为 false，上面注释承诺的"主账本在途时兜底重发"
         其实**从未触发过**（备份那半条 _bkInFlight 是好的，主账本这半条是死分支）。
         改为在唯一落盘入口 persist() 里维护**在途计数** _persistInFlight，赋值与读取同源。 */
      var needBook = (this._persistInFlight || 0) > 0;
      var needBk = this._bkInFlight || !!this._bkTimer || !!this._bkDirty;
      if (this._bkTimer) { clearTimeout(this._bkTimer); this._bkTimer = null; this._bkWindow = false; this._bkDirty = false; }
      if (!needBook && !needBk) return;
      // 兜底落真实文件（Storage 引擎：Rust 写 <应用数据目录>/添钰财务/）
      if (typeof window.Storage !== 'undefined') {
        /* 页面关闭兜底：此刻无法再给用户任何 UI 提示（窗口正在销毁），静默是合理的；
           但仍必须留一条日志 ——「关页面时最后几笔没落盘」不能完全无迹可查。
           ⚠ 两条失败路径都要接：Storage.saveBook 内部已 catch、恒 resolve，失败藏在
             `r.ok === false`；Storage.saveBackup 失败则会 reject，必须靠 `.catch(...)` 捕获。
             原写法只挂 `.catch(...)`，收不到 saveBook 的 r.ok=false —— 连这里承诺的日志都打不出。
           现主账本改走唯一判定点 _saveBookChecked（失败会进 _onSaveFail，窗口未销毁时还能亮红条）；
           备份两路都判（就地判 r.ok + .catch）。 */
        if (needBook) this._saveBookChecked(bid).then(function (ok) {
          if (!ok) console.warn('[exit-flush] 关闭时主账本兜底写入失败（已判 r.ok，不是静默）');
        });
        if (needBk) {
          Promise.resolve(window.Storage.saveBackup(bid, this.state)).then(function (r) {
            if (r && r.ok === false) console.warn('[exit-flush] 关闭时备份兜底写入失败：' + ((r && r.error) || '未知原因'));
          }).catch(function (e) {
            console.warn('[exit-flush] 关闭时备份兜底写入失败：' + (e && e.message || e));
          });
        }
      }
      // 数据真相源在磁盘，无需再写 localStorage 缓存；仅持久化当前账套指针即可。
      setCurBookId(bid);
    },

    // 保存全局设置
    saveSettings: function () {
      try { localStorage.setItem('kis_settings', JSON.stringify(this.settings)); } catch (e) {}
    },

    // 轻量持久化：仅更新当前账套指针（kis_cur），不再写 kis_books 混乱缓存。
    // 真实账本以磁盘为准（Storage.saveBook）。此函数无副作用风险，可随时调用。
    _writeLocalBookSafe: function () {
      if (this.bookId) setCurBookId(this.bookId);
    },

    // 给凭证强制统一【稳定】id（word + '-' + no），保证 localStorage 缓存与服务端数据 id 始终一致，避免查凭证点击定位失败
    ensureVoucherIds: function () {
      if (this.state && this.state.vouchers && this.state.vouchers.length) {
        // 口径必须与 addVoucher 使用的 _calcVoucherId 严格一致（含月份），
        // 否则凭证 id 会在每次重载时被改写，导致原始凭证/固定资产等按 voucherId 的引用失效。
        var self = this;
        var seen = {};
        this.state.vouchers.forEach(function (v) {
          var base = (v.word || '记') + '-' + (v.no != null ? v.no : '') + '@' + voucherMonth(v);
          seen[base] = (seen[base] || 0) + 1;
          v.id = seen[base] > 1 ? (base + '-' + seen[base]) : base;
        });
      }
    },
    // 当前激活账套服务端不可读：提示，维持在本地兜底数据，不做任何自动切换/导入。
    // 注：此处**不再**记录 this._bookBroken / _bookBrokenId —— 全库无读取点（只写不读），
    //     唯一的对外可见路径就是下面的 __showBookBroken（页面顶部横幅）。
    _reportBookBroken: function (id) {
      // 顶部醒目提示（不静默）
      if (typeof window.__showBookBroken === 'function') {
        window.__showBookBroken(id);
      } else {
        console.error('[Store] 当前账套「' + id + '」服务端读取失败（可能文件已损坏），请用「数据恢复」或重新导入账套');
      }
      // 仍刷新一次界面，让页面渲染出"账套异常"提示而非空白
      if (window.__refreshAll) window.__refreshAll();
    },

    // 写盘失败告警（数据安全）：财务软件最危险的故障是"静默保存失败"——
    // 用户以为已记账，实际未落盘，退出后数据全丢。故必须在 UI 上显性告警。
    _onSaveFail: function (err) {
      this._saveFailCount = (this._saveFailCount || 0) + 1;
      console.error('[persist] 主账本保存失败（第 ' + this._saveFailCount + ' 次）：' + err);
      if (typeof window.__onPersistError === 'function') {
        try { window.__onPersistError(err, this._saveFailCount); } catch (e) {}
      }
    },
    _onSaveOk: function () {
      if (this._saveFailCount) { this._saveFailCount = 0; if (typeof window.__onPersistOk === 'function') window.__onPersistOk(); }
    },
    /* 【写盘闸门】磁盘账套文件已损坏（能读到却解析/结构失败）时暂停自动写盘。
       理由：首次加载失败后内存里只是**兜底空账套**，下一次 persist 会把它原地写回，
       把「还能人工救出来的原文件」彻底覆盖 —— 那是真正不可逆的丢失。
       解除点：用户成功执行「数据恢复」（restoreBookState）或「导入账套」（importExternalBook）。
       刷新重载（resetOnMissing=false）不设闸门：内存握着旧的好数据，继续写盘反而是修复。 */
    _markBookWriteBlocked: function (reason) {
      this._bookWriteBlocked = true;
      this._bookWriteBlockedId = this.bookId || '';
      this._bookWriteBlockedReason = reason || '';
      this._bookWriteBlockedNotified = false;
    },
    /* 闸门只针对**出问题的那一本**：新建账套 / 切到别的健康账套时 id 不同，不应被连带拦住。
       blockedId 为空（尚未选定账套）时按"全拦"处理，宁可保守。 */
    _isWriteBlockedFor: function (bid) {
      if (!this._bookWriteBlocked) return false;
      var blockedId = this._bookWriteBlockedId || '';
      return !blockedId || !bid || blockedId === bid;
    },
    _clearBookWriteBlock: function () {
      this._bookWriteBlocked = false;
      this._bookWriteBlockedId = '';
      this._bookWriteBlockedReason = '';
      this._bookWriteBlockedNotified = false;
    },

    /* 落盘前的两道关（2026-10-27）—— 账套文件**不许缺字段，更不许写坏数据**：
       （一）_bookSaveProblems()：**只读**体检。一旦发现"本来有值、却被弄成 null / 类型错"的
             核心集合，就**中止本次写盘**并亮红条，保护磁盘上那份还好的原账套。
             口径：宁可这次存不进去、让用户看见告警，也不把空数据写上去覆盖真数据。
       （二）_fillMissingBookDefaults()：**纯补全**，只给"本来就不存在"（undefined）的键补默认值。
             这类补全不损失信息（JSON 里 undefined 等于不存在），目的是让文件结构始终齐全。
       ⚠ 刻意**不调用 normalizeState()**：它有副作用（归一资产类别/部门、回填规则行 id，
         必要时自己调 persist()），在写盘路径里调用会造成递归写盘、备份节奏变化。
         写盘只做序列化所需的保真处理，数据归一仍由加载后那一次 normalize 负责。 */
    _bookSaveProblems: function (st) {
      st = st || this.state;
      if (!st || typeof st !== 'object') return ['状态不是对象'];
      var problems = [], shape = bookShape();
      // 类型必须与 emptyState 一致（null / 形状错 = 数据已被破坏，写下去等于删掉整块业务数据）
      shape.arr.forEach(function (k) {
        if (st[k] === undefined) return;                 // 缺失交给补全
        if (!Array.isArray(st[k])) problems.push(k + ' 应为数组（现值 ' + (st[k] === null ? 'null' : typeof st[k]) + '）');
      });
      shape.obj.forEach(function (k) {
        if (st[k] === undefined) return;
        if (st[k] === null || typeof st[k] !== 'object' || Array.isArray(st[k])) problems.push(k + ' 应为对象');
      });
      /* 【刻意不深挖】"某张凭证缺 entries""某行期初余额结构坏"这类**已存在的脏数据**不在这里拦截：
         它们不会让整块业务数据消失，而拒绝写盘会把用户的**所有新录入**一起锁死 ——
         一张坏凭证导致整本账存不进去，比脏数据本身更糟。
         这类问题的定位交给离线工具：tools/verify_book_integrity.js（结构审计）与
         tools/verify_books_audit.js（账务对账）。写盘热路径只做 O(1) 的顶层类型判断。 */
      return problems;
    },
    _fillMissingBookDefaults: function () {
      var st = this.state;
      if (!st) return;
      var def = emptyState();
      fillBookDefaults(st, def);          // 顶层（与 normalizeState 同一实现，reportRules 除外）
      var fill = function (obj, d) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        Object.keys(d).forEach(function (k) { if (obj[k] === undefined) obj[k] = d[k]; });
      };
      fill(st.param, def.param);
      fill(st.company, def.company);
      // reportRules 一律交给加载后的 normalizeState（cloneStandard 深拷 + 行 id 回填），此处不碰
    },

    // 立即落盘并**判定成败**，返回 Promise<boolean>（true = 已写入磁盘）。
    // 必须判 r.ok：Storage.saveBook 内部已 catch、恒为 resolved —— 不判就会把写盘失败当成功
    // （原实现的致命缺陷）。抽成**一处实现**供 persist / 新建账套 / 导入账套共用：
    // 这活儿原先抄了三份，而"新建账套"与"导入账套"那两份正是只挂了 .catch 的死代码，
    // 于是写盘失败时照样弹"导入成功"（与红色告警横幅自相矛盾）。
    _saveBookChecked: function (bid) {
      var self = this;
      if (typeof window.Storage === 'undefined' || !bid) return Promise.resolve(true);
      if (this._isWriteBlockedFor(bid)) {
        if (!this._bookWriteBlockedNotified) {
          this._bookWriteBlockedNotified = true;
          console.error('[persist] 已暂停写盘以保护原账套文件：' + (this._bookWriteBlockedReason || '文件不可信'));
        }
        return Promise.resolve(false);
      }
      var payload;
      try {
        var problems = this._bookSaveProblems();
        if (problems.length) {
          this._onSaveFail('账套数据结构异常，已中止写盘以保护磁盘上的原账套：' + problems.join('；'));
          return Promise.resolve(false);
        }
        this._fillMissingBookDefaults();
        payload = JSON.stringify(this.state);
      } catch (e) {
        // 序列化失败（如状态里混入循环引用）→ 直接告警，绝不静默
        this._onSaveFail('账套序列化失败：' + (e && e.message || e));
        return Promise.resolve(false);
      }
      return Promise.resolve(window.Storage.saveBook(bid, payload)).then(function (r) {
        if (r && r.ok === false) {
          self._setServerStatus(false);
          self._onSaveFail((r && r.error) || '未知原因');
          return false;
        }
        self._setServerStatus(true); // 桌面版恒为文件模式
        self._onSaveOk();
        return true;
      }).catch(function (e) {
        self._setServerStatus(false);
        self._onSaveFail(e && e.message || e);
        return false;
      });
    },

    /* 写**指定快照**（不是当前账套的 state）的唯一入口。
       场景：设置页改名「其它账套」、还原账套后自动去重命名 —— 这些写的是磁盘上另一本账，
       不能走 _saveBookChecked（它只认 this.state），但**必须过同一道关**：
       熔断 → 体检 → 序列化 → 写盘 → 判 r.ok。此前这两处直接 window.Storage.saveBook(…)，
       等于绕过写前体检与熔断（边界穿透）；现统一收口到这里，并由 check_arch_boundaries 钉死。
       刻意不碰 _setServerStatus / _onSaveOk：那是「当前账套」的保存指示灯，写别的账套不该动它。
       返回 Promise<boolean>（true = 确实写入成功）。 */
    saveSnapshotChecked: function (bid, st) {
      var self = this;
      if (typeof window.Storage === 'undefined' || !bid || !st) return Promise.resolve(false);
      if (this._isWriteBlockedFor(bid)) return Promise.resolve(false);
      var problems = this._bookSaveProblems(st);
      if (problems.length) {
        this._onSaveFail('账套数据结构异常，已中止写盘以保护原账套：' + problems.join('；'));
        return Promise.resolve(false);
      }
      var payload;
      try {
        payload = JSON.stringify(st);
      } catch (e) {
        this._onSaveFail('账套序列化失败：' + ((e && e.message) || e));
        return Promise.resolve(false);
      }
      return Promise.resolve(window.Storage.saveBook(bid, payload)).then(function (r) {
        if (r && r.ok === false) { self._onSaveFail((r && r.error) || '未知原因'); return false; }
        return true;
      }).catch(function (e) {
        self._onSaveFail((e && e.message) || e);
        return false;
      });
    },

    /* 受控写入口（架构边界 B2）：页面不再直接 `S.state.x = …`。
       一次写多个顶层字段 → 作废派生缓存（_glCache / _vchIndex）→ 落盘。
       为什么必须收口：字段写入要与"清缓存 + 落盘"成对出现；散在页面里就会出现
       「改了状态忘了清缓存」或「忘了 persist」——这正是本项目历史上的事故模式。 */
    setBookFields: function (obj) {
      if (!this.state || !obj || typeof obj !== 'object') return false;
      var st = this.state;
      Object.keys(obj).forEach(function (k) { st[k] = obj[k]; });
      this._invalidate();
      this.persist();
      return true;
    },
    persist: function () {
      // 轻量持久化当前账套指针（真实数据由下方 _saveBookChecked 落盘）
      this._writeLocalBookSafe();
      var self = this;
      var bid = this.bookId;
      // bookId 为空（启动/刷新初期尚未选定账套）时直接跳过落盘：
      // 空 id 提交给 Rust 会被拒绝而误触「保存失败」告警；账套数据由
      // load 完成后首次业务动作才需要持久化，此处绝不落空盘。
      if (!bid) return;
      // 真实文件落盘（js/storage.js → Rust 写 <应用数据目录>/添钰财务/books/<id>.json）
      /* 在途计数：供关窗兜底（_flushOnExit）判断"是否有写入可能还没落地"。
         用**计数**而非布尔 —— persist() 会被连续调用，布尔会被先完成的那次提前清零，
         从而漏掉仍需兜底的那次（那正是原设计想防的"关窗丢最后一笔"）。 */
      this._persistInFlight = (this._persistInFlight || 0) + 1;
      var persistDone = function () { self._persistInFlight = Math.max(0, (self._persistInFlight || 1) - 1); };
      this._saveBookChecked(bid).then(persistDone, persistDone);
      /* 闸门期间连自动备份也不写：空账套备份会把环形保留（仅 10 份）里的历史好备份挤掉 ——
         那等于用"假的空备份"覆盖"真的可恢复备份"，比不备份更糟。 */
      if (this._isWriteBlockedFor(bid)) return;
      // 自动备份（防抖节流，常开不可关）：落 Rust 备份目录（<应用数据目录>/添钰财务/backups，环形保留）。
      // 桌面版数据即文件，无需浏览器缓存兜底。
      // 备份失败连续 ≥3 次时，复用主账本保存失败的 UI 横幅告警——磁盘满/权限等问题
      // 若长期静默，用户以为有备份实际没有，丢失数据后才发现为时已晚。
      try {
        var doAutoBk = function (st) {
          self._bkInFlight = true; // 在途标记：供页面关闭兜底（_flushOnExit）识别尾发尚未完成
          if (typeof window.Storage !== 'undefined') {
            return window.Storage.saveBackup(bid, st).then(function () {
              self._bkInFlight = false;
              if (self._bkFailCount) { self._bkFailCount = 0; } // 成功则清零失败计数
            }).catch(function (e) {
              self._bkInFlight = false;
              self._bkFailCount = (self._bkFailCount || 0) + 1;
              console.warn('[persist] 自动备份失败（第 ' + self._bkFailCount + ' 次）：' + (e && e.message || e));
              if (self._bkFailCount >= 3 && typeof window.__onPersistError === 'function') {
                try { window.__onPersistError('自动备份连续失败 ' + self._bkFailCount + ' 次，请检查磁盘空间/权限', self._bkFailCount); } catch (_) {}
              }
            });
          }
          self._bkInFlight = false;
          return Promise.resolve();
        };
        if (!self._bkWindow) {
          self._bkWindow = true;
          doAutoBk(self.state); // 首发：立即落一份
          self._bkTimer = setTimeout(function () {
            self._bkWindow = false;
            self._bkTimer = null;
            if (self._bkDirty) { self._bkDirty = false; doAutoBk(self.state); } // 尾发：窗口内最新 state
          }, 3000);
        } else {
          self._bkDirty = true; // 窗口期内只标记，由尾发统一携带最新 state
        }
      } catch (e) {
        console.warn('[persist] 自动备份异常：' + (e && e.message || e));
      }
    },

    /* 同步准备阶段临时屏蔽 persist —— 只给「整本替换后立即保存」的入口用。
       ensureCashFlowMap / normalizeState / addLog 都会各自 persist()，新建账套与恢复账套
       原先因此连续写 3~4 次同一份 state；这里统一屏蔽，由调用方最后只走一次
       _saveBookChecked（写前体检 + 成败判定）+ backupNow（保留自动备份）。
       只屏蔽 persist 本体；_writeLocalBookSafe / appendChangeLog 等副作用照常发生。
       fn 必须同步执行，finally 保证恢复，避免影响后续业务。 */
    _withoutAutoPersist: function (fn) {
      var original = this.persist;
      var self = this;
      this.persist = function () { };
      try { return fn.call(self); } finally { self.persist = original; }
    },

    // 当前账套 id
    currentBookId: function () { return this.bookId; },

    // 全部可选期间（启用月→当前月含已结账月），供顶部期间切换
    allMonths: function () {
      var startRaw = (this.state.company && this.state.company.startMonth) || '2026-01';
      // 规范化启用月：空账套常见 startMonth='202600'（月份00），必须回退到同年01月，
      // 否则会生成非法月 '2026-00'，导致折线图/趋势图数据全 0、显示异常。
      var sp = startRaw.split('-');
      var sy = +sp[0] || 2026, sm = +sp[1];
      if (!sm || sm < 1 || sm > 12) sm = 1;
      var start = sy + '-' + ('0' + sm).slice(-2);
      var cur = (function () { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2); })();
      var end = this.period && this.period > cur ? this.period : cur;
      // 截断到数据实际最后一个月：未来月份（无凭证）不应出现在账期内，
      // 否则折线图/趋势图末尾会多出一个全 0 的平直点（如系统月2026-08但数据只到2026-07）。
      var lastV = this.lastVoucherMonth();
      if (lastV && lastV < end) end = lastV;
      // 月份区间展开统一走 monthList（此前此处内联展开了一份，属重复实现）
      return monthList(start, end);
    },
    // 账套中最后一笔凭证的月份（数据实际边界）。无凭证返回 ''。
    lastVoucherMonth: function () {
      var last = '';
      (this.state.vouchers || []).forEach(function (v) {
        var m = voucherMonth(v);
        if (m && m > last) last = m;
      });
      return last;
    },

    // 列出所有账套（以磁盘 Storage.listBooks 为真相源）。
    // 返回的内存数组为渲染快取；「账套是否存在」以磁盘为准，调用方不可将其当作真理源。
    listBooks: function () {
      return (this._bookList || []).map(function (b) {
        return { id: b.id, name: b.name, period: b.period, vouchers: b.vouchers || 0 };
      });
    },

    // 从磁盘刷新账套列表（唯一权威来源）。返回 Promise<list>。
    // 同步视图 this._bookList 仅用于首屏/列表渲染速度，任何「账套是否存在」判定
    // 都应先调用本函数刷新，或直接基于 Storage.listBooks 的结果。
    refreshBookIndex: function () {
      var self = this;
      if (typeof window.Storage === 'undefined') return Promise.resolve(self._bookList || []);
      return window.Storage.listBooks().then(function (ids) {
        var chain = Promise.resolve([]);
        // 逐个读取账套元信息（name/期间/凭证数）以填充列表；读取失败不阻塞其余账套
        var results = [];
        (ids || []).forEach(function (id) {
          // 跳过空 id 的垃圾账套（历史错误产物，如 books/.json），避免把空指针当账套
          if (!id || !String(id).trim()) return;
          chain = chain.then(function () {
            return window.Storage.loadBook(id).then(function (txt) {
              var meta = { id: id, name: id, period: '', vouchers: 0 };
              if (txt) {
                try {
                  var st = JSON.parse(txt);
                  meta.name = (st.company && st.company.name) || id;
                  meta.period = (st.company && st.company.startMonth) || '';
                  meta.vouchers = (st.vouchers || []).length;
                } catch (e) {}
              }
              results.push(meta);
            }).catch(function () { results.push({ id: id, name: id, period: '', vouchers: 0 }); });
          });
        });
        return chain.then(function () {
          self._bookList = results;
          return results;
        });
      }).catch(function () {
        return self._bookList || [];
      });
    },


    // 新建账套（可建多个核算主体）。standardKey 当前仅 'small2013' 可用，默认 'small2013'。
    // （原注释写作「默认 'old'」，与下方 emptyState(standardKey || 'small2013') 不符，已更正）
    // startMonth: 启用期间（'YYYY-MM'），建账时定稿；缺省/非法时回落 emptyState 的建账当月
    newBook: function (name, standardKey, startMonth) {
      var id = 'B' + Date.now();
      var st = emptyState(standardKey || 'small2013');
      st.company.name = name && name.trim() ? name.trim() : '新建账套';
      if (typeof startMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth)) {
        st.company.startMonth = startMonth;
      }
      this.state = st;
      this.bookId = id;
      setCurBookId(id);
      var self = this;
      // 准备阶段（现金流映射 + 操作日志）各自会 persist；统一屏蔽后只落一次盘。
      // _writeLocalBookSafe / appendChangeLog 仍在 _withoutAutoPersist 内照常执行。
      this._withoutAutoPersist(function () {
        self.ensureCashFlowMap();
        self.addLog('新建账套', '新建账套「' + (st.company.name || name || '') + '」', '账套');
      });
      // 立即写入真实文件（<应用数据目录>/添钰财务/books/<id>.json），不依赖防抖，
      // 防止快速切换时账套只存在于内存、刷新后丢失。落盘成败必须判定（失败走告警横幅）；
      // 落盘完成后（而非立即）再刷新账套列表，避免 saveBook 异步写盘与 refreshBookIndex 读盘竞态。
      this._saveBookChecked(id).then(function () {
        self.backupNow();
        self.refreshBookIndex();
      });
      return id;
    },

    /* 把**外部导入**的账套数据整理后作为新账套立即落盘（.json 备份 / 金蝶 .ais 共用同一条实现）。
     * 返回 Promise<boolean>：true=已写入磁盘；false=落盘失败 —— 调用方**不得**再报"导入成功"。
     *
     * 【为什么在 store 而不是页面模块】这段是纯数据整理（补字段 / 稳凭证 id / 兜现金流字段 /
     *   落盘 / 记 meta 指针），页面只该负责读文件与提示。原先它放在 Settings.js 里，
     *   于是 Node 里的行为测试只能"手抄一份逻辑"来假装覆盖（见 tools/test_import_e2e.js 的注释）。
     *   挪进来后这条路径可被真实跑通，落盘失败也有反例可测。 */
    importExternalBook: function (id, book) {
      var self = this;
      /* 先验形状、再动 state：下面几行会直接把 this.state 换成 book，
         若等到 normalize/ensure 时才因类型不对抛错，当前账套（内存里）已经废了。
         校验不过就保持原账套不动，并把原因写进操作日志（页面对 false 已有失败提示）。 */
      var shapeErr = checkBookShape(book);
      if (shapeErr) {
        console.warn('[importExternalBook] 账套数据格式不正确，已拒绝导入：' + shapeErr);
        if (this.state && this.addLog) this.addLog('导入失败', '账套 ' + id + ' 未导入：' + shapeErr, '账套');
        return Promise.resolve(false);
      }
      /* 迁移在赋值**之前**做：migrateAmountsToV6 直接改 book，若它抛错（例如备份里的
         vouchers[].deprReverted 类型不对），当前账套还保持原样，不会被换成半成品。 */
      // 金额单位分流：只有 v6（内部定点整数）可直接用；其余（v5 / 旧 .json 无版本号 / 金蝶 .ais 导入产物）
      // 一律按「元」迁移到 v6 —— v6 是本程序才引入的唯一整数格式，历史落盘与全部导入产物都是「元」。
      // ⚠ 金蝶转换脚本**有意不**自行定点化、也**不打 schemaVersion**（脚本已迁出仓库，
      //   输出的是保留 4 位精度的「元」）。换算只此一处 —— 若哪天有人在转换器里补上 schemaVersion:6，
      //   这里就会跳过迁移、金额被少乘 10000 倍；反之若转换器自己乘了 10000，这里会再多乘一次。
      if (book.schemaVersion !== SCHEMA_VERSION) migrateAmountsToV6(book);
      this.bookId = id; this.state = book;
      // 导入的是完整可信账套（已过 checkBookShape）：解除损坏文件写盘闸门
      this._clearBookWriteBlock();
      // 补全账套字段并自动判定会计准则（导入不含 standard 字段，按科目自动判定，
      // 避免一律默认为旧准则把 6xxx 小企业准则账套标错）；normalizeState 内部含 detectStandardBySubjects 判定。
      if (typeof this.normalizeState === 'function') { try { this.normalizeState(); } catch (e) { console.warn('normalizeState 失败：' + e); } }
      this.ensureCashFlowMap();
      // 旧 .json 备份不一定有下面两项（.ais 由转换器保证）：
      //   ensureVoucherIds     —— 凭证 id 缺失/不稳会导致"点凭证定位"失效
      //   ensureCashFlowFields —— 现金流量字段缺失会让现金流量相关页面 forEach 崩溃（空白）
      this.ensureVoucherIds();
      this.ensureCashFlowFields();
      // 记录「当前账套指针」到磁盘 meta，保证重开默认进入该导入账套
      this.setCurrentBookMeta(id);
      this.addLog('导入账套', '导入账套 ' + id + '（' + (book.subjects ? book.subjects.length : 0) + ' 科目 / ' + (book.vouchers ? book.vouchers.length : 0) + ' 凭证）', '账套');
      // 立即落真实文件，不依赖防抖，防止刷新后丢失；成败交给调用方决定怎么提示
      return this._saveBookChecked(id).then(function (ok) {
        self.refreshBookIndex();
        return ok;
      });
    },

    isBookEnabled: function (id) {
      var m = this._lastMeta && this._lastMeta.disabled;
      if (m && m[id] === true) return false;
      return true; // 默认启用
    },
    setBookEnabled: function (id, enabled) {
      var self = this;
      var meta = this._lastMeta || { last_book: this.bookId || null, disabled: {} };
      meta.disabled = meta.disabled || {};
      if (enabled) { delete meta.disabled[id]; } else { meta.disabled[id] = true; }
      this._lastMeta = meta;
      writeBookMeta(meta).then(function (r) { metaWriteWarn(r, '账套索引/停用标记'); });
      return true;
    },
    // 记录「当前账套指针」到磁盘 meta（关闭软件后重开默认进入此账套）。
    // 供导入账套 / 切换账套 / 恢复备份后调用，保证指针可靠（不赖易失缓存）。
    setCurrentBookMeta: function (id) {
      var meta = this._lastMeta || { last_book: null, disabled: {} };
      meta.last_book = id;
      this._lastMeta = meta;
      writeBookMeta(meta).then(function (r) { metaWriteWarn(r, '账套索引/停用标记'); });
      setCurBookId(id || '');
    },

    /* 从备份（应用内快照 / 外部 .json 文件）恢复账套：**覆盖当前账本**，并落盘、刷新界面。
     * 【2026-09-28 收敛为唯一实现】此前并存两条恢复路径，且差异正好落在"最容易出事"的两点上：
     *     · restoreBookState（本函数）：立即落盘 + 刷新界面 + 记日志，但**缺 ensureCashFlowFields**；
     *     · restoreFromData：合并空状态 + ensureCashFlowFields（旧备份更安全），
     *       但只做**防抖落盘** —— 恢复后立刻刷新页面/关窗，盘上仍是旧数据（数据已换、盘未换）。
     *   两条实现改一处必漏另一处，故合二为一（取并集），restoreFromData 改为委托本函数。
     * 校验放宽为「company 或 subjects」二者之一（都是合法备份的特征：应用内快照带 company，
     *   早期导出可能只有 subjects）。 */
    restoreBookState: function (st, opts) {
      var self = this;
      opts = opts || {};
      if (!st || (!st.company && !st.subjects)) { console.warn('[restoreBookState] 无效备份数据'); return false; }
      // 备份也是外部输入：同样的形状校验（见 checkBookShape）。不过就**不动**当前账套 ——
      // 原先是先 Object.assign 覆盖、再靠 normalize 兜，坏数据已经进了 state。
      var shapeErr = checkBookShape(st);
      if (shapeErr) {
        console.warn('[restoreBookState] 备份数据格式不正确，已拒绝恢复：' + shapeErr);
        return false;
      }
      // 备份可能是旧格式（v5/无版本，金额为「元」）→ 按需迁移（自带幂等门，见 migrateAmountsToV6）。
      // ⚠ 必须在合并进空状态**之前**迁：emptyState() 自带 schemaVersion=6，合并后判据会被抹平。
      // 克隆后再迁，不改动调用方手里的备份对象。
      var inbound = st.schemaVersion !== SCHEMA_VERSION
        ? (function () { var c = JSON.parse(JSON.stringify(st)); migrateAmountsToV6(c); return c; })()
        : st;
      this.state = Object.assign({}, emptyState(), stripProtoKeys(inbound));   // 合并进空状态：旧备份缺字段时不至于渲染崩掉
      this.state.schemaVersion = SCHEMA_VERSION;
      // 用户手里的备份是可信数据：恢复成功即解除「损坏文件写盘闸门」，让新账套能正常落盘
      this._clearBookWriteBlock();
      // 【必须作废总账缓存】恢复的是**同一账套**（bookId 不变），而缓存键是 bookId|month ——
      // 不作废的话，恢复后查询同月份会命中「恢复前」的旧缓存，账簿/报表继续显示旧数。
      /* 准备阶段（normalizeState / ensureCashFlowFields / addLog）各自会 persist，
         原先连同下方两次落盘一共写 3~4 次同一份 state；统一屏蔽后只落一次。
         _writeLocalBookSafe / appendChangeLog 仍照常执行。 */
      this._withoutAutoPersist(function () {
        self._invalidate();
        self.normalizeState();
        self.ensureVoucherIds();
        self.ensureCashFlowFields();
        self._writeLocalBookSafe();
        self.addLog(opts.logWord || '恢复备份', opts.logText || '从备份恢复账套状态', '账套');
      });
      // 立即落真实文件（<应用数据目录>/添钰财务/books/<id>.json）—— 不依赖防抖。
      // ⚠ 原先直接调 window.Storage.saveBook(...).catch(...)：saveBook 内部已 catch、恒 resolved，
      //   那条 .catch 是**死代码** —— 恢复后界面已是新数据而盘上仍是旧数据，此处却一声不响。
      //   改走唯一判定点 _saveBookChecked（写盘失败即触发保存失败告警横幅），并补回自动备份。
      this._saveBookChecked(this.bookId).then(function () { self.backupNow(); });
      // 纯本地单机版：数据已落本地，无需同步云端
      if (window.__refreshAll) window.__refreshAll();
      this.refreshBookIndex(); // 同步列表索引
      return true;
    },

    // 切换账套（账套间独立核算）
    // 财务软件铁律：先保存当前账套 → 再从磁盘读取目标账套权威完整 state → 成功才切换，失败回滚报错。
    // 账套是否存在以磁盘 Storage.listBooks 为准（先刷新一次内存列表再判定），绝不以 localStorage 缓存判定。
    switchBook: function (id) {
      var self = this;
      if (!id) return { ok: false, msg: '账套不存在' };
      // 目标即当前：无需切换
      if (id === this.bookId) return { ok: true };
      /* 先确保当前账套改动已落盘（防快速切换丢数据）。
         2026-10-04：原写法直接调 Storage.saveBook 并挂**空 catch** —— 与这句注释宣称的
         "确保已落盘"并不相符：Storage.saveBook **恒 resolve**，写盘失败藏在 r.ok=false 里，
         空 catch 根本收不到 → 失败时既无告警也无痕迹，快速切换确实可能丢最后一笔改动。
         改走唯一判定点 _saveBookChecked（失败会走「保存失败」红条横幅，与其它落盘路径一致）。 */
      if (this.state && typeof window.Storage !== 'undefined') this._saveBookChecked(this.bookId);
      // 以磁盘为准判定账套是否存在：刷新列表后再查，仍不存在则拒绝
      var proceed = function () {
        var ids = (self._bookList || []).map(function (b) { return b.id; });
        if (ids.indexOf(id) < 0) return { ok: false, msg: '账套不存在' };
        if (!self.isBookEnabled(id)) return { ok: false, msg: '该账套已停用，请先启用' };
        var prevId = self.bookId, prevState = self.state;
        self.bookId = id;
        setCurBookId(id);
        /* 「上次关闭的店」指针必须在目标账套**成功加载并落盘之后**才写。
           原先在加载前就写：目标文件为空/坏 JSON/版本冲突时内存已回滚到 prev，
           磁盘 meta 却仍指向失败目标 —— 重开软件进错账套（2026-11-16 复审在构造账套与
           真实账套副本上都复现）。disabled 等其它元信息保持不动，只延后 last_book。 */
        function commitBookMeta(bid) {
          var m = self._lastMeta || { last_book: null, disabled: {} };
          m.last_book = bid; self._lastMeta = m;
          return writeBookMeta(m).then(function (r) { metaWriteWarn(r, '上次账套指针'); return r; });
        }
        // 用临时空账套顶屏，避免旧账套数据显示；随后从磁盘加载权威数据
        self.state = emptyState();
        self.normalizeState();
        // 关键：切换账套必须作废总账记忆化缓存。否则查询「同月份」时会命中上一个账套的
        // 缓存结果，导致新账套的账簿/报表显示旧账套数据（错误数据且难以察觉）。
        self._invalidate();
        /* 切换失败一律「回滚 + 留痕」（2026-10-04 收口）：原来是 4 处重复的三行回滚语句，
           其中 3 处**连日志都没有** —— 用户点了没反应，开发者也查不到原因（正是本项目最怕的
           "静默失败"）。抽成一处，"为什么失败"随行打印。 */
        var rollbackToPrev = function (why) {
          console.warn('[Store] 切换账套失败，已回滚到「' + prevId + '」：' + why);
          self.state = prevState; self.bookId = prevId; setCurBookId(prevId);
          // 内存与磁盘指针一起回滚，保证重开仍进原账套
          commitBookMeta(prevId);
        };
        window.Storage.loadBook(id).then(function (txt) {
          if (!txt) { rollbackToPrev('账套文件为空或不存在'); return; }
          var res;
          try { res = JSON.parse(txt); } catch (e) { rollbackToPrev('账套文件不是合法 JSON：' + (e && e.message || e)); return; }
          var issues = self._bookDiskIssues(res);
          // 版本既不是本版本、也不是可迁移的 v5：不静默处理，回滚到原账套（与首次加载同一判据）
          if (issues.versionBad) {
            rollbackToPrev('目标账套版本(' + res.schemaVersion + ') 无法由本程序读取');
            return;
          }
          // 与首次加载同一判据：核心结构必须是数组（truthy 的对象/字符串会放坏文件过关）
          if (!issues.shapeBad) {
            // 与首次加载共用**同一条**迁移链路（快照 → 迁移 → 自检 → 落盘 → 回读）。
            // 此前这里只补一个版本号就完事，v5 老账套切过来会整体错 10000 倍。
            // 校验通过即视为「已采用目标账套」，指针照写：saved=false 还包含
            // 「升级快照失败 → 已用 v5 原数据顶屏」这种仍在使用该账套的场景，
            // 此时回滚到 prev 会违背既有语义（test_book_manage_e2e 锁定了它）。
            // 真正需要回滚的是上面的文件空 / 非法 JSON / 版本冲突 / 结构坏四类。
            return self._applyLoadedBookAndPersist(res, txt, id).then(function (saved) {
              commitBookMeta(id);
              return saved;
            });
          } else {
            rollbackToPrev('目标账套数据异常（缺 subjects/vouchers）');
          }
        }).catch(function (e) {
          rollbackToPrev('读取失败：' + (e && e.message || e));
        });
        return { ok: true };
      };
      // 若内存列表尚未含目标（可能首屏未刷新全），先刷新再判定
      if ((this._bookList || []).map(function (b) { return b.id; }).indexOf(id) < 0) {
        return this.refreshBookIndex().then(function () { return proceed(); });
      }
      return proceed();
    },

    // 删除账套（异步：必须先等真实文件删除完成、再重建索引，否则列表会因读盘竞态仍显示该账套）
    // 注意：此操作不再是"直接删除"，而是移入回收站 trash/，保留 7 天可还原。
    // 账套是一整个店的账，删除改为移入回收站（保留 7 天可还原），避免一次手滑造成不可逆损失。
    removeBook: function (id) {
      var self = this;
      // 【2026-09-22】原实现在此直接拒绝「删除当前账套」。现允许删除，理由：
      //   · 账套早已是「移入回收站、7 天内可还原」，并不存在不可逆风险；
      //   · 拒绝删除当前账套只会带来额外操作负担（想清掉手上这个账套，
      //     必须先切到别的账套再回来删）。
      //   ⚠ 代价是**必须做收尾**：删除后当前账套指针会悬空 —— 若放任不管，
      //     后续 persist / 自动备份会按这个已移入回收站的 id 继续写文件，
      //     等于把回收站里的账套又"复活"成当前账套。收尾见 _settleAfterRemovingCurrent。
      var wasCurrent = (this.bookId === id);
      // 以磁盘为准判定账套是否存在
      var ids = (this._bookList || []).map(function (b) { return b.id; });
      if (ids.indexOf(id) < 0) return Promise.resolve({ ok: false, msg: '账套不存在' });
      var name = '';
      (this._bookList || []).forEach(function (b) { if (b.id === id) name = b.name; });

      // 1) 移入回收站（trash/<id>__<ts>.json）
      var doDelete = function () {
        if (typeof window.Storage !== 'undefined' && window.Storage.trashBook) {
          return window.Storage.trashBook(id).catch(function (e) {
            console.warn('[removeBook] 移入回收站失败：' + (e && e.message || e));
            throw e; // 移入失败必须中断，否则用户以为删了、文件还在，列表会"复活"
          });
        }
        // 旧引擎无回收站能力时退回真删，保持向后兼容
        if (typeof window.Storage !== 'undefined') {
          return window.Storage.deleteBook(id).catch(function (e) {
            console.warn('[removeBook] 删除磁盘账套失败：' + (e && e.message || e));
          });
        }
        return Promise.resolve();
      };

      return doDelete().then(function () {
        // 2) 增量变更日志（审计追溯）：删除账套是跨账套生命周期事件，记入全局 changelog
        // （不写账套内 operationLogs——账套已移入回收站，写了也随文件消失；kis_audit 历史层冗余已废弃）。
        // 带 user（当前记账员），供「系统事件」视图展示操作人。
        try {
          if (typeof window.Storage !== 'undefined') {
            window.Storage.appendChangeLog({
              bookId: id, action: '删除账套', module: '账套', detail: '删除账套「' + name + '」',
              user: (self.state.company && self.state.company.bookkeeper) || '财务'
            }).catch(function () {});
          }
        } catch (e) {}
        /* 3) （2026-10-21 起无需清理）结账模板已随账套存进 state.settleTemplates，
              删账套即随文件消失；旧 localStorage 键已降级为只读迁移源，删除账套时不必再改写它。
              原先这里按 bookId 清理全局键的逻辑已移除 —— 那正是"两个真值源"的残留。 */
        // 4) 待主账本真正删完后重建索引，确保列表与磁盘一致
        return self.refreshBookIndex().then(function () {
          // 5) 若删的是「当前账套」，必须把当前账套指针移走（见下方方法说明）
          if (!wasCurrent) return { ok: true, name: name };
          return self._settleAfterRemovingCurrent(id, name);
        });
      });
    },

    // 删除「当前账套」后的收尾（仅由 removeBook 在删除成功后调用）
    //   ① 还有别的账套 → 切到第一个可用账套（switchBook 内部会落盘指针 + 刷新界面）
    //   ② 一个不剩   → 清空当前账套指针与内存状态，进入「无账套」态，
    //                  由刷新流程给出「新建账套 / 导入账套」引导
    // 不做的后果见 removeBook 顶部注释（指针悬空 → 已进回收站的账套被写活）。
    _settleAfterRemovingCurrent: function (removedId, name) {
      var self = this;
      var rest = (this._bookList || []).filter(function (b) { return b.id !== removedId; });
      if (rest.length) {
        var target = rest[0];
        return Promise.resolve(self.switchBook(target.id)).then(function (sr) {
          if (sr && sr.ok) return { ok: true, name: name, switchedTo: (target.name || target.id) };
          return {
            ok: false,
            msg: '已删除「' + name + '」，但切换到「' + (target.name || target.id) + '」失败：'
              + ((sr && sr.msg) || '未知原因')
          };
        });
      }
      // 无账套可切：清空指针与内存状态，交由刷新流程显示「新建 / 导入账套」引导。
      // ⚠ 必须连 state 一起换成空账套：只清 bookId 的话，界面会继续显示**已被删除的**那个
      //   账套的数据（科目、凭证、报表全都还是它的），用户会以为"删了怎么还在"，
      //   而且此后任何依赖 state 的统计都基于一个已不存在的账套。
      //   persist 里有 `if (!bid) return` 兜底，故换成空账套不会把数据写到空 id 上。
      self.bookId = '';
      self._invalidate();
      try { self.state = emptyState(); self.normalizeState(); self.ensureCashFlowFields(); } catch (e) { }
      try { setCurBookId(''); } catch (e) { }
      try {
        if (typeof window.Storage !== 'undefined' && window.Storage.writeMeta) {
          var meta = self._lastMeta || { last_book: null, disabled: {} };
          meta.last_book = null;
          self._lastMeta = meta;
          // writeMeta 内部已 catch、恒 resolved 为 {ok:false}，所以必须判返回值；
          // 原来的 .catch 是死代码（永远不触发），指针写失败会完全无声。
          window.Storage.writeMeta(meta).then(function (r) { metaWriteWarn(r, '账套指针'); });
        }
      } catch (e) { }
      if (typeof window.__refreshAll === 'function') window.__refreshAll();
      return { ok: true, name: name, noBook: true };
    },


    /* ===================== 科目 ===================== */
    subjects: function () {
      // 父/level 实算用的全量编码集（状态内的原始科目，不做自身递归）
      var rawList = this.state.subjects;
      var allBy = {};
      rawList.forEach(function (x) { allBy[String(x.code)] = 1; });
      function longestParent(code) {
        var c = String(code || ''), best = '';
        for (var L = c.length - 1; L > 0; L--) {
          var pre = c.slice(0, L);
          if (allBy[pre]) { best = pre; break; }
        }
        return best;
      }
      return this.state.subjects.slice().sort(function (a, b) {
        return a.code < b.code ? -1 : (a.code > b.code ? 1 : 0);
      }).map(function (s) {
        // level/parent 缺失时兜底：以「表内最长真前缀」实算，1 基（一级=1）。
        // 与 normalizeState 的存量校正同口径，任何奇数位/混长账套结果一致。
        if (typeof s.level !== 'number') {
          var p = longestParent(s.code);
          var cur = p, lvl = 1, guard = 0;
          while (cur && guard++ < 40) {
            lvl++;
            var pp = '';
            for (var L2 = cur.length - 1; L2 > 0; L2--) {
              var pre2 = cur.slice(0, L2);
              if (allBy[pre2]) { pp = pre2; break; }
            }
            cur = pp;
          }
          s.level = lvl;
        }
        if (typeof s.parent !== 'string') s.parent = longestParent(s.code);
        return s;
      });
    },
    subject: function (code) {
      return this.state.subjects.filter(function (s) { return s.code === code; })[0] || null;
    },
    // 科目层级缩进：所有科目相关页面（总账/余额表/科目设置/费用明细表）统一用这个函数。
    // 缩进单位 14px/level，只缩进名称列（编码列锚定不动）。
    // 用法：S.subjectIndentHTML(level) 返回 <span> 缩进占位 HTML，拼到名称前面。
    subjectIndentHTML: function (level) {
      var lv = Math.max(0, Math.floor(level) || 0);
      return '<span style="display:inline-block;width:' + (lv * 14) + 'px"></span>';
    },
    // 导出 XLSX 时的空格缩进（HTML  span 在 Excel 里无效，用空格模拟层级）。
    subjectIndentSpaces: function (level) {
      var lv = Math.max(0, Math.floor(level) || 0);
      var s = '';
      for (var i = 0; i < lv; i++) s += '  ';
      return s;
    },

    /* =========================
     * 树形折叠公共工具（科目设置/余额表/费用明细表/总账共用）
     * 状态语义统一：expanded = Set() — 存"已展开"的科目编码
     *   - 空 Set → 默认全收起（只露一级父科目）
     *   - Set.has(code) = true → 该科目已展开（可见其直接子级）
     *   - 祖先级联：祖先链上任一不在 expanded 中 → 子级隐藏
     * ========================= */

    // 直接父科目映射：在给定集合内取该编码的「最长真前缀」作为父。
    // 真实账套编码层级不规整（4 位、4+2=6 位、4+3=7 位、更深混合），
    // 不能用「固定去尾 2 位」推导（会把 1002001 的父错算成 10020）。
    subjectParentMap: function (subjects) {
      var subs = subjects || this.state.subjects || [];
      var byCode = {};
      subs.forEach(function (s) { byCode[String(s.code)] = 1; });
      var pm = {};
      subs.forEach(function (s) {
        var c = String(s.code), best = '';
        for (var L = c.length - 1; L > 0; L--) {
          var pre = c.slice(0, L);
          if (byCode[pre]) { best = pre; break; }
        }
        pm[c] = best;
      });
      return pm;
    },

    // 某编码是否可见：在展开 Set 中 OR 所有祖先都在展开 Set 中。
    // 祖先级联隐藏规则：父级不在 expanded 中 → 子级递归隐藏。
    subjectVisible: function (code, expanded, parentMap, expandAll) {
      if (expandAll) return true;
      if (expanded && expanded.has && expanded.has(code)) return true;
      var cur = String(code);
      var guard = 0;
      while (cur && guard++ < 40) {
        var p = parentMap[cur];
        if (!p) return true; // 一级科目，父为空，始终可见
        if (!expanded || !expanded.has(p)) return false; // 祖先没展开 → 隐藏
        cur = p;
      }
      return true;
    },

    // 展开/折叠箭头 HTML（统一用文字 ▶▼，打印友好）—— 全站树形三角的唯一出口
    // hasKids: 是否有子科目；isOpen: 当前展开态（true=▼展开 / false=▶收起）
    // 返回：<span> 可点击三角 HTML，或占位 span（叶节点）
    // 注：data-code 与 data-c 同时输出且同值 —— 各页点击委托读的属性名不统一
    // （科目表/科目余额表读 data-code，费用明细表读 data-c），只输出一个会导致
    // 另一处取不到 code（费用明细表点三角展不开）。二者同值，取哪个都对。
    subjectArrowHTML: function (code, hasKids, isOpen, extraCls) {
      if (!hasKids) return '<span class="subj-arrow-leaf"></span>';
      var cls = extraCls ? extraCls : 'subj-arrow';
      cls += isOpen ? '' : ' collapsed';
      var title = isOpen ? '收起下级科目' : '展开下级科目';
      /* tabindex/role/data-kb-activate：三角本身是 <span>，无它则键盘 Tab 不到
         （Enter/Space 由 app.js 的 TYKeyboard 全局激活委托转为 click）。
         这一处是「全站树形三角的唯一出口」，改这里即同时修好科目表 / 科目余额表 / 费用明细主报表三处。 */
      /* 字符不在这里写：▼/▶ 由 CSS 的「三角字符唯一来源」按 .collapsed 状态给 content
         （见 css/style.css 文末「展开折叠三角唯一规范」），JS 只负责状态与语义。 */
      return '<span class="' + cls + '" data-code="' + code + '" data-c="' + code + '" title="' + title + '"' +
        ' tabindex="0" role="button" data-kb-activate aria-expanded="' + (isOpen ? 'true' : 'false') + '"></span>';
    },
    // 科目编码 → 当前名称（显示层唯一入口）。
    // 口径：凭证/报表显示科目表实时名称，科目改名后历史单据显示同步更新；分录里存的 name 仅作兜底（科目已不存在时使用）。
    subjectName: function (code) {
      var s = this.subject(code);
      return s ? (s.name || '') : '';
    },
    // 一次性构建 code→name 映射：表格成百上千行时用 map 查名，
    // 避免逐行调用 subject()（线性 filter）造成渲染变慢。
    subjectNameMap: function () {
      var map = {};
      (this.state.subjects || []).forEach(function (s) { map[String(s.code)] = s.name || ''; });
      return map;
    },
    // 资金类科目（现金/银行）：库存现金1001、银行存款1002、其他货币资金1012 及其下级
    cashAccounts: function () {
      var prefix = ['1001', '1002', '1012'];
      return this.subjects().filter(function (s) {
        return prefix.some(function (p) { return s.code === p || s.code.indexOf(p) === 0; });
      });
    },
    addSubject: function (code, name, cls, extra) {
      code = String(code).trim();
      // 编码：前缀树体系（兼容 4 位、4+2、4+3/7 位、更深等真实账套）——
      // 一级 = 4 位（表内无父）；子科目 = 父编码 + 若干位数字，父取「表内存在的最长真前缀」。
      // 不再强制偶数位 / 固定每级 +2（旧式会把 7 位兄弟账的父子关系判断、新科目无法同长新增）。
      if (!/^\d{4,16}$/.test(code)) return { ok: false, msg: '科目编码须为 4-16 位数字' };
      if (this.subject(code)) return { ok: false, msg: '科目编码已存在' };
      var parentCode = '';
      for (var _L = code.length - 1; _L > 0; _L--) {
        var _pre = code.slice(0, _L);
        if (this.subject(_pre)) { parentCode = _pre; break; }
      }
      var parent = parentCode ? this.subject(parentCode) : null;
      if (code.length > 4 && !parent) {
        return { ok: false, msg: '父科目不存在：' + (parentCode || '编码前缀未在科目表内') };
      }
      var parentLv = parent && typeof parent.level === 'number' && parent.level > 0 ? parent.level : 1;
      var level = parent ? parentLv + 1 : 1;
      var cls2 = cls || (parent ? parent.cls : '');
      if (!ACCOUNT_CLASSES[cls2]) return { ok: false, msg: '科目类别无效' };
      var s = {
        code: code, name: name.trim(), cls: cls2, normal: ACCOUNT_CLASSES[cls2].normal,
        level: level, parent: parent ? parent.code : '',
        qty: false, unit: ''
      };
      if (extra) {
        if (extra.qty) { s.qty = true; s.unit = String(extra.unit || '').trim(); }
      }
      this.state.subjects.push(s);
      // 科目表变化会改变 rollCodes 上卷口径（新增子目会被父科目汇总），须作废总账缓存
      this._invalidate();
      this.persist();
      return { ok: true };
    },
    // 科目是否已被使用（含全部子科目）：存在期初余额 或 任一凭证分录引用，即视为已使用。
    // 用途：updateSubject 禁改已使用科目的类别/方向（同款限制，防呆 M5）。
    _subjectUsed: function (code) {
      var self = this;
      var prefix = String(code);
      var ob = this.state.openingBalances || {};
      if (Object.keys(ob).some(function (k) { return k === prefix || k.indexOf(prefix) === 0; })) return true;
      var codes = this.rollCodes(prefix); // 自身 + 全部末级子科目
      return (this.state.vouchers || []).some(function (v) {
        if (v.deleted === 'y') return false;
        return (v.entries || []).some(function (e) { return codes.indexOf(e.code) >= 0; });
      });
    },
    updateSubject: function (code, name, cls, extra) {
      var s = this.subject(code);
      if (!s) return { ok: false, msg: '科目不存在' };
      if (cls && cls !== s.cls && ACCOUNT_CLASSES[cls]) {
        // 防呆 M5：科目类别/方向是历史报表归类的依据，已使用后改动会使利润表归类、
        // 余额正常方向整体漂移（曾审计发现的隐性错账模式）。同款限制：禁改。
        if (this._subjectUsed(code)) {
          return { ok: false, msg: '科目「' + s.code + ' ' + (s.name || '') + '」已有凭证或期初余额，不允许修改科目类别（类别决定报表归类与余额方向）；如需调整请新增科目后将凭证改挂新科目，或先清理该科目期初与凭证' };
        }
        s.cls = cls; s.normal = ACCOUNT_CLASSES[cls].normal;
      }
      s.name = name.trim();
      if (extra) {
        s.qty = !!extra.qty;
        if (extra.unit !== undefined) s.unit = String(extra.unit || '').trim();
      }
      // 科目类别(cls)变更会改变报表归类与余额方向，须作废总账缓存
      this._invalidate();
      this.persist();
      return { ok: true };
    },

    // 删除科目（**仅限未使用**：无凭证引用、无期初余额）。
    // 【为什么不给「已使用」的科目删除】删除会让历史凭证的分录指向一个不存在的科目，账就断了，
    //   故一律拒绝 —— 这类科目必须留在账上（要退出使用时另作处理，不在本函数职责内）。
    // 【为什么连带下级是安全的】_subjectUsed 按编码前缀涵盖整棵子树（凭证与期初余额都查前缀），
    //   故「本科目未使用」⇒ 其全部下级必然也未使用，一并删除不会误删有效数据。
    removeSubject: function (code) {
      code = String(code || '').trim();
      var s = this.subject(code);
      if (!s) return { ok: false, msg: '科目不存在' };
      if (this._subjectUsed(code)) {
        return {
          ok: false,
          msg: '科目「' + s.code + ' ' + (s.name || '') + '」已有凭证或期初余额（含其下级科目），不允许删除 —— 删除会使历史凭证指向不存在的科目。'
        };
      }
      var self = this;
      // 自身 + 全部下级（indexOf === 0 已包含自身）
      var delCodes = {};
      this.state.subjects.forEach(function (x) {
        if (x && x.code.indexOf(code) === 0) delCodes[x.code] = 1;
      });
      var n = Object.keys(delCodes).length;
      this.state.subjects = this.state.subjects.filter(function (x) { return x && !delCodes[x.code]; });
      // 清理期初余额的残留键（全 0 键正常会被 setOpening 删除，导入账套可能带入）
      Object.keys(delCodes).forEach(function (c) { delete self.state.openingBalances[c]; });
      // 科目表变化会改变 rollCodes 上卷口径，须作废总账缓存
      this._invalidate();
      this.persist();
      return { ok: true, removed: n, code: code, name: s.name || '' };
    },

    /* ===================== 期初余额 =====================
     * 「财务初始余额」：科目表（编码/名称/方向/币别/年初余额/本年累计借/本年累计贷/期初余额/数量）。
     * 覆盖核心列：年初余额(yb)、本年累计借(ytdDr)、本年累计贷(ytdCr)、期初余额(dr/cr)。
     */
    opening: function (code) {
      var o = this.state.openingBalances[code];
      return o ? { dr: num(o.dr), cr: num(o.cr), yb: num(o.yb), ytdDr: num(o.ytdDr), ytdCr: num(o.ytdCr) }
               : { dr: 0, cr: 0, yb: 0, ytdDr: 0, ytdCr: 0 };
    },
    setOpening: function (code, dr, cr, yb, ytdDr, ytdCr) {
      dr = amt(dr); cr = amt(cr); yb = amt(yb); ytdDr = amt(ytdDr); ytdCr = amt(ytdCr);
      // 期初口径：科目有下级（子目）时，父级期初=自身+子目合计（rollCodes 上卷）。
      // 若父科目自身也录期初，会被重复计入，故「有子目的科目」禁止录入自身期初，期初须放末级子目。
      // 返回 { ok:false, msg } 让前端提示；等于全 0 清空不受此限制（清空是安全的）。
      var hasChild = this.childCodesOf(code).length > 0;
      if (hasChild && (dr !== 0 || cr !== 0 || yb !== 0 || ytdDr !== 0 || ytdCr !== 0)) {
        return { ok: false, msg: '科目「' + code + '」已有下级科目，期初须录入到末级明细科目（父科目余额自动汇总子目）' };
      }
      if (dr === 0 && cr === 0 && yb === 0 && ytdDr === 0 && ytdCr === 0) { delete this.state.openingBalances[code]; }
      else { this.state.openingBalances[code] = { dr: dr, cr: cr, yb: yb, ytdDr: ytdDr, ytdCr: ytdCr }; }
      // 期初是所有账簿/报表取数的基数，改动后必须作废总账记忆化缓存：
      // 否则同一次会话内「先看过报表、再改期初」会一直命中旧缓存，
      // 页面显示修改前的旧余额（数据已改但界面不变，且退出前不落盘则看似丢失）。
      this._invalidate();
      return { ok: true };
    },
    // 期初借贷平衡校验（按科目正常方向汇总）
    openingBalanceCheck: function () {
      var self = this, totalDr = 0, totalCr = 0;
      this.state.subjects.forEach(function (s) {
        var o = self.state.openingBalances[s.code];
        if (!o) return;
        if (s.normal === 'dr') totalDr += num(o.dr) - num(o.cr);
        else totalCr += num(o.cr) - num(o.dr);
      });
      // 与 voucherBalance 同口径：金额已是 0.0001 元整数，累加无误差（round2 保留，对元域入参仍归一 -0）。
      var drR = round2(totalDr), crR = round2(totalCr);
      return { dr: drR, cr: crR, balanced: round2(Math.abs(drR - crR)) === 0 };
    },

    /* ===================== 凭证 ===================== */
    nextVoucherNo: function (word, month) {
      word = word || this.state.param.voucherWord || '记';
      var max = 0;
      this.state.vouchers.forEach(function (v) {
        if (v.word === word && (!month || voucherMonth(v) === month)) {
          var n = parseInt(v.no, 10); if (!isNaN(n) && n > max) max = n;
        }
      });
      return max + 1;
    },
    // 计算凭证的稳定 id（word-no）。同一 word+no 出现多次时加 -N 后缀去重，
    // 与 ensureVoucherIds() 口径严格一致（两处必须同步，否则 id 会在重载后变化、引用失效）。
    // excludeId：计算「新凭证」id 时传入自身占位（此时该凭证尚未入数组，无需排除）。
    _calcVoucherId: function (word, no, month) {
      // 凭证号按「月」编号（每月从 1 起），因此 word-no 仅在同月内唯一：
      // 3月的「记-1」与4月的「记-1」是两张不同凭证，不可判为重号。
      // 故 id 必须含月份（word-no@YYYY-MM），否则跨月同号会被误加 -N 后缀，
      // 且 ensureVoucherIds 每次重载都会重排，id 反复变化导致引用失效。
      // 真实账套（添钰来客 371 张）存在 58 个跨月重复的 word-no，印证此问题真实存在。
      var base = (word || '记') + '-' + (no != null ? no : '') + '@' + (month || '');
      var count = 0;
      (this.state.vouchers || []).forEach(function (x) {
        var xb = (x.word || '记') + '-' + (x.no != null ? x.no : '') + '@' + voucherMonth(x);
        if (xb === base) count++;
      });
      return count > 0 ? (base + '-' + (count + 1)) : base;
    },
    /* 对外入口：分录金额是「元」（表单/Excel/外部导入），先定点化为内部整数再走统一落库。
       程序内部生成的凭证（结转损益/年结/折旧/工资/红字冲销/期末模板…）金额**已是内部整数**，
       它们直接调 _addVoucher 跳过这一步 —— 否则会被再乘 10000 倍。
       两者共用同一落库体（校验/取号/id/日志/落盘），避免两条实现漂移。 */
    addVoucher: function (v) {
      if (v && v.entries) v.entries.forEach(function (e) { e.dr = amt(e.dr); e.cr = amt(e.cr); });
      return this._addVoucher(v);
    },
    // 内部落库（金额已是定点整数，不再转换）：见 addVoucher 说明
    _addVoucher: function (v) {
      // v: { word, no, date, attach, summary, entries:[{code,name,summary,dr,cr,cashActivity?}] }
      // 借贷平衡校验：任何路径（导入/接口/脚本）写入的凭证都必须平衡，避免脏数据入总账。
      // 判平口径 = 分（centBalanced）：<1 分的 4 位小数残差不算不平 —— 否则编辑这类导入凭证时
      // 会以"借贷不平衡"被拒，用户明明只想改个摘要却无路可走（见 AMT_CENT）。
      var bal = this.voucherBalance(v.entries);
      if (!bal.centBalanced) {
        return { ok: false, msg: '借贷不平衡，无法保存（借 ' + round2(bal.dr) + ' / 贷 ' + bal.cr + '）' };
      }
      // 期间三道闸门：已结账 / 启用月前 / 未来月
      var _month = voucherMonth(v);
      var _sm = (this.state.company && this.state.company.startMonth) || '';
      var _cur = fmtDate(new Date()).slice(0, 7);
      if (this.isPeriodClosed(_month))
        return { ok: false, msg: '该凭证所在月份（' + _month + '）已结账，不可新增' };
      if (_sm && _month < _sm)
        return { ok: false, msg: '凭证日期（' + _month + '）早于账套启用期间（' + _sm + '），请改录期初余额' };
      if (_month > _cur)
        return { ok: false, msg: '凭证日期（' + _month + '）不能晚于当前月份（' + _cur + '）' };

      v.word = v.word || this.state.param.voucherWord || '记';
      // 凭证号自动生成：若用户未显式指定 no，则用 nextVoucherNo 取最大号+1；
      // 若唯一性校验失败（并发/导入批量场景），自动重试最多 3 次再报错，
      // 避免用户已填好的分录数据因撞号被整批作废。用户显式指定 no 时不自动重试。
      var _userSpecifiedNo = (v.no != null);
      if (!_userSpecifiedNo) v.no = this.nextVoucherNo(v.word, _month);
      var _retryCount = 0;
      while (true) {
        var _dup = (this.state.vouchers || []).filter(function (x) {
          return (x.word || '记') === v.word
            && String(x.no) === String(v.no) && voucherMonth(x) === _month;
        });
        if (!_dup.length) break;
        if (_userSpecifiedNo || _retryCount >= 3) {
          return { ok: false, msg: '同月同凭证字下已存在字号 ' + v.word + '-' + v.no + ' 的凭证，请修改凭证号' };
        }
        _retryCount++;
        v.no = this.nextVoucherNo(v.word, _month); // 撞号后重新取下一个
      }
      // 凭证 id 必须与 ensureVoucherIds() 的口径完全一致（word-no，重复则加 -N 后缀），
      // 否则「新增时用 V+时间戳、账套重新加载时被改成 word-no」会让 id 变化，
      // 导致原始凭证/固定资产等按 voucherId 记录的引用全部失效
      // （体现为：刷新后引用对不上号，对应业务单据保护失效）。
      v.id = this._calcVoucherId(v.word, v.no, voucherMonth(v));
      // 记录制单人
      if (!v.maker) v.maker = (this.state.company && this.state.company.bookkeeper) || '财务';
      this.state.vouchers.push(v);
      this._invalidate(); // 凭证变化，作废取数缓存（否则后续查询会命中旧值）
      this.persist();
      this.addLog('新增凭证', v.word + '-' + v.no + ' ' + (v.summary || ''), '凭证',
        null, null, v.word + '-' + v.no + (v.summary ? ' ' + v.summary : ''),
        { id: v.id, action_type: 'create', target_name: v.word + '-' + v.no, result: 'success' });
      return v;
    },
    // ============ 日常凭证模板（按账套，常用业务结构） ============
    // 模板只存科目/摘要/方向（不含金额——套用后现场填），entries: [{code,name,summary,side}]
    vchTemplates: function () {
      return this.state.vchTemplates || [];
    },
    saveVchTemplate: function (name, entries) {
      var list = entries || [];
      if (!list.length) return { ok: false, msg: '当前没有可保存的分录' };
      var tpl = {
        id: 'T' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: (String(name || '').trim() || '常用业务'),
        entries: list.map(function (e) {
          var item = { code: e.code || '', name: e.name || '', summary: e.summary || '' };
          var dr = Number(e.dr) || 0, cr = Number(e.cr) || 0;
          if (dr > 0) item.dr = dr; else if (cr > 0) item.cr = cr;
          return item;
        }),
        createdAt: new Date().toISOString()
      };
      if (!tpl.entries.some(function (e) { return e.code; })) return { ok: false, msg: '模板至少需要一条带科目的分录' };
      this.state.vchTemplates = this.state.vchTemplates || [];
      this.state.vchTemplates.push(tpl);
      // 同步到结账凭证模板：**只写账套**（2026-10-21 起账套是唯一权威）。
      // 旧实现在这里双写 localStorage —— 那个键是全局单键，换安装标识 / 换电脑即失效，
      // 造成"有的模板扛过换账套、有的丢"的分裂行为；现统一以账套为准。
      try {
        var _settleEntry = {
          id: 'vch_' + tpl.id,          // 前缀区分系统模板（profit/dep/vat...）
          name: tpl.name,
          enabled: false,
          custom: true,
          summary: tpl.summary || '',
          word: this.state.param && this.state.param.voucherWord || '记',
          template: tpl.entries.map(function (e) {
            return {
              summary: e.summary || '',
              code: e.code || '',
              name: e.name || '',
              dc: Number(e.dr) > 0 ? 'D' : (Number(e.cr) > 0 ? 'C' : 'D'),
              dr: Number(e.dr) || 0,
              cr: Number(e.cr) || 0,
              amount: Number(e.dr) || Number(e.cr) || 0
            };
          }),
          hasEntries: tpl.entries.length > 0,
          fromVchTpl: true,
          vchTplId: tpl.id,
          bookId: this.bookId   // 跟随当前账套：金额模板绝不能跨账套串台
        };
        this.state.settleTemplates = this.state.settleTemplates || [];
        var existing = this.state.settleTemplates.filter(function(s){ return !(s.fromVchTpl && s.vchTplId === tpl.id); });
        existing.push(_settleEntry);
        this.state.settleTemplates = existing;
        this.state._settleTplMigrated = true;   // 账套里已有模板记录：不必再从旧 localStorage 迁移
      } catch (_) { /* 不应阻断主流程 */ }
      this.persist();
      return { ok: true, tpl: tpl };
    },
    removeVchTemplate: function (id) {
      var arr = this.state.vchTemplates || [];
      var idx = -1;
      arr.forEach(function (t, i) { if (t.id === id) idx = i; });
      if (idx < 0) return { ok: false, msg: '模板不存在' };
      arr.splice(idx, 1);
      // 同步删除结账凭证模板里对应的条目（vchTplId 匹配）
      // 【只清账套即可】2026-10-21 起模板定义以 state.settleTemplates 为唯一权威，
      // localStorage 旧键已降级为只读迁移源，不再需要同步删除（也不应再写它）。
      if (Array.isArray(this.state.settleTemplates)) {
        this.state.settleTemplates = this.state.settleTemplates.filter(function (s) {
          return !(s.fromVchTpl && s.vchTplId === id);
        });
      }
      this.persist();
      return { ok: true };
    },
    updateVoucher: function (id, v) {
      var idx = -1;
      this.state.vouchers.forEach(function (x, i) { if (x.id === id) idx = i; });
      if (idx < 0) return { ok: false, msg: '凭证不存在' };
      if (this.state.vouchers[idx].deleted === 'y') return { ok: false, msg: '凭证已删除，请先还原再修改' };
      // 红字冲销是「原凭证 ⇄ 红字凭证」只读镜像：一侧改了另一侧就对不上，故两侧都锁编辑。
      // 解锁出口【只有一个方向】——删除红字凭证（见 removeVoucher），链条必然终止，不会互锁。
      if (this.state.vouchers[idx].reverses) {
        return { ok: false, msg: '红字冲销凭证不可修改。如需更正，请先删除本红字凭证，再修改原凭证。' };
      }
      var _rvUpd = this._liveReverseOf(id);
      if (_rvUpd) {
        return { ok: false, msg: '该凭证已被「' + (_rvUpd.word || '记') + '-' + _rvUpd.no + '」红字冲销，不可修改；请先删除该红字凭证。' };
      }
      // 借贷平衡校验（与 addVoucher 口径完全一致）：修改也不能改成不平衡
      // 判平口径 = 分（centBalanced），与自检/结账同一口径；<1 分残差见 AMT_CENT
      var bal = this.voucherBalance(v.entries);
      if (!bal.centBalanced) {
        return { ok: false, msg: '借贷不平衡，无法保存（借 ' + round2(bal.dr) + ' / 贷 ' + round2(bal.cr) + '）' };
      }
      if (this.isPeriodClosed(voucherMonth(this.state.vouchers[idx])))
        return { ok: false, msg: '该凭证所在月份已结账，不可修改' };
      // 凭证字号唯一性校验（编辑场景）：仅当用户实际改变了字/号/月份时才校验，
      // 避免历史遗留重复凭证编辑自身不改号时被误拦截。
      var _old = this.state.vouchers[idx];
      var _oWord = _old.word || '记';
      var _oNo = _old.no;
      var _oMonth = voucherMonth(_old);
      var _tWord = v.word || _oWord;
      var _tNo = v.no != null ? v.no : _oNo;
      var _tMonth = voucherMonth({ date: v.date || _old.date });
      // 编辑场景下目标月份也要过三道闸门：结账 / 启用月前 / 未来月
      var _sm = (this.state.company && this.state.company.startMonth) || '';
      var _cur = fmtDate(new Date()).slice(0, 7);
      if (this.isPeriodClosed(_tMonth))
        return { ok: false, msg: '凭证目标月份（' + _tMonth + '）已结账，不可修改' };
      if (_sm && _tMonth < _sm)
        return { ok: false, msg: '凭证日期（' + _tMonth + '）早于账套启用期间（' + _sm + '）' };
      if (_tMonth > _cur)
        return { ok: false, msg: '凭证日期（' + _tMonth + '）不能晚于当前月份（' + _cur + '）' };

      var _selfId = _old.id;
      // 凭证归属月份不可修改（会计通用规则）：如需调整期间，请删除后在正确月份重新录入。
      // 原因：凭证号、id（含月份后缀）、引用关系（固定资产/工资/原始凭证）都跟月份绑定，改月份会断审计链条。
      if (_tMonth !== _oMonth) return { ok: false, msg: '凭证归属月份不可修改。如需调整期间，请删除后在正确月份重新录入。' };
      var _changed = (_tWord !== _oWord) || (String(_tNo) !== String(_oNo));
      if (_changed) {
        var _dupEdit = (this.state.vouchers || []).filter(function (x) {
          return x.id !== _selfId
            && (x.word || '记') === _tWord && String(x.no) === String(_tNo)
            && voucherMonth(x) === _tMonth;
        });
        if (_dupEdit.length) {
          return { ok: false, msg: '同月同凭证字下已存在字号 ' + _tWord + '-' + _tNo + ' 的凭证，请修改凭证号' };
        }
      }
      // 审计留痕：先快照修改前值，再应用修改
      var _oldVoucher = this.state.vouchers[idx];
      var before = _oldVoucher.word + '-' + _oldVoucher.no + ' ' + (_oldVoucher.summary || '');
      // 分录级快照：记录修改前后借贷合计，便于审计追查"改了多少"
      var oldDr = round2(_oldVoucher.entries.reduce(function (s, e) { return s + num(e.dr); }, 0));
      var oldCr = round2(_oldVoucher.entries.reduce(function (s, e) { return s + num(e.cr); }, 0));
      v.entries.forEach(function (e) { e.dr = amt(e.dr); e.cr = amt(e.cr); });
      var newDr = round2(v.entries.reduce(function (s, e) { return s + num(e.dr); }, 0));
      var newCr = round2(v.entries.reduce(function (s, e) { return s + num(e.cr); }, 0));
      this.state.vouchers[idx] = Object.assign(this.state.vouchers[idx], v, { id: id });
      this._invalidate(); // 凭证变化，作废取数缓存
      this.persist();
      var after = this.state.vouchers[idx].word + '-' + this.state.vouchers[idx].no + ' ' + (this.state.vouchers[idx].summary || '');
      this.addLog('修改凭证', after, '凭证',
        null, before, after,
        { id: id, action_type: 'update', target_name: this.state.vouchers[idx].word + '-' + this.state.vouchers[idx].no, result: 'success',
          beforeDr: oldDr, beforeCr: oldCr, afterDr: newDr, afterCr: newCr,
          beforeEntries: _oldVoucher.entries.length, afterEntries: v.entries.length });
      return { ok: true };
    },
    getVoucher: function (id) {
      // 软删除过滤：默认排除 deleted==='y'；UI 回收站入口通过 getVoucherIncludeDeleted 显式查
      return this.state.vouchers.filter(function (x) { return x.id === id && x.deleted !== 'y'; })[0] || null;
    },
    // 显式查已软删凭证（回收站 UI 用），不对外公开
    getVoucherIncludeDeleted: function (id) {
      return this.state.vouchers.filter(function (x) { return x.id === id; })[0] || null;
    },
    // 凭证被哪些业务单据引用（按 id 或凭证号匹配），返回引用来源名称数组；无引用返回空数组
    /* ---------- 折旧凭证 ⇄ 固定资产卡片 联动回滚（2026-09-18） ----------
     * 【2026-11-03 现状】人工入口已禁止删除业务凭证（见 _assetVoucherGuard），本函数与
     * _revertAssetClean 现在**只服务系统内部作废**（重新计提 / 取消清理），调用点必然带 opts.system。
     * 计划中的第三步会把这套「从凭证反推」的逻辑整体删除，改由业务入口直给上下文。
     * 背景（实测事故）：计提折旧会更新卡片（accumDepr += 本期、periodUsed++、deprMonth = 本月），
     * 但删除折旧凭证原先只把凭证软删，卡片累计折旧**没有回滚** —— 于是卡片比总账永久多一期折旧
     * （实测：卡片 130,520.13 vs 总账 119,653.50，差额 10,866.63 恰好一期），
     * 固定资产页随即弹出「卡片与总账不符」告警。
     * 现改为：删除折旧凭证前，把引用它的卡片按「本期折旧额」回滚，并把快照挂到凭证上
     *      （v.deprReverted）；还原凭证时按快照精确加回 —— 删除/还原双向可逆。
     * 定位依据：fa.deprVoucher === 凭证号（计提时单点写入，不依赖凭证 kind，外部导入凭证同样适用）。
     * 金额校验：回滚总额与凭证内「累计折旧贷方合计」不符时，差额并入最后一张卡片，保证账实严格一致。 */
    /* 从凭证分录反推「本期各卡实提额」快照（deprLines）。
     * 用在两处：① 2026-11-02 之前生成的旧折旧凭证没有 deprLines，删除/重新计提时靠它精确回滚；
     *           ② 「重新计提」要作废旧凭证时，老凭证也必须有快照才能精确撤销。
     * 分录形态由 depreciateMonth 固定：借 折旧费用（摘要「计提折旧-<资产名>」）/ 贷 累计折旧。
     * 【校验】反推合计必须等于凭证的「累计折旧贷方合计」，否则说明摘要被改过/卡片已删/分录不是
     * 本系统生成 —— 返回 null 让调用方退回旧逻辑。宁可承认算不准，也不要算错了还当成精确值。 */
    _deprLinesFromVoucher: function (v) {
      if (!v) return null;
      var self = this;
      var m = this._accDeprMatcher();
      var vchTotal = 0;
      (v.entries || []).forEach(function (e) { if (m.test(e)) vchTotal += num(e.cr); });
      vchTotal = round2(vchTotal);
      var PREFIX = '计提折旧-';
      var picked = [];
      var used = {};
      (v.entries || []).forEach(function (e) {
        if (!(num(e.dr) > 0)) return;
        var s = String(e.summary || '');
        if (s.indexOf(PREFIX) !== 0) return;
        var name = s.slice(PREFIX.length).trim();
        var fa = (self.state.fixedAssets || []).filter(function (f) {
          return !used[f.id] && String(f.name || '').trim() === name;
        })[0];
        if (!fa) return;
        used[fa.id] = 1;
        picked.push({ id: fa.id, amt: round2(num(e.dr)) });
      });
      if (!picked.length) return null;
      var sum = 0;
      picked.forEach(function (l) { sum += l.amt; });
      if (vchTotal > 0 && round2(sum) !== vchTotal) return null;
      return picked;
    },
    _revertAssetDepr: function (v) {
      /* 【2026-11-02】优先按「计提时挂在凭证上的实提额快照」精确回滚（见 _revertAssetDeprByLines）。
       * 旧逻辑（下方）用「记-N 字号匹配 + assetMonthlyDepr 现场重算」，有三个实测缺陷：
       *   ① 凭证号按月重编，跨月同号无法区分（删 1 月的记-1 会命中 2 月的记-1）；
       *   ② 卡片只存最后一张凭证号，删中间某一期根本匹配不上 → 不回滚；
       *   ③ 末月提满后 assetMonthlyDepr 返回 0（remainingMonths=0）→ 该卡漏回滚，
       *      差额又被「并入最后一张卡」扣到别的卡上（实测 4,251.11 从电视机挪到客房餐厅用品）。
       * 老凭证（导入账套、本次改动之前生成的）没有 deprLines，继续走旧逻辑，行为不变。 */
      /* 【2026-11-03】老凭证先尝试从分录反推快照（见 _deprLinesFromVoucher）。
       * 推得出来就地补齐，后续回滚/还原/重新计提全部走精确路径；推不出来才退回旧逻辑。 */
      if (!v.deprLines || !v.deprLines.length) {
        var guessed = this._deprLinesFromVoucher(v);
        if (guessed) v.deprLines = guessed;
      }
      if (v.deprLines && v.deprLines.length) return this._revertAssetDeprByLines(v);
      var self = this;
      var vno = (v.word || '') + '-' + (v.no != null ? v.no : '');
      var month = voucherMonth(v);
      var depSubj = this.subjectRole('ACC_DEPR');
      var depCode = depSubj ? String(depSubj.code) : '';
      var vchTotal = 0;
      (v.entries || []).forEach(function (e) {
        if (num(e.cr) > 0 && depCode && String(e.code) === depCode) vchTotal += num(e.cr);
      });
      var lines = [];
      (this.state.fixedAssets || []).forEach(function (fa) {
        if (!fa.deprVoucher || fa.deprVoucher !== vno) return;
        var amt = round2(self.assetMonthlyDepr(fa));
        if (amt <= 0) return;
        lines.push({ fa: fa, amt: amt });
      });
      if (!lines.length) return null;
      var sum = 0;
      lines.forEach(function (l) { sum += l.amt; });
      sum = round2(sum);
      // 末尾月补足、历史脏数据会让单卡月折旧额与凭证金额差几分钱 —— 差额并入最后一张卡片对齐
      if (vchTotal > 0 && sum !== vchTotal) {
        var last = lines[lines.length - 1];
        var fixed = round2(last.amt + (vchTotal - sum));
        last.amt = fixed > 0 ? fixed : 0;
      }
      var snaps = [];
      lines.forEach(function (l) {
        if (l.amt <= 0) return;
        var fa = l.fa;
        snaps.push({ id: fa.id, code: fa.code, name: fa.name, amt: l.amt,
          anchor: fa.deprMonth || '', vno: vno });
        fa.accumDepr = Math.max(0, round2(num(fa.accumDepr) - l.amt));
        fa.accumDeprBegin = fa.accumDepr;
        fa.periodUsed = Math.max(0, num(fa.periodUsed || 0) - 1);
        fa.yearDepr = Math.max(0, round2(num(fa.yearDepr || 0) - l.amt));
        fa.netValueEnd = Math.max(0, round2(num(fa.original) - num(fa.accumDepr) - num(fa.impairment)));
        fa.netValueBegin = fa.netValueEnd;
        delete fa.deprVoucher;
        // 锚点回退：清除显式锚点，交回「购置月 + 已折旧期间数」推导（periodUsed 已在上方减 1，
        // 推导结果天然落在上一期）。切勿硬写 prevMonth(month)：外部导入卡本来就
        // 不带 deprMonth，靠推导定位锚点；硬塞一个显式值会与推导打架，实测让卡片与总账差一期
        // （2026-09-18 告警的收尾残留正是此因）。无购置日的卡推导不出，才退回显式回退一月。
        if (month && fa.deprMonth && String(fa.deprMonth) === String(month)) {
          if (fa.acqDate) delete fa.deprMonth;
          else fa.deprMonth = prevMonth(month);
        }
      });
      return snaps.length ? snaps : null;
    },
    /* 按凭证上的实提额快照（v.deprLines = [{id, amt}]）精确回滚卡片。
     * 与旧逻辑的区别：卡片定位用「卡片 id」（不看凭证号，故跨月同号/删中间期都不受影响），
     * 金额用「当时实际计提额」（不再现场重算，故末月补足、卡片中途改过数据也精确）。
     * 快照里的 amt 是定点整数（与 entries 同域）；deprReverted 由 removeVoucher 挂回凭证，
     * 供还原时按同一金额加回 —— 删除/还原双向严格对称。 */
    _revertAssetDeprByLines: function (v) {
      var self = this;
      var vno = (v.word || '') + '-' + (v.no != null ? v.no : '');
      var month = voucherMonth(v);
      var snaps = [];
      (v.deprLines || []).forEach(function (l) {
        if (!l || l.id == null) return;
        var fa = (self.state.fixedAssets || []).filter(function (x) { return x.id === l.id; })[0];
        if (!fa) return;                      // 卡片已被删除/清理：无可回滚
        var amt = round2(num(l.amt));
        if (amt <= 0) return;
        snaps.push({ id: fa.id, code: fa.code, name: fa.name, amt: amt,
          anchor: fa.deprMonth || '', vno: vno, vid: fa.deprVoucherId || '' });
        fa.accumDepr = Math.max(0, round2(num(fa.accumDepr) - amt));
        fa.accumDeprBegin = fa.accumDepr;
        fa.periodUsed = Math.max(0, num(fa.periodUsed || 0) - 1);
        fa.yearDepr = Math.max(0, round2(num(fa.yearDepr || 0) - amt));
        fa.netValueEnd = Math.max(0, round2(num(fa.original) - num(fa.accumDepr) - num(fa.impairment)));
        fa.netValueBegin = fa.netValueEnd;
        // 引用清理必须按【凭证 id】判断：按字号判断会在跨月同号时把另一期的引用也清掉
        // （实测删 10 月「记-1」把指向 11 月「记-1」的引用清空）。deprVoucher 一并兜底清理。
        if (fa.deprVoucherId === v.id) delete fa.deprVoucherId;
        if (fa.deprVoucher === vno && !fa.deprVoucherId) delete fa.deprVoucher;
        /* 锚点回退：仅当卡片的计提月正是被删的这一期才回退，删中间期不动锚点（与旧逻辑一致）。
         * 【2026-11-04】优先退回快照里的 anchorBefore（= 计提前的锚点月，有对齐时为对齐基准月）。
         * 原写法一律 delete deprMonth 交回「acqDate + periodUsed」推导，而那正是当初引入显式
         * 锚点的原因 —— 两者可以差好几期。实测：卡片 acqDate 2024-08 / periodUsed 21 /
         * deprMonth 2026-06，对齐到 2026-09 后计提 2026-10，再删这张凭证 →
         * 锚点落到 2026-08（应回到 2026-09），报表 2026-09 累计折旧虚增 1,000。
         * 老凭证没有 anchorBefore → 保持原行为。 */
        if (month && fa.deprMonth && String(fa.deprMonth) === String(month)) {
          if (l.anchorBefore) fa.deprMonth = String(l.anchorBefore);
          else if (fa.acqDate) delete fa.deprMonth;
          else fa.deprMonth = prevMonth(month);
        }
      });
      return snaps.length ? snaps : null;
    },
    // 还原凭证时按删除时留下的快照把卡片折旧加回（与 _revertAssetDepr 严格对称）
    _restoreAssetDepr: function (snaps) {
      if (!snaps || !snaps.length) return;
      var self = this;
      snaps.forEach(function (s) {
        var fa = (self.state.fixedAssets || []).filter(function (x) { return x.id === s.id; })[0];
        if (!fa) return;
        fa.accumDepr = round2(num(fa.accumDepr) + num(s.amt));
        fa.accumDeprBegin = fa.accumDepr;
        fa.periodUsed = num(fa.periodUsed || 0) + 1;
        fa.yearDepr = round2(num(fa.yearDepr || 0) + num(s.amt));
        fa.netValueEnd = Math.max(0, round2(num(fa.original) - num(fa.accumDepr) - num(fa.impairment)));
        fa.netValueBegin = fa.netValueEnd;
        if (s.anchor) fa.deprMonth = s.anchor;
        if (s.vno) fa.deprVoucher = s.vno;
        // 2026-11-02：连同「含月份的凭证 id」一起恢复，否则删除→还原后卡片失去精确引用，
        // 下次再删同一张凭证又退回按字号匹配（跨月同号会误清引用）。
        if (s.vid) fa.deprVoucherId = s.vid;
      });
    },
    /* ---------- 清理凭证 ⇄ 固定资产卡片 联动回退（2026-09-18） ----------
     * 与折旧凭证同一套设计（见 _revertAssetDepr），规范依据同为「账实相符」：
     * 删除清理凭证 = 撤销该资产的处置业务 → 卡片必须回到「正常」状态、恢复可计提，
     * 否则卡片显示已处置、账上固定资产却还在，账实不符。
     * 同时解开原有死锁：
     *   删清理凭证 → 提示「请先解除关联」；取消清理 → 提示「请先删除清理凭证」—— 互相锁死无解。
     * 只回退 status / cleanPeriod / cleanVoucher 三个字段：
     *   - periodUsed（已折旧期间数）不动：清理本身不改变已折旧期间数；
     *   - 清理期间及之后漏提的折旧**不自动补提**：是否补提属会计政策判断，软件不擅自替会计决定。 */
    _revertAssetClean: function (v) {
      var vno = (v.word || '') + '-' + (v.no != null ? v.no : '');
      var month = voucherMonth(v);
      var snaps = [];
      /* 【2026-11-02】卡片定位：**凭证 id 优先，字号 + 清理期间月份兜底**。
       * 原实现只比 fa.cleanVoucher === vno，而凭证号按月从 记-1 重编（_calcVoucherId 注释已写明）：
       *   实测 甲 2026-01 清理（记-1）、乙 2026-03 清理（记-1），删乙的凭证会把甲一起改回「正常」，
       *   而甲的清理凭证仍在账上 —— 账实不符。与 _revertAssetDepr 是同一类缺陷，这里一并收口。 */
      var byId = (this.state.fixedAssets || []).filter(function (fa) {
        return fa.cleanVoucherId && fa.cleanVoucherId === v.id;
      });
      var targets = byId.length ? byId : (this.state.fixedAssets || []).filter(function (fa) {
        if (!fa.cleanVoucher || fa.cleanVoucher !== vno) return false;
        if (fa.cleanVoucherId && fa.cleanVoucherId !== v.id) return false;   // 已带 id 但指向别的凭证 → 不碰
        // 老数据（无 id）：再卡一道「清理期间 == 凭证所属月份」，杜绝跨月同号误伤；
        // cleanPeriod 缺失的历史脏数据退回纯字号匹配（与旧行为一致，不额外制造不可操作的状态）。
        if (fa.cleanPeriod && month) return String(fa.cleanPeriod) === String(month);
        return true;
      });
      targets.forEach(function (fa) {
        snaps.push({ id: fa.id, code: fa.code, name: fa.name,
          status: fa.status || '正常', cleanPeriod: fa.cleanPeriod || '', vno: vno,
          vid: fa.cleanVoucherId || '' });
        fa.status = '正常';
        fa.cleanPeriod = '';
        delete fa.cleanVoucher;
        if (fa.cleanVoucherId === v.id) delete fa.cleanVoucherId;
      });
      return snaps.length ? snaps : null;
    },
    // 还原凭证时按快照把卡片清理状态加回（与 _revertAssetClean 严格对称）
    _restoreAssetClean: function (snaps) {
      if (!snaps || !snaps.length) return;
      var self = this;
      snaps.forEach(function (s) {
        var fa = (self.state.fixedAssets || []).filter(function (x) { return x.id === s.id; })[0];
        if (!fa) return;
        if (s.status) fa.status = s.status;
        if (s.cleanPeriod) fa.cleanPeriod = s.cleanPeriod;
        if (s.vno) fa.cleanVoucher = s.vno;
        // 2026-11-02：连同「含月份的凭证 id」一起恢复，删除↔还原双向对称
        if (s.vid) fa.cleanVoucherId = s.vid;
      });
    },
    /* ---------- 业务凭证识别（单点，2026-11-03） ----------
     * 【产品规则】由业务模块自动生成的凭证，不允许在凭证页手工删除/还原 ——
     * 「删凭证」这个动作本身不带业务语义，系统只能事后从凭证反推「当初发生了什么」；
     * 反推不全就只能继续打补丁（本文件 2401-2577 那套 _revertAsset* 正是这么长出来的）。
     * 正确形态是业务侧撤销（重新计提 / 取消清理 / 重新结转），由系统内部作废旧凭证。
     * 故 removeVoucher / restoreVoucher 增加 opts.system 标记：
     *   带标记 = 系统内部重算，放行；不带 = 人工入口，一律拒绝并给出业务出口。
     *
     * 判据（任一命中即业务凭证）：
     *   ① 被固定资产卡片引用（含 2026-11-02 之前的「字号 + 月份」老数据）
     *   ② kind 属期末类，且该类已有「重新生成」出口（DEPR / CARRY_PL / CARRY_YE / PROFIT_DIST）
     *   ③ 外部导入的折旧凭证：无 maker、有 preparer，且分录含「贷 累计折旧」
     *      —— 导入凭证既无 kind 也无卡片引用，只能靠这个特征识别；又不能只凭「含贷累计折旧」，
     *         否则会误拦用户手工录入的折旧凭证。
     *   ④ 带 businessDeleted 标记（历史「业务作废」凭证，回收站迁移时写入）
     * 【未纳入】CARRY_COST（结转销售成本）：该功能已于 2026-11-03 整体下线（无生成入口、
     *   无业务对象可回滚），历史账套里的这类凭证按普通凭证处理，允许删除。 */
    _assetRefOf: function (v) {
      if (!v) return null;
      var vno = (v.word || '记') + '-' + (v.no != null ? v.no : '');
      var vmon = voucherMonth(v);
      var assets = this.state.fixedAssets || [];
      function find(idField, noField, monField, kind) {
        var hit = null;
        assets.some(function (f) {
          if (f[idField]) {
            if (f[idField] !== v.id) return false;
            hit = { kind: kind, fa: f };
            return true;
          }
          if (f[noField] !== vno) return false;
          if (f[monField] && String(f[monField]) !== vmon) return false;
          hit = { kind: kind, fa: f };
          return true;
        });
        return hit;
      }
      return find('deprVoucherId', 'deprVoucher', 'deprMonth', 'depr')
        || find('cleanVoucherId', 'cleanVoucher', 'cleanPeriod', 'clean');
    },
    // 外部账套导入的凭证：只有 preparer、没有 maker（实测添钰来客 2026：1047 张全部如此）。
    // _addVoucher 必然写 maker（见本文件「记录制单人」），故本判据不会误伤本系统录入的凭证。
    _isImportVoucher: function (v) {
      return !!(v && !v.maker && v.preparer);
    },
    // 业务凭证守卫：返回 { label, hint } 或 null。人工删除/还原入口据此拒绝并给出口。
    _assetVoucherGuard: function (v) {
      if (!v) return null;
      if (v.businessDeleted === 'y') {
        return { label: '业务作废凭证', hint: '该凭证已由业务模块作废，不可手工恢复；如需恢复请到该业务的入口重新生成。' };
      }
      var ref = this._assetRefOf(v);
      if (ref) {
        var isDepr = ref.kind === 'depr';
        return {
          label: isDepr ? '固定资产折旧' : '固定资产清理',
          hint: isDepr
            ? '请到「固定资产 → 计提折旧」对该期间重新计提（会先作废本凭证、再按最新卡片数据重算）'
            : '请到「固定资产」对该卡片执行「取消清理」，系统会同时作废这张凭证'
        };
      }
      var K = this.VOUCHER_KINDS || {};
      var LABEL = {}, WHERE = {};
      LABEL[K.DEPR] = '计提折旧'; WHERE[K.DEPR] = '「固定资产 → 计提折旧」重新计提';
      LABEL[K.CARRY_PL] = '结转损益'; WHERE[K.CARRY_PL] = '「结账 → 期末处理 → 结转损益」重新结转';
      LABEL[K.CARRY_YE] = '结转本年利润'; WHERE[K.CARRY_YE] = '「结账 → 期末处理 → 结转本年利润」重新结转';
      LABEL[K.PROFIT_DIST] = '利润分配'; WHERE[K.PROFIT_DIST] = '「结账 → 期末处理 → 利润分配」重新分配';
      if (v.kind && LABEL[v.kind]) {
        return { label: LABEL[v.kind], hint: '请到' + WHERE[v.kind] + '（会先作废旧凭证、再按最新数据重算）' };
      }
      if (this._isImportVoucher(v) && this._hasAccDeprCredit(v)) {
        return {
          label: '外部账套导入的折旧凭证',
          hint: '这是从外部账套导入的历史凭证，删除会让总账与卡片脱节。如需更正，请用「红字冲销」，或回到源账套处理后重新导入。'
        };
      }
      return null;
    },
    _voucherRefs: function (id) {
      var v = this.state.vouchers.filter(function (x) { return x.id === id; })[0];
      var hits = [];
      /* 固定资产/工资的引用拦截均已移出本函数：
       *   · 固定资产 → _assetVoucherGuard（2026-11-03 起禁止删除业务凭证，改为业务侧撤销）
       *   · 工资     → 2026-10-27 模块下线，历史 v.payroll 凭证按普通凭证处理
       * 保留空壳是因为 removeVoucher 仍调用它，且未来新增业务单据的「引用拦截」应集中在此。 */
      return hits;
    },
    // 查「活」的红字冲销凭证（软删的不算，与 reverseVoucher 防重复同口径）。
    // 红字冲销建立的是「原凭证 ⇄ 红字凭证」只读镜像：原凭证变了、红字不再相抵；
    // 原凭证删了、红字的反向引用悬空。故两侧锁编辑/删除，解锁只走「删红字凭证」一条路。
    _liveReverseOf: function (id) {
      return (this.state.vouchers || []).filter(function (x) {
        return x.reverses === id && x.deleted !== 'y';
      })[0] || null;
    },
    // reason：删除原因（审计留痕）。
    // 【为什么是可选参数、且本层不强制】本方法有三类调用方，其中两类是【系统调用】，不该被要求填原因：
    //   · 人工删除（凭证页单张 / 批量）→ UI 层强制必填后传入；
    //   · 结账流程重算结转凭证（Settle.js）→ 系统行为，不传；
    //   · 取消资产清理的业务回退（本文件 _cancelClean 链路）→ 不传。
    // 若在此处强制校验，结账会直接失败。故「是否强制」放在 UI 层，
    // 本层只负责留痕：调用方没传就记为「(未填写)」，便于事后识别谁绕过了入口。
    // 凭证制单人（唯一取值点，页面一律调用本方法，不要各自读字段）。
    // 【为什么必须兼容两个字段】制单人有两套来源，只读任何一个都会漏：
    //   · v.maker    —— ty 新录的凭证（addVoucher 写入，值为当时的 company.bookkeeper）
    //   · v.preparer —— 金蝶导入的凭证（金蝶转换脚本取 FPreparer，如 "Manager"）
    // 实测（添钰来客 2026）：1047 张导入凭证只有 preparer、没有 maker；
    // 若只读 v.maker，这些凭证「没有制单人」，导出 Excel 与操作日志都会显示空白。
    // 2026-09-21 统一：两处来源都认，谁有值用谁。
    voucherMaker: function (v) {
      if (!v) return '';
      return String(v.maker || v.preparer || '').trim();
    },

    removeVoucher: function (id, reason, opts) {
      opts = opts || {};
      var v = this.state.vouchers.filter(function (x) { return x.id === id; })[0];
      if (!v) return { ok: false, msg: '凭证不存在' };
      if (v.deleted === 'y') return { ok: false, msg: '凭证已删除' };
      if (this.isPeriodClosed(voucherMonth(v)))
        return { ok: false, msg: '该凭证所在月份已结账，不可删除' };
      // 已被红冲的原凭证不可删：否则红字凭证的 reverses 会指向一张已删凭证，成了悬空引用。
      // 出口：先删除红字凭证 —— 单向解锁，与「删掉红字凭证即可再冲」对称，不构成互锁。
      var _rvDel = this._liveReverseOf(id);
      if (_rvDel) {
        return { ok: false, msg: '该凭证已被「' + (_rvDel.word || '记') + '-' + _rvDel.no + '」红字冲销，不可删除；请先删除该红字凭证。' };
      }
      /* 【2026-11-03】业务凭证禁止在人工入口删除（规则见 _assetVoucherGuard）。
       * 系统内部重算（重新计提 / 重新结转 / 取消清理）必须显式传 opts.system 才放行 ——
       * 这不是绕过校验的后门，而是把「谁在撤销」显式化：带标记意味着调用方掌握业务上下文，
       * 能自己精确撤销卡片，不需要本函数去从凭证反推（那套反推正是补丁的源头）。 */
      if (!opts.system) {
        var guard = this._assetVoucherGuard(v);
        if (guard) {
          return { ok: false, msg: '该凭证是「' + guard.label + '」凭证，不能直接删除。' + guard.hint };
        }
      }
      // 财务严谨：校验凭证是否被业务单据引用（固定资产/工资等），有引用则禁删
      var ref = this._voucherRefs(id);
      if (ref && ref.length) {
        // 按引用类型给具体指引：原实现一律说「请先解除关联后再删除」，而固定资产类引用
        // 根本不是靠「解除关联」解的（那按钮清的是购入凭证字段），会把人带进死胡同。
        var REF_TIPS = {
          '工资': '请先在工资模块删除对应工资记录（删除时会同步作废本凭证）'
        };
        var tips = ref.map(function (r) { return REF_TIPS[r] || ('请先处理「' + r + '」后再删除'); });
        return { ok: false, msg: '该凭证已被' + ref.join('、') + '引用。' + tips.join('；') };
      }
      // 引用校验通过后才动卡片：回滚放在校验之后，避免「卡片回滚了、凭证却删不掉」把数据改坏。
      // 折旧凭证软删前，先把引用它的卡片累计折旧回滚一期，快照挂在凭证上供还原时加回。
      var deprReverted = this._revertAssetDepr(v);
      // 清理凭证同理：撤销处置业务 → 卡片回到「正常」并可继续计提（见 _revertAssetClean）
      var cleanReverted = this._revertAssetClean(v);
      var curUser = (this.state.company && this.state.company.bookkeeper) || '财务';
      // 软删除：打 deleted='y' 标记，凭证留在账套可还原（参考 jinbooks jbx_voucher.deleted 设计）
      // 所有凭证查询入口（periodVouchers/getVoucher 等）已过滤 deleted，账簿/报表不再计入
      v.deleted = 'y';
      v.deletedAt = fmtDateTime(new Date());
      v.deletedBy = curUser;
      // 删除原因随凭证留存，供「凭证回收站」直接展示。
      // 与日志的 reason 字段互为补充：回收站解答「这张为什么被删」（就地可见），
      // 日志是全局审计流水（跨凭证、可按时间追溯）。两者场景不同，故都落。
      v.deleteReason = (reason == null ? '' : String(reason)).trim();
      /* 【2026-11-03】系统内部作废的凭证打永久标记：不许从回收站还原。
       * 为什么必须单独标记：作废时 _revertAssetDepr / _revertAssetClean 会把卡片上的
       * 凭证引用一并清掉，于是「有卡片引用」这条判据事后就命不中了 —— 只靠引用判据，
       * 清理凭证（本身不带 kind）在作废后会变成「可还原」。标记不随引用清理而消失。 */
      if (opts.system) {
        v.businessDeleted = 'y';
        v.businessDeletedBy = String(opts.system);
      }
      if (deprReverted) v.deprReverted = deprReverted;
      if (cleanReverted) v.cleanReverted = cleanReverted;
      this._invalidate(); // 凭证变化，作废取数缓存
      this.persist();
      this.addLog('删除凭证', (v.word || '') + '-' + (v.no != null ? v.no : '') + ' ' + (v.summary || ''), '凭证',
        v.deleteReason || '(未填写)', (v.word || '') + '-' + (v.no != null ? v.no : '') + (v.summary ? ' ' + v.summary : ''), null,
        { id: id, action_type: 'delete', target_name: (v.word || '') + '-' + (v.no != null ? v.no : ''), result: 'success' });
      return { ok: true };
    },
    // 还原已软删的凭证（撤销删除）
    restoreVoucher: function (id) {
      var v = this.state.vouchers.filter(function (x) { return x.id === id; })[0];
      if (!v) return { ok: false, msg: '凭证不存在' };
      if (v.deleted !== 'y') return { ok: false, msg: '该凭证未被删除，无需还原' };
      // 还原前检查所在期间是否已结账（结账期间内不应有活动凭证）
      if (this.isPeriodClosed(voucherMonth(v)))
        return { ok: false, msg: '该凭证所在月份已结账，请先反结账再还原' };
      /* 【2026-11-03】业务凭证不许从回收站还原 —— 「禁止删除」这条规则的另一半。
       * 业务凭证进回收站只有一条途径：系统内部作废（重新计提/重新结转/取消清理），
       * 此时卡片状态已被精确撤销；若允许还原，就会出现「凭证回来了、卡片没回来」的不一致。
       * 要恢复业务请回业务入口重新生成 —— 那条路会把凭证与卡片一起做对。 */
      var _guardRestore = this._assetVoucherGuard(v);
      if (_guardRestore) {
        return { ok: false, msg: '该凭证是「' + _guardRestore.label + '」凭证，不能从回收站还原。' + _guardRestore.hint };
      }
      /* 防重复结转：还原一张「结转损益」凭证时，若本期已存在**其它**结转损益凭证则拦截。
       * 最危险场景：用户点「重新结转」会软删旧结转凭证（进回收站），若误点「还原」，本期就
       * 并存两套结转凭证 → 本年利润（3103）双倍结转。这种错比账不平更难察觉：借贷仍平，
       * 只是净额翻倍，且会顺着结账、未分配利润一路传到下年期初。
       * 只拦 carryPL + 本期已有其它 carryPL 这一条路径：
       *   · 还原普通凭证、或还原「本期唯一一张结转凭证」都不受影响；
       *   · 与 removeVoucher 的软删语义对称——删了能还原，但还原不能制造重复。 */
      if (this.voucherKind(v) === 'carryPL') {
        var _dupCarry = this.periodVouchersOfKind(voucherMonth(v), this.VOUCHER_KINDS.CARRY_PL)
          .some(function (x) { return x.id !== id; });
        if (_dupCarry) return { ok: false, msg: '本期已有结转损益凭证，还原此凭证会导致本年利润重复结转；请先删除当前结转凭证，或使用「重新结转损益」刷新。' };
      }
      /* 工资凭证的还原闸门随模块下线一并移除（2026-10-27）：它防的是「工资台账与凭证不同步」，
         现在工资模块已不存在、payrolls 也不再产生数据，这道闸只会把回收站里的历史工资凭证锁死。 */
      v.deleted = 'n';
      delete v.deletedAt;
      delete v.deletedBy;
      delete v.deleteReason;   // 与 deletedAt/deletedBy 同步清理：还原后该凭证视为「未删除」，不留删除痕迹
      // 与 removeVoucher 严格对称：还原凭证时，按删除时留存的快照把卡片业务状态加回
      if (v.deprReverted && v.deprReverted.length) {
        this._restoreAssetDepr(v.deprReverted);
        delete v.deprReverted;
      }
      if (v.cleanReverted && v.cleanReverted.length) {
        this._restoreAssetClean(v.cleanReverted);
        delete v.cleanReverted;
      }
      this._invalidate();
      this.persist();
      var curUser = (this.state.company && this.state.company.bookkeeper) || '财务';
      this.addLog('还原凭证', (v.word || '') + '-' + (v.no != null ? v.no : '') + ' ' + (v.summary || ''), '凭证',
        null, null, (v.word || '') + '-' + (v.no != null ? v.no : '') + (v.summary ? ' ' + v.summary : ''),
        { id: id, action_type: 'restore', target_name: (v.word || '') + '-' + (v.no != null ? v.no : ''), result: 'success' });
      return { ok: true };
    },

    /* ---------- 红字冲销（已结账期间的常规更正手段） ----------
     * 【会计依据】《会计基础工作规范》第五十一条：已登记入账的记账凭证发生错误，
     *   科目、金额等有错的，可另填一张「红字」记账凭证冲销原错误记录。
     *
     * 【与「反结账」的分工】反结账是把历史期间重新打开、直接改历史凭证 —— 会抹掉痕迹，
     *   这正是它「违反会计法规」的根源；红字冲销不动历史期间，只在当前工作期间生成一张红字
     *   反向凭证 —— 错误凭证与冲销凭证都留在账上、因果清晰，是审计要求的形态。
     *   代价：被冲月份的报表不再事后修正（月报非法定口径，年报仍正确）。
     *
     * 【红字口径】沿用本软件统一的「负数同方向」（账套 meta.redStyle === 'native'）：
     *   借贷方向【不变】、金额【取负】。刻意不用「借贷对调」—— 那会把冲销变成一笔新业务，
     *   既改变发生额方向，也让「冲销」与「更正」在账上无法区分。
     *
     * 【红冲红字凭证的规则】红字冲销凭证本身也是正式记账凭证，【一律允许】被再次红字冲销
     *   （《会计基础工作规范》第五十一条对红字凭证同样适用；禁止会导致「红字凭证所在期间
     *   一旦结账，就再也无法合规撤销」，只剩违规的反结账一条路）。
     *   撤销一次冲销有两条路径，按红字凭证所在期间是否结账自动分流，任一时刻路径唯一：
     *     · 该红字凭证所在期间【未结账】→ 直接删除它（软删、可还原、留日志），最简；
     *     · 该红字凭证所在期间【已结账】→ 只能在当前期间对它再做一次红字冲销（跨期撤销）。
     *   链条沿 reverses 单向回退（被冲者锁定，直到其冲销凭证被删除），长度有限、可终止、不互锁。
     *   摘要沿用统一口径继续叠加（不特判），确认框会按上述分流给出「可删除」的引导。
     *
     * 【为什么 month 必须由调用方传入】期间口径的【唯一实现】是 app.js 的 currentPeriod()
     *   （最近已结账月 + 1；从未结账则取最近有凭证月；上限当前自然月）。
     *   本方法刻意不自己算一遍，避免出现第二套口径 —— 页面请传 H.currentPeriod()。
     *
     * @param {string} id   被冲销凭证的 id
     * @param {object} opts { month: 'YYYY-MM'（必填，目标期间，须未结账）
     *                        reason: string（红字冲销原因，审计留痕；UI 层强制必填） }
     * @returns {object} 成功 → { ok:true, voucher:<新生成的红字凭证>, hint:<给 UI 的提示，可能为 null> }
     *                   失败 → { ok:false, msg }
     *   注：成功时【不】直接返回凭证对象 —— 凭证会被原样持久化进账套，
     *       往它身上挂 hint 之类的临时字段会污染账套数据。故另起一层包住。
     */
    reverseVoucher: function (id, opts) {
      opts = opts || {};
      var self = this;
      var orig = (this.state.vouchers || []).filter(function (x) { return x.id === id; })[0];
      if (!orig) return { ok: false, msg: '凭证不存在' };
      if (orig.deleted === 'y') return { ok: false, msg: '该凭证已删除，请先在回收站还原后再红字冲销' };
      if (!orig.entries || !orig.entries.length) return { ok: false, msg: '该凭证没有分录，无法红字冲销' };

      var month = String(opts.month || '').trim();
      if (!/^\d{4}-\d{2}$/.test(month))
        return { ok: false, msg: '缺少目标期间（须由调用方传入当前工作期间 currentPeriod()）' };
      if (this.isPeriodClosed(month))
        return { ok: false, msg: '目标期间（' + month + '）已结账，无法录入红字冲销凭证。'
          + '请先在「结账 → 反结账」打开该期间，或等进入下一期间后再红字冲销' };

      // ---------- 凭什么凭证不能手工红字冲销：按【来源】逐类判定，不能只看 kind ----------
      // 本软件里「凭证由哪个业务模块生成」有多套标记，只认一套必漏（同类教训见 _voucherRefs 注释）：
      //   ① 期末处理类 —— v.kind（结转损益/本年利润/成本/折旧/利润分配/工资计提发放）
      //   ② 固定资产   —— 卡片上的 deprVoucherId / cleanVoucherId（2026-11-02 起，含月份、唯一）；
      //                   老数据与导入卡只有 deprVoucher / cleanVoucher 字号，需再对月份才能定论。
      //                   与 kind 无关（外部导入的折旧凭证没有 kind，但卡片有 deprVoucher）
      //   （工资模块 2026-10-27 下线后不再有第三类：v.payroll 标记的凭证按普通凭证处理，可正常红冲，
      //     因为「重新生成」这个官方入口已随模块消失，红冲成为唯一更正途径。）
      // 两类都不该手工红字冲销，但【理由不同】：
      //   · 期末类：官方入口是「重新生成」，会先删旧凭证、再按最新数据重算；
      //     手工红字冲销后结账清单仍认为本期已结转/已计提，两套判定打架，账反而更乱。
      //   · 固定资产折旧 / 清理：红字冲销【不会回退卡片】—— 只有「删除凭证」才会
      //     （_revertAssetDepr / _revertAssetClean）。红字冲销后卡片的累计折旧、清理状态
      //     会与总账脱节，账实不符。
      var vno = (orig.word || '记') + '-' + (orig.no != null ? orig.no : '');
      var vmon = voucherMonth(orig);
      var assets = this.state.fixedAssets || [];
      /* 【2026-11-02】判定必须用**含月份的凭证 id**：凭证号按月从 记-1 重编，「记-N」跨月会重号。
       * 实测：1 月折旧凭证（记-1@2026-01）与 3 月普通凭证（记-1@2026-03）同号时，普通凭证被误判成
       * 折旧凭证，连红字冲销都被拒（只会误拦、不损数据，但用户会遇到一张普通凭证莫名不能红冲）。
       * 老数据（无 id）退回「字号 + 计提月份」，月份缺失才退回纯字号（保持旧行为，宁拦不漏）。 */
      var faDepr = assets.filter(function (f) {
        if (f.deprVoucherId) return f.deprVoucherId === orig.id;
        if (f.deprVoucher !== vno) return false;
        return f.deprMonth ? String(f.deprMonth) === vmon : true;
      })[0];
      if (faDepr) {
        return { ok: false, msg: '该凭证是固定资产「计提折旧」凭证（卡片 ' + (faDepr.code || '') + '）。'
          + '红字冲销不会回退卡片的累计折旧，会造成账实不符。如需更正，请到「期末处理」用「计提折旧」重新生成'
          + '（会先删原凭证、再按最新数据重算，同时回退卡片）' };
      }
      var faClean = assets.filter(function (f) {
        if (f.cleanVoucherId) return f.cleanVoucherId === orig.id;
        if (f.cleanVoucher !== vno) return false;
        return f.cleanPeriod ? String(f.cleanPeriod) === vmon : true;
      })[0];
      if (faClean) {
        return { ok: false, msg: '该凭证是固定资产「清理」凭证（卡片 ' + (faClean.code || '') + '）。'
          + '红字冲销不会撤销处置业务，会造成账实不符。请先到「固定资产」对该卡片执行「取消清理」，'
          + '系统会同时删掉这张凭证' };
      }
      /* 工资类凭证放行（2026-10-27 模块下线）：本机两本账套都没有这类凭证，但外部导入的账套可能仍存
         kind=payrollAcc/payrollPay 的历史凭证 —— 模块没了就没有「重新生成」入口，拦着等于让它无法更正。 */
      var _K0 = this.VOUCHER_KINDS;
      var _isPayrollKind = (orig.kind === _K0.PAYROLL_ACC || orig.kind === _K0.PAYROLL_PAY);
      if (orig.kind && !_isPayrollKind) {
        var K = this.VOUCHER_KINDS, KIND_LABEL = {}, KIND_WHERE = {};
        KIND_LABEL[K.CARRY_PL] = '结转损益';
        KIND_LABEL[K.CARRY_YE] = '结转本年利润';
        KIND_LABEL[K.CARRY_COST] = '结转销售成本';
        KIND_LABEL[K.DEPR] = '计提折旧';
        KIND_LABEL[K.PROFIT_DIST] = '利润分配';
        KIND_WHERE[K.DEPR] = '「固定资产 → 计提折旧」';
        return { ok: false, msg: '该凭证是「' + (KIND_LABEL[orig.kind] || '期末业务') + '」自动生成的凭证，'
          + '不应手工红字冲销（它的自动逻辑自带「重新生成」入口，会先删旧再按最新数据重算）。'
          + '如需更正，请到' + (KIND_WHERE[orig.kind] || '「结账 → 期末处理」') + '重新生成' };
      }

      // 防重复红字冲销：以账上【实际存在的未删除红字冲销凭证】为准，而不是只看 orig.reversedBy 字段
      // —— 后者在「红字冲销凭证又被删除」时会失真，导致原凭证无法再次红字冲销。
      var exist = (this.state.vouchers || []).filter(function (x) {
        return x.reverses === id && x.deleted !== 'y';
      })[0];
      if (exist) {
        return { ok: false, msg: '该凭证已被 ' + (exist.word || '记') + '-' + exist.no + ' 红字冲销，请勿重复冲销'
          + '（若要撤销这次红字冲销，请删除该红字冲销凭证）' };
      }

      // 摘要口径（对齐金蝶）：「冲销 + 期间(YYYYMM) + 原凭证字号 + 原摘要」
      //   例：原凭证 记-63（2026-08）摘要「结转餐厅厨房原材料」
      //       → 红字冲销凭证摘要「冲销202608记-63结转餐厅厨房原材料」
      // 每一行沿用【本行自己的原摘要】，多行不同摘要的凭证冲销后才不会串味。
      var sign = '冲销' + month.replace('-', '') + vno;
      // 构造红字分录：方向不变、金额取负（num(e.dr) === 0 时显式写 0，避免出现 -0）
      var entries = orig.entries.map(function (e) {
        var row = {
          code: e.code,
          name: e.name,
          summary: sign + (e.summary || ''),
          dr: num(e.dr) === 0 ? 0 : -num(e.dr),
          cr: num(e.cr) === 0 ? 0 : -num(e.cr)
        };
        if (e.cashActivity) row.cashActivity = e.cashActivity;   // 现金流量映射随分录一并继承
        return row;
      });
      // 红字冲销后要不要提示「重新结转」—— 判据必须收紧，否则天天误报就成噪音：
      //   ① 本期【原本已结转】：用 carryForwardState()，它是「本期是否已结转」的单点实现
      //   ② 红字冲销【打破了】那个已结平的状态：用 periodProfitNet() 取前后两次对比
      // 两者缺一不可，各自排除一类误报：
      //   · 本期还没结转（月中红字冲销）→ 不提示（期末正常结转即可，此时提示反而误导）
      //   · 本期已结转，但红字冲销没动损益类科目 → 不提示（结转不受影响）
      // 判据口径与 settleChecklist / carryForwardProfit 完全一致（三者共用 periodProfitNet），
      // 避免出现「红字冲销说不用结转、结账说必须结转」这种两套口径打架的老问题。
      var carryBefore = this.carryForwardState(month).done;
      var netBefore = this.periodProfitNet(month);
      function plSettled(o) { return o.rev === 0 && o.exp === 0; }
      // 日期：目标期间即当前自然月用今天，否则用该月最后一天 —— 保证日期落在目标期间内，
      // 否则 voucherMonth() 会把凭证归到别的月份，与目标期间不符。
      var natMonth = fmtDate(new Date()).slice(0, 7);
      var date = (month === natMonth) ? fmtDate(new Date()) : lastDay(month);

      var created = this._addVoucher({
        word: orig.word || '记',
        date: date,
        attach: 0,
        summary: entries.length ? entries[0].summary : sign,
        entries: entries,
        reverses: orig.id,                                        // 本凭证冲销了谁（关联追溯）
        reverseReason: String(opts.reason == null ? '' : opts.reason).trim()
      });
      if (!created || created.ok === false) return created || { ok: false, msg: '红字冲销失败' };

      // 双向关联：原凭证记下「被谁冲销」，供列表标记与事后追溯
      orig.reversedBy = created.id;
      orig.reversedAt = fmtDateTime(new Date());
      this.persist();
      this.addLog('红字冲销凭证',
        (created.word || '记') + '-' + created.no + ' 冲销 ' + vno,
        '凭证', created.reverseReason || '(未填写)',
        vno + (orig.summary ? ' ' + orig.summary : ''),
        null,
        { id: created.id, action_type: 'reverse',
          target_name: (created.word || '记') + '-' + created.no,
          related_id: orig.id, result: 'success' });
      // 红字冲销落库后再取一次损益净额，与红字冲销前对比：
      // 只有「原本结平 → 现在不结平」才算被打破（此时才提示；否则一声不吭）。
      var netAfter = this.periodProfitNet(month);
      var brokeCarry = carryBefore && plSettled(netBefore) && !plSettled(netAfter);
      return {
        ok: true,
        voucher: created,
        hint: brokeCarry
          ? '本次红字冲销打破了「' + month + '」已完成（且当时是结平的）损益结转 —— 请到「结账 → 期末处理」'
            + '重新结转本期损益，否则报表净利润会与结转损益凭证金额分叉'
          : null
      };
    },

    // 列出已软删凭证（供 UI「回收站」入口展示）
    deletedVouchers: function () {
      return (this.state.vouchers || []).filter(function (v) { return v.deleted === 'y'; });
    },
    /* ---------- 业务科目角色解析（单点，规范化） ----------
     * 自动凭证生成与默认科目只说「角色」，编码由当前准则决定（两准则费用类不同 5xxx/6xxx）。
     * 解析顺序：用户配置编码 preferred → 准则 subjectRoles → 按名称关键字回退 → null。
     * 科目缺失统一由调用方给出明确提示，绝不裸调 subject(code).name 导致崩溃。
     */
    subjectRole: function (role, preferred) {
      // 兜底必须是 'small2013'：STANDARDS 里【只有】这一套（standards.js 已统一为小企业会计准则 2013）。
      // 旧代码兜到 'old' 会取到 undefined → roles 为空 → 折旧/工资等科目角色解析静默失效。
      var std = (this.state && this.state.standard) || 'small2013';
      var roles = (global.STANDARDS && global.STANDARDS[std] && global.STANDARDS[std].roles) || {};
      var want = preferred || roles[role];
      if (want) { var s = this.subject(want); if (s) return s; }
      var kw = {
        DEPR_FEE: ['管理费用'], PAYROLL_FEE: ['管理费用'], ACC_DEPR: ['累计折旧'],
        FA_ASSET: ['固定资产'], FA_CLEAN: ['固定资产清理'], FA_IMPAIR: ['减值准备'],
        PAYROLL_PAYABLE: ['应付职工薪酬'], BANK: ['银行存款'],
        PROFIT_YEAR: ['本年利润'], PROFIT_RESIDUAL: ['利润分配'],
        SURPLUS_RESERVE: ['盈余公积'], DIVIDEND_PAYABLE: ['应付股利', '应付利润'],
        COST_PROD: ['生产成本'], COST_INV: ['库存商品']
      }[role];
      if (kw) {
        // 精确等值优先（避免「固定资产」误配「固定资产清理」等含相同前缀的科目）
        var exact = (this.state.subjects || []).filter(function (x) {
          return kw.some(function (k) { return (x.name || '').trim() === k; });
        });
        if (exact.length) return exact[0];
        var subs = (this.state.subjects || []).filter(function (x) {
          return kw.some(function (k) { return (x.name || '').indexOf(k) >= 0; });
        });
        if (subs.length) return subs[0];
      }
      return null;
    },
    // 本年利润科目代码（单点）：优先科目角色（standards.roles.PROFIT_YEAR），回退 3103。
    // 【为什么必须单点】结转损益 / 年末结转 / 利润分配 / 资产负债表诊断都按这个科目取数；
    //   以前结账页卡片硬编码 '3103'，用户一旦把本年利润换成别的科目（如小企业准则的 3131），
    //   会出现「结转凭证正确生成、卡片却显示未结转 0.00」的分叉。
    profitYearCode: function () {
      var r = this.subjectRole('PROFIT_YEAR');
      return String((r && r.code) || PROFIT_CODE);
    },
    /* 本年利润期末余额（**唯一取数口径**，carryYearEnd 与 settleChecklist 共用）。
     * 口径：角色科目本身或它的下级科目（本年利润也可能只建明细）。
     * 返回 null = 总账里根本没有这个科目的任何行（调用方决定是报错还是当 0）。
     * 【为什么必须单点】carryYearEnd 原用常量 PROFIT_CODE('3103') 取余额、
     *   却用 subjectRole 生成分录：科目一旦被换成别的编码（如旧准则 3131），
     *   就会出现「分录按角色科目生成、余额却按 3103 取 → 报『缺失本年利润科目』」
     *   或「余额取到别的科目」。settleChecklist 又各写了一份同样的累计逻辑，两处迟早分叉。 */
    profitYearBalance: function (month) {
      var pCode = String(this.profitYearCode());
      var rows = this.generalLedger(month) || [];
      var hit = rows.filter(function (r) { return String(r.code) === pCode; });
      if (!hit.length) hit = rows.filter(function (r) { return String(r.code).indexOf(pCode) === 0; });
      if (!hit.length) return null;
      var bal = 0;
      hit.forEach(function (r) {
        bal += (r.normal === 'dr' ? (num(r.endDr) - num(r.endCr)) : (num(r.endCr) - num(r.endDr)));
      });
      return bal;
    },
    // 结转损益的「目标科目」：结账模板显式配置 > 科目角色 > 3103（模板留空即用角色）
    // 自愈：模板里存了旧默认 '3103'、但账套已把本年利润换成别的科目（该科目不存在）时，
    //   不跟着失效编码走，回落到科目角色 —— 避免历史模板值把结转目标带偏。
    settleProfitTargetCode: function () {
      var tpls = (this.state && this.state.settleTemplates) || [];
      if (Array.isArray(tpls)) {
        for (var i = 0; i < tpls.length; i++) {
          var t = tpls[i];
          if (t && t.id === 'profit' && t.targetSubj) {
            var code = String(t.targetSubj).trim();
            if (this.subject(code)) return code;
          }
        }
      }
      return this.profitYearCode();
    },
    /* 凭证借贷平衡校验。两个口径，别混用（见 AMT_CENT 说明）：
     *   balanced     —— 4 位定点域**严格**相等。只用于程序内部"要不要 plug 配平"这类判断；
     *   centBalanced —— **以「分」为单位**判平（差 < 1 分即算平）。保存/自检/结账/健康检查一律用它。
     * diff 为定点单位（0.0001 元）的绝对差额，需要 4 位小数展示时交给 yuanSubFmt。 */
    voucherBalance: function (entries) {
      var dr = 0, cr = 0;
      (entries || []).forEach(function (e) { dr += num(e.dr); cr += num(e.cr); });
      // 金额已是 0.0001 元整数。round2 保留：入参若是元域浮点（旧调用方/测试），
      // 它仍负责归一 -0 与消除表示误差。
      var drR = round2(dr), crR = round2(cr);
      var diff = Math.abs(drR - crR);
      return {
        dr: drR, cr: crR, diff: diff,
        balanced: round2(diff) === 0,
        centBalanced: diff < AMT_CENT
      };
    },

    /* 金额「域」归一：v6 账套内部金额已是 0.0001 元整数；历史（v5 / 未迁移）账套仍是「元」浮点。
       报表函数（balanceSheet 等）沿用 state 的域直接相加，所以拿差额跟「1 分 = AMT_CENT 个单位」
       比较之前必须先归一到最小单位 —— 否则元域账套的 0.01 元会被当成 0.01 个单位
       （历史 bug：差值 50 元也会掉进「亚分残差」档）。 */
    _toAmtUnits: function (v) {
      var n = num(v);
      return (this.state && this.state.schemaVersion === SCHEMA_VERSION) ? n : amt(n);
    },

    /* ===================== 运行期自检（防算错） =====================
     * 「结账检查 / 试算平衡」：开机、选账套、结账后自动跑，
     * 任何一项不过即在顶部弹红字，绝不掩盖。返回 { ok, items:[{level,label,detail}] } */
    // month 可选：传了就检查指定期间（结账清单用），不传则检查当前期间（开机自检/横幅用）。
    // 之所以要能传期间：结账清单必须与运行期自检共用同一套判定，否则两边口径一打架，
    // 就会出现「横幅说账不平、结账说可以结」的死锁（历史教训，见 carryForwardProfit 注释）。
    runSelfTest: function (month) {
      var self = this;
      var items = [];
      // 第 4 参 key：稳定的机器可读标识。settleChecklist 按 key 而非中文标签反查，
      // 否则"改了显示文案 → 反查落空 → 结账清单误报通过"（静默放行硬门槛，最危险的一类）。
      // 见 settleChecklist / tools/check_selftest_keys.js（有负向测试守住这条不变量）。
      function push(level, label, detail, key) { items.push({ level: level, label: label, detail: detail || '', key: key }); }
      if (!this.state || !this.state.subjects) {
        return { ok: true, items: items, skipped: true };
      }
      // 1、所有科目期初：借贷合计应相等（开账不平则全盘错）
      var opDr = 0, opCr = 0;
      (this.state.openingBalances || {});
      var obMap = this.state.openingBalances || {};
      Object.keys(obMap).forEach(function (k) {
        var o = obMap[k];
        opDr += num(o.dr); opCr += num(o.cr);
      });
      if (Math.abs(opDr - opCr) >= 100) {   // 100 个最小单位 = 0.01 元（原硬编码 0.01，单位随之换域）
        push('error', '期初余额借贷不平', '借方合计 ¥' + yuanFmt(opDr) + '，贷方合计 ¥' + yuanFmt(opCr) + '，差额 ¥' + yuanFmt(Math.abs(opDr - opCr)), 'openingBal');
      }
      // 2、每张凭证借贷平衡（防止脏数据绕过 UI 校验进账）
      /* 【2026-11-03】判平口径 = 分（centBalanced，见 AMT_CENT）：
         ≥1 分不平 → error（真错，必须报）；<1 分属源账套 4 位小数精度残差 → **视为已平衡，不产生任何项**。
         以前把亚分残差单列 warn，会与凭证页的「借贷平衡」以及金蝶的判定互相矛盾，且永远无法消除。 */
      var badV = 0;
      (this.state.vouchers || []).forEach(function (v) {
        var r = self.voucherBalance(v.entries);
        if (r.centBalanced) return;
        badV++;
      });
      if (badV > 0) {
        /* 带稳定 key（与 openingBal / bsBal 一致），供工具按 key 定位、避免再按中文标签做匹配。
           注意：settleChecklist 的 vbal 项是它自己按 voucherBalance 重算的，**不会**反查这一项
           （清单要给出"本期"口径，而自检是全账套口径，两者判据同源、范围不同）。 */
        push('error', '存在借贷不平的凭证', '共 ' + badV + ' 张凭证借贷相差 1 分及以上，将导致账簿与报表失真', 'vbal');
      }
      // 3、资产负债表恒等式（默认取当前期间，入参优先）
      try {
        var m = month || ((typeof currentPeriod === 'function') ? currentPeriod() : (this.state.currentPeriod || ''));
        if (m) {
          var bs = this.balanceSheet(m);
          // 合计已 round2 到分、且金额是整数 → 差额恒为整数。
          // （此处历史上两次踩坑：先硬编码 `>= 0.01` 会把「差 1 分」判成平；后改用浮点 EPS（半分），
          //  定点化后 EPS 又变成「差 1 个最小单位就报」。整数域按「分」比才是唯一稳定的判据。）
          /* 【2026-11-03】判平口径 = 分（见 AMT_CENT）：差额 <1 分是源账套 4 位小数精度残差，
             视为平衡、**不产生任何自检项**；≥1 分才进入「未结转损益 / 非未结转损益」二分。 */
          var bsDiff = bs.totalAsset - bs.totalAll;
          if (Math.abs(this._toAmtUnits(bsDiff)) >= AMT_CENT) {
            var diff = bsDiff;
            var net = 0;
            try { net = this.profitStatement(m).netProfit; } catch (e) {}
            var carried = 0;
            try {
              var eq = bs.groups.equity.items;
              for (var i = 0; i < eq.length; i++) { if (eq[i].label && eq[i].label.indexOf('本年利润') >= 0) carried = eq[i].end; }
            } catch (e) {}
            var residual = Math.abs((net - carried) - diff) < AMT_SCALE;   // 容差 1 元（AMT_SCALE 个最小单位 = 1 元）
            var detail = '资产 ¥' + yuanFmt(bs.totalAsset) + '，负债及权益 ¥' + yuanFmt(bs.totalAll) + '，差额 ¥' + yuanSubFmt(Math.abs(diff));
            if (residual) {
              push('warn', '资产负债表暂不平衡（未结转损益）', detail + '；差额≈未结转损益净额，结转后自动平衡', 'bsBal');
            } else {
              push('error', '资产负债表不平衡（非未结转损益导致）', detail + '；差额无法由未结转损益解释，可能源于期初录入不平或科目属性标注问题，建议回到数据源规范后重新导入账套', 'bsBal');
            }
          }
        }
      } catch (e) {
        push('error', '资产负债表计算异常', String(e && e.message || e), 'bsBal');
      }
      // 4、三表勾稽（**软关系 —— 仅作参考信息，不告警**）
      // 【为什么降级为 info，而不是 warn】
      //   原实现断言「利润表净利润 = 资产负债表未分配利润本年变动」，但这个等式只在
      //   「本年无利润分配、且损益结转结构与标准模板一致」时才成立。真实账套普遍不成立：
      //     · 有利润分配时，正确关系是
      //         未分配利润本年变动 = 本年累计净利润 − 本年已分配利润
      //       实测本账套（2026-08）：-467,387.60 = 597,776.09 − 1,065,163.69，
      //       差额恰为 310410「应付利润」的余额（挂在 3104 利润分配下的分配类科目）。
      //     · 且原实现用「本期净利润」去比「本年累计变动」，**口径本身就不匹配** ——
      //       该账套 7 月差 110,599.71、8 月差 926,986.59，**每月必报**，属确定性误报。
      //   曾尝试按正确口径修正（改用本年累计净利 − 本年已分配），仍不成立：
      //   逐项累加 items.ytd 得 1,069,618.68（父子科目重复），改取末级得 534,520.38，
      //   与应有的 597,776.09 均不符 —— 因导入账套的结转结构（月度结转到 3103、
      //   分配走 3104 明细）与通用公式的假设不同，无法用一套通用取数精确复现。
      // 【风险权衡】硬关系「资产 = 负债 + 所有者权益」已由第 3 项独立且严格地检查
      //   （判据能区分「未结转损益导致的差额」与「真实不平衡」）。而本项是软关系，
      //   保留为 warn 只会每月弹一条**无法解释**的告警，让用户对真实告警脱敏。
      //   故保留计算、降为 info（首页横幅不显示），需要时可在控制台查阅。
      try {
        var mp = month || ((typeof currentPeriod === 'function') ? currentPeriod() : (this.state.currentPeriod || ''));
        if (mp) {
          var pl = this.profitStatement(mp);
          var bs2 = this.balanceSheet(mp);
          var unprofitEnd = 0, unprofitOp = 0;
          bs2.groups.equity.items.forEach(function (it) {
            if (it.label && it.label.indexOf('未分配利润') >= 0) { unprofitEnd = it.end; unprofitOp = it.year; }
          });
          var profitDelta = unprofitEnd - unprofitOp;
          // 本年已分配利润：3104 利润分配（父行已 rollCodes 上卷，含提取盈余公积/应付利润/转作资本等全部明细）
          var allocate = 0;
          try {
            this.generalLedger(mp).forEach(function (r) { if (String(r.code) === '3104') allocate += num(r.ytdDr); });
          } catch (e2) {}
          push('info', '三表勾稽（参考）',
            '未分配利润本年变动 ¥' + yuanFmt(profitDelta) +
            '，本期净利润 ¥' + yuanFmt(pl.netProfit) +
            '，本年已分配利润 ¥' + yuanFmt(allocate) +
            '；三者不等属常见（利润分配与结转结构所致），仅供参考，不影响账务正确性');
        }
      } catch (e) {}
      var ok = !items.some(function (x) { return x.level === 'error'; });
      return { ok: ok, items: items };
    },

    /* ===================== 期间过滤 =====================
     * 软删除过滤：所有"活动凭证"查询入口（periodVouchers/ytdVouchers/getVoucher，
     * 以及 _vchIndexOf 矩阵路径）均排除 deleted==='y'。软删凭证只在 deletedVouchers() 回收站可见。
     * 直接访问 state.vouchers 的少数派生场景（如 ensureVoucherIds 初始化、_voucherRefs 反查），
     * 通过显式过滤或调用上述入口间接过滤。
     */
    /* ---------- 取数缓存：唯一失效入口 ----------
       任何会改变「凭证集合 / 科目表 / 期初余额」的操作都必须调用本函数。
       它统一作废：总账记忆化缓存（_glCache）＋ 凭证按月索引（_vchIndex）。

       【为什么必须只留这一个入口】此前 15 处各自写 `this._glCache = {}`：
       本轮新增「凭证按月索引」这一种缓存，就得在 15 处都记得补一遍 ——
       漏一处就是「数据已改、界面照旧」的静默错误（这类错误在本项目已发生过）。
       收口后，以后新增任何取数缓存，只改这一处即可。 */
    _invalidate: function () {
      this._glCache = {};
      // 利润表缓存（profitStatement）也只在这里作废：凭证增删改/切账套/恢复/导入
      // 20+ 处已收口到本方法；漏接就是"凭证改了、利润表照旧"的静默错数。
      this._plCache = {};
      this._vchIndex = null;
    },

    /* ---------- 凭证按月索引（取数加速的单点） ----------
       为什么要有（实测真实账套：2487 张凭证 / 420 个科目）：
         generalLedger(某月) 要 144ms，其中 55% 是 openingOf 按科目逐个调
         vouchersBefore()、21% 是 ytdVouchers() —— 每个都是**把全账套凭证
         全表 filter（+排序）一遍**，420 个科目等于对同一份数组重算 420 遍。
         成本与「查哪个月」无关：一个**一张凭证都没有**的月份同样要 144ms，
         所以这不是"某月数据大"，而是"按科目重复扫描全表"的结构问题。
       索引后：全表只扫一次，每个月只排一次序；上述三个查询都改读索引。

       失效：见下面两道判据（显式 _invalidate() + 自查凭证数组是否被换过）。 */
    _vchIndexOf: function () {
      var vs = this.state.vouchers || [];
      var idx = this._vchIndex;
      /* 索引失效判据（两道，缺一不可）：
         ① 显式 _invalidate()：凭证增删改、切账套、恢复备份都走它；
         ② 这里自查「凭证数组是否被整体换掉 / 长度变了」—— 用于**绕过 store 直接
            替换 state.vouchers** 的写法（测试与整本替换路径如此），它们不会调 ①。
         为什么不能只靠其中一道：tools/verify_gl_cache.js 就是「只换数据、不调 store」，
         只比 state 身份会当场漏判（该脚本上确曾因此变红）；而 updateVoucher 之类
         「换掉数组元素、长度不变」的原地改写，②看不见、只能靠 ①。 */
      if (idx && idx.ref === vs && idx.len === vs.length) return idx;
      var byMonth = {};          // 'YYYY-MM' → 该月凭证（按 月份→凭证字→字号 排序；
                                 //   字号按数值比，避免「记-19 排在记-2 前」的字典序）
      var live = [];             // 未删除凭证，保持原始顺序（< month 的语义依赖它）
      var acc = {};              // 发生额累加：code → 月份 → {dr,cr}（月份含 ''，见下方注释）
      for (var i = 0; i < vs.length; i++) {
        var v = vs[i];
        if (v.deleted === 'y') continue;
        live.push(v);
        var m = voucherMonth(v);
        if (m) (byMonth[m] || (byMonth[m] = [])).push(v);
        /* 发生额矩阵：**在同一次遍历里**顺带累加，不再单独扫一遍全表。
           m 可能为 ''（凭证既无 date 又无可用 period）—— 保留在矩阵内，因为
           原 vouchersBefore 的字符串比较把 '' 视为「早于任何真实月份」（历史口径，已由矩阵路径承继）。 */
        var es = v.entries || [];
        for (var j = 0; j < es.length; j++) {
          var e = es[j];
          if (!e || e.code == null) continue;
          var row = acc[e.code] || (acc[e.code] = {});
          var cell = row[m] || (row[m] = { dr: 0, cr: 0 });
          cell.dr += num(e.dr); cell.cr += num(e.cr);
        }
      }
      Object.keys(byMonth).forEach(function (m) { byMonth[m].sort(voucherOrderCmp); });
      /* 每个科目：月份升序数组 + 累计前缀和，供 O(log N) 的区间取数（见 _matRange） */
      var mat = {};
      Object.keys(acc).forEach(function (c) {
        var ms = Object.keys(acc[c]).sort();   // '' 排最前（字典序 = 时序）
        var cd = [], cc = [], rd = 0, rc = 0;
        for (var k = 0; k < ms.length; k++) {
          rd += acc[c][ms[k]].dr; rc += acc[c][ms[k]].cr;
          cd.push(rd); cc.push(rc);
        }
        mat[c] = { ms: ms, cd: cd, cc: cc };
      });
      this._vchIndex = { ref: vs, len: vs.length, live: live, byMonth: byMonth, ytd: {}, mat: mat };
      return this._vchIndex;
    },
    periodVouchers: function (month) {
      // 返回副本：调用方可能自行排序/裁剪，不得污染索引
      return (this._vchIndexOf().byMonth[month] || []).slice();
    },
    ytdVouchers: function (month) { // 本年累计：当年 1 月 ~ 当前月
      var idx = this._vchIndexOf();
      if (!idx.ytd[month]) {
        var y = month.slice(0, 4);
        idx.ytd[month] = idx.live.filter(function (v) {
          var m = voucherMonth(v);
          return m >= y + '-01' && m <= month;
        }).sort(voucherOrderCmp);
      }
      return idx.ytd[month].slice();
    },

    // ============ 立即存档（手动按钮与结账/结转等触发点共用） ============
    // 立即落一份「自动存档」（最近 10 份滚动），不依赖 3 秒防抖窗口。
    // 说明：录错账不靠备份（走红字冲销/反结账更正），错删账套走回收站还原；
    // 「导入 / 恢复备份」等整本覆盖动作前的回退，由「覆盖前存档」saveRestoreSnapshot 单独承担。
    backupNow: function () {
      var bid = this.currentBookId();
      // 写盘闸门期间不写备份：内存可能是兜底空账套，写出去会挤掉环形保留里的历史好备份
      if (this._isWriteBlockedFor(bid)) return Promise.resolve(false);
      // 兜底：当前指针为空但有账套时，回退到 default / 第一个（避免空指针导致备份直接失败）
      if (!bid) {
        var bs = this._bookList || [];
        var cand = bs.map(function (b) { return b && b.id; }).filter(function (x) { return !!x; });
        bid = cand.indexOf('default') >= 0 ? 'default' : (cand[0] || '');
      }
      if (!bid) return Promise.resolve(false);
      var st = this.state;
      // 清掉 persist 的防抖窗口，避免与本次强制备份重复/交错
      if (this._bkTimer) { clearTimeout(this._bkTimer); this._bkTimer = null; this._bkWindow = false; this._bkDirty = false; }
      try {
        if (typeof window.Storage !== 'undefined') {
          return window.Storage.saveBackup(bid, st).then(function (r) {
            if (!(r && r.ok)) {
              console.warn('[backupNow] 自动存档失败：' + ((r && r.error) || '未知原因'));
            }
            return !!(r && r.ok);
          }).catch(function (e) {
            console.warn('[backupNow] 自动存档失败：' + (e && e.message || e));
            return false;
          });
        }
        return Promise.resolve(false);
      } catch (e) {
        console.warn('[backupNow] 备份异常：' + (e && e.message || e));
        return Promise.resolve(false);
      }
    },

    /* ===================== 期末业务凭证类型（v.kind） =====================
     * 背景（系统性缺陷，此处一次性根治；此后禁止再新增「摘要正则判定期末凭证」的写法）：
     *   此前全工程 14 处「某类期末凭证是否已存在」的判定，全部依赖凭证摘要正则
     *   （/结转.*损益/、/年度本年利润/、/计提.*折旧/ …）。而  / Excel 导入的凭证
     *   **没有凭证级 summary 字段**（摘要只落在分录级 entries[].summary；金蝶转换脚本已迁出仓库），
     *   故 re.test(v.summary || '') 对导入凭证恒为 false，导致：
     *     · 幂等失效 → 重复生成年结/税金凭证（错账）；
     *     · 结账检查恒 fail → 12 月年度结转死锁，该月永远无法结账；
     *     · 期末处理页恒显示「未生成 / 待结转」（展示错误）。
     * 方案：以 v.kind 为单一事实源——
     *   - 生成端：新增期末凭证时直接打标（addVoucher 原样保存传入对象，字段天然持久化）；
     *   - 存量：normalizeState 时按「结构特征」识别并回填一次，此后永久固化；
     *   - 消费端：一律读 v.kind，不再依赖摘要。
     * 结构识别只按「科目角色/编码组合」判断，费用类科目码经 subjectRole() 解析（不硬编码，
     * 两准则自动适配）。识别不出一律返回 undefined（按普通凭证处理）——宁可漏标，绝不错标。
     */

    // 期末业务凭证类型（值存于 v.kind；未标记/undefined = 普通业务凭证）
    VOUCHER_KINDS: {
      CARRY_PL: 'carryPL',           // 结转损益（损益类科目 ⇄ 本年利润）
      CARRY_YE: 'carryYE',           // 结转本年利润（本年利润 → 利润分配，仅 12 月）
      DEPR: 'depr',                  // 计提固定资产折旧
      /* 结转销售成本：功能 2026-11-03 已下线（生成入口删除），常量**保留**用于识别历史账套里
         可能存在的这类凭证（kind 展示、红冲提示、_detectVoucherKind 分类）。 */
      CARRY_COST: 'carryCost',
      // CARRY_VAT / ACCRUE_SURTAX / ACCRUE_INCTAX 已随对应期末模板下线（2026-09-18），
      // 不再定义。理由见 _detectVoucherKind 与 settleChecklist 处注释。
      /* 工资两型：**仅用于识别历史/外部账套里已存在的凭证**（guessKind 分类、回收站展示、红冲放行判断）。
         工资模块 2026-10-27 已下线，不会再有新的凭证被写入这两个 kind。 */
      PAYROLL_ACC: 'payrollAcc',     // 计提工资（遗留）
      PAYROLL_PAY: 'payrollPay',     // 发放工资（遗留）
      PROFIT_DIST: 'profitDist'      // 利润分配（提取盈余公积/分配股利，仅 12 月）
    },

    // 按结构特征识别单张凭证的期末业务类型（不读摘要，兼容导入凭证）
    _detectVoucherKind: function (v) {
      var self = this;
      var es = (v && v.entries) || [];
      if (!es.length) return undefined;
      // 红字冲销凭证（v.reverses）不参与期末业务识别：它是「某张凭证的镜像」，不是一笔新业务。
      // 必须显式排除：若原凭证是【手工做的】结转损益类结构（借收入 / 贷本年利润），
      // 红字冲销后金额全为负、但结构特征仍在 —— 会被误判成 carryPL，污染结账清单
      // 「本期是否已结转」的判定。（ensureVoucherKinds 只回填无 kind 的凭证，故这里必须挡。）
      if (v && v.reverses) return undefined;
      var codes = {}, hasPL = false;
      es.forEach(function (e) {
        var c = String(e.code == null ? '' : e.code);
        if (c) codes[c] = true;
        var s = self.subject(e.code);
        if (s && (s.cls === 'revenue' || s.cls === 'expense')) hasPL = true;
      });
      var codeList = Object.keys(codes);
      function has(code) { return !!codes[String(code)]; }
      function startsWith(p) { return codeList.some(function (c) { return c.indexOf(p) === 0; }); }
      function hasRole(role) { var s = self.subjectRole(role); return !!(s && has(s.code)); }
      /* 同上，但把「角色科目本身或它的下级科目」都算命中。
       * 【为什么只给年度结转用】角色解析出来的是「一级科目」，而分录常落在其明细科目上
       *   （真实账套：利润分配 3104 → 3104006 / 310415）。只做精确匹配会让年结凭证
       *   永远识别不出来 —— 实测恰好 3 张（添钰 2025-12 记-63、绅蓝 2024-12 记-150、
       *   绅蓝 2025-12 记-67）kind 恒为 undefined，连带三个后果：
       *     · 结账清单 yearend 走「本年利润无余额→无需结转」分支，把「已结转」显示成「无需结转」；
       *     · 12 月利润分配被「请先结转本年利润」挡住（数据里明明有）；
       *     · carryYearEnd 的幂等保护对导入账套形同虚设（可能重复生成年结凭证 = 错账）。
       * 【为什么不全局放宽】实测把 hasRole 全部改成含下级后，两本账套会额外多识别
       *   34 张（工资计提 21 / 工资发放 11 / 利润分配 2）。数值虽不变，但工资与利润分配
       *   的期末行为会跟着变 —— 那是另一件事，须单独评估。P1 只修年结这条链。 */
      function hasRoleOrChild(role) {
        var s = self.subjectRole(role);
        if (!s) return false;
        var c0 = String(s.code);
        return has(c0) || startsWith(c0);
      }
      var K = this.VOUCHER_KINDS;

      // 1) 结转损益：同时出现「损益类科目」与「本年利润」（本软件与结转凭证的共同结构）
      if (hasPL && hasRole('PROFIT_YEAR')) return K.CARRY_PL;
      // 2) 年度结转：本年利润 + 利润分配，且不含损益类科目（含损益的归入结转损益）
      //    两者都按「本身或下级」匹配：未分配利润几乎总是明细科目（3104006/310415），
      //    用精确匹配会让导入的年结凭证恒漏标（见 hasRoleOrChild 注释）。
      if (hasRoleOrChild('PROFIT_YEAR') && hasRoleOrChild('PROFIT_RESIDUAL') && !hasPL) return K.CARRY_YE;
      // 2.5) 利润分配：利润分配科目 +（盈余公积或应付股利），且不含本年利润（含本年利润归 CARRY_YE）
      if (hasRole('PROFIT_RESIDUAL') && !hasRole('PROFIT_YEAR') && (hasRole('SURPLUS_RESERVE') || hasRole('DIVIDEND_PAYABLE'))) return K.PROFIT_DIST;
      // 3) 计提折旧：【与 deprVoucherIn() 严格同口径】贷方落在累计折旧科目 + 借方是费用类。
      // 为什么不再依赖 DEPR_FEE 角色科目：导入账套的折旧费用科目是 5401006「折旧」，
      // 而 DEPR_FEE 角色在角色表未配置时会按关键词兜底匹配到「管理费用」，二者对不上，
      // 于是导入的历史折旧凭证识别不出来 —— 表现为「结账清单说本期有待计提折旧，
      // 点计提却被 deprVoucherIn 拦住说该月已存在折旧凭证」，两条路径互相矛盾。
      // 安全性与 deprVoucherIn 相同论证：清理凭证是【借】累计折旧（方向相反），天然不会误命中。
      var accDeprPrefixes = [];
      var accDeprRole = self.subjectRole('ACC_DEPR');
      if (accDeprRole) accDeprPrefixes.push(String(accDeprRole.code));
      // 兼容多累计折旧科目账套（1602 / 1622 等），按名称兜底一并纳入
      (self.state.subjects || []).forEach(function (s) {
        if (/累计折旧/.test(String(s.name || ''))) {
          var c = String(s.code);
          if (accDeprPrefixes.indexOf(c) < 0) accDeprPrefixes.push(c);
        }
      });
      var hasAccDeprCr = es.some(function (e) {
        return num(e.cr) > 0 && accDeprPrefixes.some(function (c) { return String(e.code).indexOf(c) === 0; });
      });
      var hasExpenseDr = es.some(function (e) {
        var s = self.subject(e.code);
        return num(e.dr) > 0 && s && s.cls === 'expense';
      });
      if (hasAccDeprCr && hasExpenseDr) return K.DEPR;
      // 4) 结转销售成本：生产成本 + 库存商品
      if (hasRole('COST_PROD') && hasRole('COST_INV')) return K.CARRY_COST;
      // 5) 工资：应付职工薪酬 +（费用科目=计提 / 银行或现金=发放）；限短凭证，避免误判手工凭证
      if (hasRole('PAYROLL_PAYABLE') && es.length <= 3) {
        if (hasRole('PAYROLL_FEE')) return K.PAYROLL_ACC;
        if (hasRole('BANK') || has('1001')) return K.PAYROLL_PAY;
      }
      // 6/7/8 已随「转出未交增值税 / 计提附加税 / 计提所得税」三个期末模板一并下线（2026-09-18）。
      // 下线理由：真实账套（绅蓝之星、添钰来客）经核对从未使用「转出未交增值税」；
      // 附加税与所得税虽有真实计提，但计税口径（按利润×税率）与账套实际不符，
      // 自动生成的金额不可信，误导风险 > 便利。税款一律由会计按实际申报数手工录入。
      return undefined;
    },

    // 读取凭证的期末业务类型：已打标直接返回，未打标按结构识别（不回写）
    voucherKind: function (v) {
      if (!v) return undefined;
      if (v.kind) return v.kind;
      return this._detectVoucherKind(v);
    },
    // 某期间内指定类型的期末凭证
    periodVouchersOfKind: function (month, kind) {
      var self = this;
      return (this.periodVouchers(month) || []).filter(function (v) {
        return self.voucherKind(v) === kind;
      });
    },
    // 存量凭证类型回填：仅补未打标凭证，识别结果固化到 v.kind（随下次写盘落库）。
    // 已打标的凭证绝不重判——标记是既成事实，不应随科目表配置变化而漂移。
    ensureVoucherKinds: function () {
      var self = this;
      var vs = (this.state && this.state.vouchers) || [];
      var n = 0;
      vs.forEach(function (v) {
        if (v.kind) return;
        var k = self._detectVoucherKind(v);
        if (k) { v.kind = k; n++; }
      });
      return n;
    },

    /* ===================== 结转损益 ===================== */
    // 本期损益类科目（收入/费用）净发生额——「是否需要结转损益」的唯一取数口径。
    // 关键：carryForwardProfit 与 settleChecklist 必须共用本函数。此前二者各自实现
    // （一个取轧差、一个取发生额），口径打架造成「结账说未结转、点结转说无需结转」的死锁。
    // 注：3103/3104 的 cls 为 equity（见 standards.js），本就不会进入 revenue/expense 分支，
    // 此处显式排除仅作防御（科目表被改坏时不致污染损益）。
    periodProfitNet: function (month) {
      var self = this;
      var rev = 0, exp = 0;
      (this.periodVouchers(month) || []).forEach(function (v) {
        v.entries.forEach(function (e) {
          var s = self.subject(e.code);
          if (!s) return;
          if (e.code === PROFIT_CODE || e.code === '3104') return;
          if (s.cls === 'revenue') rev += num(e.cr) - num(e.dr);
          else if (s.cls === 'expense') exp += num(e.dr) - num(e.cr);
        });
      });
      return { rev: rev, exp: exp };
    },
    // 本期损益结转状态：以「是否存在结转损益凭证」为准（按 v.kind 识别，兼容导入凭证）。
    // 返回 { done, vouchers }——调用方据此拦截，并可从 vouchers 取到凭证号用于提示/删除。
    carryForwardState: function (month) {
      var vs = this.periodVouchersOfKind(month, this.VOUCHER_KINDS.CARRY_PL);
      return { done: vs.length > 0, vouchers: vs };
    },
    // 本期结转损益的**四态判定 —— 唯一判定点**，供 settleChecklist / carryForwardProfit / 期末处理批量生成共用。
    // 【为什么必须单点】「是否有结转损益凭证」（carryForwardState）与「本期损益净额是否为零」
    // （periodProfitNet）是两个各自正确的口径，单看任何一个都会在下面的场景里给出相反结论：
    //   结转损益之后，用户又删/改了本期的损益凭证 → 结转凭证没变、但损益净额不再为零。
    //   只看"有没有结转凭证" → 答「已结转，请勿重复」；只看"净额是否为零" → 答「未结转，请先结转」。
    //   两句提示互相矛盾，用户被踢皮球（在「新建账套 + 随机数据」测试中复现并锁定，见 tools/test_newbook_fuzz.js）。
    // 四态：none（无损益发生）/ todo（需要结转）/ ok（已结转且仍有效）/ stale（结转凭证已过时，需重做）。
    // 注：stale 并非只有未结账期才可能出现 —— 结账检查项被降级后强制结账，也能让已结账月停在 stale；
    //     这类月份由 carryForwardProfit 的 isPeriodClosed 守卫兜住，返回「该月已结账，请先反结账」。
    //     （已结账月停在 stale 本身由 tools/verify_invariants.js 的 I13 单独巡逻。）
    // 【新增消费方时必做】①只准消费本函数的返回值，不得再自行调 periodProfitNet / carryForwardState
    //   或按 CARRY_PL 过滤凭证来判状态（静态卡口：tools/check_single_source.js 的 carry-state-fork 规则）；
    //   ②在 tools/verify_invariants.js 的 I14 与 tools/test_newbook_fuzz.js 的「状态→出口」契约表里补断言 ——
    //   这类缺陷不在数字层（stale 态下账仍然是平的），数字不变量天然看不见，只有跨消费方断言能兜住。
    carryForwardStatus: function (month) {
      var vs = this.periodVouchersOfKind(month, this.VOUCHER_KINDS.CARRY_PL);
      var net = this.periodProfitNet(month);
      var need = net.rev !== 0 || net.exp !== 0;
      var exists = vs.length > 0;
      var nums = vs.map(function (v) { return (v.word || '转') + '-' + v.no; }).join('、');
      return {
        state: exists ? (need ? 'stale' : 'ok') : (need ? 'todo' : 'none'),
        exists: exists, need: need, vouchers: vs, nums: nums, net: net
      };
    },
    // 【冻结】结转损益：行为已由自动化守护锁定 —— 幂等见 tools/verify_invariants.js I6，
    // 口径见 tools/verify_books_audit.js 与 verify_invariants 的 I11（结转损益 = 利润表逐期对账）。
    // 纯可读性改动（花括号/缩进/拆辅助函数）不改业务口径，风险 > 收益，默认不动；
    // 确需重构时：单独开一轮，改完立即跑上述两脚本，全绿才算完成（决策记录见 CHANGELOG 2026-09-12）。
    // 2026-09-29：幂等分支改用 carryForwardStatus() 四态判定（修「孤立结转凭证」提示矛盾），
    //   口径与取数一字未动，仅"已存在结转凭证但净额不为零"这一态从「已结转请勿重复」改为明确的过时指引。
    carryForwardProfit: function (month, opts) {
      opts = opts || {};
      if (this.isPeriodClosed(month)) return { ok: false, state: 'closed', msg: '该月已结账，请先反结账' };
      // 取数口径与 settleChecklist 完全一致（共用 periodProfitNet），杜绝两边打架。
      var vs = this.periodVouchers(month);
      var self = this;
      // 幂等（财务规范：一个期间只能结转一次损益）：按 v.kind 定位结转凭证，
      // 兼容导入账套（其凭证无 summary，摘要正则恒不命中，必须靠结构识别）。
      // 但「是否存在结转凭证」不足以判定"已结转"——结转后损益凭证被删改，结转凭证会过时，
      // 故必须与「本期是否已结平」交叉判断（四态判定见 carryForwardStatus）。
      // store 层不自动删除凭证（沿用「拒绝 + 提示先删旧凭证，由 UI 确认后重做」的既有约定）。
      var st = this.carryForwardStatus(month);
      var totalRev = st.net.rev, totalExp = st.net.exp;
      if (st.exists) {
        return st.state === 'stale'
          ? { ok: false, state: 'stale',
              msg: '本期结转凭证与当前损益发生额不一致，请点「重新结转损益」重新生成（将先删除旧结转凭证 ' + st.nums + '）',
              vouchers: st.vouchers }
          : { ok: false, state: 'ok',
              msg: '本期损益已结转，请勿重复；如需重做请先删除结转凭证（' + st.nums + '）',
              vouchers: st.vouchers };
      }
      if (totalRev === 0 && totalExp === 0)
        return { ok: false, state: 'zero', msg: '本期损益净额为零，无需结转' };

      // 汇总各收入/费用科目净发生额，逐一结转（排除结转科目 3103/3104，与上面一致）
      var map = {};
      vs.forEach(function (v) {
        v.entries.forEach(function (e) {
          var s = self.subject(e.code);
          if (!s) return;
          if (e.code === PROFIT_CODE || e.code === '3104') return; // 排除结转科目
          if (s.cls === 'revenue' || s.cls === 'expense') {
            var net = 0;
            if (s.cls === 'revenue') net = num(e.cr) - num(e.dr);
            else net = num(e.dr) - num(e.cr);
            if (net) { map[e.code] = (map[e.code] || 0) + net; }
          }
        });
      });
      /* 按科目性质分成收入类 entriesRev 和费用类 entriesExp。
       * 【与金蝶逐条对齐的三条规则】实测两本真实账套全部 86 张结转损益凭证（收入 40 / 费用 46，0 异常）：
       *   ① 科目一律按**编码升序**排版，与凭证录入顺序无关 —— 故必须显式 sort()，
       *      不能依赖 Object.keys 的插入序（以前恰好是升序，靠的是录入习惯，不是规则）；
       *   ② 收入凭证：各收入科目在前，本年利润恒在**末行**；
       *   ③ 费用凭证：本年利润恒在**首行**，各费用科目在后（见下方 unshift）。
       *   分录摘要统一「结转本期损益」（金蝶 1657 条分录里占绝对多数；本系统原为「结转+科目名」，
       *   重新结转后与金蝶比对会整片不一致，但金额并无差异 —— 典型"看着不同、其实一样"的假差异）。 */
      var entriesRev = [], entriesExp = [];
      Object.keys(map).sort().forEach(function (code) {
        var s = self.subject(code);
        var amt = map[code];
        if (s.cls === 'revenue') {
          entriesRev.push({ code: code, name: s.name, summary: '结转本期损益', dr: amt, cr: 0 });
        } else {
          entriesExp.push({ code: code, name: s.name, summary: '结转本期损益', dr: 0, cr: amt });
        }
      });
      var net = totalRev - totalExp;
      var profitCode = opts.targetSubj || (this.subjectRole('PROFIT_YEAR') || { code: PROFIT_CODE }).code;
      var profitName = this.subject(profitCode) ? this.subject(profitCode).name : '本年利润';
      var savedVouchers = [];
      var baseV = {
        word: opts.word || this.state.param.voucherWord || '记',
        date: (opts && opts.date) || lastDay(month), attach: 0,
        kind: this.VOUCHER_KINDS.CARRY_PL
      };
      var doSave = function (entries) {
        if (!entries.length) return null;
        // 结转凭证 entries 由程序生成，理论上借贷平衡；但若前面科目汇总存在 rounding 误差，
        // 最后一条「本年利润」分录的金额可能与汇总项差几分钱，导致 addVoucher 拒绝。
        // 这里做一次预检：若发现不平衡，调整最后一条 entries 的金额让它平衡（plug 分录）。
        var _bal = self.voucherBalance(entries);
        if (!_bal.balanced) {
          var _diff = round2(_bal.dr - _bal.cr);
          /* 配平必须落在「本年利润」这条轧差分录上。
           * 以前本年利润恒在末行，直接取 entries[last] 恰好正确；现在费用凭证把它移到首行
           * （对齐金蝶），若仍取 last 就会去改某个**费用科目**的金额 —— 账虽然是平的，
           * 但被改的是业务科目，等于悄悄改了成本费用（比不平更糟）。故先按科目定位，
           * 找不到才退回末行（separate=false 的合并模式仍把本年利润放末行）。 */
          var _plug = null;
          for (var _i = entries.length - 1; _i >= 0; _i--) {
            if (String(entries[_i].code) === String(profitCode)) { _plug = entries[_i]; break; }
          }
          if (!_plug) _plug = entries[entries.length - 1];
          if (_diff > 0) _plug.cr = round2(num(_plug.cr) + _diff);   // 借 > 贷 → 补贷
          else if (_diff < 0) _plug.dr = round2(num(_plug.dr) - _diff); // 贷 > 借 → 补借
          // 必须留痕：plug 会**悄悄改变金额**，若汇总环节真有错会被它掩盖。
          // 差几分属正常的逐科目 round2 累积，差到「元」级则说明汇总有问题，需人工核查。
          var _msg = '[结转] 损益结转借贷差 ' + yuanFmt(_diff) + ' 元，已调整末笔分录配平';
          console.warn(_msg + (Math.abs(_diff) >= AMT_SCALE ? '（差额较大，请核查科目汇总！）' : ''));   // 阈值 1 元（AMT_SCALE 个单位 = 1 元）
        }
        var v = Object.assign({}, baseV, { entries: entries });
        v.summary = opts.summary || ('结转' + month + '损益');
        var r = self._addVoucher(v);
        if (r && r.ok !== false) savedVouchers.push(r);
        return r;
      };
      // separate=true（默认）：收入→3103（贷）一张、费用→3103（借）一张
      if (opts.separate !== false) {
        var saved1 = null, saved2 = null;
        // 凭证 1：收入类 → 本年利润（3103 在**末行**，与金蝶一致）
        if (entriesRev.length || totalRev !== 0) {
          var e1 = entriesRev.slice();
          if (totalRev !== 0) e1.push({ code: profitCode, name: profitName, summary: '结转本期损益', dr: 0, cr: totalRev });
          saved1 = doSave(e1);
        }
        // 凭证 2：成本费用类 → 本年利润（3103 在**首行**，与金蝶一致；原实现放末行，比对时首行对不上）
        if (entriesExp.length || totalExp !== 0) {
          var e2 = entriesExp.slice();
          if (totalExp !== 0) e2.unshift({ code: profitCode, name: profitName, summary: '结转本期损益', dr: totalExp, cr: 0 });
          saved2 = doSave(e2);
        }
        if (!saved1 && !saved2) return { ok: false, msg: '结转损益失败' };
      } else {
        // 同时结转（一张净额，旧逻辑）
        var entriesAll = entriesRev.concat(entriesExp);
        if (net !== 0) {
          if (net > 0) entriesAll.push({ code: profitCode, name: profitName, summary: '结转本期损益', dr: 0, cr: net });
          else entriesAll.push({ code: profitCode, name: profitName, summary: '结转本期损益', dr: -net, cr: 0 });
        }
        if (!entriesAll.length) return { ok: false, msg: '结转损益失败：无损益类科目' };
        doSave(entriesAll);
      }
      this.backupNow();
      return { ok: true, state: 'done', vouchers: savedVouchers, totalRev: totalRev, totalExp: totalExp, net: net };
    },

    /* ===================== 年末结转本年利润 ===================== */
    // 12 月结账前，结转损益后需把「本年利润 3103」余额结平，
    // 转入「利润分配-未分配利润 3104」。盈利：借 3103 贷 3104；亏损反向。
    // 缺此步会导致跨年资产负债表「未分配利润」年初数失真（3103 未清零、未并入 3104）。
    carryYearEnd: function (month, opts) {
      opts = opts || {}; // 下面要用 opts.date（此前漏声明：函数签名只有 month，引用 opts 会抛
      // ReferenceError，导致 12 月年结在「本年利润有余额」时直接崩溃 —— 空余额时提前 return 掩盖了它）
      if (!month || month.substring(5, 7) !== '12')
        return { ok: false, msg: '仅 12 月需结转本年利润' };
      if (this.isPeriodClosed(month)) return { ok: false, msg: '该月已结账，请先反结账' };
      // 幂等保护（财务大忌：重复生成同额凭证）：按 v.kind 定位年度结转凭证。
      // 原实现仅用摘要正则 /年度本年利润/，导入凭证无 summary 时恒不命中，
      // 会导致同一 12 月重复生成年结凭证（错账）。改用结构识别后对导入账套同样有效。
      var existedYE = this.periodVouchersOfKind(month, this.VOUCHER_KINDS.CARRY_YE);
      if (existedYE.length) {
        var yeNums = existedYE.map(function (v) { return (v.word || '转') + '-' + v.no; }).join('、');
        return { ok: false, msg: '本期已生成 ' + existedYE.length + ' 张结转本年利润凭证（' + yeNums + '），请勿重复；如需重做请先删除旧凭证', vouchers: existedYE };
      }
      var profit = this.subjectRole('PROFIT_YEAR');
      var undist = this.subjectRole('PROFIT_RESIDUAL');
      if (!profit || !undist) return { ok: false, msg: '缺失本年利润/利润分配科目' };
      // 本年利润余额（含本期结转损益后）：走单点口径，与结账清单 yearend 检查完全同源。
      // 原实现硬编码 PROFIT_CODE 取余额、却用 subjectRole 生成分录 —— 两者一旦不是同一编码
      // （换准则 / 只建明细科目），就会误报「缺失本年利润科目」而 12 月无法年结。
      var bal = this.profitYearBalance(month);
      if (bal === null) return { ok: false, msg: '缺失本年利润科目' };
      if (bal === 0) return { ok: false, msg: '本年利润无余额，无需结转' };
      var entries;
      if (bal > 0) {
        // 盈利：借 本年利润 贷 利润分配-未分配利润
        entries = [
          { code: profit.code, name: profit.name, summary: '结转本年利润至未分配利润', dr: bal, cr: 0 },
          { code: undist.code, name: undist.name, summary: '结转本年利润至未分配利润', dr: 0, cr: bal }
        ];
      } else {
        // 亏损：借 利润分配-未分配利润 贷 本年利润
        entries = [
          { code: undist.code, name: undist.name, summary: '结转本年利润至未分配利润', dr: -bal, cr: 0 },
          { code: profit.code, name: profit.name, summary: '结转本年利润至未分配利润', dr: 0, cr: -bal }
        ];
      }
      var v = {
        word: this.state.param.voucherWord || '记', date: (opts && opts.date) || lastDay(month), attach: 0,
        summary: '结转 ' + month.substring(0, 4) + ' 年度本年利润',
        kind: this.VOUCHER_KINDS.CARRY_YE, // 期末业务类型标记（幂等/结账检查按此识别，不依赖摘要）
        entries: entries
      };
      var saved = this._addVoucher(v);
      if (!saved || saved.ok === false) {
        return { ok: false, msg: (saved && saved.msg) || '年末结转失败' };
      }
      this.backupNow(); // 年末结转利润高风险，强制立即备份
      return { ok: true, voucher: saved, amount: Math.abs(bal) };
    },

    /* ===================== 年末利润分配 ===================== */
    // 12 月结账前，结转本年利润（3103→3104）后，按净利润提取盈余公积、分配股利。
    // 结账方案（GLServiceType FID=8/9/10）：法定盈余公积 10%、任意盈余公积 10%、应付股利 30%。
    // 本软件合并法定/任意盈余公积为「盈余公积」20%、应付股利 30%（默认比例）；
    // 账套无对应明细科目时仅对存在的科目生成分录（灵活适配小企业简化科目）。
    carryProfitDistribute: function (month) {
      if (!month || month.substring(5, 7) !== '12')
        return { ok: false, msg: '仅 12 月可进行利润分配' };
      if (this.isPeriodClosed(month)) return { ok: false, msg: '该期已结账，请先反结账' };
      // 必须先结转本年利润（3103→3104），否则基数（净利润/未分配利润）失真
      var ye = this.periodVouchersOfKind(month, this.VOUCHER_KINDS.CARRY_YE);
      if (!ye.length) return { ok: false, msg: '请先结转本年利润，再进行利润分配' };
      // 幂等保护（同 carryYearEnd）：按 v.kind 定位，避免重复生成错账
      var old = this.periodVouchersOfKind(month, this.VOUCHER_KINDS.PROFIT_DIST);
      if (old.length) {
        var nums = old.map(function (v) { return (v.word || '转') + '-' + v.no; }).join('、');
        return { ok: false, msg: '本期已生成 ' + old.length + ' 张利润分配凭证（' + nums + '），请勿重复；如需重做请先删除旧凭证', vouchers: old };
      }
      var undist = this.subjectRole('PROFIT_RESIDUAL');
      if (!undist) return { ok: false, msg: '缺失利润分配科目' };
      var self = this, year = month.slice(0, 4);
      // 净利润基数取自「结转本年利润」凭证金额。
      // 注意：已结账账套中损益科目已被结转凭证平掉，profitStatement 逐分录累加会因
      // 「借费用 贷3103」「借3103 贷收入」导致发生额重复计入而失真；故直接以 CARRY_YE
      // 凭证中 借3103(本年利润) / 贷3104(利润分配-未分配利润及其明细) 的金额为准。
      /* 【2026-09-26 收口】此处原先自带一份 `var R = x => Math.round(x*100)/100` ——
         round2 的**重复实现**，且比规范版少了 `-0` 归一（见 round2 注释：(-0).toLocaleString 会显示
         "-0.00"、写进 Excel 也可能带负号）。同一口径两份实现，改一处必漏另一处，故直接用 round2。 */
      var undistCode = String(undist.code);        // 利润分配（含其明细，按前缀匹配）
      /* 【2026-10-22 修复金额翻倍】原实现把年结凭证的**两侧各加一次**：
           3103 借方 += dr  →  得 +net
           3104 贷方 += cr  →  再加 +net（同一笔金额，借贷必然相等）
         实测合成账套：净利润 1 亿元 → net 变 2 亿元，提取盈余公积/分配股利全部翻倍。
         此前一直没暴露：导入账套年结凭证识别不出，函数恒被「请先结转本年利润」挡住，
         这段代码从未真正执行过（历史账套里 profitDist 凭证 0 张，确认无脏数据）。
         现只取「利润分配」一侧的净额（贷 − 借）：它就是转入未分配利润的金额，
         亏损年度为负数，天然落到下面的 !(net>0) 分支，不会误分配。 */
      var net = 0;
      ye.forEach(function (v) {
        v.entries.forEach(function (e) {
          var c = String(e.code);
          if (c === undistCode || c.indexOf(undistCode) === 0) net += num(e.cr) - num(e.dr);
        });
      });
      net = round2(net);
      if (!(net > 0)) return { ok: false, msg: '本期无可供分配的净利润（本年利润结转金额 ' + money(net) + '）' };   // net 是 0.0001 元整数
      // 找科目：优先明细（310101 法定 / 310102 任意 / 2232 应付利润），回退父科目或名称匹配
      function findSub(kw, code) {
        var s = code ? self.subject(code) : null; if (s) return s;
        return self.subjects().filter(function (x) { return x.name && x.name.indexOf(kw) >= 0; })[0];
      }
      var legal = findSub('法定盈余公积', '310101');
      var disc = findSub('任意盈余公积', '310102');
      var div = this.subjectRole('DIVIDEND_PAYABLE') || findSub('应付利润', '2232');
      var surplus = this.subjectRole('SURPLUS_RESERVE');
      var entries = [];
      var alloc = 0;
      /* 【2026-10-22 修复运行时崩溃】此处原为 R(net*0.10) 等 5 处调用，而局部 `var R = x => …`
         已在 2026-09-26「round2 重复实现收口」时被删除、调用点却没跟着改 ——
         一点「利润分配」就抛 ReferenceError（页面表现为按钮报错、账没生成）。
         此前一直没暴露：导入账套的年结凭证识别不出，本函数恒被前置条件「请先结转本年利润」
         挡住，崩溃路径根本走不到；修好年结识别后立刻暴露，故一并修掉。
         ⚠ 不能用 round2 代替 R：round2 是「元级保留两位小数」的对外口径，而此处的 net / 生成
           分录金额都是**内部定点整数**（1 元 = 10000 单位），对它做 ×100/100 不等于「归一到分」。
         【2026-11-04】取整口径改为「分」：原实现 Math.round(parent * p) 只归到 0.0001 元，
           于是 10% 会生成 123.4568 这种分以下金额；会计最小单位是分，故统一 round 到 AMT_CENT
           （100 个最小单位 = 1 分）。三项比例各自取整后，借方合计仍等于各项之和，借贷天然平衡。 */
      function pct(parent, p) { return Math.round(parent * p / AMT_CENT) * AMT_CENT; }   // 定点整数按比例取整到「分」
      if (legal) { var a = pct(net, 0.10); entries.push({ code: legal.code, name: legal.name, summary: '提取法定盈余公积', dr: 0, cr: a }); alloc += a; }
      if (disc) { var b = pct(net, 0.10); entries.push({ code: disc.code, name: disc.name, summary: '提取任意盈余公积', dr: 0, cr: b }); alloc += b; }
      // 无明细科目时回退：合并计提盈余公积 20%（法定+任意）
      if (!legal && !disc && surplus) { var c = pct(net, 0.20); entries.push({ code: surplus.code, name: surplus.name, summary: '提取盈余公积', dr: 0, cr: c }); alloc += c; }
      if (div) { var d = pct(net, 0.30); entries.push({ code: div.code, name: div.name, summary: '分配股利', dr: 0, cr: d }); alloc += d; }
      if (!entries.length) return { ok: false, msg: '未找到盈余公积/应付股利科目，请先在「科目」中增设利润分配明细科目，或使用自定义结转模板' };
      entries.unshift({ code: undist.code, name: undist.name, summary: '利润分配（提取盈余公积及分配股利）', dr: alloc, cr: 0 });
      var v = {
        word: this.state.param.voucherWord || '记', date: lastDay(month), attach: 0,
        summary: '分配 ' + year + ' 年度利润',
        kind: this.VOUCHER_KINDS.PROFIT_DIST,
        entries: entries
      };
      var saved = this._addVoucher(v);
      if (!saved || saved.ok === false) return { ok: false, msg: (saved && saved.msg) || '利润分配失败' };
      this.backupNow(); // 利润分配高风险，强制立即备份
      return { ok: true, voucher: saved, amount: alloc, netProfit: net };
    },

    // 注：原「期末调汇（exchangeAdjust）」外币核算功能已整体下线（产品定为纯本币人民币记账），
    // 相关入口（设置-币别、科目外币核算、结账-期末调汇卡片）已同步移除。
    // 旧账套若历史存在「期末调汇」摘要凭证，保留原样不再重复生成，报表口径不受影响。

    /* ===================== 结账/反结账 ===================== */
    isPeriodClosed: function (month) {
      if (!this.state.closedPeriods) this.state.closedPeriods = [];
      return this.state.closedPeriods.indexOf(month) >= 0;
    },
    // 系统模板默认启用，用户可在设置里停用
    settleTplDefaultEnabled: function (id) {
      // vat / surTax / incTax 三个模板已下线（2026-09-18）；
      // cost（结转销售成本）2026-11-03 整体下线（见 trialBalance 上方的下线说明）；
      // 系统模板：profit（结转损益）+ dep（计提折旧，2026-12-22 恢复到期末处理页并默认启用）。
      return id === 'profit' || id === 'dep';
    },
    // 系统模板当前是否启用：profit / dep 始终启用、不可停用（2026-12-22）
    settleTplEnabled: function (id) {
      if (id === 'profit' || id === 'dep') return true;
      var tpls = this.state.settleTemplates;
      if (!tpls || !Array.isArray(tpls)) return this.settleTplDefaultEnabled(id);
      for (var i = 0; i < tpls.length; i++) {
        if (tpls[i].id === id) return tpls[i].enabled !== false;
      }
      return this.settleTplDefaultEnabled(id);
    },
    // 结账前检查清单（损益结转 + 借贷平衡是硬性条件；
    // 折旧/调汇/税费等启用的期末处理模板为提示项，未完成时结账需确认）。
    // 返回 [{ key, label, status: 'ok'|'fail'|'warn', tip }]
    // 部分 fail 项（vbal/ghost）属于硬错误，**不可被 checkOverrides 降级**——
    // 借贷不平或存在幽灵科目的账绝对不能结账，用户强制也不行。
    // 其余 fail 项（结转损益/本年利润等）可通过 checkOverrides 降级为 warn，
    // 再由 opts.force 跳过——给极端场景（如导入账套无损益结转结构）留口子。
    settleChecklist: function (month) {
      var self = this;
      // 硬错误键：绝对不可被降级的检查项
      var NON_OVERRIDABLE_KEYS = { vbal: true, ghost: true };
      var vs = this.periodVouchers(month);
      var est = this.profitStatement(month);
      var checks = [];
      function add(key, label, status, tip) {
        var ov = (self.state.param && self.state.param.checkOverrides) || {};
        var o = ov[key];
        // 硬错误键不可被降级
        if (!NON_OVERRIDABLE_KEYS[key]) {
          if (o === 'warn' && status === 'fail') status = 'warn';   // 降级为提醒
          if (o === 'block' && status === 'warn') status = 'fail';  // 升级为拦截
        }
        checks.push({ key: key, label: label, status: status, tip: tip });
      }
      // 期末处理凭证是否已生成：一律按 v.kind 判定（结构识别，兼容导入的无摘要凭证）。
      // 此前用摘要正则（/结转.*损益/、/计提.*折旧/ …），对导入凭证恒不命中，
      // 导致这些项在账套上永远显示「未生成/建议生成」，且幂等保护形同虚设。
      function kindCount(kind) { return self.periodVouchersOfKind(month, kind).length; }

      // 1. 凭证借贷平衡（硬性：本期内任意凭证借贷不平则拦截结账）
      /* 【2026-11-03】判平口径 = 分（见 AMT_CENT）：≥1 分不平 → fail（硬拦，仍不可降级）；
         <1 分的源账套 4 位小数残差 → 视为已平衡，直接 ok（不再作为 warn 让用户逐期确认）。 */
      var vBad = [];
      vs.forEach(function (v) {
        var r = self.voucherBalance(v.entries);
        if (r.centBalanced) return;
        vBad.push((v.word || '记') + '-' + (v.no != null ? v.no : '') + '（差 ' + yuanSubFmt(r.diff) + ' 元）');
      });
      if (vBad.length) {
        add('vbal', '凭证借贷平衡', 'fail',
          '本期存在借贷不平衡的凭证 ' + vBad.slice(0, 5).join('、') + (vBad.length > 5 ? ' 等' : '') + '，请修正后再结账');
      } else {
        add('vbal', '凭证借贷平衡', 'ok', '本期凭证借贷均已平衡');
      }

      // 1.2 凭证号连续性（提示：软删凭证会导致活动列表断号，但号仍在系统中未丢失）
      var byWord = {};
      vs.forEach(function (v) {
        var w = v.word || '记';
        if (!byWord[w]) byWord[w] = [];
        byWord[w].push(v.no);
      });
      var gapTips = [];
      for (var wd in byWord) {
        var nos = byWord[wd].sort(function (a, b) { return a - b; });
        for (var i = 1; i < nos.length; i++) {
          if (nos[i] - nos[i - 1] > 1) {
            gapTips.push(wd + '-' + (nos[i - 1] + 1) + '~' + (nos[i] - 1));
          }
        }
      }
      if (gapTips.length) {
        add('vseq', '凭证号连续', 'warn', '本期存在断号：' + gapTips.join('、') + '（已删除的凭证可在回收站还原）');
      } else {
        add('vseq', '凭证号连续', 'ok', '本期凭证号连续无断号');
      }

      // 1.6 幽灵科目检查（硬性：任何分录 e.code 不在科目表中都会被总账静默漏算，必须拦截）
      var codeSet = {};
      self.subjects().forEach(function (s) { codeSet[s.code] = true; });
      var ghost = [];
      vs.forEach(function (v) {
        (v.entries || []).forEach(function (e) {
          if (!codeSet[e.code]) ghost.push(v.word + '-' + v.no + '(' + (e.code || '空') + ')');
        });
      });
      if (ghost.length) {
        add('ghost', '科目代码完整性', 'fail', '存在不在科目表中的分录（幽灵科目）：' + ghost.slice(0, 5).join('、') + (ghost.length > 5 ? ' 等' : ''));
      } else {
        add('ghost', '科目代码完整性', 'ok', '本期所有分录的科目代码均在科目表中');
      }

      // 2. 损益结转（硬性：本期损益净额非 0 则必须结转）
      // 判定统一走 carryForwardStatus()（唯一判定点），与 carryForwardProfit 严格同源 ——
      // 既避免「结账说未结转、点结转说无需结转」的死锁（曾出现于导入账套），
      // 也避免「结转凭证还在、但其对应损益凭证已被删改」时两处提示互相矛盾（2026-09-29 修）。
      // 文案另用利润表发生额口径区分「已结转」与「本期确无损益」，避免误导。
      var cs = self.carryForwardStatus(month);
      var hasPLActivity = num(est.totalRevenue) !== 0 || num(est.totalExpense) !== 0;
      if (!cs.need) {
        add('carry', '结转损益', 'ok', hasPLActivity ? '损益已结转（本期损益净额已清零）' : '本期无损益发生');
      } else if (cs.exists) {
        // stale：结转凭证仍在但净额不为零 → 结转凭证已过时，光说"未结转，请先结转"会把用户引到必然失败的路径上。
        // 此处文案必须与 carryForwardProfit 的 stale 提示同口径（同一个出口：重新结转）。
        add('carry', '结转损益', 'fail',
          '本期结转凭证与当前损益发生额不一致，请点「重新结转损益」重新生成（将先删除旧结转凭证 ' + cs.nums + '）');
      } else {
        add('carry', '结转损益', 'fail', '本期损益未结转，请先结转损益');
      }

      // 2.5 结转本年利润（硬性，仅 12 月）：年末须把「本年利润 3103」结平转入
      // 「利润分配-未分配利润 3104」，否则跨年资产负债表「未分配利润」年初数失真
      // （3103 未清零、未并入 3104）。此前 carryYearEnd() 已实现但全工程零调用（死代码），
      // 此处将其接入结账检查，使 12 月未结转时被拦截并可见。
      if (String(month).substring(5, 7) === '12') {
        // 科目口径单点：此前硬编码 '3104' / PROFIT_CODE，用户把科目换成别的编码
        // （或未分配利润只有明细科目）时，会恒判「无利润分配科目，跳过年度结转」——
        // 那是把「没做」显示成「不用做」，最坏的一种误报。改走科目角色，与 carryYearEnd 同源。
        var undistRole = self.subjectRole('PROFIT_RESIDUAL');
        if (!undistRole) {
          add('yearend', '结转本年利润', 'ok', '无利润分配科目，跳过年度结转');
        } else {
          // 与 carryYearEnd 同源：取不到行按 0 处理（本项只做提示，不因此拦截结账）。
          var pBal = self.profitYearBalance(month) || 0;
          // 按 v.kind 判定：原摘要正则对导入凭证恒不命中，
          // 会让 12 月永远判「未结转本年利润」而卡死结账。
          var yeDone = kindCount(self.VOUCHER_KINDS.CARRY_YE) > 0;
          // 【分支顺序】先看「有没有年结凭证」，再看余额：
          // 两者都成立时（余额已结平 = 结转成功的常态），旧写法先命中 pBal===0 而提示
          // 「本年利润无余额，无需结转」—— 把「已结转」说成「不用结转」，用户以为年结没做。
          // 实测两本账套 3 个 12 月（添钰 2025-12、绅蓝 2024-12/2025-12）全部落在这个分支上。
          if (yeDone) {
            add('yearend', '结转本年利润', 'ok',
              '本年利润已结转至未分配利润' + (pBal === 0 ? '' : '（当前余额 ' + money(pBal) + '，为结转后新发生）'));
          } else if (pBal === 0) {
            add('yearend', '结转本年利润', 'ok', '本年利润无余额，无需结转');
          } else {
            add('yearend', '结转本年利润', 'fail',
              '12 月须结转本年利润（当前余额 ' + money(pBal) + '）至未分配利润，否则跨年未分配利润失真');
          }
        }
      }

      // 3. 计提折旧（提示项：本期是否有待折旧资产）
      // 【2026-12-22】「计提折旧」恢复为结账页系统默认模板（dep）：系统模板始终启用、
      // 不可停用（见 settleTplEnabled），故本项始终参与检查；保留 settleTplEnabled('dep')
      // 判断保持口径单点（若将来允许停用则自动跟随）。
      // 【2026-11-02】判据与「实际计提」同源的单点 assetDeprDue —— 它已含全部跳过条件
      // （本月已计提→0 的幂等保护、次月起提、本月新购不提、已提满、已清理、无购置日）。
      // 旧写法自己拼 status + deprMonth + assetMonthlyDepr>40，与 assetDeprDue 口径分叉：
      // 实测「本月新购」的卡被清单算作待计提（19 项），点计提却只提 18 项，两句提示互相打架
      // （与结转损益此前「一句说已结转、一句说未结转」是同一类缺陷）。 */
      if (self.settleTplEnabled('dep')) {
        var faDue = self.state.fixedAssets.filter(function (fa) { return self.assetDeprDue(fa, month) > 0; });
        var depCnt = kindCount(self.VOUCHER_KINDS.DEPR);
        if (!faDue.length) {
          add('dep', '计提折旧', 'ok', depCnt ? ('折旧已计提 ' + depCnt + ' 张') : '本期无待折旧资产');
        } else {
          // 已计提但仍有余量（中途新增卡片、补提历史月份）：两句都说，避免从"误报"变成"漏报"
          add('dep', '计提折旧', 'warn', depCnt
            ? ('折旧已计提 ' + depCnt + ' 张，另有 ' + faDue.length + ' 项资产待计提折旧')
            : ('本期有 ' + faDue.length + ' 项资产待计提折旧'));
        }
      }

      // 4.（原期末调汇提示项已随外币功能下线移除，序号不再回填以免历史规则错位）

      // 5. 结转销售成本（2026-11-03 功能下线，检查项一并移除）
      // 原先是「模板启用且本期有收入」时提示结转；实测两本账套从未使用该模板（见
      // trialBalance 上方的下线说明），保留一个永远 ok/warn 的检查项只会制造噪音。

      // 6/7/8「转出未交增值税 / 计提附加税 / 计提所得税」三个期末模板已下线（2026-09-18），
      // 不再纳入结账检查。理由见 _detectVoucherKind 处注释：账套从未使用增值税转出，
      // 且按「利润×税率」测算的税额与实际申报口径不符，自动生成的金额不可信。
      // 税款一律由会计按实际申报数手工录入凭证。

      // 9. 科目余额检查（标准结账守卫；小公司可在「检查项处置」里降级/关闭）
      // 取数口径复用 generalLedger（行已带 normal/endDr/endCr），与报表一致。
      var glRows = self.generalLedger(month) || [];
      function endBalOf(code) {
        var r = glRows.filter(function (x) { return x.code === code; })[0];
        if (!r) return null;
        return r.normal === 'cr' ? (num(r.endCr) - num(r.endDr)) : (num(r.endDr) - num(r.endCr));
      }
      // 现金/银行/其他货币资金期末出现贷方余额（赤字）—— 判定规则见下，默认只提醒不拦截
      var cashAccts = (self.cashAccounts ? self.cashAccounts() : []).map(function (s) { return s.code; });
      var negCash = cashAccts.filter(function (c) { var b = endBalOf(c); return b !== null && b < 0; });
      // 现金及现金等价物「期末余额是否存在异常」默认【不参与检查】。
      // 真实账套常见「已停用账户历史挂账」「POS 机在途资金」等合理贷方余额，若硬拦会让账永远结不掉。
      // 故降级为提醒：仍显示在清单里提醒核查，但不阻止结账（用户可在「检查项处置」里升级为拦截）。
      if (negCash.length) add('cashNeg', '货币资金赤字', 'warn', '以下科目期末为贷方余额（赤字）：' + negCash.join('、') + '，请核查（已停用账户挂账、POS 在途资金等属常见情况）');
      else add('cashNeg', '货币资金赤字', 'ok', '货币资金余额正常（无赤字）');
      // 应收(1122)/应付(2202) 出现反向余额 → 仅提醒（可能为重分类事项）
      var ar = endBalOf('1122');
      if (ar !== null && ar < 0) add('arRev', '应收账款反向余额', 'warn', '应收账款为贷方余额，可能为预收款项未重分类');
      else add('arRev', '应收账款反向余额', 'ok', '应收账款余额方向正常');
      var ap = endBalOf('2202');
      if (ap !== null && ap < 0) add('apRev', '应付账款反向余额', 'warn', '应付账款为借方余额，可能为预付款项未重分类');
      else add('apRev', '应付账款反向余额', 'ok', '应付账款余额方向正常');

      // 10. 财务初始余额试算平衡（硬性：未处理不允许结账）
      // 11. 资产负债表是否平衡（硬性：未处理不允许结账）
      // 判定完全复用运行期自检 runSelfTest(month) —— 单一实现，杜绝「横幅说不平、结账说能结」的打架。
      //   · 期初借贷不平            → error → fail
      //   · 资产负债表差额 ≈ 未结转损益净额 → warn（结转损益后自动平衡，由第 4 项 carry 兜底拦截）
      //   · 其余资产负债表不平      → error → fail
      var stt = this.runSelfTest(month);
      // 按稳定 key 反查（不再按中文标签子串匹配）：标签文案可随意改，key 不动就不会失配；
      // key 真被改了，tools/check_selftest_keys.js 会红。
      function pickSelfTestItem(key) {
        var hit = null;
        (stt.items || []).forEach(function (it) {
          if (hit) return;
          if (it.key === key) hit = it;
        });
        return hit;
      }
      var stInit = pickSelfTestItem('openingBal');
      if (stInit) add('initBal', '财务初始余额试算', 'fail', stInit.detail || '期初余额借贷不平，请核对开账数据');
      else add('initBal', '财务初始余额试算', 'ok', '期初余额借贷平衡');

      // 三表勾稽提示项 key 为 'plRef'，不会命中本项的 'bsBal' 反查，无需再排除
      var stBs = pickSelfTestItem('bsBal');
      if (stBs) add('bsBal', '资产负债表平衡', stBs.level === 'error' ? 'fail' : 'warn', stBs.detail || stBs.label);
      else add('bsBal', '资产负债表平衡', 'ok', '资产 = 负债 + 所有者权益，恒等式成立');

      // 12. 启用的自定义/凭证模板：本期是否已生成凭证（**仅提醒，绝不拦截结账**）
      // 【为什么只 warn 不 fail】模板本期该不该用，取决于业务是否真实发生（如本月没电话费就不该有这笔凭证），
      // 属「业务触发」而非「客观必做」（折旧、结转损益那种不做账就必错的才算），
      // 用 fail 拦截会把正常月份误报为漏做，反而诱发「为消警报而硬提一笔」的错账。
      // 判定口径与生成时完全对齐：genVoucherFromTpl 打的就是 kind='settleTpl:<模板id>'，不依赖摘要。
      // 系统模板（dep/cost/profit）已有各自检查项，此处只处理自定义/凭证模板，避免重复。
      (this.state.settleTemplates || []).forEach(function (t) {
        if (!t || !t.id) return;
        if (!(t.custom || t.fromVchTpl)) return;
        // 自建折旧模板（2026-12-22）：生成已被阻止并提示删除，不再在清单里催促补生成
        if (typeof self.isDeprVoucherTemplate === 'function' && self.isDeprVoucherTemplate(t)) return;
        if (!self.settleTplEnabled(t.id)) return;            // 未启用则不检查
        var cnt = self.periodVouchersOfKind(month, 'settleTpl:' + t.id).length;
        var label = t.name || '自定义模板';
        if (cnt) add('tpl:' + t.id, label, 'ok', '已生成 ' + cnt + ' 张');
        else add('tpl:' + t.id, label, 'warn', '本期尚未生成凭证（如本期确实无需此笔，可忽略）');
      });

      return checks;
    },
    closePeriod: function (month, opts) {
      if (this.isPeriodClosed(month)) return { ok: false, msg: '该月已结账' };
      opts = opts || {};
      // 结账必须逐期顺序进行（财务规范）：上一期间未结账，本期不能结账。
      // 否则会「跳期结账」，导致中间期间的数据可随意修改、账簿断档。
      // 上期 = 比 month 早且最接近的「有凭证/有业务」期间；若存在且未结账则拦截。
      // （无更早期间的账套首期除外）
      var prev = this._prevPeriod(month);
      if (prev && !this.isPeriodClosed(prev)) {
        return { ok: false, msg: '上一期间 ' + prev + ' 尚未结账，请先结账上一期（结账须逐期顺序进行）' };
      }
      var checks = this.settleChecklist(month);
      var fails = checks.filter(function (c) { return c.status === 'fail'; });
      if (fails.length) {
        return { ok: false, msg: '结账检查未通过：' + fails[0].label + '（' + fails[0].tip + '）', checks: checks, fails: fails };
      }
      var warns = checks.filter(function (c) { return c.status === 'warn'; });
      if (warns.length && !opts.force) {
        return { ok: false, warnOnly: true, warns: warns, checks: checks };
      }
      this.state.closedPeriods.push(month);
      this.state.closedPeriods.sort();
      this.persist();
      this.addLog('期末结账', '结账期间 ' + month, '结账');
      this.backupNow(); // 结账不可逆，强制立即备份
      return { ok: true, checks: checks, warns: warns };
    },
    reopenPeriod: function (month, reason) {
      /* 【2026-10-31 彻底收紧】两道硬规则，缺一不可：
         ① 只能反结账「最近一期」（已结账期间的最新月）。
         ② 每本账套只能往后退**一层**：首次反结账时把该月写进 state.reopenFloor 作为永久下限，
            此后早于下限的任何期间都不再允许反结账 —— 即使把那一期重新结账，下限也不清除。
         为什么加 ②：只有 ① 时，"反掉 08 → 07 就变成最近一期" 可以一路逐期回退改写历史报表。
         ② 把这条路封死。代价是跨期错误（期初余额录错、科目体系要调整）在软件内无法更正，
         只能靠红字冲销或期初重录 —— 这是 2026-10-31 明确的产品决策，不是缺陷。
         下限**没有解除入口**（用户要求"永久生效"）；真需要救急只能改账套 json 的 reopenFloor。 */
      if (!this.state.closedPeriods || !this.state.closedPeriods.length)
        return { ok: false, msg: '无可反结账期间' };
      var latest = this.state.closedPeriods.slice().sort().pop();
      if (month !== latest) {
        return { ok: false, msg: '仅允许反结账最近一期（' + latest + '）；更早的期间不可直接反结账' };
      }
      // 老账套没有该键 → 懒初始化成空串（不迁移、不 bump schemaVersion）
      if (typeof this.state.reopenFloor !== 'string') this.state.reopenFloor = '';
      var floor = this.state.reopenFloor;
      if (floor && month < floor) {
        return {
          ok: false,
          msg: '只能反结账 ' + floor + '；更早期间已永久锁定（如需更正请用红字冲销或调整期初）'
        };
      }
      if (!floor) this.state.reopenFloor = month;   // 首次反结账才写下限；之后只会永远等于它
      this.state.closedPeriods = this.state.closedPeriods.filter(function (m) { return m !== month; });
      this.persist();
      // 反结账审计留痕：reason 字段独立于 detail，便于操作日志页红标醒目展示
      this.addLog('反结账', '取消结账期间 ' + month, '结账', reason || '', null, null,
        { target_id: month, target_name: month, action_type: 'reopen', result: 'success' });
      this.backupNow(); // 反结账影响历史报表，强制立即备份
      return { ok: true };
    },

    // 结账顺序校验辅助：返回比 month 早且最接近的「有凭证/业务」期间；无则返回 null。
    // 用途：closePeriod 校验「上期必须已结账」（逐期结账，禁止跳期）。
    _prevPeriod: function (month) {
      var months = {};
      (this.state.vouchers || []).forEach(function (v) {
        var m = voucherMonth(v);
        if (m) months[m] = 1;
      });
      var list = Object.keys(months).filter(function (m) { return m < month; }).sort();
      return list.length ? list[list.length - 1] : null;
    },

    /* ===================== 账簿（由凭证+期初动态生成） ===================== */
    // 期初余额（累计至某月之前）
    // 科目层级：返回 code 的所有末级子目 code（code 为父级前缀；标准会计科目编码为前缀层级）
    childCodesOf: function (code) {
      var c = String(code);
      return (this.state.subjects || []).filter(function (s) {
        return s.code !== c && s.code.indexOf(c) === 0;
      }).map(function (s) { return s.code; });
    },
    // 该科目及全部末级子目的 code 集合（口径：父级余额=自身+子目合计）
    rollCodes: function (code) {
      return [String(code)].concat(this.childCodesOf(code));
    },
    openingOf: function (code, month) {
      var self = this;
      var codes = this.rollCodes(code);
      var mat = this._vchIndexOf().mat;        // 发生额矩阵（见 _vchIndexOf / _matBefore）
      var dr = 0, cr = 0;
      codes.forEach(function (c) {
        var o = self.opening(c);
        dr += o.dr; cr += o.cr;
        var b = _matBefore(mat[c], month);     // 该科目「早于 month」的发生额，O(log N)
        dr += b.dr; cr += b.cr;
      });
      return { dr: dr, cr: cr };
    },
    /* ===================== 资金风险体检 =====================
     * 一键扫描当前账套，输出风险点清单。每项含类型/严重度/明细/穿透凭证入口。
     * 检测项：
     *   1. 科目方向异常（资产/费用类出现贷方余额 / 负债/权益/收入类出现借方余额）
     *   2. 关键科目大额异常（实收资本/长期待摊/其他应收款余额超阈值）
     *   3. 大额凭证（单笔借贷总额超阈值）
     *   4. 期末损益未结转（损益类科目有期末余额）
     *   5. 资产负债表恒等式不平衡
     *   6. 跨年余额跳变（基于 meta.yearBoundaries，多年合并账套才有）
     */
    financialHealthCheck: function (options) {
      options = options || {};
      var self = this;
      // 以下阈值入参语义是「元」（Settings.js 传 100000 等），内部金额已是定点整数 → 经 amt() 换算
      var largeVoucherThreshold = amt(options.largeVoucher || 50000);   // 大额凭证阈值
      var keySubjectThreshold = amt(options.keySubject || 100000);      // 关键科目大额阈值
      var directionThreshold = amt(options.direction || 100);           // 方向异常金额阈值
      var checks = [];

      // 取最新期间 = company.currentPeriod 或所有凭证最大期间
      var month = this.state.company && this.state.company.currentPeriod;
      if (!month) {
        var maxM = '';
        (this.state.vouchers || []).forEach(function (v) {
          if ((v.date || '') > maxM) maxM = v.date;
        });
        month = maxM.slice(0, 7);
      }
      if (!month) return { period: '', checks: [], summary: { total: 0, high: 0, medium: 0, low: 0 } };

      // === 检测 1：科目方向异常 ===
      var gl = this.generalLedger(month);
      var dirAnomalies = [];
      gl.forEach(function (row) {
        if (!row.balance || row.balance < directionThreshold) return;
        // 父级科目是子科目的汇总，父子同时报警等于同一件事说两遍——
        // 如「利润分配 283.6 万」就是「应付利润 101.2 万」+「未分配利润 182.4 万」。
        // 只看末级科目，信息不丢、清单不重复（本账套 9 项 → 6 项）。
        if ((self.childCodesOf(row.code) || []).length) return;
        var isDrNormal = (row.normal === 'dr');
        var isCrNormal = (row.normal === 'cr');
        // 资产/费用类（dr 正常方向）出现贷方余额，或负债/权益/收入类（cr 正常方向）出现借方余额
        if ((isDrNormal && row.dir === '贷') || (isCrNormal && row.dir === '借')) {
          // 权益类出现借方余额 = 累计亏损/已分配超额，是经营结果不是记账错误，
          // 与"科目用错"混为一谈会吓到人，也可能让人忽视真正要查的（如应付利润挂账）。
          var equityLoss = (row.cls === 'equity' && row.dir === '借');
          dirAnomalies.push({
            code: row.code, name: row.name, cls: row.cls,
            normal: row.normal, dir: row.dir, balance: row.balance,
            issue: equityLoss
              ? '权益类为借方余额 ¥' + yuanFmt(row.balance) + '，通常表示累计亏损或已分配超额，属经营结果；如与实际经营情况不符再核查'
              : (isDrNormal ? '资产/费用类科目出现贷方余额' : '负债/权益/收入类科目出现借方余额')
                + '（正常方向：' + (isDrNormal ? '借' : '贷') + '，实际：' + row.dir
                + '），可能源于预收/预付/结算在途，也可能科目用错，请穿透明细确认'
          });
        }
      });
      if (dirAnomalies.length) {
        // 按金额分档：本账套里既有未分配利润 182 万这种必须看的，也有 POS 机 1475 元这种
        // 结算时差造成的零头，一律挂 high 会让真正的重灾项被淹没。
        var maxDirAbs = dirAnomalies.reduce(function (m, x) { return Math.max(m, Math.abs(x.balance)); }, 0);
        checks.push({
          type: 'direction_anomaly',
          severity: maxDirAbs >= 100000 ? 'high' : 'medium',
          title: '科目余额方向异常',
          desc: '余额方向与科目正常方向相反。可能是正常业务（预收、预付、多还备用金、结算在途），也可能是科目用错或结转不到位——请穿透明细逐笔确认，方向相反本身不构成结论',
          items: dirAnomalies
        });
      }

      // === 检测 2：关键科目大额异常 ===
      // 文案原则：只陈述「金额 + 需核实什么」，不做定性指控。
      // 这类科目大额本身是业务常态（酒店装修费进长期待摊、股东投入进实收资本），
      // 写成"虚假出资/资金挪用"属于危言耸听，反而淹没真正的问题。
      var keySubjects = [
        { codes: ['3001', '3002', '3001001', '3001002', '3001003', '3001004', '3001005'], name: '实收资本及资本公积', risk: '建议核实出资流水与验资凭证是否齐全' },
        { codes: ['1801', '1801001', '1801002', '1801003', '1801004'], name: '长期待摊费用', risk: '建议核实合同、付款凭证与摊销进度是否匹配' },
        { codes: ['1221', '1221001', '1221002', '1221015', '1221020', '1221022'], name: '其他应收款', risk: '建议核实往来对象、用途与账龄，长期挂账留意税务处理' }
      ];
      var keyAnomalies = [];
      keySubjects.forEach(function (ks) {
        var total = 0;
        gl.forEach(function (row) {
          if (ks.codes.indexOf(row.code) >= 0) total += row.balance;
        });
        // 用绝对值：权益/往来类常以贷方余额（负数）呈现，只看正数会漏报——
        // 绅蓝之星实收资本 762 万就因是负数而从未被提示过。
        if (Math.abs(total) >= keySubjectThreshold) {
          keyAnomalies.push({
            codes: ks.codes.join('/'), name: ks.name, balance: total,
            issue: '余额 ¥' + yuanFmt(total) + '（超 ¥' + yuan(keySubjectThreshold) + ' 关注线）；' + ks.risk
          });
        }
      });
      if (keyAnomalies.length) {
        checks.push({
          type: 'key_subject_large', severity: 'medium', title: '大额科目待核实',
          desc: '以下三类科目金额较大，属需人工核实的重点（大额本身不等于有问题），请核对凭证支撑',
          items: keyAnomalies
        });
      }

      // === 检测 3：金额最大的若干笔凭证（阈值随账套规模自适应）===
      // 固定 5 万阈值在本账套会命中 355 笔（房租/装修/采购普遍超 5 万，而中位数仅 3534 元），
      // 清单长到无法人工复核，等于没提示。改为取本账套金额最大的 TOPN 笔：
      // 大酒店看到的是它真正的超大额，小账套看到的是它的相对大额，两头都可用。
      // 需要固定口径时可传 options.largeVoucher。
      var TOPN = 30;
      var vAmts = [];
      (this.state.vouchers || []).forEach(function (v) {
        var amt = 0;
        (v.entries || []).forEach(function (e) { amt += Math.abs(num(e.dr) || num(e.cr) || 0); });
        vAmts.push(amt / 2);
      });
      vAmts.sort(function (a, b) { return b - a; });
      var effThreshold = options.largeVoucher
        ? largeVoucherThreshold
        : (vAmts.length ? vAmts[Math.min(TOPN, vAmts.length) - 1] : largeVoucherThreshold);
      var largeVouchers = [];
      var vmk = this.voucherMaker;   // forEach 回调内 this 不再指向 store（严格模式），先取出方法引用
      (this.state.vouchers || []).forEach(function (v) {
        var amt = 0;
        (v.entries || []).forEach(function (e) {
          amt += Math.abs(num(e.dr) || num(e.cr) || 0);
        });
        amt = amt / 2;  // 借贷相等，取一半作为凭证金额
        if (amt >= effThreshold) {
          largeVouchers.push({
            id: v.id, date: v.date, word: v.word, no: v.no,
            summary: v.summary, amount: amt, maker: vmk(v),
            entries: (v.entries || []).slice(0, 6)
          });
        }
      });
      largeVouchers.sort(function (a, b) { return b.amount - a.amount; });
      if (largeVouchers.length > TOPN) largeVouchers = largeVouchers.slice(0, TOPN);
      if (largeVouchers.length) {
        /* 【2026-09-28 由 medium 降为 info】本条**必然命中**（只要有凭证就会列出 TOPN 笔），
           而 desc 自己也写着「大额不等于异常，仅提示重点关注」—— 把它算作"风险点"的后果是：
           任何账套一点风险检测都显示"风险点：1 中危：1"，久了用户对真实告警脱敏（狼来了效应）。
           与 runSelfTest 把「三表勾稽」设为 info、不进顶部横幅是同一条原则：
           参考信息照常列出、但不计入风险点。 */
        checks.push({
          type: 'large_voucher', severity: 'info',
          title: '金额最大的 ' + largeVouchers.length + ' 笔凭证（≥ ¥' + Math.round(effThreshold).toLocaleString() + '）',
          desc: '按本账套金额分布取最大的若干笔供复核——大额不等于异常，仅提示重点关注',
          items: largeVouchers
        });
      }

      // === 检测 4：期末损益未结转（只看「已结账期间」）===
      // 关键：当期（currentPeriod）尚未结账，损益科目本来就有余额，检查它必然全量误报——
      // 绅蓝之星 2026-08 未结账时这里会一次报出 16 条，而同期已结账的 2026-07 实为 0 条。
      // 只有「已结账期间」损益仍有余额，才说明结账真的没做完整。
      var closedList = (this.state.closedPeriods || []).slice().sort();
      var plMonth = closedList.length ? closedList[closedList.length - 1] : '';
      var glClosed = plMonth ? this.generalLedger(plMonth) : [];
      var unclosedPL = [];
      glClosed.forEach(function (row) {
        if ((row.cls === 'revenue' || row.cls === 'expense') && row.balance >= directionThreshold) {
          unclosedPL.push({
            code: row.code, name: row.name, cls: row.cls,
            balance: row.balance, dir: row.dir,
            issue: '已结账期间 ' + plMonth + ' 期末仍有余额 ¥' + yuanFmt(row.balance) +
              '，损益应结转至本年利润，残留余额会影响利润表准确性'
          });
        }
      });
      if (unclosedPL.length) {
        checks.push({
          type: 'unclosed_pl', severity: 'medium', title: '期末损益未结转',
          desc: '损益类科目期末应有 0 余额（已结转至本年利润），残留余额说明结账未完整执行',
          items: unclosedPL
        });
      }

      // === 检测 5：资产负债表恒等式 ===
      try {
        var bs = this.balanceSheet(month);
        var diff = bs.totalAsset - bs.totalAll;
        /* 与 runSelfTest 的同类判据同口径（同一事实、同一判据 —— 不允许两处取值不同）。
           【2026-11-03】判平口径 = 分（见 AMT_CENT）：差额 <1 分是源账套 4 位小数精度残差，
           不算不平衡，不产生风险项（否则健康检查页会与自检/报表页三个结论互相打架）。
           差额先经 _toAmtUnits 归一（v6=最小单位 / 旧账套=元），否则元域账套会误判。 */
        if (Math.abs(this._toAmtUnits(diff)) >= AMT_CENT) {
          checks.push({
            type: 'bs_unbalanced', severity: 'high', title: '资产负债表恒等式不平衡',
            desc: '资产总计 ≠ 负债及所有者权益总计',
            items: [{
              totalAsset: bs.totalAsset, totalAll: bs.totalAll, diff: diff,
              issue: '差额 ¥' + yuanFmt(Math.abs(diff)) + '（' + (diff > 0 ? '资产多于负债权益' : '负债权益多于资产') + '），常见原因：损益未结转、期初录入不平、科目属性错标'
            }]
          });
        }
      } catch (e) {}

      // === 检测 6：跨年余额跳变（多年合并账套） ===
      var meta = this.state.meta || {};
      if (meta.yearBoundaries && meta.yearBoundaries.length) {
        var yearJumps = [];
        meta.yearBoundaries.forEach(function (b) {
          var diffs = b.allDiffs || b.samples || [];
          diffs.forEach(function (d) {
            if (Math.abs(d.diff) >= keySubjectThreshold) {
              yearJumps.push({
                fromYear: b.fromYear, toYear: b.toYear,
                code: d.code,
                prevEnd: d.prevEnd, curOpen: d.curOpen, diff: d.diff,
                issue: b.fromYear + '→' + b.toYear + ' 跳变 ¥' + yuanFmt(Math.abs(d.diff)) +
                  '（上年期末 ¥' + yuanFmt(d.prevEnd) + ' → 本年期初 ¥' + yuanFmt(d.curOpen) + '），' +
                  (d.prevEnd * d.curOpen < 0 ? '符号反转，' : '') + '可能是手动调期初或年结未达账'
              });
            }
          });
        });
        if (yearJumps.length) {
          checks.push({
            type: 'year_jump', severity: 'high', title: '跨年余额跳变',
            desc: '多年合并账套的跨年期初与上年期末不一致（超 ¥' + yuan(keySubjectThreshold) + ' 阈值），可能是手动调期初',
            items: yearJumps
          });
        }
      }

      /* 汇总统计：**只把 high / medium 计为"风险点"**，info 只作参考。
         （原实现 total = checks.length 会把"必然命中的参考信息"也算成风险点 —— 见检测 3 的说明。
          与 runSelfTest 的 info 级不进横幅同一原则：不让用户对真实告警脱敏。） */
      var summary = { total: 0, high: 0, medium: 0, info: 0 };
      checks.forEach(function (c) {
        if (c.severity === 'high') summary.high++;
        else if (c.severity === 'medium') summary.medium++;
        else summary.info++;
      });
      summary.total = summary.high + summary.medium;

      return { period: month, checks: checks, summary: summary };
    },

    // 账簿「隐藏零行」判据 —— 全站唯一实现（总账屏幕/导出、科目余额表屏幕/导出 共 4 处共用）。
    // 口径对齐金蝶账套选项 GL_ShowZeroRecOnLdg：「在账簿中显示总发生额和余额都为零的记录」= false
    //   → 只有**总发生额（本年累计）与余额全为 0** 的记录才隐藏。
    // 【历史缺陷】原先四处各写一份判据，其中三处只判「期初/本期/期末」而漏了「本年累计」，
    //   于是「期初 0、本期 0、期末 0，但本年累计非 0」的科目被误藏 ——
    //   添钰来客 2026-08 实测命中 23 个（5801 所得税费用 527.93、5403 税金及附加 27,119.52、
    //   540114 取暖费 36,710.46 …），与金蝶不一致。2026-09-22 收敛到此处，勿再各写一份。
    isZeroLedgerRow: function (r) {
      return r.obDr === 0 && r.obCr === 0 &&
             r.periodDr === 0 && r.periodCr === 0 &&
             r.ytdDr === 0 && r.ytdCr === 0 &&
             r.balance === 0;
    },

    // ---- 余额显示口径（**全站唯一实现**，页面只许消费，勿再各写一份）----
    // 背景：取数层给出的余额一律是「借正贷负」的净额（= 金蝶 GLBal.FEndBal 口径，
    //   已由 verify_vs_ais.js 逐科目逐期逐字段验证一致）。页面要显示它时只有两种表式，
    //   每种表式**各有且只有一个**正确换算；历史上正因为各页各写一份而分叉：
    //   同一笔 1012 余额在总账显示「贷 2,000.12」、在明细账显示「借 -2,000.12」。
    //
    // 表式① 三栏式账簿（总账 / 明细账 / 多栏账）：方向列 + 带符号金额
    //   dir    = 科目正常方向（净额为 0 时按 zeroText，总账用「平」、明细账用空串）
    //   amount = 按科目正常方向为正的带符号金额（反方向为负，如「借 -2,000.12」）
    //   依据：金蝶账套参数 GLPref.FAutoBalDC = true（添钰来客/绅蓝之星 2025·2026 四个账套全为 true），
    //        1012 其他货币资金（借方科目）出现贷方余额 2,000.12 → 金蝶实测显示「借 -2,000.12」。
    displayBalance: function (net, normal, zeroText) {
      var n = Number(net) || 0;
      var isDr = (normal !== 'cr');
      var dir = (n === 0) ? (zeroText === undefined ? '平' : zeroText) : (isDr ? '借' : '贷');
      return { dir: dir, amount: isDr ? n : -n };
    },

    // 表式② 借贷分列表（科目余额表 / 其导出）：金额落在「科目正常方向」所在列，反方向带负号
    //   返回的 dr - cr 恒等于传入净额，故「借方列合计 − 贷方列合计」可直接肉眼验算平衡。
    splitBalance: function (net, normal) {
      var n = Number(net) || 0;
      return (normal !== 'cr') ? { dr: n, cr: 0 } : { dr: 0, cr: -n };
    },

    // 「绝对值 + 实际方向」→「借正贷负」净额
    //   明细账 store 层（detailLedgerRange）逐笔给的是 bal（绝对值）+ dir（实际方向），
    //   页面要把它送进 displayBalance 就得先归一到净额 —— 这个还原也只许有一处实现。
    netFromBalDir: function (bal, dir) {
      var v = Number(bal) || 0;
      return (dir === '借') ? v : -v;
    },

    // 方向文本（**唯一实现**）：'dr'/'D' → 「借」，其余 → 「贷」
    //   用于所有「只显示一个方向字」的场景（科目档案方向、凭证模板行方向、结转模板行方向）；
    //   各处各写一遍 (x === 'dr' ? '借' : '贷') 时，口径一调就会漏改。
    dirName: function (side) {
      var s = String(side == null ? '' : side).toUpperCase();
      return (s === 'DR' || s === 'D') ? '借' : '贷';
    },

    // 按科目正常方向取「发生额」（**唯一实现**）：借方科目取借方发生额，贷方科目取贷方发生额。
    //   费用明细表等按此口径统计 —— 月末结转损益会把费用贷方清零，用净额(借−贷)会恒为 0。
    //   scope：'period'（本期，默认）| 'ytd'（本年累计）
    normalSideAmount: function (r, scope) {
      var isDr = (r.normal !== 'cr');
      if (scope === 'ytd') return isDr ? (r.ytdDr || 0) : (r.ytdCr || 0);
      return isDr ? (r.periodDr || 0) : (r.periodCr || 0);
    },

    // 科目某期间借贷方发生额 + 期末余额（按正常方向）
    generalLedger: function (month) {
      var self = this;
      month = normMonth(month); // 期间非法时归一化为「空期间」，避免 split/slice 抛异常白屏
      // 记忆化：同一 month 全量计算成本高（遍历所有凭证×分录），切换科目时
      // findGLRow 会反复请求同一月份，缓存可避免重复全量计算导致卡顿。
      // 缓存键必须带 bookId：否则切换账套后查询「同月份」会命中上一个账套的缓存，
      // 导致新账套账簿/报表显示旧账套数据（严重：错误数据且难以察觉）。
      // 用 bookId 作键的一部分，切换账套即自然失效，无需记忆每个 state 替换点。
      this._glCache = this._glCache || {};
      var glKey = (this.bookId || '_') + '|' + month;
      if (this._glCache.hasOwnProperty(glKey)) return this._glCache[glKey];
      // 发生额矩阵：把「每个科目都重扫一遍全表凭证」降为「O(rollCodes·log N) 查前缀和」。
      // 矩阵挂在 _vchIndexOf 上，随凭证引用/长度变化重建（无新增失效机制）。
      var mat = this._vchIndexOf().mat;
      var yStart = month.slice(0, 4) + '-01';   // 本年累计起点（与 ytdVouchers 同口径）
      var result = this.subjects().map(function (s) {
        var codes = self.rollCodes(s.code);
        var op = self.openingOf(s.code, month);
        var periodDr = 0, periodCr = 0, ytdDr = 0, ytdCr = 0;
        codes.forEach(function (c) {
          var pr = _matRange(mat[c], month, month);       // 本期发生额（本月闭区间）
          periodDr += pr.dr; periodCr += pr.cr;
          var yr = _matRange(mat[c], yStart, month);      // 本年累计（年初 ~ 当前月）
          ytdDr += yr.dr; ytdCr += yr.cr;
        });
        // 损益类（收入/费用）期初余额恒为 0：按年结转清零，与标准科目余额表口径一致；
        // 否则往月损益发生额会被累加进期初，导致「期初/期末」两列与标准口径对不上（本期/累计不受影响）。
        if (s.cls === 'revenue' || s.cls === 'expense') op = { dr: 0, cr: 0 };
        // 期末余额（按正常方向）
        // 【零余额无方向】balance === 0 时 dir 留空（借/贷/空），由显示层映射为「平」。
        // 原实现写成 `balance >= 0 ? '借' : '贷'`，把零余额当成"科目正常方向的余额"——
        // 例：1122006 应收账款_首免全球购 期末 0 → dir='借'，于是账簿「本期合计/本年累计」
        // 两行的方向列显示"借"（金蝶为"平"）。余额方向是余额的属性，余额为 0 就没有方向。
        var endDr = op.dr + periodDr, endCr = op.cr + periodCr;
        var balance = 0, dir = '';
        if (s.normal === 'dr') { balance = endDr - endCr; dir = balance > 0 ? '借' : (balance < 0 ? '贷' : ''); balance = Math.abs(balance); }
        else { balance = endCr - endDr; dir = balance > 0 ? '贷' : (balance < 0 ? '借' : ''); balance = Math.abs(balance); }
        // 本年累计期末（按正常方向）—— 零余额同样无方向
        var yEndDr = op.dr + ytdDr, yEndCr = op.cr + ytdCr;
        var ytdBalance = 0, ytdDir = '';
        if (s.normal === 'dr') { ytdBalance = yEndDr - yEndCr; ytdDir = ytdBalance > 0 ? '借' : (ytdBalance < 0 ? '贷' : ''); ytdBalance = Math.abs(ytdBalance); }
        else { ytdBalance = yEndCr - yEndDr; ytdDir = ytdBalance > 0 ? '贷' : (ytdBalance < 0 ? '借' : ''); ytdBalance = Math.abs(ytdBalance); }
        return {
          code: s.code, name: s.name, cls: s.cls, normal: s.normal,
          obDr: op.dr, obCr: op.cr, periodDr: periodDr, periodCr: periodCr,
          endDr: endDr, endCr: endCr, balance: balance, dir: dir,
          ytdDr: ytdDr, ytdCr: ytdCr, ytdBalance: ytdBalance, ytdDir: ytdDir
        };
      });
      this._glCache[glKey] = result;
      return result;
    },

    /* ============================================================
     * 余额取数「唯一实现」（契约层）
     * ------------------------------------------------------------
     * 【契约】generalLedger 每行余额已用 rollCodes 上卷：父行 = 自身 + 全部下级。
     *   因此取某科目余额时：
     *     ① 科目表中存在该科目 → 直接取这一行（它已含下级），
     *        **严禁**再按前缀把子科目加一遍（否则成倍虚增）；
     *     ② 只有明细科目、没有该一级科目（如只建了 100201/100202）→
     *        回退为其下属「末级」行相加（末级无下级，不会重复计）。
     * 【历史踩坑】本项目已因此口径翻车 4 次（利润汇总、现金流量表、试算平衡合计、
     *   首页资金余额），故收敛为下面两个 API：页面一律调用，禁止自行遍历子科目聚合。
     * ============================================================ */

    // 科目期末余额（带符号：借正贷负），已含下级。全站唯一实现。
    subjectEndBalance: function (code, month) {
      var self = this;
      var rows = this.generalLedger(month) || [];
      function signed(r) {
        if (!r) return 0;
        var b = Number(r.balance) || 0;
        return r.dir === '借' ? b : -b;   // 借正贷负，还原真实余额方向
      }
      var c = String(code);
      var direct = null;
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].code === c) { direct = rows[i]; break; }
      }
      if (direct) return round2(signed(direct));   // 父行已含下级，直接用
      // 回退：无该一级科目行 → 仅累加其下属末级行
      var kids = this.childCodesOf(c) || [];
      var cand = [c].concat(kids);
      var sum = 0;
      cand.forEach(function (k) {
        if (!(self.childCodesOf(k) || []).length) {   // 末级：无下级
          var r = null;
          for (var j = 0; j < rows.length; j++) { if (rows[j].code === k) { r = rows[j]; break; } }
          sum += signed(r);
        }
      });
      return round2(sum);
    },

    // 资金余额 = 库存现金(1001) + 银行存款(1002) + 其他货币资金(1012)
    // 只取三个一级科目行（各自已含下级银行子户等），不可再按前缀匹配子行。
    cashBalance: function (month) {
      var self = this;
      var sum = 0;
      ['1001', '1002', '1012'].forEach(function (c) { sum += self.subjectEndBalance(c, month); });
      return round2(sum);
    },

    // 科目本期发生额 {dr, cr}——与 subjectEndBalance 完全同一取数契约：
    // ① 科目表存在该科目 → 直接取这一行（父行已上卷全部下级，禁止再加子行）；
    // ② 无该科目行（如只建了 100201）→ 回退为其下属末级行相加。
    // 用途：首页「资金净收入」= 资金类科目本期借方(流入) − 本期贷方(流出)（标准口径）。
    subjectPeriodAmount: function (code, month) {
      var self = this;
      var rows = this.generalLedger(month) || [];
      function rowOf(c) {
        for (var i = 0; i < rows.length; i++) if (rows[i].code === c) return rows[i];
        return null;
      }
      function acc(r, out) {
        if (!r) return;
        out.dr += Number(r.periodDr) || 0;
        out.cr += Number(r.periodCr) || 0;
      }
      var out = { dr: 0, cr: 0 };
      var c = String(code);
      var direct = rowOf(c);
      if (direct) { acc(direct, out); return { dr: round2(out.dr), cr: round2(out.cr) }; }
      var kids = this.childCodesOf(c) || [];
      [c].concat(kids).forEach(function (k) {
        if (!(self.childCodesOf(k) || []).length) acc(rowOf(k), out);   // 末级：无下级
      });
      return { dr: round2(out.dr), cr: round2(out.cr) };
    },
    // 明细账：逐笔 + 每行余额 + 期初/本期合计/本年累计
    detailLedger: function (code, month) {
      var self = this;
      var s = this.subject(code);
      if (!s) return null;
      var codes = this.rollCodes(code);
      var op = this.openingOf(code, month);
      var rows = [];
      var dr = op.dr, cr = op.cr;
      this.periodVouchers(month).forEach(function (v) {
        v.entries.forEach(function (e) {
          if (codes.indexOf(e.code) < 0) return;
          dr += num(e.dr); cr += num(e.cr);
          // 零余额无方向：bal === 0 时 dir 留空（详见 generalLedger 同名注释）；
          // 表式与「实际方向 + 绝对值」的唯一实现见 actualDirBalance()。
          var _bd = actualDirBalance(dr, cr, s.normal);
          var bal = _bd.bal, dir = _bd.dir;
          rows.push({
            date: v.date || voucherMonth(v), word: v.word, no: v.no, summary: e.summary || v.summary,
            dr: num(e.dr), cr: num(e.cr), bal: bal, dir: dir,
            qtyDr: num(e.qtyDr), qtyCr: num(e.qtyCr), entryCode: e.code
          });
        });
      });
      // 本年累计（年初 ~ 当前月）
      var ytdDr = 0, ytdCr = 0;
      this.ytdVouchers(month).forEach(function (v) {
        v.entries.forEach(function (e) {
          if (codes.indexOf(e.code) >= 0) { ytdDr += num(e.dr); ytdCr += num(e.cr); }
        });
      });
      return {
        subject: s, obDr: op.dr, obCr: op.cr, rows: rows,
        periodDr: dr - op.dr, periodCr: cr - op.cr, endDr: dr, endCr: cr,
        ytdDr: ytdDr, ytdCr: ytdCr
      };
    },
    // 明细账（期间范围版）：期初 = startMonth 月初，明细 = startMonth → endMonth 逐月合并，
    // 本期合计 = 区间汇总，本年累计 = 年初到 endMonth。与单期版 detailLedger 结构一致，
    // 仅取数范围不同；渲染层统一吃同一份返回结构。
    detailLedgerRange: function (code, startMonth, endMonth) {
      var self = this;
      var s = this.subject(code);
      if (!s) return null;
      var codes = this.rollCodes(code);
      var op = this.openingOf(code, startMonth);
      var rows = [];
      var dr = op.dr, cr = op.cr;
      var months = monthList(startMonth, endMonth);
      months.forEach(function (m) {
        self.periodVouchers(m).forEach(function (v) {
          v.entries.forEach(function (e) {
            if (codes.indexOf(e.code) < 0) return;
            dr += num(e.dr); cr += num(e.cr);
            // 零余额无方向：bal === 0 时 dir 留空（详见 generalLedger 同名注释）；
            // 表式与「实际方向 + 绝对值」的唯一实现见 actualDirBalance()。
            var _bd = actualDirBalance(dr, cr, s.normal);
            var bal = _bd.bal, dir = _bd.dir;
            rows.push({
              date: v.date || voucherMonth(v), word: v.word, no: v.no, summary: e.summary || v.summary,
              dr: num(e.dr), cr: num(e.cr), bal: bal, dir: dir,
              qtyDr: num(e.qtyDr), qtyCr: num(e.qtyCr), entryCode: e.code
            });
          });
        });
      });
      // 本年累计（年初 ~ endMonth）
      var ytdDr = 0, ytdCr = 0;
      this.ytdVouchers(endMonth).forEach(function (v) {
        v.entries.forEach(function (e) {
          if (codes.indexOf(e.code) >= 0) { ytdDr += num(e.dr); ytdCr += num(e.cr); }
        });
      });
      return {
        subject: s, obDr: op.dr, obCr: op.cr, rows: rows,
        periodDr: dr - op.dr, periodCr: cr - op.cr, endDr: dr, endCr: cr,
        ytdDr: ytdDr, ytdCr: ytdCr
      };
    },
    /* 「结转销售成本」功能已于 2026-11-03 下线（costVoucherEstimate / genCostVoucher 一并删除）。
     * 下线依据（两本真实账套实测）：kind=carryCost 凭证 0 张、摘要命中 0 张、5401 主营业务成本
     * 全期发生额 0.00 —— 该账套把 5401 当费用归集科目（客房/房租/折旧…）在用，费用按实际发生
     * 直接入账，不存在「库存商品 → 主营业务成本」的结转动作；模板默认「按收入 80% 结转」的
     * 口径与记账事实不符，自动生成的金额没有凭证依据。
     * 保留项：VOUCHER_KINDS.CARRY_COST 常量与 _detectVoucherKind 的识别分支 —— 历史账套里若存在
     * 这类凭证，仍要能正确识别（红冲提示、kind 展示），只是不再有生成入口。 */
    // 科目余额表（至某月末）
    trialBalance: function (month) {
      return this.generalLedger(month);
    },

    /* ===================== 报表 ===================== */
    // 利润表：本期金额 + 本年累计（按标准项目）
    profitStatement: function (month) {
      var self = this;
      month = normMonth(month);
      /* 记忆化（2026-11-16）：首页一次刷新会经 plSummary 调本函数约 21~39 次，而本函数对每个
         损益科目都要把本期/本年凭证各遍历一遍。实测 2598 张凭证的账套：10 次 179ms，
         按 bookId|month 缓存后 17ms（结果逐项一致）。
         ⚠ 失效必须只走 _invalidate —— 凭证增删改、切账套、恢复/导入都已收口到那里；
         若漏接，改完凭证后利润表会静默显示旧值（这类错数极难自查）。 */
      var cacheKey = String(this.bookId || '') + '|' + month;
      var plCache = this._plCache || (this._plCache = {});
      if (Object.prototype.hasOwnProperty.call(plCache, cacheKey)) return plCache[cacheKey];
      var year = month.split('-')[0];
      var ym = year + '-01';
      // 结转科目（本年利润 3103 / 利润分配 3104）虽可能被标为 revenue/expense cls，
      // 但它们是「权益/结转类」科目，不是损益类科目。若纳入利润表，结转损益凭证中
      // 「贷 3103 本年利润」会被误计入收入，导致结转后利润表收入/净利润翻倍虚增。
      // 修复：取数时显式排除这两个结转科目（符合会计准则：利润表只统计各损益类科目发生额）。
      function isCarryOver(code) {
        return code === PROFIT_CODE || code === '3104';
      }
      var revItems = self.subjects().filter(function (s) { return s.cls === 'revenue' && !isCarryOver(s.code); });
      var expItems = self.subjects().filter(function (s) { return s.cls === 'expense' && !isCarryOver(s.code); });
      var items = [];
      // 结转损益凭证：含「本年利润 3103」或「利润分配 3104」分录的凭证。
      // 【为什么必须整张排除】结转凭证会把每个损益科目做反向分录结平（借收入 / 贷费用）：
      //   若把它的分录计入，取净额会得到 0 —— 这正是旧实现被迫改用「单边发生额」的原因。
      //   但单边口径（收入只算贷方、费用只算借方）会连同**真实的红字冲销/冲减**一起漏掉，
      //   例如「借 待摊费用 / 贷 管理费用」这类冲减是真实发生的，必须抵减该费用。
      //   结果是利润表净利润与结转金额对不上（实测真实账套 6/8 个月偏差，最大 -47429.72）。
      // 正确做法：排除结转凭证后取【净额】—— 冲减被保留、结转被排除，与结转口径逐分一致。
      // 【已外部核对 2026-09-21】用金蝶打开原始账套（添钰来客_2026年）核对：金蝶 2026-05 净利润 = 87263.75，
      //   与本实现、结转凭证、绕开本软件的独立手算三方逐分一致；修复前本软件显示 39834.03 已确认为错误值。
      //   详见 CHANGELOG v0.6.10 与 tools/verify_invariants.js 的 I11（跨口径对账，防止再次分叉）。
      function isCarryVoucher(v) {
        return (v.entries || []).some(function (e) {
          var c = String(e.code);
          return c === PROFIT_CODE || c === '3104';
        });
      }
      // 汇总总额走「逐分录」累加（标准利润表口径：收入净额=贷-借，费用净额=借-贷）。
      // 逐分录累加，避免用 rollCodes 上卷时对父+子重复累加导致金额翻倍。
      var totalRevenue = 0, totalExpense = 0;
      self.periodVouchers(month).forEach(function (v) {
        if (isCarryVoucher(v)) return; // 排除结转损益凭证（其分录是结平用的反向分录）
        v.entries.forEach(function (e) {
          var es = self.subject(e.code);
          if (!es) return;
          if (isCarryOver(e.code)) return; // 排除结转科目本身
          if (es.cls === 'revenue') totalRevenue += num(e.cr) - num(e.dr);
          else if (es.cls === 'expense') totalExpense += num(e.dr) - num(e.cr);
        });
      });
      revItems.forEach(function (s) {
        var cur = netOfCls(s.code, 'period');
        var ytd = netOfCls(s.code, 'year');
        items.push({ name: s.name, cur: cur, ytd: ytd, _cls: 'revenue', code: s.code });
      });
      expItems.forEach(function (s) {
        var cur = netOfCls(s.code, 'period');
        var ytd = netOfCls(s.code, 'year');
        items.push({ name: s.name, cur: cur, ytd: ytd, _cls: 'expense', code: s.code });
      });
      function netOfCls(code, scope) {
        var codes = self.rollCodes(code);
        // 【必须走统一入口】原 year 分支自写 filter，漏了 v.deleted 判断 —— 导致
        // 「删除凭证后，利润表『本年累计』列不更新，而『本月』列已更新」，同一张表两列自相矛盾。
        // （本月分支用 periodVouchers，本就排除软删除；累计分支自写 filter 时漏了，故只有累计错。）
        // ytdVouchers 是「活动凭证 + 本年区间」的统一入口，已排除软删除，这里直接复用。
        var vs = scope === 'year' ? self.ytdVouchers(month) : self.periodVouchers(month);
        var t = 0;
        vs.forEach(function (v) {
          if (isCarryVoucher(v)) return; // 排除结转损益凭证，理由同 totalRevenue/totalExpense
          v.entries.forEach(function (e) {
            if (codes.indexOf(e.code) < 0) return;
            var s = self.subject(code);
            // 取【净额】：收入 = 贷-借，费用(含成本/税金) = 借-贷。
            // 与 totalRevenue/totalExpense 同口径，也与结转损益完全一致。
            if (s.cls === 'revenue') t += num(e.cr) - num(e.dr);
            else t += num(e.dr) - num(e.cr);
          });
        });
        return t;
      }
      var netProfit = totalRevenue - totalExpense;
      var result = {
        items: items,
        totalRevenue: totalRevenue,
        totalExpense: totalExpense,
        netProfit: netProfit,
        month: month
      };
      plCache[cacheKey] = result;
      return result;
    },
    // 利润表（配置化行计算）：读 state.reportRules.incomeStatement 规则按行求值。
    // 返回 [{ id, label, codes, cur, ytd, isGrp }]：
    //   cur = 本月金额，ytd = 本年累计（年初至该月），对应本月发生 / 本年累计。
    // 本方法是利润表的【唯一行计算实现】，「报表 → 利润表」渲染/导出与首页财务指标
    // （见 plSummary）共用，从根上杜绝「首页一套口径、利润表另一套」的漂移。
    // 缺规则时回退 STANDARDS.small2013（兼容异常账套）。规则结构见 js/standards.js。
    incomeStatement: function (month) {
      var self = this;
      var pl = this.profitStatement(month);
      var byCode = {};
      pl.items.forEach(function (it) { byCode[it.code] = it; });
      function amt(code) { var it = byCode[code]; return it ? { cur: it.cur, ytd: it.ytd } : { cur: 0, ytd: 0 }; }
      function sum(codes) {
        return (codes || []).reduce(function (a, c) { var x = amt(c); return { cur: a.cur + x.cur, ytd: a.ytd + x.ytd }; },
                                    { cur: 0, ytd: 0 });
      }
      var fallback = (global.STANDARDS && global.STANDARDS.small2013 && global.STANDARDS.small2013.reportRules.incomeStatement) || [];
      var rules = (self.state.reportRules && self.state.reportRules.incomeStatement) || fallback;
      var subtotals = {}; // id -> {cur, ytd}，供后续 subtotal 引用 ref
      var out = [];
      rules.forEach(function (r) {
        if (r.type === 'subtotal') {
          var cur = 0, ytd = 0;
          (r.formula || []).forEach(function (f) {
            var v = f.ref ? (subtotals[f.ref] || { cur: 0, ytd: 0 }) : sum(f.codes || []);
            var sign = f.sign === '-' ? -1 : 1;
            cur += sign * v.cur; ytd += sign * v.ytd;
          });
          if (r.id) subtotals[r.id] = { cur: cur, ytd: ytd };
          out.push({ id: r.id || '', label: r.label, cur: cur, ytd: ytd, isGrp: true, codes: [] });
        } else {
          var s = sum(r.codes || []);
          out.push({ id: r.id || '', label: r.label, cur: s.cur, ytd: s.ytd, isGrp: false, codes: r.codes || [] });
        }
      });
      return out;
    },
    // 首页财务指标取数：按【语义行 id】从利润表行取值，与「报表 → 利润表」共用同一份行计算。
    // 对应：首页调利润表服务生成报表 → 按 itemCode 取该行 currentBalance。
    // 期间语义（与通用报表期间类型等价，故无需给报表引擎新增 periodType）：
    //   单月（本期 / 上期）→ 取 cur，即本月金额（期间类型=本月的发生额）
    //   整段（本年 / 去年）→ 取 ytd，即年初至该月累计（期间类型=本年的累计口径）
    // 返回各项含 ids / codes：
    //   ids  → 实际命中的利润表行 id（供首页点金额跳利润表时高亮；「费用」命中三行，故为列表）
    //   codes → 各行取数科目的并集（供需要跳总账明细的场合）
    // 「卡片显示的数字」「跳过去的报表行」「跳过去的科目」三者同源，不会出现对不上的情况。
    // 行缺失（用户自定义改过规则）时该项计 0 并列入 missing，由页面显式提示，不静默给错数。
    plSummary: function (month) {
      var self = this;
      var rows = this.incomeStatement(month);
      var byId = {};
      rows.forEach(function (r) { if (r.id) byId[r.id] = r; });
      function pick(ids) {
        var cur = 0, ytd = 0, codes = [], matched = [], missing = [];
        ids.forEach(function (id) {
          var r = byId[id];
          if (!r) { missing.push(id); return; }
          matched.push(id);
          cur += num(r.cur); ytd += num(r.ytd);
          (r.codes || []).forEach(function (c) { if (codes.indexOf(c) < 0) codes.push(c); });
        });
        // ids = 实际命中的行 id（供首页跳利润表时高亮；「费用」卡命中三行，
        //       故这里返回列表而非单值）。codes 同理是各行取数科目的并集。
        return { cur: cur, ytd: ytd, codes: codes, ids: matched, missing: missing };
      }
      return {
        month: month,
        revenue: pick(['revenue']),
        cost: pick(['cost']),
        // 期间费用合计：优先取利润表规则里的 periodExpenseTotal subtotal 行
        // （公式 = 销售费用 + 管理费用 + 财务费用 + 可选研发费用，由用户自定义规则控制），
        // 老账套（reportRules 是旧模板，没有 periodExpenseTotal）回退到三行硬编码相加。
        // 这样用户改利润表规则（如给 rdExp 填 codes、或调整费用口径）时，费用卡自动跟随。
        // 额外带 formula 明细：每项 {label, cur, ytd, ids}，供首页费用卡渲染
        // "销售费用 12万 + 管理费用 8万 + 财务费用 2万" 公式行。
        expense: (function () {
          var rules = (self.state.reportRules && self.state.reportRules.incomeStatement) || [];
          var periodRule = null;
          for (var k = 0; k < rules.length; k++) {
            if (rules[k].id === 'periodExpenseTotal') { periodRule = rules[k]; break; }
          }
          var e, formulaItems = [];
          if (periodRule) {
            // 新账套：用 periodExpenseTotal 的 formula 取数 + 构造明细
            e = pick(['periodExpenseTotal']);
            (periodRule.formula || []).forEach(function (f) {
              // f 可能是 ref（引用另一个 subtotal 行）或 codes（直接引用科目）
              // 我们优先查 byId 里已有的行（普通行 id 如 sellExp 在 byId 里）
              var refId = f.ref || null;
              // codes 模式：尝试按 codes 匹配到 byId 里的普通行（如 codes=['5601'] → sellExp 行）
              if (!refId && f.codes && f.codes.length) {
                for (var idKey in byId) {
                  var rCodes = byId[idKey].codes || [];
                  if (rCodes.length === f.codes.length && rCodes.every(function (c, i) { return c === f.codes[i]; })) {
                    refId = idKey; break;
                  }
                }
              }
              if (refId && byId[refId]) {
                var row = byId[refId];
                formulaItems.push({ label: row.label, cur: row.cur, ytd: row.ytd, ids: [refId], sign: f.sign === '-' ? -1 : 1 });
              }
            });
          } else {
            // 老账套：回退三行硬编码 + 从 byId 拿明细
            e = pick(['sellExp', 'adminExp', 'finExp']);
            ['sellExp', 'adminExp', 'finExp'].forEach(function (id) {
              if (byId[id]) {
                var r = byId[id];
                formulaItems.push({ label: r.label, cur: r.cur, ytd: r.ytd, ids: [id], sign: 1 });
              }
            });
          }
          e.formula = formulaItems;
          return e;
        })(),
        netProfit: pick(['netProfit'])
      };
    },
    // 未结转损益净额（截至 month 月末，含当月）：收入净额 − 费用净额。
    // 背景：损益类科目在「结转损益」前仍保留余额，这部分已实现的净损益按会计准则
    // 应并入资产负债表「未分配利润」列示。若忽略，则结转损益前恒等式表面不成立
    // （资产 = 负债 + 权益 + 净损益），用户每月查看当期报表都会看到"不平衡"告警
    // 而误以为记账出错（实测两账套当期差额 59 万 / 48 万，全部来自此处）。
    // 口径：只统计末级科目——generalLedger 每行已按「父 = 自身 + 子目」上卷，
    // 若父行与子行同时累加会翻倍（与 profitStatement 总额口径一致）。
    unclosedProfit: function (month) {
      var self = this;
      month = normMonth(month);
      if (month === '0000-00') return 0;
      var subs = this.subjects();
      // 【为什么按「全部科目」而非「末级科目」建账户】凭证允许直接记在有下级的父科目上
      // （科目选择器不限制末级）。若只建末级，记在父科目上的损益分录会因 acc[e.code]
      // 查不到而被静默跳过 —— 表现为资产负债表「未分配利润」偏小、与利润表/总账分叉。
      // 按全部科目建账户后，每笔分录都归属到它实际所在的科目：既不漏计、也不重复（一笔分录只有一个 code）。
      // 期初照旧取自 opening()：有下级的科目本就禁止录入自身期初（见 setOpening），
      // 故父科目期初恒为 0，不会重复计入。
      var acc = {};
      subs.forEach(function (s) {
        var c = String(s.code);
        var o = self.opening(c);
        acc[c] = { dr: num(o.dr), cr: num(o.cr) };
      });
      this.state.vouchers.forEach(function (v) {
        if (v.deleted === 'y') return;
        if (voucherMonth(v) > month) return;
        (v.entries || []).forEach(function (e) {
          var a = acc[e.code];
          if (!a) return;
          a.dr += num(e.dr); a.cr += num(e.cr);
        });
      });
      var t = 0;
      subs.forEach(function (s) {
        var a = acc[String(s.code)] || { dr: 0, cr: 0 };
        if (s.cls === 'revenue') t += a.cr - a.dr;
        else if (s.cls === 'expense') t -= a.dr - a.cr;
      });
      return t;
    },
    // 资产负债表（标准：按报表项目列示，含期末余额/年初余额两列）
    yearStart: function (month) { return month.slice(0, 4) + '-01'; },
    balanceSheet: function (month) {
      var self = this;
      month = normMonth(month);
      var gl = this.generalLedger(month);
      var ys = this.yearStart(month);
      // 期末余额（带正常方向符号）：资产/成本类借正，负债/权益/收入类贷正。
      // 用 endDr/endCr 现算符号，避免 generalLedger.balance 的 Math.abs 在
      // 「异常余额方向」(如亏损年 3103 借记、资产出现贷方余额) 下丢失负号。
      function endBal(code) {
        var r = gl.filter(function (x) { return x.code === code; })[0];
        if (!r) return 0;
        // 【为什么出口就归零】报表金额同一份数据要喂两处：屏幕走 money() 显示 2 位小数，
        //   导出走 XLSX 直接写**原始数值**。源头若留浮点残差，同一格就会"屏幕 -0.00 /
        //   Excel 里 -1.8189894035458565E-12"。2026-09-22 由 verify_cross_page --all-periods
        //   在 添钰来客 2026-04「应交税费」一格上实测抓到（2221 及下级求和后的残差）。
        //   故在取数出口统一归零到 2 位小数 —— 屏幕与导出自此必然同值，且不改变任何真实金额。
        return round2(r.normal === 'dr' ? (r.endDr - r.endCr) : (r.endCr - r.endDr));
      }
      function yearBal(code) {
        // 年初余额：取当年 1 月初的期初余额（无上年数据时为建账期初）
        var op = self.openingOf(code, ys);
        var sign = (self.subject(code) || {}).normal === 'cr' ? -1 : 1;
        return round2((op.dr - op.cr) * sign);
      }
      // 报表项目取数：按科目（含末级上卷）取期末/年初余额
      // normal=dr 科目：余额 = dr-cr；normal=cr 科目：余额 = cr-dr（已在 endBal/yearBal 内处理）
      function val(code) { return { end: endBal(code), year: yearBal(code) }; }
      // 报表项目定义：codes 求和；minus 为抵减项（如累计折旧、累计摊销）
      function fillItem(it) {
        var e = 0, y = 0;
        (it.codes || []).forEach(function (c) { e += endBal(c); y += yearBal(c); });
        (it.minus || []).forEach(function (c) { e -= endBal(c); y -= yearBal(c); });
        // codes/minus 一并带出：报表页面据此提供「点金额跳总账」下钻。
        // 抵减项（如固定资产净值 = 1601 − 1602）也一并带上，跳过去能同时看到
        // 资产与其累计折旧，否则净值无法在总账里对上。
        return { label: it.label, end: round2(e), year: round2(y), codes: it.codes || [], minus: it.minus || [] };
      }
      // 资产负债表项目规则：优先读账套 state.reportRules.balanceSheet（配置化），
      // 缺失时回退内置默认（与改造前硬编码等价，兼容异常账套）。
      var groups = (self.state.reportRules && self.state.reportRules.balanceSheet)
        || (global.STANDARDS && global.STANDARDS.small2013 && global.STANDARDS.small2013.reportRules.balanceSheet)
        || {};
      function fillGroup(g) {
        var items = (g && g.items ? g.items : []).map(fillItem);
        var se = round2(items.reduce(function (s, x) { return s + x.end; }, 0));
        var sy = round2(items.reduce(function (s, x) { return s + x.year; }, 0));
        return { title: (g && g.title) || '', subtotal: (g && g.subtotal) || '', items: items, subEnd: se, subYear: sy };
      }
      var ga = fillGroup(groups.assetCurrent), gn = fillGroup(groups.assetNonCurrent);
      var glc = fillGroup(groups.liaCurrent), glnc = fillGroup(groups.liaNonCurrent);
      var ge = fillGroup(groups.equity);
      // 未结转损益并入「未分配利润」：期末与年初两个时点分别并入，
      // 保证「资产 = 负债 + 所有者权益」在未结转损益的期间同样成立。
      // 已结转损益的期间损益科目余额为 0，并入值为 0，历史报表数值不受影响。
      var unEnd = this.unclosedProfit(month);
      var unYear = this.unclosedProfit(prevMonth(ys));
      if (unEnd !== 0 || unYear !== 0) {
        var plItem = null;
        (ge.items || []).forEach(function (it) { if (/未分配利润/.test(it.label || '')) plItem = it; });
        if (!plItem) {
          plItem = { label: '未分配利润', end: 0, year: 0 };
          ge.items = (ge.items || []).concat([plItem]);
        }
        plItem.end = round2(plItem.end + unEnd);
        plItem.year = round2(plItem.year + unYear);
        ge.subEnd = round2(ge.items.reduce(function (s, x) { return s + x.end; }, 0));
        ge.subYear = round2(ge.items.reduce(function (s, x) { return s + x.year; }, 0));
      }
      var totalAsset = round2(ga.subEnd + gn.subEnd);
      var totalLia = round2(glc.subEnd + glnc.subEnd);
      var totalEquity = round2(ge.subEnd);
      return {
        groups: { assetCurrent: ga, assetNonCurrent: gn, liaCurrent: glc, liaNonCurrent: glnc, equity: ge },
        totalAsset: totalAsset, totalLiability: totalLia, totalEquity: totalEquity,
        totalAll: round2(totalLia + totalEquity),
        month: month
      };
    },
    // 应交税金明细表（2221 应交税费）
    // 主要应交税金明细表：按科目 2221 应交税费及其下级明细，构建标准多级结构
    // 返回 { rows:[{level,name,rowNum,cur,ytd,bold}] }  level:0=税种一级,1=子项,2=明细科目
    taxDetail: function (month) {
      var self = this;
      var root = this.subject('2221');
      if (!root) return null;
      var subs = (this.state.subjects || []).filter(function (s) {
        return s.code !== '2221' && s.code.indexOf('2221') === 0;
      });
      function codeObj(code) {
        return subs.filter(function (s) { return s.code === code; })[0] || self.subject(code);
      }
      // 某科目本月贷方-借方、本年累计贷方-借方
      function flow(code, useYtd) {
        var dr = 0, cr = 0;
        var vs = useYtd ? self.ytdVouchers(month) : self.periodVouchers(month);
        vs.forEach(function (v) { v.entries.forEach(function (e) {
          if (e.code === code) { dr += num(e.dr); cr += num(e.cr); }
        }); });
        return { dr: dr, cr: cr, net: cr - dr }; // 应交税金：贷(+)增、借(-)减(缴纳)
      }
      var rows = [];
      var no = 1;
      function add(level, name, cur, ytd, bold) {
        rows.push({ level: level, name: name, rowNum: no++, cur: cur, ytd: ytd, bold: !!bold });
      }
      // 一、增值税（按科目树识别应交增值税/未交增值税，兼容标准编码 222101 与变体编码如 2221001）
      // 名称识别优先（跨账套稳定），且限定「2221 直接子科目」——避免把「转出未交增值税」明细误当未交增值税科目
      function isDirectTaxSub(s) {
        for (var dk = 0; dk < subs.length; dk++) {
          var dt = subs[dk];
          if (dt.code !== s.code && s.code.indexOf(dt.code) === 0) return false;
        }
        return true;
      }
      function firstBy(pred) {
        for (var fk = 0; fk < subs.length; fk++) { if (pred(subs[fk])) return subs[fk]; }
        return null;
      }
      var vatSub = firstBy(function (s) { return isDirectTaxSub(s) && s.name.indexOf('增值税') >= 0 && s.name.indexOf('未交') < 0; }) || codeObj('222101');
      var unpaySub = firstBy(function (s) { return isDirectTaxSub(s) && s.name.indexOf('未交') >= 0; }) || codeObj('222102');
      if (vatSub || unpaySub) {
        add(0, '一、增值税', 0, 0, true);
        // 1、应交增值税（如实遍历账套科目树，重复/非标命名系账套建账不规范所致，不做掩盖）
        add(1, '1、应交增值税', 0, 0, false);
        var vatNet = 0, vatNetY = 0;
        if (vatSub) {
          var vatchildren = subs.filter(function (s) {
            return s.code.length > vatSub.code.length && s.code.indexOf(vatSub.code) === 0;
          });
          vatchildren.forEach(function (s) {
            var f = flow(s.code, false), fy = flow(s.code, true);
            // 进项税额（科目名含"进项"）在以红字（负数）列示
            var cur = f.net, y = fy.net;
            if (s.name.indexOf('进项') >= 0) { cur = -Math.abs(cur); y = -Math.abs(y); }
            vatNet += cur; vatNetY += y;
            add(2, s.name, cur, y, false);
          });
        }
        // 2、未交增值税及其下
        if (unpaySub) {
          var uf = flow(unpaySub.code, false), ufy = flow(unpaySub.code, true);
          add(1, '2、未交增值税', uf.net, ufy.net, false);
          var unpchildren = subs.filter(function (s) {
            return s.code.length > unpaySub.code.length && s.code.indexOf(unpaySub.code) === 0;
          });
          unpchildren.forEach(function (s) {
            var f = flow(s.code, false), fy = flow(s.code, true);
            add(2, s.name, f.net, fy.net, false);
          });
        }
        add(1, '增值税合计', vatNet + (unpaySub ? flow(unpaySub.code, false).net : 0), vatNetY + (unpaySub ? flow(unpaySub.code, true).net : 0), true);
      }
      /* 其他税种（按名称识别兼容编码差异，顺序按标准模板）
       * 命名兼容：城市维护建设税/城建税、车船税/车船使用税、地方教育附加/地方教育费附加
       *
       * 【为什么回退编码写在本行内，而不是另起一个并行数组】
       *   原实现是 `taxNames[ti]` ↔ `order[ti]` 两个数组靠**下标**硬对齐，错一个字符就能潜伏很久：
       *   「资源税」的回退码曾写成 222105 —— 那是「待认证进项税额」，一个**增值税**明细。
       *   后果：名称匹配失败的账套里，「资源税」行会显示待认证进项税额的发生额。
       *   实测 11/12 项正确、仅此 1 项错，而两本真实账套都因名称含「资源税」直接命中，
       *   回退路径从未走过，所以一年多没人发现。
       *   合成一个数组后，编码与税种同处一行，改一处不会漏另一处。
       *   一致性由 tools/check_tax_codes.js 静态卡口保证：编码唯一、非空、6 位数字，
       *   且不得落进增值税区间 222101–222110（税种回退码只可能是 222111 起的其他税种）。 */
      var taxNames = [
        { key: '城市维护建设税', label: '二、城市维护建设税', code: '222117' },
        { key: '教育费附加', label: '三、教育费附加', code: '222113' },
        { key: '地方教育附加', label: '四、地方教育附加', code: '222114' },
        { key: '企业所得税', label: '五、企业所得税', code: '222111' },
        { key: '个人所得税', label: '六、个人所得税', code: '222112' },
        { key: '印花税', label: '七、印花税', code: '222122' },
        { key: '房产税', label: '八、房产税', code: '222118' },
        { key: '土地使用税', label: '九、土地使用税', code: '222119' },
        { key: '车船税', label: '十、车船税', code: '222120' },
        { key: '消费税', label: '十一、消费税', code: '222121' },
        { key: '资源税', label: '十二、资源税', code: '222115' },
        { key: '土地增值税', label: '十三、土地增值税', code: '222116' }
      ];
      function taxMatch(t, s) {
        var n = s.name;
        if (t.key === '教育费附加') return n.indexOf('教育费附加') >= 0 && n.indexOf('地方') < 0;
        if (t.key === '地方教育附加') return n.indexOf('地方') >= 0 && n.indexOf('附加') >= 0;
        if (t.key === '车船税') return n.indexOf('车船') >= 0;
        return n.indexOf(t.key) >= 0;
      }
      taxNames.forEach(function (t) {
        var s = firstBy(function (x) { return isDirectTaxSub(x) && taxMatch(t, x); });
        // 名称未命中时按本行自带编码回退（覆盖名称不规范的账套）
        if (!s) s = codeObj(t.code);
        if (!s) return;
        var f = flow(s.code, false), fy = flow(s.code, true);
        add(0, t.label, f.net, fy.net, true);
      });
      return { rows: rows };
    },
    // 现金流量表（按凭证指定现金流量活动汇总）
    cashFlow: function (month) {
      var self = this;
      month = normMonth(month);
      this.ensureCashFlowMap();
      var map = this.state.subjectCashFlowMap || {};
      // 现金及现金等价物期初/期末余额（取 1001/1002/1012 三科目，父行已含子目上卷）
      // 修复：科目对象（state.subjects[]）不存余额字段，原 s.obDr/s.curDr 恒为 0，
      // 导致现金流量表「期初/期末现金余额」两行恒 0。改从 generalLedger（期初+凭证动态计算）取数。
      // 注意：generalLedger 每行已是按 rollCodes 上卷的科目行（父行=自身+子目合计），
      // 此处只取 1001/1002/1012 三行即可，不能再按前缀匹配子行（否则重复翻倍）。
      var cashCodes = ['1001', '1002', '1012'];
      var opening = 0, ending = 0;
      var cfGl = this.generalLedger(month);
      cfGl.forEach(function (gr) {
        if (cashCodes.indexOf(gr.code) < 0) return;
        opening += num(gr.obDr) - num(gr.obCr);
        ending += num(gr.endDr) - num(gr.endCr);
      });
      // 直接法：遍历凭证非现金科目，按科目→现金流项目映射归类（借贷分别）
      // 项目金额带符号：流入为正、流出为负
      var items = {};   // 本月金额
      var ytd = {};     // 本年累计金额
      var add = function (bucket, id, amt) { if (id) bucket[id] = (bucket[id] || 0) + amt; };
      // 现金及现金等价物判定：父码 + 全部下级明细科目。
      // 真实账套的现金收付多记在明细子目（如 100201 建行），仅精确匹配三父码会把子目现金分录误归其他经营收付、使三项净额与现金净变动脱钩；故用前缀匹配 cashAccounts() 上卷。
      // 此处口径必须与 generalLedger 的 rollCodes 上卷一致（cashAccounts() 同为前缀匹配）。
      var CASH_ROOTS = ['1001', '1002', '1012'];
      var isCashCode = function (c) {
        if (!c) return false;
        c = String(c);
        return CASH_ROOTS.some(function (p) { return c === p || c.indexOf(p) === 0; });
      };
      var classify = function (bucket, v) {
        // 仅统计真正引起现金收付的凭证：纯转账凭证（计提折旧、损益结转、内部结转等）
        // 不产生现金流量；若不过滤，其非现金两侧会被误计入不同大类，虚增流入流出并破坏勾稽。
        var hasCash = (v.entries || []).some(function (e) { return isCashCode(e.code); });
        if (!hasCash) return;
        // H3 修复：凭证现金分录上若【已指定】现金流量大类（操作/投资/筹资），以指定为准，
        // 不再按科目映射归类，避免「用户指定了却不生效」（习惯：凭证上直接指定）。
        // 指定只产生在现金分录（UI 仅在现金科目行提供下拉），对侧非现金分录跳过，防止双重计数。
        // 大类 -> 该大类下的「其他收支」兜底项目（与科目映射兜底项目一致）。
        var specified = (v.entries || []).filter(function (e) { return isCashCode(e.code) && e.cashActivity; });
        if (specified.length) {
          specified.forEach(function (e) {
            var cr = num(e.cr), dr = num(e.dr);
            var act = String(e.cashActivity);
            var inId = act === 'investing' ? 'cf_invothin' : (act === 'financing' ? 'cf_finother' : 'cf_opother');
            var outId = act === 'investing' ? 'cf_invothp' : (act === 'financing' ? 'cf_finothp' : 'cf_opothp');
            if (cr) add(bucket, inId, cr);       // 贷方发生额→该类流入(+)，负数红字冲销(-)
            if (dr) add(bucket, outId, -dr);     // 借方发生额→该类流出(-)，负数红字冲销(+)
          });
          return;
        }
        v.entries.forEach(function (e) {
          if (isCashCode(e.code)) return; // 现金科目为通道，不归类
          var m = map[e.code];
          var cr = num(e.cr), dr = num(e.dr);
          // 未映射或该方向未配置映射时，必须回落到「其他经营收/付」兜底，
          // 不得静默丢弃金额（否则 Σ三项净额 ≠ 现金净变动，恒等式被打破）。
          // 金额判断用 != 0 而非 > 0：真实账套存在负数红字冲销分录（如客房收入贷方 -126），按 > 0 会整笔漏归、破坏恒等式；带符号归类后红字冲销自然抵减对应项目。
          if (cr) {
            if (!m || !m.credit) add(bucket, 'cf_opother', cr);
            else add(bucket, m.credit, cr);     // 贷方发生额→该项目流入(+)，负数为红字冲销(-)
          }
          if (dr) {
            if (!m || !m.debit) add(bucket, 'cf_opothp', -dr);
            else add(bucket, m.debit, -dr);     // 借方发生额→该项目流出(-)，负数为红字冲销(+)
          }
        });
      };
      // 本月
      this.periodVouchers(month).forEach(function (v) { classify(items, v); });
      // 本年累计（当年 1 月 ~ 当前月）
      this.ytdVouchers(month).forEach(function (v) { classify(ytd, v); });
      // 叠加现金流量初始余额（各项目年初结转/期初数）到本年累计，使现金流量表期初衔接正确
      // 默认初始余额页为空（ytd=0）时不叠加，仅当用户在「现金流量初始余额」页录入后才生效
      var cfOpen = this.getCashFlowOpening() || {};
      Object.keys(cfOpen).forEach(function (id) {
        var v = num((cfOpen[id] || {}).ytd);
        if (v) add(ytd, id, v);
      });
      // 项目 → 所属大类（标准模板全部明细项目）
      var CAT = {
        cf_sale: 'operating', cf_taxret: 'operating', cf_opother: 'operating',
        cf_buy: 'operating', cf_payemp: 'operating', cf_taxpay: 'operating', cf_opothp: 'operating',
        // 投资活动
        cf_invgain: 'investing', cf_invother: 'investing', cf_fixgain: 'investing',
        cf_dissub: 'investing', cf_invothin: 'investing', cf_invpay: 'investing',
        cf_investpay: 'investing', cf_dissubpay: 'investing', cf_invothp: 'investing',
        // 筹资活动
        cf_absinv: 'financing', cf_finloan: 'financing', cf_finother: 'financing',
        cf_finrepay: 'financing', cf_paydiv: 'financing', cf_finothp: 'financing',
        // 汇率变动（单独归类）
        cf_exchg: 'exchange'
      };
      var groups = { operating: 0, investing: 0, financing: 0, exchange: 0 };
      Object.keys(items).forEach(function (id) {
        var cat = CAT[id] || 'operating';
        groups[cat] = (groups[cat] || 0) + (items[id] || 0);
      });
      Object.keys(ytd).forEach(function (id) {
        var cat = CAT[id] || 'operating';
        groups[cat] = (groups[cat] || 0); // ytd 仅用于明细列展示，不重复累加大类
      });
      return {
        items: items,
        ytd: ytd,
        operating: groups.operating,
        investing: groups.investing,
        financing: groups.financing,
        exchange: groups.exchange,
        opening: opening,
        ending: ending
      };
    },

    setParam: function (k, v) {
      this.state.param = this.state.param || {};
      this.state.param[k] = v;
      /* param 里有影响取数口径的键（standard/currency/期间等），改完必须作废派生缓存，
         否则账簿/报表会命中旧缓存。收回口（B2）后这里是页面写 param 的唯一入口。 */
      this._invalidate();
      this.persist();
      return this.state.param;
    },
    /* ===================== 固定资产 ===================== */
    /* 【资产类别已下线（2026-10-27）】原先的两个类别方法（读取档案 / 编码↔名称归一）已整体删除。
       卡片 fa.category 仍按**名称**存（与金蝶导出「固定资产类别」列同口径），但只作为历史数据
       保留 —— 表单不采集（编辑卡片不会覆盖它）、列表不展示、报表也不再用它分组（改按部门）。
       保留它的理由只有一个：将来若要恢复类别维度，数据是自洽的名称而不是编码。
       老账套里保留下来的 assetCats 档案**不读、不写、不删** —— 那是旧版本回退时的归一依据。
       编码 → 名称的一次性幂等迁移见 migrateAssetCategoryToName（由 normalizeState 调用）。 */
    /* ---------- 部门（基础资料）：单一事实源 + 名称归一 ----------
     * 部门字段存**名称**：卡片表单的「使用部门」是下拉（option value = 名称），addFixedAsset
     *   也没有「部门编码」的契约，且全库消费方（卡片左树 / fDept 筛选 / 折旧汇总表「按部门汇总」）
     *   都是按**名称**比对。故这里归一为**名称**，code 只作档案内部标识。
     * 【为什么要归一】和类别同一个病根：外部账套导入**不带部门档案**（转换脚本已迁出仓库，导入产物不含 depts），
     *   本系统的 depts 一直是内置默认种子（前台/客房/餐厅）；而外部账套卡片表里的部门是
     *   厨房/客房/酒店/酒店洗衣房 —— 于是「资产左树的部门」跟外部账套对不上、按部门筛选也筛不到。 */
    depts: function () {
      if (!Array.isArray(this.state.depts) || !this.state.depts.length) {
        this.state.depts = DEFAULT_DEPTS.map(function (d) { return Object.assign({}, d); });
      }
      return this.state.depts;
    },
    // 把外来的「部门」值归一为**部门名称**：空 → ''；命中名称 → 原值；命中编码 → 对应名称；
    // 都命中不了 → 按该名称**新建**一条档案（外部账套的部门未必在我们默认种子里，不新建就永远选不到）。
    // 幂等：归一后是名称，再次调用在第一步返回。
    normalizeDept: function (v) {
      var raw = String(v == null ? '' : v).trim();
      if (!raw) return '';
      var list = this.depts(), i;
      for (i = 0; i < list.length; i++) { if (String(list[i].name) === raw) return raw; }
      for (i = 0; i < list.length; i++) { if (String(list[i].code) === raw) return String(list[i].name); }
      var max = 0;
      list.forEach(function (d) { var n = parseInt(d.code, 10); if (!isNaN(n) && n > max) max = n; });
      var code = String(max + 1);
      while (code.length < 3) code = '0' + code;
      list.push({ code: code, name: raw, type: '部门', parent: '', enabled: true });
      this.state.depts = list;
      return raw;
    },
    /* 部门改名 / 改编码（基础资料编辑的**唯一入口**：把「改档案」与「回写卡片」绑在一起做）。
     * ⚠️ 为什么必须回写：部门是按**名称**存的（与类别存编码相反，理由见 normalizeDept），
     * 只改档案名而不动 fa.dept，历史卡片就变成「档案里查无此部门」—— 按部门筛选掉出去、
     * 编辑卡片时下拉回落成「请选择」。那正是本次要修的那个病的翻版，所以两件事不能拆开。
     * 返回 { ok, renamed, touched }（touched = 被改写的卡片数）。 */
    renameDept: function (idx, name, code) {
      var list = this.depts();
      var d = list[idx];
      if (!d) return { ok: false, msg: '部门不存在' };
      name = String(name == null ? '' : name).trim();
      code = String(code == null ? '' : code).trim();
      if (!name) return { ok: false, msg: '部门名称不能为空' };
      if (!code) return { ok: false, msg: '部门编码不能为空' };
      for (var i = 0; i < list.length; i++) {
        if (i !== idx && String(list[i].code) === code) return { ok: false, msg: '部门编码「' + code + '」已被占用' };
      }
      var oldName = String(d.name == null ? '' : d.name);
      var renamed = oldName !== name;
      d.name = name;
      d.code = code;
      var touched = 0;
      if (renamed) {
        (this.state.fixedAssets || []).forEach(function (fa) {
          if (String(fa.dept == null ? '' : fa.dept) === oldName) { fa.dept = name; touched++; }
        });
      }
      this.state.depts = list;
      this.persist();
      return { ok: true, renamed: renamed, touched: touched };
    },
    /* 新增部门（2026-10-27 从工资页搬进 store：此前唯一实现是 Salary.js 里直接 list.push +
     * setBookFields，页面自己管基础资料写入。部门档案现在住「系统设置」，入口可能不止一个，
     * 再让页面各自拼数组迟早分叉，故与 renameDept 并列收口到这里。
     * @param d {name, code?}；code 为空时按现有编码最大值 +1 补零三位生成
     * @returns {{ok:boolean, msg?:string, code?:string}} */
    addDept: function (d) {
      var name = String((d && d.name) == null ? '' : d.name).trim();
      if (!name) return { ok: false, msg: '部门名称不能为空' };
      var list = this.depts();
      var code = String((d && d.code) == null ? '' : d.code).trim();
      if (!code) {
        var max = 0;
        list.forEach(function (x) { var n = parseInt(x.code, 10); if (!isNaN(n) && n > max) max = n; });
        code = String(max + 1);
        while (code.length < 3) code = '0' + code;
      }
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].code) === code) return { ok: false, msg: '部门编码「' + code + '」已被占用' };
        if (String(list[i].name) === name) return { ok: false, msg: '部门「' + name + '」已存在' };
      }
      list.push({ code: code, name: name, type: '部门', parent: '', enabled: true });
      this.setBookFields({ depts: list });
      return { ok: true, code: code };
    },
    /* 删除部门（仅当未被任何资产卡片引用时）。
     * 部门是按名称存的共享基础资料，硬删除会造悬空引用（卡片按部门筛选 / 折旧汇总缺一块），
     * 故加引用守卫：有卡片在用则拒删并提示改用「停用」或先改卡片部门。
     * 这是「停用」之外、面向「加错且从未使用」部门的彻底清理手段。
     * @returns {{ok:boolean, msg?:string}} */
    removeDept: function (idx) {
      var list = this.depts();
      var d = list[idx];
      if (!d) return { ok: false, msg: '部门不存在' };
      var name = String(d.name == null ? '' : d.name);
      var used = (this.state.fixedAssets || []).filter(function (fa) {
        return String(fa.dept == null ? '' : fa.dept) === name;
      }).length;
      if (used > 0) {
        return { ok: false, msg: '该部门已被 ' + used + ' 张资产卡片使用，无法删除。请先将这些卡片的「使用部门」改为其它部门，或停用该部门。' };
      }
      list.splice(idx, 1);
      this.state.depts = list;
      this.persist();
      return { ok: true };
    },
    /* 启用 / 停用部门（原实现是页面里直接改 d.enabled 再 S.persist()）。
     * 停用只影响"能不能再选"，历史卡片/凭证数据保留 —— 所以这里不校验引用。 */
    setDeptEnabled: function (idx, enabled) {
      var list = this.depts();
      var d = list[idx];
      if (!d) return { ok: false, msg: '部门不存在' };
      d.enabled = !!enabled;
      this.setBookFields({ depts: list });
      return { ok: true };
    },
    /* 资产变动历史：关键字段清单 + 中文标签。
     * 只记录影响折旧计算/资产价值/归属的字段，编码、名称、规格等不改折旧的不记。
     * history 挂在 fa 自身上，随卡片持久化，老账套 undefined 自动兜底为空数组。 */
    _ASSET_HISTORY_FIELDS: [
      'original', 'salvage', 'impairment',
      'method', 'life',
      'category', 'dept',
      'status', 'cleanPeriod', 'cleanVoucher',
      'faAcctId', 'accDeprAcct', 'deprFeeAcct'
    ],
    _ASSET_HISTORY_LABELS: {
      original: '原值', salvage: '残值', impairment: '减值准备',
      method: '折旧方法', life: '使用期限（年）',
      category: '类别', dept: '部门',
      status: '状态', cleanPeriod: '清理期间', cleanVoucher: '清理凭证',
      faAcctId: '固定资产科目', accDeprAcct: '累计折旧科目', deprFeeAcct: '折旧费用科目'
    },
    _assetHistoryLabels: function () { return this._ASSET_HISTORY_LABELS; },
    _pushAssetHistory: function (fa, op, fields) {
      if (!fa) return;
      if (!fa.history) fa.history = [];
      var d = new Date();
      var time = d.getFullYear() + '-' +
        String(d.getMonth() + 1).padStart(2, '0') + '-' +
        String(d.getDate()).padStart(2, '0') + ' ' +
        String(d.getHours()).padStart(2, '0') + ':' +
        String(d.getMinutes()).padStart(2, '0') + ':' +
        String(d.getSeconds()).padStart(2, '0');
      fa.history.unshift({ op: op || '修改', time: time, fields: fields || {} });
    },

    addFixedAsset: function (fa) {
      fa.id = 'A' + Date.now() + Math.floor(Math.random() * 1000);
      // 数值字段初始化（严格对齐卡片列）
      fa.code = fa.code || '';                       // 编码
      fa.name = fa.name || '';                       // 名称
      // 类别：契约是**类别名称**（2026-10-27 起，与金蝶导出同口径）。此处只去首尾空白；
      // 老账套里的编码由加载时的 migrateAssetCategoryToName 统一转换，不在录入路径处理。
      fa.category = String(fa.category == null ? '' : fa.category).trim();
      // 部门：契约是**部门名称**。导入（Excel/外部账套卡片表）给的是名称，此处归一 ——
      // 档案里没有的部门会按名称补进 depts，否则资产左树/按部门筛选永远对不上。见 normalizeDept。
      fa.dept = this.normalizeDept(fa.dept);
      fa.acqDate = fa.acqDate || '';                  // 开始使用日期
      fa.original = amt(fa.original);                 // 原值
      fa.accumDeprBegin = amt(fa.accumDeprBegin);     // 期初累计折旧
      fa.accumDepr = amt(fa.accumDepr);               // 期末累计折旧
      if (!fa.accumDepr && fa.accumDeprBegin) fa.accumDepr = fa.accumDeprBegin;   // 卡片新增只给期初时，期末以期初为起点
      if (!fa.accumDeprBegin && fa.accumDepr) fa.accumDeprBegin = fa.accumDepr;   // 外部账套清单常有期末累计但无期初，默认期初=期末
      fa.life = num(fa.life);                         // 预计使用期限（年）
      fa.salvage = amt(fa.salvage);                  // 残值
      fa.salvageRate = fa.salvageRate !== undefined && fa.salvageRate !== '' ? num(fa.salvageRate)
        : (fa.original > 0 ? (fa.salvage / fa.original * 100) : 0); // 残值率%
      fa.impairment = amt(fa.impairment);             // 减值准备
      fa.netValueBegin = amt(fa.netValueBegin);       // 期初净值
      fa.netValueEnd = amt(fa.netValueEnd);           // 期末净值
      // 净值自动补算：未指定时按恒等式 original - accumDepr - impairment 回填
      if (!fa.netValueBegin && fa.original > 0) fa.netValueBegin = fa.original - fa.accumDeprBegin - fa.impairment;
      if (!fa.netValueEnd && fa.original > 0) fa.netValueEnd = fa.original - fa.accumDepr - fa.impairment;
      fa.method = fa.method || '平均年限法';           // 折旧方法
      fa.status = fa.status || '正常';                 // 状态
      fa.qty = num(fa.qty);                           // 数量
      fa.spec = fa.spec || '';                        // 规格型号
      fa.location = fa.location || '';                // 存放地点
      fa.user = fa.user || '';                        // 使用人
      fa.periodUsed = num(fa.periodUsed);             // 已折旧期间
      fa.cleanPeriod = fa.cleanPeriod || '';          // 清理期间
      fa.addVoucher = fa.addVoucher || '';            // 新增资产凭证
      fa.cleanVoucher = fa.cleanVoucher || '';        // 清理凭证
      fa.impairVoucher = fa.impairVoucher || '';      // 减值准备凭证
      fa.otherVoucher = fa.otherVoucher || '';        // 其他变动凭证
      fa.memo = fa.memo || '';                        // 备注
      fa.deprMonth = fa.deprMonth || '';              // 已计提截至月份
      // 新增卡片表单科目字段（对照资产_卡片新增源码）
      fa.faAcctId = fa.faAcctId || '';                // 固定资产科目
      fa.accDeprAcct = fa.accDeprAcct || '';          // 累计折旧科目
      fa.deprFeeAcct = fa.deprFeeAcct || '';          // 折旧费用科目
      fa.cleanAcct = fa.cleanAcct || '';              // 资产清理科目
      fa.purchaseAcct = fa.purchaseAcct || '';        // 资产购入对方科目
      fa.impairAcct = fa.impairAcct || '';            // 减值准备对方科目
      fa.yearDepr = amt(fa.yearDepr);                 // 本年已折旧
      fa.addVoucherId = fa.addVoucherId || '';        // 新增资产凭证的**凭证 id**（唯一、含月份）
      fa.history = [];
      this._pushAssetHistory(fa, '新增', this._collectAssetHistoryFields(fa));
      this.state.fixedAssets.push(fa);
      this.persist();
      return fa;
    },
    /* 从 fa 中提取关键字段的当前值（用于新增时记一条 baseline） */
    _collectAssetHistoryFields: function (fa) {
      var self = this;
      var out = {};
      this._ASSET_HISTORY_FIELDS.forEach(function (k) { out[k] = self._fmtAssetHistoryVal(k, fa[k]); });
      return out;
    },
    /* 字段值格式化：金额用千分位，其他原样返回 */
    _fmtAssetHistoryVal: function (key, val) {
      if (val === undefined || val === null || val === '') return '—';
      if (['original', 'salvage', 'impairment'].indexOf(key) >= 0) {
        var n = num(val);
        return n === 0 ? '0' : money(n);
      }
      return String(val);
    },
    updateFixedAsset: function (id, fa) {
      var idx = -1;
      this.state.fixedAssets.forEach(function (x, i) { if (x.id === id) idx = i; });
      if (idx < 0) return { ok: false, msg: '卡片不存在' };
      // Object.assign 之前先存 old 快照，用于 diff 关键字段
      var old = this.state.fixedAssets[idx];
      var self = this;
      var oldVals = {};
      this._ASSET_HISTORY_FIELDS.forEach(function (k) { oldVals[k] = old[k]; });
      // 与 addFixedAsset 同口径：类别只去空白（契约是名称）；部门仍走档案归一（新部门会被补进档案）
      if (fa && fa.category !== undefined) fa.category = String(fa.category == null ? '' : fa.category).trim();
      if (fa && fa.dept !== undefined) fa.dept = this.normalizeDept(fa.dept);
      Object.assign(this.state.fixedAssets[idx], fa, { id: id });
      // 合并后做净值/累计折旧兜底补算（表单 _collectAsset 不采集 accumDepr/netValue* 字段，
      // 直接 Object.assign 后可能为 undefined 或原值未同步，需要主动补算）
      var r = this.state.fixedAssets[idx];
      /* 【单位契约】入参 fa 的金额字段是「元」（表单/外部调用口径），只换算本次实际传入的字段；
       * 未传入的既有字段已是内部定点整数，不得再 amt()（否则 ×10000 倍）。
       * 2026-12-21 修复：原先无条件 amt(r.*) 且漏了 salvage / yearDepr ——
       *   · 部分更新（如仅改资料字段）会把既有定点金额再放大 10000 倍；
       *   · 表单传入的 salvage / yearDepr 是元值却未换算，落库缩小 10000 倍。 */
      ['original', 'accumDeprBegin', 'accumDepr', 'salvage', 'impairment', 'netValueBegin', 'netValueEnd', 'yearDepr'].forEach(function (k) {
        if (fa && fa[k] !== undefined) r[k] = amt(fa[k]);
      });
      // 卡片表单只有「期初累计折旧」一个输入框（没有"期末"栏），二者语义恒等 ——
      // 都是【锚点月末】的累计：_accumDeprAt（列表显示）读 accumDeprBegin，
      // assetMonthlyDepr（实提）读 accumDepr。原实现仅在旧值为 0 时才同步，
      // 于是用户一旦改了期初，两字段永久分离（实测：begin 1698.10 / accum 698.10），
      // 页面显示与实提金额基于不同基数，越提越对不上。此处无条件跟随表单值同步。
      r.accumDepr = r.accumDeprBegin;
      if (!r.netValueBegin && r.original > 0) r.netValueBegin = r.original - r.accumDeprBegin - r.impairment;
      if (!r.netValueEnd && r.original > 0) r.netValueEnd = r.original - r.accumDepr - r.impairment;
      // diff 关键字段，有变化就记 history
      var diff = {};
      this._ASSET_HISTORY_FIELDS.forEach(function (k) {
        var newVal = r[k];
        if (self._valuesDiffer(oldVals[k], newVal)) {
          diff[k] = [self._fmtAssetHistoryVal(k, oldVals[k]), self._fmtAssetHistoryVal(k, newVal)];
        }
      });
      if (Object.keys(diff).length > 0) {
        this._pushAssetHistory(r, '修改', diff);
      }
      this.persist();
      return { ok: true };
    },
    _valuesDiffer: function (a, b) {
      // 先看是否都是**可转成数字**的（字符串 '5000' 也可）。任何一边不是数字 → 按字符串比
      var an = Number(a), bn = Number(b);
      var bothNumeric = !isNaN(an) && !isNaN(bn) && String(a).trim() !== '' && String(b).trim() !== '';
      if (bothNumeric) return Math.abs(an - bn) > 0.005; // 容差 0.005 防浮点
      return String(a) !== String(b);
    },
    removeFixedAsset: function (id) {
      var fa = this.state.fixedAssets.filter(function (x) { return x.id === id; })[0];
      // 财务严谨：卡片已有折旧/清理记录的禁止直接删除（删掉会让卡片辅助账凭空少一块累计折旧，
      // 与总账 1602 立刻不符），只能走「清理」。
      // ⚠️ 判断依据必须是【账面事实】，不能再用 deprMonth —— 它只是「最近一次计提月」：
      //   ① 外部导入的卡可能本来就没有该字段；② 卡片锚点修复（清残留）也会清空它。
      //   一旦它为空，守卫就整体失效 → 有折旧的卡片被静默放行删除。
      //   2026-09-18 实测事故：002 电视（累计折旧 13,749.19）被删，卡片合计比总账少 13,749.19。
      // ⚠️ addVoucher 仍不在拦截之列：它只是「卡片 ↔ 购入凭证」的关联，凭证本就在账里，
      //   不因删卡片而消失（若把它算作「已生成凭证」，导入卡一经关联就再也删不掉）。
      var hasDeprRecord = num(fa && fa.accumDepr) > 0 || num(fa && fa.periodUsed) > 0 || !!(fa && fa.deprVoucher);
      if (fa && (hasDeprRecord || fa.cleanVoucher)) {
        return { ok: false, msg: '该资产已有折旧/清理记录' +
          (fa.cleanVoucher ? '（含清理凭证 ' + fa.cleanVoucher + '）' : '（累计折旧 ' + yuanFmt(num(fa.accumDepr)) + '）') +
          '，直接删除会使卡片辅助账与总账不符；请改用「清理」处理' };
      }
      this.state.fixedAssets = this.state.fixedAssets.filter(function (x) { return x.id !== id; });
      this.persist();
      return { ok: true };
    },
    // 清理（报废/处置业务，卡片保留、状态=已清理、记清理期间）
    cleanFixedAsset: function (id, month) {
      var fa = this.state.fixedAssets.filter(function (x) { return x.id === id; })[0];
      if (!fa) return { ok: false, msg: '卡片不存在' };
      fa.status = '清理';
      fa.cleanPeriod = month || '';
      this._pushAssetHistory(fa, '标记清理', { status: '清理', cleanPeriod: month || '' });
      this.persist();
      return { ok: true };
    },
    // 取消清理（误清理可恢复；已生成清理凭证须先删凭证）
    // 取消清理 = 撤销整个处置动作：连清理凭证一起删（走 removeVoucher，内部回退卡片状态）。
    // 只翻卡片状态不够 —— 卡片走正常路径必然带凭证，那样会被凭证挡住，等于死功能。
    // 无凭证的（历史遗留清理态）→ 直接恢复卡片。
    // ⚠️ 本方法会删凭证，只用于用户显式撤销；「清理失败后回滚刚标记的卡片」只能回滚本次新标记的
    //   （彼时无凭证，走无凭证分支），否则会误删既有凭证（见 Asset.js 回滚处）。
    cancelCleanFixedAsset: function (id, opts) {
      opts = opts || {};
      var fa = this.state.fixedAssets.filter(function (x) { return x.id === id; })[0];
      if (!fa) return { ok: false, msg: '卡片不存在' };
      /* 【2026-12-21】清理期间顺序守卫：清理后账上已继续计提（后续折旧凭证不含该卡）时，
       * 取消清理会让卡片基准停在被清理月、落后后续期间，下一期计提的对齐预览会要求补提、
       * 但总账 1602 并没有这部分折旧 → 校准必然拒绝（实测差 328.09 元、之后每月卡死）。
       * 清理期间及之后漏提的折旧是否补提属会计政策，软件不擅自处理，故只支持在后续期间计提前取消
       * （此时 lastDepr <= cleanPeriod，可立即撤销）；opts.rollback 是清理生成失败时回滚刚落的标记，
       * 不涉及凭证，直接放行。 */
      var cleanMonth = fa.cleanPeriod || '';
      var lastDepr = this._lastDeprVoucherMonth();
      if (!opts.rollback && cleanMonth && lastDepr && lastDepr > cleanMonth
        && num(this.assetMonthlyDepr(fa)) > 0) {
        return {
          ok: false,
          msg: '无法取消清理：「' + (fa.name || fa.code || '该资产') + '」清理期间 ' + cleanMonth
            + ' 之后账上已继续计提到 ' + lastDepr + '（后续折旧凭证未包含该资产）。'
            + '清理期间及之后漏提的折旧是否补提属会计政策，系统不自动处理；此时直接取消清理会让卡片基准'
            + '落后于后续期间、下一期计提被校准拦截。只支持在后续期间计提之前取消清理。'
        };
      }
      var vno = fa.cleanVoucher;
      var vid = fa.cleanVoucherId;
      if (vno || vid) {
        /* 【2026-11-02】凭证定位：id 优先，老数据按「字号 + 清理期间月份」兜底。
         * 原实现只比字号、且完全不过滤月份 —— 实测 乙 2026-01 清理（记-1）、甲 2026-03 清理（记-1）
         * 时，点「取消甲的清理」实际删掉的是乙 1 月那张凭证，甲乙还双双被改回「正常」。 */
        var m = fa.cleanPeriod || '';
        var v = vid
          ? (this.state.vouchers || []).filter(function (x) { return x.id === vid && x.deleted !== 'y'; })[0]
          : (this.state.vouchers || []).filter(function (x) {
              if (x.deleted === 'y') return false;
              if (((x.word || '记') + '-' + x.no) !== vno) return false;
              return m ? voucherMonth(x) === m : true;   // 老数据必须再对上清理期间
            })[0];
        if (v) {
          // 系统内部撤销：带 system 标记放行（人工入口已禁止删除业务凭证，见 _assetVoucherGuard）
          var r = this.removeVoucher(v.id, '取消清理', { system: 'asset' }); // 内部 _revertAssetClean 负责把卡片恢复为「正常」
          if (!r || r.ok === false) return { ok: false, msg: '无法取消清理：' + ((r && r.msg) || '清理凭证未删除成功') };
          this._pushAssetHistory(fa, '取消清理', { cleanVoucher: '—', cleanPeriod: '—', status: '正常' });
          this.persist();
          return { ok: true, removedVoucher: vno || ((v.word || '记') + '-' + v.no) };
        }
        delete fa.cleanVoucher; // 凭证已不在账上（历史脏数据）→ 清掉悬空引用再恢复卡片
        delete fa.cleanVoucherId;
      }
      fa.status = '正常';
      fa.cleanPeriod = '';
      this._pushAssetHistory(fa, '取消清理', { cleanVoucher: '—', cleanPeriod: '—', status: '正常' });
      this.persist();
      return { ok: true };
    },
    /* 清理前的「折旧基准落后」判定 + 清理期间顺序校验（唯一实现，页面与 genCleanVoucher 共用）。
     * 背景：清理凭证按卡片 accumDepr（锚点月末余额）转出累计折旧。锚点停在账上最后一期之前时，
     *   这段已计提的折旧不会被转出，总账 1602 会残留同等金额
     *   （实测绅蓝之星 19 张卡锚点 2026-07、账上已记到 2026-09，合计 46,824.80）。
     * 旧实现只在确认框提示一句、仍允许生成 —— 提示一旦被忽略，账就错了；现在改为**阻断**。
     * 【为什么不在清理时自动对齐】对齐金额是「月折旧 × 期数」的推算，而某张卡是否真的参与了
     *   那几期无法从总账反查（凭证没有到卡的可靠关联）。放在计提流程里经「校准」确认，
     *   比在清理时静默推算安全。
     * 【2026-12-21 增加 month 顺序校验（传 month 才检查，旧调用不传保持原口径）】
     *   ① 清理月早于卡片锚点（回溯清理）：会把锚点之后期间的折旧提前在更早月份转出
     *      （实测锚点 2026-11、在 2026-10 清理，10 月多转出 1 期 328.10、期间错配）；
     *   ② 清理月在锚点之后、且该卡在锚点+1..清理月间仍有应提折旧（先清理后计提/跳月清理）：
     *      清理后该卡状态变「清理」，当月计提会跳过它，整月折旧永久漏提
     *      （实测绅蓝 0004 先清理 2026-12 再计提，该月 328.10 被跳过）。
     *   合法顺序只有两种：在已计提到的锚点月清理，或先把该卡按月计提到清理月（当月减少当月照提）再清理。
     * @returns null（可清理）| { code, lagN?, anchor, lastDepr, gap?, missing?, msg } */
    assetCleanLag: function (fa, month) {
      if (!fa) return null;
      var lastDepr = this._lastDeprVoucherMonth();
      var anchor = this._faAnchorMonth(fa);
      if (!anchor) return null;
      if (lastDepr) {
        var lagN = monthsBetween(anchor, lastDepr);
        if (lagN > 0) {
          var md = num(this.assetMonthlyDepr(fa));
          var cap = Math.max(0, num(fa.original) - num(fa.salvage));
          var should = num(fa.accumDeprBegin) + md * lagN;
          if (cap > 0 && should > cap) should = cap;
          var gap = should - num(fa.accumDepr);
          if (gap >= AMT_CENT) {
            return {
              code: 'lag', lagN: lagN, anchor: anchor, lastDepr: lastDepr, gap: gap,
              msg: '折旧基准停在 ' + anchor + '，而账面折旧已记到 ' + lastDepr + '（' + lagN +
                ' 期），直接清理会少转出累计折旧 ' + money(gap) + ' 元（总账 1602 会残留同等金额）。' +
                '请先到「计提折旧」完成基准对齐，再回来清理。'
            };
          }
        }
      }
      if (month && anchor && String(month) !== String(anchor)) {
        if (String(month) < String(anchor)) {
          return {
            code: 'past', anchor: anchor, lastDepr: lastDepr, month: String(month),
            msg: '清理期间 ' + month + ' 早于卡片已计提到 ' + anchor + ' 月，不能回溯到更早月份清理'
              + '（会把 ' + anchor + ' 月及之后的累计折旧提前转出，造成期间错配）。请在 ' + anchor + ' 月或之后的期间清理。'
          };
        }
        var self = this;
        /* 清理生成时卡片已被标记为「清理」，_assetDeprRaw 会直接返回 0 —— 用「仍正常」的副本
         * 判断该卡在锚点之后本应计提哪些月份，否则这里永远查不到漏提月份。 */
        var liveProbe = Object.assign({}, fa, { status: '正常', cleanPeriod: '' });
        var missing = [];
        var cur = addMonths(anchor, 1);
        while (cur <= String(month)) {
          if (num(self._assetDeprRaw(liveProbe, cur)) > 0) missing.push(cur);
          cur = addMonths(cur, 1);
        }
        if (missing.length) {
          var mlist = missing.length > 1
            ? (missing[0] + '～' + missing[missing.length - 1] + '，共 ' + missing.length + ' 期')
            : missing[0];
          var closedHint = this.isPeriodClosed(missing[0]) ? '（' + missing[0] + ' 已结账，请先反结账）' : '';
          return {
            code: 'ahead', anchor: anchor, lastDepr: lastDepr, month: String(month), missing: missing,
            msg: '清理期间 ' + month + ' 之前还有未计提的折旧（' + mlist + '）。'
              + '固定资产须按月顺序计提、当月减少当月照提：请先到「计提折旧」计提 ' + missing[0] + closedHint
              + '，再回来清理；否则这些期间会漏提。'
          };
        }
      }
      return null;
    },
    // 对已清理且未生成清理凭证的卡片生成清理凭证
    // 分录：借 固定资产清理(账面净值=原值-累计折旧-减值准备) / 累计折旧 / 减值准备，贷 固定资产(原值)
    genCleanVoucher: function (ids, month) {
      if (this.isPeriodClosed(month)) return { ok: false, msg: '该月已结账，请先反结账' };
      var self = this;
      var entries = [];
      var total = 0;
      var done = [];
      var errMsg = '';
      var idsMap = {};
      ids.forEach(function (i) { idsMap[i] = 1; });
      this.state.fixedAssets.forEach(function (fa) {
        if (!idsMap[fa.id]) return;
        if (fa.status !== '清理') return;
        if (fa.cleanVoucher) return;
        /* 【2026-11-04】基准落后 → 拒绝生成（错一张就整批不生成，保持原子性）。
           否则按锚点值转出累计折旧，锚点之后的已提折旧会留在 1602 上（见 assetCleanLag 注释）。 */
        var lag = self.assetCleanLag(fa, month);
        if (lag) { errMsg = '「' + fa.name + '」' + lag.msg; return; }
        var orig = num(fa.original), dep = num(fa.accumDepr), imp = num(fa.impairment);
        var net = Math.max(0, orig - dep - imp); // 账面净值
        // 科目角色解析（单点）：固定资产/累计折旧/固定资产清理 由卡片配置或准则 roles 提供
        var faSubj = self.subjectRole('FA_ASSET', fa.faAcctId);
        var depSubj = self.subjectRole('ACC_DEPR', fa.accDeprAcct);
        var cleanSubj = self.subjectRole('FA_CLEAN', fa.cleanAcct);
        if (!faSubj || !depSubj || !cleanSubj) {
          errMsg = '缺少清理所需科目（固定资产/累计折旧/固定资产清理）之一，请先在对应卡片设置科目或在科目页添加，再生成清理凭证';
          return;
        }
        entries.push({ code: cleanSubj.code, name: cleanSubj.name, summary: '固定资产清理-' + fa.name, dr: net, cr: 0 });
        if (dep > 0) entries.push({ code: depSubj.code, name: depSubj.name, summary: '累计折旧清理-' + fa.name, dr: dep, cr: 0 });
        if (imp > 0) {
          var impSubj = self.subjectRole('FA_IMPAIR', fa.impairAcct);
          if (!impSubj) { errMsg = '科目表缺少「固定资产减值准备」科目，请先添加后再生成清理凭证'; return; }
          entries.push({ code: impSubj.code, name: impSubj.name, summary: '减值准备清理-' + fa.name, dr: imp, cr: 0 });
        }
        entries.push({ code: faSubj.code, name: faSubj.name, summary: '固定资产清理-' + fa.name, dr: 0, cr: orig });
        total += net;
        done.push(fa);
      });
      if (errMsg) return { ok: false, msg: errMsg };
      if (!entries.length) return { ok: false, msg: '勾选的卡片中没有待生成清理凭证的已清理资产' };
      var v = {
        word: this.state.param.voucherWord || '记', date: lastDay(month), attach: 0,
        summary: '清理' + month + '固定资产',
        entries: entries
      };
      var saved = this._addVoucher(v);
      if (!saved || saved.ok === false) {
        return { ok: false, msg: (saved && saved.msg) || '生成清理凭证失败' };
      }
      done.forEach(function (fa) {
        fa.cleanVoucher = saved.word + '-' + saved.no;
        // 2026-11-02：同折旧凭证 —— 凭证号按月重编，「记-N」不唯一，引用必须再存含月份的 id
        fa.cleanVoucherId = saved.id;
      });
      var self2 = this;
      done.forEach(function (fa) {
        self2._pushAssetHistory(fa, '清理', {
          status: '清理', cleanPeriod: month,
          cleanVoucher: saved.word + '-' + saved.no
        });
      });
      this.persist();
      return { ok: true, voucher: saved, total: total, count: done.length };
    },
    // 月折旧额（直线法）：固定额 = (原值 − 残值) ÷ 总期数，四舍五入到「分」。
    // 尾差由 _assetDeprRaw 的「末月按剩余余额补足」承接，故仍恰好摊到（原值 − 残值）。
    assetMonthlyDepr: function (fa) {
      if (!fa.life || fa.life <= 0) return 0;
      var base = num(fa.original) - num(fa.salvage);
      /* life 存「年」，但导入会把月期数年化成 4 位小数（14 期 → 1.1667 年 → ×12 = 14.0004），
         不取整会让「已提满 / 末月」两个判据都基于 14.0004，永远差一点点：
         14 期卡片会多推一期 —— 末月补足被推到第 15 期（实测 0.04 落第 15 期、期数记成 15）。
         期数本质是整数月，故取整；对 3/5/10 年（36/60/120 期）零影响。 */
      var totalMonths = Math.round(num(fa.life) * 12);
      if (totalMonths <= 0) return 0;
      var monthsPosted = num(fa.periodUsed || 0);
      if (totalMonths - monthsPosted <= 0) return 0;     // 已提满
      /* 【2026-11-04 口径对齐金蝶：固定额 + 四舍五入到「分」】
       * 原实现是「剩余可提 ÷ 剩余期数」（remainingBase / remainingMonths），不四舍五入到分：
       *   0002 活动家具 → 75,911.59 / 37 = 2,051.664594，而金蝶是 2,051.67；
       *   每期差 0.005，补 2 期就是 0.01/卡，19 张卡合计 0.09 —— 这正是
       *   「卡片累计 363,034.13 vs 总账 363,034.04」那几分钱的**全部来源**。
       * 已用金蝶卡片自身参数反推验证 28 张卡、零例外：
       *   金蝶月折旧 = round(原值 × (1 − 残值率) ÷ 总期数, 2)，且 累计 = 月折旧 × 已折旧期数。
       *   （卡片的 salvage 实测恒等于 原值 × 残值率，故这里直接用 原值 − 残值。）
       * 固定额产生的尾差由 _assetDeprRaw 的「末月按剩余余额补足」承接，
       * 因此仍然恰好落到（原值 − 残值），不会超提也不会提不满。
       * 定点域：1 元 = 10000 单位、1 分 = 100 单位，故先 ÷100 取整再 ×100。 */
      var perMonth = Math.round(base / totalMonths / 100) * 100;
      return perMonth > 0 ? perMonth : 0;
    },
    /* 某资产在**某期间实际应提**的折旧额（0 = 该月不需计提）。
     *
     * 【历史问题（已于 2026-09-18 修正；此处存档原因备查）】
     * 这套判断原先只写在 depreciateMonth 里，而「折旧汇总表 / 折旧明细表」的「本月折旧」
     * 列却无条件对所有在用卡求 assetMonthlyDepr(fa) —— 于是两边口径分叉：
     * 报表把"购置晚于本月 / 已提满 / 本月已计提 / 次月起提"的卡也算进去了。
     * 实测（添钰来客 2026-03~06）：报表显示 10,866.63，而凭证与总账都是 10,810.42，
     * 差额 56.21 正是一张「购置晚于本月」的卡（010 沙发折叠床）。
     * 「本年折旧额」同理（报表用 md×月份数，忽略跳过，差 281.07）。
     * 现报表已改为「累计折旧滚增」，与总账 1602 只剩逐张舍入的 0.01~0.03（见 Asset.js:953）。
     *
     * 【⚠ 适用范围 —— 并非所有地方都用本函数】
     * 本函数当前【仅】被 depreciateMonth 调用（store.js:4455）。
     * 两个折旧报表【刻意不用】它：本函数含 "deprMonth === month → 0" 的计提幂等保护，
     * 对已计提的历史期间会算出 0，而凭证里是有金额的 —— 报表要的是账面滚增（详见 Asset.js:959）。
     * ⚠ 切勿为了「统一口径」把报表改用 assetDeprDue()：那会把已计提的卡算成 0，
     *   反而让折旧报表数字出错。（2026-09-21 更正：原注释写作「两个折旧报表共用」，
     *   与实现不符，会误导后来者去"统一"而引入 bug。）
     *
     * 判断顺序与 depreciateMonth 保持一致（顺序本身有语义：先排除不存在的、再算金额）。 */
    /* 某资产在某期间「应提折旧」的毛额（不含幂等保护）。
     * 与 assetDeprDue 同一套判定，唯独去掉 `deprMonth === month → 0` 那一行，
     * 故已提过的月份也会算出应提额。assetDeprDue 改为「先判幂等、再调本函数」，
     * 行为完全等价（本函数不读 deprMonth），避免两份口径分叉（见本文件顶部 check_single_source）。 */
    _assetDeprRaw: function (fa, month) {
      if (!fa || !month) return 0;
      if (fa.status === '清理') return 0;                      // 已清理不再计提
      if (!fa.acqDate) return 0;
      if (fa.acqDate >= lastDay(month)) return 0;              // 购置晚于本月，本月不提
      var acqMonth = String(fa.acqDate).slice(0, 7);
      // 与 assetMonthlyDepr 同一判据：期数取整到整数月（导入年化 4 位会带出 14.0004，见该函数注释）
      var totalMonths = Math.round(num(fa.life) * 12);
      var monthsPosted = num(fa.periodUsed || 0);
      if (monthsPosted >= totalMonths) return 0;               // 已提满
      if (monthsBetween(acqMonth, month) < 1) return 0;        // 次月起提
      var md = this.assetMonthlyDepr(fa);
      if (md <= 0) return 0;
      // 末月按剩余净值精确补足，保证累计折旧恰好落到（原值 - 残值）
      var lastMonth = (monthsPosted + 1 >= totalMonths);
      var amt = lastMonth ? Math.max(0, (num(fa.original) - num(fa.salvage)) - num(fa.accumDepr)) : md;
      return amt > 0 ? amt : 0;
    },
    assetDeprDue: function (fa, month) {
      if (fa && fa.deprMonth === month) return 0;              // 幂等保护（本月已计提，防重复入账）
      return this._assetDeprRaw(fa, month);
    },
    /* 某期间是否已存在折旧凭证 —— 「计提折旧」的防重复入账守卫。
     * 识别口径（两条都刻意不依赖凭证 kind：外部导入的凭证没有 kind）：
     *   期间内存在一张凭证，其中有【贷方】分录落在「累计折旧科目」上。
     *   累计折旧科目的识别取三种并集，任一命中即可（科目码体系随账套/准则而变，只靠码相等太脆）：
     *     ① 系统角色科目（subjectRole('ACC_DEPR')）
     *     ② 各卡片自定义的累计折旧科目（fa.accDeprAcct）
     *     ③ 分录名称含「累计折旧」，或科目码以①/②为前缀（末级子目）
     * 命中返回凭证字号（如 '记-53'），未命中返回 ''。
     * 【为什么只判贷方、不再判对方费用科目】曾按「贷 累计折旧 + 借 折旧费用科目」双条件判定，
     * 结果实测漏判：导入账套的折旧费用科目是 5401006，与角色科目「管理费用」对不上，
     * 导致守卫形同虚设。而「贷 累计折旧」本身已足够精确 —— 清理凭证是【借】累计折旧（方向相反），
     * 天然不会命中。宁可偶发误拦（用户可手工入账），也不能漏拦导致重复计提。
     * 【为什么必须挡】迁移账套的折旧凭证本来就在账里 —— 实测绅蓝之星 2024-09~2026-08
     * 每月一张「借 折旧费用 / 贷 1602 累计折旧」，再计提一次 = 同一笔折旧入账两次，
     * 1602 累计折旧翻倍、账实不符。 */
    /* 「哪张凭证算折旧凭证」的判据（单点）：返回 { codes, test(entry) }。
     * 2026-11-03 抽出：计提守卫（deprVoucherIn）与业务凭证禁删（_assetVoucherGuard）
     * 都要用同一套判据，各写一份迟早分叉（同类教训见 _voucherRefs 注释）。 */
    _accDeprMatcher: function () {
      var depCodes = {};
      var roleSubject = this.subjectRole('ACC_DEPR');
      if (roleSubject && roleSubject.code) depCodes[String(roleSubject.code)] = 1;
      (this.state.fixedAssets || []).forEach(function (fa) {
        if (fa.accDeprAcct) depCodes[String(fa.accDeprAcct)] = 1;
      });
      var keys = Object.keys(depCodes);
      return {
        codes: depCodes,
        test: function (e) {
          if (!e || num(e.cr) <= 0) return false;
          var c = String(e.code);
          if (depCodes[c]) return true;
          if (String(e.name || '').indexOf('累计折旧') >= 0) return true;
          for (var i = 0; i < keys.length; i++) {
            if (keys[i] && c.indexOf(keys[i]) === 0) return true;
          }
          return false;
        }
      };
    },
    // 该凭证是否为折旧凭证（分录含「贷方累计折旧」）
    _hasAccDeprCredit: function (v) {
      var m = this._accDeprMatcher();
      return ((v && v.entries) || []).some(m.test);
    },
    /* 自建结账模板是否为「计提折旧模板」（2026-12-22）：非系统模板、含贷方累计折旧科目分行。
     * 【为什么要判】折旧必须由系统按卡片计算（S.depreciateMonth）：卡片锚点 / 累计折旧 / 稳固的
     * 防重复守卫 / 报告口径都以它为中心。财务自建一个「借 费用 贷 累计折旧」的固定金额模板
     * （实测绅蓝之星 custom_1797297049434）会造成：卡片锚点脱节、凭证不挂卡片、金额不随卡片变、
     * 借方科目逐月漂移（5401006 / 5602007 / 5602）、与系统守卫互相拦截。
     * 生成凭证时（Settle.js genVoucherFromTpl）与保存模板时均据此阻止并提示删除。
     * 判据与 _accDeprMatcher 同源（角色科目 / 卡片累计折旧科目 / 名称含「累计折旧」/ 科目码前缀），
     * 但按「贷方方向」判断：模板行 dc:'C' 时 cr 可能为 0（如零金额模板），不能只看 num(cr)>0。 */
    _isAccDeprTplRow: function (row) {
      if (!row) return false;
      var dc = String(row.dc || '').toUpperCase();
      var isCredit = dc === 'C' || (num(row.cr) > 0 && num(row.dr) <= 0);
      if (!isCredit) return false;
      var code = String(row.code || '').trim().split(/\s+/)[0];
      if (!code) return false;
      var m = this._accDeprMatcher();
      if (m.codes[code]) return true;
      var keys = Object.keys(m.codes);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i] && code.indexOf(keys[i]) === 0) return true;
      }
      var s = this.subject(code);
      if (s && String(s.name || '').indexOf('累计折旧') >= 0) return true;
      if (String(row.name || '').indexOf('累计折旧') >= 0) return true;
      return false;
    },
    isDeprVoucherTemplate: function (t) {
      if (!t || !t.id || t.id === 'dep') return false;
      var rows = t.template || [];
      if (!rows.length) return false;
      var self = this;
      return rows.some(function (r) { return self._isAccDeprTplRow(r); });
    },
    // 某期间已存在的折旧凭证（凭证对象）；计提守卫与「重新计提」共用同一取数口径
    _deprVoucherOf: function (month) {
      var m = this._accDeprMatcher();
      var hit = null;
      (this.state.vouchers || []).forEach(function (v) {
        if (hit) return;
        // 必须排除软删凭证：与 periodVouchers 等所有「活动凭证」入口同口径。
        // 否则用户删掉本期折旧凭证想重做时，守卫仍报「已存在折旧凭证（记-xx）」，
        // 导致永远无法重新计提 —— 删除即死结。回收站里的凭证不算账上凭证。
        if (v.deleted === 'y') return;
        if (String(v.date || '').slice(0, 7) !== month) return;
        if ((v.entries || []).some(m.test)) hit = v;
      });
      return hit;
    },
    deprVoucherIn: function (month) {
      var row = this._deprVoucherOf(month);
      return row ? (row.word || '记') + '-' + (row.no != null ? row.no : '') : '';
    },
    /* ---------- 卡片折旧锚点（2026-11-03） ----------
     * 卡片的累计折旧存的是**锚点值**：accumDeprBegin（锚点月末余额）+ 锚点之后逐月累加。
     * 锚点 = fa.deprMonth（被本系统计提过）或 acqDate + periodUsed（从未被本系统计提过）。
     * 报表侧 _accumDeprAt 完全按这个口径滚算，所以锚点一旦与账本错位，报表就跟着错。 */
    _faAnchorMonth: function (fa) {
      if (!fa) return '';
      if (fa.deprMonth) return String(fa.deprMonth);
      var acq = String(fa.acqDate || '').slice(0, 7);
      return acq ? addMonths(acq, num(fa.periodUsed || 0)) : '';
    },
    // 账上最后一期「贷累计折旧」有效凭证的期间（'' = 一期都没有）
    _lastDeprVoucherMonth: function () {
      var m = this._accDeprMatcher();
      var last = '';
      (this.state.vouchers || []).forEach(function (v) {
        if (v.deleted === 'y') return;
        if (!(v.entries || []).some(m.test)) return;
        var ym = String(v.date || '').slice(0, 7);
        if (ym > last) last = ym;
      });
      return last;
    },
    /* 计提前的「锚点对齐」预览（只读，不写任何数据）。
     * 【为什么需要】卡片累计折旧是锚点值。若账本里已有更晚期间的折旧凭证（补提 / 导入 /
     * 模板生成），而卡片锚点仍停在更早的月份，一旦计提写入 deprMonth，锚点就跳到计提月 ——
     * 中间那些月份既不在 accumDepr 里，也不会再被 _accumDeprAt 外推，报表凭空少一块，
     * 而且**回溯历史期间也跟着少同样的数**（两个口径同时被污染，不是显示问题）。
     * 实测绅蓝之星：计提 2026-10 后 1602 与报表差 46,824.71
     * （18 张卡 2026-08/09 两期 28,031.46 + 0019 补提 24 期 18,041.52 + 当期 751.73）。
     * 【对齐口径】把 anchor→last 之间的 md 折算金额并入 accumDeprBegin、periodUsed 同步推进，
     * 并把锚点钉在 last。不新增/不修改任何凭证 —— 那些期间的凭证本来就在账上。
     * 【幂等】对齐后 anchor === last，再调返回 need:false。 */
    depreciationAlignPreview: function (month) {
      var last = this._lastDeprVoucherMonth();
      var empty = { need: false, last: last, cards: [], total: 0, periods: 0 };
      // 只在「计提月晚于账上最后一期」时对齐：重提历史期间时锚点应保持原位
      if (!last || String(month || '') <= last) return empty;
      var self = this;
      var cards = [], total = 0, periods = 0;
      (this.state.fixedAssets || []).forEach(function (fa) {
        if (fa.status === '清理' || fa.cleanPeriod) return;   // 已处置的卡不再计提
        var md = num(self.assetMonthlyDepr(fa));
        var anchor = self._faAnchorMonth(fa);
        if (!anchor || md <= 0) return;
        var n = monthsBetween(anchor, last);
        if (n <= 0) return;
        var amt = Math.round(md * n);
        if (amt <= 0) return;
        cards.push({ id: fa.id, code: fa.code, name: fa.name, periods: n, amt: amt, from: anchor, to: last });
        total += amt;
        periods += n;
      });
      return { need: cards.length > 0, last: last, cards: cards, total: total, periods: periods };
    },
    /* 计提顺序守卫（2026-12-21）：必须按月顺序计提，不能跳月，也不能回头补提/重提早于最新一期的期间。
     *
     * 【为什么必须拦在 store 层】实测两个会静默改坏账面的场景：
     *   ① 跳月：跳过 2026-12 直接提 2027-01 —— 2026-12 无凭证、也没入卡片锚点区间，该期折旧
     *      永久少提（结账检查只是 warn「本期有 N 项资产待计提折旧」，不硬拦）；
     *      实测绅蓝之星仅记 1 期（periodUsed 27→28、锚点 2026-11→2027-01），整月 14,767.46 丢失。
     *   ② 回头重提旧月：先提 2026-12 再重提 2026-11 —— 作废 11 月凭证会从卡片扣掉 11 月金额并回退
     *      锚点，但 12 月凭证仍在账上，重提又把锚点写成 2026-11，导致 2026-12 报表卡片累计虚增
     *      14,767.45、下一期校准无法通过（不可校准：差 14767.45 元）。系统只允许重提最新一期。
     * 【判定口径（与实际计提共用 assetDeprRaw 单点）】
     *   A 账上已有折旧凭证（last）：
     *     · month < last → 禁止（code:'past'）；
     *     · month > last+1 → 逐月检查中间月是否有存续卡应提（_assetDeprRaw > 0），有则禁止（code:'skip'）；
     *       中间月确实无卡应提（期间无资产/全提满）时不误拦；
     *     · 其余放行（含重提最新一期 last）。
     *   B 账上还没有折旧凭证：
     *     · 最早应提月 = 各存续卡「锚点 + 1」与账套启用月中的最早者（且该月确有应提额）；
     *       若 month 晚于最早应提月 → 禁止（code:'skip'）；等于/早于则放行（无卡可提交原逻辑提示）。
     * 【只读】不改任何数据；Asset.js（点击前与期间提示）与 depreciateMonth（硬闸门）共用本实现。 */
    depreciationOrderGuard: function (month) {
      month = String(month || '');
      if (!/^\d{4}-\d{2}$/.test(month)) return { ok: true, last: '' };
      var self = this;
      var live = (this.state.fixedAssets || []).filter(function (fa) {
        return fa.status !== '清理' && !fa.cleanPeriod;
      });
      var last = this._lastDeprVoucherMonth();
      if (last) {
        if (month < last) {
          return {
            ok: false, code: 'past', last: last, month: month,
            msg: '不能回头重提/补提 ' + month + ' 折旧：账上折旧凭证已记到 ' + last
              + '，卡片基准已推进到后续期间；直接重提会让卡片锚点退回旧月份、导致后续报表与总账不平。'
              + '系统只允许重提最新一期（' + last + '）。'
          };
        }
        if (month > addMonths(last, 1)) {
          var miss = [];
          var cur = addMonths(last, 1);
          while (cur < month) {
            if (live.some(function (fa) { return num(self._assetDeprRaw(fa, cur)) > 0; })) miss.push(cur);
            cur = addMonths(cur, 1);
          }
          if (miss.length) {
            var mlist = miss.length > 1
              ? (miss[0] + '～' + miss[miss.length - 1] + '，共 ' + miss.length + ' 期')
              : miss[0];
            var closedHint = this.isPeriodClosed(miss[0]) ? '（' + miss[0] + ' 已结账，请先反结账）' : '';
            return {
              ok: false, code: 'skip', last: last, month: month, missing: miss,
              msg: '折旧须按月顺序计提、不能跳月：' + last + ' 之后还有未计提月份 ' + mlist + '。'
                + '请先计提 ' + miss[0] + closedHint + '，再计提 ' + month + '。'
            };
          }
        }
        return { ok: true, last: last };
      }
      var sm = (this.state.company && this.state.company.startMonth) || '';
      var earliest = '';
      live.forEach(function (fa) {
        var anchor = self._faAnchorMonth(fa);
        if (!anchor) return;
        var cand = addMonths(anchor, 1);
        if (sm && cand < sm) cand = sm;
        if (num(self._assetDeprRaw(fa, cand)) <= 0) return;
        if (!earliest || cand < earliest) earliest = cand;
      });
      if (earliest && month > earliest) {
        var miss2 = [];
        var c2 = earliest;
        while (c2 < month) {
          if (live.some(function (fa) { return num(self._assetDeprRaw(fa, c2)) > 0; })) miss2.push(c2);
          c2 = addMonths(c2, 1);
        }
        var mlist2 = miss2.length > 1
          ? (miss2[0] + '～' + miss2[miss2.length - 1] + '，共 ' + miss2.length + ' 期')
          : earliest;
        var closedHint2 = this.isPeriodClosed(earliest) ? '（' + earliest + ' 已结账，请先反结账）' : '';
        return {
          ok: false, code: 'skip', last: '', month: month, missing: miss2,
          msg: '折旧须按月顺序计提、不能跳月：最早应从 ' + earliest + ' 开始计提（' + mlist2
            + '），不能直接计提 ' + month + '。请先计提 ' + earliest + closedHint2 + '。'
        };
      }
      return { ok: true, last: '' };
    },
    /* 重新计提某月折旧前：若该月折旧凭证的实提额快照包含「当前已清理」的卡片，禁止重提。
     * 【为什么】清理凭证按卡片 accumDepr（含该月折旧）转出。重提会把该月从该卡回滚掉、
     *   新凭证也不再包含它，而清理凭证金额不变 → 总账 1602 比存活卡片少整月折旧
     *   （实测绅蓝 0004 洗衣机烘干机：2026-11 清理后重提 11 月，1602 与卡片差 328.09 元）。
     * 判定与 depreciateMonth 的作废回滚同源：有 deprLines 用快照，老凭证先由 _deprLinesFromVoucher 反推。
     * @returns null | { code:'cleanConflict', msg } */
    _deprRedoCleanBlock: function (v, month) {
      if (!v) return null;
      var lines = (v.deprLines && v.deprLines.length) ? v.deprLines : this._deprLinesFromVoucher(v);
      if (!lines || !lines.length) return null;
      var ids = {};
      lines.forEach(function (l) { if (l && l.id != null) ids[l.id] = 1; });
      var hit = (this.state.fixedAssets || []).filter(function (fa) {
        return ids[fa.id] && (fa.status === '清理' || fa.cleanPeriod);
      });
      if (!hit.length) return null;
      var names = hit.slice(0, 3).map(function (fa) {
        return (fa.code ? fa.code + ' ' : '') + (fa.name || '');
      }).join('、');
      return {
        code: 'cleanConflict',
        msg: '不能重新计提 ' + (month || voucherMonth(v)) + ' 折旧：本月折旧凭证包含已清理资产「' + names
          + (hit.length > 3 ? ' 等 ' + hit.length + ' 张' : '')
          + '」的本月折旧；其清理凭证已按含本月折旧的累计转出，重提会剔除该资产本月折旧，'
          + '导致清理凭证与折旧凭证、总账「累计折旧」不平。请先在该卡片执行「取消清理」后再重提，或改在其他期间操作。'
      };
    },
    /* 重新计提某月折旧前的只读预览（2026-12-21）
     * 【为什么需要】depreciateMonth 遇到「本期已有折旧凭证」时，会先 removeVoucher 作废旧凭证并
     *   回滚卡片，然后才计算 depreciationAlignPreview。若此时再弹「折旧基准对齐」Confirmation，
     *   用户点取消只能阻止后续计提，无法撤销已经发生的作废/回滚 —— 页面却提示「未对齐，也未计提」。
     *   实测绅蓝之星 2026-11：19 张卡 / 80 期 / 61,592.17 元，取消后旧凭证已删、卡片已回滚。
     * 【本方法做什么】在不写任何 state 的前提下，模拟「作废本期凭证 + 回滚卡片」后的账上最后一期
     *   与卡片锚点，给出与 depreciateMonth 完全同一口径的对齐预览和校准结果。UI 在作废前一次性
     *   确认；取消则零副作用，确认后才以 opts.align:true 调用 depreciateMonth 一次走完。
     * 【只读】不改卡片、不删凭证、不写日志；generalLedger 取数沿用现有缓存，不污染账套数据。 */
    depreciationRedoAlignPreview: function (month) {
      var ord = this.depreciationOrderGuard(month);
      if (ord && ord.ok === false) {
        return { need: false, last: ord.last || '', cards: [], total: 0, periods: 0, calibration: null, blocked: true, code: ord.code, msg: ord.msg };
      }
      var dupV = this._deprVoucherOf(month);
      var m = this._accDeprMatcher();
      var last = '';
      (this.state.vouchers || []).forEach(function (v) {
        if (v.deleted === 'y' || (dupV && v.id === dupV.id)) return;
        if (!(v.entries || []).some(m.test)) return;
        var ym = String(v.date || '').slice(0, 7);
        if (ym > last) last = ym;
      });
      var empty = { need: false, last: last, cards: [], total: 0, periods: 0, calibration: null, blocked: false };
      if (!dupV) return empty;
      var dupRef = this._assetRefOf(dupV);
      var isOwnDepr = (dupV.kind === this.VOUCHER_KINDS.DEPR) || !!dupRef;
      if (!isOwnDepr) {
        empty.blocked = true;
        empty.msg = '该月已存在折旧凭证（' + (dupV.word || '记') + '-' + (dupV.no != null ? dupV.no : '')
          + '），且不是本系统生成的，不能在这里重新计提。';
        return empty;
      }
      var cleanBlock = this._deprRedoCleanBlock(dupV, month);
      if (cleanBlock) {
        empty.blocked = true;
        empty.code = cleanBlock.code;
        empty.msg = cleanBlock.msg;
        return empty;
      }
      var self = this;
      var vno = (dupV.word || '') + '-' + (dupV.no != null ? dupV.no : '');
      // 回滚口径与 _revertAssetDepr / _revertAssetDeprByLines 严格一致：优先用快照，
      // 老凭证先尝试从分录反推，推不出来才退回「记-N 字号 + 现场月折旧」旧逻辑。
      var byId = {};
      var lines = (dupV.deprLines && dupV.deprLines.length) ? dupV.deprLines : this._deprLinesFromVoucher(dupV);
      if (lines && lines.length) {
        lines.forEach(function (l) {
          if (l && l.id != null) byId[l.id] = { amt: round2(num(l.amt)), anchorBefore: l.anchorBefore };
        });
      } else {
        var depSubj = this.subjectRole('ACC_DEPR');
        var depCode = depSubj ? String(depSubj.code) : '';
        var vchTotal = 0;
        (dupV.entries || []).forEach(function (e) {
          if (num(e.cr) > 0 && depCode && String(e.code) === depCode) vchTotal += num(e.cr);
        });
        var picked = [];
        (this.state.fixedAssets || []).forEach(function (fa) {
          if (!fa.deprVoucher || fa.deprVoucher !== vno) return;
          var amt = round2(self.assetMonthlyDepr(fa));
          if (amt > 0) picked.push({ id: fa.id, amt: amt });
        });
        if (picked.length && vchTotal > 0) {
          var sum = round2(picked.reduce(function (s, l) { return s + num(l.amt); }, 0));
          if (sum !== vchTotal) {
            var tail = picked[picked.length - 1];
            tail.amt = Math.max(0, round2(num(tail.amt) + (vchTotal - sum)));
          }
        }
        picked.forEach(function (l) { byId[l.id] = { amt: round2(num(l.amt)), anchorBefore: '' }; });
      }
      var projected = {};
      (this.state.fixedAssets || []).forEach(function (fa) {
        var c = byId[fa.id];
        if (!c || !(num(c.amt) > 0)) return;
        var pf = Object.assign({}, fa);
        pf.accumDepr = Math.max(0, round2(num(fa.accumDepr) - num(c.amt)));
        pf.accumDeprBegin = pf.accumDepr;
        pf.periodUsed = Math.max(0, num(fa.periodUsed || 0) - 1);
        pf.yearDepr = Math.max(0, round2(num(fa.yearDepr || 0) - num(c.amt)));
        pf.netValueEnd = Math.max(0, round2(num(fa.original) - num(pf.accumDepr) - num(fa.impairment)));
        pf.netValueBegin = pf.netValueEnd;
        if (month && fa.deprMonth && String(fa.deprMonth) === String(month)) {
          if (c.anchorBefore) pf.deprMonth = String(c.anchorBefore);
          else if (fa.acqDate) delete pf.deprMonth;
          else pf.deprMonth = prevMonth(month);
        }
        projected[fa.id] = pf;
      });
      var live = (this.state.fixedAssets || []).filter(function (fa) {
        return fa.status !== '清理' && !fa.cleanPeriod;
      });
      var cards = [], total = 0, periods = 0;
      if (last) {
        live.forEach(function (fa) {
          var pf = projected[fa.id] || fa;
          var anchor = self._faAnchorMonth(pf);
          if (!anchor) return;
          var n = monthsBetween(anchor, last);
          if (n <= 0) return;
          var md = num(self.assetMonthlyDepr(pf));
          if (md <= 0) return;
          var amt = Math.round(md * n);
          if (amt <= 0) return;
          cards.push({ id: fa.id, code: fa.code, name: fa.name, periods: n, amt: amt, from: anchor, to: last });
          total += amt;
          periods += n;
        });
      }
      var byCard = {};
      cards.forEach(function (c) { byCard[c.id] = c; });
      var cardSum = 0, over = [];
      live.forEach(function (fa) {
        var pf = projected[fa.id] || fa;
        var c = byCard[fa.id];
        var acc = num(pf.accumDeprBegin) + (c ? num(c.amt) : 0);
        if (c && num(c.amt)) {
          var cap = Math.max(0, num(fa.original) - num(fa.salvage));
          if (cap > 0 && acc > cap) over.push({ code: fa.code, name: fa.name, acc: acc, cap: cap, by: acc - cap });
        }
        cardSum += acc;
      });
      var role = this.subjectRole('ACC_DEPR');
      var code = String((role && role.code) || '1602');
      var row = (last && this.generalLedger(last) || []).filter(function (x) { return String(x.code) === code; })[0];
      var ledger = row ? num(row.endCr) - num(row.endDr) : null;
      var diff = ledger == null ? null : cardSum - ledger;
      var tol = Math.max(100, live.length * 100);
      var ok = !over.length && diff != null && Math.abs(diff) <= tol;
      var msg = !cards.length ? '本期重新计提后无需对齐'
        : over.length ? '有卡片会超提，需先核对卡片参数'
        : diff == null ? '总账缺少累计折旧科目，无法对账'
        : ok ? '可对齐：差额 ' + (diff / 10000).toFixed(2) + ' 元在容差内'
        : '不可对齐：卡片与总账差 ' + (diff / 10000).toFixed(2) + ' 元，超容差 ' + (tol / 10000).toFixed(2);
      return {
        need: cards.length > 0, last: last, cards: cards, total: total, periods: periods, blocked: false,
        calibration: {
          ok: ok, need: cards.length > 0, last: last, cards: cards, total: total, periods: periods,
          cardSum: cardSum, ledger: ledger, diff: diff, tolerance: tol, over: over, msg: msg
        }
      };
    },
    /* 执行对齐（仅由 depreciateMonth 在调用方确认后调用）；返回实际并入基线的金额。
     *
     * 【2026-11-04】补齐台账三件套：netValueBegin / netValueEnd / yearDepr 必须随锚点一起走。
     * 原先只改 accumDepr(Begin) / periodUsed / deprMonth，于是：
     *   ① 本月提满、不再计提的卡 netValue 停在旧值 —— 实测 60,000 提满后净值仍显示 2,000；
     *      净值回写只发生在「本月有实提额」的分支里，这类卡恰好落在分支外。
     *   ② 「本年已折旧」只累加本期 —— 实测 1,000，而本年内实际已并入 9 期（应 10,000）。
     * 两者都不进总账（报表年份折旧用 _accumDeprAt 滚算），但卡片表单与 Excel 导出直接读
     * 这两个字段，长期偏低会让台账与辅助账外表对不上。 */
    _applyDeprAlign: function (preview, month) {
      if (!preview || !preview.need) return 0;
      var year = String(month || preview.last || '').slice(0, 4);
      var byId = {};
      (preview.cards || []).forEach(function (c) { byId[c.id] = c; });
      var applied = 0;
      (this.state.fixedAssets || []).forEach(function (fa) {
        var c = byId[fa.id];
        if (!c) return;
        fa.accumDeprBegin = num(fa.accumDeprBegin) + c.amt;
        fa.accumDepr = fa.accumDeprBegin;
        fa.periodUsed = num(fa.periodUsed || 0) + c.periods;
        // 锚点显式钉到 last：即使某卡的 acqDate+periodUsed 与最后一次计提月有偏差也不会错位
        fa.deprMonth = preview.last;
        // 净值跟随锚点（锚点月末口径，与计提回写段同一恒等式）
        fa.netValueBegin = Math.max(0, num(fa.original) - num(fa.accumDeprBegin) - num(fa.impairment));
        fa.netValueEnd = fa.netValueBegin;
        /* 本年已折旧只并入落在「计提月所在年度」的期数：对齐区间可能跨年
         * （如 anchor 2025-03 → last 2026-09），往年那部分不属于本年。
         * 金额按时段的期数比例折算后取整 —— c.amt 本身是 md×n 取整，
         * 折算误差不超过 1 个定点单位（0.0001 元），不影响任何报表口径。 */
        if (year && c.periods > 0) {
          var nYear = 0;
          for (var i = 1; i <= c.periods; i++) {
            if (addMonths(c.from, i).slice(0, 4) === year) nYear++;
          }
          if (nYear > 0) {
            fa.yearDepr = num(fa.yearDepr || 0) + Math.round(num(c.amt) * nYear / c.periods);
          }
        }
        applied += c.amt;
      });
      return applied;
    },
    /* 卡片折旧基准校准（只读，2026-11-04）
     *
     * 【为什么单独做一个函数】对齐本身是一件「一次性」的事 —— 导入时卡片快照的时点比账上
     *   凭证早（实测绅蓝之星：xlsx 卡片到 2026-07、账上凭证到 2026-09，差 2 期 28,031.46），
     *   却被挂在每次计提上：每次点计提都要重算一遍、几个月不计提就一直不同步、算错了也没人
     *   核对。要把闸门从计提挪到「导入完成后一次」，先得有这个只读入口：
     *     ① 导入完成后调用一次 —— 把卡片从 anchor 推进到账上最后一期；
     *     ② 现存账套一次性迁移 —— 用同一函数先验证「推进后能否与 1602 对上」。
     * 【与 depreciationAlignPreview 的区别】后者只算「要补多少」，不判断补完是否与账面相符；
     *   本函数把「校准后的卡片合计」与「1602 在该期期末」并列，差额超容差即 ok:false。
     * 【只读】不写任何字段；调用方确认后才走 _applyDeprAlign + persist。 */
    assetDeprCalibration: function () {
      var self = this;
      var last = this._lastDeprVoucherMonth();
      if (!last) return { ok: true, need: false, last: '', cards: [], msg: '账上还没有折旧凭证，无需校准' };
      var live = (this.state.fixedAssets || []).filter(function (fa) {
        return fa.status !== '清理' && !fa.cleanPeriod;
      });
      var cards = [], total = 0, periods = 0;
      live.forEach(function (fa) {
        var anchor = self._faAnchorMonth(fa);
        if (!anchor) return;
        var n = monthsBetween(anchor, last);
        if (n <= 0) return;                        // 锚点已跟上账上最后一期
        var md = num(self.assetMonthlyDepr(fa));
        /* md = 0（已提满）时只推进锚点与期数、不加金额 —— 提满后账上不再计提，
         * 再按 md×n 加钱就是凭空造数。 */
        var amt = md > 0 ? Math.round(md * n) : 0;
        if (md > 0) { total += amt; periods += n; }
        cards.push({ id: fa.id, code: fa.code, name: fa.name, periods: n, amt: amt, from: anchor, md: md });
      });
      /* 校准后每卡累计 = accumDeprBegin + 本次补提（计提时两者同步，见 depreciateMonth 回写段），
       * 同时检查是否会超「原值−残值」——超了说明卡片参数与账不符，必须人工确认，不能静默推进。 */
      var cardSum = 0, over = [];
      live.forEach(function (fa) {
        var c = cards.filter(function (x) { return x.id === fa.id; })[0];
        var acc = num(fa.accumDeprBegin) + (c ? c.amt : 0);
        if (c && c.amt) {
          var cap = Math.max(0, num(fa.original) - num(fa.salvage));
          if (cap > 0 && acc > cap) {
            over.push({ code: fa.code, name: fa.name, acc: acc, cap: cap, by: acc - cap });
          }
        }
        cardSum += acc;
      });
      var role = this.subjectRole('ACC_DEPR');
      var code = String((role && role.code) || '1602');
      var row = (this.generalLedger(last) || []).filter(function (x) { return String(x.code) === code; })[0];
      var ledger = row ? num(row.endCr) - num(row.endDr) : null;
      var diff = ledger == null ? null : cardSum - ledger;
      /* 容差：每张卡 0.01 元（定点 100），与 verify_asset_cross_report 的逐卡舍入口径一致 */
      var tol = Math.max(100, live.length * 100);
      var ok = !over.length && diff != null && Math.abs(diff) <= tol;
      return {
        ok: ok, need: cards.length > 0, last: last, cards: cards,
        total: total, periods: periods, cardSum: cardSum, ledger: ledger,
        diff: diff, tolerance: tol, over: over,
        msg: !cards.length ? '卡片基准已与账上最后一期（' + last + '）一致，无需校准'
          : over.length ? '有卡片会超提（见 over），需先修卡片参数'
          : diff == null ? '总账缺少累计折旧科目，无法对账'
          : ok ? '可校准：差额 ' + (diff / 10000).toFixed(2) + ' 元在容差内'
          : '不可校准：卡片与总账差 ' + (diff / 10000).toFixed(2) + ' 元，超容差 ' + (tol / 10000).toFixed(2)
      };
    },
    // 【冻结】计提折旧：幂等（重复计提不产生额外凭证）由 tools/verify_e2e_snapshot.js ② 守护，
    // 凭证借贷平衡由不变量 I1 兜底。纯可读性改动不改业务口径，风险 > 收益，默认不动；
    // 确需重构时：单独开一轮，改完立即跑 verify_e2e_snapshot.js 与 verify_invariants.js，全绿才算完成。
    // 计提某月折旧 -> 生成凭证（借 5602 管理费用-折旧费 / 贷 1602 累计折旧）
    depreciateMonth: function (month, opts) {
      opts = opts || {};
      if (this.isPeriodClosed(month)) return { ok: false, msg: '该月已结账，请先反结账' };
      /* 【2026-12-21】计提顺序硬闸门：跳月 / 回头重提旧月都会静默改坏卡片锚点与账面（见
       * depreciationOrderGuard 注释）。必须放在作废旧凭证（removeVoucher）之前，确保被拒时零副作用。 */
      var orderBlock = this.depreciationOrderGuard(month);
      if (orderBlock && orderBlock.ok === false) return orderBlock;
      var self = this;
      // 科目角色解析（单点）：累计折旧 / 折旧费用(管理费用) 随准则取码（5602|6602），卡片可配置覆盖
      var depSubj = this.subjectRole('ACC_DEPR');
      var feeSubj = this.subjectRole('DEPR_FEE');
      if (!depSubj) return { ok: false, msg: '科目表缺少「累计折旧」科目，请先在科目页添加' };
      if (!feeSubj) return { ok: false, msg: '科目表缺少「管理费用」科目，请先在科目页添加' };
      // 【防重复入账】本月若已有折旧凭证（含随账套导入的外部凭证），一律拒绝再计提。
      // 迁移账套的折旧凭证随账套一起进来，重复计提会让累计折旧翻倍；而期末累计折旧
      // 已按账面逐月滚算（见 pages/asset/Asset.js 的 _accumDeprAt），本就不需要补提。
      var dupV = this._deprVoucherOf(month);
      if (dupV) {
        var dupRef = this._assetRefOf(dupV);
        var isOwnDepr = (dupV.kind === this.VOUCHER_KINDS.DEPR) || !!dupRef;
        if (!isOwnDepr) {
          /* 外部账套导入的折旧凭证：没有业务对象可撤销 —— 卡片累计折旧是锚点值，不来自这张凭证，
           * 作废它再重算会凭空少一期总账（或给卡片多记一期），故一律不许在这里重提。 */
          var dupNo = (dupV.word || '记') + '-' + (dupV.no != null ? dupV.no : '');
          return {
            ok: false,
            msg: '该月已存在折旧凭证（' + dupNo + '），且不是本系统生成的，不能在这里重新计提。'
              + '如需更正，请在凭证页对该凭证「红字冲销」，或回到源账套处理后重新导入。'
          };
        }
        /* 【2026-12-21】本月折旧凭证包含已清理资产时禁止重提（否则与清理凭证/1602 不平），
         * 必须在作废凭证之前拦下，保证被拒零副作用。 */
        var cleanBlock = this._deprRedoCleanBlock(dupV, month);
        if (cleanBlock) return { ok: false, code: cleanBlock.code, msg: cleanBlock.msg };
        /* 【2026-11-03】把「重新生成」下沉到本入口（与结转损益同一范式，见 Settle.js:205）。
         * 2026-11-03 起业务凭证禁止手工删除，原先「去凭证页删掉旧凭证再回来点计提」的路已关闭，
         * 必须由这里显式作废：带 system 标记走精确回滚（有 deprLines 用快照，老凭证先由
         * _deprLinesFromVoucher 从分录反推），随后按最新卡片数据重算。 */
        var un = this.removeVoucher(dupV.id, '重新计提' + month + '折旧', { system: 'asset' });
        if (!un || un.ok === false) {
          return { ok: false, msg: '作废原折旧凭证失败：' + ((un && un.msg) || '未知原因') };
        }
      }
      /* 【锚点对齐，2026-11-03】见 depreciationAlignPreview 的说明。
       * 会改卡片基准值（accumDeprBegin / periodUsed / deprMonth），所以分两步：
       *   未传 opts.align → 只返回预览（needAlign:true），由页面弹确认（Asset.js 已接：
       *   「折旧基准对齐」确认框），绝不静默改数据；
       *   传了 opts.align → 执行对齐并继续计提。
       * 放在「重新计提」之后：本期已有凭证时锚点本就该停在账上最后一期，无需对齐。 */
      var alignPrev = this.depreciationAlignPreview(month);
      /* 【2026-11-04】对齐前先对账（assetDeprCalibration）。原闸门只管「要不要对齐」，
       * 不管「对齐得对不对」：md×n 是**推算**，账上断月、各期金额与 md 不符、卡片参数录错，
       * 都会把错数静默写进卡片。这里把「校准后的卡片合计」与 1602 在该期期末并列，
       * 超提或差额超容差一律拒绝 —— 推算错时拒绝执行，而不是事后靠脚本才发现。
       * 两条路径（预览 / 带 opts.align 执行）都过这一关，UI 无法绕过。 */
      var alignCal = null;
      if (alignPrev.need) {
        alignCal = this.assetDeprCalibration();
        if (alignCal && alignCal.ok === false) {
          var overOne = (alignCal.over || [])[0];
          return {
            ok: false, needAlign: true, preview: alignPrev, calibration: alignCal,
            msg: '折旧基准无法自动对齐：' + alignCal.msg
              + (overOne ? '（' + overOne.code + ' ' + overOne.name + ' 会超提 '
                + (overOne.by / 10000).toFixed(2) + ' 元）' : '')
              + '。请先核对卡片参数（原值 / 残值 / 年限 / 期初累计折旧）与总账「累计折旧」科目。'
          };
        }
      }
      if (alignPrev.need && !opts.align) {
        return {
          ok: false, needAlign: true, preview: alignPrev, calibration: alignCal,
          msg: '卡片累计折旧基准停在 ' + alignPrev.cards[0].from + '，而账上折旧凭证已到 ' + alignPrev.last
            + '，中间 ' + alignPrev.periods + ' 期（' + (alignPrev.total / 10000).toFixed(2)
            + ' 元）尚未并入卡片。请确认对齐后再计提'
        };
      }
      var alignedAmt = 0;
      if (alignPrev.need) {
        alignedAmt = this._applyDeprAlign(alignPrev, month);
        this.addLog && this.addLog('折旧基准对齐',
          '卡片基准由 ' + alignPrev.cards[0].from + ' 对齐到 ' + alignPrev.last
          + '（' + alignPrev.cards.length + ' 张卡、' + alignPrev.periods + ' 期、'
          + (alignedAmt / 10000).toFixed(2) + ' 元），随后计提 ' + month + ' 折旧', '折旧');
      }
      var acq0 = month + '-01';
      var entries = [];
      var total = 0;
      var assetLines = [];
      this.state.fixedAssets.forEach(function (fa) {
        // 判断与金额一并交给 assetDeprDue（唯一权威口径，折旧汇总表/明细表共用同一函数）。
        // 原先前述 8 行判断 + 后述 5 行金额都写在这里，而报表侧又各写了一遍、且漏了跳过条件，
        // 造成"报表显示 10,866.63 / 凭证与总账 10,810.42"的口径分叉（实测差 56.21 = 一张
        // 「购置晚于本月」的卡）。含幂等保护：fa.deprMonth === month 时返回 0，不会重复入账。
        var amt = self.assetDeprDue(fa, month);
        if (amt <= 0) return;
        // 取卡片配置科目：先按「科目码真实存在」校验，再退回角色科目，最后用默认。
        // 详见下方调用处的说明（脏科目码会让 subjectRole 静默兜底到无关科目）。
        function pickConfiguredSubject(role, cfgCode, fallback) {
          var code = String(cfgCode == null ? '' : cfgCode).split(',')[0].trim(); // 兼容 "5401006,5401006"
          if (code) {
            var s = self.subject(code);
            if (s) return s;
          }
          return self.subjectRole(role) || fallback;
        }
        // 卡片上配置的科目码可能带脏数据（实测：导入时把同一编码重复拼接成 "5401006,5401006"）。
        // 直接把这种值交给 subjectRole(role, preferred) 是危险的：preferred 解析不到时，
        // 它不会返回 null，而是静默走「关键词兜底」—— 于是折旧费用被记到「管理费用」上，
        // 与其余卡片所在的「折旧」科目分家，费用结构失真，且不报任何错。
        // 故先按科目码真实存在性校验（并兼容逗号重复），确认无效才回退角色/默认科目。
        var fee = pickConfiguredSubject('DEPR_FEE', fa.deprFeeAcct, feeSubj);
        var dep = pickConfiguredSubject('ACC_DEPR', fa.accDeprAcct, depSubj);
        entries.push({ code: fee.code, name: fee.name, summary: '计提折旧-' + fa.name, dr: amt, cr: 0 });
        entries.push({ code: dep.code, name: dep.name, summary: '累计折旧-' + fa.name, dr: 0, cr: amt });
        total += amt;
        /* anchorBefore：本卡【本次计提之前】的锚点月（有对齐时即对齐基准月 last）。
         * 删除本期凭证时按它把锚点退回去 —— 既不能 delete deprMonth 交回推导
         * （acqDate+periodUsed 可能差好几期，实测让报表虚增 1,000），
         * 也不能硬写 prevMonth(month)（外部导入卡本无显式锚点，硬写会与推导打架）。 */
        assetLines.push({ id: fa.id, amt: amt, anchorBefore: fa.deprMonth || self._faAnchorMonth(fa) });
      });
      if (!entries.length) {
        /* 【2026-11-04】对齐已经改了卡片基准，这里必须落库并如实回报。
         * 原写法直接 return「本月无资产需要计提折旧」—— 卡片在内存里被改、却没 persist，
         * 用户看到"失败"以为什么都没发生；下次任何一次 persist 又会把对齐悄悄写盘。
         * 实测触发条件：卡片恰好差几期提满，对齐把它提满 → 本月无卡可提 → 走这个分支。
         * 对齐本身是对既有账面的修正（那些期间的凭证已在账上），所以保留它是对的。 */
        if (alignedAmt > 0) {
          this.persist();
          this.backupNow();
          return {
            ok: false, aligned: alignedAmt, count: 0, total: 0,
            msg: '已将 ' + alignPrev.periods + ' 期折旧（' + (alignedAmt / 10000).toFixed(2)
              + ' 元）并入卡片基准，但本月无资产需要计提折旧'
          };
        }
        return { ok: false, msg: '本月无资产需要计提折旧' };
      }
      var v = {
        word: opts.word || this.state.param.voucherWord || '记', date: (opts && opts.date) || lastDay(month), attach: 0,
        summary: opts.summary || ('计提' + month + '固定资产折旧'),
        kind: this.VOUCHER_KINDS.DEPR, // 期末业务类型标记（结账检查按此识别，不依赖摘要）
        entries: entries
      };
      var saved = this._addVoucher(v);
      if (!saved || saved.ok === false) {
        return { ok: false, msg: (saved && saved.msg) || '生成折旧凭证失败' };
      }
      // 更新卡片已计提月份与累计折旧，并记录折旧凭证号（供删除凭证时引用校验）
      // 月末滚转：accumDeprBegin / netValueBegin ← 上月期末，然后本月折旧累加；netValueEnd / netValueBegin 用恒等式重算
      var dvno = (saved.word || '转') + '-' + (saved.no != null ? saved.no : '');
      /* 【2026-11-02】把「本期各卡实提额」作为快照挂到凭证上（deprLines）。
       * 删除凭证时按 id + 实提额精确回滚，不再用「每月重编的 记-N 字号」匹配卡片、
       * 也不再用 assetMonthlyDepr 现场重算 —— 后者对已提满的卡返回 0，导致末月那期
       * 整张卡漏回滚，差额又被「并入最后一张卡」的逻辑扣到别的卡上（实测把 4,251.11
       * 从电视机挪到客房餐厅用品）。快照是定点整数，与 entries 同域。
       * 【2026-11-04】增加 anchorBefore（计提前的锚点月），供删除时把锚点精确退回；
       * 老凭证没有该字段 → _revertAssetDeprByLines 仍走原逻辑，无需迁移。 */
      saved.deprLines = assetLines.map(function (al) {
        return { id: al.id, amt: al.amt, anchorBefore: al.anchorBefore || '' };
      });
      assetLines.forEach(function (al) {
        self.state.fixedAssets.forEach(function (fa) {
          if (fa.id === al.id) {
            fa.deprMonth = month;
            fa.accumDepr = num(fa.accumDepr) + al.amt;       // 本月折旧累加 → 期末累计
            fa.accumDeprBegin = fa.accumDepr;                // 月末 = 下月初
            fa.periodUsed = num(fa.periodUsed || 0) + 1;
            fa.yearDepr = num(fa.yearDepr || 0) + al.amt;   // 本年已折旧同步累加
            // 净值重算（期末=下月初，此时两者恒等）
            fa.netValueEnd = Math.max(0, num(fa.original) - num(fa.accumDepr) - num(fa.impairment));
            fa.netValueBegin = fa.netValueEnd;
            fa.deprVoucher = dvno;
            // 凭证号按月重编（10 月与 11 月都叫「记-1」），故引用必须再存一份**含月份的凭证 id**，
            // 删除/还原据此判断「卡片当前指向的是不是这张凭证」。deprVoucher 仍留给界面显示。
            fa.deprVoucherId = saved.id;
          }
        });
      });
      this.persist();
      this.backupNow(); // 计提折旧批量写凭证，强制立即备份
      // aligned：本次并入卡片基准的金额（0 = 无需对齐），供页面提示与审计留痕
      return { ok: true, voucher: saved, total: total, count: assetLines.length, aligned: alignedAmt };
    },
    // 折旧汇总表
    // （原始凭证 / 电子档案功能已于 2026-09-21 按用户要求整体移除：
    //   originals、addOriginalFromAttachment、removeOriginal 三个方法与
    //   state.originals 字段一并删除。两个账套实测 originals 均为 0 条，无数据残留。）

    /* ===================== 备份与恢复 ===================== */
    /* 【2026-09-28 委托】本方法原先是一套**独立的恢复实现**，与 restoreBookState 并存且行为有实差
       （见 restoreBookState 的说明）。现收敛为一处：委托 restoreBookState，仅保留原有返回契约
       `{ok, msg}` 供既有调用方使用（如 tools/verify_gl_cache.js 断言 rr.ok）。
       它当初修复过的问题（emptyState 私有函数误写成 this.emptyState()、缺三项 ensure、漏清 _glCache）
       已全部并入 restoreBookState，不会再漏。 */
    restoreFromData: function (data) {
      if (!data || !data.subjects) return { ok: false, msg: '备份文件无效' };
      var ok = this.restoreBookState(data, { logWord: '导入账套', logText: '导入账套（JSON 备份恢复）' });
      return ok ? { ok: true } : { ok: false, msg: '备份文件无效' };
    },

    /* 工资模块已于 2026-10-27 整体下线：addPayroll / updatePayroll / removePayroll / payrollSummary /
     * pickPayrollWord / genPayrollVoucher / revokePayrollVouchers / livePayrollVouchers / hasPayrollVoucher /
     * salaryVchTpls 及其增删改全部移除（连同两张工资凭证的生成能力）。
     * ⚠️ state.payrolls 与 state.salaryVchTpls 两个**字段**保留不读不写：
     *   它们是 schema 白名单（checkBookShape）与 v5→v6 金额迁移（migrateAmountsToV6）的一部分，
     *   删字段会让老账套体检与迁移保真审计失效。工资业务此后一律走普通凭证录入。 */

    /* ===================== 设置：现金流量初始余额 ===================== */
    // 对照：该页仅录入各现金流量项目「本年累计」(balance) 一列，无期初列（期初现金由现金科目余额体现）。
    // 存储：{ itemId: { ytd:Number } }，itemId 为 cashFlowItems 的 id。
    getCashFlowOpening: function () {
      // 【2026-10-07】不再就地给 state 塞空对象：原写法在「仅读取」时也会把
      //   cashFlowOpening:{} 写盘，使老账套凭空多一个空键，导致迁移保真审计把
      //   「运行期懒初始化副作用」误报为「迁移破坏了结构」。只读返回局部 {} 即可；
      //   setCashFlowOpening 内部自行确保 state 上有该键。
      return this.state.cashFlowOpening || {};
    },
    setCashFlowOpening: function (itemId, ytd) {
      this.state.cashFlowOpening = this.state.cashFlowOpening || {};
      this.state.cashFlowOpening[itemId] = { ytd: amt(ytd) };
      this.persist();
      this.addLog('现金流量初始余额', '调整现金流量项目本年累计');
      return { ok: true };
    },

    /* ===================== 设置：科目现金流量项目 ===================== */
    getSubjectCashFlowMap: function () {
      this.state.subjectCashFlowMap = this.state.subjectCashFlowMap || {};
      return this.state.subjectCashFlowMap;
    },
    setSubjectCashFlow: function (code, credit, debit) {
      this.state.subjectCashFlowMap = this.state.subjectCashFlowMap || {};
      this.state.subjectCashFlowMap[code] = { credit: credit || '', debit: debit || '' };
      this.persist();
      this.addLog('科目现金流量项目', '设置科目 ' + code + ' 的现金流量主表项目映射');
      return { ok: true };
    },
    // 按小企业会计准则科目编码，推导「贷方/借方」分别映射到的现金流量主表项目
    suggestCashFlowMap: function (subjects) {
      var map = {};
      // 现金及现金等价物本身为通道，不映射（含全部下级明细科目，与 cashAccounts/cashFlow 口径一致）
      var CASH = ['1001', '1002', '1012'];
      var isCash = function (c) {
        c = String(c);
        return CASH.some(function (p) { return c === p || c.indexOf(p) === 0; });
      };
      subjects.forEach(function (s) {
        if (isCash(s.code)) return;
        var code = s.code;
        var credit = '', debit = '';
        // 经营-流入
        if (['5001','5051','5111','5301'].indexOf(code) >= 0) { credit = 'cf_sale'; }       // 主营业务收入/其他业务/投资收益(分红外)/其他收益 贷方=销售收现
        else if (['1122','1123','2203','1161'].indexOf(code) >= 0) { credit = 'cf_sale'; debit = 'cf_sale'; } // 应收/预付贷方收回、预收借方转收=销售收现(净额)
        // 经营-流出
        else if (['2202','1401','1402','1403','1404','1405','1406','1408'].indexOf(code) >= 0) { debit = 'cf_buy'; credit = 'cf_buy'; } // 存货/应付 购货付现(净额)
        else if (code === '2211') { debit = 'cf_payemp'; }                                          // 应付职工薪酬借方=付职工
        else if (code === '2221') { debit = 'cf_taxpay'; }                                          // 应交税费借方=交税
        else if (['5601','5602','5603','5604','5401','5402','5403','5601','5711','5601'].indexOf(code) >= 0) { debit = 'cf_opothp'; } // 各项费用借=支付其他经营
        else if (['1601','1602','1604','1605','1701','1702','1801'].indexOf(code) >= 0) { debit = 'cf_invpay'; credit = 'cf_fixgain'; } // 长期资产购建/处置
        else if (['2001','2501','2502','2701','2711'].indexOf(code) >= 0) { credit = 'cf_finloan'; debit = 'cf_finrepay'; } // 借款借入/偿还
        else { credit = 'cf_opother'; debit = 'cf_opothp'; }                                         // 其余：收=其他经营收，付=其他经营付
        if (credit || debit) map[code] = { credit: credit, debit: debit };
      });
      return map;
    },
    // 账套加载时若未配置映射，自动填充准则默认映射（用户可在设置中调整）
    ensureCashFlowMap: function () {
      this.state.subjectCashFlowMap = this.state.subjectCashFlowMap || {};
      if (!Object.keys(this.state.subjectCashFlowMap).length) {
        this.state.subjectCashFlowMap = this.suggestCashFlowMap(this.state.subjects || []);
        this.persist();
      }
      return this.state.subjectCashFlowMap;
    },

    // 首屏/加载后统一兜底现金流量相关字段，避免 S.state.cashFlowItems / subjectCashFlowMap
    // 为 undefined 导致现金流量初始余额、科目现金流量项目等页面 forEach 崩溃（空白）。
    // 冷启动(init)加载账本后必须调用，不能只靠 switchBook。
    ensureCashFlowFields: function () {
      if (!this.state) return;
      if (!Array.isArray(this.state.cashFlowItems) || !this.state.cashFlowItems.length) {
        this.state.cashFlowItems = CASH_FLOW_ITEMS.map(function (it) { return Object.assign({}, it); });
      }
      this.ensureCashFlowMap();
    },


    /* ===================== 设置：操作日志 =====================
     * 「设置-操作日志」：记录本账套关键操作，便于追溯与审计。
     * 字段：操作时间 / 操作人 / 操作类型 / 操作模块 / 操作详情。
     * 操作日志同步持久化到
     * 账套 json（与凭证同生命周期），刷新/重开不丢失。
     */
    addLog: function (action, detail, module, reason, before, after, meta) {
      this.state.operationLogs = this.state.operationLogs || [];
      // 审计留痕：reason(反结账原因) + before/after(凭证增删改前后值)
      // + meta 结构化字段（target_id/target_name/action_type/result）便于操作日志页过滤与统计
      // 仅在传入时落字段，避免污染普通操作日志条目（老日志条目无这些字段，渲染时容错）
      var entry = {
        time: fmtDateTime(new Date()),
        user: (this.state.company && this.state.company.bookkeeper) || '财务',
        action: action,
        module: module || '设置',
        detail: detail || ''
      };
      if (reason) entry.reason = reason;
      if (before != null) entry.before = before;  // null/undefined 均跳过
      if (after != null) entry.after = after;
      // 结构化元数据：target_id（操作对象 id）/ target_name（对象名）/ action_type（create/update/delete/restore/purge/reopen 等）/ result（success/fail）
      if (meta && typeof meta === 'object') {
        if (meta.target_id != null) entry.target_id = meta.target_id;
        if (meta.target_name) entry.target_name = meta.target_name;
        if (meta.action_type) entry.action_type = meta.action_type;
        if (meta.result) entry.result = meta.result;
      }
      this.state.operationLogs.unshift(entry);
      if (this.state.operationLogs.length > 1000) this.state.operationLogs.length = 1000;
      // 同步落盘指针（与凭证同源，避免刷新即丢）
      this._writeLocalBookSafe();
      // 追加式增量变更日志（data/changelog.json），供 rj-cloud 共享 data/ 目录后直接读取同步
      if (typeof window.Storage !== 'undefined') {
        window.Storage.appendChangeLog({
          bookId: this.bookId,
          action: action,
          module: module || '设置',
          detail: detail || '',
          user: (this.state.company && this.state.company.bookkeeper) || '财务'
        }).catch(function () {});
      }
      if (typeof this.persist === 'function') this.persist();
    },
    getLogs: function () {
      return this.state.operationLogs || [];
    },

    // 通用字段补全：旧数据/磁盘文件缺字段时，按 emptyState() 兜底所有顶层 + param/company 深层字段，
    // 并回填默认币别。init 冷启动与从磁盘加载账本后都必须调用，
    // 否则磁盘缺字段的账本 JSON 覆盖内存后，任意依赖缺字段的页面会渲染崩溃（空白）。
    normalizeState: function () {
      if (!this.state) return;
      var def = emptyState();
      // 准则字段迁移：老账套无 standard/reportRules 时补默认并重灌规则快照。
      // 关键：必须在 def 填充【前】判断账套原本的 standard 是否缺失/无效——因为 def 本身默认 'old'，
      // 若先 for-in 填充再判断，就永远分不清「账套原本没有」与「原本就是 old」。
      // 账套原本缺失/无效时，统一对齐小企业会计准则 2013。
      var hasStd = this.state && global.STANDARDS && global.STANDARDS[this.state.standard];
      if (!hasStd) {
        var autoStd = detectStandardBySubjects(this.state && this.state.subjects);
        this.state.standard = (autoStd && global.STANDARDS[autoStd]) ? autoStd : 'small2013';
      }
      fillBookDefaults(this.state, def);   // 只补 undefined；reportRules 由下方 cloneStandard 深拷
      // 资产类别：编码 → 名称（幂等，完整说明见 migrateAssetCategoryToName）。
      // 必须在 fillBookDefaults 之后：映射要读老账套里保留的 assetCats 档案。
      // 只改内存，随下一次正常写盘落库（与下面的部门回填、backfillIncomeRowIds 同一语义）。
      migrateAssetCategoryToName(this.state);
      // 结账模板：清掉已下线（dep/cost/fx）与纯 {id,enabled} 空壳（幂等，只改内存，见函数说明）。
      // 必须在 fillBookDefaults 之后：那里会把缺失的 settleTemplates 补成 []。
      cleanupSettleTemplates(this.state);
      // 资产「使用部门」回填（老账套迁移，幂等）：同源问题 —— 外部账套导入不带部门档案，
      // 本系统 depts 只有默认种子（前台/客房/餐厅），而卡片里写的是厨房/酒店/酒店洗衣房，
      // 于是资产左树与「按部门筛选」对不上（筛选比的是 d.code，卡片存的是名称）。
      // 归一为**名称**并把档案里缺的部门补进去（值本身不变，只是让档案认得它）。
      (function (self) {
        (self.state.fixedAssets || []).forEach(function (fa) {
          var before = String(fa.dept == null ? '' : fa.dept);
          var after = self.normalizeDept(before);
          if (before !== after) fa.dept = after;
        });
      })(this);
      // reportRules 必须是独立深拷贝（cloneStandard 已深拷），不可与模板/他账套共享引用。
      if (!this.state.reportRules || typeof this.state.reportRules !== 'object') {
        this.state.reportRules = (global.cloneStandard ? global.cloneStandard(this.state.standard).reportRules : def.reportRules);
      }
      // 利润表规则行 id 回填（老账套迁移，幂等）：快照不会自动获得模板新增的语义 id，
      // 缺失会让首页「收入/成本/费用/净利润」取不到数。此处只改内存，随下次写盘落库。
      backfillIncomeRowIds(this.state.reportRules);
      // 同步 param.standard 显示名与机器键一致（标签随准则，避免「小企业」标签配旧准则编码的误导）
      if (global.STANDARDS && global.STANDARDS[this.state.standard]) {
        this.state.param.standard = global.STANDARDS[this.state.standard].label;
      }
      if (!this.state.param || typeof this.state.param !== 'object') this.state.param = def.param;
      for (var pk in def.param) {
        if (this.state.param[pk] === undefined) this.state.param[pk] = def.param[pk];
      }
      if (!this.state.param.checkOverrides) this.state.param.checkOverrides = {}; // 结账检查项处置策略（block/warn）
      if (!this.state.voucherWords) this.state.voucherWords = def.voucherWords;
      // 凭证字迁移：老账套 voucherWords 未预置 → 按 param.voucherWord 补一条
      // （保证默认凭证字在列表中存在，否则设置页空表且 fillVoucherWord 硬兜底看不到）
      if (!this.state.voucherWords.length) {
        var defName = (this.state.param && this.state.param.voucherWord) || '记';
        var defTitle = defName + '账凭证';
        this.state.voucherWords = [{ name: defName, title: defTitle, enabled: true }];
      }
      // 扫描所有凭证实际使用过的凭证字 → 全部加入 voucherWords 并启用
      // （外部导入账套可能有收/付/转/记四个字，全部要保留和可见；param.voucherWord 只决定默认值）
      var _usedWords = {};
      (this.state.vouchers || []).forEach(function (v) { if (v.word) _usedWords[v.word] = true; });
      var _vwChanged = false;
      Object.keys(_usedWords).forEach(function (wn) {
        var found = this.state.voucherWords.find(function (w) { return w.name === wn; });
        if (!found) {
          this.state.voucherWords.push({ name: wn, title: wn + '账凭证', enabled: true });
          _vwChanged = true;
        } else if (found.enabled === false) {
          found.enabled = true;
          _vwChanged = true;
        }
      }.bind(this));
      if (_vwChanged) this.persist();
      // param.voucherWord 必须指向列表中存在的条目；否则回退到第一个
      var curVW = this.state.param && this.state.param.voucherWord;
      var vwMatch = this.state.voucherWords.find(function (x) { return x.name === curVW; });
      if (!vwMatch) this.state.param.voucherWord = this.state.voucherWords[0].name;
      // 科目层级统一（存量校正）：父子一律按「表内最长真前缀」实算，level=1 基（一级=1）。
      // 兼容 4+2、7 位、9 位与混长账套——旧式按 (长度-4)/2 推导在 7 位账会偏，此处强制幂等收敛。
      if (Array.isArray(this.state.subjects) && this.state.subjects.length) {
        var subjRaw = this.state.subjects;
        var subjBy = {};
        subjRaw.forEach(function (x) { subjBy[String(x.code)] = 1; });
        var subjRawSort = subjRaw.slice().sort(function (a, b) {
          return (a.code ? String(a.code).length : 0) - (b.code ? String(b.code).length : 0)
            || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
        });
        var subjLv = {};
        subjRawSort.forEach(function (x) {
          var c = String(x.code || ''); if (!c) return;
          var best = '';
          for (var L2 = c.length - 1; L2 > 0; L2--) {
            var pre2 = c.slice(0, L2);
            if (subjBy[pre2]) { best = pre2; break; }
          }
          x.parent = best || '';
          x.level = best ? (subjLv[best] || 1) + 1 : 1;
          subjLv[c] = x.level;
        });
      }
      // 软删除字段迁移：老账套凭证无 deleted 字段，统一补 'n'（活动凭证）。
      // 已 deleted==='y' 的凭证保持原状（回收站可见）。deletedAt/deletedBy 无则不补。
      // 出纳复核状态迁移：reviewed（出纳复核）已随出纳板块整体下线，无任何 UI 可达；
      // 历史该状态归一为 audited（已审核），此后状态机仅 draft ↔ audited。
      if (Array.isArray(this.state.vouchers)) {
        this.state.vouchers.forEach(function (v) {
          if (v.deleted === undefined) v.deleted = 'n';
          if (v.status === 'reviewed') v.status = 'audited';
        });
        // 期末业务凭证类型回填（一次性）：存量/导入凭证按结构识别补 v.kind。
        // 挂在 normalizeState 是因为它是所有账套入口（本地加载 / 服务端加载 / 导入 / 备份恢复）
        // 的公共钩子，在此接入即可一处覆盖全部路径。只改内存，随下一次正常写盘落库，不主动 persist。
        this.ensureVoucherKinds();
      }
      if (!this.state.company || typeof this.state.company !== 'object') this.state.company = def.company;
      for (var ck in def.company) {
        if (this.state.company[ck] === undefined) this.state.company[ck] = def.company[ck];
      }
      // 凭证归期统一走 voucherMonth()（优先 date，缺失时按 period + 启用月反推），
      // 此处在 normalize 阶段不再修改凭证数据，保持账套原始数据不被改动。
      // 注：原「自动补齐出纳账户档案(ensureBankAccounts)」已随出纳板块整体移除，不再生成账户数据。
    }
  };

  /* 【2026-12-21 清理】原「渲染层字段契约」字典 S.__contracts / S.__checkShape 已整体移除：
     其唯一消费者（原专用审计脚本）早已不在仓库，全仓检索零调用；留着只会让维护者误以为
     字段契约还有一处权威定义。渲染层字段的正确性由各页渲染函数与对应 verify 脚本各自守住。 */

  // 暴露（兼容旧全局脚本：app.js 等仍依赖 global.S）
  global.S = S;
  global.ACCOUNT_CLASSES = ACCOUNT_CLASSES;
  global.util = {
    pad2: pad2, fmtDate: fmtDate, monthOf: monthOf, lastDay: lastDay,
    prevMonth: prevMonth, monthsBetween: monthsBetween, monthList: monthList, num: num, money: money,
    totalPages: totalPages, periodText: periodText, isChildCode: isChildCode,
    amt: amt, yuan: yuan, yuanFmt: yuanFmt, AMT_SCALE: AMT_SCALE,
    /* 亚分残差（<1 分）的阈值与 4 位小数格式：页面判断「差额是否值得报警」必须用同一常量，
       各自写 0.005 / 100 / 1e4 正是历史上反复出错的来源（定点域里 0.005 恒小于任何非零整数）。 */
    AMT_CENT: AMT_CENT, yuanSubFmt: yuanSubFmt,
    /* 【2026-09-26 收口】「金额归零到分（含 -0 → 0 归一）」也纳入 util：
       此前 app.js 自带一份 `Math.round(U.num(n)*100)/100` —— **少了 -0 归一**，
       同一口径两份实现（且其中一份漏了那个坑）。现由这里唯一提供，app.js 只做委托。 */
    round2: round2
  };

  // B 方案迁移：新增 ESM 导出（不破坏旧全局）。后续页面模块通过 import 使用。
  const exported = {
    store: S,
    /* 账套 schema 的**单一来源**，供 tools/verify_book_integrity.js 等只读校验脚本 require。
       工具不要再用正则从源码抓键名 —— 缩进/结构一变就静默失效（那是"假绿"）。 */
    bookSchema: {
      version: SCHEMA_VERSION,
      keys: Object.keys(emptyState()),
      arrayKeys: bookShape().arr,
      objectKeys: bookShape().obj
    },
    /* 资产类别迁移（编码 → 名称）：暴露给校验脚本，让测试跑**真实实现**而不是手抄一份逻辑
       （抄本 = 测的不是产品，这类"假绿"本项目已经踩过）。 */
    migrateAssetCategoryToName: migrateAssetCategoryToName,
    /* 结账模板清理（已下线 id + 纯空壳）：暴露给校验脚本，测真实实现而不是手抄一份判定。 */
    cleanupSettleTemplates: cleanupSettleTemplates,
    ACCOUNT_CLASSES: ACCOUNT_CLASSES,
    util: {
      pad2: pad2, fmtDate: fmtDate, monthOf: monthOf, lastDay: lastDay,
      prevMonth: prevMonth, monthsBetween: monthsBetween, monthList: monthList, num: num, money: money,
      totalPages: totalPages, periodText: periodText, isChildCode: isChildCode,
      amt: amt, yuan: yuan, yuanFmt: yuanFmt, AMT_SCALE: AMT_SCALE,
      AMT_CENT: AMT_CENT, yuanSubFmt: yuanSubFmt,   // 与 global.util 同源（亚分残差阈值/显示）
      round2: round2   // 与 global.util 同源（口径单点：金额归零只有这一处实现）
    }
  };
  // 支持 <script type="module"> 的 import；旧 <script src> 走上面的 global。
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  if (typeof globalThis !== 'undefined') globalThis.__TY_EXPORT__ = exported;

})(window);
