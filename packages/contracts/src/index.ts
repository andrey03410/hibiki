import { z } from "zod";

const playbackCounter = z.number().int().nonnegative().max(2_147_483_647);
export const playbackTimingShape = {
  startMs: playbackCounter.optional(),
  stalls: playbackCounter.optional(),
  stallMs: playbackCounter.optional(),
  seekMs: playbackCounter.optional(),
  retries: playbackCounter.optional(),
  format: z.string().max(80).optional(),
  previousFormat: z.string().max(80).optional(),
};
export type PlaybackTiming = {
  startMs?: number; stalls?: number; stallMs?: number;
  /** Waiting for sound after a seek, repeated media requests, MIME types of this and the previous track. */
  seekMs?: number; retries?: number; format?: string; previousFormat?: string;
};

export const tagGroupSchema = z.enum(["source", "artist", "genre", "mood", "extra"]);
export const performanceSchema = z.enum(["unknown", "ost", "vocal"]);
export const voiceSchema = z.enum(["male", "female"]);
export const missingGroupSchema = z.enum(["source", "artist", "genre", "mood", "performance", "voice"]);
export type TagGroup = z.infer<typeof tagGroupSchema>;
export type Performance = z.infer<typeof performanceSchema>;
export type Voice = z.infer<typeof voiceSchema>;
export type MissingGroup = z.infer<typeof missingGroupSchema>;

export interface TagDto {
  id: string;
  name: string;
  color: string;
  group?: TagGroup;
  aliases?: string[];
  parentIds?: string[];
  archived?: boolean;
  legacyFlat?: boolean;
}
export const audioClasses = ["hires", "lossless", "lossy"] as const;
export type AudioClass = typeof audioClasses[number];
/** Audio stream quality. `format` groups codecs for filters; `bitDepth` is set for lossless and PCM only. */
export interface AudioQualityDto {
  codec: string;
  format: string;
  class: AudioClass;
  name: string;
  label: string;
  profile?: string;
  bitrate?: number;
  sampleRate?: number;
  bitDepth?: number;
  float?: true;
  channels?: number;
  layout?: string;
}
export interface VideoQualityDto {
  codec: string;
  name: string;
  label: string;
  profile?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
}
export interface MediaStreamsQualityDto {
  container: string;
  bitrate?: number;
  audio?: AudioQualityDto;
  video?: VideoQualityDto;
}
/** Measured file quality. A prepared playback copy also describes its original in `origin`. */
export interface MediaQualityDto extends MediaStreamsQualityDto {
  origin?: MediaStreamsQualityDto;
}
/** The quality that represents a recording: its default sound source, or the original of a prepared copy. */
export interface ItemAudioQualityDto extends AudioQualityDto {
  sourceId: string;
  prepared?: true;
}
export interface SourceDto {
  quality?: MediaQualityDto;
  videoStreams?: Array<{index:number;codec:string}>;
  id: string;
  provider: "youtube" | "local";
  shared?: true;
  externalId?: string;
  url?: string;
  status: "unknown" | "available" | "unavailable";
  reason?: string;
  fileId?: string;
  mime?: string;
  bytes?: number;
  hash?: string;
  hasAudio?: boolean;
  thumbnail?: string;
  streamUrl?: string;
  playbackHints?: { audioStart: number; tailStart?: number };
  audioStreamUrl?: string;
  audioBytes?: number;
  audioMime?: string;
  audioViewStart?: number;
  /** A connected service uses exactly this file. */
  externalUse?: true;
}
export interface ItemDto {
  /** Own cover set by the owner; without it the cover comes from the file or the video. */
  coverUrl?: string;
  audioQuality?: ItemAudioQualityDto;
  visualRevision?: number;
  /** An own clip whose sound (the author's file of a received record) is closed now. It stays hidden, but can be cleared. */
  clipWithoutSound?: true;
  /** `shared` marks a clip of the author of a received record; an own clip replaces it for this owner only. */
  visual?: { available?: boolean; shared?: true; streamUrl: string; duration: number; soundSourceId: string; revision: number };
  id: string;
  title: string;
  originalTitle: string;
  kind: "audio" | "video";
  duration: number | null;
  createdAt: string;
  updatedAt: string;
  tags: TagDto[];
  sources: SourceDto[];
  favorite?: boolean;
  performance?: Performance;
  voices?: Voice[];
  preferredSourceId?: string;
  /** `reshare`: the author lets this owner pass the record on and make a local copy of about `copyBytes`. */
  shared?: { sharedBy: string; available: boolean; delegated?: true; reshare?: true; copyBytes?: number };
  /** Projects of connected services that use this recording (feature 31). */
  externalUses?: ExternalUseDto[];
}
export type ShareKind = "item" | "playlist";
export type ShareStatus = "active" | "expired" | "revoked" | "unavailable";
export interface ShareLinkDto {
  id: string;
  kind: ShareKind;
  targetId: string;
  title: string;
  url?: string;
  createdAt: string;
  expiresAt: string | null;
  status: ShareStatus;
  trackCount: number | null;
  totalCount: number | null;
  allowReshare: boolean;
  missingPermissionCount: number | null;
  unavailableCount: number | null;
}
export interface SharedViewDto {
  kind: ShareKind;
  title: string;
  sharedBy: string;
  items: ItemDto[];
  positions: (string | null)[];
  totalCount: number;
  trackCount: number;
  savedId?: string;
}
export interface SavedSharedPlaylistDto {
  id: string;
  title: string;
  sharedBy: string;
  status: ShareStatus;
  trackCount: number | null;
  totalCount: number | null;
}
export type Rule =
  | { type: "items"; ids: string[] }
  | { type: "playlist"; id: string }
  | { type: "tag"; id: string; descendants?: boolean }
  | { type: "favorite" }
  | {
      type: "history";
      condition: "never-started" | "never-completed" | "skipped-at-least" | "last-started-before";
      count?: number;
      days?: number;
    }
  | {
      type: "filter";
      kind?: "audio" | "video";
      local?: boolean;
      minDuration?: number;
      maxDuration?: number;
    }
  | { type: "union" | "intersection"; rules: Rule[] }
  | { type: "difference"; include: Rule; exclude: Rule };
export interface PlaylistDefinition {
  version: 1;
  rule: Rule;
  sort: "source" | "title" | "newest" | "duration" | "last-started";
  manualOrder?: string[];
}
export interface PlaylistDto {
  id: string;
  title: string;
  description: string;
  definition: PlaylistDefinition;
  revision: number;
  createdAt: string;
  updatedAt: string;
  youtubeLinked?: boolean;
  /** Own cover set by the owner; without it the playlist shows covers of its tracks. */
  coverUrl?: string;
}
export interface JobDto {
  id: string;
  kind: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  /** Fraction complete, from 0 to 1. */
  progress: number;
  completed: number;
  total: number;
  attempt: number;
  error?: string;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
}
export interface LibraryDto {
  items: ItemDto[];
  tags: TagDto[];
  playlists: PlaylistDto[];
  jobs: JobDto[];
}
export interface PlaylistSummaryDto extends Omit<PlaylistDto, "definition"> {
  manual: boolean;
  trackCount: number | null;
  coverUrls?: string[];
}
export interface PlaylistPlaybackDto {
  ids: string[];
  items: ItemDto[];
}
export interface LibraryOverviewDto extends Omit<LibraryDto, "items"> {
  total: number;
  tagCounts: Record<string, number>;
  archivedTagNames?: Record<string, string>;
  revision: string;
}
export interface LibraryCardOverviewDto extends Omit<LibraryOverviewDto, "playlists"> {
  playlists: PlaylistSummaryDto[];
  overviewToken?: string;
  countsKey?: string;
  /** Records per quality `class` and `class.format` in the whole library. */
  audioCounts?: Record<string, number>;
  /** Changes with marks of connected services; the site reloads its rows (feature 31). */
  usageRevision?: number;
}
/** Rows follow the same order as the active tag directory used by compact cards. */
export type LibraryDirectoryRow = [
  id: string, name: string, color: string, group: TagGroup, count: number,
  aliases?: string[] | null, parents?: (number | string)[] | null, legacyFlat?: true,
];
export interface CompactLibraryOverviewDto extends Omit<LibraryCardOverviewDto, "tags" | "tagCounts"> {
  directory: LibraryDirectoryRow[];
}
export interface LibraryPageDto {
  items: ItemDto[];
  total: number;
  nextCursor: string | null;
  tagCounts?: Record<string, number>;
  /** Records per `class` and `class.format`, counted without the quality filter itself. */
  audioCounts?: Record<string, number>;
  selectionId?: string;
  countsKey?: string;
  countsUnchanged?: boolean;
}
export interface LibraryCardDto extends Omit<ItemDto, "tags" | "originalTitle" | "updatedAt"> {
  /** Numeric references address the requested overview tag directory. */
  tagRefs: (number | string)[];
  originalTitle?: string;
  updatedAt?: string;
}
export interface LibraryCardPageDto extends Omit<LibraryPageDto, "items"> {
  countsByIndex?: number[];
  items: LibraryCardDto[];
  tags: TagDto[];
}

const librarySort = z.enum(["title-asc", "title-desc", "duration-asc", "duration-desc", "added-asc", "added-desc", "quality-desc", "quality-asc"]);
/** `hires` | `lossless` | `lossy`, a format (`flac`, `aac`, …) or `class.format`; values are combined with OR. */
export const audioQualityFilterSchema = z.string().regex(/^(?:(?:hires|lossless|lossy)(?:\.[a-z0-9]{1,24})?|[a-z0-9]{1,24})$/);

export const librarySearchSchema = z.object({
  query: z.string().default(""),
  kind: z.enum(["", "audio", "video"]).default(""),
  tagIds: z.array(z.string().min(1).max(256)).default([]),
  tagMode: z.enum(["and", "or"]).optional(),
  // Site filters: sets are combined with AND; a set matches any of its tags, or
  // all of them with `all`. When present, `tagIds`/`tagMode` are ignored.
  tagSets: z.array(z.object({
    group: tagGroupSchema,
    ids: z.array(z.string().min(1).max(256)).min(1).max(1000),
    all: z.boolean().optional(),
  })).max(8).optional(),
  performanceFilter: z.enum(["", "ost", "male", "female", "vocal"]).optional(),
  needsClassification: z.boolean().optional(),
  missingGroup: missingGroupSchema.optional(),
  minDuration: z.string().default(""),
  maxDuration: z.string().default(""),
  addedFrom: z.string().default(""),
  addedThrough: z.string().default(""),
  provider: z.enum(["", "youtube", "local", "working-local"]).default(""),
  availability: z.enum(["", "available", "unknown", "unavailable"]).default(""),
  favoriteOnly: z.boolean().default(false),
  audioQuality: z.array(audioQualityFilterSchema).max(32).default([]),
  sort: librarySort.default("added-desc"),
  timeZone: z.string().max(128).optional(),
});
export type LibrarySearch = z.infer<typeof librarySearchSchema>;
export const browserLibrarySearchSchema = librarySearchSchema.extend({
  sort: z.enum([...librarySort.options, "popular", "recent", "random"]).default("added-desc"),
  randomSeed: z.string().min(1).max(128).optional(),
});
export type BrowserLibrarySearch = z.infer<typeof browserLibrarySearchSchema>;

export interface UserDto {
  id: string;
  login: string;
}
export interface ResolvedPlaylist {
  items: ItemDto[];
  reasons: Record<string, string[]>;
  excluded: Array<{ id: string; title: string; reasons: string[] }>;
  total: number;
  duration: number;
}
export interface PlaylistDetailDto {
  cover?: { url?: string; shared: boolean };
  serverNow: number;
  changeToken: string;
  validUntil: number | null;
  excludedCount: number;
  ids: string[];
  playlist: PlaylistDto;
  resolved: ResolvedPlaylist;
  usesHistory: boolean;
}
export type RepeatMode = "off" | "all" | "one";
export type PlaybackMode = z.infer<typeof playbackModeSchema>;
export interface Settings {
  volume: number;
  lastNonzeroVolume?: number;
  repeat: RepeatMode;
  shuffle: boolean;
  queue: string[];
  queueIndex: number;
  position?: number;
  mode?: PlaybackMode;
  [key: string]: unknown;
}

export const RULE_LIMITS = {
  depth: 20,
  nodes: 500,
  ids: 10_000,
  bytes: 524_288,
} as const;
const idSchema = z.string().min(1).max(256);
export const mediaKindSchema = z.enum(["audio", "video"]);
export const repeatModeSchema = z.enum(["off", "all", "one"]);
export const playbackModeSchema = z.enum(["original", "audio"]);
const durationSchema = z.number().finite().nonnegative();

const recursiveRuleSchema: z.ZodType<Rule> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z
      .object({
        type: z.literal("items"),
        ids: z.array(idSchema).max(RULE_LIMITS.ids),
      })
      .strict(),
    z.object({ type: z.literal("playlist"), id: idSchema }).strict(),
    z.object({ type: z.literal("tag"), id: idSchema, descendants: z.boolean().optional() }).strict(),
    z.object({ type: z.literal("favorite") }).strict(),
    z.object({
      type: z.literal("history"),
      condition: z.enum(["never-started", "never-completed", "skipped-at-least", "last-started-before"]),
      count: z.number().int().min(1).max(1_000_000).optional(),
      days: z.number().int().min(1).max(36_500).optional(),
    }).strict().refine((rule) =>
      (rule.condition === "skipped-at-least") === (rule.count !== undefined) &&
      (rule.condition === "last-started-before") === (rule.days !== undefined),
      { message: "Укажите число пропусков или дней для выбранного условия" },
    ),
    z
      .object({
        type: z.literal("filter"),
        kind: mediaKindSchema.optional(),
        local: z.boolean().optional(),
        minDuration: durationSchema.optional(),
        maxDuration: durationSchema.optional(),
      })
      .strict()
      .refine(
        (rule) =>
          rule.minDuration === undefined ||
          rule.maxDuration === undefined ||
          rule.minDuration <= rule.maxDuration,
        {
          message: "Минимальная длительность не может превышать максимальную",
        },
      ),
    z
      .object({
        type: z.literal("union"),
        rules: z.array(recursiveRuleSchema).max(RULE_LIMITS.nodes),
      })
      .strict(),
    z
      .object({
        type: z.literal("intersection"),
        rules: z.array(recursiveRuleSchema).max(RULE_LIMITS.nodes),
      })
      .strict(),
    z
      .object({
        type: z.literal("difference"),
        include: recursiveRuleSchema,
        exclude: recursiveRuleSchema,
      })
      .strict(),
  ]),
);

// Inspect before recursive Zod parsing so hostile JSON cannot exhaust the stack.
function ruleBudgetIssue(input: unknown): string | undefined {
  const pending: Array<{ value: unknown; depth: number }> = [
    { value: input, depth: 1 },
  ];
  let nodes = 0;
  let ids = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (++nodes > RULE_LIMITS.nodes) return "Превышен бюджет количества правил";
    if (current.depth > RULE_LIMITS.depth)
      return "Превышена допустимая вложенность правил";
    if (current.value === null || typeof current.value !== "object") continue;
    const value = current.value as Record<string, unknown>;
    if (Array.isArray(value.ids)) ids += value.ids.length;
    if (ids > RULE_LIMITS.ids) return "Превышен бюджет ссылок на записи";
    if (Array.isArray(value.rules)) {
      if (value.rules.length > RULE_LIMITS.nodes)
        return "Превышен бюджет количества правил";
      for (const child of value.rules)
        pending.push({ value: child, depth: current.depth + 1 });
    }
    if ("include" in value)
      pending.push({ value: value.include, depth: current.depth + 1 });
    if ("exclude" in value)
      pending.push({ value: value.exclude, depth: current.depth + 1 });
  }
  try {
    if ((JSON.stringify(input)?.length ?? 0) > RULE_LIMITS.bytes)
      return "Превышен размер документа правил";
  } catch {
    return "Правила должны быть сериализуемым JSON";
  }
  return undefined;
}

export const ruleSchema: z.ZodType<Rule> = z.preprocess((input, context) => {
  const issue = ruleBudgetIssue(input);
  if (issue) {
    context.addIssue({ code: "custom", message: issue });
    return z.NEVER;
  }
  return input;
}, recursiveRuleSchema);

export const playlistDefinitionSchema = z
  .object({
    version: z.literal(1),
    rule: ruleSchema,
    sort: z.enum(["source", "title", "newest", "duration", "last-started"]),
    manualOrder: z.array(idSchema).max(RULE_LIMITS.ids).optional(),
  })
  .strict() satisfies z.ZodType<PlaylistDefinition>;

const tagCatalogFields = {
  group: tagGroupSchema.optional(),
  aliases: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  parentIds: z.array(idSchema).max(100).optional(),
  archived: z.boolean().optional(),
};
export const tagInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  color: z.string().regex(/^#[a-f0-9]{6}$/i).optional(),
  ...tagCatalogFields,
});
export type TagInput = z.infer<typeof tagInputSchema>;
export const tagSchema = z
  .object({
    id: idSchema,
    name: z.string().min(1).max(200),
    color: z.string().max(64),
    ...tagCatalogFields,
    legacyFlat: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<TagDto>;
const audioQualitySchema = z.object({
  codec: z.string(), format: z.string(), class: z.enum(audioClasses), name: z.string(), label: z.string(),
  profile: z.string().optional(), bitrate: z.number().optional(), sampleRate: z.number().optional(),
  bitDepth: z.number().optional(), float: z.literal(true).optional(), channels: z.number().optional(), layout: z.string().optional(),
}).strict() satisfies z.ZodType<AudioQualityDto>;
const streamsQualityShape = {
  container: z.string(), bitrate: z.number().optional(), audio: audioQualitySchema.optional(),
  video: z.object({
    codec: z.string(), name: z.string(), label: z.string(), profile: z.string().optional(), width: z.number().optional(),
    height: z.number().optional(), fps: z.number().optional(), bitrate: z.number().optional(),
  }).strict().optional(),
};
export const mediaQualitySchema = z.object({
  ...streamsQualityShape, origin: z.object(streamsQualityShape).strict().optional(),
}).strict() satisfies z.ZodType<MediaQualityDto>;
export const sourceSchema = z
  .object({
    quality: mediaQualitySchema.optional(),
    id: idSchema,
    provider: z.enum(["youtube", "local"]),
    externalId: z.string().optional(),
    url: z.string().optional(),
    status: z.enum(["unknown", "available", "unavailable"]),
    reason: z.string().optional(),
    fileId: idSchema.optional(),
    mime: z.string().optional(),
    bytes: z.number().int().nonnegative().optional(),
    hash: z.string().optional(),
    hasAudio: z.boolean().optional(),
    thumbnail: z.string().optional(),
    streamUrl: z.string().optional(),
    playbackHints: z.object({ audioStart: z.int().nonnegative(), tailStart: z.int().nonnegative().optional() }).optional(),
    audioStreamUrl: z.string().optional(),
    audioBytes: z.int().positive().optional(),
    audioMime: z.string().optional(),
    audioViewStart: z.int().nonnegative().optional(),
  })
  .strict() satisfies z.ZodType<SourceDto>;
export const itemSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).max(1000),
    originalTitle: z.string().max(1000),
    kind: mediaKindSchema,
    duration: durationSchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    tags: z.array(tagSchema),
    sources: z.array(sourceSchema),
    favorite: z.boolean().optional(),
    performance: performanceSchema.optional(),
    voices: z.array(voiceSchema).max(2).optional(),
    preferredSourceId: idSchema.optional(),
    audioQuality: audioQualitySchema.extend({ sourceId: idSchema, prepared: z.literal(true).optional() }).optional(),
  })
  .strict() satisfies z.ZodType<ItemDto>;
export const playlistSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).max(200),
    description: z.string().max(10_000),
    definition: playlistDefinitionSchema,
    revision: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
    youtubeLinked: z.boolean().optional(),
  })
  .strict() satisfies z.ZodType<PlaylistDto>;
export const jobSchema = z
  .object({
    id: idSchema,
    kind: z.string(),
    state: z.enum(["queued", "running", "done", "failed", "cancelled"]),
    progress: z.number().finite().min(0).max(1),
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    attempt: z.number().int().nonnegative(),
    error: z.string().optional(),
    result: z.unknown().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict() satisfies z.ZodType<JobDto>;
export const librarySchema = z
  .object({
    items: z.array(itemSchema),
    tags: z.array(tagSchema),
    playlists: z.array(playlistSchema),
    jobs: z.array(jobSchema),
  })
  .strict() satisfies z.ZodType<LibraryDto>;
export const userSchema = z
  .object({ id: idSchema, login: z.string().min(1) })
  .strict() satisfies z.ZodType<UserDto>;
export const itemPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(1000).optional(),
    kind: mediaKindSchema.optional(),
    tagIds: z.array(idSchema).max(1000).optional(),
    addTagIds: z.array(idSchema).max(1000).optional(),
    removeTagIds: z.array(idSchema).max(1000).optional(),
    favorite: z.boolean().optional(),
    performance: performanceSchema.optional(),
    voices: z.array(voiceSchema).max(2).optional(),
    completeClassification: z.boolean().optional(),
  })
  .strict();
export type ItemPatch = z.infer<typeof itemPatchSchema>;
/** Largest list one batch call of the site or MCP accepts (owner decision P04). */
export const MAX_BATCH_ITEMS = 1000;
export const jobCreateSchema = z
  .object({
    kind: z.enum([
      "youtube-import",
      "youtube-download",
      "youtube-refresh",
      "export",
      "import",
    ]),
    input: z.record(z.string(), z.unknown()),
  })
  .strict();
export const settingsSchema = z
  .object({
    volume: z.number().finite().min(0).max(1),
    lastNonzeroVolume: z.number().finite().positive().max(1).optional(),
    repeat: repeatModeSchema,
    shuffle: z.boolean(),
    queue: z.array(idSchema).max(100_000),
    queueIndex: z.number().int().min(-1),
    position: durationSchema.optional(),
    mode: playbackModeSchema.optional(),
  })
  .catchall(z.unknown()) satisfies z.ZodType<Settings>;

export { missingClassification } from "./classification";

/** Validate an owner's complete graph, including parent edges retained for archived labels. */
export function validateCatalog(tags: TagDto[]): void {
  const byId = new Map(tags.map(tag => [tag.id, tag]));
  if (byId.size !== tags.length) throw new Error("Повтор идентификатора тега");
  const paths = new Map<string, { legacy: boolean; names: Set<string> }>();
  const children = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const tag of tags) {
    const parents = tag.parentIds ?? [];
    if (new Set(parents).size !== parents.length) throw new Error("Повтор родителя");
    for (const id of parents) {
      const parent = byId.get(id);
      if (!parent) throw new Error("Родительский тег не найден");
      if (tag.group !== "source" || parent.group !== "source")
        throw new Error("Иерархия доступна только в разделе «Источник»");
      if (!tag.archived && parent.archived) throw new Error("У активного тега не может быть архивного родителя");
      const siblings = children.get(id) ?? [];
      siblings.push(tag.id);
      children.set(id, siblings);
    }
    indegree.set(tag.id, parents.length);
    if (!tag.archived) {
      for (const parent of parents.length ? parents : [null]) {
        const path = JSON.stringify([tag.group ?? "extra", parent, tag.name.trim().normalize("NFC").toLowerCase()]);
        const legacy = !!tag.legacyFlat && (tag.group ?? "extra") === "extra" && parent === null;
        const prior = paths.get(path);
        if (prior && (!legacy || !prior.legacy || prior.names.has(tag.name)))
          throw new Error("Тег с таким названием уже есть в этой ветке");
        if (prior) prior.names.add(tag.name);
        else paths.set(path, { legacy, names: new Set([tag.name]) });
      }
    }
  }
  const roots = tags.filter(tag => !indegree.get(tag.id)).map(tag => tag.id);
  for (let i = 0; i < roots.length; i++) {
    for (const child of children.get(roots[i]) ?? []) {
      const remaining = indegree.get(child)! - 1;
      indegree.set(child, remaining);
      if (!remaining) roots.push(child);
    }
  }
  if (roots.length !== tags.length) throw new Error("Цикл в дереве источников");
}

/**
 * Library access of a connected service, /internal/consumer/v1 (feature 31).
 * The wire contract is .ai/features/31-service-library-access/contract.md.
 */
export const consumerFileSchema = z.object({
  sourceId: z.string(), fileId: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/), mime: z.string(),
  kind: z.enum(["audio", "video"]), bytes: z.number().int().nonnegative(), duration: z.number().nullable(),
  hasAudio: z.boolean().nullable(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  quality: z.object({ label: z.string(), class: z.string(), format: z.string() }).strict().nullable().optional(),
}).strict();
export type ConsumerFile = z.infer<typeof consumerFileSchema>;
export const consumerVisualSchema = z.object({
  trackId: z.string(), fileId: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/),
  streamIndex: z.number().int().nonnegative().nullable(), revision: z.number().int().nonnegative(), duration: z.number(),
  width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
}).strict();
export type ConsumerVisual = z.infer<typeof consumerVisualSchema>;
export const consumerTagSchema = z.object({
  id: z.string(), name: z.string(), group: tagGroupSchema, parentIds: z.array(z.string()),
}).strict();
export type ConsumerTag = z.infer<typeof consumerTagSchema>;
export const consumerItemSchema = z.object({
  id: z.string(), title: z.string(), kind: z.enum(["audio", "video"]), duration: z.number().nullable(),
  performance: performanceSchema, voices: z.array(voiceSchema), favorite: z.boolean(),
  tags: z.array(consumerTagSchema), sourcePath: z.array(z.string()), artists: z.array(z.string()), extras: z.array(z.string()),
  preferred: consumerFileSchema.nullable(), files: z.array(consumerFileSchema), visual: consumerVisualSchema.nullable(),
  artworkPath: z.string().nullable(), playable: z.boolean(),
}).strict();
export type ConsumerItem = z.infer<typeof consumerItemSchema>;
/**
 * Library snapshot for the Ougi mobile app, GET /api/offline/library (feature 34).
 * A consumer card with download URLs: url is the original file, audio the lossless
 * audio-only view of an MP4 video (bytes null until the file is inspected).
 */
export const offlineFileSchema = consumerFileSchema.extend({
  url: z.string(),
  audio: z.object({ url: z.string(), mime: z.literal("audio/mp4"), bytes: z.number().int().positive().nullable() }).strict().nullable(),
}).strict();
export type OfflineFile = z.infer<typeof offlineFileSchema>;
export const offlineItemSchema = consumerItemSchema.extend({
  preferred: offlineFileSchema.nullable(), files: z.array(offlineFileSchema),
}).strict();
export type OfflineItem = z.infer<typeof offlineItemSchema>;
export const offlineLibrarySchema = z.object({
  revision: z.string().regex(/^\d+$/), generatedAt: z.string(), items: z.array(offlineItemSchema),
}).strict();
export type OfflineLibrary = z.infer<typeof offlineLibrarySchema>;
export const consumerUseSchema = z.object({
  itemId: idSchema, fileId: idSchema.optional(), visualTrackId: idSchema.optional(),
}).strict();
export const consumerProjectUsesSchema = z.object({
  title: z.string().trim().min(1).max(200),
  url: z.url({ protocol: /^https?$/ }).max(2000),
  state: z.enum(["draft", "published"]),
  uses: z.array(consumerUseSchema).max(5000),
}).strict();
export type ConsumerProjectUses = z.infer<typeof consumerProjectUsesSchema>;
export const consumerRefStateSchema = z.object({
  itemId: z.string(), fileId: z.string().optional(), visualTrackId: z.string().optional(),
  status: z.enum(["ok", "replaced", "missing"]), item: consumerItemSchema.nullable(),
}).strict();
export type ConsumerRefState = z.infer<typeof consumerRefStateSchema>;
/** One project of a connected service that uses a recording (shown on the site and in MCP). */
export interface ExternalUseDto {
  consumer: string;
  consumerTitle: string;
  projectId: string;
  projectTitle: string;
  url: string;
  state: "draft" | "published";
  /** Files of this record the project refers to, when it names exact files. */
  fileIds?: string[];
}
/** Details of the `external_use` refusal: the affected records and where they are used. */
export interface ExternalUseDetails {
  items: Array<{ itemId: string; title: string; uses: ExternalUseDto[] }>;
}
