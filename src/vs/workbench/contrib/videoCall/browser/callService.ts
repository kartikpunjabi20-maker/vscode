/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Browser implementation of {@link ICallService}: the video-call state machine,
 * peer-connection management, and media-track toggles. Media uses the
 * renderer's `RTCPeerConnection` and `getUserMedia` directly (following the
 * chat voice client, `chat/browser/voiceClient/voiceClientService.ts`), no
 * webview and no media vendor. Signaling rides {@link ISignalingClient};
 * media flows strictly peer-to-peer.
 *
 * State machine (the spec's state table):
 * - `Idle` → `RequestingMedia` on start/join
 * - `RequestingMedia` → `Connecting` on granted media, `PermissionDenied` on
 *   `NotAllowedError`
 * - `Connecting` → `InCall` when the first peer connection establishes,
 *   `ServerError` on signaling failure
 * - every teardown path (leave, peer drop to empty, server loss) → `Idle`
 */

import { disposableTimeout } from '../../../../base/common/async.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import {
	CallState,
	ICallMediaState,
	ICallParticipant,
	ICallService,
	isPermissionDeniedError
} from '../common/callService.js';
import { getSignalingEndpoint } from '../common/callEndpoint.js';
import type {
	IAnswerRelayEvent,
	IClientSignalingMessage,
	IIceRelayEvent,
	IOfferRelayEvent,
	IParticipantInfo,
	IServerSignalingMessage,
	ISignalingErrorEvent
} from '../common/callSignalingProtocol.js';
import { ISignalingClient, SignalingConnectionError, type ISignalingCloseDetails } from '../common/signalingClient.js';

/**
 * The connection token for the signaling server (printed at server startup).
 * A user setting so a dev can paste it; the host shares the real thing
 * out-of-band with the join code. Empty by default.
 */
const CONNECTION_TOKEN_SETTING = 'videoCall.connectionToken';

/** How long a peer connection may stay without ICE completing before it is torn down. */
const PEER_CONNECT_TIMEOUT_MS = 30_000;

/**
 * The peer-connection surface {@link CallService} uses, mirroring the voice
 * client's `IGptLivePeerConnection`: a minimal interface the service codes
 * against so tests can substitute a stub instead of the DOM class.
 */
export interface ICallPeerConnection {
	readonly signalingState: RTCSignalingState;
	readonly connectionState: RTCPeerConnectionState;
	readonly localDescription: RTCSessionDescription | null;
	readonly remoteDescription: RTCSessionDescription | null;
	ontrack: ((event: RTCTrackEvent) => void) | null;
	onconnectionstatechange: ((event: Event) => void) | null;
	onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null;
	onnegotiationneeded: ((event: Event) => void) | null;
	addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender;
	createOffer(): Promise<RTCSessionDescriptionInit>;
	createAnswer(): Promise<RTCSessionDescriptionInit>;
	setLocalDescription(description: RTCLocalSessionDescriptionInit): Promise<void>;
	setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
	addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
	close(): void;
}

/** Per-peer state: the peer connection plus what we track around it. */
interface PeerEntry {
	readonly peer: ICallPeerConnection;
	readonly senders: RTCRtpSender[];
	name: string | undefined;
	isHost: boolean;
	connectionState: ICallParticipant['connectionState'];
	connectTimeout: IDisposable | undefined;
	remoteStream: MediaStream | undefined;
	/** ICE candidates that arrived before the remote description; applied on answer. */
	pendingIce: RTCIceCandidateInit[];
	/** Guards against overlapping outgoing offers for this peer. */
	makingOffer: boolean;
}

export class CallService extends Disposable implements ICallService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeState = this._register(new Emitter<CallState>());
	readonly onDidChangeState = this._onDidChangeState.event;

	private readonly _onDidChangeParticipants = this._register(new Emitter<void>());
	readonly onDidChangeParticipants = this._onDidChangeParticipants.event;

	private readonly _onDidChangeJoinCode = this._register(new Emitter<string | undefined>());
	readonly onDidChangeJoinCode = this._onDidChangeJoinCode.event;

	private readonly _onDidChangeLocalStream = this._register(new Emitter<MediaStream | undefined>());
	readonly onDidChangeLocalStream = this._onDidChangeLocalStream.event;

	private readonly _onDidChangeMediaState = this._register(new Emitter<ICallMediaState>());
	readonly onDidChangeMediaState = this._onDidChangeMediaState.event;

	private readonly _onDidChangeScreenShare = this._register(new Emitter<boolean>());
	readonly onDidChangeScreenShare = this._onDidChangeScreenShare.event;

	private readonly _onDidSignalingConnectionLost = this._register(new Emitter<ISignalingCloseDetails>());
	readonly onDidSignalingConnectionLost = this._onDidSignalingConnectionLost.event;

	private _state: CallState = 'Idle';
	get state(): CallState { return this._state; }

	private _participants: ICallParticipant[] = [];
	get participants(): readonly ICallParticipant[] { return this._participants; }

	private _you: IParticipantInfo | undefined;
	get you(): IParticipantInfo | undefined { return this._you; }

	private _joinCode: string | undefined;
	get joinCode(): string | undefined { return this._joinCode; }

	private _localStream: MediaStream | undefined;
	get localStream(): MediaStream | undefined { return this._localStream; }

	private _micEnabled = false;
	get micEnabled(): boolean { return this._micEnabled; }

	private _cameraEnabled = false;
	get cameraEnabled(): boolean { return this._cameraEnabled; }

	private _lastError: { code: string; message: string } | undefined;
	get lastError(): { code: string; message: string } | undefined { return this._lastError; }

	private _screenShareTrack: MediaStreamTrack | undefined;
	private _screenSharing = false;
	get isScreenSharing(): boolean { return this._screenSharing; }

	private readonly peers = new Map<string, PeerEntry>();

	private _isHost = false;
	get isHost(): boolean { return this._isHost; }

	/** Signaling listeners for the active call; cleared on every teardown. */
	private readonly signalingListeners = this._register(new DisposableStore());

	/** Chosen at entry and kept so `retry` can re-enter the same kind of room. */
	private pendingEntry: { joinCode?: string; name?: string } | undefined;

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ILogService private readonly logService: ILogService,
		@IProductService private readonly productService: IProductService,
		@ISignalingClient private readonly signalingClient: ISignalingClient,
	) {
		super();
	}

	// ---- Entry paths ----------------------------------------------------------

	async startCall(name?: string): Promise<void> {
		return this.enterCall(undefined, name);
	}

	async joinCall(joinCode: string, name?: string): Promise<void> {
		return this.enterCall(joinCode, name);
	}

	private async enterCall(joinCode: string | undefined, name: string | undefined): Promise<void> {
		if (this._state !== 'Idle' && this._state !== 'PermissionDenied' && this._state !== 'ServerError') {
			throw new Error(`Cannot enter a call from state ${this._state}`);
		}
		this._lastError = undefined;
		this.pendingEntry = { joinCode, name };

		this._setState('RequestingMedia');

		// Both paths acquire media first: the joiner needs it before any peer
		// connection, the host before the room is worth minting.
		try {
			const stream = await this._getUserMedia();
			this._acquireLocalStream(stream);
		} catch (error) {
			if (isPermissionDeniedError(error)) {
				this._setState('PermissionDenied');
				return;
			}
			throw error;
		}

		this._setState('Connecting');
		try {
			await this.signalingClient.connect(
				getSignalingEndpoint(this.configurationService, this.productService),
				this.configurationService.getValue<string>(CONNECTION_TOKEN_SETTING) || undefined
			);
		} catch (error) {
			if (error instanceof SignalingConnectionError) {
				this._failWithServerError('signaling', error.message);
				return;
			}
			throw error;
		}
		this._wireSignaling();
		this._send(joinCode === undefined ? { kind: 'createRoom', name } : { kind: 'joinRoom', joinCode, name });
	}

	async retry(): Promise<void> {
		if (this._state !== 'PermissionDenied' && this._state !== 'ServerError') {
			throw new Error(`Cannot retry from state ${this._state}`);
		}
		const pending = this.pendingEntry;
		if (!pending) {
			throw new Error('No call to retry');
		}
		this._teardown();
		await this.enterCall(pending.joinCode, pending.name);
	}

	// ---- Teardown -------------------------------------------------------------

	leaveCall(): void {
		if (this._state === 'Idle') {
			return;
		}
		this._send({ kind: 'leave' });
		this._teardown();
		this._setState('Idle');
	}

	/**
	 * Disposes every resource the active call holds: peer connections and their
	 * timeouts, the local stream's tracks, and the signaling listeners. Runs on
	 * every exit path — leave, peer drop to empty, server loss, retry.
	 */
	private _teardown(): void {
		this.signalingListeners.clear();
		if (this._screenSharing) {
			this._stopScreenShare();
		}
		for (const participantId of [...this.peers.keys()]) {
			this._disposePeer(participantId);
		}
		this.peers.clear();
		if (this._localStream) {
			for (const track of this._localStream.getTracks()) {
				track.stop();
			}
			this._localStream = undefined;
			this._onDidChangeLocalStream.fire(undefined);
		}
		this._micEnabled = false;
		this._cameraEnabled = false;
		this.signalingClient.close();
		this._participants = [];
		this._you = undefined;
		this._joinCode = undefined;
		this._isHost = false;
		this._onDidChangeJoinCode.fire(undefined);
		this._onDidChangeParticipants.fire();
	}

	// ---- Media ----------------------------------------------------------------

	/** Factory hook so tests can substitute a mock `RTCPeerConnection`. */
	protected _createPeerConnection(): ICallPeerConnection {
		return new RTCPeerConnection();
	}

	/** Factory hook so tests can stub media acquisition. */
	protected _getUserMedia(): Promise<MediaStream> {
		return navigator.mediaDevices.getUserMedia({ audio: true, video: true });
	}

	/** Factory hook so tests can substitute a mock `MediaStream` for remote media. */
	protected _createRemoteStream(): MediaStream {
		return new MediaStream();
	}

	private _acquireLocalStream(stream: MediaStream): void {
		this._localStream = stream;
		const audioTrack = stream.getAudioTracks()[0];
		const videoTrack = stream.getVideoTracks()[0];
		this._micEnabled = audioTrack ? audioTrack.enabled : false;
		this._cameraEnabled = videoTrack ? videoTrack.enabled : false;
		this._onDidChangeLocalStream.fire(stream);
	}

	toggleMic(): void {
		const audioTrack = this._localStream?.getAudioTracks()[0];
		if (!audioTrack) {
			throw new Error('No microphone track to toggle');
		}
		audioTrack.enabled = !audioTrack.enabled;
		this._micEnabled = audioTrack.enabled;
		this._onDidChangeMediaState.fire({ micEnabled: this._micEnabled, cameraEnabled: this._cameraEnabled });
	}

	toggleCamera(): void {
		const videoTrack = this._localStream?.getVideoTracks()[0];
		if (!videoTrack) {
			throw new Error('No camera track to toggle');
		}
		videoTrack.enabled = !videoTrack.enabled;
		this._cameraEnabled = videoTrack.enabled;
		this._onDidChangeMediaState.fire({ micEnabled: this._micEnabled, cameraEnabled: this._cameraEnabled });
	}

	// ---- Screen share ---------------------------------------------------------

	/** Factory hook so tests can stub screen capture. */
	protected _getDisplayMedia(): Promise<MediaStream> {
		return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
	}

	async toggleScreenShare(): Promise<void> {
		if (this._screenSharing) {
			this._stopScreenShare();
			return;
		}
		const cameraTrack = this._localStream?.getVideoTracks()[0];
		if (!cameraTrack) {
			throw new Error('No camera video track to replace');
		}
		const stream = await this._getDisplayMedia();
		const screenTrack = stream.getVideoTracks()[0];
		if (!screenTrack) {
			for (const track of stream.getTracks()) {
				track.stop();
			}
			throw new Error('Screen capture produced no video track');
		}
		this._replaceOutgoingVideoTrack(screenTrack);
		this._screenShareTrack = screenTrack;
		this._screenSharing = true;
		// The browser's own "stop sharing" affordance ends the track; treat that
		// as a stop so the camera track is restored either way.
		screenTrack.onended = () => {
			if (this._screenSharing) {
				this._stopScreenShare();
			}
		};
		this._onDidChangeScreenShare.fire(true);
	}

	private _stopScreenShare(): void {
		const screenTrack = this._screenShareTrack;
		this._screenShareTrack = undefined;
		this._screenSharing = false;
		if (screenTrack) {
			screenTrack.onended = null;
			screenTrack.stop();
		}
		// The camera track was kept alive (only unbound from the senders) while
		// sharing, so restoring it needs no renegotiation either.
		const cameraTrack = this._localStream?.getVideoTracks()[0];
		if (cameraTrack) {
			this._replaceOutgoingVideoTrack(cameraTrack);
		}
		this._onDidChangeScreenShare.fire(false);
	}

	private _replaceOutgoingVideoTrack(track: MediaStreamTrack): void {
		for (const entry of this.peers.values()) {
			for (const sender of entry.senders) {
				if (sender.track?.kind === 'video') {
					sender.replaceTrack(track).catch(error => {
						this.logService.warn('[videoCall] Failed to replace outgoing video track', error);
					});
				}
			}
		}
	}

	// ---- Peer connections -----------------------------------------------------

	private _ensurePeer(participantId: string, info?: IParticipantInfo): PeerEntry {
		const existing = this.peers.get(participantId);
		if (existing) {
			// The roster may tell us the name after the peer connection exists.
			if (info?.name !== undefined) {
				existing.name = info.name;
			}
			return existing;
		}
		const peer = this._createPeerConnection();
		const entry: PeerEntry = {
			peer,
			senders: [],
			name: info?.name,
			isHost: info?.isHost ?? false,
			connectionState: 'connecting',
			connectTimeout: undefined,
			remoteStream: undefined,
			pendingIce: [],
			makingOffer: false
		};
		this.peers.set(participantId, entry);

		for (const track of this._localStream?.getTracks() ?? []) {
			entry.senders.push(peer.addTrack(track, this._localStream!));
		}

		peer.ontrack = (event: RTCTrackEvent) => this._handleTrack(participantId, event);
		peer.onconnectionstatechange = () => this._handlePeerStateChange(participantId);
		peer.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
			if (event.candidate) {
				this._send({ kind: 'ice', to: participantId, candidate: event.candidate.toJSON() });
			}
		};
		peer.onnegotiationneeded = () => {
			void this._makeOffer(participantId);
		};

		// A peer that never completes ICE leaks its connection; tear it down.
		const connectTimeout = disposableTimeout(() => {
			this.logService.warn(`[videoCall] Peer ${participantId} did not connect within ${PEER_CONNECT_TIMEOUT_MS}ms; removing`);
			this._disposePeer(participantId);
			this._refreshParticipants();
		}, PEER_CONNECT_TIMEOUT_MS);
		entry.connectTimeout = connectTimeout;
		this.signalingListeners.add(connectTimeout);
		return entry;
	}

	private async _makeOffer(participantId: string): Promise<void> {
		const entry = this.peers.get(participantId);
		if (!entry || entry.makingOffer) {
			return;
		}
		entry.makingOffer = true;
		try {
			const offer = await entry.peer.createOffer();
			await entry.peer.setLocalDescription(offer);
			const sdp = entry.peer.localDescription?.sdp;
			if (sdp) {
				this._send({ kind: 'offer', to: participantId, sdp });
			}
		} catch (error) {
			this.logService.error(`[videoCall] Failed to make offer to ${participantId}`, error);
		} finally {
			entry.makingOffer = false;
		}
	}

	private _handleTrack(participantId: string, event: RTCTrackEvent): void {
		const entry = this.peers.get(participantId);
		if (!entry) {
			return;
		}
		if (!entry.remoteStream) {
			entry.remoteStream = this._createRemoteStream();
		}
		entry.remoteStream.addTrack(event.track);
		this._refreshParticipants();
	}

	private _handlePeerStateChange(participantId: string): void {
		const entry = this.peers.get(participantId);
		if (!entry) {
			return;
		}
		switch (entry.peer.connectionState) {
			case 'connected':
				this._clearConnectTimeout(entry);
				entry.connectionState = 'connected';
				this._setState('InCall');
				break;
			case 'disconnected':
				// Toggles survive a reconnecting peer: the local stream and its
				// tracks are untouched here, so enabled flags stay as they were.
				entry.connectionState = 'reconnecting';
				break;
			case 'failed':
				entry.connectionState = 'disconnected';
				this._disposePeer(participantId);
				break;
			case 'closed':
				this._disposePeer(participantId);
				break;
		}
		this._refreshParticipants();
	}

	private _clearConnectTimeout(entry: PeerEntry): void {
		if (entry.connectTimeout) {
			entry.connectTimeout.dispose();
			entry.connectTimeout = undefined;
		}
	}

	private _disposePeer(participantId: string): void {
		const entry = this.peers.get(participantId);
		if (!entry) {
			return;
		}
		this._clearConnectTimeout(entry);
		try {
			entry.peer.close();
		} catch (error) {
			this.logService.warn(`[videoCall] Error closing peer connection to ${participantId}`, error);
		}
		this.peers.delete(participantId);
	}

	private _refreshParticipants(): void {
		this._participants = [...this.peers.entries()].map(([participantId, entry]) => {
			const participant: ICallParticipant = {
				participantId,
				isHost: entry.isHost,
				connectionState: entry.connectionState,
				remoteStream: entry.remoteStream,
				...(entry.name !== undefined ? { name: entry.name } : {})
			};
			return participant;
		});
		this._onDidChangeParticipants.fire();
	}

	// ---- Signaling ------------------------------------------------------------

	private _wireSignaling(): void {
		this.signalingListeners.clear();
		this.signalingListeners.add(this.signalingClient.onMessage(message => this._handleSignalingMessage(message)));
		this.signalingListeners.add(this.signalingClient.onError(error => this._handleSignalingError(error)));
		this.signalingListeners.add(this.signalingClient.onClose(details => this._handleSignalingClose(details)));
	}

	private _handleSignalingMessage(message: IServerSignalingMessage): void {
		switch (message.kind) {
			case 'roomCreated':
				this._you = message.you;
				this._joinCode = message.joinCode;
				this._isHost = true;
				this._onDidChangeJoinCode.fire(this._joinCode);
				break;
			case 'roomJoined': {
				this._you = message.you;
				this._isHost = message.you.isHost;
				for (const participant of message.participants) {
					if (participant.participantId !== this._you?.participantId) {
						this._ensurePeer(participant.participantId, participant);
					}
				}
				this._refreshParticipants();
				break;
			}
			case 'participantJoined':
				this._ensurePeer(message.participant.participantId, message.participant);
				this._refreshParticipants();
				break;
			case 'participantLeft':
				this._disposePeer(message.participantId);
				this._refreshParticipants();
				break;
			case 'roomClosed':
				// Host left: the room is gone for everyone.
				this._teardown();
				this._setState('Idle');
				break;
			case 'offer':
				void this._handleOffer(message);
				break;
			case 'answer':
				void this._handleAnswer(message);
				break;
			case 'ice':
				this._handleIce(message);
				break;
			case 'error':
				this._handleSignalingErrorEvent(message);
				break;
		}
	}

	private async _handleOffer(message: IOfferRelayEvent): Promise<void> {
		const entry = this._ensurePeer(message.from);
		try {
			const collision = entry.makingOffer || entry.peer.signalingState !== 'stable';
			if (collision && !this._isHost) {
				// Perfect negotiation: the impolite peer (the host) rolls back;
				// the polite peer ignores the glare.
				this.logService.debug('[videoCall] Ignoring offer during negotiation glare');
				return;
			}
			await entry.peer.setRemoteDescription({ type: 'offer', sdp: message.sdp });
			this._flushPendingIce(entry);
			const answer = await entry.peer.createAnswer();
			await entry.peer.setLocalDescription(answer);
			const sdp = entry.peer.localDescription?.sdp;
			if (sdp) {
				this._send({ kind: 'answer', to: message.from, sdp });
			}
		} catch (error) {
			this.logService.error(`[videoCall] Failed to handle offer from ${message.from}`, error);
		}
	}

	private async _handleAnswer(message: IAnswerRelayEvent): Promise<void> {
		const entry = this.peers.get(message.from);
		if (!entry) {
			return;
		}
		try {
			await entry.peer.setRemoteDescription({ type: 'answer', sdp: message.sdp });
			this._flushPendingIce(entry);
		} catch (error) {
			this.logService.error(`[videoCall] Failed to apply answer from ${message.from}`, error);
		}
	}

	private _handleIce(message: IIceRelayEvent): void {
		const entry = this.peers.get(message.from);
		if (!entry) {
			return;
		}
		const candidate = message.candidate as RTCIceCandidateInit;
		if (!entry.peer.remoteDescription) {
			// Cannot apply candidates before the remote description; queue them.
			entry.pendingIce.push(candidate);
			return;
		}
		this._addIceCandidate(entry, candidate);
	}

	private _addIceCandidate(entry: PeerEntry, candidate: RTCIceCandidateInit): void {
		entry.peer.addIceCandidate(candidate).catch(error => {
			this.logService.warn('[videoCall] Failed to add ICE candidate', error);
		});
	}

	private _flushPendingIce(entry: PeerEntry): void {
		const pending = entry.pendingIce;
		entry.pendingIce = [];
		for (const candidate of pending) {
			this._addIceCandidate(entry, candidate);
		}
	}

	private _handleSignalingErrorEvent(message: ISignalingErrorEvent): void {
		// Room-level rejections (wrong code, full room) end the entry attempt;
		// relay errors (unknownParticipant) are mid-call noise and recover.
		if (message.code === 'unknownParticipant') {
			this.logService.warn(`[videoCall] Signaling relay error: ${message.message}`);
			return;
		}
		if (this._state === 'Idle') {
			// A leave was just sent; a late notInRoom rejection is expected noise.
			this.logService.debug(`[videoCall] Ignoring signaling error after leave: ${message.message}`);
			return;
		}
		this._teardown();
		this._lastError = { code: message.code, message: message.message };
		this._setState('ServerError');
	}

	private _handleSignalingError(error: SignalingConnectionError): void {
		if (this._state === 'Connecting' || this._state === 'RequestingMedia') {
			this._failWithServerError('signaling', error.message);
			return;
		}
		if (this._state === 'InCall') {
			// Boundary invariant: established peer connections keep flowing —
			// only new joins and renegotiation are lost.
			this._onDidSignalingConnectionLost.fire({ code: error.closeCode ?? 0, reason: error.message });
			return;
		}
		this.logService.debug(`[videoCall] Signaling error while ${this._state}: ${error.message}`);
	}

	private _handleSignalingClose(details: ISignalingCloseDetails): void {
		if (this._state === 'Connecting') {
			this._failWithServerError('signaling', details.reason || 'signaling connection closed');
			return;
		}
		if (this._state === 'InCall') {
			// Boundary invariant: established peer connections keep flowing —
			// only new joins and renegotiation are lost.
			this._onDidSignalingConnectionLost.fire(details);
		}
	}

	private _failWithServerError(code: string, message: string): void {
		this._teardown();
		this._lastError = { code, message };
		this._setState('ServerError');
	}

	private _send(message: IClientSignalingMessage): void {
		try {
			this.signalingClient.send(message);
		} catch (error) {
			this.logService.warn('[videoCall] Failed to send signaling message', error);
		}
	}

	private _setState(state: CallState): void {
		if (this._state === state) {
			return;
		}
		this._state = state;
		this._onDidChangeState.fire(state);
	}
}

registerSingleton(ICallService, CallService, InstantiationType.Delayed);
