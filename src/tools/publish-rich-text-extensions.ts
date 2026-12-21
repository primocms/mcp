import StarterKit from "@tiptap/starter-kit";
import Typography from "@tiptap/extension-typography";
import Image from "@tiptap/extension-image";
import Youtube from "@tiptap/extension-youtube";
import Highlight from "@tiptap/extension-highlight";

// Match CMS src/lib/builder/rich-text/extensions.ts, including link defaults
// and the image, YouTube and highlight nodes accepted by its editor.
export const publishRichTextExtensions = [
	StarterKit.configure({ link: { openOnClick: false } }),
	Image,
	Youtube.configure({ modestBranding: true }),
	Typography,
	Highlight.configure({ multicolor: false })
];
