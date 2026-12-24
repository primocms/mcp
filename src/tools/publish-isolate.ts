import { Worker, parentPort, workerData } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";

// No host objects, functions, module loader or environment are exposed in the
// guest. A separate worker also bounds operations that don't poll interrupts.
async function evaluate(source: string): Promise<void> {
	const engine = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync"));
	try {
		const result = engine.evalCode(source, {
			memoryLimitBytes: 64 * 1024 * 1024, maxStackSizeBytes: 512 * 1024,
			shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + 3000)
		});
		if (typeof result !== "string" || result.length > 8 * 1024 * 1024) throw new Error("Invalid or oversized render output.");
		parentPort!.postMessage({ result });
	} catch (error) {
		const message = (error as Error)?.message;
		parentPort!.postMessage({ error: typeof message === "string" ? message.slice(0, 500) : "Isolated render failed." });
	}
}

if (parentPort && workerData?.primoIsolate === true) await evaluate(workerData.source);

export function isolatedRender(code: string, props: unknown[]): Promise<{ body: string; head: string }[]> {
	const source = `${code}
JSON.stringify(JSON.parse(${JSON.stringify(JSON.stringify(props))}).map((props, i) => {
	const component = i === 0 ? page.default : page['component_' + (i - 1)];
	const { body, head } = page.render(component, { props });
	return { body, head };
}))`;
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL(import.meta.url), {
			workerData: { primoIsolate: true, source }, env: {}, execArgv: [],
			resourceLimits: { maxOldGenerationSizeMb: 128 }
		});
		const timer = setTimeout(() => {
			reject(new Error("Isolated render timed out."));
			void worker.terminate();
		}, 6000);
		worker.once("error", reject);
		worker.once("exit", () => {
			clearTimeout(timer);
			reject(new Error("Isolated renderer exited without output."));
		});
		worker.once("message", ({ result, error }) => {
			clearTimeout(timer);
			void worker.terminate();
			try {
				if (error != null) throw new Error(error);
				const sections = JSON.parse(result);
				if (!Array.isArray(sections) || sections.length !== props.length ||
					sections.some(item => typeof item?.body !== "string" || typeof item?.head !== "string")) {
					throw new Error("Invalid isolated render result.");
				}
				resolve(sections);
			} catch (cause) { reject(cause); }
		});
	});
}
