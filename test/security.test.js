import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminAuth, createRateLimiter, cleanText, csvCell, shuffledOrder, clientIp } from '../src/security.js';

test('主持人憑證：密碼正確才發憑證，憑證會過期，改密碼後失效', () => {
  let t = 1000;
  const auth = createAdminAuth('correct horse', { ttlMs: 60_000, now: () => t });
  assert.equal(auth.checkPassword('correct horse'), true);
  assert.equal(auth.checkPassword('wrong'), false);
  assert.equal(auth.checkPassword(undefined), false);
  const tok = auth.issue();
  assert.equal(auth.verify(tok), true);
  assert.equal(auth.verify(tok.slice(0, -2) + 'xx'), false);
  assert.equal(auth.verify('abc'), false);
  assert.equal(auth.verify(null), false);
  assert.equal(createAdminAuth('other password', { now: () => t }).verify(tok), false);
  t += 61_000;
  assert.equal(auth.verify(tok), false);
});

test('流量限制：超過次數要等，時間到重置', () => {
  let t = 0;
  const rl = createRateLimiter({ limit: 2, windowMs: 10_000, now: () => t });
  assert.equal(rl.hit('a'), 0);
  assert.equal(rl.hit('a'), 0);
  assert.equal(rl.blocked('a'), 10); // 已用完次數，下一次就會被擋
  assert.equal(rl.hit('a'), 10);
  assert.equal(rl.blocked('a'), 10);
  assert.equal(rl.hit('b'), 0);
  t = 10_001;
  assert.equal(rl.hit('a'), 0);
  rl.hit('a'); rl.clear('a');
  assert.equal(rl.hit('a'), 0);
});

test('文字清理：去掉零寬與方向控制字元', () => {
  assert.equal(cleanText('  小​明‮  ', 20), '小明');
  assert.equal(cleanText('a\n\tb', 20), 'a b');
  assert.equal(cleanText('一二三四五', 3), '一二三');
});

test('CSV：避免公式注入', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('+1'), '"\'+1"');
  assert.equal(csvCell('小明'), '"小明"');
  assert.equal(csvCell(5), '"5"');
});

test('匿名開票順序：固定但與原本順序無關', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `id${i}`);
  const a = shuffledOrder(ids, 'salt1');
  assert.deepEqual(shuffledOrder(ids, 'salt1'), a);
  assert.deepEqual([...a].sort(), [...ids].sort());
  assert.notDeepEqual(a, ids);
  assert.notDeepEqual(shuffledOrder(ids, 'salt2'), a);
});

test('來源 IP：只有信任代理時才讀 X-Forwarded-For', () => {
  const req = { headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.2' } };
  assert.equal(clientIp(req, true), '1.2.3.4');
  assert.equal(clientIp(req, false), '10.0.0.2');
});
