/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Ephemeral room registry for the video-call signaling server. Pure state
 * machine: no sockets, no timers, no I/O — the server (see `server.ts` in
 * `scripts/call-signaling-server/`) maps connections onto participants and
 * translates registry outcomes into wire messages and closes.
 *
 * All state lives in memory. A restart drops every room by design.
 */

import type { CallSignalingErrorCode, IParticipantInfo, IServerSignalingMessage } from './callSignalingProtocol.js';

/**
 * Maximum number of participants in one call room, including the host. Defined
 * here (not in `callSignalingProtocol.ts`) so this module stays dependency-free:
 * the signaling server imports it straight from source with type stripping,
 * which erases `import type` but cannot resolve `.js` specifiers at runtime.
 */
export const VIDEO_CALL_MAX_PARTICIPANTS = 4;

/** Length of the minted join codes, e.g. `H7K2M9`. */
export const VIDEO_CALL_JOIN_CODE_LENGTH = 6;

/** A connection registered with the registry, created by the server for each accepted socket. */
export interface IRegistryParticipant {
	readonly participantId: string;
	name: string | undefined;
	isHost: boolean;
}

export interface IRegistryRoom {
	readonly joinCode: string;
	readonly hostParticipantId: string;
	participants: Map<string, IRegistryParticipant>;
}

export type RegistryCreateResult =
	| { ok: true; room: IRegistryRoom; participant: IRegistryParticipant }
	| { ok: false; code: CallSignalingErrorCode; message: string };

export type RegistryJoinResult =
	| { ok: true; room: IRegistryRoom; participant: IRegistryParticipant }
	| { ok: false; code: CallSignalingErrorCode; message: string };

/** What happened when a participant left, so the server can notify the right peers. */
export type RegistryLeaveOutcome =
	/** The participant was not in any room. */
	| { outcome: 'notFound' }
	/** Regular participant left; the room continues. */
	| { outcome: 'left'; room: IRegistryRoom; participantId: string }
	/** Host left or disconnected; the room closed and every other member must be notified. */
	| { outcome: 'closed'; room: IRegistryRoom; closedParticipants: IRegistryParticipant[] };

/** Callbacks the registry uses to reach the outside world. */
export interface IRegistryHost {
	/** Stable ids for participants and join codes. Must never repeat within a process. */
	nextId(): string;
}

function randomCode(length: number, nextId: () => string): string {
	// The id source is the single randomness provider so tests can make codes
	// deterministic by controlling `nextId`.
	let raw = nextId().replace(/[^a-zA-Z0-9]/g, '');
	while (raw.length < length) {
		raw += nextId().replace(/[^a-zA-Z0-9]/g, '');
	}
	return raw.slice(0, length).toUpperCase();
}

export class CallRoomRegistry {
	private readonly host: IRegistryHost;
	private readonly roomsByJoinCode = new Map<string, IRegistryRoom>();
	private readonly roomByParticipantId = new Map<string, IRegistryRoom>();
	private readonly participants = new Map<string, IRegistryParticipant>();

	// No parameter property: the signaling server loads this file straight from
	// source with node's type stripper, which cannot transform them.
	constructor(host: IRegistryHost) {
		this.host = host;
	}

	get roomCount(): number {
		return this.roomsByJoinCode.size;
	}

	getRoom(joinCode: string): IRegistryRoom | undefined {
		return this.roomsByJoinCode.get(joinCode);
	}

	getRoomOf(participantId: string): IRegistryRoom | undefined {
		return this.roomByParticipantId.get(participantId);
	}

	getParticipant(participantId: string): IRegistryParticipant | undefined {
		return this.participants.get(participantId);
	}

	createRoom(name?: string): RegistryCreateResult {
		const joinCode = randomCode(VIDEO_CALL_JOIN_CODE_LENGTH, () => this.host.nextId());
		const participant: IRegistryParticipant = {
			participantId: this.host.nextId(),
			name: normalizeName(name),
			isHost: true
		};
		const room: IRegistryRoom = {
			joinCode,
			hostParticipantId: participant.participantId,
			participants: new Map([[participant.participantId, participant]])
		};
		this.roomsByJoinCode.set(joinCode, room);
		this.participants.set(participant.participantId, participant);
		this.roomByParticipantId.set(participant.participantId, room);
		return { ok: true, room, participant };
	}

	joinRoom(joinCode: string, name?: string): RegistryJoinResult {
		const normalized = normalizeJoinCode(joinCode);
		if (normalized === null) {
			return { ok: false, code: 'invalidJoinCode', message: `Join codes are ${VIDEO_CALL_JOIN_CODE_LENGTH} letters and digits.` };
		}
		const room = this.roomsByJoinCode.get(normalized);
		if (!room) {
			return { ok: false, code: 'roomNotFound', message: `No room with join code ${normalized}.` };
		}
		if (room.participants.size >= VIDEO_CALL_MAX_PARTICIPANTS) {
			return { ok: false, code: 'roomFull', message: `Room ${normalized} already has ${VIDEO_CALL_MAX_PARTICIPANTS} participants.` };
		}
		const participant: IRegistryParticipant = {
			participantId: this.host.nextId(),
			name: normalizeName(name),
			isHost: false
		};
		room.participants.set(participant.participantId, participant);
		this.participants.set(participant.participantId, participant);
		this.roomByParticipantId.set(participant.participantId, room);
		return { ok: true, room, participant };
	}

	leave(participantId: string): RegistryLeaveOutcome {
		const room = this.roomByParticipantId.get(participantId);
		const participant = room?.participants.get(participantId);
		if (!room || !participant) {
			return { outcome: 'notFound' };
		}
		room.participants.delete(participantId);
		this.participants.delete(participantId);
		this.roomByParticipantId.delete(participantId);
		if (participantId === room.hostParticipantId || room.participants.size === 0) {
			// Host left, or the last non-host left: the room is done. Collect the
			// remaining members before clearing so the server can notify them.
			const remaining = [...room.participants.values()];
			for (const p of remaining) {
				this.participants.delete(p.participantId);
				this.roomByParticipantId.delete(p.participantId);
			}
			room.participants.clear();
			this.roomsByJoinCode.delete(room.joinCode);
			return { outcome: 'closed', room, closedParticipants: remaining };
		}
		return { outcome: 'left', room, participantId };
	}
}

export function toParticipantInfo(participant: IRegistryParticipant): IParticipantInfo {
	const info: IParticipantInfo = { participantId: participant.participantId, isHost: participant.isHost };
	if (participant.name !== undefined) {
		info.name = participant.name;
	}
	return info;
}

/** Builds the `participantJoined` broadcast for the peers that stay in the room. */
export function participantJoinedEvent(participant: IRegistryParticipant): IServerSignalingMessage {
	return { kind: 'participantJoined', participant: toParticipantInfo(participant) };
}

/** Builds the `roomClosed` event every remaining member receives when the host leaves. */
export function roomClosedEvent(): IServerSignalingMessage {
	return { kind: 'roomClosed', reason: 'hostLeft' };
}

function normalizeName(name: string | undefined): string | undefined {
	if (typeof name !== 'string') {
		return undefined;
	}
	const trimmed = name.trim().slice(0, 64);
	return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeJoinCode(joinCode: string): string | null {
	if (typeof joinCode !== 'string') {
		return null;
	}
	const upper = joinCode.trim().toUpperCase();
	return /^[A-Z0-9]{6}$/.test(upper) ? upper : null;
}
