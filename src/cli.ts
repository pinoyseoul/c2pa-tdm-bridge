#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { buildArchivalSidecarAndTdmRep } from './index.js';

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.log(
    [
      'Usage:',
      '  c2pa-tdm-bridge <file> [--location /path] [--pid ark:...] [--policy https://...] [--tdmrep-only] [--obraa]',
      '  c2pa-tdm-bridge --dir <folder> [--base-path /assets] [--policy https://...] [--tdmrep-only] [--obraa]',
    ].join('\n'),
  );
  process.exit(0);
}

const getFlag = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const tdmrepOnly = args.includes('--tdmrep-only');
const format = args.includes('--obraa') ? 'obraa' : 'neutral';
const policy = getFlag('--policy');
const dirPath = getFlag('--dir');

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await walkFiles(full)));
    } else if (e.isFile()) {
      files.push(full);
    }
  }
  return files;
}

if (dirPath) {
  const basePath = (getFlag('--base-path') || '/').replace(/\/+$/, '');
  const files = await walkFiles(dirPath);
  const results = [];
  for (const file of files) {
    const rel = path.relative(dirPath, file).split(path.sep).join('/');
    const bytes = new Uint8Array(await fs.readFile(file));
    const sidecar = await buildArchivalSidecarAndTdmRep(bytes, {
      fileName: path.basename(file),
      locationPath: `${basePath}/${rel}`,
      defaultTdmPolicyUrl: policy,
      format,
    });
    results.push(tdmrepOnly ? sidecar.tdmrep.tdmrepRule : sidecar);
  }
  console.log(JSON.stringify(results, null, 2));
} else {
  const filePath = args[0]!;
  const bytes = new Uint8Array(await fs.readFile(filePath));
  const result = await buildArchivalSidecarAndTdmRep(bytes, {
    fileName: path.basename(filePath),
    locationPath: getFlag('--location'),
    pid: getFlag('--pid'),
    defaultTdmPolicyUrl: policy,
    format,
  });

  if (tdmrepOnly) {
    console.log(JSON.stringify([result.tdmrep.tdmrepRule], null, 2));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
