import type { KeyboardEvent } from 'react';

/** True for keys that belong to an input method, such as the Enter that accepts a suggested character. */
export function isComposing({ nativeEvent }: KeyboardEvent) {
  // safari ends the composition before it reports the key, and only the old code 229 still marks it
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  return nativeEvent.isComposing || nativeEvent.keyCode === 229;
}
