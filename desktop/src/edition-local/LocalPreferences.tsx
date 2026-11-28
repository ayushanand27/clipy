import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-shell";
import { Icon, InlineSelect, Notice, SectionTitle, SettingRow } from "../components/recorder/ui";
import { LOCAL_PROJECT_URL } from "../lib/edition";
import { useLanguageChoice } from "../lib/i18n";
import { useDesktopT, type DesktopT } from "../lib/messages";
import { deviceName, isWindows } from "../lib/platform";
import { formatBytes } from "../vendor/i18n/format";
import { downloadCanCancel, downloadRunning, progressAfterEvent, progressAfterRejection } from "./modelDownload";
import {
  cancelLocalModelDownload,
  downloadLocalModel,
  getLocalSettings,
  localModelStatus,
  onLocalModelProgress,
  saveLocalSettings,
  type KeyUpdate,
  type LocalModelId,
  type LocalModelProgressDto,
  type LocalModelStatusDto,
  type LocalSettingsDto,
  type ModelPreset,
  type TranscriptionKind,
} from "./settings-api";

/**
 * Settings → Preferences in the local edition, in place of the official
 * app's account, library, updates and sign-in rows: who picks spoken cues,
 * how recordings are transcribed, and where this build comes from.
 *
 * API keys are typed into password fields, sent once to Rust and never read
 * back: after a save the field shows "Saved" with a Replace button.
 *
 * Words come from the `local.settings` messages; product names (OpenAI,
 * Groq...) stay as they are in every language.
 */

const FULL_CLIPY_URL = "https://clipy.online/download";

type ProviderPreset = {
  value: ModelPreset;
  /** Needs a key to run. */
  key: "required" | "optional" | "none";
  /** Shown as the model field's placeholder; empty means the user must type one. */
  defaultModel: string;
  /** Shown as the URL field's placeholder; empty means the user must type one. */
  defaultUrl: string;
  /** The URL field is offered (always for custom, to point at another host for the rest). */
  url: boolean;
} & ({ /** A product name. */ name: string } | { /** A message key, for the presets that are words. */ labelKey: string });

// Same presets and defaults as the CLI (packages/config/src/presets.ts),
// so the app and `clipy-local` agree.
const PROVIDERS: ProviderPreset[] = [
  { value: "none", labelKey: "local.settings.moments.rulesOnly", key: "none", defaultModel: "", defaultUrl: "", url: false },
  { value: "openrouter", name: "OpenRouter", key: "required", defaultModel: "google/gemini-3.1-flash-lite", defaultUrl: "https://openrouter.ai/api/v1", url: false },
  { value: "openai", name: "OpenAI", key: "required", defaultModel: "gpt-4.1-mini", defaultUrl: "https://api.openai.com/v1", url: false },
  { value: "gemini", name: "Gemini", key: "required", defaultModel: "gemini-2.5-flash", defaultUrl: "https://generativelanguage.googleapis.com/v1beta/openai", url: false },
  { value: "groq", name: "Groq", key: "required", defaultModel: "llama-3.3-70b-versatile", defaultUrl: "https://api.groq.com/openai/v1", url: false },
  { value: "mistral", name: "Mistral", key: "required", defaultModel: "mistral-small-latest", defaultUrl: "https://api.mistral.ai/v1", url: false },
  { value: "ollama", name: "Ollama", key: "none", defaultModel: "", defaultUrl: "http://127.0.0.1:11434/v1", url: true },
  { value: "lmstudio", name: "LM Studio", key: "none", defaultModel: "", defaultUrl: "http://127.0.0.1:1234/v1", url: true },
  { value: "custom", labelKey: "local.settings.moments.customUrl", key: "optional", defaultModel: "", defaultUrl: "", url: true },
];

function presetLabel(preset: ProviderPreset, t: DesktopT): string {
  return "name" in preset ? preset.name : t(preset.labelKey);
}

/** The transcription picker's value: a kind, or a downloadable model. */
type TranscriptionChoice = Exclude<TranscriptionKind, "local"> | `local:${LocalModelId}`;

interface TranscriptionOption {
  value: TranscriptionChoice;
  /** Message key; the keyed ones get `provider` as a value. */
  labelKey: string;
  /** Name in the privacy line and key field; empty for on-device choices. */
  provider: string;
}

const MAC_TRANSCRIPTION: TranscriptionOption[] = [
  { value: "apple", labelKey: "local.settings.transcription.appleSpeech", provider: "" },
];

const YOUR_KEY = "local.settings.transcription.yourKey";

const WINDOWS_TRANSCRIPTION: TranscriptionOption[] = [
  { value: "local:english-fast", labelKey: "local.settings.transcription.englishFast", provider: "" },
  { value: "local:multilingual", labelKey: "local.settings.transcription.multilingual", provider: "" },
  { value: "openai", labelKey: YOUR_KEY, provider: "OpenAI" },
  { value: "groq", labelKey: YOUR_KEY, provider: "Groq" },
  { value: "deepgram", labelKey: YOUR_KEY, provider: "Deepgram" },
  { value: "assemblyai", labelKey: YOUR_KEY, provider: "AssemblyAI" },
  { value: "elevenlabs", labelKey: YOUR_KEY, provider: "ElevenLabs" },
  { value: "gemini", labelKey: YOUR_KEY, provider: "Gemini" },
];

const TRANSCRIPTION_OPTIONS = isWindows ? WINDOWS_TRANSCRIPTION : MAC_TRANSCRIPTION;

function transcriptionLabel(option: TranscriptionOption, t: DesktopT): string {
  return t(option.labelKey, { provider: option.provider });
}

function choiceOf(settings: LocalSettingsDto["transcription"]): TranscriptionChoice {
  if (settings.kind === "local") return `local:${settings.localModel ?? "english-fast"}`;
  return settings.kind;
}

function splitChoice(choice: TranscriptionChoice): { kind: TranscriptionKind; localModel: LocalModelId | null } {
  if (choice.startsWith("local:")) return { kind: "local", localModel: choice.slice("local:".length) as LocalModelId };
  return { kind: choice as TranscriptionKind, localModel: null };
}

function keyUpdate(draft: string, replacing: boolean): KeyUpdate {
  const value = draft.trim();
  if (value) return { action: "set", value };
  return replacing ? { action: "clear" } : { action: "keep" };
}

const FIELD =
  "w-full rounded-xl bg-row px-3 py-2 text-[14px] text-ink-text placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-flash-500/50";
const SMALL_BUTTON =
  "rounded-lg bg-row px-2.5 py-1 text-[12px] font-medium text-ink-text hover:bg-row-hover disabled:opacity-50";
const SAVE_BUTTON =
  "rounded-lg bg-flash-500 px-3 py-1.5 text-[13px] font-semibold text-white transition-colors hover:bg-flash-600 disabled:opacity-50";

/** A key field that never shows a stored key: "Saved" plus Replace and Remove. */
function KeyField({
  label,
  hasKey,
  draft,
  replacing,
  onDraft,
  onReplace,
  optional,
}: {
  label: string;
  hasKey: boolean;
  draft: string;
  replacing: boolean;
  onDraft: (value: string) => void;
  onReplace: (replacing: boolean) => void;
  optional?: boolean;
}) {
  const t = useDesktopT();
  if (hasKey && !replacing) {
    return (
      <div className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] text-ink-secondary">
          <Icon name="check" size={14} className="shrink-0 text-status-ok" />
          {t("local.settings.key.saved", { label })}
        </span>
        <button type="button" className={SMALL_BUTTON} aria-label={t("local.settings.key.replaceLabel", { label })} onClick={() => onReplace(true)}>
          {t("local.settings.key.replace")}
        </button>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        placeholder={optional ? t("local.settings.key.optional", { label }) : label}
        value={draft}
        onChange={(event) => onDraft(event.target.value)}
        className={FIELD}
      />
      {hasKey && (
        <div className="flex items-center gap-3 text-[12px]">
          <button type="button" className="font-medium text-sheet-link hover:underline" onClick={() => { onDraft(""); onReplace(false); }}>
            {t("local.settings.key.keepSaved")}
          </button>
          <span className="text-ink-secondary">{t("local.settings.key.removeHint")}</span>
        </div>
      )}
    </div>
  );
}

type SaveMessage = { tone: "ok" | "error"; text: string } | null;

/**
 * The Save button and what the last save said. The status region is always
 * there, so a screen reader announces "Saved…" when it appears (a live region
 * added together with its text is often not read). An error is an alert.
 */
function SaveRow({ message, saving, disabled, label, onSave }: { message: SaveMessage; saving: boolean; disabled?: boolean; label: string; onSave: () => void }) {
  const t = useDesktopT();
  const text = "min-w-0 flex-1 text-[12px] leading-snug";
  return (
    <div className="flex items-center justify-end gap-3">
      <span role="status" className={message?.tone === "ok" ? `${text} text-status-ok` : "sr-only"}>
        {message?.tone === "ok" ? message.text : ""}
      </span>
      {message?.tone === "error" && (
        <span role="alert" className={`${text} text-status-error`}>
          {message.text}
        </span>
      )}
      {/* Two Save buttons share this screen, so each names what it saves. */}
      <button type="button" className={SAVE_BUTTON} aria-label={saving ? undefined : label} disabled={saving || disabled} onClick={onSave}>
        {saving ? t("local.settings.saving") : t("local.settings.save")}
      </button>
    </div>
  );
}

function ModelProviderSection({ settings, onSaved }: { settings: LocalSettingsDto; onSaved: (next: LocalSettingsDto) => void }) {
  const t = useDesktopT();
  const stored = settings.model;
  const [preset, setPreset] = useState<ModelPreset>(stored.preset);
  const [model, setModel] = useState(stored.model ?? "");
  const [baseUrl, setBaseUrl] = useState(stored.baseUrl ?? "");
  const [keyDraft, setKeyDraft] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<SaveMessage>(null);
  const info = PROVIDERS.find((p) => p.value === preset) ?? PROVIDERS[0];
  // A stored key belongs to the stored provider; a newly picked one starts empty.
  const hasKey = stored.hasApiKey && preset === stored.preset;

  const choose = (next: ModelPreset) => {
    setPreset(next);
    setMessage(null);
    setKeyDraft("");
    setReplacingKey(false);
    if (next !== stored.preset) {
      setModel("");
      setBaseUrl("");
    } else {
      setModel(stored.model ?? "");
      setBaseUrl(stored.baseUrl ?? "");
    }
  };

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const next = await saveLocalSettings({
        model: {
          preset,
          model: preset === "none" ? null : model.trim() || null,
          baseUrl: preset === "none" || !info.url ? null : baseUrl.trim() || null,
          // A stored key is the stored provider's; never hand it to another one.
          apiKey:
            preset === "none" || info.key === "none" || (preset !== stored.preset && !keyDraft.trim())
              ? { action: "clear" }
              : keyUpdate(keyDraft, replacingKey),
        },
      });
      setKeyDraft("");
      setReplacingKey(false);
      onSaved(next);
      setMessage({
        tone: "ok",
        text:
          preset === "none"
            ? t("local.settings.moments.savedRules")
            : t("local.settings.moments.savedProvider", { provider: presetLabel(info, t) }),
      });
    } catch (err) {
      setMessage({ tone: "error", text: String(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingRow
      title={t("local.settings.moments.title")}
      subtitle={t("local.settings.moments.subtitle")}
      trailing={
        <InlineSelect<ModelPreset>
          ariaLabel={t("local.settings.moments.title")}
          value={preset}
          onChange={choose}
          items={PROVIDERS.map((p) => ({ value: p.value, label: presetLabel(p, t) }))}
        />
      }
    >
      <div className="space-y-2">
        {preset !== "none" && info.key !== "none" && (
          <KeyField
            label={t("local.settings.moments.apiKey")}
            hasKey={hasKey}
            draft={keyDraft}
            replacing={replacingKey}
            onDraft={setKeyDraft}
            onReplace={setReplacingKey}
            optional={info.key === "optional"}
          />
        )}
        {preset !== "none" && (
          <input
            type="text"
            spellCheck={false}
            aria-label={t("local.settings.moments.model")}
            placeholder={
              info.defaultModel
                ? t("local.settings.moments.modelDefault", { model: info.defaultModel })
                : t("local.settings.moments.modelName")
            }
            value={model}
            onChange={(event) => setModel(event.target.value)}
            className={FIELD}
          />
        )}
        {preset !== "none" && info.url && (
          <input
            type="url"
            spellCheck={false}
            aria-label={t("local.settings.moments.baseUrl")}
            placeholder={
              info.defaultUrl
                ? t("local.settings.moments.baseUrlDefault", { url: info.defaultUrl })
                : t("local.settings.moments.baseUrlExample", { url: "http://127.0.0.1:8080/v1" })
            }
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            className={FIELD}
          />
        )}
        <SaveRow message={message} saving={saving} label={t("local.settings.saveMomentsLabel")} onSave={() => void save()} />
      </div>
    </SettingRow>
  );
}

function ModelDownload({
  status,
  progress,
  cancelling,
  onDownload,
  onCancel,
  downloadButtonRef,
}: {
  status: LocalModelStatusDto | undefined;
  progress: LocalModelProgressDto | null;
  /** Cancel was pressed for this model; the row waits for the download to stop. */
  cancelling: boolean;
  onDownload: () => void;
  onCancel: () => void;
  /** Set on the Download button, so focus can move to it after a cancel. */
  downloadButtonRef: (button: HTMLButtonElement | null) => void;
}) {
  const { locale } = useLanguageChoice();
  const t = useDesktopT();
  if (!status) return null;
  if (status.installed) {
    return (
      <p className="flex items-center gap-1.5 text-[13px] text-ink-secondary">
        <Icon name="check" size={14} className="shrink-0 text-status-ok" />
        {t("local.settings.download.installed", { device: deviceName })}
      </p>
    );
  }
  if (downloadRunning(status, progress)) {
    const total = progress?.totalBytes || status.sizeBytes;
    const received = progress?.receivedBytes ?? 0;
    const ratio = total > 0 ? Math.min(1, received / total) : 0;
    // Before the first bytes arrive, "0 byte of 100 MB" reads oddly: show the size alone.
    const line =
      progress?.stage === "verifying"
        ? t("local.settings.download.checking")
        : received > 0
          ? t("local.settings.download.progress", { received: formatBytes(locale, received), total: formatBytes(locale, total) })
          : t("local.settings.download.starting", { total: formatBytes(locale, total) });
    return (
      <div className="space-y-1.5">
        <div
          role="progressbar"
          aria-label={t("local.settings.download.progressLabel")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(ratio * 100)}
          className="h-1.5 overflow-hidden rounded-full bg-row"
        >
          <div className="h-full rounded-full bg-flash-500 transition-[width]" style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
        <div className="flex items-center gap-2">
          {/* The live region is the line alone, so the button is not read out with each update. */}
          <p className="min-w-0 flex-1 text-[12px] text-ink-secondary" role="status">
            {line}
          </p>
          {downloadCanCancel(status, progress) && (
            <button
              type="button"
              className={SMALL_BUTTON}
              aria-label={cancelling ? t("local.settings.download.cancellingLabel") : t("local.settings.download.cancelLabel")}
              disabled={cancelling}
              onClick={onCancel}
            >
              {cancelling ? t("local.settings.download.cancelling") : t("local.settings.download.cancel")}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <span className="min-w-0 flex-1 text-[13px] text-ink-secondary">
        {progress?.stage === "failed" && progress.error
          ? progress.error
          : t("local.settings.download.notDownloaded", { size: formatBytes(locale, status.sizeBytes) })}
      </span>
      <button type="button" ref={downloadButtonRef} className={SAVE_BUTTON} onClick={onDownload}>
        {t("local.settings.download.button")}
      </button>
    </div>
  );
}

function TranscriptionSection({ settings, onSaved }: { settings: LocalSettingsDto; onSaved: (next: LocalSettingsDto) => void }) {
  const t = useDesktopT();
  const stored = settings.transcription;
  const [choice, setChoice] = useState<TranscriptionChoice>(choiceOf(stored));
  const [model, setModel] = useState(stored.model ?? "");
  const [keyDraft, setKeyDraft] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<SaveMessage>(null);
  const [models, setModels] = useState<LocalModelStatusDto[]>([]);
  const [progress, setProgress] = useState<LocalModelProgressDto | null>(null);
  // The model whose Cancel was pressed, until the next download starts: the
  // failure the cancel causes resets the row instead of showing as an error.
  // State for the screen, a ref for the event listener and the download call.
  const [cancelled, setCancelled] = useState<LocalModelId | null>(null);
  const cancelledRef = useRef<LocalModelId | null>(null);
  // Counts download calls, so a late answer from an earlier one is ignored.
  const attempt = useRef(0);
  // The Cancel button goes away with the download; its focus moves to the
  // Download button that replaces it, once.
  const focusDownload = useRef(false);
  const downloadButtonRef = useCallback((button: HTMLButtonElement | null) => {
    if (button && focusDownload.current) {
      focusDownload.current = false;
      button.focus();
    }
  }, []);
  const option = TRANSCRIPTION_OPTIONS.find((o) => o.value === choice) ?? TRANSCRIPTION_OPTIONS[0];
  const { kind, localModel } = splitChoice(choice);
  const keyed = option.provider !== "";
  const hasKey = stored.hasApiKey && choiceOf(stored) === choice;
  const dirty = choice !== choiceOf(stored) || (keyed && (keyDraft.trim() !== "" || replacingKey || model.trim() !== (stored.model ?? "")));

  const refreshModels = useCallback(() => {
    if (!isWindows) return;
    localModelStatus().then(setModels).catch(() => {});
  }, []);

  useEffect(() => {
    if (!isWindows) return;
    refreshModels();
    let disposed = false;
    let off: (() => void) | undefined;
    onLocalModelProgress((next) => {
      setProgress(progressAfterEvent(next, cancelledRef.current));
      // Finished before the cancel took effect: there is no Download button to move to.
      if (next.stage === "installed") focusDownload.current = false;
      if (next.stage === "installed" || next.stage === "failed") refreshModels();
    })
      .then((fn) => {
        if (disposed) fn();
        else off = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      off?.();
    };
  }, [refreshModels]);

  const choose = (next: TranscriptionChoice) => {
    setChoice(next);
    setMessage(null);
    setKeyDraft("");
    setReplacingKey(false);
    setModel(next === choiceOf(stored) ? stored.model ?? "" : "");
  };

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const next = await saveLocalSettings({
        transcription: {
          kind,
          localModel,
          model: keyed ? model.trim() || null : null,
          apiKey: keyed ? keyUpdate(keyDraft, replacingKey) : { action: "keep" },
        },
      });
      setKeyDraft("");
      setReplacingKey(false);
      onSaved(next);
      setMessage({ tone: "ok", text: t("local.settings.transcription.saved") });
    } catch (err) {
      setMessage({ tone: "error", text: String(err) });
    } finally {
      setSaving(false);
    }
  };

  const markCancelled = (id: LocalModelId | null) => {
    cancelledRef.current = id;
    setCancelled(id);
  };

  const download = (id: LocalModelId) => {
    const mine = ++attempt.current;
    markCancelled(null);
    focusDownload.current = false;
    setMessage(null);
    setProgress({ model: id, stage: "downloading", receivedBytes: 0, totalBytes: models.find((m) => m.id === id)?.sizeBytes ?? 0, error: null });
    downloadLocalModel(id)
      .then(refreshModels)
      .catch((err) => {
        if (attempt.current === mine) setProgress(progressAfterRejection(id, String(err), cancelledRef.current));
        refreshModels();
      });
  };

  const cancel = (id: LocalModelId) => {
    markCancelled(id);
    focusDownload.current = true;
    cancelLocalModelDownload(id).catch(() => {
      // Nothing was cancelled: a failure that follows is a real one.
      if (cancelledRef.current === id) {
        markCancelled(null);
        focusDownload.current = false;
      }
    });
  };

  if (!isWindows) {
    return (
      <SettingRow
        title={t("local.settings.transcription.title")}
        subtitle={t("local.settings.transcription.subtitleMac")}
      />
    );
  }

  return (
    <SettingRow
      title={t("local.settings.transcription.title")}
      subtitle={t("local.settings.transcription.subtitleWindows")}
      trailing={
        <InlineSelect<TranscriptionChoice>
          ariaLabel={t("local.settings.transcription.title")}
          value={choice}
          onChange={choose}
          items={TRANSCRIPTION_OPTIONS.map((o) => ({ value: o.value, label: transcriptionLabel(o, t) }))}
        />
      }
    >
      <div className="space-y-2">
        <p className="text-[13px] font-medium text-ink-text">{transcriptionLabel(option, t)}</p>
        {kind === "local" && localModel && (
          <ModelDownload
            status={models.find((m) => m.id === localModel)}
            progress={progress?.model === localModel ? progress : null}
            cancelling={cancelled === localModel}
            onDownload={() => download(localModel)}
            onCancel={() => cancel(localModel)}
            downloadButtonRef={downloadButtonRef}
          />
        )}
        {keyed && (
          <KeyField
            label={t("local.settings.transcription.keyLabel", { provider: option.provider })}
            hasKey={hasKey}
            draft={keyDraft}
            replacing={replacingKey}
            onDraft={setKeyDraft}
            onReplace={setReplacingKey}
          />
        )}
        {keyed && (
          <input
            type="text"
            spellCheck={false}
            aria-label={t("local.settings.transcription.model")}
            placeholder={t("local.settings.transcription.modelPlaceholder")}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            className={FIELD}
          />
        )}
        <SaveRow message={message} saving={saving} disabled={!dirty} label={t("local.settings.saveTranscriptionLabel")} onSave={() => void save()} />
      </div>
    </SettingRow>
  );
}

function LinkRow({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    // An inset ring: the scroll area clips a focus outline drawn outside a full-width row.
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 border-b border-subtle px-5 py-3 text-left outline-none hover:bg-row focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-flash-500/60"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold text-ink-text">{label}</span>
        <span className="block text-[12px] text-ink-secondary">{hint}</span>
      </span>
      <Icon name="external" size={18} className="text-ink-secondary" />
    </button>
  );
}

export function LocalPreferences({ version, onWhatsNew }: { version: string | null; onWhatsNew: () => void }) {
  const t = useDesktopT();
  const [settings, setSettings] = useState<LocalSettingsDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(version);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    getLocalSettings()
      .then((next) => mounted.current && setSettings(next))
      .catch((err) => mounted.current && setLoadError(String(err)));
    // `getVersion` from @tauri-apps/api/app, without that module's import side effects.
    if (!version) invoke<string>("plugin:app|version").then((v) => mounted.current && setAppVersion(v)).catch(() => {});
    return () => {
      mounted.current = false;
    };
  }, [version]);

  const openUrl = (url: string) => void open(url).catch(() => {});

  return (
    <>
      <SectionTitle>{t("local.settings.sectionTitle")}</SectionTitle>
      {settings ? (
        <>
          <ModelProviderSection settings={settings} onSaved={setSettings} />
          <TranscriptionSection settings={settings} onSaved={setSettings} />
        </>
      ) : (
        <p role={loadError ? "alert" : "status"} className="px-5 py-3 text-[12px] text-ink-secondary">
          {loadError ?? t("local.settings.loading")}
        </p>
      )}
      <div className="px-5 pt-3">
        <Notice tone="info">
          {t(isWindows ? "local.settings.privacyWindows" : "local.settings.privacyMac", { device: deviceName })}
        </Notice>
      </div>

      <SectionTitle>{t("local.settings.about.title")}</SectionTitle>
      <LinkRow
        label="Clipy Local"
        hint={appVersion ? t("local.settings.about.version", { version: appVersion }) : t("local.settings.about.source")}
        onClick={() => openUrl(LOCAL_PROJECT_URL)}
      />
      <LinkRow label={t("local.settings.about.whatsNew")} hint={t("local.settings.about.whatsNewHint")} onClick={onWhatsNew} />
      <LinkRow
        label={t("local.settings.about.releases")}
        // The catalog says "Clipy"; the local edition's brand swap makes it "Clipy Local".
        hint={t("local.settings.about.releasesHint")}
        onClick={() => openUrl(`${LOCAL_PROJECT_URL}/releases`)}
      />
      <p className="px-5 pt-3 text-[12px] leading-snug text-ink-secondary">
        {/* The full app's name is a value, so the local edition's brand swap leaves it as Clipy. */}
        {t("local.fullApp.pitch", { fullApp: "Clipy" })}{" "}
        <button type="button" className="font-medium text-sheet-link hover:underline" onClick={() => openUrl(FULL_CLIPY_URL)}>
          {t("local.fullApp.button", { fullApp: "Clipy" })}
        </button>
      </p>
    </>
  );
}
