// 转换工作进程入口
// 生产环境：由 Electron utilityProcess 启动，通过 process.parentPort 通信
// 测试环境：由 child_process.fork 启动，通过 process.send / process.on('message') 通信
// 两种传输方式共用同一套转换逻辑，保证测试与生产行为一致
const converter = require('../converter');

/**
 * 建立与主进程的消息通道
 * @returns {{post: Function, on: Function}|null}
 */
function createTransport() {
  // Electron utilityProcess
  if (process.parentPort) {
    return {
      post: (message) => process.parentPort.postMessage(message),
      on: (cb) => process.parentPort.on('message', (event) => cb(event && event.data)),
    };
  }
  // Node 子进程（测试用）
  if (typeof process.send === 'function') {
    return {
      post: (message) => process.send(message),
      on: (cb) => process.on('message', (message) => cb(message)),
    };
  }
  return null;
}

const transport = createTransport();

// 当前正在执行的任务 id（用于忽略过期消息）
let currentTaskId = null;

/**
 * 处理单个转换任务
 */
async function handleTask(msg) {
  const { id, payload, outputPath } = msg;
  currentTaskId = id;

  try {
    const result = await converter.convertFile(
      { ...payload, outputPath },
      (progress) => {
        // 任务已被替换/取消时不再回传，避免脏数据
        if (currentTaskId !== id) return;
        transport.post({ id, type: 'progress', progress });
      }
    );
    if (currentTaskId === id) {
      transport.post({ id, type: 'done', result });
    }
  } catch (err) {
    if (currentTaskId === id) {
      transport.post({ id, type: 'error', message: (err && err.message) || '转换失败' });
    }
  } finally {
    if (currentTaskId === id) currentTaskId = null;
  }
}

if (transport) {
  // 监听主进程下发的任务
  transport.on((msg) => {
    if (!msg || msg.type !== 'convert') return;
    handleTask(msg);
  });

  // 通知主进程工作进程已就绪，缩短首个任务的等待时间
  transport.post({ type: 'ready' });
}

// 兜底：未捕获异常也要回传，避免任务悬空
process.on('uncaughtException', (err) => {
  if (transport) {
    transport.post({ id: currentTaskId, type: 'error', message: (err && err.message) || '工作进程异常' });
  }
  process.exit(1);
});
