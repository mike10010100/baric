/**
 * Tiny registry allowing lazily loaded providers (`satellite`, `lightning`, `echoTops`)
 * to register cache-clear hooks and cache-only readers without being statically imported
 * into the cold-load entry bundle.
 */
import type { GlmFlashPoint } from './lightning';

export interface EchoTopRingSlice {
  ring: Array<Uint8Array | undefined>;
  resPx: number;
}

type GlmFlashReader = (bucket: number) => GlmFlashPoint[];
type EchoTopRingReader = (
  timeIso: string,
  z: number,
  x: number,
  y: number,
) => EchoTopRingSlice | null;

const cacheClearers = new Set<() => void>();
let glmFlashReader: GlmFlashReader | null = null;
let echoTopRingReader: EchoTopRingReader | null = null;

export function registerLazyCacheClearer(fn: () => void): void {
  cacheClearers.add(fn);
}

export function clearRegisteredLazyCaches(): void {
  for (const fn of cacheClearers) {
    try {
      fn();
    } catch {
      // Isolate provider cache clear failures
    }
  }
}

export function registerGlmFlashReader(reader: GlmFlashReader): void {
  glmFlashReader = reader;
}

export function readCachedGlmFlashes(bucket: number): GlmFlashPoint[] {
  return glmFlashReader ? glmFlashReader(bucket) : [];
}

export function registerEchoTopRingReader(reader: EchoTopRingReader): void {
  echoTopRingReader = reader;
}

export function readCachedEchoTopRingForTile(
  timeIso: string,
  z: number,
  x: number,
  y: number,
): EchoTopRingSlice | null {
  return echoTopRingReader ? echoTopRingReader(timeIso, z, x, y) : null;
}
