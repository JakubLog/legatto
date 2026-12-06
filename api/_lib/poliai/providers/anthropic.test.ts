import { describe, expect, it } from 'vitest';
import type { ModelMessage } from '../conversation.js';
import { thinkingConfig } from './anthropic.js';

const toolTurn = (assistant: ModelMessage): ModelMessage[] => [
  { role: 'user', content: 'Pokaż sprawy' },
  assistant,
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '[]' }] },
];
const foreignToolUse: ModelMessage = {
  role: 'assistant',
  content: [{ type: 'tool_use', id: 'aB3dE6gH9', name: 'cases_list', input: {} }],
};
const signedToolUse: ModelMessage = {
  role: 'assistant',
  content: [
    { type: 'thinking', thinking: 'hm', signature: 'sig' },
    { type: 'tool_use', id: 'toolu_1', name: 'cases_list', input: {} },
  ],
};

describe('thinkingConfig', () => {
  it('tryb reczny: petla narzedzi bez podpisanego myslenia (inny dostawca) = disabled', () => {
    expect(thinkingConfig('claude-sonnet-4-5', toolTurn(foreignToolUse))).toEqual({ type: 'disabled' });
    expect(thinkingConfig('claude-sonnet-4-5', toolTurn(signedToolUse))).toEqual({ type: 'enabled', budget_tokens: 4000 });
    expect(thinkingConfig('claude-sonnet-4-5', [{ role: 'user', content: 'Hej' }])).toEqual({
      type: 'enabled',
      budget_tokens: 4000,
    });
  });

  it('tryb adaptive bez zmian (API samo obsluguje niezgodna historie)', () => {
    expect(thinkingConfig('claude-sonnet-4-6', toolTurn(foreignToolUse))).toEqual({ type: 'adaptive', display: 'summarized' });
  });
});
