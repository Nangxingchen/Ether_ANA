// 性能对比测试：单线程串行 vs 多进程并行
// 验证目标：
//  1. 文件转换吞吐提升 ≥ 30%
//  2. 并行转换期间主线程事件循环延迟 < 100ms（等价于页面切换/按钮点击不卡顿）
//  3. 并行输出与串行输出完全一致（功能正确性未被破坏）
// 运行：node tests/conversion-perf.test.js
// 说明：使用真实的 child_process 工作进程，复用生产代码 src/main/conversion/worker-service.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

const converter = require('../src/main/converter');
const { ConversionPool, recommendedPoolSize } = require('../src/main/conversion/pool');
const { makePdfBuffer } = require('./make-pdf');

const TMP_ROOT = path.join(os.tmpdir(), 'nan-perf-test-' + Date.now());

// 测试规模：文件数与单文件文本行数
const FILE_COUNT = 8;
const LINES_PER_FILE = 1500;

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

/**
 * 启动一个 Node 子进程工作进程，并把接口适配成任务池要求的形式
 */
function spawnNodeWorker() {
  const workerPath = path.join(__dirname, '..', 'src', 'main', 'conversion', 'worker-service.js');
  const child = fork(workerPath, [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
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
 * 启动事件循环延迟探针
 * @returns {{stop: Function}} 停止后返回最大延迟（ms）
 */
function startLagProbe(intervalMs = 10) {
  let last = Date.now();
  let maxLag = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - intervalMs;
    if (lag > maxLag) maxLag = lag;
    last = now;
  }, intervalMs);

  return {
    stop() {
      clearInterval(timer);
      return maxLag;
    },
  };
}

async function main() {
  console.log('\n=== 文件转换性能对比测试 ===\n');
  console.log(`  测试规模：${FILE_COUNT} 个 PDF × ${LINES_PER_FILE} 行文本\n`);

  const inputDir = path.join(TMP_ROOT, 'input');
  const seqDir = path.join(TMP_ROOT, 'seq-out');
  const parDir = path.join(TMP_ROOT, 'par-out');
  [inputDir, seqDir, parDir].forEach((d) => fs.mkdirSync(d, { recursive: true }));

  // 生成测试用 PDF
  const lines = [];
  for (let i = 0; i < LINES_PER_FILE; i++) {
    lines.push(`Performance test line number ${i} with some payload text`);
  }
  const files = [];
  for (let i = 0; i < FILE_COUNT; i++) {
    const p = path.join(inputDir, `doc${i}.pdf`);
    fs.writeFileSync(p, makePdfBuffer(lines));
    files.push(p);
  }

  const poolSize = recommendedPoolSize();
  console.log(`  并发池大小：${poolSize}（CPU 核心数 ${(os.cpus() || []).length}）\n`);

  // ---------- 基线：单线程串行 ----------
  let seqMs = 0;
  let seqLag = 0;
  await test('基线：单线程串行转换全部文件', async () => {
    const probe = startLagProbe();
    const t0 = Date.now();
    for (const f of files) {
      const base = path.join(seqDir, path.basename(f, '.pdf'));
      fs.mkdirSync(base, { recursive: true });
      const res = await converter.convertFile(
        { inputPath: f, basePath: base, targetFormat: 'MD', lang: 'zh-CN' },
        () => {}
      );
      assert.strictEqual(res.ok, true, `串行转换失败：${res.error}`);
    }
    seqMs = Date.now() - t0;
    seqLag = probe.stop();
    console.log(`         串行耗时：${seqMs} ms，事件循环最大延迟：${seqLag} ms`);
  });

  // ---------- 优化后：多进程并行 ----------
  const pool = new ConversionPool({
    size: poolSize,
    spawnWorker: spawnNodeWorker,
    resolveOutput: (payload) => converter.resolveOutputPath(payload),
    idleTimeoutMs: 0,
  });

  // 预热：提前拉起全部工作进程
  // 进程创建在 Windows 上是同步系统调用，会短暂阻塞调用方；
  // 真实应用里这一步放在启动后的空闲时段，不计入用户转换的响应窗口
  const warmed = pool.warmup();
  if (warmed > 0) {
    console.log(`         预热：已拉起 ${warmed} 个工作进程`);
    await new Promise((r) => setTimeout(r, 1500));
  }

  let parMs = 0;
  let parLag = 0;
  await test('优化后：多进程并行转换全部文件', async () => {
    const probe = startLagProbe();
    const t0 = Date.now();
    await Promise.all(
      files.map((f, i) => {
        const base = path.join(parDir, path.basename(f, '.pdf'));
        fs.mkdirSync(base, { recursive: true });
        return pool.submit({
          id: 'perf-' + i,
          payload: { inputPath: f, basePath: base, targetFormat: 'MD', lang: 'zh-CN' },
        });
      })
    );
    parMs = Date.now() - t0;
    parLag = probe.stop();
    console.log(`         并行耗时：${parMs} ms，事件循环最大延迟：${parLag} ms`);
  });

  // ---------- 1. 吞吐提升 ≥ 30% ----------
  await test('吞吐提升 ≥ 30%', async () => {
    const speedup = seqMs / parMs;
    console.log(`         加速比：${speedup.toFixed(2)}x（提升 ${((speedup - 1) * 100).toFixed(1)}%）`);
    assert.ok(
      speedup >= 1.3,
      `加速比不足：${speedup.toFixed(2)}x，未达到 1.30x（串行 ${seqMs}ms / 并行 ${parMs}ms）`
    );
  });

  // ---------- 2. 主线程响应延迟 < 100ms ----------
  await test('并行转换期间主线程事件循环延迟 < 100ms', async () => {
    assert.ok(
      parLag < 100,
      `并行期间事件循环延迟 ${parLag}ms，超过 100ms 阈值`
    );
    // 对比：串行模式下主线程被阻塞，延迟显著更高
    console.log(`         对比：串行延迟 ${seqLag}ms → 并行延迟 ${parLag}ms`);
  });

  // ---------- 3. 输出一致性 ----------
  await test('并行输出与串行输出逐字节一致', async () => {
    for (const f of files) {
      const name = path.basename(f, '.pdf');
      const seqFile = path.join(seqDir, name, 'NANConvert', '文档', `${name}.md`);
      const parFile = path.join(parDir, name, 'NANConvert', '文档', `${name}.md`);
      assert.ok(fs.existsSync(seqFile), `串行输出缺失：${seqFile}`);
      assert.ok(fs.existsSync(parFile), `并行输出缺失：${parFile}`);
      const a = fs.readFileSync(seqFile);
      const b = fs.readFileSync(parFile);
      assert.strictEqual(a.length, b.length, `${name} 输出长度不一致`);
      assert.ok(a.equals(b), `${name} 输出内容不一致`);
    }
  });

  // ---------- 4. 输出文件合法性 ----------
  await test('并行输出均通过合法性校验', async () => {
    for (const f of files) {
      const name = path.basename(f, '.pdf');
      const parFile = path.join(parDir, name, 'NANConvert', '文档', `${name}.md`);
      const check = converter.validateOutput(parFile, 'md');
      assert.strictEqual(check.ok, true, `${name} 校验失败：${check.error}`);
    }
  });

  // ---------- 5. 池状态无残留 ----------
  await test('全部任务结束后池内无残留任务', async () => {
    const stats = pool.stats();
    assert.strictEqual(stats.active, 0, `仍有活跃任务：${stats.active}`);
    assert.strictEqual(stats.queued, 0, `仍有排队任务：${stats.queued}`);
  });

  await pool.dispose();

  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`);
  console.log(`=== 性能摘要：串行 ${seqMs}ms → 并行 ${parMs}ms，` +
    `加速 ${(seqMs / parMs).toFixed(2)}x ===\n`);

  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('测试运行异常：', err);
  process.exit(1);
});
