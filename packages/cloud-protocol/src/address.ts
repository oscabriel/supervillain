export const HANDLE = /^[a-z][a-z0-9-]{0,23}$/u;

export const TABLE = /^[a-z][a-z0-9-]{0,31}$/u;

export const HANDLE_RULE = "1-24 of a-z, 0-9 and -, starting with a letter";

export const TABLE_RULE = "1-32 of a-z, 0-9 and -, starting with a letter";

export const isHandle = (name: string): boolean => HANDLE.test(name);

export const isTableName = (name: string): boolean => TABLE.test(name);

export const isFingerprint = (text: string): boolean =>
	/^SHA256:[A-Za-z0-9+/]{43}$/u.test(text);

const SYSTEM_NAMES = [
	"root admin administrator user guest test ubuntu debian fedora centos rocky alma alpine arch",
	"ec2-user azureuser opc pi git nobody daemon www www-data ftp mail oracle postgres mysql",
	"support info operator ansible vagrant docker ubnt",
].flatMap((line) => line.split(" "));

const RELAY_WORDS = [
	..."lobby help watch join relay supervillain new about status".split(" "),
	..."gm host pair claim invite sv www api sandbox".split(" "),
];

export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
	...SYSTEM_NAMES,
	...RELAY_WORDS,
]);

export const isReservedHandle = (name: string): boolean =>
	RESERVED_HANDLES.has(name);

export const SANDBOX_HANDLE = "sandbox";

export const SANDBOX_PREFIX = "sb-";

const SANDBOX_HEX_LENGTH = 12;

const SANDBOX_ID = /^sb-[0-9a-f]{12}$/u;

export const isSandboxId = (id: string): boolean => SANDBOX_ID.test(id);

export const makeSandboxId = (randomHex: string): string => {
	const hex = randomHex.toLowerCase().replaceAll(/[^0-9a-f]/gu, "");

	return `${SANDBOX_PREFIX}${hex.slice(0, SANDBOX_HEX_LENGTH).padEnd(SANDBOX_HEX_LENGTH, "0")}`;
};

export const randomSandboxId = (): string =>
	makeSandboxId(
		Array.from(
			crypto.getRandomValues(new Uint8Array(SANDBOX_HEX_LENGTH / 2)),
			(byte) => byte.toString(16).padStart(2, "0")
		).join("")
	);

const isAddressable = (handle: string, table: string): boolean =>
	isHandle(handle) &&
	isTableName(table) &&
	(handle !== SANDBOX_HANDLE || isSandboxId(table));

export type CloudAddress =
	| {
			readonly kind: "table";
			readonly handle: string;
			readonly table: string;
			readonly invite?: string;
	  }
	| { readonly kind: "short"; readonly table: string; readonly invite?: string }
	| { readonly kind: "none"; readonly invite?: string };

const INVITE_TOKEN = /^[a-z0-9_-]{1,64}$/u;

const withInvite = <A extends CloudAddress>(address: A, invite: string): A =>
	invite === "" ? address : { ...address, invite };

export const parseCloudAddress = (user: string): CloudAddress => {
	const lower = user.trim().toLowerCase();
	const tilde = lower.indexOf("~");
	const name = tilde === -1 ? lower : lower.slice(0, tilde);
	const token = tilde === -1 ? "" : lower.slice(tilde + 1);
	const invite = INVITE_TOKEN.test(token) ? token : "";
	const split = /^(?<handle>[^/.]+)[/.](?<table>[^/.]+)$/u.exec(name)?.groups;

	if (split !== undefined) {
		const { handle = "", table = "" } = split;

		return isAddressable(handle, table)
			? withInvite({ kind: "table", handle, table }, invite)
			: withInvite({ kind: "none" }, invite);
	}

	return isTableName(name)
		? withInvite({ kind: "short", table: name }, invite)
		: withInvite({ kind: "none" }, invite);
};

export const addressText = (handle: string, table: string): string =>
	`${handle}/${table}`;

export const tableDoName = (handle: string, table: string): string =>
	`table:${handle}/${table}`;

export const sandboxDoName = (id: string): string => `sandbox:${id}`;
