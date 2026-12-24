/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The video-call workbench pane: participant tiles, the start/join form, and
 * the in-call controls. Renders whatever the pure view model
 * ({@link computeStateView}, {@link computeTiles}, {@link computeControls})
 * returns for the current call state; every spec state has its recovery
 * action. All interactive elements are real buttons and inputs, so the pane
 * works with the keyboard alone.
 */

import * as DOM from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewletViewOptions } from '../../../browser/parts/views/viewsViewlet.js';
import { ICallService } from '../common/callService.js';
import { getSignalingEndpoint } from '../common/callEndpoint.js';
import { computeControls, computeStateView, computeTiles, IPaneAction, IPaneControl, tileOverlay } from './videoCallPaneViewModel.js';
import './media/videoCallPane.css';

export const VIDEO_CALL_VIEW_ID = 'workbench.view.videoCall.call';

/** Builds a `<button>`; real buttons keep the pane keyboard-operable. */
function createButton(label: string, options?: { primary?: boolean; ariaLabel?: string; pressed?: boolean }): HTMLButtonElement {
	const button = DOM.$<HTMLButtonElement>('button.video-call-button' + (options?.primary ? '.primary' : ''));
	button.type = 'button';
	button.textContent = label;
	if (options?.ariaLabel) {
		button.setAttribute('aria-label', options.ariaLabel);
	}
	if (options?.pressed !== undefined) {
		button.setAttribute('aria-pressed', String(options.pressed));
	}
	return button;
}

export class VideoCallPane extends ViewPane {

	static readonly ID = VIDEO_CALL_VIEW_ID;

	private readonly callService: ICallService;
	private readonly eventListeners = this._register(new DisposableStore());

	private root: HTMLElement | undefined;
	private headingElement: HTMLElement | undefined;
	private detailElement: HTMLElement | undefined;
	private formElement: HTMLElement | undefined;
	private nameInput: HTMLInputElement | undefined;
	private joinCodeInput: HTMLInputElement | undefined;
	private actionsElement: HTMLElement | undefined;
	private tilesElement: HTMLElement | undefined;
	private controlsElement: HTMLElement | undefined;

	/** Live `<video>` elements per tile id, reused across re-renders to avoid stream churn. */
	private readonly videoElementsByTile = new Map<string, HTMLVideoElement>();

	constructor(
		options: IViewletViewOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@ICallService callService: ICallService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@IDialogService private readonly dialogService: IDialogService,
		@IProductService private readonly productService: IProductService,
	) {
		super(
			options,
			keybindingService,
			contextMenuService,
			configurationService,
			contextKeyService,
			viewDescriptorService,
			instantiationService,
			openerService,
			themeService,
			hoverService,
		);

		this.callService = callService;

		this.eventListeners.add(callService.onDidChangeState(() => this.update()));
		this.eventListeners.add(callService.onDidChangeParticipants(() => this.update()));
		this.eventListeners.add(callService.onDidChangeJoinCode(() => this.update()));
		this.eventListeners.add(callService.onDidChangeLocalStream(() => this.update()));
		this.eventListeners.add(callService.onDidChangeMediaState(() => this.update()));
		this.eventListeners.add(callService.onDidChangeScreenShare(() => this.update()));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		this.root = DOM.$('.video-call-pane');
		DOM.append(container, this.root);

		this.headingElement = DOM.$('.video-call-heading');
		this.detailElement = DOM.$('.video-call-detail');
		this.actionsElement = DOM.$('.video-call-actions');
		this.tilesElement = DOM.$('.video-call-tiles');
		this.controlsElement = DOM.$('.video-call-controls');
		DOM.append(this.root, this.headingElement, this.detailElement, this.actionsElement, this.tilesElement, this.controlsElement);

		this.update();
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		// Layout is pure CSS (flex column, wrapping tiles); nothing to compute.
	}

	// ---- Rendering ------------------------------------------------------------

	private update(): void {
		if (!this.root || !this.headingElement || !this.detailElement || !this.actionsElement || !this.tilesElement || !this.controlsElement) {
			return; // renderBody has not run yet
		}

		const endpoint = getSignalingEndpoint(this.configurationService, this.productService);
		const stateView = computeStateView(this.callService.state, {
			lastError: this.callService.lastError,
			joinCode: this.callService.joinCode,
			endpoint
		});

		this.headingElement.textContent = stateView.heading;
		this.detailElement.textContent = stateView.detail;
		this.detailElement.style.display = stateView.detail ? '' : 'none';

		this.renderForm(stateView.showForm);
		this.renderActions(stateView);
		this.renderTiles(stateView.showTiles);
		this.renderControls();
	}

	private renderForm(showForm: boolean): void {
		if (!this.actionsElement) {
			return;
		}
		const existing = this.formElement;
		if (!showForm) {
			if (existing) {
				existing.remove();
				this.formElement = undefined;
			}
			return;
		}
		if (existing) {
			return; // inputs keep their values across re-renders
		}

		const form = DOM.$('.video-call-form');
		const nameLabel = DOM.$('label.video-call-label');
		nameLabel.textContent = localize('videoCall.nameLabel', "Your name (optional)");
		const nameInput = DOM.$('input.video-call-input') as HTMLInputElement;
		nameInput.type = 'text';
		nameInput.setAttribute('aria-label', localize('videoCall.nameLabel', "Your name (optional)"));
		DOM.append(form, nameLabel, nameInput);

		const codeLabel = DOM.$('label.video-call-label');
		codeLabel.textContent = localize('videoCall.codeLabel', "Join code");
		const joinCodeInput = DOM.$('input.video-call-input') as HTMLInputElement;
		joinCodeInput.type = 'text';
		joinCodeInput.setAttribute('aria-label', localize('videoCall.codeLabel', "Join code"));
		DOM.append(form, codeLabel, joinCodeInput);

		DOM.prepend(this.actionsElement, form);
		this.formElement = form;
		this.nameInput = nameInput;
		this.joinCodeInput = joinCodeInput;
	}

	private renderActions(stateView: ReturnType<typeof computeStateView>): void {
		if (!this.actionsElement) {
			return;
		}
		// Keep the form node; replace only the buttons.
		while (this.actionsElement.lastChild && this.actionsElement.lastChild !== this.formElement) {
			this.actionsElement.removeChild(this.actionsElement.lastChild);
		}
		for (const action of stateView.actions) {
			const button = createButton(action.label, { primary: action.primary });
			button.addEventListener('click', () => this.runAction(action));
			DOM.append(this.actionsElement, button);
		}
	}

	private renderTiles(showTiles: boolean): void {
		if (!this.tilesElement) {
			return;
		}
		DOM.clearNode(this.tilesElement);
		this.tilesElement.style.display = showTiles ? '' : 'none';
		if (!showTiles) {
			return;
		}
		const tiles = computeTiles(
			this.callService.participants,
			this.callService.you?.name,
			this.callService.localStream,
			this.callService.cameraEnabled
		);
		for (const tile of tiles) {
			this.tilesElement.appendChild(this.renderTile(tile));
		}
	}

	private renderTile(tile: ReturnType<typeof computeTiles>[number]): HTMLElement {
		const element = DOM.$('.video-call-tile' + (tile.isSelf ? '.self' : ''));
		if (tile.showVideo && tile.stream) {
			let video = this.videoElementsByTile.get(tile.id);
			if (!video || video.srcObject !== tile.stream) {
				video = DOM.$('video') as HTMLVideoElement;
				video.autoplay = true;
				video.playsInline = true;
				// The self tile is muted locally: its audio would echo back otherwise.
				video.muted = tile.isSelf;
				video.srcObject = tile.stream;
				this.videoElementsByTile.set(tile.id, video);
			}
			DOM.append(element, video);
		} else {
			this.videoElementsByTile.delete(tile.id);
			const avatar = DOM.$('.video-call-avatar');
			const icon = DOM.append(avatar, DOM.$('.video-call-avatar-icon'));
			icon.classList.add(...ThemeIcon.asClassNameArray(Codicon.account));
			DOM.append(element, avatar);
		}

		const nameElement = DOM.$('.video-call-tile-name');
		nameElement.textContent = tile.isHost
			? localize('videoCall.hostTile', "{0} (host)", tile.label)
			: tile.label;
		DOM.append(element, nameElement);

		const overlay = tileOverlay(tile.connectionState);
		if (overlay) {
			const overlayElement = DOM.$('.video-call-tile-overlay');
			overlayElement.textContent = overlay;
			DOM.append(element, overlayElement);
		}
		if (tile.isSelf && this.callService.isScreenSharing) {
			const sharingBadge = DOM.$('.video-call-tile-overlay');
			sharingBadge.textContent = localize('videoCall.sharingBadge', "Sharing screen");
			DOM.append(element, sharingBadge);
		}
		return element;
	}

	private renderControls(): void {
		if (!this.controlsElement) {
			return;
		}
		DOM.clearNode(this.controlsElement);
		const controls = computeControls(
			this.callService.state,
			this.callService.micEnabled,
			this.callService.cameraEnabled,
			this.callService.isScreenSharing
		);
		for (const control of controls) {
			const icon = control.kind === 'toggleMic'
				? (control.pressed ? Codicon.mic : Codicon.mute)
				: control.kind === 'toggleCamera'
					? Codicon.deviceCamera
					: control.kind === 'toggleScreenShare'
						? Codicon.screenFull
						: Codicon.callIncoming;
			const button = createButton(control.label, { ariaLabel: control.ariaLabel, pressed: control.pressed, primary: control.primary });
			const iconElement = DOM.append(button, DOM.$('.video-call-control-icon'));
			iconElement.classList.add(...ThemeIcon.asClassNameArray(icon));
			button.addEventListener('click', () => this.runControl(control));
			DOM.append(this.controlsElement, button);
		}
	}

	// ---- Action handling ------------------------------------------------------

	private async runAction(action: IPaneAction): Promise<void> {
		try {
			switch (action.kind) {
				case 'start':
					await this.callService.startCall(this.nameInput?.value || undefined);
					break;
				case 'join':
					await this.callService.joinCall(this.joinCodeInput?.value ?? '');
					break;
				case 'retry':
					await this.callService.retry();
					break;
				case 'backToIdle':
				case 'cancel':
				case 'leave':
					this.callService.leaveCall();
					break;
				case 'copyJoinCode': {
					const joinCode = this.callService.joinCode;
					if (joinCode) {
						await this.clipboardService.writeText(joinCode);
					}
					break;
				}
			}
		} catch (error) {
			// Entry failures outside the state machine's typed states (missing
			// camera hardware, for example) surface here; everything the state
			// table models is handled by the state itself.
			this.dialogService.error(localize('videoCall.actionError', "Video call: {0}", error instanceof Error ? error.message : String(error)));
		}
	}

	private async runControl(control: IPaneControl): Promise<void> {
		try {
			switch (control.kind) {
				case 'toggleMic':
					this.callService.toggleMic();
					break;
				case 'toggleCamera':
					this.callService.toggleCamera();
					break;
				case 'toggleScreenShare':
					await this.callService.toggleScreenShare();
					break;
				case 'leave':
					this.callService.leaveCall();
					break;
			}
		} catch (error) {
			this.dialogService.error(localize('videoCall.actionError', "Video call: {0}", error instanceof Error ? error.message : String(error)));
		}
	}
}
