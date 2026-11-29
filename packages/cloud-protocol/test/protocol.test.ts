import { describe, expect, test } from "bun:test";

import { ifDefined } from "@supervillain/domain";
import { Effect, Option } from "effect";

import {
	decodeClientFrame,
	decodeServerFrame,
	encodeClientFrame,
	encodeOpenSshEd25519PublicBlob,
	encodeServerFrame,
	extractEd25519RawFromPublicBlob,
	fingerprintOfPublicBlob,
	HEADER_NONCE,
	HelloFrame,
	isReservedHandle,
	isSandboxId,
	isTableName,
	makeSandboxId,
	normalizeHost,
	parseCloudAddress,
	randomSandboxId,
	SANDBOX_PREFIX,
	signRequest,
	verifyRequest,
	WelcomeFrame,
} from "../src/index.ts";

const generateWebCryptoKeyPair = async () => {
	const pair = await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	]);

	if (!("privateKey" in pair) || !("publicKey" in pair)) {
		throw new Error("expected Ed25519 key pair");
	}

	const rawPublic = new Uint8Array(
		await crypto.subtle.exportKey("raw", pair.publicKey)
	);

	const publicKeyBlob = await Effect.runPromise(
		encodeOpenSshEd25519PublicBlob(rawPublic)
	);

	return { privateKey: pair.privateKey, rawPublic, publicKeyBlob };
};

describe("@supervillain/cloud-protocol", () => {
	test("signs and verifies Ed25519 SSH-key HTTP requests and rejects tampering or replay skew", async () => {
		const { privateKey, rawPublic, publicKeyBlob } =
			await generateWebCryptoKeyPair();

		const extracted = extractEd25519RawFromPublicBlob(publicKeyBlob);
		expect(Option.isSome(extracted)).toBe(true);
		expect(Option.getOrUndefined(extracted)).toEqual(rawPublic);

		const expectedFp = await Effect.runPromise(
			fingerprintOfPublicBlob(publicKeyBlob)
		);

		expect(expectedFp).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u);

		const body = JSON.stringify({ hello: "world" });
		const nowMs = 1_760_000_000_000;

		const headers = await Effect.runPromise(
			signRequest({
				privateKey,
				publicKeyBlob,
				method: "PUT",
				pathAndQuery: "/api/tables/ana/den/push",
				body,
				nowMs,
			})
		);

		const verified = await Effect.runPromise(
			verifyRequest({
				headers,
				method: "PUT",
				pathAndQuery: "/api/tables/ana/den/push",
				body,
				nowMs: nowMs + 1000,
			})
		);

		expect(verified.fingerprint).toBe(expectedFp);
		expect(verified.actor).toBe(`key:${expectedFp}`);

		const tampered = await Effect.runPromise(
			Effect.flip(
				verifyRequest({
					headers,
					method: "PUT",
					pathAndQuery: "/api/tables/ana/den/push",
					body: JSON.stringify({ hello: "tampered" }),
					nowMs: nowMs + 1000,
				})
			)
		);

		expect(tampered.message).toBe("invalid Ed25519 signature");

		const stale = await Effect.runPromise(
			Effect.flip(
				verifyRequest({
					headers,
					method: "PUT",
					pathAndQuery: "/api/tables/ana/den/push",
					body,
					nowMs: nowMs + 10 * 60_000,
				})
			)
		);

		expect(stale.message).toContain("clock skew");
	});

	test("binds signatures to host, nonce, and raw body bytes", async () => {
		const { privateKey, publicKeyBlob } = await generateWebCryptoKeyPair();
		const body = new Uint8Array([0x7b, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x7d]);
		const nowMs = 1_760_000_000_000;
		const pathAndQuery = "/api/tables/ana/den/push?v=1";

		const headers = await Effect.runPromise(
			signRequest({
				privateKey,
				publicKeyBlob,
				method: "put",
				pathAndQuery,
				body,
				host: "Edge.Example.Test:8443",
				nowMs,
			})
		);

		const nonce = headers[HEADER_NONCE];
		expect(nonce).toMatch(/^[0-9a-f]{32}$/u);

		const strict = (
			overrides: Partial<{
				readonly headers: Readonly<Record<string, string | undefined>>;
				readonly body: Uint8Array | string;
				readonly expectedHost: string;
				readonly host: string;
			}>
		) =>
			verifyRequest({
				headers: overrides.headers ?? headers,
				method: "PUT",
				pathAndQuery,
				body: overrides.body ?? body,
				expectedHost: overrides.expectedHost ?? "edge.example.test:8443",
				requireNonce: true,
				nowMs: nowMs + 1000,
				...ifDefined(overrides.host, (host) => ({ host })),
			});

		const verified = await Effect.runPromise(
			strict({ host: "EDGE.example.test:8443" })
		);

		expect(verified.nonce).toBe(nonce);
		expect(verified.timestamp).toBe(nowMs);

		const wrongHost = await Effect.runPromise(
			Effect.flip(strict({ expectedHost: "evil.example.test:8443" }))
		);

		expect(wrongHost.message).toBe("invalid Ed25519 signature");

		const mismatchedHost = await Effect.runPromise(
			Effect.flip(strict({ host: "evil.example.test:8443" }))
		);

		expect(mismatchedHost.message).toContain("does not match");

		const missingNonce = await Effect.runPromise(
			Effect.flip(
				strict({ headers: { ...headers, [HEADER_NONCE]: undefined } })
			)
		);

		expect(missingNonce.message).toBe("missing auth nonce");

		const malformedNonce = await Effect.runPromise(
			Effect.flip(
				strict({ headers: { ...headers, [HEADER_NONCE]: "short\n" } })
			)
		);

		expect(malformedNonce.message).toBe("malformed auth nonce");

		const swappedNonce = await Effect.runPromise(
			Effect.flip(
				strict({ headers: { ...headers, [HEADER_NONCE]: "a".repeat(32) } })
			)
		);

		expect(swappedNonce.message).toBe("invalid Ed25519 signature");

		const mutated = Uint8Array.from(body);
		mutated[1] = 0xfd;

		const mutatedBody = await Effect.runPromise(
			Effect.flip(strict({ body: mutated }))
		);

		expect(mutatedBody.message).toBe("invalid Ed25519 signature");

		const lossy = await Effect.runPromise(
			Effect.flip(strict({ body: new TextDecoder().decode(body) }))
		);

		expect(lossy.message).toBe("invalid Ed25519 signature");

		const legacyReader = await Effect.runPromise(
			Effect.flip(
				verifyRequest({
					headers,
					method: "PUT",
					pathAndQuery,
					body,
					nowMs: nowMs + 1000,
				})
			)
		);

		expect(legacyReader.message).toBe("invalid Ed25519 signature");

		const downgraded = await Effect.runPromise(
			Effect.flip(
				verifyRequest({
					headers: { ...headers, [HEADER_NONCE]: undefined },
					method: "PUT",
					pathAndQuery,
					body,
					nowMs: nowMs + 1000,
				})
			)
		);

		expect(downgraded.message).toBe("invalid Ed25519 signature");
	});

	test("signs with a caller nonce and rejects a malformed one or a bad host", async () => {
		const { privateKey, publicKeyBlob } = await generateWebCryptoKeyPair();
		const nonce = "Nonce_0123456789-abcdef";

		const headers = await Effect.runPromise(
			signRequest({
				privateKey,
				publicKeyBlob,
				method: "GET",
				pathAndQuery: "/api/lobby",
				host: "edge.example.test",
				nonce,
				nowMs: 1_760_000_000_000,
			})
		);

		expect(headers[HEADER_NONCE]).toBe(nonce);

		const verified = await Effect.runPromise(
			verifyRequest({
				headers,
				method: "GET",
				pathAndQuery: "/api/lobby",
				expectedHost: "edge.example.test",
				nowMs: 1_760_000_000_000,
			})
		);

		expect(verified.nonce).toBe(nonce);

		const badNonce = await Effect.runPromise(
			Effect.flip(
				signRequest({
					privateKey,
					publicKeyBlob,
					method: "GET",
					pathAndQuery: "/api/lobby",
					host: "edge.example.test",
					nonce: "too short",
				})
			)
		);

		expect(badNonce.message).toBe("invalid auth nonce");

		const badHost = await Effect.runPromise(
			Effect.flip(
				signRequest({
					privateKey,
					publicKeyBlob,
					method: "GET",
					pathAndQuery: "/api/lobby",
					host: "edge.example.test\nGET",
				})
			)
		);

		expect(badHost.message).toBe("invalid auth host");
		expect(Option.getOrUndefined(normalizeHost(" A.Example:443 "))).toBe(
			"a.example:443"
		);
		expect(Option.getOrUndefined(normalizeHost("[::1]:8787"))).toBe(
			"[::1]:8787"
		);
		expect(Option.isNone(normalizeHost("a b"))).toBe(true);
	});

	test("legacy unbound signatures still verify and report no nonce", async () => {
		const { privateKey, publicKeyBlob } = await generateWebCryptoKeyPair();
		const nowMs = 1_760_000_000_000;

		const headers = await Effect.runPromise(
			signRequest({
				privateKey,
				publicKeyBlob,
				method: "POST",
				pathAndQuery: "/api/handles/ana/claim",
				body: "{}",
				nowMs,
			})
		);

		expect(HEADER_NONCE in headers).toBe(false);

		const verified = await Effect.runPromise(
			verifyRequest({
				headers,
				method: "POST",
				pathAndQuery: "/api/handles/ana/claim",
				body: new TextEncoder().encode("{}"),
				nowMs,
			})
		);

		expect(verified.nonce).toBeUndefined();
		expect(verified.timestamp).toBe(nowMs);

		const strict = await Effect.runPromise(
			Effect.flip(
				verifyRequest({
					headers,
					method: "POST",
					pathAndQuery: "/api/handles/ana/claim",
					body: "{}",
					requireNonce: true,
					nowMs,
				})
			)
		);

		expect(strict.message).toBe("missing auth nonce");
	});

	test("reserves the sandbox handle and mints addressable sandbox ids", () => {
		expect(isReservedHandle("sandbox")).toBe(true);
		expect(SANDBOX_PREFIX).toBe("sb-");

		const samples = [
			"",
			"0",
			"0123456789abcdef",
			"FFFFFFFFFFFF",
			"zz-not-hex-at-all",
			"9a8b7c6d5e4f3a2b1c0d",
			crypto.randomUUID(),
		];

		for (const sample of samples) {
			const id = makeSandboxId(sample);
			expect(id).toMatch(/^sb-[0-9a-f]{12}$/u);
			expect(isSandboxId(id)).toBe(true);
			expect(isTableName(id)).toBe(true);
		}

		for (let i = 0; i < 64; i += 1) {
			const id = randomSandboxId();
			expect(isSandboxId(id)).toBe(true);
			expect(isTableName(id)).toBe(true);
		}

		expect(makeSandboxId("0123456789abcdef")).toBe("sb-0123456789ab");
		expect(isSandboxId("sb-0123456789a")).toBe(false);
		expect(isSandboxId("sb-0123456789AB")).toBe(false);
		expect(isSandboxId("den")).toBe(false);

		expect(parseCloudAddress("sandbox/den")).toEqual({ kind: "none" });
		expect(parseCloudAddress("sandbox/sb-0123456789ab~abc")).toEqual({
			kind: "table",
			handle: "sandbox",
			table: "sb-0123456789ab",
			invite: "abc",
		});
	});

	test("parses full table, invite, shorthand, and lobby SSH usernames", () => {
		expect(parseCloudAddress("ana/den")).toEqual({
			kind: "table",
			handle: "ana",
			table: "den",
		});
		expect(parseCloudAddress("ana/den~abc123")).toEqual({
			kind: "table",
			handle: "ana",
			table: "den",
			invite: "abc123",
		});
		expect(parseCloudAddress("den")).toEqual({ kind: "short", table: "den" });
		expect(parseCloudAddress("")).toEqual({ kind: "none" });
	});

	test("round-trips ClientFrame and ServerFrame messages through Effect Schema", async () => {
		const clientEncoded = await Effect.runPromise(
			encodeClientFrame(
				HelloFrame.make({
					actor: "key:SHA256:abc",
					fingerprint: "SHA256:abc",
					bucket: "127.0.0.1",
					cols: 120,
					rows: 40,
				})
			)
		);

		const clientDecoded = await Effect.runPromise(
			decodeClientFrame(clientEncoded)
		);

		expect(clientDecoded._tag).toBe("Hello");

		const bare = await Effect.runPromise(
			encodeClientFrame(HelloFrame.make({ cols: 80, rows: 24 }))
		);

		const bareDecoded = await Effect.runPromise(decodeClientFrame(bare));

		expect(bareDecoded).toEqual(HelloFrame.make({ cols: 80, rows: 24 }));

		const serverEncoded = await Effect.runPromise(
			encodeServerFrame(
				WelcomeFrame.make({
					room: "den",
					ruleset: "draw-steel",
					role: "player",
					admitted: true,
					invited: false,
					snapshot: {
						seq: 2,
						ruleset: "draw-steel",
						present: [{ actor: "gm", label: "GM", gm: true }],
						feed: [
							{ seq: 1, who: "GM", kind: "say", text: "Welcome", gm: true },
						],
						party: [],
					},
				})
			)
		);

		const serverDecoded = await Effect.runPromise(
			decodeServerFrame(serverEncoded)
		);

		expect(serverDecoded._tag).toBe("Welcome");
	});
});
