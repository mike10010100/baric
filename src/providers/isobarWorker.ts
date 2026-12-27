import {
  createEmptyIsobarBundle,
  generateIsobarsFromGrid,
  type IsobarFieldInput,
  type IsobarGeoJsonBundle,
} from './isobars';

export interface IsobarWorkerRequest {
  requestId: number;
  input: IsobarFieldInput;
}

export interface IsobarWorkerResponse {
  requestId: number;
  bundle: IsobarGeoJsonBundle;
  error?: string;
}

self.addEventListener('message', (ev: MessageEvent<IsobarWorkerRequest>) => {
  if (ev.origin && ev.origin !== self.location.origin) return;
  const data = ev.data;
  if (!data || typeof data.requestId !== 'number') return;
  try {
    const bundle = generateIsobarsFromGrid(data.input);
    const res: IsobarWorkerResponse = { requestId: data.requestId, bundle };
    (self as unknown as Worker).postMessage(res);
  } catch (err) {
    const res: IsobarWorkerResponse = {
      requestId: data.requestId,
      bundle: createEmptyIsobarBundle(),
      error: err instanceof Error ? err.message : 'Isobar computation failed',
    };
    (self as unknown as Worker).postMessage(res);
  }
});
