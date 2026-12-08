import { HttpException, PayloadTooLargeException } from '../exceptions/http-exception';

/** Default cap for JSON, urlencoded, text and raw bodies: 1 MiB. */
export const DEFAULT_BODY_LIMIT = 1024 * 1024;
/** Default cap for `multipart/form-data` bodies (all files together): 10 MiB. */
export const DEFAULT_MULTIPART_BODY_LIMIT = 10 * 1024 * 1024;

export interface BodyLimits {
  /** Max bytes for JSON, urlencoded, text and raw bodies. */
  body: number;
  /** Max bytes for `multipart/form-data` bodies. */
  multipart: number;
}

export const resolveBodyLimits = (options: {
  bodyLimit?: number;
  multipartBodyLimit?: number;
}): BodyLimits => ({
  body: options.bodyLimit ?? DEFAULT_BODY_LIMIT,
  multipart: options.multipartBodyLimit ?? DEFAULT_MULTIPART_BODY_LIMIT,
});

const tooLarge = (limit: number) =>
  new PayloadTooLargeException(`Request body exceeds the ${limit}-byte limit`);

/**
 * Read the request body into memory, refusing anything past `limit` bytes. A
 * declared `Content-Length` over the limit is rejected before reading; a
 * chunked body is counted while streaming and cancelled once it goes over.
 */
/** Bytes backed by a plain `ArrayBuffer`, as `BodyInit` and `bytes.buffer` callers need. */
type BodyBytes = Uint8Array<ArrayBuffer>;

export const readBodyBytes = async (request: Request, limit: number): Promise<BodyBytes> => {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    throw tooLarge(limit);
  }
  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(limit);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/**
 * Wrap the request body in a stream that refuses more than `limit` bytes. A
 * declared `Content-Length` over the limit throws before anything is read; a
 * longer body errors the stream with {@link PayloadTooLargeException}.
 */
export const limitBodyStream = (
  request: Request,
  limit: number,
): ReadableStream<Uint8Array> | null => {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    throw tooLarge(limit);
  }
  if (!request.body) {
    return null;
  }
  const reader = request.body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        controller.error(tooLarge(limit));
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
};

const decoder = new TextDecoder();

export const decodeText = (bytes: Uint8Array): string => decoder.decode(bytes);

export const parseJsonBody = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(decodeText(bytes));
  } catch (error) {
    throw HttpException.badRequest('Malformed JSON body', error instanceof Error ? error : undefined);
  }
};

/** Re-parse already size-checked bytes as form data. */
export const parseFormData = (bytes: BodyBytes, contentType: string): Promise<FormData> =>
  new Request('http://body.local/', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: bytes,
  }).formData();
