// Same-origin AudioWorkletProcessor for LinguaClip progressive shadowing (B1.4).
// Served as a static script (never a blob: URL) so strict `script-src 'self'` CSP
// and offline PWA Service Worker precache both work without relaxing security.
(() => {
  'use strict';
  const BaseProcessor = globalThis.AudioWorkletProcessor;
  if (typeof BaseProcessor !== 'function' || typeof globalThis.registerProcessor !== 'function') return;

  const STATES = new WeakMap();

  class ShadowRecorderProcessor extends BaseProcessor {
    constructor() {
      super();
      const state = { stopped: false, buf: new Float32Array(2048), offset: 0 };
      STATES.set(this, state);
      this.port.onmessage = (event) => {
        if (event.data && event.data.type === 'stop') {
          state.stopped = true;
          if (state.offset > 0) {
            const chunk = state.buf.slice(0, state.offset);
            state.offset = 0;
            this.port.postMessage({ samples: chunk, done: true }, [chunk.buffer]);
          } else {
            this.port.postMessage({ done: true });
          }
        }
      };
    }

    _flush(state) {
      if (state.offset <= 0) return;
      const chunk = state.buf.slice(0, state.offset);
      state.offset = 0;
      this.port.postMessage({ samples: chunk }, [chunk.buffer]);
    }

    process(inputs) {
      const state = STATES.get(this);
      if (!state || state.stopped) return false;
      const channel = inputs && inputs[0] && inputs[0][0];
      if (!channel || channel.length === 0) return true;
      let i = 0;
      while (i < channel.length) {
        const space = state.buf.length - state.offset;
        const take = Math.min(space, channel.length - i);
        state.buf.set(channel.subarray(i, i + take), state.offset);
        state.offset += take;
        i += take;
        if (state.offset >= state.buf.length) {
          this._flush(state);
        }
      }
      return true;
    }
  }

  globalThis.registerProcessor('linguaclip-shadow-recorder', ShadowRecorderProcessor);
})();
