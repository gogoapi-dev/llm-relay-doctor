import { createAnthropicAdapter } from './anthropic.mjs';
import { createOpenAIChatAdapter } from './openai-chat.mjs';
import { createOpenAIResponsesAdapter } from './openai-responses.mjs';
import { createGeminiNativeAdapter } from './gemini-native.mjs';

export function createProtocolAdapter(config) {
  switch (config.protocol) {
    case 'anthropic':
      return createAnthropicAdapter(config);
    case 'openai':
      return createOpenAIChatAdapter(config);
    case 'responses':
      return createOpenAIResponsesAdapter(config);
    case 'gemini':
      return createGeminiNativeAdapter(config);
    default:
      throw new Error(`Unsupported protocol: ${config.protocol}`);
  }
}
