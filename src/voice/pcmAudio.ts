export const SAMPLE_RATE = 48_000;
export const CHANNELS = 2;
export const FRAME_DURATION_MS = 40;
export const SAMPLES_PER_CHANNEL = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
export const SAMPLES_PER_FRAME = SAMPLES_PER_CHANNEL * CHANNELS;
const BYTES_PER_SAMPLE = 2;
export const BYTES_PER_FRAME = SAMPLES_PER_FRAME * BYTES_PER_SAMPLE;
export const TARGET_QUEUE_MS = 600;
export const MAX_QUEUE_MS = 1200;
export const QUEUE_REFILL_HEADROOM_MS = 120;
export const PUMP_IDLE_WAIT_MS = 5;
export const CAPTURE_FRAME_MAX_RETRIES = 12;
export const CAPTURE_FRAME_RETRY_DELAY_MS = 20;

export type PcmReadableLike = AsyncIterable<unknown> & {
  destroy?: (error?: Error) => void;
  pause?: () => void;
  resume?: () => void;
};

export type ErrorLike = { code?: string | number | null; message?: string | null };

export function isPcmReadableLike(value: unknown): value is PcmReadableLike {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

export function toErrorLike(err: unknown): ErrorLike | null {
  if (!err || typeof err !== 'object') return null;
  return err as ErrorLike;
}

export function toBufferChunk(chunk: unknown): Uint8Array {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.alloc(0);
}

function errorText(err: unknown) {
  return String(toErrorLike(err)?.message ?? err ?? '').toLowerCase();
}

export function isClosedSourceError(err: unknown) {
  return errorText(err).includes('audiosource is closed');
}

export function isFatalCaptureError(err: unknown) {
  const message = errorText(err);
  return message.includes('failed to capture frame')
    || message.includes('invalidstate')
    || message.includes('audiosource is closed');
}

export function isPumpShutdownError(err: unknown) {
  const code = toErrorLike(err)?.code ?? null;
  const message = errorText(err);
  return (
    code === 'ERR_STREAM_PREMATURE_CLOSE'
    || code === 'ERR_STREAM_DESTROYED'
    || code === 'ERR_AUDIO_PUMP_ABORTED'
    || code === 'EPIPE'
    || message.includes('premature close')
    || message.includes('stream destroyed')
    || message.includes('aborted')
  );
}

export function createPumpAbortedError() {
  const aborted = new Error('Audio pump aborted.');
  (aborted as Error & { code?: string }).code = 'ERR_AUDIO_PUMP_ABORTED';
  return aborted;
}
