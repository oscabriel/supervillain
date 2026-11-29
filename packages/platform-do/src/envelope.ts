import { Result, Schema } from "effect";

export const Line = Schema.Struct({
	actor: Schema.String,
	seq: Schema.Int,
	timestamp: Schema.String,
	type: Schema.String,
	payload: Schema.Unknown,
});

export type Line = typeof Line.Type;

export type Envelope = Line;

export const LineJson = Schema.fromJsonString(Line);

const decodeLine = Schema.decodeUnknownResult(LineJson);

const encodeLineJson = Schema.encodeSync(LineJson);

export interface LineProblem {
	readonly line: number;
	readonly message: string;
}

export interface ParsedLog {
	readonly lines: ReadonlyArray<Line>;
	readonly problems: ReadonlyArray<LineProblem>;
}

const dropCarriage = (raw: string): string =>
	raw.endsWith("\r") ? raw.slice(0, -1) : raw;

export const parseJsonl = (text: string): ParsedLog => {
	const lines: Array<Line> = [];
	const problems: Array<LineProblem> = [];
	const rawLines = text.split("\n");

	for (const [index, entry] of rawLines.entries()) {
		const trimmed = dropCarriage(entry).trim();

		if (trimmed === "") {
			continue;
		}

		const decoded = decodeLine(trimmed);

		if (Result.isFailure(decoded)) {
			problems.push({ line: index + 1, message: decoded.failure.message });
		} else {
			lines.push(decoded.success);
		}
	}

	return { lines, problems };
};

export const formatJsonl = (lines: ReadonlyArray<Line>): string =>
	lines.length === 0
		? ""
		: `${lines.map((line) => encodeLineJson(line)).join("\n")}\n`;
