import { performance } from "node:perf_hooks";
const { embedBatch, BATCH_SIZE } = await import("../embed.ts");
const texts = Array.from({length: 512}, (_, i) => `Benchmark sample number ${i}. This sentence pads the chunk with technical filler about finite element analysis, contact algorithms and convergence criteria ${i}.`);
const t0 = performance.now();
const out = await embedBatch(texts);
const ms = performance.now() - t0;
console.log(JSON.stringify({ n: out.length, batch: BATCH_SIZE, ms: Math.round(ms), chunksPerSec: Math.round(out.length / (ms / 1000)) }));
