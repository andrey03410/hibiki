import { useState } from "react";
import { Download, Plus, LoaderCircle, CircleAlert, CheckCircle2, RefreshCw } from "lucide-react";
import type { JobDto } from "@hibiki/contracts";
import { api, formatBytes } from "./api";
import { ArchivePreview } from "./ArchivePreview";
import { Button, EmptyState, ErrorMessage, Modal, useData } from "./WorkspaceUi";
import { Segmented } from "./design/primitives";

const isActive = (job: JobDto) => job.state === "running" || job.state === "queued";
/** «Сейчас» — running and queued work, «Ранее» — finished jobs. */
export function groupsOf(jobs: JobDto[]) {
  const now = jobs.filter(isActive), earlier = jobs.filter(job => !isActive(job));
  return [{ title: "Сейчас", jobs: now }, { title: "Ранее", jobs: earlier }].filter(group => group.jobs.length);
}

const JOB_NAMES: Record<string, string> = {
  "youtube-import": "Импорт из YouTube",
  "youtube-download": "Скачивание YouTube",
  "youtube-refresh": "Проверка источника",
  "shared-copy": "Создание локальной копии",
  export: "Экспорт медиатеки",
  import: "Импорт архива",
  "visual-set": "Назначение видеоряда",
  "visual-attach": "Подготовка видеоряда",
  "import-preview": "Проверка архива",
  "import-apply": "Применение архива",
};
const STATE_NAMES: Record<string, string> = {
  queued: "В очереди",
  running: "Выполняется",
  done: "Завершено",
  failed: "Ошибка",
  cancelled: "Отменено",
};
function JobReport({ result }: { result: any }) {
  const report = result.preview ?? result,
    counts = report.counts,
    duplicates = report.duplicates;
  const metrics: [string, unknown][] = counts
    ? [
        ["Записей", counts.items],
        ["Тегов", counts.tags],
        ["Плейлистов", counts.playlists],
        ["Файлов", counts.files],
      ]
    : [
        ["Добавлено", report.added],
        ["Уже в библиотеке", report.existing ?? report.reused],
        ["Недоступно", report.unavailable],
        ["Ошибок", report.errors],
      ];
  const notices = [...(report.issues ?? []), ...(report.warnings ?? [])];
  return (
    <div className="job-report">
      {result.preview && <ArchivePreview preview={report} />}
      {!result.preview && metrics.some(([, n]) => typeof n === "number") && (
        <div className="report-counts">
          {metrics
            .filter(([, n]) => typeof n === "number")
            .map(([label, n]) => (
              <span key={label}>
                <strong>{String(n)}</strong>
                {label}
              </span>
            ))}
        </div>
      )}
      {!result.preview && duplicates && (
        <p className="small muted">
          Совпадения: {duplicates.items} записей, {duplicates.tags} тегов,{" "}
          {duplicates.playlists} плейлистов. Существующие названия сохранятся.
        </p>
      )}
      {typeof result.fileName === "string" && <p className="small muted">
        {result.fileName}{typeof result.bytes === "number" ? ` · ${formatBytes(result.bytes)}` : ""}
      </p>}
      {typeof result.replacedBy === "string" && <p className="report-warning">
        Экспорт заменён. <a href={`#job-${result.replacedBy}`}>Открыть свежий экспорт</a>
      </p>}
      {result.invalid
        ? <p className="report-warning">План скачивания недоступен. Создайте новый архив в настройках.</p>
        : result.expired && <p className="report-warning">Срок скачивания истёк. Создайте новый архив в настройках.</p>}
      {result.invalid && <p className="report-warning">Исходные файлы изменились. Создайте новый архив.</p>}
      {result.privateDataExcluded && <p className="report-warning">Личные заметки и аналитика пропущены. Доступ агента можно настроить в разделе «Перенос».</p>}
      {!!report.missingFiles?.length && (
        <p className="report-warning">
          Локальных файлов вне архива: {report.missingFiles.length}. Их
          источники могут быть недоступны после переноса.
        </p>
      )}
      {notices.map((notice: string, index: number) => (
        <p className="report-warning" key={index}>
          {notice}
        </p>
      ))}
      {result.preview && !result.uploading && (
        <p className={`report-verdict ${report.canApply ? "" : "danger-text"}`}>
          {result.archiveReleased === true
            ? "Архив освобождён"
            : report.canApply
              ? "Архив проверен. Можно применить импорт."
              : "Импорт заблокирован. Исправьте ошибки архива."}
        </p>
      )}
      {result.itemId && (
        <p className="small muted">
          Локальный источник добавлен к существующей записи.
        </p>
      )}
      <details className="job-result">
        <summary>Технические подробности</summary>
        <pre>{JSON.stringify(result, null, 2)}</pre>
      </details>
    </div>
  );
}
export default function JobsPage() {
  const { library, refresh, notify, openImport } = useData(),
    [filter, setFilter] = useState("all"),
    [pending, setPending] = useState(""),
    [withoutPlaylist, setWithoutPlaylist] = useState<Set<string>>(() => new Set()),
    [importResult, setImportResult] = useState<JobDto>();
  const jobs = [...library.jobs]
    .filter(
      (j) =>
        filter === "all" ||
        (filter === "active" &&
          (j.state === "running" || j.state === "queued")) ||
        (filter === "failed" && j.state === "failed"),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  async function action(id: string, name: string, createPlaylist?: boolean) {
    setPending(`${id}:${name}`);
    try {
      const job = await api<JobDto>(
        name === "apply" ? `/imports/${id}/apply` : `/jobs/${id}/${name}`,
        "POST",
        createPlaylist === undefined ? undefined : { createPlaylist },
      );
      if (name === "apply" && job.state === "done") {
        setImportResult(job);
        await refresh();
        return;
      }
      await refresh();
      notify(
        name === "cancel"
          ? "Задание отменено"
          : name === "retry"
            ? "Задание добавлено на повтор"
            : "Импорт запущен",
      );
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setPending("");
    }
  }
  function renderJob(job: JobDto) {
          const active = job.state === "running" || job.state === "queued",
            result = job.result as any;
          const isPreview =
            job.kind === "import" &&
            job.state === "done" &&
            result?.preview?.canApply === true;
          const archiveReleased = isPreview && result.archiveReleased === true;
          const sharePreview = isPreview ? result.preview.share : undefined;
          const downloading = job.kind === "export" && job.state === "done"
            && !result?.replacedBy && !result?.expired && !result?.invalid;
          const uploading = active && result?.uploading === true;
          const title = result?.mode === "full" ? "Полная копия"
            : result?.mode === "light" ? "Лёгкая копия"
            : result?.mode === "share" ? "Подборка для друзей"
            : result?.preview?.kind === "backup" ? "Восстановление медиатеки"
            : result?.preview?.kind === "share" ? "Импорт подборки"
            : JOB_NAMES[job.kind] ?? job.kind;
          const appliedJobId = archiveReleased && typeof result.appliedJobId === "string"
            ? result.appliedJobId : undefined;
          const percent = Math.min(100, Math.round(job.progress * 100));
          return (
            <article className="job-card" key={job.id} id={`job-${job.id}`}>
              <div className={`job-icon ${job.state}`}>
                {active ? (
                  <LoaderCircle size={23} className="spin" />
                ) : job.state === "done" ? (
                  <CheckCircle2 size={23} />
                ) : job.state === "failed" ? (
                  <CircleAlert size={23} />
                ) : (
                  <Download size={23} />
                )}
              </div>
              <div className="job-body">
                <div className="job-title-row">
                  <h3>{title}</h3>
                  <span className={`state-badge ${job.state}`}>
                    {uploading ? "Загрузка" : STATE_NAMES[job.state]}
                  </span>
                </div>
                <p className="small muted">
                  {new Date(job.createdAt).toLocaleString("ru-RU", {
                    day: "numeric",
                    month: "long",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  {job.attempt > 1 ? ` · Попытка ${job.attempt}` : ""}
                </p>
                {active && (
                  <>
                    <div className="progress-track">
                      <span style={{ width: `${percent}%` }} />
                    </div>
                    <div className="progress-meta">
                      <span>
                        {uploading
                          ? job.total ? `Загружаем архив · ${formatBytes(job.completed)} из ${formatBytes(job.total)}` : "Загружаем архив"
                          : job.state === "queued" ? "Ожидает свободного обработчика" : `${job.completed} из ${job.total || "…"}`}
                      </span>
                      <span>{percent}%</span>
                    </div>
                  </>
                )}
                {job.error && <ErrorMessage error={job.error} />}{" "}
                {result && <JobReport result={result} />}
                {sharePreview && !archiveReleased && <label className="check-row transfer-create-playlist">
                  <input type="checkbox" checked={!withoutPlaylist.has(job.id)} disabled={pending === `${job.id}:apply`}
                    onChange={event => {
                      const checked = event.target.checked;
                      setWithoutPlaylist(previous => {
                        const next = new Set(previous);
                        if (checked) next.delete(job.id);
                        else next.add(job.id);
                        return next;
                      });
                    }} />
                  Создать плейлист «{sharePreview.title} (от {sharePreview.sharedBy})»
                </label>}
              </div>
              <div className="job-actions">
                {active && (
                  <Button
                    className="subtle compact"
                    busy={pending === `${job.id}:cancel`}
                    onClick={() => action(job.id, "cancel")}
                  >
                    Отменить
                  </Button>
                )}
                {job.kind !== "visual-attach" && (job.state === "failed" || job.state === "cancelled") && (
                  <Button
                    className="subtle compact"
                    busy={pending === `${job.id}:retry`}
                    onClick={() => action(job.id, "retry")}
                  >
                    <RefreshCw size={14} />
                    Повторить
                  </Button>
                )}
                {downloading && (
                  <a
                    href={`/api/jobs/${job.id}/download`}
                    className="button primary compact"
                    download={typeof result?.fileName === "string" ? result.fileName : true}
                  >
                    <Download size={14} />
                    Скачать архив
                  </a>
                )}
                {isPreview && !archiveReleased && (
                  <Button
                    className="primary compact"
                    busy={pending === `${job.id}:apply`}
                    onClick={() => action(job.id, "apply", sharePreview ? !withoutPlaylist.has(job.id) : undefined)}
                  >
                    Применить импорт
                  </Button>
                )}
                {appliedJobId && (
                  <Button
                    className="subtle compact"
                    busy={pending === `${job.id}:result`}
                    onClick={() => void openResult(job.id, appliedJobId)}
                  >
                    Открыть результат
                  </Button>
                )}
              </div>
            </article>
          );
  }
  async function openResult(previewId: string, appliedJobId: string) {
    setPending(`${previewId}:result`);
    try {
      setImportResult(await api<JobDto>(`/jobs/${encodeURIComponent(appliedJobId)}`));
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setPending("");
    }
  }
  return (
    <>
      <header className="page-head with-actions">
        <div>
          <h1>Задания</h1>
          <p>Импорт, скачивание и перенос продолжаются, пока вы слушаете.</p>
        </div>
        <span className="ds-pill ok"><span className="online-dot" />Обновляется автоматически</span>
        <Button className="primary" onClick={openImport}>
          <Plus size={17} />
          Добавить медиа
        </Button>
      </header>
      <Segmented label="Фильтр заданий" value={filter} onChange={setFilter} options={[
        { value: "all", label: "Все задания" },
        { value: "active", label: "В работе" },
        { value: "failed", label: "С ошибками" },
      ]} />
      {groupsOf(jobs).map(group => <section className="jobs-group" key={group.title}>
        <h2 className="jobs-group-title">{group.title}<span className="n num">{group.jobs.length}</span></h2>
        <div className="jobs-list">{group.jobs.map(renderJob)}</div>
      </section>)}
      {!jobs.length && (
        <EmptyState
          title={
            filter === "all"
              ? "Всё спокойно"
              : filter === "active"
                ? "Нет активных заданий"
                : "Ошибок нет"
          }
          text={
            filter === "all"
              ? "Здесь появится прогресс импорта, скачивания и экспорта вашей медиатеки."
              : "Новые задания появятся здесь автоматически."
          }
          icon={<CheckCircle2 size={29} />}
        />
      )}
      {importResult && (
        <Modal title="Результат импорта" close={() => setImportResult(undefined)}>
          <p>{STATE_NAMES[importResult.state]}</p>
          {importResult.error && <ErrorMessage error={importResult.error} />}
          {importResult.result != null && <JobReport result={importResult.result} />}
        </Modal>
      )}
    </>
  );
}
