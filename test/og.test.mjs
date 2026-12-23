// Share previews: a token page's own tags replace the site's, escaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withTags } from '../api/og.mjs';

test("a token page's preview tags replace the site's, escaped", () => {
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const out = withTags(html, { title: '$Q&<" on Edgenet', desc: 'a "quote" & <tag>', url: 'https://edgenet.fun/coin/x', image: 'https://edgenet.fun/og/x.png?v=1' });
  assert.match(out, /<title>\$Q&amp;&lt;&quot; on Edgenet<\/title>/);
  for (const k of ['property="og:title"', 'name="twitter:title"']) assert.ok(out.includes(`<meta ${k} content="$Q&amp;&lt;&quot; on Edgenet">`), k);
  for (const k of ['property="og:description"', 'name="twitter:description"']) assert.ok(out.includes(`<meta ${k} content="a &quot;quote&quot; &amp; &lt;tag&gt;">`), k);
  for (const k of ['property="og:image"', 'name="twitter:image"']) assert.ok(out.includes(`<meta ${k} content="https://edgenet.fun/og/x.png?v=1">`), k);
  assert.ok(out.includes('<meta property="og:url" content="https://edgenet.fun/coin/x">'));
  assert.ok(!out.includes('<tag>') && !out.includes('og.png"'));
});
