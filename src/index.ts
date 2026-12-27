import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { Asset, AssetSource } from '@trustnxt/c2pa-ts/asset';
import { BaseAsset, createAsset } from '@trustnxt/c2pa-ts/asset';
import { SuperBox } from '@trustnxt/c2pa-ts/jumbf';
import {
  ActionAssertion,
  CreativeWorkAssertion,
  IngredientAssertion,
  ManifestStore,
  MetadataAssertion,
  TrainingAndDataMiningAssertion,
} from '@trustnxt/c2pa-ts/manifest';

export type ResourceClass =
  | 'JournalArticle'
  | 'Audiovisual'
  | 'Sound'
  | 'Image'
  | 'Software'
  | 'Dataset'
  | 'Patent'
  | 'Other';

export type AiDisclosure = 'none' | 'editorial_assist' | 'computational_tool' | 'synthetic';
export type C2paValidationStatus = 'none' | 'valid_hash_and_sig' | 'tampered_or_invalid';

export interface TdmRepRule {
  location: string;
  'tdm-reservation': 0 | 1;
  'tdm-policy'?: string;
}

export interface TdmRepOutput {
  reservation: 0 | 1;
  policyUrl: string | null;
  headers: Record<string, string>;
  tdmrepRule: TdmRepRule;
  source: 'cawg.training-mining' | 'c2pa.training-mining' | 'default';
  rawEntries: Record<string, { choice: string; constraintInfo?: string }>;
}

export interface ArchivalSidecar {
  profile: 'fadgi-tcr4cap-sidecar/v1';
  $schema?: string;
  pid?: string;
  scheme?: string;
  resource_type: ResourceClass;
  resource_type_uri?: string;
  resource_class?: string;
  title: string | null;
  creators: Array<{ name: string }>;
  rights: {
    holder: string | null;
    status?: string;
    license: string | null;
    tdm_reservation: boolean;
    tdm_policy_url: string | null;
  };
  ai_disclosure: AiDisclosure;
  integrity: {
    sha256: string;
    file_name: string;
    file_size_bytes: number;
    mime_type: string | null;
    c2pa_present: boolean;
    c2pa_validation_status: C2paValidationStatus;
    c2pa_generator: string | null;
    c2pa_ingredients_count: number;
    fadgi_tcr4cap_tier: 1 | 2;
    archive_item_url: string | null;
  };
  tdmrep: TdmRepOutput;
}

export interface BridgeOptions {
  fileName: string;
  mimeType?: string;
  locationPath?: string;
  defaultTdmReservation?: 0 | 1;
  defaultTdmPolicyUrl?: string;
  pid?: string;
  archiveItemUrl?: string;
  format?: 'neutral' | 'obraa';
}

const PDF_SIGNATURE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const STREAM_KEYWORD = new Uint8Array([0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]);
const ENDSTREAM_KEYWORD = new Uint8Array([0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]);
const ENDOBJ_KEYWORD = new Uint8Array([0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a]);
const C2PA_SUPPORTED_EXTS = new Set(['jpg', 'jpeg', 'png', 'heic', 'heif', 'mp3', 'mp4', 'm4a', 'mov', 'pdf']);

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0, limit?: number): number {
  const end = Math.min(haystack.length, limit ?? haystack.length) - needle.length;
  for (let i = Math.max(0, fromIndex); i <= end; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return out;
}

function cleanText(raw: unknown, maxLen = 300): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length >= 2 ? s.slice(0, maxLen) : null;
}

async function inflateDeflate(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  await writer.write(copy);
  await writer.close();
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function detectPidScheme(pid: string): string {
  const lower = pid.trim().toLowerCase();
  if (lower.startsWith('ark:')) return 'ark';
  if (lower.startsWith('10.5240/')) return 'eidr';
  if (lower.startsWith('10.')) return 'doi';
  if (lower.startsWith('hdl:')) return 'handle';
  if (lower.startsWith('isan:')) return 'isan';
  if (lower.startsWith('isrc:')) return 'isrc';
  return 'ark';
}

export function mapFileToResourceClass(fileName: string, mimeType = ''): ResourceClass {
  const mime = mimeType.toLowerCase();
  const ext = (fileName.toLowerCase().split('.').pop() || '').trim();
  if (mime.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'prores'].includes(ext)) return 'Audiovisual';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'aiff'].includes(ext)) return 'Sound';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'svg', 'heic', 'heif', 'raw', 'dng'].includes(ext)) return 'Image';
  if (['csv', 'tsv', 'parquet', 'json', 'jsonl', 'xlsx', 'xls', 'nc', 'hdf5', 'h5', 'sav', 'dta', 'rdata'].includes(ext)) return 'Dataset';
  if (['zip', 'tar', 'gz', 'tgz', 'js', 'ts', 'py', 'rs', 'go', 'c', 'cpp', 'java', 'wasm', 'apk', 'dmg'].includes(ext)) return 'Software';
  if (mime === 'application/pdf' || ['pdf', 'doc', 'docx', 'odt', 'rtf', 'tex', 'md', 'epub'].includes(ext)) return 'JournalArticle';
  return 'Other';
}

/**
 * C2PA 2.2 PDF asset reader with full parity to TrustNXT/c2pa-ts#614
 * (Catalog /AF, Filespec scan, direct application/c2pa subtype, indirect /Length, and FlateDecode).
 */
export class PdfC2paReadAsset extends BaseAsset implements Asset {
  public readonly mimeType = 'application/pdf';
  private manifestLocation: { start: number; length: number; filtered: boolean } | undefined;

  private constructor(source: AssetSource) {
    super(source);
  }

  public static async create(source: AssetSource): Promise<PdfC2paReadAsset> {
    const asset = new PdfC2paReadAsset(source);
    const header = await asset.reader.getDataRange(0, Math.min(asset.reader.getDataLength(), 1024));
    if (indexOfBytes(header, PDF_SIGNATURE, 0, header.length) === -1) throw new Error('Not a PDF file');
    await asset.parse();
    return asset;
  }

  public dumpInfo(): string {
    return `PDF (${this.getDataLength()} bytes)`;
  }

  private async parse(): Promise<void> {
    const data = await this.reader.getDataRange();
    const latin = decodeLatin1(data);

    let rootObjId: number | undefined;
    for (const m of latin.matchAll(/trailer\s*<<([\s\S]*?)>>/g)) {
      const r = /\/Root\s+(\d+)\s+\d+\s+R/.exec(m[1] || '');
      if (r) rootObjId = Number(r[1]);
    }

    const objects = new Map<number, { dictText: string; streamStart?: number; streamLength?: number }>();
    const objStarts: Array<{ id: number; offset: number; headerEnd: number }> = [];
    for (const m of latin.matchAll(/(?:^|[\r\n])(\d+)\s+\d+\s+obj(?:[\s[(/]|<<)/g)) {
      const idx = m.index ?? 0;
      const startsNl = latin[idx] === '\r' || latin[idx] === '\n';
      objStarts.push({
        id: Number(m[1]),
        offset: startsNl ? idx + 1 : idx,
        headerEnd: idx + m[0].length - (m[0].endsWith('<<') ? 2 : 1),
      });
    }

    for (let i = 0; i < objStarts.length; i++) {
      const cur = objStarts[i]!;
      const nextOffset = i + 1 < objStarts.length ? objStarts[i + 1]!.offset : data.length;
      const endObjIdx = indexOfBytes(data, ENDOBJ_KEYWORD, cur.headerEnd, nextOffset);
      const objEnd = endObjIdx !== -1 ? endObjIdx : nextOffset;
      const streamKwIdx = indexOfBytes(data, STREAM_KEYWORD, cur.headerEnd, Math.min(objEnd, cur.headerEnd + 8192));
      const dictEnd = streamKwIdx !== -1 ? streamKwIdx : Math.min(objEnd, cur.headerEnd + 8192);
      const dictText = decodeLatin1(data.subarray(cur.headerEnd, dictEnd));

      if (/\/Type\s*\/XRef\b/.test(dictText)) {
        const r = /\/Root\s+(\d+)\s+\d+\s+R/.exec(dictText);
        if (r) rootObjId = Number(r[1]);
      }

      let streamStart: number | undefined;
      let streamLength: number | undefined;
      if (streamKwIdx !== -1) {
        const after = streamKwIdx + STREAM_KEYWORD.length;
        if (data[after] === 0x0d && data[after + 1] === 0x0a) streamStart = after + 2;
        else if (data[after] === 0x0a) streamStart = after + 1;

        if (streamStart !== undefined) {
          const directLen = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictText);
          if (directLen) {
            streamLength = Number(directLen[1]);
          } else {
            const endStreamIdx = indexOfBytes(data, ENDSTREAM_KEYWORD, streamStart, objEnd);
            if (endStreamIdx !== -1) {
              let len = endStreamIdx - streamStart;
              if (len >= 2 && data[streamStart + len - 2] === 0x0d && data[streamStart + len - 1] === 0x0a) len -= 2;
              else if (len >= 1 && (data[streamStart + len - 1] === 0x0a || data[streamStart + len - 1] === 0x0d)) len -= 1;
              streamLength = Math.max(0, len);
            }
          }
        }
      }
      objects.set(cur.id, { dictText, streamStart, streamLength });
    }

    for (const obj of objects.values()) {
      if (obj.streamStart !== undefined && obj.streamLength === undefined) {
        const ref = /\/Length\s+(\d+)\s+\d+\s+R/.exec(obj.dictText);
        if (ref) {
          const lenObj = objects.get(Number(ref[1]));
          const num = lenObj ? /^\s*(\d+)/.exec(lenObj.dictText) : null;
          if (num) obj.streamLength = Number(num[1]);
        }
      }
    }

    if (rootObjId === undefined) {
      for (const [id, obj] of objects.entries()) {
        if (/\/Type\s*\/Catalog\b/.test(obj.dictText)) rootObjId = id;
      }
    }

    const resolveFromSpec = (specText: string) => {
      const ef = /\/EF\s*<<[\s\S]*?\/(?:UF|F)\s+(\d+)\s+\d+\s+R/.exec(specText);
      if (!ef) return undefined;
      const sObj = objects.get(Number(ef[1]));
      if (!sObj || sObj.streamStart === undefined || sObj.streamLength === undefined) return undefined;
      return { start: sObj.streamStart, length: sObj.streamLength, filtered: /\/Filter\b/.test(sObj.dictText) };
    };

    if (rootObjId !== undefined) {
      const cat = objects.get(rootObjId);
      const af = cat ? /\/AF\s*\[([\s\S]*?)\]/.exec(cat.dictText) : null;
      if (af?.[1]) {
        const refs = Array.from(af[1].matchAll(/(\d+)\s+\d+\s+R/g), m => Number(m[1]));
        for (let i = refs.length - 1; i >= 0; i--) {
          const spec = objects.get(refs[i]!);
          if (spec && /\/AFRelationship\s*\/C2PA_Manifest\b/.test(spec.dictText)) {
            const loc = resolveFromSpec(spec.dictText);
            if (loc) {
              this.manifestLocation = loc;
              return;
            }
          }
        }
      }
    }

    for (const obj of objects.values()) {
      if (/\/AFRelationship\s*\/C2PA_Manifest\b/.test(obj.dictText)) {
        const loc = resolveFromSpec(obj.dictText);
        if (loc) {
          this.manifestLocation = loc;
          return;
        }
      }
    }

    for (const obj of objects.values()) {
      if (
        obj.streamStart !== undefined &&
        obj.streamLength !== undefined &&
        /\/Subtype\s*\/application(?:#2f|\/)(?:c2pa|x-c2pa-manifest-store)\b/i.test(obj.dictText)
      ) {
        this.manifestLocation = {
          start: obj.streamStart,
          length: obj.streamLength,
          filtered: /\/Filter\b/.test(obj.dictText),
        };
      }
    }
  }

  public async getManifestJUMBF(): Promise<Uint8Array | undefined> {
    if (!this.manifestLocation) return undefined;
    const raw = await this.getDataRange(this.manifestLocation.start, this.manifestLocation.length);
    return this.manifestLocation.filtered ? inflateDeflate(raw) : raw;
  }

  public async ensureManifestSpace(): Promise<void> {
    throw new Error('Read-only PDF inspector');
  }

  public getHashExclusionRange(): { start: number; length: number } {
    if (!this.manifestLocation) throw new Error('No manifest storage reserved');
    return { start: this.manifestLocation.start, length: this.manifestLocation.length };
  }

  public async writeManifestJUMBF(): Promise<void> {
    throw new Error('Read-only PDF inspector');
  }
}

function mapAiDisclosure(src: string | undefined): AiDisclosure | null {
  if (!src) return null;
  const lower = src.toLowerCase();
  if (lower.includes('compositewithtrainedalgorithmicmedia') || lower.includes('compositesynthetic')) return 'computational_tool';
  if (lower.includes('trainedalgorithmicmedia') || lower.includes('trainedalgorithmicdata')) return 'synthetic';
  if (lower.includes('humanedits')) return 'editorial_assist';
  if (lower.includes('digitalcapture')) return 'none';
  return null;
}

function extractNames(val: unknown): string[] {
  if (!val) return [];
  if (typeof val === 'string') {
    const c = cleanText(val, 160);
    return c ? [c] : [];
  }
  if (Array.isArray(val)) return val.flatMap(v => extractNames(v));
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const name = cleanText(obj.name ?? obj['@value'], 160);
    return name ? [name] : [];
  }
  return [];
}

/**
 * Translates C2PA / CAWG training-mining assertions and file fixity into
 * W3C TDMRep headers + `/.well-known/tdmrep.json` rule + a detached FADGI TCR4CAP
 * archival provenance sidecar across all 8 WIPO/DataCite resource classes.
 */
export async function buildArchivalSidecarAndTdmRep(
  bytes: Uint8Array,
  options: BridgeOptions,
): Promise<ArchivalSidecar> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const resourceType = mapFileToResourceClass(options.fileName, options.mimeType);
  const ext = (options.fileName.toLowerCase().split('.').pop() || '').trim();
  const isPdf = options.mimeType === 'application/pdf' || ext === 'pdf';

  let c2paPresent = false;
  let validationStatus: C2paValidationStatus = 'none';
  let c2paGenerator: string | null = null;
  let ingredientsCount = 0;
  let title: string | null = null;
  let creators: string[] = [];
  let holder: string | null = null;
  let license: string | null = null;
  let aiDisclosure: AiDisclosure = 'none';

  const defaultReservation: 0 | 1 = options.defaultTdmReservation ?? 1;
  let tdmReservation: 0 | 1 = defaultReservation;
  let tdmPolicyUrl: string | null = options.defaultTdmPolicyUrl ?? null;
  let tdmSource: TdmRepOutput['source'] = 'default';
  const rawEntries: Record<string, { choice: string; constraintInfo?: string }> = {};

  if (C2PA_SUPPORTED_EXTS.has(ext) || isPdf) {
    try {
      const asset: Asset = isPdf ? await PdfC2paReadAsset.create(bytes) : await createAsset(bytes);
      const jumbf = await asset.getManifestJUMBF();
      if (jumbf && jumbf.length > 0) {
        c2paPresent = true;
        const store = ManifestStore.read(SuperBox.fromBuffer(jumbf));
        const active = store.getActiveManifest();
        if (!active) {
          validationStatus = 'tampered_or_invalid';
        } else {
          const val = await store.validate(asset);
          const claim = active.claim;
          const genRaw = claim?.claimGeneratorInfo?.[0] as string | { name?: string; version?: string } | undefined;
          const genStr =
            typeof genRaw === 'string'
              ? genRaw
              : genRaw
                ? [genRaw.name, genRaw.version].filter(Boolean).join(' ')
                : undefined;

          if (val.isValid) {
            validationStatus = 'valid_hash_and_sig';
            c2paGenerator = cleanText(genStr || claim?.claimGeneratorName, 240) || 'C2PA Content Credentials';
            if (claim?.title) title = cleanText(claim.title);

            const priority: Record<AiDisclosure, number> = { none: 0, editorial_assist: 1, computational_tool: 2, synthetic: 3 };
            for (const a of active.assertions?.assertions ?? []) {
              if (a instanceof ActionAssertion) {
                for (const act of a.actions) {
                  const mapped = mapAiDisclosure(act.digitalSourceType);
                  if (mapped && priority[mapped] > priority[aiDisclosure]) aiDisclosure = mapped;
                }
              } else if (a instanceof TrainingAndDataMiningAssertion) {
                tdmSource = a.isCAWG ? 'cawg.training-mining' : 'c2pa.training-mining';
                let blocked = false;
                let allowed = false;
                for (const [k, entry] of Object.entries(a.entries)) {
                  rawEntries[k] = {
                    choice: entry.choice,
                    ...(entry.constraintInfo ? { constraintInfo: entry.constraintInfo } : {}),
                  };
                  if (entry.choice === 'notAllowed' || entry.choice === 'constrained') blocked = true;
                  else if (entry.choice === 'allowed') allowed = true;
                  if (entry.constraintInfo && /^https?:\/\//i.test(entry.constraintInfo) && !tdmPolicyUrl) {
                    tdmPolicyUrl = entry.constraintInfo;
                  }
                }
                if (blocked) tdmReservation = 1;
                else if (allowed) tdmReservation = 0;
              } else if (a instanceof CreativeWorkAssertion) {
                const cw = a.creativeWork as unknown as Record<string, unknown>;
                if (!title) title = cleanText(cw.name);
                if (creators.length === 0) creators = extractNames(cw.author);
                if (!holder) holder = extractNames(cw.copyrightHolder)[0] ?? null;
                if (!license) {
                  license = cleanText(
                    typeof cw.license === 'string' ? cw.license : (cw.license as Record<string, unknown> | undefined)?.url,
                    120,
                  );
                }
              } else if (a instanceof MetadataAssertion) {
                for (const entry of a.entries) {
                  const k = entry.name.toLowerCase();
                  if (k === 'title' && !title) title = extractNames(entry.value)[0] ?? null;
                  else if ((k === 'creator' || k === 'credit') && creators.length === 0) creators = extractNames(entry.value);
                  else if ((k === 'rights' || k === 'copyright') && !holder) holder = extractNames(entry.value)[0] ?? null;
                }
              } else if (a instanceof IngredientAssertion) {
                ingredientsCount += 1;
              }
            }
          } else {
            validationStatus = 'tampered_or_invalid';
          }
        }
      }
    } catch {
      if (c2paPresent) validationStatus = 'tampered_or_invalid';
    }
  }

  const location = options.locationPath || `/${options.fileName}`;
  const headers: Record<string, string> = {
    'TDM-Reservation': String(tdmReservation),
  };
  if (tdmPolicyUrl) headers['TDM-Policy'] = tdmPolicyUrl;

  const tdmrepRule: TdmRepRule = {
    location,
    'tdm-reservation': tdmReservation,
    ...(tdmPolicyUrl ? { 'tdm-policy': tdmPolicyUrl } : {}),
  };

  const isObraa = options.format === 'obraa';
  const coarResourceTypeUris: Record<ResourceClass, string> = {
    JournalArticle: 'http://purl.org/coar/resource_type/c_6501',
    Audiovisual: 'http://purl.org/coar/resource_type/c_12ce',
    Sound: 'http://purl.org/coar/resource_type/c_18cc',
    Image: 'http://purl.org/coar/resource_type/c_c513',
    Software: 'http://purl.org/coar/resource_type/c_5ce6',
    Dataset: 'http://purl.org/coar/resource_type/c_ddb1',
    Patent: 'http://purl.org/coar/resource_type/c_15cf',
    Other: 'http://purl.org/coar/resource_type/c_1843',
  };
  const obraaClassNames: Record<ResourceClass, string> = {
    JournalArticle: 'Publication',
    Audiovisual: 'Film',
    Sound: 'Audio',
    Image: 'Visual',
    Software: 'Software',
    Dataset: 'Dataset',
    Patent: 'Patent',
    Other: 'Other',
  };

  return {
    profile: 'fadgi-tcr4cap-sidecar/v1',
    ...(isObraa ? { $schema: 'https://obraa.org/schemas/obraa-asset-v1.0.json' } : {}),
    ...(options.pid ? { pid: options.pid, ...(isObraa ? { scheme: detectPidScheme(options.pid) } : {}) } : {}),
    resource_type: resourceType,
    ...(isObraa ? { resource_type_uri: coarResourceTypeUris[resourceType], resource_class: obraaClassNames[resourceType] } : {}),
    title: isObraa ? (title || options.fileName) : title,
    creators: creators.map(name => ({ name })),
    rights: {
      holder: isObraa ? (holder || 'Unknown') : holder,
      ...(isObraa ? { status: 'all_rights_reserved' } : {}),
      license,
      tdm_reservation: tdmReservation === 1,
      tdm_policy_url: tdmPolicyUrl,
    },
    ai_disclosure: aiDisclosure,
    integrity: {
      sha256,
      file_name: options.fileName,
      file_size_bytes: bytes.byteLength,
      mime_type: options.mimeType ?? null,
      c2pa_present: c2paPresent,
      c2pa_validation_status: validationStatus,
      c2pa_generator: c2paGenerator,
      c2pa_ingredients_count: ingredientsCount,
      fadgi_tcr4cap_tier: validationStatus === 'valid_hash_and_sig' ? 2 : 1,
      archive_item_url: options.archiveItemUrl ?? null,
    },
    tdmrep: {
      reservation: tdmReservation,
      policyUrl: tdmPolicyUrl,
      headers,
      tdmrepRule,
      source: tdmSource,
      rawEntries,
    },
  };
}
