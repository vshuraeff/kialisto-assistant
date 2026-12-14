import { css } from '@emotion/css';
import React, { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { AppPluginMeta, GrafanaTheme2, KeyValue, PluginConfigPageProps } from '@grafana/data';
import { getBackendSrv, updateAppPluginSettings } from '@grafana/runtime';
import {
  Banner,
  Button,
  Combobox,
  Field,
  IconButton,
  Input,
  RadioButtonGroup,
  Spinner,
  Stack,
  Switch,
  TextArea,
  TextLink,
  useStyles2,
} from '@grafana/ui';
import { OpenAssistant } from './OpenAssistant';

import { pageIdentityHeaders } from '../assistant/viewer';
import { ProviderIcon } from '../components/ProviderIcon';
import {
  MAX_MODEL_ID_LENGTH,
  MAX_PROVIDER_TEST_MODELS,
  MAX_PROVIDER_TEST_SIZE,
  parseList,
  parseModel,
  parseProviderList,
  parseProviderTestResponse,
  toErrorBody,
  type ErrorBody,
  type Model,
  type ProviderId,
  type ProviderTestRequest,
  type ProviderTestResponse,
} from '../contracts';
import { isObject } from '../contracts/parse';
import { canChat, isIncompatible, modelName, readableModelId, sortModels } from './modelNames';
import BillingSettings from './BillingSettings';
import PriceSettings from './PriceSettings';
import {
  byProvider,
  credentialField,
  isProviderId,
  LEGACY_CREDENTIAL,
  PROVIDERS,
  readProvidersSettings,
  specOf,
  type ProviderSettings,
  type ProviderSpec,
} from './providers';

const maxChatTimeoutSeconds = 1800;
const parseModels = parseList(parseModel);

interface ProviderForm {
  enabled: boolean;
  /** The address as the field shows it. */
  endpoint: string;
  defaultModel: string;
  /** Checked IDs are included in only mode and excluded otherwise. */
  only: boolean;
  models: string[];
  inactiveModels: string[];
  contextTokens: string;
  caPEM: string;
}

interface SettingsForm {
  providers: Record<ProviderId, ProviderForm>;
  defaultProvider?: ProviderId;
  summaryModel?: { provider: ProviderId; model: string };
  chatTimeoutSeconds: string;
}

/** What a key field shows and what a save does with the stored key. */
interface KeyState {
  stored: boolean;
  /** The backend has the key but does not use it, for example after the URL was edited elsewhere. */
  unavailable: boolean;
  /** The origin of the URL changed, so the stored key would go to another server. */
  originChanged: boolean;
}

function permitsModel(form: ProviderForm, id: string) {
  return form.only ? form.models.includes(id) : !form.models.includes(id);
}

type Rejections = Map<string, 'tools' | 'missing'>;
interface ProviderRejections {
  saved?: Rejections;
  draft?: { inputs: string; rejected: Rejections };
}

type ProviderAction = 'models' | 'test';
type Check = {
  listOnly?: boolean;
  /** The tested default model ID. Key, URL and certificate edits discard this evidence. */
  toolsProven?: string;
  inconclusive?: boolean;
  keyUsed: boolean;
  response?: ProviderTestResponse;
  /** Why the allowlist of the form did not go with the check. */
  unchecked?: string;
} & ({ running: true } | { running: false; response: ProviderTestResponse } | { running: false; failure: string });

/** The models that the saved settings offer, or why they could not be read. */
type Advertised = Model[] | { problem: ErrorBody };

function confirmsTools({ testedModel, testedTools, models }: ProviderTestResponse) {
  return testedTools || models.some((row) => row.id === testedModel && row.tools === true);
}

function providerForm(spec: ProviderSpec, saved: ProviderSettings): ProviderForm {
  return {
    enabled: saved.enabled,
    endpoint: shownAddress(spec, saved.endpoint ?? spec.defaultEndpoint ?? ''),
    defaultModel: saved.defaultModel ?? '',
    only: (saved.models ?? []).length > 0,
    models: saved.models ?? saved.excludedModels ?? [],
    inactiveModels: saved.inactiveModels ?? [],
    contextTokens: saved.contextTokens ? String(saved.contextTokens) : '',
    caPEM: saved.caPEM ?? '',
  };
}

function readForm(meta: AppPluginMeta): SettingsForm {
  const { providers, defaultProvider } = readProvidersSettings(meta.jsonData);
  const summary: unknown = meta.jsonData?.summaryModel;
  return {
    providers: byProvider((id) => providerForm(specOf(id), providers[id])),
    ...(defaultProvider && { defaultProvider }),
    summaryModel:
      isObject(summary) && isProviderId(summary.provider) && typeof summary.model === 'string' && summary.model
        ? { provider: summary.provider, model: summary.model }
        : undefined,
    chatTimeoutSeconds: String(meta.jsonData?.chatTimeoutSeconds || 600),
  };
}

/** The stored keys, so that a save can see that another tab changed them. */
function storedKeys(meta: AppPluginMeta): string {
  const fields = [LEGACY_CREDENTIAL, ...PROVIDERS.map(({ id }) => credentialField(id))];
  return JSON.stringify(fields.map((field) => meta.secureJsonFields?.[field] === true));
}

/**
 * The custom provider uses the key of an earlier version until a key of its own is saved, also when the settings have
 * the provider shape and when the provider is off, as the backend does.
 */
function hasStoredKey(meta: AppPluginMeta, id: ProviderId): boolean {
  return meta.secureJsonFields?.[credentialField(id)] === true || (id === 'custom' && hasLegacyKey(meta));
}

function hasLegacyKey(meta: AppPluginMeta): boolean {
  return meta.secureJsonFields?.[LEGACY_CREDENTIAL] === true;
}

function parseEndpoint(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !value.includes('?') &&
      !value.includes('#')
    ) {
      return url;
    }
  } catch {
    // an incomplete URL is expected while editing the field.
  }
  return undefined;
}

/** The address of a provider without a fixed URL: the one entered, or else the one that the backend then uses. */
function endpointOf(spec: ProviderSpec, endpoint: string): URL | undefined {
  return parseEndpoint(endpoint.trim() || (spec.defaultEndpoint ?? ''));
}

/** The base URL of the API: the address, with the path of the API when the address has none. */
function apiBaseOf(spec: ProviderSpec, endpoint: string): URL | undefined {
  const url = endpointOf(spec, endpoint);
  return url && spec.apiPath && url.pathname === '/' ? new URL(spec.apiPath, url) : url;
}

/**
 * True for an address of this computer: localhost, 127.0.0.0/8 or ::1. URL writes an IPv6 host in brackets. A name such
 * as models.localhost is not one, because the backend looks it up in DNS like any other name.
 */
function isLoopback({ hostname }: URL): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** The address that the field shows for a saved base URL: without the path of the API that a save adds. */
function shownAddress(spec: ProviderSpec, endpoint: string): string {
  const url = parseEndpoint(endpoint);
  if (url && spec.apiPath && (url.pathname === spec.apiPath || url.pathname === `${spec.apiPath}/`)) {
    return url.origin;
  }
  return endpoint;
}

/** Where the key of a provider may go: the origin of its fixed base URL, or of the URL that was entered. */
function originOf(spec: ProviderSpec, endpoint: string): string | undefined {
  return (spec.base ? new URL(spec.base) : endpointOf(spec, endpoint))?.origin;
}

/** The host that a message about the connection names. */
function hostOf(spec: ProviderSpec, endpoint: string): string {
  return (spec.base ? new URL(spec.base) : endpointOf(spec, endpoint))?.host ?? 'the server';
}

/** A problem of the provider in plain words, with what to do about it. */
function describeProblem(spec: ProviderSpec, host: string, problem: ErrorBody, keyUsed: boolean): string {
  const reach = spec.base
    ? 'Check whether Grafana can reach this host.'
    : 'Verify the server address and network access from Grafana.';
  switch (problem.code) {
    case 'upstream_unreachable':
      return `Could not reach ${host}. ${problem.message} ${reach}`;
    case 'upstream_timeout':
      return `${host} did not answer in time. ${reach}`;
    case 'destination_denied':
      return `Grafana blocks connections to ${host}. Ask your Grafana administrator to allow this host.`;
    case 'upstream_auth_failed':
      return keyUsed
        ? `${host} rejected the API key. Verify the full key or generate a new one.`
        : `${host} requires an API key. Enter a key and try again.`;
    default:
      return problem.message;
  }
}

function checkFailure(failure: unknown): string {
  const code =
    isObject(failure) && typeof failure.status === 'number'
      ? toErrorBody(failure.status, failure.data).code
      : 'internal';
  switch (code) {
    case 'too_many_requests':
      return 'A provider check is already in progress. Wait for it to finish before trying again.';
    case 'forbidden':
      return 'Only an administrator of this organization can check a provider.';
    case 'identity_missing':
      return 'Grafana could not verify your identity. Sign in again.';
    case 'payload_too_large':
      return 'The settings are too large to check. Shorten the certificate or the list of allowed models.';
    default:
      return 'The check could not run. Try again.';
  }
}

/** Why an allowlist cannot go with a check, which takes a bounded number of ids of a bounded length. */
function allowlistProblem(models: string[]): string | undefined {
  if (models.length > MAX_PROVIDER_TEST_MODELS) {
    return `it has more than ${MAX_PROVIDER_TEST_MODELS} models`;
  }
  if (models.some((id) => Array.from(id).length > MAX_MODEL_ID_LENGTH)) {
    return `it contains a model ID longer than ${MAX_MODEL_ID_LENGTH} characters`;
  }
  return undefined;
}

function fitsCheck(request: ProviderTestRequest): boolean {
  return new TextEncoder().encode(JSON.stringify(request)).length <= MAX_PROVIDER_TEST_SIZE;
}

export default function ModelSettingsPage(props: PluginConfigPageProps<AppPluginMeta>) {
  return (
    <Stack direction="column" gap={3}>
      <OpenAssistant />
      <ModelSettingsForm {...props} />
      <PriceSettings pluginId={props.plugin.meta.id} />
      <BillingSettings meta={props.plugin.meta} />
    </Stack>
  );
}

function ModelSettingsForm({ plugin }: PluginConfigPageProps<AppPluginMeta>) {
  const [meta, setMeta] = useState(plugin.meta);
  const [form, setForm] = useState(() => readForm(meta));
  const [keys, setKeys] = useState<Partial<Record<ProviderId, string>>>({});
  const [resets, setResets] = useState<Partial<Record<ProviderId, boolean>>>({});
  const [advertised, setAdvertised] = useState<Partial<Record<ProviderId, Advertised>>>({});
  const [keysBound, setKeysBound] = useState<Partial<Record<string, boolean>>>({});
  const [checks, setChecks] = useState<Partial<Record<ProviderId, Check>>>({});
  // Editing a key and then clearing it must not erase an explicit rejection.
  const [rejections, setRejections] = useState<Partial<Record<ProviderId, ProviderRejections>>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ message: string; success: boolean }>();
  const running = useRef<Partial<Record<ProviderId, AbortController>>>({});
  const catalogs = useRef<Partial<Record<ProviderId, AbortController>>>({});
  const styles = useStyles2(getStyles);

  const saved = readForm(meta);
  const { legacy } = readProvidersSettings(meta.jsonData);
  const enabled = PROVIDERS.filter(({ id }) => form.providers[id].enabled);
  const unsaved =
    JSON.stringify(form) !== JSON.stringify(saved) ||
    Object.values(keys).some((key) => key?.trim()) ||
    Object.values(resets).some(Boolean);

  useEffect(() => {
    const abort = new AbortController();
    const resources = `/api/plugins/${meta.id}/resources/v1`;
    const options = { showErrorAlert: false, abortSignal: abort.signal };
    const settings = readProvidersSettings(meta.jsonData);
    getBackendSrv()
      .get<unknown>(`${resources}/providers`, undefined, undefined, options)
      .then((body) => {
        if (!abort.signal.aborted) {
          const { providers } = parseProviderList(body);
          setKeysBound(Object.fromEntries(providers.map(({ id, keySet }) => [id, keySet])));
        }
      })
      .catch(() => undefined);
    // the backend lists the models of enabled providers only, and of the saved settings
    const requests = catalogs.current;
    for (const { id } of PROVIDERS.filter((spec) => settings.providers[spec.id].enabled)) {
      const catalog = new AbortController();
      requests[id] = catalog;
      getBackendSrv()
        .get<unknown>(`${resources}/models?provider=${encodeURIComponent(id)}`, undefined, undefined, {
          ...options,
          abortSignal: catalog.signal,
        })
        .then((body): Advertised => parseModels(body).items)
        .catch((failure: unknown): Advertised => ({
          problem:
            isObject(failure) && typeof failure.status === 'number'
              ? toErrorBody(failure.status, failure.data)
              : { code: 'internal', message: 'Could not load the model list.' },
        }))
        .then((models) => {
          if (!catalog.signal.aborted) {
            setAdvertised((known) => ({ ...known, [id]: models }));
          }
        });
    }
    return () => {
      abort.abort();
      Object.values(requests).forEach((request) => request?.abort());
    };
  }, [meta]);

  useEffect(() => {
    const requests = running.current;
    return () => Object.values(requests).forEach((request) => request?.abort());
  }, []);

  function keyState(spec: ProviderSpec): KeyState {
    const stored = hasStoredKey(meta, spec.id);
    const originChanged =
      originOf(spec, form.providers[spec.id].endpoint) !== originOf(spec, saved.providers[spec.id].endpoint);
    return { stored, originChanged, unavailable: stored && keysBound[spec.id] === false };
  }

  /** Whether the stored key goes with a check or a save. */
  function keepsKey(spec: ProviderSpec): boolean {
    const { stored, originChanged } = keyState(spec);
    return stored && !resets[spec.id] && !originChanged;
  }

  function change(id: ProviderId, changed: Partial<ProviderForm> | null) {
    setNotice(undefined);
    setForm((current) => {
      const provider = changed
        ? { ...current.providers[id], ...changed }
        : providerForm(specOf(id), { enabled: false });
      const providers = { ...current.providers, [id]: provider };
      const isEnabled = (other: ProviderId) => providers[other].enabled;
      // the default is always one of the enabled providers
      const defaultProvider =
        current.defaultProvider && isEnabled(current.defaultProvider)
          ? current.defaultProvider
          : PROVIDERS.find((spec) => isEnabled(spec.id))?.id;
      const summaryModel = !changed && current.summaryModel?.provider === id ? undefined : current.summaryModel;
      return { ...current, providers, defaultProvider, summaryModel };
    });
  }

  function checkInputs(spec: ProviderSpec, key: string) {
    const settings = form.providers[spec.id];
    return JSON.stringify([
      key,
      !key && keepsKey(spec),
      spec.base ? undefined : apiBaseOf(spec, settings.endpoint)?.href,
      settings.caPEM.trim(),
    ]);
  }

  // Keep only the last checked draft. An edit hides its verdict until the connection matches again.
  function rejectedFor(id: ProviderId, savedConnection: boolean, inputs: string) {
    const evidence = rejections[id];
    if (savedConnection) {
      return evidence?.saved;
    }
    return evidence?.draft?.inputs === inputs ? evidence.draft.rejected : undefined;
  }

  function forgetCheck(id: ProviderId) {
    setNotice(undefined);
    running.current[id]?.abort();
    delete running.current[id];
    setChecks((current) => {
      const { [id]: _, ...rest } = current;
      return rest;
    });
  }

  function check(spec: ProviderSpec, action: ProviderAction) {
    setNotice(undefined);
    const { id } = spec;
    const settings = form.providers[id];
    const listOnly = action === 'models';
    const model = settings.defaultModel.trim();
    if (!listOnly && (!model || !permitsModel(settings, model))) {
      return;
    }
    const key = keys[id]?.trim() ?? '';
    const savedConnection = !key && sameConnection(spec);
    const keyUsed = key !== '' || keepsKey(spec);
    const endpoint = spec.base ? undefined : apiBaseOf(spec, settings.endpoint);
    const inputs = checkInputs(spec, key);
    running.current[id]?.abort();
    const stop = (reason: { failure: string }) => {
      delete running.current[id];
      setChecks((current) => ({ ...current, [id]: { running: false, keyUsed, listOnly, ...reason } }));
    };
    if (!spec.base && !endpoint) {
      stop({ failure: 'Enter the server address first.' });
      return;
    }
    if (spec.keyRequired && !keyUsed) {
      stop({ failure: 'Enter an API key first.' });
      return;
    }
    const base: ProviderTestRequest = {
      provider: id,
      ...(key && { key }),
      ...(endpoint && { endpoint: endpoint.href, caPEM: settings.caPEM.trim() }),
      ...(!listOnly && { model }),
      // the save removes the stored key, so the check goes without it
      ...(!keyUsed && keyState(spec).stored && { withoutStoredKey: true }),
    };
    // the allowlist is not saved yet, so the check names its models that can't work. One that the check cannot take
    // stays out of it whole, and the status says so
    const draft = settings.only ? settings.models : [];
    const listProblem = allowlistProblem(draft);
    const withList = draft.length > 0 && !listProblem ? { ...base, models: draft } : base;
    const request = fitsCheck(withList) ? withList : base;
    const unchecked =
      listProblem ?? (draft.length > 0 && request === base ? 'it is too large to send with the check' : undefined);
    if (!fitsCheck(request)) {
      stop({ failure: `The key or the certificate of ${spec.label} is too large to check.` });
      return;
    }
    const abort = new AbortController();
    running.current[id] = abort;
    const updateCheck = (next: Check) => {
      if (running.current[id] !== abort) {
        return;
      }
      if (!next.running) {
        delete running.current[id];
        setNotice(undefined);
      }
      // Save needs the last completed response even if this retry fails.
      setChecks((current) => ({
        ...current,
        [id]: {
          response: current[id]?.response,
          toolsProven: current[id]?.toolsProven,
          listOnly,
          ...next,
        },
      }));
    };
    updateCheck({ running: true, keyUsed });
    getBackendSrv()
      .post<unknown>(`/api/plugins/${meta.id}/resources/v1/providers/${action}`, request, {
        headers: pageIdentityHeaders(),
        showErrorAlert: false,
        abortSignal: abort.signal,
      })
      .then((body) => {
        if (running.current[id] !== abort) {
          return;
        }
        const response = parseProviderTestResponse(body);
        const tested = response.testedModel;
        // Keep saved evidence when a replacement key is tried and then cleared.
        const rejected = new Map(rejectedFor(id, savedConnection, inputs));
        const answered =
          tested && !response.chatProblem && !unchecked && request.model === tested && permitsModel(settings, tested);
        const discoverable = !response.modelsProblem || (id === 'custom' && request.model);
        const proven = answered && discoverable && confirmsTools(response);
        if (proven || (answered && rejected.get(tested) === 'missing')) {
          rejected.delete(tested);
        }
        for (const model of response.models.filter(isIncompatible)) {
          rejected.set(model.id, 'tools');
        }
        for (const model of response.incompatibleModels ?? []) {
          rejected.set(model, 'tools');
        }
        if (tested && response.chatProblem?.code === 'model_incompatible') {
          rejected.set(tested, 'tools');
        } else if (tested && response.chatProblem?.code === 'model_not_allowed' && !rejected.has(tested)) {
          rejected.set(tested, 'missing');
        }
        setRejections((current) => ({
          ...current,
          [id]: savedConnection ? { ...current[id], saved: rejected } : { ...current[id], draft: { inputs, rejected } },
        }));
        updateCheck({
          running: false,
          keyUsed,
          response,
          ...(proven ? { toolsProven: tested } : { inconclusive: !listOnly }),
          ...(tested && rejected.has(tested) && { toolsProven: undefined }),
          ...(unchecked && { unchecked }),
        });
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) {
          updateCheck({ running: false, keyUsed, failure: checkFailure(failure) });
        }
      });
  }

  function sameConnection(spec: ProviderSpec): boolean {
    const { id } = spec;
    return (
      !keys[id]?.trim() &&
      !resets[id] &&
      form.providers[id].caPEM.trim() === saved.providers[id].caPEM.trim() &&
      apiBaseOf(spec, form.providers[id].endpoint)?.href === apiBaseOf(spec, saved.providers[id].endpoint)?.href
    );
  }

  const defaults = byProvider((id) => {
    const spec = specOf(id);
    const draft = form.providers[id];
    const original = saved.providers[id];
    const same = sameConnection(spec);
    const listed = same ? advertised[id] : undefined;
    const check = checks[id];
    const rejected = rejectedFor(id, same, checkInputs(spec, keys[id]?.trim() ?? ''));
    const incompatible = new Set(rejected?.keys());
    const model = draft.defaultModel.trim();
    if (Array.isArray(listed)) {
      for (const row of listed.filter(isIncompatible)) {
        if (model !== row.id || check?.toolsProven !== model) {
          incompatible.add(row.id);
        }
      }
    }
    const unchanged = same && original.enabled && model === original.defaultModel.trim();
    let problem: string | undefined;
    if (check?.running) {
      problem = `Waiting for the check of ${spec.label} to finish.`;
    } else if (draft.only && !draft.models.length) {
      problem = `Select one or more models for ${spec.label}, or choose All models except.`;
    } else if (model && !permitsModel(draft, model)) {
      problem = draft.only
        ? `Add the default model for ${spec.label} to the selected models or choose a different default.`
        : `Remove the default model for ${spec.label} from the exclusions or choose a different default.`;
    } else if (incompatible.has(model)) {
      problem =
        rejected?.get(model) === 'missing'
          ? `Choose a different model for ${spec.label}. The provider could not find this model.`
          : `Choose a different model for ${spec.label}. This model cannot use the assistant’s tools.`;
    } else if (!unchanged && check?.toolsProven !== model) {
      if (!model) {
        problem = `Select a default model for ${spec.label} before checking it.`;
      } else if (check?.unchecked && draft.only) {
        problem = `Shorten the list of allowed models for ${spec.label} before checking it.`;
      } else if (
        check?.response?.modelsProblem &&
        !('failure' in check) &&
        !check.response.chatProblem &&
        !(id === 'custom' && check.response.testedModel)
      ) {
        switch (check.response.modelsProblem.code) {
          case 'upstream_auth_failed':
          case 'destination_denied':
            problem = describeProblem(spec, hostOf(spec, draft.endpoint), check.response.modelsProblem, check.keyUsed);
            break;
          case 'upstream_unreachable':
          case 'upstream_timeout':
            problem = `${spec.label} did not answer. Check again later.`;
            break;
          default:
            problem = `The model list for ${spec.label} could not be read. Check again later.`;
        }
      } else if (check && !check.listOnly && ('failure' in check || check.inconclusive)) {
        problem = `${spec.label} could not be checked with these settings. Press “Check again” before saving.`;
      } else {
        const target = modelName(knownModels(check, listed).find((row) => row.id === model) ?? { id: model });
        const location = draft.enabled ? `In ${spec.label},` : `Enable ${spec.label}, then`;
        problem = `${location} press “${check && !check.listOnly ? 'Check again' : 'Check'}” to test ${target} before saving.`;
      }
    }
    return { advertised: listed, incompatible, problem, savedFilter: same ? original : undefined };
  });

  const summaryChoices = enabled.flatMap(({ id, shortLabel }) => {
    const draft = form.providers[id];
    const known = knownModels(checks[id], defaults[id].advertised);
    const models = new Map(known.map((m) => [m.id, m]));
    const fallback = draft.defaultModel.trim();
    if (fallback && !models.has(fallback)) {
      models.set(fallback, { id: fallback });
    }
    return sortModels(
      Array.from(models.values()).filter(
        (m) => canChat(m) && !defaults[id].incompatible.has(m.id) && permitsModel(draft, m.id)
      )
    ).map((m) => ({
      value: id + '/' + m.id,
      label: shortLabel + ' · ' + modelName(m),
      summary: { provider: id, model: m.id },
    }));
  });
  const summaryValue = form.summaryModel ? form.summaryModel.provider + '/' + form.summaryModel.model : 'auto';
  if (form.summaryModel && !summaryChoices.some((choice) => choice.value === summaryValue)) {
    summaryChoices.push({ value: summaryValue, label: summaryValue + ' (unavailable)', summary: form.summaryModel });
  }

  function problemOf(): string | undefined {
    for (const spec of PROVIDERS) {
      const { enabled: isOn, endpoint, contextTokens, only, models, defaultModel } = form.providers[spec.id];
      const key = keys[spec.id]?.trim();
      const url = endpointOf(spec, endpoint);
      if (!spec.base && (endpoint.trim() || isOn) && !url) {
        return `Enter an HTTP or HTTPS URL for ${spec.label} without credentials, query parameters or a fragment.`;
      }
      if (contextTokens.trim() && !(Number.isSafeInteger(Number(contextTokens)) && Number(contextTokens) > 0)) {
        return `Enter a positive whole number for the ${spec.label} context window or leave it blank.`;
      }
      if (isOn && spec.keyRequired && !key && !keepsKey(spec)) {
        return `Enter an API key for ${spec.label}.`;
      }
      const newDefault = defaultModel.trim() && defaultModel.trim() !== saved.providers[spec.id].defaultModel;
      if (isOn || newDefault || (only && !models.length)) {
        const { problem } = defaults[spec.id];
        if (problem) {
          return `Settings were not saved. ${problem}`;
        }
      }
    }
    const timeout = Number(form.chatTimeoutSeconds);
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maxChatTimeoutSeconds) {
      return `Enter a time limit from 1 to ${maxChatTimeoutSeconds} seconds.`;
    }
    if (enabled.length > 0 && !enabled.some(({ id }) => id === form.defaultProvider)) {
      return 'Select an enabled provider as the default.';
    }
    if (form.summaryModel) {
      const { provider, model } = form.summaryModel;
      const draft = form.providers[provider];
      if (!draft.enabled || !permitsModel(draft, model) || defaults[provider].incompatible.has(model)) {
        return 'Choose an available summary model or select Automatic.';
      }
    }
    return undefined;
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = problemOf();
    if (problem) {
      setNotice({ message: problem, success: false });
      return;
    }
    setSaving(true);
    try {
      // the public settings reader caches, while both settings tabs replace jsonData.
      const latest = await getBackendSrv().get<AppPluginMeta>(
        `/api/plugins/${meta.id}/settings`,
        undefined,
        undefined,
        { showErrorAlert: false, validatePath: true }
      );
      if (JSON.stringify(saved) !== JSON.stringify(readForm(latest)) || storedKeys(meta) !== storedKeys(latest)) {
        for (const { id } of PROVIDERS) {
          forgetCheck(id);
        }
        setRejections({});
        setMeta(latest);
        setForm(readForm(latest));
        setKeys({});
        setResets({});
        setAdvertised({});
        setKeysBound({});
        setNotice({
          message: 'The saved model settings changed. Review the current values and apply your edits again.',
          success: false,
        });
        return;
      }
      const secureJsonData: KeyValue<string> = {};
      const providers = byProvider((id): ProviderSettings => {
        const spec = specOf(id);
        const {
          enabled: isOn,
          endpoint,
          defaultModel,
          models,
          inactiveModels,
          contextTokens,
          caPEM,
        } = form.providers[id];
        const url = spec.base ? undefined : apiBaseOf(spec, endpoint);
        const key = keys[id]?.trim();
        const origin = originOf(spec, endpoint);
        const { stored, originChanged } = keyState(spec);
        const replaced = key && origin;
        if (replaced) {
          secureJsonData[credentialField(id)] = JSON.stringify({ origin, key });
        } else if (stored && (resets[id] || originChanged)) {
          secureJsonData[credentialField(id)] = '';
        }
        // the backend would go back to the key of the earlier version
        if (id === 'custom' && hasLegacyKey(meta) && (replaced || (stored && (resets[id] || originChanged)))) {
          secureJsonData[LEGACY_CREDENTIAL] = '';
        }
        if (resets[id] && !isOn && !key) {
          return { enabled: false };
        }
        return {
          enabled: isOn,
          ...(url && { endpoint: url.href }),
          ...(defaultModel.trim() && { defaultModel: defaultModel.trim() }),
          ...(models.length > 0 && (form.providers[id].only ? { models } : { excludedModels: models })),
          ...(inactiveModels.length > 0 && { inactiveModels }),
          ...(contextTokens.trim() && { contextTokens: Number(contextTokens), contextConfigured: true }),
          ...(!spec.base && caPEM.trim() && { caPEM: caPEM.trim() }),
        };
      });
      const jsonData: KeyValue = {
        ...latest.jsonData,
        providers,
        chatTimeoutSeconds: Number(form.chatTimeoutSeconds),
      };
      if (resets.custom) {
        delete jsonData.modelEndpoint;
        delete jsonData.defaultModel;
        delete jsonData.contextTokens;
        delete jsonData.modelCAPEM;
      }
      if (form.defaultProvider && providers[form.defaultProvider].enabled) {
        jsonData.defaultProvider = form.defaultProvider;
      } else {
        delete jsonData.defaultProvider;
      }
      if (form.summaryModel) {
        jsonData.summaryModel = form.summaryModel;
      } else {
        delete jsonData.summaryModel;
      }
      const data: Partial<AppPluginMeta> = { enabled: latest.enabled ?? false, jsonData };
      if (Object.keys(secureJsonData).length > 0) {
        data.secureJsonData = secureJsonData;
      }
      const updated = await updateAppPluginSettings(meta.id, data);
      for (const { id } of PROVIDERS) {
        forgetCheck(id);
      }
      setRejections({});
      setMeta(updated);
      setForm(readForm(updated));
      setKeys({});
      setResets({});
      setAdvertised({});
      setKeysBound({});
      setNotice({ message: 'Model settings saved.', success: true });
    } catch {
      setNotice({ message: 'Grafana could not save the model settings.', success: false });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <fieldset disabled={saving} className={styles.page}>
        {legacy && enabled.length > 0 && (
          <Banner variant="info" title="These settings come from an earlier version.">
            Your existing model server appears under the custom provider. Save to migrate its settings.
          </Banner>
        )}
        {PROVIDERS.map((spec) => (
          <ProviderCard
            key={spec.id}
            spec={spec}
            form={form.providers[spec.id]}
            isDefault={form.defaultProvider === spec.id}
            onChange={(changed) => {
              if (
                changed.endpoint !== undefined ||
                changed.caPEM !== undefined ||
                (changed.enabled === false && running.current[spec.id])
              ) {
                forgetCheck(spec.id);
              }
              change(spec.id, changed);
            }}
            apiKey={keys[spec.id] ?? ''}
            onKey={(key) => {
              forgetCheck(spec.id);
              setKeys({ ...keys, [spec.id]: key });
            }}
            keyState={keyState(spec)}
            reset={resets[spec.id] === true}
            onReset={() => {
              forgetCheck(spec.id);
              catalogs.current[spec.id]?.abort();
              setAdvertised((current) => ({ ...current, [spec.id]: undefined }));
              setResets({ ...resets, [spec.id]: true });
              setKeys({ ...keys, [spec.id]: '' });
              setRejections((current) => ({ ...current, [spec.id]: undefined }));
              change(spec.id, null);
            }}
            {...defaults[spec.id]}
            check={checks[spec.id]}
            onCheck={(action) => check(spec, action)}
          />
        ))}
        <Field
          label="Default provider"
          description="Choose an enabled provider to use unless the user selects another one in chat."
        >
          {enabled.length > 0 ? (
            <Combobox
              aria-label="Default provider"
              options={enabled.map(({ id, label }) => ({ value: id, label }))}
              value={form.defaultProvider ?? null}
              onChange={({ value }) => {
                setNotice(undefined);
                setForm({ ...form, defaultProvider: value });
              }}
            />
          ) : (
            <span className={styles.note}>Enable at least one provider to start using the assistant.</span>
          )}
        </Field>
        <Field
          label="Summary model"
          description="This model receives excerpts from archived chats to generate summaries. Chat owners and organization admins can view the title and summary. Automatic prioritizes local Ollama, then the model with the lowest catalog price."
        >
          <Combobox
            aria-label="Summary model"
            options={[{ value: 'auto', label: 'Automatic' }, ...summaryChoices]}
            value={summaryValue}
            onChange={({ value }) => {
              setNotice(undefined);
              setForm({ ...form, summaryModel: summaryChoices.find((choice) => choice.value === value)?.summary });
            }}
          />
        </Field>
        <Field label="Response timeout (seconds)" description="Applies to all providers.">
          <Input
            type="number"
            min={1}
            max={maxChatTimeoutSeconds}
            required
            width={20}
            value={form.chatTimeoutSeconds}
            onChange={(event) => {
              setNotice(undefined);
              setForm({ ...form, chatTimeoutSeconds: event.currentTarget.value });
            }}
          />
        </Field>
        <div className={styles.saveBar} role="group" aria-label="Save changes">
          <Button type="submit" disabled={saving}>
            {saving ? 'Saving…' : 'Save model settings'}
          </Button>
          {!saving &&
            (notice ? (
              <span
                role={notice.success ? 'status' : 'alert'}
                className={notice.success ? styles.success : styles.problem}
              >
                {notice.message}
              </span>
            ) : (
              unsaved && <span className={styles.note}>You have unsaved changes.</span>
            ))}
        </div>
      </fieldset>
    </form>
  );
}

interface CardProps {
  spec: ProviderSpec;
  form: ProviderForm;
  isDefault: boolean;
  onChange: (changed: Partial<ProviderForm>) => void;
  apiKey: string;
  onKey: (key: string) => void;
  keyState: KeyState;
  reset: boolean;
  onReset: () => void;
  /** The models that the saved settings offer. Absent until they were read or when the provider was off. */
  advertised?: Advertised;
  savedFilter?: ProviderForm;
  incompatible: Set<string>;
  problem?: string;
  check?: Check;
  onCheck: (action: ProviderAction) => void;
}

/** What the header of a card says about the provider: whether it is on, the default, and whether a key is stored. */
function statusOf({ spec, form, isDefault, keyState, apiKey, reset }: CardProps): string {
  if (reset && !form.enabled) {
    return 'Off · Reset pending';
  }
  const { unavailable } = keyState;
  const stored = keyState.stored && !reset;
  const state = !form.enabled ? 'Off' : isDefault ? 'On · default' : 'On';
  if (apiKey.trim()) {
    return `${state} · Unsaved key`;
  }
  // a provider that works without a key has none to report when it has none
  const key = stored ? (unavailable ? 'Key unavailable' : 'Key set') : spec.keyRequired ? 'No key' : undefined;
  return key ? `${state} · ${key}` : state;
}

/** The models that a check found, or else those of the saved settings. */
function knownModels(check: Check | undefined, advertised: Advertised | undefined): Model[] {
  if (check?.response && !check.response.modelsProblem) {
    return check.response.models;
  }
  return Array.isArray(advertised) ? advertised : [];
}

/** A provider with its switch in the header. Only an enabled provider shows its settings. */
function ProviderCard(props: CardProps) {
  const { spec, form, onChange, apiKey, onKey, keyState, reset, onReset, advertised, check } = props;
  const { onCheck } = props;
  const styles = useStyles2(getStyles);
  const titleId = useId();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  // A click on a provider action should run only that action, without a preceding blur request.
  function keepKeyFocus(event: React.MouseEvent) {
    if (document.activeElement === keyInput.current) {
      event.preventDefault();
    }
  }
  const { stored, unavailable, originChanged } = keyState;
  const known = knownModels(check, advertised);
  const { incompatible, problem } = props;
  const choices = sortModels(known.filter((row) => canChat(row) && !incompatible.has(row.id)));
  const incompatibleDefault = incompatible.has(form.defaultModel);
  const tested = check?.response?.testedModel;
  const model = form.defaultModel.trim();
  const differentModel = Boolean(tested && tested !== model);
  const endpoint = apiBaseOf(spec, form.endpoint);
  const insecure = apiKey.trim() && endpoint?.protocol === 'http:' && !isLoopback(endpoint);
  const host = hostOf(spec, form.endpoint);
  const keyNote =
    stored && !reset && !originChanged && !unavailable
      ? 'Leave blank to keep the saved API key. Enter a new key to replace it.'
      : insecure
        ? 'Use Refresh models to load the list.'
        : 'Models load when you leave this field. No test message is sent.';
  const listProblem = !Array.isArray(advertised) && advertised ? advertised.problem : undefined;
  const modelNote =
    choices.length > 0
      ? 'Users can select another available model in chat.'
      : known.length > 0
        ? 'This provider has no compatible models.'
        : 'Refresh the model list or enter an exact model ID.';
  const warning =
    incompatibleDefault && !check?.running
      ? 'The selected model is incompatible with the assistant. Select another model or check again.'
      : spec.keyRequired && !stored && !apiKey && !check
        ? undefined
        : problem;

  return (
    <section role="group" aria-labelledby={titleId} className={styles.card}>
      <div className={styles.header}>
        <h3 id={titleId} className={styles.title}>
          <ProviderIcon provider={spec.id} size="md" />
          {spec.label}
        </h3>
        <span className={styles.status}>{statusOf(props)}</span>
        <Switch
          aria-label={`Enable ${spec.label}`}
          value={form.enabled}
          onChange={() => onChange({ enabled: !form.enabled })}
        />
      </div>
      {form.enabled && (
        <div className={styles.body}>
          <p className={styles.note}>
            {spec.description}
            {spec.keyPage && (
              <>
                {' '}
                <TextLink href={spec.keyPage.href} external inline>
                  Get a key
                </TextLink>
              </>
            )}
          </p>
          {!spec.base && (
            <Field
              label="Server address"
              description={
                spec.apiPath
                  ? 'Enter the URL of your Ollama server.'
                  : 'Enter the base URL of the OpenAI-compatible API, such as https://llm.example.com/v1.'
              }
            >
              <Input
                value={form.endpoint}
                placeholder={spec.defaultEndpoint}
                onChange={(event) => onChange({ endpoint: event.currentTarget.value })}
              />
            </Field>
          )}
          <Field label={spec.keyRequired ? 'API key' : 'API key (optional)'} description={keyNote}>
            <Stack direction="row" alignItems="center" gap={1}>
              <Input
                ref={keyInput}
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(event) => onKey(event.currentTarget.value)}
                onBlur={() => {
                  if (apiKey.trim() && (spec.base || endpoint) && !insecure && !check) {
                    onCheck('models');
                  }
                }}
              />
              <Button
                type="button"
                variant={differentModel && problem ? 'primary' : 'secondary'}
                disabled={check?.running || !model || !permitsModel(form, model)}
                onMouseDown={keepKeyFocus}
                onClick={() => onCheck('test')}
              >
                {check && !check.listOnly ? 'Check again' : 'Check'}
              </Button>
            </Stack>
          </Field>
          {insecure && (
            <p className={styles.problem}>
              This server uses unencrypted HTTP. Loading models or checking the default model will send the API key over
              this connection.
            </p>
          )}
          {stored && !reset && originChanged && (
            <Banner variant="warning" title="The saved key will be removed when you save.">
              The server has changed. Enter an API key if the new server requires one.
            </Banner>
          )}
          {unavailable && !originChanged && !reset && (
            <Banner variant="warning" title="The saved key cannot be used for this provider.">
              The key belongs to a different server. Replace or remove it.
            </Banner>
          )}
          <Field label="Default model" description={warning ?? modelNote}>
            <Stack direction="row" alignItems="center" gap={1}>
              <div className={styles.modelChoice}>
                <ModelChoice
                  value={form.defaultModel}
                  choices={choices.filter((row) => permitsModel(form, row.id))}
                  onChange={(defaultModel) => onChange({ defaultModel })}
                />
              </div>
              <IconButton
                type="button"
                name="sync"
                aria-label="Refresh models"
                tooltip="Refresh models"
                disabled={check?.running}
                onMouseDown={keepKeyFocus}
                onClick={() => onCheck('models')}
              />
            </Stack>
          </Field>
          {model && (
            <p className={styles.note}>Check sends a test request to {model}. Your provider may charge for it.</p>
          )}
          {check && (
            <CheckStatus
              differentModel={differentModel}
              spec={spec}
              host={host}
              check={check}
              allowed={form.only ? form.models : []}
            />
          )}
          {incompatibleDefault && (
            <Button type="button" variant="secondary" size="sm" onClick={() => onChange({ defaultModel: '' })}>
              Clear saved model
            </Button>
          )}
          {listProblem && (
            <p className={styles.problem}>
              Could not load models using the saved settings. {describeProblem(spec, host, listProblem, stored)}
            </p>
          )}
          <Button
            type="button"
            variant="secondary"
            fill="text"
            icon={advancedOpen ? 'angle-down' : 'angle-right'}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen(!advancedOpen)}
          >
            Advanced settings
          </Button>
          {advancedOpen && (
            <div className={styles.advanced}>
              {props.savedFilter?.only && !check?.response && (
                <p className={styles.note}>Use Refresh models next to Default model to load the full catalog.</p>
              )}
              <AllowedModels
                form={form}
                choices={choices}
                savedIds={props.savedFilter ? [...props.savedFilter.models, ...props.savedFilter.inactiveModels] : []}
                incompatible={incompatible}
                onChange={onChange}
              />
              <Field
                label="Context window (tokens)"
                description="Leave blank to detect the context window automatically."
              >
                <Input
                  type="number"
                  width={20}
                  value={form.contextTokens}
                  onChange={(event) => onChange({ contextTokens: event.currentTarget.value })}
                />
              </Field>
              {!spec.base && (
                <Field
                  label="Private CA certificate"
                  description="If the server uses a private certificate authority, paste its CA certificate in PEM format."
                >
                  <TextArea
                    rows={3}
                    value={form.caPEM}
                    onChange={(event) => onChange({ caPEM: event.currentTarget.value })}
                  />
                </Field>
              )}
            </div>
          )}
          <Stack justifyContent="flex-end">
            <Button
              type="button"
              variant="destructive"
              icon="history"
              onMouseDown={keepKeyFocus}
              onClick={() => {
                setAdvancedOpen(false);
                onReset();
              }}
            >
              Reset
            </Button>
          </Stack>
        </div>
      )}
    </section>
  );
}

interface CheckStatusProps {
  differentModel: boolean;
  spec: ProviderSpec;
  host: string;
  check: Check;
  /** The allowlist of the form now, which may have changed since the check. */
  allowed: readonly string[];
}

/** What a check found, in plain words. */
function CheckStatus({ spec, host, check, allowed, differentModel }: CheckStatusProps) {
  const styles = useStyles2(getStyles);
  if (check.running) {
    return (
      <p role="status" className={styles.note}>
        <Spinner inline />{' '}
        {check.listOnly ? 'Loading models…' : check.keyUsed ? 'Checking API key…' : 'Testing connection…'}
      </p>
    );
  }
  if ('failure' in check) {
    return (
      <p role="status" className={styles.problem}>
        {check.failure}
      </p>
    );
  }
  const { response, keyUsed } = check;
  const describe = (problem: ErrorBody) => describeProblem(spec, host, problem, keyUsed);
  const works = keyUsed ? 'API key verified.' : 'Connection successful.';
  const count = response.models.filter(canChat).length;
  const models = response.modelsProblem ? '' : ` ${count === 1 ? '1 model' : `${count} models`} available.`;
  if (check.listOnly) {
    return (
      <p role="status" className={response.modelsProblem ? styles.problem : styles.note}>
        {response.modelsProblem ? describe(response.modelsProblem) : models}
      </p>
    );
  }
  const tested = response.testedModel;
  const testedName = tested ? modelName(response.models.find(({ id }) => id === tested) ?? { id: tested }) : undefined;
  const lines: string[] = [];
  let tone: 'success' | 'warning' | 'error' = 'error';
  if (testedName && !response.chatProblem && !differentModel) {
    const confirmed = confirmsTools(response);
    tone = response.modelsProblem || !confirmed ? 'warning' : 'success';
    const time = response.latencyMs ?? 0;
    lines.push(
      response.reply
        ? `${works}${models} Test reply from ${testedName} in ${time} ms: "${response.reply}"`
        : `${works}${models} Tested ${testedName} in ${time} ms.`
    );
    lines.push(
      confirmed ? 'Tool support confirmed.' : 'Check could not confirm tool support. Try again or choose another model.'
    );
    if (response.modelsProblem) {
      lines.push(`The list of models could not be read: ${describe(response.modelsProblem)}`);
    }
  } else if (!response.modelsProblem) {
    tone = count > 0 ? 'warning' : 'error';
    lines.push(
      count > 0 || (differentModel && !response.chatProblem)
        ? `${works}${models}`
        : 'The provider returned no chat models.'
    );
    if (testedName && response.chatProblem) {
      lines.push(`The test chat with ${testedName} failed: ${describe(response.chatProblem)}`);
    }
  } else {
    lines.push(describe(response.modelsProblem));
    if (response.chatProblem && response.chatProblem.message !== response.modelsProblem.message) {
      lines.push(describe(response.chatProblem));
    }
  }
  // a model removed from the allowlist since the check is no longer named
  const unavailable = (response.incompatibleModels ?? []).filter((id) => allowed.includes(id));
  if (unavailable.length > 0) {
    tone = tone === 'success' ? 'warning' : tone;
    lines.push(`Incompatible models in the selection: ${unavailable.join(', ')}.`);
  }
  if (check.unchecked) {
    tone = tone === 'success' ? 'warning' : tone;
    lines.push(`The model list was skipped because ${check.unchecked}.`);
  }
  return (
    <div
      role="status"
      className={tone === 'success' ? styles.success : tone === 'warning' ? styles.warning : styles.problem}
    >
      {lines.map((line) => (
        <p key={line} className={styles.line}>
          {line}
        </p>
      ))}
    </div>
  );
}

interface ModelChoiceProps {
  value: string;
  choices: Model[];
  onChange: (value: string) => void;
}

/** The models that can chat, by name, with the id in small text. A saved id that the list lacks stays an option. */
function ModelChoice({ value, choices, onChange }: ModelChoiceProps) {
  const options = choices.map((model) => ({ value: model.id, label: modelName(model), description: model.id }));
  if (value && !choices.some(({ id }) => id === value)) {
    options.unshift({ value, label: readableModelId(value), description: value });
  }
  return (
    <Combobox
      aria-label="Default model"
      placeholder={choices.length > 0 ? 'Choose a model' : 'No models yet'}
      options={options}
      value={value || null}
      isClearable
      createCustomValue
      customValueDescription="Use exact model ID"
      onChange={(option) => onChange(option?.value.trim() ?? '')}
    />
  );
}

interface AllowedModelsProps {
  form: ProviderForm;
  choices: Model[];
  savedIds: string[];
  incompatible: ReadonlySet<string>;
  onChange: (changed: Partial<ProviderForm>) => void;
}

function AllowedModels({
  form: { only, models, inactiveModels },
  choices,
  savedIds,
  incompatible,
  onChange,
}: AllowedModelsProps) {
  const styles = useStyles2(getStyles);
  const [query, setQuery] = useState('');
  const [typed, setTyped] = useState('');
  const selected = new Set(models);
  const unavailable = (only && incompatible.has(typed.trim())) || selected.has(typed.trim());
  // The chat catalog omits exclusions. Keep saved rows first and stable as users edit them.
  const listed = new Map<string, Model>(savedIds.map((id) => [id, { id }]));
  for (const model of choices) {
    listed.set(model.id, model);
  }
  for (const id of [...models, ...inactiveModels]) {
    if (!listed.has(id)) {
      listed.set(id, { id });
    }
  }
  const words = query.trim().toLowerCase();
  const shown = Array.from(listed.values()).filter(
    (model) => !words || `${modelName(model)} ${model.id}`.toLowerCase().includes(words)
  );
  const toggle = (id: string) =>
    onChange({ models: selected.has(id) ? models.filter((model) => model !== id) : [...models, id] });
  const add = () => {
    const id = typed.trim();
    if (id && !unavailable) {
      onChange({ models: [...models, id] });
    }
    setTyped('');
  };
  return (
    <Field label="Models available in chat">
      <Stack direction="column" gap={1}>
        <RadioButtonGroup
          options={[
            { label: 'All models except', value: 'except' },
            { label: 'Only selected models', value: 'only' },
          ]}
          value={only ? 'only' : 'except'}
          onChange={(value) => {
            setQuery('');
            setTyped('');
            if ((value === 'only') !== only) {
              onChange({ only: !only, models: inactiveModels, inactiveModels: models });
            }
          }}
        />
        <Stack justifyContent="space-between" alignItems="center">
          <span className={styles.note}>
            {only ? 'Select the models users can choose in chat.' : 'Select the models to hide from chat.'}
          </span>
          <span>
            {models.length} {only ? 'selected' : 'excluded'}
          </span>
        </Stack>
        <Input
          aria-label="Search models"
          placeholder="Search models"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <div
          key={`${only}-${query}`}
          className={styles.checklist}
          role="group"
          aria-label={only ? 'Allowed models' : 'Excluded models'}
        >
          {shown.map((model) => (
            <label key={model.id} className={styles.modelRow}>
              <input type="checkbox" checked={selected.has(model.id)} onChange={() => toggle(model.id)} />
              <span>
                <span>{modelName(model)}</span>
                <small className={styles.modelId}>{model.id}</small>
                {incompatible.has(model.id) && (
                  <small className={styles.problem}>Incompatible with the assistant</small>
                )}
              </span>
            </label>
          ))}
          {!shown.length && (
            <div className={styles.emptyModels}>
              {words ? 'No matching models.' : 'Refresh the model list or add a model ID below.'}
            </div>
          )}
        </div>
        <Stack direction="row" gap={1}>
          <Input
            aria-label="Add model ID"
            placeholder="Model ID"
            value={typed}
            onChange={(event) => setTyped(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                add();
              }
            }}
          />
          <Button type="button" variant="secondary" disabled={!typed.trim() || unavailable} onClick={add}>
            Add
          </Button>
        </Stack>
      </Stack>
    </Field>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  page: css({ border: 0, padding: 0, margin: 0, maxWidth: 640 }),
  saveBar: css({
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: theme.spacing(1, 2),
    padding: theme.spacing(1.5, 0),
    background: theme.colors.background.primary,
    borderTop: `1px solid ${theme.colors.border.weak}`,
    '& > span': { flex: '1 1 240px', margin: 0, overflowWrap: 'anywhere' },
  }),
  modelChoice: css({ flex: 1, minWidth: 0 }),
  card: css({
    marginBottom: theme.spacing(2),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.primary,
  }),
  header: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(1.5, 2),
  }),
  title: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flex: 1,
    margin: 0,
    fontSize: theme.typography.h5.fontSize,
  }),
  status: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  body: css({
    padding: theme.spacing(2),
    borderTop: `1px solid ${theme.colors.border.weak}`,
  }),
  note: css({ color: theme.colors.text.secondary }),
  success: css({ color: theme.colors.success.text, marginBottom: theme.spacing(2) }),
  warning: css({ color: theme.colors.warning.text, marginBottom: theme.spacing(2) }),
  problem: css({ color: theme.colors.error.text, marginBottom: theme.spacing(2) }),
  line: css({ margin: 0, overflowWrap: 'anywhere' }),
  advanced: css({ marginTop: theme.spacing(1), paddingLeft: theme.spacing(2) }),
  checklist: css({
    maxHeight: 300,
    overflowY: 'auto',
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  modelRow: css({
    display: 'grid',
    gridTemplateColumns: '16px minmax(0, 1fr)',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    padding: theme.spacing(1, 1.5),
    margin: 0,
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    textAlign: 'left',
    '& + &': { borderTop: `1px solid ${theme.colors.border.weak}` },
    '&:hover, &:focus-within': { background: theme.colors.action.hover },
    input: { margin: 0, width: 16, height: 16, accentColor: theme.colors.primary.main, cursor: 'pointer' },
  }),
  modelId: css({ display: 'block', color: theme.colors.text.secondary }),
  emptyModels: css({ padding: theme.spacing(1.5), color: theme.colors.text.secondary }),
});
