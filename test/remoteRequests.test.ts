import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createRequestLedger } from '../src/remoteRequests.js';

describe('원격 요청 추적(remoteRequests.ts)', () => {
  // A3a 리뷰 3라운드 Gemini low: '보낸 가장 큰 id' 하나로 보내기 전 취소를 판정해, 동시 요청의 fetch 순서가 바뀌면(6 이 5 보다 먼저) 5 의 취소를 놓치고 5 를 보냈다
  it('동시 요청의 fetch 순서가 바뀌어도(6 이 5 보다 먼저) 보내기 전에 취소된 5 는 원격에 보내지 않는다', async () => {
    const posted: Array<{ id?: unknown; method?: unknown }> = [];
    const ledger = createRequestLedger(async (_url, init) => {
      posted.push(JSON.parse(String(init?.body)) as { id?: unknown; method?: unknown });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    // SDK StreamableHTTPClientTransport.send 처럼 fetch 전에 await 가 있는 전송(여기서는 요청마다 문을 열 때까지 기다린다)
    const gates = new Map<number, () => void>();
    const transport = {
      async start() {},
      async close() {},
      async send(message: JSONRPCMessage) {
        const id = (message as { id?: unknown }).id;
        if (typeof id === 'number') await new Promise<void>((resolve) => gates.set(id, resolve));
        await ledger.fetch('http://127.0.0.1/mcp', { method: 'POST', body: JSON.stringify(message) });
      },
    } as unknown as Transport;
    ledger.attach(transport);

    const send5 = transport.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'submit_send' } });
    const send6 = transport.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_job' } });
    gates.get(6)?.();
    await send6;
    // 5 는 아직 fetch 전: 이때 온 취소는 원격에 보내지 않고 5 도 보내지 않는다
    await transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'user cancelled' } });
    gates.get(5)?.();
    await expect(send5).rejects.toMatchObject({ name: 'AbortError' });
    expect(posted.map((message) => message.id ?? message.method)).toEqual([6]);
  });
});
