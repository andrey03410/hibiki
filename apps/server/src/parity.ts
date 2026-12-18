/**
 * Agent parity (vision, 2026-12-01): everything the owner can do on the site, the agent
 * can do over MCP. Each site route maps to MCP tools or to a named exception.
 * parity.test.ts fails when a route or a tool is missing from this registry.
 */
export type ParityEntry = { tools: string[] } | { exception: keyof typeof PARITY_EXCEPTIONS };

/** Owner decision P01 (2026-12-01): what stays on the site and why. */
export const PARITY_EXCEPTIONS = {
  account: "Вход, выход и регистрация — сессия браузера; агент работает по своему токену.",
  tokens: "Выпуск и отзыв токенов MCP меняют права самого агента и остаются у владельца.",
  player: "Состояние плеера вкладки: громкость, очередь, позиция и запись прослушивания. Агент не слушает.",
  stream: "Потоковая отдача звука, видео и обложек плееру. Файлы целиком агент получает через library_export.",
  admin: "Администрирование Kaname (/admin).",
  device: "Вход и выход мобильного приложения Ougi: одноразовый код с PKCE и токен устройства. Агент работает по своему токену.",
  offline: "Синхронизация скачанного в мобильном приложении; агенту нечего скачивать на устройство (владелец согласовал 18.12.2026, Ougi В12).",
} as const;

const tools = (...names: string[]): ParityEntry => ({ tools: names });
const exception = (name: keyof typeof PARITY_EXCEPTIONS): ParityEntry => ({ exception: name });

export const PARITY: Record<string, ParityEntry> = {
  "POST /api/auth/login": exception("account"),
  "POST /api/auth/logout": exception("account"),
  "POST /api/auth/register": exception("account"),
  "GET /api/me": tools("capabilities"),
  "GET /api/auth/device": exception("device"),
  "GET /api/auth/device/:id": exception("device"),
  "POST /api/auth/device/:id": exception("device"),
  "POST /api/auth/device/token": exception("device"),
  "POST /api/auth/device/logout": exception("device"),
  "GET /api/offline/library": exception("offline"),
  "GET /api/tokens": exception("tokens"),
  "POST /api/tokens": exception("tokens"),
  "DELETE /api/tokens/:id": exception("tokens"),
  "GET /api/settings": exception("player"),
  "PUT /api/settings": exception("player"),
  "POST /api/history/attempts": exception("player"),
  "GET /api/playlists/:id/playback": exception("player"),

  "GET /api/library": tools("media_list", "tags_list", "playlists_list"),
  "GET /api/library/overview": tools("media_list", "tags_list", "playlists_list"),
  "POST /api/library/ids": tools("media_list"),
  "POST /api/library/items": tools("media_get"),
  "POST /api/library/page": tools("media_list"),
  "POST /api/library/section-covers": tools("media_list"),
  "GET /api/items": tools("media_list"),
  "GET /api/items/:id": tools("media_get", "external_uses_list"),
  "PATCH /api/items/:id": tools("media_update_many"),
  "PATCH /api/items/:id/favorite": tools("media_update_many"),
  "POST /api/items/batch": tools("media_update_many"),
  "DELETE /api/items/:id": tools("media_delete", "media_delete_many"),
  "DELETE /api/items/:id/sources/:sourceId": tools("media_delete_sources"),
  "POST /api/items/upload": tools("media_upload_begin"),
  "POST /api/uploads/:id": tools("media_upload_begin", "media_upload_status", "library_import_begin", "media_visual_upload_begin"),
  "PUT /api/uploads/:id": tools("library_import_begin"),
  "POST /api/items/import-local": tools("media_import_local"),
  "POST /api/items/:id/shared-copy": tools("share_copy"),
  "GET /api/items/:id/replacements": tools("media_proposals_list"),
  "POST /api/items/:id/replacements/preview": tools("media_propose_replacement", "media_upload_begin", "media_replace_source"),
  "POST /api/items/:id/replacements/:proposalId/preview": tools("media_proposal_apply"),
  "POST /api/items/:id/replacements/:proposalId/confirm": tools("media_proposal_apply"),
  "POST /api/items/:id/replacements/:proposalId/decline": tools("media_proposal_decline"),
  "POST /api/items/:id/visual/prepare": tools("media_set_visual"),
  "PUT /api/items/:id/visual": tools("media_set_visual"),
  "DELETE /api/items/:id/visual": tools("media_clear_visual"),
  "POST /api/items/:id/visual/upload": tools("media_visual_upload_begin"),
  "GET /api/items/:id/artwork": exception("stream"),
  "GET /api/items/:id/sound/:revision": exception("stream"),
  "GET /api/items/:id/visual/:revision": exception("stream"),
  "GET /files/:id": exception("stream"),
  "GET /files/:id/audio": exception("stream"),

  "GET /api/notes": tools("notes_list"),
  "PUT /api/notes/:type/:id": tools("note_set"),

  "GET /api/tags": tools("tags_list"),
  "POST /api/tags": tools("tag_save"),
  "PATCH /api/tags/:id": tools("tag_save"),
  "DELETE /api/tags/:id": tools("tag_delete"),
  "GET /api/classification/latest": tools("classification_latest"),
  "POST /api/classification/preview": tools("classification_preview"),
  "POST /api/classification/:id/apply": tools("classification_apply"),
  "POST /api/classification/:id/undo": tools("classification_undo"),

  "GET /api/playlists": tools("playlists_list"),
  "POST /api/playlists": tools("playlist_save"),
  "GET /api/playlists/:id": tools("playlist_get"),
  "PATCH /api/playlists/:id": tools("playlist_save", "playlist_edit_items"),
  "DELETE /api/playlists/:id": tools("playlist_delete"),
  "GET /api/playlists/:id/detail": tools("playlist_get"),
  "POST /api/playlists/:id/rows": tools("playlist_get"),
  "GET /api/playlists/:id/resolve": tools("playlist_explain"),
  "GET /api/playlists/:id/exclusions": tools("playlist_explain"),
  "POST /api/playlists/preview": tools("playlist_preview", "playlist_validate"),

  "POST /api/youtube-sync/playlists": tools("youtube_sync_create"),
  "GET /api/playlists/:id/youtube-sync": tools("youtube_sync_get"),
  "PATCH /api/playlists/:id/youtube-sync": tools("youtube_sync_edit"),
  "POST /api/playlists/:id/youtube-sync/check": tools("youtube_sync_check"),
  "POST /api/playlists/:id/youtube-sync/apply": tools("youtube_sync_apply"),
  "GET /api/youtube-sync/preference": tools("youtube_sync_preference"),
  "PATCH /api/youtube-sync/preference": tools("youtube_sync_preference"),
  "GET /api/youtube-sync/notices": tools("youtube_notices"),
  "PATCH /api/youtube-sync/notices/:id/read": tools("youtube_notices"),

  "GET /api/share-links": tools("share_list"),
  "POST /api/share-links": tools("share_create"),
  "GET /api/share-links/:id": tools("share_list"),
  "PATCH /api/share-links/:id": tools("share_set_expiry", "share_set_reshare"),
  "DELETE /api/share-links/:id": tools("share_revoke"),
  "GET /api/shared/:token": tools("share_open"),
  "POST /api/shared/:token/save": tools("share_save"),
  "GET /api/shared-playlists": tools("playlists_list"),
  "GET /api/shared-playlists/:id": tools("playlists_list", "share_open"),
  "POST /api/shared-playlists/:id/save": tools("share_save"),
  "DELETE /api/shared-playlists/:id": tools("shared_playlist_remove"),
  "GET /api/shared/:token/items/:itemId/artwork": exception("stream"),
  "GET /api/shared/:token/items/:itemId/sound/:revision": exception("stream"),
  "GET /api/shared/:token/items/:itemId/sources/:source": exception("stream"),
  "GET /api/shared/:token/items/:itemId/sources/:source/audio": exception("stream"),
  "GET /api/shared/:token/items/:itemId/visual/:revision": exception("stream"),
  "GET /api/shared-items/:id/artwork": exception("stream"),
  "GET /api/shared-items/:id/sound/:revision": exception("stream"),
  "GET /api/shared-items/:id/sources/:source": exception("stream"),
  "GET /api/shared-items/:id/sources/:source/audio": exception("stream"),
  "GET /api/shared-items/:id/visual/:revision": exception("stream"),
  "GET /api/shared-playlists/:id/items/:itemId/artwork": exception("stream"),
  "GET /api/shared-playlists/:id/items/:itemId/sound/:revision": exception("stream"),
  "GET /api/shared-playlists/:id/items/:itemId/sources/:source": exception("stream"),
  "GET /api/shared-playlists/:id/items/:itemId/sources/:source/audio": exception("stream"),
  "GET /api/shared-playlists/:id/items/:itemId/visual/:revision": exception("stream"),

  "GET /api/jobs": tools("jobs_list"),
  "POST /api/jobs": tools("media_import_youtube", "media_download", "media_refresh", "library_export"),
  "GET /api/jobs/:id": tools("job_get"),
  "POST /api/jobs/:id/cancel": tools("job_cancel"),
  "POST /api/jobs/:id/retry": tools("job_retry"),
  "GET /api/jobs/:id/download": tools("job_get"),

  "GET /api/storage": tools("storage_usage"),
  "POST /api/storage/cleanup": tools("storage_cleanup"),
  "GET /api/exports/estimate": tools("library_export_estimate"),
  "POST /api/exports/estimate": tools("library_export_estimate"),
  "POST /api/imports": tools("library_import_local", "library_import_begin"),
  "POST /api/imports/upload": tools("library_import_begin"),
  "PUT /api/imports/:id/upload": tools("library_import_begin"),
  "POST /api/imports/:id/apply": tools("library_import_apply"),

  "GET /api/history/summary": tools("history_summary"),
  "GET /api/history/summary.csv": tools("history_summary"),
  "GET /api/history/items/:id": tools("history_summary"),
  "GET /api/history/attempts": tools("history_attempts"),
  "GET /api/history/attempts.csv": tools("history_attempts"),
  "GET /api/history/preference": tools("history_preference"),
  "PUT /api/history/preference": tools("history_preference"),
  "GET /api/history/cleanup/context": tools("history_cleanup_preview"),
  "POST /api/history/cleanup/preview": tools("history_cleanup_preview"),
  "POST /api/history/cleanup/confirm": tools("history_cleanup_confirm"),
  "POST /api/history/reset": tools("history_reset"),
};

/** Routes that are not owner actions: the MCP endpoint itself and the static site. */
export const PARITY_IGNORED = new Set(["GET /*", "GET /mcp", "POST /mcp", "DELETE /mcp"]);
/** Routes that exist only with Kaname enabled and are covered by the admin exception. */
export const PARITY_KANAME_PREFIXES = ["/api/kaname/", "/api/auth/kaname/", "/internal/"];

export function parityExceptions() {
  return Object.entries(PARITY_EXCEPTIONS).map(([name, reason]) => ({ name, reason }));
}
