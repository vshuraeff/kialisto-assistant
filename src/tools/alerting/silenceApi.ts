import {
  arrayOf,
  boolean,
  nonEmptyString,
  object,
  oneOf,
  optional,
  string,
  timestamp,
  type Parser,
} from '../../contracts/parse';
import { getJson, pathSegment, send, ToolFailure } from '../query/request';
import { quoted, quotedName } from '../query/text';
import { list, mapOf, readAnswer, readItems } from './answers';
import { REFUSED, refusedOn, type AlertingClient } from './client';
import { omitAddresses } from './contactPoints';
import type { Matcher } from './matchers';

// the segment "grafana" names the own alert manager of Grafana. another one would have the uid of its data source here
const API = '/api/alertmanager/grafana/api/v2';
/** In the order of the list. */
export const SILENCE_STATES = ['active', 'pending', 'expired'] as const;

/** What a user decides about a silence, and who wrote it. */
export interface SilenceBody {
  matchers: Matcher[];
  startsAt: string;
  endsAt: string;
  createdBy: string;
  comment: string;
}

export interface Silence extends SilenceBody {
  id: string;
  updatedAt: string;
  state: (typeof SILENCE_STATES)[number];
}

const parseStatus = object<Pick<Silence, 'state'>>({ state: oneOf(SILENCE_STATES) });
const parseSilence: Parser<Silence> = (value, path) => {
  const { status, ...silence } = object<Omit<Silence, 'state'> & { status: Pick<Silence, 'state'> }>({
    id: nonEmptyString,
    updatedAt: timestamp,
    matchers: arrayOf(object<Matcher>({ name: string, value: string, isRegex: boolean, isEqual: boolean })),
    startsAt: timestamp,
    endsAt: timestamp,
    createdBy: string,
    comment: string,
    status: parseStatus,
  })(value, path);
  return { ...silence, state: status.state };
};

/** `unreadable` counts the silences in a form that is not known. */
export async function listSilences(
  client: AlertingClient,
  signal: AbortSignal
): Promise<{ silences: Silence[]; unreadable: number }> {
  const answer = await getJson(client, `${API}/silences`, signal);
  const { known, unreadable } = readItems(parseSilence, readAnswer(list, answer, 'the silences'));
  return { silences: known, unreadable };
}

export async function getSilence(client: AlertingClient, id: string, signal: AbortSignal): Promise<Silence> {
  const path = `${API}/silence/${pathSegment(id)}`;
  const answer = await send((deadline) => client.get(path, deadline).catch(refusedOn(404)), signal);
  if (answer === REFUSED) {
    throw new ToolFailure(`There is no silence with the id ${quoted(id, 100)}. Call list_silences for the ids.`);
  }
  const silence = readAnswer(parseSilence, answer, 'a silence');
  if (silence.id !== id) {
    throw new ToolFailure(`Grafana answered with silence ${quoted(silence.id)} instead of ${quoted(id)}.`);
  }
  return silence;
}

/** Creates a silence, or replaces the one with `id`. Gives the id that it has now. */
export async function saveSilence(
  client: AlertingClient,
  body: SilenceBody & { id?: string },
  signal: AbortSignal
): Promise<string> {
  const answer = await send((deadline) => client.post(`${API}/silences`, body, deadline).catch(omitAddresses), signal);
  const parse = object<{ silenceID: string }>({ silenceID: nonEmptyString });
  return readAnswer(parse, answer, 'the id of the silence', true).silenceID;
}

export async function expireSilence(client: AlertingClient, id: string, signal: AbortSignal): Promise<void> {
  const answer = await send((deadline) => client.delete(`${API}/silence/${pathSegment(id)}`, deadline), signal);
  readAnswer(
    object<{ message: string }>({ message: oneOf(['silence deleted']) }),
    answer,
    'its answer about the silence',
    true
  );
}

interface FiringAlert {
  labels: Record<string, string>;
  annotations?: Record<string, string>;
}

const parseAlerts = arrayOf(object<FiringAlert>({ labels: mapOf(string), annotations: optional(mapOf(string)) }));

/** The firing alerts that fit all filters. Grafana reads a filter in the same way as the matcher of a silence. */
export async function listFiringAlerts(
  client: AlertingClient,
  filters: string[],
  signal: AbortSignal
): Promise<FiringAlert[]> {
  const parameters = new URLSearchParams(filters.map((filter) => ['filter', filter]));
  const answer = await getJson(client, `${API}/alerts?${parameters}`, signal);
  return readAnswer(parseAlerts, answer, 'the firing alerts');
}

export const describeSilence = ({ id }: Pick<Silence, 'id'>) => `Silence ${quotedName(id)}`;
