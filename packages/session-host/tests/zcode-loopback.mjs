// Personal provider schema for the isolated ZCode app-server test process.
// Pass the result of startLoopbackProvider(). Never use an account or a real key.
export function zcodeLoopbackConfig({ openAIBaseURL, model, apiKey }, other) {
  const url = new URL(openAIBaseURL);
  if (url.origin !== 'http://127.0.0.1:' + url.port || !url.port || !model || !apiKey) {
    throw new Error('Expected the local test provider');
  }
  const providerId = 'test';
  return {
    schemaVersion: 1,
    config: {
      defaultModelSelection: { providerId, modelId: model, options: { reasoningLevel: 'enabled' } },
      providerConfigRules: {
        providerRules: [{
          providerId,
          providerName: 'Loopback',
          enabled: true,
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey },
            api: { type: 'openai-chat-completions', baseUrl: openAIBaseURL },
            personalModelIds: other && other !== model ? [model, other] : [model],
          },
        }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}
