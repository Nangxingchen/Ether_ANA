// 生成一个最小但完全合法的 PDF 文件（用于回归测试）
// 仅使用标准 PDF 结构：Catalog / Pages / Page / Font / ContentStream + 正确 xref 表
// 文本使用 Helvetica 标准字体，因此内容限制为 ASCII

function escapePdfText(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * 生成单页 PDF
 * @param {string[]} lines - 每行文本（ASCII）
 * @returns {Buffer}
 */
function makePdfBuffer(lines = ['Hello PDF Conversion']) {
  // --- 内容流 ---
  const contentLines = ['BT', '/F1 18 Tf', '72 720 Td'];
  lines.forEach((line, i) => {
    if (i > 0) contentLines.push('0 -28 Td');
    contentLines.push(`(${escapePdfText(line)}) Tj`);
  });
  contentLines.push('ET');
  const stream = contentLines.join('\n');

  // --- 间接对象 ---
  const objects = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] '
      + '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    4: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    5: `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  };

  // --- 拼装文件并记录每个对象的字节偏移 ---
  let pdf = '%PDF-1.4\n';
  const offsets = {};
  for (let i = 1; i <= 5; i++) {
    offsets[i] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}

module.exports = { makePdfBuffer };
