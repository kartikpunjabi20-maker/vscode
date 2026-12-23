/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Video-call contribution: registers the settings that configure the client
 * services. The services themselves register their singletons on import of
 * `browser/signalingClient.js` and `browser/callService.js`; the workbench UI
 * (PR3) imports this file.
 */

import * as nls from '../../../../nls.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { VIDEO_CALL_SIGNALING_ENDPOINT_SETTING } from '../common/callService.js';

import './signalingClient.js';
import './callService.js';

const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);

configurationRegistry.registerConfiguration({
	id: 'videoCall',
	title: nls.localize('videoCallConfigurationTitle', "Video Call"),
	type: 'object',
	properties: {
		[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: {
			type: 'string',
			description: nls.localize('videoCall.signalingEndpoint.description', "WebSocket endpoint of the signaling server for in-editor video calls, for example ws://127.0.0.1:8765. Overrides the default configured in product.json. Leave empty to use the default (the local development server)."),
			default: '',
			restricted: true,
			scope: ConfigurationScope.APPLICATION_MACHINE,
		},
		'videoCall.connectionToken': {
			type: 'string',
			description: nls.localize('videoCall.connectionToken.description', "Connection token the signaling server printed at startup. Passed as the tkn query parameter on the WebSocket."),
			default: '',
			restricted: true,
			scope: ConfigurationScope.APPLICATION_MACHINE,
		},
	}
});
