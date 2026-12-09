import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

type RequestId = string | number;

interface InFlight {
  controller: AbortController;
  /** 연결(전송) 신호와의 연결을 푼다(연결 신호에 요청마다 리스너가 쌓이지 않게) */
  unlink(): void;
}

/**
 * 원격 연결(StreamableHTTPClientTransport) 하나의 HTTP 요청을 JSON-RPC 요청 id 별로 추적한다(2026-12-10 A3a 리뷰 2라운드).
 *
 * SDK(1.32.2) 전송은 연결 하나에 AbortController 하나만 두어, 요청 하나만 취소할 수 없다. 그래서 응답이 멈춰 SDK 요청 시간이 지나거나
 * 호스트가 취소해도(SDK 가 notifications/cancelled 를 보냄) 원래 HTTP 요청은 소켓과 서버 작업을 계속 잡고 있었다(Codex medium).
 * 이 fetch 는 요청마다 따로 AbortController 를 두고, 아직 응답이 오지 않은 요청의 notifications/cancelled 가 오면 그 HTTP 요청을 끊고
 * 알림은 그대로 보낸다(MCP 스펙: 연결 끊김만으로 취소로 보지 않으므로 알림도 보낸다).
 *
 * 이미 응답을 받았거나 HTTP 오류로 끝난 요청의 취소 알림은 원격에 보내지 않고 여기서 202 로 끝낸다. 중계기는 요청이 끝날 때마다
 * 그 요청의 신호를 끊어 SDK 가 응답·진행 처리기를 지우게 하는데(proxy.ts withRemote), 이때 SDK 가 보내는 취소 알림이 원격에 쓸데없는
 * POST 를 늘리지 않게 하려는 것이다(429 뒤에 요청을 더 보내지 않는다).
 */
export interface RequestLedger {
  /** 전송에 넘길 fetch */
  fetch: FetchLike;
  /** 연결 전에 전송에 단다: 응답(결과·JSON-RPC 오류)을 받은 요청을 추적에서 뺀다(SDK Protocol.connect 가 앞서 단 onmessage 를 먼저 부른다) */
  attach(transport: Transport): void;
  /** 추적 중인(응답을 아직 못 받은) HTTP 요청 수 */
  readonly size: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isRequestId = (value: unknown): value is RequestId => typeof value === 'string' || typeof value === 'number';

/** POST 본문(JSON-RPC 메시지 하나 또는 배열)에서 요청 id 와 취소 알림 대상 id 를 읽는다 */
function messagesOf(body: unknown): { requests: RequestId[]; cancels: RequestId[]; onlyCancels: boolean } {
  const requests: RequestId[] = [];
  const cancels: RequestId[] = [];
  let parsed: unknown;
  try {
    parsed = typeof body === 'string' ? JSON.parse(body) : undefined;
  } catch {
    parsed = undefined;
  }
  const messages = Array.isArray(parsed) ? parsed : parsed === undefined ? [] : [parsed];
  let others = 0;
  for (const message of messages) {
    if (!isRecord(message) || typeof message.method !== 'string') {
      others += 1;
      continue;
    }
    if (message.method === 'notifications/cancelled' && isRecord(message.params) && isRequestId(message.params.requestId)) {
      cancels.push(message.params.requestId);
      continue;
    }
    if (isRequestId(message.id)) requests.push(message.id);
    others += 1;
  }
  return { requests, cancels, onlyCancels: cancels.length > 0 && others === 0 };
}

function abortError(): Error {
  const error = new Error('The request was cancelled before it was sent');
  error.name = 'AbortError';
  return error;
}

export function createRequestLedger(baseFetch: FetchLike = (url, init) => fetch(url, init)): RequestLedger {
  const inFlight = new Map<RequestId, InFlight>();
  // 요청을 보내기도 전에 온 취소(호스트가 보내자마자 취소): 그 요청은 보내지 않는다
  const cancelledBeforeSend = new Set<RequestId>();
  let highestSent = -1;

  const release = (id: RequestId): InFlight | undefined => {
    const entry = inFlight.get(id);
    if (!entry) return undefined;
    inFlight.delete(id);
    entry.unlink();
    return entry;
  };

  const track = (id: RequestId, outer: AbortSignal | null | undefined): AbortController => {
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(outer?.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    inFlight.set(id, { controller, unlink: () => outer?.removeEventListener('abort', onOuterAbort) });
    if (typeof id === 'number' && id > highestSent) highestSent = id;
    return controller;
  };

  const trackedFetch: FetchLike = async (url, init) => {
    if (!init || init.method !== 'POST') return baseFetch(url, init);
    const { requests, cancels, onlyCancels } = messagesOf(init.body);
    let forward = !onlyCancels;
    for (const id of cancels) {
      const entry = release(id);
      if (entry) {
        // 아직 응답이 오지 않은 요청: HTTP 요청을 끊고 취소 알림도 보낸다
        entry.controller.abort();
        forward = true;
      } else if (typeof id === 'number' && id > highestSent) {
        cancelledBeforeSend.add(id);
      }
    }
    if (!forward) return new Response(null, { status: 202 });
    if (requests.length !== 1) return baseFetch(url, init);
    const [id] = requests as [RequestId];
    if (cancelledBeforeSend.delete(id)) throw abortError();
    const controller = track(id, init.signal);
    try {
      const response = await baseFetch(url, { ...init, signal: controller.signal });
      // HTTP 오류 응답이면 SDK 가 본문만 읽고 오류를 던진다(이 요청은 끝)
      if (!response.ok) release(id);
      return response;
    } catch (error) {
      release(id);
      throw error;
    }
  };

  return {
    fetch: trackedFetch,
    attach(transport) {
      transport.onmessage = (message) => {
        if (isRecord(message) && !('method' in message) && isRequestId(message.id) && ('result' in message || 'error' in message)) {
          release(message.id);
        }
      };
    },
    get size() {
      return inFlight.size;
    },
  };
}
