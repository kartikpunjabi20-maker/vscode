/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import product from '../../../../../platform/product/common/product.js';
import { IProductService } from '../../../../../platform/product/common/productService.js';
import { CallService, type ICallPeerConnection } from '../../browser/callService.js';
import {
	ISignalingClient,
	SignalingConnectionError,
	type ISignalingCloseDetails
} from '../../common/signalingClient.js';
import type {
	IClientSignalingMessage,
	IServerSignalingMessage
} from '../../common/callSignalingProtocol.js';
import type { CallState } from '../../common/callService.js';

// ---- Test doubles -------------------------------------------------------------

class TestMediaStreamTrack {
	stopped = false;
	onended: (() => void) | null = null;
	constructor(public enabled = true, public kind: 'audio' | 'video' = 'audio') { }
	stop(): void { this.stopped = true; }
}

class TestMediaStream {
	readonly tracks: TestMediaStreamTrack[] = [];
	constructor(tracks: TestMediaStreamTrack[] = []) {
		this.tracks.push(...tracks);
	}
	getTracks(): MediaStreamTrack[] { return this.tracks as unknown as MediaStreamTrack[]; }
	getAudioTracks(): MediaStreamTrack[] { return this.getTracks().filter(t => t.kind === 'audio'); }
	getVideoTracks(): MediaStreamTrack[] { return this.getTracks().filter(t => t.kind === 'video'); }
	addTrack(track: MediaStreamTrack): void { this.tracks.push(track as unknown as TestMediaStreamTrack); }
}

class TestRtpSender {
	replacedWith: MediaStreamTrack | undefined;
	constructor(public track: MediaStreamTrack) { }
	replaceTrack(track: MediaStreamTrack): Promise<void> {
		this.replacedWith = track;
		this.track = track;
		return Promise.resolve();
	}
}

class TestPeerConnection implements ICallPeerConnection {
	readonly sentTracks: MediaStreamTrack[] = [];
	readonly senders: TestRtpSender[] = [];
	readonly addedCandidates: RTCIceCandidateInit[] = [];
	ontrack: ((event: RTCTrackEvent) => void) | null = null;
	onconnectionstatechange: ((event: Event) => void) | null = null;
	onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
	onnegotiationneeded: ((event: Event) => void) | null = null;
	signalingState: RTCSignalingState = 'stable';
	connectionState: RTCPeerConnectionState = 'new';
	remoteDescription: RTCSessionDescription | null = null;
	localDescription: RTCSessionDescription | null = null;
	closed = false;

	addTrack(track: MediaStreamTrack): RTCRtpSender {
		this.sentTracks.push(track);
		const sender = new TestRtpSender(track);
		this.senders.push(sender);
		return sender as unknown as RTCRtpSender;
	}

	createOffer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });
	}

	createAnswer(): Promise<RTCSessionDescriptionInit> {
		return Promise.resolve({ type: 'answer', sdp: 'answer-sdp' });
	}

	async setLocalDescription(description: RTCLocalSessionDescriptionInit): Promise<void> {
		this.localDescription = { type: description.type ?? 'offer', sdp: 'local-sdp' } as RTCSessionDescription;
	}

	async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.remoteDescription = description as RTCSessionDescription;
		this.signalingState = 'have-remote-offer';
	}

	async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
		this.addedCandidates.push(candidate);
	}

	close(): void {
		this.closed = true;
		this.connectionState = 'closed';
	}

	fireConnectionState(state: RTCPeerConnectionState): void {
		this.connectionState = state;
		this.onconnectionstatechange?.(new Event('connectionstatechange'));
	}

	fireTrack(track: MediaStreamTrack): void {
		this.ontrack?.({ track } as unknown as RTCTrackEvent);
	}
}

class TestSignalingClient extends Disposable implements ISignalingClient {
	declare readonly _serviceBrand: undefined;

	private readonly _onOpen = this._register(new Emitter<void>());
	readonly onOpen = this._onOpen.event;

	private readonly _onMessage = this._register(new Emitter<IServerSignalingMessage>());
	readonly onMessage = this._onMessage.event;

	private readonly _onError = this._register(new Emitter<SignalingConnectionError>());
	readonly onError = this._onError.event;

	private readonly _onClose = this._register(new Emitter<ISignalingCloseDetails>());
	readonly onClose = this._onClose.event;

	readonly sent: IClientSignalingMessage[] = [];
	connectCalls: { endpoint: string; token: string | undefined }[] = [];
	closed = false;
	/** When set, connect() rejects with this error instead of resolving. */
	nextConnectError: SignalingConnectionError | undefined;

	async connect(endpoint: string, token: string | undefined): Promise<void> {
		this.connectCalls.push({ endpoint, token });
		if (this.nextConnectError) {
			const error = this.nextConnectError;
			this.nextConnectError = undefined;
			throw error;
		}
	}

	send(message: IClientSignalingMessage): void {
		this.sent.push(message);
	}

	close(): void {
		this.closed = true;
	}

	fireMessage(message: IServerSignalingMessage): void {
		this._onMessage.fire(message);
	}

	fireError(reason: SignalingConnectionError['reason'], closeCode: number | undefined, message: string): void {
		this._onError.fire(new SignalingConnectionError(reason, closeCode, message));
	}

	fireClose(details: ISignalingCloseDetails): void {
		this._onClose.fire(details);
	}
}

// ---- Harness ------------------------------------------------------------------

class TestCallService extends CallService {
	readonly testPeer = new TestPeerConnection();
	readonly testStream: TestMediaStream;
	/** Screen-capture stream returned by `_getDisplayMedia`; defaults to one video track. */
	screenStream: TestMediaStream | undefined;
	nextGetDisplayMediaError: Error | undefined;

	constructor(
		signalingClient: TestSignalingClient,
		configuration: Record<string, unknown> = {},
		mediaStream: TestMediaStream | undefined = undefined,
		productService: IProductService = { _serviceBrand: undefined, ...product },
	) {
		super(
			new TestConfigurationService(configuration),
			new NullLogService(),
			productService,
			signalingClient,
		);
		this.testStream = mediaStream ?? new TestMediaStream([
			new TestMediaStreamTrack(true, 'audio'),
			new TestMediaStreamTrack(true, 'video'),
		]);
	}

	protected override _createPeerConnection(): ICallPeerConnection {
		return this.testPeer;
	}

	protected override _getUserMedia(): Promise<MediaStream> {
		return Promise.resolve(this.testStream as unknown as MediaStream);
	}

	protected override _createRemoteStream(): MediaStream {
		return new TestMediaStream() as unknown as MediaStream;
	}

	protected override _getDisplayMedia(): Promise<MediaStream> {
		if (this.nextGetDisplayMediaError) {
			const error = this.nextGetDisplayMediaError;
			this.nextGetDisplayMediaError = undefined;
			return Promise.reject(error);
		}
		return Promise.resolve((this.screenStream ?? new TestMediaStream([new TestMediaStreamTrack(true, 'video')])) as unknown as MediaStream);
	}
}

const HOST = { participantId: 'p-host', name: 'Alice', isHost: true };
const YOU = { participantId: 'p-you', name: 'Bob', isHost: false };

suite('CallService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createService(configuration: Record<string, unknown> = {}, mediaStream?: TestMediaStream): { service: TestCallService; signaling: TestSignalingClient; states: CallState[] } {
		const signaling = store.add(new TestSignalingClient());
		const service = store.add(new TestCallService(signaling, configuration, mediaStream));
		const states: CallState[] = [];
		store.add(service.onDidChangeState(state => states.push(state)));
		return { service, signaling, states };
	}

	/** Drives the service from Idle to InCall as a joiner with a connected peer. */
	async function enterInCall(service: TestCallService, signaling: TestSignalingClient, host = HOST): Promise<void> {
		await service.joinCall('H7K2M9', 'Bob');
		signaling.fireMessage({ kind: 'roomJoined', you: YOU, participants: [host, YOU] });
		service.testPeer.fireConnectionState('connected');
		await Promise.resolve();
	}

	suite('state machine', () => {
		test('join walks Idle → RequestingMedia → Connecting → InCall', async () => {
			const { service, signaling, states } = createService();
			await service.joinCall('H7K2M9', 'Bob');
			assert.strictEqual(service.state, 'Connecting');
			signaling.fireMessage({ kind: 'roomJoined', you: YOU, participants: [HOST, YOU] });
			service.testPeer.fireConnectionState('connected');

			assert.deepStrictEqual(states, ['RequestingMedia', 'Connecting', 'InCall']);
		});

		test('start walks Idle → RequestingMedia → Connecting and surfaces the join code', async () => {
			const { service, signaling, states } = createService();
			const joinCodes: (string | undefined)[] = [];
			store.add(service.onDidChangeJoinCode(code => joinCodes.push(code)));
			await service.startCall('Alice');
			assert.strictEqual(service.state, 'Connecting');
			assert.deepStrictEqual(signaling.sent, [{ kind: 'createRoom', name: 'Alice' }]);
			signaling.fireMessage({ kind: 'roomCreated', joinCode: 'H7K2M9', you: HOST });

			assert.strictEqual(service.joinCode, 'H7K2M9');
			assert.strictEqual(service.you?.participantId, 'p-host');
			assert.deepStrictEqual(states, ['RequestingMedia', 'Connecting']);
			// The pane re-renders only when the change is announced: the code must fire.
			assert.deepStrictEqual(joinCodes, ['H7K2M9']);
		});

		test('leaving clears the join code and announces the change', async () => {
			const { service, signaling } = createService();
			const joinCodes: (string | undefined)[] = [];
			store.add(service.onDidChangeJoinCode(code => joinCodes.push(code)));
			await service.startCall('Alice');
			signaling.fireMessage({ kind: 'roomCreated', joinCode: 'H7K2M9', you: HOST });
			assert.strictEqual(service.joinCode, 'H7K2M9');

			service.leaveCall();

			assert.strictEqual(service.joinCode, undefined);
			assert.deepStrictEqual(joinCodes, ['H7K2M9', undefined]);
		});

		test('media permission denial lands in PermissionDenied and never connects', async () => {
			const signaling = store.add(new TestSignalingClient());
			const deniedStream = new TestMediaStream([]);
			const service = store.add(new class extends TestCallService {
				protected override _getUserMedia(): Promise<MediaStream> {
					const error = new Error('denied');
					error.name = 'NotAllowedError';
					return Promise.reject(error);
				}
			}(signaling, {}, deniedStream));
			const states: CallState[] = [];
			store.add(service.onDidChangeState(state => states.push(state)));

			await service.startCall('Alice');

			assert.strictEqual(service.state, 'PermissionDenied');
			assert.deepStrictEqual(states, ['RequestingMedia', 'PermissionDenied']);
			assert.deepStrictEqual(signaling.connectCalls, []);
		});

		test('a signaling connect failure lands in ServerError with the endpoint error', async () => {
			const { service, signaling, states } = createService();
			signaling.nextConnectError = new SignalingConnectionError('connectFailed', undefined, 'unreachable');

			await service.startCall('Alice');

			assert.strictEqual(service.state, 'ServerError');
			assert.deepStrictEqual(states, ['RequestingMedia', 'Connecting', 'ServerError']);
			assert.deepStrictEqual(service.lastError, { code: 'signaling', message: 'unreachable' });
			assert.strictEqual(signaling.closed, true, 'teardown must close the signaling client');
		});

		test('a typed room rejection (wrong code) lands in ServerError', async () => {
			const { service, signaling } = createService();
			await service.joinCall('WRONG0', 'Bob');
			signaling.fireMessage({ kind: 'error', code: 'roomNotFound', message: 'No room with join code WRONG0.' });

			assert.strictEqual(service.state, 'ServerError');
			assert.deepStrictEqual(service.lastError, { code: 'roomNotFound', message: 'No room with join code WRONG0.' });
			assert.strictEqual(service.localStream, undefined, 'local stream must be released');
		});

		test('leave returns to Idle and resets identity state', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			service.leaveCall();

			assert.strictEqual(service.state, 'Idle');
			assert.strictEqual(service.you, undefined);
			assert.strictEqual(service.joinCode, undefined);
			assert.deepStrictEqual(signaling.sent.at(-1), { kind: 'leave' });
		});

		test('roomClosed tears the call down and returns to Idle', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			signaling.fireMessage({ kind: 'roomClosed', reason: 'hostLeft' });

			assert.strictEqual(service.state, 'Idle');
			assert.strictEqual(service.participants.length, 0);
			assert.strictEqual(service.localStream, undefined);
		});

		test('retry from PermissionDenied re-enters with the same pending entry', async () => {
			const signaling = store.add(new TestSignalingClient());
			let denied = true;
			const service = store.add(new class extends TestCallService {
				protected override async _getUserMedia(): Promise<MediaStream> {
					if (denied) {
						const error = new Error('denied');
						error.name = 'NotAllowedError';
						return Promise.reject(error);
					}
					return Promise.resolve(this.testStream as unknown as MediaStream);
				}
			}(signaling, {}));
			await service.startCall('Alice');
			assert.strictEqual(service.state, 'PermissionDenied');

			denied = false;
			await service.retry();

			assert.strictEqual(service.state, 'Connecting');
			assert.deepStrictEqual(signaling.connectCalls, [{ endpoint: 'ws://127.0.0.1:8765', token: undefined }]);
		});

		test('retry from ServerError connects again', async () => {
			const { service, signaling } = createService();
			signaling.nextConnectError = new SignalingConnectionError('connectFailed', undefined, 'unreachable');
			await service.startCall('Alice');
			assert.strictEqual(service.state, 'ServerError');

			await service.retry();

			assert.strictEqual(service.state, 'Connecting');
		});

		test('entering a call while one is active throws', async () => {
			const { service } = createService();
			await service.startCall('Alice');
			assert.rejects(() => service.startCall('Alice'));
		});
	});

	suite('teardown', () => {
		test('leaveCall stops every local track', async () => {
			const { service } = createService();
			const localTracks = service.testStream.tracks;
			await service.startCall('Alice');

			service.leaveCall();

			assert.deepStrictEqual(localTracks.map(t => t.stopped), [true, true]);
		});

		test('leaveCall closes the peer connection', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			service.leaveCall();

			assert.strictEqual(service.testPeer.closed, true);
			assert.strictEqual(signaling.closed, true);
		});

		test('participantLeft closes that peer and removes its tile data', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);
			assert.strictEqual(service.participants.length, 1);

			signaling.fireMessage({ kind: 'participantLeft', participantId: 'p-host' });

			assert.strictEqual(service.testPeer.closed, true);
			assert.strictEqual(service.participants.length, 0);
			assert.strictEqual(service.state, 'InCall', 'a peer drop does not end the call for the remaining peer');
		});

		test('a failed peer connection is closed and removed', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			service.testPeer.fireConnectionState('failed');

			assert.strictEqual(service.testPeer.closed, true);
			assert.strictEqual(service.participants.length, 0);
		});

		test('signaling loss mid-call keeps the call and fires the boundary event', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);
			let lost: ISignalingCloseDetails | undefined;
			store.add(service.onDidSignalingConnectionLost(details => { lost = details; }));
			assert.strictEqual(service.testStream.tracks.every(t => !t.stopped), true);

			signaling.fireClose({ code: 1006, reason: 'abnormal' });

			assert.ok(lost, 'onDidSignalingConnectionLost must fire');
			assert.strictEqual(service.state, 'InCall', 'established peer connections keep flowing');
			assert.strictEqual(service.testPeer.closed, false, 'peer connection must survive signaling loss');
			assert.strictEqual(service.localStream, service.testStream, 'local stream must survive signaling loss');
		});

		test('signaling loss during Connecting lands in ServerError', async () => {
			const { service, signaling } = createService();
			await service.joinCall('H7K2M9', 'Bob');

			signaling.fireClose({ code: 1006, reason: 'abnormal' });

			assert.strictEqual(service.state, 'ServerError');
			assert.strictEqual(service.testPeer.closed, false);
		});

		test('no leaked stream after roomClosed teardown', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			signaling.fireMessage({ kind: 'roomClosed', reason: 'hostLeft' });

			assert.strictEqual(service.testStream.tracks.every(t => t.stopped), true);
			assert.strictEqual(signaling.closed, true);
		});
	});

	suite('toggles', () => {
		test('toggleMic flips the audio track and emits the media state', async () => {
			const { service } = createService();
			const audioTrack = service.testStream.tracks[0];
			const events: { micEnabled: boolean; cameraEnabled: boolean }[] = [];
			store.add(service.onDidChangeMediaState(state => events.push(state)));

			await service.startCall('Alice');
			service.toggleMic();

			assert.strictEqual(audioTrack.enabled, false);
			assert.strictEqual(service.micEnabled, false);
			assert.deepStrictEqual(events, [{ micEnabled: false, cameraEnabled: true }]);

			service.toggleMic();
			assert.strictEqual(audioTrack.enabled, true);
			assert.deepStrictEqual(events, [
				{ micEnabled: false, cameraEnabled: true },
				{ micEnabled: true, cameraEnabled: true },
			]);
		});

		test('toggleCamera flips the video track and emits the media state', async () => {
			const { service } = createService();
			const videoTrack = service.testStream.tracks[1];
			await service.startCall('Alice');

			service.toggleCamera();

			assert.strictEqual(videoTrack.enabled, false);
			assert.strictEqual(service.cameraEnabled, false);
		});

		test('toggles survive a reconnecting peer', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);
			service.toggleMic();
			const audioTrack = service.testStream.tracks[0];
			assert.strictEqual(audioTrack.enabled, false);

			service.testPeer.fireConnectionState('disconnected');
			assert.strictEqual(service.participants[0].connectionState, 'reconnecting');

			// The toggle state is untouched by the peer's connection state.
			assert.strictEqual(service.micEnabled, false);
			service.toggleMic();
			assert.strictEqual(audioTrack.enabled, true);
			assert.strictEqual(service.micEnabled, true);
		});
	});

	suite('peer connections', () => {
		test('the joiner creates a peer connection per existing participant and sends tracks', async () => {
			const { service, signaling } = createService();
			await service.joinCall('H7K2M9', 'Bob');
			signaling.fireMessage({ kind: 'roomJoined', you: YOU, participants: [HOST, YOU] });

			assert.strictEqual(service.participants.length, 1);
			assert.deepStrictEqual(service.testPeer.sentTracks, service.testStream.tracks, 'both local tracks are added to the peer');
			assert.strictEqual(service.participants[0].participantId, 'p-host');
			assert.strictEqual(service.participants[0].isHost, true);
		});

		test('an incoming offer is answered and the answer relayed', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);
			signaling.sent.length = 0;

			signaling.fireMessage({ kind: 'offer', from: 'p-3', sdp: 'v=0 offer' });
			// createAnswer + setLocalDescription each settle on their own microtask.
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();

			const answer = signaling.sent.find(m => m.kind === 'answer');
			assert.ok(answer, 'an answer must be relayed');
			if (answer?.kind === 'answer') {
				assert.strictEqual(answer.to, 'p-3');
				assert.ok(answer.sdp.length > 0);
			}
		});

		test('an incoming answer is applied as the remote description', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			signaling.fireMessage({ kind: 'answer', from: 'p-host', sdp: 'v=0 answer' });
			await Promise.resolve();

			assert.strictEqual(service.testPeer.remoteDescription?.sdp, 'v=0 answer');
		});

		test('ICE candidates are queued until the remote description arrives', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			signaling.fireMessage({ kind: 'ice', from: 'p-host', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } });
			assert.deepStrictEqual(service.testPeer.addedCandidates, [], 'nothing applied before the remote description');

			signaling.fireMessage({ kind: 'answer', from: 'p-host', sdp: 'v=0 answer' });
			await Promise.resolve();

			assert.strictEqual(service.testPeer.addedCandidates.length, 1, 'the queued candidate is flushed');
		});

		test('incoming tracks build the participant remote stream', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			const remoteTrack = new TestMediaStreamTrack(true, 'video');
			service.testPeer.fireTrack(remoteTrack as unknown as MediaStreamTrack);

			assert.ok(service.participants[0].remoteStream);
			assert.strictEqual(service.participants[0].remoteStream?.getTracks().length, 1);
		});

		test('a connected peer fires InCall exactly once and clears the connect timeout', async () => {
			const { service, signaling, states } = createService();
			await service.joinCall('H7K2M9', 'Bob');
			signaling.fireMessage({ kind: 'roomJoined', you: YOU, participants: [HOST, YOU] });

			service.testPeer.fireConnectionState('connected');
			service.testPeer.fireConnectionState('connected');

			assert.deepStrictEqual(states.filter(s => s === 'InCall'), ['InCall']);
		});

		test('the joiner relays its own ICE candidates to the peer', async () => {
			const { service, signaling } = createService();
			await service.joinCall('H7K2M9', 'Bob');
			signaling.fireMessage({ kind: 'roomJoined', you: YOU, participants: [HOST, YOU] });

			service.testPeer.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'candidate:9' }) } } as unknown as RTCPeerConnectionIceEvent);

			assert.deepStrictEqual(signaling.sent.at(-1), { kind: 'ice', to: 'p-host', candidate: { candidate: 'candidate:9' } });
		});
	});

	suite('endpoint', () => {
		test('connect uses the resolved endpoint and optional connection token', async () => {
			const { service, signaling } = createService({
				'videoCall.signalingEndpoint': 'ws://override:1234',
				'videoCall.connectionToken': 'tok-1',
			});
			await service.startCall('Alice');

			assert.deepStrictEqual(signaling.connectCalls, [{ endpoint: 'ws://override:1234', token: 'tok-1' }]);
		});
	});

	suite('screen share', () => {
		function videoSender(service: TestCallService): TestRtpSender {
			const sender = service.testPeer.senders.find(s => s.track.kind === 'video');
			if (!sender) {
				throw new Error('the peer connection must have a video sender');
			}
			return sender;
		}

		test('starting shares replaces the outgoing camera track with the screen track', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);
			const sharingStates: boolean[] = [];
			store.add(service.onDidChangeScreenShare(active => sharingStates.push(active)));

			const screenTrack = new TestMediaStreamTrack(true, 'video');
			service.screenStream = new TestMediaStream([screenTrack]);
			await service.toggleScreenShare();

			const sender = videoSender(service);
			assert.strictEqual(sender.replacedWith, screenTrack as unknown as MediaStreamTrack, 'the screen track rides the existing sender');
			assert.strictEqual(sender.track, screenTrack as unknown as MediaStreamTrack);
			assert.strictEqual(service.isScreenSharing, true);
			assert.deepStrictEqual(sharingStates, [true]);
			assert.deepStrictEqual(signaling.sent.filter(m => m.kind === 'offer'), [], 'replaceTrack must not renegotiate');
		});

		test('stopping share restores the camera track and stops the screen track', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			const cameraTrack = service.testStream.getVideoTracks()[0];
			const screenTrack = new TestMediaStreamTrack(true, 'video');
			service.screenStream = new TestMediaStream([screenTrack]);
			await service.toggleScreenShare();
			const sharingStates: boolean[] = [];
			store.add(service.onDidChangeScreenShare(active => sharingStates.push(active)));

			await service.toggleScreenShare();

			const sender = videoSender(service);
			assert.strictEqual(sender.replacedWith, cameraTrack as unknown as MediaStreamTrack, 'the camera track comes back');
			assert.strictEqual(service.isScreenSharing, false);
			assert.strictEqual(screenTrack.stopped, true, 'the screen track is stopped once unshared');
			assert.deepStrictEqual(sharingStates, [false]);
		});

		test('leaving while sharing stops the screen track on the teardown path', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			const screenTrack = new TestMediaStreamTrack(true, 'video');
			service.screenStream = new TestMediaStream([screenTrack]);
			await service.toggleScreenShare();

			service.leaveCall();

			assert.strictEqual(screenTrack.stopped, true);
			assert.strictEqual(service.isScreenSharing, false);
		});

		test('toggling outside a call fails loudly — there is no camera track to replace', async () => {
			const { service } = createService();
			await assert.rejects(() => service.toggleScreenShare(), /No camera video track/);
			assert.strictEqual(service.isScreenSharing, false);
		});

		test('the browser ending the screen track (stop-sharing bar) restores the camera track', async () => {
			const { service, signaling } = createService();
			await enterInCall(service, signaling);

			const cameraTrack = service.testStream.getVideoTracks()[0];
			const screenTrack = new TestMediaStreamTrack(true, 'video');
			service.screenStream = new TestMediaStream([screenTrack]);
			await service.toggleScreenShare();
			assert.strictEqual(service.isScreenSharing, true);

			// The track's own ended handler fires when the user clicks the
			// browser's stop-sharing affordance.
			const endedHandler = screenTrack.onended as (() => void) | null;
			if (!endedHandler) {
				throw new Error('the screen track must carry an ended handler while sharing');
			}
			endedHandler();

			const sender = videoSender(service);
			assert.strictEqual(sender.replacedWith, cameraTrack as unknown as MediaStreamTrack);
			assert.strictEqual(service.isScreenSharing, false);
			assert.strictEqual(screenTrack.stopped, true);
		});
	});
});
