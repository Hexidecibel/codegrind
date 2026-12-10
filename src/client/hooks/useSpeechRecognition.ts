// =============================================================================
// useSpeechRecognition — the browser's own speech-to-text (Web Speech API)
// =============================================================================
// Continuous, interim results, en-US. Chrome/Edge/Safari ship it (Chrome sends
// audio to its own service); Firefox does not — `supported` is false there and
// the page keeps its textarea. Finalized text is handed to `onFinal` one
// chunk at a time, so the caller decides WHICH stream it lands in (Phase 2's
// problem / thinking switch). `interim` is the not-yet-final tail, for display.
//
// Chrome ends a continuous session on its own after a stretch of silence; while
// the caller still wants to listen we restart it (`wantRef`).

import { useCallback, useEffect, useRef, useState } from 'react';

interface SpeechResultLike {
  isFinal: boolean;
  0: { transcript: string };
}
interface SpeechEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechResultLike>;
}
interface RecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SpeechEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}
type RecognitionCtor = new () => RecognitionLike;

function ctor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function speechSupported(): boolean {
  return ctor() !== null;
}

export function useSpeechRecognition(onFinal: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<RecognitionLike | null>(null);
  const wantRef = useRef(false);
  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;
  const supported = speechSupported();

  const stop = useCallback(() => {
    wantRef.current = false;
    setListening(false);
    setInterim('');
    recRef.current?.stop();
  }, []);

  const start = useCallback(() => {
    const C = ctor();
    if (!C || wantRef.current) return;
    setError(null);
    let rec = recRef.current;
    if (!rec) {
      rec = new C();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      rec.onresult = (e) => {
        let tail = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          const t = r[0]?.transcript ?? '';
          if (r.isFinal) {
            if (t.trim()) onFinalRef.current(t.trim());
          } else tail += t;
        }
        setInterim(tail);
      };
      rec.onerror = (e) => {
        // 'no-speech' and 'aborted' are routine; the rest end the session.
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        setError(e.error === 'not-allowed' ? 'Microphone permission was denied.' : `Speech error: ${e.error}`);
        wantRef.current = false;
        setListening(false);
      };
      rec.onend = () => {
        setInterim('');
        if (wantRef.current) {
          try {
            recRef.current?.start();
          } catch {
            wantRef.current = false;
            setListening(false);
          }
        } else setListening(false);
      };
      recRef.current = rec;
    }
    wantRef.current = true;
    try {
      rec.start();
      setListening(true);
    } catch {
      // already started
      setListening(true);
    }
  }, []);

  const toggle = useCallback(() => (wantRef.current ? stop() : start()), [start, stop]);

  useEffect(
    () => () => {
      wantRef.current = false;
      recRef.current?.abort();
    },
    []
  );

  return { supported, listening, interim, error, start, stop, toggle };
}
