// =============================================================================
// js-prelude — the optional MinHeap the JavaScript runner can provide
// =============================================================================
// Setting "Provide MinHeap in JavaScript" (default OFF: the player wants to
// learn writing it first). When on, the prelude is PREPENDED to the solution on
// the SAME LINE as its first line (no newline added), so line numbers in error
// messages are unchanged. It only assigns `globalThis.MinHeap`, never declares
// a binding, so a solution with its own `class MinHeap` / `function MinHeap` /
// `const MinHeap` shadows it with no SyntaxError and no redeclaration clash.

export const JS_MINHEAP_KEY = 'js.minHeap';

export const MINHEAP_HINT = 'MinHeap available: new MinHeap(cmp) — size, peek, push, pop';

const MINHEAP_SOURCE =
  'class MinHeap{constructor(cmp=(a,b)=>a-b){this.h=[];this.cmp=cmp}size(){return this.h.length}peek(){return this.h[0]}push(x){const h=this.h;h.push(x);let i=h.length-1;while(i>0){const p=(i-1)>>1;if(this.cmp(h[i],h[p])>=0)break;[h[i],h[p]]=[h[p],h[i]];i=p}}pop(){const h=this.h,top=h[0],last=h.pop();if(h.length){h[0]=last;let i=0;while(true){const l=2*i+1,r=l+1;let m=i;if(l<h.length&&this.cmp(h[l],h[m])<0)m=l;if(r<h.length&&this.cmp(h[r],h[m])<0)m=r;if(m===i)break;[h[i],h[m]]=[h[m],h[i]];i=m}}return top}}';

/** One line, no newline. Defines nothing in the solution's scope. */
export const MINHEAP_PRELUDE = `if(typeof globalThis.MinHeap==="undefined")globalThis.MinHeap=${MINHEAP_SOURCE};`;

/** The solution as it should be run: prelude prepended on line 1 when enabled. */
export function withMinHeapPrelude(userCode: string, enabled: boolean): string {
  return enabled ? MINHEAP_PRELUDE + userCode : userCode;
}
