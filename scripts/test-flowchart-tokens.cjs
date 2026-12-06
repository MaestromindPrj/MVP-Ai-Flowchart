// Default: count input tokens only. --live explicitly enables paid generation.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
require('@next/env').loadEnvConfig(root);
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText, filename);
const { AnthropicAIProcessService } = require('../src/lib/ai/anthropic-process-service.ts');
const { parseProcessData, validateFlowchartSemantics } = require('../src/lib/ai/validation.ts');
const { isStarterStubProcess } = require('../src/lib/ai/pipeline.ts');
const { getConnectedComponents } = require('../src/lib/process/layout.ts');

function hasDirectedPath(graph, fromTerm, toTerm) {
  const norm = value => (value || '').toLowerCase();
  const adj = new Map();
  for (const node of graph.nodes) adj.set(node.id, []);
  for (const edge of graph.edges) adj.get(edge.source)?.push(edge);

  const starts = graph.nodes.filter(node =>
    norm(`${node.label} ${node.description || ''} ${node.condition || ''}`).includes(fromTerm)
  );
  // Also allow edges whose label carries the source branch term (e.g. "Incomplete" / "Defective").
  for (const edge of graph.edges) {
    if (norm(`${edge.label || ''} ${edge.condition || ''}`).includes(fromTerm)) {
      const targetNode = graph.nodes.find(n => n.id === edge.target);
      if (targetNode) starts.push(targetNode);
    }
  }

  for (const start of starts) {
    const visited = new Set([start.id]);
    const queue = [start.id];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const edge of adj.get(cur) || []) {
        const nextNode = graph.nodes.find(n => n.id === edge.target);
        if (nextNode && norm(`${nextNode.label} ${nextNode.description || ''} ${nextNode.condition || ''}`).includes(toTerm)) {
          return true;
        }
        if (!visited.has(edge.target)) {
          visited.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
  }
  return false;
}

function evaluateScenario(scenario, result) {
  const update = result?.processUpdate;
  if (scenario.expectNoDiagramUpdate) {
    const checks = { diagramOmitted: !update };
    if (scenario.minimumSuggestedPrompts) {
      checks.suggestedChoicesProvided = (result?.suggestedPrompts?.length || 0) >= scenario.minimumSuggestedPrompts;
    }
    return checks;
  }
  const nodeTexts = (update?.nodes || []).map(n => `${n.label} ${n.description || ''} ${n.condition || ''} ${n.role || ''}`.toLowerCase());
  const edgeTexts = (update?.edges || []).map(e => `${e.label || ''} ${e.condition || ''}`.toLowerCase());
  const roleTexts = (update?.nodes || []).map(n => `${n.role || ''} ${n.label}`.toLowerCase());
  const checks = {
    diagramReturned: !!update,
    minimumNodes: !!update && update.nodes.length >= (scenario.minimumNodes || 1),
    requiredTypes: !scenario.requiredTypes || (!!update && scenario.requiredTypes.every(type => update.nodes.some(node => node.type === type))),
    semanticValid: !!update && validateFlowchartSemantics(update).length === 0,
  };
  if (scenario.requiredKeywords) {
    checks.requiredKeywords = !!update && scenario.requiredKeywords.every(kw =>
      nodeTexts.some(t => t.includes(kw.toLowerCase())) || edgeTexts.some(t => t.includes(kw.toLowerCase()))
    );
  }
  if (scenario.requiredBranchLabels) {
    checks.requiredBranchLabels = !!update && scenario.requiredBranchLabels.every(lbl =>
      edgeTexts.some(t => t.includes(lbl.toLowerCase()))
    );
  }
  if (scenario.expectedRoles) {
    checks.expectedRoles = !!update && scenario.expectedRoles.every(role =>
      roleTexts.some(t => t.includes(role.toLowerCase()))
    );
  }
  if (scenario.requiredLoopPairs) {
    checks.requiredLoops = !!update && scenario.requiredLoopPairs.every(([from, to]) =>
      hasDirectedPath(update, from.toLowerCase(), to.toLowerCase())
    );
  }
  if (scenario.preservedNodeIds) {
    const ids = new Set((update?.nodes || []).map(n => n.id));
    checks.preservedNodeIds = !!update && scenario.preservedNodeIds.every(id => ids.has(id));
  }
  if (scenario.forbiddenNodeLabels) {
    const labels = new Set((update?.nodes || []).map(n => n.label.toLowerCase()));
    checks.forbiddenRemoved = !!update && scenario.forbiddenNodeLabels.every(lbl => !labels.has(lbl.toLowerCase()));
  }
  if (scenario.expectComponentCount) {
    checks.componentCount = !!update && getConnectedComponents(update.nodes, update.edges).length === scenario.expectComponentCount;
  }
  return checks;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('node scripts/test-flowchart-tokens.cjs [--case <id>|all] [--live]\nDefaults to simple and input estimation only. --live spends API credits. Reports are saved to test-results/.');
    return;
  }
  let selected = 'simple';
  let live = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--live') live = true;
    else if (args[i] === '--case' && args[i + 1]) selected = args[++i];
    else throw Error('Unknown or incomplete option. Use --help.');
  }
  const scenarios = JSON.parse(fs.readFileSync(path.join(root, 'tests/flowchart-scenarios.json'), 'utf8'));
  const cases = scenarios.filter(item => selected === 'all' || item.id === selected);
  if (!cases.length) throw Error('Unknown case. Use a scenario id or all.');
  if (!process.env.ANTHROPIC_API_KEY?.trim()) throw Error('Add ANTHROPIC_API_KEY to .env first.');
  const realFetch = global.fetch;
  const reports = [];
  for (const scenario of cases) {
    const entry = { case: scenario.id, mode: live ? 'live' : 'estimate', timestamp: new Date().toISOString() };
    const start = Date.now();
    let generated;
    global.fetch = async (url, options) => {
      if (url !== 'https://api.anthropic.com/v1/messages') throw Error('Unexpected provider URL.');
      const body = JSON.parse(options.body);
      entry.model = body.model;
      entry.maximumOutputTokens = body.max_tokens;
      const countResponse = await realFetch('https://api.anthropic.com/v1/messages/count_tokens', {
        ...options,
        body: JSON.stringify({ model: body.model, system: body.system, messages: body.messages }),
      });
      if (!countResponse.ok) throw Error(`Token count failed (HTTP ${countResponse.status}).`);
      const count = await countResponse.json();
      if (!Number.isSafeInteger(count.input_tokens) || count.input_tokens < 0) throw Error('Invalid token count response.');
      entry.estimatedInputTokens = count.input_tokens;
      entry.inputEstimatePlusOutputCap = count.input_tokens + body.max_tokens;
      if (!live) return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"responseMessage":"Estimate only"}' }] }));
      const response = await realFetch(url, { ...options, signal: AbortSignal.timeout(45000) });
      entry.httpStatus = response.status;
      if (response.ok) {
        const payload = await response.clone().json();
        entry.stopReason = payload.stop_reason;
        const u = payload.usage;
        if (u && Number.isSafeInteger(u.input_tokens) && Number.isSafeInteger(u.output_tokens)) {
          entry.inputTokens = u.input_tokens;
          entry.outputTokens = u.output_tokens;
          entry.cacheCreationTokens = u.cache_creation_input_tokens || 0;
          entry.cacheReadTokens = u.cache_read_input_tokens || 0;
          entry.totalTokens = entry.inputTokens + entry.outputTokens + entry.cacheCreationTokens + entry.cacheReadTokens;
        }
      }
      return response;
    };
    try {
      const graph = scenario.currentProcess ? parseProcessData(scenario.currentProcess) : { nodes: [], edges: [] };
      const context = scenario.processContext
        ? { ...scenario.processContext, isStarterStub: scenario.processContext.isStarterStub ?? isStarterStubProcess(graph) }
        : undefined;
      const result = await new AnthropicAIProcessService().sendMessage('token-test', scenario.prompt, graph, scenario.history || [], [], context);
      if (live) {
        generated = result;
        const update = result.processUpdate;
        const checks = evaluateScenario(scenario, result);
        entry.checks = checks;
        entry.semanticIssues = update ? validateFlowchartSemantics(update) : [];
        entry.passed = Object.values(checks).every(Boolean);
        entry.nodes = update?.nodes.length || 0;
        entry.edges = update?.edges.length || 0;
        if (!entry.passed) process.exitCode = 1;
      } else entry.validation = 'Not run; no diagram generated.';
    } catch (error) {
      entry.error = error.message;
      process.exitCode = 1;
    } finally {
      global.fetch = realFetch;
      entry.durationMs = Date.now() - start;
    }
    const directory = path.join(root, 'test-results');
    fs.mkdirSync(directory, { recursive: true });
    const filename = `flowchart-${scenario.id}-${Date.now()}`;
    fs.writeFileSync(path.join(directory, `${filename}.json`), JSON.stringify({ ...entry, result: generated }, null, 2));
    reports.push(entry);
    if (entry.error) break;
  }
  console.table(reports.map(row => ({
    case: row.case, mode: row.mode, estimatedInput: row.estimatedInputTokens,
    outputCap: row.maximumOutputTokens, actualInput: row.inputTokens,
    actualOutput: row.outputTokens, actualTotal: row.totalTokens,
    validation: row.error || (row.mode === 'live' ? (row.passed ? 'PASS' : 'FAIL') : 'not run'),
  })));
  console.log('Reports: test-results/. Live checks validate semantic graph invariants, required branches, loops, roles, and edit preservation.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
