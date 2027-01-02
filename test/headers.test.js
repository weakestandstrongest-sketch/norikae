// public/_headers の CSP に、ページの中のスクリプトの指紋が合っているか（合わないと画面が動かない）
import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import { createHash } from 'node:crypto';
test('CSP hashes match the inline scripts', () => {
  const csp = readFileSync('public/_headers', 'utf8');
  for (const f of ['public/index.html', 'public/hibi-bridge.html']) {
    const html = readFileSync(f, 'utf8');
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.ok(csp.includes("'sha256-" + createHash('sha256').update(m[1]).digest('base64') + "'"), f);
    assert.ok(!/ on(click|load|error|input)="/.test(html), f);
  }
});
