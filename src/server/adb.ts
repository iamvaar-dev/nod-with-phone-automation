import type { FastifyInstance } from 'fastify';
import { AdbError, type AdbPort } from '../ports/adb.ts';

export const ADB_READ_TOOLS = new Set([
  'mobile_list_available_devices',
  'mobile_list_apps',
  'mobile_get_foreground_app',
  'mobile_get_screen_size',
  'mobile_list_elements_on_screen',
  'mobile_take_screenshot',
  'mobile_get_orientation',
  'mobile_get_device_logs',
  'mobile_list_crashes',
  'mobile_get_crash',
  'mirror',
]);

export const ADB_WRITE_TOOLS = new Set([
  'mobile_launch_app',
  'mobile_terminate_app',
  'mobile_clear_app_data',
  'mobile_install_app',
  'mobile_uninstall_app',
  'mobile_click_on_screen_at_coordinates',
  'mobile_double_tap_on_screen',
  'mobile_long_press_on_screen_at_coordinates',
  'mobile_drag_on_screen',
  'mobile_swipe_on_screen',
  'mobile_type_keys',
  'mobile_fill_text',
  'mobile_press_button',
  'mobile_open_url',
  'mobile_save_screenshot',
  'mobile_set_orientation',
  'mobile_fold_device',
  'mobile_set_location',
  'mobile_clipboard',
  'mobile_start_screen_recording',
  'mobile_stop_screen_recording',
  'mobile_batch_commands',
]);

const ACTIVE_WINDOW_MS = 10 * 60_000;

export function toAdbToolName(action: string): string | null {
  if (!action.startsWith('ADB_')) return null;
  const tool = action.slice('ADB_'.length).toLowerCase();
  if (ADB_READ_TOOLS.has(tool) || ADB_WRITE_TOOLS.has(tool)) {
    return tool;
  }
  return null;
}

export function isAdbAction(action: string): boolean {
  return toAdbToolName(action) !== null;
}

export function isAdbReadAction(action: string): boolean {
  const tool = toAdbToolName(action);
  return tool !== null && ADB_READ_TOOLS.has(tool);
}

export interface AdbExecutorOptions {
  adb: AdbPort;
  authorizeWrite: (action: string, args: Record<string, unknown>) => Promise<void>;
}

function firstOnlineDeviceId(text: string | undefined): string | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      devices?: Array<{ id?: unknown; state?: unknown }>;
    };
    const online = parsed.devices?.find((d) => typeof d.id === 'string' && d.state === 'online');
    if (online && typeof online.id === 'string') return online.id;
    const first = parsed.devices?.find((d) => typeof d.id === 'string');
    return first && typeof first.id === 'string' ? first.id : null;
  } catch {
    return null;
  }
}

export function createAdbService({ adb, authorizeWrite }: AdbExecutorOptions) {
  let activeDevice: string | null = null;
  let lastActivityAt = 0;
  let inFlight = 0;
  let dismissed = false;

  function markDeviceActive(device: string) {
    activeDevice = device;
    lastActivityAt = Date.now();
    dismissed = false;
  }

  function getStatus() {
    const recent = lastActivityAt > 0 && Date.now() - lastActivityAt < ACTIVE_WINDOW_MS;
    const active = Boolean(!dismissed && activeDevice && (inFlight > 0 || recent));
    return {
      active,
      device: activeDevice,
      lastActivityAt: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      busy: inFlight > 0,
      mirroring: activeDevice ? adb.isMirroring(activeDevice) : false,
    };
  }

  async function execute(action: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = toAdbToolName(action);
    if (!tool) {
      throw new AdbError('tool_not_allowed', `Unsupported mobile action: ${action}`);
    }

    if (!ADB_READ_TOOLS.has(tool)) {
      await authorizeWrite(action, args);
    }

    const normalizedArgs = { ...args };
    if (typeof normalizedArgs.device !== 'string' && typeof normalizedArgs.serial === 'string') {
      normalizedArgs.device = normalizedArgs.serial;
      delete normalizedArgs.serial;
    }

    if (typeof normalizedArgs.device === 'string' && normalizedArgs.device) {
      markDeviceActive(normalizedArgs.device);
    }

    inFlight += 1;
    try {
      if (tool === 'mirror') {
        const device = normalizedArgs.device;
        if (typeof device !== 'string' || !device) {
          throw new AdbError('invalid_argument', 'Missing or invalid "device" argument.');
        }
        return await adb.mirror(device);
      }

      const result = await adb.callTool(tool, normalizedArgs);
      if (tool === 'mobile_list_available_devices') {
        const found = firstOnlineDeviceId(result.text);
        if (found) markDeviceActive(found);
      }
      return result;
    } finally {
      inFlight = Math.max(0, inFlight - 1);
      if (activeDevice) lastActivityAt = Date.now();
    }
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/adb/status', async () => getStatus());

    app.get('/api/adb/screen', async (request, reply) => {
      const query = (request.query ?? {}) as { device?: unknown };
      const target = typeof query.device === 'string' && query.device ? query.device : activeDevice;
      if (!target) {
        return reply.code(404).send({ error: 'No active mobile device.' });
      }
      try {
        const bytes = await adb.captureScreen(target);
        reply.header('Cache-Control', 'no-store');
        reply.header('X-Screen-Captured-At', new Date().toISOString());
        return reply.type('image/png').send(bytes);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to capture phone screen.';
        return reply.code(502).send({ error: message });
      }
    });

    app.get('/api/adb/stream', async (request, reply) => {
      const query = (request.query ?? {}) as { device?: unknown };
      const target = typeof query.device === 'string' && query.device ? query.device : activeDevice;
      if (!target) {
        return reply.code(404).send({ error: 'No active mobile device.' });
      }
      const controller = new AbortController();
      reply.raw.on('close', () => controller.abort());
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders();
      try {
        for await (const chunk of adb.openVideoStream(target, controller.signal)) {
          if (controller.signal.aborted || reply.raw.destroyed) break;
          reply.raw.write(chunk);
        }
      } catch {}
      if (!reply.raw.destroyed) reply.raw.end();
    });

    app.post('/api/adb/mirror', async (request, reply) => {
      const body = (request.body ?? {}) as { device?: unknown };
      const target = typeof body.device === 'string' && body.device ? body.device : activeDevice;
      if (!target) {
        return reply.code(404).send({ error: 'No active mobile device.' });
      }
      const res = await adb.mirror(target);
      markDeviceActive(target);
      return res;
    });

    app.post('/api/adb/open', async (_request, reply) => {
      if (!activeDevice) {
        const listed = await adb.callTool('mobile_list_available_devices', {});
        const found = firstOnlineDeviceId(listed.text);
        if (!found) {
          return reply.code(404).send({ error: 'No connected Android device found.' });
        }
        markDeviceActive(found);
      } else {
        markDeviceActive(activeDevice);
      }
      return getStatus();
    });

    app.post('/api/adb/close', async () => {
      dismissed = true;
      return getStatus();
    });
  }

  return { execute, getStatus, registerRoutes };
}

export function createAdbExecutor(options: AdbExecutorOptions) {
  return createAdbService(options).execute;
}
