import { isIPv4, isIPv6 } from "node:net";
import type { Socket } from "node:net";

export const PROXY_V1_MAX_BYTES = 107;

export type ProxyV1Header =
	| { readonly kind: "incomplete" }
	| { readonly kind: "invalid"; readonly reason: string }
	| {
			readonly kind: "proxied";
			readonly family: "TCP4" | "TCP6";
			readonly address: string;
			readonly port: number;
			readonly rest: Uint8Array;
	  }
	| { readonly kind: "unknown"; readonly rest: Uint8Array };

export type ProxyOutcome =
	| { readonly kind: "read"; readonly address: string | undefined }
	| { readonly kind: "refused"; readonly reason: string };

const SIGNATURE = "PROXY ";

const CR = 0x0d;

const LF = 0x0a;

const PORT = /^(?:0|[1-9]\d{0,4})$/u;

const INCOMPLETE: ProxyV1Header = { kind: "incomplete" };

const invalid = (reason: string): ProxyV1Header => ({
	kind: "invalid",
	reason,
});

const portOf = (text: string | undefined): number | undefined => {
	if (text === undefined || !PORT.test(text)) {
		return undefined;
	}

	const port = Number(text);

	return port <= 65_535 ? port : undefined;
};

const isAddress = (family: "TCP4" | "TCP6", text: string): boolean =>
	family === "TCP4" ? isIPv4(text) : isIPv6(text) && !text.includes("%");

const familyOf = (text: string | undefined): "TCP4" | "TCP6" | undefined => {
	if (text === "TCP4" || text === "TCP6") {
		return text;
	}

	return undefined;
};

const signed = (chunk: Uint8Array): boolean => {
	const length = Math.min(chunk.length, SIGNATURE.length);

	for (let i = 0; i < length; i += 1) {
		if (chunk[i] !== SIGNATURE.codePointAt(i)) {
			return false;
		}
	}

	return true;
};

const printableLine = (line: Uint8Array): string | undefined => {
	let text = "";

	for (const byte of line) {
		if (byte < 0x20 || byte > 0x7e) {
			return undefined;
		}

		text += String.fromCodePoint(byte);
	}

	return text;
};

const headerOf = (text: string, rest: Uint8Array): ProxyV1Header => {
	const fields = text.split(" ");
	const [, protocol, source, destination, sourcePort, destinationPort] = fields;

	if (protocol === "UNKNOWN") {
		return { kind: "unknown", rest };
	}

	const family = familyOf(protocol);

	if (family === undefined) {
		return invalid(`it names no known protocol: ${JSON.stringify(protocol)}`);
	}

	if (
		fields.length !== 6 ||
		source === undefined ||
		destination === undefined
	) {
		return invalid(`a ${family} header has six fields`);
	}

	if (!isAddress(family, source) || !isAddress(family, destination)) {
		return invalid(`a ${family} header carries ${family} addresses`);
	}

	const port = portOf(sourcePort);

	if (port === undefined || portOf(destinationPort) === undefined) {
		return invalid("its ports are not decimal ports");
	}

	return {
		kind: "proxied",
		family,
		address: family === "TCP6" ? source.toLowerCase() : source,
		port,
		rest,
	};
};

export const parseProxyV1Header = (chunk: Uint8Array): ProxyV1Header => {
	if (!signed(chunk)) {
		return invalid("it does not start with a PROXY header");
	}

	const end = chunk.subarray(0, PROXY_V1_MAX_BYTES).indexOf(LF);

	if (end === -1) {
		return chunk.length >= PROXY_V1_MAX_BYTES
			? invalid(`its PROXY header runs past ${PROXY_V1_MAX_BYTES} bytes`)
			: INCOMPLETE;
	}

	if (end === 0 || chunk[end - 1] !== CR) {
		return invalid("its PROXY header does not end in CRLF");
	}

	const text = printableLine(chunk.subarray(0, end - 1));

	if (text === undefined) {
		return invalid("its PROXY header is not printable ASCII");
	}

	return headerOf(text, chunk.subarray(end + 1));
};

export const readProxyHeader = (
	socket: Socket,
	timeoutMs: number,
	done: (outcome: ProxyOutcome) => void
): void => {
	let buffered: Uint8Array = new Uint8Array(0);
	let finished = false;

	const deadline = setTimeout(() => {
		finish({ kind: "refused", reason: "it sent no PROXY header in time" });
	}, timeoutMs);

	const finish = (outcome: ProxyOutcome) => {
		if (finished) {
			return;
		}

		finished = true;
		clearTimeout(deadline);
		socket.removeListener("data", onData);
		socket.removeListener("error", onError);
		socket.removeListener("close", onClose);

		if (outcome.kind === "refused") {
			socket.destroy();
		}

		done(outcome);
	};

	const onData = (data: Uint8Array) => {
		buffered = Buffer.concat([buffered, data]);
		const header = parseProxyV1Header(buffered);

		if (header.kind === "incomplete") {
			return;
		}

		if (header.kind === "invalid") {
			finish({ kind: "refused", reason: header.reason });

			return;
		}

		socket.pause();

		if (header.rest.length > 0) {
			socket.unshift(header.rest);
		}

		finish({
			kind: "read",
			address: header.kind === "proxied" ? header.address : undefined,
		});
	};

	const onError = () => {
		finish({ kind: "refused", reason: "it failed before its PROXY header" });
	};

	const onClose = () => {
		finish({ kind: "refused", reason: "it closed before its PROXY header" });
	};

	socket.on("data", onData);
	socket.on("error", onError);
	socket.once("close", onClose);
};
