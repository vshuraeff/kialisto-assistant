/**
 * For `lazy`: loads a part that shows the chat, and starts the assistant before the part is on screen. Nothing of both
 * is loaded or requested earlier.
 */
export async function withAssistant<T>(load: () => Promise<T>): Promise<T> {
  const [{ startAssistant }, part] = await Promise.all([import('./connect'), load()]);
  startAssistant();
  return part;
}
