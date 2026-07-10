import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class ConvertIntoMp4Api implements ICredentialType {
	name = 'convertIntoMp4Api';

	displayName = 'ConvertIntoMP4 API';

	documentationUrl = 'https://convertintomp4.com/api-docs';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Your ConvertIntoMP4 API key (starts with "ck_"). Create one in your dashboard at https://convertintomp4.com/account/api/keys.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.convertintomp4.com',
			description: 'ConvertIntoMP4 API base URL, without the /v1 suffix',
		},
	];

	// API keys are sent via the X-Api-Key header (the API also accepts
	// "Authorization: Bearer ck_..." but X-Api-Key is the recommended form).
	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				'X-Api-Key': '={{$credentials.apiKey}}',
			},
		},
	};

	// GET /v1/formats is public, but the API rejects requests carrying an
	// INVALID credential with 401 — so this validates the key end to end.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/formats',
		},
	};
}
