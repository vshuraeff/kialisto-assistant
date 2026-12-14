import { stringToJsRegex } from '@grafana/data';

import { quoted } from '../query/text';
import { PATHS, type DashboardDocument, type Place, type SavedVariable } from './document';
import { getIn, isSame, listOf, objectOf, textOf, type JsonObject } from './json';
import { placeholdersIn, type Variable, type Variables, type VariableValue } from './placeholders';

const ALL = '$__all';

type Value = VariableValue | { unknown: string };
type FindSource = (uid: string) => { type: string; name: string } | undefined;

/**
 * The values that the variables have when somebody opens the saved dashboard, for a panel at `place`. Only what the
 * JSON alone can tell counts as certain, with one exception: for a query variable it is the last saved value.
 */
export function savedValues(
  document: DashboardDocument,
  variables: SavedVariable[],
  place: Place[],
  findSource: FindSource
): Variables {
  // a variable of an inner row or tab hides the one of the dashboard
  const visible = variables
    .filter((variable) => variable.place.every((part, index) => part === place[index]))
    .sort((a, b) => a.place.length - b.place.length);
  return new Map(
    visible.map((variable): [string, Variable] => {
      const settings = objectOf(getIn(document.spec, [...variable.path, ...PATHS[document.format].variable]));
      const takesList = settings.multi === true;
      const value = savedValue(variable.type, settings, findSource);
      const inner = 'value' in value ? placeholdersIn(value.value) : [];
      return [
        variable.name,
        {
          takesList,
          isEscaped: takesList || settings.includeAll === true,
          ...(inner.length > 0 ? { unknown: `its value has the variable ${quoted(inner[0].name, 60)} in it` } : value),
        },
      ];
    })
  );
}

function savedValue(type: string, settings: JsonObject, findSource: FindSource): Value {
  const query = textOf(settings.query);
  const saved = [getIn(settings, ['current', 'value'])].flat().map((item) => textOf(item));
  const text = [getIn(settings, ['current', 'text'])].flat().map(textOf).join(' + ');
  const chosen = (values: string[]): Value => ({ value: settings.multi === true ? values : values[0] });
  const allValue = textOf(settings.allValue);
  const all: Value | undefined = allValue ? { value: allValue, text: 'All', isRaw: true } : undefined;
  switch (type) {
    case 'constant':
      return { value: query };
    case 'textbox':
      return { value: saved[0] || query };
    case 'switch':
      return { value: textOf(settings.current) || saved[0] || 'false' };
    case 'interval': {
      const offered = query.split(',').map((item) => item.replace(/["']/g, '').trim());
      const value = offered.includes(saved[0]) ? saved[0] : offered[0];
      return value && !saved[0]?.startsWith('$__auto')
        ? { value }
        : { unknown: 'Grafana computes it when the dashboard is open' };
    }
    case 'datasource': {
      const source = saved.length === 1 ? findSource(saved[0]) : undefined;
      const regex = textOf(settings.regex);
      const fits = source && source.type === (textOf(settings.pluginId) || query);
      return fits && (!regex || stringToJsRegex(regex).test(source.name))
        ? { ...chosen(saved), text: source.name }
        : { unknown: 'its saved value is not one existing data source' };
    }
    case 'custom': {
      const options = customOptions(query, settings.valuesFormat === 'json');
      if (!options || placeholdersIn(query).length > 0) {
        return { unknown: 'its list of values cannot be read' };
      }
      const valid = options.length === 0 ? saved : saved.filter((item) => options.includes(item));
      const isAll = settings.includeAll === true && (saved[0] === ALL || valid.length === 0);
      if (isAll) {
        return all ?? { value: options, text: 'All' };
      }
      return chosen(valid.length > 0 ? valid : [options[0] ?? '']);
    }
    case 'query':
      if (saved[0] === ALL) {
        return all ?? { unknown: 'All is selected, and only a query gives the values of it' };
      }
      return saved.length === 0 || isSame(saved, [''])
        ? { unknown: 'no value is saved for it' }
        : { ...chosen(saved), ...(text && { text }) };
    default:
      return { unknown: `variables of the type ${quoted(type, 40)} have no saved value` };
  }
}

/** The values that a custom variable offers: separated by commas, each as `value` or `label : value`, or JSON. */
function customOptions(query: string, isJson: boolean): string[] | undefined {
  if (!isJson) {
    const items = query.split(/(?<!\\),/).filter((item) => item !== '');
    return items.map((item) => {
      const text = item.replaceAll('\\,', ',');
      const separator = text.lastIndexOf(' : ');
      return (separator > 0 ? text.slice(separator + 3) : text).trim();
    });
  }
  try {
    return listOf(JSON.parse(query)).map((item) => String(getIn(item, ['value'])).trim());
  } catch {
    return undefined;
  }
}
