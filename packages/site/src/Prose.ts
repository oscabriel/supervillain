import type { View } from "@effect/ui";
import { Markdown } from "@effect/ui/html";
import type { Html } from "@effect/ui/html";
import { Option, Predicate } from "effect";

import { Message } from "./Model.ts";

export interface Anchor {
	readonly id: string;
	readonly text: string;
}

const isHeading = Predicate.isTagged("Heading");

const plain = (inline: Markdown.Inline): string => {
	if ("value" in inline) {
		return inline.value;
	}

	return "content" in inline ? inline.content.map(plain).join("") : "";
};

const anchorOf = (content: ReadonlyArray<Markdown.Inline>): Anchor => {
	const text = content.map(plain).join("");

	return {
		id: text
			.toLowerCase()
			.replaceAll(/[^a-z0-9]+/gu, "-")
			.replaceAll(/^-|-$/gu, ""),
		text,
	};
};

export const anchorsOf = (document: Markdown.Document): Array<Anchor> =>
	document.blocks.flatMap((block) =>
		isHeading(block) && block.level === 2 ? [anchorOf(block.content)] : []
	);

export const proseView = (
	document: Markdown.Document,
	h: Html.H<Message>,
	copiedBlock = ""
): View.Content<Message> =>
	Markdown.view(h, document, {
		views: {
			Heading: (viewH, { level, content }, children) =>
				level <= 2
					? viewH.h2.id(anchorOf(content).id).children(children)
					: viewH.h3.id(anchorOf(content).id).children(children),
			CodeBlock: (viewH, block, index) => {
				const id = `code-${index}`;
				const isCopied = copiedBlock === id;
				const language = Option.getOrElse(block.language, () => "");

				return viewH.div.class("code-block").children(
					viewH.div.class("code-block-bar").children(
						viewH.span
							.class("code-block-lang")
							.children(language === "" ? "snippet" : language),
						viewH.button
							.class("code-copy")
							.attrs({
								type: "button",
								"data-copied": isCopied ? "true" : "false",
								"aria-label": isCopied
									? "Copied code block"
									: "Copy code block",
							})
							.on("click", Message.ClickedCopyCode({ id, text: block.value }))
							.children(
								viewH.span
									.class("copy-label copy-idle")
									.attr("aria-hidden", isCopied ? "true" : "false")
									.children("Copy"),
								viewH.span
									.class("copy-label copy-done")
									.attr("aria-hidden", isCopied ? "false" : "true")
									.children("Copied")
							)
					),
					viewH.pre.children(viewH.code.children(block.value))
				);
			},
			Table: (viewH, _table, headerRow, bodyRows) =>
				viewH.div
					.class("table")
					.children(
						viewH.table.children(
							viewH.thead.children(headerRow),
							viewH.tbody.children(bodyRows)
						)
					),
		},
	}).class("prose");
