// Errors crossing the preview worker IPC boundary keep a stable code for the host service.
export type PreviewErrorCode =
  | 'encrypted'
  | 'corrupt'
  | 'tooLarge'
  | 'invalid-page'
  | 'invalid-sheet'
  | 'invalid-row'
  | 'expired'
  | 'cancelled';

export class PreviewOperationError extends Error {
  constructor(
    readonly code: PreviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PreviewOperationError';
  }
}
