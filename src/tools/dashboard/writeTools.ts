import { dateTimeFormat } from '@grafana/data';

import { canonicalJson } from '../../agent/schema';
import {
  boundText,
  toolResult,
  type ApprovalPreview,
  type LinkDisplay,
  type SettingChange,
  type ToolContext,
  type ToolResult,
  type WriteTool,
} from '../../contracts';
import { ToolFailure } from '../query';
import { requireVisible } from '../query/approvedText';
import { ShownCards } from '../query/shownCards';
import { escapeHidden, fitLines, quoted, quotedName } from '../query/text';
import {
  canCreateInRoot,
  deleteDashboard,
  findFolder,
  GRANT,
  loadDashboard,
  loadLibraryPanel,
  placeOfNew,
  readFolder,
  ROOT,
  saveDashboard,
  saveNewDashboard,
  type Folder,
  type SavedState,
  type StoredDashboard,
} from './access';
import type { ChangeMemory, KeptChange } from './changeMemory';
import { checkQueries, describeResult, requireClearSources, skipChecks, type CheckedQuery } from './checks';
import { sleep, withDeadline } from './deadline';
import { DASHBOARD_SCHEMA, EDIT_SCHEMA, type DashboardDescription, type DashboardEdit } from './description';
import { affectedLibraryPanels, diffDashboards, formatSpec, type ChangedQuery, type DashboardDiff } from './diff';
import {
  PATHS,
  readDashboard,
  readLibraryQueries,
  type DashboardDocument,
  type LibraryPanels,
  type SavedPanel,
} from './document';
import { applyEdits, createDashboard } from './edit';
import { getIn, textOf } from './json';
import { unifiedDiff } from './lineDiff';
import { placeholdersIn } from './placeholders';
import { dashboardPreview } from './previewPanels';
import { DASHBOARD_PARAMETER, requireUid, type ReadToolDependencies } from './readTools';
import type { ResolveDataSource } from './sources';

/** A card comes within this time after the start of a call, or never. */
const CARD_MS = 20_000;
/** The checks end before that, because a card without their results is still complete. */
const CHECKS_MS = 18_000;
/** Grafana can need this long to give the rights on a new dashboard to the user who made it. */
const NEW_RIGHTS_MS = 2000;
/** The loop cuts the error of a preview here. */
const MAX_ERROR_CHARS = 500;
const MAX_NAMED_FAILURES = 3;

const MESSAGE_PARAMETER = {
  type: 'string',
  description: 'One short sentence for the version history: what changes and why.',
};

interface Prepared {
  card: ApprovalPreview;
  /** Sends exactly what the card shows. */
  run(context: ToolContext): Promise<ToolResult>;
}

interface Call {
  /** The tool and its arguments. */
  name: string;
  /** The calls of the same turn whose failed checks the model has already seen. */
  reported: Set<string>;
  /** When the checks end, in milliseconds since the epoch. */
  endsAt: number;
}

type Definition<Args extends object> = Pick<WriteTool<Args>, 'name' | 'description' | 'parameters'> & {
  /**
   * Changes nothing. Throws with the reason when the user must not be asked. The signal of `context` ends with the time
   * for the card, so it does not stand for the turn.
   */
  prepare(args: Args, context: ToolContext, call: Call): Promise<Prepared>;
};

export interface WriteToolDependencies extends ReadToolDependencies {
  changes: ChangeMemory;
}

export function createWriteTools(dependencies: WriteToolDependencies): WriteTool[] {
  const { server, runtime, page, changes } = dependencies;
  const cards = new ShownCards<Prepared['run']>();
  const reported = new WeakMap<AbortSignal, Set<string>>();

  const createTool = writeTool<{ dashboard: DashboardDescription; folder?: string; message?: string }>({
    name: 'create_dashboard',
    description:
      'Creates a new dashboard. It checks the queries first, and the user sees the whole dashboard and has to approve it. To change an existing one use edit_dashboard.',
    parameters: {
      type: 'object',
      properties: {
        dashboard: DASHBOARD_SCHEMA,
        folder: {
          type: 'string',
          description: 'The uid or the exact title of the folder. Leave out for no folder.',
        },
        message: MESSAGE_PARAMETER,
      },
      required: ['dashboard'],
      additionalProperties: false,
    },
    prepare: async ({ dashboard, folder, message = '' }, context, call) => {
      const document = createDashboard(dashboard, resolver());
      requireVisibleQueries(dashboard);
      const place = await requireFolder(folder, context.signal);
      const diff = diffDashboards(null, document, nameOf);
      const checked = await check({ document, diff }, context, call);
      const { title } = readDashboard(document);
      const defaultPermissions = GRANT in placeOfNew(place.uid);
      return {
        card: {
          title: 'Create a dashboard',
          dashboard: dashboardPreview(dependencies, null, document),
          dashboardSummary: summary(
            defaultPermissions ? 'Outside any folder · Default permissions' : `In folder ${quotedName(place.title)}`,
            checked
          ),
          target: `Dashboard ${quotedName(title)}`,
          changes: [
            ...cardHead({ folder: [null, folderText(place)], message, checked }),
            ...(defaultPermissions
              ? [
                  {
                    setting: 'Permissions',
                    before: null,
                    after: 'The default permissions that Grafana gives a dashboard outside of all folders.',
                  },
                ]
              : []),
            ...withChecks(diff, checked),
          ],
          rawDiff: diff.rawDiff,
        },
        run: async ({ signal, maxResultChars }) => {
          const saved = await saveNewDashboard(server, { document, folderUid: place.uid, message }, signal);
          changes.remember({ saved, message, savedAt: Date.now() });
          return savedResult('Created the dashboard', saved, title, checked, '', maxResultChars);
        },
      };
    },
  });

  const editTool = writeTool<{ dashboard?: string; edits: DashboardEdit[]; message?: string }>({
    name: 'edit_dashboard',
    description:
      'Changes a saved dashboard: panels, queries, variables, title, time range. Call read_dashboard first for the panel ids. It checks the queries, and the user sees every change and has to approve it. Send all changes in one call.',
    parameters: {
      type: 'object',
      properties: {
        dashboard: DASHBOARD_PARAMETER,
        edits: { type: 'array', items: EDIT_SCHEMA, description: 'The changes, made in this order.' },
        message: MESSAGE_PARAMETER,
      },
      required: ['edits'],
      additionalProperties: false,
    },
    prepare: async ({ dashboard, edits, message = '' }, context, call) => {
      const stored = await loadWritable(dashboard, context);
      const document = applyEdits(stored.document, edits, resolver(stored.document));
      requireVisibleQueries(edits);
      const library = await loadLibrary(affectedLibraryPanels(stored.document, document), context.signal);
      const diff = diffDashboards(stored.document, document, nameOf, library);
      if (diff.isEmpty) {
        throw new ToolFailure('There is nothing to save: the dashboard already is as these edits describe it.');
      }
      const folder = await placeOf(stored, context.signal);
      const checked = await check({ document, dashboardUid: stored.uid, diff, library }, context, call);
      const { title } = readDashboard(document);
      // the version from before the last save of the assistant is the one that a page that it kept shows
      const known = [changes.find(stored.uid)?.before];
      const keepsPage = holdsPage(checked) || (await runsUnseenOnLoad(stored, known, document, context.signal));
      const openPageLine = pageLine(stored.uid, keepsPage);
      const warned = openPageLine.length > 0;
      return {
        card: {
          title: 'Save changes of a dashboard',
          dashboard: dashboardPreview(dependencies, stored.document, document, stored.uid),
          dashboardSummary: summary('Keep the current folder and permissions', checked, { uid: stored.uid, warned }),
          target: targetOf(stored),
          changes: [
            ...cardHead({ folder: [folder, folder], message, checked }),
            LIVE_WARNING,
            ...openPageLine,
            ...withChecks(diff, checked),
          ],
          rawDiff: diff.rawDiff,
        },
        run: async ({ signal, maxResultChars }) => {
          await requireSameLibrary(document, library, signal);
          const { resourceVersion } = stored;
          const isOpen = page.isOpen(stored.uid);
          // the page can have been opened, or have changed its version, after the card was shown
          const holds = keepsPage || (await runsUnseenOnLoad(stored, known, document, signal));
          requireWarned(stored.uid, holds, warned, 'saved');
          requireNoEdits(stored.uid);
          const saved = await saveDashboard(server, stored, { spec: document.spec, resourceVersion, message }, signal);
          changes.remember({ saved, before: stored, message, savedAt: Date.now() });
          const shown = isOpen ? await pageText(saved, holds) : '';
          return savedResult('Saved the dashboard', saved, title, checked, shown, maxResultChars);
        },
      };
    },
  });

  const undoTool = writeTool<{ dashboard?: string }>({
    name: 'undo_dashboard_change',
    description:
      'Takes back the last change that you saved in a dashboard with edit_dashboard, or deletes the dashboard that you created with create_dashboard. The user has to approve it. It works only until the page is loaded again.',
    parameters: { type: 'object', properties: { dashboard: DASHBOARD_PARAMETER }, additionalProperties: false },
    prepare: async ({ dashboard }, context) => {
      const stored = await loadWritable(dashboard, context);
      const { uid } = stored;
      const change = changes.find(uid);
      if (!change) {
        throw new ToolFailure(
          `Nothing to undo: only the last change that the assistant saved since the page was loaded can be undone here, and there is none for this dashboard. The user finds all versions at ${versionsPath(uid)}.`
        );
      }
      if (stored.resourceVersion !== change.saved.resourceVersion) {
        throw new ToolFailure(
          `Nothing was undone: the dashboard was saved again after the last change of the assistant, and an undo would lose that. The user finds all versions at ${versionsPath(uid)}.`
        );
      }
      const folder = await placeOf(stored, context.signal);
      if (!change.before) {
        return prepareDelete(stored, change, folder);
      }
      const { document } = change.before;
      const library = await loadLibrary(affectedLibraryPanels(stored.document, document), context.signal);
      return prepareReturn(stored, change, document, { folder, library, signal: context.signal });
    },
  });

  return [createTool, editTool, undoTool];

  /** The execution runs only what the last card of the same turn showed, for the same arguments, and only once. */
  function writeTool<Args extends object>({ prepare, ...definition }: Definition<Args>): WriteTool<Args> {
    // the name too, because the tools share the cards: the card of one declines that of another
    const callOf = (args: Args) => [definition.name, args];
    return {
      ...definition,
      effect: 'write',
      preview: async (args, context) => {
        const { signal: turn } = context;
        cards.forget(turn);
        const seen = reported.get(turn) ?? new Set();
        reported.set(turn, seen);
        const call = { name: JSON.stringify(callOf(args)), reported: seen, endsAt: Date.now() + CHECKS_MS };
        const { card, run } = await withDeadline(
          (signal) => prepare(args, { ...context, signal }, call),
          turn,
          () => new ToolFailure('Nothing was saved: Grafana did not answer in time. Make the call again.'),
          CARD_MS
        );
        cards.keep(turn, callOf(args), run);
        return card;
      },
      execute: async (args, context) => {
        const run = cards.take(context.signal, callOf(args));
        try {
          if (!run) {
            throw new ToolFailure('Nothing was saved: the user has not seen this change. Make the call again.');
          }
          return await run(context);
        } catch (error) {
          // the loop records a rejected write as unknown, so that it is not repeated blindly
          if (error instanceof ToolFailure && !error.outcomeUnknown) {
            return toolResult(error.message, { maxChars: context.maxResultChars, isError: true });
          }
          throw error;
        }
      },
    };
  }

  // ---- steps of a preview

  async function loadWritable(dashboard: string | undefined, context: ToolContext): Promise<StoredDashboard> {
    const uid = requireUid(dashboard, context);
    let stored = await loadDashboard(server, uid, context.signal);
    const change = changes.find(uid);
    if (stored.readOnly !== undefined && change && !change.before) {
      await sleep(NEW_RIGHTS_MS);
      stored = await loadDashboard(server, uid, context.signal);
    }
    if (stored.readOnly !== undefined) {
      throw new ToolFailure(stored.readOnly);
    }
    requireNoEdits(stored.uid);
    return stored;
  }

  /** Loads the library definitions of these panels. Throws when one of them cannot be shown. */
  async function loadLibrary(panels: SavedPanel[], signal: AbortSignal): Promise<LibraryPanels> {
    const names = libraryNames(panels);
    const load = async ([uid, name]: readonly [string, string]) => {
      try {
        const definition = await loadLibraryPanel(server, uid, signal);
        readLibraryQueries(definition, []);
        return [uid, definition] as const;
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        throw new ToolFailure(
          `Nothing was saved: the user cannot see the affected queries of the library panel ${quoted(name, 100)}. ${reason}`
        );
      }
    };
    return new Map(await Promise.all([...names].map(load)));
  }

  /** The definitions that the card showed are still those that Grafana has. */
  async function requireSameLibrary(
    document: DashboardDocument,
    library: LibraryPanels,
    signal: AbortSignal
  ): Promise<void> {
    const names = libraryNames(readDashboard(document).panels);
    for (const [uid, shown] of library) {
      // a failure here is no unknown outcome: nothing was sent yet
      const now = await loadLibraryPanel(server, uid, signal).catch(() => undefined);
      if (signal.aborted) {
        throw signal.reason;
      }
      if (!now || canonicalJson(now) !== canonicalJson(shown)) {
        throw new ToolFailure(
          `Nothing was saved: the library panel ${quoted(names.get(uid) ?? uid, 100)} changed after the card was shown, or could not be read again. Make the call again.`
        );
      }
    }
  }

  function requireNoEdits(uid: string): void {
    const edits = page.unsavedEdits(uid);
    if (edits.state !== 'no') {
      throw new ToolFailure(
        edits.state === 'yes'
          ? 'Nothing was saved: the user has unsaved edits of this dashboard on the page. Ask the user to save or discard them first.'
          : `Nothing was saved: ${edits.reason}. Ask the user to save or discard the edits and to leave the edit mode, or to reload the page.`
      );
    }
  }

  async function requireFolder(folder: string | undefined, signal: AbortSignal): Promise<Folder> {
    const place = folder ? await findFolder(server, folder, signal) : { uid: ROOT, title: '' };
    if (place.canSave ?? (await canCreateInRoot(server, signal))) {
      return place;
    }
    throw new ToolFailure(
      place.uid === ROOT
        ? 'The user has no right to create a dashboard outside of a folder. Ask the user for a folder.'
        : `The user has no right to save a dashboard in the folder ${quoted(place.title, 100)}. Ask the user for another folder.`
    );
  }

  async function placeOf({ folderUid }: StoredDashboard, signal: AbortSignal): Promise<string> {
    return folderText(
      folderUid ? ((await readFolder(server, folderUid, signal)) ?? { uid: folderUid, title: '' }) : undefined
    );
  }

  function nameOf(uid: string): string | undefined {
    const source = placeholdersIn(uid).length > 0 ? undefined : runtime.findSource({ uid });
    // Grafana also finds a source by its name
    return source?.uid === uid ? source.name : undefined;
  }

  /** For a uid from the model. The type of a source that a variable chooses comes from the saved variable. */
  function resolver(document?: DashboardDocument): ResolveDataSource {
    return (uid) => {
      if (placeholdersIn(uid).length === 0) {
        return runtime.findSource({ uid });
      }
      // Grafana itself would take the variable of the dashboard that is open
      const [, chosen] = /^\$\{?(\w+)\}?$/.exec(uid) ?? [];
      const variable =
        document &&
        readDashboard(document).variables.find(({ name, type }) => type === 'datasource' && name === chosen);
      if (!variable) {
        return undefined;
      }
      const setting = (name: string) =>
        textOf(getIn(document.spec, [...variable.path, ...PATHS[document.format].variable, name]));
      const type = setting('pluginId') || setting('query');
      return type ? { uid, type } : undefined;
    };
  }

  /** Throws when a check fails for the first time, so that the model can repair the query before the user is asked. */
  async function check(
    {
      document,
      dashboardUid,
      diff: { queries },
      library,
    }: { document: DashboardDocument; dashboardUid?: string; diff: DashboardDiff; library?: LibraryPanels },
    { signal }: ToolContext,
    { name, reported, endsAt }: Call
  ): Promise<CheckedQuery[]> {
    requireCertain(queries);
    await requireClearSources(runtime, queries, signal, endsAt);
    const checked = await checkQueries(dependencies, { document, dashboardUid, queries, library }, signal, endsAt);
    if (checked.some(({ result }) => result.state === 'failed') && !reported.has(name)) {
      reported.add(name);
      throw new ToolFailure(describeFailures(checked));
    }
    return checked;
  }

  /**
   * Whether a load of the open page would run a query that needs an approval and that the page has not run: one that is
   * new or changed against the version that the page shows. The card shows only the change from `stored`, so this
   * matters when the page shows another version, as after a save that did not load it. When the document of that
   * version is not among `known`, every query of `next` counts. What cannot be compared holds the page.
   */
  async function runsUnseenOnLoad(
    stored: StoredDashboard,
    known: Array<StoredDashboard | undefined>,
    next: DashboardDocument,
    signal: AbortSignal
  ): Promise<boolean> {
    const version = page.shownVersion(stored.uid);
    if (!page.isOpen(stored.uid) || version === stored.generation) {
      return false;
    }
    const shown = known.find((item) => item?.generation === version)?.document;
    try {
      const bound = shown
        ? affectedLibraryPanels(shown, next)
        : readDashboard(next).panels.filter(({ libraryPanel }) => libraryPanel);
      const library = await loadLibrary(bound, signal);
      const { queries } = diffDashboards(shown ?? null, next, nameOf, library);
      // none of them was checked for this card
      const unchecked = skipChecks(dependencies, queries, '');
      return unchecked.some(({ query, warnOnOpen }) => warnOnOpen || query.uncertain);
    } catch {
      if (signal.aborted) {
        throw signal.reason;
      }
      return true;
    }
  }

  // ---- undo

  async function prepareReturn(
    stored: StoredDashboard,
    change: KeptChange,
    before: DashboardDocument,
    { folder, library, signal }: { folder: string; library: LibraryPanels; signal: AbortSignal }
  ): Promise<Prepared> {
    const diff = diffDashboards(stored.document, before, nameOf, library);
    requireCertain(diff.queries);
    const message = `Undo of version ${stored.generation}`;
    const { title } = readDashboard(before);
    const checked = skipChecks(dependencies, diff.queries, 'the assistant checks no query of an undo');
    const known = [change.before];
    const keepsPage = holdsPage(checked) || (await runsUnseenOnLoad(stored, known, before, signal));
    const openPageLine = pageLine(stored.uid, keepsPage);
    const warned = openPageLine.length > 0;
    return {
      card: {
        title: 'Undo the last change of the assistant',
        dashboard: dashboardPreview(dependencies, stored.document, before, stored.uid),
        dashboardSummary: summary(`Undo version ${stored.generation}`, checked, {
          uid: stored.uid,
          warned,
          undo: true,
        }),
        target: targetOf(stored),
        changes: [
          { setting: 'undoes', before: null, after: changeText(change) },
          ...cardHead({ folder: [folder, folder], message }),
          {
            setting: 'to get the change back',
            before: null,
            after:
              'Only the version history of Grafana has it then: Settings, Versions in the edit mode of the dashboard.',
          },
          LIVE_WARNING,
          ...openPageLine,
          ...withChecks(diff, checked),
        ],
        rawDiff: diff.rawDiff,
      },
      run: async ({ signal, maxResultChars }) => {
        await requireSameLibrary(before, library, signal);
        const { resourceVersion } = stored;
        const isOpen = page.isOpen(stored.uid);
        const holds = keepsPage || (await runsUnseenOnLoad(stored, known, before, signal));
        requireWarned(stored.uid, holds, warned, 'undone');
        // only the spec goes back. the folder and all else is what was just read and is on the card
        requireNoEdits(stored.uid);
        const saved = await saveDashboard(server, stored, { spec: before.spec, resourceVersion, message }, signal);
        changes.forget(stored.uid);
        const shown = isOpen ? await pageText(saved, holds) : '';
        return toolResult(
          `The last change of the dashboard ${quoted(title, 200)} is undone, as version ${saved.generation}. ${shown}The undo itself can be taken back only in the version history: ${versionsPath(saved.uid)}.`,
          { maxChars: maxResultChars, display: linkTo(saved.uid, title) }
        );
      },
    };
  }

  function prepareDelete(stored: StoredDashboard, change: KeptChange, folder: string): Prepared {
    const { title, panels } = readDashboard(stored.document);
    return {
      card: {
        title: 'Delete the dashboard that the assistant created',
        dashboard: dashboardPreview(dependencies, stored.document, null, stored.uid),
        dashboardSummary: {
          uid: stored.uid,
          text: 'Delete the entire dashboard',
          warnings: ['The assistant cannot restore a deleted dashboard.'],
        },
        target: targetOf(stored),
        changes: [
          {
            setting: 'Dashboard',
            before: `${quotedName(title)} with ${panels.length === 1 ? '1 panel' : `${panels.length} panels`}`,
            after: 'deleted',
          },
          { setting: 'undoes', before: null, after: changeText(change) },
          { setting: 'Folder', before: folder, after: null },
          { setting: 'to get it back', before: null, after: 'The assistant cannot restore a deleted dashboard.' },
        ],
        rawDiff: unifiedDiff(formatSpec(stored.document.spec).split('\n'), []),
      },
      run: async ({ signal, maxResultChars }) => {
        const open = page.isOpen(stored.uid) ? ' The page still shows it until the user leaves it.' : '';
        requireNoEdits(stored.uid);
        await deleteDashboard(server, change.saved, signal);
        changes.forget(stored.uid);
        return toolResult(
          `The dashboard ${quoted(title, 200)}, uid ${quotedName(stored.uid)}, which you created, is deleted.${open}`,
          { maxChars: maxResultChars }
        );
      },
    };
  }

  // ---- results

  function savedResult(
    done: string,
    saved: SavedState,
    title: string,
    checked: CheckedQuery[],
    shown: string,
    maxChars: number
  ): ToolResult {
    const unread = checked.some(({ kind, result }) => kind === 'panel' && result.state === 'unchecked');
    const head = [
      `${done} ${quoted(title, 200)}, uid ${quotedName(saved.uid)}, version ${saved.generation}. ${shown}`.trim(),
      ...(unread
        ? [
            'Some queries were not checked. Use read_panel_data to inspect available panel data. A query that the assistant runs may require separate approval. Grafana runs saved queries without one.',
          ]
        : []),
      ...(checked.length > 0 ? ['The checks before the save:'] : []),
    ];
    const order = ['failed', 'unchecked', 'empty', 'data'];
    const lines = [...checked]
      .sort((a, b) => order.indexOf(a.result.state) - order.indexOf(b.result.state))
      .map((item) => `${queryName(item)}: ${describeResult(item.result)}`);
    const { text, truncated } = fitLines(
      head,
      lines,
      maxChars,
      (shown) => `Only ${shown} of ${lines.length} are shown.`
    );
    return { ...toolResult(text, { maxChars, display: linkTo(saved.uid, title) }), truncated };
  }

  /**
   * Waits until the open page shows the new version. Whether it is open has to be known from before the save: Grafana can
   * take the old version off the page before the save answers. A load of the page runs every query of the version.
   * Grafana 13.4 loads the saved version into the open page by itself when its live connection tells the page about the
   * save, so `keepsPage` only stops the load of the assistant, which matters only when that message does not come.
   */
  async function pageText({ uid, generation }: SavedState, keepsPage: boolean): Promise<string> {
    const isShown = await page.showSavedVersion(uid, generation, !keepsPage);
    if (keepsPage) {
      return isShown
        ? 'Grafana loaded this version into the open page by itself, and that runs its queries there, also those that need the approval of the user. A panel that is off the screen runs them when it comes on the screen. '
        : 'The open page does not show the saved version yet. The assistant did not load it, because Grafana then runs queries of this version that need the approval of the user. Grafana loads it by itself when its live connection tells the page about the save, and opening the dashboard runs them too. ';
    }
    return isShown
      ? 'The open page shows it. '
      : 'The open page still shows an older version, so tell the user to reload the page. ';
  }

  /** The card did not show the line of the open page, and the save would now run queries that need an approval on an open page. */
  function requireWarned(uid: string, holds: boolean, warned: boolean, done: 'saved' | 'undone') {
    if (holds && !warned && page.isOpen(uid)) {
      throw new ToolFailure(
        `Nothing was ${done}: the open page changed after the card was shown, and the save would now run queries there that need the approval of the user, which the card did not say. Make the call again to show the user a new card.`
      );
    }
  }

  function pageLine(uid: string, keepsPage: boolean): SettingChange[] {
    return keepsPage && page.isOpen(uid)
      ? [
          {
            setting: 'open page',
            before: null,
            after:
              'With Grafana Live on (the default), Grafana reloads this page as soon as you save. Visible panels run their queries immediately, including those that need approval. Other panels run theirs when they come into view. The assistant does not reload the page itself.',
          },
        ]
      : [];
  }
}

// ---- texts

const versionsPath = (uid: string) => `/d/${encodeURIComponent(uid)}?editview=versions`;

const targetOf = ({ document }: StoredDashboard) => `Dashboard ${quotedName(readDashboard(document).title)}`;

const folderText = (folder: Pick<Folder, 'uid' | 'title'> | undefined) =>
  folder && folder.uid !== ROOT
    ? `${folder.title && `${quotedName(folder.title)}, `}uid ${quotedName(folder.uid)}`
    : 'none, the dashboard is outside of all folders';

const changeText = ({ saved, savedAt, message }: KeptChange) =>
  `version ${saved.generation}, saved by the assistant at ${dateTimeFormat(savedAt)}. It is its last change of this dashboard on this page, maybe from another conversation.${message && ` Its message: ${quotedName(message)}`}`;

const linkTo = (uid: string, title: string): LinkDisplay => ({
  kind: 'link',
  title: escapeHidden(boundText(title, 80).text),
  path: `/d/${encodeURIComponent(uid)}`,
});

/** By uid: the name of each library panel among the given panels. */
function libraryNames(panels: SavedPanel[]): Map<string, string> {
  return new Map(
    panels.flatMap(({ title, libraryPanel }) =>
      libraryPanel ? [[libraryPanel.uid, libraryPanel.name || title] as const] : []
    )
  );
}

/** A card would name a source that Grafana may not ask. */
function requireCertain(queries: ChangedQuery[]): void {
  const unclear = queries.find(({ query }) => query.uncertain);
  if (unclear) {
    throw new ToolFailure(
      `Nothing was saved: Grafana's choice of the data source of ${queryName(unclear)} cannot be read with certainty from the saved dashboard, so the card cannot show it. Ask the user to correct that query in Grafana.`
    );
  }
}

function queryName({ kind, owner, panelId, query: { refId } }: ChangedQuery): string {
  return kind === 'panel'
    ? `Panel ${panelId ?? 'without id'} ${quoted(owner, 60)} query ${quoted(refId, 60)}`
    : `${kind === 'variable' ? 'Variable' : 'Annotation'} ${quoted(owner, 60)}`;
}

/** For the model, within the length that the loop allows: what to do comes first. */
function describeFailures(checked: CheckedQuery[]): string {
  const failures = checked.flatMap((item) => (item.result.state === 'failed' ? [{ item, ...item.result }] : []));
  const head = `The check of ${failures.length === 1 ? '1 query' : `${failures.length} queries`} failed, and the user was not asked. Correct the query. Or make exactly the same call again, and the user sees the change as it is, with the failure.`;
  const shown = failures.slice(0, MAX_NAMED_FAILURES);
  const room = Math.floor((MAX_ERROR_CHARS - head.length) / shown.length);
  const lines = shown.map(({ item, message }) => {
    const name = `${queryName(item)}: `;
    // the mark of a cut takes up to 25 characters
    return name + quoted(message, Math.max(20, room - name.length - 28));
  });
  return boundText([head, ...lines].join('\n'), MAX_ERROR_CHARS).text;
}

function cardHead({
  folder,
  message,
  checked = [],
}: {
  /** Before and after. */
  folder: [string | null, string];
  message: string;
  checked?: CheckedQuery[];
}): SettingChange[] {
  const names = { data: 'with data', empty: 'without data', failed: 'failed', unchecked: 'not checked' };
  const counts = Object.entries(names).flatMap(([state, name]) => {
    const count = checked.filter(({ result }) => result.state === state).length;
    return count > 0 ? [`${count} ${name}`] : [];
  });
  return [
    { setting: 'Folder', before: folder[0], after: folder[1] },
    ...(message ? [{ setting: 'message in the version history', before: null, after: quotedName(message) }] : []),
    ...(counts.length > 0 ? [{ setting: 'Query checks', before: null, after: counts.join(', ') }] : []),
  ];
}

function summary(action: string, checked: CheckedQuery[], update?: { uid: string; warned: boolean; undo?: boolean }) {
  const warnings: string[] = [];
  if (update?.undo) {
    warnings.push('Use Grafana version history to reverse this undo.');
  }
  if (update?.warned) {
    warnings.push('This page can run queries immediately after saving, including those that need approval.');
  }
  let successes = 0;
  for (const { kind, owner, query, result, warnOnOpen } of checked) {
    if (result.state === 'data') {
      successes++;
      continue;
    }
    const source = kind === 'panel' ? 'Panel' : kind === 'variable' ? 'Variable' : 'Annotation';
    const name = `${source} ${quoted(owner, 100)}`;
    const which = kind === 'panel' && query.refId ? `Query ${quoted(query.refId, 60)}` : 'Query';
    const outcome =
      result.state === 'empty'
        ? 'returned no data.'
        : result.state === 'failed'
          ? 'failed.'
          : 'was not checked. Review it in Technical details.';
    warnings.push(`${name} · ${which} ${outcome}${warnOnOpen ? ' ' + RUNS_ON_OPEN : ''}`);
  }
  const count = successes === 1 ? '1 query returned data' : `${successes} queries returned data`;
  return {
    text: successes ? `${action} · ${count}` : action,
    warnings,
    uid: update?.uid,
    note: update && 'People who have this dashboard open will see the change right away.',
  };
}

/** Puts the result of each check after the complete text of its query. */
function withChecks({ changes }: DashboardDiff, checked: CheckedQuery[]): SettingChange[] {
  return changes.flatMap((change, index) => {
    const checks = checked.filter((item) => item.change === index);
    return [
      change,
      ...checks.map((item) => ({
        setting: `${change.setting}: check`,
        before: null,
        after: [describeResult(item.result), ...(item.warnOnOpen ? [RUNS_ON_OPEN] : [])].join('. '),
      })),
    ];
  });
}

const LIVE_WARNING: SettingChange = {
  setting: 'other open pages',
  before: null,
  after:
    "With Grafana Live on, other open pages of this dashboard reload and run their visible panels' queries unless they have unsaved changes.",
};

const RUNS_ON_OPEN = 'Grafana runs this query when the dashboard opens or reloads.';

/** Grafana runs every query of a version that it loads, also one that the assistant may not run without an approval. */
const holdsPage = (checked: CheckedQuery[]) => checked.some(({ warnOnOpen }) => warnOnOpen);

/** The parts of a description that go into a query: its text, and the values that a variable puts there. */
const QUERY_FIELDS = ['query', 'query_object', 'series_name', 'value', 'values', 'regex'];

/** Refuses text from the tool arguments that a person cannot check in the card. */
function requireVisibleQueries(written: unknown, isQuery = false): void {
  if (typeof written === 'string' && isQuery) {
    requireVisible(written);
  } else if (typeof written === 'object' && written !== null) {
    for (const [key, item] of Object.entries(written)) {
      if (isQuery) {
        requireVisible(key);
      }
      requireVisibleQueries(item, isQuery || QUERY_FIELDS.includes(key));
    }
  }
}
