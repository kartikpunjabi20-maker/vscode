/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The video-call Action2 commands: start, join, leave, toggle mic, toggle
 * camera, toggle screen share. The pane-focus command (`videoCall.focus`) is
 * registered by the views service from the view descriptor's
 * `openCommandActionDescriptor` — see `videoCall.contribution.ts`.
 */

import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { ICallService } from '../common/callService.js';
import { VIDEO_CALL_VIEW_ID } from './videoCallPane.js';

export const VIDEO_CALL_CATEGORY = localize2('videoCall.category', "Video Call");

/** Context keys driving command preconditions and toggle states in the palette. */
export const VideoCallContextKeys = {
	callActive: new RawContextKey<boolean>('videoCall.callActive', false, localize('videoCall.callActive', "A video call is active")),
	micEnabled: new RawContextKey<boolean>('videoCall.micEnabled', false, localize('videoCall.micEnabled', "The microphone is enabled")),
	cameraEnabled: new RawContextKey<boolean>('videoCall.cameraEnabled', false, localize('videoCall.cameraEnabled', "The camera is enabled")),
	screenSharing: new RawContextKey<boolean>('videoCall.screenSharing', false, localize('videoCall.screenSharing', "Screen sharing is active")),
};

const CALL_NOT_ACTIVE = VideoCallContextKeys.callActive.toNegated();
const CALL_ACTIVE = VideoCallContextKeys.callActive;

/** Reports a command failure to the user without a dead end. */
async function reportError(logService: ILogService, dialogService: IDialogService, what: string, error: unknown): Promise<void> {
	const message = error instanceof Error ? error.message : String(error);
	logService.error(`[videoCall] ${what}`, error);
	await dialogService.error(localize('videoCall.commandError', "Video call: {0}", message));
}

class StartVideoCallAction extends Action2 {
	static readonly ID = 'videoCall.start';
	constructor() {
		super({
			id: StartVideoCallAction.ID,
			title: localize2('videoCall.startCommand', "Start Call"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_NOT_ACTIVE,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const logService = accessor.get(ILogService);
		const dialogService = accessor.get(IDialogService);
		const callService = accessor.get(ICallService);
		const viewsService = accessor.get(IViewsService);
		await viewsService.openView(VIDEO_CALL_VIEW_ID, true);
		try {
			await callService.startCall();
		} catch (error) {
			await reportError(logService, dialogService, 'failed to start the call', error);
		}
	}
}

class JoinVideoCallAction extends Action2 {
	static readonly ID = 'videoCall.join';
	constructor() {
		super({
			id: JoinVideoCallAction.ID,
			title: localize2('videoCall.joinCommand', "Join Call"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_NOT_ACTIVE,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const logService = accessor.get(ILogService);
		const dialogService = accessor.get(IDialogService);
		const callService = accessor.get(ICallService);
		const quickInputService = accessor.get(IQuickInputService);
		const viewsService = accessor.get(IViewsService);
		const joinCode = await quickInputService.input({
			prompt: localize('videoCall.joinPrompt', "Enter the join code of the call to join"),
			placeHolder: localize('videoCall.joinPlaceholder', "Join code")
		});
		if (!joinCode) {
			return;
		}
		await viewsService.openView(VIDEO_CALL_VIEW_ID, true);
		try {
			await callService.joinCall(joinCode);
		} catch (error) {
			await reportError(logService, dialogService, 'failed to join the call', error);
		}
	}
}

class LeaveVideoCallAction extends Action2 {
	static readonly ID = 'videoCall.leave';
	constructor() {
		super({
			id: LeaveVideoCallAction.ID,
			title: localize2('videoCall.leaveCommand', "Leave Call"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_ACTIVE,
		});
	}
	run(accessor: ServicesAccessor): void {
		accessor.get(ICallService).leaveCall();
	}
}

class ToggleMicAction extends Action2 {
	static readonly ID = 'videoCall.toggleMic';
	constructor() {
		super({
			id: ToggleMicAction.ID,
			title: localize2('videoCall.toggleMicCommand', "Toggle Microphone"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_ACTIVE,
			toggled: {
				condition: VideoCallContextKeys.micEnabled,
				title: localize('videoCall.micToggled', "Microphone On"),
				mnemonicTitle: localize({ key: 'videoCall.micToggledMnemonic', comment: ['&& denotes a mnemonic'] }, "&&Microphone On"),
			},
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const logService = accessor.get(ILogService);
		const dialogService = accessor.get(IDialogService);
		try {
			accessor.get(ICallService).toggleMic();
		} catch (error) {
			await reportError(logService, dialogService, 'failed to toggle the microphone', error);
		}
	}
}

class ToggleCameraAction extends Action2 {
	static readonly ID = 'videoCall.toggleCamera';
	constructor() {
		super({
			id: ToggleCameraAction.ID,
			title: localize2('videoCall.toggleCameraCommand', "Toggle Camera"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_ACTIVE,
			toggled: {
				condition: VideoCallContextKeys.cameraEnabled,
				title: localize('videoCall.cameraToggled', "Camera On"),
				mnemonicTitle: localize({ key: 'videoCall.cameraToggledMnemonic', comment: ['&& denotes a mnemonic'] }, "&&Camera On"),
			},
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const logService = accessor.get(ILogService);
		const dialogService = accessor.get(IDialogService);
		try {
			accessor.get(ICallService).toggleCamera();
		} catch (error) {
			await reportError(logService, dialogService, 'failed to toggle the camera', error);
		}
	}
}

class ToggleScreenShareAction extends Action2 {
	static readonly ID = 'videoCall.toggleScreenShare';
	constructor() {
		super({
			id: ToggleScreenShareAction.ID,
			title: localize2('videoCall.toggleScreenShareCommand', "Toggle Screen Share"),
			category: VIDEO_CALL_CATEGORY,
			f1: true,
			precondition: CALL_ACTIVE,
			toggled: {
				condition: VideoCallContextKeys.screenSharing,
				title: localize('videoCall.screenShareToggled', "Sharing Screen"),
				mnemonicTitle: localize({ key: 'videoCall.screenShareToggledMnemonic', comment: ['&& denotes a mnemonic'] }, "&&Sharing Screen"),
			},
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const logService = accessor.get(ILogService);
		const dialogService = accessor.get(IDialogService);
		try {
			await accessor.get(ICallService).toggleScreenShare();
		} catch (error) {
			await reportError(logService, dialogService, 'failed to toggle screen share', error);
		}
	}
}

export function registerVideoCallCommands(): void {
	registerAction2(StartVideoCallAction);
	registerAction2(JoinVideoCallAction);
	registerAction2(LeaveVideoCallAction);
	registerAction2(ToggleMicAction);
	registerAction2(ToggleCameraAction);
	registerAction2(ToggleScreenShareAction);
}
