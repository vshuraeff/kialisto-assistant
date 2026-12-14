import type { Model } from '../contracts';

/** Words of model ids that are abbreviations. */
const ABBREVIATIONS = new Set(['gpt', 'glm', 'llm', 'oss', 'vl', 'ai']);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A date at the end of an id, as in gpt-5.5-2026-04-23 or claude-x-20250929. */
const SNAPSHOT_DATE = /^(.+?)[-_](20\d\d)-?(\d\d)-?(\d\d)$/;

/**
 * An id of a dated snapshot splits into the id of its alias and the date, as yyyymmdd. Read as text, so that no time
 * zone moves the day.
 */
export function splitSnapshot(id: string): { alias: string; date?: string } {
  const match = SNAPSHOT_DATE.exec(id);
  if (!match) {
    return { alias: id };
  }
  const [, alias, year, month, day] = match;
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const isDate = Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= days;
  return isDate ? { alias, date: `${year}${month}${day}` } : { alias: id };
}

/**
 * A readable name made of an id, for a provider that gives no names: "gpt-5.2-mini" becomes "GPT 5.2 mini", and the
 * snapshot "gpt-5.5-2026-04-23" becomes "GPT 5.5 (23 Apr 2026)".
 */
export function readableModelId(id: string): string {
  const name = id.slice(id.lastIndexOf('/') + 1);
  const { alias, date } = splitSnapshot(name);
  const versioned = alias.replace(/^((?:claude-(?:sonnet|opus|haiku|fable)|solar-mini)-)(\d+)-(\d+)$/i, '$1$2.$3');
  const words = versioned.split(/[-_:\s]+/).filter((word) => word !== '');
  if (words.length === 0) {
    return id;
  }
  const readable = words
    .map((word, index) => {
      if (ABBREVIATIONS.has(word.toLowerCase())) {
        return word.toUpperCase();
      }
      return index === 0 ||
        (words[0] === 'claude' && /^(sonnet|opus|haiku|fable)$/.test(word)) ||
        (words[0] === 'solar' && word === 'mini')
        ? word.charAt(0).toUpperCase() + word.slice(1)
        : word;
    })
    .join(' ');
  return date
    ? `${readable} (${Number(date.slice(6))} ${MONTHS[Number(date.slice(4, 6)) - 1]} ${date.slice(0, 4)})`
    : readable;
}

/** The name of a model that people read: the one of the provider, or else one made of the id. */
export function modelName(model: Model): string {
  return model.displayName ?? readableModelId(model.id);
}

/** Whether to suggest the model. */
export function canChat(model: Model): boolean {
  return model.chat !== false && !isIncompatible(model);
}

/** Whether provider evidence rules out this model for chat. */
export function isIncompatible(model: Model): boolean {
  return model.incompatible === true || model.tools === false;
}

/**
 * The models in the order that people look for them: the newest first by release, each general alias before its dated
 * snapshots, which follow it newest first. A model without a release date comes after those with one.
 */
export function sortModels(models: readonly Model[]): Model[] {
  const groups = new Map<string, Model[]>();
  for (const model of models) {
    const { alias } = splitSnapshot(model.id);
    groups.set(alias, [...(groups.get(alias) ?? []), model]);
  }
  // an alias without a date sorts as the newest of its group
  const dateOf = ({ id }: Model) => splitSnapshot(id).date ?? '99999999';
  return [...groups.entries()]
    .map(([alias, members]) => ({
      // the release of the alias, or of the newest snapshot when the list has no alias
      released:
        members.find(({ id }) => id === alias)?.created ?? Math.max(0, ...members.map(({ created = 0 }) => created)),
      members: members.sort((a, b) => dateOf(b).localeCompare(dateOf(a))),
    }))
    .sort((a, b) => b.released - a.released)
    .flatMap(({ members }) => members);
}
