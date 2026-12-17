// The "Provide MinHeap in JavaScript" setting (default OFF).
import { getSetting, setSetting } from './db.js';
import { JS_MINHEAP_KEY } from '../../shared/js-prelude.js';

export function minHeapEnabled(): boolean {
  try {
    return getSetting<unknown>(JS_MINHEAP_KEY) === true;
  } catch {
    return false;
  }
}

export function setMinHeap(on: boolean): void {
  setSetting(JS_MINHEAP_KEY, on);
}
