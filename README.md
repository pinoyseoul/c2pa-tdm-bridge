# c2pa-tdm-bridge

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25638340.svg)](https://doi.org/10.5281/zenodo.25638340)

When an image, video, audio file, or PDF with Content Credentials is uploaded to a website or CMS, re-encoding strips its embedded C2PA manifest. Even when the file stays intact, web crawlers rarely download and parse binary C2PA boxes to read AI training opt-outs.

`c2pa-tdm-bridge` is a lightweight Node.js library and CLI built on [`@trustnxt/c2pa-ts`](https://github.com/TrustNXT/c2pa-ts) that reads embedded Content Credentials (PDF, JPEG, PNG, HEIC, MP3, MP4) and exports two plain JSON outputs that survive stripping and cover every file type in a collection (including datasets and software archives):

1. **Web-level AI opt-out files (W3C TDMRep):** Maps embedded `cawg.training-mining` v1.1 (and legacy `c2pa.training-mining`) assertions into standard `TDM-Reservation` / `TDM-Policy` HTTP headers and `/.well-known/tdmrep.json` rules.
2. **Detached archival provenance sidecars (FADGI TCR4CAP):** Produces a standalone JSON record with universal `SHA-256` fixity for all 8 DataCite/WIPO resource classes (Tier 1) and verified C2PA generator, AI-disclosure, and ingredient counts whenever a valid embedded manifest is present (Tier 2).

## Install & Test

Requires Node.js 20+.

```bash
npm install
npm run build
npm test
```

## CLI Usage

Generate a detached provenance sidecar for a single file (PDF, image, audio, video, dataset, or software archive):

```bash
npx c2pa-tdm-bridge manuscript.pdf --location /papers/manuscript.pdf --pid ark:35919/p1example
```

Generate a complete W3C `/.well-known/tdmrep.json` file for an entire directory of published assets:

```bash
npx c2pa-tdm-bridge --dir ./public/assets --base-path /assets --policy https://example.org/tdm-policy --tdmrep-only > .well-known/tdmrep.json
```

Optional OBRAA Profile A schema alignment (`--obraa`):

```bash
npx c2pa-tdm-bridge manuscript.pdf --pid ark:35919/p1example --obraa
```

## Sample Output

`--tdmrep-only` (`/.well-known/tdmrep.json`):

```json
[
  {
    "location": "/papers/manuscript.pdf",
    "tdm-reservation": 1,
    "tdm-policy": "https://example.org/tdm-policy"
  }
]
```

Detached archival sidecar (default neutral `fadgi-tcr4cap-sidecar/v1` profile):

```json
{
  "profile": "fadgi-tcr4cap-sidecar/v1",
  "resource_type": "JournalArticle",
  "title": null,
  "creators": [],
  "rights": {
    "holder": null,
    "license": null,
    "tdm_reservation": true,
    "tdm_policy_url": "https://example.org/tdm-policy"
  },
  "ai_disclosure": "none",
  "integrity": {
    "sha256": "...",
    "file_name": "manuscript.pdf",
    "file_size_bytes": 27465,
    "mime_type": "application/pdf",
    "c2pa_present": true,
    "c2pa_validation_status": "valid_hash_and_sig",
    "c2pa_generator": "C2PA Content Credentials",
    "c2pa_ingredients_count": 0,
    "fadgi_tcr4cap_tier": 2,
    "archive_item_url": null
  },
  "tdmrep": {
    "reservation": 1,
    "policyUrl": "https://example.org/tdm-policy",
    "headers": {
      "TDM-Reservation": "1",
      "TDM-Policy": "https://example.org/tdm-policy"
    },
    "source": "cawg.training-mining"
  }
}
```

## Library Usage

```ts
import * as fs from 'node:fs/promises';
import { buildArchivalSidecarAndTdmRep } from 'c2pa-tdm-bridge';

const bytes = new Uint8Array(await fs.readFile('manuscript.pdf'));
const sidecar = await buildArchivalSidecarAndTdmRep(bytes, {
  fileName: 'manuscript.pdf',
  mimeType: 'application/pdf',
  locationPath: '/papers/manuscript.pdf',
  pid: 'ark:35919/p1example',
});
```

## Validation Honesty

`@trustnxt/c2pa-ts` validates JUMBF box structure, COSE signature math, and data/BMFF hash bindings, but does not yet check X.509 roots against the C2PA Trust List. If a file was modified after signing and hash validation fails, `c2pa-tdm-bridge` explicitly marks `c2pa_validation_status: "tampered_or_invalid"`, downgrades `fadgi_tcr4cap_tier` to `1`, and leaves `c2pa_generator` as `null`.

## License

Apache-2.0
