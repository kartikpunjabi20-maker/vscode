/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import {
	computeControls,
	computeStateView,
	computeTiles,
	tileOverlay
} from '../../browser/videoCallPaneViewModel.js';
import type { ICallParticipant } from '../../common/callService.js';

// ---- Test doubles -------------------------------------------------------------

class FakeTrack {
	constructor(public kind: 'audio' | 'video') { }
}

class FakeStream {
	constructor(private readonly tracks: FakeTrack[]) { }
	getVideoTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === 'video'); }
	getAudioTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === 'audio'); }
}

function participant(overrides: Partial<ICallParticipant> = {}): ICallParticipant {
	return {
		participantId: 'peer-1',
		name: 'Peer',
		isHost: true,
		connectionState: 'connected',
		remoteStream: undefined,
		...overrides
	};
}

// ---- Tiles --------------------------------------------------------------------

suite('videoCallPaneViewModel', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	suite('computeTiles', () => {
		test('always includes the self tile first', () => {
			const tiles = computeTiles([], undefined, undefined, false);
			assert.strictEqual(tiles.length, 1);
			assert.strictEqual(tiles[0].id, 'self');
			assert.strictEqual(tiles[0].isSelf, true);
			assert.strictEqual(tiles[0].showVideo, false, 'no local stream means an avatar, not a video');
		});

		test('the self tile shows video only with a camera track and the camera enabled', () => {
			const stream = new FakeStream([new FakeTrack('video')]) as unknown as MediaStream;
			assert.strictEqual(computeTiles([], undefined, stream, false)[0].showVideo, false);
			assert.strictEqual(computeTiles([], undefined, stream, true)[0].showVideo, true);
			const audioOnly = new FakeStream([new FakeTrack('audio')]) as unknown as MediaStream;
			assert.strictEqual(computeTiles([], undefined, audioOnly, true)[0].showVideo, false);
		});

		test('maps participants to tiles with name, host flag and connection state', () => {
			const tiles = computeTiles(
				[
					participant({ participantId: 'p1', name: 'Ada', isHost: true, connectionState: 'connected' }),
					participant({ participantId: 'p2', name: undefined, connectionState: 'reconnecting' })
				],
				'You',
				undefined,
				false
			);
			assert.strictEqual(tiles.length, 3);
			const ada = tiles[1];
			assert.strictEqual(ada.id, 'p1');
			assert.strictEqual(ada.label, 'Ada');
			assert.strictEqual(ada.isHost, true);
			assert.strictEqual(ada.isSelf, false);
			assert.strictEqual(ada.connectionState, 'connected');
			const unnamed = tiles[2];
			assert.strictEqual(unnamed.label, 'p2', 'unnamed participants fall back to their id');
			assert.strictEqual(unnamed.connectionState, 'reconnecting');
		});

		test('a remote tile shows video only when connected and their stream carries a video track', () => {
			const remoteStream = new FakeStream([new FakeTrack('video')]) as unknown as MediaStream;
			const connected = participant({ remoteStream });
			const tiles = computeTiles([connected], undefined, undefined, false);
			assert.strictEqual(tiles[1].showVideo, true);

			const reconnecting = participant({ remoteStream, connectionState: 'reconnecting' });
			assert.strictEqual(computeTiles([reconnecting], undefined, undefined, false)[1].showVideo, false);

			const cameraOff = participant({ remoteStream: new FakeStream([]) as unknown as MediaStream });
			assert.strictEqual(computeTiles([cameraOff], undefined, undefined, false)[1].showVideo, false, 'no video track means an avatar');
		});
	});

	suite('tileOverlay', () => {
		test('reconnecting and disconnected produce overlays; healthy states do not', () => {
			assert.ok(tileOverlay('reconnecting'));
			assert.ok(tileOverlay('disconnected'));
			assert.strictEqual(tileOverlay('connected'), undefined);
			assert.strictEqual(tileOverlay('connecting'), undefined);
		});
	});

	// ---- State → visible actions ----------------------------------------------

	suite('computeStateView', () => {
		const noError = { lastError: undefined, joinCode: undefined, endpoint: 'ws://127.0.0.1:8765' };

		test('Idle shows the form with start and join actions', () => {
			const view = computeStateView('Idle', noError);
			assert.strictEqual(view.showForm, true);
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['start', 'join']);
			assert.strictEqual(view.actions[0].primary, true);
		});

		test('RequestingMedia offers only cancel', () => {
			const view = computeStateView('RequestingMedia', noError);
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['cancel']);
			assert.strictEqual(view.showForm, false);
		});

		test('PermissionDenied offers retry and back to idle', () => {
			const view = computeStateView('PermissionDenied', noError);
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['retry', 'backToIdle']);
			assert.strictEqual(view.actions[0].primary, true);
		});

		test('Connecting surfaces the join code with a copy affordance and cancel', () => {
			const view = computeStateView('Connecting', { ...noError, joinCode: 'AB12' });
			assert.strictEqual(view.joinCode, 'AB12');
			assert.ok(view.detail.includes('AB12'), 'the detail must carry the code to share');
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['copyJoinCode', 'cancel']);
			assert.strictEqual(view.showTiles, true);
		});

		test('Connecting without a code (joiner before room event) offers only cancel', () => {
			const view = computeStateView('Connecting', noError);
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['cancel']);
		});

		test('InCall shows tiles and offers leave', () => {
			const view = computeStateView('InCall', { ...noError, joinCode: 'AB12' });
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['leave']);
			assert.strictEqual(view.showTiles, true);
			assert.strictEqual(view.showForm, false);
		});

		test('ServerError names the endpoint and the typed error, and offers recovery', () => {
			const view = computeStateView('ServerError', {
				...noError,
				lastError: { code: 'roomNotFound', message: 'no such room' }
			});
			assert.ok(view.detail.includes('no such room'));
			assert.ok(view.detail.includes('ws://127.0.0.1:8765'), 'the error must name the endpoint being reached');
			assert.deepStrictEqual(view.actions.map(a => a.kind), ['retry', 'backToIdle']);
			assert.strictEqual(view.joinCode, undefined);
		});
	});

	// ---- Controls --------------------------------------------------------------

	suite('computeControls', () => {
		test('no controls outside a call', () => {
			assert.deepStrictEqual(computeControls('Idle', true, true, false), []);
			assert.deepStrictEqual(computeControls('Connecting', true, true, false), []);
			assert.deepStrictEqual(computeControls('ServerError', true, true, false), []);
		});

		test('InCall exposes mic, camera, screen share and leave with pressed states', () => {
			const controls = computeControls('InCall', true, false, true);
			assert.deepStrictEqual(controls.map(c => c.kind), ['toggleMic', 'toggleCamera', 'toggleScreenShare', 'leave']);
			assert.strictEqual(controls[0].pressed, true);
			assert.strictEqual(controls[1].pressed, false);
			assert.strictEqual(controls[2].pressed, true);
			assert.ok(controls.every(c => c.ariaLabel.length > 0), 'every control has an accessible name');
		});
	});
});
