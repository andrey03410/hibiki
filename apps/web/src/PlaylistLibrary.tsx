import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ListRestart, LoaderCircle, Pause, Play, Shuffle } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import type { ItemDto } from "@hibiki/contracts";
import { formatDuration } from "./api";
import { ItemArtwork } from "./ItemArtwork";
import { usePlayerCard, usePlayerCommands, usePlayerCurrentId } from "./player";
import { soundUnavailableReason } from "./player-model";
import { availableRows, currentSharedEntries, readOwnedRows, readPlaylistScope, readSharedRows, savedPlaylistPath, watchPlaylistEnd,
  type PlaylistScope, type PlaylistTarget } from "./playlist-library";
import { readPlaylistShuffle, shuffledStart, shuffledStartIndex, usePlaylistShuffle } from "./playlist-shuffle";
import { isClosedShare } from "./sharing-model";
import { pollWhileVisible } from "./use-sharing-request";
import { Page } from "./design/scene";
import { Button, ErrorMessage, useData } from "./WorkspaceUi";

type Commands = ReturnType<typeof usePlayerCommands>;

export function usePlaylistLibrary() {
  const [scope, setScope] = useState<PlaylistScope>();
  const firstVisit = useRef<PlaylistScope | undefined>(undefined);
  const [pending, setPending] = useState<PlaylistTarget>();
  const [error, setError] = useState("");
  const command = useRef<AbortController | undefined>(undefined);
  const reading = useRef<AbortController | undefined>(undefined);
  const navigate = useNavigate();
  const location = useLocation();
  useLayoutEffect(() => {
    setPending(undefined);
    setError("");
    return () => reading.current?.abort();
  }, [location.key]);
  useEffect(() => () => command.current?.abort(), []);

  /** `stay` plays without leaving the page (side panel); otherwise the library opens on the playlist. */
  async function launch(target: PlaylistTarget, player: Commands, { stay = false, shuffled }: { stay?: boolean; shuffled?: boolean } = {}) {
    command.current?.abort();
    const controller = new AbortController();
    command.current = controller;
    // Leaving the page cancels an opening playlist, but not one started from the side panel.
    reading.current = stay ? undefined : controller;
    const isCurrent = () => !controller.signal.aborted;
    setPending(target);
    setError("");
    try {
      const next = await readPlaylistScope(target, controller.signal);
      if (!isCurrent()) return;
      reading.current = undefined;
      if (!stay) {
        firstVisit.current = next;
        setScope(next);
        navigate("/");
        window.scrollTo(0, 0);
      }
      const entries = availableRows(next.initialRows);
      if (!entries.length) {
        if (stay) setError(next.closed ? "Доступ к плейлисту закрыт." : "В плейлисте пока нет записей.");
        return;
      }
      const shuffle = shuffled ?? readPlaylistShuffle(next.id);
      if (next.kind === "saved") {
        await player.playShared(savedPlaylistPath(next.id), entries, shuffledStartIndex(entries.length, shuffle), () => currentSharedEntries(next),
          { fromLibrary: true, isCurrent, shuffle });
      } else {
        const first = shuffle
          ? await shuffledStart(next.order, entries, async id => (await readOwnedRows([id], controller.signal))[0])
          : { entries, index: 0 };
        if (!isCurrent()) return;
        await player.start(first.entries, first.index, next.id, { fromLibrary: true, queueIds: next.order, isCurrent, shuffle });
      }
    } catch (failure) {
      if (isCurrent()) setError((failure as Error).message);
    } finally {
      if (reading.current === controller) reading.current = undefined;
      if (isCurrent()) setPending(undefined);
    }
  }
  function cancelPending() {
    reading.current?.abort();
    reading.current = undefined;
    setPending(undefined);
    setError("");
  }
  return {scope, firstVisit, launch, pending, error, cancelPending, clear: () => setScope(undefined)};
}

function ScopeRow({item, index, playerId, playlistId, play}: {
  item: ItemDto; index: number; playerId: string; playlistId?: string; play: (pauseCurrent: boolean) => void;
}) {
  const {active, playing} = usePlayerCard(playerId, playlistId);
  const unavailable = soundUnavailableReason(item);
  const label = `${playing ? "Приостановить" : "Воспроизвести"} ${item.title}`;
  return <li className="shared-track scope-track" aria-current={active || undefined}>
    <span className="scope-track-index num" aria-hidden="true">{index + 1}</span>
    <button type="button" className={`item-art entry-cover art-${index % 6}`} disabled={!playing && !!unavailable} onClick={() => play(playing)}
      title={unavailable ?? label} aria-label={label}>
      <ItemArtwork source={item.sources.find(source => source.thumbnail)} kind={item.kind} />
      {(playing || !unavailable) && <span className="entry-cover-control" aria-hidden="true">
        {playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
      </span>}
    </button>
    <div className="share-link-target"><strong>{item.title}</strong>
      <span className="small muted">{item.kind === "video" ? "Видео" : "Аудио"} · {formatDuration(item.duration)}</span>
      {unavailable && <span className="small muted">{unavailable}</span>}
    </div>
  </li>;
}

export function ScopedPlaylistPage({scope, clear, firstVisit}: {
  scope: PlaylistScope; clear: () => void; firstVisit?: React.RefObject<PlaylistScope | undefined>;
}) {
  const player = usePlayerCommands();
  const currentId = usePlayerCurrentId();
  const {overview} = useData();
  const saved = scope.kind === "saved";
  const [fresh] = useState(firstVisit?.current === scope);
  // The launch already checked these rows. Returning via navigation is a new access check.
  useLayoutEffect(() => { if (firstVisit?.current === scope) firstVisit.current = undefined; }, [firstVisit, scope]);
  const [rows, setRows] = useState(() => fresh ? scope.initialRows :
    saved ? [] : scope.initialRows.map(item => item?.shared ? null : item));
  const firstRevision = useRef(overview.revision);
  const visibleRows = useRef(rows);
  visibleRows.current = rows;
  const [closed, setClosed] = useState(scope.closed);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const more = useRef<AbortController | undefined>(undefined);
  const sentinel = useRef<HTMLDivElement>(null);
  const action = useRef(0);
  const verifying = useRef<AbortController | undefined>(undefined);
  const path = savedPlaylistPath(scope.id);
  // A saved playlist plays without an own playlist id: find its queue by the current entry.
  const playingHere = saved ? !!currentId && rows.some(item => item && player.sharedId(path, item.id) === currentId) : undefined;
  const shuffle = usePlaylistShuffle(scope.id, playingHere);

  // Keep the original order, but never authorize playback using cached grants.
  const refreshShared = useCallback(async (forPlayback = false) => {
    if (verifying.current && !forPlayback) return;
    verifying.current?.abort();
    const controller = new AbortController();
    verifying.current = controller;
    try {
      const latest = await readSharedRows(path, scope.order, controller.signal);
      if (controller.signal.aborted) return;
      setRows(latest);
      setClosed(false);
      setError("");
      return latest;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (isClosedShare(failure)) {
        setClosed(true);
        setRows(scope.order.map(() => null));
        setError("");
      } else setError((failure as Error).message);
    } finally {
      if (verifying.current === controller) verifying.current = undefined;
    }
  }, [path, scope]);

  useEffect(() => {
    if (!saved) return;
    if (!fresh) void refreshShared();
    const stop = pollWhileVisible(async () => { await refreshShared(); });
    return () => { verifying.current?.abort(); verifying.current = undefined; stop(); };
  }, [saved, fresh, refreshShared]);
  useEffect(() => {
    if (scope.kind !== "own") return;
    const controller = new AbortController();
    async function refreshRows(ids: string[]) {
      if (!ids.length) return;
      const live = await readOwnedRows(ids, controller.signal);
      if (controller.signal.aborted) return;
      const changed = new Map(ids.map((id, index) => [id, live[index]!]));
      setRows(previous => previous.map((item, index) => {
        const id = scope.order[index];
        return id && changed.has(id) ? changed.get(id)! : item;
      }));
    }
    // Local edits can delete a visible row, yet the snapshot keeps its place.
    const ids = fresh && overview.revision === firstRevision.current
      ? availableRows(visibleRows.current).filter(item => item.shared).map(item => item.id)
      : scope.order.slice(0, visibleRows.current.length);
    void refreshRows(ids).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    const stop = pollWhileVisible(() => refreshRows(availableRows(visibleRows.current).filter(item => item.shared).map(item => item.id)));
    return () => { controller.abort(); stop(); };
  }, [scope, fresh, overview.revision]);
  useEffect(() => () => { ++action.current; more.current?.abort(); }, []);
  const hasMore = !saved && rows.length < scope.order.length;
  async function loadMore() {
    if (!hasMore || more.current || scope.kind !== "own") return;
    const controller = new AbortController();
    more.current = controller;
    setLoading(true);
    setError("");
    try {
      const page = await readOwnedRows(scope.order.slice(rows.length, rows.length + 100), controller.signal);
      if (!controller.signal.aborted) setRows(previous => [...previous, ...page]);
    } catch (failure) {
      if (!controller.signal.aborted) setError((failure as Error).message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (more.current === controller) more.current = undefined;
    }
  }
  useEffect(() => {
    if (!sentinel.current || !hasMore || loading || error) return;
    return watchPlaylistEnd(sentinel.current, () => void loadMore());
  }, [rows.length, hasMore, loading, error]);

  async function play(id: string, pauseCurrent: boolean) {
    const sequence = ++action.current;
    if (pauseCurrent) {
      player.toggle();
      return;
    }
    const isCurrent = () => sequence === action.current;
    if (saved) {
      const live = await refreshShared(true);
      if (!live || !isCurrent()) return;
      const entries = availableRows(live);
      const index = entries.findIndex(item => item.id === id);
      if (index >= 0 && !soundUnavailableReason(entries[index]!)) {
        await player.playShared(path, entries, index, () => currentSharedEntries(scope), {fromLibrary: true, activate: true, isCurrent, shuffle: shuffle.shuffled});
      }
    } else {
      const entries = availableRows(rows);
      player.activateItem(entries, entries.findIndex(item => item.id === id), scope.id,
        {fromLibrary: true, queueIds: scope.order, isCurrent, shuffle: shuffle.shuffled});
    }
  }
  const noSound = rows.length === scope.order.length && rows.length > 0 && !rows.some(item => item && !soundUnavailableReason(item));
  return <Page className="sharing-page" head={<>
    <button type="button" className="back-link" onClick={clear}><ArrowLeft size={16} />Вся медиатека</button>
    <header className="page-head"><div><h1>{scope.title}</h1></div>
      {!closed && scope.order.length > 1 && <PlaylistShuffleButton {...shuffle} />}
    </header></>}>
    <ErrorMessage error={error} />
    {saved && error && <Button className="subtle" onClick={() => void refreshShared()}>Повторить</Button>}
    {saved && !closed && !rows.length && !!scope.order.length && !error && <div className="loading-inline" role="status"><LoaderCircle size={16} className="spin" />Проверяем доступ…</div>}
    {closed ? <p role="status">Доступ к плейлисту закрыт.</p> :
      !scope.order.length ? <p className="empty-state muted">В плейлисте пока нет записей.</p> :
      noSound && <p role="status">В плейлисте нет записей, доступных для прослушивания.</p>}
    {!!rows.length && <ol className="shared-tracks" aria-label="Состав плейлиста">
      {rows.map((item, index) => item
        ? <ScopeRow key={item.id} item={item} index={index} playlistId={saved ? undefined : scope.id} playerId={saved ? player.sharedId(path, item.id) ?? "" : item.id}
            play={pauseCurrent => void play(item.id, pauseCurrent).catch(failure => setError(failure.message))} />
        : <li key={index} className="shared-track shared-track-closed"><span aria-hidden="true">{index + 1}</span>Запись недоступна</li>)}
    </ol>}
    {hasMore && <div ref={sentinel}>
      <Button className="subtle" busy={loading} onClick={() => void loadMore()}>Показать ещё</Button>
    </div>}
  </Page>;
}

/** Shuffles the playback order of a playlist; pressed again, returns its own order. */
export function PlaylistShuffleButton({shuffled, toggle}: {shuffled: boolean; toggle: () => void}) {
  return <Button className={`subtle shuffle-toggle ${shuffled ? "on" : ""}`} aria-pressed={shuffled} onClick={toggle}
    title={shuffled ? "Играть в порядке плейлиста" : "Играть плейлист в случайном порядке"}>
    {shuffled ? <ListRestart size={16} /> : <Shuffle size={16} />}
    {shuffled ? "Исходный порядок" : "Перемешать"}
  </Button>;
}
