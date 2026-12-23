/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Signaling-client contract for video calls. The implementation lives in
 * `../browser/signalingClient.js` (native WebSocket, following
 * `platform/agentHost/browser/webSocketClientTransport.ts`); the call service
 * consumes this interface. Frames are the JSON messages of
 * `../common/callSignalingProtocol.ts` — one object per WebSocket text frame.
 */

import { Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import type { IClientSignalingMessage, IServerSignalingMessage } from './callSignalingProtocol.js';

/** Details of the signaling WebSocket closing. */
export interface ISignalingCloseDetails {
	readonly code: number;
	readonly reason: string;
}

/** How a signaling connection attempt ended. */
export type SignalingDisconnectReason =
	/** The socket never opened (unreachable endpoint). */
	| 'connectFailed'
	/** An open socket closed (server restart, network loss). */
	| 'closed'
	/** The endpoint refused the connection token (HTTP 403 before framing). */
	| 'unauthorized';

/** Connection-level failure (distinct from the protocol's typed `error` frames). */
export class SignalingConnectionError extends Error {
	constructor(
		readonly reason: SignalingDisconnectReason,
		readonly closeCode: number | undefined,
		message: string,
	) {
		super(message);
	}
}

export const ISignalingClient = createDecorator<ISignalingClient>('signalingClient');

export interface ISignalingClient {
	readonly _serviceBrand: undefined;

	/** Fired once per `connect()` when the socket is open. */
	readonly onOpen: Event<void>;

	/** Every protocol message the server sends. */
	readonly onMessage: Event<IServerSignalingMessage>;

	/**
	 * Connection-level failure: the socket did not open or died. Protocol-level
	 * problems arrive as `error`-kind messages on {@link onMessage} instead.
	 */
	readonly onError: Event<SignalingConnectionError>;

	/** An open socket closed (server restart, network loss, peer close frame). */
	readonly onClose: Event<ISignalingCloseDetails>;

	/**
	 * Opens the WebSocket to `endpoint` (normalized to `ws:`/`wss:`; the
	 * connection token rides the `tkn` query parameter) and resolves on open.
	 * Rejects with {@link SignalingConnectionError} if the socket fails first.
	 */
	connect(endpoint: string, connectionToken: string | undefined): Promise<void>;

	/** Sends one protocol message; the caller owns validity. */
	send(message: IClientSignalingMessage): void;

	/**
	 * Closes the socket so the client can `connect` again. Unlike disposing,
	 * this keeps the singleton alive for the next call.
	 */
	close(): void;
}
