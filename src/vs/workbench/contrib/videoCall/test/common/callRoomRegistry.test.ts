/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	CallRoomRegistry,
	VIDEO_CALL_MAX_PARTICIPANTS,
	type IRegistryHost
} from '../../common/callRoomRegistry.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';

suite('CallRoomRegistry', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	let counter: number;
	let host: IRegistryHost;
	let registry: CallRoomRegistry;

	setup(() => {
		counter = 0;
		host = { nextId: () => `id-${counter++}` };
		registry = new CallRoomRegistry(host);
	});

	function createHostRoom(name?: string) {
		const result = registry.createRoom(name);
		assert.strictEqual(result.ok, true, 'createRoom should succeed');
		// Narrowed for the assertions below.
		if (!result.ok) {
			throw new Error('unreachable');
		}
		return result;
	}

	function joinRoom(code: string, name?: string) {
		const result = registry.joinRoom(code, name);
		assert.strictEqual(result.ok, true, 'joinRoom should succeed');
		if (!result.ok) {
			throw new Error('unreachable');
		}
		return result;
	}

	test('create issues a join code and registers the host as a participant', () => {
		const { room, participant } = createHostRoom('Alice');
		assert.strictEqual(room.joinCode.length, 6);
		assert.match(room.joinCode, /^[A-Z0-9]{6}$/);
		assert.strictEqual(room.hostParticipantId, participant.participantId);
		assert.strictEqual(participant.isHost, true);
		assert.strictEqual(participant.name, 'Alice');
		assert.strictEqual(registry.roomCount, 1);
		assert.strictEqual(room.participants.size, 1);
	});

	test('create ignores blank names', () => {
		const { participant } = createHostRoom('   ');
		assert.strictEqual(participant.name, undefined);
	});

	test('join adds the participant and the room keeps growing membership', () => {
		const { room } = createHostRoom('Host');
		const joiner = joinRoom(room.joinCode, 'Joiner');
		assert.strictEqual(joiner.participant.isHost, false);
		assert.strictEqual(joiner.room, room);
		assert.strictEqual(room.participants.size, 2);
		assert.strictEqual(registry.getRoomOf(joiner.participant.participantId), room);
	});

	test('join is case-insensitive and tolerates surrounding whitespace', () => {
		const { room } = createHostRoom();
		const code = room.joinCode;
		const joined = registry.joinRoom(`  ${code.toLowerCase()}  `);
		assert.strictEqual(joined.ok, true);
	});

	test('wrong or unknown code is rejected with a typed error', () => {
		createHostRoom();
		const result = registry.joinRoom('ZZZZZZ');
		assert.strictEqual(result.ok, false);
		if (!result.ok) {
			assert.strictEqual(result.code, 'roomNotFound');
		}
	});

	test('malformed codes are rejected with invalidJoinCode', () => {
		createHostRoom();
		for (const bad of ['', 'ABC', 'ABCDEFG', 'AB C12!', 'ABCD12@']) {
			const result = registry.joinRoom(bad);
			assert.strictEqual(result.ok, false, `expected rejection for "${bad}"`);
			if (!result.ok) {
				assert.strictEqual(result.code, 'invalidJoinCode', bad);
			}
		}
	});

	test('a code from a closed room is rejected (expired by host leaving)', () => {
		const { room, participant } = createHostRoom('Host');
		joinRoom(room.joinCode, 'Joiner');
		registry.leave(participant.participantId);
		const result = registry.joinRoom(room.joinCode);
		assert.strictEqual(result.ok, false);
		if (!result.ok) {
			assert.strictEqual(result.code, 'roomNotFound');
		}
		assert.strictEqual(registry.roomCount, 0);
	});

	test('the 5th joiner is refused with roomFull, the 4th succeeds', () => {
		const { room } = createHostRoom('Host');
		const codes = room.joinCode;
		// Host + 3 joiners is fine.
		for (let i = 0; i < VIDEO_CALL_MAX_PARTICIPANTS - 1; i++) {
			joinRoom(codes, `peer-${i}`);
		}
		assert.strictEqual(room.participants.size, VIDEO_CALL_MAX_PARTICIPANTS);
		const fifth = registry.joinRoom(codes, 'late');
		assert.strictEqual(fifth.ok, false);
		if (!fifth.ok) {
			assert.strictEqual(fifth.code, 'roomFull');
		}
		assert.strictEqual(room.participants.size, VIDEO_CALL_MAX_PARTICIPANTS);
	});

	test('a non-host leaving keeps the room alive for the rest', () => {
		const { room, participant: host } = createHostRoom('Host');
		const joiner = joinRoom(room.joinCode, 'Joiner');
		const outcome = registry.leave(joiner.participant.participantId);
		assert.strictEqual(outcome.outcome, 'left');
		if (outcome.outcome === 'left') {
			assert.strictEqual(outcome.room, room);
			assert.strictEqual(outcome.participantId, joiner.participant.participantId);
		}
		assert.strictEqual(registry.roomCount, 1);
		assert.strictEqual(room.participants.size, 1);
		assert.ok(room.participants.has(host.participantId));
		assert.strictEqual(registry.getRoomOf(joiner.participant.participantId), undefined);
	});

	test('the host leaving closes the room and reports the remaining members', () => {
		const { room, participant: host } = createHostRoom('Host');
		const j1 = joinRoom(room.joinCode, 'j1');
		const j2 = joinRoom(room.joinCode, 'j2');
		const outcome = registry.leave(host.participantId);
		assert.strictEqual(outcome.outcome, 'closed');
		if (outcome.outcome === 'closed') {
			assert.strictEqual(outcome.room, room);
			assert.deepStrictEqual(outcome.closedParticipants.map(p => p.participantId).sort(), [j1.participant.participantId, j2.participant.participantId].sort());
		}
		assert.strictEqual(registry.roomCount, 0);
		assert.strictEqual(registry.getRoom(room.joinCode), undefined);
		assert.strictEqual(registry.getRoomOf(j1.participant.participantId), undefined);
		assert.strictEqual(registry.getRoomOf(j2.participant.participantId), undefined);
	});

	test('the last non-host leaving also closes an empty room', () => {
		const { room, participant: host } = createHostRoom('Host');
		const joiner = joinRoom(room.joinCode);
		registry.leave(joiner.participant.participantId);
		const outcome = registry.leave(host.participantId);
		assert.strictEqual(outcome.outcome, 'closed');
		assert.strictEqual(registry.roomCount, 0);
	});

	test('leaving without a room reports notFound', () => {
		const outcome = registry.leave('nobody');
		assert.strictEqual(outcome.outcome, 'notFound');
	});

	test('membership broadcasts enumerate everyone after each join', () => {
		const { room, participant: host } = createHostRoom('Host');
		const j1 = joinRoom(room.joinCode, 'j1');
		const j2 = joinRoom(room.joinCode, 'j2');
		const ids = [...room.participants.keys()];
		assert.deepStrictEqual(ids.sort(), [host.participantId, j1.participant.participantId, j2.participant.participantId].sort());
		assert.strictEqual(room.participants.get(room.hostParticipantId)?.isHost, true);
	});
});
