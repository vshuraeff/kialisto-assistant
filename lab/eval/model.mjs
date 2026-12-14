export function selectRunModel(provider, requested, items) {
  const model = requested ?? provider.defaultModel;
  const listed = items?.find(({ id }) => id === model);
  // /models can hide even the last usable model by name. Only /chat sees the full catalog.
  if (
    !provider.ready &&
    (!items || !requested?.trim() || requested === provider.defaultModel || listed?.incompatible)
  ) {
    return;
  }
  return { model, contextTokens: listed?.contextTokens ?? provider.contextTokens };
}
