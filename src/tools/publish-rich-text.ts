import { getSchema, type JSONContent } from "@tiptap/core";
import { DOMSerializer } from "@tiptap/pm/model";
import { createDocument } from "domino";
import { publishRichTextExtensions } from "./publish-rich-text-extensions.js";
const richTextSchema = getSchema(publishRichTextExtensions);

export function renderRichText(value: unknown): string {
	if (!value || typeof value !== "object" || !Array.isArray((value as JSONContent).content)) return "";
	// Use the same schema and ProseMirror serializer as the browser converter.
	// A local virtual document avoids global DOM state and preserves adjacent
	// marks exactly as CMS publishing does (including a link around bold text).
	const document = createDocument();
	const node = richTextSchema.nodeFromJSON(value);
	const container = document.createElement("div");
	DOMSerializer.fromSchema(richTextSchema).serializeFragment(node.content, { document }, container);
	return container.innerHTML;
}
