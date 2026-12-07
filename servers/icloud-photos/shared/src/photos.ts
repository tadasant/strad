/**
 * iCloud Photos over CloudKit Web Services: the `com.apple.photos.cloud`
 * container's private database, zone `PrimarySync`.
 *
 * The library is a set of index "record types" Apple's web client queries —
 * `CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted` is "All Photos" by date
 * taken, without Hidden and Recently Deleted. A page of one returns PAIRS of
 * records: a `CPLAsset` (the library item: dates, favourite, the edit) and the
 * `CPLMaster` it references (the original and Apple's own JPEG renditions).
 *
 * THE RENDITIONS ARE THE POINT. Apple stores a JPEG thumbnail (~360 px) and a
 * JPEG medium (~1–2k px) beside every original, HEIC or not, and an edited
 * photo carries its edited renditions on the asset. So this server never
 * decodes HEIC: it hands an agent Apple's own JPEG.
 *
 * READ-ONLY BY CONSTRUCTION: this file sends `records/query`,
 * `records/lookup` and the count batch, and nothing that modifies a record.
 */
import { asRecord, CloudKitDatabase, CloudKitError, fieldValue, num, type CkRecord } from "./cloudkit.js";

export { CloudKitError } from "./cloudkit.js";

export const ZONE = { zoneName: "PrimarySync", zoneType: "REGULAR_CUSTOM_ZONE" } as const;

export const LIBRARY_INDEX = "CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted";
export const LIBRARY_COUNT_ID = "CPLAssetByAssetDateWithoutHiddenOrDeleted";
export const ALBUM_INDEX = "CPLContainerRelationLiveByAssetDate";
export const albumCountId = (albumId: string) => `CPLContainerRelationNotDeletedByAssetDate:${albumId}`;

/** The fields a list or a fetch reads. Asking for fewer keeps pages small. */
export const DESIRED_KEYS = [
  "resJPEGFullWidth",
  "resJPEGFullHeight",
  "resJPEGFullFileType",
  "resJPEGFullRes",
  "resJPEGMedWidth",
  "resJPEGMedHeight",
  "resJPEGMedFileType",
  "resJPEGMedRes",
  "resJPEGThumbWidth",
  "resJPEGThumbHeight",
  "resJPEGThumbFileType",
  "resJPEGThumbRes",
  "resOriginalWidth",
  "resOriginalHeight",
  "resOriginalFileType",
  "resOriginalRes",
  "resOriginalVidComplRes",
  "itemType",
  "filenameEnc",
  "masterRef",
  "assetDate",
  "addedDate",
  "timeZoneOffset",
  "isFavorite",
  "isHidden",
  "isDeleted",
  "duration",
  "recordName",
  "recordType",
];

export type Rendition = "thumb" | "medium" | "large";
/**
 * What `get_photo` can serve: Apple's three JPEG renditions, or the ORIGINAL
 * when it is itself an image a model can read (a PNG screenshot or a JPEG).
 * Apple does not keep a medium rendition beside every original — a screenshot
 * can carry only a thumb — and the original is what stands between a missing
 * medium and a thumb a few hundred pixels across.
 */
export type Served = Rendition | "original";
const PREFIX: Record<Served, string> = {
  thumb: "resJPEGThumb",
  medium: "resJPEGMed",
  large: "resJPEGFull",
  original: "resOriginal",
};
/** Original file types worth downloading as an image; HEIC and movies are not. */
const SERVABLE_ORIGINAL = /^public\.(png|jpeg)$/i;

export interface RenditionRef {
  rendition: Served;
  url: string;
  size?: number;
  width?: number;
  height?: number;
  fileType?: string;
  /** "edited" when it came off the asset (the photo was edited), else "original". */
  source: "edited" | "original";
}

export interface PhotoItem {
  /** The CPLAsset's record name: what `get_photo` takes. */
  id: string;
  masterId: string;
  filename?: string;
  kind: "photo" | "video" | "live_photo";
  takenAt?: number;
  addedAt?: number;
  /** Seconds east of UTC where the photo was taken, when Apple recorded it. */
  timeZoneOffset?: number;
  width?: number;
  height?: number;
  favorite: boolean;
  hidden: boolean;
  deleted: boolean;
  /** A video's length. CloudKit's `duration` is MILLISECONDS; this is seconds, to 0.1 s. */
  durationSeconds?: number;
  originalType?: string;
  renditions: Partial<Record<Served, RenditionRef>>;
}

export interface AlbumItem {
  id: string;
  name: string;
  kind: "album" | "folder";
  parentId?: string;
}

/** `filenameEnc` and `albumNameEnc`: base64 of UTF-8, typed STRING or ENCRYPTED_BYTES. */
export function decodeText(v: unknown): string | undefined {
  if (typeof v !== "string" || v === "") return undefined;
  const decoded = Buffer.from(v, "base64").toString("utf8");
  // Not base64 after all (a plain STRING field): keep the original.
  return Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/, "") === v.replace(/=+$/, "") ? decoded : v;
}

const MOVIE_TYPES = /movie|mpeg-4|video|avi/i;

export function toPhoto(asset: CkRecord, master: CkRecord): PhotoItem {
  const a = asset.fields;
  const m = master.fields;
  const itemType = typeof fieldValue(m, "itemType") === "string" ? (fieldValue(m, "itemType") as string) : undefined;
  const isVideo = itemType !== undefined && MOVIE_TYPES.test(itemType);
  const isLive = !isVideo && fieldValue(m, "resOriginalVidComplRes") !== undefined;
  const renditions: Partial<Record<Served, RenditionRef>> = {};
  for (const r of Object.keys(PREFIX) as Served[]) {
    const p = PREFIX[r];
    // The original lives on the master only; an edit's renditions on the asset.
    const sources = r === "original" ? ([[m, "original"]] as const) : ([[a, "edited"], [m, "original"]] as const);
    for (const [fields, source] of sources) {
      if (r === "original" && !SERVABLE_ORIGINAL.test(String(fieldValue(fields, `${p}FileType`) ?? ""))) continue;
      const res = asRecord(fieldValue(fields, `${p}Res`));
      if (typeof res?.downloadURL !== "string") continue;
      renditions[r] = {
        rendition: r,
        url: res.downloadURL,
        ...(num(res.size) !== undefined ? { size: num(res.size)! } : {}),
        ...(num(fieldValue(fields, `${p}Width`)) !== undefined ? { width: num(fieldValue(fields, `${p}Width`))! } : {}),
        ...(num(fieldValue(fields, `${p}Height`)) !== undefined ? { height: num(fieldValue(fields, `${p}Height`))! } : {}),
        ...(typeof fieldValue(fields, `${p}FileType`) === "string" ? { fileType: fieldValue(fields, `${p}FileType`) as string } : {}),
        source,
      };
      break;
    }
  }
  const filename = decodeText(fieldValue(m, "filenameEnc"));
  return {
    id: asset.recordName ?? "",
    masterId: master.recordName ?? "",
    ...(filename !== undefined ? { filename } : {}),
    kind: isVideo ? "video" : isLive ? "live_photo" : "photo",
    ...(num(fieldValue(a, "assetDate")) !== undefined ? { takenAt: num(fieldValue(a, "assetDate"))! } : {}),
    ...(num(fieldValue(a, "addedDate")) !== undefined ? { addedAt: num(fieldValue(a, "addedDate"))! } : {}),
    ...(num(fieldValue(a, "timeZoneOffset")) !== undefined ? { timeZoneOffset: num(fieldValue(a, "timeZoneOffset"))! } : {}),
    ...(num(fieldValue(m, "resOriginalWidth")) !== undefined ? { width: num(fieldValue(m, "resOriginalWidth"))! } : {}),
    ...(num(fieldValue(m, "resOriginalHeight")) !== undefined ? { height: num(fieldValue(m, "resOriginalHeight"))! } : {}),
    favorite: fieldValue(a, "isFavorite") === 1 || fieldValue(a, "isFavorite") === true,
    hidden: fieldValue(a, "isHidden") === 1 || fieldValue(a, "isHidden") === true,
    deleted: fieldValue(a, "isDeleted") === 1 || fieldValue(a, "isDeleted") === true,
    ...(num(fieldValue(a, "duration")) !== undefined ? { durationSeconds: Math.round(num(fieldValue(a, "duration"))! / 100) / 10 } : {}),
    ...(itemType !== undefined ? { originalType: itemType } : {}),
    renditions,
  };
}

const masterRefName = (asset: CkRecord): string | undefined => {
  const ref = asRecord(fieldValue(asset.fields, "masterRef"));
  return typeof ref?.recordName === "string" ? ref.recordName : undefined;
};

/** Pair each CPLAsset with its CPLMaster, in the order the assets came. */
export function pairRecords(records: CkRecord[]): PhotoItem[] {
  const masters = new Map<string, CkRecord>();
  for (const r of records) if (r.recordType === "CPLMaster" && r.recordName) masters.set(r.recordName, r);
  const out: PhotoItem[] = [];
  for (const r of records) {
    if (r.recordType !== "CPLAsset") continue;
    const name = masterRefName(r);
    const master = name ? masters.get(name) : undefined;
    if (master) out.push(toPhoto(r, master));
  }
  return out;
}

export class PhotosClient {
  constructor(private readonly db: CloudKitDatabase) {}

  get endpoint(): string {
    return this.db.endpoint;
  }

  private post(path: string, body: unknown, what: string): Promise<Record<string, unknown>> {
    return this.db.post(path, body, what);
  }

  /** How many items an index holds. */
  async count(indexCountId: string): Promise<number> {
    const json = await this.post(
      "internal/records/query/batch",
      {
        batch: [
          {
            resultsLimit: 1,
            query: {
              recordType: "HyperionIndexCountLookup",
              filterBy: { fieldName: "indexCountID", comparator: "IN", fieldValue: { type: "STRING_LIST", value: [indexCountId] } },
            },
            zoneWide: true,
            zoneID: ZONE,
          },
        ],
      },
      "the library count",
    );
    const batch = Array.isArray(json.batch) ? (json.batch as Record<string, unknown>[]) : [];
    const records = this.db.recordsOf(batch[0] ?? json);
    const n = num(fieldValue(records[0]?.fields, "itemCount"));
    if (n === undefined) throw new CloudKitError(200, undefined, "iCloud Photos answered the count without an itemCount.");
    return n;
  }

  /**
   * One page of an index, newest first. Apple's `…ByAssetDate` indexes rank
   * the NEWEST item 0 and count up into the past — for the library and for an
   * album alike — so a page is `startRank`, `startRank + 1`, … walked
   * ASCENDING, the way pyicloud and icloudpd read it. `DESCENDING` from
   * count − 1 is the OLDEST item, walking forward in time.
   */
  async pageNewestFirst(input: {
    index: string;
    startRank: number;
    limit: number;
    parentId?: string;
  }): Promise<{ items: PhotoItem[]; ranksRead: number }> {
    const filterBy: unknown[] = [
      { fieldName: "direction", comparator: "EQUALS", fieldValue: { type: "STRING", value: "ASCENDING" } },
      { fieldName: "startRank", comparator: "EQUALS", fieldValue: { type: "INT64", value: input.startRank } },
    ];
    if (input.parentId) {
      filterBy.push({ fieldName: "parentId", comparator: "EQUALS", fieldValue: { type: "STRING", value: input.parentId } });
    }
    const json = await this.post(
      "records/query",
      {
        query: { recordType: input.index, filterBy },
        zoneID: ZONE,
        desiredKeys: DESIRED_KEYS,
        // Each item is two records (asset + master); a container index adds a third.
        resultsLimit: input.limit * (input.parentId ? 3 : 2),
      },
      "the photo list",
    );
    const records = this.db.recordsOf(json);
    // One rank per asset, paired or not: an asset whose master did not come
    // back still used a rank, and the next page starts after it.
    const ranksRead = Math.min(input.limit, records.filter((r) => r.recordType === "CPLAsset").length);
    return { items: pairRecords(records), ranksRead };
  }

  /** Records by name; a name CloudKit does not know comes back absent. */
  async lookup(names: string[]): Promise<CkRecord[]> {
    const json = await this.post(
      "records/lookup",
      { records: names.map((recordName) => ({ recordName })), zoneID: ZONE, desiredKeys: DESIRED_KEYS },
      "the photo lookup",
    );
    const records = Array.isArray(json.records) ? (json.records as CkRecord[]) : [];
    return records.filter((r) => r.recordType && !r.serverErrorCode);
  }

  /** One photo by its asset record name, or null. */
  async photo(id: string): Promise<PhotoItem | null> {
    const [asset] = await this.lookup([id]);
    if (!asset || asset.recordType !== "CPLAsset") return null;
    const masterName = masterRefName(asset);
    if (!masterName) return null;
    const [master] = await this.lookup([masterName]);
    if (!master || master.recordType !== "CPLMaster") return null;
    return toPhoto(asset, master);
  }

  /**
   * Every user album and folder, not deleted, walking into folders: Apple's
   * album index answers one level at a time (a `parentId` filter per folder),
   * as pyicloud reads it. Smart albums are not listed. Bounded at 500 albums
   * and 200 queries.
   */
  async albums(): Promise<AlbumItem[]> {
    const out: AlbumItem[] = [];
    const seen = new Set<string>();
    const queue: Array<string | undefined> = [undefined];
    let queries = 0;
    while (queue.length > 0 && out.length < 500 && queries < 200) {
      const parent = queue.shift();
      let marker: string | undefined;
      do {
        queries++;
        const json = await this.post(
          "records/query",
          {
            query: {
              recordType: "CPLAlbumByPositionLive",
              ...(parent
                ? { filterBy: [{ fieldName: "parentId", comparator: "EQUALS", fieldValue: { type: "STRING", value: parent } }] }
                : {}),
            },
            zoneID: ZONE,
            resultsLimit: 200,
            ...(marker ? { continuationMarker: marker } : {}),
          },
          "the album list",
        );
        for (const r of this.db.recordsOf(json)) {
          const f = r.fields;
          if (!r.recordName || seen.has(r.recordName)) continue;
          if (fieldValue(f, "isDeleted") === true || fieldValue(f, "isDeleted") === 1) continue;
          const type = fieldValue(f, "albumType");
          if (type !== 0 && type !== 3) continue;
          seen.add(r.recordName);
          // Folders are walked even when unnamed (the library's root folder is).
          if (type === 3) queue.push(r.recordName);
          const name = decodeText(fieldValue(f, "albumNameEnc"));
          if (name === undefined) continue;
          const parentId = fieldValue(f, "parentId");
          out.push({
            id: r.recordName,
            name,
            kind: type === 3 ? "folder" : "album",
            ...(typeof parentId === "string" && parentId ? { parentId } : {}),
          });
        }
        marker = typeof json.continuationMarker === "string" ? json.continuationMarker : undefined;
      } while (marker && queries < 200);
    }
    return out;
  }
}
