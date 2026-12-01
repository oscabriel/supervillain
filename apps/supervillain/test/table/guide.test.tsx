import { afterEach, describe, expect, test } from "bun:test";

import { testRender } from "@opentui/solid";
import { GM } from "@supervillain/domain";
import type { PrepView } from "@supervillain/domain";

import { App } from "../../src/table/App.tsx";
import {
	botStatus,
	EMPTY_GUIDE_MARKS,
	guideSteps,
	guideWidth,
	markGuideCommand,
} from "../../src/table/guide.ts";
import {
	BOTS_ONLY_IN_TRY,
	NO_GUIDE,
	tableCompletions,
} from "../../src/table/input.ts";
import { must } from "../game/must.ts";
import { fight, sampleFord } from "./combat.ts";
import { fakeView, gm, line } from "./fakeView.ts";
import { fordRoad } from "./maps.ts";

type Setup = Awaited<ReturnType<typeof testRender>>;

let setup: Setup | undefined;

afterEach(() => {
	setup?.renderer.destroy();
	setup = undefined;
});

const SAMPLE_PREP: PrepView = {
	steps: [{ label: "map", done: true }],
	maps: { items: [] },
	place: [],
	sections: [],
	start: { line: "/start" },
};

const settle = async (t: Setup) => {
	await Bun.sleep(1);
	await t.renderOnce();

	return t.captureCharFrame();
};

const where = (t: Setup, text: string) => {
	const rows = t.captureCharFrame().split("\n");

	for (let row = 0; row < rows.length; row += 1) {
		const col = must(rows[row]).indexOf(text);

		if (col !== -1) {
			return { col, row };
		}
	}

	throw new Error(`'${text}' isn't on screen:\n${t.captureCharFrame()}`);
};

const click = async (t: Setup, text: string) => {
	const at = where(t, text);
	await t.mockMouse.click(at.col + 1, at.row, undefined, { delayMs: 0 });

	return await settle(t);
};

const enter = async (t: Setup, text: string) => {
	await t.mockInput.typeText(text);
	t.mockInput.pressEnter();

	return await settle(t);
};

const alt = async (t: Setup, digit: number) => {
	t.mockInput.pressKey(String(digit), { meta: true });

	return await settle(t);
};

const activeTabs = (t: Setup) => {
	const row = t
		.captureSpans()
		.lines.find((l) => l.spans.some((s) => s.text.includes("tour")));

	return (row?.spans ?? [])
		.filter(
			(s) =>
				s.text.trim() !== "" && s.fg.r === 0 && s.fg.g === 0 && s.fg.b === 0
		)
		.map((s) => s.text.trim());
};

const guidedSeat = (more: Parameters<typeof fakeView>[0] = {}) =>
	fakeView({
		me: GM,
		room: "try",
		present: [gm],
		feed: [line(1, "GM", "Bandit Bruiser is placed at h5.")],
		map: fordRoad,
		prep: SAMPLE_PREP,
		guide: true,
		...more,
	});

const mount = async (
	fake: ReturnType<typeof fakeView>,
	width = 100,
	height = 30
) => {
	setup = await testRender(() => <App view={fake.view} />, {
		width,
		height,
		exitOnCtrlC: false,
		autoFocus: false,
	});
	await setup.renderOnce();

	return setup;
};

describe("guide panel data", () => {
	test("width scales between 28 and 38 columns, and marks track commands", () => {
		expect([80, 100, 120, 200].map(guideWidth)).toEqual([28, 34, 38, 38]);

		let marks = EMPTY_GUIDE_MARKS;
		marks = markGuideCommand(marks, "/start");
		marks = markGuideCommand(marks, "/first director");
		marks = markGuideCommand(marks, "/turn bandit-bruiser");
		marks = markGuideCommand(marks, "/pr bandit-bruiser Cudgel on brann");
		marks = markGuideCommand(marks, "/sheet brann");
		marks = markGuideCommand(marks, "/prep");

		expect(guideSteps(undefined, marks, true).every((s) => s.done)).toBe(true);
	});

	test("botStatus explains what hero bots are doing", () => {
		expect(botStatus(undefined, false)).toBe("Paused: you play both sides");
		expect(botStatus(undefined, true)).toBe("Brann & Ilsa run hero turns");
		expect(botStatus(fight(sampleFord), true)).toContain("turn");
	});

	test("completions expose /guide and /bots only when guided", () => {
		expect(tableCompletions("/g", false)).toEqual([]);
		expect(tableCompletions("/g", true)).toEqual(["/guide "]);
		expect(tableCompletions("/guide k", true)).toEqual(["/guide keys"]);
		expect(tableCompletions("/b", true)).toEqual(["/bots "]);
		expect(tableCompletions("/bots o", true)).toEqual([
			"/bots on",
			"/bots off",
		]);
	});
});

describe("the guided Try a Table panel", () => {
	test("opens on the right side by default, switches tabs, and toggles hero bots", async () => {
		const fake = guidedSeat();
		const t = await mount(fake, 100, 30);
		const first = t.captureCharFrame();
		expect(first).toContain("⁶ guide · Try a Table");
		expect(first).toContain("0/6");
		expect(first).toContain("Start the fight");
		expect(first).toContain("bots ● on");
		expect(first).toContain("pause");
		expect(activeTabs(t)).toEqual(["tour"]);

		const paused = await click(t, "pause");
		expect(fake.bots()).toBe(false);
		expect(paused).toContain("bots ○ off");
		expect(paused).toContain("resume");

		const resumed = await enter(t, "/bots on");
		expect(fake.bots()).toBe(true);
		expect(resumed).toContain("bots ● on");

		const keysFrame = await click(t, "keys");
		expect(keysFrame).toContain("move, attack, end");
		expect(keysFrame).toContain("Alt+1-6");
		expect(activeTabs(t)).toEqual(["keys"]);

		const tryFrame = await enter(t, "/guide try");
		expect(tryFrame).toContain("campaign stage");
		expect(tryFrame).toContain("/show old-mara");
		expect(activeTabs(t)).toEqual(["try"]);

		const tourFrame = await enter(t, "/guide tour");
		expect(tourFrame).toContain("Start the fight");
		expect(activeTabs(t)).toEqual(["tour"]);
	});

	test("clicking chips sends commands, advances progress, and shares the right side with GM prep", async () => {
		const fake = guidedSeat({
			reply: (cmd) =>
				cmd.startsWith("/sheet") ? "Brann\nStamina 24/24" : undefined,
		});

		const t = await mount(fake, 100, 30);

		const afterStart = await click(t, "▶ /start");
		expect(fake.submitted).toContain("/start");
		expect(afterStart).toContain("1/6");
		expect(afterStart).toContain("Pick who goes first");

		const afterPrep = await alt(t, 5);
		expect(afterPrep).toContain("┌─ ⁵ GM prep");
		expect(afterPrep).not.toContain("┌─ ⁶ guide");
		expect(afterPrep).toContain("show ⁶ guide");

		const backToGuide = await alt(t, 6);
		expect(backToGuide).toContain("┌─ ⁶ guide");
		expect(backToGuide).not.toContain("┌─ ⁵ GM prep");
		expect(backToGuide).toContain("2/6");

		const hidden = await click(t, "⁶ guide");
		expect(hidden).not.toContain("┌─ ⁶ guide");
		expect(hidden).toContain("show ⁵ prep ⁶ guide");
	});

	test("normal tables have no guide and answer /guide, Alt+6 and /bots politely", async () => {
		const fake = fakeView({ me: GM, present: [gm], map: fordRoad });
		const t = await mount(fake, 100, 30);
		expect(t.captureCharFrame()).not.toContain("⁶ guide");
		expect(await alt(t, 6)).toContain(NO_GUIDE);
		expect(await enter(t, "/guide")).toContain(NO_GUIDE);
		expect(await enter(t, "/bots off")).toContain(BOTS_ONLY_IN_TRY);
		expect(fake.submitted).toEqual([]);
	});
});
