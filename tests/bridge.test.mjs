import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { X509Certificate } from '@peculiar/x509';
import { CoseAlgorithmIdentifier, LocalSigner } from '@trustnxt/c2pa-ts/cose';
import {
  ActionAssertion,
  DataHashAssertion,
  ManifestStore,
  TrainingAndDataMiningAssertion,
  TrainingAndDataMiningChoice,
} from '@trustnxt/c2pa-ts/manifest';
import { buildArchivalSidecarAndTdmRep } from '../dist/index.js';

function createMinimalPdf() {
  const parts = [];
  const offsets = [0];
  let len = 0;
  const push = (s) => {
    parts.push(s);
    len += s.length;
  };
  push('%PDF-1.7\n');
  offsets.push(len);
  push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  offsets.push(len);
  push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  offsets.push(len);
  push('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n');
  const xref = len;
  push('xref\n0 4\n0000000000 65535 f \n');
  for (let i = 1; i <= 3; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new TextEncoder().encode(parts.join(''));
}

async function createSignedTestPdf(tdmChoice, constraintInfo) {
  const fixturesDir = path.resolve(import.meta.dirname, './fixtures');
  const cert = new X509Certificate(await fs.readFile(path.join(fixturesDir, 'sample_es256.pem')));
  const keyPem = (await fs.readFile(path.join(fixturesDir, 'sample_es256.key')))
    .toString()
    .replace(/-{5}(BEGIN|END) .*-{5}/gm, '')
    .replace(/\s/gm, '');
  const key = new Uint8Array(Buffer.from(keyPem, 'base64'));
  const signer = new LocalSigner(key, CoseAlgorithmIdentifier.ES256, cert);

  const orig = createMinimalPdf();
  const store = new ManifestStore();
  const manifest = store.createManifest({
    assetFormat: 'application/pdf',
    instanceID: `urn:uuid:bridge-test-${tdmChoice}`,
    defaultHashAlgorithm: 'SHA-256',
    signer,
  });

  const actions = new ActionAssertion();
  actions.actions.push({
    action: 'c2pa.created',
    digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
  });
  manifest.addAssertion(actions);

  const tdm = new TrainingAndDataMiningAssertion(true);
  tdm.entries['cawg.ai_generative_training'] = {
    choice: tdmChoice,
    ...(constraintInfo ? { constraintInfo } : {}),
  };
  manifest.addAssertion(tdm);

  const dh = DataHashAssertion.create('SHA-256');
  manifest.addAssertion(dh);

  const manifestLen = store.measureSize();
  const embedHeader = `4 0 obj\n<< /Type /EmbeddedFile /Subtype /application#2Fc2pa /Length ${manifestLen} >>\nstream\n`;
  const embedFooter = `\nendstream\nendobj\n`;
  const filespec = `5 0 obj\n<< /Type /Filespec /F (manifest.c2pa) /AFRelationship /C2PA_Manifest /EF << /F 4 0 R >> >>\nendobj\n`;
  const catalog = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AF [5 0 R] >>\nendobj\n`;

  const prefix = '\n';
  const embedOffset = orig.length + prefix.length;
  const streamStart = embedOffset + embedHeader.length;
  const specOffset = streamStart + manifestLen + embedFooter.length;
  const catOffset = specOffset + filespec.length;
  const xrefOffset = catOffset + catalog.length;
  const trailer =
    `xref\n1 1\n${String(catOffset).padStart(10, '0')} 00000 n \n4 2\n` +
    `${String(embedOffset).padStart(10, '0')} 00000 n \n${String(specOffset).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const pre = new TextEncoder().encode(prefix + embedHeader);
  const placeholder = new Uint8Array(manifestLen);
  const post = new TextEncoder().encode(embedFooter + filespec + catalog + trailer);
  const combined = new Uint8Array(orig.length + pre.length + placeholder.length + post.length);
  combined.set(orig, 0);
  combined.set(pre, orig.length);
  combined.set(placeholder, streamStart);
  combined.set(post, streamStart + manifestLen);

  const dummyAsset = {
    mimeType: 'application/pdf',
    getDataLength: () => combined.length,
    getDataRange: async (s = 0, l = combined.length - s) => combined.subarray(s, s + l),
    getHashExclusionRange: () => ({ start: streamStart, length: manifestLen }),
  };

  await dh.updateWithAsset(dummyAsset);
  await manifest.sign(signer);
  combined.set(store.getBytes(), streamStart);
  return combined;
}

describe('c2pa-tdm-bridge', () => {
  it('produces a neutral Tier-1 archival sidecar and W3C TDMRep rule for non-C2PA datasets (CSV)', async () => {
    const csv = new TextEncoder().encode('id,value\n1,42\n2,99\n');
    const out = await buildArchivalSidecarAndTdmRep(csv, {
      fileName: 'observations.csv',
      mimeType: 'text/csv',
      locationPath: '/datasets/observations.csv',
      pid: 'ark:35919/d1sample',
      defaultTdmPolicyUrl: 'https://obraa.org/terms',
    });

    assert.equal(out.profile, 'fadgi-tcr4cap-sidecar/v1');
    assert.equal(out.$schema, undefined);
    assert.equal(out.resource_type, 'Dataset');
    assert.equal(out.integrity.fadgi_tcr4cap_tier, 1);
    assert.equal(out.integrity.c2pa_present, false);
    assert.equal(out.integrity.c2pa_validation_status, 'none');
    assert.match(out.integrity.sha256, /^[a-f0-9]{64}$/);
    assert.equal(out.tdmrep.reservation, 1);
    assert.equal(out.tdmrep.headers['TDM-Reservation'], '1');
    assert.equal(out.tdmrep.headers['TDM-Policy'], 'https://obraa.org/terms');
    assert.deepEqual(out.tdmrep.tdmrepRule, {
      location: '/datasets/observations.csv',
      'tdm-reservation': 1,
      'tdm-policy': 'https://obraa.org/terms',
    });
  });

  it('emits obraa-asset-v1.0.json $schema and scheme only when format="obraa"', async () => {
    const pdf = createMinimalPdf();
    const out = await buildArchivalSidecarAndTdmRep(pdf, {
      fileName: 'preprint.pdf',
      mimeType: 'application/pdf',
      pid: 'ark:35919/p1example',
      format: 'obraa',
    });
    assert.equal(out.$schema, 'https://obraa.org/schemas/obraa-asset-v1.0.json');
    assert.equal(out.scheme, 'ark');
    assert.equal(out.title, 'preprint.pdf');
    assert.equal(out.rights.holder, 'Unknown');
    assert.equal(out.resource_type, 'JournalArticle');
    assert.equal(out.integrity.fadgi_tcr4cap_tier, 1);
  });

  it('extracts Tier-2 C2PA PDF + cawg.training-mining notAllowed + policy URL into W3C TDMRep', async () => {
    const signedPdf = await createSignedTestPdf(
      TrainingAndDataMiningChoice.NotAllowed,
      'https://example.org/tdm-policy',
    );
    const out = await buildArchivalSidecarAndTdmRep(signedPdf, {
      fileName: 'manuscript.pdf',
      mimeType: 'application/pdf',
      locationPath: '/papers/manuscript.pdf',
    });

    assert.equal(out.integrity.fadgi_tcr4cap_tier, 2);
    assert.equal(out.integrity.c2pa_present, true);
    assert.equal(out.integrity.c2pa_validation_status, 'valid_hash_and_sig');
    assert.ok(out.integrity.c2pa_generator);
    assert.equal(out.ai_disclosure, 'none');
    assert.equal(out.tdmrep.source, 'cawg.training-mining');
    assert.equal(out.tdmrep.reservation, 1);
    assert.equal(out.tdmrep.policyUrl, 'https://example.org/tdm-policy');
    assert.equal(out.tdmrep.headers['TDM-Policy'], 'https://example.org/tdm-policy');
  });

  it('maps cawg.training-mining allowed to TDM-Reservation: 0', async () => {
    const signedPdf = await createSignedTestPdf(TrainingAndDataMiningChoice.Allowed);
    const out = await buildArchivalSidecarAndTdmRep(signedPdf, {
      fileName: 'open-paper.pdf',
      mimeType: 'application/pdf',
      defaultTdmReservation: 1,
    });

    assert.equal(out.integrity.c2pa_validation_status, 'valid_hash_and_sig');
    assert.equal(out.tdmrep.source, 'cawg.training-mining');
    assert.equal(out.tdmrep.reservation, 0);
    assert.equal(out.tdmrep.headers['TDM-Reservation'], '0');
  });

  it('detects 1-byte tampering in a C2PA PDF and refuses to stamp c2pa_generator', async () => {
    const signedPdf = await createSignedTestPdf(TrainingAndDataMiningChoice.NotAllowed);
    signedPdf[15] ^= 0xff;
    const out = await buildArchivalSidecarAndTdmRep(signedPdf, {
      fileName: 'tampered.pdf',
      mimeType: 'application/pdf',
    });

    assert.equal(out.integrity.c2pa_present, true);
    assert.equal(out.integrity.c2pa_validation_status, 'tampered_or_invalid');
    assert.equal(out.integrity.c2pa_generator, null);
    assert.equal(out.integrity.fadgi_tcr4cap_tier, 1);
  });
});
