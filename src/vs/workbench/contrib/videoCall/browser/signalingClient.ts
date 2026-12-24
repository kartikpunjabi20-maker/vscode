/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Native-WebSocket signaling client for video calls. Follows the agentHost
 * transport (`platform/agentHost/browser/webSocketClientTransport.ts`): the
 * renderer's `WebSocket` API, JSON frames, the connection token on the `tkn`
 * query parameter, and address normalization from `ws://`-less input.
 */

import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { connectionTokenQueryName } from '../../../../base/common/network.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { parseSignalingMessage, serializeClientMessage, validateClientMessage } from '../common/callSignalingCodec.js';
import type { IClientSignalingMessage, IServerSignalingMessage } from '../common/callSignalingProtocol.js';
import { ISignalingClient, SignalingConnectionError, type ISignalingCloseDetails, type SignalingDisconnectReason } from '../common/signalingClient.js';

/**
 * Normalizes a signaling address to a WebSocket URL: adds `ws://` when the
 * value carries no scheme, keeps explicit `ws://`/`wss://` as-is, and appends
 * the connection token as the `tkn` query parameter (URL-encoded, joined with
 * `&` when the endpoint already has a query string).
 */
export function normalizeSignalingUrl(endpoint: string, connectionToken: string | undefined): string {
	let url = endpoint.startsWith('ws://') || endpoint.startsWith('wss://')
		? endpoint
		: `ws://${endpoint}`;
	url = url.trimEnd();
	if (connectionToken) {
		const separator = url.includes('?') ? '&' : '?';
		url += `${separator}${connectionTokenQueryName}=${encodeURIComponent(connectionToken)}`;
	}
	return url;
}

export class SignalingClient extends Disposable implements ISignalingClient {
	declare readonly _serviceBrand: undefined;

	private readonly _onOpen = this._register(new Emitter<void>());
	readonly onOpen = this._onOpen.event;

	private readonly _onMessage = this._register(new Emitter<IServerSignalingMessage>());
	readonly onMessage = this._onMessage.event;

	private readonly _onError = this._register(new Emitter<SignalingConnectionError>());
	readonly onError = this._onError.event;

	private _webSocket: WebSocket | undefined;

	get isOpen(): boolean {
		return this._webSocket?.readyState === WebSocket.OPEN;
	}

	/** Fires when an open socket closes (server restart, network loss). */
	private readonly _onClose = this._register(new Emitter<ISignalingCloseDetails>());
	readonly onClose = this._onClose.event;

	async connect(endpoint: string, connectionToken: string | undefined): Promise<void> {
		if (this._webSocket) {
			throw new Error('SignalingClient is already connected or connecting');
		}

		const url = normalizeSignalingUrl(endpoint, connectionToken);
		const webSocket = new WebSocket(url);
		this._webSocket = webSocket;

		// Long-lived listeners go on before any event can fire, so no message
		// or close is lost between open and wiring.
		this._wireLongLivedListeners(webSocket);

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				webSocket.removeEventListener('open', onOpen);
				webSocket.removeEventListener('error', onError);
				webSocket.removeEventListener('close', onClose);
			};
			const onOpen = () => {
				if (settled) { return; }
				settled = true;
				cleanup();
				this._onOpen.fire();
				resolve();
			};
			const onError = () => {
				if (settled) { return; }
				settled = true;
				cleanup();
				this._webSocket = undefined;
				const error = new SignalingConnectionError('connectFailed', undefined, `Signaling WebSocket connection failed: ${endpoint}`);
				this._onError.fire(error);
				reject(error);
			};
			const onClose = (event: CloseEvent) => {
				if (settled) { return; }
				settled = true;
				cleanup();
				this._webSocket = undefined;
				const reason: SignalingDisconnectReason = event.code === 1002 || event.code === 1006
					? 'connectFailed'
					: 'closed';
				const error = new SignalingConnectionError(reason, event.code, `Signaling WebSocket closed before opening: ${endpoint}`);
				this._onError.fire(error);
				reject(error);
			};

			webSocket.addEventListener('open', onOpen);
			webSocket.addEventListener('error', onError);
			webSocket.addEventListener('close', onClose);
		});
	}

	send(message: IClientSignalingMessage): void {
		const valid = validateClientMessage(message);
		if (!valid) {
			throw new Error(`Invalid signaling message of kind ${message.kind}`);
		}
		if (!this.isOpen) {
			throw new Error('SignalingClient is not open');
		}
		this._webSocket!.send(serializeClientMessage(valid));
	}

	close(): void {
		const webSocket = this._webSocket;
		this._webSocket = undefined;
		if (webSocket) {
			webSocket.close();
		}
	}

	private _wireLongLivedListeners(webSocket: WebSocket): void {
		webSocket.addEventListener('message', (event: MessageEvent) => {
			if (typeof event.data !== 'string') {
				return;
			}
			const message = parseSignalingMessage(event.data);
			if (message) {
				this._onMessage.fire(message);
			}
		});
		webSocket.addEventListener('error', () => {
			// The browser gives no detail on a mid-life error; the close event
			// that follows carries the code. Nothing to do here.
		});
		webSocket.addEventListener('close', (event: CloseEvent) => {
			this._webSocket = undefined;
			this._onClose.fire({ code: event.code, reason: event.reason });
		});
	}
}

registerSingleton(ISignalingClient, SignalingClient, InstantiationType.Delayed);
