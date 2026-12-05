// 转换任务池：按 CPU 核心数动态管理并发工作进程
// 设计要点：
//  1. 主进程只做调度，全部耗时操作（解析/转换/写盘）在独立工作进程中执行
//  2. 池大小随 CPU 核心数自适应，并设上限，避免抢占过多资源导致系统卡顿
//  3. 支持排队、进度回传、异常捕获、随时取消（取消即终止进程并清理半成品文件）
//  4. 与具体进程实现解耦（spawnWorker 可注入），便于单元测试
const fs = require('fs');
const os = require('os');

/**
 * 依据 CPU 核心数推荐池大小
 * 规则：保留 1 个核心给主进程与 UI，最少 1 个，最多 4 个
 * （上限避免在 16/32 核机器上一次性拉起过多进程反而拖慢系统）
 */
function recommendedPoolSize() {
  const cores = (os.cpus() || []).length || 2;
  return Math.max(1, Math.min(cores - 1, 4));
}

/**
 * 单个工作进程槽位
 */
class Slot {
  constructor(worker, pool) {
    this.worker = worker;
    this.pool = pool;
    this.task = null;      // 当前执行的任务
    this.alive = true;     // 进程是否存活
    this.exited = false;   // 是否已处理过退出（防止退出事件重复处理）
    this.idleTimer = null; // 空闲回收定时器

    // 工作进程回传消息
    worker.on('message', (msg) => this.onMessage(msg));
    // 进程退出（异常崩溃或被主动终止）
    worker.on('exit', (code) => this.onExit(code));
    if (typeof worker.on === 'function') {
      worker.on('error', (err) => {
        this.pool.log('worker error: ' + (err && err.message));
        this.onExit(-1);
      });
    }
  }

  /**
   * 处理工作进程消息
   */
  onMessage(msg) {
    if (!msg) return;

    // 就绪通知（无任务归属）
    if (msg.type === 'ready') return;

    const task = this.task;
    // 忽略非当前任务的消息，避免竞态污染
    if (!task || msg.id !== task.id) return;

    if (msg.type === 'progress') {
      task.emitProgress(msg.progress);
      return;
    }

    if (msg.type === 'done') {
      this.finishTask(null, msg.result);
      return;
    }

    if (msg.type === 'error') {
      this.finishTask(new Error(msg.message || '转换失败'));
    }
  }

  /**
   * 进程退出处理（正常退出、崩溃、被取消终止都会走到这里）
   */
  onExit(code) {
    // 只处理一次，避免 exit / error 事件重复触发
    if (this.exited) return;
    this.exited = true;
    this.alive = false;
    this.clearIdleTimer();

    const task = this.task;
    if (task) {
      // 主动取消导致的退出：按取消处理，不当作异常
      if (task.cancelled) {
        this.finishTask(new Error('任务已取消'));
      } else {
        this.finishTask(new Error(`转换工作进程异常退出（code=${code}）`));
      }
    }

    this.pool.removeSlot(this);
    // 释放槽位后继续消费排队任务
    this.pool.pump();
  }

  /**
   * 结束当前任务
   * @param {Error|null} err
   * @param {Object} [result]
   */
  finishTask(err, result) {
    const task = this.task;
    if (!task) return;
    this.task = null;

    task.slot = null;

    if (err) {
      // 失败/取消统一清理半成品文件，避免损坏文件残留
      if (task.outputPath) {
        try {
          if (fs.existsSync(task.outputPath)) fs.unlinkSync(task.outputPath);
        } catch (_) {}
      }
      task.reject(err);
    } else {
      task.resolve(result);
    }

    this.pool.taskFinished(task, err ? null : this);
  }

  /**
   * 派发任务给工作进程
   */
  dispatch(task) {
    this.clearIdleTimer();
    this.task = task;
    task.slot = this;
    task.state = 'running';
    task.startedAt = Date.now();

    try {
      this.worker.postMessage({
        id: task.id,
        type: 'convert',
        payload: task.payload,
        outputPath: task.outputPath,
      });
    } catch (err) {
      this.finishTask(new Error('任务派发失败：' + ((err && err.message) || '未知错误')));
    }
  }

  /**
   * 终止工作进程（用于取消任务）
   * 注意：不在此处提前标记 alive=false，否则 onExit 会被跳过、任务永久悬空
   */
  terminate() {
    this.clearIdleTimer();
    try {
      if (typeof this.worker.kill === 'function') this.worker.kill();
    } catch (_) {}
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * 空闲后延时回收，避免进程常驻占用内存
   */
  startIdleTimer() {
    this.clearIdleTimer();
    if (!this.pool.idleTimeoutMs) return;
    this.idleTimer = setTimeout(() => {
      if (!this.task && this.alive) {
        this.terminate();
        this.pool.removeSlot(this);
      }
    }, this.pool.idleTimeoutMs);
    // 不阻止进程退出
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }
}

/**
 * 转换任务池
 */
class ConversionPool {
  /**
   * @param {Object} options
   * @param {number} [options.size] 并发上限
   * @param {Function} options.spawnWorker 创建工作进程的工厂函数
   * @param {Function} [options.resolveOutput] 输出路径解析函数
   * @param {number} [options.idleTimeoutMs] 空闲进程回收时间
   * @param {Function} [options.log]
   */
  constructor({ size, spawnWorker, resolveOutput, idleTimeoutMs = 20000, log } = {}) {
    this.size = Math.max(1, size || recommendedPoolSize());
    this.spawnWorker = spawnWorker;
    this.resolveOutput = resolveOutput || null;
    this.idleTimeoutMs = idleTimeoutMs;
    this.log = typeof log === 'function' ? log : () => {};

    this.slots = [];              // 活跃槽位
    this.queue = [];              // 排队任务
    this.tasks = new Map();       // id → task
    this.disposed = false;
  }

  /**
   * 提交转换任务
   * @param {Object} params
   * @param {string} params.id 任务唯一 id
   * @param {Object} params.payload 转换参数
   * @param {Function} [params.onProgress] 进度回调
   * @returns {Promise<Object>} 转换结果
   */
  submit({ id, payload, onProgress }) {
    if (this.disposed) {
      return Promise.reject(new Error('转换池已销毁'));
    }
    if (!id) {
      return Promise.reject(new Error('缺少任务 id'));
    }
    if (this.tasks.has(id)) {
      return Promise.reject(new Error('任务 id 重复：' + id));
    }

    // 预先解析输出路径，便于取消/失败时清理半成品
    let outputPath = payload && payload.outputPath;
    if (!outputPath && this.resolveOutput) {
      try {
        outputPath = this.resolveOutput(payload).outputPath;
      } catch (_) {
        outputPath = null;
      }
    }

    return new Promise((resolve, reject) => {
      const task = {
        id,
        payload,
        outputPath,
        onProgress,
        resolve,
        reject,
        state: 'queued',
        cancelled: false,
        slot: null,
        emitProgress: (value) => {
          if (!onProgress || task.cancelled) return;
          try {
            onProgress(value);
          } catch (_) {
            // 进度回调异常不能影响转换流程
          }
        },
      };
      this.tasks.set(id, task);
      this.queue.push(task);
      this.pump();
    });
  }

  /**
   * 取消任务：排队中直接出队；执行中终止对应进程
   * @returns {boolean} 是否命中任务
   */
  cancel(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.cancelled) return true;

    task.cancelled = true;

    if (task.state === 'queued') {
      const idx = this.queue.indexOf(task);
      if (idx >= 0) this.queue.splice(idx, 1);
      this.tasks.delete(id);
      task.reject(new Error('任务已取消'));
      return true;
    }

    // 执行中：终止工作进程，由 onExit 走取消分支
    if (task.slot) {
      task.slot.terminate();
    }
    return true;
  }

  /**
   * 调度：把排队任务派发到空闲槽位
   * 同一轮事件循环内最多新建 1 个工作进程，其余通过 setImmediate 推迟，
   * 避免瞬间连续创建多个进程造成主线程卡顿
   */
  pump() {
    if (this.disposed) return;

    let spawnedThisPass = false;

    while (this.queue.length > 0) {
      // 优先复用空闲槽位
      let slot = this.slots.find((s) => s.alive && !s.task);

      if (!slot) {
        // 未达并发上限则新建工作进程
        if (this.slots.length >= this.size) return;

        if (spawnedThisPass) {
          // 本轮已创建过进程：推迟到下一轮事件循环，让主线程喘口气
          setImmediate(() => this.pump());
          return;
        }

        slot = this.createSlot();
        if (!slot) return;
        spawnedThisPass = true;
      }

      const task = this.queue.shift();
      // 出队时已被取消则跳过
      if (task.cancelled) continue;
      slot.dispatch(task);
    }
  }

  /**
   * 预热：提前拉起工作进程
   * 逐个创建并间隔 150ms，避免一次性 fork 多个进程造成主线程卡顿
   * @returns {number} 计划创建的工作进程数
   */
  warmup() {
    if (this.disposed) return 0;
    const planned = Math.max(0, this.size - this.slots.length);
    if (planned === 0) return 0;

    const step = () => {
      if (this.disposed) return;
      if (this.slots.length >= this.size) return;
      if (!this.createSlot()) return;
      setTimeout(step, 150);
    };
    step();
    return planned;
  }

  /**
   * 创建工作进程槽位
   */
  createSlot() {
    let worker;
    try {
      worker = this.spawnWorker();
    } catch (err) {
      this.log('spawn worker failed: ' + ((err && err.message) || err));
      return null;
    }
    if (!worker) return null;

    const slot = new Slot(worker, this);
    this.slots.push(slot);
    return slot;
  }

  /**
   * 移除槽位
   */
  removeSlot(slot) {
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);
  }

  /**
   * 任务结束后的收尾与继续调度
   */
  taskFinished(task, slot) {
    this.tasks.delete(task.id);

    // 取消任务后进程已被终止，不再复用
    if (!task.cancelled && slot && slot.alive) {
      slot.startIdleTimer();
    }

    this.pump();
  }

  /**
   * 池运行状态（供调试与测试）
   */
  stats() {
    return {
      size: this.size,
      slots: this.slots.length,
      busy: this.slots.filter((s) => s.task).length,
      queued: this.queue.length,
      active: this.tasks.size,
    };
  }

  /**
   * 销毁池：取消所有任务并终止全部进程
   */
  async dispose() {
    this.disposed = true;

    // 取消排队任务
    for (const task of this.queue.slice()) {
      task.cancelled = true;
      this.tasks.delete(task.id);
      task.reject(new Error('转换池已销毁'));
    }
    this.queue.length = 0;

    // 终止运行中的任务与进程
    for (const slot of this.slots.slice()) {
      if (slot.task) {
        slot.task.cancelled = true;
      }
      slot.terminate();
    }
    this.slots.length = 0;
  }
}

module.exports = { ConversionPool, Slot, recommendedPoolSize };
