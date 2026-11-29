import { readdirSync, readFileSync } from "node:fs";

import { Markdown, MarkdownParser } from "@effect/ui/html";
import { Option } from "effect";

import { Frontmatter } from "../src/Frontmatter.ts";
import type { Written } from "../src/Pages.ts";

const DOCS_DIR = `${import.meta.dirname}/../content/docs`;

const loadDocFiles = () => {
	const files: Record<string, Written> = {};

	for (const file of readdirSync(DOCS_DIR).toSorted()) {
		if (!file.endsWith(".md")) {
			continue;
		}

		const source = readFileSync(`${DOCS_DIR}/${file}`, "utf-8");

		const parsed = MarkdownParser.parseMarkdownWithFrontmatter(source, {
			frontmatter: Frontmatter,
		});

		files[`../content/docs/${file}`] = {
			default: Markdown.encodeDocument(parsed.document),
			frontmatter: Option.getOrUndefined(parsed.frontmatter),
		};
	}

	return files;
};

Bun.plugin({
	name: "supervillain-site-docs-glob",
	setup(build) {
		build.onLoad({ filter: /packages\/site\/src\/DocsFiles\.ts$/u }, () => ({
			exports: { DOC_FILES: loadDocFiles() },
			loader: "object",
		}));
	},
});
