import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const [entryFile, root] = process.argv.slice(2);
const gateway = new URL('/api/internal/deploy/v2/', process.env.NEXUS_PUBLISHER_URL);
const MiB = 1024 * 1024;
const assets = [];

async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function scan(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['.DS_Store', 'Thumbs.db', '__MACOSX'].includes(entry.name)) continue;
    const file = join(directory, entry.name);
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await scan(file, path);
    } else {
      if (!entry.isFile()) throw new Error(`Unsupported asset: ${path}`);
      const { size } = await stat(file);
      if (size > 25 * MiB) throw new Error(`${path} is ${size} bytes (maximum 25 MiB)`);
      assets.push({ path, size, sha256: await hash(file) });
    }
  }
}

let token, renewAt = 0;
async function request(path, method, body, headers = {}) {
  if (Date.now() >= renewAt) {
    const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
    url.searchParams.set('audience', process.env.NEXUS_OIDC_AUDIENCE);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`GitHub OIDC request failed (${response.status})`);
    token = (await response.json()).value;
    if (!token) throw new Error('GitHub did not return an OIDC token');
    renewAt = Date.now() + 120000;
  }
  const response = await fetch(new URL(path, gateway), {
    method, body, headers: { ...headers, Authorization: `Bearer ${token}` },
    redirect: 'error', signal: AbortSignal.timeout(method === 'PUT' ? 330000 : 120000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Publisher ${method} ${path} (${response.status}): ${result?.error?.message ?? 'invalid response'}`);
  return result.data;
}

await scan(root);
assets.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const covers = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif'];
const cover = covers.map(ext => assets.find(a => a.path.toLowerCase() === `/cover.${ext}`)).find(Boolean);
if (cover?.size > 5 * MiB) throw new Error(`${cover.path} exceeds 5 MiB`);
const { size: entrySize } = await stat(entryFile);
if (!entrySize || entrySize > 10 * MiB) throw new Error('Worker entry must fit within 10 MiB');
const manifest = JSON.stringify({ entrySha256: await hash(entryFile), assets });
if (assets.length > 5000 || assets.reduce((sum, a) => sum + a.size, 0) > 256 * MiB || Buffer.byteLength(manifest) > MiB) {
  throw new Error('Asset budget exceeded (256 MiB, 5000 files, 1 MiB manifest)');
}
const { id, missing } = await request('prepare', 'POST', manifest, { 'Content-Type': 'application/json' });
if (!/^[0-9a-f-]{36}$/.test(id) || !Array.isArray(missing) || !missing.every(i => Number.isInteger(i) && assets[i])) throw new Error('Invalid upload session');
console.log(`Uploading ${missing.length} of ${assets.length} static assets`);
for (const i of missing) {
  const asset = assets[i];
  await request(`${id}/assets/${i}`, 'PUT', await openAsBlob(join(root, asset.path)), { 'Content-Type': 'application/octet-stream' });
}
const form = new FormData();
form.set('entry', await openAsBlob(entryFile), 'index.js');
if (cover) form.set('cover', await openAsBlob(join(root, cover.path)), 'cover');
renewAt = 0;
const result = await request(`${id}/finalize`, 'POST', form);
console.log(`Published ${result.workerUrl} (${result.versionId})`);
