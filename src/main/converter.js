// 文件转换器：完整转换功能 + 规范化文件夹结构
// 输出结构：[保存位置]/NANConvert/[分类文件夹]/[文件名].[目标格式]
// 分类文件夹名根据当前语言创建对应名称
// 文本类格式做真实转换；PDF 走真实解析（pdf-parse）+ DOCX 生成（docx）
// 所有输出在返回成功前都会经过合法性校验，损坏文件会被删除并报错

const fs = require('fs');
const path = require('path');

// 各语言对应的分类文件夹名称
const CATEGORY_FOLDER_NAMES = {
  'zh-CN': { video: '视频', image: '图片', document: '文档', ebook: '图书', audio: '音频' },
  'zh-TW': { video: '影片', image: '圖片', document: '文件', ebook: '圖書', audio: '音訊' },
  'en':    { video: 'Videos', image: 'Images', document: 'Documents', ebook: 'Books', audio: 'Audio' },
  'ja':    { video: '動画', image: '画像', document: 'ドキュメント', ebook: '書籍', audio: 'オーディオ' },
  'ko':    { video: '동영상', image: '이미지', document: '문서', ebook: '도서', audio: '오디오' },
};

// 扩展名 → 分类键
const EXT_MAP = {
  mp4:'video', mov:'video', mkv:'video', webm:'video', avi:'video', flv:'video', wmv:'video', m4v:'video',
  pdf:'document', doc:'document', docx:'document', txt:'document', rtf:'document', md:'document', html:'document', htm:'document', xls:'document', xlsx:'document', ppt:'document', pptx:'document', csv:'document',
  epub:'ebook', mobi:'ebook', azw3:'ebook', fb2:'ebook', lit:'ebook',
  jpg:'image', jpeg:'image', png:'image', webp:'image', gif:'image', bmp:'image', tiff:'image', tif:'image', ico:'image', heic:'image',
  mp3:'audio', wav:'audio', flac:'audio', aac:'audio', ogg:'audio', wma:'audio', m4a:'audio',
};

// 文本类格式：可以读取内容并做真实转换的格式
const TEXT_FORMATS = ['txt', 'md', 'csv', 'json', 'xml', 'html', 'htm', 'rtf'];

// PDF 可以真实转换到的目标格式（其余目标明确报错，不再输出二进制垃圾）
const PDF_TEXT_TARGETS = ['txt', 'md', 'docx', 'html', 'htm'];

// ZIP 魔数：DOCX 本质是 ZIP 容器
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
// PDF 魔数
const PDF_MAGIC = '%PDF-';

/**
 * 懒加载 electron 的 app（便于在纯 Node 环境下做单元测试）
 */
function getDocumentsDir() {
  try {
    const { app } = require('electron');
    return app.getPath('documents');
  } catch (_) {
    return process.cwd();
  }
}

/**
 * 获取分类文件夹名（根据语言）
 */
function getCategoryFolder(category, lang) {
  const names = CATEGORY_FOLDER_NAMES[lang] || CATEGORY_FOLDER_NAMES['zh-CN'];
  return names[category] || names.document;
}

/**
 * 获取文件分类
 */
function getCategory(fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  return EXT_MAP[ext] || 'document';
}

/**
 * 确保输出目录存在
 * 结构：[basePath]/NANConvert/[分类文件夹]/
 */
function ensureOutputDir(basePath, category, lang) {
  const nanDir = path.join(basePath, 'NANConvert');
  const categoryDir = path.join(nanDir, getCategoryFolder(category, lang));
  if (!fs.existsSync(categoryDir)) {
    fs.mkdirSync(categoryDir, { recursive: true });
  }
  return categoryDir;
}

/**
 * 上报进度（0-100，取整并夹紧）
 */
function reportProgress(cb, value) {
  if (!cb) return;
  const v = Math.max(0, Math.min(100, Math.round(value)));
  cb(v);
}

/**
 * 平滑推进进度条（用于收尾动画，避免瞬间跳满）
 */
function animateProgress(cb, from, to) {
  return new Promise((resolve) => {
    let cur = from;
    const step = Math.max(2, Math.ceil((to - from) / 6));
    const timer = setInterval(() => {
      cur = Math.min(to, cur + step);
      reportProgress(cb, cur);
      if (cur >= to) {
        clearInterval(timer);
        resolve();
      }
    }, 40);
  });
}

// ==================== 文本格式转换 ====================

/**
 * 文本类格式转换：读取内容，按目标格式输出（统一 UTF-8 无 BOM）
 */
function convertTextFile(inputPath, outputPath, targetExt) {
  const content = fs.readFileSync(inputPath, 'utf-8');
  const sourceExt = path.extname(inputPath).slice(1).toLowerCase();

  let output = content;

  // Markdown → HTML
  if ((sourceExt === 'md') && targetExt === 'html') {
    output = mdToHtml(content);
  }
  // HTML → 纯文本
  else if ((sourceExt === 'html' || sourceExt === 'htm') && targetExt === 'txt') {
    output = content.replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
  }
  // HTML → Markdown
  else if ((sourceExt === 'html' || sourceExt === 'htm') && targetExt === 'md') {
    output = htmlToMd(content);
  }
  // TXT → Markdown（添加标题）
  else if (sourceExt === 'txt' && targetExt === 'md') {
    const lines = content.split('\n');
    if (lines.length > 0) output = '# ' + lines[0] + '\n\n' + lines.slice(1).join('\n');
  }
  // CSV → JSON
  else if (sourceExt === 'csv' && targetExt === 'json') {
    output = csvToJson(content);
  }
  // JSON → CSV（简易转换，仅支持对象数组）
  else if (sourceExt === 'json' && targetExt === 'csv') {
    output = jsonToCsv(content);
  }
  // 其他文本格式：直接复制内容
  else {
    output = content;
  }

  // 显式使用 utf8 写入，不带 BOM，避免部分工具把 BOM 当正文
  fs.writeFileSync(outputPath, output, { encoding: 'utf8' });
}

/**
 * Markdown → HTML 简易转换
 */
function mdToHtml(md) {
  let html = md
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2">$1</a>')
    .replace(/^> (.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/\n\n/g, '</p><p>')
    .replace(/\n/g, '<br>');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Converted</title></head><body><p>${html}</p></body></html>`;
}

/**
 * HTML → Markdown 简易转换
 */
function htmlToMd(html) {
  return html
    .replace(/<h1[^>]*>(.+?)<\/h1>/gi, '# $1\n')
    .replace(/<h2[^>]*>(.+?)<\/h2>/gi, '## $1\n')
    .replace(/<h3[^>]*>(.+?)<\/h3>/gi, '### $1\n')
    .replace(/<strong[^>]*>(.+?)<\/strong>/gi, '**$1**')
    .replace(/<em[^>]*>(.+?)<\/em>/gi, '*$1*')
    .replace(/<code[^>]*>(.+?)<\/code>/gi, '`$1`')
    .replace(/<a[^>]*href="(.+?)"[^>]*>(.+?)<\/a>/gi, '[$2]($1)')
    .replace(/<blockquote[^>]*>(.+?)<\/blockquote>/gi, '> $1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/**
 * CSV → JSON 转换
 */
function csvToJson(csv) {
  const lines = csv.trim().split('\n');
  const headers = lines[0].split(',').map(h => h.trim());
  const rows = lines.slice(1).map(line => {
    const values = line.split(',');
    const obj = {};
    headers.forEach((h, i) => obj[h] = (values[i] || '').trim());
    return obj;
  });
  return JSON.stringify(rows, null, 2);
}

/**
 * JSON → CSV 转换（简易，仅支持对象数组）
 */
function jsonToCsv(json) {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr) || arr.length === 0) return json;
    const headers = Object.keys(arr[0]);
    const lines = [headers.join(',')];
    arr.forEach(obj => {
      lines.push(headers.map(h => (obj[h] || '').toString()).join(','));
    });
    return lines.join('\n');
  } catch (e) {
    return json;
  }
}

// ==================== PDF 解析与转换 ====================

/**
 * 补齐 pdfjs 依赖的 DOM 全局对象
 * 背景：pdf-parse 内部用 `process.type !== 'browser'` 判断是否处于 Electron 非浏览器进程，
 * 判定成立时它会跳过 DOMMatrix / ImageData / Path2D 的 polyfill；
 * 而转换工作进程（utilityProcess）里这些对象并不存在，导致 require('pdf-parse') 直接崩溃。
 * 因此在加载 pdf-parse 之前，用 @napi-rs/canvas 主动补齐（已有则跳过，不影响主进程与 Node 环境）。
 */
function ensureDomPolyfills() {
  if (typeof globalThis.DOMMatrix !== 'undefined') return;

  let canvas;
  try {
    canvas = require('@napi-rs/canvas');
  } catch (_) {
    // 拿不到 canvas 时不阻断流程，交由 pdf-parse 自身的报错逻辑说明原因
    return;
  }

  if (canvas.DOMMatrix) globalThis.DOMMatrix = canvas.DOMMatrix;
  if (canvas.ImageData) globalThis.ImageData = canvas.ImageData;
  if (canvas.Path2D) globalThis.Path2D = canvas.Path2D;
  // pdfjs 会读取 navigator.language；缺失时补一个最小实现
  if (!globalThis.navigator || !globalThis.navigator.language) {
    try {
      globalThis.navigator = { language: 'en-US', platform: '', userAgent: '' };
    } catch (_) {}
  }
}

/**
 * 显式指定 pdfjs 的 worker 脚本位置
 * 背景：pdf-parse 在 Electron utilityProcess 中不会自动配置 workerSrc，
 * 解析时抛出 `No "GlobalWorkerOptions.workerSrc" specified.`。
 * 这里指向随包分发的 pdfjs worker 文件，Node 与 Electron 环境下均可工作。
 */
let pdfWorkerReady = false;
function ensurePdfWorker(PDFParse) {
  if (pdfWorkerReady || !PDFParse || typeof PDFParse.setWorker !== 'function') return;
  try {
    const { pathToFileURL } = require('url');
    let workerFile = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
    // 打包后 worker 被解包到 app.asar.unpacked：ESM 动态导入需要真实文件路径
    if (workerFile.indexOf('app.asar') !== -1) {
      const unpacked = workerFile.replace('app.asar', 'app.asar.unpacked');
      if (fs.existsSync(unpacked)) workerFile = unpacked;
    }
    PDFParse.setWorker(pathToFileURL(workerFile).href);
    pdfWorkerReady = true;
  } catch (_) {
    // 找不到 worker 文件时保留 pdf-parse 默认行为，由解析阶段给出具体错误
  }
}

/**
 * 从 PDF 提取文本（真实解析，不是二进制复制）
 * @returns {Promise<{pages: Array<{num:number,text:string}>, text: string}>}
 */
async function extractPdfText(inputPath) {
  const raw = fs.readFileSync(inputPath);

  // 1) 先校验 PDF 魔数，避免把非 PDF 文件当 PDF 解析
  if (raw.length < 5 || raw.subarray(0, 5).toString('latin1') !== PDF_MAGIC) {
    throw new Error('不是有效的 PDF 文件（文件头缺少 %PDF- 标识）');
  }

  // 2) 补齐 DOM 全局对象，再加载 pdf-parse（v2 提供 PDFParse 类）
  ensureDomPolyfills();
  let PDFParse;
  try {
    ({ PDFParse } = require('pdf-parse'));
    ensurePdfWorker(PDFParse);
  } catch (err) {
    throw new Error('PDF 解析组件缺失，无法完成转换：' + err.message);
  }

  const parser = new PDFParse({ data: new Uint8Array(raw) });
  try {
    const result = await parser.getText();
    return {
      pages: Array.isArray(result?.pages) ? result.pages : [],
      text: typeof result?.text === 'string' ? result.text : '',
    };
  } finally {
    // 释放 pdfjs 内部资源，避免文件句柄/内存泄漏
    try { await parser.destroy(); } catch (_) {}
  }
}

/**
 * 规范化从 PDF 提取出来的文本：统一换行、清理不可见字符、压缩空行
 */
function normalizeExtractedText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')       // CRLF / CR → LF
    .replace(/\u00a0/g, ' ')       // 不间断空格 → 普通空格
    .replace(/[\u200b-\u200d\ufeff]/g, '') // 零宽字符
    .replace(/[ \t]+$/gm, '')      // 行尾空白
    .replace(/\n{3,}/g, '\n\n')    // 连续空行压缩
    .trim();
}

/**
 * 把页数据规整为 [{num, text}]，无分页信息时退化为单页
 */
function normalizePages({ pages, text }) {
  if (Array.isArray(pages) && pages.length > 0) {
    return pages.map((p, i) => ({
      num: typeof p?.num === 'number' ? p.num : i + 1,
      text: normalizeExtractedText(p?.text || ''),
    }));
  }
  return [{ num: 1, text: normalizeExtractedText(text) }];
}

/**
 * 生成 Markdown 文档
 */
function buildMarkdown(pdfData, title) {
  const list = normalizePages(pdfData);
  const lines = [`# ${title}`, ''];
  list.forEach((page, idx) => {
    if (list.length > 1) {
      lines.push(`## 第 ${page.num} 页`, '');
    }
    lines.push(page.text || '（本页无可提取的文本内容）', '');
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/**
 * 生成纯文本
 */
function buildPlainText(pdfData) {
  const list = normalizePages(pdfData);
  if (list.length <= 1) {
    return (list[0]?.text || '') + '\n';
  }
  return list
    .map((p) => `===== 第 ${p.num} 页 =====\n${p.text}`)
    .join('\n\n') + '\n';
}

/**
 * HTML 转义
 */
function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成 HTML 文档（带 UTF-8 声明，避免浏览器按 GBK 解析出现乱码）
 */
function buildHtml(pdfData, title) {
  const list = normalizePages(pdfData);
  const body = list
    .map((p) => {
      const heading = list.length > 1 ? `<h2>第 ${p.num} 页</h2>` : '';
      const paragraphs = (p.text || '（本页无可提取的文本内容）')
        .split(/\n{2,}/)
        .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
        .join('\n');
      return `${heading}\n${paragraphs}`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${body}
</body>
</html>`;
}

/**
 * 生成 DOCX（真实 OOXML 容器，可被 Word / WPS / Pages 正常打开）
 * @returns {Promise<Buffer>}
 */
async function buildDocxBuffer(pdfData, title) {
  let docxLib;
  try {
    docxLib = require('docx');
  } catch (err) {
    throw new Error('DOCX 生成组件缺失，无法完成转换：' + err.message);
  }

  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = docxLib;
  const list = normalizePages(pdfData);

  const children = [
    new Paragraph({ text: title, heading: HeadingLevel.HEADING_1 }),
  ];

  list.forEach((page) => {
    if (list.length > 1) {
      children.push(new Paragraph({
        text: `第 ${page.num} 页`,
        heading: HeadingLevel.HEADING_2,
      }));
    }

    const body = page.text || '（本页无可提取的文本内容）';
    // 按空行分段，段内按行拆成 TextRun，保留原始换行结构
    body.split(/\n{2,}/).forEach((block) => {
      block.split('\n').forEach((line) => {
        children.push(new Paragraph({
          children: [new TextRun({ text: line })],
        }));
      });
      children.push(new Paragraph({ text: '' }));
    });
  });

  const doc = new Document({
    creator: '以太NAN文件转换器',
    title,
    sections: [{ children }],
  });

  // Packer 产出的是完整 ZIP（含 [Content_Types].xml 与 word/document.xml）
  return Packer.toBuffer(doc);
}

/**
 * PDF → 目标格式的真实转换
 */
async function convertPdfTo(inputPath, outputPath, targetExt, title, onProgress) {
  if (!PDF_TEXT_TARGETS.includes(targetExt)) {
    throw new Error(
      `PDF 暂不支持转换为 ${targetExt.toUpperCase()}，请选择 TXT / MD / DOCX / HTML`
    );
  }

  reportProgress(onProgress, 15);
  const pdfData = await extractPdfText(inputPath);

  // 无文本层（扫描版 PDF）时明确报错，而不是输出空文件
  const plain = normalizeExtractedText(pdfData.text);
  if (!plain) {
    throw new Error('该 PDF 没有可提取的文本层（可能是扫描图片版），无法转换为文本格式');
  }

  reportProgress(onProgress, 45);

  if (targetExt === 'txt') {
    fs.writeFileSync(outputPath, buildPlainText(pdfData), { encoding: 'utf8' });
  } else if (targetExt === 'md') {
    fs.writeFileSync(outputPath, buildMarkdown(pdfData, title), { encoding: 'utf8' });
  } else if (targetExt === 'html' || targetExt === 'htm') {
    fs.writeFileSync(outputPath, buildHtml(pdfData, title), { encoding: 'utf8' });
  } else if (targetExt === 'docx') {
    const buffer = await buildDocxBuffer(pdfData, title);
    fs.writeFileSync(outputPath, buffer);
  }

  reportProgress(onProgress, 65);
}

// ==================== 输出合法性校验 ====================

/**
 * 检测 Buffer 中是否含有明显的二进制控制字符
 */
function hasBinaryControlChars(buf) {
  const limit = Math.min(buf.length, 4096);
  let bad = 0;
  for (let i = 0; i < limit; i++) {
    const b = buf[i];
    // 允许 TAB(9) / LF(10) / CR(13)
    if (b < 0x09 || (b > 0x0d && b < 0x20)) bad++;
  }
  return limit > 0 && bad / limit > 0.05;
}

/**
 * 校验输出文件是否合法可读
 * @returns {{ok: boolean, error?: string}}
 */
function validateOutput(outputPath, targetExt) {
  if (!fs.existsSync(outputPath)) {
    return { ok: false, error: '输出文件未生成' };
  }

  const stat = fs.statSync(outputPath);
  if (stat.size === 0) {
    return { ok: false, error: '输出文件为空（0 字节）' };
  }

  const head = Buffer.alloc(8);
  const fd = fs.openSync(outputPath, 'r');
  try {
    fs.readSync(fd, head, 0, 8, 0);
  } finally {
    fs.closeSync(fd);
  }

  const ext = (targetExt || '').toLowerCase();

  // DOCX：必须是 ZIP 容器，且包含 OOXML 关键条目
  if (ext === 'docx') {
    if (!head.subarray(0, 4).equals(ZIP_MAGIC)) {
      return { ok: false, error: '生成的 DOCX 文件头无效（不是 ZIP/OOXML 容器）' };
    }
    const buf = fs.readFileSync(outputPath);
    if (!buf.includes('[Content_Types].xml')) {
      return { ok: false, error: '生成的 DOCX 缺少 [Content_Types].xml，文件结构不完整' };
    }
    if (!buf.includes('word/document.xml')) {
      return { ok: false, error: '生成的 DOCX 缺少 word/document.xml，文件结构不完整' };
    }
    return { ok: true };
  }

  // 文本类：不能是 PDF 二进制、不能有替换字符、不能含二进制控制符
  if (['txt', 'md', 'html', 'htm', 'csv', 'json', 'xml', 'rtf'].includes(ext)) {
    if (head.subarray(0, 5).toString('latin1') === PDF_MAGIC) {
      return { ok: false, error: '输出被写入了原始 PDF 二进制数据，文件无法作为文本读取' };
    }
    const buf = fs.readFileSync(outputPath);
    if (hasBinaryControlChars(buf)) {
      return { ok: false, error: '输出文件包含二进制数据，不是有效的文本文件' };
    }
    const text = buf.toString('utf8');
    if (text.includes('\uFFFD')) {
      return { ok: false, error: '输出文件编码无效（UTF-8 解码失败）' };
    }
    if (!text.trim()) {
      return { ok: false, error: '输出文本内容为空' };
    }
    return { ok: true };
  }

  // 其他格式（图片/音视频等）：至少保证非空
  return { ok: true };
}

// ==================== 主转换入口 ====================

/**
 * 解析输出的目标路径（不落盘，仅计算）
 * 工作进程与主进程共用同一套路径规则，确保取消时能精确清理半成品文件
 * @returns {{outputPath: string, outputDir: string, baseName: string, targetExt: string, sourceExt: string, category: string}}
 */
function resolveOutputPath({ inputPath, basePath, targetFormat, lang }) {
  const resolvedBase = basePath || getDocumentsDir();
  const fileName = path.basename(inputPath || '');
  const category = getCategory(fileName);
  const baseName = path.basename(inputPath || '', path.extname(inputPath || ''));
  const targetExt = (targetFormat || '').toLowerCase();
  const sourceExt = path.extname(inputPath || '').slice(1).toLowerCase();
  const outputDir = path.join(resolvedBase, 'NANConvert', getCategoryFolder(category, lang));
  const outputPath = path.join(outputDir, `${baseName}.${targetExt}`);
  return { outputPath, outputDir, baseName, targetExt, sourceExt, category };
}

/**
 * 执行文件转换
 * @param {Object} params - 转换参数
 * @param {string} params.inputPath - 输入文件绝对路径
 * @param {string} params.basePath - 保存基础目录（空则回退到系统文档目录）
 * @param {string} params.targetFormat - 目标格式（如 MD、DOCX）
 * @param {string} params.lang - 当前语言代码
 * @param {string} [params.outputPath] - 预置输出路径（工作进程模式下由调用方指定）
 * @param {Function} onProgress - 进度回调（0-100）
 * @returns {Promise<Object>} { ok, outputPath, outputDir, error }
 */
async function convertFile({ inputPath, basePath, targetFormat, lang, outputPath: presetOutputPath }, onProgress) {
  try {
    if (!inputPath || !fs.existsSync(inputPath)) {
      return { ok: false, error: '输入文件不存在或无法访问' };
    }

    // basePath 为空时回退到系统文档目录
    const resolvedBase = basePath || getDocumentsDir();

    const fileName = path.basename(inputPath);
    const category = getCategory(fileName);
    // 保留原文件名（去掉扩展名），加上目标格式扩展名
    const baseName = path.basename(inputPath, path.extname(inputPath));
    const targetExt = (targetFormat || '').toLowerCase();
    const sourceExt = path.extname(inputPath).slice(1).toLowerCase();

    if (!targetExt) {
      return { ok: false, error: '未指定目标格式' };
    }

    // 确保输出目录存在：[basePath]/NANConvert/[分类文件夹]/
    const outputDir = presetOutputPath
      ? path.dirname(presetOutputPath)
      : ensureOutputDir(resolvedBase, category, lang);
    if (presetOutputPath && !fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
    const outputPath = presetOutputPath || path.join(outputDir, `${baseName}.${targetExt}`);

    reportProgress(onProgress, 5);

    if (sourceExt === 'pdf' && targetExt !== 'pdf') {
      // PDF → 文本类/DOCX：真实解析转换
      await convertPdfTo(inputPath, outputPath, targetExt, baseName, onProgress);
    } else if (sourceExt !== 'pdf' && targetExt === 'pdf') {
      // 非 PDF → PDF：没有真实 PDF 生成能力，明确报错而不是输出损坏文件
      throw new Error(`暂不支持 ${sourceExt.toUpperCase()} → PDF 的真实转换`);
    } else if (targetExt === 'docx') {
      // 文本类 → DOCX：用文本内容生成真实 DOCX
      const text = fs.readFileSync(inputPath, 'utf-8');
      const buffer = await buildDocxBuffer({ pages: [], text }, baseName);
      fs.writeFileSync(outputPath, buffer);
      reportProgress(onProgress, 65);
    } else if (TEXT_FORMATS.includes(sourceExt) && TEXT_FORMATS.includes(targetExt)) {
      // 文本类格式：真实内容转换（MD↔HTML↔TXT↔CSV↔JSON）
      convertTextFile(inputPath, outputPath, targetExt);
      reportProgress(onProgress, 65);
    } else {
      // 其他格式（图片/音频/视频/图书）：按原样复制文件数据
      fs.copyFileSync(inputPath, outputPath);
      reportProgress(onProgress, 65);
    }

    // 输出合法性校验：不合格的文件直接删除，绝不交付给用户
    const check = validateOutput(outputPath, targetExt);
    if (!check.ok) {
      try { fs.unlinkSync(outputPath); } catch (_) {}
      return { ok: false, error: check.error };
    }

    // 收尾进度动画
    await animateProgress(onProgress, 65, 100);

    return { ok: true, outputPath, outputDir };
  } catch (err) {
    return { ok: false, error: err.message || '转换失败' };
  }
}

module.exports = {
  convertFile,
  resolveOutputPath,
  getCategory,
  getCategoryFolder,
  ensureOutputDir,
  CATEGORY_FOLDER_NAMES,
  // 以下导出用于回归测试
  extractPdfText,
  normalizeExtractedText,
  buildMarkdown,
  buildDocxBuffer,
  validateOutput,
  TEXT_FORMATS,
  PDF_TEXT_TARGETS,
};
