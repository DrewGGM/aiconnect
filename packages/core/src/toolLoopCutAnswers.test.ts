// How the conversation loop ends an answer that stopped before its end (toolLoop.ts): one its token limit cut or the
// provider's filter stopped, with tool calls, with some of its text or with none, and one that ends without any text.
// Each stops as `answer_interrupted`, which the visitor can ask again. An answer that ends normally with no text once
// its tools ran, and one the visitor stopped, end without an error.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalAnswer, runConversation } from './toolLoop.ts';
import type { ChatResponse, ProviderSession, ToolCall, ToolSource } from './types.ts';

const tools: ToolSource = {
  listTools: async () => [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }],
  callTool: async (name, args) => `${name}:${JSON.stringify(args)}`,
};

const SEARCH: ToolCall = { id: 'a', name: 'search', arguments: { q: 'calm' } };

test('tool calls of an answer cut at its token limit or by a filter do not run, and the answer stops as interrupted',
  async () => {
    for (const finishReason of ['length', 'contentFilter'] as const) {
      // A wallet or a session of the site's own that reads the cut call's arguments as far as they went.
      const session: ProviderSession = {
        providerId: 'test',
        model: 'test',
        chat: async () => ({
          message: { role: 'assistant', content: '', toolCalls: [SEARCH] }, finishReason, model: 'test',
        }),
      };
      const ran: unknown[] = [];
      const counting: ToolSource = { ...tools, callTool: async (name) => String(ran.push(name)) };
      await assert.rejects(
        runConversation({ session, tools: counting, messages: [{ role: 'user', content: 'x' }] }),
        { name: 'WalletRequestError', status: 502, code: 'answer_interrupted' },
      );
      assert.deepEqual(ran, []);
    }
  });

// A session that gives whole answers in turn, each with its own finish reason.
function answeredSession(responses: ChatResponse[]): ProviderSession {
  return { providerId: 'test', model: 'test', chat: async () => responses.shift()! };
}

function ended(content: string, finishReason: ChatResponse['finishReason'], toolCalls?: ToolCall[]): ChatResponse {
  return { message: { role: 'assistant', content, ...(toolCalls ? { toolCalls } : {}) }, finishReason, model: 'test' };
}

const INTERRUPTED = { name: 'WalletRequestError', status: 502, code: 'answer_interrupted' };

test('an answer that ends without text, cut by its token limit, filtered or blank, stops as interrupted', async () => {
  for (const [content, reason] of [['', 'length'], ['', 'contentFilter'], [' \n', 'stop']] as const) {
    const session = answeredSession([ended(content, reason)]);
    await assert.rejects(runConversation({ session, tools, messages: [{ role: 'user', content: 'x' }] }), {
      ...INTERRUPTED, message: `The answer ended without any text, with the finish reason ${reason}`,
    });
  }
  const filtered = answeredSession([ended('', 'toolCalls', [SEARCH]), ended('', 'contentFilter')]);
  await assert.rejects(runConversation({ session: filtered, tools, messages: [{ role: 'user', content: 'x' }] }),
    INTERRUPTED);
});

// From #1631: the loop looked at the finish reason only when the answer had no text, so a guide cut in its middle
// reached the visitor as the whole guide.
test('an answer cut by its token limit or filtered after some of its text stops as interrupted', async () => {
  for (const reason of ['length', 'contentFilter'] as const) {
    const session = answeredSession([ended('To add a monitor, open Monitors and sel', reason)]);
    await assert.rejects(runConversation({ session, messages: [{ role: 'user', content: 'x' }] }), {
      ...INTERRUPTED, message: `The answer was cut after some of its text, with the finish reason ${reason}`,
    });
    const afterTools = answeredSession([ended('', 'toolCalls', [SEARCH]), ended('Found it: open', reason)]);
    await assert.rejects(runConversation({ session: afterTools, tools, messages: [{ role: 'user', content: 'x' }] }),
      INTERRUPTED);
  }
});

test('an answer that ends normally with no text once its tools ran keeps the tools\' results', async () => {
  const session = answeredSession([ended('', 'toolCalls', [SEARCH]), ended('', 'stop')]);
  const added = await runConversation({ session, tools, messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(added.map((message) => message.role), ['assistant', 'tool', 'assistant']);
  assert.equal(finalAnswer(added)?.content, '');
});

test('an answer the visitor stopped before its text ends without an error', async () => {
  const controller = new AbortController();
  const session: ProviderSession = {
    providerId: 'test',
    model: 'test',
    chat: async () => {
      controller.abort();
      return ended('', 'stop');
    },
  };
  const { signal } = controller;
  const added = await runConversation({ session, messages: [{ role: 'user', content: 'x' }], signal });
  assert.deepEqual(added, [{ role: 'assistant', content: '' }]);
});
