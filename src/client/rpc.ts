export class RemoteCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RemoteCallError';
  }
}

export function unwrapRemote<T>(result: any): T {
  if (result && typeof result === 'object' && 'ok' in result) {
    if (result.ok) return result.value as T;
    const error = result.error ?? {};
    throw new RemoteCallError(
      error.code ?? 'autocompact/error',
      error.message ?? 'Auto-compact request failed',
      error.details,
    );
  }
  return result as T;
}

function remoteNamespace(ctx: any): any {
  try {
    const remote = (typeof ctx?.get === 'function' ? ctx.get('remote') : undefined) ?? ctx?.remote;
    return remote?.dshAutocompact;
  } catch {
    return undefined;
  }
}

export async function rpc(
  ctx: any,
  sessionId: string,
  endpoint: string,
  payload: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<any> {
  const args = sessionId ? { sessionId, ...payload } : { ...payload };
  const namespace = remoteNamespace(ctx);
  const method = namespace?.[endpoint];
  if (typeof method === 'function') {
    return unwrapRemote(await method.call(namespace, args, signal));
  }
  const response = await ctx.connection.rpc.call(
    '/api',
    'dshAutocompact/call',
    { args: { endpoint, payload: args } },
    signal,
  );
  return unwrapRemote(response);
}
