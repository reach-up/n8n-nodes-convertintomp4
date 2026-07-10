import FormData from 'form-data';
import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

const CREDENTIALS_NAME = 'convertIntoMp4Api';

/**
 * Terminal states of GET /v1/status/:jobId. Live jobs report BullMQ states
 * (queued/waiting/active/delayed/...); jobs resolved from the database report
 * completed/failed/expired (and other statuses lowercased).
 */
const TERMINAL_STATES = new Set(['completed', 'failed', 'expired', 'cancelled']);

/**
 * The API returns relative URLs (e.g. statusUrl: "/v1/status/<id>",
 * result.downloadUrl: "/v1/download/<id>"). Make them absolute so downstream
 * nodes (e.g. HTTP Request) can use them directly. Download URLs need no
 * authentication — the unguessable job ID acts as the access token.
 */
function withAbsoluteUrls(baseUrl: string, data: IDataObject): IDataObject {
	const out: IDataObject = { ...data };
	for (const key of ['statusUrl', 'sseUrl']) {
		const value = out[key];
		if (typeof value === 'string' && value.startsWith('/')) {
			out[key] = `${baseUrl}${value}`;
		}
	}
	const result = out.result as IDataObject | undefined;
	if (result && typeof result === 'object' && typeof result.downloadUrl === 'string') {
		const downloadUrl = result.downloadUrl.startsWith('/')
			? `${baseUrl}${result.downloadUrl}`
			: result.downloadUrl;
		out.result = { ...result, downloadUrl };
		// Top-level convenience copy
		out.downloadUrl = downloadUrl;
	}
	return out;
}

export class ConvertIntoMp4 implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'ConvertIntoMP4',
		name: 'convertIntoMp4',
		icon: 'file:convertintomp4.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{ $parameter["operation"] === "convertFile" ? "Convert File" : "Get Job Status" }}',
		description:
			'Convert video, audio, image, document, ebook and archive files (270+ formats) with the ConvertIntoMP4 API',
		defaults: {
			name: 'ConvertIntoMP4',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: CREDENTIALS_NAME,
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Convert File',
						value: 'convertFile',
						action: 'Convert a file',
						description: 'Upload a binary file (or import from a URL) and convert it to a target format',
					},
					{
						name: 'Get Job Status',
						value: 'getJobStatus',
						action: 'Get a conversion job status',
						description: 'Fetch the current status (and download URL when finished) of a conversion job',
					},
				],
				default: 'convertFile',
			},

			// ----------------------------------
			//         convertFile
			// ----------------------------------
			{
				displayName: 'Input Source',
				name: 'inputSource',
				type: 'options',
				displayOptions: {
					show: { operation: ['convertFile'] },
				},
				options: [
					{
						name: 'Binary File',
						value: 'binary',
						description: 'Use binary data from a previous node (uploaded as multipart)',
					},
					{
						name: 'URL',
						value: 'url',
						description: 'Let the API download the source file from a publicly reachable URL',
					},
				],
				default: 'binary',
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				hint: 'The name of the input binary field containing the file to convert',
				displayOptions: {
					show: { operation: ['convertFile'], inputSource: ['binary'] },
				},
			},
			{
				displayName: 'File URL',
				name: 'fileUrl',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://example.com/video.mov',
				description: 'Publicly reachable URL of the source file',
				displayOptions: {
					show: { operation: ['convertFile'], inputSource: ['url'] },
				},
			},
			{
				displayName: 'Target Format',
				name: 'targetFormat',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'mp4',
				description:
					'File extension to convert to. Common options: mp4, webm, mov, mkv, gif, mp3, wav, m4a, flac, jpg, png, webp, avif, pdf, docx, xlsx, epub, zip. Full format list: https://convertintomp4.com/api-docs.',
				displayOptions: {
					show: { operation: ['convertFile'] },
				},
			},
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: true,
				description:
					'Whether to poll the job until it finishes (or fails) before continuing. When disabled the node returns the queued job immediately — use the "Get Job Status" operation later.',
				displayOptions: {
					show: { operation: ['convertFile'] },
				},
			},
			{
				displayName: 'Timeout (Seconds)',
				name: 'timeout',
				type: 'number',
				default: 300,
				typeOptions: { minValue: 1 },
				description: 'Maximum time to wait for the conversion to finish before erroring',
				displayOptions: {
					show: { operation: ['convertFile'], waitForCompletion: [true] },
				},
			},
			{
				displayName: 'Poll Interval (Seconds)',
				name: 'pollInterval',
				type: 'number',
				default: 3,
				typeOptions: { minValue: 1 },
				description: 'How often to check the job status while waiting',
				displayOptions: {
					show: { operation: ['convertFile'], waitForCompletion: [true] },
				},
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				displayOptions: {
					show: { operation: ['convertFile'] },
				},
				options: [
					{
						displayName: 'Audio Bitrate',
						name: 'audioBitrate',
						type: 'string',
						default: '',
						placeholder: '192k',
						description: 'Audio bitrate, e.g. 128k, 192k, 320k',
					},
					{
						displayName: 'CRF',
						name: 'crf',
						type: 'number',
						default: 23,
						typeOptions: { minValue: 0, maxValue: 63 },
						description:
							'Constant rate factor (video quality) — lower is better. 0-51 for H.264/H.265, 0-63 for VP9/AV1.',
					},
					{
						displayName: 'Engine',
						name: 'engine',
						type: 'options',
						options: [
							{ name: '7z', value: '7z' },
							{ name: 'Auto', value: 'auto' },
							{ name: 'Calibre', value: 'calibre' },
							{ name: 'FFmpeg', value: 'ffmpeg' },
							{ name: 'Fonttools', value: 'fonttools' },
							{ name: 'Ghostscript', value: 'ghostscript' },
							{ name: 'ImageMagick', value: 'imagemagick' },
							{ name: 'LibreOffice', value: 'libreoffice' },
							{ name: 'Pandoc', value: 'pandoc' },
							{ name: 'Potrace', value: 'potrace' },
							{ name: 'Puppeteer', value: 'puppeteer' },
							{ name: 'Sharp', value: 'sharp' },
							{ name: 'Vtracer', value: 'vtracer' },
						],
						default: 'auto',
						description: 'Pin a specific conversion engine instead of automatic routing',
					},
					{
						displayName: 'Filename',
						name: 'filename',
						type: 'string',
						default: '',
						description: 'Override the source filename (URL input only)',
					},
					{
						displayName: 'FPS',
						name: 'fps',
						type: 'number',
						default: 30,
						description: 'Output frame rate for video/GIF targets',
					},
					{
						displayName: 'Height',
						name: 'height',
						type: 'number',
						default: 0,
						description: 'Output height in pixels (image targets)',
					},
					{
						displayName: 'Image Quality',
						name: 'imageQuality',
						type: 'number',
						default: 80,
						typeOptions: { minValue: 1, maxValue: 100 },
						description: 'Quality for lossy image targets (1-100)',
					},
					{
						displayName: 'Preset',
						name: 'preset',
						type: 'options',
						options: [
							{ name: 'Fast', value: 'fast' },
							{ name: 'Faster', value: 'faster' },
							{ name: 'Medium', value: 'medium' },
							{ name: 'Placebo', value: 'placebo' },
							{ name: 'Slow', value: 'slow' },
							{ name: 'Slower', value: 'slower' },
							{ name: 'Superfast', value: 'superfast' },
							{ name: 'Ultrafast', value: 'ultrafast' },
							{ name: 'Veryfast', value: 'veryfast' },
							{ name: 'Veryslow', value: 'veryslow' },
						],
						default: 'medium',
						description: 'Video encoder speed/compression trade-off',
					},
					{
						displayName: 'Quality',
						name: 'quality',
						type: 'string',
						default: '',
						placeholder: 'high',
						description: 'Named quality level for the conversion (e.g. low, medium, high)',
					},
					{
						displayName: 'Resolution',
						name: 'resolution',
						type: 'string',
						default: '',
						placeholder: '1920x1080',
						description: 'Output resolution for video targets',
					},
					{
						displayName: 'Video Bitrate',
						name: 'videoBitrate',
						type: 'string',
						default: '',
						placeholder: '2500k',
						description: 'Video bitrate, e.g. 1000k, 2500k, 8000k',
					},
					{
						displayName: 'Width',
						name: 'width',
						type: 'number',
						default: 0,
						description: 'Output width in pixels (image targets)',
					},
				],
			},

			// ----------------------------------
			//         getJobStatus
			// ----------------------------------
			{
				displayName: 'Job ID',
				name: 'jobId',
				type: 'string',
				default: '',
				required: true,
				description: 'The job ID returned when the conversion was created',
				displayOptions: {
					show: { operation: ['getJobStatus'] },
				},
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		const credentials = await this.getCredentials(CREDENTIALS_NAME);
		const baseUrl = String(credentials.baseUrl || 'https://api.convertintomp4.com').replace(
			/\/+$/,
			'',
		);

		const apiRequest = async (options: IHttpRequestOptions): Promise<IDataObject> => {
			return (await this.helpers.httpRequestWithAuthentication.call(
				this,
				CREDENTIALS_NAME,
				options,
			)) as IDataObject;
		};

		const getStatus = async (jobId: string): Promise<IDataObject> => {
			const status = await apiRequest({
				method: 'GET',
				url: `${baseUrl}/v1/status/${encodeURIComponent(jobId)}`,
				json: true,
			});
			return withAbsoluteUrls(baseUrl, status);
		};

		const pollUntilTerminal = async (
			jobId: string,
			timeoutSeconds: number,
			pollIntervalSeconds: number,
			itemIndex: number,
		): Promise<IDataObject> => {
			const deadline = Date.now() + timeoutSeconds * 1000;
			for (;;) {
				const status = await getStatus(jobId);
				const state = String(status.status ?? '');
				if (TERMINAL_STATES.has(state)) {
					return status;
				}
				if (Date.now() >= deadline) {
					throw new NodeOperationError(
						this.getNode(),
						`Conversion job ${jobId} did not finish within ${timeoutSeconds}s (last status: ${state || 'unknown'}). Increase the timeout or disable "Wait for Completion" and poll with "Get Job Status".`,
						{ itemIndex },
					);
				}
				await sleep(pollIntervalSeconds * 1000);
			}
		};

		for (let i = 0; i < items.length; i++) {
			try {
				const operation = this.getNodeParameter('operation', i) as string;

				if (operation === 'getJobStatus') {
					const jobId = this.getNodeParameter('jobId', i) as string;
					const status = await getStatus(jobId);
					returnData.push({ json: status, pairedItem: { item: i } });
					continue;
				}

				// ---- convertFile ----
				const inputSource = this.getNodeParameter('inputSource', i) as string;
				const targetFormat = (this.getNodeParameter('targetFormat', i) as string).trim();
				const waitForCompletion = this.getNodeParameter('waitForCompletion', i) as boolean;
				const options = this.getNodeParameter('options', i, {}) as IDataObject;
				const { filename, ...conversionOptions } = options;

				let created: IDataObject;

				if (inputSource === 'url') {
					// POST /v1/import/url — JSON body: url + targetFormat + options
					const body: IDataObject = {
						url: this.getNodeParameter('fileUrl', i) as string,
						targetFormat,
						...conversionOptions,
					};
					if (typeof filename === 'string' && filename !== '') {
						body.filename = filename;
					}
					created = await apiRequest({
						method: 'POST',
						url: `${baseUrl}/v1/import/url`,
						body,
						json: true,
					});
				} else {
					// POST /v1/convert — multipart form: file + targetFormat + options
					const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
					const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
					const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);

					const form = new FormData();
					form.append('targetFormat', targetFormat);
					for (const [key, value] of Object.entries(conversionOptions)) {
						if (value !== undefined && value !== null && value !== '') {
							form.append(key, String(value));
						}
					}
					form.append('file', buffer, {
						filename: binaryData.fileName ?? `file.${binaryData.fileExtension ?? 'bin'}`,
						contentType: binaryData.mimeType,
					});

					created = await apiRequest({
						method: 'POST',
						url: `${baseUrl}/v1/convert`,
						body: form,
						headers: form.getHeaders(),
					});
				}

				const jobId = String(created.jobId ?? '');
				if (!jobId) {
					throw new NodeOperationError(
						this.getNode(),
						'The API did not return a job ID for the conversion request',
						{ itemIndex: i },
					);
				}

				if (!waitForCompletion) {
					returnData.push({
						json: withAbsoluteUrls(baseUrl, created),
						pairedItem: { item: i },
					});
					continue;
				}

				const timeoutSeconds = this.getNodeParameter('timeout', i) as number;
				const pollIntervalSeconds = this.getNodeParameter('pollInterval', i) as number;
				const finalStatus = await pollUntilTerminal(jobId, timeoutSeconds, pollIntervalSeconds, i);

				if (finalStatus.status !== 'completed') {
					const reason =
						typeof finalStatus.error === 'string' && finalStatus.error !== ''
							? finalStatus.error
							: `Job ended with status "${String(finalStatus.status)}"`;
					throw new NodeOperationError(
						this.getNode(),
						`Conversion job ${jobId} failed: ${reason}`,
						{ itemIndex: i },
					);
				}

				returnData.push({ json: finalStatus, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: error instanceof Error ? error.message : String(error) },
						pairedItem: { item: i },
					});
					continue;
				}
				throw error;
			}
		}

		return [returnData];
	}
}
