// Transfer state machine + resumable chunk bitmap.
// (The PRD calls this "5-state"; there are 6 variants. The names matter
// more than the count — keep them explicit.)
export type TransferState =
  | { kind: 'IDLE' }
  | { kind: 'HANDSHAKING'; peerId: string }
  | { kind: 'TRANSFERRING'; completed: ChunkBitmap; bytesDone: bigint; totalBytes: bigint; epoch: number; paused: boolean }
  | { kind: 'VERIFYING'; expectedRoot: string }
  | { kind: 'DONE'; verifiedHash: string }
  | { kind: 'ERROR'; code: string; message: string; recoverable: boolean };

const ALLOWED: Record<TransferState['kind'], TransferState['kind'][]> = {
  IDLE: ['HANDSHAKING', 'ERROR'],
  HANDSHAKING: ['TRANSFERRING', 'ERROR', 'IDLE'],
  TRANSFERRING: ['VERIFYING', 'ERROR', 'IDLE'],
  VERIFYING: ['DONE', 'ERROR'],
  DONE: ['IDLE'],
  ERROR: ['IDLE', 'HANDSHAKING'],
};

export function assertTransition(from: TransferState, to: TransferState): void {
  if (!ALLOWED[from.kind].includes(to.kind)) {
    throw new Error(`Illegal transfer transition ${from.kind} -> ${to.kind}`);
  }
}

export interface ChunkBitmap { totalChunks: number; bytes: Uint8Array }

export function createChunkBitmap(totalChunks: number): ChunkBitmap {
  if (!Number.isSafeInteger(totalChunks) || totalChunks < 0) {
    throw new RangeError('totalChunks must be a non-negative integer');
  }
  return { totalChunks, bytes: new Uint8Array(Math.ceil(totalChunks / 8)) };
}

function checkIndex(bitmap: ChunkBitmap, idx: number): void {
  // Bound against totalChunks, not byte length: padding bits and indices
  // >= 2^32 must not alias onto real chunks (idx >>> 3 truncates to
  // 32 bits — markChunkDone(bm, 2**32) used to mark chunk 0).
  if (!Number.isSafeInteger(idx) || idx < 0 || idx >= bitmap.totalChunks) {
    throw new RangeError(`chunk index ${idx} out of range 0..${bitmap.totalChunks - 1}`);
  }
}

/** Returns false for a duplicate chunk (already verified). */
export function markChunkDone(bitmap: ChunkBitmap, idx: number): boolean {
  checkIndex(bitmap, idx);
  const byteIdx = Math.floor(idx / 8);
  const mask = 1 << (idx % 8);
  if (((bitmap.bytes[byteIdx] as number) & mask) !== 0) return false;
  bitmap.bytes[byteIdx] = (bitmap.bytes[byteIdx] as number) | mask;
  return true;
}

export function isChunkDone(bitmap: ChunkBitmap, idx: number): boolean {
  checkIndex(bitmap, idx);
  return ((bitmap.bytes[Math.floor(idx / 8)] as number) & (1 << (idx % 8))) !== 0;
}

export function countChunksDone(bitmap: ChunkBitmap): number {
  let n = 0;
  for (let i = 0; i < bitmap.totalChunks; i++) if (isChunkDone(bitmap, i)) n++;
  return n;
}
