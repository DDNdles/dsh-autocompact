export function Remote(_target: any, _key: string, descriptor: PropertyDescriptor) {
  return descriptor;
}

export class RemoteError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RemoteError';
  }
}

export class TypertRemoteService {
  constructor(
    readonly ctx: any,
    readonly namespace: string,
  ) {}
}
