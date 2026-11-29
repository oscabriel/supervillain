import { DurableObject } from "cloudflare:workers";

import type {
	CloudEnv,
	DoStateLike,
	DoWebSocketLike,
	TcpSocketLike,
} from "./env.ts";
import workerHandler, {
	RegistryDO as RegistryImpl,
	SeatContainerDO as SeatContainerImpl,
	TableDO as TableImpl,
} from "./worker.ts";

export class RegistryDO extends DurableObject<CloudEnv> {
	readonly #impl: RegistryImpl;

	constructor(ctx: DoStateLike, env: CloudEnv) {
		super(ctx, env);
		this.#impl = new RegistryImpl(ctx, env);
	}

	async alarm(): Promise<void> {
		await this.#impl.alarm();
	}

	async fetch(request: Request): Promise<Response> {
		return await this.#impl.fetch(request);
	}
}

export class TableDO extends DurableObject<CloudEnv> {
	readonly #impl: TableImpl;

	constructor(ctx: DoStateLike, env: CloudEnv) {
		super(ctx, env);
		this.#impl = new TableImpl(ctx, env);
	}

	async alarm(): Promise<void> {
		await this.#impl.alarm();
	}

	async webSocketMessage(
		ws: DoWebSocketLike,
		message: string | ArrayBuffer
	): Promise<void> {
		await this.#impl.webSocketMessage(ws, message);
	}

	async webSocketClose(ws: DoWebSocketLike): Promise<void> {
		await this.#impl.webSocketClose(ws);
	}

	async webSocketError(ws: DoWebSocketLike): Promise<void> {
		await this.#impl.webSocketError(ws);
	}

	async fetch(request: Request): Promise<Response> {
		return await this.#impl.fetch(request);
	}
}

export class SeatContainerDO extends DurableObject<CloudEnv> {
	readonly #impl: SeatContainerImpl;

	constructor(ctx: DoStateLike, env: CloudEnv) {
		super(ctx, env);
		this.#impl = new SeatContainerImpl(ctx, env);
	}

	async proxySsh(socket: TcpSocketLike, remoteAddress?: string): Promise<void> {
		await this.#impl.proxySsh(socket, remoteAddress);
	}

	async fetch(request: Request): Promise<Response> {
		return await this.#impl.fetch(request);
	}
}

export default workerHandler;
