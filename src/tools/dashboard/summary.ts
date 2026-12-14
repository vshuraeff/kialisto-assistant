import { boundText } from '../../contracts';
import { isObject } from '../../contracts/parse';
import { PATHS, readDashboard, type DashboardDocument, type SavedPanel, type SavedQuery } from './document';
import { DashboardError } from './error';
import { getIn, objectOf, removeIn, type JsonObject, type JsonPath } from './json';
import { askedText, sourceText } from './sources';
import { jsonText, quoted } from './visible';

const MAX_TITLE = 200;
const MAX_QUERY = 600;

/**
 * Text for the model with at most `maxChars` characters: the panels first, then the variables, then the queries. What
 * does not fit is counted before the lists, because a later cut of the conversation takes the end.
 */
export function summarizeDashboard(document: DashboardDocument, maxChars: number): string {
  const { title, description, tags, timeRange, variables, panels, annotations } = readDashboard(document);
  const head = [
    `Dashboard ${quoted(title, MAX_TITLE)}. Panels: ${panels.length}, variables: ${variables.length}, annotations: ${annotations.length}.`,
    ...(timeRange ? [`Default time range: ${quoted(timeRange.from, 60)} to ${quoted(timeRange.to, 60)}.`] : []),
    ...(tags.length > 0 ? [`Tags: ${quoted(tags.join(', '), MAX_TITLE)}`] : []),
    ...(description ? [`Description: ${quoted(description, MAX_TITLE)}`] : []),
  ];
  const lists = [
    { name: 'panels', lines: panels.map(panelLine) },
    {
      name: 'variables',
      lines: variables.map(
        ({ name, type, query, place }) =>
          `variable ${quoted(name, MAX_TITLE)}, type ${quoted(type, MAX_TITLE)}${placeText(place)}${query ? `, ${queryText(query)}` : ''}`
      ),
    },
    {
      name: 'queries',
      lines: panels.flatMap((panel) =>
        panel.queries.map((query) => `${idText(panel)} query ${quoted(query.refId, 60)}, ${queryText(query)}`)
      ),
    },
  ];
  const all = [...head, ...lists.flatMap(({ lines }) => lines)].join('\n');
  if (all.length <= maxChars) {
    return all;
  }

  const leftOut = (shown: number[]) => {
    const missing = lists
      .map(({ name, lines }, index) => ({ name, count: lines.length - shown[index], all: lines.length }))
      .filter(({ count }) => count > 0)
      .map(({ name, count, all: total }) => `${count} of ${total} ${name}`);
    return `Left out here: ${missing.join(', ')}. Read one panel by its id to see all of it.`;
  };
  let room = maxChars - [...head, leftOut(lists.map(() => 0))].join('\n').length;
  const shown = lists.map(({ lines }) => {
    let count = 0;
    while (count < lines.length && lines[count].length + 1 <= room) {
      room -= lines[count].length + 1;
      count++;
    }
    // a later list must not fill the room with parts of less use
    room = count < lines.length ? 0 : room;
    return count;
  });
  const fitting = lists.flatMap(({ lines }, index) => lines.slice(0, shown[index]));
  return boundText([...head, leftOut(shown), ...fitting].join('\n'), maxChars).text;
}

/** One panel with its complete queries and settings, as far as `maxChars` allows. */
export function summarizePanel(document: DashboardDocument, id: number, maxChars: number): string {
  const { panels } = readDashboard(document);
  const panel = panels.find((candidate) => candidate.id === id);
  if (!panel) {
    throw new DashboardError(`There is no panel with the id ${id}. Read the dashboard to see the ids.`);
  }
  const isV2 = document.format === 'v2';
  const { title, description, visualization, queries, options, fieldConfig } = PATHS[document.format].panel;
  const data: JsonPath = isV2 ? ['spec', 'data', 'spec'] : [];
  const queryOptions: JsonPath = isV2 ? [...data, 'queryOptions'] : [];
  const named: Array<[string, JsonPath]> = [
    ['time range of the panel', [...queryOptions, 'timeFrom']],
    ['time shift of the panel', [...queryOptions, 'timeShift']],
    ['smallest interval', [...queryOptions, 'interval']],
    ['most data points', [...queryOptions, 'maxDataPoints']],
    ['transformations', [...data, 'transformations']],
    ['options', options],
    ['field settings', fieldConfig],
  ];
  const saved = getIn(document.spec, panel.path);
  const shown = [
    title,
    description,
    queries,
    ...named.map(([, path]) => path),
    ...(panel.libraryPanel ? [] : [visualization]),
    ...(isV2
      ? [
          ['kind'],
          ['spec', 'id'],
          ['spec', 'libraryPanel', 'name'],
          [...data.slice(0, 2), 'kind'],
          ['spec', 'vizConfig', 'kind'],
        ]
      : [['id'], ['libraryPanel', 'name'], ...(panel.queries.length > 0 ? [['datasource']] : [])]),
  ];
  const shownOfPlace: JsonPath[] = [
    ...(panel.box ? Object.values(PATHS[document.format].box) : []),
    ...(isV2 ? [['kind'], ['spec', 'element'], ['spec', 'repeat', 'mode'], ['spec', 'repeat', 'value']] : [['repeat']]),
  ];
  const others = isV2
    ? {
        ...withoutParts(saved, shown),
        ...(panel.itemPath && { layout: withoutParts(getIn(document.spec, panel.itemPath), shownOfPlace) }),
      }
    : withoutParts(saved, [...shown, ...shownOfPlace]);
  const settings: Array<[string, unknown]> = [
    ...named.map(([name, path]): [string, unknown] => [name, getIn(saved, path)]),
    // last, because the end is cut when the text is too long
    ['other settings', withoutEmpty(others)],
  ];
  return boundText(
    [
      panelLine(panel),
      ...(panel.description ? [`Description: ${quoted(panel.description)}`] : []),
      ...panel.queries.map(
        (query) =>
          `query ${quoted(query.refId)}, data source ${askedText(query)}${ignoredText(query)}${query.hidden ? ', hidden' : ''}: ${jsonText(query.settings)}`
      ),
      ...settings.filter(([, value]) => !isEmpty(value)).map(([name, value]) => `${name}: ${jsonText(value)}`),
    ].join('\n'),
    maxChars
  ).text;
}

const ignoredText = ({ ignoredDatasource }: SavedQuery) =>
  ignoredDatasource ? ` (its own data source ${sourceText(ignoredDatasource)} is not used)` : '';

const withoutParts = (value: unknown, paths: JsonPath[]) => objectOf(paths.reduce(removeIn, value));

const isEmpty = (value: unknown) =>
  value === undefined || (typeof value === 'object' && Object.keys(value ?? {}).length === 0);

/** Without the objects that are empty or have only such objects in them. */
function withoutEmpty(value: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, item]) => [key, isObject(item) ? withoutEmpty(item) : item])
      .filter(([, item]) => !isEmpty(item))
  );
}

function idText({ id }: SavedPanel): string {
  return id === undefined ? 'panel without id' : `panel ${id}`;
}

function placeText(place: SavedPanel['place']): string {
  return place
    .map(({ kind, title, collapsed }) => `, in ${collapsed ? 'collapsed ' : ''}${kind} ${quoted(title, MAX_TITLE)}`)
    .join('');
}

function panelLine(panel: SavedPanel): string {
  const { title, visualization, place, box, libraryPanel, repeat } = panel;
  return [
    `${idText(panel)} ${quoted(title, MAX_TITLE)}, `,
    libraryPanel ? `library panel ${quoted(libraryPanel.name, MAX_TITLE)}` : `type ${quoted(visualization, MAX_TITLE)}`,
    placeText(place),
    box ? `, ${box.width}x${box.height} at ${box.x},${box.y}` : '',
    repeat ? `, repeated for variable ${quoted(repeat, MAX_TITLE)}` : '',
  ].join('');
}

function queryText(query: SavedQuery): string {
  const { text, settings, hidden } = query;
  const shown = text === undefined ? quoted(JSON.stringify(settings), MAX_QUERY) : quoted(text, MAX_QUERY);
  return `data source ${askedText(query)}${hidden ? ', hidden' : ''}: ${shown}`;
}
