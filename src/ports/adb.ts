export type AdbErrorCode =
  | 'adb_not_found'
  | 'device_not_found'
  | 'device_unauthorized'
  | 'device_offline'
  | 'invalid_argument'
  | 'password_field_focused'
  | 'tool_not_allowed'
  | 'command_failed';

export class AdbError extends Error {
  readonly code: AdbErrorCode;

  constructor(code: AdbErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'AdbError';
  }
}

export interface AdbToolResult {
  text?: string;
  image?: string;
  mimeType?: string;
  isError?: boolean;
}

export interface AdbPort {
  callTool(tool: string, args: Record<string, unknown>): Promise<AdbToolResult>;
  captureScreen(device: string): Promise<Buffer>;
  openVideoStream(device: string, signal: AbortSignal): AsyncIterable<Buffer>;
  mirror(device: string): Promise<{ pid: number }>;
  isMirroring(device: string): boolean;
  close?(): Promise<void>;
}
