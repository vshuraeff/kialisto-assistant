import type { AgentSession } from '../agent/session';
import type {
  Conversation,
  ConversationEntry,
  ConversationFields,
  ConversationSummary,
  CreateInput,
  ErrorBody,
  UpdateInput,
} from '../contracts';
// not from the index, which would bring every part of the contracts into module.js
import { parseErrorBody } from '../contracts/errors';
import { tolerant } from '../contracts/parse';

/** Where conversations are kept. A failed call rejects with an ErrorBody. */
export interface ConversationStorage {
  list(): Promise<ConversationSummary[]>;
  load(id: string): Promise<Conversation>;
  create(input: CreateInput<ConversationFields>): Promise<Conversation>;
  update(id: string, input: UpdateInput<ConversationFields>): Promise<Conversation>;
  /** Refuses with version_conflict when the record is newer than `version`. */
  remove(id: string, version: number, mode?: 'permanent'): Promise<void>;
}

export interface Recorder {
  /** Absent until the first save that worked. */
  recordId(): string | undefined;
  archiveTarget(): Pick<ConversationSummary, 'id' | 'version'> | undefined;
  title(): string;
  /** `unsaved`: some messages exist only on this page, and no request is on its way to change that. */
  status(): 'saved' | 'saving' | 'unsaved';
  /** Why the latest request failed. Absent after one that worked. */
  problem(): ErrorBody | undefined;
  /** Saves what is new. Entries that could not be saved wait for the next change, or for `retry`. */
  save(): void;
  /** Saves everything again. A conversation whose record was changed or deleted elsewhere gets a record of its own. */
  retry(): void;
  /** For a new configuration: the server may know the user now, so the next change is saved again. */
  forgetUnknownUser(): void;
  /** Deletes the record, and nothing is saved from then on. When the request fails, saving goes on. */
  remove(getRemovalStorage?: () => ConversationStorage | undefined, permanentVersion?: number): Promise<void>;
}

const MAX_TITLE_CHARS = 80;
/** The record is no longer the one that this conversation was saved to. */
const LOST_RECORD: ReadonlySet<ErrorBody['code']> = new Set(['version_conflict', 'not_found']);
/** Repeating the request does not help with these. */
const FINAL_PROBLEMS: ReadonlySet<ErrorBody['code']> = new Set([
  'identity_missing',
  'identity_changed',
  ...LOST_RECORD,
]);

/**
 * Saves the new messages of one conversation. Record id and version live in here, so a save
 * that ends late can only reach the record it belongs to. One request runs at a time, because each one needs the
 * version that the previous one returned.
 */
export function createRecorder(
  session: AgentSession,
  opened: Conversation | undefined,
  /** Read before every request, because history can go off at any time. */
  getStorage: () => ConversationStorage | undefined,
  /** Called when the state changed. `stored` is true after a save that worked. */
  onChange: (stored: boolean) => void
): Recorder {
  let record = opened;
  let stored = session.getSnapshot().entries;
  /** Of the latest request, whether it worked or not. */
  let attempted = stored;
  let problem: ErrorBody | undefined;
  let saving = false;
  let removing = false;
  let latestSave = Promise.resolve();

  const getEntries = () => session.getSnapshot().entries;

  function title() {
    if (record) {
      return record.title;
    }
    const question = session.getSnapshot().items.find((item) => item.type === 'user')?.text ?? '';
    return Array.from(question.trim()).slice(0, MAX_TITLE_CHARS).join('');
  }

  function canSave() {
    const stopped = removing || (problem && FINAL_PROBLEMS.has(problem.code));
    return !stopped && !sameEntries(getEntries(), attempted);
  }

  async function saveNewEntries() {
    saving = true;
    try {
      for (let storage = getStorage(); storage && canSave(); storage = getStorage()) {
        const { entries, mode } = session.getSnapshot();
        attempted = entries;
        // keep the label used before the server assigned a record id, even
        // when a later snapshot replaces the first entry.
        const usageId = record?.entries[0]?.usageId ?? session.usageId;
        const fields = { title: title(), mode, entries };
        if (usageId && entries[0] && !entries[0].usageId) {
          fields.entries = [{ ...entries[0], usageId }, ...entries.slice(1)];
        }
        record = record
          ? await storage.update(record.id, { ...fields, version: record.version })
          : await storage.create({ ...fields, scope: 'user' });
        stored = entries;
        problem = undefined;
        onChange(true);
      }
    } catch (error) {
      problem = toProblem(error);
    } finally {
      saving = false;
      onChange(false);
    }
  }

  function save() {
    if (!saving && getStorage() && canSave()) {
      latestSave = saveNewEntries();
    }
  }

  return {
    recordId: () => record?.id,
    archiveTarget: () => (record?.scope === 'user' ? { id: record.id, version: record.version } : undefined),
    title,
    status() {
      if (sameEntries(getEntries(), stored)) {
        return 'saved';
      }
      return saving || removing ? 'saving' : 'unsaved';
    },
    problem: () => problem,
    save,
    retry() {
      if (removing) {
        return;
      }
      if (problem && LOST_RECORD.has(problem.code)) {
        record = undefined;
        stored = [];
      }
      problem = undefined;
      attempted = stored;
      save();
    },
    forgetUnknownUser() {
      if (problem?.code === 'identity_missing') {
        problem = undefined;
        attempted = stored;
      }
    },
    async remove(getRemovalStorage = getStorage, permanentVersion) {
      removing = true;
      // only a reversible archive can follow the latest save to a newer version
      await latestSave;
      // A newer local save invalidates only the dialog. An older recorder must yield to the refreshed list.
      const staleConfirmation = permanentVersion !== undefined && (!record || permanentVersion < record.version);
      try {
        if (permanentVersion !== undefined && permanentVersion !== record?.version) {
          throw {
            code: 'version_conflict',
            message: staleConfirmation
              ? 'This chat changed since you opened the dialog.'
              : 'The open chat is out of date. Review the refreshed list and confirm again.',
          } satisfies ErrorBody;
        }
        if (record && permanentVersion !== undefined) {
          await removeRecord(getRemovalStorage(), record.id, permanentVersion, 'permanent');
        } else if (record) {
          await removeRecord(getRemovalStorage(), record.id, record.version);
        }
      } catch (error) {
        removing = false;
        const reason = toProblem(error);
        if (!staleConfirmation && FINAL_PROBLEMS.has(reason.code)) {
          problem = reason;
        }
        if (getRemovalStorage === getStorage || getRemovalStorage()) {
          save();
        }
        throw error;
      }
    },
  };
}

/** A record that is already gone counts as deleted. */
export async function removeRecord(
  storage: ConversationStorage | undefined,
  id: string,
  version: number,
  mode?: 'permanent'
) {
  if (!storage) {
    throw { code: 'storage_unavailable', message: 'History is off.' } satisfies ErrorBody;
  }
  try {
    if (mode === 'permanent') {
      await storage.remove(id, version, mode);
    } else {
      await storage.remove(id, version);
    }
  } catch (error) {
    if (toProblem(error).code !== 'not_found') {
      throw error;
    }
  }
}

export function toProblem(error: unknown): ErrorBody {
  return tolerant(parseErrorBody)(error) ?? { code: 'internal', message: 'The request failed.' };
}

/** The agent loop replaces an entry whose content changed, under the same id, and keeps the object of any other one. */
function sameEntries(a: ConversationEntry[], b: ConversationEntry[]) {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}
