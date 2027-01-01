// Dedicated Web Worker: session keys never leave this thread. The main
// thread sends plaintext chunks and receives sealed frames (and vice
// versa), so a compromised page script cannot exfiltrate keys directly.
//
// Messages (all carry an `id` echoed in the reply):
//   {type:'keygen'}                                  -> {pk}
//   {type:'decapsulate', ct, transcript:{...}}       -> {sasPin, sasPhrase}
//   {type:'seal', header, plaintext}                 -> {frame}
//   {type:'open', header, frame}                     -> {plaintext}
//   {type:'wipe'}                                    -> {}
import {
  generateXWingKeyPair, xwingDecapsulate, deriveSessionKeys, transcriptHash,
  encryptChunk, decryptChunk, type SessionKeys, type ChunkHeader,
} from './xwing.ts';

interface WorkerState {
  skSeed?: Uint8Array;
  pk?: Uint8Array;
  keys?: SessionKeys;
  suiteId?: 1 | 2;
}
const state: WorkerState = {};

type Msg = { id: number; type: string } & Record<string, unknown>;

function handle(msg: Msg): Record<string, unknown> {
  switch (msg.type) {
    case 'keygen': {
      const kp = generateXWingKeyPair();
      state.skSeed = kp.skSeed;
      state.pk = kp.pk;
      return { pk: kp.pk };
    }
    case 'decapsulate': {
      if (!state.skSeed || !state.pk) throw new Error('keygen first');
      const t = msg.transcript as Record<string, unknown>;
      const suiteId = Number(t.suiteId) as 1 | 2;
      const ct = msg.ct as Uint8Array;
      const th = transcriptHash({
        suiteId,
        initiatorPk: state.pk,
        responderPk: t.responderPk as Uint8Array,
        ct,
        initiatorIdentity: t.initiatorIdentity as Uint8Array | undefined,
        responderIdentity: t.responderIdentity as Uint8Array | undefined,
      });
      const shared = xwingDecapsulate(state.skSeed, ct);
      state.keys = deriveSessionKeys(shared, th);
      state.suiteId = suiteId;
      shared.fill(0);
      state.skSeed.fill(0);
      state.skSeed = undefined;
      return { sasPin: state.keys.sasPin, sasPhrase: state.keys.sasPhrase };
    }
    case 'seal': {
      if (!state.keys || !state.suiteId) throw new Error('decapsulate first');
      const header = { ...(msg.header as ChunkHeader), suiteId: state.suiteId };
      const key = header.direction === 'C2S' ? state.keys.c2sKey : state.keys.s2cKey;
      return { frame: encryptChunk(key, header, msg.plaintext as Uint8Array) };
    }
    case 'open': {
      if (!state.keys || !state.suiteId) throw new Error('decapsulate first');
      const header = { ...(msg.header as ChunkHeader), suiteId: state.suiteId };
      const key = header.direction === 'C2S' ? state.keys.c2sKey : state.keys.s2cKey;
      return { plaintext: decryptChunk(key, header, msg.frame as Uint8Array) };
    }
    case 'wipe': {
      state.skSeed?.fill(0);
      state.keys?.c2sKey.fill(0);
      state.keys?.s2cKey.fill(0);
      state.keys?.rekeyChain.fill(0);
      state.skSeed = undefined; state.keys = undefined; state.pk = undefined;
      return {};
    }
    default:
      throw new Error(`unknown message type ${msg.type}`);
  }
}

// Only wire up the message port inside an actual worker.
const scope = globalThis as unknown as {
  postMessage?: (m: unknown) => void;
  onmessage?: ((ev: MessageEvent) => void) | null;
  WorkerGlobalScope?: unknown;
};
if (typeof scope.WorkerGlobalScope !== 'undefined'
  && scope instanceof (scope.WorkerGlobalScope as never)) {
  scope.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as Msg;
    try {
      scope.postMessage?.({ id: msg.id, ok: true, ...handle(msg) });
    } catch (err) {
      scope.postMessage?.({ id: msg.id, ok: false, error: err instanceof Error ? err.message : 'error' });
    }
  };
}

export { handle as handleWorkerMessage };
