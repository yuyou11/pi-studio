// Builds small valid PDFs with correct xref offsets for preview tests.
export interface MakePdfOptions {
  pageCount?: number;
  width?: number;
  height?: number;
  text?: (page: number) => string;
}

export function makePdf(options: MakePdfOptions = {}): Buffer {
  const pageCount = options.pageCount ?? 1;
  const width = options.width ?? 612;
  const height = options.height ?? 792;
  const fontObjectNumber = 3 + pageCount * 2;
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`;
  for (let i = 0; i < pageCount; i++) {
    const pageObject = 3 + i * 2;
    const contentObject = pageObject + 1;
    const page = i + 1;
    objects[pageObject] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
      `/Resources << /Font << /F1 ${fontObjectNumber} 0 R >> >> /Contents ${contentObject} 0 R >>`;
    const text = (options.text ? options.text(page) : `Page ${page}`)
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    const stream = `BT /F1 12 Tf 72 ${Math.max(24, height - 72)} Td (${text}) Tj ET`;
    objects[contentObject] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  }
  objects[fontObjectNumber] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  const parts: Buffer[] = [];
  parts.push(Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1'));
  let length = parts[0].length;
  const offsets: number[] = [];
  for (let n = 1; n < objects.length; n++) {
    const body = objects[n];
    if (body === undefined) continue;
    offsets[n] = length;
    const chunk = Buffer.from(`${n} 0 obj\n${body}\nendobj\n`, 'latin1');
    parts.push(chunk);
    length += chunk.length;
  }
  const xrefOffset = length;
  const maxObject = objects.length - 1;
  let xref = `xref\n0 ${maxObject + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= maxObject; n++) {
    xref += `${String(offsets[n] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${maxObject + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}
