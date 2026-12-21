/* tyPrint 打印逻辑测试（Node 可稳定执行的部分）
 * 运行：node tools/test_typrint.js
 * 覆盖：纯函数 esc / buildPrintHtml、真实 toBase64 实现、tyPrint 的 Tauri 分支契约。
 * 说明：完整 DOM 链路由应用内 __printSelfTest() 与 verify_e2e_snapshot.js 覆盖；
 * 本脚本不伪造完整应用环境，也不自报未跑链路。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const appPath = path.join(__dirname, '..', 'js', 'app.js');
const code = fs.readFileSync(appPath, 'utf8');

// 从 app.js 源码抽取函数体（不是复制实现）。保持与原测试相同的简单括号计数：
// esc() 单行里同时有正则字面量和对象字面量，"跳过字符串"的扫描器反而会把正则里的引号误判为字符串起点。
function extract(name) {
  const re = new RegExp('function ' + name + '\\s*\\([^)]*\\)\\s*\\{');
  const m = code.match(re);
  if (!m) throw new Error('未找到 ' + name);
  let i = code.indexOf('{', m.index);
  let depth = 0, end = -1;
  for (let j = i; j < code.length; j++) {
    if (code[j] === '{') depth++;
    else if (code[j] === '}') { depth--; if (depth === 0) { end = j; break; } }
  }
  if (end < 0) throw new Error('函数 ' + name + ' 的括号未闭合');
  return code.slice(m.index, end + 1);
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + e.message); }
}

(async function () {
  console.log('tyPrint 生成逻辑测试：');

  /* buildPrintHtml 内部会调用同作用域的 rptHeadPartsHtml / collectPrintBody（均在 app.js 顶层）。
     把同层函数放进同一个函数作用域，内层即可解析到彼此的标识符。 */
  const printScope = eval(
    '(function () {\n' +
    extract('esc') + '\n' +
    extract('rptHeadPartsHtml') + '\n' +
    extract('collectPrintBody') + '\n' +
    extract('buildPrintHtml') + '\n' +
    'return { buildPrintHtml: buildPrintHtml, escapeHtml: esc };\n' +
    '})()'
  );
  const buildPrintHtml = printScope.buildPrintHtml;
  const escapeHtml = printScope.escapeHtml;

  await step('esc 转义关键字符（含单引号）', function () {
    assert.strictEqual(escapeHtml('<a>&"'), '&lt;a&gt;&amp;&quot;');
    assert.strictEqual(escapeHtml("it's"), 'it&#39;s');
  });

  await step('buildPrintHtml 包含标题与 @media print', function () {
    const h = buildPrintHtml('测试报表', '<table><tr><td>1</td></tr></table>');
    assert.ok(h.includes('<title>测试报表</title>'), '应含标题');
    assert.ok(h.includes('@media print'), '应含打印样式');
    assert.ok(h.includes('<table>'), '应含主体');
  });

  await step('buildPrintHtml 对标题做 HTML 转义防注入', function () {
    const h = buildPrintHtml('<script>x</script>', '');
    assert.ok(!h.includes('<script>x</script>'), '标题中的标签应被转义');
    assert.ok(h.includes('&lt;script&gt;'), '应转义为实体');
  });

  // toBase64 是打印文件落盘前的真实编码实现（曾因签名/分块方式变更出过事故）。
  const fakeWindow = { __fileSaveBridge: null };
  const toBase64 = new Function('window', 'btoa', extract('toBase64') + '\nreturn toBase64;')(
    fakeWindow,
    function (bin) { return Buffer.from(bin, 'binary').toString('base64'); }
  );

  await step('toBase64 对短字节流与 Node 标准 base64 一致', function () {
    const bytes = Uint8Array.from([0, 1, 2, 255, 128, 65]);
    assert.strictEqual(toBase64(bytes), Buffer.from(bytes).toString('base64'));
  });

  await step('toBase64 跨 0x8000 分块仍是一次完整编码（无中间 padding）', function () {
    const n = 0x8000 + 3;
    const bytes = Uint8Array.from({ length: n }, function (_, i) { return i % 251; });
    assert.strictEqual(toBase64(bytes), Buffer.from(bytes).toString('base64'));
  });

  const tyPrintSrc = code;   // 静态契约只需全文件搜索；不抽取 tyPrint 本体，避免长函数受注释/字符串干扰
  await step('tyPrint 的 Tauri 分支调用 save_export_file + open_in_explorer', function () {
    assert.ok(/tauri\.invoke\(\s*['"]save_export_file['"]/.test(tyPrintSrc), '应写 save_export_file');
    assert.ok(/tauri\.invoke\(\s*['"]open_in_explorer['"]/.test(tyPrintSrc), '应打开导出目录');
    assert.ok(/var b64 = toBase64\(bin\);/.test(tyPrintSrc), '整段二进制应一次性编码');
  });

  await step('打印按钮统一委托到 tyPrint', function () {
    assert.ok(/closest\(\s*['"]\[data-print\]['"]\s*\)/.test(code), '应存在 [data-print] 委托');
    assert.ok(/tyPrint\(btn\)/.test(code), '委托应调用 tyPrint');
  });

  console.log('\n结果：' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})();
