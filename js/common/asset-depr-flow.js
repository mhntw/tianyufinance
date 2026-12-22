/* 计提折旧共享流程（2026-12-22）
 *
 * 【为什么抽出】「计提折旧」有两个入口：
 *   ① 固定资产页的「计提折旧」按钮（Asset.js）；
 *   ② 结账 → 期末处理 → 系统默认「计提折旧」卡（Settle.js）。
 * 两处必须完全同一套流程（顺序闸门 / 重新计提预检 / 锚点对齐确认 / 校准核对 / 提示文案），
 * 所以流程只写这一份，两个入口都调 runAssetDepreciation。
 *
 * 参数：
 *   month        计提期间（YYYY-MM）
 *   opts.checkedCount  资产页当前勾选的卡片数（仅用于「与勾选无关」范围确认；结账页不传 = 0）
 *   opts.onChanged     数据变更后刷新页面的回调（资产页 renderAssets / 结账页 refreshSettle）
 * 返回：成功返回 depreciateMonth 的结果对象；取消或失败返回 false。
 */
import { H, S, money, showToast } from './helpers.js?v=dev';

async function runAssetDepreciation(month, opts) {
  opts = opts || {};
  var checkedCount = opts.checkedCount || 0;
  var changed = function () {
    if (typeof opts.onChanged === 'function') opts.onChanged();
    H.syncAll();
  };
  /* 【2026-12-21】顺序闸门与 store 同一实现：跳月 / 回头重提旧月在作废凭证前直接拒绝，
     避免"点下去才提示、旧凭证已被作废"的中间态。 */
  var orderGuard = typeof S.depreciationOrderGuard === 'function' ? S.depreciationOrderGuard(month) : null;
  if (orderGuard && orderGuard.ok === false) { showToast(orderGuard.msg, 'error'); return false; }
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
      return false;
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
        return false;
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
      if (!okRedo) { showToast('已取消：未作废凭证，未修改卡片，也未计提', 'warn'); return false; }
      r = S.depreciateMonth(month, { align: true });
      redoPreconfirmed = true;
    } else {
      if (!(await H.confirmAsync(
        '本期（' + month + '）已存在折旧凭证 ' + existed + '。\n\n' +
        '继续将【作废】该凭证，并按最新卡片数据重新计提（同一期间不会重复入账）。\n\n' +
        '是否重新计提？', { title: '重新计提折旧' }))) return false;
      r = S.depreciateMonth(month);
    }
  } else {
    if (!alignNeed && checkedCount) {
      var total = (S.state.fixedAssets || []).length;
      if (!(await H.confirmAsync(
        '「计提折旧」按期间对全部应计提折旧的资产进行，与勾选无关（勾选不参与筛选）。\n\n' +
        '本账套共 ' + total + ' 张卡片，系统会自动跳过已清理、已提满、本月已计提的资产。\n\n' +
        '是否继续计提 ' + month + ' 的折旧？', { title: '计提折旧范围' }))) return false;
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
    if (!okAlign) { showToast('已取消：未对齐，也未计提', 'warn'); return false; }
    r = S.depreciateMonth(month, { align: true });
  }
  if (!r.ok) {
    /* 【2026-11-04】对齐已并入卡片基准、但本月恰好无卡可提（例如对齐后正好提满）：
     * 数据确实变了，必须刷新列表并用 warn 提示，不能只弹红字 —— 否则用户会以为
     * "什么也没发生"，而卡片基准已经推进（下次计提不再弹对齐确认）。 */
    if (r.aligned > 0) { changed(); showToast(r.msg, 'warn'); return false; }
    showToast(r.msg, 'error');
    return false;
  }
  // 【2026-11-03】aligned>0 表示本次先把中间若干未并入卡片的折旧补进了卡片基准，
  // 提示里点出这笔金额，便于用户事后在「折旧汇总」和操作日志里对上（0 则不打扰）。
  var alignedTip = r.aligned > 0 ? '，其中 ' + money(r.aligned) + ' 元为往期折旧并入卡片基准' : '';
  showToast('已计提 ' + month + ' 折旧，生成凭证 ' + ((r.voucher.word || '记') + '-' + r.voucher.no) + '，金额 ' + money(r.total) + '（' + r.count + ' 项资产' + alignedTip + '）');
  changed();
  return r;
}

export { runAssetDepreciation };
