import type { DoWebSocketLike } from "./env.ts";

type CloudflareWebSocketPair = readonly [DoWebSocketLike, DoWebSocketLike];

type WebSocketPairConstructor = new () => CloudflareWebSocketPair;

declare global {
	var WebSocketPair: WebSocketPairConstructor;

	interface ResponseInit {
		readonly webSocket?: DoWebSocketLike;
	}
}
