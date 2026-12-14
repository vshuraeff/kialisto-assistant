import { arrayOf, boolean, object, optional, string } from '../../contracts/parse';
import { pathSegment, send } from '../query/request';
import type { SourceText } from '../query/text';
import { list, named, readAnswer, readItems, unreadableLines } from './answers';
import type { AlertingClient } from './client';
import { contactPointName, omitText, RECEIVER_LABEL } from './contactPoints';

/** Only its name and the types of its integrations. The settings hold addresses and tokens, so nothing here reads them. */
interface ContactPoint {
  name: string;
  integrations: Array<{ name: string }>;
}

const parseContactPoint = object<ContactPoint>({ name: string, integrations: arrayOf(named) });

/** One line for each contact point. */
export async function listContactPoints(
  client: AlertingClient,
  text: SourceText,
  signal: AbortSignal
): Promise<{ points: string[]; unreadable: number }> {
  // the only route that leaves the settings out. its answer can hold the text of a failed delivery, with an address
  const path = '/api/alertmanager/grafana/config/api/v1/receivers';
  const answer = await send((deadline) => client.get(path, deadline).catch(omitText), signal);
  const { known, unreadable } = readItems(parseContactPoint, readAnswer(list, answer, 'the contact points'));
  const points = known.map(({ name, integrations }) => {
    const kinds = [...new Set(integrations.map((integration) => text.name(integration.name)))].join(', ');
    return `Contact point ${nameIn(text, name)}: ${kinds || 'sends nothing'}`;
  });
  return { points, unreadable };
}

const nameIn = (text: SourceText, name: string) => contactPointName(name, (ordinary) => text.quoted(ordinary));

interface Route {
  receiver?: string;
  matchers?: Array<{ label: string; type: string; value: string }>;
  group_by?: string[];
  mute_time_intervals?: string[];
  active_time_intervals?: string[];
  continue?: boolean;
  routes?: unknown[];
}

const parseRoute = object<Route>({
  receiver: optional(string),
  matchers: optional(
    arrayOf(object<{ label: string; type: string; value: string }>({ label: string, type: string, value: string }))
  ),
  group_by: optional(arrayOf(string)),
  mute_time_intervals: optional(arrayOf(string)),
  active_time_intervals: optional(arrayOf(string)),
  continue: optional(boolean),
  routes: optional(list),
});

interface PolicyTree {
  metadata: { name: string };
  spec: { defaults: Route; routes?: unknown[] };
}

const parseTree = object<PolicyTree>({
  metadata: named,
  spec: object<PolicyTree['spec']>({ defaults: parseRoute, routes: optional(list) }),
});

/** The policy trees that this user can see, one line for each policy. */
export async function listPolicies(
  client: AlertingClient,
  text: SourceText,
  signal: AbortSignal
): Promise<{ policies: string[]; unreadable: number }> {
  const path = `/apis/notifications.alerting.grafana.app/v1beta1/namespaces/${pathSegment(client.namespace())}/routingtrees`;
  const answer = await send((deadline) => client.get(path, deadline).catch(omitText), signal);
  const { items } = readAnswer(object<{ items: unknown[] }>({ items: list }), answer, 'the notification policies');
  const { known, unreadable } = readItems(parseTree, items);
  const policies = known.flatMap(({ metadata: { name }, spec: { defaults, routes } }) => [
    `Policy tree ${text.quoted(name)}${name === 'user-defined' ? ' (the default one)' : ''}: ${describeRoute(defaults, text)}`,
    ...routeLines(routes, 1, text),
  ]);
  return { policies, unreadable };
}

function routeLines(routes: unknown[] = [], depth: number, text: SourceText): string[] {
  const { known, unreadable } = readItems(parseRoute, routes);
  const indent = '  '.repeat(depth);
  text.truncated ||= unreadable > 0;
  return [
    ...unreadableLines(unreadable, 'policies here').map((line) => indent + line),
    ...known.flatMap((route) => {
      const matchers = (route.matchers ?? []).map(
        ({ label, type, value }) =>
          `${text.name(label)}${/^[=!~]{1,2}$/.test(type) ? type : ' ? '}${label === RECEIVER_LABEL ? nameIn(text, value) : text.quoted(value)}`
      );
      const condition = matchers.length > 0 ? matchers.join(', ') : 'all alerts';
      return [`${indent}${condition}: ${describeRoute(route, text)}`, ...routeLines(route.routes, depth + 1, text)];
    }),
  ];
}

function describeRoute(route: Route, text: SourceText): string {
  const { receiver, group_by, mute_time_intervals, active_time_intervals } = route;
  const names = (what: string, values: string[] = []) =>
    values.length > 0 ? [`${what} ${values.map((name) => text.quoted(name)).join(', ')}`] : [];
  return [
    receiver ? `contact point ${nameIn(text, receiver)}` : 'contact point of the policy above',
    ...names('grouped by', group_by),
    ...names('muted in', mute_time_intervals),
    ...names('active in', active_time_intervals),
    ...(route.continue === true ? ['the next policies are checked too'] : []),
  ].join(', ');
}
