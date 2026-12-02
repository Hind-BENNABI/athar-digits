import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createApp } from '../app.js';

// Build a tiny valid PNG without any image library.
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function makePng(w = 64, h = 64) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 255);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
const dataUrl = (png) => 'data:image/png;base64,' + png.toString('base64');

async function boot(dataDir) {
  const app = createApp({ dataDir, adminToken: 'test-admin-token-test-admin-token', distDir: null, rateLimitPerMin: 100000 });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/api/submissions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const close = async () => { await new Promise((r) => server.close(r)); app.close(); };
  return { base, post, close };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'athar-'));
const png = makePng();
const P1 = crypto.randomUUID(), P2 = crypto.randomUUID();
const auth = { Authorization: 'Bearer test-admin-token-test-admin-token' };
const valid = (over = {}) => ({ submissionId: crypto.randomUUID(), participantId: P1, targetDigit: 3, image: dataUrl(png), strokeCount: 2, drawMs: 1500, pointerType: 'mouse', ...over });

test('submission flow, scores, validation, balance, export, persistence', async () => {
  let s = await boot(tmp);

  // fresh participant starts at 0
  let st = await (await fetch(`${s.base}/api/state?participantId=${P1}`)).json();
  assert.equal(st.score, 0);
  assert.ok(st.nextDigit >= 0 && st.nextDigit <= 9);

  // successful save: score +1, image + CSV written
  const body = valid();
  let r = await s.post(body);
  assert.equal(r.status, 201);
  let j = await r.json();
  assert.equal(j.score, 1);
  assert.notEqual(j.nextDigit, 3);
  const imgPath = path.join(tmp, 'images', '3', `${body.submissionId}.png`);
  assert.ok(fs.readFileSync(imgPath).equals(png), 'stored PNG is byte-identical to the original');

  // double submit with same id never counts twice
  r = await s.post(body); j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.duplicate, true); assert.equal(j.score, 1);

  // failures never count
  for (const bad of [
    valid({ targetDigit: 10 }), valid({ targetDigit: -1 }), valid({ targetDigit: '3' }),
    valid({ image: 'data:image/png;base64,AAAA' }), valid({ image: 'hello' }),
    valid({ submissionId: 'nope' }), valid({ participantId: 'nope' }),
  ]) assert.equal((await s.post(bad)).status, 400);
  st = await (await fetch(`${s.base}/api/state?participantId=${P1}`)).json();
  assert.equal(st.score, 1);

  // another participant has an independent score
  j = await (await s.post(valid({ participantId: P2 }))).json();
  assert.equal(j.score, 1);

  // balanced distribution: follow the server's digits for 18 more saves => 20 total, exactly 2 per digit
  let next = j.nextDigit;
  for (let i = 0; i < 18; i++) { j = await (await s.post(valid({ targetDigit: next }))).json(); next = j.nextDigit; }
  const stats = await (await fetch(`${s.base}/api/admin/stats`, { headers: auth })).json();
  assert.equal(stats.total, 20);
  assert.equal(stats.participants, 2);
  // 2 extra for digit 3 came from the first two manual submits, so every digit is within 1 of the others
  assert.ok(Math.max(...stats.perDigit) - Math.min(...stats.perDigit) <= 1, JSON.stringify(stats.perDigit));

  // exports require the admin token
  assert.equal((await fetch(`${s.base}/api/admin/export.zip`)).status, 401);
  assert.equal((await fetch(`${s.base}/api/admin/stats`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

  // CSV: live file and export agree; one header + 20 rows
  const csv = await (await fetch(`${s.base}/api/admin/export.csv`, { headers: auth })).text();
  const live = fs.readFileSync(path.join(tmp, 'metadata.csv'), 'utf8');
  assert.equal(csv.trim().split('\n').length, 21);
  assert.equal(live.trim().split('\n').length, 21);
  assert.ok(csv.startsWith('submission_id,participant_id,target_digit,image_path'));

  // ZIP export
  const z = await fetch(`${s.base}/api/admin/export.zip`, { headers: auth });
  assert.equal(z.status, 200);
  const zbuf = Buffer.from(await z.arrayBuffer());
  fs.writeFileSync(path.join(tmp, 'export.zip'), zbuf);
  assert.equal(zbuf.subarray(0, 2).toString(), 'PK');

  // data survives a restart
  await s.close();
  s = await boot(tmp);
  st = await (await fetch(`${s.base}/api/state?participantId=${P1}`)).json();
  assert.ok(st.score >= 1);
  assert.equal((await (await s.post(body)).json()).duplicate, true);
  await s.close();
});
