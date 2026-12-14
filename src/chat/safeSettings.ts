import { type DataFrame, FieldType } from '@grafana/data';

import { isObject } from '../contracts/parse';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  // open an address, call one, or take a style or an icon out of the data
  ...['links', 'actions', 'styleField', 'varMappings', 'icon'],
  // make the logs panel run queries of its own, and write into the storage of the browser
  ...['enableInfiniteScrolling', 'controlsStorageKey'],
]);

/**
 * How a table cell shows its value. Image and Markdown cells, which load an address out of the data, are missing here.
 * The second line is for legends and bar gauges, whose setting has the same name.
 */
const DISPLAY_MODES: ReadonlySet<unknown> = new Set([
  ...['auto', 'color-text', 'color-background', 'color-background-solid', 'gauge', 'gradient-gauge', 'lcd-gauge'],
  ...['json-view', 'pill', 'sparkline', 'list', 'table', 'hidden', 'basic', 'gradient', 'lcd'],
]);

// colors end up in css, where url() loads an address
const COLOR_KEY = /color$|^(?:fill|fixed|up|down|flat)$/i;
const COLOR = /^(?:#[0-9a-f]{3,8}|[\w-]+|(?:rgb|hsl)a?\([\d\s.,%/]+\))$/i;

/**
 * Copies the options or the field config of a panel without the settings that could load, open, call or query something.
 * They come from a model, a tool or a stored record.
 */
export function safeSettings(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => !isUnsafeOverride(item)).map(safeSettings);
  }
  if (!isObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, setting]) => isSafe(key, setting))
      .map(([key, setting]) => [key, safeSettings(setting)])
  );
}

/** An override names its setting as a path: `{ id: 'custom.cellOptions', value }`. */
function isUnsafeOverride(item: unknown) {
  return isObject(item) && typeof item.id === 'string' && !isSafe(item.id.split('.').at(-1) ?? '', item.value);
}

function isSafe(key: string, value: unknown) {
  if (key === 'cellOptions') {
    return isObject(value) && DISPLAY_MODES.has(value.type);
  }
  if (key === 'displayMode') {
    return DISPLAY_MODES.has(value);
  }
  if (COLOR_KEY.test(key)) {
    return [value].flat().every((color) => typeof color !== 'string' || COLOR.test(color));
  }
  return !UNSAFE_KEYS.has(key);
}

/** A query can make its data source return any field config, so the config of the data needs the same treatment. */
export function safeFrame(frame: DataFrame): DataFrame {
  return {
    ...frame,
    // a getter in some frames, which a copy would lose
    length: frame.length,
    fields: frame.fields.map((field) => ({
      ...field,
      config: Object.assign({}, safeSettings(field.config)),
      values:
        field.type === FieldType.nestedFrames
          ? field.values.map((frames: DataFrame[] | undefined) => frames?.map(safeFrame))
          : field.values,
    })),
  };
}
