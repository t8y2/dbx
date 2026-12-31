import { sortGridColumn, type GridSortInput } from "./dataGridSort";

self.onmessage = ({ data }: MessageEvent<GridSortInput>) => {
  const positions = Uint32Array.from(sortGridColumn(data));
  self.postMessage(positions, { transfer: [positions.buffer] });
};
