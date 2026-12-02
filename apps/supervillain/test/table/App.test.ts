import { afterEach, describe, expect, test } from "bun:test";

import { CliRenderEvents, RGBA } from "@opentui/core";

import { color } from "../../src/table/theme.ts";
import { must } from "../game/must.ts";
import { inOrder, times } from "../game/sequence.ts";
import {
	brakka,
	fight,
	ford,
	goblins,
	ogre,
	sampleFord,
	sampleFordMidFight,
	sera,
	showsStamina,
	sniper,
	spearmen,
	vex,
} from "./combat.ts";
import { alice, bob, fakeView, gm, line } from "./fakeView.ts";
import { mountApp } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { courtyard, fordRoad, hall } from "./maps.ts";

type Setup = Harness;

let setup: Setup | undefined;

const release = async () => {
	await setup?.close();
	setup = undefined;
};

afterEach(release);

const mount = async (
	fake: ReturnType<typeof fakeView>,
	width = 100,
	height = 30
) => {
	setup = await mountApp(fake.view, {
		width,
		height,
		exitOnCtrlC: false,
		autoFocus: false,
	});

	return setup;
};

const rowsOf = (frame: string) => {
	const rows = frame.split("\n").map((r) => r.trimEnd());

	while (rows.length > 0 && rows.at(-1) === "") {
		rows.pop();
	}

	return rows;
};

const table = () =>
	fakeView({
		room: "den",
		myName: "Alice",
		present: [gm, alice, bob],
		feed: [line(1, "Oscar", "welcome to the den"), line(2, "Alice", "hi all")],
	});

describe("layout", () => {
	for (const [width, height] of [
		[100, 30],
		[80, 24],
	] as const) {
		test(`at ${width}x${height}: header, band, feed, hint and input are all on screen`, async () => {
			const t = await mount(table(), width, height);
			const frame = t.captureCharFrame();
			const rows = rowsOf(frame);
			expect(rows[0]).toContain("den");
			expect(rows[0]).toContain("Oscar (GM)");
			expect(rows[0]).toContain("Alice (you)");
			expect(rows[0]).toContain("Bob");
			expect(frame).toContain("Oscar: welcome to the den");
			expect(frame).toContain("Alice: hi all");
			expect(rows.at(-2)).toBe(
				" Tab completes · ↑↓ history · PgUp/PgDn scroll · /help · Ctrl-C leaves"
			);
			expect(rows).toHaveLength(height);
			expect(rows.at(-1)).toStartWith(" >");
		});
	}
});

describe("the header at 80 columns", () => {
	const seated = [
		{ actor: "gm", label: "GM", gm: true },
		{ actor: "key:a", label: "Alice (Brann)", gm: false },
		{ actor: "key:d", label: "Dan (Ilsa)", gm: false },
		{ actor: "key:b", label: "Bob (Kesh)", gm: false },
		{ actor: "key:c", label: "Cara (Wren)", gm: false },
	];

	test("whole labels only: those that don't fit are counted, never cut in the middle", async () => {
		const t = await mount(
			fakeView({ me: "gm", room: "ford", present: seated }),
			80,
			24
		);

		const top = must(rowsOf(t.captureCharFrame())[0]);
		expect(top).toEndWith("here: GM (you), Alice (Brann), Dan (Ilsa), +2");
		expect(top).not.toContain("…");
	});

	test("your own label stays, wherever you sit", async () => {
		const t = await mount(
			fakeView({
				me: "key:c",
				myName: "Cara",
				room: "ford",
				present: [...seated, { actor: "key:e", label: "Eve (Sel)", gm: false }],
			}),
			80,
			24
		);

		const top = must(rowsOf(t.captureCharFrame())[0]);
		expect(top).toContain("Cara (Wren) (you)");
		expect(top).toMatch(/, \+\d$/u);
		expect(top).not.toContain("…");
	});
});

const settle = async (t: Setup) => {
	await Bun.sleep(1);

	return await t.frame();
};

const enter = async (t: Setup, text: string) => {
	await t.mockInput.typeText(text);
	t.mockInput.pressEnter();

	return await settle(t);
};

const inputRow = (t: Setup) => rowsOf(t.captureCharFrame()).at(-1) ?? "";

describe("chat", () => {
	test("typing and Enter submits the line and clears the input", async () => {
		const fake = table();
		const t = await mount(fake);
		await t.mockInput.typeText("hello there");
		await t.settle();
		expect(inputRow(t)).toContain("> hello there");
		t.mockInput.pressEnter();
		await settle(t);
		expect(fake.submitted).toEqual(["hello there"]);
		expect(inputRow(t)).not.toContain("hello there");
	});

	test("a reply from submit shows to this seat, and Esc dismisses it", async () => {
		const fake = fakeView({
			myName: "Alice",
			reply: () => "no creature called gob",
		});

		const t = await mount(fake);
		expect(await enter(t, "/dmg gob 3")).toContain("› no creature called gob");
		t.mockInput.pressEscape();
		await Bun.sleep(40);
		expect(await settle(t)).not.toContain("no creature called gob");
	});

	test("a long line in the pane wraps under where its text starts, not at the left edge", async () => {
		const help = [
			"Plain text is chat.",
			`/turn [who]      ${"Start a turn (your hero's, by default); the turn before ends. ".repeat(2).trim()}`,
			"  ≤11: a tier's text, indented, that runs long enough to need a second line at eighty",
		];

		const fake = fakeView({ myName: "Alice", reply: () => help.join("\n") });
		const t = await mount(fake, 80, 24);
		const rows = rowsOf(await enter(t, "/help"));
		const turn = rows.findIndex((r) => r.includes("/turn [who]"));
		const at = must(rows[turn]).indexOf("Start");
		expect(
			must(rows[turn + 1])
				.slice(0, at)
				.trim()
		).toBe("│");
		expect(must(rows[turn + 1])[at]).not.toBe(" ");
		const tier = rows.findIndex((r) => r.includes("≤11"));
		const indent = must(rows[tier]).indexOf("≤11");
		expect(
			must(rows[tier + 1])
				.slice(0, indent)
				.trim()
		).toBe("│");
		expect(must(rows[tier + 1])[indent]).not.toBe(" ");
	});

	test("multi-line help shows every line in a pane", async () => {
		const help = [
			"Plain text is chat.",
			"/roll <dice>   roll some dice",
			"/name <name>   what the table calls you",
		];

		const fake = fakeView({
			myName: "Alice",
			reply: (l) => (l === "/help" ? help.join("\n") : undefined),
		});

		const t = await mount(fake, 80, 24);
		const frame = await enter(t, "/help");

		for (const row of help) {
			expect(frame).toContain(row);
		}

		expect(fake.submitted).toEqual(["/help"]);
	});

	test("a refused line leaves the input empty, so the next line can't run into it; Up brings it back", async () => {
		const fake = fakeView({
			myName: "Alice",
			reply: (l) =>
				new Map([
					["/roll fireball", "not dice"],
					["/help roll", "/roll <dice>  Roll dice."],
				]).get(l),
		});

		const t = await mount(fake);
		expect(await enter(t, "/roll fireball")).toContain("› not dice");
		expect(inputRow(t)).not.toContain("fireball");
		t.mockInput.pressArrow("up");
		await t.settle();
		expect(inputRow(t)).toContain("> /roll fireball");
		t.mockInput.pressKey("u", { ctrl: true });
		await enter(t, "/roll 2d10");
		expect(fake.submitted).toEqual(["/roll fireball", "/roll 2d10"]);
		expect(await enter(t, "/help roll")).toContain("/roll <dice>  Roll dice.");
		expect(inputRow(t)).not.toContain("/help roll");
	});

	test("lines go to the host one at a time, in the order they were typed", async () => {
		const gate = Promise.withResolvers<string | undefined>();

		const fake = fakeView({
			myName: "Alice",
			reply: async (l) =>
				l === "/hero brann" ? await gate.promise : undefined,
		});

		const t = await mount(fake);
		await enter(t, "/hero brann");
		await enter(t, "/play brann");
		expect(fake.submitted).toEqual(["/hero brann"]);
		gate.resolve(undefined);
		await settle(t);
		expect(fake.submitted).toEqual(["/hero brann", "/play brann"]);
	});

	test("a bare help, exit or quit is a question first: Enter again says it to the table", async () => {
		const fake = fakeView({ myName: "Alice" });
		const t = await mount(fake);
		expect(await enter(t, "help")).toContain(
			'› Did you mean /help? Enter again to say "help" to the table.'
		);
		expect(fake.submitted).toEqual([]);
		expect(inputRow(t)).toContain("> help");
		t.mockInput.pressEnter();
		await settle(t);
		expect(fake.submitted).toEqual(["help"]);
		expect(await enter(t, "exit")).toContain(
			'› Did you mean /quit? Enter again to say "exit" to the table.'
		);
		expect(fake.left()).toBe(0);
	});

	test("Enter again holds only while the question is on screen", async () => {
		const fake = fakeView({ myName: "Alice" });
		const t = await mount(fake);
		await enter(t, "quit");
		t.mockInput.pressEscape();
		await Bun.sleep(40);
		t.mockInput.pressKey("u", { ctrl: true });
		expect(await settle(t)).not.toContain("Did you mean");
		expect(await enter(t, "quit")).toContain(
			'› Did you mean /quit? Enter again to say "quit"'
		);
		expect(fake.submitted).toEqual([]);
	});

	test("Ctrl-D on an empty line leaves, as in a shell", async () => {
		const fake = fakeView({ myName: "Alice" });
		const t = await mount(fake);
		await t.mockInput.typeText("ab");
		t.mockInput.pressKey("a", { ctrl: true });
		t.mockInput.pressKey("d", { ctrl: true });
		await t.settle();
		expect(inputRow(t)).toContain("> b");
		expect(fake.left()).toBe(0);
		t.mockInput.pressKey("u", { ctrl: true });
		t.mockInput.pressKey("e", { ctrl: true });
		t.mockInput.pressKey("u", { ctrl: true });
		t.mockInput.pressKey("d", { ctrl: true });
		await settle(t);
		expect(fake.left()).toBe(1);
	});

	test("the next line clears an old reply", async () => {
		const fake = fakeView({
			myName: "Alice",
			reply: (l) => (l === "/bad" ? "unknown command" : undefined),
		});

		const t = await mount(fake);
		expect(await enter(t, "/bad")).toContain("unknown command");
		expect(await enter(t, "fine")).not.toContain("unknown command");
	});

	test("no single letter is a hotkey: q, s and h just type", async () => {
		const fake = table();
		const t = await mount(fake);
		await enter(t, "qsh");
		expect(fake.submitted).toEqual(["qsh"]);
		expect(fake.left()).toBe(0);
	});

	test("a pane that throws while drawing leaves one line saying so and the input working, and the next state draws", async () => {
		const fake = table();
		const t = await mount(fake);

		const unreadable = Object.defineProperty(line(3, "Bob", ""), "text", {
			get: () => {
				throw new Error("no text here");
			},
		});

		fake.setFeed([...fake.feed(), unreadable]);
		const broken = await settle(t);
		expect(broken).toContain(
			"this seat couldn't draw the table (no text here)"
		);
		expect(broken).not.toContain("welcome to the den");
		expect(await enter(t, "still here")).toContain(
			"this seat couldn't draw the table"
		);
		expect(fake.submitted).toEqual(["still here"]);
		fake.setFeed([
			line(1, "Oscar", "welcome to the den"),
			line(4, "Bob", "all better"),
		]);
		const drawn = await settle(t);
		expect(drawn).toContain("Bob: all better");
		expect(drawn).not.toContain("couldn't draw");
	});
});

const COMPLETIONS = new Map([
	["/r", ["/roll "]],
	["/h", ["/help ", "/heal ", "/hide "]],
]);

const completer = (l: string): ReadonlyArray<string> =>
	COMPLETIONS.get(l) ?? [];

describe("Tab completion", () => {
	test("a single candidate replaces the line", async () => {
		const fake = fakeView({ myName: "Alice", complete: completer });
		const t = await mount(fake);
		await t.mockInput.typeText("/r");
		t.mockInput.pressTab();
		await t.settle();
		expect(inputRow(t)).toContain("> /roll");
		await enter(t, "2d10");
		expect(fake.completed).toEqual(["/r"]);
		expect(fake.submitted).toEqual(["/roll 2d10"]);
	});

	test("repeated Tab cycles the candidates, listed in the hint row", async () => {
		const fake = fakeView({ myName: "Alice", complete: completer });
		const t = await mount(fake);
		await t.mockInput.typeText("/h");
		t.mockInput.pressTab();
		await t.settle();
		expect(inputRow(t)).toContain("> /help");
		expect(rowsOf(t.captureCharFrame()).at(-2)).toContain(
			"Tab:  /help  /heal  /hide"
		);
		t.mockInput.pressTab();
		await t.settle();
		expect(inputRow(t)).toContain("> /heal");
		t.mockInput.pressTab({ shift: true });
		await t.settle();
		expect(inputRow(t)).toContain("> /help");
	});
});

describe("history", () => {
	test("Up recalls sent lines and Down past the newest restores the draft", async () => {
		const fake = table();
		const t = await mount(fake);
		await enter(t, "first");
		await enter(t, "second");
		await t.mockInput.typeText("half typed");
		t.mockInput.pressArrow("up");
		await t.settle();
		expect(inputRow(t)).toContain("> second");
		t.mockInput.pressArrow("up");
		await t.settle();
		expect(inputRow(t)).toContain("> first");
		t.mockInput.pressArrow("down");
		t.mockInput.pressArrow("down");
		await t.settle();
		expect(inputRow(t)).toContain("> half typed");
	});
});

describe("paste and control keys", () => {
	test("pasted newlines become spaces and escape sequences never reach the line", async () => {
		const fake = table();
		const t = await mount(fake);
		await t.mockInput.pasteBracketedText(
			"roll\nfor \u001B[31minitiative\u001B[0m\r\nnow"
		);
		await enter(t, "");
		expect(fake.submitted).toEqual(["roll for initiative now"]);
	});

	test("control keys without a meaning type nothing", async () => {
		const fake = table();
		const t = await mount(fake);
		await t.mockInput.typeText("ok");
		t.mockInput.pressKey("x", { ctrl: true });
		t.mockInput.pressKey("F1");
		await enter(t, "");
		expect(fake.submitted).toEqual(["ok"]);
	});
});

describe("first ten seconds", () => {
	test("the GM sees how players join until someone else sits down", async () => {
		const hint = "ssh -p 2222 den@127.0.0.1";
		const fake = fakeView({ me: "gm", present: [gm], joinHint: hint });
		const t = await mount(fake);
		expect(t.captureCharFrame()).toContain(`players join with: ${hint}`);
		fake.setPresent([gm, alice]);
		expect(await settle(t)).not.toContain(hint);
	});

	test("the GM sees the relay link's trouble in the header, party or fight on screen", async () => {
		const fake = fakeView({
			me: "gm",
			present: [gm, alice],
			combat: fight(ford),
			alert: "relay: down, redialing",
		});

		const t = await mount(fake, 80, 24);
		const top = () => must(rowsOf(t.captureCharFrame())[0]);
		expect(top()).toContain("den · relay: down, redialing");
		expect(top()).toContain("here: Oscar (GM)");
		fake.setAlert(undefined);
		await settle(t);
		expect(top()).not.toContain("relay");
	});

	test("a player's /state goes to the host like any other line", async () => {
		const fake = fakeView({
			myName: "Alice",
			reply: () => "Only the GM can use /state.",
		});

		const t = await mount(fake);
		expect(await enter(t, "/state")).toContain("Only the GM can use /state.");
		expect(fake.submitted).toEqual(["/state"]);
	});

	test("a seat without a name is asked for one, and the line is sent as /name", async () => {
		const fake = fakeView({ myName: undefined, present: [alice] });
		const t = await mount(fake);
		expect(inputRow(t)).toStartWith(" what should the table call you?");
		await enter(t, "Vex");
		expect(fake.submitted).toEqual(["/name Vex"]);
	});

	test("a refusal shows and the table keeps asking; once named, lines are chat", async () => {
		const fake = fakeView({
			myName: undefined,
			reply: (l) =>
				l === "/name Oscar" ? "Oscar is taken; pick another name" : undefined,
		});

		const t = await mount(fake);
		expect(await enter(t, "Oscar")).toContain(
			"Oscar is taken; pick another name"
		);
		expect(inputRow(t)).toBe(" what should the table call you?");
		await enter(t, "Vex");
		fake.setMyName("Vex");
		await settle(t);
		expect(inputRow(t)).toStartWith(" >");
		await enter(t, "hello");
		expect(fake.submitted).toEqual(["/name Oscar", "/name Vex", "hello"]);
	});

	test("at the name prompt, help and leaving words are answered, not taken as a name", async () => {
		const fake = fakeView({ myName: undefined, present: [alice] });
		const t = await mount(fake);
		expect(await enter(t, "help")).toContain(
			"› Type the name the table should call you, then Enter. /help lists the commands; Ctrl-C leaves."
		);
		expect(await enter(t, "quit")).toContain(
			'› To leave, press Ctrl-C. To be called "quit", press Enter again.'
		);
		expect(fake.submitted).toEqual([]);
		t.mockInput.pressEnter();
		await settle(t);
		expect(fake.submitted).toEqual(["/name quit"]);
	});

	test("the GM's seat is never asked for a name", async () => {
		const fake = fakeView({ me: "gm", myName: undefined });
		const t = await mount(fake);
		expect(inputRow(t)).toStartWith(" >");
		await enter(t, "welcome");
		expect(fake.submitted).toEqual(["welcome"]);
	});
});

describe("leaving and the debug pane", () => {
	test("Ctrl-C calls leave", async () => {
		const fake = table();
		const t = await mount(fake);
		t.mockInput.pressCtrlC();
		await settle(t);
		expect(fake.left()).toBe(1);
	});

	test("/quit calls leave and is not sent to the host", async () => {
		const fake = table();
		const t = await mount(fake);
		await enter(t, "/quit");
		expect(fake.left()).toBe(1);
		expect(fake.submitted).toEqual([]);
	});

	test("the GM's Ctrl-C asks first while players are here; a second one leaves", async () => {
		const fake = fakeView({ me: "gm", present: [gm, alice] });
		const t = await mount(fake);
		t.mockInput.pressCtrlC();
		expect(await settle(t)).toContain("Ctrl-C again");
		expect(fake.left()).toBe(0);
		t.mockInput.pressCtrlC();
		await settle(t);
		expect(fake.left()).toBe(1);
	});

	test("typing after the GM's first Ctrl-C calls it off", async () => {
		const fake = fakeView({ me: "gm", present: [gm, alice] });
		const t = await mount(fake);
		t.mockInput.pressCtrlC();
		await settle(t);
		await t.mockInput.typeText("x");
		t.mockInput.pressCtrlC();
		expect(await settle(t)).toContain("Ctrl-C again");
		expect(fake.left()).toBe(0);
	});

	test("a key the line has no use for calls the GM's first Ctrl-C off as well", async () => {
		await inOrder(["l", "z"], async (key) => {
			const fake = fakeView({ me: "gm", present: [gm, alice] });
			const t = await mount(fake);
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");
			t.mockInput.pressKey(key, { ctrl: true });
			expect(await settle(t)).not.toContain("Ctrl-C again");
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");
			expect(fake.left()).toBe(0);
			await release();
		});
	});

	test("a paste, a click or a panel's title clicked after the GM's first Ctrl-C calls it off too, and the warning goes", async () => {
		await inOrder(["paste", "click", "title"] as const, async (between) => {
			const fake = fakeView({
				me: "gm",
				present: [gm, alice],
				feed: [line(1, "Alice", "hi")],
			});

			const t = await mount(fake);
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");

			if (between === "paste") {
				await t.mockInput.pasteBracketedText("see you next week");
			} else {
				const seen = between === "click" ? "Alice: hi" : "³ feed";
				const rows = rowsOf(t.captureCharFrame());
				const at = rows.findIndex((r) => r.includes(seen));
				const x = between === "click" ? 10 : must(rows[at]).indexOf(seen) + 1;
				await t.mockMouse.click(x, at, undefined, { delayMs: 0 });
			}

			expect(await settle(t)).not.toContain("Ctrl-C again");
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");
			expect(fake.left()).toBe(0);
			await release();
		});
	});

	test("a middle- or right-click inside a pane or on a chip calls off the GM's first Ctrl-C too", async () => {
		const cases = [
			{ target: "Alice: hi", button: 1 },
			{ target: "Alice: hi", button: 2 },
			{ target: "at the table", button: 2 },
			{ target: "[Admit]", button: 2 },
		] as const;

		await inOrder(cases, async ({ target, button }) => {
			const fake = fakeView({
				me: "gm",
				present: [gm, alice],
				feed: [line(1, "Alice", "hi")],
				knocks: [{ actor: "key:bob", name: "Bob", short: "bob" }],
			});

			const t = await mount(fake);
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");

			const rows = rowsOf(t.captureCharFrame());
			const at = rows.findIndex((r) => r.includes(target));
			const x = must(rows[at]).indexOf(target) + 1;
			await t.mockMouse.click(x, at, button, { delayMs: 0 });

			expect(await settle(t)).not.toContain("Ctrl-C again");
			expect(fake.submitted).toEqual([]);
			t.mockInput.pressCtrlC();
			expect(await settle(t)).toContain("Ctrl-C again");
			expect(fake.left()).toBe(0);
			await release();
		});
	});

	test("the pointer the warning's row moves the table under is no click: the next Ctrl-C leaves", async () => {
		const fake = fakeView({
			me: "gm",
			present: [gm, alice],
			feed: [line(1, "Alice", "hi")],
		});

		const t = await mount(fake, 80, 24);
		await t.mockMouse.click(10, 20, undefined, { delayMs: 0 });
		t.mockInput.pressCtrlC();
		expect(await settle(t)).toContain("Ctrl-C again");
		await settle(t);
		t.mockInput.pressCtrlC();
		await settle(t);
		expect(fake.left()).toBe(1);
	});

	test("a GM alone at the table leaves on the first Ctrl-C", async () => {
		const fake = fakeView({ me: "gm", present: [gm] });
		const t = await mount(fake);
		t.mockInput.pressCtrlC();
		await settle(t);
		expect(fake.left()).toBe(1);
	});

	test("/state on the GM's seat toggles a pane with view.debug(), without sending anything", async () => {
		const fake = fakeView({ me: "gm", debug: '{ "seq": 42, "names": {} }' });
		const t = await mount(fake);
		const open = await enter(t, "/state");
		expect(open).toContain("/state");
		expect(open).toContain('{ "seq": 42, "names": {} }');
		expect(await enter(t, "/state")).not.toContain('"seq": 42');
		expect(fake.submitted).toEqual([]);
	});
});

const hintRow = (t: Setup) => rowsOf(t.captureCharFrame()).at(-2) ?? "";

const free = (c: typeof vex) => ({
	...c,
	acting: false,
	mine: false,
	free: true,
});

const party = (...heroes: ReadonlyArray<typeof vex>) =>
	fight(heroes, { active: false });

describe("what the hint row says first", () => {
	test("a player without a hero hears which heroes are free and how to take one", async () => {
		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			combat: party(free(vex), free(sera), { ...brakka, name: "Brakka (Bob)" }),
		});

		const t = await mount(fake, 80, 24);
		expect(hintRow(t)).toBe(
			" free to play: Vex, Sera · /play <name> takes one · /help"
		);
		fake.setCombat(party({ ...vex, acting: false }, free(sera)));
		await settle(t);
		expect(hintRow(t)).not.toContain("free to play");
		expect(hintRow(t)).toContain("Tab completes");
	});

	test("with no hero free, or none in the party yet, a player gets the keys as ever", async () => {
		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			combat: party(brakka),
		});

		const t = await mount(fake, 80, 24);
		expect(hintRow(t)).toContain("Tab completes");
		fake.setCombat(undefined);
		expect(await settle(t)).toContain("Tab completes");
	});

	test("when your hero's turn begins the hint row says so, before the keys", async () => {
		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			combat: fight([
				{ ...vex, acting: false },
				{ ...brakka, acting: true },
			]),
			map: null,
		});

		const t = await mount(fake, 100, 30);
		expect(hintRow(t)).not.toContain("your turn");
		fake.setCombat(fight([vex, { ...brakka, acted: true }]));
		await settle(t);
		expect(hintRow(t)).toBe(
			" your turn · /done ends it · Tab completes · ↑↓ history · PgUp/PgDn scroll · /help · Ctrl-C leaves"
		);
		fake.setMap(courtyard);
		await settle(t);
		expect(hintRow(t)).toStartWith(
			" Vex can reach: speed 5 · your turn · /done ends it"
		);
	});
});

describe("scrolling", () => {
	test("the feed shows the newest lines, and PgUp/PgDn page through older ones", async () => {
		const lines = Array.from({ length: 60 }, (_, i) =>
			line(i + 1, "Bob", `message ${i + 1}`)
		);

		const fake = fakeView({ myName: "Alice", feed: lines });
		const t = await mount(fake, 80, 24);
		expect(t.captureCharFrame()).toContain("message 60");
		t.mockInput.pressKey("\u001B[5~");
		expect(await settle(t)).not.toContain("message 60");
		t.mockInput.pressKey("\u001B[6~");
		t.mockInput.pressKey("\u001B[6~");
		expect(await settle(t)).toContain("message 60");
	});

	test("the mouse wheel scrolls the feed too", async () => {
		const lines = Array.from({ length: 60 }, (_, i) =>
			line(i + 1, "Bob", `message ${i + 1}`)
		);

		const fake = fakeView({ myName: "Alice", feed: lines });
		const t = await mount(fake, 80, 24);

		await times(5, async () => {
			await t.mockMouse.scroll(20, 10, "up");
		});

		expect(await settle(t)).not.toContain("message 60");
	});

	test("new lines arrive at the bottom of the feed", async () => {
		const fake = fakeView({
			myName: "Alice",
			feed: [line(1, "Bob", "old news")],
		});

		const t = await mount(fake, 80, 24);
		fake.setFeed([line(1, "Bob", "old news"), line(2, "Oscar", "fresh news")]);
		const frame = await settle(t);
		expect(frame.indexOf("fresh news")).toBeGreaterThan(
			frame.indexOf("old news")
		);
	});
});

const bandHeight = (rows: ReadonlyArray<string>) =>
	rows.findIndex((r, i) => i > 1 && r.startsWith("└"));

describe("the Draw Steel band", () => {
	const crowd = fight([
		vex,
		spearmen,
		brakka,
		ogre,
		sera,
		sniper,
		...goblins(40),
	]);

	const feed = Array.from({ length: 40 }, (_, i) =>
		line(i + 1, "Bob", `message ${i + 1}`)
	);

	for (const [width, height] of [
		[100, 30],
		[80, 24],
	] as const) {
		test(`at ${width}x${height} a full band leaves the feed, the hint and the input on screen`, async () => {
			const fake = fakeView({
				myName: "Alice",
				present: [gm, alice],
				feed,
				combat: crowd,
			});

			const t = await mount(fake, width, height);
			const frame = t.captureCharFrame();
			const rows = rowsOf(frame);
			expect(rows).toHaveLength(height);
			expect(rows[1]).toContain("round 2");
			expect(bandHeight(rows)).toBeLessThanOrEqual(
				Math.floor((height * 2) / 3)
			);
			expect(frame).toMatch(/\+\d+ more/u);
			expect(frame).toContain("message 40");
			expect(frame).toContain("message 38");
			expect(rows.at(-2)).toContain("Tab completes");
			expect(rows.at(-1)).toStartWith(" >");
		});
	}

	test("with a long reply open too, the band gives way and the feed and input stay", async () => {
		const sheet = Array.from(
			{ length: 30 },
			(_, i) => `sheet line ${i + 1}`
		).join("\n");

		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			feed,
			combat: crowd,
			reply: () => sheet,
		});

		const t = await mount(fake, 80, 24);
		const frame = await enter(t, "/sheet vex");
		const rows = rowsOf(frame);
		expect(rows).toHaveLength(24);
		expect(frame).toContain("sheet line 1");
		expect(frame).toContain("message 40");
		expect(frame).toContain("▶ Vex");
		expect(rows.at(-1)).toStartWith(" >");
	});

	test("a sheet open beside a full fight gives way to the band: every hero's numbers stay", async () => {
		const sheet = Array.from(
			{ length: 30 },
			(_, i) => `sheet line ${i + 1}`
		).join("\n");

		const heroes = [vex, brakka, sera].map((c) => ({ ...c, acting: false }));

		const crowded = fight([...heroes, ogre, spearmen, ...goblins(5)], {
			active: true,
		});

		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			feed,
			combat: crowded,
			reply: () => sheet,
		});

		const t = await mount(fake, 100, 30);
		const frame = await enter(t, "/sheet ogre");
		expect(frame).toContain("sheet line 1");

		for (const part of [
			"Wrath 3",
			"recoveries 6/8",
			"recoveries 4/10",
			"bleeding (save)",
			"Insight 1",
		]) {
			expect(frame).toContain(part);
		}

		expect(frame).not.toMatch(/\+\d+ more/u);
		expect(frame).toContain("message 40");
		expect(rowsOf(frame).at(-1)).toStartWith(" >");
	});

	test("at 80x24 a sheet beside the twelve-combatant fight gets a usable pane, paid for by creatures", async () => {
		const sheet = Array.from(
			{ length: 15 },
			(_, i) => `sheet line ${i + 1}`
		).join("\n");

		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			feed,
			combat: fight(ford),
			reply: () => sheet,
		});

		const t = await mount(fake, 80, 24);
		const frame = await enter(t, "/sheet brann");
		const rows = rowsOf(frame);
		expect(rows).toHaveLength(24);
		const top = rows.findIndex((r) => r.includes("just for you"));
		const bottom = rows.findIndex((r, i) => i > top && r.startsWith("└"));
		expect(bottom - top + 1).toBeGreaterThanOrEqual(7);
		expect(frame).toContain("sheet line 1");
		expect(frame).toContain("sheet line 5");

		for (const part of [
			"wrath 3",
			"ferocity 4",
			"1 surge",
			"weakened (save)",
			"focus 1",
			"dying (dead at -10)",
			"bleeding",
			"dazed (save)",
			"insight 0",
		]) {
			expect(frame).toContain(part);
		}

		const band = rows.slice(0, top).join("\n");
		const more = /\+(?<more>\d+) more/u.exec(band);
		expect(more).not.toBeNull();

		const creatures = [
			"Chief",
			"Bruiser 1",
			"Bruiser 2",
			"Bruiser 3",
			"Bruiser 4",
			"Bruiser 5",
		];

		const dead = ["Cutpurse A", "Slinger A"];

		const shown = [...creatures, ...dead].filter((name) =>
			band.includes(name)
		).length;

		expect(shown + Number(more?.groups?.more)).toBe(8);
		expect(band).toContain("▶");
		expect(frame).toContain("message 40");
		expect(rows.at(-1)).toStartWith(" >");
	});

	test("closing the pane gives the band back its creatures", async () => {
		const sheet = Array.from(
			{ length: 15 },
			(_, i) => `sheet line ${i + 1}`
		).join("\n");

		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			feed,
			combat: fight(ford),
			reply: () => sheet,
		});

		const t = await mount(fake, 80, 24);
		await enter(t, "/sheet brann");
		t.mockInput.pressEscape();
		await Bun.sleep(40);
		const frame = await settle(t);
		expect(frame).not.toContain("sheet line 1");

		for (const n of [1, 2, 3, 4, 5]) {
			expect(frame).toContain(`Bruiser ${n} `);
		}

		expect(frame).not.toMatch(/\+\d+ more/u);
	});

	test("a multi-line reply, like a sheet, opens the pane, and a refusal one line, neither giving the line back", async () => {
		const fake = fakeView({
			myName: "Alice",
			reply: (l) =>
				l === "/sheet vex"
					? "Vex, level 1 Fury\nStamina 14/21"
					: "no hero called bob",
		});

		const t = await mount(fake);
		const frame = await enter(t, "/sheet vex");
		expect(frame).toContain("Vex, level 1 Fury");
		expect(frame).toContain("Stamina 14/21");
		expect(inputRow(t)).not.toContain("/sheet vex");
		t.mockInput.pressEscape();
		await Bun.sleep(40);
		expect(await settle(t)).not.toContain("Vex, level 1 Fury");
		expect(await enter(t, "/sheet bob")).toContain("› no hero called bob");
		expect(inputRow(t)).not.toContain("/sheet bob");
	});

	test("while the view has no party or combat the band shows who is here, until one starts", async () => {
		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			combat: null,
		});

		const t = await mount(fake);
		expect(t.captureCharFrame()).toContain("at the table");
		fake.setCombat(fight([vex, brakka], { active: false }));
		const frame = await settle(t);
		expect(frame).not.toContain("at the table");
		expect(frame).toContain("party");
		expect(frame).toContain("Brakka");
	});
});

describe("below the smallest seat, 72x20", () => {
	for (const [width, height, said] of [
		[71, 24, "widen your terminal to 72 columns · it is 71 wide"],
		[
			80,
			19,
			"make your terminal 20 rows tall for the band and the map · it is 19 tall",
		],
		[60, 16, "make your terminal 72x20 · it is 60x16"],
	] as const) {
		test(`at ${width}x${height} the hint row names the side that is short, and the input still works`, async () => {
			const fake = fakeView({
				myName: "Alice",
				present: [gm, alice],
				feed: [line(1, "Bob", "anyone there?")],
				combat: fight(ford),
			});

			const t = await mount(fake, width, height);
			const frame = t.captureCharFrame();
			const rows = rowsOf(frame);
			expect(rows.at(-2)).toBe(` ${said}`);
			expect(frame).not.toContain("round 2");
			expect(frame).not.toContain("▐");
			expect(frame).toContain("Bob: anyone there?");
			expect(rows.at(-1)).toStartWith(" >");
			await enter(t, "hello");
			expect(fake.submitted).toEqual(["hello"]);
		});
	}

	test("however few rows are left, a reply open too, the input line stays on screen", async () => {
		await inOrder(
			[
				[40, 8],
				[30, 5],
				[30, 4],
				[20, 3],
				[20, 1],
			] as const,
			async ([width, height]) => {
				const fake = fakeView({
					myName: "Alice",
					present: [gm, alice],
					feed: [line(1, "Bob", "anyone there?")],
					reply: () => "help 1\nhelp 2\nhelp 3\nhelp 4",
				});

				const t = await mount(fake, width, height);
				await enter(t, "/help");
				await t.mockInput.typeText("abc");
				await t.settle();
				expect(t.captureCharFrame().split("\n")[height - 1]).toStartWith(" >");
				await release();
			}
		);
	});

	for (const [width, height] of [
		[80, 23],
		[79, 24],
	] as const) {
		test(`at ${width}x${height} the band and the map are there, and nothing asks for more`, async () => {
			const fake = fakeView({
				myName: "Alice",
				present: [gm, alice],
				combat: fight(ford),
				map: courtyard,
			});

			const t = await mount(fake, width, height);
			const frame = t.captureCharFrame();
			expect(frame).not.toContain("your terminal");
			expect(frame).toContain("round 2");
			expect(frame).toContain("map · Courtyard");
		});
	}

	test("at 72x20, the smallest seat, every living combatant's row is in the band", async () => {
		const fake = fakeView({
			myName: "Alice",
			present: [gm, alice],
			combat: fight(ford),
		});

		const t = await mount(fake, 72, 20);
		const frame = t.captureCharFrame();
		expect(frame).not.toContain("your terminal");

		for (const c of ford.filter((k) => k.health !== "dead")) {
			expect(frame).toContain(` ${c.stamina}/${c.max}`);
		}
	});
});

const boxHeight = (rows: ReadonlyArray<string>, title: string) => {
	const top = rows.findIndex((r) => r.startsWith("┌") && r.includes(title));

	if (top === -1) {
		return 0;
	}

	return rows.findIndex((r, i) => i > top && r.startsWith("└")) - top + 1;
};

const kittyTerminal = async (t: Setup, multiplexer = "none") => {
	const { renderer } = t.setup;

	const capabilities = {
		...renderer.capabilities,
		kitty_graphics: true,
		multiplexer,
	};

	Object.defineProperty(renderer, "capabilities", {
		get: () => capabilities,
	});
	renderer.emit(CliRenderEvents.CAPABILITIES, capabilities);

	return await settle(t);
};

describe("the map", () => {
	const feed = Array.from({ length: 40 }, (_, i) =>
		line(i + 1, "Bob", `message ${i + 1}`)
	);

	const seated = (more: Parameters<typeof fakeView>[0] = {}) =>
		fakeView({
			myName: "Alice",
			present: [gm, alice],
			feed,
			combat: fight(ford),
			...more,
		});

	for (const [width, height] of [
		[100, 30],
		[80, 24],
	] as const) {
		test(`at ${width}x${height} band, map, feed and input are all on screen, the feed at least 5 rows`, async () => {
			const t = await mount(seated({ map: courtyard }), width, height);
			const rows = rowsOf(t.captureCharFrame());
			expect(rows).toHaveLength(height);
			expect(rows[1]).toContain("round 2");
			const band = rows.findIndex((r) => r.includes("round 2"));
			const map = rows.findIndex((r) => r.includes("map · Courtyard"));

			const feedTop = rows.findIndex(
				(r) => r.startsWith("┌") && r.includes(" feed ")
			);

			expect(band).toBeLessThan(map);
			expect(map).toBeLessThan(feedTop);
			const mapRows = rows.slice(map, feedTop).join("\n");
			expect(mapRows).toContain("V");
			expect(mapRows).toMatch(/ a b c /u);
			expect(boxHeight(rows, " feed ")).toBeGreaterThanOrEqual(5);

			for (const n of [38, 39, 40]) {
				expect(rows.join("\n")).toContain(`message ${n}`);
			}

			expect(rows.at(-1)).toStartWith(" >");
		});
	}

	for (const [when, roster] of [
		["healthy", sampleFord],
		["mid-fight", sampleFordMidFight],
	] as const) {
		test(`at 80x24 the sample fight ${when} beside The Ford Road: every living combatant's Stamina shows, the feed keeps 3 rows`, async () => {
			const t = await mount(
				seated({ map: fordRoad, combat: fight(roster) }),
				80,
				24
			);

			const rows = rowsOf(t.captureCharFrame());
			expect(rows).toHaveLength(24);
			const bandTop = rows.findIndex((r) => r.includes("round 2"));

			const bandEnd = rows.findIndex(
				(r, i) => i > bandTop && r.startsWith("└")
			);

			const band = rows.slice(bandTop, bandEnd + 1).join("\n");
			const living = roster.filter((c) => c.health !== "dead");

			for (const c of living) {
				expect(showsStamina(band, c)).toBe(true);
			}

			expect(
				Number(/\+(?<more>\d+) more/u.exec(band)?.groups?.more ?? 0)
			).toBeLessThanOrEqual(roster.length - living.length);

			for (const r of rows.slice(bandTop + 1, bandEnd)) {
				expect(r).toMatch(/▐|dead:/u);
			}

			expect(boxHeight(rows, " feed ")).toBeGreaterThanOrEqual(5);
			expect(rows.join("\n")).toContain("message 40");
			expect(rows.at(-1)).toStartWith(" >");
			expect(rows.join("\n")).toContain("map · The Ford Road");
			expect(rows.at(-2)).toContain("/help");
		});
	}

	test("at 100x30 the courtyard fits whole with the band beside it", async () => {
		const t = await mount(
			seated({ map: courtyard, combat: fight([]) }),
			100,
			30
		);

		const rows = rowsOf(t.captureCharFrame());
		expect(boxHeight(rows, "map · Courtyard")).toBe(15);
		expect(rows.join("\n")).toContain("12 ");
	});

	test("the reach label leads the hint row, on the reach tint, and the rest still fits 80 columns", async () => {
		await inOrder(
			[
				[100, 30],
				[80, 24],
			] as const,
			async ([width, height]) => {
				const t = await mount(seated({ map: courtyard }), width, height);
				const hint = rowsOf(t.captureCharFrame()).at(-2) ?? "";
				expect(hint).toStartWith(" Vex can reach: speed 5 · ");
				expect(hint).toEndWith("/help · Ctrl-C leaves");
				expect(hint).not.toContain("...");

				const label = t.setup
					.captureSpans()
					.lines.at(-2)
					?.spans.find((s) => s.text.includes("Vex can reach"));

				expect(label?.bg.equals(RGBA.fromHex(color.reach))).toBe(true);
				await release();
			}
		);
	});

	test("without a map, or before one is loaded, the layout is today's", async () => {
		await inOrder(
			[
				[100, 30],
				[80, 24],
			] as const,
			async ([width, height]) => {
				const seatedBefore = await mount(seated(), width, height);
				const before = seatedBefore.captureCharFrame();

				await release();

				const seatedEmpty = await mount(seated({ map: null }), width, height);
				const empty = seatedEmpty.captureCharFrame();

				expect(empty).toBe(before);
				expect(empty).not.toContain("map ·");
				expect(rowsOf(empty).at(-2)).toContain("Tab completes");
				await release();
			}
		);
	});

	test("a map the host loads appears; one it clears goes", async () => {
		const fake = seated({ map: null });
		const t = await mount(fake, 100, 30);
		fake.setMap(courtyard);
		expect(await settle(t)).toContain("map · Courtyard");
		fake.setMap(undefined);
		expect(await settle(t)).not.toContain("map · Courtyard");
	});

	test("pictures: a terminal without kitty graphics keeps the text map and says why", async () => {
		const fake = seated({ map: courtyard });
		const t = await mount(fake);
		expect(t.captureCharFrame()).not.toContain("/view pictures");
		const frame = await enter(t, "/view pictures");
		expect(frame).toContain("This terminal can't show the map in pictures");
		expect(frame).toContain("map · Courtyard");
		expect(fake.submitted).toEqual([]);
	});

	test("pictures: a kitty terminal starts in pictures, draws squares four columns wide, and lets you opt out to text", async () => {
		const fake = seated({ map: courtyard });
		const t = await mount(fake, 100, 40);
		let rows = rowsOf(await kittyTerminal(t));
		expect(rows.some((r) => r.includes("Courtyard · /view text"))).toBe(true);
		expect(rows.some((r) => r.includes("a   b   c   d   e"))).toBe(true);

		const numbered = rows
			.filter((r) => /^│ +\d+ /u.test(r))
			.map((r) => must(/\d+/u.exec(r))[0]);

		expect(numbered.slice(0, 3)).toEqual(["1", "2", "3"]);
		rows = rowsOf(await enter(t, "/view text"));
		expect(
			rows.some((r) => r.includes("map · Courtyard · /view pictures"))
		).toBe(true);
		rows = rowsOf(await enter(t, "/view pictures"));
		expect(rows.some((r) => r.includes("Courtyard · /view text"))).toBe(true);
		expect(fake.submitted).toEqual([]);
	});

	test("pictures: not through tmux, where images come out as blocks", async () => {
		const fake = seated({ map: courtyard });
		const t = await mount(fake);
		const frame = await kittyTerminal(t, "tmux");
		expect(frame).not.toContain("/view pictures");
		expect(await enter(t, "/view pictures")).toContain(
			"can't show the map in pictures"
		);
	});

	test("/view feed hides it, /view map gives it the room, /view both shares; none is sent", async () => {
		const fake = seated({ map: hall() });
		const t = await mount(fake, 100, 30);
		const shared = boxHeight(rowsOf(t.captureCharFrame()), "map · Great hall");
		expect(shared).toBeGreaterThan(0);

		let rows = rowsOf(await enter(t, "/view feed"));
		expect(boxHeight(rows, "map · Great hall")).toBe(0);
		expect(boxHeight(rows, " feed ")).toBeGreaterThan(5);

		rows = rowsOf(await enter(t, "/view map"));
		const big = boxHeight(rows, "map · Great hall");
		expect(big).toBeGreaterThan(shared);
		expect(boxHeight(rows, " feed ")).toBe(5);
		expect(rows[1]).toContain("round 2");
		expect(rows.at(-1)).toStartWith(" >");

		rows = rowsOf(await enter(t, "/view both"));
		expect(boxHeight(rows, "map · Great hall")).toBe(shared);
		expect(fake.submitted).toEqual([]);
	});

	test("/view alone shows or hides the map; anything else says how", async () => {
		const fake = seated({ map: courtyard });
		const t = await mount(fake);
		expect(await enter(t, "/view")).not.toContain("map · Courtyard");
		expect(await enter(t, "/view")).toContain("map · Courtyard");
		expect(await enter(t, "/view sideways")).toContain(
			"› No token on the map is called 'sideways'; /view <square|who>, or map, feed or both"
		);
		expect(fake.submitted).toEqual([]);
	});

	test("Tab completes /view beside the host's completions", async () => {
		const fake = seated({ map: courtyard, complete: () => [] });
		const t = await mount(fake);
		await t.mockInput.typeText("/view m");
		t.mockInput.pressTab();
		await t.settle();
		expect(inputRow(t)).toContain("> /view map");
	});

	test("a long reply puts the map away while it is open, and Esc brings it back", async () => {
		const sheet = Array.from(
			{ length: 30 },
			(_, i) => `sheet line ${i + 1}`
		).join("\n");

		const fake = seated({ map: courtyard, reply: () => sheet });
		const t = await mount(fake, 80, 24);
		let frame = await enter(t, "/sheet vex");
		expect(frame).toContain("sheet line 1");
		expect(frame).not.toContain("map · Courtyard");
		expect(frame).toContain("message 40");
		expect(rowsOf(frame).at(-1)).toStartWith(" >");
		t.mockInput.pressEscape();
		await Bun.sleep(40);
		frame = await settle(t);
		expect(frame).toContain("map · Courtyard");
	});

	test("/view <who> or <square> centres the map there until the turn passes; none is sent", async () => {
		const fake = seated({ map: hall() });
		const t = await mount(fake, 100, 30);
		expect(
			rowsOf(t.captureCharFrame()).some((r) => / 4 [·x ]+B /u.test(r))
		).toBe(false);
		let rows = rowsOf(await enter(t, "/view brakka"));
		expect(rows.some((r) => r.includes(" 4 · · B "))).toBe(true);
		rows = rowsOf(await enter(t, "/view a1"));
		expect(rows.some((r) => r.includes(" 1 x "))).toBe(true);
		expect(await enter(t, "/view nobody")).toContain(
			"› No token on the map is called 'nobody'; /view <square|who>, or map, feed or both"
		);
		rows = rowsOf(await enter(t, "/view B"));
		expect(rows.some((r) => r.includes(" 4 · · B "))).toBe(true);
		fake.setMap(hall({ acting: "ogre" }));
		rows = rowsOf(await settle(t));
		expect(
			rows.some(
				(r) => r.startsWith("│") && r.includes("26 ") && r.includes(" O ")
			)
		).toBe(true);
		expect(fake.submitted).toEqual([]);
	});

	test("a centred view holds through whatever else changes on the map during the turn", async () => {
		const fake = seated({ map: hall() });
		const t = await mount(fake, 100, 30);
		await enter(t, "/view brakka");
		const moved = hall();
		fake.setMap({
			...moved,
			tokens: moved.tokens.map((k) =>
				k.id === "goblin" ? { ...k, x: k.x + 1 } : k
			),
		});
		expect(rowsOf(await settle(t)).some((r) => r.includes(" 4 · · B "))).toBe(
			true
		);
		fake.setMap(hall({ acting: "ogre" }));
		expect(rowsOf(await settle(t)).some((r) => r.includes(" 4 · · B "))).toBe(
			false
		);
	});

	test("at 80x24, /view map folds the band to two lines so the map gets the rows", async () => {
		const fake = seated({ map: courtyard });
		const t = await mount(fake, 80, 24);
		const rows = rowsOf(await enter(t, "/view map"));
		expect(boxHeight(rows, "map · Courtyard")).toBe(12);
		expect(rows[1]).toContain("round 2");
		expect(boxHeight(rows, " feed ")).toBe(5);
	});

	test("a long reach label keeps the hint row whole: the keys give way, never the label", async () => {
		const label =
			"Bandit Bruiser 2 can reach: 3 of speed 5 left, main action spent";

		const t = await mount(
			seated({ map: { ...courtyard, reachLabel: label } }),
			80,
			24
		);

		expect(rowsOf(t.captureCharFrame()).at(-2)).toBe(` ${label}`);
		await release();
		const short = "Bandit Bruiser 2 can reach: speed 5";

		const u = await mount(
			seated({ map: { ...courtyard, reachLabel: short } }),
			80,
			24
		);

		expect(rowsOf(u.captureCharFrame()).at(-2)).toBe(
			` ${short} · /view · /help`
		);
	});

	test("at 80x24 beside a full band, a reach that doesn't fit points at /view map", async () => {
		const reach = Array.from({ length: 12 * 16 }, (_, i) => ({
			x: i % 16,
			y: Math.floor(i / 16),
		})).filter(({ x, y }) => Math.abs(x - 3) + Math.abs(y - 3) <= 5);

		const crowd = fight([
			{ ...vex, acting: false },
			spearmen,
			brakka,
			ogre,
			sera,
			sniper,
			...goblins(40),
		]);

		const fake = seated({ map: { ...courtyard, reach }, combat: crowd });
		const t = await mount(fake, 80, 24);
		expect(rowsOf(t.captureCharFrame()).at(-2)).toBe(
			" Vex can reach: speed 5 · /view map to see all your reach"
		);
		fake.setCombat(
			fight([vex, spearmen, brakka, ogre, sera, sniper, ...goblins(40)])
		);
		expect(rowsOf(await settle(t)).at(-2)).toBe(
			" Vex can reach: speed 5 · your turn · /done ends it · /view map"
		);
		fake.setCombat(crowd);
		await settle(t);
		const rows = rowsOf(await enter(t, "/view map"));
		expect(rows.at(-2)).toBe(
			" Vex can reach: speed 5 · Tab completes · /view · /help · Ctrl-C leaves"
		);
		await release();

		const goblin = {
			...courtyard,
			reach,
			tokens: courtyard.tokens.map((k) => ({ ...k, acting: false })),
			reachLabel: "Goblin can reach: speed 5",
		};

		goblin.tokens.push({
			...must(courtyard.tokens[1]),
			id: "goblin",
			mark: "g",
			x: 3,
			y: 3,
			acting: true,
		});
		goblin.tokens[0] = { ...must(goblin.tokens[0]), x: 0, y: 11 };
		const u = await mount(seated({ map: goblin, combat: crowd }), 80, 24);
		expect(rowsOf(u.captureCharFrame()).at(-2)).toBe(
			" Goblin can reach: speed 5 · /view map to see all of it"
		);
	});

	test("below the smallest seat the map gives way like the band", async () => {
		const t = await mount(seated({ map: courtyard }), 71, 24);
		const frame = t.captureCharFrame();
		expect(frame).toContain("widen your terminal");
		expect(frame).not.toContain("map · Courtyard");
	});
});
