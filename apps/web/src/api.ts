let workspaceOwner: string | undefined;
export function setWorkspaceOwner(owner: string | undefined) {
  workspaceOwner = owner;
}

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status?: number,
    /** Machine-readable context of the refusal, e.g. the list of an external_use warning. */
    public details?: unknown,
  ) {
    super(message);
  }
}
export async function apiResponse(path: string, options: RequestInit = {}): Promise<Response> {
  const owner = workspaceOwner;
  const headers = new Headers(options.headers);
  if (owner) headers.set("X-Hibiki-Workspace", owner);
  const response = await fetch(`/api${path}`, { ...options, credentials: "same-origin", headers });
  options.signal?.throwIfAborted();
  if (!response.ok) {
    const data = await response.json().catch(() => undefined);
    options.signal?.throwIfAborted();
    if (data?.error?.code === "workspace_changed" && owner === workspaceOwner) window.location.reload();
    throw new ApiError(
      data?.error?.code ?? "REQUEST_FAILED",
      data?.error?.message ?? `Не удалось выполнить запрос (${response.status})`,
      response.status,
      data?.error?.details,
    );
  }
  return response;
}

export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  priority?: RequestPriority,
  signal?: AbortSignal,
): Promise<T> {
  const form = body instanceof FormData;
  const response = await apiResponse(path, {
    method,
    priority,
    signal,
    headers: body !== undefined && !form ? { "Content-Type": "application/json" } : undefined,
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => {
    signal?.throwIfAborted();
    throw new ApiError("BAD_RESPONSE", "Не удалось прочитать ответ сервера. Повторите запрос.", response.status);
  });
  signal?.throwIfAborted();
  return data as T;
}

export function formatBytes(bytes: number): string {
  const units = ["Б", "КиБ", "МиБ", "ГиБ", "ТиБ"];
  const unit = bytes > 0 ? Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10)) : 0;
  return `${(bytes / 1024 ** unit).toLocaleString("ru-RU", { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

export function formatDuration(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const seconds = Math.max(0, Math.floor(value));
  if (seconds >= 3600)
    return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
export function humanDuration(value: number): string {
  const minutes = Math.round(value / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`
    : `${minutes} мин`;
}
export function mediaWord(count: number): string {
  const n = count % 100,
    last = n % 10;
  return n >= 11 && n <= 14
    ? "записей"
    : last === 1
      ? "запись"
      : last >= 2 && last <= 4
        ? "записи"
        : "записей";
}
