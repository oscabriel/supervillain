import { createPrivateKey, createPublicKey } from "node:crypto";

import {
	AuthError,
	encodeOpenSshEd25519PublicBlob,
	fingerprintOfPublicBlob,
	fromBase64,
	signRequest,
} from "@supervillain/cloud-protocol";
import type { SignedHeaders } from "@supervillain/cloud-protocol";
import { ifDefined } from "@supervillain/domain";
import { Effect, Option, Predicate } from "effect";

export interface CloudSigner {
	readonly fingerprint: string;
	readonly publicKeyBlob: Uint8Array;
	readonly sign: (input: {
		readonly method: string;
		readonly pathAndQuery: string;
		readonly body?: Uint8Array | string;
		readonly host?: string;
		readonly nonce?: string;
		readonly nowMs?: number;
	}) => Effect.Effect<SignedHeaders, AuthError>;
}

const ED25519_RAW_BYTES = 32;

const ED25519_PKCS8_PREFIX = new Uint8Array([
	0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
	0x22, 0x04, 0x20,
]);

const OPENSSH_MAGIC = "openssh-key-v1\0";

const UTF8_DECODE = new TextDecoder();

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
	const copy = new Uint8Array(bytes.length);
	copy.set(bytes);

	return copy.buffer;
};

const toBytes = (exported: string | Buffer): Uint8Array =>
	Predicate.isString(exported)
		? new TextEncoder().encode(exported)
		: new Uint8Array(exported);

const readUint32Be = (bytes: Uint8Array, offset: number): number =>
	(bytes[offset] ?? 0) * 16_777_216 +
	(bytes[offset + 1] ?? 0) * 65_536 +
	(bytes[offset + 2] ?? 0) * 256 +
	(bytes[offset + 3] ?? 0);

const readSshBytes = (
	bytes: Uint8Array,
	offset: number
): Option.Option<{ readonly value: Uint8Array; readonly next: number }> => {
	if (offset + 4 > bytes.length) {
		return Option.none();
	}

	const len = readUint32Be(bytes, offset);
	const start = offset + 4;
	const end = start + len;

	if (end > bytes.length) {
		return Option.none();
	}

	return Option.some({ value: bytes.subarray(start, end), next: end });
};

interface ExtractedKeyMaterial {
	readonly pkcs8: Uint8Array;
	readonly rawPublic: Uint8Array;
}

const extractOpenSshPrivateSection = (
	raw: Uint8Array
): Option.Option<Uint8Array> => {
	if (raw.length < OPENSSH_MAGIC.length) {
		return Option.none();
	}

	if (
		UTF8_DECODE.decode(raw.subarray(0, OPENSSH_MAGIC.length)) !== OPENSSH_MAGIC
	) {
		return Option.none();
	}

	const cipher = Option.getOrUndefined(readSshBytes(raw, OPENSSH_MAGIC.length));

	if (cipher === undefined || UTF8_DECODE.decode(cipher.value) !== "none") {
		return Option.none();
	}

	const kdf = Option.getOrUndefined(readSshBytes(raw, cipher.next));

	if (kdf === undefined || UTF8_DECODE.decode(kdf.value) !== "none") {
		return Option.none();
	}

	const kdfOpts = Option.getOrUndefined(readSshBytes(raw, kdf.next));

	if (kdfOpts === undefined || kdfOpts.next + 4 > raw.length) {
		return Option.none();
	}

	if (readUint32Be(raw, kdfOpts.next) < 1) {
		return Option.none();
	}

	const pubSection = Option.getOrUndefined(readSshBytes(raw, kdfOpts.next + 4));

	if (pubSection === undefined) {
		return Option.none();
	}

	const privSection = Option.getOrUndefined(readSshBytes(raw, pubSection.next));

	if (privSection === undefined || privSection.value.length < 8) {
		return Option.none();
	}

	return Option.some(privSection.value);
};

const extractEd25519FromSection = (
	sec: Uint8Array
): Option.Option<ExtractedKeyMaterial> => {
	if (readUint32Be(sec, 0) !== readUint32Be(sec, 4)) {
		return Option.none();
	}

	const keyType = Option.getOrUndefined(readSshBytes(sec, 8));

	if (
		keyType === undefined ||
		UTF8_DECODE.decode(keyType.value) !== "ssh-ed25519"
	) {
		return Option.none();
	}

	const pubKey = Option.getOrUndefined(readSshBytes(sec, keyType.next));

	if (pubKey === undefined || pubKey.value.length !== ED25519_RAW_BYTES) {
		return Option.none();
	}

	const privKey = Option.getOrUndefined(readSshBytes(sec, pubKey.next));

	if (privKey === undefined || privKey.value.length < ED25519_RAW_BYTES) {
		return Option.none();
	}

	const seed = privKey.value.subarray(0, ED25519_RAW_BYTES);
	const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
	pkcs8.set(ED25519_PKCS8_PREFIX, 0);
	pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);

	return Option.some({ pkcs8, rawPublic: new Uint8Array(pubKey.value) });
};

const parseOpenSshEd25519 = (
	pemText: string
): Option.Option<ExtractedKeyMaterial> => {
	const match =
		/-----BEGIN OPENSSH PRIVATE KEY-----(?<body>[\s\S]+?)-----END OPENSSH PRIVATE KEY-----/u.exec(
			pemText
		);

	const body = match?.groups?.body?.replaceAll(/\s+/gu, "");

	if (body === undefined) {
		return Option.none();
	}

	return fromBase64(body).pipe(
		Option.flatMap(extractOpenSshPrivateSection),
		Option.flatMap(extractEd25519FromSection)
	);
};

const extractKeyMaterial = (
	pem: Buffer
): Effect.Effect<ExtractedKeyMaterial, AuthError> => {
	const openSsh = parseOpenSshEd25519(pem.toString("utf-8"));

	if (Option.isSome(openSsh)) {
		return Effect.succeed(openSsh.value);
	}

	return Effect.try({
		try: () => {
			const nodeKey = createPrivateKey(pem);

			if (nodeKey.asymmetricKeyType !== "ed25519") {
				throw new Error(
					`cloud auth requires an ed25519 GM key, not ${nodeKey.asymmetricKeyType ?? "unknown"}`
				);
			}

			const pkcs8 = toBytes(nodeKey.export({ format: "der", type: "pkcs8" }));

			const spki = toBytes(
				createPublicKey(nodeKey).export({ format: "der", type: "spki" })
			);

			return { pkcs8, rawPublic: spki.slice(spki.length - ED25519_RAW_BYTES) };
		},
		catch: (cause) =>
			new AuthError({
				message: Predicate.isError(cause) ? cause.message : String(cause),
				cause,
			}),
	});
};

export const signerFromPem = Effect.fn("cloudSigner.fromPem")(function* (
	pem: Buffer
): Effect.fn.Return<CloudSigner, AuthError> {
	const exported = yield* extractKeyMaterial(pem);

	const publicKeyBlob = yield* encodeOpenSshEd25519PublicBlob(
		exported.rawPublic
	);

	const fingerprint = yield* fingerprintOfPublicBlob(publicKeyBlob);

	const privateKey = yield* Effect.tryPromise({
		try: async () =>
			await crypto.subtle.importKey(
				"pkcs8",
				toArrayBuffer(exported.pkcs8),
				"Ed25519",
				false,
				["sign"]
			),
		catch: (cause) =>
			new AuthError({
				message: `cannot import Ed25519 key into WebCrypto: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			}),
	});

	return {
		fingerprint,
		publicKeyBlob,
		sign: (input) =>
			signRequest({
				privateKey,
				publicKeyBlob,
				method: input.method,
				pathAndQuery: input.pathAndQuery,
				...ifDefined(input.body, (body) => ({ body })),
				...ifDefined(input.host, (host) => ({ host })),
				...ifDefined(input.nonce, (nonce) => ({ nonce })),
				...ifDefined(input.nowMs, (nowMs) => ({ nowMs })),
			}),
	};
});
