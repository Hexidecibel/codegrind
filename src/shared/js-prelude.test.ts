import { describe, expect, it } from 'vitest';
import { MINHEAP_PRELUDE, withMinHeapPrelude } from './js-prelude.js';

// Same assembly the runner uses: new Function(`${code}\n;return ...`).
const run = (code: string, expr: string) => new Function(`${code}\n;return (${expr});`)();

describe('withMinHeapPrelude', () => {
  it('is a no-op when off', () => {
    expect(withMinHeapPrelude('const a=1;', false)).toBe('const a=1;');
    expect(() => run(withMinHeapPrelude('', false), 'new MinHeap()')).toThrow();
  });
  it('provides a working MinHeap when on', () => {
    const code = withMinHeapPrelude('function f(a){const h=new MinHeap();a.forEach(x=>h.push(x));const o=[];while(h.size())o.push(h.pop());return [o,h.pop(),h.peek()]}', true);
    expect(run(code, 'f([5,1,4,2,3])')).toEqual([[1, 2, 3, 4, 5], undefined, undefined]);
  });
  it('honours a custom comparator (max-heap)', () => {
    const code = withMinHeapPrelude('', true);
    expect(run(code, '(()=>{const h=new MinHeap((a,b)=>b-a);[1,9,3].forEach(x=>h.push(x));return h.pop()})()')).toBe(9);
  });
  it('does not break a solution defining its own MinHeap (class, function, const)', () => {
    for (const own of ['class MinHeap{ v(){return 7} }', 'function MinHeap(){ this.v=()=>7 }', 'const MinHeap = class { v(){return 7} };']) {
      const code = withMinHeapPrelude(`${own}\nfunction f(){return new MinHeap().v()}`, true);
      expect(run(code, 'f()')).toBe(7);
    }
  });
  it('adds no newline, so error line numbers are unshifted', () => {
    expect(MINHEAP_PRELUDE).not.toContain('\n');
    const code = withMinHeapPrelude('\n\nthrow new Error("x")', true);
    expect(code.split('\n').length).toBe('\n\nthrow new Error("x")'.split('\n').length);
  });
});
