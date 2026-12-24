import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import MarkdownIt from "markdown-it";
import postcss from "postcss";
import postcssNested from "postcss-nested";
import * as svelteCompiler from "svelte/compiler";
import { render } from "svelte/server";
import { isExactVersion, prepareDependencies, type Dependencies } from "./publish-dependencies.js";
import { isolatedRender } from "./publish-isolate.js";
import { cachedScriptVersion, pageFileMatches, pageFileName, scriptFileName } from "./publish-cache.js";
import { renderRichText } from "./publish-rich-text.js";

const { compile } = svelteCompiler;
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The Svelte package Node itself loads — the same install that provides
// `compile` and `render` above, so it's guaranteed present and complete.
// esbuild must resolve `svelte` imports from here, not from PACKAGE_ROOT:
// under a hoisted install (npx) the walk-up from PACKAGE_ROOT can land on a
// missing or partial svelte copy whose export map points at files that don't
// exist ("Cannot read file: .../node_modules/svelte/src/index-client.js").
const SVELTE_PACKAGE_DIR = path.dirname(createRequire(import.meta.url).resolve("svelte/package.json"));

const PRIMO_BASELINE_CSS = `
  :root {
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.5;
    text-size-adjust: 100%;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }

  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }

  html,
  body {
    margin: 0;
    min-height: 100%;
  }

  body {
    overflow-x: hidden;
  }

  h1,
  h2,
  h3,
  h4,
  h5,
  h6,
  p,
  figure,
  blockquote,
  dl,
  dd {
    margin: 0;
  }

  ul,
  ol {
    margin: 0;
    padding: 0;
  }

  img,
  picture,
  video,
  canvas,
  svg {
    display: block;
    max-width: 100%;
  }

  input,
  button,
  textarea,
  select {
    font: inherit;
  }

  a {
    color: inherit;
  }
`;

type RecordBase = {
	id: string;
	created?: string;
};

export type SiteRecord = RecordBase & {
	name: string;
	host?: string;
	head?: string;
	foot?: string;
	preview?: string;
};

type PageRecord = RecordBase & {
	name: string;
	slug: string;
	parent: string;
	page_type: string;
	site: string;
	index?: number;
	compiled_html?: string;
	compiled_html_hash?: string;
};

type PageTypeRecord = RecordBase & {
	name: string;
	head?: string;
	foot?: string;
	site: string;
};

type SymbolRecord = RecordBase & {
	dependencies?: Dependencies;
	name?: string;
	html: string;
	css: string;
	js: string;
	site: string;
	compiled_js?: string;
	compiled_js_hash?: string;
};

type FieldRecord = RecordBase & {
	key?: string;
	label?: string;
	type: string;
	config?: Record<string, unknown> | null;
	parent?: string;
	index?: number;
	site?: string;
	symbol?: string;
	page_type?: string;
};

type EntryRecord = RecordBase & {
	locale?: string;
	value: unknown;
	field: string;
	parent?: string;
	index?: number;
	page?: string;
	section?: string;
};

type PageSectionRecord = RecordBase & {
	page: string;
	symbol: string;
	index?: number;
};

type PageTypeSectionRecord = RecordBase & {
	page_type: string;
	symbol: string;
	index?: number;
	zone: "header" | "body" | "footer";
};

type SectionRecord = PageSectionRecord | PageTypeSectionRecord;

type UploadRecord = RecordBase & {
	file: string;
	site: string;
};

type SiteGraph = {
	site: SiteRecord;
	pages: PageRecord[];
	pageTypes: PageTypeRecord[];
	symbols: SymbolRecord[];
	uploads: UploadRecord[];
	siteFields: FieldRecord[];
	symbolFields: FieldRecord[];
	pageTypeFields: FieldRecord[];
	siteEntries: EntryRecord[];
	symbolEntries: EntryRecord[];
	pageEntries: EntryRecord[];
	pageSections: PageSectionRecord[];
	pageSectionEntries: EntryRecord[];
	pageTypeSections: PageTypeSectionRecord[];
	pageTypeSectionEntries: EntryRecord[];
	pageTypeEntries: EntryRecord[];
};

type ComponentInput = {
	dependencies?: Dependencies;
	filename: string;
	blockName: string;
	html: string;
	js: string;
	css: string;
	data: Record<string, unknown>;
	wrapper_start?: string;
	wrapper_end?: string;
};

type CompileHead = {
	code: string;
	data: Record<string, unknown>;
};

type PublishArtifactSummary = {
	pageCount: number;
	symbolCount: number;
	pagesCompiled: number;
	pagesSkipped: number;
	symbolsCompiled: number;
	symbolsSkipped: number;
};

// Actual shipped compiler code participates in invalidation, including upgrades
// that don't change authored content. Separate producers cannot share output.
const require = createRequire(import.meta.url);
function dependencyVersion(name: string): string {
	let directory = path.dirname(require.resolve(name === "@tiptap/pm" ? "@tiptap/pm/model" : name));
	while (true) {
		try {
			const metadata = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
			if (metadata.name === name && typeof metadata.version === "string") return metadata.version;
		} catch { /* Keep walking through package entry subdirectories. */ }
		const parent = path.dirname(directory);
		if (parent === directory) throw new Error(`Cannot identify renderer dependency ${name}.`);
		directory = parent;
	}
}
const rendererDependencies = ["quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync", "domino", "markdown-it", "postcss", "postcss-nested",
	...Object.keys(JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).dependencies)
		.filter((name) => name.startsWith("@tiptap/"))].sort();
const COMPILER_PROFILE = ["mcp-publish-v1", svelteCompiler.VERSION, esbuild.version, PRIMO_BASELINE_CSS,
	rendererDependencies.map((name) => [name, dependencyVersion(name)]),
	createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url)))
		.update(readFileSync(new URL("./publish-rich-text.js", import.meta.url)))
		.update(readFileSync(new URL("./publish-rich-text-extensions.js", import.meta.url)))
		.update(readFileSync(new URL("./publish-dependencies.js", import.meta.url)))
		.update(readFileSync(new URL("./publish-isolate.js", import.meta.url)))
		.update(readFileSync(new URL("./publish-cache.js", import.meta.url))).digest("hex")];
function inputHash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify([COMPILER_PROFILE, value])).digest("hex");
}

type SymbolArtifact = { symbolId: string; hash: string; version: string; js?: string };
type PageArtifact = { pageId: string; hash: string; html?: string; isHomepage: boolean };

const cssCache = new Map<string, string>();
const markdown = new MarkdownIt({
	html: true,
	linkify: true,
	typographer: true
});

export async function compileAndUploadPublishArtifacts(
	apiUrl: string,
	token: string,
	site: SiteRecord
): Promise<PublishArtifactSummary> {
	const graph = await fetchSiteGraph(apiUrl, token, site);
	// Fail before uploading any artifacts, including unused/nested references.
	for (const field of [...graph.siteFields, ...graph.symbolFields, ...graph.pageTypeFields]) {
		if (field.type === "site-field") resolveSiteField(graph, field);
	}
	const richTextFields = new Set([...graph.siteFields, ...graph.symbolFields, ...graph.pageTypeFields]
		.filter((field) => field.type === "rich-text").map((field) => field.id));
	for (const entry of [...graph.siteEntries, ...graph.symbolEntries, ...graph.pageEntries,
		...graph.pageSectionEntries, ...graph.pageTypeSectionEntries, ...graph.pageTypeEntries]) {
		if (!richTextFields.has(entry.field)) continue;
		const value = normalizeEntryValue(entry.value);
		if (typeof value !== "string") {
			const content = value && typeof value === "object" ? (value as { content?: unknown }).content : undefined;
			if (content != null && !Array.isArray(content)) {
				throw new Error(`Invalid rich-text entry ${entry.id}: content must be an array`);
			}
			try { renderRichText(value); }
			catch (error) { throw new Error(`Invalid rich-text entry ${entry.id}: ${String(error)}`); }
		}
	}
	// Site aliases can form cycles even when no block directly references them.
	contentFor(graph, { kind: "site", entity: graph.site });
    for (const page of graph.pages) {
        contentFor(graph, { kind: "site", entity: graph.site }, { page });
        contentFor(graph, { kind: "page", entity: page }, { page });
    }
	const dependencies = await prepareDependencies(apiUrl, site.id, graph.symbols);
	for (const symbol of graph.symbols) symbol.dependencies = dependencies.get(symbol.id);
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "primo-mcp-publish-"));

	try {
		const symbolArtifacts = await compileSymbols(graph, tempDir);
		const pageArtifacts = await compilePages(graph, tempDir, symbolVersions(symbolArtifacts));
		const changedSymbols = symbolArtifacts.filter((artifact) => artifact.js !== undefined);
		await Promise.all(
			changedSymbols.map((artifact) =>
				uploadTextFileField(apiUrl, token, "site_symbols", artifact.symbolId, "compiled_js", artifact.js!, scriptFileName(artifact.hash, artifact.version), "text/javascript",
					typeof graph.symbols.find((symbol) => symbol.id === artifact.symbolId)?.compiled_js_hash === "string" ? { compiled_js_hash: artifact.hash } : {})
			)
		);

		const changedPages = pageArtifacts.filter((artifact) => artifact.html !== undefined);
		await Promise.all(
			changedPages.map((artifact) =>
				uploadTextFileField(apiUrl, token, "pages", artifact.pageId, "compiled_html", artifact.html!, pageFileName(artifact.hash), "text/html",
					typeof graph.pages.find((page) => page.id === artifact.pageId)?.compiled_html_hash === "string" ? { compiled_html_hash: artifact.hash } : {})
			)
		);

		const homepage = changedPages.find((artifact) => artifact.isHomepage);
		if (homepage) {
			await uploadTextFileField(apiUrl, token, "sites", site.id, "preview", homepage.html!, pageFileName(homepage.hash), "text/html");
		}

		return {
			pageCount: pageArtifacts.length,
			symbolCount: symbolArtifacts.length,
			pagesCompiled: changedPages.length,
			pagesSkipped: pageArtifacts.length - changedPages.length,
			symbolsCompiled: changedSymbols.length,
			symbolsSkipped: symbolArtifacts.length - changedSymbols.length
		};
	} finally {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
}

async function fetchSiteGraph(apiUrl: string, token: string, site: SiteRecord): Promise<SiteGraph> {
	const [
		pages,
		pageTypes,
		symbols,
		uploads,
		siteFields,
		symbolFields,
		pageTypeFields,
		siteEntries,
		symbolEntries,
		pageEntries,
		pageSections,
		pageSectionEntries,
		pageTypeSections,
		pageTypeSectionEntries,
		pageTypeEntries
	] = await Promise.all([
		fetchAll<PageRecord>(apiUrl, token, "pages", `site="${site.id}"`, "+index"),
		fetchAll<PageTypeRecord>(apiUrl, token, "page_types", `site="${site.id}"`, "+created"),
		fetchAll<SymbolRecord>(apiUrl, token, "site_symbols", `site="${site.id}"`),
		fetchAll<UploadRecord>(apiUrl, token, "site_uploads", `site="${site.id}"`),
		fetchAll<FieldRecord>(apiUrl, token, "site_fields", `site="${site.id}"`, "+index"),
		fetchAll<FieldRecord>(apiUrl, token, "site_symbol_fields", `symbol.site="${site.id}"`, "+index"),
		fetchAll<FieldRecord>(apiUrl, token, "page_type_fields", `page_type.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "site_entries", `field.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "site_symbol_entries", `field.symbol.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "page_entries", `page.site="${site.id}"`, "+index"),
		fetchAll<PageSectionRecord>(apiUrl, token, "page_sections", `page.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "page_section_entries", `section.page.site="${site.id}"`, "+index"),
		fetchAll<PageTypeSectionRecord>(apiUrl, token, "page_type_sections", `page_type.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "page_type_section_entries", `section.page_type.site="${site.id}"`, "+index"),
		fetchAll<EntryRecord>(apiUrl, token, "page_type_entries", `field.page_type.site="${site.id}"`, "+index")
	]);

	return {
		site,
		pages,
		pageTypes,
		symbols,
		uploads,
		siteFields,
		symbolFields,
		pageTypeFields,
		siteEntries,
		symbolEntries,
		pageEntries,
		pageSections,
		pageSectionEntries,
		pageTypeSections,
		pageTypeSectionEntries,
		pageTypeEntries
	};
}

async function fetchAll<T>(
	apiUrl: string,
	token: string,
	collection: string,
	filter: string,
	sort = ""
): Promise<T[]> {
	const perPage = 500;
	const items: T[] = [];

	for (let page = 1; ; page++) {
		const params = new URLSearchParams({
			filter,
			perPage: String(perPage),
			page: String(page)
		});
		if (sort) params.set("sort", sort);

		const response = await fetch(`${apiUrl}/api/collections/${collection}/records?${params.toString()}`, {
			headers: {
				Authorization: token
			}
		});
		if (!response.ok) {
			const body = await response.text().catch(() => "");
			throw new Error(`Failed to fetch ${collection} (HTTP ${response.status}): ${body || "no body"}`);
		}

		const result = (await response.json()) as { items?: T[]; totalPages?: number };
		items.push(...(result.items ?? []));
		if (page >= (result.totalPages ?? 1)) break;
	}

	return items;
}

function dependencyFingerprint(symbol: SymbolRecord) {
	return Array.from(symbol.dependencies ?? [], ([id, dep]) => [id, dep.fingerprint]);
}

async function compileSymbols(graph: SiteGraph, tempDir: string): Promise<SymbolArtifact[]> {
	const artifacts: SymbolArtifact[] = [];

	for (const symbol of graph.symbols) {
		if (!symbol.js) continue;

		const processedCss = await processCss(symbol.css || "");
		const symbolFields = graph.symbolFields.filter((field) => field.symbol === symbol.id);
		const hash = inputHash({ html: symbol.html, js: symbol.js, css: processedCss,
			dependencies: dependencyFingerprint(symbol),
			fieldKeys: symbolFields.map((field) => field.key).filter(Boolean) });
		const version = cachedScriptVersion(symbol.compiled_js, symbol.compiled_js_hash, hash);
		if (version) {
			artifacts.push({ symbolId: symbol.id, hash, version });
			continue;
		}
		const symbolContent = contentFor(graph, { kind: "symbol", entity: symbol })["en"] ?? {};
		const genericData = Object.fromEntries(
			symbolFields
				.map((field) => field.key)
				.filter((key): key is string => !!key)
				.map((key) => [key, symbolContent[key] ?? ""])
		);

		const js = await compileClientBundle(
			{
				filename: `symbol-${symbol.id}.svelte`,
				blockName: symbol.name || symbol.id,
				dependencies: symbol.dependencies,
				html: symbol.html,
				js: symbol.js,
				css: processedCss,
				data: genericData
			},
			tempDir
		);

		artifacts.push({ symbolId: symbol.id, hash, version: createHash("sha256").update(js).digest("hex"), js });
	}

	return artifacts;
}

// Version imports by the exact uploaded bytes so cached client code cannot
// hydrate new server markup with obsolete Svelte CSS class names.
function symbolVersions(artifacts: SymbolArtifact[]): Map<string, string> {
	return new Map(artifacts.map(({ symbolId, version }) => [symbolId, version]));
}

async function compilePages(graph: SiteGraph, tempDir: string, versions: Map<string, string>): Promise<PageArtifact[]> {
	const artifacts: PageArtifact[] = [];
	const homepageId = graph.pages.find((page) => !page.parent)?.id;

	for (const page of graph.pages) {
		const pageType = graph.pageTypes.find((candidate) => candidate.id === page.page_type);
		if (!pageType) {
			throw new Error(`Page "${page.name || page.id}" references missing page type ${page.page_type}.`);
		}

		const headerSections = graph.pageTypeSections
			.filter((section) => section.page_type === pageType.id && section.zone === "header")
			.sort(sortByIndex);
		const bodySections = graph.pageSections
			.filter((section) => section.page === page.id)
			.sort(sortByIndex);
		const footerSections = graph.pageTypeSections
			.filter((section) => section.page_type === pageType.id && section.zone === "footer")
			.sort(sortByIndex);
		const sections = deduplicateById([...headerSections, ...bodySections, ...footerSections]);

		const siteData = {
			...(contentFor(graph, { kind: "site", entity: graph.site }, { page })["en"] ?? {}),
			...(contentFor(graph, { kind: "page", entity: page }, { page })["en"] ?? {})
		};

		const hash = inputHash({
			page: { id: page.id, name: page.name, slug: page.slug, parent: page.parent, page_type: page.page_type },
			head: [graph.site.head ?? "", pageType.head ?? ""], foot: graph.site.foot ?? "", data: siteData,
			sections: await Promise.all(sections.map(async (section) => {
				const symbol = graph.symbols.find((candidate) => candidate.id === section.symbol);
				return { id: section.id, symbol: section.symbol, zone: "zone" in section ? section.zone : "body",
					data: contentFor(graph, sectionKind(section), { page })["en"] ?? {},
					// Include every source, even blocks without client-side JavaScript.
					source: symbol ? { html: symbol.html, js: symbol.js, css: await processCss(symbol.css || "") } : null,
					dependencies: symbol && dependencyFingerprint(symbol),
					version: versions.get(section.symbol) ?? null };
			}))
		});
		if (page.compiled_html_hash === hash && pageFileMatches(page.compiled_html, hash) &&
			(page.id !== homepageId || pageFileMatches(graph.site.preview, hash))) {
			artifacts.push({ pageId: page.id, hash, isHomepage: page.id === homepageId });
			continue;
		}

		const head = {
			code: `<style data-primo-baseline>${PRIMO_BASELINE_CSS}</style>${graph.site.head ?? ""}${pageType.head ?? ""}`,
			data: siteData
		};
		const pageHead = await compileServerBundle([], head, tempDir);
		const emptyHead = { code: "", data: siteData };
		const headerResult = await compileSectionGroup(graph, headerSections, page, emptyHead, tempDir);
		const bodyResult = await compileSectionGroup(graph, bodySections, page, emptyHead, tempDir);
		const footerResult = await compileSectionGroup(graph, footerSections, page, emptyHead, tempDir);

		const bodyContent =
			(headerResult.body ? `<header>${headerResult.body}</header>` : "") +
			`<main>${bodyResult.body || ""}</main>` +
			(footerResult.body ? `<footer>${footerResult.body}</footer>` : "");

		const symbolsWithJs = deduplicateById(
			sections
				.map((section) => graph.symbols.find((symbol) => symbol.id === section.symbol))
				.filter((symbol): symbol is SymbolRecord => !!symbol && !!symbol.js)
		);
		const hydrationScript = symbolsWithJs.length > 0
			? `<script type="module">${buildHydrationScript(graph, sections, page, symbolsWithJs, versions)}</script>`
			: "";

		const html =
			`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="generator" content="Primo" />` +
			pageHead.head +
			(headerResult.head || "") +
			(bodyResult.head || "") +
			(footerResult.head || "") +
			`</head><body id="page">` +
			bodyContent +
			hydrationScript +
			(graph.site.foot ?? "") +
			`</body></html>`;

		artifacts.push({
			pageId: page.id,
			hash,
			html,
			isHomepage: page.id === homepageId
		});
	}

	return artifacts;
}

async function compileSectionGroup(
	graph: SiteGraph,
	sections: SectionRecord[],
	page: PageRecord,
	head: CompileHead,
	tempDir: string
): Promise<{ body: string; head: string }> {
	const components: ComponentInput[] = [];

	for (const section of sections) {
		const symbol = graph.symbols.find((candidate) => candidate.id === section.symbol);
		if (!symbol) continue;

		const data = contentFor(graph, sectionKind(section), { page })["en"] ?? {};
		components.push({
			filename: `symbol-${symbol.id}.svelte`,
			blockName: symbol.name || symbol.id,
			dependencies: symbol.dependencies,
			html: symbol.html,
			js: symbol.js,
			css: await processCss(symbol.css || ""),
			data,
			wrapper_start: `<div data-section="${escapeAttribute(section.id)}" id="section-${escapeAttribute(section.id)}" data-symbol="${escapeAttribute(symbol.id)}">`,
			wrapper_end: "</div>"
		});
	}

	if (components.length === 0) return { body: "", head: "" };

	return compileServerBundle(components, head, tempDir);
}

function buildHydrationScript(
	graph: SiteGraph,
	sections: SectionRecord[],
	page: PageRecord,
	symbols: SymbolRecord[],
	versions: Map<string, string>
): string {
	return symbols
		.map((symbol) => {
			const sectionHydration = sections
				.filter((section) => section.symbol === symbol.id)
				.map((section) => {
					const data = contentFor(graph, sectionKind(section), { page })["en"] ?? {};
					return `hydrate(App, { target: document.querySelector('#section-${cssStringEscape(section.id)}'), props: ${safeJson(data)} });`;
				})
				.join("");

			const version = versions.get(symbol.id);
			if (!version) throw new Error(`Missing compiled script for symbol ${symbol.id}.`);
			return `import('/_symbols/${jsStringEscape(symbol.id)}.js?v=${version}').then(({ default: App, hydrate }) => {${sectionHydration}}).catch(e => console.error(e));`;
		})
		.join("");
}

async function compileClientBundle(component: ComponentInput, tempDir: string): Promise<string> {
	return bundleVirtualProject({
		files: new Map([
			["./entry.js", `export { default } from './${component.filename}';\nexport { hydrate } from 'svelte';`],
			[`./${component.filename}`, componentSource(component)]
		]),
		blockNames: new Map([[`./${component.filename}`, component.blockName]]),
		svelteOptions: {
			generate: "client",
			css: "external",
			runes: true
		},
		platform: "browser",
		dependencies: component.dependencies,
		tempDir
	});
}

// Each remote section gets its own bundle and guest. Never pass sibling
// components, page head data or other sections' props into that guest.
async function renderRemoteSection(component: ComponentInput, tempDir: string) {
	const filename = "./" + component.filename;
	try {
		const code = await bundleVirtualProject({
			files: new Map([
				["./entry.js", `export { default } from '${filename}'; export { render } from 'svelte/server';`],
				[filename, componentSource(component)]
			]),
			blockNames: new Map([[filename, component.blockName]]),
			svelteOptions: { generate: "server", css: "injected", runes: true },
			platform: "node",
			dependencies: component.dependencies,
			tempDir
		});
		return await isolatedRender(code, component.data);
	} catch (error) {
		const imports = Array.from(component.dependencies!.keys()).join(", ");
		throw new Error(`Isolated rendering failed for "${component.blockName}" (${imports}): ${String(error)}. For browser-only libraries use import() inside onMount or publish from the editor.`, { cause: error });
	}
}

async function compileServerBundle(
	components: ComponentInput[],
	head: CompileHead,
	tempDir: string
): Promise<{ body: string; head: string }> {
	const files = new Map<string, string>();
	const svelteFilenames = new Map<string, string>();
	const blockNames = new Map<string, string>();
	const exports = ["export { default } from './App.svelte';"];
	files.set("./App.svelte", appWrapperSource([], head));
	components.forEach((component, index) => {
		if (component.dependencies?.size) return;
		const virtualPath = `./section-${index}.svelte`;
		exports.push(`export { default as component_${index} } from '${virtualPath}';`);
		files.set(virtualPath, componentSource(component));
		svelteFilenames.set(virtualPath, `./${component.filename}`);
		blockNames.set(virtualPath, component.blockName);
	});
	files.set("./entry.js", exports.join("\n"));

	const code = await bundleVirtualProject({
		files,
		svelteFilenames,
		blockNames,
		svelteOptions: {
			generate: "server",
			css: "injected",
			runes: true
		},
		platform: "node",
		tempDir
	});

	const bundlePath = path.join(tempDir, `server-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
	await fs.writeFile(bundlePath, code);
	const module = (await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)) as { default: unknown };

	// Each section is hydrated independently. Render the same component as an
	// independent server root so hydration retains its DOM and content.
	const renderComponent = render as (component: unknown, options: { props: Record<string, unknown> }) => { body: string; head: string };
	const result = renderComponent(module.default, { props: { head_props: head.data } });
	let body = "";
	let renderedHead = result.head;
	for (const [index, component] of components.entries()) {
		const rendered = component.dependencies?.size
			? await renderRemoteSection(component, tempDir)
			: renderComponent((module as unknown as Record<string, unknown>)[`component_${index}`], { props: component.data });
		body += (component.wrapper_start ?? "") + rendered.body + (component.wrapper_end ?? "");
		renderedHead += rendered.head;
	}
	return { body, head: renderedHead };
}

const VERSIONED_NPM_PACKAGE = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*@/;

function pinnedNpmImportError(versionAndSubpath: string): string | undefined {
	const [version = "", ...subpath] = versionAndSubpath.split("/");
	if (!isExactVersion(version)) {
		return "Use an exact version such as package@1.2.3 or @scope/package@1.2.3.";
	}
	if (subpath.some((part) => part === "." || part === ".." || !/^[a-zA-Z0-9._@+~-]+$/.test(part))) {
		return "Use a package subpath with nonempty segments made of letters, numbers, or . _ @ + ~ -, excluding . and .. segments.";
	}
	return undefined;
}

function deferredImportError(message: string): esbuild.OnResolveResult {
	const source = `throw new Error(${JSON.stringify(message)});`;
	return { path: `data:text/javascript,${encodeURIComponent(source)}`, external: true };
}

// Exported for scripts/test-svelte-resolution.mjs. `packageRoot` overrides the
// resolve base so the test can poison esbuild's walk-up path and prove svelte
// still resolves through SVELTE_PACKAGE_DIR; production callers never pass it.
export async function bundleVirtualProject({
	files,
	svelteFilenames,
	blockNames,
	svelteOptions,
	platform,
	tempDir,
	dependencies,
	packageRoot = PACKAGE_ROOT
}: {
	files: Map<string, string>;
	svelteFilenames?: Map<string, string>;
	blockNames?: Map<string, string>;
	svelteOptions: Record<string, unknown>;
	platform: "browser" | "node";
	tempDir: string;
	dependencies?: Dependencies;
	packageRoot?: string;
}): Promise<string> {
	const isolated = platform === "node" && Boolean(dependencies?.size);
	const result = await esbuild.build({
		entryPoints: ["./entry.js"],
		bundle: true,
		format: isolated ? "iife" : "esm",
		globalName: isolated ? "page" : undefined,
		platform,
		absWorkingDir: packageRoot,
		write: false,
		outdir: tempDir,
		logLevel: "silent",
		plugins: [
			{
				name: "primo-mcp-virtual-svelte",
				setup(build) {
					if (dependencies?.size) {
						build.onResolve({ filter: /.*/, namespace: "primo-virtual" }, args => {
							if (args.kind === "import-statement" && blockNames?.has(args.importer) && dependencies.has(args.path)) {
								return { path: args.path, namespace: "primo-cdn" };
							}
							return undefined;
						});
						build.onLoad({ filter: /.*/, namespace: "primo-cdn" }, args => ({
							contents: dependencies.get(args.path)![platform], loader: "js"
						}));
						build.onResolve({ filter: /.*/, namespace: "primo-cdn" }, () => ({
							errors: [{ text: "Unexpected external import in bundled CDN module." }]
						}));
					}
					if (platform === "node") {
						build.onResolve({ filter: /^https?:\/\//i, namespace: "primo-virtual" }, (args) => {
							const block = blockNames?.get(args.importer);
							if (!block) return undefined;
							const message = `Block ${JSON.stringify(block)} imports ${JSON.stringify(args.path)}. The CLI cannot load URL imports while rendering pages. Publish from the Primo editor to use this import.`;
							if (args.kind === "import-statement") return { errors: [{ text: message }] };
							if (args.kind === "dynamic-import") {
								// Keep browser-only event handlers and onMount imports lazy during SSR.
								return deferredImportError(message);
							}
							return undefined;
						});
					}

					build.onResolve({ filter: VERSIONED_NPM_PACKAGE, namespace: "primo-virtual" }, (args) => {
						const block = blockNames?.get(args.importer);
						const packagePrefix = VERSIONED_NPM_PACKAGE.exec(args.path)?.[0];
						if (!block || !packagePrefix) return undefined;
						const context = `Block ${JSON.stringify(block)} imports ${JSON.stringify(args.path)}.`;
						const validationError = pinnedNpmImportError(args.path.slice(packagePrefix.length));
						if (validationError) return { errors: [{ text: `${context} ${validationError}` }] };
						const browserOnly = `${context} Pinned npm imports are browser-only. Load the package with import() inside onMount.`;
						if (args.kind !== "dynamic-import") return { errors: [{ text: browserOnly }] };
						if (platform === "node") return deferredImportError(browserOnly);
						// Match the editor's npm CDN without loading the package in the compiler.
						return { path: `https://esm.sh/${args.path}`, external: true };
					});

					// Re-resolve svelte and its subpaths (svelte/server, svelte/internal/client)
					// from SVELTE_PACKAGE_DIR instead of PACKAGE_ROOT. Going through
					// build.resolve — rather than require.resolve — keeps esbuild's export-map
					// condition handling, so the client build still gets the "browser" entry
					// and the server build the node entry. The pluginData flag stops the
					// nested resolution from re-entering this hook.
					build.onResolve({ filter: /^svelte(\/|$)/ }, (args) => {
						if (args.pluginData?.primoSvelteRedirect) return undefined;
						return build.resolve(args.path, {
							kind: args.kind,
							resolveDir: SVELTE_PACKAGE_DIR,
							pluginData: { primoSvelteRedirect: true }
						});
					});

					build.onResolve({ filter: /.*/ }, (args) => {
						const resolved = resolveVirtualPath(args.path, args.importer);
						if (files.has(resolved)) {
							return { path: resolved, namespace: "primo-virtual" };
						}
						// Any other bare import falls through to esbuild's native resolution.
						return undefined;
					});

					build.onLoad({ filter: /.*/, namespace: "primo-virtual" }, (args) => {
						const source = files.get(args.path);
						if (source === undefined) return undefined;

						if (args.path.endsWith(".svelte")) {
							// Symbol identity must match in server and client builds, including
							// head IDs and CSS scopes across independently rendered sections.
							const compiled = compile(source, {
								...svelteOptions,
								filename: svelteFilenames?.get(args.path) ?? args.path,
								cssHash: ({ filename, css, hash }) => `svelte-${hash(filename + css)}`
							});
							return {
								contents: compiled.js.code,
								loader: "js",
								resolveDir: packageRoot
							};
						}

						return {
							contents: source,
							loader: "js",
							resolveDir: packageRoot
						};
					});
				}
			}
		]
	}).catch((error: esbuild.BuildFailure) => {
		const missingImports = error.errors?.flatMap(({ text, location }) => {
			const prefix = "primo-virtual:";
			if (!location?.file.startsWith(prefix)) return [];
			const block = blockNames?.get(location.file.slice(prefix.length));
			const specifier = /^Could not resolve "([^./#][^":]*)"$/.exec(text)?.[1];
			if (!block || !specifier) return [];
			return [`Block ${JSON.stringify(block)} imports ${JSON.stringify(specifier)}, which the CLI could not resolve. For packages available through the Primo editor, publish from the editor.`];
		});
		if (!missingImports?.length) throw error;
		throw new Error([...new Set(missingImports), error.message].join("\n"), { cause: error });
	});

	const output = result.outputFiles?.[0]?.text;
	if (!output) {
		throw new Error("Svelte bundle did not produce JavaScript output.");
	}
	return output;
}

function componentSource(component: ComponentInput): string {
	const fieldKeys = Object.keys(component.data).filter(Boolean);
	const userDeclaresProps = component.js && (component.js.includes("$props()") || component.js.includes("$props("));

	return `${component.html}
<script>
${userDeclaresProps ? "" : `let { ${fieldKeys.join(", ")} } = $props();`}
${component.js || ""}
</script>
${component.css ? `<style>${component.css}</style>` : ""}`;
}

function appWrapperSource(components: ComponentInput[], head: CompileHead): string {
	const headKeys = Object.keys(head.data).filter(Boolean);
	const imports = components.map((_, index) => `import Component_${index} from './Component_${index}.svelte';`).join("\n");
	const propDeclarations = components.map((_, index) => `let { component_${index}_props = {} } = props;`).join("\n");
	const headDeclarations = headKeys.map((key) => `let ${key} = head_props['${key}'];`).join("\n");
	const renders = components
		.map((component, index) => `${component.wrapper_start ?? ""}<Component_${index} {...component_${index}_props} />${component.wrapper_end ?? ""}`)
		.join("\n");

	return `<svelte:head>
${head.code}
</svelte:head>
<script>
let props = $props();
${imports}
${propDeclarations}
let { head_props = {} } = props;
${headDeclarations}
</script>
${renders}`;
}

function resolveVirtualPath(importPath: string, importer: string): string {
	if (!importPath.startsWith(".")) return importPath;
	const base = importer ? path.posix.dirname(importer) : ".";
	const normalized = path.posix.normalize(path.posix.join(base, importPath));
	return normalized.startsWith(".") ? normalized : `./${normalized}`;
}

function contentFor(
	graph: SiteGraph,
	target:
		| { kind: "site"; entity: SiteRecord }
		| { kind: "symbol"; entity: SymbolRecord }
		| { kind: "page"; entity: PageRecord }
		| { kind: "page_section"; entity: PageSectionRecord }
		| { kind: "page_type_section"; entity: PageTypeSectionRecord }
		| { kind: "page_type"; entity: PageTypeRecord },
	options: { page?: PageRecord; siteFieldPath?: Set<string> } = {}
): Record<string, Record<string, unknown>> {
	const fields = fieldsFor(graph, target);
	const entries = entriesFor(graph, target);
	return buildContent(graph, target, fields, entries, options);
}

// Test-only seam: lets scripts drive the pure content-building logic against a
// hand-built graph without a live API. Not part of the public tool surface.
export function __test_buildSiteContent(graph: SiteGraph, options: { page?: PageRecord; siteFieldPath?: Set<string> } = {}): Record<string, Record<string, unknown>> {
	return contentFor(graph, { kind: "site", entity: graph.site }, options);
}

export async function __test_compilePages(graph: SiteGraph, tempDir: string) {
	const artifacts = await compileSymbols(graph, tempDir);
	return compilePages(graph, tempDir, symbolVersions(artifacts));
}

// Keys are the portable export format; IDs remain valid for existing sites.
// Resolve only roots in this site, with IDs taking precedence over key collisions.
function resolveSiteField(graph: SiteGraph, field: FieldRecord): FieldRecord & { key: string } {
	const reference = stringFromConfig(field, "field");
	const roots = graph.siteFields.filter((candidate) => candidate.site === graph.site.id && !candidate.parent);
	const byId = roots.find((candidate) => candidate.id === reference);
	const byKey = roots.filter((candidate) => candidate.key === reference);
	const resolved = byId ?? (byKey.length === 1 ? byKey[0] : undefined);
	if (reference && resolved?.key) return resolved as FieldRecord & { key: string };
	const owner = field.symbol ? `block "${graph.symbols.find((symbol) => symbol.id === field.symbol)?.name || field.symbol}"` : field.page_type ? `page type "${field.page_type}"` : `site "${graph.site.name}"`;
	throw new Error(`Unresolved or ambiguous site-field reference ${JSON.stringify(reference || "")} in ${owner}, field "${field.key || field.id}" (${field.id}). Set config.field to the ID or unique key of a top-level field in site "${graph.site.name}" (${graph.site.id}); check site/fields.yaml.`);
}

function buildContent(
	graph: SiteGraph,
	target:
		| { kind: "site"; entity: SiteRecord }
		| { kind: "symbol"; entity: SymbolRecord }
		| { kind: "page"; entity: PageRecord }
		| { kind: "page_section"; entity: PageSectionRecord }
		| { kind: "page_type_section"; entity: PageTypeSectionRecord }
		| { kind: "page_type"; entity: PageTypeRecord },
	fields: FieldRecord[],
	entries: EntryRecord[],
	options: { page?: PageRecord; parentField?: FieldRecord; parentEntry?: EntryRecord; rootField?: FieldRecord; siteFieldPath?: Set<string> } = {}
): Record<string, Record<string, unknown>> {
	// Preserve the viewed page when following references to other pages.
	const currentPage = options.page;
	const content: Record<string, Record<string, unknown>> = {};
	const filteredFields = fields
		.filter((field) => (options.parentField ? field.parent === options.parentField.id : options.rootField ? field.id === options.rootField.id : !field.parent))
		.filter((field) => !!field.key)
		.sort(sortByIndex);

	for (const field of filteredFields) {
		if (!field.key) continue;
		const fieldEntries = resolveEntries(entries, field, target, options.parentEntry);

		if (field.type === "page-field") {
			const sourceFieldId = stringFromConfig(field, "field");
			const sourceField = sourceFieldId ? graph.pageTypeFields.find((candidate) => candidate.id === sourceFieldId) : undefined;
			if (!sourceField?.key) continue;

			const sourcePage = options.page ?? (target.kind === "page_section" ? graph.pages.find((page) => page.id === target.entity.page) : undefined);
			if (!sourcePage) continue;

			const sourceTarget = { kind: "page" as const, entity: sourcePage };
			const sourceContent = buildContent(graph, sourceTarget, fieldsFor(graph, sourceTarget), entriesFor(graph, sourceTarget),
				{ page: currentPage, rootField: sourceField, siteFieldPath: options.siteFieldPath });
			if (!content.en) content.en = {};
			content.en[field.key] = sourceContent.en?.[sourceField.key] ?? getEmptyValue(sourceField);
			continue;
		}

		if (field.type === "site-field") {
			const sourceField = resolveSiteField(graph, field);
			const visited = options.siteFieldPath ?? new Set<string>();
			if (visited.has(field.id)) throw new Error(`Cyclic site-field reference at ${field.key} (${field.id}).`);
			const sourceContent = buildContent(graph, { kind: "site", entity: graph.site },
				graph.siteFields, graph.siteEntries, { page: currentPage, rootField: sourceField,
					siteFieldPath: new Set([...visited, field.id]) });
			if (!content.en) content.en = {};
			content.en[field.key] = sourceContent.en?.[sourceField.key];
			continue;
		}

		if (field.type === "group") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = getEmptyValue(field) ?? {};
				continue;
			}

			const nested = buildContent(graph, target, fields, entries, { ...options, parentField: field, parentEntry: entry });
			content.en[field.key] = nested.en ?? {};
			continue;
		}

		if (field.type === "repeater") {
			if (!content.en) content.en = {};
			content.en[field.key] = [];
			for (const entry of fieldEntries) {
				const nested = buildContent(graph, target, fields, entries, { ...options, parentField: field, parentEntry: entry });
				(content.en[field.key] as unknown[]).push(nested[entry.locale || "en"] ?? {});
			}
			continue;
		}

		if (field.type === "markdown") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = getEmptyValue(field);
				continue;
			}
			const value = normalizeEntryValue(entry.value);
			localeContent(content, entry.locale || "en")[field.key] = typeof value === "string" ? markdown.render(value) : "";
			continue;
		}

		if (field.type === "rich-text") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = "";
				continue;
			}
			const value = normalizeEntryValue(entry.value);
			localeContent(content, entry.locale || "en")[field.key] = typeof value === "string" ? markdown.render(value) : renderRichText(value);
			continue;
		}

		if (field.type === "image") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = getEmptyValue(field);
				continue;
			}
			const value = normalizeEntryValue(entry.value);
			if (!value || typeof value !== "object") {
				localeContent(content, entry.locale || "en")[field.key] = getEmptyValue(field);
				continue;
			}
			const image = value as Record<string, unknown>;
			const uploadId = typeof image.upload === "string" ? image.upload : "";
			const upload = uploadId ? graph.uploads.find((candidate) => candidate.id === uploadId) : undefined;
			const url = typeof image.url === "string" && image.url ? image.url : upload ? `/_uploads/${upload.file}` : "";
			const focal_point = getImageFocalPoint(image);
			localeContent(content, entry.locale || "en")[field.key] = {
				alt: typeof image.alt === "string" ? image.alt : "",
				url,
				width: image.width,
				height: image.height,
				focal_point,
				position: getImagePosition(focal_point)
			};
			continue;
		}

		if (field.type === "page") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = getEmptyValue(field);
				continue;
			}
			const pageId = normalizeEntryValue(entry.value);
			const page = typeof pageId === "string" ? graph.pages.find((candidate) => candidate.id === pageId) : undefined;
			if (!page) continue;
			const pageContent = contentFor(graph, { kind: "page", entity: page }, { page: currentPage, siteFieldPath: options.siteFieldPath });
			localeContent(content, entry.locale || "en")[field.key] = {
				...(pageContent[entry.locale || "en"] ?? {}),
				_meta: pageMeta(graph, page)
			};
			continue;
		}

		if (field.type === "page-list") {
			const pageTypeId = stringFromConfig(field, "page_type");
			if (!pageTypeId) continue;
			const pages = graph.pages.filter((page) => page.page_type === pageTypeId).sort(sortByIndex);
			if (!content.en) content.en = {};
			content.en[field.key] = pages.map((page) => ({
				...(contentFor(graph, { kind: "page", entity: page }, { page: currentPage, siteFieldPath: options.siteFieldPath }).en ?? {}),
				_meta: pageMeta(graph, page)
			}));
			continue;
		}

		if (field.type === "link") {
			const [entry] = fieldEntries;
			if (!content.en) content.en = {};
			if (!entry) {
				content.en[field.key] = getEmptyValue(field);
				continue;
			}
			const value = normalizeEntryValue(entry.value);
			if (!value || typeof value !== "object") {
				localeContent(content, entry.locale || "en")[field.key] = getEmptyValue(field);
				continue;
			}
			const link = value as Record<string, unknown>;
			const pageId = typeof link.page === "string" ? link.page : "";
			const linkedPage = pageId ? graph.pages.find((page) => page.id === pageId) : undefined;
			const label = typeof link.label === "string" ? link.label : "";
			const url = linkedPage ? buildLivePagePath(graph, linkedPage) : typeof link.url === "string" ? link.url : "";
			localeContent(content, entry.locale || "en")[field.key] = {
				url,
				label,
				text: label,
				active: !!linkedPage && linkedPage.id === currentPage?.id
			};
			continue;
		}

		if (fieldEntries.length === 0) {
			if (!content.en) content.en = {};
			content.en[field.key] = getEmptyValue(field);
			continue;
		}

		const [entry] = fieldEntries;
		if (!entry) continue;
		localeContent(content, entry.locale || "en")[field.key] = normalizeEntryValue(entry.value);
	}

	return content;
}

function fieldsFor(
	graph: SiteGraph,
	target:
		| { kind: "site"; entity: SiteRecord }
		| { kind: "symbol"; entity: SymbolRecord }
		| { kind: "page"; entity: PageRecord }
		| { kind: "page_section"; entity: PageSectionRecord }
		| { kind: "page_type_section"; entity: PageTypeSectionRecord }
		| { kind: "page_type"; entity: PageTypeRecord }
): FieldRecord[] {
	if (target.kind === "site") return graph.siteFields.filter((field) => field.site === target.entity.id);
	if (target.kind === "symbol") return graph.symbolFields.filter((field) => field.symbol === target.entity.id);
	if (target.kind === "page") return graph.pageTypeFields.filter((field) => field.page_type === target.entity.page_type);
	if (target.kind === "page_type") return graph.pageTypeFields.filter((field) => field.page_type === target.entity.id);
	return graph.symbolFields.filter((field) => field.symbol === target.entity.symbol);
}

function entriesFor(
	graph: SiteGraph,
	target:
		| { kind: "site"; entity: SiteRecord }
		| { kind: "symbol"; entity: SymbolRecord }
		| { kind: "page"; entity: PageRecord }
		| { kind: "page_section"; entity: PageSectionRecord }
		| { kind: "page_type_section"; entity: PageTypeSectionRecord }
		| { kind: "page_type"; entity: PageTypeRecord }
): EntryRecord[] {
	if (target.kind === "site") return graph.siteEntries;
	if (target.kind === "symbol") return graph.symbolEntries;
	if (target.kind === "page") return graph.pageEntries.filter((entry) => entry.page === target.entity.id);
	if (target.kind === "page_type") return graph.pageTypeEntries;
	if (target.kind === "page_section") return graph.pageSectionEntries.filter((entry) => entry.section === target.entity.id);
	return graph.pageTypeSectionEntries.filter((entry) => entry.section === target.entity.id);
}

function localeContent(content: Record<string, Record<string, unknown>>, locale: string): Record<string, unknown> {
	content[locale] ??= {};
	return content[locale];
}

function resolveEntries(
	entries: EntryRecord[],
	field: FieldRecord,
	target:
		| { kind: "site"; entity: SiteRecord }
		| { kind: "symbol"; entity: SymbolRecord }
		| { kind: "page"; entity: PageRecord }
		| { kind: "page_section"; entity: PageSectionRecord }
		| { kind: "page_type_section"; entity: PageTypeSectionRecord }
		| { kind: "page_type"; entity: PageTypeRecord },
	parentEntry?: EntryRecord
): EntryRecord[] {
	return entries
		.filter((entry) => entry.field === field.id)
		.filter((entry) => {
			if ((target.kind === "page_section" || target.kind === "page_type_section") && entry.section !== target.entity.id) return false;
			return parentEntry ? entry.parent === parentEntry.id : !entry.parent;
		})
		.sort(sortByIndex);
}

function sectionKind(section: SectionRecord):
	| { kind: "page_section"; entity: PageSectionRecord }
	| { kind: "page_type_section"; entity: PageTypeSectionRecord } {
	return "page" in section
		? { kind: "page_section", entity: section }
		: { kind: "page_type_section", entity: section };
}

async function processCss(raw: string): Promise<string> {
	if (!raw) return "";
	if (cssCache.has(raw)) return cssCache.get(raw)!;
	const result = await postcss([postcssNested]).process(raw, { from: undefined });
	cssCache.set(raw, result.css);
	return result.css;
}

async function uploadTextFileField(
	apiUrl: string,
	token: string,
	collection: string,
	recordId: string,
	field: string,
	contents: string,
	fileName: string,
	contentType: string,
	metadata: Record<string, string> = {}
): Promise<void> {
	const form = new FormData();
	form.append(field, new Blob([contents], { type: contentType }), fileName);
	for (const [key, value] of Object.entries(metadata)) form.append(key, value);

	const response = await fetch(`${apiUrl}/api/collections/${collection}/records/${recordId}`, {
		method: "PATCH",
		headers: {
			Authorization: token
		},
		body: form
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Failed to upload ${collection}.${field} for ${recordId} (HTTP ${response.status}): ${body || "no body"}`);
	}
}

// Match the CMS's get_focal_point/get_focal_position: tolerate legacy values,
// clamp each coordinate to 0..1 and round to three decimals before rendering.
function getImageFocalPoint(image: Record<string, unknown>): { x: number; y: number } {
	const point = image.focal_point as { x?: unknown; y?: unknown } | null | undefined;
	const fraction = (value: unknown) => typeof value === "number" && Number.isFinite(value)
		? Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000
		: 0.5;
	return { x: fraction(point?.x), y: fraction(point?.y) };
}

function getImagePosition({ x, y }: { x: number; y: number }): string {
	return `${Math.round(x * 1000) / 10}% ${Math.round(y * 1000) / 10}%`;
}

function getEmptyValue(field: FieldRecord): unknown {
	if (field.type === "repeater") return [];
	if (field.type === "group") return {};
	if (field.type === "image") return { url: "", src: "", alt: "", size: null, width: null, height: null, focal_point: { x: 0.5, y: 0.5 }, position: "50% 50%" };
	if (field.type === "text") return "";
	if (field.type === "markdown") return "";
	if (field.type === "rich-text") return "";
	if (field.type === "link") return { label: "", text: "", url: "", active: false };
	if (field.type === "url") return "";
	if (field.type === "select") return "";
	if (field.type === "switch") return true;
	if (field.type === "number") return 0;
	if (field.type === "page-list") return [];
	if (field.type === "icon") return "";
	return null;
}

function normalizeEntryValue(value: unknown): unknown {
	if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "number" && item >= 0 && item <= 255)) {
		const str = String.fromCharCode(...value);
		try {
			return JSON.parse(str);
		} catch {
			return str;
		}
	}

	if (Array.isArray(value)) return value.map((item) => normalizeEntryValue(item));
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeEntryValue(child)]));
	}
	return value;
}

function pageMeta(graph: SiteGraph, page: PageRecord): Record<string, unknown> {
	return {
		created_at: page.created,
		name: page.name,
		slug: page.slug,
		url: buildLivePagePath(graph, page)
	};
}

function buildLivePagePath(graph: SiteGraph, page: PageRecord): string {
	const pathParts: string[] = [];
	let current: PageRecord | undefined = page;
	const seen = new Set<string>();

	while (current?.parent && !seen.has(current.id)) {
		seen.add(current.id);
		pathParts.push(current.slug);
		current = graph.pages.find((candidate) => candidate.id === current?.parent);
	}

	const pathName = pathParts.reverse().join("/");
	return pathName ? `/${pathName}` : "/";
}

function stringFromConfig(field: FieldRecord, key: string): string {
	const value = field.config?.[key];
	return typeof value === "string" ? value : "";
}

function sortByIndex<T extends { index?: number; id?: string }>(a: T, b: T): number {
	return (a.index ?? 0) - (b.index ?? 0);
}

function deduplicateById<T extends { id: string }>(items: T[]): T[] {
	return items.filter((item, index, array) => array.findIndex((candidate) => candidate.id === item.id) === index);
}

function safeJson(value: unknown): string {
	return JSON.stringify(value).replace(/</g, "\\u003c");
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function cssStringEscape(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function jsStringEscape(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
