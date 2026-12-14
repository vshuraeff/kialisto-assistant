import { canonicalJson } from '../../agent/schema';
import type { SettingChange } from '../../contracts';
import { Claims, findDifferences } from './differences';
import {
  PATHS,
  readBox,
  readDashboard,
  type DashboardContent,
  type DashboardDocument,
  type DashboardFormat,
  type LibraryPanels,
  type Place,
  type SavedDataSource,
  type SavedPanel,
  type SavedQuery,
  type SavedVariable,
} from './document';
import { DashboardError } from './error';
import { getIn, isSame, listOf, objectOf, omit, type JsonObject, type JsonPath } from './json';
import { unifiedDiff } from './lineDiff';
import { textFieldOf } from './queries';
import { askedText, sourceText } from './sources';
import { escapeJson, jsonText, quoted, visibleText } from './visible';
import { readStoredRegex, replacementTokens } from './visualizations';

export interface ChangedQuery {
  /** `variable`: the query stayed the same, but a variable that affects it changed. */
  reason: 'new' | 'changed' | 'variable';
  /** Queries of variables and annotations run on every view too. */
  kind: 'panel' | 'variable' | 'annotation';
  /** Title of the panel, or name of the variable or annotation. As it is saved, not made visible. */
  owner: string;
  panelId?: number;
  query: SavedQuery;
  /** Position of the entry in `changes` that shows the complete query. */
  change: number;
}

export interface DashboardDiff {
  /** True when the saved JSON would be the same. Then everything else is empty. */
  isEmpty: boolean;
  /** For `ApprovalPreview.changes`. */
  changes: SettingChange[];
  /** For `ApprovalPreview.rawDiff`: a unified diff of `formatSpec` of both sides, without file names. */
  rawDiff: string;
  /** The queries to check before saving. */
  queries: ChangedQuery[];
}

/** The text that `rawDiff` compares: JSON in which every hidden character is an escape. */
export function formatSpec(spec: JsonObject): string {
  return escapeJson(JSON.stringify(spec, null, 2));
}

/**
 * Describes everything that differs between two dashboards of the same format, or in a new one when `before` is null.
 * `nameOf` gives the name of a data source, for the reader. `library` has the definitions of affected library panels.
 */
export function diffDashboards(
  before: DashboardDocument | null,
  after: DashboardDocument,
  nameOf?: (uid: string) => string | undefined,
  library?: LibraryPanels
): DashboardDiff {
  if (before && before.format !== after.format) {
    throw new DashboardError('The two dashboards have different formats.');
  }
  const [oldLines, newLines] = [before ? formatSpec(before.spec).split('\n') : [], formatSpec(after.spec).split('\n')];
  const rawDiff = unifiedDiff(oldLines, newLines);
  if (rawDiff === '') {
    return { isEmpty: true, changes: [], rawDiff, queries: [] };
  }
  const report = new Report(before, after, nameOf, library);
  report.compare();
  return { isEmpty: false, changes: report.changes, rawDiff, queries: report.queries };
}

/** New library bindings and the bindings whose queries a variable change may affect. */
export function affectedLibraryPanels(before: DashboardDocument, after: DashboardDocument): SavedPanel[] {
  const [old, next] = [sideOf(before), sideOf(after)];
  const variablesChanged = findChangedVariables(old, next, after.format).size > 0;
  return pairUp(old.content.panels, next.content.panels, ({ id }) => id).flatMap(({ before, after }) =>
    after?.libraryPanel && (variablesChanged || before?.libraryPanel?.uid !== after.libraryPanel.uid) ? [after] : []
  );
}

interface Side {
  spec: JsonObject;
  content: DashboardContent;
}

const sideOf = (document: DashboardDocument, library?: LibraryPanels): Side => ({
  spec: document.spec,
  content: readDashboard(document, library),
});

interface Pair<T> {
  before?: T;
  after?: T;
}

interface Owner {
  kind: ChangedQuery['kind'];
  label: string;
  name: string;
  panelId?: number;
}

type NamedPath = [name: string, path: JsonPath];

const EMPTY: DashboardContent = { title: '', description: '', tags: [], variables: [], panels: [], annotations: [] };

class Report {
  readonly changes: SettingChange[] = [];
  readonly queries: ChangedQuery[] = [];
  private readonly claims = new Claims();
  private readonly format: DashboardFormat;
  private readonly before: Side;
  private readonly after: Side;
  private readonly changedVariables: Set<string>;

  constructor(
    before: DashboardDocument | null,
    after: DashboardDocument,
    private readonly nameOf?: (uid: string) => string | undefined,
    library?: LibraryPanels
  ) {
    this.format = after.format;
    this.before = before ? sideOf(before, library) : { spec: {}, content: EMPTY };
    this.after = sideOf(after, library);
    this.changedVariables = findChangedVariables(this.before, this.after, this.format);
  }

  compare(): void {
    const { dashboard } = PATHS[this.format];
    this.compareSettings('Dashboard', { before: [], after: [] }, [
      ['title', dashboard.title],
      ['description', dashboard.description],
      ['tags', dashboard.tags],
      ['start of the time range', dashboard.from],
      ['end of the time range', dashboard.to],
    ]);
    const variables = pairUp(this.before.content.variables, this.after.content.variables, ({ name, place }) =>
      JSON.stringify([name, ...place.map(({ kind, title }) => [kind, title])])
    );
    variables.forEach((pair) => this.compareVariable(pair));
    const panels = pairUp(this.before.content.panels, this.after.content.panels, ({ id }) => id);
    panels.forEach((pair) => this.comparePanel(pair));
    this.comparePositions();
    const annotations = pairUp(this.before.content.annotations, this.after.content.annotations, ({ name }) => name);
    for (const { before, after } of annotations) {
      const name = (after ?? before)?.name ?? '';
      const owner: Owner = { kind: 'annotation', label: `Annotation ${quoted(name)}`, name };
      this.compareQuery(owner, { before: before?.query, after: after?.query });
    }
    this.countTheRest();
  }

  private add(setting: string, before: string | null, after: string | null): void {
    this.changes.push({ setting, before, after });
  }

  /** Shows the settings that differ. The paths start at `roots`; a missing root means that the side has nothing. */
  private compareSettings(label: string, roots: Pair<JsonPath>, settings: NamedPath[]): void {
    for (const [name, path] of settings) {
      const [before, after] = [
        roots.before && getIn(this.before.spec, [...roots.before, ...path]),
        roots.after && getIn(this.after.spec, [...roots.after, ...path]),
      ];
      // a new object has many settings that only repeat the default
      const isNoise = !roots.before && (after === false || isSame(after, '') || isSame(after, []));
      if (!isSame(before, after) && !isNoise) {
        const [shownBefore, shownAfter] = [before, after].map(
          (value) => listText(name, value) ?? valueText(value, SEVERAL_LINES.includes(name))
        );
        const looksSame = shownBefore === shownAfter;
        this.add(
          `${label}: ${name}`,
          looksSame ? (before === undefined ? null : jsonText(before)) : shownBefore,
          looksSame ? (after === undefined ? null : jsonText(after)) : shownAfter
        );
        this.claim(roots, path);
      }
    }
  }

  private claim(roots: Pair<JsonPath>, path: JsonPath = []): void {
    for (const side of ['before', 'after'] as const) {
      const root = roots[side];
      if (root) {
        this.claims.add(side, this[side].spec, [...root, ...path]);
      }
    }
  }

  private compareVariable({ before, after }: Pair<SavedVariable>): void {
    const variable = after ?? before;
    if (!variable) {
      return;
    }
    const roots = { before: before?.path, after: after?.path };
    const label = `Variable ${quoted(variable.name)}${placeText(variable.place)}`;
    if (!before || !after) {
      this.add(label, before ? `${before.type} variable` : null, after ? `${after.type} variable` : null);
    }
    if (after) {
      const own = PATHS[this.format].variable;
      const typePath: JsonPath = this.format === 'classic' ? ['type'] : ['kind'];
      const names: Array<[string, string]> = [
        ['label', 'label'],
        ['description', 'description'],
        [after.type === 'datasource' ? 'data source type' : 'values', 'query'],
        ['data source type', 'pluginId'],
        ['filter', 'regex'],
        ['several values', 'multi'],
        ['choice All', 'includeAll'],
        ['selected value', 'current'],
        ['list text', 'definition'],
      ];
      const settings = names
        .filter(([, key]) => key !== 'query' || (before?.type ?? 'query') !== 'query' || after.type !== 'query')
        .map(([name, key]): NamedPath => [name, [...own, key]]);
      this.claimRead(roots, [[...own, 'name']]);
      // Grafana keeps a copy of the query as text
      const isCopy = [before, after].every((side) => {
        const spec = side === after ? this.after.spec : this.before.spec;
        const definition = side && getIn(spec, [...side.path, ...own, 'definition']);
        return definition === undefined || definition === side?.query?.text;
      });
      if (isCopy) {
        this.claim(roots, [...own, 'definition']);
      }
      const isShown = ([name]: NamedPath) => !(name === 'list text' && isCopy);
      this.compareSettings(label, roots, [['type', typePath], ...settings.filter(isShown)]);
    } else {
      this.claim(roots);
    }
    const owner: Owner = { kind: 'variable', label, name: variable.name };
    this.compareQuery(owner, { before: before?.query, after: after?.query });
  }

  private comparePanel(panels: Pair<SavedPanel>): void {
    const { before, after } = panels;
    const panel = before ?? after;
    if (!panel) {
      return;
    }
    const label = this.panelLabel(panel);
    const roots = { before: before?.path, after: after?.path };
    if (!before || !after) {
      const [gone, added] = [before, after].map((side) => side && `${panelType(side)}${placeText(side.place)}`);
      this.add(label, gone ?? null, added ?? null);
    }
    if (after) {
      const settings = panelSettings(this.format);
      // the first line of a new panel shows its title and type, and each query shows the data source
      const isShown = ([name]: NamedPath) =>
        !before &&
        (name === 'title' || name === 'visualization' || (name === 'data source' && after.queries.length > 0));
      settings.filter(isShown).forEach(([name, path]) => {
        this.claimRead(roots, name === 'data source' ? CLASSIC_SOURCE : [path]);
      });
      this.compareSettings(
        label,
        roots,
        settings.filter((setting) => !isShown(setting))
      );
      this.compareLayout(label, before, after);
      if (before && before.visualization !== after.visualization) {
        this.compareOwnOptions(label, before, after);
      }
    } else if (before) {
      this.claim(roots);
      this.claim({ before: before.itemPath });
    }
    const owner: Owner = { kind: 'panel', label, name: (after ?? panel).title, panelId: panel.id };
    const queries = pairUp(before?.queries ?? [], after?.queries ?? [], ({ refId }) => refId);
    queries.forEach((pair) => this.compareQuery(owner, pair, panels));
  }

  /** The id is added when the title alone does not say which panel is meant. */
  private panelLabel({ id, title }: SavedPanel): string {
    const isAmbiguous = [this.before, this.after].some(
      ({ content }) => content.panels.filter((panel) => panel.title === title).length > 1
    );
    return `Panel ${quoted(title)}${(isAmbiguous || title.trim() === '') && id !== undefined ? ` (id ${id})` : ''}`;
  }

  private compareLayout(label: string, before: SavedPanel | undefined, after: SavedPanel): void {
    if (before && placeText(before.place) !== placeText(after.place)) {
      this.add(
        `${label}: place`,
        placeText(before.place).trim() || 'outside of any row',
        placeText(after.place).trim() || 'outside of any row'
      );
    }
    const roots = { before: before?.box && before.itemPath, after: after.box && after.itemPath };
    const { width, height, x, y } = PATHS[this.format].box;
    const size = ({ box }: SavedPanel) => (box ? `${box.width} of 24 columns wide, ${box.height} lines high` : null);
    const [oldSize, newSize] = [before ? size(before) : null, size(after)];
    if (oldSize !== newSize) {
      const line = !before && after.box ? `, at column ${after.box.x}, line ${after.box.y}` : '';
      this.add(`${label}: size`, oldSize, newSize === null ? null : newSize + line);
      [width, height, ...(before ? [] : [x, y])].forEach((path) => this.claim(roots, path));
    }
  }

  /** After a change of the visualization: the options that went with the old one or came with the new one. */
  private compareOwnOptions(label: string, before: SavedPanel, after: SavedPanel): void {
    const { options, fieldConfig } = PATHS[this.format].panel;
    const parts: NamedPath[] = [
      ['', options],
      ['custom ', [...fieldConfig, 'defaults', 'custom']],
    ];
    const lines = { before: [] as string[], after: [] as string[] };
    for (const [prefix, path] of parts) {
      const [old, next] = [
        getIn(this.before.spec, [...before.path, ...path]),
        getIn(this.after.spec, [...after.path, ...path]),
      ];
      const values = { before: asFields(old), after: asFields(next) };
      for (const side of ['before', 'after'] as const) {
        const other = values[side === 'before' ? 'after' : 'before'];
        for (const [key, value] of Object.entries(values[side])) {
          if (!isSame(value, getIn(other, [key]))) {
            lines[side].push(`${prefix}${quoted(key)}: ${jsonText(value)}`);
          }
        }
      }
      if ([old, next].every((value) => value === undefined || typeof value === 'object')) {
        this.claim({ before: before.path, after: after.path }, path);
      }
    }
    if (lines.before.length + lines.after.length > 0) {
      this.add(
        `${label}: options of the visualization`,
        lines.before.join('\n') || null,
        lines.after.join('\n') || null
      );
    }
  }

  private compareQuery(
    { kind, label, name, panelId }: Owner,
    { before, after }: Pair<SavedQuery>,
    panels: Pair<SavedPanel> = {}
  ): void {
    const query = after ?? before;
    if (!query) {
      return;
    }
    const oldText = before ? this.queryText(before, panels.before?.minInterval) : null;
    const newText = after ? this.queryText(after, panels.after?.minInterval) : null;
    const changedBy = after ? this.usedChanges(after, panels.after?.minInterval) : [];
    const isChanged =
      !before ||
      !after ||
      panels.before?.minInterval !== panels.after?.minInterval ||
      panels.before?.libraryPanel?.uid !== panels.after?.libraryPanel?.uid ||
      !isSame(comparable(before), comparable(after));
    if (!isChanged && changedBy.length === 0) {
      return;
    }
    const reason = !before ? 'new' : isChanged ? 'changed' : 'variable';
    const setting = `${label}: query${kind === 'panel' ? ` ${/^\w+$/.test(query.refId) ? query.refId : quoted(query.refId)}` : ''}`;
    const because = changedBy.map((variable) => quoted(variable)).join(', ');
    this.add(changedBy.length > 0 ? `${setting} (uses the changed variable ${because})` : setting, oldText, newText);
    if (after) {
      const change = this.changes.length - 1;
      this.queries.push({ reason, kind, owner: name, ...(panelId !== undefined && { panelId }), query: after, change });
    }
    if (isChanged) {
      this.claimQuery(kind, before, after);
    }
  }

  /** Claims only what the text of `queryText` shows. A value with a type that the reader does not expect is left out. */
  private claimQuery(kind: ChangedQuery['kind'], before?: SavedQuery, after?: SavedQuery): void {
    const roots = { before: before?.path, after: after?.path };
    const { single, settings } = QUERY_PARTS[this.format][kind];
    this.claimRead(roots, single);
    for (const key of new Set([before, after].flatMap((query) => Object.keys(query?.settings ?? {})))) {
      this.claim(roots, [...settings, key]);
    }
    if (this.format === 'classic' && kind === 'variable') {
      // a text on one side can be an object on the other, and both are shown as they are
      this.claim(roots, settings);
    }
  }

  /** Claims the values that have the type which the reader of the dashboard expects there. */
  private claimRead(roots: Pair<JsonPath>, paths: JsonPath[]): void {
    for (const path of paths) {
      const expected = /^(hide|hidden)$/.test(String(path.at(-1))) ? 'boolean' : 'string';
      for (const side of ['before', 'after'] as const) {
        const root = roots[side];
        if (root && typeof getIn(this[side].spec, [...root, ...path]) === expected) {
          this.claim({ [side]: root }, path);
        }
      }
    }
  }

  /** The text of the query comes last and is complete, so nothing in it can look like one of the other lines. */
  private queryText(query: SavedQuery, interval?: string): string {
    const { datasource, ignoredDatasource, hidden, settings, text } = query;
    const field = text === undefined ? undefined : textFieldOf(datasource.type, settings);
    const others = field === undefined ? settings : omit(settings, [field]);
    return [
      `data source: ${askedText(query, this.nameOf)}`,
      ...(ignoredDatasource
        ? [`not used, but written in the query: ${sourceText(ignoredDatasource, this.nameOf)}`]
        : []),
      ...(hidden ? ['hidden: true'] : []),
      ...(interval ? [`minimum interval: ${quoted(interval)}`] : []),
      ...(Object.keys(others).length > 0 ? [`settings: ${jsonText(others)}`] : []),
      ...(field === undefined ? [] : [`${field}:`, visibleText(text ?? '')]),
    ].join('\n');
  }

  private usedChanges({ settings, datasource, ignoredDatasource }: SavedQuery, interval?: string): string[] {
    const used = usedVariables([settings, datasource, ignoredDatasource, interval]);
    return [...this.changedVariables].filter((name) => used.has(name) || this.filtersAll(name, datasource));
  }

  /** Ad hoc filters and group-by variables change every query of their data source without being named in it. */
  private filtersAll(name: string, datasource: SavedDataSource): boolean {
    return [this.before, this.after].some(({ content, spec }) =>
      content.variables.some((variable) => {
        const isFilter = variable.type === 'adhoc' || variable.type === 'groupby';
        const raw = getIn(spec, variable.path);
        const uid = getIn(raw, this.format === 'v2' ? ['datasource', 'name'] : ['datasource', 'uid']);
        // the value of a variable can be any source
        const isOpen = !uid || !datasource.uid || usedVariables([uid, datasource.uid]).size > 0;
        return isFilter && variable.name === name && (isOpen || uid === datasource.uid);
      })
    );
  }

  /** One entry for all panels that only moved, because one new panel can move many. */
  private comparePositions(): void {
    const moved = pairUp(this.boxes(this.before), this.boxes(this.after), ({ id }) => id).flatMap(
      ({ before, after }) =>
        before && after && (before.x !== after.x || before.y !== after.y) ? [{ before, after }] : []
    );
    if (moved.length === 0) {
      return;
    }
    const line = ({ label, x, y }: PlacedBox) => `${label}: column ${x}, line ${y}`;
    this.add(
      `Position of ${moved.length === 1 ? '1 panel' : `${moved.length} panels`}`,
      moved.map(({ before }) => line(before)).join('\n'),
      moved.map(({ after }) => line(after)).join('\n')
    );
    const { x, y } = PATHS[this.format].box;
    for (const { before, after } of moved) {
      [x, y].forEach((path) => this.claim({ before: before.path, after: after.path }, path));
    }
  }

  /** Panels and, in classic JSON, the rows between them. */
  private boxes({ content, spec }: Side): PlacedBox[] {
    const rows = this.format === 'classic' ? listOf(spec.panels) : [];
    return [
      ...content.panels.flatMap((panel) => {
        const { id, box, itemPath: path } = panel;
        return box && path ? [{ id, label: this.panelLabel(panel), x: box.x, y: box.y, path }] : [];
      }),
      ...rows.flatMap((row, index) => {
        const box = getIn(row, ['type']) === 'row' ? readBox(this.format, row) : undefined;
        const { id, title } = objectOf(row);
        const label = `Row ${typeof title === 'string' ? quoted(title) : 'without title'}`;
        return box ? [{ id, label, x: box.x, y: box.y, path: ['panels', index] }] : [];
      }),
    ];
  }

  private countTheRest(): void {
    const rest = findDifferences(this.before.spec, this.after.spec).filter(
      (difference) => !this.claims.isExplained(difference)
    );
    if (rest.length > 0) {
      const what = rest.length === 1 ? '1 more difference' : `${rest.length} more differences`;
      this.add('Other settings', null, `${what}, shown in the raw diff only`);
    }
  }
}

const CLASSIC_SOURCE: JsonPath[] = [['datasource'], ['datasource', 'uid'], ['datasource', 'type']];
const V2_SOURCE: JsonPath[] = [
  ['spec', 'query', 'group'],
  ['spec', 'query', 'datasource', 'name'],
];

/** Where the parts of a query are that its text shows: single values, and an object with settings. */
const QUERY_PARTS: Record<DashboardFormat, Record<ChangedQuery['kind'], { single: JsonPath[]; settings: JsonPath }>> = {
  classic: {
    panel: { single: [['refId'], ['hide'], ...CLASSIC_SOURCE], settings: [] },
    variable: { single: CLASSIC_SOURCE, settings: ['query'] },
    annotation: { single: [['name'], ...CLASSIC_SOURCE], settings: [] },
  },
  v2: {
    panel: { single: [['spec', 'refId'], ['spec', 'hidden'], ...V2_SOURCE], settings: ['spec', 'query', 'spec'] },
    variable: { single: V2_SOURCE, settings: ['spec', 'query', 'spec'] },
    annotation: { single: [['spec', 'name'], ...V2_SOURCE], settings: ['spec', 'query', 'spec'] },
  },
};

interface PlacedBox {
  id: unknown;
  label: string;
  x: number;
  y: number;
  path: JsonPath;
}

/** Pairs what has the same key on both sides. Items without a key of their own are paired by position. */
function pairUp<T>(before: readonly T[], after: readonly T[], keyOf: (item: T) => unknown): Array<Pair<T>> {
  const repeatedIn = (keys: unknown[]) => keys.filter((key, index) => keys.indexOf(key) !== index);
  const repeated = new Set([before, after].flatMap((items) => repeatedIn(items.map(keyOf))));
  const isOwn = (key: unknown) => key !== undefined && !repeated.has(key);
  const named = (items: readonly T[]) =>
    new Map(
      items.map((item, index) => {
        const key = keyOf(item);
        return [isOwn(key) ? `=${typeof key}:${key}` : `#${index}`, item];
      })
    );
  const [old, next] = [named(before), named(after)];
  return [
    ...[...next].map(([name, item]) => ({ before: old.get(name), after: item })),
    ...[...old].filter(([name]) => !next.has(name)).map(([, item]) => ({ before: item })),
  ];
}

/** A line break in any other setting is an escape, so that its value cannot look like more lines of the card. */
const SEVERAL_LINES = ['description', 'text', 'values', 'list text'];

/** Null for a setting that is not there. */
function valueText(value: unknown, hasLines: boolean): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value !== '') {
    return value.includes('\n') && !hasLines ? quoted(value) : visibleText(value);
  }
  return thresholdsText(value) ?? jsonText(value);
}

/** Thresholds in words, or undefined when the value holds anything that the words would not say. */
function thresholdsText(value: unknown): string | undefined {
  const steps = listOf(getIn(value, ['steps'])).map((step) => objectOf(step));
  const words = steps.map(({ color, value: from }) =>
    from === null ? `${jsonText(color)} as the base` : `${jsonText(color)} from ${jsonText(from)}`
  );
  const understood = { mode: 'absolute', steps: steps.map(({ color, value: from }) => ({ color, value: from })) };
  return steps.length > 0 && canonicalJson(understood) === canonicalJson(value) ? words.join(', ') : undefined;
}

/**
 * A list of links, value texts, overrides or legend values in words, one item after the other. Undefined for another
 * setting, or when the words would leave something out.
 */
function listText(setting: string, value: unknown): string | undefined {
  const words = LIST_WORDS.get(setting);
  if (words === undefined || !Array.isArray(value)) {
    return undefined;
  }
  if (value.length === 0) {
    return 'none';
  }
  const items = value.map((item) => {
    const said = words(item);
    return said !== undefined && canonicalJson(said.understood) === canonicalJson(item) ? said.text : undefined;
  });
  return items.every((item) => item !== undefined) ? items.join('; ') : undefined;
}

/** The text of one item, and the item as the text says it, to find what the text would leave out. */
type ItemWords = (item: unknown) => { text: string; understood: unknown } | undefined;

/** The result of a value mapping as the summary says it. */
const resultOf = ({ text, color, index }: JsonObject) => ({
  text,
  ...(color !== undefined && { color }),
  ...(index !== undefined && { index }),
});

/**
 * The condition of a value mapping in words, its options as the words say them, and what it does with the text of the
 * mapping, which is "shows" unless only a part of the value changes.
 */
function mappingCondition(
  type: unknown,
  own: JsonObject,
  result: JsonObject
): [string, JsonObject, string?] | undefined {
  switch (type) {
    case 'value': {
      const [key] = Object.keys(own);
      return Object.keys(own).length === 1 && key !== undefined ? [quoted(key), { [key]: result }] : undefined;
    }
    case 'range':
      return [
        `from ${jsonText(own.from ?? null)} to ${jsonText(own.to ?? null)}`,
        { from: own.from, to: own.to, result },
      ];
    case 'regex': {
      if (typeof own.pattern !== 'string') {
        return undefined;
      }
      const [words, verb] = regexMappingWords(own.pattern);
      return [words, { pattern: own.pattern, result }, verb];
    }
    case 'special':
      return own.match === 'null+nan' ? ['no value', { match: own.match, result }] : undefined;
    default:
      return undefined;
  }
}

const mappingWords: ItemWords = (item) => {
  const { type, options } = objectOf(item);
  const own = objectOf(options);
  const shown = resultOf(objectOf(type === 'value' ? Object.values(own)[0] : own.result));
  const condition = mappingCondition(type, own, shown);
  if (condition === undefined || typeof shown.text !== 'string') {
    return undefined;
  }
  const [words, understood, verb = 'shows'] = condition;
  const color = typeof shown.color === 'string' ? ` in ${shown.color}` : '';
  // only a regex mapping has a pattern
  const template = typeof own.pattern === 'string' ? templateWords(own.pattern, shown.text) : '';
  return {
    text: `${words} ${verb} ${quoted(shown.text)}${color}${template}`,
    understood: { type, options: understood },
  };
};

/** What Grafana puts in place of the replacement tokens in the text of a regex mapping. Empty for a plain text. */
function templateWords(pattern: string, text: string): string {
  const tokens = replacementTokens(pattern, text);
  const filled = [...new Set(tokens.filter((token) => token !== '$$'))].map(visibleText);
  const parts = [
    ...(filled.length > 0 ? [`Grafana fills ${filled.join(', ')} from the match`] : []),
    ...(tokens.includes('$$') ? ['$$ shows as $'] : []),
  ];
  return parts.length > 0 ? ` (a replacement template: ${parts.join(', and ')})` : '';
}

/**
 * The values that a stored regex of a value mapping finds, and what Grafana does with them: it replaces the part that
 * fits with the text of the mapping.
 */
function regexMappingWords(stored: string): [string, string] {
  const regex = readStoredRegex(stored, true);
  switch (regex.scope) {
    case 'whole':
      return [`text that fits ${quoted(regex.pattern)} as a whole`, 'shows'];
    case 'contains':
      return [`text that fits ${quoted(regex.pattern)} anywhere`, 'shows'];
    case 'anywhere':
      return [
        `the first part of a text that fits ${quoted(regex.pattern)}${regex.ignoresCase ? ' ignoring case' : ''}`,
        'turns into',
      ];
    default:
      return [`text where the regex ${rawRegex(regex)} fits`, 'has what fits replaced by'];
  }
}

/** A regex that words would not say exactly, as Grafana reads it. */
function rawRegex({ shown, isReadable }: { shown: string; isReadable: boolean }): string {
  return `${quoted(shown)}${isReadable ? '' : ' (Grafana cannot read it)'}`;
}

const linkWords: ItemWords = (item) => {
  const { title, url } = objectOf(item);
  return typeof title === 'string' && typeof url === 'string'
    ? { text: `${quoted(title)} opens ${quoted(url)}`, understood: { title, url } }
    : undefined;
};

/** The calculations of a legend that have another name for the user. */
const LEGEND_WORDS: Record<string, string> = { lastNotNull: 'last', last: 'last, also empty' };

/** One property of an override, as add_panel writes it, in words. Another one is shown as JSON. */
function propertyWords({ id, value }: JsonObject): string {
  const hidden = objectOf(value);
  const words: Record<string, string | undefined> = {
    displayName: typeof value === 'string' ? `name ${quoted(value)}` : undefined,
    unit: typeof value === 'string' ? `unit ${quoted(value)}` : undefined,
    color:
      isSame(value, { mode: 'fixed', fixedColor: hidden.fixedColor }) && typeof hidden.fixedColor === 'string'
        ? `color ${hidden.fixedColor}`
        : undefined,
    'custom.axisPlacement': typeof value === 'string' ? `axis ${value}` : undefined,
    'custom.drawStyle': typeof value === 'string' ? `drawn as ${value}` : undefined,
    'custom.lineStyle': isSame(value, { fill: 'dash', dash: [10, 10] }) ? 'dashed' : undefined,
    'custom.hideFrom.viz': typeof value === 'boolean' ? (value ? 'hidden' : 'shown') : undefined,
    'custom.hideFrom':
      typeof hidden.viz === 'boolean' && isSame(value, { legend: hidden.viz, tooltip: hidden.viz, viz: hidden.viz })
        ? hidden.viz
          ? 'hidden'
          : 'shown'
        : undefined,
  };
  return (typeof id === 'string' ? words[id] : undefined) ?? `${String(id)} ${jsonText(value)}`;
}

/** The series that a stored regex of an override finds, by their names as the legend shows them. */
function regexSeriesWords(stored: string): string {
  const regex = readStoredRegex(stored, false);
  switch (regex.scope) {
    case 'whole':
      return `series whose whole name fits ${quoted(regex.pattern)}`;
    case 'raw':
      return `series that fit the regex ${rawRegex(regex)}`;
    default:
      return `series whose name fits ${quoted(regex.pattern)} anywhere${regex.scope === 'anywhere' && regex.ignoresCase ? ', ignoring case' : ''}`;
  }
}

const MATCHER_WORDS = new Map<unknown, (options: string) => string>([
  ['byName', (name) => `series ${quoted(name)}`],
  ['byRegexp', regexSeriesWords],
  ['byFrameRefID', (refId) => `query ${quoted(refId)}`],
]);

const overrideWords: ItemWords = (item) => {
  const { matcher, properties } = objectOf(item);
  const { id, options } = objectOf(matcher);
  const matched = MATCHER_WORDS.get(id);
  const changes = listOf(properties).map((property) => objectOf(property));
  if (
    matched === undefined ||
    typeof options !== 'string' ||
    changes.some(({ id: name, value }) => typeof name !== 'string' || value === undefined)
  ) {
    return undefined;
  }
  return {
    text: `${matched(options)}: ${changes.map(propertyWords).join(', ')}`,
    understood: { matcher: { id, options }, properties: changes.map(({ id: name, value }) => ({ id: name, value })) },
  };
};

const LIST_WORDS = new Map<string, ItemWords>([
  ['links', linkWords],
  ['value texts', mappingWords],
  ['overrides', overrideWords],
  [
    'legend values',
    (item) => (typeof item === 'string' ? { text: LEGEND_WORDS[item] ?? item, understood: item } : undefined),
  ],
]);

function placeText(place: Place[]): string {
  return place
    .map(({ kind, title, collapsed }) => ` in ${collapsed ? 'collapsed ' : ''}${kind} ${quoted(title)}`)
    .join('');
}

function panelType({ visualization, libraryPanel }: SavedPanel): string {
  return libraryPanel ? `library panel ${quoted(libraryPanel.name)}` : `${quoted(visualization).slice(1, -1)} panel`;
}

function asFields(value: unknown): JsonObject {
  return Array.isArray(value) ? { overrides: value } : objectOf(value);
}

/** What decides about the result of a query. */
function comparable({ refId, datasource, notSent, ignoredDatasource, hidden, settings }: SavedQuery): unknown[] {
  return [refId, datasource, notSent ?? null, ignoredDatasource ?? null, hidden, settings];
}

/** The settings a user knows from the panel editor, in both formats. */
function panelSettings(format: DashboardFormat): NamedPath[] {
  const { title, description, visualization, options, fieldConfig } = PATHS[format].panel;
  const own = (...path: string[]): JsonPath => (format === 'classic' ? path : ['spec', ...path]);
  const defaults = [...fieldConfig, 'defaults'];
  const custom = [...defaults, 'custom'];
  return [
    ['title', title],
    ['description', description],
    ['visualization', visualization],
    ...(format === 'classic' ? [['data source', ['datasource']] as NamedPath] : []),
    ['library panel', own('libraryPanel')],
    ['unit', [...defaults, 'unit']],
    ['min', [...defaults, 'min']],
    ['max', [...defaults, 'max']],
    ['decimals', [...defaults, 'decimals']],
    ['unit', [...options, 'yAxis', 'unit']],
    ['min', [...options, 'yAxis', 'min']],
    ['max', [...options, 'yAxis', 'max']],
    ['decimals', [...options, 'yAxis', 'decimals']],
    ['thresholds', [...defaults, 'thresholds']],
    ['threshold style', [...custom, 'thresholdsStyle', 'mode']],
    ['stacking', [...custom, 'stacking', 'mode']],
    ['stacking', [...options, 'stacking']],
    ['legend shown', [...options, 'legend', 'showLegend']],
    ['legend shown', [...options, 'legend', 'show']],
    ['legend position', [...options, 'legend', 'placement']],
    ['legend mode', [...options, 'legend', 'displayMode']],
    ['legend values', [...options, 'legend', 'calcs']],
    ['series name', [...defaults, 'displayName']],
    ['value texts', [...defaults, 'mappings']],
    ['links', [...defaults, 'links']],
    ['overrides', [...fieldConfig, 'overrides']],
    ['text', [...options, 'content']],
    ['transparent', own('transparent')],
  ];
}

// the three ways to write a variable: $name, ${name} with a path or format, and [[name]]
const VARIABLE = /(?:\$\{?|\[\[)(\w+)/g;

function usedVariables(value: unknown): Set<string> {
  const names = new Set<string>();
  const visit = (item: unknown): void => {
    if (typeof item === 'string') {
      for (const [, name] of item.matchAll(VARIABLE)) {
        names.add(name);
      }
    } else if (typeof item === 'object' && item !== null) {
      Object.entries(item).forEach(([key, inner]) => {
        visit(key);
        visit(inner);
      });
    }
  };
  visit(value);
  return names;
}

/** Variables that differ, were added or removed, and those that use one of them, directly or through others. */
function findChangedVariables(before: Side, after: Side, format: DashboardFormat): Set<string> {
  const byName = ({ content, spec }: Side) => {
    const settings = new Map<string, unknown[]>();
    for (const { name, type, path } of content.variables) {
      // these decide how the variable looks, not what it puts into a query
      const raw = omit(objectOf(getIn(spec, [...path, ...PATHS[format].variable])), ['label', 'description', 'hide']);
      const outer = format === 'v2' ? omit(objectOf(getIn(spec, path)), ['spec']) : {};
      settings.set(name, [...(settings.get(name) ?? []), [type, raw, outer]]);
    }
    return settings;
  };
  const [old, next] = [byName(before), byName(after)];
  const names = [...new Set([...old.keys(), ...next.keys()])];
  const changed = new Set(names.filter((name) => !isSame(old.get(name), next.get(name))));
  const uses = new Map(names.map((name) => [name, usedVariables([old.get(name), next.get(name)])]));
  for (let size = -1; size !== changed.size;) {
    size = changed.size;
    names
      .filter((name) => [...changed].some((other) => uses.get(name)?.has(other)))
      .forEach((name) => changed.add(name));
  }
  return changed;
}
