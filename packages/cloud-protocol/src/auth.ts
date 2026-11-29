import { Clock, Effect, Option, Predicate, Schema } from "effect";

export const HEADER_PUBKEY = "x-sv-pubkey";

export const HEADER_TIMESTAMP = "x-sv-timestamp";

export const HEADER_SIGNATURE = "x-sv-signature";

export const HEADER_NONCE = "x-sv-nonce";

export const HEADER_INTERNAL_SECRET = "x-sv-internal";

const NONCE = /^[A-Za-z0-9_-]{16,64}$/u;

const HOST =
	/^(?:[a-z0-9][a-z0-9.-]{0,252}|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/u;

const NONCE_BYTES = 16;

export const MAX_AUTH_SKEW_MS = 5 * 60_000;

const ED25519_KEY_TYPE = "ssh-ed25519";

const ED25519_RAW_BYTES = 32;

const ED25519_SSH_BLOB_BYTES =
	4 + ED25519_KEY_TYPE.length + 4 + ED25519_RAW_BYTES;

const UTF8 = new TextEncoder();

const UTF8_DECODE = new TextDecoder();

export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

export interface SignedHeaders {
	readonly [HEADER_PUBKEY]: string;
	readonly [HEADER_TIMESTAMP]: string;
	readonly [HEADER_SIGNATURE]: string;
	readonly [HEADER_NONCE]?: string;
}

export interface VerifiedActor {
	readonly fingerprint: string;
	readonly actor: `key:${string}`;
	readonly publicKeyBlob: Uint8Array;
}

export interface VerifiedRequest extends VerifiedActor {
	readonly nonce: string | undefined;
	readonly timestamp: number;
}

export const isNonce = (text: string): boolean => NONCE.test(text);

export const normalizeHost = (host: string): Option.Option<string> => {
	const lower = host.trim().toLowerCase();

	return HOST.test(lower) ? Option.some(lower) : Option.none();
};

export const toBase64 = (bytes: Uint8Array): string => {
	let binary = "";

	for (const byte of bytes) {
		binary += String.fromCodePoint(byte);
	}

	return btoa(binary);
};

export const fromBase64 = (text: string): Option.Option<Uint8Array> => {
	try {
		const binary = atob(text);
		const out = new Uint8Array(binary.length);

		for (let i = 0; i < binary.length; i += 1) {
			out[i] = binary.codePointAt(i) ?? 0;
		}

		return Option.some(out);
	} catch {
		return Option.none();
	}
};

export const toBase64Url = (bytes: Uint8Array): string =>
	toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const fromBase64Url = (text: string): Option.Option<Uint8Array> => {
	const padded = text.replaceAll("-", "+").replaceAll("_", "/");
	const rem = padded.length % 4;

	if (rem === 1) {
		return Option.none();
	}

	const suffix = rem === 0 ? "" : "=".repeat(4 - rem);

	return fromBase64(`${padded}${suffix}`);
};

export const toHex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const readUint32Be = (bytes: Uint8Array, offset: number): number =>
	(bytes[offset] ?? 0) * 16_777_216 +
	(bytes[offset + 1] ?? 0) * 65_536 +
	(bytes[offset + 2] ?? 0) * 256 +
	(bytes[offset + 3] ?? 0);

const writeUint32Be = (target: Uint8Array, offset: number, value: number) => {
	target[offset] = Math.floor(value / 16_777_216) % 256;
	target[offset + 1] = Math.floor(value / 65_536) % 256;
	target[offset + 2] = Math.floor(value / 256) % 256;
	target[offset + 3] = value % 256;
};

export const encodeOpenSshEd25519PublicBlob = (
	rawPublicKey: Uint8Array
): Effect.Effect<Uint8Array, AuthError> => {
	if (rawPublicKey.length !== ED25519_RAW_BYTES) {
		return Effect.fail(
			new AuthError({
				message: `expected ${ED25519_RAW_BYTES}-byte Ed25519 public key, got ${rawPublicKey.length}`,
			})
		);
	}

	const keyType = UTF8.encode(ED25519_KEY_TYPE);
	const out = new Uint8Array(ED25519_SSH_BLOB_BYTES);
	writeUint32Be(out, 0, keyType.length);
	out.set(keyType, 4);
	writeUint32Be(out, 4 + keyType.length, rawPublicKey.length);
	out.set(rawPublicKey, 8 + keyType.length);

	return Effect.succeed(out);
};

export const extractEd25519RawFromPublicBlob = (
	blob: Uint8Array
): Option.Option<Uint8Array> => {
	if (blob.length !== ED25519_SSH_BLOB_BYTES) {
		return Option.none();
	}

	const typeLen = readUint32Be(blob, 0);

	if (typeLen !== ED25519_KEY_TYPE.length) {
		return Option.none();
	}

	const keyType = UTF8_DECODE.decode(blob.subarray(4, 4 + typeLen));

	if (keyType !== ED25519_KEY_TYPE) {
		return Option.none();
	}

	const keyLenOffset = 4 + typeLen;
	const keyLen = readUint32Be(blob, keyLenOffset);

	if (keyLen !== ED25519_RAW_BYTES) {
		return Option.none();
	}

	return Option.some(blob.slice(keyLenOffset + 4));
};

const toBufferSource = (bytes: Uint8Array): ArrayBuffer => {
	const copy = new Uint8Array(bytes.length);
	copy.set(bytes);

	return copy.buffer;
};

export const sha256Bytes = (
	data: Uint8Array
): Effect.Effect<Uint8Array, AuthError> =>
	Effect.tryPromise({
		try: async () =>
			new Uint8Array(
				await crypto.subtle.digest("SHA-256", toBufferSource(data))
			),
		catch: (cause) =>
			new AuthError({
				message: `sha256 failed: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			}),
	});

export const sha256Hex = (
	data: Uint8Array | string
): Effect.Effect<string, AuthError> =>
	Effect.map(
		sha256Bytes(Predicate.isString(data) ? UTF8.encode(data) : data),
		toHex
	);

export const fingerprintOfPublicBlob = (
	publicKeyBlob: Uint8Array
): Effect.Effect<string, AuthError> =>
	Effect.map(
		sha256Bytes(publicKeyBlob),
		(digest) => `SHA256:${toBase64(digest).replace(/[=]+$/u, "")}`
	);

interface Binding {
	readonly host: string;
	readonly nonce: string;
}

const canonicalPayload = Effect.fn("cloudAuth.canonicalPayload")(function* (
	method: string,
	pathAndQuery: string,
	timestamp: string,
	body: Uint8Array | string,
	binding: Option.Option<Binding>
) {
	const bodyHash = yield* sha256Hex(body);
	const verb = method.toUpperCase();

	return UTF8.encode(
		Option.match(binding, {
			onNone: () => `${verb}\n${pathAndQuery}\n${timestamp}\n${bodyHash}`,
			onSome: ({ host, nonce }) =>
				`${verb}\n${host}\n${pathAndQuery}\n${timestamp}\n${nonce}\n${bodyHash}`,
		})
	);
});

const hostOrFail = (host: string): Effect.Effect<string, AuthError> =>
	Effect.fromOption(normalizeHost(host)).pipe(
		Effect.mapError(
			(cause) => new AuthError({ message: "invalid auth host", cause })
		)
	);

const freshNonce = (): string =>
	toHex(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));

const signingBinding = Effect.fn("cloudAuth.signingBinding")(function* (
	host: string | undefined,
	nonce: string | undefined
): Effect.fn.Return<Option.Option<Binding>, AuthError> {
	if (host === undefined && nonce === undefined) {
		return Option.none();
	}

	if (nonce !== undefined && !isNonce(nonce)) {
		return yield* new AuthError({ message: "invalid auth nonce" });
	}

	const bound = host === undefined ? "" : yield* hostOrFail(host);

	return Option.some({ host: bound, nonce: nonce ?? freshNonce() });
});

export interface SignRequestInput {
	readonly privateKey: CryptoKey;
	readonly publicKeyBlob: Uint8Array;
	readonly method: string;
	readonly pathAndQuery: string;
	readonly body?: Uint8Array | string;
	readonly host?: string;
	readonly nonce?: string;
	readonly nowMs?: number;
}

export const signRequest = Effect.fn("cloudAuth.signRequest")(function* (
	input: SignRequestInput
): Effect.fn.Return<SignedHeaders, AuthError> {
	const now = input.nowMs ?? (yield* Clock.currentTimeMillis);
	const timestamp = String(now);
	const binding = yield* signingBinding(input.host, input.nonce);

	const payload = yield* canonicalPayload(
		input.method,
		input.pathAndQuery,
		timestamp,
		input.body ?? new Uint8Array(0),
		binding
	);

	const signature = yield* Effect.tryPromise({
		try: async () =>
			new Uint8Array(
				await crypto.subtle.sign(
					"Ed25519",
					input.privateKey,
					toBufferSource(payload)
				)
			),
		catch: (cause) =>
			new AuthError({
				message: `Ed25519 sign failed: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			}),
	});

	return {
		[HEADER_PUBKEY]: toBase64(input.publicKeyBlob),
		[HEADER_TIMESTAMP]: timestamp,
		[HEADER_SIGNATURE]: toBase64Url(signature),
		...Option.match(binding, {
			onNone: () => ({}),
			onSome: ({ nonce }) => ({ [HEADER_NONCE]: nonce }),
		}),
	};
});

export interface VerifyRequestInput {
	readonly headers:
		| Headers
		| SignedHeaders
		| Readonly<Record<string, string | undefined>>;
	readonly method: string;
	readonly pathAndQuery: string;
	readonly body?: Uint8Array | string;
	readonly host?: string;
	readonly expectedHost?: string;
	readonly requireNonce?: boolean;
	readonly nowMs?: number;
	readonly maxSkewMs?: number;
}

const headerOf = (
	headers:
		| Headers
		| SignedHeaders
		| Readonly<Record<string, string | undefined>>,
	name: string
): string | undefined => {
	if (headers instanceof Headers) {
		return headers.get(name) ?? undefined;
	}

	const lower = name.toLowerCase();

	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			return Predicate.isString(value) ? value : undefined;
		}
	}

	return undefined;
};

const verifiedHost = Effect.fn("cloudAuth.verifiedHost")(function* (
	host: string | undefined,
	expectedHost: string | undefined
): Effect.fn.Return<string, AuthError> {
	const seen = host === undefined ? undefined : yield* hostOrFail(host);

	const expected =
		expectedHost === undefined ? undefined : yield* hostOrFail(expectedHost);

	if (seen !== undefined && expected !== undefined && seen !== expected) {
		return yield* new AuthError({
			message: "request host does not match the expected host",
		});
	}

	return expected ?? seen ?? "";
});

const verifyingBinding = Effect.fn("cloudAuth.verifyingBinding")(function* (
	input: VerifyRequestInput,
	nonce: string | undefined
): Effect.fn.Return<Option.Option<Binding>, AuthError> {
	const strict =
		Object.is(input.requireNonce, true) || input.expectedHost !== undefined;

	if (nonce === undefined) {
		if (strict) {
			return yield* new AuthError({ message: "missing auth nonce" });
		}

		return Option.none();
	}

	if (!isNonce(nonce)) {
		return yield* new AuthError({ message: "malformed auth nonce" });
	}

	const host = yield* verifiedHost(input.host, input.expectedHost);

	return Option.some({ host, nonce });
});

export const verifyRequest = Effect.fn("cloudAuth.verifyRequest")(function* (
	input: VerifyRequestInput
): Effect.fn.Return<VerifiedRequest, AuthError> {
	const pubkeyB64 = headerOf(input.headers, HEADER_PUBKEY);
	const timestampText = headerOf(input.headers, HEADER_TIMESTAMP);
	const signatureB64Url = headerOf(input.headers, HEADER_SIGNATURE);
	const nonce = headerOf(input.headers, HEADER_NONCE);

	if (
		pubkeyB64 === undefined ||
		timestampText === undefined ||
		signatureB64Url === undefined
	) {
		return yield* new AuthError({
			message: "missing SSH key authentication headers",
		});
	}

	if (!/^\d{1,16}$/u.test(timestampText)) {
		return yield* new AuthError({ message: "invalid auth timestamp" });
	}

	const timestamp = Number(timestampText);
	const now = input.nowMs ?? (yield* Clock.currentTimeMillis);
	const maxSkew = input.maxSkewMs ?? MAX_AUTH_SKEW_MS;

	if (Math.abs(now - timestamp) > maxSkew) {
		return yield* new AuthError({
			message: "request timestamp is outside the allowed clock skew window",
		});
	}

	const publicKeyBlob = Option.getOrUndefined(fromBase64(pubkeyB64));

	if (publicKeyBlob === undefined) {
		return yield* new AuthError({ message: "malformed public key header" });
	}

	const rawKey = Option.getOrUndefined(
		extractEd25519RawFromPublicBlob(publicKeyBlob)
	);

	if (rawKey === undefined) {
		return yield* new AuthError({
			message: "unsupported public key (only ssh-ed25519 keys are accepted)",
		});
	}

	const signatureBytes = Option.getOrUndefined(fromBase64Url(signatureB64Url));

	if (signatureBytes === undefined || signatureBytes.length !== 64) {
		return yield* new AuthError({ message: "malformed Ed25519 signature" });
	}

	const binding = yield* verifyingBinding(input, nonce);

	const payload = yield* canonicalPayload(
		input.method,
		input.pathAndQuery,
		timestampText,
		input.body ?? new Uint8Array(0),
		binding
	);

	const cryptoKey = yield* Effect.tryPromise({
		try: async () =>
			await crypto.subtle.importKey(
				"raw",
				toBufferSource(rawKey),
				"Ed25519",
				false,
				["verify"]
			),
		catch: (cause) =>
			new AuthError({
				message: `invalid Ed25519 public key: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			}),
	});

	const valid = yield* Effect.tryPromise({
		try: async () =>
			await crypto.subtle.verify(
				"Ed25519",
				cryptoKey,
				toBufferSource(signatureBytes),
				toBufferSource(payload)
			),
		catch: (cause) =>
			new AuthError({
				message: `signature verification error: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			}),
	});

	if (!Object.is(valid, true)) {
		return yield* new AuthError({ message: "invalid Ed25519 signature" });
	}

	const fingerprint = yield* fingerprintOfPublicBlob(publicKeyBlob);

	return {
		fingerprint,
		actor: `key:${fingerprint}`,
		publicKeyBlob,
		nonce,
		timestamp,
	};
});
