/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Video-call contribution: registers the settings that configure the client
 * services, the view container + pane, the commands, and the status-bar entry
 * (only while a call is active). The services themselves register their
 * singletons on import of `browser/signalingClient.js` and
 * `browser/callService.js`; `workbench.common.main.ts` imports this file.
 */

import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import {
	Extensions as ViewContainerExtensions,
	IViewContainersRegistry,
	IViewDescriptor,
	IViewsRegistry,
	ViewContainerLocation
} from '../../../common/views.js';
import { ICallService, VIDEO_CALL_SIGNALING_ENDPOINT_SETTING } from '../common/callService.js';
import { VIDEO_CALL_VIEW_ID, VideoCallPane } from './videoCallPane.js';
import { registerVideoCallCommands, VideoCallContextKeys } from './videoCallCommands.js';

import './signalingClient.js';
import './callService.js';

const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);

configurationRegistry.registerConfiguration({
	id: 'videoCall',
	title: localize('videoCallConfigurationTitle', "Video Call"),
	type: 'object',
	properties: {
		[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: {
			type: 'string',
			description: localize('videoCall.signalingEndpoint.description', "WebSocket endpoint of the signaling server for in-editor video calls, for example ws://127.0.0.1:8765. Overrides the default configured in product.json. Leave empty to use the default (the local development server)."),
			default: '',
			restricted: true,
			scope: ConfigurationScope.APPLICATION_MACHINE,
		},
		'videoCall.connectionToken': {
			type: 'string',
			description: localize('videoCall.connectionToken.description', "Connection token the signaling server printed at startup. Passed as the tkn query parameter on the WebSocket."),
			default: '',
			restricted: true,
			scope: ConfigurationScope.APPLICATION_MACHINE,
		},
	}
});

// --- View container + pane ---------------------------------------------------
//
// The pane lives in the auxiliary bar (the secondary sidebar next to the
// editor) — the natural home while pairing in a call. One enum value changes
// this if it needs to move (spec open question 3).

const viewContainersRegistry = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry);
const viewsRegistry = Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry);

const VIDEO_CALL_CONTAINER_ID = 'workbench.view.videoCall';

const videoCallIcon = registerIcon(
	'video-call-view-icon',
	Codicon.callIncoming,
	localize('videoCallViewIcon', "View icon of the video call view.")
);

const videoCallContainer = viewContainersRegistry.registerViewContainer(
	{
		id: VIDEO_CALL_CONTAINER_ID,
		title: localize2('videoCallContainer', "Video Call"),
		icon: videoCallIcon,
		ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [VIDEO_CALL_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
		storageId: VIDEO_CALL_CONTAINER_ID,
		order: 12,
	},
	ViewContainerLocation.AuxiliaryBar
);

viewsRegistry.registerViews(
	[
		{
			id: VIDEO_CALL_VIEW_ID,
			name: localize2('videoCallView', "Video Call"),
			containerIcon: videoCallIcon,
			ctorDescriptor: new SyncDescriptor(VideoCallPane),
			canToggleVisibility: true,
			canMoveView: true,
			// The views service registers this id as the pane-focus Action2
			// (OpenViewAction) — do not register it a second time.
			openCommandActionDescriptor: {
				id: 'videoCall.focus',
				title: localize2('videoCall.focus', "Focus Video Call"),
			},
		} satisfies IViewDescriptor,
	],
	videoCallContainer
);

// --- Commands ----------------------------------------------------------------

registerVideoCallCommands();

// --- Status bar + context keys ----------------------------------------------

const CALL_ACTIVE_STATES = new Set(['RequestingMedia', 'Connecting', 'InCall']);

/**
 * Mirrors {@link ICallService} state into the `videoCall.*` context keys (the
 * commands' preconditions and toggle states) and owns the status-bar entry,
 * which exists only while a call is active and opens the pane on click.
 */
class VideoCallActivityContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.videoCallActivity';

	private callActiveKey: IContextKey<boolean> | undefined;
	private micEnabledKey: IContextKey<boolean> | undefined;
	private cameraEnabledKey: IContextKey<boolean> | undefined;
	private screenSharingKey: IContextKey<boolean> | undefined;
	private statusbarEntry: IStatusbarEntryAccessor | undefined;

	constructor(
		@ICallService private readonly callService: ICallService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
	) {
		super();
		this.callActiveKey = VideoCallContextKeys.callActive.bindTo(contextKeyService);
		this.micEnabledKey = VideoCallContextKeys.micEnabled.bindTo(contextKeyService);
		this.cameraEnabledKey = VideoCallContextKeys.cameraEnabled.bindTo(contextKeyService);
		this.screenSharingKey = VideoCallContextKeys.screenSharing.bindTo(contextKeyService);

		this._register(callService.onDidChangeState(() => this.sync()));
		this._register(callService.onDidChangeMediaState(() => this.sync()));
		this._register(callService.onDidChangeLocalStream(() => this.sync()));
		this._register(callService.onDidChangeScreenShare(() => this.sync()));
		this._register(callService.onDidChangeParticipants(() => this.sync()));
		this.sync();
	}

	private sync(): void {
		const callActive = CALL_ACTIVE_STATES.has(this.callService.state);
		this.callActiveKey?.set(callActive);
		this.micEnabledKey?.set(this.callService.micEnabled);
		this.cameraEnabledKey?.set(this.callService.cameraEnabled);
		this.screenSharingKey?.set(this.callService.isScreenSharing);

		if (callActive && !this.statusbarEntry) {
			this.statusbarEntry = this.statusbarService.addEntry(
				{
					name: localize('videoCall.statusbarName', "Video Call"),
					text: `$(call-incoming) ${localize('videoCall.statusbarText', "In call")}`,
					ariaLabel: localize('videoCall.statusbarAria', "In a video call. Open the video call view."),
					tooltip: localize('videoCall.statusbarTooltip', "In a video call — open the video call view"),
					command: 'videoCall.focus',
				},
				'status.videoCall',
				StatusbarAlignment.RIGHT
			);
		} else if (!callActive && this.statusbarEntry) {
			this.statusbarEntry.dispose();
			this.statusbarEntry = undefined;
		}
	}

	override dispose(): void {
		this.statusbarEntry?.dispose();
		this.statusbarEntry = undefined;
		super.dispose();
	}
}

registerWorkbenchContribution2(VideoCallActivityContribution.ID, VideoCallActivityContribution, WorkbenchPhase.Eventually);
