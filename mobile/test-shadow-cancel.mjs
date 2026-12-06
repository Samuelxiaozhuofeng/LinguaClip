/**
 * Regression checks for A6-6 / A8-6: Android leaving shadowing / aborting diagnosis
 * MUST propagate jobId and invoke Rust `shadow_cancel`, reject with AbortError,
 * and clean up abort listeners without unhandled rejections.
 * Run with: node mobile/test-shadow-cancel.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `android-shadow-cancel-${process.pid}.mjs`);

const stubPlugin = {
  name: 'stub-tauri-android-shadow',
  setup(b) {
    b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'tauri-core-stub', namespace: 'stub' }));
    b.onLoad({ filter: /^tauri-core-stub$/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `
        export const __invokes = [];
        let handler = async () => ({ text: 'ok', words: [] });
        export const __setInvokeHandler = fn => { handler = fn; };
        export const convertFileSrc = p => p;
        export const invoke = (cmd, args) => {
          __invokes.push({ cmd, args });
          return handler(cmd, args);
        };
      `,
    }));
    b.onResolve({ filter: /^\.\/androidBridge$/ }, () => ({ path: 'android-bridge-stub', namespace: 'stub' }));
    b.onLoad({ filter: /^android-bridge-stub$/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `export const isAndroidNative = () => true; export const callAndroid = async () => null;`,
    }));
  },
};

await build({
  stdin: {
    contents: `
      export { shadowTranscribe } from './mobile/platform/desktopStream.android.ts';
      export { __invokes, __setInvokeHandler } from '@tauri-apps/api/core';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [stubPlugin],
});

const M = await import(out);

const wav = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0]);
const baseArgs = {
  wavBytes: wav,
  lang: 'en',
  engine: 'groq',
  apiKey: 'gsk_test_1234',
};

let unhandled = [];
const onUnhandled = err => unhandled.push(err);
process.on('unhandledRejection', onUnhandled);

try {
  // 1. Normal call passes a non-empty jobId (auto-generated when omitted, caller-provided when set)
  {
    M.__invokes.length = 0;
    M.__setInvokeHandler(async () => ({ text: 'hello world', words: [{ word: 'hello', start: 0.1, end: 0.4 }] }));
    const res = await M.shadowTranscribe(baseArgs);
    assert.equal(res.text, 'hello world');
    assert.equal(M.__invokes.length, 1);
    assert.equal(M.__invokes[0].cmd, 'shadow_transcribe');
    assert.equal(typeof M.__invokes[0].args.jobId, 'string', 'auto-generated jobId must be passed to shadow_transcribe');
    assert.ok(M.__invokes[0].args.jobId.length > 0, 'jobId must be non-empty');

    M.__invokes.length = 0;
    await M.shadowTranscribe({ ...baseArgs, jobId: 'custom-job-42' });
    assert.equal(M.__invokes[0].args.jobId, 'custom-job-42', 'explicit jobId is preserved');
  }

  // 2. Pre-aborted signal rejects immediately with AbortError without invoking Rust
  {
    M.__invokes.length = 0;
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => M.shadowTranscribe({ ...baseArgs, signal: ac.signal }),
      err => err && err.name === 'AbortError',
      'already-aborted signal must reject with AbortError',
    );
    assert.equal(M.__invokes.length, 0, 'already-aborted signal must not invoke shadow_transcribe or shadow_cancel');
  }

  // 3. Aborting mid-flight invokes shadow_cancel with the SAME jobId, rejects promptly with AbortError,
  //    and suppresses unhandled rejection when Rust later rejects with "cancelled".
  {
    M.__invokes.length = 0;
    let rejectTranscribe;
    M.__setInvokeHandler((cmd) => {
      if (cmd === 'shadow_transcribe') {
        return new Promise((_resolve, reject) => { rejectTranscribe = reject; });
      }
      if (cmd === 'shadow_cancel') {
        return Promise.resolve();
      }
      return Promise.resolve(null);
    });

    const ac = new AbortController();
    const pending = M.shadowTranscribe({ ...baseArgs, signal: ac.signal });
    assert.equal(M.__invokes.length, 1);
    const sentJobId = M.__invokes[0].args.jobId;
    assert.ok(typeof sentJobId === 'string' && sentJobId.length > 0, 'in-flight call must carry jobId');

    ac.abort();
    await assert.rejects(
      () => pending,
      err => err && err.name === 'AbortError',
      'mid-flight abort must reject promptly with AbortError',
    );
    const cancelCalls = M.__invokes.filter(c => c.cmd === 'shadow_cancel');
    assert.equal(cancelCalls.length, 1, 'abort must invoke Rust shadow_cancel once');
    assert.deepEqual(cancelCalls[0].args, { jobId: sentJobId }, 'shadow_cancel must receive the exact in-flight jobId');

    // Simulate Rust returning Err("cancelled") after JS already rejected.
    rejectTranscribe(new Error('cancelled'));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(unhandled.length, 0, 'late Rust cancelled rejection must not leak unhandledRejection');
  }

  // 4. Listener cleanup on normal resolution: aborting AFTER completion must NOT invoke shadow_cancel
  {
    M.__invokes.length = 0;
    M.__setInvokeHandler(async () => ({ text: 'done', words: [] }));
    const ac = new AbortController();
    const res = await M.shadowTranscribe({ ...baseArgs, signal: ac.signal });
    assert.equal(res.text, 'done');
    ac.abort();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(
      M.__invokes.filter(c => c.cmd === 'shadow_cancel').length,
      0,
      'aborting after normal completion must NOT call shadow_cancel (listener must be removed)',
    );
  }

  // 5. Listener cleanup on non-abort error: original error propagates and subsequent abort does NOT call shadow_cancel
  {
    M.__invokes.length = 0;
    M.__setInvokeHandler(async () => { throw new Error('cloud:network:timeout'); });
    const ac = new AbortController();
    await assert.rejects(
      () => M.shadowTranscribe({ ...baseArgs, signal: ac.signal }),
      /cloud:network:timeout/,
      'non-abort Rust error must propagate',
    );
    ac.abort();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(
      M.__invokes.filter(c => c.cmd === 'shadow_cancel').length,
      0,
      'aborting after non-abort rejection must NOT call shadow_cancel',
    );
  }
} finally {
  process.off('unhandledRejection', onUnhandled);
}

console.log('mobile/test-shadow-cancel ok');
