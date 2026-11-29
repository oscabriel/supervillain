import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
} from "@supervillain/platform-do";

export interface DoStubLike {
	readonly fetch: (
		input: Request | string,
		init?: RequestInit
	) => Promise<Response>;
	readonly proxySsh?: (
		socket: TcpSocketLike,
		remoteAddress?: string
	) => Promise<void>;
}

export interface DoNamespaceLike {
	readonly idFromName: (name: string) => { readonly toString: () => string };
	readonly get: (id: { readonly toString: () => string }) => DoStubLike;
	readonly getByName?: (name: string) => DoStubLike;
}

export interface R2ObjectBodyLike {
	readonly text: () => Promise<string>;
	readonly arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface R2ListedObjectLike {
	readonly key: string;
	readonly size: number;
}

export interface R2BucketLike {
	readonly get: (key: string) => Promise<R2ObjectBodyLike | null>;
	readonly put: (
		key: string,
		value: string | ArrayBuffer | Uint8Array
	) => Promise<void>;
	readonly delete: (keys: string | ReadonlyArray<string>) => Promise<void>;
	readonly list: (options?: {
		readonly prefix?: string;
		readonly cursor?: string;
	}) => Promise<{
		readonly objects: ReadonlyArray<R2ListedObjectLike>;
		readonly truncated: boolean;
		readonly cursor?: string;
	}>;
}

export interface TcpSocketOpenedLike {
	readonly remoteAddress?: string;
	readonly localAddress?: string;
}

export interface TcpSocketLike {
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array>;
	readonly opened: Promise<TcpSocketOpenedLike>;
	readonly closed: Promise<void>;
	readonly close: () => Promise<void>;
}

export interface ContainerTcpPortLike {
	readonly connect: (address: string) => TcpSocketLike;
	readonly fetch: (request: Request) => Promise<Response>;
}

export interface DoContainerLike {
	readonly running: boolean;
	readonly images?: Readonly<Record<string, string>>;
	readonly start: (options?: {
		readonly image?: string;
		readonly enableInternet?: boolean;
		readonly env?: Readonly<Record<string, string>>;
	}) => void;
	readonly getTcpPort: (port: number) => ContainerTcpPortLike;
}

export interface DoWebSocketAttachment {
	readonly seatId: string;
	readonly handle: string;
	readonly table: string;
	readonly actor: string;
	readonly role: "gm" | "player";
	readonly fingerprint: string;
	readonly bucket: string;
	readonly admitted: boolean;
	readonly invite?: string;
}

export interface DoWebSocketLike {
	readonly send: (message: string) => void;
	readonly close: (code?: number, reason?: string) => void;
	readonly serializeAttachment: (value: DoWebSocketAttachment) => void;
	readonly deserializeAttachment: () => DoWebSocketAttachment | null;
}

export interface DoStorageLike extends DoTransactionSyncLike {
	readonly sql: DoSqlStorageLike;
	readonly getAlarm: () => Promise<number | null>;
	readonly setAlarm: (scheduledTime: number) => Promise<void>;
	readonly deleteAlarm: () => Promise<void>;
	readonly deleteAll?: () => Promise<void>;
}

export interface DoStateLike {
	readonly id: { readonly toString: () => string };
	readonly storage: DoStorageLike;
	readonly container?: DoContainerLike;
	readonly acceptWebSocket: (
		ws: DoWebSocketLike,
		tags?: ReadonlyArray<string>
	) => void;
	readonly getWebSockets: (tag?: string) => ReadonlyArray<DoWebSocketLike>;
	readonly waitUntil: (promise: Promise<void>) => void;
}

export interface WorkerExecutionCtxLike {
	readonly waitUntil: (promise: Promise<void>) => void;
}

export interface CloudEnv {
	readonly TABLE_DO: DoNamespaceLike;
	readonly REGISTRY_DO: DoNamespaceLike;
	readonly SEAT_CONTAINER_DO: DoNamespaceLike;
	readonly CAMPAIGNS: R2BucketLike;
	readonly INTERNAL_SECRET?: string;
	readonly EDGE_PUBLIC_URL?: string;
	readonly SEAT_HOST_KEY?: string;
	readonly SEAT_REGION?: string;
}

export const stubByName = (ns: DoNamespaceLike, name: string): DoStubLike =>
	ns.getByName === undefined ? ns.get(ns.idFromName(name)) : ns.getByName(name);
