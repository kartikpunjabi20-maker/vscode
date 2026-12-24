/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure view model for the {@link VideoCallPane}: participant → tile and call
 * state → visible actions, per the spec's state table. No DOM, no services —
 * the pane renders whatever these functions return and unit tests assert on
 * them directly.
 */

import { localize } from '../../../../nls.js';
import {
	CallParticipantConnectionState,
	CallState,
	ICallParticipant
} from '../common/callService.js';

/** One participant tile: you or a remote peer. */
export interface ICallTile {
	readonly id: string;
	readonly label: string;
	readonly isSelf: boolean;
	readonly isHost: boolean;
	readonly connectionState: CallParticipantConnectionState;
	/** Whether a live `<video>` can be rendered; otherwise the tile shows an avatar. */
	readonly showVideo: boolean;
	readonly stream: MediaStream | undefined;
}

export function computeTiles(
	participants: readonly ICallParticipant[],
	youName: string | undefined,
	localStream: MediaStream | undefined,
	cameraEnabled: boolean
): ICallTile[] {
	const tiles: ICallTile[] = [{
		id: 'self',
		label: youName ?? localize('videoCall.you', "You"),
		isSelf: true,
		isHost: false,
		connectionState: 'connected',
		showVideo: !!localStream && !!localStream.getVideoTracks()[0] && cameraEnabled,
		stream: localStream
	}];
	for (const participant of participants) {
		const remoteHasVideo = !!participant.remoteStream && !!participant.remoteStream.getVideoTracks()[0];
		tiles.push({
			id: participant.participantId,
			label: participant.name ?? participant.participantId,
			isSelf: false,
			isHost: participant.isHost,
			connectionState: participant.connectionState,
			showVideo: remoteHasVideo && participant.connectionState === 'connected',
			stream: participant.remoteStream
		});
	}
	return tiles;
}

/** Overlay text a tile needs for a non-healthy connection; undefined when none. */
export function tileOverlay(connectionState: CallParticipantConnectionState): string | undefined {
	switch (connectionState) {
		case 'reconnecting':
			return localize('videoCall.reconnecting', "Reconnecting…");
		case 'disconnected':
			return localize('videoCall.disconnected', "Disconnected");
		default:
			return undefined;
	}
}

/** What a pane button does; the pane maps each kind to a call-service call. */
export type PaneActionKind =
	| 'start'
	| 'join'
	| 'retry'
	| 'backToIdle'
	| 'cancel'
	| 'copyJoinCode'
	| 'leave';

export interface IPaneAction {
	readonly kind: PaneActionKind;
	readonly label: string;
	readonly primary: boolean;
}

export interface ICallStateView {
	readonly heading: string;
	readonly detail: string;
	/** Idle: render the start/join form. */
	readonly showForm: boolean;
	/** Connecting/InCall: render the participant tiles. */
	readonly showTiles: boolean;
	readonly joinCode: string | undefined;
	readonly actions: readonly IPaneAction[];
}

export interface IStateContext {
	readonly lastError: { readonly code: string; readonly message: string } | undefined;
	readonly joinCode: string | undefined;
	readonly endpoint: string;
}

export function computeStateView(state: CallState, context: IStateContext): ICallStateView {
	switch (state) {
		case 'Idle':
			return {
				heading: localize('videoCall.idle.heading', "Start or join a call"),
				detail: localize('videoCall.idle.detail', "Start a call and share the code with your pair, or join one with their code."),
				showForm: true,
				showTiles: false,
				joinCode: undefined,
				actions: [
					{ kind: 'start', label: localize('videoCall.start', "Start call"), primary: true },
					{ kind: 'join', label: localize('videoCall.join', "Join"), primary: false }
				]
			};
		case 'RequestingMedia':
			return {
				heading: localize('videoCall.requestingMedia.heading', "Waiting for camera and microphone"),
				detail: localize('videoCall.requestingMedia.detail', "Approve the camera and microphone prompt to continue."),
				showForm: false,
				showTiles: false,
				joinCode: undefined,
				actions: [{ kind: 'cancel', label: localize('videoCall.cancel', "Cancel"), primary: false }]
			};
		case 'PermissionDenied':
			return {
				heading: localize('videoCall.permissionDenied.heading', "Camera and microphone blocked"),
				detail: localize('videoCall.permissionDenied.detail', "Access was denied. Allow camera and microphone for this app in your system settings, then retry."),
				showForm: false,
				showTiles: false,
				joinCode: undefined,
				actions: [
					{ kind: 'retry', label: localize('videoCall.retry', "Retry"), primary: true },
					{ kind: 'backToIdle', label: localize('videoCall.backToIdle', "Back"), primary: false }
				]
			};
		case 'Connecting':
			return {
				heading: localize('videoCall.connecting.heading', "Connecting"),
				detail: context.joinCode
					? localize('videoCall.connecting.codeDetail', "Share this join code with your pair: {0}", context.joinCode)
					: localize('videoCall.connecting.detail', "Waiting for a peer to connect…"),
				showForm: false,
				showTiles: true,
				joinCode: context.joinCode,
				actions: [
					...(context.joinCode ? [{ kind: 'copyJoinCode' as const, label: localize('videoCall.copyCode', "Copy join code"), primary: false }] : []),
					{ kind: 'cancel', label: localize('videoCall.cancel', "Cancel"), primary: false }
				]
			};
		case 'InCall':
			return {
				heading: localize('videoCall.inCall.heading', "In call"),
				detail: '',
				showForm: false,
				showTiles: true,
				joinCode: context.joinCode,
				actions: [{ kind: 'leave', label: localize('videoCall.leave', "Leave"), primary: false }]
			};
		case 'ServerError':
			return {
				heading: localize('videoCall.serverError.heading', "Could not reach the signaling server"),
				detail: context.lastError
					? localize('videoCall.serverError.detailWithEndpoint', "{0} (endpoint: {1})", context.lastError.message, context.endpoint)
					: localize('videoCall.serverError.detailEndpointOnly', "The signaling endpoint {0} could not be reached.", context.endpoint),
				showForm: false,
				showTiles: false,
				joinCode: undefined,
				actions: [
					{ kind: 'retry', label: localize('videoCall.retry', "Retry"), primary: true },
					{ kind: 'backToIdle', label: localize('videoCall.backToIdle', "Back"), primary: false }
				]
			};
	}
}

/** One control-row toggle or button while a call is up. */
export interface IPaneControl {
	readonly kind: 'toggleMic' | 'toggleCamera' | 'toggleScreenShare' | 'leave';
	readonly label: string;
	readonly ariaLabel: string;
	readonly pressed: boolean;
	readonly primary: boolean;
}

export function computeControls(state: CallState, micEnabled: boolean, cameraEnabled: boolean, screenSharing: boolean): readonly IPaneControl[] {
	// The spec enables the controls once a call is up (InCall). While media is
	// being requested there is nothing to toggle yet, and Connecting keeps the
	// row minimal until the first peer lands.
	if (state !== 'InCall') {
		return [];
	}
	return [
		{
			kind: 'toggleMic',
			label: micEnabled ? localize('videoCall.micOn', "Mic on") : localize('videoCall.micOff', "Mic off"),
			ariaLabel: micEnabled ? localize('videoCall.micOn.aria', "Turn microphone off") : localize('videoCall.micOff.aria', "Turn microphone on"),
			pressed: micEnabled,
			primary: false
		},
		{
			kind: 'toggleCamera',
			label: cameraEnabled ? localize('videoCall.cameraOn', "Camera on") : localize('videoCall.cameraOff', "Camera off"),
			ariaLabel: cameraEnabled ? localize('videoCall.cameraOn.aria', "Turn camera off") : localize('videoCall.cameraOff.aria', "Turn camera on"),
			pressed: cameraEnabled,
			primary: false
		},
		{
			kind: 'toggleScreenShare',
			label: screenSharing ? localize('videoCall.shareStop', "Stop sharing") : localize('videoCall.shareStart', "Share screen"),
			ariaLabel: screenSharing ? localize('videoCall.shareStop.aria', "Stop sharing your screen") : localize('videoCall.shareStart.aria', "Share your screen"),
			pressed: screenSharing,
			primary: false
		},
		{
			kind: 'leave',
			label: localize('videoCall.leave', "Leave"),
			ariaLabel: localize('videoCall.leave.aria', "Leave the call"),
			pressed: false,
			primary: true
		}
	];
}
