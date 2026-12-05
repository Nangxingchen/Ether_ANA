// 转换任务池单元测试（不依赖 Electron，使用可注入的假工作进程）
// 覆盖：并发上限、排队调度、进度回传、取消（排队/执行中）、进程崩溃、异常、重复 id、销毁
// 运行：node tests/conversion-pool.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { ConversionPool, recommendedPoolSize } = require('../src/main/conversion/pool');

const TMP_ROOT = path.join(os.tmpdir(), 'nan-pool-test-' + Date.now());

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 创建假工作进程：模拟任务执行、进度回传、被杀终止
 * @param {Object} options
 * @param {number} options.duration 单任务耗时
 * @param {number} options.progressSteps 进度回调次数
 * @param {Function} [options.failWith] 返回 Error 则任务失败
 * @param {Object} tracker 并发统计器
 */
function createFakeWorker(options, tracker) {
  const { duration = 40, progressSteps = 3, failWith = null } = options || {};
  const emitter = new EventEmitter();

  const worker = {
    killed: false,
    timers: [],
    postMessage(msg) {
      if (worker.killed) return;
      if (msg.type !== 'convert') return;

      tracker.active++;
      tracker.max = Math.max(tracker.max, tracker.active);

      const stepDelay = Math.max(1, Math.floor(duration / (progressSteps + 1)));

      // 逐步回传进度
      for (let i = 1; i <= progressSteps; i++) {
        worker.timers.push(setTimeout(() => {
          if (worker.killed) return;
          emitter.emit('message', { id: msg.id, type: 'progress', progress: Math.round((100 * i) / (progressSteps + 1)) });
        }, stepDelay * i));
      }

      // 完成 / 失败
      worker.timers.push(setTimeout(() => {
        if (worker.killed) return;
        tracker.active--;
        tracker.completed.push(msg.id);
        if (failWith) {
          emitter.emit('message', { id: msg.id, type: 'error', message: failWith(msg).message });
        } else {
          emitter.emit('message', {
            id: msg.id,
            type: 'done',
            result: { ok: true, outputPath: msg.outputPath },
          });
        }
      }, duration));
    },
    on(event, cb) {
      emitter.on(event, cb);
    },
    kill() {
      if (worker.killed) return;
      worker.killed = true;
      worker.timers.forEach((t) => clearTimeout(t));
      if (tracker.active > 0) tracker.active--;
      emitter.emit('exit', 0);
    },
    // 模拟进程异常崩溃（非主动取消）
    crash(code = 1) {
      if (worker.killed) return;
      worker.killed = true;
      worker.timers.forEach((t) => clearTimeout(t));
      if (tracker.active > 0) tracker.active--;
      emitter.emit('exit', code);
    },
  };

  return worker;
}

function makeTracker() {
  return { active: 0, max: 0, completed: [], spawned: 0 };
}

function makePool(tracker, poolOptions, workerOptions) {
  return new ConversionPool({
    size: 2,
    spawnWorker: () => {
      tracker.spawned++;
      return createFakeWorker(workerOptions, tracker);
    },
    resolveOutput: (payload) => ({ outputPath: path.join(TMP_ROOT, payload.name + '.out') }),
    idleTimeoutMs: 0,
    ...poolOptions,
  });
}

async function main() {
  console.log('\n=== 转换任务池单元测试 ===\n');
  fs.mkdirSync(TMP_ROOT, { recursive: true });

  // ---------- 1. 并发上限 ----------
  await test('并发任务数不超过池大小', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 3 }, { duration: 60 });
    const tasks = [];
    for (let i = 0; i < 9; i++) {
      tasks.push(pool.submit({ id: 'c' + i, payload: { name: 'c' + i } }));
    }
    await Promise.all(tasks);
    assert.ok(tracker.max <= 3, `并发峰值 ${tracker.max} 超过池大小 3`);
    assert.strictEqual(tracker.completed.length, 9, '任务未全部完成');
    await pool.dispose();
  });

  // ---------- 2. 排队任务全部执行 ----------
  await test('排队任务按序全部执行完成', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 20 });
    const results = await Promise.all([
      pool.submit({ id: 'q1', payload: { name: 'q1' } }),
      pool.submit({ id: 'q2', payload: { name: 'q2' } }),
      pool.submit({ id: 'q3', payload: { name: 'q3' } }),
    ]);
    assert.deepStrictEqual(results.map((r) => r.ok), [true, true, true]);
    assert.deepStrictEqual(tracker.completed, ['q1', 'q2', 'q3']);
    assert.strictEqual(tracker.spawned, 1, '串行场景不应创建多个进程');
    await pool.dispose();
  });

  // ---------- 3. 进度回调 ----------
  await test('进度回调按升序回传且不超过 100', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 40, progressSteps: 4 });
    const values = [];
    await pool.submit({
      id: 'p1',
      payload: { name: 'p1' },
      onProgress: (v) => values.push(v),
    });
    assert.ok(values.length >= 4, `进度回调次数不足：${values.length}`);
    for (let i = 1; i < values.length; i++) {
      assert.ok(values[i] >= values[i - 1], '进度出现回退');
    }
    assert.ok(Math.max(...values) <= 100, '进度超过 100');
    await pool.dispose();
  });

  // ---------- 4. 进度回调异常不影响转换 ----------
  await test('进度回调抛异常不影响任务完成', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 30 });
    const res = await pool.submit({
      id: 'p2',
      payload: { name: 'p2' },
      onProgress: () => { throw new Error('callback boom'); },
    });
    assert.strictEqual(res.ok, true);
    await pool.dispose();
  });

  // ---------- 5. 取消排队任务 ----------
  await test('取消排队中的任务：不派发且被拒绝', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 80 });

    const first = pool.submit({ id: 'r1', payload: { name: 'r1' } });
    // 提前挂接拒绝处理，避免取消瞬间产生未处理的 Promise 拒绝
    const second = pool.submit({ id: 'r2', payload: { name: 'r2' } }).then(
      () => ({ rejected: false }),
      (e) => ({ rejected: true, error: e })
    );

    // 等第一个任务真正开始执行
    await sleep(20);
    assert.strictEqual(pool.stats().queued, 1, 'r2 应处于排队状态');

    const cancelled = pool.cancel('r2');
    assert.strictEqual(cancelled, true);

    await first;
    const secondOutcome = await second;
    assert.strictEqual(secondOutcome.rejected, true, '排队任务未被取消');
    assert.ok(/已取消/.test(secondOutcome.error.message), '取消错误信息不正确');
    assert.ok(!tracker.completed.includes('r2'), '被取消的任务不应执行');
    await pool.dispose();
  });

  // ---------- 6. 取消执行中任务 + 半成品清理 ----------
  await test('取消执行中的任务：终止进程并清理半成品文件', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 2 }, { duration: 200 });

    // 预先在预期输出路径放一个"半成品"文件
    const outputPath = path.join(TMP_ROOT, 'mid.out');
    fs.writeFileSync(outputPath, 'partial-data');

    const running = pool.submit({ id: 'mid', payload: { name: 'mid' } });
    await sleep(25);
    assert.strictEqual(pool.stats().busy, 1, '任务应处于执行中');

    pool.cancel('mid');
    await assert.rejects(running, /已取消/);
    assert.ok(!fs.existsSync(outputPath), '半成品文件未被清理');
    await pool.dispose();
  });

  // ---------- 7. 工作进程崩溃 ----------
  await test('工作进程崩溃：错误被捕获且后续任务继续执行', async () => {
    const tracker = makeTracker();
    const spawned = [];
    const pool = new ConversionPool({
      size: 2,
      spawnWorker: () => {
        const w = createFakeWorker({ duration: 60 }, tracker);
        spawned.push(w);
        return w;
      },
      resolveOutput: (payload) => ({ outputPath: path.join(TMP_ROOT, payload.name + '.out') }),
      idleTimeoutMs: 0,
    });

    const first = pool.submit({ id: 'crash', payload: { name: 'crash' } });
    await sleep(15);
    assert.ok(spawned.length >= 1, '工作进程未创建');
    // 模拟进程异常退出
    spawned[0].crash(1);

    await assert.rejects(first, /异常退出/);

    // 后续任务应能由新进程接管并完成
    const ok = await pool.submit({ id: 'after', payload: { name: 'after' } });
    assert.strictEqual(ok.ok, true, '崩溃后后续任务未能完成');
    await pool.dispose();
  });

  // ---------- 8. 重复任务 id ----------
  await test('重复任务 id 被拒绝', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 30 });
    const first = pool.submit({ id: 'dup', payload: { name: 'dup' } });
    await assert.rejects(pool.submit({ id: 'dup', payload: { name: 'dup2' } }), /重复/);
    await first;
    await pool.dispose();
  });

  // ---------- 9. 缺少 id ----------
  await test('缺少任务 id 被拒绝', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 10 });
    await assert.rejects(pool.submit({ payload: { name: 'x' } }), /缺少任务 id/);
    await pool.dispose();
  });

  // ---------- 10. 销毁池 ----------
  await test('销毁池：在途与排队任务全部被拒绝', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 300 });
    const a = pool.submit({ id: 'da', payload: { name: 'da' } }).then(
      () => ({ rejected: false }), (e) => ({ rejected: true, error: e })
    );
    const b = pool.submit({ id: 'db', payload: { name: 'db' } }).then(
      () => ({ rejected: false }), (e) => ({ rejected: true, error: e })
    );
    await sleep(20);
    await pool.dispose();
    const [ra, rb] = await Promise.all([a, b]);
    assert.strictEqual(ra.rejected, true, '在途任务未被拒绝');
    assert.strictEqual(rb.rejected, true, '排队任务未被拒绝');
    assert.strictEqual(pool.stats().active, 0, '销毁后仍有活跃任务');
  });

  // ---------- 11. 销毁后提交 ----------
  await test('销毁后提交任务被拒绝', async () => {
    const tracker = makeTracker();
    const pool = makePool(tracker, { size: 1 }, { duration: 10 });
    await pool.dispose();
    await assert.rejects(pool.submit({ id: 'late', payload: { name: 'late' } }), /已销毁/);
  });

  // ---------- 12. 推荐池大小 ----------
  await test('推荐池大小在 1-4 之间且随核心数变化', async () => {
    const size = recommendedPoolSize();
    assert.ok(size >= 1 && size <= 4, `池大小越界：${size}`);
    const cores = (os.cpus() || []).length;
    if (cores > 2) {
      assert.ok(size <= cores - 1, '未给主进程保留核心');
    }
  });

  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===\n`);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('测试运行异常：', err);
  process.exit(1);
});
