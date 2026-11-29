import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { BunServices } from "@effect/platform-bun";
import { TableEngine } from "@supervillain/cloud";
import {
	ClientFrameSchema,
	ReplyFrame,
	ServerFrameSchema,
	HEADER_NONCE,
	SnapshotFrame,
	verifyRequest,
	WelcomeFrame,
} from "@supervillain/cloud-protocol";
import type { ServerFrame } from "@supervillain/cloud-protocol";
import { SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	SqlRow,
} from "@supervillain/platform-do";
import { loadHostKey } from "@supervillain/ssh";
import {
	ConfigProvider,
	Effect,
	FiberSet,
	Function,
	Layer,
	Match,
	Option,
	Result,
	Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";

import {
	bundleCampaign,
	bundleFingerprint,
	collectCampaignFiles,
	isSyncedPath,
} from "../src/cloud/bundle.ts";
import {
	confirmed,
	resolveEdgeUrl,
	resolveEndpoint,
	resolveGatewaySecrets,
} from "../src/cloud/cli.ts";
import {
	bridgeCloudMcp,
	postCloudMcp,
	pullCloudCampaign,
	signedFetch,
} from "../src/cloud/client.ts";
import { openRemoteSeat } from "../src/cloud/remoteSeat.ts";
import type { RemoteTransport } from "../src/cloud/remoteSeat.ts";
import { signerFromPem } from "../src/cloud/signer.ts";

const EXAMPLE_CAMPAIGN = path.join(
	import.meta.dirname,
	"../../../examples/campaign"
);

const GM_ACTOR = "key:gm";

const GM_FINGERPRINT = "SHA256:gm";

const GM_BUCKET = "127.0.0.1";

const decodeRow = Schema.decodeUnknownOption(SqlRowSchema);

const decodeClientOption = Schema.decodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const encodeServerOption = Schema.encodeOption(
	Schema.fromJsonString(ServerFrameSchema)
);

const sqliteLayer = (db: Database) => {
	const sql: DoSqlStorageLike = {
		exec: (query, ...bindings) => ({
			toArray: (): ReadonlyArray<SqlRow> =>
				db
					.query(query)
					.all(...bindings)
					.flatMap((row) => {
						const parsed = decodeRow(row);

						return Option.isSome(parsed) ? [parsed.value] : [];
					}),
		}),
	};

	const tx: DoTransactionSyncLike = {
		transactionSync: <A>(closure: () => A): A => {
			const run = db.transaction(closure);

			return run();
		},
	};

	return SqlEngine.layer(sql, tx);
};

describe("Cloudflare-hosted CLI and SeatContainer integration", () => {
	test("signs HTTP requests with GmKey Ed25519 PEM matching @supervillain/ssh fingerprint", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "sv-cloud-key-"));

		try {
			const hostKey = await loadHostKey(path.join(dir, "gm_key"));
			const signer = await Effect.runPromise(signerFromPem(hostKey.pem));

			expect(signer.fingerprint).toBe(hostKey.fingerprint);

			const body = JSON.stringify({ test: 1 });

			const headers = await Effect.runPromise(
				signer.sign({
					method: "POST",
					pathAndQuery: "/api/handles/ana/claim",
					body,
				})
			);

			const verified = await Effect.runPromise(
				verifyRequest({
					headers,
					method: "POST",
					pathAndQuery: "/api/handles/ana/claim",
					body,
				})
			);

			expect(verified.fingerprint).toBe(hostKey.fingerprint);
			expect(verified.actor).toBe(`key:${hostKey.fingerprint}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("bundles examples/campaign, loads it into TableEngine, and drives openRemoteSeat live", async () => {
		const bundled = await Effect.runPromise(
			bundleCampaign(EXAMPLE_CAMPAIGN).pipe(Effect.provide(BunServices.layer))
		);

		expect(bundled.compiled.ruleset).toBe("draw-steel");
		expect(Object.keys(bundled.compiled.heroes)).toContain("brann");
		expect(Object.keys(bundled.compiled.maps)).toContain("ford-road");
		expect(bundled.files.length).toBeGreaterThan(5);

		const db = new Database(":memory:");

		try {
			const tableLayer = TableEngine.layer({
				handle: "ana",
				table: "ford",
			}).pipe(Layer.provide(sqliteLayer(db)));

			const result = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const engine = yield* TableEngine;
						const fork = yield* FiberSet.makeRuntime();
						yield* engine.updateContent({ compiled: bundled.compiled });

						const listeners = new Set<(text: string) => void>();

						const emit = (frame: ServerFrame) => {
							const encoded = encodeServerOption(frame);

							if (Option.isSome(encoded)) {
								for (const fn of listeners) {
									fn(encoded.value);
								}
							}
						};

						const transport: RemoteTransport = {
							send: (raw) => {
								const decoded = decodeClientOption(raw);

								if (Option.isNone(decoded)) {
									return;
								}

								fork(
									Match.value(decoded.value).pipe(
										Match.tags({
											Hello: () =>
												Effect.gen(function* () {
													yield* engine.registerSeat({
														seatId: "gm-ws",
														actor: GM_ACTOR,
														role: "gm",
														fingerprint: GM_FINGERPRINT,
														bucket: GM_BUCKET,
														admitted: true,
													});

													const snapshot = yield* engine.projectSnapshot(
														"gm",
														GM_ACTOR
													);

													emit(
														WelcomeFrame.make({
															room: "ford",
															ruleset: "draw-steel",
															role: "gm",
															admitted: true,
															invited: false,
															snapshot,
														})
													);
												}),
											Submit: (frame) =>
												Effect.gen(function* () {
													const reply = yield* engine.handleLine(
														"gm",
														GM_ACTOR,
														frame.line,
														frame.surface
													);

													const replyFrame = ((): ServerFrame => {
														if (reply.kind === "message") {
															return ReplyFrame.make({
																id: frame.id,
																text: reply.text,
															});
														}

														if (reply.kind === "refusal") {
															return ReplyFrame.make({
																id: frame.id,
																error: reply.text,
															});
														}

														if (reply.kind === "done") {
															return ReplyFrame.make({
																id: frame.id,
																lines: [...reply.lines],
															});
														}

														return ReplyFrame.make({ id: frame.id });
													})();

													emit(replyFrame);

													const snapshot = yield* engine.projectSnapshot(
														"gm",
														GM_ACTOR
													);

													emit(SnapshotFrame.make({ snapshot }));
												}),
										}),
										Match.orElse(() => Effect.void)
									)
								);
							},
							onMessage: (listener) => {
								listeners.add(listener);

								return () => {
									listeners.delete(listener);
								};
							},
							onClose: () => Function.constVoid,
							close: Function.constVoid,
						};

						const seat = yield* openRemoteSeat(transport, {
							actor: GM_ACTOR,
							fingerprint: GM_FINGERPRINT,
							bucket: GM_BUCKET,
							cols: 120,
							rows: 40,
							leave: Function.constVoid,
						});

						const view = seat.tableView();
						expect(view).toBeDefined();

						const heroErr = yield* Effect.promise(async () =>
							view === undefined ? "no view" : await view.submit("/hero brann")
						);

						const mapErr = yield* Effect.promise(async () =>
							view === undefined
								? "no view"
								: await view.submit("/map ford-road")
						);

						return {
							heroErr,
							mapErr,
							party: view?.party?.(),
							map: view?.map?.(),
							hasPrep: view?.prep !== undefined,
						};
					})
				).pipe(Effect.provide(tableLayer))
			);

			expect(result.heroErr).toBeUndefined();
			expect(result.mapErr).toBeUndefined();
			expect(result.party?.some((member) => member.id === "brann")).toBe(true);
			expect(result.map?.name).toBeDefined();
			expect(result.hasPrep).toBe(true);
		} finally {
			db.close();
		}
	});
});

const resolveWith = async (
	resolve: typeof resolveEndpoint,
	flag: Option.Option<string>,
	env: Record<string, string>
) =>
	await Effect.runPromise(
		Effect.result(resolve(flag)).pipe(
			Effect.provideService(
				ConfigProvider.ConfigProvider,
				ConfigProvider.fromEnv({ env })
			)
		)
	);

const failureMessage = (
	outcome: Result.Result<string, { readonly message: string }>
): string => (Result.isFailure(outcome) ? outcome.failure.message : "");

describe("cloud CLI edge URL has no built-in default", () => {
	test("push, pull, claim, watch, and status fail clearly without --url or SUPERVILLAIN_CLOUD_URL", async () => {
		const none = await resolveWith(resolveEndpoint, Option.none(), {});

		const blank = await resolveWith(resolveEndpoint, Option.some(""), {
			SUPERVILLAIN_CLOUD_URL: "  ",
		});

		expect(Result.isFailure(none)).toBe(true);
		expect(failureMessage(none)).toBe(
			"no Cloudflare edge URL: pass --url https://<host> or set SUPERVILLAIN_CLOUD_URL"
		);
		expect(failureMessage(blank)).toBe(failureMessage(none));
	});

	test("gateway fails clearly without --edge-url or SUPERVILLAIN_EDGE_URL", async () => {
		const none = await resolveWith(resolveEdgeUrl, Option.none(), {
			SUPERVILLAIN_CLOUD_URL: "https://edge.test",
		});

		expect(failureMessage(none)).toBe(
			"no Cloudflare edge URL: pass --edge-url https://<host> or set SUPERVILLAIN_EDGE_URL"
		);
	});

	test("the flag wins over the env var, the env var fills in, and a non-URL is refused", async () => {
		const flagged = await resolveWith(
			resolveEndpoint,
			Option.some("https://flag.test"),
			{ SUPERVILLAIN_CLOUD_URL: "https://env.test" }
		);

		const fromEnv = await resolveWith(resolveEndpoint, Option.none(), {
			SUPERVILLAIN_CLOUD_URL: "https://env.test",
		});

		const edge = await resolveWith(resolveEdgeUrl, Option.none(), {
			SUPERVILLAIN_EDGE_URL: "https://edge.test",
		});

		const bogus = await resolveWith(
			resolveEndpoint,
			Option.some("edge.test"),
			{}
		);

		expect([flagged, fromEnv, edge].map(Result.getOrUndefined)).toEqual([
			"https://flag.test",
			"https://env.test",
			"https://edge.test",
		]);
		expect(failureMessage(bogus)).toBe(
			"--url must be a full URL like https://<host>, not edge.test"
		);
	});
});

interface Captured {
	readonly method: string;
	readonly pathAndQuery: string;
	readonly host: string;
	readonly headers: Headers;
	readonly body: Uint8Array;
}

const UTF8 = new TextEncoder();

const withServer = async <A>(
	respond: (captured: Captured) => Response,
	run: (endpoint: string, seen: ReadonlyArray<Captured>) => Promise<A>
): Promise<A> => {
	const seen: Array<Captured> = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const url = new URL(request.url);

			const captured: Captured = {
				method: request.method,
				pathAndQuery: `${url.pathname}${url.search}`,
				host: request.headers.get("host") ?? "",
				headers: request.headers,
				body: new Uint8Array(await request.arrayBuffer()),
			};

			seen.push(captured);

			return respond(captured);
		},
	});

	try {
		return await run(`http://127.0.0.1:${server.port}`, seen);
	} finally {
		await server.stop(true);
	}
};

type Signer = Effect.Success<ReturnType<typeof signerFromPem>>;

const withSigner = async <A>(
	run: (signer: Signer) => Promise<A>
): Promise<A> => {
	const dir = mkdtempSync(path.join(tmpdir(), "sv-cloud-signer-"));

	try {
		const hostKey = await loadHostKey(path.join(dir, "gm_key"));
		const signer = await Effect.runPromise(signerFromPem(hostKey.pem));

		return await run(signer);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const clientLayer = Layer.mergeAll(FetchHttpClient.layer, BunServices.layer);

const runClient = async <A, E>(
	effect: Effect.Effect<A, E, Layer.Success<typeof clientLayer>>
) =>
	await Effect.runPromise(
		Effect.result(effect).pipe(Effect.provide(clientLayer))
	);

const messageOf = (
	outcome: Result.Result<unknown, { readonly message: string }>
): string => (Result.isFailure(outcome) ? outcome.failure.message : "");

const PULLED_LOG = '{"seq":1}\n{"seq":2}\n';

const pullBody = (
	files: ReadonlyArray<{ readonly path: string; readonly content: string }>
) => ({
	handle: "ana",
	table: "ford",
	ruleset: "draw-steel",
	seq: 3,
	logJsonl: PULLED_LOG,
	files: files.map((file) => ({ ...file, sha256: "0" })),
});

type ServedBody =
	| ReturnType<typeof pullBody>
	| { readonly ok: boolean }
	| { readonly error: string };

const jsonResponse = (body: ServedBody, status = 200): Response =>
	Response.json(body, { status });

const listFiles = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
		.toSorted();

const tempDir = (prefix: string) =>
	mkdtempSync(path.join(tmpdir(), `sv-cloud-${prefix}-`));

const verifyStrict = async (captured: Captured, expectedHost: string) =>
	await Effect.runPromise(
		Effect.result(
			verifyRequest({
				headers: captured.headers,
				method: captured.method,
				pathAndQuery: captured.pathAndQuery,
				body: captured.body,
				expectedHost,
				requireNonce: true,
			})
		)
	);

describe("signed cloud requests bind host, nonce, and raw body bytes", () => {
	test("signedFetch sends the exact signed bytes with a nonce the edge verifies strictly", async () => {
		await withSigner(async (signer) => {
			const body = JSON.stringify({ name: "Brann ✦ of the ford" });

			await withServer(
				() => jsonResponse({ ok: true }),
				async (endpoint, seen) => {
					const outcome = await runClient(
						signedFetch(
							endpoint,
							signer,
							"PUT",
							"/api/tables/ana/ford/push",
							body
						)
					);

					const [captured] = seen;

					expect(Result.isSuccess(outcome)).toBe(true);
					expect(seen).toHaveLength(1);
					expect(captured?.body).toEqual(UTF8.encode(body));
					expect(captured?.host).toBe(new URL(endpoint).host);
					expect(captured?.headers.get(HEADER_NONCE)).toMatch(
						/^[A-Za-z0-9_-]{16,64}$/u
					);

					if (captured === undefined) {
						return;
					}

					const strict = await verifyStrict(captured, new URL(endpoint).host);
					const otherHost = await verifyStrict(captured, "edge.test");

					expect(Result.getOrUndefined(strict)?.fingerprint).toBe(
						signer.fingerprint
					);
					expect(messageOf(otherHost)).toBe("invalid Ed25519 signature");
				}
			);
		});
	});
});

const scanFingerprint = async () =>
	await Effect.runPromise(
		collectCampaignFiles(EXAMPLE_CAMPAIGN).pipe(
			Effect.map(bundleFingerprint),
			Effect.provide(BunServices.layer)
		)
	);

describe("cloud watch only pushes when the campaign changes", () => {
	test("bundleFingerprint is order-independent and moves on edits, renames, and deletions", () => {
		const kept = [
			{ path: "campaign.yaml", sha256: "a" },
			{ path: "scenes/ford.md", sha256: "b" },
		];

		const files = [...kept, { path: "heroes/brann.yaml", sha256: "c" }];
		const base = bundleFingerprint(files);

		expect(bundleFingerprint(files.toReversed())).toBe(base);
		expect(
			bundleFingerprint([...kept, { path: "heroes/brann.yaml", sha256: "d" }])
		).not.toBe(base);
		expect(
			bundleFingerprint([...kept, { path: "heroes/vex.yaml", sha256: "c" }])
		).not.toBe(base);
		expect(bundleFingerprint(kept)).not.toBe(base);
	});

	test("scanning an unchanged campaign twice gives the same fingerprint", async () => {
		const [first, second] = await Promise.all([
			scanFingerprint(),
			scanFingerprint(),
		]);

		expect(first).toBe(second);
	});
});

const pullUnsafe = async (signer: Signer, unsafe: string) => {
	const dir = tempDir("unsafe");

	try {
		const outcome = await withServer(
			() =>
				jsonResponse(
					pullBody([
						{ path: "campaign.yaml", content: "rules: draw-steel\n" },
						{ path: unsafe, content: "pwned" },
					])
				),
			async (endpoint) =>
				await runClient(pullCloudCampaign(endpoint, signer, "ana", "ford", dir))
		);

		return { message: messageOf(outcome), written: listFiles(dir) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

describe("cloud pull is lock-checked, allowlisted, and atomic", () => {
	test("isSyncedPath allows exactly what push syncs", () => {
		const allowed = [
			"campaign.yaml",
			"table.md",
			"heroes/brann.yaml",
			"scenes/act-one/ford.md",
			"art/ford.png",
		];

		const refused = [
			"events.jsonl",
			"events.lock",
			".git/config",
			".env",
			"/etc/passwd",
			"../campaign.yaml",
			"heroes/../../x",
			"heroes/./brann.yaml",
			"heroes/.env",
			"heroes//brann.yaml",
			"heroes/",
			"heroes",
			"foo\\bar",
			"heroes/a\\b.yaml",
			"heroes/a\u0001.yaml",
			"notes/secret.md",
		];

		expect(allowed.filter((rel) => !isSyncedPath(rel))).toEqual([]);
		expect(refused.filter(isSyncedPath)).toEqual([]);
	});

	test("refuses to pull while events.lock exists, before any request", async () => {
		const dir = tempDir("locked");

		try {
			writeFileSync(path.join(dir, "events.lock"), "");

			await withSigner(async (signer) => {
				await withServer(
					() => jsonResponse(pullBody([])),
					async (endpoint, seen) => {
						const outcome = await runClient(
							pullCloudCampaign(endpoint, signer, "ana", "ford", dir)
						);

						expect(messageOf(outcome)).toBe(
							"cannot pull while a local host holds events.lock; stop supervillain host first"
						);
						expect(seen).toHaveLength(0);
						expect(listFiles(dir)).toEqual(["events.lock"]);
					}
				);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejects unsafe pulled paths without writing anything", async () => {
		await withSigner(async (signer) => {
			const unsafePaths = [".git/config", "events.lock", "foo\\bar"];

			const outcomes = await Promise.all(
				unsafePaths.map(async (unsafe) => await pullUnsafe(signer, unsafe))
			);

			expect(outcomes).toEqual(
				unsafePaths.map((unsafe) => ({
					message: `refusing to pull unsafe path ${JSON.stringify(unsafe)}`,
					written: [],
				}))
			);
		});
	});

	test("writes events.jsonl and allowed files by atomic rename, leaving no temp files", async () => {
		const dir = tempDir("atomic");

		try {
			writeFileSync(path.join(dir, "events.jsonl"), "old\n");
			mkdirSync(path.join(dir, "scenes"));

			const outcome = await withSigner(
				async (signer) =>
					await withServer(
						() =>
							jsonResponse(
								pullBody([
									{ path: "campaign.yaml", content: "rules: draw-steel\n" },
									{ path: "scenes/act-one/ford.md", content: "# Ford\n" },
								])
							),
						async (endpoint) =>
							await runClient(
								pullCloudCampaign(endpoint, signer, "ana", "ford", dir)
							)
					)
			);

			expect(Result.getOrUndefined(outcome)?.seq).toBe(3);
			expect(listFiles(dir)).toEqual([
				"campaign.yaml",
				"events.jsonl",
				"scenes/act-one/ford.md",
			]);
			expect(readFileSync(path.join(dir, "events.jsonl"), "utf-8")).toBe(
				PULLED_LOG
			);
			expect(
				readFileSync(path.join(dir, "scenes/act-one/ford.md"), "utf-8")
			).toBe("# Ford\n");
			expect(existsSync(path.join(dir, "events.lock"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

const collect = (stream: PassThrough): Array<string> => {
	const written: Array<string> = [];

	stream.on("data", (chunk: Buffer) => {
		written.push(chunk.toString());
	});

	return written;
};

describe("cloud mcp bridges stdio JSON-RPC to the signed edge", () => {
	test("posts each line signed, writes replies, and skips 202 notifications", async () => {
		await withSigner(async (signer) => {
			await withServer(
				(captured) =>
					new TextDecoder().decode(captured.body).includes('"id"')
						? new Response('{"jsonrpc":"2.0","id":1,\n"result":{}}', {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						: new Response(null, { status: 202 }),
				async (endpoint, seen) => {
					const stdin = new PassThrough();
					const stdout = new PassThrough();
					const written = collect(stdout);

					stdin.end(
						'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n'
					);

					const outcome = await runClient(
						bridgeCloudMcp(endpoint, signer, "ana", "ford", {
							stdin,
							stdout,
							stderr: new PassThrough(),
						})
					);

					const verified = await Promise.all(
						seen.map(
							async (captured) =>
								await verifyStrict(captured, new URL(endpoint).host)
						)
					);

					expect(Result.isSuccess(outcome)).toBe(true);
					expect(seen.map((captured) => captured.pathAndQuery)).toEqual([
						"/mcp/ana/ford",
						"/mcp/ana/ford",
					]);
					expect(written.join("")).toBe(
						'{"jsonrpc":"2.0","id":1,"result":{}}\n'
					);
					expect(verified.every(Result.isSuccess)).toBe(true);
				}
			);
		});
	});

	test("a refused request with an id comes back as a JSON-RPC error", async () => {
		await withSigner(async (signer) => {
			await withServer(
				() => jsonResponse({ error: "not your table" }, 403),
				async (endpoint) => {
					const reply = await runClient(
						postCloudMcp(endpoint, signer, "ana", "ford", "{}")
					);

					const stdin = new PassThrough();
					const stdout = new PassThrough();
					const written = collect(stdout);
					stdin.end('{"jsonrpc":"2.0","id":"q1","method":"tools/list"}\n');

					await runClient(
						bridgeCloudMcp(endpoint, signer, "ana", "ford", {
							stdin,
							stdout,
							stderr: new PassThrough(),
						})
					);

					expect(messageOf(reply)).toBe("not your table");
					expect(written.join("")).toBe(
						'{"jsonrpc":"2.0","id":"q1","error":{"code":-32603,"message":"not your table"}}\n'
					);
				}
			);
		});
	});
});

const secretsWith = async (
	requireHostKey: boolean,
	env: Record<string, string>
) =>
	await Effect.runPromise(
		Effect.result(resolveGatewaySecrets(requireHostKey)).pipe(
			Effect.provideService(
				ConfigProvider.ConfigProvider,
				ConfigProvider.fromEnv({ env })
			)
		)
	);

describe("cloud gateway keeps a durable host key and the internal secret", () => {
	test("local dev runs without either, a container needs both", async () => {
		const local = await secretsWith(false, {});
		const container = await secretsWith(false, { SUPERVILLAIN_CONTAINER: "1" });
		const required = await secretsWith(true, {});

		const keyOnly = await secretsWith(false, {
			SUPERVILLAIN_SEAT_HOST_KEY: "pem",
		});

		const both = await secretsWith(false, {
			SUPERVILLAIN_CONTAINER: "1",
			SUPERVILLAIN_SEAT_HOST_KEY: "pem",
			SUPERVILLAIN_INTERNAL_SECRET: "s3cret",
		});

		expect(Result.isSuccess(local)).toBe(true);
		expect(Result.map(local, (found) => found.inContainer)).toEqual(
			Result.succeed(false)
		);
		expect(messageOf(container)).toContain("SUPERVILLAIN_SEAT_HOST_KEY");
		expect(messageOf(required)).toContain("SUPERVILLAIN_SEAT_HOST_KEY");
		expect(messageOf(keyOnly)).toContain("SUPERVILLAIN_INTERNAL_SECRET");
		expect(
			Option.getOrUndefined(
				Option.flatMap(Result.getSuccess(both), (found) => found.hostKeyPem)
			)
		).toBe("pem");
	});
});

describe("cloud gateway speaks the PROXY protocol only inside the container", () => {
	test("SUPERVILLAIN_CONTAINER=1 marks the gateway as in a container", async () => {
		const local = await secretsWith(false, {
			SUPERVILLAIN_SEAT_HOST_KEY: "pem",
			SUPERVILLAIN_INTERNAL_SECRET: "s3cret",
		});

		const container = await secretsWith(false, {
			SUPERVILLAIN_CONTAINER: "1",
			SUPERVILLAIN_SEAT_HOST_KEY: "pem",
			SUPERVILLAIN_INTERNAL_SECRET: "s3cret",
		});

		const other = await secretsWith(false, {
			SUPERVILLAIN_CONTAINER: "0",
			SUPERVILLAIN_SEAT_HOST_KEY: "pem",
			SUPERVILLAIN_INTERNAL_SECRET: "s3cret",
		});

		expect(Result.map(local, (found) => found.inContainer)).toEqual(
			Result.succeed(false)
		);
		expect(Result.map(container, (found) => found.inContainer)).toEqual(
			Result.succeed(true)
		);
		expect(Result.map(other, (found) => found.inContainer)).toEqual(
			Result.succeed(false)
		);
	});
});

describe("cloud reset says what it erases", () => {
	test("without --yes it names everything reset destroys", async () => {
		const refused = await Effect.runPromise(
			Effect.result(confirmed(false, "ana/ford"))
		);

		const accepted = await Effect.runPromise(
			Effect.result(confirmed(true, "ana/ford"))
		);

		const message = messageOf(refused);

		for (const erased of [
			"event log",
			"R2 snapshot",
			"content",
			"seats",
			"knocks",
			"live state",
			"push",
		]) {
			expect(message).toContain(erased);
		}

		expect(message).not.toContain("\u2014");
		expect(Result.isSuccess(accepted)).toBe(true);
	});
});
