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

async function fetchScanBuffer(scan: Level2ScanRef, signal: AbortSignal): Promise<ArrayBuffer> {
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

function prioritizeScanInActiveSession(requestId: number, scanKey: string): void {
  if (!activeSession || activeSession.requestId !== requestId) return;
  const idx = activeSession.pendingQueue.findIndex((s) => s.key === scanKey);
  if (idx > 0) {
    const [item] = activeSession.pendingQueue.splice(idx, 1);
    activeSession.pendingQueue.unshift(item);
  }
  if (idx >= 0) {
    activeSession.urgentKeys.add(scanKey);
    wakePausedWaiters();
  }
}

function buildPendingScanQueue(
  scans: Level2ScanRef[],
  initialScan: Level2ScanRef,
  cachedSet: Set<string>,
  urgentKeys: Set<string>,
): Level2ScanRef[] {
  const ordered: Level2ScanRef[] = [];
  if (!cachedSet.has(initialScan.key)) {
    ordered.push(initialScan);
    urgentKeys.add(initialScan.key);
  }
  for (let i = scans.length - 1; i >= 0; i--) {
    const sc = scans[i];
    if (sc.key === initialScan.key || cachedSet.has(sc.key)) continue;
    ordered.push(sc);
  }
  return ordered;
}

function kickPrefetchNext(
  session: ActiveSession,
  prefetched: Map<string, Promise<ArrayBuffer>>,
): void {
  const nextUp = session.pendingQueue[0];
  if (!nextUp || bgPaused || prefetched.size > 0 || prefetched.has(nextUp.key)) return;
  const nextPromise = fetchScanBuffer(nextUp, session.controller.signal);
  // Prevent unhandled rejection if session cancels or prioritizes another scan
  nextPromise.catch(() => {});
  prefetched.set(nextUp.key, nextPromise);
}

async function fetchOrConsumePrefetched(
  target: Level2ScanRef,
  prefetched: Map<string, Promise<ArrayBuffer>>,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const existing = prefetched.get(target.key);
  if (existing) {
    prefetched.delete(target.key);
    return existing;
  }
  return fetchScanBuffer(target, signal);
}

interface ScanStepState {
  decodedCount: number;
  isFirstPending: boolean;
}

async function downloadTargetBuffer(
  session: ActiveSession,
  target: Level2ScanRef,
  prefetched: Map<string, Promise<ArrayBuffer>>,
  isInitial: boolean,
  state: ScanStepState,
): Promise<ArrayBuffer | null> {
  try {
    return await fetchOrConsumePrefetched(target, prefetched, session.controller.signal);
  } catch (fetchErr) {
    if (session.controller.signal.aborted) return null;
    const message = fetchErr instanceof Error ? fetchErr.message : 'Scan download failed';
    if (isInitial && state.decodedCount === 0) throw new Error(message, { cause: fetchErr });
    post({ type: 'scan-error', requestId: session.requestId, scanKey: target.key, message });
    state.isFirstPending = false;
    return null;
  }
}

function decodeTargetVolume(
  session: ActiveSession,
  target: Level2ScanRef,
  buf: ArrayBuffer,
  isInitial: boolean,
  compactMobile: boolean | undefined,
  state: ScanStepState,
): Level2Volume | null {
  try {
    const parseOpts = isInitial
      ? compactMobile
        ? { compact16Bit: true }
        : undefined
      : { maxElevationDeg: compactMobile ? 6.5 : 12.5, compact16Bit: true };
    return parseNexradLevel2(buf, session.stationId, target.key, parseOpts);
  } catch (parseErr) {
    if (session.controller.signal.aborted) return null;
    const message = parseErr instanceof Error ? parseErr.message : 'NEXRAD decode error';
    if (isInitial && state.decodedCount === 0) throw new Error(message, { cause: parseErr });
    post({ type: 'scan-error', requestId: session.requestId, scanKey: target.key, message });
    state.isFirstPending = false;
    return null;
  }
}

async function processNextQueuedScan(
  session: ActiveSession,
  scans: Level2ScanRef[],
  initialScanKey: string,
  compactMobile: boolean | undefined,
  prefetched: Map<string, Promise<ArrayBuffer>>,
  state: ScanStepState,
): Promise<boolean> {
  const { controller, requestId, stationId } = session;
  const peek = session.pendingQueue[0];
  if (controller.signal.aborted || !peek) return false;

  if (!state.isFirstPending && !session.urgentKeys.has(peek.key) && bgPaused) {
    await waitUntilResumedOrUrgent(session);
    if (controller.signal.aborted) return false;
  }

  const target = session.pendingQueue.shift();
  if (!target) return false;
  const isInitial = state.isFirstPending && target.key === initialScanKey;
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

  const buf = await downloadTargetBuffer(session, target, prefetched, isInitial, state);
  if (controller.signal.aborted) return false;
  if (!buf) return true;

  if (isInitial) {
    post({ type: 'progress', requestId, stage: `Decoding BZip2 + Message 31 sweeps…`, scans });
  }
  kickPrefetchNext(session, prefetched);

  const volume = decodeTargetVolume(session, target, buf, isInitial, compactMobile, state);
  if (controller.signal.aborted) return false;
  if (!volume) return true;

  state.decodedCount++;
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
  state.isFirstPending = false;
  return true;
}

async function runLoadStationSession(
  msg: Extract<WorkerRequest, { type: 'load-station' }>,
): Promise<void> {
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
    post({ type: 'progress', requestId, stage: `Querying NOAA S3 for ${stationId}…` });
    const scans = await listRecentLevel2Scans(stationId, maxScans, controller.signal);
    if (controller.signal.aborted) return;
    if (scans.length === 0) {
      throw new Error(`No recent NEXRAD Level II scans found for ${stationId}`);
    }

    post({ type: 'scans', requestId, stationId, scans });
    const initialScan = initialScanKey
      ? (scans.find((s) => s.key === initialScanKey) ?? scans[scans.length - 1])
      : scans[scans.length - 1];

    session.pendingQueue = buildPendingScanQueue(scans, initialScan, cachedSet, session.urgentKeys);
    const stepState: ScanStepState = {
      decodedCount: cachedSet.size,
      isFirstPending: !cachedSet.has(initialScan.key),
    };

    const drainNext = async (): Promise<void> => {
      if (session.pendingQueue.length === 0 || controller.signal.aborted) return;
      const keepGoing = await processNextQueuedScan(
        session,
        scans,
        initialScan.key,
        compactMobile,
        prefetched,
        stepState,
      );
      if (!keepGoing || session.pendingQueue.length === 0) return;
      // Yield briefly between background decodes so incoming prioritize/cancel messages run promptly
      await new Promise((r) => setTimeout(r, 0));
      await drainNext();
    };

    await drainNext();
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
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  if (event.origin && event.origin !== self.location.origin) return;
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
    prioritizeScanInActiveSession(msg.requestId, msg.scanKey);
    return;
  }
  if (msg.type === 'load-station') {
    void runLoadStationSession(msg);
  }
});

function post(msg: WorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}
