// Forked preview worker entry (ELECTRON_RUN_AS_NODE=1, bounded heap).
// Handles PDF/DOCX/XLSX operations serially and honors cancel messages.
import { PREVIEW_RESPONSE_MAX_BYTES } from '@shared/preview';
import { PreviewOperationError } from './errors';
import { estimateMessageBytes } from './message-size';
import { createPreviewOperations, type PreviewWorkerMethod } from './operations';

interface Request {
  id: number;
  method: PreviewWorkerMethod;
  args: unknown[];
}

const operations = createPreviewOperations();
const queue: Request[] = [];
const canceled = new Set<number>();
let current: Request | null = null;
let pumping = false;

function send(message: unknown) {
  try {
    process.send?.(message);
  } catch {
    // Parent already gone; exit will be observed there.
  }
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const request = queue.shift()!;
      if (canceled.delete(request.id)) continue;
      current = request;
      try {
        const value = await operations.handle(request.method, request.args);
        if (!canceled.delete(request.id)) {
          if (estimateMessageBytes(value, PREVIEW_RESPONSE_MAX_BYTES) > PREVIEW_RESPONSE_MAX_BYTES)
            send({
              type: 'result',
              id: request.id,
              ok: false,
              error: 'Preview result exceeds the IPC size cap',
              code: 'corrupt',
            });
          else send({ type: 'result', id: request.id, ok: true, value });
        }
      } catch (err) {
        const code = err instanceof PreviewOperationError ? err.code : undefined;
        const message = err instanceof Error ? err.message : String(err);
        if (!canceled.delete(request.id)) send({ type: 'result', id: request.id, ok: false, error: message, code });
      } finally {
        current = null;
      }
    }
  } finally {
    pumping = false;
  }
}

process.on('message', (raw: unknown) => {
  const message = raw as { type?: string; id?: number; method?: string; args?: unknown[] };
  if (message?.type === 'request' && typeof message.id === 'number' && typeof message.method === 'string') {
    queue.push({
      id: message.id,
      method: message.method as PreviewWorkerMethod,
      args: Array.isArray(message.args) ? message.args : [],
    });
    void pump();
    return;
  }
  if (message?.type === 'cancel' && typeof message.id === 'number') {
    canceled.add(message.id);
    queue.forEach((request, index) => {
      if (request.id === message.id) {
        canceled.delete(request.id);
        queue.splice(index, 1);
      }
    });
    if (current?.id === message.id) operations.cancelActive();
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[preview worker] unhandled rejection:', reason);
});
