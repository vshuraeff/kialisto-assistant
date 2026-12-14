import type { DataFrame, TimeRange } from '@grafana/data';
import { locationService } from '@grafana/runtime';

import { sleep } from './deadline';
import { readRunnerQueries, type SavedQuery } from './document';
import type { Variable, Variables, VariableValue } from './placeholders';
import { addFailures, NO_REASON, type QueryFailure } from './runQueries';

/**
 * The only file that looks into the open page of Grafana. Nothing there is a public interface, so each part is checked
 * for its shape, and what does not have it counts as not known. Measured with Grafana 13.4.0.
 */
export interface OpenPage {
  isOpen(uid: string): boolean;
  unsavedEdits(uid: string): UnsavedEdits;
  /** The version of this dashboard that the page shows. Undefined when it is not open or does not say. */
  shownVersion(uid: string): number | undefined;
  /** The panel with this id on the page. A repeated panel is there once for each value. */
  panels(uid: string, panelId: number): OpenPanel[];
  /** current selections, without borrowing the open panel's queries or results */
  previewContext(uid: string, panelId?: number): PreviewContext | undefined;
  /** The address parameters of the page, with the time range and the variables of the user. */
  search(): string;
  /**
   * After a save: waits until the page shows that version. Grafana loads it by itself when its live connection tells
   * the page about the save. Else the page is loaded again when `mayReload`, which never drops an edit of the user.
   * False when the page still shows another version in the end, or another dashboard.
   */
  showSavedVersion(uid: string, generation: number, mayReload: boolean): Promise<boolean>;
}

export type UnsavedEdits = { state: 'no' } | { state: 'yes' } | { state: 'unknown'; reason: string };

const UNCLEAR: UnsavedEdits = {
  state: 'unknown',
  reason: 'the page shows this dashboard, but does not say whether it has unsaved edits',
};

export interface OpenPanel {
  /** Names this one panel in an address, also one of several with the same id. */
  pathId: string;
  /** Grafana takes the variables of the panel from it. */
  scene: object;
  queries: SavedQuery[];
  /** What the panel shows right now, after its transformations. Undefined when that is not complete or not current. */
  shown?: DataFrame[];
  /**
   * The failures that Grafana keeps beside `shown`, for example one query that failed while the others have data. Also
   * set without `shown` for a panel whose queries failed and gave no rows.
   */
  errors?: QueryFailure[];
  hasTransformations: boolean;
  range: TimeRange;
  /** The panel counts its time range from settings of its own. */
  hasOwnRange: boolean;
  /** Those settings, as long as `range` is still the one of the dashboard. */
  timeFrom?: string;
  timeShift?: string;
  timeZone: string;
  maxDataPoints?: number;
  minInterval?: string;
  variables: Variables;
  /** Ad hoc filters or a grouping are set, which Grafana adds to the queries. */
  isFiltered: boolean;
}

export type PreviewContext = Pick<OpenPanel, 'range' | 'timeZone' | 'variables' | 'isFiltered'>;

interface PageAccess {
  scene(): unknown;
  location(): { pathname: string; search: string };
  reload(): void;
}

const browser: PageAccess = {
  scene: () => Reflect.get(window, '__grafanaSceneContext'),
  location: () => locationService.getLocation(),
  reload: () => locationService.reload(),
};

/** What `getDashboardChanges` compares. Each is false in the edit mode as long as nothing is changed. */
const CHANGES = ['hasChanges', 'hasTimeChanges', 'hasVariableValueChanges', 'hasRefreshChange', 'hasFolderChanges'];

const SHOWS_BY_ITSELF_MS = 2000;
const STEP_MS = 100;

export function createOpenPage(access: PageAccess = browser): OpenPage {
  const openScene = (uid: string) => {
    const scene = access.scene();
    return read(scene, 'state', 'uid') === uid && read(scene, 'isActive') === true ? scene : undefined;
  };

  const unsavedEdits = (uid: string): UnsavedEdits => {
    const scene = openScene(uid);
    if (scene === undefined) {
      const [, , shownUid] = /^\/(d|d-solo)\/([^/]+)/.exec(access.location().pathname) ?? [];
      return shownUid === encodeURIComponent(uid) ? UNCLEAR : { state: 'no' };
    }
    const [isEditing, isDirty] = ['isEditing', 'isDirty'].map((name) => read(scene, 'state', name));
    // in view mode the comparison reports differences that nobody made
    const isViewed = isEditing === undefined || isEditing === false;
    const changes = isViewed ? undefined : call(scene, 'getDashboardChanges');
    // the mark comes up to a second after the edit, the comparison at once
    const signs = [isDirty, ...(isViewed ? [] : CHANGES.map((name) => read(changes, name)))];
    if (signs.includes(true)) {
      return { state: 'yes' };
    }
    return (isViewed || isEditing === true) && signs.every((sign) => sign === false) ? { state: 'no' } : UNCLEAR;
  };

  const shownVersion = (uid: string) => {
    const version = Number(read(openScene(uid), 'state', 'version'));
    return Number.isSafeInteger(version) ? version : undefined;
  };

  return {
    isOpen: (uid) => openScene(uid) !== undefined,
    unsavedEdits,
    shownVersion,
    previewContext: (uid, panelId) => {
      const root = openScene(uid);
      const clock = read(root, 'state', '$timeRange');
      const range = read(clock, 'state', 'value');
      if (!isTimeRange(range) || !root || typeof root !== 'object') {
        return undefined;
      }
      const panel =
        panelId === undefined
          ? undefined
          : sceneObjects(root).find(
              (item) =>
                read(item, 'state', 'key') === `panel-${panelId}` && read(item, 'state', 'pluginId') !== undefined
            );
      return {
        range,
        timeZone: String(call(clock, 'getTimeZone') ?? 'browser'),
        ...readVariables(withParents(panel ?? root)),
      };
    },
    panels: (uid, panelId) => {
      const isPanel = new RegExp(`^panel-${panelId}(-clone-\\d+)*$`);
      return sceneObjects(openScene(uid)).flatMap((scene) => {
        const key = read(scene, 'state', 'key');
        const isWanted = typeof key === 'string' && isPanel.test(key) && read(scene, 'state', 'pluginId') !== undefined;
        const panel = isWanted ? readPanel(scene) : undefined;
        return panel ? [panel] : [];
      });
    },
    search: () => access.location().search,
    showSavedVersion: async (uid, generation, mayReload) => {
      const isShown = () => (shownVersion(uid) ?? NaN) >= generation;
      for (const isLast of mayReload ? [false, false, true] : [true]) {
        for (let waited = 0; waited < SHOWS_BY_ITSELF_MS; waited += STEP_MS) {
          if (isShown()) {
            return true;
          }
          await sleep(STEP_MS);
        }
        // the reload drops unsaved edits without a question. it can also give the version of half a second ago
        if (!isLast && openScene(uid) !== undefined && unsavedEdits(uid).state === 'no') {
          access.reload();
        }
      }
      return isShown();
    },
  };
}

/** Undefined for a missing part. The state of a scene object is a getter, so own properties are not enough. */
function read(value: unknown, ...path: string[]): unknown {
  let current = value;
  try {
    for (const name of path) {
      current = typeof current === 'object' && current !== null ? Reflect.get(current, name) : undefined;
    }
    return current;
  } catch {
    return undefined;
  }
}

function call(value: unknown, method: string, ...args: unknown[]): unknown {
  const found = read(value, method);
  try {
    return typeof found === 'function' ? found.apply(value, args) : undefined;
  } catch {
    return undefined;
  }
}

function sceneObjects(root: unknown): object[] {
  const found = new Set<object>();
  const visit = (value: unknown) => {
    if (typeof value === 'object' && value !== null && !found.has(value)) {
      found.add(value);
      call(value, 'forEachChild', visit);
    }
  };
  visit(root);
  return [...found];
}

/** From the panel to the dashboard. */
function withParents(scene: object): object[] {
  const chain: object[] = [];
  let current: unknown = scene;
  while (typeof current === 'object' && current !== null && !chain.includes(current)) {
    chain.push(current);
    current = read(current, 'parent');
  }
  return chain;
}

function readPanel(scene: object): OpenPanel | undefined {
  const data = read(scene, 'state', '$data');
  // a transformer holds the runner of the queries
  const transformations = read(data, 'state', 'transformations');
  const runner = transformations === undefined ? data : read(data, 'state', '$data');
  const queries = read(runner, 'state', 'queries');
  const chain = withParents(scene);
  const ranges = chain.map((owner) => read(owner, 'state', '$timeRange')).filter((range) => range !== undefined);
  // a panel that was never on the screen has not computed its own range
  const isPending = ranges.length > 1 && read(ranges[0], 'isActive') !== true;
  const range = read(isPending ? ranges[1] : ranges[0], 'state', 'value');
  if (!Array.isArray(queries) || !isTimeRange(range)) {
    return undefined;
  }
  const text = (owner: unknown, name: string) => {
    const value = read(owner, 'state', name);
    return typeof value === 'string' && value ? value : undefined;
  };
  const shown = read(data, 'state', 'data');
  const shownRange = read(shown, 'timeRange');
  const series = read(shown, 'series');
  const state = read(shown, 'state');
  const isCurrent =
    !isPending &&
    isTimeRange(shownRange) &&
    shownRange.from.valueOf() === range.from.valueOf() &&
    shownRange.to.valueOf() === range.to.valueOf() &&
    // off the screen a panel keeps its old data when a variable changes
    read(runner, '_queryNotExecutedWhenOutOfView') === false;
  // grafana marks a panel with a failed query as failed. its data does not count, and the rows of the other queries
  // come with a run of the queries
  const hasRows = Array.isArray(series) && series.some((frame) => Number(read(frame, 'length')) > 0);
  const failures = isCurrent && state === 'Error' && !hasRows ? readFailures(shown) : [];
  const maxDataPoints = read(runner, 'state', 'maxDataPoints');
  const minInterval = text(runner, 'minInterval');
  const { variables, isFiltered } = readVariables(chain);
  return {
    pathId: String(call(scene, 'getPathId') ?? read(scene, 'state', 'key')),
    scene,
    queries: readRunnerQueries({ datasource: read(runner, 'state', 'datasource'), targets: queries }, []),
    ...(isCurrent && state === 'Done' && Array.isArray(series) && { shown: series, errors: readFailures(shown) }),
    ...(failures.length > 0 && { errors: failures }),
    hasTransformations: Array.isArray(transformations) && transformations.length > 0,
    range,
    hasOwnRange: ranges.length > 1,
    ...(isPending && { timeFrom: text(ranges[0], 'timeFrom'), timeShift: text(ranges[0], 'timeShift') }),
    timeZone: String(call(ranges[0], 'getTimeZone') ?? 'browser'),
    ...(typeof maxDataPoints === 'number' && { maxDataPoints }),
    ...(minInterval !== undefined && { minInterval }),
    variables,
    isFiltered,
  };
}

/** The errors of the data that the panel shows, the list and the single one that Grafana still sets. */
function readFailures(shown: unknown): QueryFailure[] {
  const list = read(shown, 'errors');
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const failures = [...(Array.isArray(list) ? list : []), read(shown, 'error')]
    .filter((failure) => typeof failure === 'object' && failure !== null)
    .map((failure) => {
      const refId = text(read(failure, 'refId'));
      const message =
        text(read(failure, 'message')) ??
        text(read(failure, 'data', 'message')) ??
        text(read(failure, 'data', 'error'));
      return { ...(refId && { refId }), message: message ?? NO_REASON };
    });
  return addFailures([], failures);
}

function isTimeRange(value: unknown): value is TimeRange {
  return [read(value, 'from'), read(value, 'to')].every((end) => typeof call(end, 'valueOf') === 'number');
}

function readVariables(chain: object[]): Pick<OpenPanel, 'variables' | 'isFiltered'> {
  const variables = new Map<string, Variable>();
  let isFiltered = false;
  for (const variable of chain.flatMap((owner) => {
    const list = read(owner, 'state', '$variables', 'state', 'variables');
    return Array.isArray(list) ? list : [];
  })) {
    const [name, type, text] = ['name', 'type', 'text'].map((field) => read(variable, 'state', field));
    if (type === 'adhoc' || type === 'groupby') {
      // grafana stores default groupings as filters of dashboard origin
      const set = ['filters', 'baseFilters', 'originFilters', 'value'].flatMap((key) => read(variable, 'state', key));
      isFiltered ||= set.some((item) => item !== undefined && item !== null && item !== '');
      continue;
    }
    // the nearest one counts: a repeated panel has the one value of its own
    if (typeof name !== 'string' || variables.has(name)) {
      continue;
    }
    const [takesList, includesAll] = ['isMulti', 'includeAll'].map((field) => read(variable, 'state', field) === true);
    const isLoading = read(variable, 'state', 'loading') === true;
    variables.set(name, {
      takesList,
      isEscaped: takesList || includesAll,
      ...(isLoading ? { unknown: 'the page is still loading its values' } : readValue(variable, text)),
    });
  }
  return { variables, isFiltered };
}

function readValue(variable: unknown, text: unknown): VariableValue | { unknown: string } {
  const value = call(variable, 'getValue');
  const allValue = read(variable, 'state', 'allValue');
  const shown = Array.isArray(text) ? text.join(' + ') : text;
  const common = typeof shown === 'string' && shown ? { text: shown } : {};
  if (Array.isArray(value)) {
    return { value: value.map(String), ...common };
  }
  if (['string', 'number', 'boolean'].includes(typeof value)) {
    return { value: String(value), ...common };
  }
  // All with a text of its own comes as an object that writes itself into the query
  return value !== undefined && typeof allValue === 'string'
    ? { value: allValue, ...common, isRaw: true }
    : { unknown: 'the page does not give its value' };
}
