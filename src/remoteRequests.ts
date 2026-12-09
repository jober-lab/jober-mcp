import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

type RequestId = string | number;

interface InFlight {
  controller: AbortController;
  /** 연결(전송) 신호와의 연결을 푼다(연결 신호에 요청마다 리스너가 쌓이지 않게) */
  unlink(): void;
  /** 원격이 이미 HTTP 오류 상태(4xx·5xx)로 답했다(본문만 남음): 취소되면 본문만 끊고 취소 알림은 원격에 보내지 않는다 */
  answered: boolean;
}

/**
 * 원격 연결(StreamableHTTPClientTransport) 하나의 HTTP 요청을 JSON-RPC 요청 id 별로 추적한다(2026-12-10 A3a 리뷰 2라운드).
 *
 * SDK(1.32.2) 전송은 연결 하나에 AbortController 하나만 두어, 요청 하나만 취소할 수 없다. 그래서 응답이 멈춰 SDK 요청 시간이 지나거나
 * 호스트가 취소해도(SDK 가 notifications/cancelled 를 보냄) 원래 HTTP 요청은 소켓과 서버 작업을 계속 잡고 있었다(Codex medium).
 * 이 fetch 는 요청마다 따로 AbortController 를 두고, 아직 응답이 끝나지 않은 요청의 notifications/cancelled 가 오면 그 HTTP 요청을 끊고
 * 알림은 그대로 보낸다(MCP 스펙: 연결 끊김만으로 취소로 보지 않으므로 알림도 보낸다).
 *
 * 응답 본문을 다 받을 때까지(또는 본문이 끊길 때까지) 추적한다(A3a 리뷰 3라운드 Codex medium: 503 등 오류 헤더는 왔는데 본문이 끝나지 않으면
 * 헤더만 보고 추적을 풀어, 시간 초과·호스트 취소 뒤에도 HTTP 요청이 살아 있었다). 오류 상태로 이미 답한 요청은 본문만 끊고 취소 알림은 보내지 않는다.
 *
 * 이미 응답을 받았거나 응답 본문이 끝난(HTTP 오류·도중 끊김·예상 밖 형식) 요청의 취소 알림은 원격에 보내지 않고 여기서 202 로 끝낸다.
 * 중계기는 실패한 요청의 신호를 끊어 SDK 가 응답·진행 처리기를 지우게 하는데(proxy.ts withRemote), 이때 SDK 가 보내는 취소 알림이 원격에
 * 쓸데없는 POST 를 늘리지 않게 하려는 것이다(429 뒤에 요청을 더 보내지 않는다).
 */
export interface RequestLedger {
  /** 전송에 넘길 fetch */
  fetch: FetchLike;
  /**
   * 연결 전에 전송에 단다: 응답(결과·JSON-RPC 오류)을 받은 요청을 추적에서 빼고(SDK Protocol.connect 가 앞서 단 onmessage 를 먼저 부른다),
   * 보내기 시작한(transport.send) 요청 id 를 fetch 전에 기억한다(보내기 전 취소 판정)
   */
  attach(transport: Transport): void;
  /** 추적 중인(응답을 아직 다 받지 못한) HTTP 요청 수 */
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

/** 보내는 JSON-RPC 메시지(하나 또는 배열)의 요청 id */
function requestIdsOf(message: unknown): RequestId[] {
  const messages: unknown[] = Array.isArray(message) ? message : [message];
  const ids: RequestId[] = [];
  for (const item of messages) {
    if (isRecord(item) && typeof item.method === 'string' && isRequestId(item.id)) ids.push(item.id);
  }
  return ids;
}

function abortError(): Error {
  const error = new Error('The request was cancelled before it was sent');
  error.name = 'AbortError';
  return error;
}

/** 리다이렉트 응답(SDK fetchWithinOrigin 이 같은 출처면 같은 fetch 로 다시 따라간다): 본문을 감싸지 않는다 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** SDK 전송이 본문을 읽는 응답 형식(그 밖의 형식은 SDK 가 본문을 버리고 오류를 던진다) */
const READ_MEDIA_TYPES = new Set(['application/json', 'text/event-stream']);

function mediaTypeOf(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

/** 응답 본문이 끝나면(다 읽음·도중 끊김·버림) onEnd 를 한 번 부르는 같은 응답 */
function watchBody(response: Response, onEnd: () => void): Response {
  if (!response.body) {
    onEnd();
    return response;
  }
  const reader = response.body.getReader();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    onEnd();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        end();
        controller.error(error);
      }
    },
    async cancel(reason) {
      end();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createRequestLedger(baseFetch: FetchLike = (url, init) => fetch(url, init)): RequestLedger {
  const inFlight = new Map<RequestId, InFlight>();
  // 보내기 시작했지만(transport.send) 아직 fetch 전인 요청. 그사이 온 취소는 그 요청을 보내지 않게 표시한다(A3a 리뷰 3라운드 Gemini low:
  // 예전에는 '보낸 가장 큰 id' 하나로 판정해, 동시 요청의 fetch 순서가 바뀌면(6 이 5 보다 먼저) 5 의 보내기 전 취소를 놓쳤다)
  const queued = new Set<RequestId>();
  // 요청을 보내기도 전에 온 취소(호스트가 보내자마자 취소): 그 요청은 보내지 않는다
  const cancelledBeforeSend = new Set<RequestId>();

  const release = (id: RequestId): InFlight | undefined => {
    const entry = inFlight.get(id);
    if (!entry) return undefined;
    inFlight.delete(id);
    entry.unlink();
    return entry;
  };

  const track = (id: RequestId, outer: AbortSignal | null | undefined): InFlight => {
    queued.delete(id);
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(outer?.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    const entry: InFlight = { controller, unlink: () => outer?.removeEventListener('abort', onOuterAbort), answered: false };
    inFlight.set(id, entry);
    return entry;
  };

  const trackedFetch: FetchLike = async (url, init) => {
    if (!init || init.method !== 'POST') return baseFetch(url, init);
    const { requests, cancels, onlyCancels } = messagesOf(init.body);
    let forward = !onlyCancels;
    for (const id of cancels) {
      const entry = release(id);
      if (entry) {
        // 응답이 아직 끝나지 않은 요청: HTTP 요청(본문 포함)을 끊는다. 원격이 아직 답하지 않았으면 취소 알림도 보낸다
        entry.controller.abort();
        if (!entry.answered) forward = true;
      } else if (queued.has(id)) {
        cancelledBeforeSend.add(id);
      }
    }
    if (!forward) return new Response(null, { status: 202 });
    if (requests.length !== 1) return baseFetch(url, init);
    const [id] = requests as [RequestId];
    if (cancelledBeforeSend.delete(id)) throw abortError();
    const entry = track(id, init.signal);
    let response: Response;
    try {
      response = await baseFetch(url, { ...init, signal: entry.controller.signal });
    } catch (error) {
      release(id);
      throw error;
    }
    const done = () => {
      if (inFlight.get(id) === entry) release(id);
    };
    // 리다이렉트는 SDK 가 같은 fetch 로 다시 따라가거나(그때 다시 추적) 오류로 끝낸다
    if (REDIRECT_STATUSES.has(response.status)) {
      done();
      return response;
    }
    if (!response.ok) {
      entry.answered = true;
    } else if (response.status === 202 || !READ_MEDIA_TYPES.has(mediaTypeOf(response))) {
      // 202·예상 밖 형식(200 text/html 등): SDK 가 본문을 버린다. 응답이 끝난 요청이다(A3a 리뷰 3라운드 Gemini low)
      done();
      return response;
    }
    // 본문이 끝날 때까지 추적한다(오류 본문이 멈추면 시간 초과·취소 때 끊고, 200 본문이 도중에 끊기면 그 뒤 취소 알림은 보내지 않는다)
    return watchBody(response, done);
  };

  return {
    fetch: trackedFetch,
    attach(transport) {
      transport.onmessage = (message) => {
        if (isRecord(message) && !('method' in message) && isRequestId(message.id) && ('result' in message || 'error' in message)) {
          release(message.id);
        }
      };
      const send = transport.send.bind(transport);
      transport.send = async (message, options) => {
        const ids = requestIdsOf(message);
        for (const id of ids) queued.add(id);
        try {
          await send(message, options);
        } finally {
          for (const id of ids) {
            queued.delete(id);
            cancelledBeforeSend.delete(id);
          }
        }
      };
    },
    get size() {
      return inFlight.size;
    },
  };
}
