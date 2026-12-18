import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { Plus, Check, KeyRound, Copy, FolderOpen, HardDrive, Youtube, History, Link2, UserRound, Bot, Smartphone } from "lucide-react";
import type { UserDto } from "@hibiki/contracts";
import { api } from "./api";
import { Button, ErrorMessage, Modal, useData } from "./WorkspaceUi";
import { KanameSettings } from "./KanameSettings";
import { StorageSettings } from "./StorageSettings";
import { YoutubeSyncSettings } from "./YoutubeSync";
import { HistorySettings } from "./HistorySettings";
import { ShareManager } from "./Sharing";
import TransferSettings from "./TransferSettings";

export default function SettingsPage({ user, kaname }: { user: UserDto; kaname: boolean }) {
  const { overview, notify } = useData(),
    [allTokens, setTokens] = useState<
      { id: string; name: string; kind: "agent" | "device"; createdAt: string; lastUsedAt: string | null }[]
    >([]),
    [name, setName] = useState(""),
    [newToken, setNewToken] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const tokens = allTokens.filter(token => token.kind !== "device"),
    devices = allTokens.filter(token => token.kind === "device");
  const [params, setParams] = useSearchParams();
  const sections: { id: string; label: string; icon: ReactNode }[] = [
    { id: "storage", label: "Хранилище", icon: <HardDrive size={16} /> },
    { id: "youtube", label: "YouTube", icon: <Youtube size={16} /> },
    { id: "history", label: "История", icon: <History size={16} /> },
    { id: "links", label: "Мои ссылки", icon: <Link2 size={16} /> },
    { id: "agent", label: "ИИ-агент (MCP)", icon: <Bot size={16} /> },
    { id: "devices", label: "Устройства", icon: <Smartphone size={16} /> },
    { id: "transfer", label: "Перенос", icon: <FolderOpen size={16} /> },
    { id: "account", label: "Аккаунт", icon: <UserRound size={16} /> },
  ];
  const section = sections.some(item => item.id === params.get("section")) ? params.get("section")! : "storage";
  const show = (id: string) => section === id;
  const nav = useRef<HTMLElement>(null);
  // On the phone the sections are one scrolled row: keep the open one in view.
  useEffect(() => {
    const list = nav.current, active = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !active || list.scrollWidth <= list.clientWidth) return;
    const a = active.getBoundingClientRect(), l = list.getBoundingClientRect();
    list.scrollLeft += a.left + a.width / 2 - (l.left + l.width / 2);
  }, [section]);
  async function loadTokens() {
    try {
      const data = await api("/tokens");
      setTokens(data.tokens);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    void loadTokens();
  }, []);
  const mcpUrl = `${location.origin}/mcp`;
  async function copy(value: string, success: string) {
    try {
      await navigator.clipboard.writeText(value);
      notify(success);
    } catch {
      notify(
        "Не удалось скопировать. Выделите и скопируйте текст вручную.",
        true,
      );
    }
  }
  return (
    <>
      <header className="page-head">
        <h1>Настройки</h1>
        <p>Хранилище, ссылки, агент и перенос медиатеки.</p>
      </header>
      <div className="settings-shell">
      <nav ref={nav} className="settings-nav" aria-label="Разделы настроек">
        {sections.map(item => <button key={item.id} type="button" aria-current={show(item.id) ? "page" : undefined}
          onClick={() => setParams(item.id === "storage" ? {} : { section: item.id }, { replace: true })}>{item.icon}{item.label}</button>)}
      </nav>
      <div className="settings-layout" key={section}>
        {show("storage") && <StorageSettings key={user.id} />}
        {show("youtube") && <YoutubeSyncSettings />}
        {show("history") && <HistorySettings playlists={overview.playlists} revision={overview.revision} />}
        {show("links") && <section className="settings-card"><div className="settings-card-heading"><span className="settings-icon"><Link2 size={22} /></span>
          <div><h2>Мои ссылки</h2><p>Записи и плейлисты, которыми вы поделились: срок, доступ и отзыв.</p></div></div>
          <ShareManager embedded /></section>}
        {show("agent") && <section className="settings-card">
          <div className="settings-card-heading">
            <span className="settings-icon">
              <KeyRound size={22} />
            </span>
            <div>
              <h2>Подключение ИИ-агента</h2>
              <p>
                Пусть ваш агент помогает собирать и настраивать медиатеку через
                MCP.
              </p>
            </div>
          </div>
          <label>
            Адрес MCP-сервера
            <div className="copy-field">
              <input value={mcpUrl} readOnly />
              <button
                className="icon-button"
                aria-label="Скопировать адрес MCP"
                onClick={() => copy(mcpUrl, "Адрес MCP скопирован")}
              >
                <Copy size={16} />
              </button>
            </div>
          </label>
          <p className="small muted">
            Добавьте этот адрес в MCP-клиент агента и передайте личный токен как{" "}
            <code>Authorization: Bearer …</code>. Агент получает доступ только к
            вашей библиотеке.
          </p>
          <div className="section-heading token-heading">
            <h3>Личные токены</h3>
            <span className="small muted">{tokens.length} активно</span>
          </div>
          <ErrorMessage error={error} />
          <div className="token-list">
            {tokens.map((token) => (
              <div key={token.id}>
                <span className="token-dot">
                  <KeyRound size={15} />
                </span>
                <div>
                  <strong>{token.name}</strong>
                  <small>
                    Создан{" "}
                    {new Date(token.createdAt).toLocaleDateString("ru-RU")}
                  </small>
                </div>
                <Button
                  className="subtle compact"
                  onClick={async () => {
                    try {
                      await api(`/tokens/${token.id}`, "DELETE");
                      await loadTokens();
                      notify(
                        "Токен отозван. Агент больше не сможет его использовать.",
                      );
                    } catch (e) {
                      notify((e as Error).message, true);
                    }
                  }}
                >
                  Отозвать
                </Button>
              </div>
            ))}
            {!tokens.length && (
              <p className="muted small">
                Пока нет токенов. Создайте отдельный для каждого агента.
              </p>
            )}
          </div>
          <form
            className="create-token-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                const data = await api("/tokens", "POST", { name });
                setNewToken(data.token);
                setName("");
                await loadTokens();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <input
              aria-label="Название токена"
              placeholder="Название, например Codex"
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
              required
            />
            <Button
              className="primary"
              type="submit"
              busy={busy}
              disabled={!name.trim()}
            >
              <Plus size={16} />
              Создать токен
            </Button>
          </form>
        </section>}
        {show("devices") && <section className="settings-card">
          <div className="settings-card-heading">
            <span className="settings-icon"><Smartphone size={22} /></span>
            <div>
              <h2>Устройства</h2>
              <p>Телефоны, где вы вошли в приложение Ougi. Отключите тот, что потерян или больше не нужен.</p>
            </div>
          </div>
          <div className="section-heading token-heading">
            <h3>Подключённые устройства</h3>
            <span className="small muted">{devices.length} активно</span>
          </div>
          <ErrorMessage error={error} />
          <div className="token-list device-list">
            {devices.map(device => (
              <div key={device.id}>
                <span className="token-dot"><Smartphone size={15} /></span>
                <div>
                  <strong title={device.name}>{device.name}</strong>
                  <small>
                    Подключено {new Date(device.createdAt).toLocaleDateString("ru-RU")}
                    {device.lastUsedAt && <> · активность {new Date(device.lastUsedAt).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}</>}
                  </small>
                </div>
                <Button className="subtle compact" aria-label={`Отключить ${device.name}`} onClick={async () => {
                  try {
                    await api(`/tokens/${device.id}`, "DELETE");
                    await loadTokens();
                    notify("Устройство отключено. Приложению на нём нужно будет войти заново.");
                  } catch (e) {
                    notify((e as Error).message, true);
                  }
                }}>Отключить</Button>
              </div>
            ))}
            {!devices.length && <p className="muted small">
              Пока нет устройств. Войдите в приложении Ougi на телефоне — он появится здесь.
            </p>}
          </div>
        </section>}
        {show("transfer") && <TransferSettings userId={user.id} />}
        {show("account") && kaname && <KanameSettings userId={user.id} />}
        {show("account") && <section className="settings-card account-settings">
          <div className="settings-card-heading">
            <span className="avatar">
              {user.login.slice(0, 1).toUpperCase()}
            </span>
            <div>
              <h2>{user.login}</h2>
              <p>Личный аккаунт в вашей установке Hibiki</p>
            </div>
            <span className="status-pill">
              <span className="online-dot" />
              Подключён
            </span>
          </div>
          <p className="muted small">
            Положение в очереди, громкость, перемешивание и повтор сохраняются
            автоматически. После перезагрузки нажмите «Воспроизвести», чтобы
            продолжить.
          </p>
        </section>}
      </div>
      </div>
      {newToken && (
        <Modal
          title="Токен готов"
          subtitle="Скопируйте его сейчас — полностью он показывается один раз."
          close={() => setNewToken("")}
        >
          <div className="token-secret">
            <code>{newToken}</code>
            <button
              className="icon-button"
              aria-label="Скопировать токен"
              onClick={() => copy(newToken, "Токен скопирован")}
            >
              <Copy size={18} />
            </button>
          </div>
          <p className="muted small">
            Сохраните токен в настройках вашего агента. При необходимости его
            можно отозвать на этой странице.
          </p>
          <div className="modal-actions">
            <Button className="primary" onClick={() => setNewToken("")}>
              Готово
              <Check size={16} />
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
