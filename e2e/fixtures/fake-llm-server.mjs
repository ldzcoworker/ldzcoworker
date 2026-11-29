// =============================================================================
// Fake OpenAI-compatible LLM server for deterministic E2E runs
// =============================================================================
// This replaces an external inference provider only. The application runtime,
// tool executor, permissions and approvals are the real implementations.

import http from 'node:http';

const PORT = Number(process.env.FAKE_LLM_PORT ?? 4010);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function completion({ content, toolCalls }) {
  return {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: content ?? null,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
    return;
  }

  if (req.method === 'POST' && req.url?.startsWith('/v1/chat/completions')) {
    const body = await readBody(req);
    const messages = body.messages ?? [];
    const tools = body.tools ?? [];
    const toolMessages = messages.filter((m) => m.role === 'tool');
    const hasWriteTool = tools.some((t) => t.function?.name === 'filesystem.write');

    // After a tool result, always finish.
    if (toolMessages.length > 0) {
      const lastTool = toolMessages[toolMessages.length - 1];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          completion({
            content: `Tool finished. Result: ${String(lastTool.content).slice(0, 200)}`,
          })
        )
      );
      return;
    }

    // Request the approved-write tool when the employee is allowed to use it.
    if (hasWriteTool) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          completion({
            toolCalls: [
              toolCall('call-write-1', 'filesystem.write', {
                path: 'e2e-report.txt',
                content: 'written by e2e',
              }),
            ],
          })
        )
      );
      return;
    }

    // Otherwise answer directly, echoing the task title.
    const userMsg = [...messages].reverse().find((m) => m.role === 'user');
    const title = String(userMsg?.content ?? '').split('\n').find((l) => l.trim()) ?? 'task';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion({ content: `Completed by fake model: ${title.slice(0, 80)}` })));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`[fake-llm] listening on http://127.0.0.1:${PORT}`);
});
