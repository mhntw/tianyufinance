// Tools.js —— 基础功能页（账套管理 / 数据恢复 / 导入导出）
// 从 app.js 原块精确搬迁（L1369-1908），逻辑逐字一致，只挪窝不改写。
// 依赖全部从全局桥接对象取；XLSX / TyIo 为 index.html 加载的全局。

// 引导块（H / $ / S / showToast）已收口到 common/helpers.js；refreshAll 是本页专属（仍从桥接取）。
import { H, $, S, showToast } from '../../common/helpers.js?v=dev';
// 自动转义标签模板（js/common/html.js）：本页插值默认转义，属性上下文同样安全。
import { html } from '../../common/html.js?v=dev';
const refreshAll = H.refreshAll;
// 备份列表的分类判据（纯函数；命名规则与 Rust 的 backup_kind_of 同一条，见模块头说明）
import { backupKindOf, backupLabelOf, pickVisibleBackups } from '../../common/backup-classify.js?v=dev';

// 「重命名账套」弹窗目标 id（打开弹窗时暂存，确定后执行）
var pendingRenameId = '';
// 当前月份 'YYYY-MM'（新建账套「启用期间」默认值 = 建账当月）
function curMonthStr() {
  var d = new Date();
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2);
}

// 本地存储引擎封装（替代 serve.py 的 /api/* 备份读写）
// 注意数据契约：Rust 的 list_backups 返回「文件名数组」（如 "default_1724xxx.json"），
// 浏览器兜底返回「{ts,bookId} 对象数组」。这里统一解析为 { ts, file, name, mtime }，
// 供下方 listBackups 渲染与恢复按钮使用。
function storageListBackups(bid) {
  if (typeof window.Storage === 'undefined') return Promise.resolve([]);
  return window.Storage.listBackups(bid).then(function (list) {
    var out = [];
    (list || []).forEach(function (it) {
      var file, ts;
      if (typeof it === 'string') {
        file = it;
        var m = /(\d+)\.json$/.exec(it);
        ts = m ? Number(m[1]) : 0;
        if (!ts) return;
      } else {
        ts = it && it.ts;
        if (!ts) return;
        file = (bid ? bid + '_' : '') + ts + '.json';
      }
      /* 【2026-09-28 分类显示】原先一律写「备份 · 时间」、不区分类型 ——
         而确认框/恢复提示让用户"可恢复『覆盖前存档』"，列表里却认不出是哪条（说了做不到）。
         现按文件名判定类型：自动存档 / 覆盖前存档（规则与 Rust 的 backup_kind_of 同一条）。 */
      var kind = backupKindOf(file);
      out.push({ file: file, ts: ts, kind: kind, label: backupLabelOf(kind, fmtTs(ts)) });
    });
    out.sort(function (a, b) { return b.ts - a.ts; });
    return out;
  }).catch(function () { return []; });
}
// 恢复一律按「完整文件名」取回（自动存档 / 覆盖前存档均适用）
function storageLoadBackup(bid, file) {
  if (typeof window.Storage === 'undefined') return Promise.resolve(null);
  return window.Storage.loadBackup(bid, file)
    .then(function (txt) { try { return txt ? JSON.parse(txt) : null; } catch (e) { return null; } })
    .catch(function () { return null; });
}

// 覆盖当前账本前先留一份「覆盖前存档」，保证误恢复/误导入可一键撤回。
// 返回 true=已留快照，false=留快照失败，null=当前环境不支持（浏览器兜底等，静默跳过不打扰用户）。
function snapshotBeforeRestore() {
  if (typeof window.Storage === 'undefined') return Promise.resolve(null);
  if (typeof window.Storage.saveRestoreSnapshot !== 'function') return Promise.resolve(null);
  var bid = S.currentBookId();
  if (!bid || !S.state) return Promise.resolve(null);
  return Promise.resolve(window.Storage.saveRestoreSnapshot(bid, S.state))
    .then(function (r) { return !!(r && r.ok); })
    .catch(function () { return false; });
}

// 统一守卫：快照失败时让用户知情并二次确认，避免"以为有回滚点结果没有"。
function guardBeforeRestore(tip) {
  return snapshotBeforeRestore().then(function (snap) {
    if (snap === true) return true;                       // 已留快照，放心覆盖
    if (snap === null) return true;                       // 环境不支持，静默放行
    return H.confirmAsync(tip, { title: '未能创建覆盖前存档' });
  });
}

/* ============================================================
 * 基础功能：账套列表（刷新入口：app.js 委托桩 -> globalThis.__renderTools）
 * ============================================================ */
function refreshTools() {
  // 先异步用磁盘真实账套刷新索引（桌面版索引真相源为 <应用数据目录>/添钰财务/books/），
  // fire-and-forget：当前渲染仍用已同步的缓存，删除/新建/导入操作后缓存已即时更新。
  if (typeof S.refreshBookIndex === 'function') { try { S.refreshBookIndex(); } catch (e) {} }
  // 账套列表
  var tb = $('bookBody'); tb.innerHTML = '';
  var books = S.listBooks();
  var cur = S.currentBookId();
  books.forEach(function (b) {
    var isCur = b.id === cur;
    var enabled = S.isBookEnabled(b.id);
    var tr = document.createElement('tr');
    // 账套名 / 启用期间是用户可编辑字段，id 来自磁盘文件名：全部走 html`` 插值自动转义
    var tag = isCur ? html`<span class="tag tag-current">当前</span>`
      : (enabled ? html`<span class="tag">启用</span>` : html`<span class="tag tag-stop">停用</span>`);
    tr.innerHTML = html`<td>${b.name}</td><td class="mono">${b.period}</td><td>${b.vouchers}</td><td>${tag}</td><td class="book-ops">`
      + html`<button class="btn-link" data-rename="${b.id}" title="修改账套显示名称">重命名</button>`
      // 「切换 / 停用」对当前账套无意义（切到自己、停用自己），故只在非当前账套显示。
      + (isCur ? ''
          : html`<button class="btn-link" data-switch="${b.id}">切换</button>`
          + html`<button class="btn-link" data-enable="${b.id}" data-on="${enabled ? 0 : 1}">${enabled ? '停用' : '启用'}</button>`)
      // 「删除」对**当前账套同样要能点**：store.removeBook 已支持（删除 = 移入回收站，
      //   7 天内可还原；删完自动切到其它账套，若是最后一个则回到「新建 / 导入账套」引导）。
      // 【历史缺陷】原实现把删除按钮一并塞进上面 `isCur ? '' : …` 的 else 分支，
      //   于是当前账套那一行只剩「重命名」—— store 放开了限制，UI 却没有入口，
      //   表现为"当前账套（如测试账套）删不掉"。按钮可见性与 store 能力必须一致。
      + html`<button class="btn-link btn-link-danger" data-del="${b.id}"${isCur ? html` title="这是当前账套：删除后自动切换到其它账套；若为最后一个，则回到新建/导入引导"` : ''}>删除</button>`
      + '</td>';
    tb.appendChild(tr);
  });
  if (!books.length) tb.innerHTML = '<tr><td colspan="5" class="empty-hint">暂无账套。</td></tr>';
}

$('bookBody').addEventListener('click', async function (e) {
  var sw = e.target.getAttribute('data-switch');
  var dl = e.target.getAttribute('data-del');
  var en = e.target.getAttribute('data-enable');
  var rn = e.target.getAttribute('data-rename');
  if (rn) {
    var nm = (S.listBooks().filter(function (b) { return b.id === rn; })[0] || {}).name || '';
    pendingRenameId = rn;
    var inp = $('rbName'); if (inp) inp.value = nm;
    if (H.openModal) H.openModal('renameBookModal');
    return;
  }
  if (sw) {
    var r = S.switchBook(sw);
    if (!r.ok) return showToast(r.msg, 'error');
    showToast('已切换到「' + (S.state.company.name) + '」'); refreshTools();
    refreshAll();
  } else if (en) {
    var on = e.target.getAttribute('data-on') === '1';
    S.setBookEnabled(en, on);
    showToast(on ? '账套已启用' : '账套已停用');
    refreshTools();
  } else if (dl) {
    // 删除改为移入回收站（保留 7 天可还原），不再是"一键不可逆"
    const nm = (S.listBooks().filter(function (b) { return b.id === dl; })[0] || {}).name || dl;
    // 删除当前账套是允许的（2026-09-22 起）：账套只是移入回收站、7 天可还原，
    // 但要在确认框里讲清「删完会去哪」，否则用户不清楚自己会被切到哪个账套。
    const isCur = (S.currentBookId && S.currentBookId() === dl);
    const curTip = isCur
      ? '\n\n注意：这是当前正在使用的账套。删除后将自动切换到其它账套；若它是最后一个账套，则回到「新建/导入账套」引导。'
      : '';
    const ok = await H.confirmAsync('确认删除账套「' + nm + '」？\n删除后会在回收站保留 7 天，期间可随时还原。' + curTip, { title: '删除账套' });
    if (!ok) return;
    S.removeBook(dl).then(function (rd) {
      if (!rd || !rd.ok) return showToast((rd && rd.msg) || '删除失败', 'error');
      // 删的是当前账套时，store 已自动切走（或进入无账套态）——提示必须说清去了哪，
      // 否则用户会以为"删完还在用同一个账套"。
      /* 提示里必须点明「去哪儿还原」：回收站入口是工具条上一排小链接（btn-link）中的「回收站」，
       * 删完账套后用户往往找不到它 —— 只说"7 天内可还原"等于没说。 */
      if (rd.noBook) showToast('已移入回收站（7 天内可还原）。当前已无账套：点上方「回收站」可还原，或新建/导入账套');
      else if (rd.switchedTo) showToast('已移入回收站（7 天内可还原），可点上方「回收站」还原；已切换到「' + rd.switchedTo + '」');
      else showToast('账套已移入回收站（7 天内可还原），可点上方「回收站」还原');
      refreshTools();
      if (trashPanelOpen()) renderTrash();
      // 删除账套 changelog 已由 store.removeBook 异步写盘，稍候刷新系统事件卡
      if (globalThis.__renderSysEvents) setTimeout(globalThis.__renderSysEvents, 400);
    }).catch(function (e) {
      showToast('删除失败：' + ((e && e.message) || e), 'error');
    });
  }
});
// 新建账套（可建多个独立核算主体；纯新增+切换，不覆盖现有账套，无需高危密码）
// 单表单弹窗：账套名称 + 启用期间（默认当月）+ 会计准则 一次填写；
// 名称/启用期间为账套开账元数据，创建后启用期间不可再改，名称改名走「重命名」
$('btnNewBook').addEventListener('click', function () {
  var nameEl = $('nbName'); if (nameEl) nameEl.value = '';
  // 默认建账当月，可改为更早的起始月；**上限就是当月**（见下方 btnCreateBook 的说明）
  var startEl = $('nbStart');
  if (startEl) { startEl.value = curMonthStr(); startEl.max = curMonthStr(); }
  if (H.openModal) H.openModal('newBookModal');
});
var nbCreate = $('btnCreateBook');
if (nbCreate) nbCreate.addEventListener('click', function () {
  var name = ($('nbName') && $('nbName').value || '').trim();
  if (!name) return showToast('请输入账套名称', 'warn');
  var key = 'small2013'; // 默认小企业准则
  var start = ($('nbStart') && $('nbStart').value) || curMonthStr();
  // 启用期间晚于当前月份 = 账套生下来就录不进任何凭证（store.addVoucher 的「未来月」闸门会把
  // 这张账套的每个月全部拒绝），用户只会看到"凭证日期不能晚于当前月份"这种摸不着头脑的错。
  // 故直接拦住，不制造这种死账套。
  if (start > curMonthStr()) return showToast('启用期间不能晚于当前月份（' + curMonthStr() + '）', 'warn');
  var STD = (typeof globalThis !== 'undefined' && globalThis.STANDARDS) || {};
  var standardLabel = (STD[key] && STD[key].label) || key;
  S.newBook(name, key, start);
  if (H.closeModal) H.closeModal('newBookModal');
  showToast('已新建账套「' + S.state.company.name + '」（' + standardLabel + '，启用 ' + start + '）并切换至此');
  // 落盘是异步的：等一小段时间待真实文件写完后刷新列表，确保新建账套立即出现
  setTimeout(refreshTools, 250);
  refreshAll();
});
var nbCancel = $('btnCancelNewBook');
if (nbCancel) nbCancel.addEventListener('click', function () { if (H.closeModal) H.closeModal('newBookModal'); });

/* ---- 重命名账套：仅改显示名（顶部/报表表头），不触碰账务数据 ---- */
var rbOk = $('btnRenameBookOk');
if (rbOk) rbOk.addEventListener('click', function () {
  var nn = ($('rbName') && $('rbName').value || '').trim();
  if (!nn) return showToast('请输入新的账套名称', 'warn');
  var id = pendingRenameId;
  if (!id) return;
  var oldName = (S.listBooks().filter(function (b) { return b.id === id; })[0] || {}).name || '';
  var isCur = id === S.currentBookId();
  var finish = function () {
    if (H.closeModal) H.closeModal('renameBookModal');
    pendingRenameId = '';
    showToast('账套已重命名为「' + nn + '」', 'success');
    // 索引名来自磁盘文件，改名落盘是异步的，稍候以磁盘为准重建列表
    setTimeout(function () {
      if (typeof S.refreshBookIndex === 'function') {
        S.refreshBookIndex().then(refreshTools).catch(function () { refreshTools(); });
      } else refreshTools();
    }, 250);
  };
  if (isCur) {
    // 当前账套：改内存态名称并持久化（addLog 内部已落盘），全页顶栏/表头即时生效
    S.state.company.name = nn;
    try { S.addLog('重命名账套', '账套名称由「' + (oldName || '') + '」改为「' + nn + '」', '账套'); }
    catch (e) { try { S.persist(); } catch (e2) {} }
    refreshAll();
    finish();
  } else {
    // 非当前账套：以磁盘为权威读取该账套 → 仅改名称 → 写回 → 重建索引
    if (typeof window.Storage === 'undefined' || typeof window.Storage.loadBook !== 'function') {
      return showToast('当前环境不支持改其他账套的名称', 'error');
    }
    window.Storage.loadBook(id).then(function (txt) {
      var st = txt ? JSON.parse(txt) : null;
      if (!st || !st.company) throw new Error('读取账套内容失败');
      st.company.name = nn;
      // 统一走 saveSnapshotChecked：体检 → 熔断 → 写盘 → 判 ok。不要再直调 Storage.saveBook
      // 绕过防护（那会跳过写前体检与熔断，且已由 check_arch_boundaries 钉死）
      return S.saveSnapshotChecked(id, st).then(function (ok) {
        if (!ok) throw new Error('写盘失败');
        // 写盘成功后再留痕，避免"记了日志但实际未改"的假记录
        if (oldName) logSysEvent('重命名账套', '账套名称由「' + oldName + '」改为「' + nn + '」', id);
      });
    }).then(function () { finish(); })
      .catch(function (err) { showToast('重命名失败：' + ((err && err.message) || err), 'error'); });
  }
});
var rbCancel = $('btnCancelRenameBook');
if (rbCancel) rbCancel.addEventListener('click', function () {
  pendingRenameId = '';
  if (H.closeModal) H.closeModal('renameBookModal');
});

/* ============================================================
 * 账套备份 / 恢复（Rust 备份目录，环形保留最近 5 份 / 账套）
 * 说明：已随 UI 精简，所有备份按钮并入「账套管理」卡片一行。
 * ============================================================ */
function fmtTs(ts) {
  var d = new Date(ts);
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function fmtSize(bytes) {
  var b = Number(bytes) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
// 距今多少天（向下取整），用于"多久没做本机外副本"
function daysAgo(ts) {
  if (!ts) return null;
  return Math.floor((Date.now() - ts) / 86400000);
}

// —— 备份健康度 ——
// 自动备份只说明"数据在滚"，不说明"数据丢不了"：备份和账套在同一块硬盘上，
// 硬盘一坏两者一起没。所以这里额外盯住「最后一次导出到本机之外」的时间。
function renderBackupHealth(st, hasCloud) {
  if (!st) return '';
  var out = html`<div class="backup-health">`;
  var bits = [(st.count + (st.snapshot_count || 0)) + ' 份备份', '占用 ' + fmtSize(st.total_bytes)];
  if (st.last_ts) bits.push('最近 ' + fmtTs(st.last_ts));
  // bits 只由备份份数 / fmtSize / fmtTs 的数字与日期串组成，插值默认转义即可
  out = html`${out}<div class="muted">${bits.join('　·　')}</div>`;

  // 落盘备份挡不住硬盘损坏，超过 7 天没导出就提醒做本机外副本。
  // 已配置云备份时不再催（云端副本已满足"本机外"），本地备份仅作近时救援。
  if (!hasCloud) {
    var d = daysAgo(st.last_export_ts);
    /* 【2026-09-28 文案改准】原写「建议点「导出账套」存一份到 U 盘或网盘」——
       但点它只是把副本文件写进本机导出目录（exports/），**不会**进 U 盘：
       用户照着做会以为已经做了本机外副本，实际还差"拷贝"这一步（"说了做不到"）。
       现按实际步骤写：先导出成文件，再把它拷到 U 盘 / 网盘。 */
    if (st.last_export_ts === 0) {
      out = html`${out}<div class="health-warn">尚未导出过账套副本。建议点「导出账套」生成一份副本文件，再把它拷到 U 盘或网盘——自动备份与账套在同一块硬盘上，硬盘损坏时两者会一起丢失。</div>`;
    } else if (d !== null && d > 7) {
      out = html`${out}<div class="health-warn">已 ${d} 天未导出账套副本（上次导出：${fmtTs(st.last_export_ts)}）。建议点「导出账套」生成一份副本，再把它拷到 U 盘或网盘。</div>`;   // d 是天数，fmtTs 输出日期串
    }
  }
  out = html`${out}</div>`;
  return out;
}

function listBackups() {
  var box = $('backupList'); if (!box) return;
  var bid = S.currentBookId();
  box.style.display = 'block';
  box.innerHTML = '<p class="muted">正在读取备份…</p>';
  // 备份均落 Rust 备份目录（<应用数据目录>/添钰财务/backups）
  Promise.all([
    storageListBackups(bid),
    (typeof window.Storage !== 'undefined' && window.Storage.backupStats)
      ? window.Storage.backupStats(bid) : Promise.resolve(null),
    // 是否已有云端副本：必须「已配置 且 真的备份过一次」才算。
    // 只配置没备份 = 云端什么都没有，此时仍要催导出本机外副本。
    (typeof window.Storage !== 'undefined' && window.Storage.syncGetConfig)
      ? window.Storage.syncGetConfig() : Promise.resolve({})
  ]).then(function (res) {
    box._bDisk = res[0] || [];
    box._bStats = res[1];
    box._bCloud = !!(res[2] && res[2].url && res[2].lastPush);
    box._bAll = false;
    renderBackupRows();
  }).catch(function (e) { showToast('读取备份失败：' + (e && e.message || e), 'error'); });
}

/* 打开备份文件夹：Rust 备份目录 = <数据根>/backups（见 lib.rs backups_dir）。
   复用现成的 get_data_dir + open_in_explorer 两个已注册命令，纯前端、无需改后端/重编译。
   浏览器调试模式无 tauri 时回退为 toast 显示路径（与 file-save-bridge 同一范式）。 */
async function openBackupFolder() {
  var root = '';
  try { root = (window.Storage && window.Storage.getDataDir) ? await window.Storage.getDataDir() : ''; } catch (e) {}
  var dir = root ? root.replace(/\/+$/, '') + '/backups' : '';
  var tauri = globalThis.__TAURI__ && globalThis.__TAURI__.core;
  if (!tauri || !tauri.invoke) {
    showToast(dir ? ('备份文件夹：' + dir) : '当前环境不支持打开文件夹', 'success', 4000);
    return;
  }
  try {
    await tauri.invoke('open_in_explorer', { path: dir });
  } catch (e) {
    showToast('打开备份文件夹失败：' + ((e && e.message) || e), 'error');
  }
}

// 备份列表渲染：默认只显示最近 1 份，避免整片刷屏；点「显示全部」再展开
function renderBackupRows() {
  var box = $('backupList'); if (!box) return;
  var disk = box._bDisk || [], stats = box._bStats;
  // 折叠时 = 最新一份 + **全部「覆盖前存档」**（后者是撤销上次导入/恢复要用的那条，不能被折叠藏掉）
  var show = pickVisibleBackups(disk, box._bAll);
  // 面板工具栏 = 「刷新列表」+「打开备份文件夹」：曾经短暂存在的「从文件恢复…」（外部 .json 覆盖）
  // 已按用户要求删除，详见本文件下方该处的说明 —— 覆盖当前账本只走本列表里每行的「恢复」。
  var out = html`<div class="backup-toolbar"><a class="tool-link" id="btnRefreshBk">刷新列表</a><a class="tool-link" id="btnOpenBkFolder">打开备份文件夹</a><span class="muted">共 ${disk.length} 份备份</span></div>`;
  out = html`${out}${renderBackupHealth(stats, box._bCloud)}`;
  if (disk.length) {
    out = html`${out}<p class="backup-sec-title">备份（自动留存，用于文件意外找回）</p>`;
    out = html`${out}<p class="set-hint">标「覆盖前存档」的那份是导入 / 恢复之前自动留的，用来撤销那次操作；其余是自动存档。</p>`;
    show.forEach(function (b) {
      // 「覆盖前存档」加粗突出：它是用来撤销危险操作的那一条，不该与普通自动存档长得一样
      // 文案与文件名（data-file）均来自磁盘，可由外部文件影响：插值默认转义
      out = html`${out}<div class="backup-item"><span>${b.kind === 'pre' ? html`<b>${b.label || ''}</b>` : (b.label || '')}</span><button class="btn btn-xs" data-file="${b.file}">恢复</button></div>`;
    });
    if (disk.length > show.length) {
      // 「还有 N 份」按**实际被折叠的条数**算：覆盖前存档始终显示，不算进隐藏数（原写死 -1 会算错）
      out = html`${out}<div style="margin:6px 16px"><a class="tool-link" id="btnBkToggle">${box._bAll ? '收起' : '还有 ' + (disk.length - show.length) + ' 份 · 显示全部'}</a></div>`;
    }
  } else {
    // 【2026-09-28】原提示写「点击『立即备份』创建」—— 与按钮名「手动备份」不一致，且按钮已删除。
    // 现在备份**只由系统自动留存**（改动落盘/关窗/高风险操作前），故如实这么写。
    out = html`${out}<p class="muted">暂无备份（保存数据后会自动留存，用于文件意外找回）</p>`;
  }
  box.innerHTML = out;
}

/* ============================================================
 * 账套回收站：删除的账套保留 7 天，可还原 / 彻底删除
 * ============================================================ */
function trashPanelOpen() {
  var p = $('trashPanel');
  return !!(p && p.style.display !== 'none');
}
function renderTrash() {
  var box = $('trashPanel'); if (!box) return;
  if (typeof window.Storage === 'undefined' || !window.Storage.listTrash) {
    box.innerHTML = '<p class="muted">当前环境不支持回收站</p>';
    return;
  }
  box.style.display = 'block';
  box.innerHTML = '<p class="muted">正在读取回收站…</p>';
  window.Storage.listTrash().then(function (items) {
    box._trashItems = items || [];
    box._trashAll = false;
    renderTrashRows();
  }).catch(function (e) {
    box.innerHTML = html`<p class="muted">读取回收站失败：${(e && e.message) || e}</p>`;
  });
}

// 回收站渲染：默认只显示前 5 项，避免一大片；点「显示全部」再展开
function renderTrashRows() {
  var box = $('trashPanel'); if (!box) return;
  var items = box._trashItems || [];
  var show = box._trashAll ? items : items.slice(0, 5);
  var out = html`<div class="backup-toolbar"><a class="tool-link" id="btnRefreshTrash">刷新</a><span class="muted">共 ${items.length} 项（保留 7 天，过期自动清理）</span>${items.length ? html`<a class="tool-link" id="btnEmptyTrash" style="margin-left:12px">清空回收站</a>` : ''}</div>`;
  if (!items.length) {
    out = html`${out}<p class="muted">回收站为空</p>`;
  } else {
    show.forEach(function (it) {
      var left = 7 - (daysAgo(it.ts) || 0);
      var expire = left <= 0 ? '即将清理' : ('还剩 ' + left + ' 天');
      // 回收站里的账套名 / 文件名取自 JSON 内容（用户可控）：插值默认转义
      out = html`${out}<div class="backup-item"><span>${it.name}（删除于 ${fmtTs(it.ts)}，${expire}）</span><button class="btn btn-xs" data-trash-restore="${it.file}">还原</button></div>`;
    });
    if (items.length > 5) {
      // 两个分支都是常量文案与 items.length 数字
      out = html`${out}<div style="margin:6px 16px"><a class="tool-link" id="btnTrashToggle">${box._trashAll ? '收起' : '还有 ' + (items.length - 5) + ' 项 · 显示全部'}</a></div>`;
    }
  }
  box.innerHTML = out;
}
// 回收站 DOM 是本次新增的：若 index.html 尚未同步（如 dist 未重建），
// 直接 addEventListener 会在模块加载期抛错并带崩整个页面，故先判空再绑定。
var trashBtn = $('btnToggleTrash'), trashBox = $('trashPanel');
if (trashBtn && trashBox) {
  trashBtn.addEventListener('click', function () {
    if (trashBox.style.display !== 'none') { trashBox.style.display = 'none'; return; }
    renderTrash();
  });
}
// 回收站相关操作（还原/彻底删除/清空）直接走 Storage，不经 store.removeBook，
// 故在本地补齐 changelog 留痕（跨账套系统事件，供「账套与系统事件」卡展示）。
// 注：removeBook（移入回收站）已自带 changelog「删除账套」。
function logSysEvent(action, detail, bookId) {
  try {
    if (typeof window.Storage === 'undefined' || typeof window.Storage.appendChangeLog !== 'function') return;
    var user = (S && S.state && S.state.company && S.state.company.bookkeeper) || '财务';
    window.Storage.appendChangeLog({ bookId: bookId || '', action: action, module: '账套', detail: detail, user: user })
      .catch(function () {});
  } catch (e) {}
}
if (trashBox) trashBox.addEventListener('click', async function (e) {
  var t = e.target;
  if (!t || t.tagName !== 'A' && t.tagName !== 'BUTTON') return;
  var restoreFile = t.getAttribute('data-trash-restore');
  if (t.id === 'btnRefreshTrash') { renderTrash(); return; }
  if (t.id === 'btnTrashToggle') {
    var tb = $('trashPanel');
    if (tb) { tb._trashAll = !tb._trashAll; renderTrashRows(); }
    return;
  }
  if (t.id === 'btnEmptyTrash') {
    if (!(await H.askOpPassword('清空账套回收站'))) return;
    const ok = await H.confirmAsync('确认清空回收站？其中的账套将永久删除，无法还原。', { title: '清空回收站' });
    if (!ok) return;
    var r = await window.Storage.emptyTrash();
    showToast(r && r.ok ? ('已清空回收站（' + r.count + ' 项）') : '清空失败', (r && r.ok) ? 'success' : 'error');
    if (r && r.ok) logSysEvent('清空回收站', '清空账套回收站（' + (r.count || 0) + ' 项，永久删除）');
    renderTrash();
    if (globalThis.__renderSysEvents) setTimeout(globalThis.__renderSysEvents, 400);
    return;
  }
  if (restoreFile) {
    try {
      var rr = await window.Storage.restoreFromTrash(restoreFile);
      if (!rr || !rr.ok) { showToast('还原失败', 'error'); return; }
      var newId = rr.id;
      await S.refreshBookIndex();
      // 检查是否与现有账套重名：如果冲突，自动在 name 后加 "(已还原)" 后缀
      var newBook = null;
      if (newId && typeof window.Storage.loadBook === 'function') {
        try {
          var txt = await window.Storage.loadBook(newId);
          var b = JSON.parse(txt);
          var newName = (b && b.company && b.company.name) || '';
          var dup = (S._bookList || []).some(function (x) { return x.id !== newId && x.name === newName; });
          if (dup && newName) {
            b.company.name = newName + '（已还原）';
            if (typeof S.saveSnapshotChecked === 'function') {
              // 与「重命名账套」同一入口：体检 → 熔断 → 写盘 → 判 ok
              var okDup = await S.saveSnapshotChecked(newId, b);
              if (!okDup) throw new Error('写盘失败');
            }
          }
        } catch (e) { console.warn('[还原账套] 重名去重未生效（不阻断还原）：' + ((e && e.message) || e)); }
      }
      await S.refreshBookIndex();
      var suffixDup = (newId && (/_\d+$/.test(newId))) ? '（原 id 被占用，已换名）' : '';
      showToast('账套已还原' + suffixDup);
      logSysEvent('还原账套', '还原账套（' + (newId || '') + suffixDup + '）', newId || '');
      renderTrash(); refreshTools(); refreshAll();
      if (globalThis.__renderSysEvents) setTimeout(globalThis.__renderSysEvents, 400);
    } catch (err) { showToast('还原失败：' + ((err && err.message) || err), 'error'); }
  }
});
/* 【2026-09-28 删除「手动备份」按钮及其绑定】
   它与自动备份同产物、同目录、同一 10 份滚动池，唯一增量是"当下立即多写一份、挤掉最旧一份"；
   而自动备份已在「改动落盘后 3 秒内」「关窗时」「结账/反结账/年结/利润分配/结转成本/计提折旧前」
   各写一份 —— 对用户是纯重复（按钮名还与「查看备份」相近，反而更容易点错理解错）。
   ⚠ store.backupNow() 保留：它仍被上述高风险操作调用（见 store.js 的 6 处 backupNow()）。 */
// 查看备份 / 恢复
$('btnListBackup').addEventListener('click', listBackups);
/* 从**应用内快照**恢复（「查看备份」列表里每行的「恢复」）。
   ⚠ 2026-09-28 之后这是**全应用唯一**能覆盖当前账本的入口（"从文件恢复…"已按用户要求删除），
     故保护必须完整、且顺序不可颠倒：
       ① 先明确确认（并说明本功能的正路是红冲 / 反结账 —— 它不是"改错账"的手段）
       ② 再强制留覆盖前快照（快照失败要二次确认，避免"以为有回滚点其实没有"）
       ③ 最后才 restoreBookState
     顺序反了＝没拦：用户点取消时不该已经动过任何东西（也不该白留一份快照）。 */
async function restoreFromBackup(file) {
  const ok = await H.confirmAsync('确认用该备份恢复当前账本？\n（备份仅用于软件故障/文件损坏等意外找回；\n账务差错请用「红字冲销/反结账」更正；恢复前会自动留一份当前账本）', { title: '恢复备份' });
  if (!ok) return;
  // 覆盖前强制留快照：一旦恢复到的备份不对，可从快照回滚，不再是不可逆操作
  const goon = await guardBeforeRestore('未能创建「覆盖前存档」，继续恢复将无法撤回。是否仍要继续？');
  if (!goon) return;
  storageLoadBackup(S.currentBookId(), file)
    .then(function (st) {
      if (!st) throw new Error('读取备份失败');
      // restoreBookState 在备份形状校验不过时返回 false 且不动当前账套：
      // 必须判返回值，否则会一边拒绝恢复、一边提示"已恢复备份"并写恢复日志。
      if (S.restoreBookState(st) === false) throw new Error('备份数据格式不正确，未恢复');
      // 恢复是整本覆盖：账内日志会回到快照时刻，必须补一条「本次恢复」的续写日志，
      // 让账内审计在恢复点后无缝衔接（全局操作流水同步留痕，不受覆盖影响）
      try { S.addLog('恢复备份', '从备份列表恢复当前账本（' + (file || '') + '）', '账套'); } catch (e) {}
      showToast('已恢复备份（如需撤销，可恢复「覆盖前存档」）');
      refreshAll(); listBackups(); refreshTools();
    })
    .catch(function (err) { showToast('恢复失败：' + (err && err.message || err), 'error'); });
}
$('backupList').addEventListener('click', async function (e) {
  if (e.target.id === 'btnRefreshBk') { listBackups(); return; }
  if (e.target.id === 'btnOpenBkFolder') { openBackupFolder(); return; }
  if (e.target.id === 'btnBkToggle') {
    var bb = $('backupList');
    if (bb) { bb._bAll = !bb._bAll; renderBackupRows(); }
    return;
  }
  if (e.target.tagName !== 'BUTTON') return;
  var file = e.target.getAttribute('data-file');
  if (file) restoreFromBackup(file);
});
/* 【2026-09-28 已删除「从文件恢复…」入口（用户要求）】
   它只存在了很短一段时间：为配合"导入只做新增"的语义统一，曾把"用外部 .json 覆盖当前账本"
   搬到这里。用户看过之后决定不要这个入口 —— 于是：

     **全应用能覆盖当前账本的，只有「查看备份」列表里的「恢复」一条路（从应用内快照回滚）。**

   这更简单，也更安全：外部文件（.json / 导出到 U 盘的副本）只能**新增**为一本账套，
   想用它换掉当前账，走「导入账套」导入成新账套后再把旧账套删进回收站即可
   （两步，但每一步都可逆；比"一个入口既能新增又能覆盖"更难误操作）。
   ⚠ 不要为了"方便"把外部文件恢复再加回来：一旦它回来，"导入"与"覆盖"又会在语义上纠缠，
     而那正是本次一系列收敛要解决的问题。 */

// 导出全部账套为独立 .json（逐账套导出到 <应用数据目录>/添钰财务/exports/，用户可在该目录取用）。
// 数据来源：优先从存储引擎拉取磁盘权威完整 state，保证导出的是真实落盘数据。
// 导出完成后明确展示完整绝对路径，并提供「在文件夹中显示」按钮（在系统文件管理器中定位选中本次导出的文件）。
$('btnBkAll').addEventListener('click', function () {
  var books = S.listBooks();
  if (!books.length) return showToast('暂无账套可导出', 'error');
  var total = books.length, done = 0, okCount = 0, files = [];
  books.forEach(function (b) {
    var p;
    if (typeof window.Storage !== 'undefined') {
      p = window.Storage.loadBook(b.id)
        .then(function (txt) { try { return txt ? JSON.parse(txt) : null; } catch (e) { return null; } })
        .catch(function () { return null; });
    } else {
      p = Promise.resolve(null);
    }
    p.then(function (st) {
      if (!st) { done++; return; }
      if (typeof window.Storage !== 'undefined') {
        return window.Storage.exportBook(b.id, JSON.stringify(st))
          .then(function (r) {
            if (r && r.ok) {
              okCount++;
              // 记下本次落盘的文件名：导出结束后交给浮层「在文件夹中显示」一次性定位选中，
              // 免得用户在 exports 目录的几十个文件里翻找哪几个是刚导出的。
              if (r.filename) files.push(r.filename);
            }
          })
          .catch(function (e) { showToast('导出「' + b.name + '」失败：' + (e && e.message || e), 'error'); });
      }
    }).then(function () {
      done++;
      if (done === total) {
        if (okCount === 0) return showToast('导出失败（磁盘写入异常）', 'error');
        window.Storage.getDataDir().then(function (dir) {
          var full = (dir ? dir.replace(/\/?$/, '') + '/exports' : 'exports 目录');
          /* 【2026-09-28 改为居中模态】原为「绿底 toast（4 秒后消失）」+「卡片内一行灰字 + btn-xs」
             两套提示并存，二者都太弱：toast 带 pointer-events:none 点不了、长路径读不完；
             内联那条 .export-tip 连 CSS 都没定义（裸 div，只有 muted 灰字）。
             现统一复用「导出报表」那套浮层组件，全软件"导出成功"只有一种说法、一种观感：
             标题「导出完成」+ 完整路径 + 「在文件夹中显示」/「关闭」。
             ⚠ openPath 必须显式传目录本身 —— 否则浮层会按"文件"切掉最后一段，打开到上一级。
             select 传本次导出的文件绝对路径（多本账套就是多个），点按钮即在文件管理器中一次性全选中。 */
          var bridge = window.__fileSaveBridge;
          if (bridge && bridge.toastExported) {
            bridge.toastExported(full, {
              desc: '已导出 ' + okCount + ' 个账套，保存在：',
              openPath: dir ? full : undefined,
              // 把本次导出的每个文件交给浮层「在文件夹中显示」（opener 原生定位选中，多文件一次全选中）
              select: dir ? files.map(function (n) { return full + '/' + n; }) : undefined
            });
          } else {
            showToast('导出完成：' + full, 'success', 4000);
          }
        }).catch(function () { showToast('已导出 ' + okCount + ' 个账套', 'success'); });
      }
    });
  });
});
/* 【2026-09-28 最终形态，读之前先看这段】
   1) 原「导入备份」（#btnImportBackup + #bkFile）的绑定删除 —— 其能力并入「导入账套」；
   2) 但**统一入口只做新增**（见 js/common/import-classify.js）：.json 现在是"作为新账套导入"，
      不再覆盖当前账套；
   3) 期间曾把"用外部 .json 覆盖当前账本"搬到这里、做成「从文件恢复…」，**随后按用户要求删除**。
   当前形态：
     · 「导入账套」= 永远新增 —— 任何文件都不会换掉用户正在用的账；
     · 「查看备份 → 恢复」= **全应用唯一**能覆盖当前账本的入口（从应用内快照回滚）。
   外部副本（如导出到 U 盘的 .json）只能**新增**为一本账套；想用它换掉当前账，
   导入成新账套后把旧账套删进回收站即可 —— 两步，但每一步都可逆，比"一个入口既能新增又能覆盖"更难误操作。 */
/* 【2026-12-21 清理】原 globalThis.listBackups / __guardBeforeRestore 两个全局挂载已移除：
   两者在本文件内直接调用，全仓无外部消费者（Settings.js 也不读），挂载纯属残留。 */
export { refreshTools };
