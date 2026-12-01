export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';

export class BlockAssembler {
  finish: any = { kind: 'stop' };
  usage: any = undefined;
  private textChunks: string[] = [];

  push(chunk: any): void {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
      this.textChunks.push(chunk.text);
    } else if (chunk?.type === 'usage') {
      this.usage = chunk.usage;
    } else if (chunk?.type === 'finish') {
      this.finish = chunk;
    }
  }

  blocks() {
    return [{ type: 'text', text: this.textChunks.join('') }];
  }
}

export function createUserMessage(input: { content: any[]; source?: any }) {
  return { role: 'user', content: input.content, ...(input.source ? { source: input.source } : {}) };
}

export function freezeMessage<T>(message: T): T {
  return message;
}

export function errorChain(error: unknown) {
  return error instanceof Error ? { message: error.message } : { message: String(error) };
}
