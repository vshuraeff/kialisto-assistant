import { arrayOf, nonEmptyString, object, oneOf, string } from '../../contracts/parse';
import { getJson, pathSegment, send, ToolFailure } from '../query/request';
import { quoted, quotedName } from '../query/text';
import { readAnswer } from './answers';
import { REFUSED, refusedOn, type AlertingClient } from './client';

export interface Folder {
  uid: string;
  title?: string;
}

const MAX_SUGGESTED = 20;

export function describeFolder({ uid, title }: Folder): string {
  return title === undefined ? `uid ${quotedName(uid)}` : `${quotedName(title)} (uid ${quotedName(uid)})`;
}

type NamedFolder = Required<Folder>;

/** Undefined when there is none. */
async function getFolder(client: AlertingClient, uid: string, signal: AbortSignal): Promise<NamedFolder | undefined> {
  const path = `/api/folders/${pathSegment(uid)}`;
  const answer = await send((deadline) => client.get(path, deadline).catch(refusedOn(404)), signal);
  const parse = object<NamedFolder>({ uid: oneOf([uid]), title: string });
  return answer === REFUSED ? undefined : readAnswer(parse, answer, 'a folder');
}

/** For text about an object that has a folder. A folder that the user cannot read has its uid only. */
export async function nameFolder(client: AlertingClient, uid: string, signal: AbortSignal): Promise<Folder> {
  try {
    return (await getFolder(client, uid, signal)) ?? { uid };
  } catch (error) {
    if (error instanceof ToolFailure) {
      return { uid };
    }
    throw error;
  }
}

async function searchFolders(client: AlertingClient, query: string, signal: AbortSignal): Promise<NamedFolder[]> {
  const parameters = new URLSearchParams({ type: 'dash-folder', limit: '100', ...(query && { query }) });
  const answer = await getJson(client, `/api/search?${parameters}`, signal);
  const parse = arrayOf(object<NamedFolder>({ uid: nonEmptyString, title: string }));
  return readAnswer(parse, answer, 'the list of folders');
}

/** Finds the folder by its uid, else by its exact title when only one has it. */
export async function findFolder(client: AlertingClient, uidOrTitle: string, signal: AbortSignal): Promise<Folder> {
  const byUid = /^[\w-]+$/.test(uidOrTitle) ? await getFolder(client, uidOrTitle, signal) : undefined;
  if (byUid) {
    return byUid;
  }
  const byTitle = (await searchFolders(client, uidOrTitle, signal)).filter(({ title }) => title === uidOrTitle);
  if (byTitle.length === 1) {
    return byTitle[0];
  }
  const others = byTitle.length > 1 ? byTitle : await searchFolders(client, '', signal);
  const names = others.slice(0, MAX_SUGGESTED).map(describeFolder).join(', ');
  throw new ToolFailure(
    `${byTitle.length > 1 ? 'Several folders have the title' : 'There is no folder'} ${quoted(uidOrTitle, 100)}. ` +
      (names ? `Send the uid of one of these: ${names}.` : 'This user sees no folder.')
  );
}
