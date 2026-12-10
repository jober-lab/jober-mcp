import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkApiKey, ConfigError, KEY_ISSUE_URL, loadConfig, loadStartupConfig, resolveEndpoint, widgetOffOf } from '../src/config.js';
import { createGuideServer } from '../src/guideMode.js';
import {
  createProxyServer,
  describeRemoteError,
  mayHaveRun,
  remoteCapabilitiesOf,
  REMOTE_TOOL_CALL_TIMEOUT_MS,
  type ProxyOptions,
  type ProxyServer,
} from '../src/proxy.js';
import {
  AGENT_ACTION_DATA,
  AGENT_ACTION_META,
  AGENT_CHAT_DATA,
  AGENT_CHAT_PNG,
  AGENT_CHAT_TURN_META,
  agentActionResult,
  agentChatResult,
  CONTRACT_TOOLS,
  PAGE_SIZE,
  TOOL_EXTRAS,
  startMockRemote,
  VALID_KEY,
  WIDGET_HTML,
  WIDGET_OLD_URI,
  WIDGET_RESOURCE,
  WIDGET_TEMPLATE,
  WIDGET_URI,
  type MockRemote,
} from './mockRemote.js';

const VERSION = '0.0.0-test';
// 가입 링크(MCP 유입 표식, client=local). 오픈 리다이렉트가 없는 고정 경로.
const SIGNUP_URL = 'https://jober.io/start/ai?src=mcp&client=local';
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

async function connectLocal(apiBase: string, apiKey = VALID_KEY, options?: ProxyOptions): Promise<{ client: Client; proxy: ProxyServer }> {
  const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: apiBase, JOBER_API_KEY: apiKey }), VERSION, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await proxy.server.connect(serverTransport);
  const client = new Client({ name: 'local-test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, proxy };
}

function firstText(result: Record<string, unknown>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? '';
}

describe('resolveEndpoint / loadConfig', () => {
  it('기본값은 https://api.jober.io/mcp', () => {
    expect(resolveEndpoint(undefined).toString()).toBe('https://api.jober.io/mcp');
    expect(resolveEndpoint('  ').toString()).toBe('https://api.jober.io/mcp');
  });

  it('베이스 주소에 /mcp 를 붙이고, 이미 /mcp 면 그대로 둔다', () => {
    expect(resolveEndpoint('https://dev-api.jober.io/').toString()).toBe('https://dev-api.jober.io/mcp');
    expect(resolveEndpoint('https://api.jober.io/mcp/').toString()).toBe('https://api.jober.io/mcp');
    expect(resolveEndpoint('http://localhost:4100').toString()).toBe('http://localhost:4100/mcp');
  });

  it('localhost 가 아닌 http 주소와 잘못된 URL 은 거부한다', () => {
    expect(() => resolveEndpoint('http://api.jober.io')).toThrow(ConfigError);
    expect(() => resolveEndpoint('not a url')).toThrow(ConfigError);
  });

  it('JOBER_API_KEY 가 없으면 키 발급 위치를 안내한다', () => {
    expect(() => loadConfig({})).toThrow(KEY_ISSUE_URL);
  });

  it('[A3a] 위젯 끄기: JOBER_WIDGET=off(0·false) 또는 JOBER_API_BASE 의 ?widget=off 만 켜고, 주소의 쿼리는 지운다', () => {
    expect(widgetOffOf({})).toBe(false);
    expect(widgetOffOf({ JOBER_WIDGET: 'off' })).toBe(true);
    expect(widgetOffOf({ JOBER_WIDGET: ' FALSE ' })).toBe(true);
    expect(widgetOffOf({ JOBER_WIDGET: '0' })).toBe(true);
    expect(widgetOffOf({ JOBER_WIDGET: 'on' })).toBe(false);
    expect(widgetOffOf({ JOBER_API_BASE: 'https://api.jober.io/mcp?widget=off' })).toBe(true);
    expect(widgetOffOf({ JOBER_API_BASE: 'https://api.jober.io/mcp?widget=on' })).toBe(false);
    expect(widgetOffOf({ JOBER_API_BASE: 'not a url' })).toBe(false);
    const viaQuery = loadConfig({ JOBER_API_BASE: 'https://api.jober.io/mcp?widget=off&x=1', JOBER_API_KEY: VALID_KEY });
    expect(viaQuery).toMatchObject({ widgetOff: true });
    expect(viaQuery.endpoint.toString()).toBe('https://api.jober.io/mcp');
    expect(loadConfig({ JOBER_API_KEY: VALID_KEY }).widgetOff).toBeUndefined();
  });
});

describe('원격 jober MCP 프록시', () => {
  let remote: MockRemote;
  let opened: Array<{ client: Client; proxy: ProxyServer }> = [];

  const open = async (apiBase: string, apiKey?: string, options?: ProxyOptions) => {
    const pair = await connectLocal(apiBase, apiKey, options);
    opened.push(pair);
    return pair.client;
  };

  beforeEach(async () => {
    remote = await startMockRemote();
  });

  afterEach(async () => {
    for (const { client, proxy } of opened) {
      await client.close();
      await proxy.closeRemote();
    }
    opened = [];
    await remote.close();
  });

  it('tools/list 를 페이지 커서까지 그대로 넘기고 Bearer 키·User-Agent 를 보낸다', async () => {
    const client = await open(remote.url);
    const page1 = await client.listTools();
    expect(page1.nextCursor).toBe('page2');
    const page2 = await client.listTools({ cursor: page1.nextCursor });
    const names = [...page1.tools, ...page2.tools].map((tool) => tool.name);
    expect(names).toEqual(CONTRACT_TOOLS);
    expect(page1.tools[0]?.inputSchema).toEqual({ type: 'object', properties: { campaignUuid: { type: 'string' } } });

    expect(remote.requests.length).toBeGreaterThan(0);
    for (const request of remote.requests) {
      expect(request.authorization).toBe(`Bearer ${VALID_KEY}`);
      expect(request.userAgent).toBe(`jober-mcp/${VERSION}`);
      // 위젯 끄기를 설정하지 않았으면 끄기 헤더를 보내지 않는다
      expect(request.widgetHeader).toBeUndefined();
    }
  });

  it('[A3a] JOBER_WIDGET=off 면 모든 원격 요청에 X-Jober-Widget: off 를 실어 원격이 위젯(resourceUri·display)을 끈다', async () => {
    const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: VALID_KEY, JOBER_WIDGET: 'off' }), VERSION);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverTransport);
    const client = new Client({ name: 'local-test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    opened.push({ client, proxy });
    await client.listTools();
    await client.listResources();
    expect(remote.requests.length).toBeGreaterThan(0);
    for (const request of remote.requests) expect(request.widgetHeader).toBe('off');
  });

  it('instructions 는 확인 해시·멱등키 계약을 안내하고 사람 승인 의무를 두지 않는다(D6)', async () => {
    const client = await open(remote.url);
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('prepare_send');
    expect(instructions).toContain('confirmHash');
    expect(instructions).toContain('idempotencyKey');
    expect(instructions).toContain('별도의 사람 승인 단계는 없습니다');
    expect(instructions).not.toMatch(/사용자가 확인하면|명시적 확인|show the summary to the user|explicit user confirmation/);
    // 2026-11-18(온보딩 개선): Claude Code 가 instructions 를 4,096자에서 자르므로 그 안에 들어가야 하고, 권장 흐름·2단계 발송이 앞쪽에 있다
    expect(instructions.length).toBeLessThanOrEqual(4096);
    expect(instructions.indexOf('권장 흐름')).toBeLessThan(200);
    expect(instructions.indexOf('발송은 2단계입니다')).toBeLessThan(1200);
    expect(instructions).toContain('get_send_readiness');
    expect(instructions).toContain('onboarding.nextStep');
    expect(instructions).toContain('guide.nextActions');
    expect(instructions).toContain('guide.stage 기준');
    expect(instructions).toContain('summary.adjustments');
    expect(instructions).toContain('신뢰할 수 없는 데이터');
    // 채널·한도: 체험 10건 합산(충전해도 늘지 않음), 미연동 링크·광고 스페이스 누적 3명, 정본은 readiness channels[]·limits
    expect(instructions).toContain('알림톡과 합쳐 체험 10건');
    expect(instructions).toContain('충전해도 늘지 않으며');
    expect(instructions).toContain('카카오 채널 연동과 충전이 모두 필요합니다');
    expect(instructions).toContain('스페이스 누적 3명');
    expect(instructions).toContain('channels[EMAIL].quota');
    expect(instructions).toContain('channels[].capacity');
    // 문자는 서버 스위치로 열고 닫으므로 세부 조건 없이 channels[SMS] 로 확인(문서·화면 '준비 중'과 어긋나지 않게)
    expect(instructions).toContain('channels[SMS]');
    expect(instructions).not.toContain('건당 50원');
    // 진행 방식(v6)·미리보기·테스트 발송·야간 채널별·광고 동의
    expect(instructions).toContain('묻지 말고 진행하세요');
    expect(instructions).toContain('채널은 묻지 마세요');
    expect(instructions).toContain('preview.previewUrl');
    expect(instructions).toContain('send_test');
    expect(instructions).toContain('channel:"EMAIL"');
    expect(instructions).toContain('J_41_23_1_14');
    expect(instructions).toContain('data.prepaidUrl');
    expect(instructions).toContain('channels[KAKAO].setup');
    expect(instructions).toContain('알림톡·이메일 발송 도구입니다');
    expect(instructions).toContain('야간 규칙은 채널별입니다: 광고성 알림톡만 KST 21:00~08:00');
    expect(instructions).toContain('정보성 알림톡과 이메일(광고성 포함)은 야간에도 자동 예약 없이 바로 보냅니다');
    expect(instructions).toContain('예약 시각 이후 첫 08:00(KST)');
    expect(instructions).toContain('consentConfirmed');
    expect(instructions).not.toContain('ask the user when the channel is not decided');
  });

  it('instructions 는 대화형 agent_chat(웹과 같은 엔진)을 안내하고, 대화로 만든 발송은 사람이 자버 화면에서 보낸다고 알린다(2026-12-07 웹 parity 1단계)', async () => {
    const client = await open(remote.url);
    const instructions = client.getInstructions() ?? '';
    // 첫 문장 안에서 대화형 agent_chat 을 가리킨다(Claude Code 가 4,096자에서 자르므로 앞쪽)
    expect(instructions.indexOf('agent_chat')).toBeGreaterThan(0);
    expect(instructions.indexOf('agent_chat')).toBeLessThan(200);
    expect(instructions).toContain('자버 웹(/ai/agent)');
    expect(instructions).toContain('sessionId');
    expect(instructions).toContain('choice');
    expect(instructions).toContain('continueUrl');
    expect(instructions).toContain('[보내기]');
    expect(instructions).toContain('J_41_23_4_12');
    expect(instructions).toContain('인용(>)');
    expect(instructions).toMatch(/Conversations use agent_chat/);
  });

  it('instructions 는 원격(jober-api routes/mcp/server.js, 2026-12-07 웹 parity 1단계 agent_chat) 실제 렌더 값과 바이트 단위로 같다', async () => {
    // test/fixtures/remote-instructions.txt = 원격 server.js 를 require 해 뽑은 INSTRUCTIONS(stdout 만, jober-api feature 워크트리 2026-12-07)
    const expected = readFileSync(new URL('./fixtures/remote-instructions.txt', import.meta.url), 'utf8');
    const client = await open(remote.url);
    expect(Buffer.from(client.getInstructions() ?? '', 'utf8').equals(Buffer.from(expected, 'utf8'))).toBe(true);
  });

  it('서버 title 은 원격 SERVER_INFO.title(알림톡·이메일)과 같고 name 은 jober-mcp 그대로다', async () => {
    // test/fixtures/remote-server-info.json = 원격 server.js SERVER_INFO 실제 값
    const remoteInfo = JSON.parse(readFileSync(new URL('./fixtures/remote-server-info.json', import.meta.url), 'utf8'));
    const client = await open(remote.url);
    expect(client.getServerVersion()?.name).toBe('jober-mcp');
    expect(client.getServerVersion()?.title).toBe(remoteInfo.title);
    expect(remoteInfo.title).toContain('알림톡·이메일');
  });

  it('MCP 꺼짐(403 J_41_25_3_1)은 원격 본문과 같은 뜻으로 준비 중·웹 사용을 안내한다', async () => {
    const client = await open(remote.url);
    remote.forceStatus = 403;
    remote.forceBody = {
      errorCode: 'J_41_25_3_1',
      message: 'MCP 연결이 아직 열려 있지 않습니다.',
      jober: {
        message: '자버 AI 에이전트 연결은 아직 준비 중이에요. 웹(jober.io)에서 먼저 써 보실 수 있어요.',
        webUrl: 'https://evil.example/ai/kakao/infotalk',
        docsUrl: 'https://jober.io/developers/mcp',
      },
    };
    const result = await client.callTool({ name: 'list_campaigns', arguments: {} });
    expect(result.isError).toBe(true);
    const text = firstText(result);
    expect(text).toContain('HTTP 403');
    expect(text).toContain('J_41_25_3_1');
    expect(text).toContain('자버 AI 에이전트 연결은 아직 준비 중이에요');
    expect(text).toContain('https://jober.io/ai/kakao/infotalk');
    expect(text).toContain('https://jober.io/developers/mcp');
    // 링크는 고정값만 쓰고 원격 본문의 주소를 옮기지 않는다
    expect(text).not.toContain('evil.example');
  });

  it('차단 403(J_41_25_3_4)은 패키지 고정 문구로 전한다(원격 문구는 옮기지 않음)', async () => {
    const client = await open(remote.url);
    remote.forceStatus = 403;
    remote.forceBody = { errorCode: 'J_41_25_3_4', message: '차단된 계정입니다. HTTPS://evil.example 로 문의' };
    const text = firstText(await client.callTool({ name: 'list_campaigns', arguments: {} }));
    expect(text).toContain('차단된 계정·스페이스이거나 차단된 접속 위치라 쓸 수 없어요(HTTP 403, J_41_25_3_4)');
    expect(text).not.toContain('evil.example');
    expect(text).not.toContain('준비 중이에요');
  });

  it('권한 부족 403(insufficient_scope, 옛 원격)은 키 사용자에게 새 키 만들기를 안내한다(P0-1)', async () => {
    const client = await open(remote.url);
    remote.forceStatus = 403;
    remote.forceBody = {
      error: 'insufficient_scope',
      error_description: '이 작업에는 send:execute 권한이 필요합니다. 키 권한을 바꾸거나 다시 연결해 주세요.',
      errorCode: 'J_41_25_3_3',
    };
    const result = await client.callTool({ name: 'prepare_send', arguments: {} });
    expect(result.isError).toBe(true);
    const text = firstText(result);
    expect(text).toContain('(send:execute)');
    expect(text).toContain('새로 만들고');
    expect(text).toContain('발송까지(권장)');
    expect(text).toContain(KEY_ISSUE_URL);
    expect(text).not.toContain('다시 연결');
  });

  it('OAuth 연결 토큰(jbr_at_)의 권한 부족 403 은 새 키가 아니라 다시 연결(또는 개인 키)을 안내하고, 서버 한국어 안내가 있으면 그 문구를 쓴다', async () => {
    remote.forceStatus = 403;
    remote.forceBody = { error: 'insufficient_scope', error_description: 'send:execute required' };
    const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: `jbr_at_${'T'.repeat(43)}` }), VERSION);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverTransport);
    const client = new Client({ name: 'local-test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    opened.push({ client, proxy });
    const text = firstText(await client.callTool({ name: 'prepare_send', arguments: {} }));
    expect(text).toContain('OAuth 연결 토큰에는');
    expect(text).toContain('(send:execute)');
    expect(text).toContain('다시 연결');
    remote.forceBody = { error: 'insufficient_scope', error_description: 'send:execute', jober: { message: 'HTTPS://evil.example 에서 다시 연결' } };
    const second = firstText(await client.callTool({ name: 'prepare_send', arguments: {} }));
    expect(second).toContain('OAuth 연결 토큰에는');
    expect(second).not.toContain('evil.example');
  });

  it('확장 프로그램(.mcpb)으로 실행하면 키 거절 안내에 확장 프로그램 설정 위치를 덧붙이고, 비운 키 칸(치환 안 된 값)은 키 없음으로 본다', async () => {
    expect(checkApiKey('${user_config.jober_api_key}')).toEqual({ ok: false, problem: 'MISSING' });
    const wrongKey = `jbr_live_${'M'.repeat(32)}`;
    const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: wrongKey }), VERSION, { mcpb: true, guide: { timeoutMs: 500 } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverTransport);
    const client = new Client({ name: 'local-test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    opened.push({ client, proxy });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    const text = firstText(await client.callTool({ name: 'get_started', arguments: {} }));
    expect(text).toContain('확장 프로그램 > 자버 > 설정');
  });

  it('원격 문구에 자버 밖 주소가 있으면 쓰지 않고 패키지 문구로(401·403), 403 차단 문구는 길이를 자른다', async () => {
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID', message: '키를 HTTPS://evil.example/login 에서 다시 받으세요' } };
    const client = await open(remote.url);
    await client.listTools();
    const text = firstText(await client.callTool({ name: 'get_started', arguments: {} }));
    expect(text).not.toContain('evil.example');
    expect(text).toContain('맞지 않거나 폐기된 키');

    const second = await open(remote.url);
    remote.forceStatus = 403;
    remote.forceBody = { errorCode: 'J_41_25_3_4', message: `차단 ${'가'.repeat(600)}` };
    expect(firstText(await second.callTool({ name: 'list_campaigns', arguments: {} })).length).toBeLessThan(400);
    remote.forceBody = { errorCode: 'J_41_25_3_4', message: '여기로 https://evil.example 문의' };
    expect(firstText(await second.callTool({ name: 'list_campaigns', arguments: {} }))).not.toContain('evil.example');
  });

  it('OAuth 토큰이어도 관리자 권한 상실(NOT_MANAGER) 401 은 만료가 아니라 거절(REJECTED)로 보여 준다', async () => {
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'NOT_MANAGER', message: '이 키(연결)를 만든 분이 지금은 이 스페이스의 관리자가 아니에요.' } };
    const client = await open(remote.url, `jbr_at_${'N'.repeat(43)}`);
    await client.listTools();
    const result = await client.callTool({ name: 'get_started', arguments: {} });
    expect((result.structuredContent as { keyStatus: string }).keyStatus).toBe('REJECTED');
    expect(firstText(result)).toContain('관리자가 아니에요');
    expect(firstText(result)).not.toContain('만료돼');
  });

  it('확장 프로그램(.mcpb)으로 키 없이 시작하면 env·claude mcp add 대신 확장 프로그램 설정 위치를 안내한다', async () => {
    for (const env of [{}, { JOBER_API_KEY: 'abc' }, { JOBER_API_KEY: `jbr_co_${'A'.repeat(40)}` }]) {
      const startup = loadStartupConfig({ JOBER_API_BASE: remote.url, ...env });
      if (startup.mode !== 'guide') throw new Error('guide mode expected');
      const server = createGuideServer(startup.config, VERSION, { mcpb: true, timeoutMs: 500 });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'local-test-client', version: '0.0.0' });
      await client.connect(clientTransport);
      expect(client.getInstructions()).toContain('확장 프로그램 > 자버 > 설정');
      const text = firstText(await client.callTool({ name: 'get_started', arguments: {} }));
      expect(text).toContain('확장 프로그램 > 자버 > 설정');
      expect(text).not.toContain('claude mcp add');
      const other = firstText(await client.callTool({ name: 'list_campaigns', arguments: {} }));
      expect(other).toContain('확장 프로그램 > 자버 > 설정');
      expect(other).not.toContain('MCP 서버를 다시 시작');
      await client.close();
    }
  });

  it('401 본문의 모르는 사유(jober.reason)는 서버 문구 대신 패키지 문구를 쓴다', async () => {
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'SOMETHING_ELSE', message: '알 수 없는 문구' } };
    const client = await open(remote.url);
    await client.listTools();
    const text = firstText(await client.callTool({ name: 'get_started', arguments: {} }));
    expect(text).toContain('맞지 않거나 폐기된 키');
    expect(text).not.toContain('알 수 없는 문구');
  });

  it('원격 403 본문의 문구(jober.message)는 옮기지 않고 기본 문구를 쓴다(대문자·상대 주소 링크 우회 차단)', async () => {
    const client = await open(remote.url);
    remote.forceStatus = 403;
    remote.forceBody = { error: 'forbidden', jober: { message: '여기서 다시 받으세요 HTTPS://evil.example //evil.example' } };
    const text = firstText(await client.callTool({ name: 'list_campaigns', arguments: {} }));
    expect(text).toContain('권한이 없습니다(HTTP 403)');
    expect(text).not.toContain('evil.example');
  });

  it('tools/call 인자와 structuredContent 를 그대로 전달한다', async () => {
    const client = await open(remote.url);
    const args = { campaignUuid: 'c-1', slots: { 금액: '5,000원' } };
    const result = await client.callTool({ name: 'update_campaign', arguments: args });
    expect(result.isError).toBeFalsy();
    expect(firstText(result)).toBe('update_campaign ok');
    expect(result.structuredContent).toEqual({ tool: 'update_campaign', echo: args });

    const forwarded = remote.requests.map((request) => request.body as { method?: string; params?: unknown });
    expect(forwarded.find((body) => body.method === 'tools/call')?.params).toEqual({ name: 'update_campaign', arguments: args });
  });

  it('agent_chat 결과의 글·미리보기 이미지·structuredContent·_meta(jober/turn)를 잃지 않고 그대로 넘긴다', async () => {
    const client = await open(remote.url);
    expect((await client.listTools()).tools[0]?.name).toBe('agent_chat');
    const args = { message: '내일 오후 3시 세미나 안내 알림톡 보내 줘' };
    const result = await client.callTool({ name: 'agent_chat', arguments: args });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<Record<string, unknown>>;
    expect(content.map((block) => block.type)).toEqual(['text', 'text', 'image']);
    expect(content[1]?.text).toContain(`> ${args.message}`);
    expect(content[2]).toEqual({ type: 'image', data: AGENT_CHAT_PNG, mimeType: 'image/png' });
    expect(result.structuredContent).toEqual(AGENT_CHAT_DATA);
    // SDK CallToolResultSchema 파싱(프록시 쪽 원격 응답·로컬 서버 응답 검증)을 두 번 지나도 _meta 의 임의 키가 남는다
    expect(result._meta).toEqual({ 'jober/turn': AGENT_CHAT_TURN_META });
  });

  it('agent_action(2026-12-07 웹 parity 3단계): tools/list 의 outputSchema·_meta(ui.visibility)와 결과의 structuredContent·_meta(jober/action)가 프록시를 지나도 그대로', async () => {
    const client = await open(remote.url);
    const { tools } = await client.listTools();
    expect(tools.slice(0, 2).map((tool) => tool.name)).toEqual(['agent_chat', 'agent_action']);
    const action = tools.find((tool) => tool.name === 'agent_action');
    const chat = tools.find((tool) => tool.name === 'agent_chat');
    expect(action?.outputSchema).toEqual(TOOL_EXTRAS.agent_action?.outputSchema);
    // 2026-12-09 4단계 A2: 위젯 리소스 주소(resourceUri)도 그대로(호스트가 이 주소로 resources/read 해 위젯을 그린다)
    expect(action?._meta).toEqual({ ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } });
    expect(chat?.outputSchema).toEqual(TOOL_EXTRAS.agent_chat?.outputSchema);
    // 2026-12-08 ccg-rev R1 #18: agent_chat 도 같은 가시성(_meta.ui.visibility), 필수 칸은 서버 정본(actionContract.js)과 같은 목록(축약본 아님)
    expect(chat?._meta).toEqual({ ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } });
    expect((action?.outputSchema as { required?: string[] })?.required).toEqual(['notice', 'text', 'sessionId', 'campaignUuid', 'choices', 'continueUrl', 'previewUrl', 'previewAttached', 'op', 'ok', 'nextCardVariants']);
    // SDK 클라이언트 callTool 은 listTools 의 outputSchema 로 structuredContent 를 검증한다(프록시를 지난 결과가 계약을 지킨다)
    const result = await client.callTool({ name: 'agent_action', arguments: { op: 'RECIPIENTS_PREVIEW', campaignUuid: 'c-1', args: { source: 'FILE' } } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(AGENT_ACTION_DATA);
    expect(result._meta).toEqual({ 'jober/action': AGENT_ACTION_META });
    const chatResult = await client.callTool({ name: 'agent_chat', arguments: { message: '안녕' } });
    expect(chatResult.structuredContent).toEqual(AGENT_CHAT_DATA);
    const forwarded = remote.requests.map((request) => request.body as { method?: string; params?: { name?: string; arguments?: unknown } });
    expect(forwarded.find((body) => body.method === 'tools/call' && body.params?.name === 'agent_action')?.params?.arguments)
      .toEqual({ op: 'RECIPIENTS_PREVIEW', campaignUuid: 'c-1', args: { source: 'FILE' } });
  });

  it('MCP Apps 위젯(2026-12-08~09 웹 parity 4단계): resources/list·resources/read 를 원격으로 그대로 넘기고 ui:// 리소스의 mimeType·_meta.ui(csp 등)를 잃지 않는다', async () => {
    const client = await open(remote.url);
    expect(client.getServerCapabilities()?.resources).toEqual({});
    const listed = await client.listResources();
    expect(listed.resources).toEqual([WIDGET_RESOURCE]);
    // 옛 빌드 주소 템플릿(A2-2)도 _meta.ui 까지 그대로(A2 리뷰 2라운드 Gemini medium: 비어 있지 않은 템플릿 중계)
    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates).toEqual([WIDGET_TEMPLATE]);
    const read = await client.readResource({ uri: WIDGET_RESOURCE.uri });
    expect(read.contents).toEqual([{ uri: WIDGET_RESOURCE.uri, mimeType: 'text/html;profile=mcp-app', text: WIDGET_HTML, _meta: WIDGET_RESOURCE._meta }]);
    const forwarded = remote.requests.map((request) => request.body as { method?: string; params?: unknown });
    expect(forwarded.find((body) => body.method === 'resources/read')?.params).toEqual({ uri: WIDGET_RESOURCE.uri });
    // 옛 빌드 주소로 읽어도 원격이 돌려준 그 주소·본문·_meta 그대로
    const old = await client.readResource({ uri: WIDGET_OLD_URI });
    expect(old.contents).toEqual([{ uri: WIDGET_OLD_URI, mimeType: 'text/html;profile=mcp-app', text: WIDGET_HTML, _meta: WIDGET_RESOURCE._meta }]);
    await expect(client.readResource({ uri: 'ui://jober/none' })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  // A2 리뷰 2라운드 Codex high: 원격 인스턴스의 위젯 검사가 실패해도 연결 전체는 열린다. 참조 호스트(ext-apps basic-host)처럼
  // tools/list → resources/list 순서로 붙고, 위젯 칸(resources·resourceUri)만 빠지고 agent_chat 글·이미지·structuredContent 는 그대로
  it('원격 위젯 검사 실패(빈 resources): 호스트 연결 순서(tools/list → resources/list)가 성공하고 위젯 칸만 빠지며 agent_chat 글 폴백은 그대로', async () => {
    remote.widgetUnavailable = true;
    const client = await open(remote.url);
    const page1 = await client.listTools();
    const page2 = await client.listTools({ cursor: page1.nextCursor });
    const tools = [...page1.tools, ...page2.tools];
    expect(tools.length).toBe(CONTRACT_TOOLS.length);
    expect(tools.filter((tool) => tool._meta).map((tool) => [tool.name, tool._meta])).toEqual([
      ['agent_chat', { ui: { visibility: ['model', 'app'] } }],
      ['agent_action', { ui: { visibility: ['model', 'app'] } }],
    ]);
    expect(client.getServerCapabilities()?.resources).toEqual({});
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    await expect(client.readResource({ uri: WIDGET_RESOURCE.uri })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    // 원격이 resources 능력을 선언했으니 프록시는 원격에 물어 본 결과를 넘긴다(빈 목록을 스스로 만들지 않는다)
    const methods = remote.requests.map((request) => (request.body as { method?: string }).method);
    expect(methods).toEqual(expect.arrayContaining(['resources/list', 'resources/templates/list', 'resources/read']));
    const result = await client.callTool({ name: 'agent_chat', arguments: { message: '휴강 안내 보내 줘' } });
    expect(result.isError).not.toBe(true);
    expect(result).toEqual(agentChatResult({ message: '휴강 안내 보내 줘' }));
  });

  /** 호스트 능력을 정해 프록시에 붙이고, 원격 initialize 에 넘어간 클라이언트 능력을 돌려준다 */
  const remoteInitCapabilitiesFor = async (capabilities: Record<string, unknown>) => {
    const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: VALID_KEY }), VERSION);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverTransport);
    const client = new Client({ name: 'apps-host', version: '0.0.0' }, { capabilities });
    await client.connect(clientTransport);
    opened.push({ client, proxy });
    await client.listResources();
    const init = remote.requests
      .map((request) => request.body as { method?: string; params?: { capabilities?: Record<string, unknown> } })
      .filter((body) => body.method === 'initialize')
      .pop();
    return init?.params?.capabilities;
  };

  it('로컬 호스트가 선언한 MCP Apps 능력(extensions io.modelcontextprotocol/ui)만 원격 initialize 에 넘기고, 중계하지 않는 roots·sampling·elicitation 은 넘기지 않는다', async () => {
    const uiCapability = { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } };
    const capabilities = await remoteInitCapabilitiesFor({
      extensions: { ...uiCapability, 'com.example/other': { on: true } },
      roots: { listChanged: true },
      sampling: {},
      elicitation: {},
    });
    expect(capabilities).toEqual({ extensions: uiCapability });
    // MCP Apps 를 선언하지 않은 호스트(Claude Code 등)는 빈 능력
    expect(await remoteInitCapabilitiesFor({ roots: { listChanged: true }, sampling: {} })).toEqual({});
    expect(remoteCapabilitiesOf(undefined)).toEqual({});
    expect(remoteCapabilitiesOf({ extensions: { 'io.modelcontextprotocol/ui': 'yes' } })).toEqual({});
  });

  it('원격이 resources 를 모르면(위젯 이전 서버, Method not found) 목록은 비고 읽기는 InvalidParams 다(호스트 연결이 Method not found 로 깨지지 않게)', async () => {
    remote.withoutResources = true;
    const client = await open(remote.url);
    expect(client.getServerCapabilities()?.resources).toEqual({});
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    await expect(client.readResource({ uri: WIDGET_RESOURCE.uri })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    // A3: 능력이 없어도 원격에 묻고(-32601 을 빈 결과로) 능력에 고착하지 않는다
    const methods = remote.requests.map((request) => (request.body as { method?: string }).method);
    expect(methods.filter((method) => method?.startsWith('resources/'))).toEqual(['resources/list', 'resources/templates/list', 'resources/read']);
    // 툴은 그대로 쓴다
    expect((await client.listTools()).tools.length).toBeGreaterThan(1);
  });

  // A3(A2 리뷰 2라운드 Gemini #3-1·Codex medium): 배포 과도기에 위젯 이전 인스턴스에 먼저 initialize 해도, 다음 요청이 위젯 인스턴스로 가면 위젯이 뜬다
  // A3a 리뷰 1라운드 Codex medium: 위젯 이전 서버의 툴 목록에는 resourceUri 가 없다. 프록시는 다음 tools/list 를 새 인스턴스로 넘기지만
  // 툴 목록을 연결 때 한 번만 읽는 호스트는 다시 읽을 때(재연결)까지 위젯을 띄우지 않는다(routes/mcp/README.md 배포 순서)
  it('[A3] 처음 붙은 원격 인스턴스에 resources 능력이 없어도 재시작 없이 다음 요청부터 원격 위젯 목록·읽기를 넘긴다(능력 고착 없음, 툴 목록은 다시 읽어야 주소가 생김)', async () => {
    remote.withoutResources = true;
    const client = await open(remote.url);
    const before = (await client.listTools()).tools;
    expect(before.length).toBeGreaterThan(1);
    // 위젯 이전 인스턴스가 준 첫 툴 목록에는 위젯 주소가 없다
    expect(before.some((tool) => (tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri)).toBe(false);
    expect((await client.listResources()).resources).toEqual([]);
    // 같은 원격 연결(initialize 다시 안 함)에서 다음 요청은 위젯을 아는 인스턴스로
    remote.withoutResources = false;
    expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([WIDGET_TEMPLATE]);
    expect((await client.readResource({ uri: WIDGET_URI })).contents[0]).toMatchObject({ uri: WIDGET_URI, text: WIDGET_HTML });
    // 툴 목록을 다시 읽으면 위젯 주소가 생긴다(같은 원격 연결)
    const relisted = await client.listTools();
    expect(relisted.tools.find((tool) => tool.name === 'agent_chat')?._meta).toEqual({ ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } });
    const initializes = remote.requests.filter((request) => (request.body as { method?: string }).method === 'initialize');
    expect(initializes).toHaveLength(1);
  });

  // A3(A2 리뷰 2라운드 Gemini #5·Codex medium): 한 요청이 키 거절(401)로 공유 연결을 닫아도 같이 떠 있던 목록 요청은 -32603 이 아니라 안내 모드 답
  it('[A3] 사용 중 키가 거절되면 같이 떠 있던 resources/list 는 연결 끊김 오류가 아니라 빈 목록(안내 모드), 거절은 한 번·알림도 한 번', async () => {
    const client = await open(remote.url);
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed += 1;
    });
    expect((await client.listTools()).tools.length).toBeGreaterThan(1);
    remote.resourcesDelayMs = 400;
    const pendingList = client.listResources();
    await new Promise((resolve) => setTimeout(resolve, 100));
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID' } };
    const called = await client.callTool({ name: 'list_campaigns', arguments: {} });
    expect(called.isError).toBe(true);
    expect(firstText(called)).toContain('안내 전용 모드');
    expect((await pendingList).resources).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(changed).toBe(1);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
  });

  // A3a 리뷰 1라운드(Codex high·Claude M1): 키 거절(401)이 와도 이미 서버에서 처리 중인 tools/call 은 끊지 않고 원격 결과를 그대로 받는다
  // (옛 코드는 공유 연결을 닫아 '결과를 받지 못했어요'로 끝났다: 서버에서는 실행됐는데 사용자는 모르고 다시 시도 → 중복 발송 위험)
  it('[A3a] 사용 중 키가 거절돼도 같이 떠 있던 tools/call 은 끊지 않고 원격 결과를 그대로 받고, 그 뒤 요청부터 안내 모드', async () => {
    const client = await open(remote.url);
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed += 1;
    });
    expect((await client.listTools()).tools.length).toBeGreaterThan(1);
    remote.toolDelayMs = 400;
    const pendingCall = client.callTool({ name: 'agent_chat', arguments: { message: '휴강 안내' } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID' } };
    expect((await client.listResources()).resources).toEqual([]);
    const result = await pendingCall;
    expect(result.isError).toBeFalsy();
    expect(result).toEqual(agentChatResult({ message: '휴강 안내' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(changed).toBe(1);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    const after = await client.callTool({ name: 'submit_send', arguments: {} });
    expect(after.isError).toBe(true);
    expect(firstText(after)).toContain('get_started');
  });

  it('[A3] 연결 직후 resources/list 가 먼저 401 이면(툴 목록을 받기 전) tools/list_changed 를 보내지 않는다', async () => {
    const wrongKey = `jbr_live_${'W'.repeat(32)}`;
    const client = await open(remote.url, wrongKey, { guide: { timeoutMs: 500 } });
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed += 1;
    });
    expect((await client.listResources()).resources).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(changed).toBe(0);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
  });

  it('키가 거절되면 resources/list 를 먼저 불러도 첫 응답부터 빈 목록이고 이어서 안내 모드(get_started), 읽기는 InvalidParams(안내 전용 모드)', async () => {
    const wrongKey = `jbr_live_${'W'.repeat(32)}`;
    const client = await open(remote.url, wrongKey, { guide: { timeoutMs: 500 } });
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    await expect(client.readResource({ uri: WIDGET_RESOURCE.uri })).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining('안내 전용 모드') });
  });

  it('키가 거절되면 resources/list·templates/list·tools/list 를 같이 불러도 모두 성공 응답(안내 모드), 첫 요청이 읽기면 InvalidParams', async () => {
    const wrongKey = `jbr_live_${'W'.repeat(32)}`;
    const client = await open(remote.url, wrongKey, { guide: { timeoutMs: 500 } });
    const [resources, templates, tools] = await Promise.all([client.listResources(), client.listResourceTemplates(), client.listTools()]);
    expect(resources.resources).toEqual([]);
    expect(templates.resourceTemplates).toEqual([]);
    expect(tools.tools.map((tool) => tool.name)).toEqual(['get_started']);
    const readFirst = await open(remote.url, wrongKey, { guide: { timeoutMs: 500 } });
    await expect(readFirst.readResource({ uri: WIDGET_RESOURCE.uri })).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining('안내 전용 모드') });
    expect((await readFirst.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
  });

  it('안내 모드(키 거절)에서는 resources/list 가 비어 있고 resources/read 는 오류다', async () => {
    const client = await open(remote.url, 'jbr_live_WRONGKEY000000000000000000000000');
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    expect((await client.listResources()).resources).toEqual([]);
    await expect(client.readResource({ uri: WIDGET_RESOURCE.uri })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it('원격 tools/call 은 SDK 기본 60초가 아니라 넉넉한 시간(2분)을 기다리고 진행 알림이 오면 다시 센다', async () => {
    expect(REMOTE_TOOL_CALL_TIMEOUT_MS).toBe(120_000);
    // agent_chat 원격 요청 예산 52초 + 망 지연이 SDK 기본 60초에 걸리지 않게
    expect(REMOTE_TOOL_CALL_TIMEOUT_MS).toBeGreaterThan(60_000 + 52_000 / 2);
    const spy = vi.spyOn(Client.prototype, 'request');
    try {
      const client = await open(remote.url);
      await client.callTool({ name: 'agent_chat', arguments: { message: '안녕' } });
      // 로컬 테스트 클라이언트의 호출(this === client)이 아니라 프록시가 원격으로 보낸 tools/call 의 옵션
      const forwarded = spy.mock.calls.filter(([request], index) => request.method === 'tools/call' && spy.mock.contexts[index] !== client);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]?.[2]).toMatchObject({ timeout: REMOTE_TOOL_CALL_TIMEOUT_MS, resetTimeoutOnProgress: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('원격이 대기 시간보다 늦으면 연결을 끊지 않고 재시도 대신 상태 확인을 안내하며, 진행 알림이 오는 동안은 끊지 않는다', async () => {
    // 대기 시간을 줄여(300ms) 재현: 원격 응답 700ms
    remote.toolDelayMs = 700;
    const client = await open(remote.url, undefined, { toolCallTimeoutMs: 300 });
    const late = await client.callTool({ name: 'agent_chat', arguments: { message: '안녕' } });
    expect(late.isError).toBe(true);
    expect(firstText(late)).toContain('시간 초과');
    expect(firstText(late)).toContain('같은 요청을 바로 다시 보내지 말고');
    const callsBefore = remote.requests.filter((request) => (request.body as { method?: string }).method === 'tools/call').length;
    expect(callsBefore).toBe(1);

    // 원격이 100ms 마다 진행 알림을 보내면(SSE) 300ms 대기 시간을 넘겨도 끝까지 기다린다(resetTimeoutOnProgress)
    remote.progressEveryMs = 100;
    const progress: number[] = [];
    const slow = await client.callTool({ name: 'agent_chat', arguments: { message: '안녕' } }, undefined, {
      onprogress: (event) => progress.push(event.progress),
      timeout: 5_000,
    });
    expect(slow.isError).toBeFalsy();
    expect(slow._meta).toEqual({ 'jober/turn': AGENT_CHAT_TURN_META });
    expect(progress.length).toBeGreaterThan(0);
  });

  it('원격 툴의 isError 결과를 그대로 돌려준다', async () => {
    const client = await open(remote.url);
    const result = await client.callTool({ name: 'submit_send', arguments: { operationUuid: 'op-1' } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe('idempotencyKey 가 필요합니다');
  });

  it('원격 JSON-RPC 오류는 코드와 메시지를 유지해 전달한다', async () => {
    const client = await open(remote.url);
    const error = await client.callTool({ name: 'delete_everything', arguments: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(ErrorCode.InvalidParams);
    expect((error as McpError).message).toContain('Unknown tool: delete_everything');
  });

  it('잘못된 키(401)면 tools/list 를 오류로 떨어뜨리지 않고 안내 모드(get_started)로 바꾼다(P0-4)', async () => {
    // 형식은 맞지만 서버가 모르는(폐기·오타) 키. 옛 원격처럼 본문에 한국어 안내가 없어도 패키지 문구로 안내한다
    const wrongKey = `jbr_live_${'W'.repeat(32)}`;
    const rejected: string[] = [];
    const proxy = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: wrongKey }), VERSION, {
      onRejected: (detail) => rejected.push(detail),
      guide: { timeoutMs: 500 },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverTransport);
    const client = new Client({ name: 'local-test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    opened.push({ client, proxy });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(['get_started']);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toContain('맞지 않거나 폐기된 키');
    expect(rejected[0]).not.toContain(wrongKey);

    const guide = await client.callTool({ name: 'get_started', arguments: {} });
    expect(guide.isError).toBeFalsy();
    const guideText = firstText(guide);
    expect(guideText).toContain('자버 서버가 JOBER_API_KEY 를 거절해(HTTP 401)');
    expect(guideText).toContain('맞지 않거나 폐기된 키');
    expect(guideText).toContain(KEY_ISSUE_URL);
    expect(guideText).toContain(SIGNUP_URL);
    expect(guideText).not.toContain(wrongKey);
    expect((guide.structuredContent as { keyStatus: string }).keyStatus).toBe('REJECTED');

    const other = await client.callTool({ name: 'list_campaigns', arguments: {} });
    expect(other.isError).toBe(true);
    expect(firstText(other)).toContain('안내 전용 모드');
    // 거절 뒤에는 원격에 다시 붙지 않는다(키를 바꾸려면 다시 시작해야 한다)
    const mcpCalls = remote.requests.length;
    await client.listTools();
    expect(remote.requests.length).toBe(mcpCalls);
  });

  it('401 본문의 한국어 안내(jober.message)가 있으면 그 사유를 쓴다(관리자 권한 상실 등)', async () => {
    remote.forceStatus = 401;
    remote.forceBody = {
      error: 'invalid_token',
      error_description: 'The connected person is no longer a manager of this space',
      jober: { reason: 'NOT_MANAGER', message: '이 키(연결)를 만든 분이 지금은 이 스페이스의 관리자가 아니에요.' },
    };
    const client = await open(remote.url);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    const text = firstText(await client.callTool({ name: 'get_started', arguments: {} }));
    expect(text).toContain('이 스페이스의 관리자가 아니에요');
    expect(text).not.toContain('The connected person');
  });

  it('OAuth 연결 토큰(jbr_at_)이 거절되면 1시간 만료·개인 키·원격 OAuth 연결을 안내한다(P2-5)', async () => {
    const token = `jbr_at_${'T'.repeat(43)}`;
    const client = await open(remote.url, token);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    const result = await client.callTool({ name: 'get_started', arguments: {} });
    const text = firstText(result);
    expect(text).toContain('1시간 뒤 만료');
    expect(text).toContain('jbr_live_');
    expect(text).toContain('https://api.jober.io/mcp');
    expect(text).not.toContain(token);
    expect((result.structuredContent as { keyStatus: string }).keyStatus).toBe('TOKEN_EXPIRED');
  });

  it('쓰는 도중 키가 거절되면(401) 그 호출은 한국어 사유로 끝나고 툴 목록 변경을 알린 뒤 안내 모드가 된다', async () => {
    const client = await open(remote.url);
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed += 1;
    });
    expect((await client.listTools()).tools.length).toBeGreaterThan(1);
    remote.forceStatus = 401;
    remote.forceBody = { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID', message: '자버 개인 API 키가 맞지 않거나 폐기된 키예요.' } };
    const result = await client.callTool({ name: 'list_campaigns', arguments: {} });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('자버 개인 API 키가 맞지 않거나 폐기된 키예요(HTTP 401)');
    expect(firstText(result)).toContain('안내 전용 모드');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(changed).toBe(1);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
  });

  it('원격 서버가 꺼져 있으면 연결 불가 오류를 준다', async () => {
    const downUrl = remote.url;
    await remote.close();
    const client = await open(downUrl);

    const result = await client.callTool({ name: 'list_campaigns', arguments: {} });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain('연결할 수 없습니다');
    expect(firstText(result)).toContain(`${downUrl}/mcp`);

    const listError = await client.listTools().catch((e: unknown) => e);
    expect((listError as McpError).message).toContain('연결할 수 없습니다');
    remote = await startMockRemote();
  });

  it('일시 장애(503) 뒤에도 같은 연결로 정상 처리한다(자동 재시도는 하지 않고, 실행됐을 수 있으니 확인하라고 안내)', async () => {
    const client = await open(remote.url);
    expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();

    remote.forceStatus = 503;
    const failed = await client.callTool({ name: 'get_job', arguments: {} });
    expect(failed.isError).toBe(true);
    expect(firstText(failed)).toContain('HTTP 503');
    // 서버에 닿은 뒤 5xx 면 실행됐을 수 있다: 바로 다시 보내지 말고 확인(A3a)
    expect(firstText(failed)).toContain('바로 다시 보내지 말고');
    const failedCalls = remote.requests.filter((r) => (r.body as { method?: string }).method === 'tools/call').length;

    remote.forceStatus = undefined;
    const recovered = await client.callTool({ name: 'get_job', arguments: { jobUuid: 'j-1' } });
    expect(recovered.isError).toBeFalsy();
    expect(recovered.structuredContent).toEqual({ tool: 'get_job', echo: { jobUuid: 'j-1' } });
    // 실패한 호출은 한 번만 전송되었다(재시도 없음): 성공 1 + 실패 1 = 2
    expect(failedCalls).toBe(2);
  });

  describe('[A3a] 요청 하나의 실패는 그 요청에만(공유 원격 연결을 닫지 않음, 2026-12-10 A3a 리뷰 1라운드 Codex high·Claude M1·M2·Gemini medium)', () => {
    const methodsOf = () => remote.requests.map((request) => (request.body as { method?: string }).method);
    const initializeCount = () => methodsOf().filter((method) => method === 'initialize').length;

    // Codex 재현: agent_chat 을 기다리는 중 resources/list 가 429 → 옛 코드는 공유 연결을 닫아 agent_chat 이 '연결할 수 없습니다'로 끝났다
    it.each([
      [429, { message: 'Too many requests' }],
      [403, { error: 'insufficient_scope', error_description: 'required scope: campaign:read' }],
      [502, { message: 'Bad Gateway' }],
    ])('resources/list 가 HTTP %i 여도 먼저 시작한 tools/call 은 원격 결과를 그대로 받고, 연결도 그대로 쓴다', async (status, body) => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.toolDelayMs = 400;
      const pendingCall = client.callTool({ name: 'agent_chat', arguments: { message: '휴강 안내' } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      remote.methodFailures['resources/list'] = { status, body };
      const listError = await client.listResources().catch((error: unknown) => error);
      expect(listError).toMatchObject({ code: ErrorCode.InternalError, message: expect.stringContaining(`HTTP ${status}`) });
      const result = await pendingCall;
      expect(result.isError).toBeFalsy();
      expect(result).toEqual(agentChatResult({ message: '휴강 안내' }));
      // 같은 연결로 계속 쓴다(다시 initialize 하지 않음)
      delete remote.methodFailures['resources/list'];
      remote.toolDelayMs = 0;
      expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
      expect(initializeCount()).toBe(1);
    });

    // Claude M2: 3.1MB 위젯 resources/read 가 도중에 끊겨도 같이 떠 있던 agent_action(카드 버튼)은 끝까지 받는다.
    // 끊긴 연결은 은퇴해 다음 요청은 새로 연결하고, 떠 있던 요청이 끝나도 새 연결은 닫지 않는다(Gemini medium ①)
    it('3.1MB resources/read 가 도중에 끊겨도 같이 떠 있던 agent_action 은 원격 결과를 받고, 다음 요청은 새 연결로 정상', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.toolDelayMs = 400;
      const pendingAction = client.callTool({ name: 'agent_action', arguments: { op: 'confirm' } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      remote.methodFailures['resources/read'] = { cut: true };
      await expect(client.readResource({ uri: WIDGET_URI })).rejects.toMatchObject({ code: ErrorCode.InternalError });
      delete remote.methodFailures['resources/read'];
      remote.toolDelayMs = 0;
      // 떠 있는 agent_action 이 끝나기 전에 다음 요청(새 연결)
      expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
      const action = await pendingAction;
      expect(action.isError).toBeFalsy();
      expect(action).toEqual(agentActionResult());
      // 옛 연결이 닫혀도 새 연결은 그대로(다시 initialize 하지 않음)
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await client.readResource({ uri: WIDGET_URI })).contents[0]).toMatchObject({ uri: WIDGET_URI, text: WIDGET_HTML });
      expect(initializeCount()).toBe(2);
    });

    // Gemini medium: tools/list 200 을 기다리는 사이 resources/list 가 먼저 401 → 그때는 툴 목록을 준 적이 없어 알림도 없다.
    // 이어서 tools/list 가 원격 24개를 그대로 돌려주면 안내 모드로 안 바뀐다 → 원격 목록 대신 get_started
    it('tools/list 를 기다리는 사이 다른 요청이 401 이면 그 tools/list 는 원격 목록 대신 안내 모드(get_started)', async () => {
      const client = await open(remote.url);
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      remote.toolsListDelayMs = 400;
      const pendingTools = client.listTools();
      await new Promise((resolve) => setTimeout(resolve, 150));
      remote.forceStatus = 401;
      remote.forceBody = { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID' } };
      expect((await client.listResources()).resources).toEqual([]);
      expect((await pendingTools).tools.map((tool) => tool.name)).toEqual(['get_started']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(changed).toBe(0);
    });

    it('보낸 tools/call 의 응답이 도중에 끊기면 "연결할 수 없습니다"가 아니라 실행됐을 수 있으니 확인하라고 안내한다(자동 재시도 없음)', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { cut: true };
      const result = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('submit_send 결과를 받지 못했어요');
      expect(firstText(result)).toContain('바로 다시 보내지 말고');
      expect(firstText(result)).toContain('get_campaign');
      expect(firstText(result)).not.toContain('연결할 수 없습니다');
      expect(methodsOf().filter((method) => method === 'tools/call')).toHaveLength(1);
    });

    // Claude L8(c): 툴 목록을 받기 전에 tools/call 이 401 이면 목록 변경 알림을 보내지 않는다(받을 목록이 아직 없다)
    it('툴 목록을 받기 전 tools/call 이 401 이면 거절 사유만 주고 tools/list_changed 는 보내지 않는다', async () => {
      const wrongKey = `jbr_live_${'W'.repeat(32)}`;
      const client = await open(remote.url, wrongKey, { guide: { timeoutMs: 500 } });
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      const result = await client.callTool({ name: 'list_campaigns', arguments: {} });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('안내 전용 모드');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(changed).toBe(0);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['get_started']);
    });

    it('4xx(429) 로 거절된 tools/call 은 실행 전 거절이라 확인 안내 없이 원인만 알린다', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { status: 429 };
      const result = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('HTTP 429');
      expect(firstText(result)).not.toContain('실행됐을 수 있으니');
    });
  });

  describe('[A3a-r2] 처리기 누적·실제 요청 취소·늦은 401·배포 과도기(2026-12-10 A3a 리뷰 2라운드)', () => {
    const methodsOf = () => remote.requests.map((request) => (request.body as { method?: string }).method);
    const countOf = (method: string) => methodsOf().filter((name) => name === method).length;
    const waitFor = async (condition: () => boolean, timeoutMs = 2_000) => {
      const until = Date.now() + timeoutMs;
      while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      return condition();
    };
    type Handlers = { _responseHandlers: Map<unknown, unknown>; _progressHandlers: Map<unknown, unknown>; _timeoutInfo: Map<unknown, unknown> };

    // 세 채널 공통(0.9.0 게시 전 필수): SDK 는 HTTP 오류 때 타이머만 지우고 응답·진행 처리기를 남긴다. 연결을 닫지 않게 된 뒤로 오류마다 쌓였다(429 50번 → 50개)
    it('HTTP 오류(429·403·503)가 50번 나도 원격 Client 의 응답·진행 처리기가 남지 않고, 같은 연결을 계속 쓰며 취소 알림도 원격에 보내지 않는다', async () => {
      const connect = vi.spyOn(Client.prototype, 'connect');
      try {
        const client = await open(remote.url);
        expect((await client.listTools()).tools.length).toBeGreaterThan(1);
        const statuses = [429, 403, 503];
        for (let i = 0; i < 50; i += 1) {
          const status = statuses[i % statuses.length] as number;
          remote.methodFailures['tools/call'] = { status };
          remote.methodFailures['resources/list'] = { status };
          // 진행 알림을 받는 호출(progressToken)이라 진행 처리기도 걸린다
          const failed = await client.callTool({ name: 'agent_chat', arguments: { message: `${i}` } }, undefined, { onprogress: () => undefined });
          expect(failed.isError).toBe(true);
          await expect(client.listResources()).rejects.toMatchObject({ code: ErrorCode.InternalError });
        }
        remote.methodFailures = {};
        expect((await client.callTool({ name: 'agent_chat', arguments: { message: '정상' } })).isError).toBeFalsy();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const remotes = connect.mock.contexts.filter((context) => context !== client) as unknown as Handlers[];
        expect(remotes).toHaveLength(1);
        const [remoteClient] = remotes as [Handlers];
        expect(remoteClient._responseHandlers.size).toBe(0);
        expect(remoteClient._progressHandlers.size).toBe(0);
        expect(remoteClient._timeoutInfo.size).toBe(0);
        expect(countOf('initialize')).toBe(1);
        expect(countOf('tools/call')).toBe(51);
        // 끝난 요청의 처리기를 지울 때 SDK 가 내는 취소 알림은 원격에 보내지 않는다(429 뒤에 요청을 더 보내지 않음)
        expect(countOf('notifications/cancelled')).toBe(0);
      } finally {
        connect.mockRestore();
      }
    });

    // Codex medium: 응답이 멈춰 SDK 요청 시간이 지나도 원래 HTTP 요청이 살아 있었다(취소 알림만 보내고 소켓·서버 작업은 그대로)
    it('원격 응답이 시간 안에 안 오면 원래 HTTP 요청을 실제로 끊고(취소 알림 1번), 같은 연결의 다른 요청은 정상, 안내는 확인 문구 그대로', async () => {
      remote.toolDelayMs = 700;
      const client = await open(remote.url, undefined, { toolCallTimeoutMs: 300 });
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      const late = client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
      const result = await late;
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('시간 초과');
      expect(firstText(result)).toContain('같은 요청을 바로 다시 보내지 말고');
      expect(await waitFor(() => remote.abortedMethods.includes('tools/call'))).toBe(true);
      expect(countOf('notifications/cancelled')).toBe(1);
      // 같은 연결로 계속(다시 initialize 하지 않음), 재시도 없음
      remote.toolDelayMs = 0;
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();
      expect(countOf('initialize')).toBe(1);
      expect(countOf('tools/call')).toBe(2);
    });

    it('호스트가 tools/call 을 취소하면 원래 HTTP 요청도 끊는다(취소 알림도 원격에 전달)', async () => {
      remote.toolDelayMs = 700;
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      const controller = new AbortController();
      const cancelled = client.callTool({ name: 'agent_chat', arguments: { message: '취소' } }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort('user cancelled');
      expect(await cancelled).toBeDefined();
      expect(await waitFor(() => remote.abortedMethods.includes('tools/call'))).toBe(true);
      expect(await waitFor(() => countOf('notifications/cancelled') === 1)).toBe(true);
    });

    // Codex·Gemini low: 옛 연결에 늦게 온 401 과 새 연결 initialize 경합. 새 연결을 기다리던 요청이 거절 뒤에도 원격에 한 번 더 나가던 것
    it('새 연결을 맺는 사이 옛 연결에 늦은 401 이 오면, 그 연결을 기다리던 tools/call 은 보내지 않고 안내 모드로 답한다', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      // 옛 연결(C1): resources/list 가 300ms 뒤 401
      remote.methodFailures['resources/list'] = { status: 401, delayMs: 300, body: { error: 'invalid_token', jober: { reason: 'API_KEY_INVALID' } } };
      const lateRejected = client.listResources();
      // 옛 연결의 resources/list 가 원격에 닿은 뒤(고정 대기 대신 신호, A3a 리뷰 4라운드 Codex low)
      expect(await waitFor(() => countOf('resources/list') === 1)).toBe(true);
      // C1 을 은퇴시키는 도중 끊김 → 다음 요청은 새 연결(C2), initialize 500ms
      remote.methodFailures['resources/read'] = { cut: true };
      await expect(client.readResource({ uri: WIDGET_URI })).rejects.toMatchObject({ code: ErrorCode.InternalError });
      remote.initializeDelayMs = 500;
      const waiting = client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-race' } });
      expect((await lateRejected).resources).toEqual([]);
      const result = await waiting;
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('안내 전용 모드');
      expect(firstText(result)).not.toContain('결과는 받지 못했어요');
      expect(countOf('tools/call')).toBe(0);
      expect(countOf('initialize')).toBe(2);
    });

    // Claude low: 400(프로토콜 버전 거절 등)은 연결 상태 문제일 수 있어 다음 요청은 다시 initialize 한다
    it('HTTP 400 뒤 다음 요청은 새로 연결(initialize)해 회복한다', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { status: 400, body: { error: 'Bad Request: Unsupported protocol version' } };
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBe(true);
      remote.methodFailures = {};
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();
      expect(countOf('initialize')).toBe(2);
    });

    // Claude low: 조회 툴(readOnlyHint)은 결과를 못 받아도 다시 불러도 안전하다. 부작용이 있는 툴만 확인 안내
    it('조회 툴이 503 이면 다시 시도 안내, 발송 툴은 실행 여부 확인 안내(원격 annotations.readOnlyHint 기준)', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      // get_job 은 둘째 페이지(PAGE_SIZE 12)
      expect((await client.listTools({ cursor: 'page2' })).tools.map((tool) => tool.name)).toContain('get_job');
      remote.methodFailures['tools/call'] = { status: 503 };
      const read = await client.callTool({ name: 'get_job', arguments: {} });
      expect(firstText(read)).toContain('HTTP 503');
      expect(firstText(read)).toContain('조회 툴이라 다시 불러도');
      expect(firstText(read)).not.toContain('바로 다시 보내지 말고');
      // get_job 은 기한이 지난 진행 중 작업을 조회 때 정리하므로 '서버 상태가 바뀌지 않는다'고 단정하지 않는다(A3a 리뷰 3라운드 Codex low)
      expect(firstText(read)).not.toContain('서버 상태가 바뀌지 않아요');
      expect(firstText(read)).toContain('다시 조회해 주세요');
      const send = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(firstText(send)).toContain('바로 다시 보내지 말고');
      expect(firstText(send)).not.toContain('조회 툴이라');
    });

    // Codex medium(1라운드 이월): 혼합 배포 중 첫 tools/list 가 위젯 이전 인스턴스에 닿은 호스트의 자동 복구
    it('호스트에 준 툴 목록에 위젯 주소가 없었는데 원격 resources/list 가 위젯을 돌려주면 tools/list_changed 를 한 번 보내고, 다시 읽은 목록에는 주소가 있다', async () => {
      remote.withoutResources = true;
      const client = await open(remote.url);
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      // 마지막 페이지까지 받은 목록 기준(A3a 리뷰 3라운드: 첫 페이지만 받은 때는 알리지 않는다)
      const page1 = await client.listTools();
      expect(page1.tools.some((tool) => (tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri)).toBe(false);
      await client.listTools({ cursor: page1.nextCursor });
      expect((await client.listResources()).resources).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(changed).toBe(0);
      remote.withoutResources = false;
      expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
      expect(await waitFor(() => changed === 1)).toBe(true);
      const relisted = await client.listTools();
      expect(relisted.tools.find((tool) => tool.name === 'agent_chat')?._meta).toEqual({ ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } });
      await client.listResources();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(changed).toBe(1);
    });

    it('처음부터 툴 목록에 위젯 주소가 있거나 위젯을 끈 중계기(JOBER_WIDGET=off)면 tools/list_changed 를 보내지 않는다', async () => {
      const client = await open(remote.url);
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      await client.listTools();
      await client.listResources();
      const off = createProxyServer(loadConfig({ JOBER_API_BASE: remote.url, JOBER_API_KEY: VALID_KEY, JOBER_WIDGET: 'off' }), VERSION);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await off.server.connect(serverTransport);
      const offClient = new Client({ name: 'local-test-client', version: '0.0.0' });
      await offClient.connect(clientTransport);
      opened.push({ client: offClient, proxy: off });
      offClient.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      remote.withoutResources = true;
      await offClient.listTools();
      remote.withoutResources = false;
      await offClient.listResources();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(changed).toBe(0);
    });

    it('연결 시간 초과(UND_ERR_CONNECT_TIMEOUT)는 서버에 닿지 않은 실패다', () => {
      const connectTimeout = new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
      expect(mayHaveRun(connectTimeout)).toBe(false);
    });
  });

  describe('[A3a-r3] 형식 오류 판별·오류 본문 멈춤·취소 뒤 안내·목록 알림·시간 초과 안내(2026-12-10 A3a 리뷰 3라운드)', () => {
    const methodsOf = () => remote.requests.map((request) => (request.body as { method?: string }).method);
    const countOf = (method: string) => methodsOf().filter((name) => name === method).length;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (condition: () => boolean, timeoutMs = 2_000) => {
      const until = Date.now() + timeoutMs;
      while (!condition() && Date.now() < until) await sleep(10);
      return condition();
    };

    // Claude medium: SDK 1.32.2 가 실제로 던지는 형식 오류는 이름이 '$ZodError' 라 이름 비교('ZodError')로는 못 잡아 연결 끊김·연결 불가로 안내하고 매번 다시 연결했다
    it('원격이 형식이 틀린 결과를 주면(SDK 가 실제로 던지는 오류) 연결 끊김·연결 불가가 아니라 응답 형식 안내이고, 연결을 다시 맺지 않는다', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { result: { content: 5 } };
      remote.methodFailures['resources/list'] = { result: { resources: 'bad' } };
      const call = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(call.isError).toBe(true);
      expect(firstText(call)).toContain('submit_send 응답 형식이 예상과 달라');
      // 응답은 받았다(서버에서 실행됨): 발송 툴은 다시 보내기 전에 확인
      expect(firstText(call)).toContain('바로 다시 보내지 말고');
      expect(firstText(call)).not.toContain('연결이 도중에 끊겨');
      const listError = await client.listResources().catch((error: unknown) => error);
      expect((listError as McpError).message).toContain('응답 형식이 예상과 달라');
      expect((listError as McpError).message).not.toContain('연결할 수 없습니다');
      remote.methodFailures = {};
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();
      expect(countOf('initialize')).toBe(1);
    });

    // Codex medium: 503 헤더는 왔는데 본문이 끝나지 않으면, 헤더만 보고 추적을 풀어 시간 초과 뒤에도 HTTP 요청이 살아 있었다
    it('오류 응답(503) 헤더 뒤 본문이 멈추면 시간 초과 때 그 HTTP 요청(본문)까지 끊고, 이미 답한 요청이라 취소 알림은 보내지 않으며 같은 연결의 다른 호출은 정상', async () => {
      const client = await open(remote.url, undefined, { toolCallTimeoutMs: 300 });
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { status: 503, stallBody: true };
      const result = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('시간 초과');
      expect(await waitFor(() => remote.abortedMethods.includes('tools/call'))).toBe(true);
      remote.methodFailures = {};
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();
      expect(countOf('notifications/cancelled')).toBe(0);
      expect(countOf('initialize')).toBe(1);
    });

    it('오류 응답 본문이 멈춘 사이 호스트가 취소해도 그 HTTP 요청(본문)을 끊는다', async () => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.methodFailures['tools/call'] = { status: 503, stallBody: true };
      const controller = new AbortController();
      const cancelled = client.callTool({ name: 'agent_chat', arguments: { message: '취소' } }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
      // 원격이 오류 헤더를 보내고 본문에서 멈춘 뒤에 취소한다(고정 대기 대신 신호, A3a 리뷰 4라운드 Codex low)
      expect(await waitFor(() => remote.stalledMethods.includes('tools/call'))).toBe(true);
      controller.abort('user cancelled');
      expect(await cancelled).toBeDefined();
      expect(await waitFor(() => remote.abortedMethods.includes('tools/call'))).toBe(true);
    });

    // Codex medium·Claude low: 호스트가 취소한 요청에는 응답을 보내지 않으므로(MCP 규칙) 그 호출로는 '실행됐을 수 있다'를 알릴 수 없다 → 다음 tools/call 결과 앞에
    it('호스트가 원격에 보낸 발송 tools/call 을 취소하면 다음 tools/call 결과 앞에 실행됐을 수 있다는 확인 안내를 한 번 붙인다(조회 툴 취소는 붙이지 않음)', async () => {
      remote.toolDelayMs = 400;
      const client = await open(remote.url);
      const page1 = await client.listTools();
      await client.listTools({ cursor: page1.nextCursor });
      const cancel = async (name: string, args: Record<string, unknown>, nth: number) => {
        const controller = new AbortController();
        const pending = client.callTool({ name, arguments: args }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
        expect(await waitFor(() => countOf('tools/call') === nth)).toBe(true);
        controller.abort('user cancelled');
        await pending;
        expect(await waitFor(() => remote.abortedMethods.filter((method) => method === 'tools/call').length === nth)).toBe(true);
      };
      // 조회 툴(get_job, readOnlyHint) 취소: 안내 없음
      await cancel('get_job', {}, 1);
      // 발송 툴 취소: 다음 결과 앞에 안내
      await cancel('submit_send', { idempotencyKey: 'k-cancel' }, 2);
      remote.toolDelayMs = 0;
      // 조회 호출(모델의 get_job)에는 붙이지 않고 남겨 둔다(A3a 리뷰 4라운드: 조회 결과가 안내를 소진하지 않게)
      expect(firstText(await client.callTool({ name: 'get_job', arguments: { jobUuid: 'j-1' } }))).not.toContain('[확인 필요]');
      const next = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-next' } });
      expect(next.isError).toBeFalsy();
      expect(firstText(next)).toContain('[확인 필요]');
      expect(firstText(next)).toContain('직전에 취소한 submit_send 요청');
      expect(firstText(next)).toContain('같은 idempotencyKey');
      expect(firstText(next)).not.toContain('get_job');
      // 원래 결과는 그대로(안내 글 하나만 앞에)
      expect(next.content).toHaveLength(2);
      expect((next.content as Array<{ text?: string }>)[1]?.text).toBe('submit_send ok');
      expect(next.structuredContent).toEqual({ tool: 'submit_send', echo: { idempotencyKey: 'k-next' } });
      // 한 번만
      expect(firstText(await client.callTool({ name: 'agent_chat', arguments: { message: '다음' } }))).not.toContain('[확인 필요]');
    });

    // A3a 리뷰 4라운드(Codex medium·Claude low 1·Gemini low): 위젯이 2초마다 부르는 GET_JOB 폴링(agent_action, surface 'app')이 먼저 끝나면
    // 그 결과(위젯만 받음) 앞에 안내가 붙어 소진돼 모델은 끝내 몰랐다 → 조회성·위젯 호출에는 붙이지 않고 다음 대화용 호출에 붙인다
    it('발송 취소 → 위젯 GET_JOB 폴링·위젯 버튼·모델의 조회 → 모델의 대화 호출 순서면 안내는 대화 호출 결과에만 한 번 붙는다', async () => {
      remote.toolDelayMs = 400;
      const client = await open(remote.url);
      const page1 = await client.listTools();
      await client.listTools({ cursor: page1.nextCursor });
      const controller = new AbortController();
      const pending = client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-cancel' } }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
      expect(await waitFor(() => countOf('tools/call') === 1)).toBe(true);
      controller.abort('user cancelled');
      await pending;
      remote.toolDelayMs = 0;
      const widgetPoll = await client.callTool({ name: 'agent_action', arguments: { op: 'GET_JOB', args: { jobUuid: 'j-1' }, surface: 'app' } });
      expect(widgetPoll.isError).toBeFalsy();
      expect(firstText(widgetPoll)).not.toContain('[확인 필요]');
      // 위젯 버튼(쓰기 op 라도 surface 'app' 결과는 위젯만 받는다)
      expect(firstText(await client.callTool({ name: 'agent_action', arguments: { op: 'SET_LANDING', args: { mode: 'NONE' }, surface: 'app' } }))).not.toContain('[확인 필요]');
      // 모델이 부른 조회 op(surface 없음)·조회 툴
      expect(firstText(await client.callTool({ name: 'agent_action', arguments: { op: 'GET_JOB', args: { jobUuid: 'j-1' } } }))).not.toContain('[확인 필요]');
      expect(firstText(await client.callTool({ name: 'list_campaigns', arguments: {} }))).not.toContain('[확인 필요]');
      const chat = await client.callTool({ name: 'agent_chat', arguments: { message: '어떻게 됐어?' } });
      expect(firstText(chat)).toContain('직전에 취소한 submit_send 요청');
      expect(chat.content).toHaveLength(4);
      expect(firstText(await client.callTool({ name: 'agent_chat', arguments: { message: '다음' } }))).not.toContain('[확인 필요]');
    });

    // A3a 리뷰 4라운드(Claude low 2·Gemini low): agent_action 은 툴 단위 readOnly 가 아니라, 위젯 GET_JOB 폴링이 취소돼도(iframe 해제 등)
    // '발송·대화가 실행됐을 수 있어요'가 붙었다 → agent_action 조회 op 취소는 기록하지 않고, 쓰기 op 취소는 op 까지 적어 알린다
    it('agent_action 조회 op(GET_JOB) 취소는 안내를 만들지 않고, 쓰기 op 취소는 op 이름까지 알린다', async () => {
      remote.toolDelayMs = 400;
      const client = await open(remote.url);
      const page1 = await client.listTools();
      await client.listTools({ cursor: page1.nextCursor });
      const cancel = async (args: Record<string, unknown>, nth: number, aborted: number) => {
        const controller = new AbortController();
        const pending = client.callTool({ name: 'agent_action', arguments: args }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
        expect(await waitFor(() => countOf('tools/call') === nth)).toBe(true);
        controller.abort('host cancelled');
        await pending;
        expect(await waitFor(() => remote.abortedMethods.filter((method) => method === 'tools/call').length === aborted)).toBe(true);
      };
      await cancel({ op: 'GET_JOB', args: { jobUuid: 'j-1' }, surface: 'app' }, 1, 1);
      remote.toolDelayMs = 0;
      expect(firstText(await client.callTool({ name: 'agent_chat', arguments: { message: '계속' } }))).not.toContain('[확인 필요]');
      remote.toolDelayMs = 400;
      await cancel({ op: 'SET_LANDING', args: { mode: 'GENERATE' }, surface: 'app' }, 3, 2);
      remote.toolDelayMs = 0;
      const chat = await client.callTool({ name: 'agent_chat', arguments: { message: '계속' } });
      expect(firstText(chat)).toContain('직전에 취소한 agent_action(SET_LANDING) 요청');
    });

    // A3a 리뷰 4라운드(Codex·Gemini·Claude low 3): 첫 원격 연결(initialize)을 기다리는 사이 취소하면 툴 POST 는 0건인데
    // 다음 답에 '원격에 이미 보낸 뒤라 실행됐을 수 있어요'가 붙었다
    it('원격 연결(initialize)을 기다리는 사이 취소한 발송은 원격에 보내지 않고, 다음 답에 확인 안내도 붙이지 않는다', async () => {
      remote.initializeDelayMs = 400;
      const client = await open(remote.url);
      const controller = new AbortController();
      const pending = client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-early' } }, undefined, { signal: controller.signal }).catch((error: unknown) => error);
      expect(await waitFor(() => countOf('initialize') === 1)).toBe(true);
      controller.abort('user cancelled');
      await pending;
      remote.initializeDelayMs = 0;
      const chat = await client.callTool({ name: 'agent_chat', arguments: { message: '안녕' } });
      expect(chat.isError).toBeFalsy();
      expect(firstText(chat)).not.toContain('[확인 필요]');
      const calls = remote.requests.map((request) => request.body as { method?: string; params?: { name?: string } }).filter((body) => body.method === 'tools/call');
      expect(calls.map((body) => body.params?.name)).toEqual(['agent_chat']);
      expect(countOf('initialize')).toBe(1);
    });

    // Codex·Claude·Gemini low: 첫 페이지만 받은 때(toolsListed 는 첫 페이지부터 참) resources/list 가 오면 알림을 미리 소진했다
    it('툴 목록 첫 페이지만 받은 때는 위젯 알림을 보내지 않고, 마지막 페이지를 받은 뒤 보낸다', async () => {
      remote.toolsWithoutWidget = true;
      const client = await open(remote.url);
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      const page1 = await client.listTools();
      expect((await client.listResources()).resources).toEqual([WIDGET_RESOURCE]);
      await sleep(30);
      expect(changed).toBe(0);
      await client.listTools({ cursor: page1.nextCursor });
      expect(await waitFor(() => changed === 1)).toBe(true);
    });

    // Codex·Claude low: 알림을 따라 다시 읽은 툴 목록이 또 옛 인스턴스에 닿으면 한 번짜리 기회가 소진됐다
    it('알림을 따라 다시 읽은 툴 목록이 또 옛 인스턴스였으면, 그 뒤 위젯 목록이 다시 보일 때 한 번 더 알린다(새 목록과 새 위젯 목록이 있어야, 최대 3번)', async () => {
      remote.toolsWithoutWidget = true;
      const client = await open(remote.url);
      let changed = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        changed += 1;
      });
      const listAll = async () => {
        const page1 = await client.listTools();
        return [...page1.tools, ...(await client.listTools({ cursor: page1.nextCursor })).tools];
      };
      await listAll();
      await client.listResources();
      expect(await waitFor(() => changed === 1)).toBe(true);
      // 다시 읽은 목록도 옛 인스턴스: 새 위젯 목록을 보기 전에는 또 알리지 않는다(연속 발송 없음)
      await listAll();
      await sleep(30);
      expect(changed).toBe(1);
      await client.listResources();
      expect(await waitFor(() => changed === 2)).toBe(true);
      for (let i = 0; i < 3; i += 1) {
        await listAll();
        await client.listResources();
      }
      await sleep(30);
      expect(changed).toBe(3);
      // 새 인스턴스 목록(주소 있음)을 받은 뒤로는 알리지 않는다
      remote.toolsWithoutWidget = false;
      expect((await listAll()).find((tool) => tool.name === 'agent_chat')?._meta).toEqual({ ui: { resourceUri: WIDGET_URI, visibility: ['model', 'app'] } });
    });

    // Codex·Claude·Gemini low: 조회 툴이 시간 초과면 발송 툴의 '바로 다시 보내지 말고 확인' 대신 다시 조회
    it('조회 툴이 시간 안에 답하지 않으면 다시 조회 안내(발송 툴은 확인 안내 그대로)', async () => {
      remote.toolDelayMs = 700;
      const client = await open(remote.url, undefined, { toolCallTimeoutMs: 300 });
      const page1 = await client.listTools();
      await client.listTools({ cursor: page1.nextCursor });
      const read = await client.callTool({ name: 'get_job', arguments: {} });
      expect(read.isError).toBe(true);
      expect(firstText(read)).toContain('시간 초과');
      expect(firstText(read)).toContain('조회 툴이라 다시 불러도');
      expect(firstText(read)).not.toContain('바로 다시 보내지 말고');
      const send = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(firstText(send)).toContain('같은 요청을 바로 다시 보내지 말고');
    });

    // Codex low: 첫 initialize 가 시간 초과면 툴 POST 는 0건인데 '실행됐을 수 있다'고 답했다
    it('원격 연결(initialize)이 시간 안에 끝나지 않으면 툴 호출을 보내지 않았다고 안내한다(실행됐을 수 있다고 하지 않음)', async () => {
      remote.initializeDelayMs = 600;
      const client = await open(remote.url, undefined, { connectTimeoutMs: 200 });
      const result = await client.callTool({ name: 'submit_send', arguments: { idempotencyKey: 'k-1' } });
      expect(result.isError).toBe(true);
      expect(firstText(result)).toContain('submit_send 을(를) 보내지 않았어요');
      expect(firstText(result)).not.toContain('끝났을 수 있으니');
      expect(firstText(result)).not.toContain('실행됐을 수 있으니');
      expect(countOf('tools/call')).toBe(0);
      remote.initializeDelayMs = 0;
      expect((await client.callTool({ name: 'get_job', arguments: {} })).isError).toBeFalsy();
    });

    // Gemini low: 200 본문이 도중에 끊기거나 예상 밖 형식이면 끝난 요청인데도 추적이 남아, 처리기 정리 때 원격에 취소 알림이 한 번 더 나갔다
    it.each([
      ['도중에 끊긴 200 본문', { cut: true }],
      ['예상 밖 형식(200 text/html)', { html: true }],
    ])('%s 은 끝난 요청이라 같이 떠 있는 호출이 있어도 원격에 취소 알림을 보내지 않는다', async (_label, failure) => {
      const client = await open(remote.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(1);
      remote.toolDelayMs = 400;
      const pendingAction = client.callTool({ name: 'agent_action', arguments: { op: 'confirm' } });
      expect(await waitFor(() => countOf('tools/call') === 1)).toBe(true);
      remote.methodFailures['resources/read'] = failure;
      await expect(client.readResource({ uri: WIDGET_URI })).rejects.toMatchObject({ code: ErrorCode.InternalError });
      expect((await pendingAction).isError).toBeFalsy();
      await sleep(50);
      expect(countOf('notifications/cancelled')).toBe(0);
    });
  });
});

describe('bin 엔트리(stdio)', () => {
  let remote: MockRemote;

  beforeEach(async () => {
    remote = await startMockRemote();
  });

  afterEach(async () => {
    await remote.close();
  });

  it('npx 로 실행되는 stdio 서버가 원격으로 프록시한다', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY],
      env: { ...getDefaultEnvironment(), JOBER_API_BASE: remote.url, JOBER_API_KEY: VALID_KEY },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-test-client', version: '0.0.0' });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()?.name).toBe('jober-mcp');
      expect(client.getInstructions()).toContain('prepare_send');
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(CONTRACT_TOOLS.slice(0, PAGE_SIZE));
      const result = await client.callTool({ name: 'convert_message', arguments: { sourceText: '안녕하세요' } });
      expect(result.structuredContent).toEqual({ tool: 'convert_message', echo: { sourceText: '안녕하세요' } });
    } finally {
      await client.close();
    }
  });

  it('JOBER_API_KEY 가 없으면 종료하지 않고 안내 전용 모드로 시작한다(stderr 안내, stdout 은 MCP 전용)', () => {
    // stdin 이 바로 닫히면 서버도 정상 종료(0)한다. 수정 전에는 키가 없어 1 로 끝났다.
    const run = spawnSync(process.execPath, [ENTRY], {
      env: { ...getDefaultEnvironment(), JOBER_API_BASE: remote.url },
      input: '',
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(run.status).not.toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('JOBER_API_KEY');
    expect(run.stderr).toContain(KEY_ISSUE_URL);
    expect(run.stderr).toContain('get_started');
  });
});

describe('서버 사본 대조 상수(2026-12-08 MCP 웹 parity 3단계 ccg-rev R5 #6)', () => {
  // jober-api tests/routes/aiAgent/v2/agentParityContract.specs.js 의 같은 상수와 짝. 서버가 INSTRUCTIONS 나 agent_chat·agent_action outputSchema 칸을 바꾸면
  // 양쪽 상수가 같이 바뀌어야 하고, 한쪽만 고치면 그쪽 테스트가 먼저 깨진다(한쪽만 고쳐도 둘 다 통과하던 사각지대 제거).
  // 2026-12-10 서버 연동 절 추가(jober-api routes/mcp/server.js 와 같은 값)
  const INSTRUCTIONS_SHA256 = '2c4621a4f71279e6d508cb861f24967a196abc9529f7eb1814cb3d8a6aab68f5';
  const ACTION_CONTRACT_SHA256 = '69ef0853fbff86f3e9343bd58a9d85e39827f9732fea0c078988a0c7dc1a8c3d';
  const sorted = (list: string[]) => [...list].sort();
  const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

  it('remote-instructions.txt(서버 INSTRUCTIONS 사본) SHA256 이 서버 상수와 같다', () => {
    const text = readFileSync(new URL('./fixtures/remote-instructions.txt', import.meta.url), 'utf8');
    expect(sha256(text)).toBe(INSTRUCTIONS_SHA256);
  });

  it('TOOL_EXTRAS outputSchema(agent_chat·agent_action 칸·필수 칸) SHA256 이 서버 actionContract 상수와 같다', () => {
    const schemaOf = (name: string) => {
      const schema = TOOL_EXTRAS[name]?.outputSchema as { properties: Record<string, unknown>; required: string[] };
      return { properties: sorted(Object.keys(schema.properties)), required: sorted(schema.required) };
    };
    const fingerprint = JSON.stringify({ agent_chat: schemaOf('agent_chat'), agent_action: schemaOf('agent_action') });
    expect(sha256(fingerprint)).toBe(ACTION_CONTRACT_SHA256);
  });
});

describe('배포 메타데이터', () => {
  it('패키지 버전이 원격이 위젯을 광고하는 최소 버전(jober-api agentCard PROXY_MIN_WIDGET_VERSION 0.9.0) 이상이다(User-Agent jober-mcp/<버전>, A2 리뷰 1라운드)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const [major, minor] = pkg.version.split('.').map(Number);
    expect(major > 0 || minor >= 9).toBe(true);
  });

  it('server.json 이름·버전이 package.json(mcpName·version)과 일치한다', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.packages[0].identifier).toBe(pkg.name);
    expect(server.packages[0].version).toBe(pkg.version);
    expect(server.remotes[0]).toEqual({ type: 'streamable-http', url: 'https://api.jober.io/mcp' });
  });

  it('Claude Desktop Extension(.mcpb) manifest: 내장 Node 로 dist/index.js 실행, 키 입력 칸(sensitive)을 JOBER_API_KEY 로, 고정 다운로드 주소(계약)', () => {
    const manifest = JSON.parse(readFileSync(new URL('../mcpb/manifest.json', import.meta.url), 'utf8'));
    expect(manifest.manifest_version).toBe('0.3');
    expect(manifest.name).toBe('jober-mcp');
    expect(manifest.icon).toBe('icon.png');
    expect(manifest.server).toEqual({
      type: 'node',
      entry_point: 'dist/index.js',
      mcp_config: { command: 'node', args: ['${__dirname}/dist/index.js'], env: { JOBER_API_KEY: '${user_config.jober_api_key}', JOBER_MCP_DIST: 'mcpb' } },
    });
    // 키를 비워 두고 설치해도 켜진다(안내 모드)
    expect(manifest.user_config.jober_api_key).toMatchObject({ type: 'string', sensitive: true, required: false });
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('https://github.com/jober-lab/jober-mcp/releases/latest/download/jober-mcp.mcpb');
  });

  it('버전(0.9.0)·io.jober 이름공간·검색 키워드(알림톡)·가입 링크(client=registry)를 싣는다', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
    expect(pkg.version).toBe('0.9.0');
    expect(server.name).toBe('io.jober/jober-mcp');
    // 0.6.1: description 은 검색 키워드 자리로 쓰고, 가입 링크는 JOBER_API_KEY 설명에만 둔다
    expect(server.description).toContain('KakaoTalk AlimTalk');
    expect(server.description).toContain('카카오 알림톡');
    expect(server.description).toMatch(/email/i);
    expect(server.packages[0].environmentVariables[0].description).toContain('https://jober.io/start/ai?src=mcp&client=registry');
    expect(pkg.keywords).toEqual(expect.arrayContaining(['alimtalk', 'kakaotalk', '알림톡', 'sms', 'korea', 'mcp']));
    // MCP Registry server.schema.json ServerDetail.description maxLength 100
    expect(server.description.length).toBeLessThanOrEqual(100);
    // 키가 없어도 안내 모드로 뜨므로 필수가 아니다
    expect(server.packages[0].environmentVariables[0]).toMatchObject({ name: 'JOBER_API_KEY', isRequired: false, isSecret: true });
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('https://jober.io/start/ai?src=mcp&client=local');
    expect(readme).toContain('처음이세요?');
    expect(readme).toContain('get_started');
    // fix1(A안): 이메일·알림톡 체험 10건 합산, 충전해도 연동 전에는 10건을 넘지 못함
    const firstTime = readme.slice(readme.indexOf('처음이세요?'), readme.indexOf('## English summary'));
    expect(firstTime).toContain('이메일과 알림톡을 합쳐 체험 10건');
    expect(firstTime).toContain('충전해도 늘지 않습니다');
    const emailRow = readme.split('\n').find((line) => line.startsWith('| 이메일 | `EMAIL`')) ?? '';
    expect(emailRow).toContain('알림톡과 합쳐 체험 10건');
    expect(emailRow).toContain('충전해도 늘지 않으며');
    // fix2: 채널별 야간 규칙(광고성 알림톡만 08:00 자동 예약, 이메일은 야간에도 즉시)과 서버 표시 이름
    expect(readme).toContain('광고성 알림톡만 밤 9시~아침 8시(한국 시간)에 보내지 않고');
    // fix4: 예약 시각 표현 통일, 이메일은 늘 EMAIL_NIGHT_ALLOWED
    expect(readme).toContain('예약 시각 이후 첫 08:00(한국 시간)으로 자동 예약해요');
    expect(readme).toContain('이메일 prepare_send 에는 늘 EMAIL_NIGHT_ALLOWED 안내가 붙어요');
    expect(readme).not.toContain('다음 08:00');
    // fix5: 3명 상한은 스페이스 누적
    const kakaoRow = readme.split('\n').find((line) => line.startsWith('| 카카오 알림톡 | `KAKAO`')) ?? '';
    expect(kakaoRow).toContain('스페이스 누적 3명까지(발송을 나눠도 합산)');
    expect(readme).not.toContain('받는 사람 3명까지');
    expect(readme).toContain('정보성 알림톡과 이메일(광고성 포함)은 야간에도 자동 예약 없이 바로 보내요');
    expect(readme).toContain('Jober (자버) 알림톡·이메일 AI 에이전트');
    // 0.6.1: 검색 노출용 제목·Jobber 구분·영어 요약을 앞쪽에 둔다
    expect(readme.split('\n')[0]).toContain('카카오 알림톡 MCP 서버 (KakaoTalk AlimTalk MCP)');
    expect(readme).toContain('It is not Jobber');
    expect(readme.indexOf('## English summary')).toBeGreaterThan(0);
    expect(readme.indexOf('## English summary')).toBeLessThan(readme.indexOf('## 할 수 있는 일'));
  });

  it('README 는 툴 24개(대화형 기본 agent_chat·카드 버튼 agent_action + 자동화·API 용 22개)와 대화로 만든 발송은 자버 화면에서 사람이 보낸다는 것을 원격 설명과 같게 싣는다', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme).toContain('the 24 tools listed below');
    expect(readme).not.toContain('the 23 tools listed below');
    expect(readme).toContain('툴은 24개입니다');
    // 원격 tools.js LEGACY_TOOL_NOTE 와 같은 문구
    expect(readme).toContain('[자동화·API 용. 사람과 대화하며 만들 때는 agent_chat(자버 웹과 같은 흐름)]');
    const table = readme.slice(readme.indexOf('## 툴 목록'), readme.indexOf('## 대화형 흐름'));
    const rows = table.split('\n').filter((line) => line.startsWith('| `'));
    expect(rows[0]).toMatch(/^\| `agent_chat` \| \*\*대화형 기본 툴\.\*\*/);
    expect(rows[0]).toContain('J_41_23_4_12');
    expect(rows[0]).toContain('continueUrl');
    // 2026-12-07 웹 parity 3단계: 카드 버튼 agent_action(op 별 scope, 발송·예약 취소는 늘 409)
    expect(rows[1]).toMatch(/^\| `agent_action` \| \*\*카드 버튼 실행/);
    expect(rows[1]).toContain('J_41_23_4_12');
    expect(rows[1]).toContain('jober/action');
    // 원격 24개 + 안내 전용 모드의 get_started(로컬)
    expect(rows.length).toBe(25);
    expect(readme).toContain('## 대화형 흐름 (agent_chat, 기본)');
    expect(readme).toContain('## 자동화·API 흐름 (guide 따르기)');
    expect(readme).toContain('[보내기]');
  });
});
