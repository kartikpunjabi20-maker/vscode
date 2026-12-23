/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Resolves the signaling-server endpoint for video calls: the user setting
 * `videoCall.signalingEndpoint` (registered `restricted`) wins over the
 * `videoCall` default from `product.json` (`IProductService`), and an empty
 * result falls back to the local development default instead of crashing —
 * the same shape as `chat/browser/voiceClient/voiceEndpoint.ts`.
 */

import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { VIDEO_CALL_SIGNALING_ENDPOINT_SETTING } from './callService.js';

/** Where the dev signaling server listens (`pnpm run call-signaling-server`). */
export const VIDEO_CALL_DEV_SIGNALING_ENDPOINT = 'ws://127.0.0.1:8765';

/**
 * The endpoint the signaling client connects to.
 *
 * Order: user setting (trimmed, empty ignored) → `product.json` `videoCall`
 * default (trimmed, empty ignored) → dev default. Never returns an empty
 * string, so the caller can always connect.
 */
export function getSignalingEndpoint(configurationService: IConfigurationService, productService: IProductService): string {
	const configured = configurationService.getValue<string>(VIDEO_CALL_SIGNALING_ENDPOINT_SETTING);
	const configuredUrl = typeof configured === 'string' ? configured.trim() : '';
	if (configuredUrl) {
		return configuredUrl;
	}
	const productDefault = typeof productService.videoCall?.signalingEndpoint === 'string'
		? productService.videoCall.signalingEndpoint.trim()
		: '';
	return productDefault || VIDEO_CALL_DEV_SIGNALING_ENDPOINT;
}
