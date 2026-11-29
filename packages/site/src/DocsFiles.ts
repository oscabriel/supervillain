import type { Written } from "./Pages.ts";

export const DOC_FILES: Record<string, Written> = import.meta.glob<Written>(
	"../content/docs/*.md",
	{ eager: true }
);
