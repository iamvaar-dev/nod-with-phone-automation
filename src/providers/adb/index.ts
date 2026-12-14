import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AdbError, type AdbPort, type AdbToolResult } from '../../ports/adb.ts';

const execFileAsync = promisify(execFile);
const SERIAL_RE = /^[A-Za-z0-9._:-]+$/;
const require = createRequire(import.meta.url);
const SCREEN_CACHE_MS = 300;
const SCREEN_BUFFER_BYTES = 16 * 1024 * 1024;
const REMOTE_SCRCPY_JAR = '/data/local/tmp/scrcpy-server.jar';

function assertValidSerial(serial: string): void {
  if (!serial || !SERIAL_RE.test(serial)) {
    throw new AdbError('invalid_argument', 'Invalid mobile device identifier.');
  }
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function resolveScrcpyInfo(): Promise<{ version: string; serverPath: string }> {
  const { stdout } = await execFileAsync('scrcpy', ['--version'], {
    timeout: 5000,
    encoding: 'utf8',
  });
  const versionMatch = stdout.match(/scrcpy\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
  const version = versionMatch?.[1] ?? '3.0';

  const envPath = process.env.SCRCPY_SERVER_PATH;
  if (envPath && existsSync(envPath)) {
    return { version, serverPath: envPath };
  }

  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const { stdout: binOut } = await execFileAsync(whichCmd, ['scrcpy'], {
    timeout: 5000,
    encoding: 'utf8',
  }).catch(() => ({ stdout: '' }));
  const binPath = binOut.trim().split(/\r?\n/)[0];
  if (binPath) {
    const resolvedBin = realpathSync(binPath);
    const candidates = [
      join(dirname(resolvedBin), 'scrcpy-server'),
      join(dirname(resolvedBin), '..', 'share', 'scrcpy', 'scrcpy-server'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return { version, serverPath: candidate };
      }
    }
  }

  const fallback = '/opt/homebrew/share/scrcpy/scrcpy-server';
  if (existsSync(fallback)) {
    return { version, serverPath: fallback };
  }
  throw new AdbError('command_failed', 'Unable to locate scrcpy-server binary.');
}

async function connectWithRetry(
  port: number,
  signal: AbortSignal,
  hasExited: () => boolean,
): Promise<net.Socket> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (signal.aborted || hasExited()) {
      throw new AdbError('command_failed', 'scrcpy-server stopped before accepting connections.');
    }
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1');
        const onError = (err: Error) => {
          s.destroy();
          reject(err);
        };
        s.once('error', onError);
        s.once('connect', () => {
          s.removeListener('error', onError);
          resolve(s);
        });
      });
      return socket;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new AdbError('command_failed', 'Timed out waiting for scrcpy-server video socket.');
}

export function normalizeMobileMcpResult(raw: unknown): AdbToolResult {
  const result = (raw ?? {}) as {
    isError?: boolean;
    content?: Array<{
      type?: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
  };
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  let image: string | undefined;
  let mimeType: string | undefined;

  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'image' && typeof block.data === 'string') {
      image = block.data;
      mimeType = typeof block.mimeType === 'string' ? block.mimeType : 'image/png';
    }
  }

  return {
    ...(textParts.length ? { text: textParts.join('\n') } : {}),
    ...(image ? { image, mimeType } : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}

export class MobileMcpProvider implements AdbPort {
  private readonly entryPath: string;
  private readonly autoScrcpy: boolean;
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connecting: Promise<Client> | null = null;
  private readonly mirrorProcesses = new Map<string, ChildProcess>();
  private readonly screenCache = new Map<string, { at: number; bytes: Buffer }>();
  private readonly screenInFlight = new Map<string, Promise<Buffer>>();
  private scrcpyInfoPromise: Promise<{ version: string; serverPath: string }> | null = null;

  constructor(
    entryPath = require.resolve('@mobilenext/mobile-mcp/lib/index.js'),
    options?: { autoScrcpy?: boolean },
  ) {
    this.entryPath = entryPath;
    this.autoScrcpy = options?.autoScrcpy ?? true;
  }

  private getScrcpyInfo() {
    if (!this.scrcpyInfoPromise) {
      this.scrcpyInfoPromise = resolveScrcpyInfo().catch((err) => {
        this.scrcpyInfoPromise = null;
        throw err;
      });
    }
    return this.scrcpyInfoPromise;
  }

  private async ensureClient(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [this.entryPath, '--stdio'],
        stderr: 'pipe',
      });
      const client = new Client({ name: 'nod-mobile', version: '1.0.0' });
      transport.onclose = () => {
        if (this.client === client) {
          this.client = null;
          this.transport = null;
        }
      };
      await client.connect(transport);
      this.client = client;
      this.transport = transport;
      return client;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async callTool(tool: string, args: Record<string, unknown>): Promise<AdbToolResult> {
    if (this.autoScrcpy && typeof args.device === 'string' && SERIAL_RE.test(args.device)) {
      if (!this.isMirroring(args.device)) {
        void this.mirror(args.device).catch(() => {});
      }
    }
    const client = await this.ensureClient();
    try {
      const raw = await client.callTool({ name: tool, arguments: args });
      const normalized = normalizeMobileMcpResult(raw);
      if (normalized.isError) {
        throw new AdbError('command_failed', normalized.text || `Mobile tool ${tool} failed.`);
      }
      return normalized;
    } catch (err) {
      if (err instanceof AdbError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('unauthorized')) {
        throw new AdbError(
          'device_unauthorized',
          'Device is unauthorized. Accept the USB debugging prompt on the phone.',
        );
      }
      if (message.includes('offline')) {
        throw new AdbError('device_offline', 'Device is offline.');
      }
      if (message.includes('not found')) {
        throw new AdbError('device_not_found', 'Mobile device not found.');
      }
      throw new AdbError('command_failed', `Mobile MCP ${tool} failed: ${message}`);
    }
  }

  async captureScreen(device: string): Promise<Buffer> {
    assertValidSerial(device);
    const cached = this.screenCache.get(device);
    if (cached && Date.now() - cached.at < SCREEN_CACHE_MS) {
      return cached.bytes;
    }
    const existing = this.screenInFlight.get(device);
    if (existing) return existing;

    const pending = execFileAsync('adb', ['-s', device, 'exec-out', 'screencap', '-p'], {
      timeout: 8000,
      maxBuffer: SCREEN_BUFFER_BYTES,
      encoding: 'buffer',
    })
      .then(({ stdout }) => {
        this.screenCache.set(device, { at: Date.now(), bytes: stdout });
        return stdout;
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AdbError('command_failed', `Screen capture failed: ${msg}`);
      })
      .finally(() => {
        this.screenInFlight.delete(device);
      });

    this.screenInFlight.set(device, pending);
    return pending;
  }

  async *openVideoStream(device: string, signal: AbortSignal): AsyncIterable<Buffer> {
    assertValidSerial(device);
    const { version, serverPath } = await this.getScrcpyInfo();
    const scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');
    const port = await allocateFreePort();

    await execFileAsync('adb', ['-s', device, 'push', serverPath, REMOTE_SCRCPY_JAR], {
      timeout: 10_000,
    });
    await execFileAsync(
      'adb',
      ['-s', device, 'forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`],
      { timeout: 5000 },
    );

    let exited = false;
    const serverProc = spawn(
      'adb',
      [
        '-s',
        device,
        'shell',
        `CLASSPATH=${REMOTE_SCRCPY_JAR}`,
        'app_process',
        '/',
        'com.genymobile.scrcpy.Server',
        version,
        `scid=${scid}`,
        'tunnel_forward=true',
        'cleanup=false',
        'audio=false',
        'control=false',
        'max_size=960',
        'max_fps=60',
        'video_bit_rate=4000000',
        'send_device_meta=false',
        'send_frame_meta=true',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    serverProc.on('exit', () => {
      exited = true;
    });

    let socket: net.Socket | null = null;
    const abortHandler = () => {
      socket?.destroy();
      serverProc.kill();
    };
    signal.addEventListener('abort', abortHandler, { once: true });

    try {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (signal.aborted || exited) break;
        socket = await connectWithRetry(port, signal, () => exited);
        let receivedAny = false;
        let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        let packetOffset = -1;
        try {
          for await (const rawChunk of socket) {
            if (signal.aborted) break;
            receivedAny = true;
            buffer = buffer.length
              ? Buffer.concat([buffer, rawChunk as Buffer])
              : (rawChunk as Buffer);

            if (packetOffset < 0) {
              if (buffer.length < 34) continue;
              const h264Idx = buffer.indexOf(Buffer.from('h264'));
              if (h264Idx < 0) continue;
              if (buffer.length >= h264Idx + 32 && buffer.readUInt32BE(h264Idx + 28) === 1) {
                packetOffset = h264Idx + 16;
              } else if (buffer.length >= h264Idx + 28 && buffer.readUInt32BE(h264Idx + 24) === 1) {
                packetOffset = h264Idx + 12;
              } else {
                packetOffset = h264Idx + 16;
              }
              buffer = buffer.subarray(packetOffset);
            }

            while (buffer.length >= 12) {
              const ptsHigh = buffer.readUInt32BE(0);
              const size = buffer.readUInt32BE(8);
              if (size === 0 || size > 16 * 1024 * 1024) {
                throw new AdbError('command_failed', `Invalid scrcpy packet size: ${size}`);
              }
              if (buffer.length < 12 + size) break;
              const payload = buffer.subarray(12, 12 + size);
              buffer = buffer.subarray(12 + size);

              const nalType = payload.length >= 5 ? payload[4]! & 0x1f : 0;
              const kind =
                nalType === 7 || nalType === 8 || ((ptsHigh & 0x40000000) !== 0 && nalType !== 5)
                  ? 0
                  : nalType === 5 || (ptsHigh & 0x20000000) !== 0
                    ? 1
                    : 2;

              const framed = Buffer.allocUnsafe(5 + payload.length);
              framed[0] = kind;
              framed.writeUInt32BE(payload.length, 1);
              payload.copy(framed, 5);
              yield framed;
            }
          }
        } catch (err) {
          if (!signal.aborted) throw err;
        }
        socket.destroy();
        socket = null;
        if (receivedAny || signal.aborted || exited) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      signal.removeEventListener('abort', abortHandler);
      socket?.destroy();
      serverProc.kill();
      await execFileAsync('adb', ['-s', device, 'forward', '--remove', `tcp:${port}`], {
        timeout: 3000,
      }).catch(() => {});
    }
  }

  isMirroring(device: string): boolean {
    const child = this.mirrorProcesses.get(device);
    return Boolean(child && child.exitCode === null && !child.killed);
  }

  async mirror(device: string): Promise<{ pid: number }> {
    assertValidSerial(device);
    const existing = this.mirrorProcesses.get(device);
    if (existing && existing.exitCode === null && !existing.killed) {
      return { pid: existing.pid ?? 0 };
    }
    const child = spawn('scrcpy', ['-s', device, '--window-title', `Nod Mobile: ${device}`], {
      detached: true,
      stdio: 'ignore',
    });
    this.mirrorProcesses.set(device, child);
    child.on('exit', () => {
      if (this.mirrorProcesses.get(device) === child) {
        this.mirrorProcesses.delete(device);
      }
    });
    child.on('error', () => {
      if (this.mirrorProcesses.get(device) === child) {
        this.mirrorProcesses.delete(device);
      }
    });
    child.unref();
    return { pid: child.pid ?? 0 };
  }

  async close(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    if (client) await client.close().catch(() => {});
    if (transport) await transport.close().catch(() => {});
  }
}
