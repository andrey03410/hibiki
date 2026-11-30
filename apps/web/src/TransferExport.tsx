import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Download } from "lucide-react";
import type { LibrarySearch } from "@hibiki/contracts";
import { api, formatBytes, mediaWord } from "./api";
import { Button, ErrorMessage, Modal, useData } from "./WorkspaceUi";

type BackupMode = "light" | "full";
export type ShareSelection =
  | { playlistId: string }
  | { itemIds: string[] }
  | { filter: Partial<LibrarySearch> };
type ExportMode = BackupMode | "share";
type WithoutFileReason = "youtube_only" | "shared_only" | "no_source";
type SkippedEntry = { itemId: string; title?: string; reason: string };
type Estimate = {
  items: number;
  bytes: number;
  skipped?: SkippedEntry[];
  withoutFile?: Record<WithoutFileReason, number>;
  withoutFileItems?: SkippedEntry[];
  nextOffset?: number | null;
};

const missingReasonLabels: Record<string, string> = {
  youtube_only: "Только ссылка YouTube",
  shared_only: "Доступ по чужой ссылке",
  no_source: "Нет источников",
  missing_file: "Файл недоступен",
  no_file: "Файл недоступен",
};

function reasonLabel(reason: string) {
  return missingReasonLabels[reason] ?? "Нет собственного доступного источника";
}

function useEstimate(mode: ExportMode, selection?: ShareSelection) {
  const key = mode === "share" ? selection && JSON.stringify(selection) : mode;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; estimate?: Estimate; error?: string }>();
  useEffect(() => {
    if (!key) return;
    const request = new AbortController();
    const fetchEstimate = mode === "share"
      ? api<Estimate>("/exports/estimate", "POST", { mode, ...JSON.parse(key) }, "low", request.signal)
      : api<Estimate>(`/exports/estimate?mode=${mode}`, "GET", undefined, "low", request.signal);
    void fetchEstimate.then(
      estimate => { if (!request.signal.aborted) setState({ key, estimate }); },
      (failure: Error) => { if (!request.signal.aborted) setState({ key, error: failure.message }); },
    );
    return () => request.abort();
  }, [mode, key, attempt]);
  return {
    estimate: state?.key === key ? state?.estimate : undefined,
    error: state?.key === key ? state?.error : undefined,
    retry: () => { setState(undefined); setAttempt(old => old + 1); },
  };
}

function useCreateExport() {
  const { refresh, notify } = useData();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create(input: { mode: ExportMode } & Record<string, unknown>, close?: () => void) {
    setBusy(true);
    setError("");
    try {
      await api("/jobs", "POST", { kind: "export", input });
      close?.();
      navigate("/jobs");
      notify("Экспорт запущен. Ссылка на скачивание появится в заданиях.");
      await refresh().catch(() => {});
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { create, busy, error };
}

function EstimateStatus({ estimate, error, retry }: ReturnType<typeof useEstimate>) {
  if (error) return <>
    <ErrorMessage error={error} />
    <Button type="button" className="subtle compact" onClick={retry}>Повторить оценку</Button>
  </>;
  if (!estimate) return <p className="small muted" role="status">Считаем объём…</p>;
  return <p className="small muted" role="status">
    {estimate.items.toLocaleString("ru-RU")} {mediaWord(estimate.items)} · {estimate.bytes > 0 ? `около ${formatBytes(estimate.bytes)}` : "без медиафайлов"}
  </p>;
}

function SkippedEntries({ entries }: { entries: SkippedEntry[] }) {
  return <ul className="transfer-entry-list">
    {entries.map(entry => <li key={entry.itemId}>
      <span>{entry.title || "Запись"}</span><small>{reasonLabel(entry.reason)}</small>
    </li>)}
  </ul>;
}

function UnbackedEntries({ estimate }: { estimate: Estimate }) {
  const [extra, setExtra] = useState<SkippedEntry[]>([]);
  const [next, setNext] = useState(estimate.nextOffset ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reasons = Object.entries(estimate.withoutFile ?? {}).filter(([, count]) => count > 0);
  const count = reasons.reduce((sum, [, n]) => sum + n, 0);
  if (!count) return null;
  async function more() {
    setBusy(true);
    setError("");
    try {
      const page = await api<Estimate>(`/exports/estimate?mode=full&offset=${next}`);
      setExtra(entries => [...entries, ...(page.withoutFileItems ?? [])]);
      setNext(page.nextOffset ?? null);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <details className="transfer-warning">
    <summary>{count.toLocaleString("ru-RU")} {mediaWord(count)} без собственного файла</summary>
    <p className="small">Для этих записей архив сохранит карточки и доступные ссылки.</p>
    <dl>
      {reasons.map(([reason, n]) => <div key={reason}><dt>{reasonLabel(reason)}</dt><dd>{n.toLocaleString("ru-RU")}</dd></div>)}
    </dl>
    <SkippedEntries entries={[...(estimate.withoutFileItems ?? []), ...extra]} />
    <ErrorMessage error={error} />
    {next !== null && <Button type="button" className="subtle compact" busy={busy} onClick={() => void more()}>Показать ещё</Button>}
  </details>;
}

const backupModes = {
  light: { title: "Лёгкая копия", description: "Записи, теги, плейлисты, настройки и ссылки на источники." },
  full: { title: "Полная копия", description: "Библиотека, настройки, аудио и видео. Скачивание можно продолжить после обрыва." },
};

export function BackupExport({ mode }: { mode: BackupMode }) {
  const [includeNotes, setIncludeNotes] = useState(true);
  const [includeAnalytics, setIncludeAnalytics] = useState(true);
  const estimate = useEstimate(mode);
  const { create, busy, error } = useCreateExport();
  const { title, description } = backupModes[mode];
  return <section className="transfer-mode">
    <h3>{title}</h3>
    <p className="small muted">{description}</p>
    <EstimateStatus {...estimate} />
    {mode === "full" && estimate.estimate && <UnbackedEntries estimate={estimate.estimate} />}
    <label className="check-row">
      <input type="checkbox" checked={includeNotes} onChange={event => setIncludeNotes(event.target.checked)} />
      Включить заметки
    </label>
    <label className="check-row">
      <input type="checkbox" checked={includeAnalytics} onChange={event => setIncludeAnalytics(event.target.checked)} />
      Включить аналитику прослушиваний
    </label>
    <ErrorMessage error={error} />
    <div className="transfer-actions">
      <Button type="button" className={mode === "full" ? "primary" : "subtle"} busy={busy} disabled={!estimate.estimate}
        onClick={() => void create({ mode, includeNotes, includeAnalytics })}>
        <Download size={16} />{mode === "full" ? "Создать полную копию" : "Создать лёгкую копию"}
      </Button>
    </div>
  </section>;
}

export function ShareExport({ selection, defaultTitle, close }: {
  selection?: ShareSelection;
  defaultTitle?: string;
  close?: () => void;
}) {
  const [title, setTitle] = useState(defaultTitle ?? "");
  const tooMany = selection && "itemIds" in selection && selection.itemIds.length > 10_000;
  const estimate = useEstimate("share", tooMany ? undefined : selection);
  const { create, busy, error } = useCreateExport();
  const skipped = estimate.estimate?.skipped ?? [];
  return <>
    {!!selection && !tooMany && <>
      <label>Название подборки
        <input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} />
      </label>
      <EstimateStatus {...estimate} />
      {!!skipped.length && <details className="transfer-warning">
        <summary>Пропущено {skipped.length.toLocaleString("ru-RU")} {mediaWord(skipped.length)}</summary>
        <SkippedEntries entries={skipped} />
      </details>}
    </>}
    {tooMany && <ErrorMessage error="В подборку можно включить до 10 000 выбранных записей." />}
    <ErrorMessage error={error} />
    <div className={close ? "modal-actions" : "transfer-actions"}>
      {close && <Button type="button" className="subtle" onClick={close} disabled={busy}>Отмена</Button>}
      <Button type="button" className={close ? "primary" : "subtle"} busy={busy}
        disabled={!selection || !estimate.estimate?.items || tooMany}
        onClick={() => void create({ mode: "share", ...selection, ...(title.trim() && { title: title.trim() }) }, close)}>
        <Download size={16} />Создать файл подборки
      </Button>
    </div>
  </>;
}

export function ShareExportModal({ selection, title, close }: {
  selection: ShareSelection; title: string; close: () => void;
}) {
  return <Modal title="Скачать для друзей" subtitle="Аудио, видео и карточки выбранных записей." close={close}>
    <div className="transfer-mode">
      <ShareExport selection={selection} defaultTitle={title} close={close} />
    </div>
  </Modal>;
}
