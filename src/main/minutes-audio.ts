import { stat } from 'node:fs/promises';
import path from 'node:path';
import { MINUTES_AUDIO_SCHEME, MINUTES_RECORDING_ID } from '@shared/minutes';
import { serveFileRange } from './stream-range';

/** Serves saved minutes WAV files to the main window's `<audio>` player, with Range seeking. */
export async function serveMinutesAudio(request: Request, dataDir: string): Promise<Response> {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    const url = new URL(request.url);
    if (
      url.protocol !== `${MINUTES_AUDIO_SCHEME}:` ||
      !MINUTES_RECORDING_ID.test(url.hostname) ||
      url.pathname !== '/audio.wav'
    )
      return new Response(null, { status: 404 });
    const file = path.join(dataDir, 'minutes', url.hostname, 'audio.wav');
    const info = await stat(file);
    if (!info.isFile()) return new Response(null, { status: 404 });
    return serveFileRange(request, file, { size: info.size, contentType: 'audio/wav' });
  } catch {
    return new Response(null, { status: 404 });
  }
}
