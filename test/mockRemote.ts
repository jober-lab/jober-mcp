import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

// 서버 키 모양과 같게 jbr_live_ + base62 32자(로컬 형식 검사 통과)
export const VALID_KEY = 'jbr_live_TESTKEY0000000000000000000000000';
export const GUIDE_PATH = '/ai-agent/v2/public/getting-started';

// 서버 툴 목록 전부(jober-api routes/mcp/tools.js 의 tools/list 순서와 같은 24개, 2026-12-08 ccg-rev R2 #13: 6개 누락분 보강).
// 2026-12-07 웹 parity 1단계: 원격처럼 대화형 agent_chat 을 맨 앞에 둔다. 3단계: 카드 버튼 agent_action 이 둘째
export const CONTRACT_TOOLS = [
  'agent_chat',
  'agent_action',
  'get_send_readiness',
  'draft_send',
  'answer_questions',
  'set_direct_link',
  'convert_message',
  'get_campaign',
  'update_campaign',
  'list_templates',
  'list_surveys',
  'generate_survey',
  'select_survey',
  'edit_page',
  'get_job',
  'preview_recipients',
  'commit_recipients',
  'send_test',
  'prepare_send',
  'submit_send',
  'cancel_scheduled_send',
  'get_campaign_results',
  'prepare_reminder',
  'list_campaigns',
];

// 원격이 annotations.readOnlyHint true 로 알리는 조회 툴(jober-api routes/mcp/tools.js, A3a 리뷰 2라운드: 결과를 못 받으면 다시 시도 안내)
export const READ_ONLY_TOOLS = ['get_send_readiness', 'list_templates', 'list_surveys', 'get_job', 'preview_recipients', 'get_campaign_results', 'list_campaigns'];

// tools/list 한 페이지 크기(24개를 두 페이지로: 커서 통과를 그대로 검증한다)
export const PAGE_SIZE = 12;

// 원격 agent_chat toResult 모양(jober-api routes/mcp/tools.js): 안내 글 + 턴 글 + 미리보기 PNG, structuredContent(notice·text = 같은 글 + 상태), 웹 턴 JSON 은 _meta['jober/turn']
// 1x1 투명 PNG(base64)
export const AGENT_CHAT_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const AGENT_CHAT_SESSION = 'mcp_TESTSESSION000000000000000000000';
const AGENT_CHAT_CAMPAIGN = '00000000-0000-0000-0000-000000000001';
// 원격 AgentChatService.agentChat 의 meta(웹 /chat 응답과 같은 턴 JSON)
export const AGENT_CHAT_TURN_META = {
  schemaVersion: 1,
  sessionId: AGENT_CHAT_SESSION,
  campaignUuid: AGENT_CHAT_CAMPAIGN,
  // jober-api contracts/turnContract.js 모양
  turn: {
    intentType: 'source_message_conversion',
    actionType: 'agent_draft_ready',
    cardVariant: 'agent-draft',
    card: { campaign: { uuid: AGENT_CHAT_CAMPAIGN, status: 'READY', revision: 1 } },
    text: '알림톡 초안을 만들었어요.',
  },
};
// 원격 AgentChatService.agentChat 의 data(structuredContent)
export const AGENT_CHAT_DATA = {
  notice: '[안내] 자버 화면과 같은 결과입니다.',
  text: ['알림톡 초안을 만들었어요.', '선택지:', '1) 이대로 좋아요', '2) 문구 고치기'].join(String.fromCharCode(10)),
  sessionId: AGENT_CHAT_SESSION,
  campaignUuid: AGENT_CHAT_CAMPAIGN,
  cardVariant: 'agent-draft',
  campaignStatus: 'READY',
  choices: [
    { n: 1, label: '이대로 좋아요' },
    { n: 2, label: '문구 고치기' },
  ],
  continueUrl: `https://jober.io/ai/agent?c=${AGENT_CHAT_SESSION}`,
  previewUrl: 'https://api.jober.io/ai-agent/v2/public/preview/test',
  previewAttached: true,
};
// MCP Apps 위젯(2026-12-09 웹 parity 4단계 A2): 서버는 위젯을 광고하는 연결(이 패키지 0.9.0 이상·직접 연결)이면 agent_chat·agent_action 툴 _meta.ui 에
// 위젯 리소스 주소(resourceUri)와 가시성을 싣는다(jober-api routes/mcp/widget/agentCard.js toolMetaFor, 주소 = ui://jober/agent-card.v<html sha256 앞 8자>).
// 이 모의 서버는 0.9.0 이상 연결의 응답을 흉내 낸다(구버전 User-Agent 구분은 jober-api 테스트가 본다)
export const WIDGET_URI = 'ui://jober/agent-card.v3cace021';
// 원격 MCP Apps 위젯 리소스(jober-api routes/mcp/widget/agentCard.js, 2026-12-09 웹 parity 4단계 A2) 모양: ui:// 주소에 html sha256 앞 8자, mimeType 은
// 스펙 2026-01-26 의 'text/html;profile=mcp-app', _meta.ui 에 csp(connectDomains 비움: 모든 데이터는 tools/call, resourceDomains = 글꼴·알림톡 그림·채널 프로필)·
// prefersBorder(위젯이 카드 테두리를 직접 그린다). domain 은 없다(A2 리뷰 1라운드: 호스트별 샌드박스 출처 형식이라 싣지 않음). 서버 값을 바꾸면 여기도 같이 바꾼다
export const WIDGET_RESOURCE = {
  uri: WIDGET_URI,
  name: 'jober-agent-card',
  title: '자버 AI 에이전트 카드',
  description: 'agent_chat·agent_action 결과(_meta jober/turn·jober/action)를 자버 웹과 같은 카드·버튼·알림톡 미리보기로 그리는 MCP Apps 위젯(한 파일 HTML)',
  mimeType: 'text/html;profile=mcp-app',
  _meta: {
    ui: {
      csp: { connectDomains: [], resourceDomains: ['https://jober.io', 'https://mud-kage.kakao.com', 'https://k.kakaocdn.net'] },
      prefersBorder: false,
    },
  },
};
export const WIDGET_HTML = '<!doctype html><html><body><div id="root">mock widget</div></body></html>';
// 옛 빌드 주소 템플릿(jober-api agentCard.js registerWidgetResource, A2 리뷰 1라운드 A2-2): templates/list 에만 싣고, 16진수 8자 주소로 읽으면 지금 위젯을 그 주소로 돌려준다
export const WIDGET_TEMPLATE = {
  name: 'jober-agent-card-builds',
  uriTemplate: 'ui://jober/agent-card.v{hash}',
  title: WIDGET_RESOURCE.title,
  description: '이전 빌드 주소(배포 중·툴 목록을 캐시한 호스트)로 읽어도 지금 위젯을 돌려준다',
  mimeType: WIDGET_RESOURCE.mimeType,
  _meta: WIDGET_RESOURCE._meta,
};
export const WIDGET_OLD_URI = 'ui://jober/agent-card.v00000000';
const WIDGET_BUILD_URI = /^ui:\/\/jober\/agent-card\.v[0-9a-f]{8}$/;

export function agentChatResult(args: Record<string, unknown>) {
  return {
    content: [
      { type: 'text' as const, text: '[안내] 자버 화면과 같은 결과입니다.' },
      { type: 'text' as const, text: `> ${String(args.message ?? args.choice ?? '')}\n1) 이대로 좋아요\n2) 문구 고치기` },
      { type: 'image' as const, data: AGENT_CHAT_PNG, mimeType: 'image/png' },
    ],
    structuredContent: AGENT_CHAT_DATA,
    _meta: { 'jober/turn': AGENT_CHAT_TURN_META },
  };
}

// 원격 agent_action toResult 모양(jober-api routes/mcp/tools.js, 2026-12-07 웹 parity 3단계): 안내 글 + 결과 글, 작은 structuredContent,
// 웹 카드 REST 응답과 같은 전체 결과는 _meta['jober/action']
export const AGENT_ACTION_META = {
  schemaVersion: 1,
  sessionId: AGENT_CHAT_SESSION,
  campaignUuid: AGENT_CHAT_CAMPAIGN,
  op: 'RECIPIENTS_PREVIEW',
  actionId: 'recipient-file',
  // surface 가 app 이 아닌 서버 결과는 사람 목록 칸(invalid 등)을 개수(invalidCount)로 바꿔 싣는다(AgentChatService.withoutPersonalFields, ccg-rev R2 C7)
  result: { targets: 2, invalidCount: 0, dupInFile: 0, optedOut: 0 },
};
export const AGENT_ACTION_DATA = {
  notice: '[안내] 자버 화면 카드 버튼과 같은 결과입니다.',
  text: '명단 확인: 보낼 사람 2명',
  sessionId: AGENT_CHAT_SESSION,
  campaignUuid: AGENT_CHAT_CAMPAIGN,
  op: 'RECIPIENTS_PREVIEW',
  ok: true,
  nextCardVariants: [],
  choices: [],
  continueUrl: `https://jober.io/ai/agent?c=${AGENT_CHAT_SESSION}`,
  previewUrl: null,
  previewAttached: false,
};
export function agentActionResult() {
  return {
    content: [
      { type: 'text' as const, text: '[안내] 자버 화면 카드 버튼과 같은 결과입니다.' },
      { type: 'text' as const, text: '명단 확인: 보낼 사람 2명' },
    ],
    structuredContent: AGENT_ACTION_DATA,
    _meta: { 'jober/action': AGENT_ACTION_META },
  };
}
// 원격 tools/list 의 agent_chat·agent_action 추가 칸(outputSchema = jober-api contracts/actionContract.js 정본과 같은 필수 칸, _meta = MCP Apps 가시성).
// 2026-12-08 ccg-rev R1 #19: 축약본이 아니라 서버 정본의 필수 칸 전부(공통 notice·text·sessionId·campaignUuid·choices·continueUrl·previewUrl·previewAttached,
// agent_action 은 op·ok·nextCardVariants 까지). 서버 계약을 바꾸면 여기도 같이 바꾼다(프록시 테스트가 이 모양으로 결과를 검증한다)
const CHOICES_SCHEMA = {
  type: 'array',
  items: { type: 'object', properties: { n: { type: 'integer' }, label: { type: 'string' } }, required: ['n', 'label'] },
};
const NULLABLE_STRING = { type: ['string', 'null'] };
// 권한이 없어 멈춘 하위 경로(actionContract scopeDenied: requiredScope nullable + requiredScopes optional, 2026-12-08 ccg-rev R2 #13)
const SCOPE_DENIED_SCHEMA = {
  type: 'object',
  properties: { requiredScope: NULLABLE_STRING, requiredScopes: { type: 'array', items: { type: 'string' } } },
  required: ['requiredScope'],
};
const COMMON_OUTPUT_PROPERTIES = {
  notice: { type: 'string' },
  text: { type: 'string' },
  sessionId: { type: 'string' },
  campaignUuid: NULLABLE_STRING,
  choices: CHOICES_SCHEMA,
  continueUrl: { type: 'string' },
  previewUrl: NULLABLE_STRING,
  previewAttached: { type: 'boolean' },
  scopeDenied: SCOPE_DENIED_SCHEMA,
};
const COMMON_OUTPUT_REQUIRED = ['notice', 'text', 'sessionId', 'campaignUuid', 'choices', 'continueUrl', 'previewUrl', 'previewAttached'];
const UI_VISIBILITY_META = { ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } };
export const TOOL_EXTRAS: Record<string, Record<string, unknown>> = {
  agent_chat: {
    outputSchema: {
      type: 'object',
      properties: {
        ...COMMON_OUTPUT_PROPERTIES,
        cardVariant: NULLABLE_STRING,
        campaignStatus: NULLABLE_STRING,
        webStep: { type: 'boolean' },
        localStep: { type: 'boolean' },
        jobUuid: { type: 'string' },
      },
      required: COMMON_OUTPUT_REQUIRED,
    },
    _meta: UI_VISIBILITY_META,
  },
  agent_action: {
    outputSchema: {
      type: 'object',
      properties: {
        ...COMMON_OUTPUT_PROPERTIES,
        op: { type: 'string' },
        ok: { type: 'boolean' },
        nextCardVariants: { type: 'array', items: { type: 'string' } },
        campaignStatus: NULLABLE_STRING,
        // 예산이 모자라 다음 카드·선택지를 뺀 결과(서버 actionContract agentActionOutput.webStep 과 같게, 3단계 ccg-rev R4 #9a)
        webStep: { type: 'boolean' },
        // 행동이 시작한 안내 페이지 잡(서버 agentActionOutput.jobUuid, 2026-12-09 4단계 A2 선언)
        jobUuid: { type: 'string' },
      },
      required: [...COMMON_OUTPUT_REQUIRED, 'op', 'ok', 'nextCardVariants'],
    },
    _meta: UI_VISIBILITY_META,
  },
};

export interface RecordedRequest {
  authorization: string | undefined;
  userAgent: string | undefined;
  /** 위젯 수동 끄기 헤더(X-Jober-Widget) */
  widgetHeader: string | undefined;
  body: unknown;
}

/** JSON-RPC 메서드 하나만 실패시키기(A3a 리뷰 1라운드: 요청 하나의 실패가 같이 떠 있는 요청을 끊지 않는지) */
export interface MethodFailure {
  /** 이 HTTP 상태로 응답(401·403·429·5xx 등) */
  status?: number;
  body?: unknown;
  /** true 면 200 응답 본문을 보내다가 연결을 끊는다(3.1MB resources/read 도중 끊김 재현) */
  cut?: boolean;
  /** status 응답을 이만큼 늦게 보낸다(늦게 온 401 재현, A3a 리뷰 2라운드) */
  delayMs?: number;
  /** true 면 status 헤더와 본문 일부만 보내고 본문을 끝내지 않는다(오류 본문 멈춤 재현, A3a 리뷰 3라운드 Codex medium) */
  stallBody?: boolean;
  /** 지정하면 HTTP 200 JSON-RPC 응답의 result 로 이 값을 그대로 보낸다(형식이 틀린 결과 재현, A3a 리뷰 3라운드 Claude medium) */
  result?: unknown;
  /** true 면 HTTP 200 text/html 본문으로 답한다(예상 밖 형식, A3a 리뷰 3라운드 Gemini low) */
  html?: boolean;
}

export interface GuideResponse {
  status?: number;
  /** JSON 으로 보낼 본문(raw 가 있으면 무시) */
  body?: unknown;
  /** 그대로 보낼 문자열 본문(깨진 JSON 재현) */
  raw?: string;
  /** 응답 지연(타임아웃 재현) */
  delayMs?: number;
}

export interface MockRemote {
  url: string;
  /** tools/call 응답 지연(ms). agent_chat 처럼 오래 걸리는 원격 재현 */
  toolDelayMs: number;
  /** 지정하면 지연 동안 이 간격(ms)으로 진행 알림(notifications/progress)을 보낸다(요청에 progressToken 이 있을 때, SSE 응답 모드) */
  progressEveryMs: number | undefined;
  requests: RecordedRequest[];
  /** 지정하면 모든 POST 에 이 HTTP 상태로 응답한다(장애 재현). */
  forceStatus: number | undefined;
  /** forceStatus 와 함께 보낼 JSON 본문(없으면 {message:'mock failure'}) */
  forceBody: unknown;
  /** 공개 안내(getting-started) 응답. 없으면 404(플래그 꺼짐과 같음). */
  guide: GuideResponse | undefined;
  /** 공개 안내 요청 기록 */
  guideRequests: Array<{ url: string; authorization: string | undefined }>;
  /** true 면 resources 능력·핸들러 없이 뜬다(위젯 이전 원격 서버 재현) */
  withoutResources: boolean;
  /**
   * true 면 위젯 검사에 실패한 jober-api 인스턴스(agentCard.js registerEmptyResources, A2 리뷰 2라운드)를 재현한다:
   * resources 능력은 있고 목록·템플릿은 비고 읽기는 InvalidParams, 두 툴 _meta 는 가시성만(resourceUri 없음)
   */
  widgetUnavailable: boolean;
  /** resources/list 응답 지연(ms). 다른 요청이 키 거절로 공유 연결을 닫는 동안 이 요청이 떠 있는 경우 재현(A3) */
  resourcesDelayMs: number;
  /** tools/list 응답 지연(ms). tools/list 가 떠 있는 사이 다른 요청이 키 거절을 받는 경합 재현(A3a) */
  toolsListDelayMs: number;
  /** true 면 tools/list 에만 위젯 주소(resourceUri)가 없다(리소스는 정상. 배포 과도기 옛 인스턴스가 툴 목록을 받는 경우, A3a 리뷰 3라운드) */
  toolsWithoutWidget: boolean;
  /** 메서드별 실패(키 = JSON-RPC method). forceStatus 보다 뒤에 본다 */
  methodFailures: Record<string, MethodFailure>;
  /** initialize 응답 지연(ms). 새 연결을 맺는 사이 옛 연결에 늦은 401 이 오는 경합 재현(A3a 리뷰 2라운드) */
  initializeDelayMs: number;
  /** 응답을 다 보내기 전에 클라이언트가 끊은 요청의 JSON-RPC method(중계기가 실제 HTTP 요청을 취소했는지, A3a 리뷰 2라운드) */
  abortedMethods: string[];
  /** stallBody 실패로 오류 헤더·본문 일부를 보내고 멈춘 요청의 JSON-RPC method(테스트가 고정 대기 대신 이 신호 뒤에 취소한다, A3a 리뷰 4라운드 Codex low) */
  stalledMethods: string[];
  close(): Promise<void>;
}

function buildServer(mock: {
  toolDelayMs: number;
  progressEveryMs: number | undefined;
  withoutResources: boolean;
  widgetUnavailable: boolean;
  resourcesDelayMs: number;
  toolsListDelayMs: number;
  toolsWithoutWidget: boolean;
}): Server {
  const server = new Server(
    { name: 'mock-jober-remote', version: '0.0.0' },
    { capabilities: mock.withoutResources ? { tools: {} } : { tools: {}, resources: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    if (mock.toolsListDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mock.toolsListDelayMs));
    const start = request.params?.cursor === 'page2' ? PAGE_SIZE : 0;
    const tools = CONTRACT_TOOLS.slice(start, start + PAGE_SIZE).map((name) => {
      const extras = TOOL_EXTRAS[name] || {};
      return {
        name,
        description: `mock ${name}`,
        inputSchema: { type: 'object' as const, properties: { campaignUuid: { type: 'string' } } },
        ...(READ_ONLY_TOOLS.includes(name) ? { annotations: { readOnlyHint: true } } : {}),
        ...extras,
        // 위젯 검사 실패 인스턴스·위젯 이전 서버: 가시성만(resourceUri 없음, A3a 리뷰 1라운드 Codex medium: 위젯 이전 서버 툴 목록에도 주소가 없다)
        ...((mock.widgetUnavailable || mock.withoutResources || mock.toolsWithoutWidget) && extras._meta ? { _meta: { ui: { visibility: ['model', 'app'] } } } : {}),
      };
    });
    return start === 0 ? { tools, nextCursor: 'page2' } : { tools };
  });
  if (!mock.withoutResources) {
    const widget = !mock.widgetUnavailable;
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      if (mock.resourcesDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mock.resourcesDelayMs));
      return { resources: widget ? [WIDGET_RESOURCE] : [] };
    });
    server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: widget ? [WIDGET_TEMPLATE] : [] }));
    server.setRequestHandler(ReadResourceRequestSchema, (request) => {
      const { uri } = request.params;
      if (!widget || !WIDGET_BUILD_URI.test(uri)) throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
      return { contents: [{ uri, mimeType: WIDGET_RESOURCE.mimeType, text: WIDGET_HTML, _meta: WIDGET_RESOURCE._meta }] };
    });
  }
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args = {} } = request.params;
    if (!CONTRACT_TOOLS.includes(name)) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
    if (mock.toolDelayMs > 0) {
      const progressToken = request.params._meta?.progressToken;
      const every = mock.progressEveryMs;
      let progress = 0;
      const timer =
        every && progressToken !== undefined
          ? setInterval(() => {
              progress += 1;
              void extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress } }).catch(() => undefined);
            }, every)
          : undefined;
      await new Promise((resolve) => setTimeout(resolve, mock.toolDelayMs));
      if (timer) clearInterval(timer);
    }
    if (name === 'agent_chat') return agentChatResult(args);
    if (name === 'agent_action') return agentActionResult();
    if (name === 'submit_send' && !args.idempotencyKey) {
      return { content: [{ type: 'text', text: 'idempotencyKey 가 필요합니다' }], isError: true };
    }
    return {
      content: [{ type: 'text', text: `${name} ok` }],
      structuredContent: { tool: name, echo: args },
    };
  });
  return server;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** 원격 jober MCP 를 흉내 내는 stateless + JSON 응답 모드 Streamable HTTP 서버. */
export async function startMockRemote(): Promise<MockRemote> {
  const requests: RecordedRequest[] = [];
  const guideRequests: MockRemote['guideRequests'] = [];
  const mock = {
    forceStatus: undefined as number | undefined,
    forceBody: undefined as unknown,
    toolDelayMs: 0,
    progressEveryMs: undefined as number | undefined,
    guide: undefined as GuideResponse | undefined,
    withoutResources: false,
    widgetUnavailable: false,
    resourcesDelayMs: 0,
    toolsListDelayMs: 0,
    toolsWithoutWidget: false,
    methodFailures: {} as Record<string, MethodFailure>,
    initializeDelayMs: 0,
  };
  const abortedMethods: string[] = [];
  const stalledMethods: string[] = [];

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').split('?')[0] === GUIDE_PATH) {
        guideRequests.push({ url: req.url ?? '', authorization: req.headers.authorization });
        const guide = mock.guide;
        if (guide?.delayMs) await new Promise((resolve) => setTimeout(resolve, guide.delayMs));
        if (!guide) {
          res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ errorCode: 'J_41_20_1_3' }));
          return;
        }
        res.writeHead(guide.status ?? 200, { 'Content-Type': 'application/json' }).end(guide.raw ?? JSON.stringify(guide.body));
        return;
      }
      if (req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end();
        return;
      }
      const body = await readBody(req);
      const widgetHeader = req.headers['x-jober-widget'];
      requests.push({
        authorization: req.headers.authorization,
        userAgent: req.headers['user-agent'],
        widgetHeader: typeof widgetHeader === 'string' ? widgetHeader : undefined,
        body,
      });
      if (mock.forceStatus) {
        res.writeHead(mock.forceStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify(mock.forceBody ?? { message: 'mock failure' }));
        return;
      }
      const method = (body as { method?: unknown } | null)?.method;
      if (typeof method === 'string') {
        res.on('close', () => {
          if (!res.writableFinished) abortedMethods.push(method);
        });
      }
      if (method === 'initialize' && mock.initializeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mock.initializeDelayMs));
      const failure = typeof method === 'string' ? mock.methodFailures[method] : undefined;
      if (failure?.cut) {
        // 큰 본문을 보내다 끊긴 응답(Content-Length 보다 적게 보내고 소켓을 닫는다)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(3_200_000) });
        res.write(`{"jsonrpc":"2.0","id":${JSON.stringify((body as { id?: unknown }).id ?? null)},"result":{"contents":[{"text":"`);
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (failure?.html) {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>proxy error page</title>');
        return;
      }
      if (failure?.result !== undefined) {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: (body as { id?: unknown }).id ?? null, result: failure.result }));
        return;
      }
      if (failure?.status && failure.stallBody) {
        // 오류 헤더와 본문 일부만 보내고 끝내지 않는다(클라이언트가 끊을 때까지)
        res.writeHead(failure.status, { 'Content-Type': 'application/json' });
        res.write('{"message":"', () => {
          if (typeof method === 'string') stalledMethods.push(method);
        });
        return;
      }
      if (failure?.status) {
        if (failure.delayMs) await new Promise((resolve) => setTimeout(resolve, failure.delayMs));
        res.writeHead(failure.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(failure.body ?? { message: 'mock method failure' }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${VALID_KEY}`) {
        res
          .writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': 'Bearer resource_metadata="https://api.jober.io/.well-known/oauth-protected-resource"',
          })
          .end(JSON.stringify({ message: 'invalid token' }));
        return;
      }
      const server = buildServer(mock);
      // 진행 알림을 보낼 때만 SSE 응답(원격 jober-api 는 JSON 응답 모드라 진행 알림이 없다)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: mock.progressEveryMs === undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;

  return Object.assign(mock, {
    url: `http://127.0.0.1:${port}`,
    requests,
    guideRequests,
    abortedMethods,
    stalledMethods,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  });
}
