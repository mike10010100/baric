import {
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
}

self.onmessage = (ev: MessageEvent<IsobarWorkerRequest>) => {
  const { requestId, input } = ev.data;
  const bundle = generateIsobarsFromGrid(input);
  const res: IsobarWorkerResponse = { requestId, bundle };
  (self as unknown as Worker).postMessage(res);
};
