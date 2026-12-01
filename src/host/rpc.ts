import { Remote, RemoteError, TypertRemoteService, type RemoteErrorCode } from '@deepseek-ai/dsh-typert-protocol';

declare module '@deepseek-ai/dsh-typert-protocol/types' {
  interface RemoteErrorDetailsMap {
    'autocompact/not-found': Record<string, unknown>;
    'autocompact/unauthorized': Record<string, unknown>;
    'autocompact/error': Record<string, unknown>;
  }
}

export type AutocompactRpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

export type AutocompactRpcHandler = (
  endpoint: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  peer?: unknown,
) => Promise<AutocompactRpcResult>;

type Payload = Record<string, unknown>;

export class AutocompactRpcService extends TypertRemoteService {
  constructor(
    ctx: any,
    private readonly handler: AutocompactRpcHandler,
  ) {
    super(ctx, 'dshAutocompact');
  }

  private async invoke(endpoint: string, payload: Payload, signal: AbortSignal): Promise<unknown> {
    const result = await this.handler(endpoint, payload, signal, this.ctx.invocation?.peer);
    if (!result.ok) {
      throw new RemoteError(
        result.error.code as RemoteErrorCode,
        result.error.message,
        result.error.details ?? {},
      );
    }
    return result.value;
  }

  @Remote
  async call(endpoint: string, payload: Payload, signal: AbortSignal) {
    return this.invoke(endpoint, payload, signal);
  }

  @Remote
  async getSessionStats(payload: Payload, signal: AbortSignal) {
    return this.invoke('getSessionStats', payload, signal);
  }

  @Remote
  async getGlobalStats(payload: Payload, signal: AbortSignal) {
    return this.invoke('getGlobalStats', payload, signal);
  }

  @Remote
  async getSettings(payload: Payload, signal: AbortSignal) {
    return this.invoke('getSettings', payload, signal);
  }

  @Remote
  async updateSettings(payload: Payload, signal: AbortSignal) {
    return this.invoke('updateSettings', payload, signal);
  }

  @Remote
  async compactNow(payload: Payload, signal: AbortSignal) {
    return this.invoke('compactNow', payload, signal);
  }

  @Remote
  async resetStats(payload: Payload, signal: AbortSignal) {
    return this.invoke('resetStats', payload, signal);
  }

  @Remote
  async wait(payload: Payload, signal: AbortSignal) {
    return this.invoke('wait', payload, signal);
  }
}
