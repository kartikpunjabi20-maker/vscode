/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Client-side video-call contract: the call state machine (matching the spec's
 * state table), participant and media-state types, and the `ICallService`
 * singleton interface. The browser implementation lives in
 * `../browser/callService.js`; the workbench UI (PR3) consumes this interface.
 *
 * Media is strictly peer-to-peer WebRTC; the signaling server only relays
 * connection metadata (see `callSignalingProtocol.ts`).
 */

import { Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import type { IParticipantInfo } from './callSignalingProtocol.js';
import type { ISignalingCloseDetails } from './signalingClient.js';

/** The user setting that overrides the signaling endpoint from `product.json`. */
export const VIDEO_CALL_SIGNALING_ENDPOINT_SETTING = 'videoCall.signalingEndpoint';

/**
 * Every state a call can be in, mirroring the spec's state table. "Peer
 * dropped" is deliberately not a call state: it is per-participant and carried
 * on {@link ICallParticipant.connectionState}.
 */
export type CallState =
	/** No call; the pane shows the start/join form. */
	| 'Idle'
	/** Waiting for the OS camera/mic answer after start or join was clicked. */
	| 'RequestingMedia'
	/** `NotAllowedError` from `getUserMedia`; recoverable via retry. */
	| 'PermissionDenied'
	/** Room registered/joined; waiting for the first peer connection. */
	| 'Connecting'
	/** At least one peer connection established. */
	| 'InCall'
	/** Unreachable server or a typed signaling rejection; recoverable via retry. */
	| 'ServerError';

/** Connection health of one remote participant's peer connection. */
export type CallParticipantConnectionState =
	/** Peer connection created; offer/answer in flight. */
	| 'connecting'
	/** ICE + DTLS completed; media flows. */
	| 'connected'
	/** Connection dropped but the participant may come back. */
	| 'reconnecting'
	/** Connection failed terminally; the tile stays until the server removes the participant. */
	| 'disconnected';

export interface ICallParticipant {
	readonly participantId: string;
	readonly name?: string;
	readonly isHost: boolean;
	readonly connectionState: CallParticipantConnectionState;
	/** The participant's inbound media stream, present once their first track arrived. */
	readonly remoteStream: MediaStream | undefined;
}

/** What a camera/mic toggle changed, emitted after every successful flip. */
export interface ICallMediaState {
	readonly micEnabled: boolean;
	readonly cameraEnabled: boolean;
}

export const ICallService = createDecorator<ICallService>('callService');

export interface ICallService {
	readonly _serviceBrand: undefined;

	readonly state: CallState;
	readonly onDidChangeState: Event<CallState>;

	/** Other participants of the active call (never includes you). */
	readonly participants: readonly ICallParticipant[];
	readonly onDidChangeParticipants: Event<void>;

	/** Your own participant identity for the active call, if any. */
	readonly you: IParticipantInfo | undefined;

	/** The join code to share out-of-band; defined for the host while a room exists. */
	readonly joinCode: string | undefined;
	readonly onDidChangeJoinCode: Event<string | undefined>;

	/** The local camera/mic stream for the active call, if media was acquired. */
	readonly localStream: MediaStream | undefined;
	readonly onDidChangeLocalStream: Event<MediaStream | undefined>;

	readonly micEnabled: boolean;
	readonly cameraEnabled: boolean;
	readonly onDidChangeMediaState: Event<ICallMediaState>;

	/** Whether the outgoing video track currently carries screen capture instead of the camera. */
	readonly isScreenSharing: boolean;
	readonly onDidChangeScreenShare: Event<boolean>;

	/**
	 * The typed signaling error that produced the current `ServerError` state,
	 * or a mid-call relay failure. Cleared on the next entry attempt.
	 */
	readonly lastError: { readonly code: string; readonly message: string } | undefined;

	/**
	 * Fired when the signaling WebSocket dies while the call is already
	 * established. Per the spec's boundary invariant, established peer
	 * connections keep flowing; only new joins and renegotiation are lost.
	 * Entering a call (Connecting) is not covered — that transitions to
	 * `ServerError` instead.
	 */
	readonly onDidSignalingConnectionLost: Event<ISignalingCloseDetails>;

	/** Starts a call as the host: mints a room and surfaces its join code. */
	startCall(name?: string): Promise<void>;

	/** Joins an existing call by the host's join code. */
	joinCall(joinCode: string, name?: string): Promise<void>;

	/** Leaves the active call and disposes every connection and local track. */
	leaveCall(): void;

	/** Re-enters the call from `PermissionDenied` or `ServerError`. */
	retry(): Promise<void>;

	/** Flips the local audio track's `enabled` and emits `onDidChangeMediaState`. */
	toggleMic(): void;

	/** Flips the local video track's `enabled` and emits `onDidChangeMediaState`. */
	toggleCamera(): void;

	/**
	 * Starts screen sharing by replacing the outgoing video track on every
	 * existing peer connection (`replaceTrack` — no renegotiation), or stops
	 * sharing and restores the camera track. The camera track itself is kept
	 * alive while sharing so it can be restored.
	 */
	toggleScreenShare(): Promise<void>;
}

/**
 * Whether an error thrown by `getUserMedia` (or any media API) is the
 * permission-denied case the spec's state table treats as first-class.
 */
export function isPermissionDeniedError(error: unknown): boolean {
	return (error instanceof DOMException || error instanceof Error) && error.name === 'NotAllowedError';
}
