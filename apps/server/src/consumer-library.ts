import type { Prisma } from "@prisma/client";
import type { ConsumerFile, ConsumerItem, ConsumerTag, Performance, TagGroup, Voice } from "@hibiki/contracts";
import { parseStoredQuality } from "./media-quality";
import { CONSUMER_PREFIX } from "./consumers";

type Tx = Prisma.TransactionClient;
type FileRow = Prisma.MediaFileGetPayload<object>;

const fileShape = (file: FileRow) => {
  const quality = parseStoredQuality(file.quality);
  const video = (quality?.origin ?? quality)?.video ?? quality?.video;
  const audio = (quality?.origin ?? quality)?.audio;
  return { quality, video, audio };
};
const dimension = (value: number | undefined) => value && Number.isInteger(value) && value > 0 ? value : undefined;

function consumerFile(sourceId: string, file: FileRow): ConsumerFile {
  const { video, audio } = fileShape(file);
  const width = dimension(video?.width), height = dimension(video?.height);
  return {
    sourceId, fileId: file.id, hash: file.hash, mime: file.mime, kind: file.kind === "video" ? "video" : "audio",
    bytes: Number(file.bytes), duration: file.duration ?? null, hasAudio: file.hasAudio ?? null,
    ...(width && { width }), ...(height && { height }),
    quality: audio ? { label: audio.label, class: audio.class, format: audio.format } : null,
  };
}

export function consumerTag(tag: { id: string; name: string; label: string | null; group: string; parentIds: string }): ConsumerTag {
  return { id: tag.id, name: tag.label ?? tag.name, group: (tag.group || "extra") as TagGroup, parentIds: JSON.parse(tag.parentIds) };
}

/** Names from the root to the deepest source tag of the record; the first parent wins on several. */
function sourcePath(tags: ConsumerTag[], directory: Map<string, ConsumerTag>) {
  const chain = (tag: ConsumerTag) => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let current: ConsumerTag | undefined = tag; current && !seen.has(current.id); current = directory.get(current.parentIds[0] ?? "")) {
      seen.add(current.id);
      names.unshift(current.name);
    }
    return names;
  };
  const paths = tags.filter(tag => tag.group === "source").map(chain)
    .sort((a, b) => b.length - a.length || a.join("/").localeCompare(b.join("/"), "ru"));
  return paths[0] ?? [];
}

/**
 * Compact cards of own records for a connected service, in the requested order.
 * Only own local files are offered: borrowed sources of a record saved from a share
 * are left out, and such a record without own files is not playable.
 */
export async function consumerItems(tx: Tx, ownerId: string, ids: string[]): Promise<ConsumerItem[]> {
  if (!ids.length) return [];
  const rows = await tx.item.findMany({
    where: { ownerId, id: { in: [...new Set(ids)] } },
    include: {
      sources: {
        where: { ownerId, provider: "local", status: "available", file: { ownerId, NOT: { path: { startsWith: "missing/" } } } },
        include: { file: true },
        orderBy: { id: "asc" },
      },
      tags: { where: { tag: { ownerId, archived: false } }, include: { tag: true } },
      visual: { include: { visualTrack: { include: { file: true } } } },
    },
  });
  const directory = new Map((await tx.tag.findMany({ where: { ownerId, group: "source", archived: false } }))
    .map(tag => [tag.id, consumerTag(tag)]));
  const byId = new Map(rows.map(row => {
    const files = row.sources.flatMap(source => source.file ? [consumerFile(source.id, source.file)] : []);
    const best = [...row.sources].sort((a, b) => (b.file?.audioScore ?? -1) - (a.file?.audioScore ?? -1))[0];
    const preferred = files.find(file => file.sourceId === row.preferredSourceId)
      ?? files.find(file => file.sourceId === best?.id) ?? null;
    const tags = row.tags.map(({ tag }) => consumerTag(tag)).sort((a, b) => a.name.localeCompare(b.name, "ru") || a.id.localeCompare(b.id));
    const names = (group: TagGroup) => tags.filter(tag => tag.group === group).map(tag => tag.name);
    const track = row.visual?.visualTrack;
    const trackFile = track && track.ownerId === ownerId && !track.signature.startsWith("pending:") &&
      track.file.ownerId === ownerId && !track.file.path.startsWith("missing/") ? track.file : undefined;
    const trackVideo = trackFile && fileShape(trackFile).video;
    const item: ConsumerItem = {
      id: row.id, title: row.title, kind: row.kind === "video" ? "video" : "audio", duration: row.duration ?? null,
      performance: row.performance as Performance, voices: JSON.parse(row.voices) as Voice[], favorite: row.favorite,
      tags, sourcePath: sourcePath(tags, directory), artists: names("artist"), extras: names("extra"),
      preferred, files,
      visual: track && trackFile ? {
        trackId: track.id, fileId: trackFile.id, hash: trackFile.hash, streamIndex: track.streamIndex,
        revision: row.visualRevision, duration: track.duration,
        ...(dimension(trackVideo?.width) && { width: trackVideo!.width }),
        ...(dimension(trackVideo?.height) && { height: trackVideo!.height }),
      } : null,
      // An own cover, or one from own audio files (as on the site); the route answers 404 when a file has none.
      artworkPath: row.coverId || files.some(file => file.kind === "audio") ? `${CONSUMER_PREFIX}/items/${encodeURIComponent(row.id)}/artwork` : null,
      playable: files.length > 0,
    };
    return [row.id, item] as const;
  }));
  return ids.flatMap(id => byId.get(id) ?? []);
}
