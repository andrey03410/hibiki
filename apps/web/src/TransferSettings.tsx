import { useEffect, useMemo, useState } from "react";
import { Bot, FolderOpen, Upload } from "lucide-react";
import { api } from "./api";
import ImportModal from "./ImportModal";
import { BackupExport, ShareExport, type ShareSelection } from "./TransferExport";
import { Button, ErrorMessage, useData } from "./WorkspaceUi";
import { groupKeys, groupOf, groups, TagCatalog } from "./taxonomy";

function FriendSelection() {
  const { overview } = useData();
  const [selectBy, setSelectBy] = useState<"playlist" | "tag">("playlist");
  const [id, setId] = useState("");
  const tags = useMemo(() => new TagCatalog(overview.tags), [overview.tags]);
  const playlist = selectBy === "playlist" ? overview.playlists.find(row => row.id === id) : undefined;
  const tag = selectBy === "tag" ? tags.byId.get(id) : undefined;
  const selection: ShareSelection | undefined = playlist ? { playlistId: id } : tag ? { filter: { tagIds: [id] } } : undefined;
  return <section className="transfer-mode">
    <h3>Подборка для друзей</h3>
    <p className="small muted">Карточки, аудио и видео выбранных записей. В ZIP будет плейлист для обычного проигрывателя.</p>
    <div className="transfer-picker">
      <label>Выбрать записи
        <select aria-label="Выбрать записи" value={selectBy} onChange={event => {
          setSelectBy(event.target.value as typeof selectBy);
          setId("");
        }}>
          <option value="playlist">Из плейлиста</option>
          <option value="tag">По тегу</option>
        </select>
      </label>
      {selectBy === "playlist" ? <label>Плейлист
        <select aria-label="Плейлист" value={id} onChange={event => setId(event.target.value)}>
          <option value="">Выберите плейлист</option>
          {overview.playlists.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
        </select>
      </label> : <label>Тег
        <select aria-label="Тег" value={id} onChange={event => setId(event.target.value)}>
          <option value="">Выберите тег</option>
          {groupKeys.map(group => {
            const options = tags.active.filter(row => groupOf(row) === group);
            return !!options.length && <optgroup key={group} label={groups[group]}>
              {options.map(row => <option key={row.id} value={row.id}>{tags.paths(row.id).join(" / ")}</option>)}
            </optgroup>;
          })}
        </select>
      </label>}
    </div>
    <ShareExport key={`${selectBy}:${id}`} selection={selection} defaultTitle={playlist?.title ?? tag?.name} />
  </section>;
}

function AgentBackupSetting() {
  const [allowed, setAllowed] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    void api<{ agentPrivateBackups?: boolean }>("/settings", "GET", undefined, undefined, request.signal).then(
      settings => { if (!request.signal.aborted) setAllowed(settings.agentPrivateBackups === true); },
      (failure: Error) => { if (!request.signal.aborted) setError(failure.message); },
    );
    return () => request.abort();
  }, []);
  async function save(value: boolean) {
    const previous = allowed;
    setAllowed(value);
    setBusy(true);
    setError("");
    try {
      const result = await api<{ agentPrivateBackups?: boolean }>("/settings?patch=1", "PUT", { agentPrivateBackups: value });
      setAllowed(result.agentPrivateBackups === true);
    } catch (failure) {
      setAllowed(previous);
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <section className="settings-card">
    <div className="settings-card-heading">
      <span className="settings-icon"><Bot size={21} /></span>
      <div><h2>Доступ агента</h2><p>Эта настройка действует для резервных копий через MCP.</p></div>
    </div>
    <label className="check-row transfer-agent-setting">
      <input type="checkbox" checked={allowed ?? false} disabled={allowed === undefined || busy}
        onChange={event => void save(event.target.checked)} />
      Разрешить агенту экспорт и импорт копий с личными данными
    </label>
    <ErrorMessage error={error} />
  </section>;
}

export default function TransferSettings({ userId }: { userId: string }) {
  const [file, setFile] = useState<{ selected?: File }>();
  return <div className="transfer-settings"
    onDragOver={event => {
      if (!file && event.dataTransfer.types.includes("Files")) event.preventDefault();
    }}
    onDrop={event => {
      if (file || !event.dataTransfer.files.length) return;
      event.preventDefault();
      setFile({ selected: event.dataTransfer.files[0] });
    }}>
    <section className="settings-card">
      <div className="settings-card-heading">
        <span className="settings-icon warm"><FolderOpen size={22} /></span>
        <div><h2>Экспорт медиатеки</h2><p>Каждая копия или подборка скачивается одним ZIP-файлом.</p></div>
      </div>
      <div className="transfer-modes">
        <BackupExport mode="light" />
        <BackupExport mode="full" />
        <FriendSelection />
      </div>
    </section>
    <section className="settings-card">
      <div className="settings-card-heading">
        <span className="settings-icon"><Upload size={21} /></span>
        <div><h2>Импорт</h2><p>Выберите или перетащите сюда резервную копию или подборку Hibiki.</p></div>
      </div>
      <Button className="subtle" onClick={() => setFile({})}><Upload size={16} />Импортировать файл</Button>
    </section>
    <AgentBackupSetting />
    {file && <ImportModal userId={userId} archiveOnly initialFile={file.selected} close={() => setFile(undefined)} />}
  </div>;
}
