const URL_ADDRESS = /(?<![\p{L}\p{N}_+-])(?:[a-z][\da-z+.-]*:\/\/|\/\/(?=[\p{L}\p{N}_-]|\[)|www\.)[^\s<>"'\x60]+/giu;
const OPAQUE_URL =
  /(?<![\p{L}\p{N}_+:-])(?:mailto:(?=[^@\s<>"'\x60]+@[\p{L}\p{N}_-])|tel:(?=\+?\(?\d[\d().-]*(?:[;?,!\]]|\s|$))|data:(?=(?:[\w.+-]+\/[\w.+-]+)?(?:;[^,\s<>]*)?,)|urn:(?=[\da-z][\da-z-]{0,30}[\da-z]:))[^\s<>"'\x60]+/giu;
const EMAIL_ADDRESS =
  /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}_-]+(?:[.。．｡][\p{L}\p{N}_-]+)*(?::\d+)?(?:[/?#][^\s<>"'\x60]*)?/gu;
const IPV6_ADDRESS =
  /(?<![\p{L}\p{N}_:-])(?:\[([\da-f:.]+(?:%[\w.-]+)?)\]|((?:[\da-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{0,4})(?:%[\w-]+(?:\.[\w-]+)*)?))(?![\p{L}\p{N}_-])((?::\d+)?(?:[/?#][^\s<>"'\x60]*)?)/giu;
const HOST_NAME = /(?<![\p{L}\p{N}_.。．｡-])[\p{L}\p{N}_-]+(?:[.。．｡][\p{L}\p{N}_-]+)*/gu;
const HOST_TAIL = /^(?:[.。．｡](?=[:/?#]))?(?::\d+)?(?:[/?#][^\s<>"'\x60]*)?/u;
const PRIVATE_SUFFIX = /\.(?:internal|local|localdomain|lan|home|corp|intranet|svc)$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const OMITTED_ADDRESS = '\0';

/** The host of this page. Its name is an address too, whatever it looks like. */
export const pageHostname = () => globalThis.location?.hostname.toLowerCase().replace(/\.$/, '');

/** The caller removes hidden characters first, because one inside an address keeps it from being found. */
export function redactAddresses(text: string, hostname: string | undefined) {
  const prose = text
    .replace(URL_ADDRESS, omitAddress)
    .replace(OPAQUE_URL, omitAddress)
    .replace(EMAIL_ADDRESS, omitAddress)
    .replace(IPV6_ADDRESS, (match, bracketed: string | undefined, bare: string | undefined, tail: string) => {
      const address = (bracketed ?? bare ?? '').split('%', 1)[0];
      return URL.canParse(`http://[${address}]`) ? omitAddress(tail) : match;
    });
  // consume a port or path only after recognizing its host
  let redacted = '';
  let offset = 0;
  for (const match of prose.matchAll(HOST_NAME)) {
    const name = match[0];
    const start = match.index;
    const host = name.toLowerCase().replace(/[。．｡]/g, '.');
    const ipv4 = IPV4.test(host) && host.split('.').every((part) => Number(part) <= 255);
    if (start < offset || !(host === hostname || host === 'localhost' || PRIVATE_SUFFIX.test(host) || ipv4)) {
      continue;
    }
    const end = start + name.length;
    const tail = prose.slice(end).match(HOST_TAIL)?.[0] ?? '';
    redacted += prose.slice(offset, start) + omitAddress(tail);
    offset = end + tail.length;
  }
  return (redacted + prose.slice(offset)).replaceAll(OMITTED_ADDRESS, '[address omitted]');
}

function omitAddress(match: string) {
  const punctuation = match.match(/[.。,;:!?)}\]]+$/u)?.[0] ?? '';
  // a bracket around an ipv6 authority belongs to the address
  return OMITTED_ADDRESS + (match.includes('[') ? punctuation.replace(']', '') : punctuation);
}
