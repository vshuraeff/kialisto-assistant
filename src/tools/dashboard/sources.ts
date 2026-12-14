import type { SavedDataSource, SavedQuery } from './document';
import { DashboardError } from './error';
import type { DataSourceRef } from './queries';
import { quoted } from './visible';

/** Gives uid and type as Grafana reports them, or undefined when there is no such data source. */
export type ResolveDataSource = (uid: string) => DataSourceRef | undefined;

export function requireDataSource(uid: string, resolve: ResolveDataSource): DataSourceRef {
  const source = resolve(uid);
  if (!source) {
    throw new DashboardError(
      `There is no data source with the uid ${quoted(uid, 100)}. Send a uid from list_datasources.`
    );
  }
  return { uid: source.uid, type: source.type };
}

/** For a data source that the dashboard names already. One given by a variable has only its saved type. */
export function knownDataSource(
  { uid, type, name }: SavedDataSource,
  resolve: ResolveDataSource
): DataSourceRef | undefined {
  if (uid && type) {
    return { uid, type };
  }
  const key = uid ?? name;
  return key === undefined ? undefined : resolve(key);
}

/** The data source that Grafana asks for a query, or why it asks none. */
export function askedText(
  { datasource, notSent, uncertain }: SavedQuery,
  nameOf?: (uid: string) => string | undefined
): string {
  if (uncertain) {
    return 'not certain (the saved query names its data source, refId or hidden state in a way that Grafana can read in more than one way)';
  }
  return notSent
    ? 'none (Grafana does not send this query, because other queries of the panel name their data source and this one does not)'
    : sourceText(datasource, nameOf);
}

export function sourceText({ uid, type, name }: SavedDataSource, nameOf?: (uid: string) => string | undefined): string {
  if (uid === undefined && name === undefined) {
    return type === undefined ? 'the default' : `the one of type ${quoted(type)}`;
  }
  const shownName = name ?? (uid === undefined ? undefined : nameOf?.(uid));
  return [
    ...(shownName === undefined ? [] : [quoted(shownName)]),
    ...(type === undefined ? [] : [`type ${quoted(type)}`]),
    ...(uid === undefined ? [] : [`uid ${quoted(uid)}`]),
  ].join(', ');
}
