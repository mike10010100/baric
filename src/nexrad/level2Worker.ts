import type { Level2Volume } from '../types/radar';
import { parseNexradLevel2 } from './level2Parser';
import { listRecentLevel2Scans, type Level2ScanRef } from './s3Client';

export type WorkerRequest =
  | {
      type: 'load-station';
      requestId: number;
      stationId: string;
      scanKey?: string;
    };

export type WorkerResponse =
  | {
      type: 'progress';
      requestId: number;
      stage: string;
      scans?: Level2ScanRef[];
    }
  | {
      type: 'volume';
      requestId: number;
      volume: Level2Volume;
      scans: Level2ScanRef[];
    }
  | {
      type: 'error';
      requestId: number;
      message: string;
    };

let activeController: AbortController | null = null;

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type !== 'load-station') return;

  if (activeController) {
    activeController.abort();
  }
  const controller = new AbortController();
  activeController = controller;
  const { requestId, stationId, scanKey } = msg;

  try {
    post({ type: 'progress', requestId, stage: `Querying NOAA S3 for ${stationId}…` });
    const scans = await listRecentLevel2Scans(stationId, 8, controller.signal);
    if (scans.length === 0) {
      throw new Error(`No recent NEXRAD Level II scans found for ${stationId}`);
    }

    const target = scanKey
      ? scans.find((s) => s.key === scanKey) ?? scans[scans.length - 1]
      : scans[scans.length - 1];

    const sizeMb = (target.size / (1024 * 1024)).toFixed(1);
    post({
      type: 'progress',
      requestId,
      stage: `Streaming ${stationId} ${target.label} (${sizeMb} MB)…`,
      scans,
    });

    const res = await fetch(target.url, { mode: 'cors', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Failed downloading scan (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    if (controller.signal.aborted) return;

    post({
      type: 'progress',
      requestId,
      stage: `Decoding BZip2 + Message 31 sweeps…`,
      scans,
    });

    const volume = parseNexradLevel2(buf, stationId, target.key);
    if (controller.signal.aborted) return;

    // Collect transferable Float32Array buffers for zero-copy handoff to main thread
    const transferables: Transferable[] = [];
    for (const tilt of volume.tilts) {
      transferables.push(tilt.azimuths.buffer);
      for (const slice of Object.values(tilt.moments)) {
        if (slice) transferables.push(slice.values.buffer);
      }
    }

    (self as unknown as Worker).postMessage(
      { type: 'volume', requestId, volume, scans } satisfies WorkerResponse,
      transferables,
    );
  } catch (err) {
    if (controller.signal.aborted) return;
    const message = err instanceof Error ? err.message : 'Unknown NEXRAD decode error';
    post({ type: 'error', requestId, message });
  }
};

function post(msg: WorkerResponse): void {
  (self as unknown as Worker).postMessage(msg);
}
