// Bounded request-body reader, from upstream src/uploads.ts (the fork has no attachment uploads).

export class BodyTooLargeError extends Error {
    constructor(limit: number) {
        super(`Upload exceeds the limit of ${limit} bytes`);
    }
}

/**
 * Read a request body into memory, aborting as soon as it passes `limit` bytes.
 * Chunks are copied into one buffer that doubles as needed, up to `limit`:
 * keeping each chunk would cost an object per chunk, so a client sending one
 * byte per chunk could make a small body take many times its size.
 */
export async function readBodyLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array<ArrayBuffer>> {
    if (!body) return new Uint8Array(0);
    const reader = body.getReader();
    let buf = new Uint8Array(Math.min(limit, 16 * 1024));
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const end = total + value.byteLength;
            if (end > limit) {
                await reader.cancel().catch(() => {});
                throw new BodyTooLargeError(limit);
            }
            if (end > buf.byteLength) {
                const grown = new Uint8Array(Math.min(limit, Math.max(end, buf.byteLength * 2)));
                grown.set(buf.subarray(0, total));
                buf = grown;
            }
            buf.set(value, total);
            total = end;
        }
    } finally {
        reader.releaseLock();
    }
    return total === buf.byteLength ? buf : buf.slice(0, total);
}
