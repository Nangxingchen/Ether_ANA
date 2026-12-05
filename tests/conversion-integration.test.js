// 集成测试：真实工作进程 + 转换任务池
// 覆盖场景：
//  1. 真实工作进程完成转换（进度回调、输出合法性）
//  2. 页面切换中断：执行中取消 → 进程被终止、半成品被清理
//  3. 取消后池仍可继续处理新任务
//  4. 工作进程崩溃 → 异常被捕获、池自动补位
//  5. 异常输入（文件不存在）→ 明确错误且无残留
// 运行：node tests/conversion-integration.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const converter = require('../src/main/converter');
const { ConversionPool } = require('../src/main/conversion/pool');
const { makePdfBuffer } = require('./make-pdf');

const TMP_ROOT = path.join(os.tmpdir(), 'nan-integration-test-' + Date.now());

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.message}`);
  }
}

// 记录本测试创建的所有子进程，便于模拟崩溃
const children = [];

/**
 * 启动真实 Node 工作进程，并把接口适配成任务池要求的形式
 */
function spawnNodeWorker() {
  const workerPath = path.join(__dirname, '..', 'src', 'main', 'conversion', 'worker-service.js');
  const child = fork(workerPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  children.push(child);
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    on(event, cb) {
      if (event === 'message') child.on('message', cb);
      else if (event === 'exit') child.on('exit', (code) => cb(code));
      else if (event === 'error') child.on('error', cb);
    },
    kill: () => child.kill(),
  };
}

/**
 * 生成测试 PDF（行数适中，保证单次转换足够快）
 */
function createPdf(dir, name, lines = 400) {
  const text = [];
  for (let i = 0; i < lines; i++) {
    text.push(`Integration test line ${i} for ${name}`);
  }
  const p = path.join(dir, name + '.pdf');
  fs.writeFileSync(p, makePdfBuffer(text));
  return p;
}

/**
 * 创建池化任务并挂接结果，避免 Promise 在断言前处于未处理状态
 */
function track(promise) {
  return promise.then(
    (value) => ({ rejected: false, value }),
    (error) => ({ rejected: true, error })
  );
}

async function main() {
  console.log('\n=== 转换模块集成测试（真实工作进程） ===\n');

  const inputDir = path.join(TMP_ROOT, 'input');
  const outRoot = path.join(TMP_ROOT, 'out');
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(outRoot, { recursive: true });

  const pool = new ConversionPool({
    size: 2,
    spawnWorker: spawnNodeWorker,
    resolveOutput: (payload) => converter.resolveOutputPath(payload),
    idleTimeoutMs: 0,
  });

  // ---------- 1. 成功转换 ----------
  await test('真实工作进程：PDF → MD 转换成功且输出合法', async () => {
    const pdf = createPdf(inputDir, 'ok');
    const base = path.join(outRoot, 'ok');
    fs.mkdirSync(base, { recursive: true });

    const progress = [];
    const res = await pool.submit({
      id: 'it-ok',
      payload: { inputPath: pdf, basePath: base, targetFormat: 'MD', lang: 'zh-CN' },
      onProgress: (v) => progress.push(v),
    });

    assert.strictEqual(res.ok, true, `转换失败：${res.error}`);
    assert.ok(fs.existsSync(res.outputPath), '输出文件不存在');
    const check = converter.validateOutput(res.outputPath, 'md');
    assert.strictEqual(check.ok, true, `校验失败：${check.error}`);
    assert.ok(progress.length > 0, '未收到进度回调');
    assert.strictEqual(progress[progress.length - 1], 100, '进度未到 100');
  });

  // ---------- 2. 页面切换中断 ----------
  await test('页面切换中断：执行中取消 → 进程终止且半成品被清理', async () => {
    const pdf = createPdf(inputDir, 'cancel');
    const base = path.join(outRoot, 'cancel');
    fs.mkdirSync(base, { recursive: true });
    const payload = { inputPath: pdf, basePath: base, targetFormat: 'MD', lang: 'zh-CN' };
    const expected = converter.resolveOutputPath(payload).outputPath;

    const pending = track(pool.submit({ id: 'it-cancel', payload }));
    // 模拟用户点击“切换页面”：立即取消在途任务
    const hit = pool.cancel('it-cancel');
    const result = await pending;

    assert.strictEqual(hit, true, '取消未命中任务');
    assert.strictEqual(result.rejected, true, '取消后任务应被拒绝');
    assert.ok(/取消/.test(result.error.message), `错误信息不符：${result.error.message}`);
    assert.strictEqual(fs.existsSync(expected), false, '存在残留半成品文件');
    assert.strictEqual(pool.stats().queued, 0, '排队任务未清理');
  });

  // ---------- 3. 取消后继续可用 ----------
  await test('取消后池仍可继续处理新任务', async () => {
    const pdf = createPdf(inputDir, 'after-cancel');
    const base = path.join(outRoot, 'after-cancel');
    fs.mkdirSync(base, { recursive: true });
    const res = await pool.submit({
      id: 'it-after-cancel',
      payload: { inputPath: pdf, basePath: base, targetFormat: 'TXT', lang: 'zh-CN' },
    });
    assert.strictEqual(res.ok, true, `取消后新任务失败：${res.error}`);
    assert.ok(fs.existsSync(res.outputPath), '新任务输出缺失');
  });

  // ---------- 4. 工作进程崩溃 ----------
  await test('工作进程崩溃：错误被捕获且后续任务正常完成', async () => {
    // 独立池（size=1），确保能精确命中断言的工作进程
    const crashPool = new ConversionPool({
      size: 1,
      spawnWorker: spawnNodeWorker,
      resolveOutput: (payload) => converter.resolveOutputPath(payload),
      idleTimeoutMs: 0,
    });
    try {
      const pdf = createPdf(inputDir, 'crash', 6000);
      const base = path.join(outRoot, 'crash');
      fs.mkdirSync(base, { recursive: true });

      const before = children.length;
      const pending = track(
        crashPool.submit({
          id: 'it-crash',
          payload: { inputPath: pdf, basePath: base, targetFormat: 'MD', lang: 'zh-CN' },
        })
      );

      // 强制杀掉正在执行的工作进程，模拟崩溃
      await new Promise((r) => setTimeout(r, 30));
      const running = children.slice(before).find((c) => c.exitCode === null);
      assert.ok(running, '未找到运行中的工作进程');
      running.kill('SIGKILL');

      const result = await pending;
      assert.strictEqual(result.rejected, true, '崩溃后任务应被拒绝');
      assert.ok(/异常退出/.test(result.error.message), `错误信息不符：${result.error.message}`);

      // 池自动补位，后续任务仍能完成
      const res = await crashPool.submit({
        id: 'it-after-crash',
        payload: { inputPath: pdf, basePath: base, targetFormat: 'TXT', lang: 'zh-CN' },
      });
      assert.strictEqual(res.ok, true, `崩溃后新任务失败：${res.error}`);
    } finally {
      await crashPool.dispose();
    }
  });

  // ---------- 5. 异常输入 ----------
  await test('输入文件不存在：返回明确错误且无残留文件', async () => {
    const base = path.join(outRoot, 'missing');
    fs.mkdirSync(base, { recursive: true });
    const payload = {
      inputPath: path.join(inputDir, 'missing.pdf'),
      basePath: base,
      targetFormat: 'MD',
      lang: 'zh-CN',
    };
    const expected = converter.resolveOutputPath(payload).outputPath;

    const result = await track(pool.submit({ id: 'it-missing', payload }));
    // 转换器对缺失输入返回 { ok:false, error }，而不是抛异常
    assert.strictEqual(result.rejected, false, `不应抛异常：${result.rejected ? result.error.message : ''}`);
    assert.strictEqual(result.value.ok, false, '缺失输入应返回失败结果');
    assert.ok(result.value.error, '缺失输入应返回错误信息');
    assert.strictEqual(fs.existsSync(expected), false, '错误场景残留输出文件');
  });

  // ---------- 6. 池状态干净 ----------
  await test('全部任务结束后池内无残留任务', async () => {
    const stats = pool.stats();
    assert.strictEqual(stats.active, 0, `仍有活跃任务：${stats.active}`);
    assert.strictEqual(stats.queued, 0, `仍有排队任务：${stats.queued}`);
    assert.strictEqual(stats.busy, 0, `仍有忙碌槽位：${stats.busy}`);
  });

  await pool.dispose();
  children.forEach((c) => {
    try { if (c.exitCode === null) c.kill('SIGKILL'); } catch (_) {}
  });

  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===\n`);

  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('测试运行异常：', err);
  process.exit(1);
});
