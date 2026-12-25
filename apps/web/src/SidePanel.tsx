import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router";
import { CircleAlert, Download, Library, Link2, ListMusic, LogOut, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pause, Pencil, Play,
  Plus, Search, Settings2, Shuffle, Sparkles, Tags, Users, X } from "lucide-react";
import type { PlaylistSummaryDto, ShareLinkDto, UserDto } from "@hibiki/contracts";
import { ArtworkImage } from "./ItemArtwork";
import { lazyView } from "./ErrorBoundary";
import { mediaWord } from "./api";
import { usePlayerCommands, usePlaylistPlayback } from "./player";
import type { PlaylistTarget } from "./playlist-library";
import type { usePlaylistLibrary } from "./PlaylistLibrary";
import { useSavedSharedPlaylists } from "./LibrarySharing";
import { issueShare } from "./sharing-model";
import { matchesSearch } from "./library-search";
import { YoutubeSyncNotifications } from "./YoutubeNotifications";
import { useData } from "./WorkspaceUi";
import { GenerativeCover, Popover, useGlide, usePopover } from "./design/primitives";
import { Frost } from "./design/scene";
import { Logo } from "./design/Logo";
import { useMobileLayout } from "./design/viewport";

const IssueShare = lazyView(() => import("./Sharing").then(module => ({ default: module.IssueShare })));
const railKey = "hibiki:side-rail";
const narrow = typeof matchMedia === "undefined" ? undefined : matchMedia("(max-width: 1100px)");
const watchNarrow = (change: () => void) => {
  narrow?.addEventListener("change", change);
  return () => narrow?.removeEventListener("change", change);
};

/** Collapsed side panel: the owner's choice in this browser, on narrow windows always a rail. */
export function useSideRail() {
  const tight = useSyncExternalStore(watchNarrow, () => narrow?.matches ?? false, () => false);
  const [chosen, setChosen] = useState(() => { try { return localStorage.getItem(railKey) === "1"; } catch { return false; } });
  const toggle = useCallback(() => setChosen(old => {
    try { localStorage.setItem(railKey, old ? "0" : "1"); } catch { /* The choice still works in this tab. */ }
    return !old;
  }), []);
  return { rail: tight || chosen, fixed: tight, toggle };
}

type Launch = (target: PlaylistTarget, shuffled?: boolean) => void;

const SidePlaylist = memo(function SidePlaylist({ playlist, launch, menu, menuOpen, rail }: {
  playlist: PlaylistSummaryDto; launch: Launch; menuOpen: boolean; rail: boolean; menu: (playlist: PlaylistSummaryDto, anchor: HTMLButtonElement) => void;
}) {
  const state = usePlaylistPlayback(playlist.id);
  const player = usePlayerCommands();
  const count = playlist.trackCount;
  const cover = <ArtworkImage urls={playlist.coverUrls ?? []} fallback={<GenerativeCover seed={playlist.title} />} />;
  const bars = state && <span className={`equalizer ${state === "paused" ? "paused" : ""}`}><i /><i /><i /></span>;
  // The rail has room for one action: the cover opens the playlist.
  if (rail) return <div className={`side-playlist ${state ? "now" : ""}`}>
    <NavLink className="side-cover" to={`/playlists/${playlist.id}`} title={playlist.title} aria-label={playlist.title}>
      {cover}{state && <span className="side-over" aria-hidden="true">{bars}</span>}
    </NavLink>
  </div>;
  return <div className={`side-playlist ${state ? "now" : ""}`} title={playlist.title}>
    <button type="button" className="side-cover" aria-label={`${state === "playing" ? "Приостановить" : "Играть"} плейлист «${playlist.title}»`}
      onClick={() => state ? player.toggle() : launch({ kind: "own", id: playlist.id, title: playlist.title })}>
      {cover}
      <span className="side-over" aria-hidden="true">
        {bars}
        {state === "playing" ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
      </span>
    </button>
    <NavLink className="side-name" to={`/playlists/${playlist.id}`}>
      <b className="truncate">{playlist.title}</b>
      <small>{!playlist.manual && <Sparkles size={13} aria-label="Умный плейлист" />}{count === null ? "Состав уточняется" : `${count.toLocaleString("ru")} ${mediaWord(count)}`}</small>
    </NavLink>
    <button type="button" className="icon-button side-more" aria-label={`Действия с плейлистом «${playlist.title}»`} aria-haspopup="dialog" aria-expanded={menuOpen}
      onClick={event => menu(playlist, event.currentTarget)}><MoreHorizontal size={17} /></button>
  </div>;
});

/** Desktop navigation: sections, every playlist with search and the account. The phone has tabs instead. */
export function SidePanel(props: {
  user: UserDto; activeJobs: number; refresh: () => Promise<void>; logout: () => void; createPlaylist: () => void;
  playlistLibrary: ReturnType<typeof usePlaylistLibrary>; side: ReturnType<typeof useSideRail>;
}) {
  const mobile = useMobileLayout();
  const player = usePlayerCommands();
  // The shell renders on every playback position; the panel only when something in it changes.
  const latest = useRef({ ...props, player });
  latest.current = { ...props, player };
  const [actions] = useState(() => ({
    refresh: () => latest.current.refresh(), logout: () => latest.current.logout(), createPlaylist: () => latest.current.createPlaylist(),
    launch: ((target, shuffled) => void latest.current.playlistLibrary.launch(target, latest.current.player, { stay: true, shuffled })) as Launch,
  }));
  const { rail, fixed, toggle } = props.side;
  return mobile ? null : <Panel user={props.user} activeJobs={props.activeJobs} error={props.playlistLibrary.error} rail={rail} fixed={fixed} toggle={toggle} actions={actions} />;
}

const Panel = memo(function Panel({ user, activeJobs, error, rail, fixed, toggle, actions }: {
  user: UserDto; activeJobs: number; error: string; rail: boolean; fixed: boolean; toggle: () => void;
  actions: { refresh: () => Promise<void>; logout: () => void; createPlaylist: () => void; launch: Launch };
}) {
  const { refresh, logout, createPlaylist, launch } = actions;
  const { overview, notify } = useData();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { playlists: saved } = useSavedSharedPlaylists();
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const list = useRef<HTMLElement>(null);
  const nav = useGlide<HTMLElement>("a.active");
  const menu = usePopover();
  const [menuFor, setMenuFor] = useState<PlaylistSummaryDto>();
  const [share, setShare] = useState<{ id: string; issued: Promise<ShareLinkDto> }>();

  const openMenu = useRef(menu);
  openMenu.current = menu;
  const showMenu = useCallback((playlist: PlaylistSummaryDto, anchor: HTMLButtonElement) => {
    const control = openMenu.current;
    // The same button closes its menu; another one moves it.
    if (control.anchorRef.current === anchor) return control.toggle();
    control.anchorRef.current = anchor;
    setMenuFor(playlist);
    requestAnimationFrame(() => openMenu.current.show());
  }, []);
  // The menu lives at the end of the panel: without this Tab would walk the whole list to reach it.
  useEffect(() => { if (menu.open) menu.popRef.current?.querySelector("button")?.focus(); }, [menu.open, menuFor]);
  // The list scrolls: keep the open playlist in view.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("a.active")?.closest(".side-playlist")?.scrollIntoView({ block: "nearest" });
  }, [pathname, overview.playlists.length]);
  useEffect(() => { if (error && pathname !== "/playlists") notify(error, true); }, [error]);

  const own = useMemo(() => overview.playlists.filter(playlist => matchesSearch(query, playlist.title)), [overview.playlists, query]);
  const shared = saved.filter(playlist => matchesSearch(query, playlist.title, playlist.sharedBy));
  const closeSearch = () => { setFinding(false); setQuery(""); };
  return <aside className="side" aria-label="Панель медиатеки">
    <Frost />
    <div className="side-head">
      <Link className="brand" to="/" aria-label="hibiki, медиатека" title="Медиатека"><Logo /><span className="side-wide">hibiki</span></Link>
      {!fixed && <button type="button" className="icon-button" aria-label={rail ? "Развернуть панель" : "Свернуть панель"} title={rail ? "Развернуть панель" : "Свернуть панель"}
        aria-pressed={rail} onClick={toggle}>{rail ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button>}
    </div>
    <nav ref={nav} className="side-nav" aria-label="Разделы">
      <span className="ds-glide" aria-hidden="true" />
      <NavLink to="/" end title="Медиатека"><Library size={18} /><span className="side-wide">Медиатека</span><i className="side-wide num">{overview.total.toLocaleString("ru")}</i></NavLink>
      <NavLink to="/playlists" title="Плейлисты"><ListMusic size={18} /><span className="side-wide">Плейлисты</span><i className="side-wide num">{overview.playlists.length || ""}</i></NavLink>
      <NavLink to="/tags" title="Теги"><Tags size={18} /><span className="side-wide">Теги</span><i className="side-wide num">{overview.tags.filter(tag => !tag.archived).length.toLocaleString("ru")}</i></NavLink>
      <NavLink to="/jobs" title="Задания"><Download size={18} /><span className="side-wide">Задания</span>{activeJobs > 0 && <b className="job-count" aria-label={`Активных заданий: ${activeJobs}`}>{activeJobs}</b>}</NavLink>
    </nav>
    <div className="side-title">
      <h2 className="side-wide">Плейлисты</h2>
      <button type="button" className="icon-button side-wide" aria-label="Найти плейлист" title="Найти плейлист" aria-expanded={finding}
        onClick={() => finding ? closeSearch() : setFinding(true)}><Search size={17} /></button>
      <button type="button" className="icon-button" aria-label="Создать плейлист" title="Создать плейлист" onClick={createPlaylist}><Plus size={18} /></button>
    </div>
    {finding && !rail && <label className="ds-search side-search">
      <Search size={16} aria-hidden="true" />
      <input autoFocus type="search" aria-label="Поиск плейлистов" placeholder="Название плейлиста" value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={(event: KeyboardEvent) => { if (event.key === "Escape") closeSearch(); }} />
      <button type="button" className="icon-button" aria-label="Закрыть поиск" onClick={closeSearch}><X size={15} /></button>
    </label>}
    <nav ref={list} className="side-list" aria-label="Список плейлистов">
      {own.map(playlist => <SidePlaylist key={playlist.id} playlist={playlist} launch={launch} menu={showMenu} menuOpen={menu.open && menuFor?.id === playlist.id} rail={rail} />)}
      {shared.map(playlist => <div key={playlist.id} className="side-playlist" title={playlist.title}>
        {rail ? <NavLink className="side-cover" to={`/shared-playlists/${encodeURIComponent(playlist.id)}`} title={playlist.title} aria-label={playlist.title}><GenerativeCover seed={playlist.title} /></NavLink> : <>
        <button type="button" className="side-cover" aria-label={`Играть плейлист «${playlist.title}»`} disabled={playlist.status !== "active"}
          onClick={() => launch({ kind: "saved", id: playlist.id, title: playlist.title })}>
          <GenerativeCover seed={playlist.title} /><span className="side-over" aria-hidden="true"><Play size={17} fill="currentColor" /></span>
        </button>
        <NavLink className="side-name" to={`/shared-playlists/${encodeURIComponent(playlist.id)}`}>
          <b className="truncate">{playlist.title}</b>
          <small className="truncate">{playlist.status === "active" ? <Users size={13} aria-hidden="true" /> : <CircleAlert size={13} aria-hidden="true" />}{playlist.status === "active" ? `От ${playlist.sharedBy}` : "Доступ закрыт"}</small>
        </NavLink></>}
      </div>)}
      {!own.length && !shared.length && <p className="side-hint side-wide">{query ? "Такого плейлиста нет." : "Здесь будут подборки, собранные вами."}</p>}
    </nav>
    <div className="side-foot">
      <NavLink className="side-account" to="/settings" title="Настройки" aria-label={`Настройки, аккаунт ${user.login}`}>
        <span className="avatar" aria-hidden="true">{user.login.slice(0, 1).toUpperCase()}</span><b className="side-wide truncate">{user.login}</b>
      </NavLink>
      <YoutubeSyncNotifications reload={refresh} />
      <NavLink className="icon-button side-wide" to="/settings" aria-label="Настройки" title="Настройки"><Settings2 size={18} /></NavLink>
      <button type="button" className="icon-button" aria-label="Выйти" title="Выйти" onClick={logout}><LogOut size={17} /></button>
    </div>
    <Popover control={menu} label={menuFor ? `Действия с плейлистом «${menuFor.title}»` : "Действия с плейлистом"} className="action-pop">
      {menuFor && <>
        <button type="button" className="ds-option" onClick={() => { menu.hide(); launch({ kind: "own", id: menuFor.id, title: menuFor.title }, false); }}><Play size={17} />Играть по порядку</button>
        <button type="button" className="ds-option" onClick={() => { menu.hide(); launch({ kind: "own", id: menuFor.id, title: menuFor.title }, true); }}><Shuffle size={17} />Играть вперемешку</button>
        <button type="button" className="ds-option" onClick={() => { menu.hide(); navigate(`/playlists/${menuFor.id}?edit=1`); }}><Pencil size={17} />Изменить</button>
        <button type="button" className="ds-option" onClick={() => { menu.hide(); setShare({ id: menuFor.id, issued: issueShare("playlist", menuFor.id) }); }}><Link2 size={17} />Поделиться</button>
      </>}
    </Popover>
    {share && <Suspense fallback={null}><IssueShare key={share.id} kind="playlist" targetId={share.id} issued={share.issued} close={() => setShare(undefined)} /></Suspense>}
  </aside>;
});
