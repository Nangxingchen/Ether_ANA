// 工作进程工厂：用 Electron utilityProcess 启动独立转换进程
// utilityProcess 是 Electron 官方推荐的重计算承载方式：
//  - 独立 V8 实例与事件循环，主进程零阻塞
//  - 崩溃隔离，单个任务异常不会拖垮整个应用
//  - 与 asar 打包天然兼容
const { utilityProcess } = require('electron');
const path = require('path');

/**
 * 创建一个转换工作进程
 * @returns {import('electron').UtilityProcess}
 */
function spawnConversionWorker() {
  const workerPath = path.join(__dirname, 'worker-service.js');

  const child = utilityProcess.fork(workerPath, [], {
    serviceName: 'NAN-Conversion-Worker',
    // 关闭多余的标准输出，减少 IPC 噪音
    stdio: 'ignore',
  });

  return child;
}

module.exports = { spawnConversionWorker };
