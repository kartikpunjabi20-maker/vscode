/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Codec for the video-call signaling wire protocol: parses one WebSocket text
 * frame into a typed `IServerSignalingMessage` and serializes outgoing client
 * messages. Pure functions, no WebSocket — the transport
 * (`../browser/signalingClient.js`) feeds raw frames in and writes the
 * serialized form out. Unknown or malformed frames parse to `undefined`
 * rather than throwing, so one bad frame cannot kill a call.
 */

import type {
	IClientSignalingMessage,
	IParticipantInfo,
	IServerSignalingMessage
} from './callSignalingProtocol.js';

/** Every `kind` the server can send. */
const SERVER_KINDS = ['roomCreated', 'roomJoined', 'participantJoined', 'participantLeft', 'roomClosed', 'offer', 'answer', 'ice', 'error'] as const;
type ServerKind = (typeof SERVER_KINDS)[number];

function isServerKind(kind: string): kind is ServerKind {
	return (SERVER_KINDS as readonly string[]).includes(kind);
}

/** Every `kind` the client can send. */
const CLIENT_KINDS = ['createRoom', 'joinRoom', 'leave', 'offer', 'answer', 'ice'] as const;
type ClientKind = (typeof CLIENT_KINDS)[number];

function isClientKind(kind: string): kind is ClientKind {
	return (CLIENT_KINDS as readonly string[]).includes(kind);
}

const ERROR_CODES = ['invalidMessage', 'invalidJoinCode', 'roomNotFound', 'roomFull', 'alreadyInRoom', 'notInRoom', 'unknownParticipant'] as const;
type ErrorCode = (typeof ERROR_CODES)[number];

function isErrorCode(code: string): code is ErrorCode {
	return (ERROR_CODES as readonly string[]).includes(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === 'string';
}

function optionalString(value: unknown): string | undefined {
	return isString(value) && value.length > 0 ? value : undefined;
}

function asParticipant(value: unknown): IParticipantInfo | undefined {
	if (!isRecord(value) || !isString(value.participantId) || value.participantId.length === 0) {
		return undefined;
	}
	const info: IParticipantInfo = {
		participantId: value.participantId,
		isHost: value.isHost === true
	};
	const name = optionalString(value.name);
	if (name !== undefined) {
		info.name = name;
	}
	return info;
}

/**
 * Parses one received frame. Accepts an already-decoded value or the raw text;
 * returns `undefined` for anything that is not a well-formed protocol message
 * of a known kind. Fields beyond those the protocol defines are ignored.
 */
export function parseSignalingMessage(raw: unknown): IServerSignalingMessage | undefined {
	let frame: unknown = raw;
	if (isString(raw)) {
		try {
			frame = JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(frame)) {
		return undefined;
	}
	const kind = frame.kind;
	if (!isString(kind) || !isServerKind(kind)) {
		return undefined;
	}

	switch (kind) {
		case 'roomCreated': {
			const you = asParticipant(frame.you);
			if (!you || !isString(frame.joinCode) || frame.joinCode.length === 0) {
				return undefined;
			}
			return { kind, joinCode: frame.joinCode, you };
		}
		case 'roomJoined': {
			const you = asParticipant(frame.you);
			if (!you || !Array.isArray(frame.participants)) {
				return undefined;
			}
			const participants: IParticipantInfo[] = [];
			for (const entry of frame.participants) {
				const participant = asParticipant(entry);
				if (!participant) {
					return undefined;
				}
				participants.push(participant);
			}
			return { kind, you, participants };
		}
		case 'participantJoined': {
			const participant = asParticipant(frame.participant);
			return participant ? { kind, participant } : undefined;
		}
		case 'participantLeft':
			return isString(frame.participantId) && frame.participantId.length > 0
				? { kind, participantId: frame.participantId }
				: undefined;
		case 'roomClosed':
			return frame.reason === 'hostLeft' ? { kind, reason: 'hostLeft' } : undefined;
		case 'offer':
		case 'answer':
			return isString(frame.from) && frame.from.length > 0 && isString(frame.sdp)
				? { kind, from: frame.from, sdp: frame.sdp }
				: undefined;
		case 'ice':
			return isString(frame.from) && frame.from.length > 0 && isRecord(frame.candidate)
				? { kind, from: frame.from, candidate: frame.candidate }
				: undefined;
		case 'error': {
			const code = frame.code;
			if (!isString(code) || !isErrorCode(code)) {
				return undefined;
			}
			return { kind, code, message: isString(frame.message) ? frame.message : '' };
		}
	}
}

/**
 * Validates one outgoing client message against the protocol before the
 * transport stringifies it. Returns the message unchanged when valid,
 * `undefined` otherwise — the transport must not send invalid frames.
 */
export function validateClientMessage(message: IClientSignalingMessage): IClientSignalingMessage | undefined {
	if (!isRecord(message)) {
		return undefined;
	}
	const kind = message.kind;
	if (!isString(kind) || !isClientKind(kind)) {
		return undefined;
	}
	switch (kind) {
		case 'createRoom':
			return message.name === undefined || isString(message.name) ? message : undefined;
		case 'joinRoom':
			return isString(message.joinCode) && message.joinCode.trim().length > 0
				? message
				: undefined;
		case 'leave':
			return message;
		case 'offer':
		case 'answer':
			return isString(message.to) && message.to.length > 0 && isString(message.sdp) && message.sdp.length > 0
				? message
				: undefined;
		case 'ice':
			return isString(message.to) && message.to.length > 0 && isRecord(message.candidate)
				? message
				: undefined;
	}
}

/** Serializes one validated outgoing message as the frame's JSON text. */
export function serializeClientMessage(message: IClientSignalingMessage): string {
	return JSON.stringify(message);
}
