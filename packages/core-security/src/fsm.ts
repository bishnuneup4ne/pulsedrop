// Transfer state machine + resumable chunk bitmap.
// (The PRD calls this "5-state"; with IDLE and ERROR it is 7 variants.
// The names matter more than the count — keep them explicit.)
export type TransferState =
  | { kind: 'IDLE' }
  | { kind: 'HANDSHAKING'; peerId: string }
  | { kind: 'TRANSFERRING'; completed: Uint8Array; bytesDone: bigint; totalBytes: bigint; epoch: number; paused: boolean }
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

export function createChunkBitmap(totalChunks: number): Uint8Array {
  if (!Number.isSafeInteger(totalChunks) || totalChunks < 0) {
    throw new RangeError('totalChunks must be a non-negative integer');
  }
  return new Uint8Array(Math.ceil(totalChunks / 8));
}

function checkIndex(bitmap: Uint8Array, idx: number): void {
  if (!Number.isSafeInteger(idx) || idx < 0 || (idx >>> 3) >= bitmap.length) {
    throw new RangeError(`chunk index ${idx} out of bitmap range`);
  }
}

/** Returns false for a duplicate chunk (already verified). */
export function markChunkDone(bitmap: Uint8Array, idx: number): boolean {
  checkIndex(bitmap, idx);
  const byteIdx = idx >>> 3;
  const mask = 1 << (idx & 7);
  if (((bitmap[byteIdx] as number) & mask) !== 0) return false;
  bitmap[byteIdx] = (bitmap[byteIdx] as number) | mask;
  return true;
}

export function isChunkDone(bitmap: Uint8Array, idx: number): boolean {
  checkIndex(bitmap, idx);
  return ((bitmap[idx >>> 3] as number) & (1 << (idx & 7))) !== 0;
}

export function countChunksDone(bitmap: Uint8Array, totalChunks: number): number {
  let n = 0;
  for (let i = 0; i < totalChunks; i++) if (isChunkDone(bitmap, i)) n++;
  return n;
}
