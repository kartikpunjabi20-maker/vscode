/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { parseSignalingMessage, serializeClientMessage, validateClientMessage } from '../../common/callSignalingCodec.js';
import type { IClientSignalingMessage } from '../../common/callSignalingProtocol.js';

const HOST_INFO = { participantId: 'p-host', name: 'Alice', isHost: true };
const JOINER_INFO = { participantId: 'p-join', name: 'Bob', isHost: false };

suite('CallSignalingCodec', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	suite('parseSignalingMessage', () => {
		test('parses every server message kind from raw JSON text', () => {
			const frames: [string, string][] = [
				['roomCreated', JSON.stringify({ kind: 'roomCreated', joinCode: 'H7K2M9', you: HOST_INFO })],
				['roomJoined', JSON.stringify({ kind: 'roomJoined', you: JOINER_INFO, participants: [HOST_INFO, JOINER_INFO] })],
				['participantJoined', JSON.stringify({ kind: 'participantJoined', participant: JOINER_INFO })],
				['participantLeft', JSON.stringify({ kind: 'participantLeft', participantId: 'p-join' })],
				['roomClosed', JSON.stringify({ kind: 'roomClosed', reason: 'hostLeft' })],
				['offer', JSON.stringify({ kind: 'offer', from: 'p-host', sdp: 'v=0...' })],
				['answer', JSON.stringify({ kind: 'answer', from: 'p-join', sdp: 'v=0...' })],
				['ice', JSON.stringify({ kind: 'ice', from: 'p-host', candidate: { candidate: 'candidate:1', sdpMid: '0' } })],
				['error', JSON.stringify({ kind: 'error', code: 'roomFull', message: 'full' })],
			];
			for (const [kind, raw] of frames) {
				const parsed = parseSignalingMessage(raw);
				if (!parsed) {
					throw new Error(`should parse ${kind}`);
				}
				assert.strictEqual(parsed.kind, kind, `kind of ${kind}`);
			}
		});

		test('preserves the payload fields of a relayed offer', () => {
			const parsed = parseSignalingMessage(JSON.stringify({ kind: 'offer', from: 'p-host', sdp: 'v=0 offer' }));
			assert.deepStrictEqual(parsed, { kind: 'offer', from: 'p-host', sdp: 'v=0 offer' });
		});

		test('preserves the join code and identity of roomCreated', () => {
			const parsed = parseSignalingMessage(JSON.stringify({ kind: 'roomCreated', joinCode: 'H7K2M9', you: HOST_INFO }));
			assert.deepStrictEqual(parsed, { kind: 'roomCreated', joinCode: 'H7K2M9', you: HOST_INFO });
		});

		test('collects the roster of roomJoined in order', () => {
			const parsed = parseSignalingMessage(JSON.stringify({ kind: 'roomJoined', you: JOINER_INFO, participants: [HOST_INFO, JOINER_INFO] }));
			assert.ok(parsed?.kind === 'roomJoined');
			if (parsed?.kind === 'roomJoined') {
				assert.deepStrictEqual(parsed.participants, [HOST_INFO, JOINER_INFO]);
			}
		});

		test('rejects malformed JSON, non-objects, and unknown kinds', () => {
			assert.strictEqual(parseSignalingMessage('not json'), undefined);
			assert.strictEqual(parseSignalingMessage('42'), undefined);
			assert.strictEqual(parseSignalingMessage('"a string"'), undefined);
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'nope' })), undefined);
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ noKind: true })), undefined);
			assert.strictEqual(parseSignalingMessage(undefined), undefined);
			assert.strictEqual(parseSignalingMessage(null), undefined);
		});

		test('rejects well-known kinds with missing or invalid fields', () => {
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'roomCreated', joinCode: 'H7K2M9' })), undefined, 'missing you');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'roomCreated', joinCode: '', you: HOST_INFO })), undefined, 'empty joinCode');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'roomJoined', you: JOINER_INFO })), undefined, 'missing participants');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'participantLeft' })), undefined, 'missing participantId');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'participantLeft', participantId: '' })), undefined, 'empty participantId');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'roomClosed', reason: 'anythingElse' })), undefined, 'wrong reason');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'offer', sdp: 'v=0' })), undefined, 'missing from');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'offer', from: 'p-host' })), undefined, 'missing sdp');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'ice', from: 'p-host', candidate: 'nope' })), undefined, 'candidate not an object');
			assert.strictEqual(parseSignalingMessage(JSON.stringify({ kind: 'error', code: 'notARealCode', message: 'x' })), undefined, 'unknown error code');
		});

		test('accepts already-decoded objects, not only raw text', () => {
			const parsed = parseSignalingMessage({ kind: 'participantLeft', participantId: 'p-1' });
			assert.deepStrictEqual(parsed, { kind: 'participantLeft', participantId: 'p-1' });
		});

		test('treats a participant without isHost as not the host', () => {
			const parsed = parseSignalingMessage(JSON.stringify({ kind: 'participantJoined', participant: { participantId: 'p-x' } }));
			assert.ok(parsed?.kind === 'participantJoined');
			if (parsed?.kind === 'participantJoined') {
				assert.strictEqual(parsed.participant.isHost, false);
				assert.strictEqual(parsed.participant.name, undefined);
			}
		});
	});

	suite('validateClientMessage', () => {
		test('accepts every client message kind', () => {
			const messages: IClientSignalingMessage[] = [
				{ kind: 'createRoom', name: 'Alice' },
				{ kind: 'joinRoom', joinCode: 'H7K2M9', name: 'Bob' },
				{ kind: 'leave' },
				{ kind: 'offer', to: 'p-join', sdp: 'v=0' },
				{ kind: 'answer', to: 'p-host', sdp: 'v=0' },
				{ kind: 'ice', to: 'p-host', candidate: { candidate: 'candidate:1' } },
			];
			for (const message of messages) {
				assert.strictEqual(validateClientMessage(message), message, `should accept ${message.kind}`);
			}
		});

		test('rejects unknown kinds and missing fields', () => {
			assert.strictEqual(validateClientMessage({ kind: 'nope' } as unknown as IClientSignalingMessage), undefined);
			assert.strictEqual(validateClientMessage({ kind: 'joinRoom', joinCode: '   ' }), undefined, 'blank join code');
			assert.strictEqual(validateClientMessage({ kind: 'offer', to: '', sdp: 'v=0' }), undefined, 'empty to');
			assert.strictEqual(validateClientMessage({ kind: 'offer', to: 'p-1', sdp: '' }), undefined, 'empty sdp');
			assert.strictEqual(validateClientMessage({ kind: 'answer', to: 'p-1' } as unknown as IClientSignalingMessage), undefined, 'missing sdp');
			assert.strictEqual(validateClientMessage({ kind: 'ice', to: 'p-1', candidate: null }), undefined, 'missing candidate');
		});

		test('serializes a validated message to one JSON frame', () => {
			const message: IClientSignalingMessage = { kind: 'joinRoom', joinCode: 'H7K2M9' };
			const frame = serializeClientMessage(message);
			assert.deepStrictEqual(JSON.parse(frame), message);
		});
	});
});
