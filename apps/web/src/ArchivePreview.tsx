import { formatBytes, mediaWord } from "./api";

export type ArchivePreviewData = {
  kind?: "backup" | "share";
  share?: { title: string; sharedBy: string };
  counts?: { items: number; tags: number; playlists: number; files: number };
  duplicates?: { items: number; tags?: number; playlists?: number };
  canApply?: boolean;
  bytes?: number;
  attempts?: number;
  historyRange?: { from: string; to: string };
};

const plural = new Intl.PluralRules("ru-RU");

function countWord(count: number, singular: string, few: string, many: string) {
  const form = plural.select(count);
  return form === "one" ? singular : form === "few" ? few : many;
}

export function ArchivePreview({ preview }: { preview: ArchivePreviewData }) {
  const { share, counts, duplicates, attempts, historyRange } = preview;
  const shareMode = preview.kind === "share" || !!share;
  return <>
    {share && <p className="transfer-preview-title">
      Подборка «{share.title}» от {share.sharedBy}
    </p>}
    {counts && <div className="report-counts">
      <span><strong>{counts.items.toLocaleString("ru-RU")}</strong>{mediaWord(counts.items)}</span>
      {!shareMode && <><span><strong>{counts.tags.toLocaleString("ru-RU")}</strong>{countWord(counts.tags, "тег", "тега", "тегов")}</span>
        <span><strong>{counts.playlists.toLocaleString("ru-RU")}</strong>{countWord(counts.playlists, "плейлист", "плейлиста", "плейлистов")}</span></>}
      <span><strong>{counts.files.toLocaleString("ru-RU")}</strong>{countWord(counts.files, "файл", "файла", "файлов")}</span>
    </div>}
    {typeof preview.bytes === "number" && <p className="small muted">Объём медиа · {formatBytes(preview.bytes)}</p>}
    {duplicates && (
      shareMode ? <p className="small muted">Уже в вашей медиатеке · {duplicates.items} {mediaWord(duplicates.items)}</p>
      : <p className="small muted">
        Совпадения · {duplicates.items} {mediaWord(duplicates.items)}
        {duplicates.tags !== undefined && `, ${duplicates.tags} ${countWord(duplicates.tags, "тег", "тега", "тегов")}`}
        {duplicates.playlists !== undefined && `, ${duplicates.playlists} ${countWord(duplicates.playlists, "плейлист", "плейлиста", "плейлистов")}`}
      </p>
    )}
    {attempts !== undefined && <p className="small muted">
      Записей в журнале прослушиваний · {attempts.toLocaleString("ru-RU")}
      {historyRange && ` · ${new Date(historyRange.from).toLocaleDateString("ru-RU")} — ${new Date(historyRange.to).toLocaleDateString("ru-RU")}`}
    </p>}
  </>;
}
