// Regression test for hoisted-install Svelte resolution (#7, #10).
//
// build_preview compiles user components with esbuild. When this package is
// installed hoisted (npx), esbuild's default walk-up from the package root can
// land on a missing or partial svelte copy whose export map points at files
// that don't exist ("Cannot read file: .../svelte/src/index-client.js") —
// while the copy Node itself loads is fine. publish_compiler pins svelte
// imports to Node's copy (SVELTE_PACKAGE_DIR + a build.resolve redirect);
// this test bundles through the real code path with a deliberately poisoned
// resolve root and fails if that redirect ever regresses.
//
// Run `npm run build` first (imports from dist/), then `npm run test:resolution`.

import fs from "node:fs/promises";
import { rejects } from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { render } from "svelte/server";

import { bundleVirtualProject } from "../dist/tools/publish_compiler.js";

const require = createRequire(import.meta.url);

function assert(condition, message) {
	if (!condition) {
		throw new Error(message);
	}
}

// Poisoned layout: a svelte dir with a real package.json but no src/. Any
// resolver that walks up from here matches svelte's export map, then fails to
// read the target file — the exact hoisted-install failure mode.
const poisonedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "primo-resolution-"));
const brokenSvelte = path.join(poisonedRoot, "node_modules", "svelte");
await fs.mkdir(brokenSvelte, { recursive: true });
await fs.copyFile(require.resolve("svelte/package.json"), path.join(brokenSvelte, "package.json"));

try {
	// Control: default resolution from the poisoned root must fail. If svelte
	// ever stops shipping an export map this fixture can trip, the poison stops
	// poisoning and the assertions below would pass vacuously.
	const controlError = await esbuild
		.build({
			stdin: { contents: "import 'svelte';", resolveDir: poisonedRoot },
			bundle: true,
			platform: "browser",
			write: false,
			logLevel: "silent"
		})
		.then(
			() => null,
			(error) => error
		);
	assert(controlError, "Control failed: the poisoned svelte copy no longer breaks default resolution.");

	const component = `<h1 data-key="heading">{heading}</h1>
<script>
let { heading } = $props();
</script>`;
	const tempDir = path.join(poisonedRoot, "out");
	await fs.mkdir(tempDir, { recursive: true });

	// Client bundle: browser platform must reach the real svelte's client entry
	// through the redirect even though the walk-up path is poisoned.
	const clientJs = await bundleVirtualProject({
		files: new Map([
			["./entry.js", "export { default } from './App.svelte';\nexport { hydrate } from 'svelte';"],
			["./App.svelte", component]
		]),
		svelteOptions: { generate: "client", css: "external", runes: true },
		platform: "browser",
		tempDir,
		packageRoot: poisonedRoot
	});
	assert(clientJs.includes("hydrate"), "Client bundle did not include the hydrate export.");
	console.log("client bundle from poisoned root: ok");

	// Server bundle: node platform must get the server entry, and the output
	// must actually run — SSR render proves the bundle is coherent end to end.
	const serverJs = await bundleVirtualProject({
		files: new Map([
			["./entry.js", "export { default } from './App.svelte';"],
			["./App.svelte", component]
		]),
		svelteOptions: { generate: "server", css: "injected", runes: true },
		platform: "node",
		tempDir,
		packageRoot: poisonedRoot
	});
	const bundlePath = path.join(tempDir, "server.mjs");
	await fs.writeFile(bundlePath, serverJs);
	const bundle = await import(pathToFileURL(bundlePath).href);
	const rendered = render(bundle.default, { props: { heading: "resolution works" } });
	assert(rendered.body.includes("resolution works"), "SSR output did not include the rendered prop.");
	console.log("server bundle + SSR render from poisoned root: ok");

	const bundleBlock = (specifier, platform) => bundleVirtualProject({
		files: new Map([
			["./entry.js", "export { default } from './section-0.svelte';"],
			["./section-0.svelte", `<script>import label from ${JSON.stringify(specifier)};</script><h1>{label}</h1>`]
		]),
		blockNames: new Map([["./section-0.svelte", "Hero banner"]]),
		svelteOptions: { generate: platform === "node" ? "server" : "client", runes: true },
		platform,
		tempDir,
		packageRoot: poisonedRoot
	});
	const url = "https://example.test/label.js";
	await rejects(bundleBlock(url, "node"), (error) =>
		error.message.includes('Block "Hero banner"') && error.message.includes(url) && error.message.includes("Publish from the Primo editor")
	);
	assert((await bundleBlock(url, "browser")).includes(url), "The browser bundle must preserve URL imports.");
	const dynamicFiles = new Map([
		["./entry.js", "export { load } from './section-0.js';"],
		["./section-0.js", `export const load = () => import(${JSON.stringify(url)});`]
	]);
	const dynamicOptions = {
		files: dynamicFiles,
		blockNames: new Map([["./section-0.js", "Hero banner"]]),
		svelteOptions: {},
		tempDir,
		packageRoot: poisonedRoot
	};
	const dynamicServerJs = await bundleVirtualProject({ ...dynamicOptions, platform: "node" });
	const dynamicBundlePath = path.join(tempDir, "dynamic-server.mjs");
	await fs.writeFile(dynamicBundlePath, dynamicServerJs);
	const dynamicBundle = await import(pathToFileURL(dynamicBundlePath).href);
	await rejects(dynamicBundle.load(), (error) =>
		error.message.includes('Block "Hero banner"') && error.message.includes(url) && error.message.includes("Publish from the Primo editor")
	);
	const dynamicBrowserJs = await bundleVirtualProject({ ...dynamicOptions, platform: "browser" });
	assert(dynamicBrowserJs.includes(url), "The browser bundle must preserve dynamic URL imports.");

	const pinned = "@fixture/gallery@1.2.3-rc.1/client@web/index+alt~dev.js";
	await rejects(bundleBlock(pinned, "browser"), (error) =>
		error.message.includes('Block "Hero banner"') && error.message.includes(pinned) && error.message.includes("import() inside onMount")
	);
	for (const [invalid, guidance] of [
		["hls.js@latest", "Use an exact version"],
		["hls.js@^1.7.5", "Use an exact version"],
		["hls.js@1.7.5/../other", "Use a package subpath"],
		["hls.js@1.7.5/child?query", "Use a package subpath"]
	]) {
		dynamicFiles.set("./section-0.js", `export const load = () => import(${JSON.stringify(invalid)});`);
		await rejects(bundleVirtualProject({ ...dynamicOptions, platform: "browser" }), (error) =>
			error.message.includes('Block "Hero banner"') && error.message.includes(invalid) && error.message.includes(guidance)
		);
	}
	dynamicFiles.set("./section-0.js", `export const load = () => import(${JSON.stringify(pinned)});`);
	const pinnedBrowserJs = await bundleVirtualProject({ ...dynamicOptions, platform: "browser" });
	assert(pinnedBrowserJs.includes(`https://esm.sh/${pinned}`), "The browser bundle must load the exact scoped package subpath.");
	const pinnedServerJs = await bundleVirtualProject({ ...dynamicOptions, platform: "node" });
	const pinnedBundle = await import(`data:text/javascript,${encodeURIComponent(pinnedServerJs)}`);
	await rejects(pinnedBundle.load(), (error) =>
		error.message.includes('Block "Hero banner"') && error.message.includes(pinned) && error.message.includes("import() inside onMount")
	);
	await rejects(bundleBlock("@fixture/missing-package", "browser"), (error) =>
		error.message.includes('Block "Hero banner" imports "@fixture/missing-package"') && error.message.includes("publish from the editor")
	);
	await rejects(bundleBlock("./missing-file.js", "node"), (error) =>
		error.message.includes('Could not resolve "./missing-file.js"') && !error.message.includes("publish from the editor")
	);

	console.log("svelte resolution regression test: ok");
} finally {
	await fs.rm(poisonedRoot, { recursive: true, force: true }).catch(() => {});
}
