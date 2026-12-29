// Preview operations shared by the forked worker and the direct (test/plain Node) runner.
import fs from 'node:fs/promises';
import { PREVIEW_DOCX_MAX_BYTES, PREVIEW_XLSX_MAX_BYTES } from '@shared/preview';
import { parseDocx } from './docx';
import { PreviewOperationError } from './errors';
import { PdfDocuments } from './pdf';
import { parseXlsx } from './xlsx';

export type PreviewWorkerMethod = 'pdfOpen' | 'pdfPage' | 'pdfClose' | 'docxOpen' | 'xlsxOpen';

export interface PreviewOperations {
  handle(method: PreviewWorkerMethod, args: unknown[]): Promise<unknown>;
  cancelActive(): void;
  dispose(): Promise<void>;
}

export function createPreviewOperations(): PreviewOperations {
  const pdf = new PdfDocuments();

  async function readBounded(filePath: unknown, maxBytes: number): Promise<Buffer> {
    if (typeof filePath !== 'string' || !filePath) throw new PreviewOperationError('corrupt', 'Invalid file path');
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      throw new PreviewOperationError('corrupt', 'File is missing');
    }
    if (!stat.isFile()) throw new PreviewOperationError('corrupt', 'Not a file');
    if (stat.size > maxBytes) throw new PreviewOperationError('tooLarge', 'File is too large');
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch {
      throw new PreviewOperationError('corrupt', 'Cannot read file');
    }
    if (buffer.length > maxBytes) throw new PreviewOperationError('tooLarge', 'File is too large');
    return buffer;
  }

  return {
    async handle(method, args) {
      switch (method) {
        case 'pdfOpen': {
          const [docKey, filePath] = args as [string, string];
          return pdf.open(docKey, filePath);
        }
        case 'pdfPage': {
          const [docKey, filePath, page] = args as [string, string, number];
          return pdf.renderPage(docKey, filePath, page);
        }
        case 'pdfClose': {
          const [docKey] = args as [string];
          await pdf.close(docKey);
          return null;
        }
        case 'docxOpen': {
          const [filePath] = args as [string];
          return parseDocx(await readBounded(filePath, PREVIEW_DOCX_MAX_BYTES));
        }
        case 'xlsxOpen': {
          const [filePath] = args as [string];
          return parseXlsx(await readBounded(filePath, PREVIEW_XLSX_MAX_BYTES));
        }
        default:
          throw new PreviewOperationError('corrupt', `Unknown preview operation: ${String(method)}`);
      }
    },
    cancelActive() {
      pdf.cancelActive();
    },
    dispose() {
      return pdf.dispose();
    },
  };
}
