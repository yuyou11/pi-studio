// Preview operations shared by the forked worker and the direct (test/plain Node) runner.
import { PREVIEW_DOCX_MAX_BYTES, PREVIEW_XLSX_MAX_BYTES, type PreviewFileIdentity } from '@shared/preview';
import { parseDocx } from './docx';
import { PreviewOperationError } from './errors';
import { readVerifiedBuffer } from './identity';
import { PdfDocuments } from './pdf';
import { XlsxWorkbooks, parseXlsx } from './xlsx';

export type PreviewWorkerMethod =
  | 'pdfOpen'
  | 'pdfPage'
  | 'pdfClose'
  | 'docxOpen'
  | 'xlsxOpen'
  | 'xlsxSheet'
  | 'xlsxClose';

export interface PreviewOperations {
  handle(method: PreviewWorkerMethod, args: unknown[]): Promise<unknown>;
  cancelActive(): void;
  dispose(): Promise<void>;
}

function identityOf(value: unknown): PreviewFileIdentity {
  if (!value || typeof value !== 'object') throw new PreviewOperationError('corrupt', 'Invalid file identity');
  const identity = value as Partial<PreviewFileIdentity>;
  if (
    typeof identity.realPath !== 'string' ||
    typeof identity.dev !== 'number' ||
    typeof identity.ino !== 'number' ||
    typeof identity.size !== 'number'
  ) {
    throw new PreviewOperationError('corrupt', 'Invalid file identity');
  }
  return identity as PreviewFileIdentity;
}

export function createPreviewOperations(): PreviewOperations {
  const pdf = new PdfDocuments();
  const xlsx = new XlsxWorkbooks();

  return {
    async handle(method, args) {
      switch (method) {
        case 'pdfOpen': {
          const [docKey, identity] = args as [string, unknown];
          return pdf.open(String(docKey), identityOf(identity));
        }
        case 'pdfPage': {
          const [docKey, identity, page] = args as [string, unknown, number];
          return pdf.renderPage(String(docKey), identityOf(identity), Number(page));
        }
        case 'pdfClose': {
          const [docKey] = args as [string];
          await pdf.close(String(docKey));
          return null;
        }
        case 'docxOpen': {
          const [identity, maxHtmlBytes] = args as [unknown, number | undefined];
          const buffer = await readVerifiedBuffer(identityOf(identity), PREVIEW_DOCX_MAX_BYTES);
          return parseDocx(buffer, maxHtmlBytes);
        }
        case 'xlsxOpen': {
          const [docKey, identity, maxChunkBytes] = args as [string, unknown, number | undefined];
          const key = String(docKey);
          const parsed = await parseXlsx(await readVerifiedBuffer(identityOf(identity), PREVIEW_XLSX_MAX_BYTES));
          if (!parsed.ok) return parsed;
          xlsx.open(key, parsed);
          const first = xlsx.chunk(key, 0, 0, maxChunkBytes);
          if (!first.ok) {
            xlsx.close(key);
            return { ok: false, problem: first.problem };
          }
          return {
            ok: true,
            sheets: parsed.sheets,
            sheetsTruncated: parsed.sheetsTruncated,
            chunk: first.chunk,
            truncated: parsed.truncated,
            cellsTruncated: parsed.cellsTruncated,
          };
        }
        case 'xlsxSheet': {
          const [docKey, sheet, startRow, maxChunkBytes] = args as [string, number, number, number | undefined];
          return xlsx.chunk(String(docKey), Number(sheet), Number(startRow), maxChunkBytes);
        }
        case 'xlsxClose': {
          const [docKey] = args as [string];
          xlsx.close(String(docKey));
          return null;
        }
        default:
          throw new PreviewOperationError('corrupt', `Unknown preview operation: ${String(method)}`);
      }
    },
    cancelActive() {
      pdf.cancelActive();
    },
    async dispose() {
      xlsx.dispose();
      await pdf.dispose();
    },
  };
}
