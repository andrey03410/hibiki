import React, { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ArrowUpRight, Youtube, X, Upload, Link2, FolderOpen } from "lucide-react";
import type { JobDto } from "@hibiki/contracts";
import { api, formatBytes } from "./api";
import { uploadArchive } from "./archive-upload";
import { ArchivePreview, type ArchivePreviewData } from "./ArchivePreview";
import { pollWhileVisible } from "./use-sharing-request";
import { Button, ErrorMessage, Modal, useData } from "./WorkspaceUi";
import { YoutubeLinkImport } from "./YoutubeSync";

export default function ImportModal({ close, userId, archiveOnly = false, initialFile }: {
  close: () => void;
  userId: string;
  archiveOnly?: boolean;
  initialFile?: File;
}) {
  const { refresh, notify } = useData(),
    [tab, setTab] = useState(archiveOnly ? "archive" : "files"),
    [url, setUrl] = useState(""),
    [files, setFiles] = useState<File[]>(initialFile ? [initialFile] : []),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [drag, setDrag] = useState(false);
  const navigate = useNavigate();
  const upload = useRef<AbortController | null>(null);
  const [received, setReceived] = useState(0);
  const [jobId, setJobId] = useState<string>();
  const [preview, setPreview] = useState<ArchivePreviewData>();
  useEffect(() => () => upload.current?.abort(), []);
  useEffect(() => {
    if (!jobId || !busy) return;
    const controller = new AbortController();
    async function read() {
      const job = await api<JobDto>(`/jobs/${encodeURIComponent(jobId!)}`, "GET", undefined, "low", controller.signal);
      const result = job.result as { preview?: ArchivePreviewData } | undefined;
      if (!controller.signal.aborted) setPreview(result?.preview);
    }
    void read().catch(() => {});
    const stop = pollWhileVisible(read, 1500);
    return () => { controller.abort(); stop(); };
  }, [jobId, busy]);

  function choose(next: File[]) {
    setFiles(next);
    setReceived(0);
    setJobId(undefined);
    setPreview(undefined);
    setError("");
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (upload.current || (tab !== "youtube" && !files.length)) return;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    upload.current = controller;
    try {
      if (tab === "youtube") {
        await api("/jobs", "POST", { kind: "youtube-import", input: { url } });
        notify("Импорт YouTube начат. Прогресс — в заданиях.");
      } else if (tab === "archive") {
        await uploadArchive(files[0]!, userId, {
          signal: controller.signal,
          onJob: setJobId,
          onProgress: setReceived,
        });
        notify("Файл получен. Посмотрите отчёт перед применением.");
      } else {
        const body = new FormData();
        files.forEach(file => body.append("files", file));
        await api("/items/upload", "POST", body, undefined, controller.signal);
        notify(`Добавлено файлов: ${files.length}`);
      }
      await refresh().catch(() => {});
      close();
      if (tab !== "files") navigate("/jobs");
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof TypeError && tab === "archive"
        ? "Связь прервалась. Повторите загрузку этого файла."
        : (e as Error).message);
    } finally {
      upload.current = null;
      setBusy(false);
    }
  }
  return (
    <Modal
      title={archiveOnly ? "Импортировать файл" : "Добавить в медиатеку"}
      close={busy && tab !== "archive" ? () => {} : close}
    >
      {!archiveOnly && <div className="import-tabs">
        {[
          ["files", "Файлы", <Upload size={16} />],
          ["youtube", "YouTube", <Youtube size={17} />],
          ["archive", "Архив Hibiki", <FolderOpen size={16} />],
        ].map(([id, label, icon]) => (
          <button
            key={id as string}
            type="button"
            className={tab === id ? "active" : ""}
            disabled={busy}
            onClick={() => {
              setTab(id as string);
              choose([]);
            }}
          >
            {icon}
            {label}
          </button>
        ))}
      </div>}
      <form onSubmit={submit}>
        {tab === "youtube" ? (
          <>
            <label>
              Ссылка на видео или плейлист
              <div className="input-icon">
                <Link2 size={17} />
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=…"
                  required
                />
              </div>
            </label>
            <div className="import-info">
              <Youtube size={21} />
              <p>
                Каждое видео появится отдельной записью. Импорт сохраняет ссылки
                и названия. Скачивание можно запустить отдельно в меню записи.
              </p>
            </div>
            <YoutubeLinkImport url={url} onCreated={async (playlist) => {
              await refresh();
              close();
              navigate(`/playlists/${playlist.id}`);
            }} />
          </>
        ) : (
          <>
            <label
              className={`dropzone ${drag ? "dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDrag(true);
              }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDrag(false);
                if (busy) return;
                choose(
                  Array.from(e.dataTransfer.files).slice(
                    0,
                    tab === "archive" ? 1 : undefined,
                  ),
                );
              }}
            >
              <input
                type="file"
                disabled={busy}
                multiple={tab === "files"}
                accept={
                  tab === "archive"
                    ? ".zip,application/zip"
                    : "audio/*,video/*,.flac,.m4a,.ogg,.mkv"
                }
                onChange={(e) => choose(Array.from(e.target.files ?? []))}
              />
              <span className="drop-icon">
                <Upload size={26} />
              </span>
              <strong>
                {files.length
                  ? `Выбрано файлов: ${files.length}`
                  : "Перетащите файлы сюда"}
              </strong>
              <span>
                или <u>выберите на устройстве</u>
              </span>
              <small>
                {tab === "archive"
                  ? "ZIP-архив, экспортированный из Hibiki"
                  : "Аудио и видео · MP3, FLAC, WAV, MP4, WebM и другие"}
              </small>
            </label>
            {files.length > 0 && (
              <div className="upload-file-list">
                {files.map((f, index) => (
                  <div key={`${f.name}-${index}`}>
                    <span className="truncate">{f.name}</span>
                    <small>{formatBytes(f.size)}</small>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Убрать ${f.name}`}
                      disabled={busy}
                      onClick={() => choose(files.filter((_, i) => i !== index))}
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {tab === "archive" && <div className="transfer-upload">
              {preview && <div className="job-report"><ArchivePreview preview={preview} /></div>}
              {jobId && files[0] ? <>
                <progress aria-label="Загрузка файла" value={received} max={files[0].size} />
                <p className="small muted">{formatBytes(received)} из {formatBytes(files[0].size)}
                  {busy ? " · Загружаем и проверяем" : " · Загрузку можно продолжить"}
                </p>
              </> : <p className="small muted">
                Hibiki покажет состав файла до применения. Чтобы продолжить прерванную загрузку, выберите этот же ZIP.
              </p>}
            </div>}
          </>
        )}
        <ErrorMessage error={error} />
        <div className="modal-actions">
          <Button
            type="button"
            className="subtle"
            onClick={() => busy && tab === "archive" ? upload.current?.abort() : close()}
            disabled={busy && tab !== "archive"}
          >
            {busy && tab === "archive" ? "Приостановить" : "Отмена"}
          </Button>
          <Button
            type="submit"
            className="primary"
            busy={busy}
            disabled={tab === "youtube" ? !url : !files.length}
          >
            {tab === "files"
              ? "Добавить файлы"
              : tab === "youtube"
                ? "Импортировать"
                : busy ? "Загрузка…" : jobId ? "Продолжить загрузку" : "Проверить архив"}
            <ArrowUpRight size={16} />
          </Button>
        </div>
      </form>
    </Modal>
  );
}
