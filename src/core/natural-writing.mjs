/**
 * Seeded human-handwriting variation for 墨刻 Studio.
 *
 * This is not "messy text": every glyph keeps its glyph identity and stroke
 * order, but receives a small, repeatable perturbation of size, slant,
 * rotation, spacing and baseline plus a low-frequency stroke wobble. The seed
 * makes preview, export and the machine job identical for the same document.
 */

export const DEFAULT_NATURAL_STRENGTH = 80;
export const DEFAULT_NATURAL_SEED = 20261216;

export function normalizeNaturalWriting(raw = {}) {
  const enabled = raw.enabled !== false;
  const rawStrength = Number(raw.strength);
  const strength = Number.isFinite(rawStrength) ? Math.max(0, Math.min(100, Math.round(rawStrength))) : DEFAULT_NATURAL_STRENGTH;
  let seedNumber = Number(raw.seed);
  if (!Number.isFinite(seedNumber) || seedNumber === 0) seedNumber = DEFAULT_NATURAL_SEED;
  const seed = (Math.abs(Math.floor(seedNumber)) % 0xffffffff) || 1;
  return { enabled, strength, seed };
}

/** A new 32-bit seed for the UI's "换一种笔迹" action. */
export function randomNaturalSeed() {
  return (Math.floor(Math.random() * 0xfffffffe) + 1) >>> 0;
}

/** Small deterministic PRNG (mulberry32) plus a Box–Muller Gaussian. */
export function createNaturalRng(seed) {
  let state = (Number(seed) >>> 0) || DEFAULT_NATURAL_SEED;
  let spare = null;
  function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function gaussian() {
    if (spare !== null) { const value = spare; spare = null; return value; }
    let u = 0;
    while (u === 0) u = random();
    const v = random();
    const magnitude = Math.sqrt(-2 * Math.log(u));
    spare = magnitude * Math.sin(2 * Math.PI * v);
    return magnitude * Math.cos(2 * Math.PI * v);
  }
  return { random, gaussian };
}
