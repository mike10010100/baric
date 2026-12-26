import type { Level2Volume } from '../types/radar';
import { parseNexradLevel2 } from './level2Parser';
import { listRecentLevel2Scans, type Level2ScanRef } from './s3Client';

export type WorkerRequest =
  | {
      type: 'load-station';
      requestId: number;
      stationId: string;
      maxScans?: number;
      compactMobile?: boolean;
      initialScanKey?: string;
      cachedKeys?: string[];
    }
  | {
      type: 'prioritize-scan';
      requestId: number;
      scanKey: string;
    }
  | {
      type: 'set-paused';
      paused: boolean;
    }
  | {
      type: 'cancel';
    };

export type WorkerResponse =
  | {
      type: 'progress';
      requestId: number;
      stage: string;
      scans?: Level2ScanRef[];
    }
  | {
      type: 'scans';
      requestId: number;
      stationId: string;
      scans: Level2ScanRef[];
    }
  | {
      type: 'scan-loading';
      requestId: number;
      scanKey: string;
    }
  | {
      type: 'volume';
      requestId: number;
      stationId: string;
      scanKey: string;
      volume: Level2Volume;
      scans: Level2ScanRef[];
      isInitial: boolean;
    }
  | {
      type: 'scan-error';
      requestId: number;
      scanKey: string;
      message: string;
    }
  | {
      type: 'loop-complete';
      requestId: number;
      stationId: string;
    }
  | {
      type: 'error';
      requestId: number;
      message: string;
    };

interface ActiveSession {
  requestId: number;
  stationId: string;
  controller: AbortController;
  pendingQueue: Level2ScanRef[];
  urgentKeys: Set<string>;
}

const SCAN_FETCH_TIMEOUT_MS = 45_000;

let activeSession: ActiveSession | null = null;
let bgPaused = false;
let resumeResolvers: Array<() => void> = [];

function wakePausedWaiters(): void {
  const waiters = resumeResolvers;
  resumeResolvers = [];
  for (const resolve of waiters) resolve();
}

function waitUntilResumedOrUrgent(session: ActiveSession): Promise<void> {
  if (!bgPaused || session.controller.signal.aborted || session.urgentKeys.size > 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const waiter = () => {
      session.controller.signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      const idx = resumeResolvers.indexOf(waiter);
      if (idx >= 0) resumeResolvers.splice(idx, 1);
      resolve();
    };
    session.controller.signal.addEventListener('abort', onAbort, { once: true });
    resumeResolvers.push(waiter);
  });
}

function cancelActiveSession(): void {
  if (activeSession) {
    activeSession.controller.abort();
    activeSession = null;
  }
  wakePausedWaiters();
}

async function fetchScanBuffer(
  scan: Level2ScanRef,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new DOMException('Scan download timeout', 'TimeoutError')),
    SCAN_FETCH_TIMEOUT_MS,
  );
  try {
    const res = await fetch(scan.url, { mode: 'cors', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Failed downloading scan (${res.status})`);
    }
    return await res.arrayBuffer();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onOuterAbort);
  }
}

function collectTransferables(volume: Level2Volume): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  for (const tilt of volume.tilts) {
    seen.add(tilt.azimuths.buffer as ArrayBuffer);
    for (const slice of Object.values(tilt.moments)) {
      if (slice) seen.add(slice.raw.buffer as ArrayBuffer);
    }
  }
  return Array.from(seen);
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'cancel') {
    cancelActiveSession();
    return;
  }

  if (msg.type === 'set-paused') {
    bgPaused = msg.paused;
    if (!bgPaused) wakePausedWaiters();
    return;
  }

  if (msg.type === 'prioritize-scan') {
    if (!activeSession || activeSession.requestId !== msg.requestId) return;
    const idx = activeSession.pendingQueue.findIndex((s) => s.key === msg.scanKey);
    if (idx > 0) {
      const [item] = activeSession.pendingQueue.splice(idx, 1);
      activeSession.pendingQueue.unshift(item);
    }
    if (idx >= 0) {
      activeSession.urgentKeys.add(msg.scanKey);
      wakePausedWaiters();
    }
    return;
  }

  if (msg.type !== 'load-station') return;

  cancelActiveSession();
  const controller = new AbortController();
  const { requestId, stationId, initialScanKey, compactMobile } = msg;
  const maxScans = Math.max(2, Math.min(10, msg.maxScans ?? 8));
  const cachedSet = new Set(msg.cachedKeys ?? []);

  const session: ActiveSession = {
    requestId,
    stationId,
    controller,
    pendingQueue: [],
    urgentKeys: new Set(),
  };
  activeSession = session;

  const prefetched = new Map<string, Promise<ArrayBuffer>>();
  try {
    post({
      type: 'progress',
      requestId,
      stage: `Querying NOAA S3 for ${stationId}…`,
    });

    const scans = await listRecentLevel2Scans(stationId, maxScans, controller.signal);
    if (controller.signal.aborted) return;

    if (scans.length === 0) {
      throw new Error(`No recent NEXRAD Level II scans found for ${stationId}`);
    }

    post({ type: 'scans', requestId, stationId, scans });

    // Determine initial display scan (requested scan or latest)
    const initialScan = initialScanKey
      ? scans.find((s) => s.key === initialScanKey) ?? scans[scans.length - 1]
      : scans[scans.length - 1];

    // Queue uncached scans: initial scan first, then newest-to-oldest so the
    // contiguous playhead range anchored at the latest scan expands immediately!
    const ordered: Level2ScanRef[] = [];
    if (!cachedSet.has(initialScan.key)) {
      ordered.push(initialScan);
      session.urgentKeys.add(initialScan.key);
    }
    for (let i = scans.length - 1; i >= 0; i--) {
      const sc = scans[i];
      if (sc.key === initialScan.key || cachedSet.has(sc.key)) continue;
      ordered.push(sc);
    }
    session.pendingQueue = ordered;

    // 1-ahead fetch pipeline: while JS decodes BZip2 + Msg31 for scan N, the browser
    // network thread downloads scan N-1 (strictly 1 active HTTP download at a time!).
    let decodedCount = cachedSet.size;
    let isFirstPending = !cachedSet.has(initialScan.key);

    while (session.pendingQueue.length > 0) {
      if (controller.signal.aborted) return;

      const peek = session.pendingQueue[0];
      if (!isFirstPending && !session.urgentKeys.has(peek.key) && bgPaused) {
        await waitUntilResumedOrUrgent(session);
        if (controller.signal.aborted) return;
      }

      const target = session.pendingQueue.shift();
      if (!target) break;
      const isInitial = isFirstPending && target.key === initialScan.key;
      session.urgentKeys.delete(target.key);

      post({ type: 'scan-loading', requestId, scanKey: target.key });
      if (isInitial) {
        const sizeMb = (target.size / (1024 * 1024)).toFixed(1);
        post({
          type: 'progress',
          requestId,
          stage: `Streaming ${stationId} ${target.label} (${sizeMb} MB)…`,
          scans,
        });
      }

      let buf: ArrayBuffer;
      try {
        const existingPromise = prefetched.get(target.key);
        if (existingPromise) {
          prefetched.delete(target.key);
          buf = await existingPromise;
        } else {
          buf = await fetchScanBuffer(target, controller.signal);
        }
      } catch (fetchErr) {
        if (controller.signal.aborted) return;
        const message =
          fetchErr instanceof Error ? fetchErr.message : 'Scan download failed';
        if (isInitial && decodedCount === 0) {
          throw new Error(message);
        }
        post({ type: 'scan-error', requestId, scanKey: target.key, message });
        isFirstPending = false;
        continue;
      }

      if (controller.signal.aborted) return;

      if (isInitial) {
        post({
          type: 'progress',
          requestId,
          stage: `Decoding BZip2 + Message 31 sweeps…`,
          scans,
        });
      }

      // Kick off 1-ahead network fetch for the next queued scan while decoding this scan
      const nextUp = session.pendingQueue[0];
      if (
        nextUp &&
        !bgPaused &&
        prefetched.size === 0 &&
        !prefetched.has(nextUp.key)
      ) {
        const nextPromise = fetchScanBuffer(nextUp, controller.signal);
        // Prevent unhandled rejection if session cancels or prioritizes another scan
        nextPromise.catch(() => {});
        prefetched.set(nextUp.key, nextPromise);
      }

      let volume: Level2Volume;
      try {
        // Keep full elevation stack on the initial scan (for 3D Volumetric Raymarching & RHI
        // cross-sections on both desktop and mobile), and preserve multi-tilt history on loop
        // scans (<= 12.5° desktop, <= 6.5° mobile, 8-bit compacted) for animated 3D storm loops.
        const parseOpts = isInitial
          ? compactMobile
            ? { compact16Bit: true }
            : undefined
          : { maxElevationDeg: compactMobile ? 6.5 : 12.5, compact16Bit: true };
        volume = parseNexradLevel2(buf, stationId, target.key, parseOpts);
      } catch (parseErr) {
        if (controller.signal.aborted) return;
        const message =
          parseErr instanceof Error ? parseErr.message : 'NEXRAD decode error';
        if (isInitial && decodedCount === 0) {
          throw new Error(message);
        }
        post({ type: 'scan-error', requestId, scanKey: target.key, message });
        isFirstPending = false;
        continue;
      }

      if (controller.signal.aborted) return;
      decodedCount++;
      const transferables = collectTransferables(volume);
      (self as unknown as Worker).postMessage(
        {
          type: 'volume',
          requestId,
          stationId,
          scanKey: target.key,
          volume,
          scans,
          isInitial,
        } satisfies WorkerResponse,
        transferables,
      );
      isFirstPending = false;

      // Yield briefly between background decodes so incoming prioritize/cancel messages run promptly
      await new Promise((r) => setTimeout(r, 0));
    }

    if (!controller.signal.aborted) {
      post({ type: 'loop-complete', requestId, stationId });
    }
  } catch (err) {
    if (controller.signal.aborted) return;
    const message = err instanceof Error ? err.message : 'Unknown NEXRAD decode error';
    post({ type: 'error', requestId, message });
  } finally {
    prefetched.clear();
    if (activeSession === session) {
      activeSession = null;
    }
  }
};

function post(msg: WorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}
