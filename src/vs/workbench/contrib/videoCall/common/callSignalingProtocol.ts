/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Wire protocol for the in-editor video-call signaling server
 * (`scripts/call-signaling-server/`). This file is the single source of truth
 * shared by the signaling server (imported from source at runtime) and the
 * client services (PR2's `ISignalingClient` / `ICallService`), so the JSON
 * frames documented in the server README stay in lockstep with the client.
 *
 * The server relays signaling only: it never touches media. All messages are
 * single JSON objects sent as one WebSocket text frame.
 */

import {
	VIDEO_CALL_JOIN_CODE_LENGTH,
	VIDEO_CALL_MAX_PARTICIPANTS
} from './callRoomRegistry.js';

/**
 * The participant cap and join-code shape are defined in `callRoomRegistry.ts`,
 * which must stay free of runtime imports: the signaling server loads it straight
 * from source with type stripping (no build step), and node's type stripper
 * cannot rewrite the `.js` specifiers the VS Code build uses. Re-exported here
 * so wire-protocol consumers find every contract constant in one module.
 */
export { VIDEO_CALL_JOIN_CODE_LENGTH, VIDEO_CALL_MAX_PARTICIPANTS };

// ---- Typed error codes ------------------------------------------------------

/**
 * Error codes surfaced to clients as `error` messages. The WebSocket upgrade
 * itself is protected by a connection token and fails with HTTP 403 before
 * any of these can be sent.
 */
export type CallSignalingErrorCode =
	/** The frame was not a JSON object, had an unknown `kind`, or failed validation for its kind. */
	| 'invalidMessage'
	/** A join code was malformed (wrong length or characters). */
	| 'invalidJoinCode'
	/** The join code is unknown or belongs to a room that has closed. */
	| 'roomNotFound'
	/** The room already holds {@link VIDEO_CALL_MAX_PARTICIPANTS} participants. */
	| 'roomFull'
	/** The connection already belongs to a room and must leave before joining another. */
	| 'alreadyInRoom'
	/** The operation requires being in a room (e.g. signaling or leaving before joining). */
	| 'notInRoom'
	/** The relay target is not another member of the sender's room. */
	| 'unknownParticipant';

export interface ISignalingErrorEvent {
	kind: 'error';
	code: CallSignalingErrorCode;
	message: string;
}

// ---- Client → server --------------------------------------------------------

export interface ICreateRoomMessage {
	kind: 'createRoom';
	/** Optional display name, truncated by the server to 64 characters. */
	name?: string;
}

export interface IJoinRoomMessage {
	kind: 'joinRoom';
	joinCode: string;
	/** Optional display name, truncated by the server to 64 characters. */
	name?: string;
}

export interface ILeaveMessage {
	kind: 'leave';
}

/** Offers an SDP to another member. Relayed as {@link IOfferRelayEvent}. */
export interface IOfferMessage {
	kind: 'offer';
	to: string;
	sdp: string;
}

/** Answers an offer from another member. Relayed as {@link IAnswerRelayEvent}. */
export interface IAnswerMessage {
	kind: 'answer';
	to: string;
	sdp: string;
}

/** Delivers an ICE candidate to another member. Relayed as {@link IIceRelayEvent}. */
export interface IIceMessage {
	kind: 'ice';
	to: string;
	/** An `RTCIceCandidateInit`-shaped candidate, relayed verbatim. */
	candidate: unknown;
}

/** Everything a client can send to the server. */
export type IClientSignalingMessage =
	| ICreateRoomMessage
	| IJoinRoomMessage
	| ILeaveMessage
	| IOfferMessage
	| IAnswerMessage
	| IIceMessage;

// ---- Server → client --------------------------------------------------------

export interface IParticipantInfo {
	participantId: string;
	name?: string;
	isHost: boolean;
}

export interface IRoomCreatedEvent {
	kind: 'roomCreated';
	joinCode: string;
	you: IParticipantInfo;
}

export interface IRoomJoinedEvent {
	kind: 'roomJoined';
	you: IParticipantInfo;
	/** All current participants, including the joiner and the host. */
	participants: IParticipantInfo[];
}

export interface IParticipantJoinedEvent {
	kind: 'participantJoined';
	participant: IParticipantInfo;
}

export interface IParticipantLeftEvent {
	kind: 'participantLeft';
	participantId: string;
}

export interface IRoomClosedEvent {
	kind: 'roomClosed';
	/** The host left; a room also closes when the host disconnects. */
	reason: 'hostLeft';
}

export interface IOfferRelayEvent {
	kind: 'offer';
	/** Participant id of the sender. */
	from: string;
	sdp: string;
}

export interface IAnswerRelayEvent {
	kind: 'answer';
	/** Participant id of the sender. */
	from: string;
	sdp: string;
}

export interface IIceRelayEvent {
	kind: 'ice';
	/** Participant id of the sender. */
	from: string;
	/** An `RTCIceCandidateInit`-shaped candidate, relayed verbatim. */
	candidate: unknown;
}

/** Everything the server can send to a client. */
export type IServerSignalingMessage =
	| IRoomCreatedEvent
	| IRoomJoinedEvent
	| IParticipantJoinedEvent
	| IParticipantLeftEvent
	| IRoomClosedEvent
	| IOfferRelayEvent
	| IAnswerRelayEvent
	| IIceRelayEvent
	| ISignalingErrorEvent;
