/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import product from '../../../../../platform/product/common/product.js';
import { IProductService } from '../../../../../platform/product/common/productService.js';
import { VIDEO_CALL_SIGNALING_ENDPOINT_SETTING } from '../../common/callService.js';
import { VIDEO_CALL_DEV_SIGNALING_ENDPOINT, getSignalingEndpoint } from '../../common/callEndpoint.js';

suite('Video call endpoint', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const productServiceWithDefault: IProductService = {
		_serviceBrand: undefined,
		...product,
		videoCall: { signalingEndpoint: 'wss://calls.example.com' },
	};

	test('the user setting overrides the product.json default', () => {
		const configurationService = new TestConfigurationService({
			[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: 'ws://my-server:9999',
		});
		assert.strictEqual(
			getSignalingEndpoint(configurationService, productServiceWithDefault),
			'ws://my-server:9999',
		);
	});

	test('an empty user setting falls back to the product default', () => {
		const configurationService = new TestConfigurationService({
			[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: '   ',
		});
		assert.strictEqual(
			getSignalingEndpoint(configurationService, productServiceWithDefault),
			'wss://calls.example.com',
		);
	});

	test('no setting and no product default resolves to the dev endpoint without crashing', () => {
		const configurationService = new TestConfigurationService();
		assert.strictEqual(
			getSignalingEndpoint(configurationService, { _serviceBrand: undefined, ...product }),
			VIDEO_CALL_DEV_SIGNALING_ENDPOINT,
		);
	});

	test('an empty product default resolves to the dev endpoint', () => {
		const configurationService = new TestConfigurationService();
		const productServiceEmpty: IProductService = {
			_serviceBrand: undefined,
			...product,
			videoCall: { signalingEndpoint: '' },
		};
		assert.strictEqual(
			getSignalingEndpoint(configurationService, productServiceEmpty),
			VIDEO_CALL_DEV_SIGNALING_ENDPOINT,
		);
	});

	test('a non-string setting value is ignored instead of crashing', () => {
		const configurationService = new TestConfigurationService({
			[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: 42,
		});
		assert.strictEqual(
			getSignalingEndpoint(configurationService, productServiceWithDefault),
			'wss://calls.example.com',
		);
	});

	test('trims surrounding whitespace from a valid setting', () => {
		const configurationService = new TestConfigurationService({
			[VIDEO_CALL_SIGNALING_ENDPOINT_SETTING]: '  wss://padded.example  ',
		});
		assert.strictEqual(
			getSignalingEndpoint(configurationService, productServiceWithDefault),
			'wss://padded.example',
		);
	});
});
