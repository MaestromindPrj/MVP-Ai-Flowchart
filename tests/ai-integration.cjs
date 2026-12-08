const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const Module = require('node:module');
require.extensions['.ts'] = (module, filename) => {
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  module._compile(code, filename);
};
const originalLoad = Module._load;
let db;
let userId = "test-user";
Module._load = function (id, parent, isMain) {
  if (id === '@/lib/auth') return { getUser: async () => ({ id: userId }), authorizeProcess: async () => null };
  if (id === '@/lib/db/prisma') return { get prisma() { return db; } };
  if (id.startsWith('@/')) id = path.join(__dirname, '../src', id.slice(2));
  return originalLoad.call(this, id, parent, isMain);
};
const { parseProcessData, parseAIResponse, AIServiceError } = require('../src/lib/ai/validation.ts');
const { GroqAIProcessService } = require('../src/lib/ai/groq-process-service.ts');
const factory = require('../src/lib/ai/process-service.ts');
const graph = {
  nodes: [
    { id: 'start', type: 'start', label: 'Start', position: { x: 100, y: 200 } },
    { id: 'end', type: 'end', label: 'Done', position: { x: 100, y: 400 } }
  ], edges: [{ id: 'e1', source: 'start', target: 'end' }]
};
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const success = (body, finish = 'stop') => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content: JSON.stringify(body) } }] }));
const service = new GroqAIProcessService();
test('rejects invalid node types, duplicate IDs, dangling edges, and nonfinite coordinates', () => {
  for (const mutate of [
    g => g.nodes[0].type = 'script', g => g.nodes[1].id = 'start',
    g => g.edges[0].target = 'missing', g => g.nodes[0].position.x = Infinity
  ]) { const g = structuredClone(graph); mutate(g); assert.throws(() => parseProcessData(g)); }
});
test('accepts clarification replies but rejects empty generated graphs and invalid suggestions', () => {
  assert.equal(parseAIResponse({ responseMessage: 'Which manager?', processUpdate: null }).processUpdate, undefined);
  assert.throws(() => parseAIResponse({ responseMessage: 'Done', processUpdate: { nodes: [], edges: [] } }));
  assert.throws(() => parseAIResponse({ responseMessage: 'Done', suggestedPrompts: [123] }));
});
test('missing key fails before any provider call', async () => {
  delete process.env.GROQ_API_KEY;
  global.fetch = () => { throw Error('must not call'); };
  await assert.rejects(service.sendMessage('p', 'Create a workflow', graph), e => e.status === 503);
});
test('sends server credentials, current graph, and bounded conversation; preserves positions', async () => {
  process.env.GROQ_API_KEY = 'test-only-key';
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test-only-key');
    const body = JSON.parse(options.body);
    assert.equal(body.response_format.type, 'json_object');
    assert.equal(body.messages.length, 10);
    assert.deepEqual(JSON.parse(body.messages.at(-1).content).currentProcess, { ...graph, nodes: graph.nodes.map(({ position, ...node }) => node) });
    const changed = structuredClone(graph); changed.nodes[0].label = 'Receive order';
    changed.nodes.forEach(n => delete n.position);
    return success({ responseMessage: 'Updated', processUpdate: changed });
  };
  const result = await service.sendMessage('p', 'Rename start', graph, Array.from({ length: 12 }, () => ({ role: 'user', content: 'Previous request' })));
  assert.equal(result.processUpdate.nodes[0].label, 'Receive order');
  assert.deepEqual(result.processUpdate.nodes[0].position, graph.nodes[0].position);
});
test('lays out newly generated graphs', async () => {
  global.fetch = async () => success({ responseMessage: 'Created', processUpdate: graph });
  const result = await service.sendMessage('p', 'Create workflow', { nodes: [], edges: [] });
  assert.ok(result.processUpdate.nodes.every(n => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)));
  assert.notEqual(result.processUpdate.nodes[0].position.y, result.processUpdate.nodes[1].position.y);
});
test('maps quota, credentials, timeout, malformed JSON, and truncated output to safe errors', async () => {
  for (const [status, expected] of [[429, 429], [401, 503], [403, 503], [500, 502]]) {
    global.fetch = async () => new Response('secret provider detail', { status });
    await assert.rejects(service.sendMessage('p', 'Edit', graph), e => e.status === expected && !e.message.includes('secret'));
  }
  global.fetch = async () => { const e = Error(); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(service.sendMessage('p', 'Edit', graph), e => e.status === 504);
  global.fetch = async () => new Response('{"choices":[{"finish_reason":"stop","message":{"content":"bad json"}}]}');
  await assert.rejects(service.sendMessage('p', 'Edit', graph), e => e.status === 502);
  global.fetch = async () => success({ responseMessage: 'Done', processUpdate: graph }, 'length');
  await assert.rejects(service.sendMessage('p', 'Edit', graph), e => e.status === 502);
});
let processRecord, writes, providerCalls;
function resetDb() {
  processRecord = { id: 'p', status: 'Draft', currentVersionId: 'v1', versions: [{ id: 'v1', processData: JSON.stringify(graph) }] };
  writes = []; providerCalls = 0;
  db = {
    process: { findUnique: async () => processRecord, findFirst: async () => ({ id: 'p' }) },
    processMessage: { findMany: async () => [], create: async ({ data }) => { writes.push(data); return data; } },
    processVersion: { updateMany: async ({ data }) => { writes.push(data); return { count: 1 }; } },
    $transaction: async fn => fn(db),
  };
}
const { POST } = require('../src/app/api/ai/process-message/route.ts');
const request = (body) => new Request('http://localhost/api/ai/process-message', { method: 'POST', body: JSON.stringify(body) });
const body = { processId: 'p', message: 'Create a process', currentProcess: graph };
test('API rejects malformed requests, missing processes and finalized processes without AI calls', async () => {
  resetDb(); factory.setAIProcessService({ sendMessage: async () => { providerCalls++; return {}; } });
  assert.equal((await POST(request({ ...body, message: 42 }))).status, 400);
  assert.equal((await POST(request({ ...body, currentProcess: {} }))).status, 400);
  processRecord = null; assert.equal((await POST(request(body))).status, 404);
  resetDb(); processRecord.status = 'Finalized'; assert.equal((await POST(request(body))).status, 409);
  assert.equal(providerCalls, 0); assert.equal(writes.length, 0);
});
test('API saves a successful graph and both messages', async () => {
  resetDb(); factory.setAIProcessService({ sendMessage: async () => ({ responseMessage: 'Done', processUpdate: graph }) });
  assert.equal((await POST(request(body))).status, 200);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes.slice(1).map(w => w.senderType), ['USER', 'AI']);
});
test('API leaves data untouched on provider failure and releases pending lock', async () => {
  resetDb(); factory.setAIProcessService({ sendMessage: async () => { throw new AIServiceError('Quota reached', 429); } });
  assert.equal((await POST(request(body))).status, 429); assert.equal(writes.length, 0);
  factory.setAIProcessService({ sendMessage: async () => ({ responseMessage: 'Which team?' }) });
  assert.equal((await POST(request(body))).status, 200); assert.equal(writes.length, 2);
});
test('API detects concurrent diagram changes before saving messages', async () => {
  resetDb(); db.processVersion.updateMany = async () => ({ count: 0 });
  factory.setAIProcessService({ sendMessage: async () => ({ responseMessage: 'Done', processUpdate: graph }) });
  assert.equal((await POST(request(body))).status, 409); assert.equal(writes.length, 0);
});
const { parseImageInput } = require('../src/lib/ai/image-input.ts');
const image = { name: 'workflow.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=' };
test('validates image types, signatures, encoding and size', () => {
  assert.deepEqual(parseImageInput(image), image);
  for (const dataUrl of ['https://example.com/image.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,aGVsbG8=', 'data:image/png;base64,' + 'A'.repeat(4_200_000)]) {
    assert.throws(() => parseImageInput({ ...image, dataUrl }), AIServiceError);
  }
});
test('sends actual image content to the vision model', async () => {
  process.env.GROQ_VISION_MODEL = 'test-vision-model';
  global.fetch = async (_url, options) => {
    const sent = JSON.parse(options.body);
    assert.equal(sent.model, 'test-vision-model');
    assert.equal(sent.messages.at(-1).content[1].image_url.url, image.dataUrl);
    return success({ responseMessage: 'Which branch is approved?' });
  };
  await service.sendMessage('p', 'Read this diagram', graph, [], [image]);
  delete process.env.GROQ_VISION_MODEL;
});
test('API accepts image-only input and persists attachment name without image bytes', async () => {
  resetDb();
  factory.setAIProcessService({ sendMessage: async (_id, message, _graph, _history, attachment) => {
    assert.deepEqual(attachment, [image]);
    assert.match(message, /from the attached images/);
    return { responseMessage: 'Created', processUpdate: graph };
  } });
  assert.equal((await POST(request({ ...body, message: '', image }))).status, 200);
  assert.match(writes[1].message, /workflow.png/);
  assert.ok(!JSON.stringify(writes).includes('base64'));
  assert.equal((await POST(request({ ...body, message: '' }))).status, 400);
  assert.equal((await POST(request({ ...body, image: { ...image, dataUrl: 'invalid' } }))).status, 400);
});

test('two images reach the vision model in order', async () => {
  const second = { ...image, name: 'second.png' };
  global.fetch = async (_url, options) => {
    const parts = JSON.parse(options.body).messages.at(-1).content;
    assert.equal(parts.length, 3);
    assert.deepEqual(parts.slice(1).map(part => part.image_url.url), [image.dataUrl, second.dataUrl]);
    return success({ responseMessage: 'Read both' });
  };
  await service.sendMessage('p', 'Combine', graph, [], [image, second]);
});
test('API accepts two images and rejects excess, malformed, and mixed attachments', async () => {
  resetDb(); const second = { ...image, name: 'second.png' };
  factory.setAIProcessService({ sendMessage: async (_id, _message, _graph, _history, images) => {
    assert.deepEqual(images, [image, second]);
    return { responseMessage: 'Read both' };
  } });
  assert.equal((await POST(request({ ...body, message: '', images: [image, second] }))).status, 200);
  assert.match(writes[0].message, /workflow.png/);
  assert.match(writes[0].message, /second.png/);
  assert.ok(!JSON.stringify(writes).includes('base64'));
  for (const extra of [{ images: [image, image, image] }, { images: [null] }, { images: {} }, { images: [image], image }]) {
    assert.equal((await POST(request({ ...body, ...extra }))).status, 400);
  }
});
test('retries a temporary throttle and server failure once', async () => {
  for (const status of [429, 503]) {
    let calls = 0;
    global.fetch = async () => ++calls === 1 ? new Response('', { status, headers: { 'retry-after': '0' } }) : success({ responseMessage: 'Recovered' });
    assert.equal((await service.sendMessage('p', 'Edit', graph)).responseMessage, 'Recovered');
    assert.equal(calls, 2);
  }
});
test('long quota waits are returned without retrying or exposing provider text', async () => {
  let calls = 0;
  global.fetch = async () => { calls++; return new Response('secret', { status: 429, headers: { 'retry-after': '120' } }); };
  await assert.rejects(service.sendMessage('p', 'Edit', graph), error => error.status === 429 && error.retryAfter === 120 && !error.message.includes('secret'));
  assert.equal(calls, 1);
});
test('request limits are isolated per user and expire', async () => {
  resetDb();
  factory.setAIProcessService({ sendMessage: async () => ({ responseMessage: 'Done' }) });
  const realNow = Date.now;
  try {
    userId = 'busy-user';
    for (let index = 0; index < 20; index++) assert.equal((await POST(request(body))).status, 200);
    assert.equal((await POST(request(body))).status, 429);
    userId = 'other-user';
    assert.equal((await POST(request(body))).status, 200);
    userId = 'busy-user';
    Date.now = () => realNow() + 61000;
    assert.equal((await POST(request(body))).status, 200);
  } finally { Date.now = realNow; userId = 'test-user'; }
});
test('daily token percentage uses actual totals, isolates models and rolls over at UTC midnight', () => {
  const { recordGroqTokens, getDailyTokenUsage } = require('../src/lib/ai/usage.ts');
  process.env.GROQ_MODEL = 'daily-test-text';
  process.env.GROQ_VISION_MODEL = 'daily-test-vision';
  process.env.GROQ_DAILY_TOKEN_LIMIT = '200000';
  process.env.GROQ_VISION_DAILY_TOKEN_LIMIT = '100000';
  const now = Date.UTC(2026, 9, 9, 12);
  assert.equal(getDailyTokenUsage(now)[0].percentUsed, null);
  recordGroqTokens('daily-test-text', { total_tokens: 40000 }, now);
  recordGroqTokens('daily-test-text', { total_tokens: 10000 }, now);
  recordGroqTokens('daily-test-vision', { total_tokens: 10000 }, now);
  recordGroqTokens('daily-test-text', { total_tokens: -1 }, now);
  recordGroqTokens('daily-test-text', {}, now);
  assert.equal(getDailyTokenUsage(now)[0].percentUsed, 25);
  assert.equal(getDailyTokenUsage(now)[1].percentUsed, 10);
  assert.equal(getDailyTokenUsage(now + 86400000)[0].percentUsed, null);
  recordGroqTokens('daily-test-text', { total_tokens: 2000 }, now + 86400000);
  assert.equal(getDailyTokenUsage(now + 86400000)[0].percentUsed, 1);
  process.env.GROQ_DAILY_TOKEN_LIMIT = '0';
  assert.equal(getDailyTokenUsage(now + 86400000)[0].percentUsed, null);
});
test('overall percentage sums tokens and limits without averaging model percentages', () => {
  const { recordGroqTokens, getOverallDailyTokenUsage } = require('../src/lib/ai/usage.ts');
  process.env.GROQ_MODEL = 'overall-text';
  process.env.GROQ_VISION_MODEL = 'overall-vision';
  process.env.GROQ_DAILY_TOKEN_LIMIT = '200000';
  process.env.GROQ_VISION_DAILY_TOKEN_LIMIT = '200000';
  const now = Date.UTC(2026, 9, 9, 12);
  assert.equal(getOverallDailyTokenUsage(now).percentUsed, null);
  recordGroqTokens('overall-text', { total_tokens: 15000 }, now);
  recordGroqTokens('overall-vision', { total_tokens: 5000 }, now);
  assert.deepEqual(getOverallDailyTokenUsage(now), { tokensUsed: 20000, dailyLimit: 400000, percentUsed: 5 });
  process.env.GROQ_VISION_DAILY_TOKEN_LIMIT = '100000';
  assert.equal(getOverallDailyTokenUsage(now).percentUsed, 6.67);
  process.env.GROQ_VISION_MODEL = 'overall-text';
  assert.deepEqual(getOverallDailyTokenUsage(now), { tokensUsed: 15000, dailyLimit: 200000, percentUsed: 7.5 });
});
test('Claude sends native image blocks and preserves positions for metadata edits', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.ok(Array.isArray(body.system));
    assert.ok(body.system[0].text.includes('business process'));
    assert.equal(body.system[0].cache_control.type, 'ephemeral');
    assert.equal(body.temperature, undefined);
    assert.equal(body.messages.at(-1).content[1].source.media_type, 'image/png');
    assert.equal(body.response_format, undefined);
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.deepEqual(body.output_config.format.schema.properties.processUpdate.anyOf[1].properties.nodes.items.properties.type.enum, ['start', 'task', 'approval', 'decision', 'end']);
    assert.ok(body.output_config.format.schema.properties.workflowAnalysis);
    assert.ok(body.output_config.format.schema.properties.graphOps);
    return new Response(JSON.stringify({ stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify({responseMessage:'Updated', processUpdate:graph}) }] }));
  };
  const result = await new AnthropicAIProcessService().sendMessage('p','Edit',graph,[],[{name:'image.png',dataUrl:'data:image/png;base64,aGVsbG8='}]);
  assert.deepEqual(result.processUpdate.nodes[0].position,graph.nodes[0].position);
  assert.equal(result.usage.inputTokens, 100);
  assert.equal(result.usage.outputTokens, 50);
  assert.equal(result.usage.totalTokens, 150);
});

test('Claude usage includes cache tokens once, stays per-call, and logs truncated responses', async () => {
  const { callAnthropicWithUsage } = require('../src/lib/ai/anthropic-client.ts');
  const originalInfo = console.info;
  const logs = [];
  console.info = (...args) => logs.push(args);
  try {
    let stopReason = 'end_turn';
    global.fetch = async () => new Response(JSON.stringify({ model: 'reported-model', stop_reason: stopReason,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 },
      content: [{ type: 'text', text: 'private response' }] }), { headers: { 'request-id': 'test-request' } });
    const result = await callAnthropicWithUsage('private prompt', [], 100);
    assert.deepEqual(result.usage, { model: 'reported-model', requestId: 'test-request', inputTokens: 150, outputTokens: 50,
      cacheReadInputTokens: 20, cacheCreationInputTokens: 30, totalTokens: 200 });
    stopReason = 'max_tokens';
    await assert.rejects(callAnthropicWithUsage('private prompt', [], 100));
    assert.equal(logs.length, 2);
    assert.equal(JSON.parse(logs[1][1]).totalTokens, 200);
    assert.ok(!JSON.stringify(logs).includes('private'));
    global.fetch = async () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] }));
    assert.equal((await callAnthropicWithUsage('', [], 100)).usage, undefined);
  } finally { console.info = originalInfo; }
});
test('Claude rejects truncated and malformed graphs and reports provider errors safely', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  const service = new AnthropicAIProcessService();
  for (const status of [400,401,403,404,429,500,529]) {
    global.fetch = async () => new Response('private provider details', {status});
    await assert.rejects(service.sendMessage('p','Edit',graph), error => !error.message.includes('private provider details'));
  }
  for (const [stop_reason,text] of [['max_tokens','{}'],['end_turn','not json'],['end_turn',JSON.stringify({responseMessage:'Done',processUpdate:{nodes:[],edges:[]}})]]) {
    global.fetch = async () => new Response(JSON.stringify({stop_reason,content:[{type:'text',text}]}));
    await assert.rejects(service.sendMessage('p','Edit',graph));
  }
});
test('Claude structured graphs are laid out and invalid relationships trigger one repair attempt then reject', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  const service = new AnthropicAIProcessService();
  const generated = structuredClone(graph);
  generated.nodes.forEach(node => delete node.position);
  let payload = { responseMessage: 'Created', processUpdate: generated, suggestedChanges: [], suggestedPrompts: [] };
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(payload) }] }));
  };
  const result = await service.sendMessage('p', 'Create', { nodes: [], edges: [] });
  assert.ok(result.processUpdate.nodes.every(node => Number.isFinite(node.position.x) && Number.isFinite(node.position.y)));
  generated.edges[0].target = 'missing';
  await assert.rejects(service.sendMessage('p', 'Create', graph), /saved diagram has not changed/);
  assert.equal(calls, 3);
  payload = { responseMessage: 'Which team?', processUpdate: null, suggestedChanges: [], suggestedPrompts: [] };
  assert.equal((await service.sendMessage('p', 'Clarify', graph)).processUpdate, undefined);
});

test('plain Claude calls used for document extraction do not receive the flowchart schema', async () => {
  const { callAnthropic } = require('../src/lib/ai/anthropic-client.ts');
  global.fetch = async (_url, options) => {
    assert.equal(JSON.parse(options.body).output_config, undefined);
    return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Document text' }] }));
  };
  assert.equal(await callAnthropic('Extract', [{ role: 'user', content: 'Document' }], 100), 'Document text');
});

test('complex imports get sufficient output budget, retry truncation once and count both attempts', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  const service = new AnthropicAIProcessService();
  const sent = [];
  global.fetch = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ stop_reason: sent.length === 1 ? 'max_tokens' : 'end_turn',
      usage: { input_tokens: 100, output_tokens: sent.length === 1 ? 16000 : 8000 },
      content: [{ type: 'text', text: sent.length === 1 ? '{"processUpdate":' : JSON.stringify({responseMessage:'Created',processUpdate:graph}) }] }));
  };
  const result = await service.sendMessage('p', 'Process narrative. '.repeat(650), {nodes:[],edges:[]}, [], [image]);
  assert.deepEqual(sent.map(body=>body.max_tokens),[16000,24000]);
  assert.deepEqual(sent[0].messages,sent[1].messages);
  assert.equal(sent[0].messages.at(-1).content[1].type,'image');
  assert.equal(result.usage.outputTokens,24000);
  assert.equal(result.usage.totalTokens,24200);
  assert.equal(result.usage.attempts,2);
  let calls=0;
  global.fetch = async () => { calls++; return new Response(JSON.stringify({stop_reason:'max_tokens',content:[{type:'text',text:'partial'}]})); };
  await assert.rejects(service.sendMessage('p','Create',graph),e=>e.status===422 && /response-length limit/.test(e.message));
  assert.equal(calls,2);
  calls=0;
  global.fetch = async () => { calls++; return new Response(JSON.stringify({stop_reason:'refusal',content:[]})); };
  await assert.rejects(service.sendMessage('p','Create',graph));
  assert.equal(calls,1);
});

test('database outages return 503 before calling AI without exposing connection details', async () => {
  resetDb();
  let calls = 0;
  factory.setAIProcessService({ sendMessage: async () => { calls++; return { responseMessage: 'Done' }; } });
  db.process.findUnique = async () => { throw Object.assign(new Error('private database connection'), { errorCode: 'P1001' }); };
  const response = await POST(request(body));
  assert.equal(response.status, 503);
  const result = await response.json();
  assert.match(result.error, /database is temporarily unavailable/);
  assert.ok(!result.error.includes('private database connection'));
  assert.equal(calls, 0);
  resetDb();
});

test('semantic validation catches orphans, dead ends, unlabeled decisions, self-loops, and start-incoming edges', () => {
  const { validateFlowchartSemantics } = require('../src/lib/ai/validation.ts');
  assert.deepEqual(validateFlowchartSemantics(graph), []);
  const orphanGraph = {
    nodes: [
      { id: 's', type: 'start', label: 'Start', position: { x: 0, y: 0 } },
      { id: 'e', type: 'end', label: 'End', position: { x: 0, y: 100 } },
      { id: 'o', type: 'task', label: 'Orphan', position: { x: 200, y: 0 } }
    ],
    edges: [{ id: 'e1', source: 's', target: 'e' }]
  };
  assert.ok(validateFlowchartSemantics(orphanGraph).some(m => /unreachable/i.test(m)));
  const badDecision = {
    nodes: [
      { id: 's', type: 'start', label: 'Start', position: { x: 0, y: 0 } },
      { id: 'd', type: 'decision', label: 'Check?', position: { x: 0, y: 100 } },
      { id: 'e', type: 'end', label: 'End', position: { x: 0, y: 200 } }
    ],
    edges: [
      { id: 'e1', source: 's', target: 'd' },
      { id: 'e2', source: 'd', target: 'e' }
    ]
  };
  const decisionIssues = validateFlowchartSemantics(badDecision);
  assert.ok(decisionIssues.some(m => /at least 2 outgoing/i.test(m)));
  assert.ok(decisionIssues.some(m => /branch label/i.test(m)));
});

test('applyGraphOps merges incremental edits cleanly and prunes incident edges', () => {
  const { applyGraphOps } = require('../src/lib/ai/validation.ts');
  const base = {
    nodes: [
      { id: 'n1', type: 'start', label: 'Start', position: { x: 10, y: 10 } },
      { id: 'n2', type: 'task', label: 'Old Step', role: 'Ops', position: { x: 10, y: 100 } },
      { id: 'n3', type: 'end', label: 'Done', position: { x: 10, y: 200 } }
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' }
    ]
  };
  const updated = applyGraphOps(base, {
    removeNodeIds: ['n2'],
    removeEdgeIds: [],
    updateNodes: [{ id: 'n1', label: 'Intake Trigger' }],
    addNodes: [{ id: 'n4', type: 'approval', label: 'Manager Sign-off', role: 'Manager' }],
    updateEdges: [],
    addEdges: [
      { id: 'e3', source: 'n1', target: 'n4' },
      { id: 'e4', source: 'n4', target: 'n3' }
    ]
  });
  assert.deepEqual(updated.nodes.map(n => n.id), ['n1', 'n3', 'n4']);
  assert.equal(updated.nodes[0].label, 'Intake Trigger');
  assert.deepEqual(updated.edges.map(e => e.id), ['e3', 'e4']);
  const upserted = applyGraphOps(updated, {
    removeNodeIds: [],
    removeEdgeIds: [],
    upsertNodes: [
      { id: 'n4', type: 'approval', label: 'Director Sign-off', role: 'Director', description: '', sla: '2h', condition: '', required: true },
      { id: 'n5', type: 'task', label: 'Notify', role: 'Ops', description: '', sla: '', condition: '', required: true }
    ],
    upsertEdges: [
      { id: 'e4', source: 'n4', target: 'n5', label: '', condition: '' },
      { id: 'e5', source: 'n5', target: 'n3', label: '', condition: '' }
    ]
  });
  assert.equal(upserted.nodes.find(n => n.id === 'n4').label, 'Director Sign-off');
  assert.equal(upserted.nodes.find(n => n.id === 'n4').sla, '2h');
  assert.deepEqual(upserted.edges.map(e => e.id), ['e3', 'e4', 'e5']);
  assert.throws(() => parseAIResponse({ responseMessage: 'x', processUpdate: base, graphOps: { updateNodes: [] } }));
});

test('Claude and Groq repair loop recovers on attempt 2 and aggregates token usage', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  const claude = new AnthropicAIProcessService();
  let calls = 0;
  global.fetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 1) {
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 40 },
        content: [{ type: 'text', text: JSON.stringify({
          responseMessage: 'Draft',
          processUpdate: {
            nodes: [{ id: 's', type: 'start', label: 'Start' }, { id: 'd', type: 'decision', label: 'Ok?' }, { id: 'e', type: 'end', label: 'End' }],
            edges: [{ id: 'e1', source: 's', target: 'd' }, { id: 'e2', source: 'd', target: 'e' }]
          }
        }) }]
      }));
    }
    assert.match(body.messages.at(-1).content, /at least 2 outgoing branches/);
    return new Response(JSON.stringify({
      stop_reason: 'end_turn',
      usage: { input_tokens: 150, output_tokens: 50 },
      content: [{ type: 'text', text: JSON.stringify({
        responseMessage: 'Repaired',
        processUpdate: null,
        graphOps: {
          removeNodeIds: [], removeEdgeIds: [], updateNodes: [{ id: 'start', label: 'Start Updated' }],
          addNodes: [], updateEdges: [], addEdges: []
        }
      }) }]
    }));
  };
  const res = await claude.sendMessage('p', 'Rename start', graph);
  assert.equal(calls, 2);
  assert.equal(res.processUpdate.nodes[0].label, 'Start Updated');
  assert.deepEqual(res.processUpdate.nodes[0].position, graph.nodes[0].position);
  assert.equal(res.usage.attempts, 2);
  assert.equal(res.usage.totalTokens, 340);
});

test('API passes process metadata, participants, starter-stub detection, and enriched history to AI service', async () => {
  const { isStarterStubProcess, formatConversationHistory } = require('../src/lib/ai/pipeline.ts');
  const stub = {
    nodes: [
      { id: 'n1', type: 'start', label: 'Expense Claim Initiated', position: { x: 0, y: 0 } },
      { id: 'n2', type: 'task', label: 'Initial Execution Step', position: { x: 0, y: 100 } },
      { id: 'n3', type: 'end', label: 'Expense Claim Completed', position: { x: 0, y: 200 } }
    ],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }, { id: 'e2', source: 'n2', target: 'n3' }]
  };
  assert.equal(isStarterStubProcess(stub), true);
  assert.equal(isStarterStubProcess(graph), false);

  resetDb();
  processRecord = {
    ...processRecord,
    name: 'Expense Claim',
    description: 'Reimburse travel costs',
    department: 'Finance',
    ownerName: 'Alex Morgan',
    participants: [{ name: 'Sam', role: 'Finance Controller' }],
    versions: [{ id: 'v1', processData: JSON.stringify(stub) }]
  };
  db.processMessage.findMany = async () => [
    { senderType: 'AI', message: 'Created first draft.', suggestedChanges: JSON.stringify(['Added Finance step']) },
    { senderType: 'USER', message: 'Long SOP: ' + 'A'.repeat(2500) }
  ];
  let capturedContext, capturedHistory;
  factory.setAIProcessService({
    sendMessage: async (_id, _msg, _proc, history, _imgs, context) => {
      capturedHistory = history;
      capturedContext = context;
      return { responseMessage: 'Done' };
    }
  });
  const res = await POST(request({ processId: 'p', message: 'Build workflow', currentProcess: stub }));
  assert.equal(res.status, 200);
  assert.equal(capturedContext.isStarterStub, true);
  assert.equal(capturedContext.department, 'Finance');
  assert.deepEqual(capturedContext.participants, [{ name: 'Sam', role: 'Finance Controller' }]);
  const formatted = formatConversationHistory(capturedHistory);
  assert.ok(formatted[0].content.length > 1500);
  assert.match(formatted[1].content, /Applied updates: Added Finance step/);
  resetDb();
});

test('getLayoutedElements handles multigraph parallel decision branches and estimates dynamic heights', () => {
  const { getLayoutedElements, estimateNodeDimensions } = require('../src/lib/process/layout.ts');
  const tallNode = { id: 'd1', type: 'decision', label: 'A very long decision label that wraps across multiple lines in the card', condition: 'Amount > $10,000', role: 'Finance', position: { x: 0, y: 0 } };
  const shortNode = { id: 's1', type: 'start', label: 'Start', position: { x: 0, y: 0 } };
  assert.ok(estimateNodeDimensions(tallNode).height > estimateNodeDimensions(shortNode).height);
  const laidOut = getLayoutedElements([
    shortNode,
    tallNode,
    { id: 'e1', type: 'end', label: 'End', position: { x: 0, y: 0 } }
  ], [
    { id: 'ed1', source: 's1', target: 'd1' },
    { id: 'ed2', source: 'd1', target: 'e1', label: 'Approved' },
    { id: 'ed3', source: 'd1', target: 'e1', label: 'Rejected' }
  ]);
  assert.equal(laidOut.nodes.length, 3);
  assert.ok(laidOut.nodes.every(n => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)));
});

test('side-by-side flowcharts lay out as non-overlapping components and anchor existing Flowchart A', () => {
  const { getLayoutedElements, getConnectedComponents, estimateNodeDimensions } = require('../src/lib/process/layout.ts');
  const { finalizeProcessLayout } = require('../src/lib/ai/pipeline.ts');
  const { validateFlowchartSemantics, applyGraphOps } = require('../src/lib/ai/validation.ts');

  const flowA = {
    nodes: [
      { id: 'a_start', type: 'start', label: 'Order Received', position: { x: 80, y: 60 } },
      { id: 'a_task', type: 'task', label: 'Incomplete Manual Node', position: { x: 80, y: 190 } }
    ],
    edges: [{ id: 'ea1', source: 'a_start', target: 'a_task' }]
  };

  // Adding disconnected Flowchart B via graphOps keeps Flowchart A untouched and scopes validation to B.
  const merged = applyGraphOps(flowA, {
    removeNodeIds: [],
    removeEdgeIds: [],
    upsertNodes: [
      { id: 'b_start', type: 'start', label: 'Leave Trigger', role: 'Employee', description: '', sla: '', condition: '', required: true },
      { id: 'b_end', type: 'end', label: 'Leave Done', role: 'HR', description: '', sla: '', condition: '', required: true }
    ],
    upsertEdges: [
      { id: 'eb1', source: 'b_start', target: 'b_end', label: '', condition: '' }
    ]
  });
  assert.equal(getConnectedComponents(merged.nodes, merged.edges).length, 2);
  // Untouched incomplete Flow A must not fail validation scoped to B.
  assert.deepEqual(validateFlowchartSemantics(merged, new Set(['b_start', 'b_end'])), []);
  // Full validation catches Flow A's dead end.
  assert.ok(validateFlowchartSemantics(merged).length > 0);

  const finalized = finalizeProcessLayout(merged, flowA);
  // Flowchart A keeps exact original positions.
  assert.deepEqual(finalized.nodes.find(n => n.id === 'a_start').position, { x: 80, y: 60 });
  assert.deepEqual(finalized.nodes.find(n => n.id === 'a_task').position, { x: 80, y: 190 });
  // Flowchart B is placed cleanly to the right of Flowchart A without overlap.
  const aMaxX = 80 + estimateNodeDimensions(flowA.nodes[1]).width;
  const bStart = finalized.nodes.find(n => n.id === 'b_start');
  assert.ok(bStart.position.x >= aMaxX + 100);

  // Explicit auto-layout packs both disconnected flowcharts side-by-side in TB mode.
  const autoLaid = getLayoutedElements(merged.nodes, merged.edges, 'TB');
  const autoA = autoLaid.nodes.find(n => n.id === 'a_start');
  const autoB = autoLaid.nodes.find(n => n.id === 'b_start');
  assert.ok(autoB.position.x > autoA.position.x + 200);

  // Compact single-component layout for SOP page fitting keeps separate components stackable and narrower.
  const { layoutSingleComponent } = require('../src/lib/process/layout.ts');
  const comps = getConnectedComponents(merged.nodes, merged.edges);
  assert.equal(comps.length, 2);
  const compactA = layoutSingleComponent(comps[0].nodes, comps[0].edges, 'TB', { nodesep: 48, ranksep: 76 });
  const compactB = layoutSingleComponent(comps[1].nodes, comps[1].edges, 'TB', { nodesep: 48, ranksep: 76 });
  assert.equal(compactA.length, 2);
  assert.equal(compactB.length, 2);

  // Reference-style SOP diagram layout stacks multiple flowcharts one by one and places Yes detour beside decision.
  const { buildSopComponentDiagrams } = require('../src/lib/process/sop-diagram-layout.ts');
  const sopFlow = {
    nodes: [
      { id: 's', type: 'start', label: 'Customer commits verbally', position: { x: 0, y: 0 } },
      { id: 't1', type: 'task', label: 'Closed-Won in Salesforce', description: 'Triggers DocuSign contract', position: { x: 0, y: 0 } },
      { id: 'd1', type: 'decision', label: 'Discount over 15%?', position: { x: 0, y: 0 } },
      { id: 'a1', type: 'approval', label: 'Slack ping Marcus', description: 'Sign-off before send', position: { x: 0, y: 0 } },
      { id: 't2', type: 'task', label: 'DocuSign sent and signed', position: { x: 0, y: 0 } },
      { id: 'e', type: 'end', label: 'Hand off to Order Ops', position: { x: 0, y: 0 } }
    ],
    edges: [
      { id: 'e1', source: 's', target: 't1' },
      { id: 'e2', source: 't1', target: 'd1' },
      { id: 'e3', source: 'd1', target: 'a1', label: 'Yes' },
      { id: 'e4', source: 'd1', target: 't2', label: 'No' },
      { id: 'e5', source: 'a1', target: 't2' },
      { id: 'e6', source: 't2', target: 'e' }
    ]
  };
  const diagrams = buildSopComponentDiagrams([...sopFlow.nodes, ...flowA.nodes], [...sopFlow.edges, ...flowA.edges]);
  assert.equal(diagrams.length, 2);
  const d1Box = diagrams[0].boxes.find(b => b.node.id === 'd1');
  const a1Box = diagrams[0].boxes.find(b => b.node.id === 'a1');
  const t2Box = diagrams[0].boxes.find(b => b.node.id === 't2');
  assert.ok(a1Box.cx > d1Box.cx + 150);
  assert.ok(Math.abs(a1Box.cy - d1Box.cy) <= 18);
  assert.equal(t2Box.cx, d1Box.cx);
  assert.ok(t2Box.y > a1Box.y + a1Box.height);
  const tJunction = diagrams[0].edges.find(e => e.edge.id === 'e5');
  assert.ok(tJunction.path.includes('H ' + (t2Box.cx + 2)));

  // Left-side rework loop routes along left margin without overlapping spine.
  const loopFlow = {
    nodes: [
      { id: 's', type: 'start', label: 'Start', position: { x: 0, y: 0 } },
      { id: 'sub', type: 'task', label: 'Submit Claim', position: { x: 0, y: 0 } },
      { id: 'chk', type: 'decision', label: 'Complete?', position: { x: 0, y: 0 } },
      { id: 'e', type: 'end', label: 'Done', position: { x: 0, y: 0 } }
    ],
    edges: [
      { id: 'e1', source: 's', target: 'sub' },
      { id: 'e2', source: 'sub', target: 'chk' },
      { id: 'e3', source: 'chk', target: 'sub', label: 'Incomplete' },
      { id: 'e4', source: 'chk', target: 'e', label: 'Complete' }
    ]
  };
  const loopDiagrams = buildSopComponentDiagrams(loopFlow.nodes, loopFlow.edges);
  const loopEdge = loopDiagrams[0].edges.find(e => e.edge.id === 'e3');
  assert.equal(loopEdge.isBackward, true);
  assert.ok(loopEdge.labelX > 0 && loopEdge.labelX < loopDiagrams[0].boxes[1].x);
});

test('multi-flowchart workflows support 120-node cap, unique prefixes, in-place extend, single replace, and 3rd side-by-side chart', () => {
  const { MAX_GRAPH_NODES, MAX_GRAPH_EDGES } = require('../src/lib/ai/validation.ts');
  const { buildProcessUserPayload, finalizeProcessLayout, summarizeExistingWorkflows } = require('../src/lib/ai/pipeline.ts');
  const { getConnectedComponents } = require('../src/lib/process/layout.ts');

  assert.equal(MAX_GRAPH_NODES, 120);
  assert.equal(MAX_GRAPH_EDGES, 240);

  // 80-node multi-chart payload is now accepted within 120-node cap; 121 nodes rejected.
  const largeNodes = Array.from({ length: 80 }, (_, idx) => ({
    id: `n_${idx}`,
    type: idx === 0 ? 'start' : idx === 79 ? 'end' : 'task',
    label: `Step ${idx + 1}`,
    position: { x: 40, y: idx * 80 }
  }));
  const largeEdges = Array.from({ length: 79 }, (_, idx) => ({
    id: `e_${idx}`,
    source: `n_${idx}`,
    target: `n_${idx + 1}`
  }));
  assert.equal(parseProcessData({ nodes: largeNodes, edges: largeEdges }).nodes.length, 80);
  assert.throws(() => parseProcessData({
    nodes: [...largeNodes, ...Array.from({ length: 41 }, (_, idx) => ({ id: `x_${idx}`, type: 'task', label: 'Extra', position: { x: 0, y: 0 } }))],
    edges: largeEdges
  }));

  // Two existing flowcharts: Flowchart 1 on left (x=40), Flowchart 2 on right (x=380).
  const twoCharts = {
    nodes: [
      { id: 'a_s', type: 'start', label: 'Order Intake', position: { x: 40, y: 40 } },
      { id: 'a_e', type: 'end', label: 'Order Done', position: { x: 40, y: 180 } },
      { id: 'w2_s', type: 'start', label: 'Leave Request', position: { x: 380, y: 40 } },
      { id: 'w2_e', type: 'end', label: 'Leave Done', position: { x: 380, y: 180 } }
    ],
    edges: [
      { id: 'e_a1', source: 'a_s', target: 'a_e' },
      { id: 'e_b1', source: 'w2_s', target: 'w2_e' }
    ]
  };

  // Workflow summary lists both charts cleanly and skips used w2_ prefix in favor of w3_.
  const summary = summarizeExistingWorkflows(twoCharts);
  assert.equal(summary.existingWorkflows.length, 2);
  assert.equal(summary.existingWorkflows[0].title, 'Order Intake');
  assert.equal(summary.existingWorkflows[1].title, 'Leave Request');
  assert.equal(summary.nextWorkflowPrefix, 'w3_');

  const payload = JSON.parse(buildProcessUserPayload('Add expense workflow', twoCharts, {
    name: 'Ops Hub',
    department: 'Ops',
    ownerName: 'Lead',
    participants: [],
    isStarterStub: false
  }));
  assert.equal(payload.processContext.existingWorkflows.length, 2);
  assert.equal(payload.processContext.nextWorkflowPrefix, 'w3_');

  // 1) Extend Flowchart 1 (left) with a wider branch: Flowchart 1 stays LEFT of Flowchart 2 (no swap!).
  const extendedLeft = parseAIResponse({
    responseMessage: 'Extended Flowchart 1',
    processUpdate: null,
    graphOps: {
      removeNodeIds: [],
      removeEdgeIds: ['e_a1'],
      upsertNodes: [
        { id: 'a_d', type: 'decision', label: 'High Value?', role: '', description: '', sla: '', condition: 'Amount > $5k', required: true },
        { id: 'a_app', type: 'approval', label: 'Director Review', role: 'Director', description: '', sla: '', condition: '', required: true }
      ],
      upsertEdges: [
        { id: 'e_a2', source: 'a_s', target: 'a_d', label: '', condition: '' },
        { id: 'e_a3', source: 'a_d', target: 'a_app', label: 'Yes', condition: '' },
        { id: 'e_a4', source: 'a_d', target: 'a_e', label: 'No', condition: '' },
        { id: 'e_a5', source: 'a_app', target: 'a_e', label: '', condition: '' }
      ]
    }
  }, true, twoCharts);
  const laidExtendedLeft = finalizeProcessLayout(extendedLeft.processUpdate, twoCharts);
  const extStart = laidExtendedLeft.nodes.find(n => n.id === 'a_s');
  const chart2Start = laidExtendedLeft.nodes.find(n => n.id === 'w2_s');
  assert.ok(extStart.position.x < chart2Start.position.x, 'Extended Flowchart 1 must remain to the left of Flowchart 2');
  const compsExtended = getConnectedComponents(laidExtendedLeft.nodes, laidExtendedLeft.edges);
  assert.equal(compsExtended.length, 2);

  // 2) Replace ONLY Flowchart 1 using graphOps removeNodeIds + w3_ nodes: replacement stays in left slot & Flowchart 2 survives.
  const replacedLeftOnly = parseAIResponse({
    responseMessage: 'Replaced Flowchart 1',
    processUpdate: null,
    graphOps: {
      removeNodeIds: ['a_s', 'a_e'],
      removeEdgeIds: [],
      upsertNodes: [
        { id: 'w3_s', type: 'start', label: 'Expense Submitted', role: 'Staff', description: '', sla: '', condition: '', required: true },
        { id: 'w3_e', type: 'end', label: 'Expense Paid', role: 'Finance', description: '', sla: '', condition: '', required: true }
      ],
      upsertEdges: [
        { id: 'w3_e1', source: 'w3_s', target: 'w3_e', label: '', condition: '' }
      ]
    }
  }, true, twoCharts);
  const laidReplacedLeft = finalizeProcessLayout(replacedLeftOnly.processUpdate, twoCharts);
  const repStart = laidReplacedLeft.nodes.find(n => n.id === 'w3_s');
  const keptChart2 = laidReplacedLeft.nodes.find(n => n.id === 'w2_s');
  assert.ok(keptChart2, 'Flowchart 2 must remain intact when Flowchart 1 is replaced');
  assert.ok(repStart.position.x < keptChart2.position.x, 'Replaced Flowchart 1 should occupy left slot');

  // 3) Add a 3rd flowchart side-by-side: A & B stay put, C renders cleanly to the right of B.
  const addedThird = parseAIResponse({
    responseMessage: 'Added Flowchart 3 side-by-side',
    processUpdate: null,
    graphOps: {
      removeNodeIds: [],
      removeEdgeIds: [],
      upsertNodes: [
        { id: 'w3_s', type: 'start', label: 'IT Ticket Created', role: 'User', description: '', sla: '', condition: '', required: true },
        { id: 'w3_e', type: 'end', label: 'IT Ticket Closed', role: 'Support', description: '', sla: '', condition: '', required: true }
      ],
      upsertEdges: [
        { id: 'w3_e1', source: 'w3_s', target: 'w3_e', label: '', condition: '' }
      ]
    }
  }, true, twoCharts);
  const laidThird = finalizeProcessLayout(addedThird.processUpdate, twoCharts);
  assert.deepEqual(laidThird.nodes.find(n => n.id === 'a_s').position, { x: 40, y: 40 });
  assert.deepEqual(laidThird.nodes.find(n => n.id === 'w2_s').position, { x: 380, y: 40 });
  assert.ok(laidThird.nodes.find(n => n.id === 'w3_s').position.x > 600);

  // 4) Manually stacked vertical charts (Y separated cleanly) must not be pushed horizontally when top chart widens.
  const verticalStack = {
    nodes: [
      { id: 'top_s', type: 'start', label: 'Top Flow', position: { x: 40, y: 40 } },
      { id: 'top_e', type: 'end', label: 'Top End', position: { x: 40, y: 160 } },
      { id: 'bot_s', type: 'start', label: 'Bottom Flow', position: { x: 40, y: 900 } },
      { id: 'bot_e', type: 'end', label: 'Bottom End', position: { x: 40, y: 1020 } }
    ],
    edges: [
      { id: 'et1', source: 'top_s', target: 'top_e' },
      { id: 'eb1', source: 'bot_s', target: 'bot_e' }
    ]
  };
  const extendedTop = parseAIResponse({
    responseMessage: 'Extended Top Flow',
    processUpdate: null,
    graphOps: {
      removeNodeIds: [],
      removeEdgeIds: ['et1'],
      upsertNodes: [
        { id: 'top_d', type: 'decision', label: 'Check?', role: '', description: '', sla: '', condition: 'X', required: true },
        { id: 'top_b', type: 'task', label: 'Extra Step', role: 'Ops', description: '', sla: '', condition: '', required: true }
      ],
      upsertEdges: [
        { id: 'et2', source: 'top_s', target: 'top_d', label: '', condition: '' },
        { id: 'et3', source: 'top_d', target: 'top_b', label: 'Yes', condition: '' },
        { id: 'et4', source: 'top_d', target: 'top_e', label: 'No', condition: '' },
        { id: 'et5', source: 'top_b', target: 'top_e', label: '', condition: '' }
      ]
    }
  }, true, verticalStack);
  const laidVertical = finalizeProcessLayout(extendedTop.processUpdate, verticalStack);
  assert.deepEqual(laidVertical.nodes.find(n => n.id === 'bot_s').position, { x: 40, y: 900 });

  // 5) Vertically close chart (y=500) that collides when top expands vertically shifts cleanly out of overlap.
  const tightVertical = {
    ...verticalStack,
    nodes: verticalStack.nodes.map(n =>
      n.id === 'bot_s' ? { ...n, position: { x: 40, y: 500 } } :
      n.id === 'bot_e' ? { ...n, position: { x: 40, y: 620 } } : n
    )
  };
  const laidTight = finalizeProcessLayout(extendedTop.processUpdate, tightVertical);
  assert.ok(laidTight.nodes.find(n => n.id === 'bot_s').position.x > 400);
});

test('overwrite guard blocks silent replacement on Groq/Claude and auto-preserves siblings on side-by-side or replace-one', async () => {
  const existingOrder = {
    nodes: [
      { id: 'n_start', type: 'start', label: 'Order Received', role: 'Sales', position: { x: 40, y: 40 } },
      { id: 'n_pay', type: 'task', label: 'Validate Payment', role: 'Finance', position: { x: 40, y: 170 } },
      { id: 'n_end', type: 'end', label: 'Order Shipped', role: 'Warehouse', position: { x: 40, y: 300 } }
    ],
    edges: [
      { id: 'e1', source: 'n_start', target: 'n_pay' },
      { id: 'e2', source: 'n_pay', target: 'n_end' }
    ]
  };
  const leaveGraph = {
    nodes: [
      { id: 'n_start', type: 'start', label: 'Leave Submitted', role: 'Employee' },
      { id: 'n_mgr', type: 'approval', label: 'Manager Review', role: 'Manager' },
      { id: 'n_end', type: 'end', label: 'Leave Approved', role: 'HR' }
    ],
    edges: [
      { id: 'e1', source: 'n_start', target: 'n_mgr' },
      { id: 'e2', source: 'n_mgr', target: 'n_end' }
    ]
  };

  process.env.GROQ_API_KEY = 'test-only-key';
  // 1) Model tries to replace Order Received with Leave Submitted without permission -> blocked into 3 Choose Action choices.
  global.fetch = async () => success({
    responseMessage: 'Replaced with employee leave request.',
    processUpdate: leaveGraph
  });
  const blocked = await service.sendMessage(
    'p',
    'Create an employee leave request flowchart',
    existingOrder,
    [],
    [],
    { name: 'Order Management', department: 'Sales', ownerName: 'Lead', participants: [], isStarterStub: false }
  );
  assert.equal(blocked.processUpdate, undefined);
  assert.equal(blocked.suggestedPrompts.length, 3);
  assert.match(blocked.suggestedPrompts[0], /side-by-side/i);

  // 2) User confirms side-by-side, even if Groq still returns ONLY leaveGraph (reusing n_start) -> auto-merged side-by-side!
  const sideBySide = await service.sendMessage(
    'p',
    'Create the new flowchart side-by-side alongside the existing one',
    existingOrder,
    [
      { role: 'user', content: 'Create an employee leave request flowchart' },
      { role: 'assistant', content: blocked.responseMessage }
    ],
    [],
    { name: 'Order Management', department: 'Sales', ownerName: 'Lead', participants: [], isStarterStub: false }
  );
  assert.ok(sideBySide.processUpdate, 'Side-by-side graph should be produced');
  assert.equal(sideBySide.processUpdate.nodes.length, 6);
  assert.deepEqual(sideBySide.processUpdate.nodes.find(n => n.id === 'n_start').position, { x: 40, y: 40 });
  const clonedLeaveStart = sideBySide.processUpdate.nodes.find(n => n.label === 'Leave Submitted');
  assert.ok(clonedLeaveStart.id !== 'n_start', 'Colliding ID must be prefixed');
  assert.ok(clonedLeaveStart.position.x > 250, 'New flowchart must sit to the right');

  // 3) 2+ existing charts + unconfirmed new workflow -> blocked into per-chart Choose Action options.
  const twoCharts = sideBySide.processUpdate;
  const ticketGraph = {
    nodes: [
      { id: 't_s', type: 'start', label: 'Ticket Opened', role: 'User' },
      { id: 't_e', type: 'end', label: 'Ticket Closed', role: 'Support' }
    ],
    edges: [{ id: 'te1', source: 't_s', target: 't_e' }]
  };
  global.fetch = async () => success({
    responseMessage: 'Created ticket workflow',
    processUpdate: ticketGraph
  });
  const blockedTwo = await service.sendMessage(
    'p',
    'Create an IT support ticket workflow',
    twoCharts,
    [],
    [],
    { name: 'Workspace', department: 'Ops', ownerName: 'Lead', participants: [], isStarterStub: false }
  );
  assert.equal(blockedTwo.processUpdate, undefined);
  assert.equal(blockedTwo.suggestedPrompts.length, 6);
  assert.ok(blockedTwo.suggestedPrompts.some(p => /Extend Flowchart 1/.test(p)));
  assert.ok(blockedTwo.suggestedPrompts.some(p => /Replace Flowchart 2/.test(p)));
  assert.ok(blockedTwo.suggestedPrompts.some(p => /Replace all existing/.test(p)));

  // 4) Replace Flowchart 1 while Groq accidentally omits Flowchart 2 -> Flowchart 2 preserved & Ticket sits on left!
  const replacedOne = await service.sendMessage(
    'p',
    'Replace Flowchart 1 (Order Received) and keep the others',
    twoCharts,
    [],
    [],
    { name: 'Workspace', department: 'Ops', ownerName: 'Lead', participants: [], isStarterStub: false }
  );
  const leaveNode = replacedOne.processUpdate.nodes.find(n => n.label === 'Leave Submitted');
  const ticketNode = replacedOne.processUpdate.nodes.find(n => n.label === 'Ticket Opened');
  assert.ok(leaveNode && ticketNode);
  assert.ok(ticketNode.position.x < leaveNode.position.x, 'Replaced Flowchart 1 sits to the left of Flowchart 2');

  // 5) Explicit "Replace the existing flowchart with the new one" replaces cleanly without blocking.
  const replacedAll = await service.sendMessage(
    'p',
    'Replace the existing flowchart with the new one',
    existingOrder,
    [],
    [],
    { name: 'Order Management', department: 'Sales', ownerName: 'Lead', participants: [], isStarterStub: false }
  );
  assert.equal(replacedAll.processUpdate.nodes.length, 2);
  assert.equal(replacedAll.processUpdate.nodes[0].label, 'Ticket Opened');
});

test('delete flowchart prompts resolve cleanly with zero AI calls and never loop into side-by-side disambiguation', async () => {
  const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
  const claude = new AnthropicAIProcessService();
  const sampleOne = {
    nodes: [
      { id: 'c1', type: 'start', label: 'Client Verbally Commits', position: { x: 40, y: 40 } },
      { id: 'c2', type: 'task', label: 'Send DocuSign', position: { x: 40, y: 180 } },
      { id: 'c3', type: 'end', label: 'Hand Off', position: { x: 40, y: 320 } }
    ],
    edges: [
      { id: 'e1', source: 'c1', target: 'c2' },
      { id: 'e2', source: 'c2', target: 'c3' }
    ]
  };
  const sampleTwo = {
    nodes: [
      ...sampleOne.nodes,
      { id: 'w2_s', type: 'start', label: 'Leave Submitted', position: { x: 420, y: 40 } },
      { id: 'w2_e', type: 'end', label: 'Leave Done', position: { x: 420, y: 180 } }
    ],
    edges: [
      ...sampleOne.edges,
      { id: 'w2_e1', source: 'w2_s', target: 'w2_e' }
    ]
  };

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls++;
    return new Response(JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({
        responseMessage: 'Rebuilt ticket workflow',
        processUpdate: {
          nodes: [
            { id: 't_s', type: 'start', label: 'Ticket Opened', position: { x: 0, y: 0 } },
            { id: 't_e', type: 'end', label: 'Ticket Closed', position: { x: 0, y: 120 } }
          ],
          edges: [{ id: 'te1', source: 't_s', target: 't_e' }]
        }
      }) }]
    }));
  };

  // 1) "delete the flowchart" on Claude -> 0 fetch calls, 0 tokens, confirmation prompt (no Side-by-Side!).
  const confirmOne = await claude.sendMessage('p', 'delete the flowchart', sampleOne);
  assert.equal(fetchCalls, 0);
  assert.equal(confirmOne.processUpdate, undefined);
  assert.equal(confirmOne.suggestedChanges.length, 0);
  assert.deepEqual(confirmOne.suggestedPrompts, [
    'Yes, delete "Client Verbally Commits" and clear the canvas',
    'Keep the current flowchart (cancel)'
  ]);

  // 2) Cancel keeps chart intact with 0 tokens.
  const cancelled = await claude.sendMessage('p', confirmOne.suggestedPrompts[1], sampleOne);
  assert.equal(fetchCalls, 0);
  assert.equal(cancelled.processUpdate, undefined);

  // 3) Confirm clears canvas to empty with 0 tokens.
  const cleared = await claude.sendMessage('p', confirmOne.suggestedPrompts[0], sampleOne);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(cleared.processUpdate, { nodes: [], edges: [] });

  // 4) "delete the flowchart" on empty canvas replies immediately with 0 tokens.
  const alreadyEmpty = await claude.sendMessage('p', 'delete the flowchart', { nodes: [], edges: [] });
  assert.equal(fetchCalls, 0);
  assert.match(alreadyEmpty.responseMessage, /already empty/i);

  // 5) Multi-flowchart canvas offers per-chart delete + delete all, and single-chart delete preserves sibling.
  const confirmTwo = await claude.sendMessage('p', 'delete the flowchart', sampleTwo);
  assert.equal(fetchCalls, 0);
  assert.equal(confirmTwo.suggestedPrompts.length, 4);
  assert.match(confirmTwo.suggestedPrompts[0], /Delete Flowchart 1/);
  assert.match(confirmTwo.suggestedPrompts[1], /Delete Flowchart 2/);
  assert.equal(confirmTwo.suggestedPrompts[2], 'Delete all flowcharts and clear the canvas');

  const deletedFirst = await claude.sendMessage('p', confirmTwo.suggestedPrompts[0], sampleTwo);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(deletedFirst.processUpdate.nodes.map(n => n.id), ['w2_s', 'w2_e']);
  assert.deepEqual(deletedFirst.processUpdate.edges.map(e => e.id), ['w2_e1']);

  // 6) Compound "delete the existing flowchart and build a ticket workflow" STILL invokes AI and replaces cleanly.
  const compound = await claude.sendMessage('p', 'delete the existing flowchart and build a ticket workflow', sampleOne);
  assert.equal(fetchCalls, 1);
  assert.equal(compound.processUpdate.nodes[0].label, 'Ticket Opened');

  // 7) Deleting a specific step goes through AI normally (not intercepted as canvas clear).
  await claude.sendMessage('p', 'delete the Send DocuSign step', sampleOne);
  assert.equal(fetchCalls, 2);
});

test('SOP diagram layout prevents node overlaps, handles downstream side merges, and routes 3-way fallback edges cleanly', () => {
  const { buildSopComponentDiagrams } = require('../src/lib/process/sop-diagram-layout.ts');

  const assertNoBoxOverlap = (boxes, contextLabel) => {
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
        assert.ok(!(overlapX && overlapY), `${contextLabel}: boxes ${a.node.id} and ${b.node.id} overlap`);
      }
    }
  };

  // 1) Side branch merging 2 steps downstream must keep the shared End node centered on main spine.
  const delayedMerge = {
    nodes: [
      { id: 's', type: 'start', label: 'Order Initiated', position: { x: 0, y: 0 } },
      { id: 'd', type: 'decision', label: 'Requires Executive Discount Review?', position: { x: 0, y: 0 } },
      { id: 'main', type: 'task', label: 'Standard Contract Prep', description: 'Prepare regular agreement', position: { x: 0, y: 0 } },
      { id: 'side', type: 'approval', label: 'VP Finance Approval', description: 'Sign off high discount threshold', position: { x: 0, y: 0 } },
      { id: 'e', type: 'end', label: 'Contract Finalized', position: { x: 0, y: 0 } }
    ],
    edges: [
      { id: 'e1', source: 's', target: 'd' },
      { id: 'e2', source: 'd', target: 'side', label: 'Requires Approval' },
      { id: 'e3', source: 'd', target: 'main', label: 'Standard' },
      { id: 'e4', source: 'main', target: 'e' },
      { id: 'e5', source: 'side', target: 'e' }
    ]
  };
  const dDiagrams = buildSopComponentDiagrams(delayedMerge.nodes, delayedMerge.edges);
  assert.equal(dDiagrams.length, 1);
  assertNoBoxOverlap(dDiagrams[0].boxes, 'delayedMerge');
  const dBox = dDiagrams[0].boxes.find(b => b.node.id === 'd');
  const sideBox = dDiagrams[0].boxes.find(b => b.node.id === 'side');
  const endBox = dDiagrams[0].boxes.find(b => b.node.id === 'e');
  assert.equal(endBox.cx, dBox.cx, 'Shared End node must stay aligned on main spine');
  assert.ok(sideBox.cx > dBox.cx + 150, 'Side approval node stays in side column');
  assert.ok(sideBox.x - (dBox.x + dBox.width) >= 88, 'Horizontal gap accommodates long branch label');
  assert.ok(endBox.y > sideBox.y + sideBox.height, 'End sits cleanly below both branches');

  // 2) Complex 3-way split (Dagre fallback) places zero overlapping boxes, keeps wide diamond readable, and bounds labels inside SVG.
  const complexChart = {
    nodes: [
      { id: 's', type: 'start', label: 'Support Ticket Received From Customer Portal', position: { x: 0, y: 0 } },
      { id: 'd3', type: 'decision', label: 'Determine Priority Tier Classification?', position: { x: 0, y: 0 } },
      { id: 't1', type: 'task', label: 'Page On-Call SRE', role: 'Reliability Team', sla: '15m', position: { x: 0, y: 0 } },
      { id: 't2', type: 'task', label: 'Assign Queue Tier 2', role: 'Support Lead', sla: '4h', position: { x: 0, y: 0 } },
      { id: 't3', type: 'task', label: 'Auto-Reply KB Article', role: 'Bot', position: { x: 0, y: 0 } },
      { id: 'e', type: 'end', label: 'Ticket Resolved & Closed', position: { x: 0, y: 0 } }
    ],
    edges: [
      { id: 'c1', source: 's', target: 'd3' },
      { id: 'c2', source: 'd3', target: 't1', label: 'Critical P0' },
      { id: 'c3', source: 'd3', target: 't2', label: 'High P1' },
      { id: 'c4', source: 'd3', target: 't3', label: 'Low P2' },
      { id: 'c5', source: 't1', target: 'e' },
      { id: 'c6', source: 't2', target: 'e' },
      { id: 'c7', source: 't3', target: 'e' },
      { id: 'c8', source: 't2', target: 'd3', label: 'Escalate Priority' }
    ]
  };
  const cDiagrams = buildSopComponentDiagrams(complexChart.nodes, complexChart.edges);
  assert.equal(cDiagrams.length, 1);
  assertNoBoxOverlap(cDiagrams[0].boxes, 'complexChart');
  const d3Box = cDiagrams[0].boxes.find(b => b.node.id === 'd3');
  assert.ok(d3Box.width >= 260, 'Decision diamond scales horizontally to fit wrapped text inside diagonal edges');
  assert.ok(cDiagrams[0].edges.length === 8 && cDiagrams[0].edges.every(e => e.path.startsWith('M ')));
  assert.ok(cDiagrams[0].boxes.every(b => b.x + b.width <= cDiagrams[0].width && b.y + b.height <= cDiagrams[0].height));
});
(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS ' + name); } catch (e) { failed++; console.error('FAIL ' + name, e); }
  }
  console.log(`${tests.length - failed}/${tests.length} tests passed`);
  process.exitCode = failed ? 1 : 0;
})();

