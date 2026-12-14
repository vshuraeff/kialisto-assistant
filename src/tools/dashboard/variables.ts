import type { VariableDescription, VariableType } from './description';
import { PATHS, readDashboard, type DashboardDocument, type DashboardFormat, type SavedVariable } from './document';
import { DashboardError } from './error';
import { getIn, listOf, objectOf, setIn, type JsonObject, type JsonPath } from './json';
import { V2_TEXT_KEY, type DataSourceRef } from './queries';
import { knownDataSource, requireDataSource, type ResolveDataSource } from './sources';
import { quoted } from './visible';

/** The fields that only some types have. */
const FIELDS: Record<VariableType, Array<keyof VariableDescription>> = {
  query: ['datasource', 'query', 'query_object', 'regex', 'multi', 'include_all'],
  custom: ['values', 'multi', 'include_all'],
  constant: ['value'],
  interval: ['values'],
  datasource: ['datasource_type', 'regex', 'multi', 'include_all'],
};
const COMMON: Array<keyof VariableDescription> = ['name', 'type', 'label', 'description'];

/** Sources whose variable query is plain text. For the others the model sends an object. */
const TEXT_TYPES: readonly string[] = ['prometheus', 'loki', 'grafana-postgresql-datasource', 'mysql', 'mssql'];

export function addVariable(
  document: DashboardDocument,
  description: VariableDescription,
  resolve: ResolveDataSource
): JsonObject {
  const { name, type } = description;
  if (!/^(?!__)\w+$/.test(name)) {
    throw new DashboardError(
      `${quoted(name, 60)} is not a variable name. Use letters, digits and _, and do not start with two _.`
    );
  }
  if (readDashboard(document).variables.some((variable) => variable.name === name)) {
    throw new DashboardError(`There is already a variable ${quoted(name)}. Change it with update_variable.`);
  }
  if (type === undefined) {
    throw new DashboardError(`The new variable ${quoted(name)} needs type: ${Object.keys(FIELDS).join(', ')}.`);
  }
  const needed = {
    query: 'datasource',
    custom: 'values',
    constant: 'value',
    interval: 'values',
    datasource: 'datasource_type',
  } as const;
  if (description[needed[type]] === undefined) {
    throw new DashboardError(`A variable of type ${type} needs ${needed[type]}.`);
  }
  if (type === 'query' && description.query === undefined && description.query_object === undefined) {
    throw new DashboardError('A variable of type query needs query, for example label_values(up, job).');
  }
  const { variables } = PATHS[document.format].dashboard;
  const variable = changeVariable(
    document.format,
    emptyVariable(document.format, name, type),
    type,
    description,
    resolve
  );
  return setIn(document.spec, variables, [...listOf(getIn(document.spec, variables)), variable]) as JsonObject;
}

export function updateVariable(
  document: DashboardDocument,
  description: VariableDescription,
  resolve: ResolveDataSource
): JsonObject {
  const saved = findVariable(document, description.name);
  if (!Object.hasOwn(FIELDS, saved.type)) {
    throw new DashboardError(`A variable of type ${quoted(saved.type)} cannot be changed here.`);
  }
  const type = saved.type as VariableType;
  if (description.type !== undefined && description.type !== type) {
    throw new DashboardError(
      `The variable ${quoted(saved.name)} has the type ${type}. Remove it and add a new one to change the type.`
    );
  }
  const variable = getIn(document.spec, saved.path);
  return setIn(
    document.spec,
    saved.path,
    changeVariable(document.format, variable, type, description, resolve, saved)
  ) as JsonObject;
}

export function findVariable(document: DashboardDocument, name: string): SavedVariable {
  const { variables } = readDashboard(document);
  const found = variables.filter((variable) => variable.name === name);
  if (found.length !== 1) {
    const names = variables.slice(0, 30).map((variable) => quoted(variable.name, 60));
    throw new DashboardError(
      found.length > 1
        ? `Several variables have the name ${quoted(name, 60)}. Change them in Grafana.`
        : `There is no variable ${quoted(name, 60)}. ${names.length > 0 ? `Variables: ${names.join(', ')}` : 'The dashboard has none'}.`
    );
  }
  return found[0];
}

const V2_KINDS: Record<VariableType, string> = {
  query: 'QueryVariable',
  custom: 'CustomVariable',
  constant: 'ConstantVariable',
  interval: 'IntervalVariable',
  datasource: 'DatasourceVariable',
};

function emptyVariable(format: DashboardFormat, name: string, type: VariableType): JsonObject {
  const isV2 = format === 'v2';
  const onLoad = isV2 ? 'onDashboardLoad' : 1;
  const onTimeChange = isV2 ? 'onTimeRangeChanged' : 2;
  const choice = { multi: false, includeAll: false, ...(isV2 && { allowCustomValue: true }) };
  const settings: Record<VariableType, JsonObject> = {
    query: {
      ...(isV2 && { query: { kind: 'DataQuery', group: '', version: 'v0', datasource: {}, spec: {} } }),
      regex: '',
      refresh: onLoad,
      sort: isV2 ? 'disabled' : 0,
      ...choice,
      options: [],
    },
    custom: { query: '', ...choice, options: [] },
    constant: { query: '' },
    interval: { query: '', refresh: onTimeChange, auto: false, auto_min: '10s', auto_count: 30, options: [] },
    datasource: { [isV2 ? 'pluginId' : 'query']: '', regex: '', refresh: onLoad, ...choice, options: [] },
  };
  // Grafana hides a constant, because nobody can change it there
  const hide = type === 'constant' ? (isV2 ? 'hideVariable' : 2) : isV2 ? 'dontHide' : 0;
  const common = { name, hide, skipUrlSync: false, current: { text: '', value: '' }, ...settings[type] };
  return isV2 ? { kind: V2_KINDS[type], spec: common } : { type, ...common };
}

function changeVariable(
  format: DashboardFormat,
  variable: unknown,
  type: VariableType,
  description: VariableDescription,
  resolve: ResolveDataSource,
  saved?: SavedVariable
): unknown {
  const given = Object.keys(description) as Array<keyof VariableDescription>;
  const wrong = given.find((field) => ![...COMMON, ...FIELDS[type]].includes(field));
  if (wrong !== undefined) {
    throw new DashboardError(
      `${wrong} does not belong to a variable of type ${type}. Its fields: ${[...COMMON, ...FIELDS[type]].join(', ')}.`
    );
  }
  const { label, description: about, regex, multi, include_all, datasource_type } = description;
  const changes: Array<[JsonPath, unknown]> = [
    [['label'], label],
    [['description'], about],
    [['regex'], regex],
    [['multi'], multi],
    [['includeAll'], include_all],
    [[format === 'v2' ? 'pluginId' : 'query'], datasource_type],
    ...valueChanges(type, description, objectOf(getIn(variable, PATHS[format].variable))),
    ...queryChanges(format, description, resolve, saved),
  ];
  return changes
    .filter(([, value]) => value !== undefined)
    .reduce((result, [path, value]) => setIn(result, [...PATHS[format].variable, ...path], value), variable);
}

const option = (value: string) => ({ text: value, value });

/** The values of a custom or interval variable or a constant, with a selected value that exists. */
function valueChanges(
  type: VariableType,
  { value, values }: VariableDescription,
  existing: JsonObject
): Array<[JsonPath, unknown]> {
  if (value !== undefined) {
    return [
      [['query'], value],
      [['current'], option(value)],
    ];
  }
  if (values === undefined) {
    return [];
  }
  if (values.length === 0) {
    throw new DashboardError('values is empty. Send one or more values.');
  }
  const badInterval = type === 'interval' && values.find((text) => !/^\d+(ms|[smhdwMy])$/.test(text));
  if (badInterval) {
    throw new DashboardError(`${quoted(badInterval, 60)} is not a duration. Use values such as 30s, 5m, 1h or 1d.`);
  }
  const current = [getIn(existing, ['current', 'value'])].flat();
  const isValid = current.length > 0 && current.every((item) => item === '$__all' || values.includes(String(item)));
  const selected = isValid ? current : [values[0]];
  const hasOptions = type === 'interval' || listOf(existing.options).length > 0;
  return [
    [['query'], values.map((text) => (type === 'custom' ? text.replace(/,/g, '\\,') : text)).join(',')],
    // an existing list in JSON would not be read as plain values
    [['valuesFormat'], existing.valuesFormat === 'json' ? 'csv' : undefined],
    [['current'], isValid ? undefined : option(values[0])],
    [
      ['options'],
      hasOptions ? values.map((text) => ({ ...option(text), selected: selected.includes(text) })) : undefined,
    ],
  ];
}

function queryChanges(
  format: DashboardFormat,
  { datasource, query, query_object }: VariableDescription,
  resolve: ResolveDataSource,
  saved: SavedVariable | undefined
): Array<[JsonPath, unknown]> {
  const next = datasource === undefined ? undefined : requireDataSource(datasource, resolve);
  const before = saved?.query && knownDataSource(saved.query.datasource, resolve);
  if (next && before && next.type !== before.type && query === undefined && query_object === undefined) {
    throw new DashboardError(
      `The query of this variable is written for ${quoted(before.type)}, and the new data source has the type ${quoted(next.type)}. Send the query for that type too.`
    );
  }
  const written = query ?? query_object;
  return [
    ...(next ? sourceChanges(format, next) : []),
    ...(written === undefined ? [] : textChanges(format, written, next ?? before)),
  ];
}

function sourceChanges(format: DashboardFormat, { uid, type }: DataSourceRef): Array<[JsonPath, unknown]> {
  return format === 'v2'
    ? [
        [['query', 'group'], type],
        [['query', 'datasource', 'name'], uid],
      ]
    : [[['datasource'], { type, uid }]];
}

function textChanges(
  format: DashboardFormat,
  written: string | JsonObject,
  source: DataSourceRef | undefined
): Array<[JsonPath, unknown]> {
  if (!source) {
    throw new DashboardError('The data source of this variable is not known. Send datasource too.');
  }
  const isText = typeof written === 'string';
  if (isText !== TEXT_TYPES.includes(source.type)) {
    const [right, wrong] = isText ? ['query_object', 'query'] : ['query', 'query_object'];
    throw new DashboardError(`${wrong} does not work for the data source type ${quoted(source.type)}. Send ${right}.`);
  }
  if (isText && written.trim() === '') {
    throw new DashboardError('query is empty. Write the complete query text.');
  }
  return [
    [format === 'v2' ? ['query', 'spec'] : ['query'], format === 'v2' && isText ? { [V2_TEXT_KEY]: written } : written],
    // the text that Grafana shows in the list of variables
    [['definition'], isText ? written : undefined],
  ];
}
