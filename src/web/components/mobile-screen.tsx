import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, apiResponse, apiStream, post } from '../lib/api';
import { Maximize2, Minimize2, Monitor, X } from './icons';
import { Button } from './ui';
import './mobile-screen.css';

export interface MobileLiveStatus {
  active: boolean;
  device: string | null;
  lastActivityAt: string | null;
  busy: boolean;
  mirroring: boolean;
}

const INITIAL_STATUS: MobileLiveStatus = {
  active: false,
  device: null,
  lastActivityAt: null,
  busy: false,
  mirroring: false,
};

function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function copyBuffer(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.length));
  out.set(src);
  return out;
}

function splitNalBodies(buf: Uint8Array): Uint8Array[] {
  const starts: Array<{ pos: number; len: number }> = [];
  for (let i = 0; i <= buf.length - 3; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) {
        starts.push({ pos: i, len: 3 });
        i += 2;
      } else if (i <= buf.length - 4 && buf[i + 2] === 0 && buf[i + 3] === 1) {
        starts.push({ pos: i, len: 4 });
        i += 3;
      }
    }
  }
  const bodies: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!.pos + starts[i]!.len;
    const end = i + 1 < starts.length ? starts[i + 1]!.pos : buf.length;
    if (end > start) bodies.push(buf.subarray(start, end));
  }
  return bodies;
}

function buildAvccDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(11 + sps.length + pps.length));
  out[0] = 1;
  out[1] = sps[1] ?? 0x64;
  out[2] = sps[2] ?? 0x00;
  out[3] = sps[3] ?? 0x1f;
  out[4] = 0xff;
  out[5] = 0xe1;
  out[6] = (sps.length >> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  const ppsOffset = 8 + sps.length;
  out[ppsOffset] = 1;
  out[ppsOffset + 1] = (pps.length >> 8) & 0xff;
  out[ppsOffset + 2] = pps.length & 0xff;
  out.set(pps, ppsOffset + 3);
  return out;
}

function toAvccChunk(nals: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const nal of nals) total += 4 + nal.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const nal of nals) {
    const len = nal.length;
    out[offset] = (len >>> 24) & 0xff;
    out[offset + 1] = (len >>> 16) & 0xff;
    out[offset + 2] = (len >>> 8) & 0xff;
    out[offset + 3] = len & 0xff;
    out.set(nal, offset + 4);
    offset += 4 + len;
  }
  return out;
}

function hexByte(n: number): string {
  return n.toString(16).padStart(2, '0');
}

export function useMobileLiveStatus(enabled = true) {
  const [status, setStatus] = useState<MobileLiveStatus>(INITIAL_STATUS);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      if (!document.hidden) {
        try {
          const next = await api<MobileLiveStatus>('/api/adb/status');
          if (!stopped) setStatus(next);
        } catch {}
      }
      if (!stopped) {
        timer = setTimeout(() => void poll(), 1200);
      }
    }

    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled]);

  async function open() {
    const next = await post<MobileLiveStatus>('/api/adb/open', {});
    setStatus(next);
  }

  async function close() {
    const next = await post<MobileLiveStatus>('/api/adb/close', {});
    setStatus(next);
  }

  return { status, open, close };
}

export function MobileScreenDrawer({
  status,
  onClose,
}: {
  status: MobileLiveStatus;
  onClose(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [ready, setReady] = useState(false);
  const [fallbackUrl, setFallbackUrl] = useState('');
  const [useFallback, setUseFallback] = useState(() => typeof VideoDecoder === 'undefined');
  const [error, setError] = useState('');
  const [launchingScrcpy, setLaunchingScrcpy] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const currentUrl = useRef('');
  const device = status.device;

  useEffect(() => {
    if (!status.active || !device || useFallback) return;
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout>;
    let controller = new AbortController();

    async function connectStream() {
      if (stopped || !device) return;
      controller = new AbortController();
      let decoder: VideoDecoder | null = null;
      let sps: Uint8Array<ArrayBuffer> | null = null;
      let pps: Uint8Array<ArrayBuffer> | null = null;
      let configured = false;
      let sawKeyframe = false;
      let timestampUs = 0;
      let pending: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));

      try {
        decoder = new VideoDecoder({
          output: (frame) => {
            const canvas = canvasRef.current;
            if (canvas) {
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
              }
              const ctx = canvas.getContext('2d');
              ctx?.drawImage(frame, 0, 0);
            }
            frame.close();
            if (!stopped) {
              setReady(true);
              setError('');
            }
          },
          error: (err) => {
            if (!stopped) {
              setError(err.message || 'Video decoder error');
              setUseFallback(true);
            }
          },
        });

        const configureIfReady = () => {
          if (!decoder || decoder.state === 'closed' || !sps || !pps) return;
          const codec = `avc1.${hexByte(sps[1] ?? 0x64)}${hexByte(sps[2] ?? 0x00)}${hexByte(sps[3] ?? 0x1f)}`;
          decoder.configure({
            codec,
            description: buildAvccDescription(sps, pps),
            optimizeForLatency: true,
          });
          configured = true;
          sawKeyframe = false;
        };

        const handlePacket = (kind: number, payload: Uint8Array) => {
          if (!decoder || decoder.state === 'closed' || !payload.length) return;
          const nals = splitNalBodies(payload);
          const sliceNals: Uint8Array[] = [];
          let hasIdr = kind === 1;

          for (const nal of nals) {
            const nalType = nal[0]! & 0x1f;
            if (nalType === 7) {
              sps = copyBuffer(nal);
            } else if (nalType === 8) {
              pps = copyBuffer(nal);
            } else {
              if (nalType === 5) hasIdr = true;
              sliceNals.push(nal);
            }
          }

          if (sps && pps && (!configured || kind === 0)) {
            configureIfReady();
          }
          if (!sliceNals.length || !configured) return;

          if (hasIdr) {
            timestampUs += 16667;
            decoder.decode(
              new EncodedVideoChunk({
                type: 'key',
                timestamp: timestampUs,
                data: toAvccChunk(sliceNals),
              }),
            );
            sawKeyframe = true;
            return;
          }

          if (sawKeyframe) {
            timestampUs += 16667;
            decoder.decode(
              new EncodedVideoChunk({
                type: 'delta',
                timestamp: timestampUs,
                data: toAvccChunk(sliceNals),
              }),
            );
          }
        };

        await apiStream(
          `/api/adb/stream?device=${encodeURIComponent(device)}`,
          {
            cache: 'no-store',
            signal: controller.signal,
          },
          async (body) => {
            const reader = body.getReader();
            try {
              while (!stopped) {
                const { done, value } = await reader.read();
                if (done || !value) break;
                pending = pending.length ? concatBytes([pending, value]) : copyBuffer(value);

                while (pending.length >= 5) {
                  const kind = pending[0]!;
                  const size =
                    ((pending[1]! << 24) >>> 0) +
                    (pending[2]! << 16) +
                    (pending[3]! << 8) +
                    pending[4]!;
                  if (size <= 0 || size > 16 * 1024 * 1024) {
                    pending = new Uint8Array(new ArrayBuffer(0));
                    break;
                  }
                  if (pending.length < 5 + size) break;
                  const payload = pending.subarray(5, 5 + size);
                  handlePacket(kind, payload);
                  pending = copyBuffer(pending.subarray(5 + size));
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
          },
        );
      } catch (err) {
        if (!stopped) {
          setError(err instanceof Error ? err.message : 'Reconnecting live stream…');
        }
      } finally {
        if (decoder && decoder.state !== 'closed') {
          try {
            decoder.close();
          } catch {}
        }
      }

      if (!stopped && !useFallback) {
        retryTimer = setTimeout(() => void connectStream(), 600);
      }
    }

    void connectStream();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(retryTimer);
      setReady(false);
    };
  }, [status.active, device, useFallback]);

  useEffect(() => {
    if (!status.active || !device || !useFallback) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();

    async function frame() {
      if (!document.hidden && device) {
        try {
          const res = await apiResponse(`/api/adb/screen?device=${encodeURIComponent(device)}`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal: controller.signal,
          });
          if (stopped) return;
          if (res.ok) {
            const blob = await res.blob();
            if (stopped) return;
            const next = URL.createObjectURL(blob);
            const prev = currentUrl.current;
            currentUrl.current = next;
            setFallbackUrl(next);
            if (prev) URL.revokeObjectURL(prev);
          }
        } catch {}
      }
      if (!stopped) timer = setTimeout(() => void frame(), 450);
    }

    void frame();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
      if (currentUrl.current) {
        URL.revokeObjectURL(currentUrl.current);
        currentUrl.current = '';
      }
    };
  }, [status.active, device, useFallback]);

  async function launchScrcpy() {
    if (!device || launchingScrcpy) return;
    setLaunchingScrcpy(true);
    try {
      await post('/api/adb/mirror', { device });
    } finally {
      setLaunchingScrcpy(false);
    }
  }

  return (
    <aside
      className={`artifact-drawer mobile-screen-drawer${expanded ? ' is-expanded' : ''}`}
      style={{ '--artifact-drawer-width': '340px' } as CSSProperties}
      aria-label="Live phone screen"
    >
      <div className="artifact-drawer-panel">
        <header className="artifact-drawer-header">
          <div className="artifact-drawer-title">
            <h2>Phone Live</h2>
          </div>
          <div className="artifact-drawer-actions">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Open scrcpy window"
              title="Open scrcpy window"
              disabled={!device || launchingScrcpy}
              onClick={() => void launchScrcpy()}
            >
              <Monitor size={16} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={expanded ? 'Exit full screen' : 'Full screen'}
              title={expanded ? 'Exit full screen' : 'Full screen'}
              aria-pressed={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close phone view"
              title="Close"
              onClick={onClose}
            >
              <X size={16} />
            </Button>
          </div>
        </header>
        <div className="mobile-screen-meta">
          <span className={`mobile-screen-badge${status.busy ? ' is-busy' : ''}`}>
            <span className="mobile-screen-dot" />
            {status.busy ? 'Controlling' : ready && !useFallback ? 'Live 60fps' : 'Live'}
          </span>
          <span>{device ?? 'No device'}</span>
          {status.mirroring && <span>· scrcpy on</span>}
        </div>
        <div className="mobile-screen-body">
          {!useFallback ? (
            <>
              <canvas
                ref={canvasRef}
                className="mobile-screen-frame"
                style={{ display: ready ? 'block' : 'none' }}
              />
              {!ready && <p className="mobile-screen-empty">{error || 'Starting live stream…'}</p>}
            </>
          ) : fallbackUrl ? (
            <img
              className="mobile-screen-frame"
              src={fallbackUrl}
              alt={device ? `Live screen of ${device}` : 'Live phone screen'}
            />
          ) : (
            <p className="mobile-screen-empty">{error || 'Loading phone screen…'}</p>
          )}
        </div>
      </div>
    </aside>
  );
}
