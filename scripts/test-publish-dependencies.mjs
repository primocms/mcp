import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, publish } from './publish-cache-fixture.mjs';
import { prepareDependencies } from '../dist/tools/publish-dependencies.js';
import { isolatedRender } from '../dist/tools/publish-isolate.js';

async function cache(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'primo-dependencies-'));
  t.mock.method(os, 'homedir', () => dir);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function moduleResponse(code, headers = {}) {
  return new Response(code, { headers: { 'Content-Type': 'application/javascript', ...headers } });
}

function site(js, html = '<p>{value}</p>') {
  const graph = fixture();
  graph.site_symbols.push({ id: 'media', name: 'Media', site: 'site', js, html });
  graph.page_sections.push({ id: 'player', page: 'home', symbol: 'media', index: 2 });
  return graph;
}

const original = 'https://cdn.jsdelivr.net/npm/photoswipe@5/dist/photoswipe-lightbox.esm.min.js';
const pinned = original.replace('@5/', '@5.4.4/');

test('original PhotoSwipe and Hls imports pin both targets, support SSR and rebuild offline', async t => {
  const dir = await cache(t);
  const graph = site(`
    import { onMount } from 'svelte';
    import Lightbox from '${original}';
    import Hls from 'hls.js';
    let value = $state(Hls.version + Lightbox.version);
    onMount(() => { value = new Lightbox().open() + new Hls().play(); });
  `);
  const requests = [];
  const cdn = (url, options) => {
    requests.push(url);
    assert.equal(options.headers, undefined);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    if (url === original) return moduleResponse('', { 'x-jsd-version': '5.4.4' });
    if (url === pinned) return moduleResponse('export default class { static version = " Gallery"; open() {return "Lightbox active"} }');
    if (url === 'https://esm.sh/hls.js?target=node&bundle') {
      return moduleResponse('', { 'x-esm-path': '/hls.js@1.7.5/node/hls.bundle.mjs' });
    }
    for (const target of ['node', 'es2022']) {
      const child = `/hls.js@1.7.5/${target}/hls.bundle.mjs`;
      if (url === `https://esm.sh/hls.js@1.7.5?target=${target}&bundle`) return moduleResponse(`export {default} from "${child}";`);
      if (url === 'https://esm.sh' + child) return moduleResponse(`
        export default class { static version = '1.7.5'; play() { return 'Playing ${target}'; } }`);
    }
    assert.fail('unexpected CDN request ' + url);
  };
  const first = await publish(graph, { cdn });
  assert.equal(requests.length, 7);
  assert.match(first.artifacts.get('pages/home/compiled_html'), /1\.7\.5 Gallery/);
  const script = first.artifacts.get('site_symbols/media/compiled_js');
  assert.match(script, /Playing es2022/);
  assert.match(script, /Lightbox active/);
  assert.doesNotMatch(script, /Playing node/);
  const offline = { cdn: () => assert.fail('accessed CDN on warm cache') };
  assert.equal((await publish(graph, offline)).uploads.size, 0);
  graph.site_symbols.at(-1).html += '<p>changed</p>';
  const changed = await publish(graph, offline);
  assert.match(changed.artifacts.get('pages/home/compiled_html'), /changed/);
  assert.equal(changed.summary.pagesCompiled, 1);
  const module = (await fs.readdir(dir, { recursive: true })).find(name => name.endsWith('.mjs'));
  await fs.appendFile(path.join(dir, module), '\n/* corrupt */');
  const uploads = new Map();
  await assert.rejects(publish(graph, { ...offline, uploads }), /integrity check/);
  assert.equal(uploads.size, 0);
});

test('a server-only dependency change invalidates HTML even when client bytes match', async t => {
  await cache(t);
  const graph = site("import value from 'demo@1.2.3';");
  const build = label => publish(graph, { cdn: url => moduleResponse(`export default "${url.includes('target=node') ? label : 'browser'}"`) });
  const first = await build('first');
  await cache(t);
  const second = await build('second');
  assert.equal(first.artifacts.get('site_symbols/media/compiled_js'), second.artifacts.get('site_symbols/media/compiled_js'));
  assert.equal(second.summary.pagesCompiled, 1);
  assert.match(second.artifacts.get('pages/home/compiled_html'), /second/);
});

test('remote SSR receives no Node or network capabilities and DOM failures precede uploads', async t => {
  await cache(t);
  const graph = site("import value from 'sample@1.0.0';");
  const result = await publish(graph, { cdn: () => moduleResponse(`
    export default [typeof globalThis.process, typeof globalThis.require, typeof globalThis.fetch,
      typeof globalThis.XMLHttpRequest, typeof globalThis.Worker].join(',')`) });
  assert.match(result.artifacts.get('pages/home/compiled_html'), /undefined,undefined,undefined,undefined,undefined/);
  const uploads = new Map();
  graph.site_symbols.at(-1).js = "import value from 'sample@1.0.1';";
  await assert.rejects(publish(graph, { uploads, cdn: () => moduleResponse('export default document.title;') }),
    /Media.*sample@1.0.1.*document.*onMount/);
  assert.equal(uploads.size, 0);
});

test('isolated renders have a bounded execution time', { timeout: 12000 }, async () => {
  await assert.rejects(isolatedRender('while (true) {}', {}), /interrupted|timed out/);
});

test('unsupported sources are never sent to a CDN', async t => {
  await cache(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network access'));
  const ids = ['http://example.org/a.js', 'https://example.org/a.js', 'https://esm.sh/test@1.0.0/../foo',
    'https://esm.sh/a?b', 'https://cdn.jsdelivr.net/gh/foo/bar', 'node:path', 'fs', '@private/package',
    'svelte', 'svelte/store', './relative', 'pkg@latest', 'pkg@1.0.0/../secret', '#alias'];
  const js = ids.map(id => `import "${id}";`).join('\n') + "import('hls.js@1.7.5');";
  assert.equal((await prepareDependencies('http://compiler.test', 'site', [{ id: 'block', js }])).size, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('no fallback to local modules, other origins or unpinned transitive packages', async t => {
  await cache(t);
  for (const dep of ['node:fs', './../../../other.js', 'https://example.org/file.js', '/different@1.0.0/a.js', '//example.org/a.js']) {
    let calls = 0;
    const graph = site("import value from 'demo@1.0.0';");
    await assert.rejects(publish(graph, { cdn: () => {
      calls++;
      return moduleResponse(`export {default} from "${dep}";`);
    } }), /Media.*demo@1.0.0[\s\S]*within the pinned package/);
    assert.equal(calls, 1);
  }
});

test('reject invalid resolution metadata, non-JavaScript responses, oversized downloads and failed retries', async t => {
  await cache(t);
  const graph = site(`import value from '${original}';`);
  await assert.rejects(publish(graph, { cdn: () => moduleResponse('', { 'x-jsd-version': '6.0.0' }) }), /exact package version/);
  await assert.rejects(publish(graph, { cdn: () => new Response('HTML') }), /Expected a JavaScript module/);
  await assert.rejects(publish(graph, { cdn: () => moduleResponse(' '.repeat(4 * 1024 * 1024 + 1)) }), /size limit/);
  let attempts = 0;
  await assert.rejects(publish(graph, { cdn: () => { attempts++; return new Response('', { status: 503 }); } }), /HTTP 503/);
  assert.equal(attempts, 2);
});

test('offline mode never sends an unresolved package name to the CDN', async t => {
  await cache(t);
  const before = process.env.PRIMO_DEPENDENCIES_OFFLINE;
  process.env.PRIMO_DEPENDENCIES_OFFLINE = '1';
  try {
    await assert.rejects(publish(site("import value from 'new-package';")), /new-package.*CDN access is disabled/);
  } finally {
    if (before === undefined) delete process.env.PRIMO_DEPENDENCIES_OFFLINE;
    else process.env.PRIMO_DEPENDENCIES_OFFLINE = before;
  }
});

test('installed import-only packages stay local without a CDN lookup', async t => {
  await cache(t);
  const graph = site("import isReference from 'is-reference'; const value = typeof isReference;");
  const result = await publish(graph, { cdn: () => assert.fail('installed module must stay local') });
  assert.match(result.artifacts.get('pages/home/compiled_html'), /<p>function<\/p>/);
});

test('jsDelivr root imports resolve children relative to the original file, including nested entries', async t => {
  await cache(t);
  for (const [name, dir] of [['nanoid', ''], ['nested', 'dist/']]) {
    const pkg = '/npm/' + name + '@5.1.6';
    const root = 'https://cdn.jsdelivr.net' + pkg;
    const graph = site(`import { urlAlphabet as value } from '${root}';`);
    const result = await publish(graph, { cdn: url => {
      if (url === root) return moduleResponse(`/**
 * Minified by jsDelivr using Terser v5.39.0.
 * Original file: ${pkg}/${dir}index.browser.js
 */
export {urlAlphabet} from "./url-alphabet/index.js";`);
      assert.equal(url, root + '/' + dir + 'url-alphabet/index.js');
      return moduleResponse('export const urlAlphabet = "alphabet";');
    } });
    assert.match(result.artifacts.get('pages/home/compiled_html'), /<p>alphabet<\/p>/);
  }
});

test('CDN entry metadata cannot resolve imports outside the pinned package', async t => {
  await cache(t);
  let calls = 0;
  const graph = site("import value from 'https://cdn.jsdelivr.net/npm/demo@1.0.0';");
  await assert.rejects(publish(graph, { cdn: () => {
    calls++;
    return moduleResponse('/**\n * Original file: /npm/other@1.0.0/index.js\n */\nexport {default} from "./a.js";');
  } }), /pinned package/);
  assert.equal(calls, 1);
});

test('remote sections get independent runtimes and local siblings retain Intl and head order', async t => {
  await cache(t);
  const graph = site("import value from 'demo@1.0.0';", '<svelte:head><meta name="remote" /></svelte:head><p>{value}</p>');
  graph.site.head = '<title>Only once</title>';
  graph.site_symbols.push({
    id: 'local', site: 'site',
    js: "const formatted = new Intl.NumberFormat('en-US').format(4321);",
    html: '<svelte:head><meta name="local" /></svelte:head><p>{formatted}</p>'
  });
  graph.page_sections.push(
    { id: 'local-section', page: 'home', symbol: 'local', index: 3 },
    { id: 'player-two', page: 'home', symbol: 'media', index: 4 }
  );
  const { artifacts } = await publish(graph, { cdn: () => moduleResponse(
    'export default globalThis.used ? "reused" : "fresh"; globalThis.used = true;'
  ) });
  const html = artifacts.get('pages/home/compiled_html');
  assert.equal(html.split('<title>Only once</title>').length, 2);
  assert.match(html, /name="remote".*name="local".*name="remote"/s);
  assert.match(html, /<p>fresh<\/p>.*<p>4,321<\/p>.*<p>fresh<\/p>/s);
  assert.doesNotMatch(html, /reused/);
});
