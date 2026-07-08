/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { LLMChatMessage, OnError, OnFinalMessage, OnText, RawToolCallObj, RawToolParamsObj } from '../../common/sendLLMMessageTypes.js';
import { ChatMode, ModelSelectionOptions, OverridesOfModel } from '../../common/voidSettingsTypes.js';
import { getModelCapabilities, getSendableReasoningInfo } from '../../common/modelCapabilities.js';
import { availableTools, InternalToolInfo } from '../../common/prompt/prompts.js';
import { getCodexAuthHeaders } from './codexAuth.js';

const CODEX_RESPONSES_BASE_URL = 'https://chatgpt.com/backend-api/codex';

type SendOpenAICodexChatParams = {
	messages: LLMChatMessage[];
	onText: OnText;
	onFinalMessage: OnFinalMessage;
	onError: OnError;
	modelSelectionOptions: ModelSelectionOptions | undefined;
	overridesOfModel: OverridesOfModel | undefined;
	modelName: string;
	_setAborter: (aborter: () => void) => void;
	separateSystemMessage: string | undefined;
	chatMode: ChatMode | null;
	mcpTools: InternalToolInfo[] | undefined;
}

type CodexContentItem =
	| { type: 'input_text'; text: string }
	| { type: 'output_text'; text: string };

type CodexResponseItem =
	| { type: 'message'; role: 'user' | 'assistant'; content: CodexContentItem[] }
	| { type: 'function_call'; name: string; arguments: string; call_id: string }
	| { type: 'function_call_output'; call_id: string; output: string };

type CodexTool = {
	type: 'function';
	name: string;
	description: string;
	parameters: {
		type: 'object';
		properties: Record<string, unknown>;
	};
}

type CodexStreamEvent = {
	type?: string;
	delta?: string;
	text?: string;
	item_id?: string;
	call_id?: string;
	item?: Record<string, any>;
	response?: Record<string, any>;
	error?: { message?: string; code?: string };
}

const codexTools = (chatMode: ChatMode | null, mcpTools: InternalToolInfo[] | undefined): CodexTool[] | undefined => {
	const allowedTools = availableTools(chatMode, mcpTools);
	if (!allowedTools || Object.keys(allowedTools).length === 0) return undefined;

	return Object.values(allowedTools).map(({ name, description, params }) => ({
		type: 'function',
		name,
		description,
		parameters: {
			type: 'object',
			properties: params,
		},
	}));
};

const contentToText = (content: unknown): string => {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';

	return content
		.map((part) => {
			if (typeof part?.text === 'string') return part.text;
			return '';
		})
		.filter(Boolean)
		.join('\n');
};

const appendInstruction = (instructions: string[], role: string, content: unknown) => {
	const text = contentToText(content).trim();
	if (!text) return;
	instructions.push(`${role.toUpperCase()}:\n${text}`);
};

const codexInputFromMessages = (messages: LLMChatMessage[], separateSystemMessage: string | undefined) => {
	const instructions: string[] = [];
	if (separateSystemMessage?.trim()) instructions.push(separateSystemMessage.trim());

	const input: CodexResponseItem[] = [];

	for (const message of messages) {
		if (message.role === 'system' || message.role === 'developer') {
			appendInstruction(instructions, message.role, message.content);
			continue;
		}

		if (message.role === 'user') {
			if ('content' in message) {
				const text = contentToText(message.content);
				input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
			}
			else {
				for (const part of message.parts) {
					if ('text' in part) {
						input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: part.text }] });
					}
					else {
						input.push({ type: 'function_call_output', call_id: part.functionResponse.id, output: part.functionResponse.response.output });
					}
				}
			}
			continue;
		}

		if (message.role === 'tool') {
			input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
			continue;
		}

		if (message.role === 'assistant') {
			const text = contentToText(message.content);
			if (text) {
				input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
			}

			const toolCalls = 'tool_calls' in message ? message.tool_calls : undefined;
			for (const toolCall of toolCalls ?? []) {
				input.push({
					type: 'function_call',
					name: toolCall.function.name,
					arguments: toolCall.function.arguments,
					call_id: toolCall.id,
				});
			}
			continue;
		}

		if (message.role === 'model') {
			const text = message.parts.map(part => 'text' in part ? part.text : '').filter(Boolean).join('\n');
			if (text) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
		}
	}

	return { instructions: instructions.join('\n\n'), input };
};

const rawToolCallObjOfParamsStr = (name: string, toolParamsStr: string, id: string): RawToolCallObj | null => {
	let input: unknown;
	try { input = JSON.parse(toolParamsStr); }
	catch { return null; }

	if (input === null || typeof input !== 'object') return null;

	const rawParams: RawToolParamsObj = input;
	return { id, name, rawParams, doneParams: Object.keys(rawParams), isDone: true };
};

const readOutputTextFromItem = (item: Record<string, any>) => {
	if (item.type !== 'message' || !Array.isArray(item.content)) return '';
	return item.content
		.map((part: any) => (part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string' ? part.text : '')
		.filter(Boolean)
		.join('\n');
};

const getResponseErrorMessage = (event: CodexStreamEvent) => {
	const responseError = event.response?.error;
	if (typeof responseError?.message === 'string') return responseError.message;
	if (typeof event.error?.message === 'string') return event.error.message;
	if (event.type === 'response.incomplete') {
		const reason = event.response?.incomplete_details?.reason;
		return `OpenAI Codex response was incomplete${typeof reason === 'string' ? `: ${reason}` : '.'}`;
	}
	return `OpenAI Codex stream failed${event.type ? ` with event ${event.type}` : ''}.`;
};

const parseSseDataBlock = (block: string): CodexStreamEvent | null => {
	const dataLines: string[] = [];
	for (const line of block.split(/\r?\n/)) {
		if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
	}
	if (dataLines.length === 0) return null;

	const data = dataLines.join('\n');
	if (data === '[DONE]') return { type: 'response.completed' };
	return JSON.parse(data);
};

const readSseStream = async (
	body: ReadableStream<Uint8Array>,
	onEvent: (event: CodexStreamEvent) => boolean | void,
) => {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	const drain = (isFinal: boolean) => {
		while (true) {
			const match = buffer.match(/\r?\n\r?\n/);
			if (!match) break;

			const block = buffer.slice(0, match.index);
			buffer = buffer.slice((match.index ?? 0) + match[0].length);
			if (!block.trim()) continue;

			const event = parseSseDataBlock(block);
			if (event && onEvent(event) === false) return false;
		}

		if (isFinal && buffer.trim()) {
			const event = parseSseDataBlock(buffer);
			buffer = '';
			if (event && onEvent(event) === false) return false;
		}
		return true;
	};

	while (true) {
		const { done, value } = await reader.read();
		buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
		if (drain(done) === false) {
			await reader.cancel().catch(() => undefined);
			break;
		}
		if (done) break;
	}
};

export const sendOpenAICodexChat = async ({
	messages,
	onText,
	onFinalMessage,
	onError,
	modelSelectionOptions,
	modelName: modelName_,
	_setAborter,
	separateSystemMessage,
	overridesOfModel,
	chatMode,
	mcpTools,
}: SendOpenAICodexChatParams): Promise<void> => {
	const { modelName } = getModelCapabilities('openAICodex', modelName_, overridesOfModel);
	const reasoningInfo = getSendableReasoningInfo('Chat', 'openAICodex', modelName_, modelSelectionOptions, overridesOfModel);
	const { instructions, input } = codexInputFromMessages(messages, separateSystemMessage);
	const tools = codexTools(chatMode, mcpTools);
	const controller = new AbortController();
	_setAborter(() => controller.abort());

	let fullTextSoFar = '';
	let fullReasoningSoFar = '';
	let toolName = '';
	let toolId = '';
	let toolParamsStr = '';
	let completed = false;

	const emitProgress = () => {
		onText({
			fullText: fullTextSoFar,
			fullReasoning: fullReasoningSoFar,
			toolCall: toolName ? { name: toolName, rawParams: {}, isDone: false, doneParams: [], id: toolId || toolName } : undefined,
		});
	};

	const applyToolItem = (item: Record<string, any>) => {
		if (item.type !== 'function_call') return;
		const nextToolId = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : '';
		if (toolId && nextToolId && toolId !== nextToolId) return;

		toolName = typeof item.name === 'string' ? item.name : toolName;
		toolId = nextToolId || toolId;
		if (typeof item.arguments === 'string') toolParamsStr = item.arguments;
		emitProgress();
	};

	try {
		const authHeaders = await getCodexAuthHeaders();
		const response = await fetch(`${CODEX_RESPONSES_BASE_URL}/responses`, {
			method: 'POST',
			signal: controller.signal,
			headers: {
				...authHeaders,
				Accept: 'text/event-stream',
				'Content-Type': 'application/json',
				version: 'void-codex',
			},
			body: JSON.stringify({
				model: modelName,
				instructions,
				input,
				tools,
				tool_choice: 'auto',
				parallel_tool_calls: false,
				reasoning: reasoningInfo?.type === 'effort_slider_value'
					? { effort: reasoningInfo.reasoningEffort, summary: 'auto' }
					: null,
				store: false,
				stream: true,
				stream_options: null,
				include: [],
				client_metadata: { client: 'void' },
			}),
		});

		if (!response.ok) {
			const body = await response.text().catch(() => '');
			throw new Error(`OpenAI Codex request failed (${response.status}): ${body || response.statusText}`);
		}
		if (!response.body) throw new Error('OpenAI Codex response did not include a stream body.');

		await readSseStream(response.body, (event) => {
			switch (event.type) {
				case 'response.output_text.delta': {
					const newText = event.delta ?? '';
					fullTextSoFar += newText;
					emitProgress();
					break;
				}
				case 'response.reasoning_summary_text.delta':
				case 'response.reasoning_text.delta': {
					const newReasoning = event.delta ?? '';
					fullReasoningSoFar += newReasoning;
					emitProgress();
					break;
				}
				case 'response.reasoning_summary_text.done': {
					if (!fullReasoningSoFar && typeof event.text === 'string') {
						fullReasoningSoFar = event.text;
						emitProgress();
					}
					break;
				}
				case 'response.output_item.added':
				case 'response.output_item.done': {
					if (event.item) {
						applyToolItem(event.item);
						if (!fullTextSoFar) {
							const itemText = readOutputTextFromItem(event.item);
							if (itemText) {
								fullTextSoFar = itemText;
								emitProgress();
							}
						}
					}
					break;
				}
				case 'response.function_call_arguments.delta':
				case 'response.custom_tool_call_input.delta': {
					const nextToolId = event.call_id || event.item_id || '';
					if (!toolId && nextToolId) toolId = nextToolId;
					if (!toolId || !nextToolId || toolId === nextToolId) {
						toolParamsStr += event.delta ?? '';
						emitProgress();
					}
					break;
				}
				case 'response.failed':
				case 'response.incomplete':
				case 'error':
					throw new Error(getResponseErrorMessage(event));
				case 'response.completed':
					completed = true;
					return false;
			}
		});

		if (!completed && controller.signal.aborted) return;
		if (!fullTextSoFar && !fullReasoningSoFar && !toolName) {
			onError({ message: 'Void: Response from OpenAI Codex was empty.', fullError: null });
			return;
		}

		const toolCall = toolName ? rawToolCallObjOfParamsStr(toolName, toolParamsStr, toolId || toolName) : null;
		onFinalMessage({
			fullText: fullTextSoFar,
			fullReasoning: fullReasoningSoFar,
			anthropicReasoning: null,
			...(toolCall ? { toolCall } : {}),
		});
	} catch (error: any) {
		if (controller.signal.aborted) return;
		onError({ message: error?.message || `${error}`, fullError: error instanceof Error ? error : null });
	}
};
