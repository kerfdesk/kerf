// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// KERF Script in the sandbox: the same engine as the desk's (crates/kerf-script), built to
// WebAssembly and kept in ./scriptWasm.ts. The module has no imports; a request is JSON text that
// is copied into its memory, and the answer is read back from it. No DOM, erasable TypeScript only.
//
// The browser compiles the module asynchronously (Chrome refuses to compile one this size
// synchronously on the main thread); the tests in Node compile it synchronously.

import { SCRIPT_WASM_BASE64 } from "./scriptWasm.ts";

interface Exports {
  memory: WebAssembly.Memory;
  kerf_alloc(len: number): number;
  kerf_call(ptr: number, len: number): number;
  kerf_result(): number;
}

/** A request of the engine and its answer, both JSON values. */
export interface ScriptEngine {
  call(request: Record<string, unknown>): any;
}

function decode(): Uint8Array {
  const text = atob(SCRIPT_WASM_BASE64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function engineOf(instance: WebAssembly.Instance): ScriptEngine {
  const wasm = instance.exports as unknown as Exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  return {
    call(request) {
      const bytes = encoder.encode(JSON.stringify(request));
      const ptr = wasm.kerf_alloc(bytes.length);
      // the memory may have grown by the allocation: its buffer is read after it
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const length = wasm.kerf_call(ptr, bytes.length);
      const answer = new Uint8Array(wasm.memory.buffer, wasm.kerf_result(), length);
      return JSON.parse(decoder.decode(answer));
    },
  };
}

let current: ScriptEngine | null = null;
let starting: Promise<ScriptEngine> | null = null;
let failure: string | null = null;

/** The engine once it is compiled; null until then. */
export function scriptEngine(): ScriptEngine | null {
  return current;
}

/** Why the engine could not start, if it could not. */
export function scriptEngineFailure(): string | null {
  return failure;
}

/** Starts compiling the engine, asynchronously, once; the promise is the same on every call. */
export function startScriptEngine(): Promise<ScriptEngine> {
  if (current) return Promise.resolve(current);
  starting ??= WebAssembly.instantiate(decode() as BufferSource, {}).then(
    ({ instance }) => {
      current = engineOf(instance);
      return current;
    },
    (error: unknown) => {
      failure = error instanceof Error ? error.message : String(error);
      starting = null;
      throw error;
    },
  );
  return starting;
}

/** Compiles the engine on the spot: for Node, where nothing is waiting on the main thread. */
export function loadScriptEngineSync(): ScriptEngine {
  if (current) return current;
  const module = new WebAssembly.Module(decode() as BufferSource);
  current = engineOf(new WebAssembly.Instance(module, {}));
  return current;
}
