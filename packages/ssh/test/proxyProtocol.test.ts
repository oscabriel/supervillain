import { describe, expect, test } from "bun:test";
import { connect } from "node:net";
import type { Socket } from "node:net";

import { Clock, Effect, Exit, Option } from "effect";

import {
	addressBucket,
	parseProxyV1Header,
	PROXY_V1_MAX_BYTES,
	SshError,
} from "../src/index.ts";
import type { ExecSession, ServeOptions } from "../src/index.ts";
import { effect } from "./effect.ts";
import { testServer } from "./server.ts";
import { ssh2Client, ssh2Exec } from "./ssh2client.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const text = (data: Uint8Array) => new TextDecoder().decode(data);

const parsed = (line: string) => parseProxyV1Header(bytes(line));

const reasonOf = (line: string) => {
	const header = parsed(line);

	return header.kind === "invalid" ? header.reason : header.kind;
};

const echoAddress = (session: ExecSession) =>
	Effect.sync(() => {
		session.write(session.info.remoteAddress);

		return 0;
	});

const proxyServer = (options: Partial<ServeOptions> = {}) =>
	testServer({
		allowGuests: true,
		proxyProtocol: true,
		onExec: echoAddress,
		...options,
	});

const tcp = (port: number) =>
	Effect.acquireRelease(
		Effect.callback<Socket, SshError>((resume) => {
			const socket = connect(port, "127.0.0.1");
			socket.once("connect", () => {
				resume(Effect.succeed(socket));
			});
			socket.once("error", (cause) => {
				resume(Effect.fail(new SshError({ message: cause.message, cause })));
			});
		}),
		(socket) =>
			Effect.sync(() => {
				socket.destroy();
			})
	);

const proxied = (port: number, ...parts: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const socket = yield* tcp(port);

		for (const [i, part] of parts.entries()) {
			if (i > 0) {
				yield* Effect.sleep("20 millis");
			}

			socket.write(part);
		}

		return yield* ssh2Client({ sock: socket, keyboard: true });
	});

const remoteAddressVia = (port: number, ...parts: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const client = yield* proxied(port, ...parts);

		return (yield* ssh2Exec(client, "who")).stdout;
	});

const cutOff = (port: number, payload: string | undefined) =>
	Effect.gen(function* () {
		const socket = yield* tcp(port);
		const start = yield* Clock.currentTimeMillis;

		const heard = yield* Effect.callback<string>((resume) => {
			let received = "";
			socket.on("data", (data: Uint8Array) => {
				received += text(data);
			});
			socket.once("close", () => {
				resume(Effect.succeed(received));
			});

			if (payload !== undefined) {
				socket.write(payload);
			}
		}).pipe(Effect.timeout("3 seconds"));

		return { heard, ms: (yield* Clock.currentTimeMillis) - start };
	});

const greetingOf = (port: number, header: string | undefined) =>
	Effect.gen(function* () {
		const socket = yield* tcp(port);

		return yield* Effect.callback<string>((resume) => {
			socket.once("data", (data: Uint8Array) => {
				resume(Effect.succeed(text(data)));
			});

			if (header !== undefined) {
				socket.write(header);
			}
		}).pipe(Effect.timeout("300 millis"), Effect.option);
	});

describe("parseProxyV1Header", () => {
	test("reads a TCP4 header and keeps the bytes after it", () => {
		const header = parsed(
			"PROXY TCP4 203.0.113.42 127.0.0.1 54321 2222\r\nSSH-2.0-x\r\n"
		);

		expect(header.kind).toBe("proxied");

		if (header.kind !== "proxied") {
			return;
		}

		expect(header.family).toBe("TCP4");
		expect(header.address).toBe("203.0.113.42");
		expect(header.port).toBe(54_321);
		expect(text(header.rest)).toBe("SSH-2.0-x\r\n");
	});

	test("reads a TCP6 header and lowercases its source", () => {
		const header = parsed("PROXY TCP6 2001:DB8::1 ::1 54321 2222\r\n");

		expect(header.kind).toBe("proxied");

		if (header.kind !== "proxied") {
			return;
		}

		expect(header.family).toBe("TCP6");
		expect(header.address).toBe("2001:db8::1");
		expect(header.rest.length).toBe(0);
	});

	test("reads the longest TCP6 header", () => {
		const full = "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff";
		const line = `PROXY TCP6 ${full} ${full} 65535 65535\r\n`;

		expect(parsed(line).kind).toBe("proxied");
	});

	test("reads UNKNOWN with or without its trailing fields", () => {
		expect(parsed("PROXY UNKNOWN\r\n").kind).toBe("unknown");
		expect(parsed("PROXY UNKNOWN ::1 ::1 1 2\r\n").kind).toBe("unknown");

		const longest = `PROXY UNKNOWN ${"x".repeat(PROXY_V1_MAX_BYTES - 16)}\r\n`;

		expect(bytes(longest).length).toBe(PROXY_V1_MAX_BYTES);
		expect(parsed(longest).kind).toBe("unknown");
	});

	test("waits for more bytes while a header could still arrive", () => {
		expect(parsed("").kind).toBe("incomplete");
		expect(parsed("PRO").kind).toBe("incomplete");
		expect(parsed("PROXY TCP4 203.0").kind).toBe("incomplete");
		expect(parsed(`PROXY ${"x".repeat(PROXY_V1_MAX_BYTES - 7)}`).kind).toBe(
			"incomplete"
		);
	});

	test("refuses anything that is not a strict header", () => {
		const refused = [
			"SSH-2.0-OpenSSH_9.9\r\n",
			"proxy TCP4 203.0.113.42 127.0.0.1 1 2\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 1 2\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 1 2\r\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 1\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 1 2 3\r\n",
			"PROXY TCP4  203.0.113.42 127.0.0.1 1 2\r\n",
			"PROXY TCP4 256.0.113.42 127.0.0.1 1 2\r\n",
			"PROXY TCP4 2001:db8::1 ::1 1 2\r\n",
			"PROXY TCP6 203.0.113.42 127.0.0.1 1 2\r\n",
			"PROXY TCP6 fe80::1%eth0 ::1 1 2\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 65536 2\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 01 2\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 -1 2\r\n",
			"PROXY TCP4 203.0.113.42 127.0.0.1 1 x\r\n",
			"PROXY UDP4 203.0.113.42 127.0.0.1 1 2\r\n",
			"PROXY UNKNOWNX\r\n",
			"PROXY \r\n",
			"PROXY TCP4 203.0.113.42\t127.0.0.1 1 2\r\n",
			"PROXY UNKNOWN é\r\n",
			`PROXY UNKNOWN ${"x".repeat(PROXY_V1_MAX_BYTES - 15)}\r\n`,
			`PROXY ${"x".repeat(PROXY_V1_MAX_BYTES)}`,
		];

		for (const line of refused) {
			expect([line, parsed(line).kind]).toEqual([line, "invalid"]);
		}

		expect(reasonOf(`PROXY ${"x".repeat(200)}`)).toContain(
			`${PROXY_V1_MAX_BYTES} bytes`
		);
	});
});

describe("serve with proxyProtocol", () => {
	effect("a TCP4 header names the client the session sees", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer();

			expect(
				yield* remoteAddressVia(
					server.port,
					"PROXY TCP4 203.0.113.42 127.0.0.1 54321 2222\r\n"
				)
			).toBe("203.0.113.42");
		})
	);

	effect("a TCP6 header names the client the session sees", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer();

			expect(
				yield* remoteAddressVia(
					server.port,
					"PROXY TCP6 2001:db8::1 ::1 54321 2222\r\n"
				)
			).toBe("2001:db8::1");
		})
	);

	effect("a header split across packets still reads", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer();

			expect(
				yield* remoteAddressVia(
					server.port,
					"PROXY TCP4 198.51",
					".100.7 127.0.0.1 5",
					"4321 2222\r\n"
				)
			).toBe("198.51.100.7");
		})
	);

	effect("UNKNOWN keeps the proxy's own address", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer();

			expect(yield* remoteAddressVia(server.port, "PROXY UNKNOWN\r\n")).toBe(
				"127.0.0.1"
			);
		})
	);

	effect(
		"each proxied address gets its own connection cap",
		() =>
			Effect.gen(function* () {
				const server = yield* proxyServer();

				const distinct = yield* Effect.forEach(
					Array.from({ length: 9 }, (_, i) => i + 1),
					(n) =>
						proxied(
							server.port,
							`PROXY TCP4 203.0.113.${n} 127.0.0.1 40000 2222\r\n`
						),
					{ concurrency: "unbounded" }
				);

				expect(distinct.length).toBe(9);

				const same = `PROXY TCP4 198.51.100.9 127.0.0.1 40000 2222\r\n`;

				const held = yield* Effect.forEach(
					Array.from({ length: 8 }, (_, i) => i),
					() => proxied(server.port, same),
					{ concurrency: 1 }
				);

				expect(held.length).toBe(8);

				const ninth = yield* Effect.exit(proxied(server.port, same));

				expect(Exit.isFailure(ninth)).toBe(true);
			}),
		20_000
	);

	effect("a TCP6 client shares its cap with its /64", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer({
				limits: { connectionsPerAddress: 1 },
			});

			expect(addressBucket("2001:db8:1:2::5")).toBe("2001:db8:1:2::/64");

			yield* proxied(server.port, "PROXY TCP6 2001:db8:1:2::5 ::1 1 2\r\n");

			const sibling = yield* Effect.exit(
				proxied(server.port, "PROXY TCP6 2001:db8:1:2::6 ::1 1 2\r\n")
			);

			expect(Exit.isFailure(sibling)).toBe(true);

			yield* proxied(server.port, "PROXY TCP6 2001:db8:1:3::5 ::1 1 2\r\n");
		})
	);

	effect(
		"a missing, malformed, or oversized header is cut before the handshake",
		() =>
			Effect.gen(function* () {
				const server = yield* proxyServer();

				const payloads = [
					"SSH-2.0-OpenSSH_9.9\r\n",
					"PROXY TCP4 999.0.113.42 127.0.0.1 54321 2222\r\n",
					"PROXY TCP4 203.0.113.42 127.0.0.1 54321 2222\n",
					`PROXY UNKNOWN ${"x".repeat(120)}`,
				];

				for (const payload of payloads) {
					const { heard, ms } = yield* cutOff(server.port, payload);

					expect([payload, heard]).toEqual([payload, ""]);
					expect(ms).toBeLessThan(1000);
				}
			})
	);

	effect("a proxy that sends nothing is cut at the header deadline", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer({ timeouts: { proxyHeaderMs: 150 } });

			const silent = yield* cutOff(server.port, undefined);

			expect(silent.heard).toBe("");
			expect(silent.ms).toBeGreaterThanOrEqual(100);
			expect(silent.ms).toBeLessThan(1500);

			const stalled = yield* cutOff(server.port, "PROXY TCP4 203.0");

			expect(stalled.heard).toBe("");
			expect(stalled.ms).toBeLessThan(1500);
		})
	);

	effect("sockets still waiting on a header count against the server cap", () =>
		Effect.gen(function* () {
			const server = yield* proxyServer({ limits: { connections: 2 } });

			yield* tcp(server.port);
			yield* tcp(server.port);

			const third = yield* cutOff(server.port, undefined);

			expect(third.heard).toBe("");
			expect(third.ms).toBeLessThan(1000);
		})
	);

	effect("only a proxied server waits for the header before it speaks", () =>
		Effect.gen(function* () {
			const plain = yield* testServer({
				allowGuests: true,
				onExec: echoAddress,
			});

			const behind = yield* proxyServer();

			const header = "PROXY TCP4 203.0.113.42 127.0.0.1 1 2\r\n";

			expect(
				Option.getOrUndefined(yield* greetingOf(plain.port, undefined))
			).toStartWith("SSH-2.0-supervillain");
			expect(Option.isNone(yield* greetingOf(behind.port, undefined))).toBe(
				true
			);
			expect(
				Option.getOrUndefined(yield* greetingOf(behind.port, header))
			).toStartWith("SSH-2.0-supervillain");
		})
	);
});
