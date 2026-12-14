import { ToolFailure } from '../query';
import { quoted } from '../query/text';
import { readDashboard, type DashboardDocument } from './document';
import { getIn, isSame } from './json';
import type { OpenPanel } from './openPage';
import { placeholdersIn, type KnownVariable, type Variable, type Variables } from './placeholders';
import { NothingRan } from './runQueries';

/** What the model sends: values by the name of the variable. */
export type GivenValues = Readonly<Record<string, string | string[]>>;

/**
 * A repeated panel is on the page once for each value of its variable. The model chooses one of them with that value,
 * and this is no change: the value is one of the dashboard. `rest` are the values that change something.
 */
export function chooseOpenPanel(
  open: OpenPanel[],
  given: GivenValues,
  used: ReadonlySet<string>
): { page: OpenPanel | undefined; rest: GivenValues } {
  const valueIn = (panel: OpenPanel, name: string) => valueOf(panel.variables.get(name));
  const differing = [...(open[0]?.variables.keys() ?? [])].filter((name) =>
    open.some((panel) => !isSame(valueIn(panel, name), valueIn(open[0], name)))
  );
  const chosen = differing.filter((name) => open.some((panel) => isSame(valueIn(panel, name), single(given[name]))));
  const fitting = open.filter((panel) => chosen.every((name) => isSame(valueIn(panel, name), single(given[name]))));
  const undecided = differing.find(
    (name) =>
      used.has(name) &&
      !Object.hasOwn(given, name) &&
      fitting.some((panel) => !isSame(valueIn(panel, name), valueIn(fitting[0], name)))
  );
  if (undecided !== undefined) {
    throw severalPanels(undecided, [...new Set(fitting.map((panel) => String(valueIn(panel, undecided))))]);
  }
  return {
    page: fitting[0],
    rest: Object.fromEntries(Object.entries(given).filter(([name]) => !chosen.includes(name))),
  };
}

const single = (value: string | string[] | undefined) =>
  Array.isArray(value) && value.length === 1 ? value[0] : value;

const valueOf = (variable: Variable | undefined) => (variable && 'value' in variable ? variable.value : undefined);

function severalPanels(name: string, values: string[]): NothingRan {
  const shown = values.slice(0, 20).map((value) => quoted(value, 100));
  return new NothingRan(
    `this panel is repeated for each value of the variable ${quoted(name, 60)}`,
    `Choose one value and send it in variables. The values: ${shown.join(', ')}${values.length > shown.length ? ` and ${values.length - shown.length} more` : ''}.`
  );
}

/**
 * The present values with those of the model in them. `repeats` are the variables that a saved panel is repeated for:
 * one value has to be chosen for each. `changed` has only what is not a value of the dashboard itself.
 */
export function applyValues(
  present: Variables,
  given: GivenValues,
  used: ReadonlySet<string>,
  repeats: readonly string[]
): { values: Variables; changed: ReadonlyMap<string, KnownVariable> } {
  const changes = Object.entries(given).map(([name, value]): [string, KnownVariable] => {
    const before = present.get(name);
    if (!before || !used.has(name)) {
      const names = [...used].filter((item) => present.has(item)).map((item) => quoted(item, 60));
      throw new ToolFailure(
        `This panel does not use a variable ${quoted(name, 60)}. ${names.length > 0 ? `It uses: ${names.join(', ')}` : 'It uses none, so leave out variables'}.`
      );
    }
    const list = [value].flat();
    if (list.length === 0 || (list.length > 1 && (!before.isEscaped || repeats.includes(name)))) {
      throw new ToolFailure(`The variable ${quoted(name, 60)} takes one value here. Send one.`);
    }
    const inner = placeholdersIn(list);
    if (inner.length > 0) {
      throw new ToolFailure(
        `The value of ${quoted(name, 60)} has the variable ${quoted(inner[0].name, 60)} in it. Send the values themselves, also in place of All.`
      );
    }
    const { takesList, isEscaped } = before;
    const isList = list.length > 1 || (takesList && !repeats.includes(name));
    return [name, { takesList, isEscaped, value: isList ? list : list[0] }];
  });

  const isOfDashboard = ([name, { value }]: [string, KnownVariable]) => {
    const before = present.get(name);
    if (!before || !('value' in before) || before.isRaw) {
      return false;
    }
    return isSame(before.value, value) || (repeats.includes(name) && [before.value].flat().includes(String(value)));
  };
  const chosen = new Map(changes);
  const repeated = repeats
    .filter((name) => used.has(name) && !chosen.has(name))
    .flatMap((name): Array<[string, Variable]> => {
      const before = present.get(name);
      if (!before || !('value' in before) || typeof before.value === 'string') {
        return [];
      }
      if (before.value.length !== 1) {
        throw severalPanels(name, before.value);
      }
      return [[name, { ...before, value: before.value[0] }]];
    });
  return {
    values: new Map([...present, ...repeated, ...changes]),
    changed: new Map(changes.filter((change) => !isOfDashboard(change))),
  };
}

/** Grafana reads the values of some variables with those of others. After a change the old ones would not fit. */
export function requireIndependent(
  document: DashboardDocument,
  used: ReadonlySet<string>,
  changed: ReadonlyMap<string, unknown>
): void {
  const definitions = readDashboard(document).variables.map(({ name, path }) => ({
    name,
    uses: placeholdersIn(getIn(document.spec, path)).map((placeholder) => placeholder.name),
  }));
  const outdated = new Set(changed.keys());
  for (let size = 0; size !== outdated.size;) {
    size = outdated.size;
    definitions.filter(({ uses }) => uses.some((name) => outdated.has(name))).forEach(({ name }) => outdated.add(name));
  }
  const missing = [...outdated].filter((name) => used.has(name) && !changed.has(name));
  if (missing.length > 0) {
    const names = missing.map((name) => quoted(name, 60)).join(', ');
    throw new ToolFailure(`The values of ${names} depend on what you changed. Send a value for each of them too.`);
  }
}
