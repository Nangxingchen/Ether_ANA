// PDF 转换回归测试
// 覆盖：PDF→TXT / PDF→MD / PDF→DOCX 三个核心场景 + 不支持格式报错 + 损坏输出校验
// 运行：node tests/pdf-conversion.test.js   （或 npm test）

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makePdfBuffer } = require('./make-pdf');
const converter = require('../src/main/converter');

const TMP_ROOT = path.join(os.tmpdir(), 'nan-conv-test-' + Date.now());

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  [PASS] ${name}`);
    })
    .catch((err) => {
      failed++;
      console.error(`  [FAIL] ${name}`);
      console.error(`         ${err.message}`);
    });
}

function ensureTmp() {
  if (!fs.existsSync(TMP_ROOT)) fs.mkdirSync(TMP_ROOT, { recursive: true });
  return TMP_ROOT;
}

// 读取 ZIP 尾部 EOCD，验证 DOCX 归档结构完整
function checkZipIntegrity(buf) {
  const EOCD_SIG = 0x06054b50;
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocdPos = i; break; }
  }
  assert.notStrictEqual(eocdPos, -1, 'ZIP 缺少 EOCD 结束记录，归档不完整');
  const entryCount = buf.readUInt16LE(eocdPos + 10);
  assert.ok(entryCount >= 3, `ZIP 条目数量异常：${entryCount}`);
  return entryCount;
}

async function main() {
  console.log('\n=== PDF 转换回归测试 ===\n');
  const tmp = ensureTmp();

  // 准备测试 PDF
  const pdfPath = path.join(tmp, 'sample.pdf');
  const pdfLines = ['Hello PDF Conversion', 'Second Line Content 123'];
  fs.writeFileSync(pdfPath, makePdfBuffer(pdfLines));
  const pdfSizeBefore = fs.statSync(pdfPath).size;

  // ---------- 场景 1：PDF → TXT ----------
  await test('PDF → TXT 输出可读纯文本，不含 PDF 二进制', async () => {
    const res = await converter.convertFile(
      { inputPath: pdfPath, basePath: tmp, targetFormat: 'TXT', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);
    assert.ok(fs.existsSync(res.outputPath), '输出文件不存在');

    const buf = fs.readFileSync(res.outputPath);
    assert.notStrictEqual(buf.subarray(0, 5).toString('latin1'), '%PDF-', '输出仍是 PDF 二进制');
    const text = buf.toString('utf8');
    assert.ok(text.includes('Hello PDF Conversion'), '未包含原文内容');
    assert.ok(!text.includes('\uFFFD'), '存在 UTF-8 解码失败字符');
  });

  // ---------- 场景 2：PDF → MD ----------
  await test('PDF → Markdown 输出为可解析文本（非二进制）', async () => {
    const res = await converter.convertFile(
      { inputPath: pdfPath, basePath: tmp, targetFormat: 'MD', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);

    const buf = fs.readFileSync(res.outputPath);
    assert.notStrictEqual(buf.subarray(0, 5).toString('latin1'), '%PDF-', '输出仍是 PDF 二进制');

    const text = buf.toString('utf8');
    assert.ok(text.startsWith('# '), 'Markdown 缺少一级标题');
    assert.ok(text.includes('Hello PDF Conversion'), '未包含原文内容');
    assert.ok(!text.includes('\uFFFD'), '存在 UTF-8 解码失败字符');
    assert.ok(!/\x00/.test(text), '输出包含 NUL 字符，说明写入了二进制');
  });

  // ---------- 场景 3：PDF → DOCX ----------
  await test('PDF → DOCX 输出合法 OOXML 归档', async () => {
    const res = await converter.convertFile(
      { inputPath: pdfPath, basePath: tmp, targetFormat: 'DOCX', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);

    const buf = fs.readFileSync(res.outputPath);
    // 1) ZIP 魔数
    assert.strictEqual(buf.subarray(0, 2).toString('latin1'), 'PK', 'DOCX 不是 ZIP 容器');
    // 2) 归档完整性
    checkZipIntegrity(buf);
    // 3) 关键 OOXML 条目
    assert.ok(buf.includes('[Content_Types].xml'), '缺少 [Content_Types].xml');
    assert.ok(buf.includes('word/document.xml'), '缺少 word/document.xml');
    // 4) 不能再是 PDF 二进制
    assert.ok(!buf.subarray(0, 5).toString('latin1').startsWith('%PDF'), 'DOCX 被写入了 PDF 二进制');
  });

  // ---------- 场景 4：PDF → HTML ----------
  await test('PDF → HTML 输出带 UTF-8 声明的网页', async () => {
    const res = await converter.convertFile(
      { inputPath: pdfPath, basePath: tmp, targetFormat: 'HTML', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);
    const html = fs.readFileSync(res.outputPath, 'utf8');
    assert.ok(/charset=["']?utf-8/i.test(html), 'HTML 缺少 UTF-8 字符集声明');
    assert.ok(html.includes('Hello PDF Conversion'), '未包含原文内容');
  });

  // ---------- 场景 5：不支持的 PDF 目标格式必须报错且不产出文件 ----------
  await test('PDF → 不支持格式 返回错误且不残留损坏文件', async () => {
    const res = await converter.convertFile(
      { inputPath: pdfPath, basePath: tmp, targetFormat: 'PNG', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, false, '不支持的目标格式却返回成功');
    assert.ok(/不支持/.test(res.error || ''), `错误信息不明确：${res.error}`);
    const badPath = path.join(tmp, 'NANConvert', '图片', 'sample.png');
    assert.ok(!fs.existsSync(badPath), '损坏文件被残留到输出目录');
  });

  // ---------- 场景 6：校验器能识别二进制/损坏输出 ----------
  await test('validateOutput 能识别伪装成 MD 的二进制文件', async () => {
    const fakeMd = path.join(tmp, 'fake.md');
    fs.writeFileSync(fakeMd, makePdfBuffer(['x']));
    const check = converter.validateOutput(fakeMd, 'md');
    assert.strictEqual(check.ok, false, '校验器未能识别 PDF 二进制写入 MD');
  });

  // ---------- 场景 7：DOCX 校验器能识别非 ZIP 内容 ----------
  await test('validateOutput 能识别伪造成 DOCX 的纯文本', async () => {
    const fakeDocx = path.join(tmp, 'fake.docx');
    fs.writeFileSync(fakeDocx, 'this is not a docx', 'utf8');
    const check = converter.validateOutput(fakeDocx, 'docx');
    assert.strictEqual(check.ok, false, '校验器未能识别非 ZIP 的 DOCX');
  });

  // ---------- 场景 8：TXT → DOCX 也必须是真实 DOCX ----------
  await test('TXT → DOCX 输出合法 OOXML 归档', async () => {
    const txtPath = path.join(tmp, 'note.txt');
    fs.writeFileSync(txtPath, 'Plain text to docx\nSecond paragraph', 'utf8');
    const res = await converter.convertFile(
      { inputPath: txtPath, basePath: tmp, targetFormat: 'DOCX', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);
    const buf = fs.readFileSync(res.outputPath);
    assert.strictEqual(buf.subarray(0, 2).toString('latin1'), 'PK', '不是 ZIP 容器');
    checkZipIntegrity(buf);
    assert.ok(buf.includes('word/document.xml'), '缺少 word/document.xml');
  });

  // ---------- 场景 9：源文件必须保持不变 ----------
  await test('转换过程不修改原始 PDF 文件', async () => {
    assert.strictEqual(fs.statSync(pdfPath).size, pdfSizeBefore, '原始 PDF 被改动');
    const head = fs.readFileSync(pdfPath).subarray(0, 5).toString('latin1');
    assert.strictEqual(head, '%PDF-', '原始 PDF 文件头被破坏');
  });

  // ---------- 场景 10：非法输入应给出明确错误 ----------
  await test('输入文件不存在时返回明确错误', async () => {
    const res = await converter.convertFile(
      { inputPath: path.join(tmp, 'nope.pdf'), basePath: tmp, targetFormat: 'MD', lang: 'zh-CN' },
      () => {}
    );
    assert.strictEqual(res.ok, false);
    assert.ok(/不存在/.test(res.error || ''), `错误信息不明确：${res.error}`);
  });

  // 汇总
  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===\n`);

  // 清理临时目录
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('测试运行异常：', err);
  process.exit(1);
});
