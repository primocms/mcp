import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { parse } from "svelte/compiler";

const require = createRequire(import.meta.url);
const esm = "https://esm.sh/";
const jsdelivr = "https://cdn.jsdelivr.net/npm/";
const EXACT_NPM_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/;
export function isExactVersion(value: string): boolean {
	const match = EXACT_NPM_VERSION.exec(value);
	return Boolean(match) && !match?.[1]?.split(".").some(part => /^0[0-9]+$/.test(part));
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const maxFile = 4 * 1024 * 1024;
type Package = { cdn: string; name: string; selector: string; subpath: string };
type Dependency = { node: string; browser: string; fingerprint: string };
export type Dependencies = Map<string, Dependency>;

// Only public package paths, never arbitrary URLs, credentials, query parameters,
// path escapes, built-ins, or private scopes inferred from unresolved imports.
function externalPackage(id: string): Package | undefined {
	if (id.length > 512 || isBuiltin(id) || /^svelte(?:\/|$)/.test(id)) return;
	const cdn = id.startsWith(jsdelivr) ? jsdelivr : esm;
	const explicit = id.startsWith(cdn);
	const spec = explicit ? id.slice(cdn.length) : id;
	const match = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:@([\w.-]+))?((?:\/[a-zA-Z0-9_@~+.-]+)*)$/.exec(spec);
	if (!match) return;
	const [, name = "", selector = "", subpath = ""] = match;
	if (subpath.split("/").some(segment => segment === "." || segment === "..")) return;
	if (selector && !isExactVersion(selector) && !(explicit && /^\d+(?:\.\d+)?$/.test(selector))) return;
	if (!explicit && !selector) {
		if (name.startsWith("@")) return;
		// An installed package may expose only an ESM "import" condition.
		try { import.meta.resolve(id); return; } catch { /* Also check CommonJS and older Node versions. */ }
		try { require.resolve(id); return; } catch { /* Uninstalled public package. */ }
	}
	return { cdn, name, selector, subpath };
}

// Publish complete files without overwriting the winner of a concurrent first build.
async function cached(file: string, create: () => Promise<string>): Promise<string> {
	try { return await fs.readFile(file, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	const value = await create();
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = file + "." + randomUUID();
	await fs.writeFile(tmp, value, { flag: "wx", mode: 0o600 });
	try {
		await fs.link(tmp, file);
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return await fs.readFile(file, "utf8");
	} finally {
		await fs.unlink(tmp);
	}
}

class Downloads {
	private remaining = 24 * 1024 * 1024;
	private count = 0;
	private deadline = 0;

	async get(url: string): Promise<{ headers: Headers; source: string }> {
		if (process.env.PRIMO_DEPENDENCIES_OFFLINE === "1") throw new Error("Dependency is not cached and CDN access is disabled.");
		this.deadline ||= Date.now() + 60000;
		for (let attempt = 0; ; attempt++) {
			if (++this.count > 64 || Date.now() >= this.deadline) throw new Error("Dependency download budget exceeded.");
			const response = await fetch(url, {
				redirect: "error", credentials: "omit",
				signal: AbortSignal.timeout(Math.max(1, Math.min(12000, this.deadline - Date.now())))
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				if (attempt === 0 && response.status >= 500) continue;
				throw new Error(`CDN returned HTTP ${response.status} for ${url}.`);
			}
			if (!/^(?:application|text)\/(?:javascript|ecmascript)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
				await response.body.cancel();
				throw new Error("Expected a JavaScript module from the CDN.");
			}
			const chunks: Uint8Array[] = [];
			let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				this.remaining -= chunk.length;
				if (size > maxFile || this.remaining < 0) throw new Error("Dependency download size limit exceeded.");
				chunks.push(chunk);
			}
			return { headers: response.headers, source: new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)) };
		}
	}
}

function moduleURL(pkg: Package, version: string, target: "node" | "es2022"): string {
	const url = pkg.cdn + pkg.name + (version ? "@" + version : "") + pkg.subpath;
	return pkg.cdn === esm ? url + "?target=" + target + "&bundle" : url;
}

async function pin(pkg: Package, dir: string, downloads: Downloads): Promise<string> {
	if (isExactVersion(pkg.selector)) return pkg.selector;
	const key = digest(pkg.cdn + pkg.name + "@" + pkg.selector);
	function valid(value: string): boolean {
		return isExactVersion(value) && (!pkg.selector || value.startsWith(pkg.selector + "."));
	}
	const version = await cached(path.join(dir, key + ".version"), async () => {
		const { headers } = await downloads.get(moduleURL(pkg, pkg.selector, "node"));
		const entry = headers.get("x-esm-path");
		const prefix = "/" + pkg.name + "@";
		const resolved = pkg.cdn === esm
			? (entry?.startsWith(prefix) ? entry.slice(prefix.length).split("/")[0] : undefined)
			: headers.get("x-jsd-version");
		if (!resolved || !valid(resolved)) throw new Error("CDN did not resolve an exact package version.");
		return resolved;
	});
	if (!valid(version)) throw new Error("Invalid cached package version.");
	return version;
}

// Package-root URLs lack a trailing slash. jsDelivr identifies the actual
// (possibly nested) entry in its generated banner, esm.sh in a response header.
function entryBase(url: string, prefix: string, headers: Headers, source: string): string {
	if (new URL(url).pathname + "/" !== new URL(prefix).pathname) return url;
	const banner = source.startsWith("/**") ? source.slice(0, 1024).split("*/", 1)[0] : "";
	const entry = url.startsWith(jsdelivr)
		? /^\s*\* Original file: (\/npm\/[^\s*]+)/m.exec(banner ?? "")?.[1]
		: headers.get("x-esm-path");
	if (!entry) return prefix;
	const base = new URL(entry, url).href;
	if (!base.startsWith(prefix) || /[\\%?#]/.test(entry)) {
		throw new Error("CDN entry must stay within the pinned package.");
	}
	return base;
}

// Bundle the entire graph before it enters the renderer. The namespace is
// closed: a remote import must never fall through to local esbuild resolution.
async function bundle(url: string, prefix: string, downloads: Downloads): Promise<string> {
	const result = await esbuild.build({
		entryPoints: [url], bundle: true, write: false, format: "esm", platform: "neutral", logLevel: "silent",
		plugins: [{
			name: "primo-cdn",
			setup(build) {
				build.onResolve({ filter: /.*/ }, args => {
					if (args.kind === "entry-point") return { path: url, namespace: "cdn" };
					if (/^(?:\.\.?\/|\/[^/])/.test(args.path) && !/[\\%?#]/.test(args.path)) {
						const child = new URL(args.path, args.pluginData ?? args.importer).href;
						if (child.startsWith(prefix)) return { path: child, namespace: "cdn" };
					}
					throw new Error("CDN dependency imports must stay within the pinned package.");
				});
				build.onLoad({ filter: /.*/, namespace: "cdn" }, async args => {
					const { source, headers } = await downloads.get(args.path);
					return { contents: source, loader: "js", pluginData: entryBase(args.path, prefix, headers, source) };
				});
			}
		}]
	});
	const code = result.outputFiles[0]?.text;
	if (!code || Buffer.byteLength(code) > 8 * 1024 * 1024) throw new Error("Invalid or oversized dependency bundle.");
	return code;
}

async function resolve(pkg: Package, dir: string, downloads: Downloads): Promise<Dependency> {
	const version = await pin(pkg, dir, downloads);
	const prefix = pkg.cdn + pkg.name + "@" + version + "/";
	async function load(target: "node" | "es2022") {
		const url = moduleURL(pkg, version, target);
		const file = path.join(dir, digest(url + ":" + esbuild.version));
		const hash = await cached(file + ".sha256", async () => {
			const code = await bundle(url, prefix, downloads);
			const sum = digest(code);
			await cached(path.join(dir, sum + ".mjs"), async () => code);
			return sum;
		});
		if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid dependency cache digest.");
		const code = await fs.readFile(path.join(dir, hash + ".mjs"), "utf8");
		if (digest(code) !== hash) throw new Error("Cached dependency failed its integrity check.");
		return { code, hash };
	}
	const node = await load("node");
	const browser = pkg.cdn === esm ? await load("es2022") : node;
	return { node: node.code, browser: browser.code, fingerprint: [version, node.hash, browser.hash].join(":") };
}

// Read only import declarations. Svelte and esbuild handle all variable usage,
// lifecycle callbacks and tree shaking. Dynamic imports stay browser-only.
export async function prepareDependencies(apiUrl: string, siteId: string, symbols: { id: string; name?: string; js: string }[]) {
	const dir = path.join(os.homedir(), ".primo", "dependencies", "v1", digest(JSON.stringify([apiUrl, siteId])));
	const downloads = new Downloads();
	const all: Dependencies = new Map();
	const bySymbol = new Map<string, Dependencies>();
	for (const symbol of symbols) {
		if (!symbol.js?.includes("import")) continue;
		let script;
		try {
			script = parse(`<script>\n${symbol.js}\n</script>`, { modern: true }).instance;
		} catch (error) {
			throw new Error(`Cannot parse imports in block "${symbol.name || symbol.id}": ${String(error)}`, { cause: error });
		}
		for (const statement of script?.content.body ?? []) {
			if (statement.type !== "ImportDeclaration") continue;
			const id = statement.source.value;
			if (typeof id !== "string") continue;
			const pkg = externalPackage(id);
			if (!pkg) continue;
			try {
				if (!all.has(id) && all.size >= 32) throw new Error("Too many remote dependencies.");
				const dep = all.get(id) ?? await resolve(pkg, dir, downloads);
				all.set(id, dep);
				if (!bySymbol.has(symbol.id)) bySymbol.set(symbol.id, new Map());
				bySymbol.get(symbol.id)!.set(id, dep);
			} catch (error) {
				throw new Error(`Block "${symbol.name || symbol.id}" imports "${id}". ${String(error)} Publish from the Primo editor or use import() inside onMount.`, { cause: error });
			}
		}
	}
	return bySymbol;
}
