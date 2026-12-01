import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "./db";
import { HttpError, invariant } from "./errors";
import { centralAccess, env, kanameEnabled, withCachedAccess, type Access } from "./kaname";

/**
 * Connected services of the Kaname ecosystem (feature 31, decision T01). A service is the
 * pair CONSUMER_<ID>_TOKEN (≥ 32 characters) and optional CONSUMER_<ID>_TITLE. The key is
 * shared directly between Hibiki and the service; Hibiki still asks Kaname whether the
 * participant has a Hibiki assignment. A new service needs configuration only.
 */
export interface Consumer { id: string; title: string; token: string }

export const CONSUMER_PREFIX = "/internal/consumer/v1";
export const MIN_CONSUMER_TOKEN = 32;
export const SIGNED_URL_MAX_SECONDS = 86_400;
/** Clock skew tolerated between Hibiki and a service when it signs a link for 24 hours. */
const SIGNATURE_SKEW_SECONDS = 60;

/** Each ignored key is reported once per process, by variable name only. */
const warned = new Set<string>();
function ignored(name: string, reason: string) {
  const key = name + "\n" + reason;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`consumer_token_ignored: ${name} не принят — ${reason}`);
}

function capitalized(id: string) {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export function consumers(): Consumer[] {
  // A service key equal to any Kaname secret would let one leak open the other door.
  const kaname = new Set(Object.entries(process.env)
    .filter(([name, value]) => name.startsWith("KANAME_") && value).map(([, value]) => value!));
  const list: Consumer[] = [];
  for (const [name, token] of Object.entries(process.env)) {
    const match = /^CONSUMER_([A-Z][A-Z0-9_]*)_TOKEN$/.exec(name);
    if (!match || !token) continue;
    if (token.length < MIN_CONSUMER_TOKEN) { ignored(name, `ключ короче ${MIN_CONSUMER_TOKEN} символов`); continue; }
    if (kaname.has(token)) { ignored(name, "ключ совпадает с одним из KANAME_*"); continue; }
    const id = match[1]!.toLowerCase().replaceAll("_", "-");
    if (!/^[a-z][a-z0-9-]*$/.test(id)) continue;
    const title = process.env[`CONSUMER_${match[1]}_TITLE`]?.trim() || capitalized(id);
    list.push({ id, title, token });
  }
  return list.sort((a, b) => a.id.localeCompare(b.id));
}

export function consumerById(id: string) {
  return consumers().find(consumer => consumer.id === id);
}
export function consumerTitle(id: string) {
  return consumerById(id)?.title ?? capitalized(id);
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** The Bearer key of a JSON request; compared with every configured key in constant time. */
export function authenticateConsumer(header: string | undefined): Consumer {
  const supplied = digest(header?.startsWith("Bearer ") ? header.slice(7) : "\u0000");
  let found: Consumer | undefined;
  for (const consumer of consumers())
    if (timingSafeEqual(digest(consumer.token), supplied)) found = consumer;
  invariant(found, 401, "consumer_token", "Нужен ключ подключённого сервиса");
  return found;
}

/**
 * The participant a service acts for. With Kaname the subject is the Kaname subject and the
 * Hibiki assignment is checked (a positive answer is reused for 60 s, as for MCP); without
 * Kaname the subject is the login of a local user.
 */
export async function consumerUser(db: Db, subject: string | undefined): Promise<{ user: { id: string; login: string }; access: Access | null }> {
  invariant(subject && subject.length <= 255, 403, "consumer_subject", "Не указан участник");
  const user = kanameEnabled()
    ? await db.user.findUnique({ where: { kanameIssuer_kanameSubject: { kanameIssuer: env("KANAME_OIDC_ISSUER"), kanameSubject: subject } } })
    : await db.user.findUnique({ where: { login: subject } });
  invariant(user && !user.suspended, 403, "consumer_subject", "Участник не найден в Hibiki");
  const access = kanameEnabled() ? await withCachedAccess(() => centralAccess(subject)) : null;
  return { user: { id: user.id, login: user.login }, access };
}

export function signFilePath(key: string, consumer: string, subject: string, path: string, expires: number) {
  return createHmac("sha256", Buffer.from(key, "utf8"))
    .update(`${consumer}\n${subject}\n${path}\n${expires}`, "utf8").digest("base64url");
}

/**
 * Checks a signed file link: the consumer, the HMAC over consumer, subject, path and expiry,
 * then the expiry itself. A link may live at most 24 hours.
 */
export function verifyFileSignature(query: Record<string, unknown>, path: string) {
  const text = (value: unknown) => typeof value === "string" ? value : "";
  const c = text(query.c), s = text(query.s), e = text(query.e), g = text(query.g);
  const consumer = consumerById(c);
  const expires = /^\d{1,12}$/.test(e) ? Number(e) : NaN;
  const denied = () => new HttpError(401, "consumer_token", "Неверная подпись ссылки");
  if (!consumer || !s || !Number.isSafeInteger(expires) || !/^[A-Za-z0-9_-]{43}$/.test(g)) throw denied();
  const expected = Buffer.from(signFilePath(consumer.token, c, s, path, expires));
  if (!timingSafeEqual(expected, Buffer.from(g))) throw denied();
  const now = Math.floor(Date.now() / 1000);
  invariant(expires >= now, 410, "consumer_link_expired", "Срок ссылки истёк");
  invariant(expires <= now + SIGNED_URL_MAX_SECONDS + SIGNATURE_SKEW_SECONDS, 401, "consumer_token",
    "Ссылка дольше 24 часов не принимается");
  return { consumer, subject: s, expires };
}
