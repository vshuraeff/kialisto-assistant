import { parseToolDisplay } from '../contracts';
import { tolerant } from '../contracts/parse';

export interface SafeLink {
  /** What the browser opens. For a site it is normalized, so a look-alike host shows in its encoded form. */
  address: string;
  inGrafana: boolean;
}

/**
 * Decides whether an address that a model or a tool wrote may become a link. Only http, https and a path inside this
 * Grafana qualify, everything else stays text.
 */
export function safeLink(address: string): SafeLink | undefined {
  // the contract already defines what a path inside grafana is
  if (tolerant(parseToolDisplay)({ kind: 'link', title: '', path: address })) {
    return { address, inGrafana: true };
  }
  if (!/^https?:\/\//i.test(address)) {
    return undefined;
  }
  try {
    const url = new URL(address);
    // https://grafana.example@other.example opens other.example
    return url.username || url.password ? undefined : { address: url.href, inGrafana: false };
  } catch {
    return undefined;
  }
}
