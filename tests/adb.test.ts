import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AdbError, type AdbPort } from '../src/ports/adb.ts';
import { normalizeMobileMcpResult } from '../src/providers/adb/index.ts';
import {
  createAdbExecutor,
  createAdbService,
  isAdbAction,
  isAdbReadAction,
  toAdbToolName,
} from '../src/server/adb.ts';

describe('mobile-mcp ADB provider and executor', () => {
  it('normalizes text and image blocks from MCP tool results', () => {
    const textResult = normalizeMobileMcpResult({
      content: [{ type: 'text', text: '{"devices":[]}' }],
    });
    assert.deepEqual(textResult, { text: '{"devices":[]}' });

    const imageResult = normalizeMobileMcpResult({
      content: [{ type: 'image', data: 'abc123', mimeType: 'image/jpeg' }],
    });
    assert.deepEqual(imageResult, { image: 'abc123', mimeType: 'image/jpeg' });
  });

  it('allows local mobile-mcp tools and blocks remote cloud tools', () => {
    assert.equal(
      toAdbToolName('ADB_MOBILE_LIST_AVAILABLE_DEVICES'),
      'mobile_list_available_devices',
    );
    assert.equal(isAdbAction('ADB_MOBILE_CLICK_ON_SCREEN_AT_COORDINATES'), true);
    assert.equal(isAdbReadAction('ADB_MOBILE_LIST_ELEMENTS_ON_SCREEN'), true);
    assert.equal(isAdbReadAction('ADB_MOBILE_CLICK_ON_SCREEN_AT_COORDINATES'), false);
    assert.equal(isAdbReadAction('ADB_MIRROR'), true);

    assert.equal(isAdbAction('ADB_MOBILE_ALLOCATE_REMOTE_DEVICE'), false);
    assert.equal(isAdbAction('ADB_MOBILE_LOGIN_TO_CLOUD_PROVIDER'), false);
  });

  it('gates write actions through authorizeWrite and activates live view on device use', async () => {
    const authorized: string[] = [];
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const fakeAdb: AdbPort = {
      callTool: async (tool, args) => {
        calls.push({ tool, args });
        if (tool === 'mobile_list_available_devices') {
          return { text: JSON.stringify({ devices: [{ id: 'dev1', state: 'online' }] }) };
        }
        return { text: 'ok' };
      },
      captureScreen: async () => Buffer.from('png'),
      openVideoStream: async function* () {},
      mirror: async () => ({ pid: 4321 }),
      isMirroring: () => false,
    };

    const service = createAdbService({
      adb: fakeAdb,
      authorizeWrite: async (action) => {
        authorized.push(action);
      },
    });
    assert.equal(service.getStatus().active, false);

    await service.execute('ADB_MOBILE_LIST_AVAILABLE_DEVICES', {});
    assert.equal(service.getStatus().active, true);
    assert.equal(service.getStatus().device, 'dev1');

    await service.execute('ADB_MOBILE_LIST_ELEMENTS_ON_SCREEN', { serial: 'dev1' });
    await service.execute('ADB_MIRROR', { device: 'dev1' });
    assert.equal(authorized.length, 0);
    assert.deepEqual(calls[1], {
      tool: 'mobile_list_elements_on_screen',
      args: { device: 'dev1' },
    });

    await service.execute('ADB_MOBILE_CLICK_ON_SCREEN_AT_COORDINATES', {
      device: 'dev1',
      ref: '@e5',
    });
    assert.deepEqual(authorized, ['ADB_MOBILE_CLICK_ON_SCREEN_AT_COORDINATES']);

    const execute = createAdbExecutor({
      adb: fakeAdb,
      authorizeWrite: async () => {},
    });
    await assert.rejects(
      () => execute('ADB_MOBILE_ALLOCATE_REMOTE_DEVICE', { platform: 'android' }),
      (err: unknown) => err instanceof AdbError && err.code === 'tool_not_allowed',
    );
  });
});
